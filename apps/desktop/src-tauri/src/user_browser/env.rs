//! 注册表、进程和默认浏览器的访问。测试换成假的实现，不碰真实系统。

use super::Kind;
use std::path::{Path, PathBuf};

pub trait Env: Send + Sync {
    /// 可能的程序位置，按优先级：App Paths（当前用户、本机），再是默认安装目录。
    fn candidates(&self, kind: Kind) -> Vec<PathBuf>;
    /// 程序版本信息里的产品名；文件不存在或读不到为 None。
    fn product_name(&self, exe: &Path) -> Option<String>;
    fn running(&self, exe: &Path) -> bool;
    /// 系统默认浏览器；不是 Chrome 或 Edge 时为 None。
    fn default_browser(&self) -> Option<Kind>;
    fn launch(&self, exe: &Path) -> Result<(), String>;
    /// 用指定浏览器打开一个网址（安装扩展时打开对应商店页，不走系统默认浏览器）。
    fn launch_url(&self, exe: &Path, url: &str) -> Result<(), String>;
    /// 当前用户注册表里一个键的默认值。
    fn write_key(&self, key: &str, value: &str) -> Result<(), String>;
    fn read_key(&self, key: &str) -> Option<String>;
    fn delete_key(&self, key: &str);
}

/// 本机装的 Chrome 或 Edge。App Paths 可能指向别的浏览器，要核对程序本身。
pub fn find(env: &dyn Env, kind: Kind) -> Option<PathBuf> {
    env.candidates(kind).into_iter().find(|exe| {
        exe.file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case(kind.exe()))
            && env.product_name(exe).as_deref() == Some(kind.product())
    })
}

pub struct SystemEnv;

fn wide(text: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    text.as_ref().encode_wide().chain(Some(0)).collect()
}

fn read_string(
    root: windows_sys::Win32::System::Registry::HKEY,
    key: &str,
    value: Option<&str>,
) -> Option<String> {
    use windows_sys::Win32::System::Registry::{RegGetValueW, RRF_RT_REG_SZ};
    let key = wide(key);
    let value = value.map(wide);
    let value = value
        .as_ref()
        .map_or(std::ptr::null(), |value| value.as_ptr());
    let mut buffer = vec![0u16; 4096];
    let mut size = (buffer.len() * 2) as u32;
    // SAFETY: 名称以 0 结尾，缓冲区长度与 size 一致
    let status = unsafe {
        RegGetValueW(
            root,
            key.as_ptr(),
            value,
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            buffer.as_mut_ptr().cast(),
            &mut size,
        )
    };
    if status != 0 {
        return None;
    }
    let length = buffer.iter().position(|unit| *unit == 0).unwrap_or(0);
    Some(String::from_utf16_lossy(&buffer[..length]))
}

impl Env for SystemEnv {
    fn candidates(&self, kind: Kind) -> Vec<PathBuf> {
        use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
        let key = format!(
            r"Software\Microsoft\Windows\CurrentVersion\App Paths\{}",
            kind.exe()
        );
        let registered = [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE]
            .into_iter()
            .filter_map(|root| read_string(root, &key, None))
            .map(|path| PathBuf::from(path.trim_matches('"')));
        let installed = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
            .into_iter()
            .filter_map(std::env::var_os)
            .map(|dir| PathBuf::from(dir).join(kind.install_dir()).join(kind.exe()));
        registered.chain(installed).collect()
    }

