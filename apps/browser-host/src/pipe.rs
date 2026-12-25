//! 仅当前 Windows 用户可连接的命名管道，读写可以同时进行（重叠 I/O）。

use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::{Arc, Mutex};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_NO_DATA,
    ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, ERROR_PIPE_NOT_CONNECTED, HANDLE, INVALID_HANDLE_VALUE,
    WAIT_OBJECT_0,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::{
    GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED,
    FILE_GENERIC_READ, FILE_GENERIC_WRITE, OPEN_EXISTING, PIPE_ACCESS_DUPLEX,
    SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeServerProcessId, WaitNamedPipeW,
    PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES,
};
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
    SetEvent, WaitForMultipleObjects, INFINITE, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

const BUFFER: u32 = 64 * 1024;

struct Handle(HANDLE);
// SAFETY: 内核句柄可以跨线程使用；关闭只发生在最后一个引用释放时
unsafe impl Send for Handle {}
unsafe impl Sync for Handle {}
impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: 句柄由本类型独占，只关一次
        unsafe { CloseHandle(self.0) };
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

fn event() -> io::Result<Handle> {
    // SAFETY: 无名手动重置事件，初始未触发
    let handle = unsafe { CreateEventW(null(), 1, 0, null()) };
    if handle.is_null() {
        return Err(io::Error::last_os_error());
    }
    Ok(Handle(handle))
}

fn full_name(name: &str) -> Vec<u16> {
    wide(&format!(r"\\.\pipe\{name}"))
}

/// 开始一次重叠操作并等它结束；`stop` 触发时取消并返回 Interrupted 以外的错误。
fn overlapped(
    handle: &Handle,
    stop: &Handle,
    start: impl FnOnce(*mut OVERLAPPED) -> i32,
) -> io::Result<u32> {
    let done = event()?;
    // SAFETY: OVERLAPPED 全零是合法初值；它和 done 在操作结束（下面必等到）之前一直有效
    let mut state: OVERLAPPED = unsafe { std::mem::zeroed() };
    state.hEvent = done.0;
    let started = start(&mut state);
    if started == 0 {
        // SAFETY: 紧跟在失败的系统调用之后
        let code = unsafe { GetLastError() };
        if code != ERROR_IO_PENDING {
            return Err(io::Error::from_raw_os_error(code as i32));
        }
    }
    let waits = [done.0, stop.0];
    // SAFETY: 两个事件句柄都有效
    let woken = unsafe { WaitForMultipleObjects(2, waits.as_ptr(), 0, INFINITE) };
    if woken != WAIT_OBJECT_0 {
        // SAFETY: 取消本句柄上的这一次操作
        unsafe { CancelIoEx(handle.0, &state) };
    }
    let mut count = 0;
    // SAFETY: 等到操作真正结束，缓冲区之后才能释放
    if unsafe { GetOverlappedResult(handle.0, &state, &mut count, 1) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(count)
}

/// 一条已连上的管道。克隆共用同一条连接，全部释放后断开。
#[derive(Clone)]
pub struct PipeStream {
    handle: Arc<Handle>,
    stop: Arc<Handle>,
}

impl PipeStream {
    /// 让正在进行和之后的读写都立即失败。
    pub fn shutdown(&self) {
        // SAFETY: 事件句柄有效
        unsafe { SetEvent(self.stop.0) };
    }

    /// 管道服务端进程的程序路径。
    pub fn server_image(&self) -> Option<PathBuf> {
        let mut pid = 0;
        // SAFETY: 句柄有效，pid 可写
        if unsafe { GetNamedPipeServerProcessId(self.handle.0, &mut pid) } == 0 {
            return None;
        }
        process_image(pid)
    }
}

fn closed(error: &io::Error) -> bool {
    matches!(
        error.raw_os_error().map(|code| code as u32),
        Some(ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED | ERROR_NO_DATA)
    )
}

impl Read for PipeStream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let length = u32::try_from(buffer.len()).unwrap_or(u32::MAX);
        let read = overlapped(&self.handle, &self.stop, |state| {
            // SAFETY: buffer 在 overlapped 返回前一直有效
            unsafe {
                ReadFile(
                    self.handle.0,
                    buffer.as_mut_ptr(),
                    length,
                    null_mut(),
                    state,
                )
            }
        });
        match read {
            Ok(count) => Ok(count as usize),
            Err(error) if closed(&error) => Ok(0),
            Err(error) => Err(error),
        }
    }
}

