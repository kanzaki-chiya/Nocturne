//! 原生消息的分帧：4 字节小端长度加 UTF-8 JSON。扩展、本机程序、外壳之间都用它
//! （docs/protocols/browser-extension.md）。

use std::io::{self, Read, Write};

/// 发给扩展的单条消息上限（浏览器规定 1 MB）。
pub const MAX_TO_EXTENSION: usize = 1024 * 1024;
/// 扩展发出的单条消息上限（浏览器规定 64 MiB）。
pub const MAX_FROM_EXTENSION: usize = 64 * 1024 * 1024;

/// 读一帧。对端正常关闭（帧边界上的 EOF）返回 None；半条就断开、超过上限都是错误。
pub fn read_frame(reader: &mut impl Read, max: usize) -> io::Result<Option<Vec<u8>>> {
    let mut head = [0u8; 4];
    let mut got = 0;
    while got < head.len() {
        match reader.read(&mut head[got..]) {
            Ok(0) if got == 0 => return Ok(None),
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(read) => got += read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    let length = u32::from_le_bytes(head) as usize;
    if length > max {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "frame too large",
        ));
    }
    let mut body = Vec::new();
    // 不按对端声称的长度一次分配
    let read = reader.take(length as u64).read_to_end(&mut body)?;
    if read != length {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(Some(body))
}

/// 头和正文合成一次写出，避免与别的线程交错。
pub fn write_frame(writer: &mut impl Write, body: &[u8]) -> io::Result<()> {
    let length = u32::try_from(body.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "frame too large"))?;
    let mut frame = Vec::with_capacity(body.len() + 4);
    frame.extend_from_slice(&length.to_le_bytes());
    frame.extend_from_slice(body);
    writer.write_all(&frame)?;
    writer.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 每次最多给出 step 字节，模拟管道一次读到半条
    struct Slow<'a>(&'a [u8], usize);
    impl Read for Slow<'_> {
        fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
            let count = out.len().min(self.1).min(self.0.len());
            out[..count].copy_from_slice(&self.0[..count]);
            self.0 = &self.0[count..];
            Ok(count)
        }
    }

    fn frames(bodies: &[&[u8]]) -> Vec<u8> {
        let mut out = Vec::new();
        for body in bodies {
            write_frame(&mut out, body).unwrap();
        }
        out
    }

    #[test]
    fn header_is_little_endian_length() {
        assert_eq!(frames(&[b"{}"]), [2, 0, 0, 0, b'{', b'}']);
    }

    #[test]
    fn partial_and_batched_reads_keep_frames_whole_and_ordered() {
        let long = vec![b'x'; 70_000];
        let bytes = frames(&[b"{\"a\":1}", &long, b"", b"{\"b\":2}"]);
        for step in [1, 3, 5, 4096, usize::MAX] {
            let mut reader = Slow(&bytes, step);
            let mut next = || read_frame(&mut reader, MAX_TO_EXTENSION).unwrap();
            assert_eq!(next().unwrap(), b"{\"a\":1}");
            assert_eq!(next().unwrap(), long);
            assert_eq!(next().unwrap(), b"");
            assert_eq!(next().unwrap(), b"{\"b\":2}");
            assert!(next().is_none());
        }
    }

    #[test]
    fn oversized_and_truncated_frames_are_errors() {
        let mut bytes = Vec::from(((MAX_TO_EXTENSION + 1) as u32).to_le_bytes());
        bytes.extend_from_slice(b"rest");
        let error = read_frame(&mut &bytes[..], MAX_TO_EXTENSION).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);

        let whole = frames(&[b"{\"a\":1}"]);
        for cut in 1..whole.len() {
            let error = read_frame(&mut &whole[..cut], MAX_TO_EXTENSION).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof, "cut at {cut}");
        }
    }
}