    fn product_name(&self, exe: &Path) -> Option<String> {
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
        };
        let path = wide(exe);
        // SAFETY: 路径以 0 结尾
        let size = unsafe { GetFileVersionInfoSizeW(path.as_ptr(), std::ptr::null_mut()) };
        if size == 0 {
            return None;
        }
        let mut info = vec![0u8; size as usize];
        // SAFETY: 缓冲区长度就是上面问到的长度
        if unsafe { GetFileVersionInfoW(path.as_ptr(), 0, size, info.as_mut_ptr().cast()) } == 0 {
            return None;
        }
        let query = |name: &str| -> Option<(*const u16, usize)> {
            let name = wide(name);
            let mut value = std::ptr::null_mut();
            let mut length = 0;
            // SAFETY: info 是完整的版本信息；返回的指针指向 info 内部
            let found = unsafe {
                VerQueryValueW(info.as_ptr().cast(), name.as_ptr(), &mut value, &mut length)
            };
            (found != 0 && length > 0 && !value.is_null())
                .then_some((value as *const u16, length as usize))
        };
        let (language, bytes) = query(r"\VarFileInfo\Translation")?;
        if bytes < 4 {
            return None;
        }
        // SAFETY: Translation 至少有一组（语言、代码页）两个 u16
        let (language, page) = unsafe { (*language, *language.add(1)) };
        let (text, length) = query(&format!(
            r"\StringFileInfo\{language:04x}{page:04x}\ProductName"
        ))?;
        // SAFETY: 字符串值的长度按 u16 计
        let text = unsafe { std::slice::from_raw_parts(text, length) };
        Some(
            String::from_utf16_lossy(text)
                .trim_end_matches('\0')
                .to_string(),
        )
    }

    fn running(&self, exe: &Path) -> bool {
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        };
        let Some(name) = exe
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
        else {
            return false;
        };
        let mut pids = Vec::new();
        // SAFETY: 快照句柄在本函数内关闭；entry 的 dwSize 按要求填好
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return false;
            }
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut more = Process32FirstW(snapshot, &mut entry) != 0;
            while more {
                let length = entry
                    .szExeFile
                    .iter()
                    .position(|unit| *unit == 0)
                    .unwrap_or(0);
                if String::from_utf16_lossy(&entry.szExeFile[..length]).eq_ignore_ascii_case(&name)
                {
                    pids.push(entry.th32ProcessID);
                }
                more = Process32NextW(snapshot, &mut entry) != 0;
            }
            CloseHandle(snapshot);
        }
        use nocturne_browser_host::pipe;
        pids.into_iter()
            .filter_map(pipe::process_image)
            .any(|image| pipe::same_file(&image, exe))
    }

    fn default_browser(&self) -> Option<Kind> {
        let id = read_string(
            windows_sys::Win32::System::Registry::HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice",
            Some("ProgId"),
        )?;
        if id.starts_with("ChromeHTML") {
            Some(Kind::Chrome)
        } else if id.starts_with("MSEdgeHTM") {
            Some(Kind::Edge)
        } else {
            None
        }
    }

    fn launch(&self, exe: &Path) -> Result<(), String> {
        use std::process::{Command, Stdio};
        Command::new(exe)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map(drop)
            .map_err(|error| error.to_string())
    }

    fn launch_url(&self, exe: &Path, url: &str) -> Result<(), String> {
        use std::process::{Command, Stdio};
        Command::new(exe)
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map(drop)
            .map_err(|error| error.to_string())
    }

    fn write_key(&self, key: &str, value: &str) -> Result<(), String> {
        use windows_sys::Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ};
        let (key, value) = (wide(key), wide(value));
        // SAFETY: 名称和值都以 0 结尾，长度按字节给
        let status = unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                std::ptr::null(),
                REG_SZ,
                value.as_ptr().cast(),
                (value.len() * 2) as u32,
            )
        };
        if status == 0 {
            Ok(())
        } else {
            Err(std::io::Error::from_raw_os_error(status as i32).to_string())
        }
    }

    fn read_key(&self, key: &str) -> Option<String> {
        read_string(
            windows_sys::Win32::System::Registry::HKEY_CURRENT_USER,
            key,
            None,
        )
    }

    fn delete_key(&self, key: &str) {
        use windows_sys::Win32::System::Registry::{RegDeleteKeyW, HKEY_CURRENT_USER};
        let key = wide(key);
        // SAFETY: 名称以 0 结尾；只删这一个没有子键的键
        unsafe { RegDeleteKeyW(HKEY_CURRENT_USER, key.as_ptr()) };
    }
}