impl Write for PipeStream {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let length = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
        overlapped(&self.handle, &self.stop, |state| {
            // SAFETY: bytes 在 overlapped 返回前一直有效
            unsafe { WriteFile(self.handle.0, bytes.as_ptr(), length, null_mut(), state) }
        })
        .map(|count| count as usize)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// 连接管道。对方只能识别本进程的身份，不能冒用。
pub fn connect(name: &str) -> io::Result<PipeStream> {
    let name = full_name(name);
    for _ in 0..5 {
        match open(&name) {
            // 服务端正在补下一个实例
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                // SAFETY: 名称以 0 结尾
                unsafe { WaitNamedPipeW(name.as_ptr(), 1000) };
            }
            result => return result,
        }
    }
    Err(io::Error::from_raw_os_error(ERROR_PIPE_BUSY as i32))
}

fn open(name: &[u16]) -> io::Result<PipeStream> {
    // SAFETY: 名称以 0 结尾；其余参数按文档取空
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            FILE_GENERIC_READ | FILE_GENERIC_WRITE,
            0,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    Ok(PipeStream {
        handle: Arc::new(Handle(handle)),
        stop: Arc::new(event()?),
    })
}

/// 管道服务端。始终留着一个等待连接的实例，名称在关闭之前不会被别的程序占用。
pub struct PipeServer {
    name: Vec<u16>,
    descriptor: Descriptor,
    waiting: Mutex<Option<Handle>>,
    stop: Handle,
}

struct Descriptor(*mut core::ffi::c_void);
// SAFETY: 只读的安全描述符内存
unsafe impl Send for Descriptor {}
unsafe impl Sync for Descriptor {}
impl Drop for Descriptor {
    fn drop(&mut self) {
        // SAFETY: 由 ConvertStringSecurityDescriptor… 用 LocalAlloc 分配
        unsafe { LocalFree(self.0) };
    }
}

impl PipeServer {
    /// 建立管道。同名管道已经存在（别的程序抢先，或另一个 Nocturne）时失败。
    pub fn bind(name: &str) -> io::Result<Self> {
        let sid = current_user_sid()?;
        let mut descriptor = null_mut();
        // 只给当前用户，不继承；没有别的条目就是拒绝
        let sddl = wide(&format!("D:P(A;;GA;;;{sid})"));
        // SAFETY: 输入以 0 结尾，输出指针可写
        let made = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                null_mut(),
            )
        };
        if made == 0 {
            return Err(io::Error::last_os_error());
        }
        let name = full_name(name);
        let descriptor = Descriptor(descriptor);
        let first = instance(&name, &descriptor, true)?;
        Ok(Self {
            name,
            descriptor,
            waiting: Mutex::new(Some(first)),
            stop: event()?,
        })
    }

    /// 等下一个连接；[`Self::close`] 之后返回 None。同一时间只由一个线程调用。
    pub fn accept(&self) -> Option<PipeStream> {
        loop {
            let mut waiting = self.waiting.lock().unwrap_or_else(|p| p.into_inner());
            let listener = waiting.as_ref()?;
            let connected = overlapped(listener, &self.stop, |state| {
                // SAFETY: 句柄有效，state 在 overlapped 返回前有效
                unsafe { ConnectNamedPipe(listener.0, state) }
            });
            if self.closed() {
                return None;
            }
            let ready = match connected {
                Ok(_) => true,
                Err(error) => error.raw_os_error() == Some(ERROR_PIPE_CONNECTED as i32),
            };
            // 先补上下一个实例再交出这一个
            let Ok(next) = instance(&self.name, &self.descriptor, false) else {
                drop(waiting);
                std::thread::sleep(std::time::Duration::from_millis(200));
                continue;
            };
            let handle = waiting.replace(next)?;
            if !ready {
                // 对方连上又马上断开：丢掉这个实例继续等
                continue;
            }
            let Ok(stop) = event() else { continue };
            return Some(PipeStream {
                handle: Arc::new(handle),
                stop: Arc::new(stop),
            });
        }
    }

    fn closed(&self) -> bool {
        // SAFETY: 事件句柄有效
        unsafe { WaitForMultipleObjects(1, &self.stop.0, 0, 0) == WAIT_OBJECT_0 }
    }

    pub fn close(&self) {
        // SAFETY: 事件句柄有效
        unsafe { SetEvent(self.stop.0) };
        // 等 accept 取回取消结果并释放等待实例，关掉开关后可以立即重开。
        self.waiting
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
    }
}

fn instance(name: &[u16], descriptor: &Descriptor, first: bool) -> io::Result<Handle> {
    let attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: 0,
    };
    let first = if first {
        FILE_FLAG_FIRST_PIPE_INSTANCE
    } else {
        0
    };
    // SAFETY: 名称以 0 结尾，安全描述符在调用期间有效
    let handle = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | first,
            PIPE_TYPE_BYTE | PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_UNLIMITED_INSTANCES,
            BUFFER,
            BUFFER,
            0,
            &attributes,
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    Ok(Handle(handle))
}

/// 当前用户的 SID 文本。
pub fn current_user_sid() -> io::Result<String> {
    let mut token = null_mut();
    // SAFETY: 伪句柄不用关；token 可写
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let token = Handle(token);
    let mut needed = 0;
    // SAFETY: 第一次只问长度
    unsafe { GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut needed) };
    // 用 u64 保证 TOKEN_USER 的对齐
    let mut buffer = vec![0u64; (needed as usize).div_ceil(8).max(1)];
    // SAFETY: 缓冲区不小于 needed
    let got = unsafe {
        GetTokenInformation(
            token.0,
            TokenUser,
            buffer.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    };
    if got == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut text = null_mut();
    // SAFETY: 缓冲区里是完整的 TOKEN_USER，SID 指向同一缓冲区
    unsafe {
        let user = &*buffer.as_ptr().cast::<TOKEN_USER>();
        if ConvertSidToStringSidW(user.User.Sid, &mut text) == 0 {
            return Err(io::Error::last_os_error());
        }
        let length = (0..).take_while(|at| *text.add(*at) != 0).count();
        let sid = String::from_utf16_lossy(std::slice::from_raw_parts(text, length));
        LocalFree(text.cast());
        Ok(sid)
    }
}

/// 进程的程序路径。
pub fn process_image(pid: u32) -> Option<PathBuf> {
    // SAFETY: 只要求查询权限
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }
    let handle = Handle(handle);
    let mut buffer = vec![0u16; 32 * 1024];
    let mut length = buffer.len() as u32;
    // SAFETY: 缓冲区长度与 length 一致
    let got = unsafe { QueryFullProcessImageNameW(handle.0, 0, buffer.as_mut_ptr(), &mut length) };
    (got != 0).then(|| PathBuf::from(String::from_utf16_lossy(&buffer[..length as usize])))
}

/// 两个路径是不是同一个程序（大小写、`\\?\` 前缀、短文件名和映射盘符不影响）。
pub fn same_file(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a
            .to_string_lossy()
            .eq_ignore_ascii_case(&b.to_string_lossy()),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::{read_frame, write_frame, MAX_FROM_EXTENSION};

    fn unique(tag: &str) -> String {
        format!("nocturne-browser-host-test-{}-{tag}", std::process::id())
    }

    #[test]
    fn close_releases_the_name_even_while_the_server_is_referenced() {
        let name = unique("close");
        let server = PipeServer::bind(&name).unwrap();
        server.close();
        assert!(server.accept().is_none());
        let _reopened = PipeServer::bind(&name).unwrap();
    }

    #[test]
    fn duplex_streams_report_the_server_and_unblock_on_shutdown() {
        let name = unique("duplex");
        let server = Arc::new(PipeServer::bind(&name).unwrap());
        // 名称已被占用：第二个服务端建不起来
        assert!(PipeServer::bind(&name).is_err());
        let accepting = Arc::clone(&server);
        let accepted =
            std::thread::spawn(move || (accepting.accept().unwrap(), accepting.accept().unwrap()));
        let mut client = connect(&name).unwrap();
        let mut other = connect(&name).unwrap();
        let (mut first, second) = accepted.join().unwrap();
        assert!(same_file(
            &client.server_image().unwrap(),
            &std::env::current_exe().unwrap()
        ));

        // 一边阻塞在读时另一边照样能写；大消息跨多个缓冲区仍完整
        let keep = client.clone();
        let mut reading = client.clone();
        let read = std::thread::spawn(move || read_frame(&mut reading, MAX_FROM_EXTENSION));
        let big = vec![7u8; 3 * 1024 * 1024];
        let sent = big.clone();
        let write = std::thread::spawn(move || write_frame(&mut client, &sent));
        assert_eq!(
            read_frame(&mut first, MAX_FROM_EXTENSION).unwrap().unwrap(),
            big
        );
        write.join().unwrap().unwrap();
        write_frame(&mut first, b"{}").unwrap();
        assert_eq!(read.join().unwrap().unwrap().unwrap(), b"{}");

        // 对端断开读到结尾；shutdown 能唤醒阻塞中的读
        drop(second);
        assert!(read_frame(&mut other, 16).unwrap().is_none());
        let mut blocked = first.clone();
        let waiting = std::thread::spawn(move || blocked.read(&mut [0u8; 4]).is_err());
        std::thread::sleep(std::time::Duration::from_millis(50));
        first.shutdown();
        assert!(waiting.join().unwrap());
        drop(keep);

        let accepting = Arc::clone(&server);
        let stopped = std::thread::spawn(move || accepting.accept().is_none());
        std::thread::sleep(std::time::Duration::from_millis(50));
        server.close();
        assert!(stopped.join().unwrap());
        drop(server);
        assert!(connect(&name).is_err());
    }
}
