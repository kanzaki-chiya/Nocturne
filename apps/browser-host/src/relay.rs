//! 转发循环：浏览器的标准输入输出 ↔ Nocturne 的管道。
//!
//! 只转发整帧，不解析网页内容，不写日志。自己只产生一种消息：告诉扩展现在有没有连上
//! Nocturne；自己只看懂一种消息：没连上时扩展请求打开 Nocturne。

use crate::frame::{read_frame, write_frame, MAX_FROM_EXTENSION, MAX_TO_EXTENSION};
use std::io::{Read, Write};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

pub type PipeEnds = (Box<dyn Read + Send>, Box<dyn Write + Send>);

/// 连上 Nocturne 时发给扩展，扩展据此重新 hello。
pub const CONNECTED: &[u8] = br#"{"type":"host","connected":true}"#;
/// 与 Nocturne 的连接断开（或启动时还没连上）。
pub const DISCONNECTED: &[u8] = br#"{"type":"host","connected":false}"#;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 扩展的请求：打开 Nocturne（用户点了扩展图标）。
fn is_open_app(body: &[u8]) -> bool {
    // 正常的转发消息很大，先按长度排除
    body.len() < 256
        && serde_json::from_slice::<serde_json::Value>(body)
            .is_ok_and(|value| value["type"] == "open_app")
}

/// 跑到浏览器关掉标准输入为止。`connect` 试着连一次 Nocturne，`launch` 启动 Nocturne。
pub fn run(
    mut stdin: impl Read,
    stdout: impl Write + Send + 'static,
    connect: impl Fn() -> Option<PipeEnds> + Send + 'static,
    launch: impl Fn(),
    retry: Duration,
) {
    let stdout = Arc::new(Mutex::new(stdout));
    let pipe: Arc<Mutex<Option<Box<dyn Write + Send>>>> = Arc::default();
    {
        let stdout = Arc::clone(&stdout);
        let pipe = Arc::clone(&pipe);
        std::thread::spawn(move || {
            let mut told_down = false;
            loop {
                if let Some((mut reader, writer)) = connect() {
                    *lock(&pipe) = Some(writer);
                    told_down = false;
                    if write_frame(&mut *lock(&stdout), CONNECTED).is_err() {
                        return;
                    }
                    while let Ok(Some(body)) = read_frame(&mut reader, MAX_TO_EXTENSION) {
                        if write_frame(&mut *lock(&stdout), &body).is_err() {
                            return;
                        }
                    }
                    *lock(&pipe) = None;
                }
                if !told_down {
                    told_down = true;
                    if write_frame(&mut *lock(&stdout), DISCONNECTED).is_err() {
                        return;
                    }
                }
                std::thread::sleep(retry);
            }
        });
    }
    while let Ok(Some(body)) = read_frame(&mut stdin, MAX_FROM_EXTENSION) {
        let mut pipe = lock(&pipe);
        match pipe.as_mut() {
            // 写失败说明 Nocturne 刚退出：读的一边会发现并重连，这条消息作废
            Some(writer) => drop(write_frame(writer, &body)),
            None if is_open_app(&body) => launch(),
            None => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc::{channel, Receiver, Sender};
    use std::time::Instant;

    struct ChannelReader(Receiver<Vec<u8>>, Vec<u8>);
    impl Read for ChannelReader {
        fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
            while self.1.is_empty() {
                match self.0.recv() {
                    Ok(bytes) => self.1 = bytes,
                    Err(_) => return Ok(0),
                }
            }
            let count = out.len().min(self.1.len());
            out[..count].copy_from_slice(&self.1[..count]);
            self.1.drain(..count);
            Ok(count)
        }
    }
    struct ChannelWriter(Sender<Vec<u8>>);
    impl Write for ChannelWriter {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0
                .send(bytes.to_vec())
                .map_err(|_| std::io::ErrorKind::BrokenPipe)?;
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    fn reader(rx: Receiver<Vec<u8>>) -> ChannelReader {
        ChannelReader(rx, Vec::new())
    }
    fn framed(body: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        write_frame(&mut out, body).unwrap();
        out
    }
    const WAIT: Duration = Duration::from_secs(5);

    #[test]
    fn waits_for_nocturne_relays_both_ways_and_reconnects() {
        let (stdin_tx, stdin_rx) = channel();
        let (stdout_tx, stdout_rx) = channel();
        let (ends_tx, ends_rx) = channel::<PipeEnds>();
        let launches = Arc::new(AtomicUsize::new(0));
        let counted = Arc::clone(&launches);
        let done = std::thread::spawn(move || {
            run(
                reader(stdin_rx),
                ChannelWriter(stdout_tx),
                move || ends_rx.try_recv().ok(),
                move || {
                    counted.fetch_add(1, Ordering::SeqCst);
                },
                Duration::from_millis(10),
            )
        });
        let next = || stdout_rx.recv_timeout(WAIT).unwrap();
        // Nocturne 不在：只说一次没连上，继续等
        assert_eq!(next(), framed(DISCONNECTED));
        stdin_tx.send(framed(br#"{"type":"hello"}"#)).unwrap();
        stdin_tx.send(framed(br#"{"type":"open_app"}"#)).unwrap();
        let started = Instant::now();
        while launches.load(Ordering::SeqCst) == 0 && started.elapsed() < WAIT {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(launches.load(Ordering::SeqCst), 1);
        assert!(stdout_rx.recv_timeout(Duration::from_millis(80)).is_err());

        for round in 0..2 {
            let (to_host, from_app) = channel();
            let (to_app, from_host) = channel();
            ends_tx
                .send((Box::new(reader(from_app)), Box::new(ChannelWriter(to_app))))
                .unwrap();
            assert_eq!(next(), framed(CONNECTED), "round {round}");
            // 没连上时发的消息不补发，连上后的原样转发；半条和多条都拼得回来
            let one = framed(br#"{"type":"req","id":1}"#);
            let two = framed(br#"{"type":"req","id":2}"#);
            to_host.send(one[..3].to_vec()).unwrap();
            to_host.send([&one[3..], &two[..]].concat()).unwrap();
            assert_eq!(next(), one);
            assert_eq!(next(), two);
            stdin_tx.send(framed(br#"{"type":"open_app"}"#)).unwrap();
            assert_eq!(
                from_host.recv_timeout(WAIT).unwrap(),
                framed(br#"{"type":"open_app"}"#)
            );
            assert_eq!(launches.load(Ordering::SeqCst), 1);
            drop(to_host);
            assert_eq!(next(), framed(DISCONNECTED));
            // 断开后写的一端也要释放，否则 Nocturne 那边看不到断开
            assert!(from_host.recv_timeout(WAIT).is_err());
        }

        // 浏览器关掉标准输入：主循环返回，进程随之退出
        drop(stdin_tx);
        done.join().unwrap();
    }

    #[test]
    fn oversized_message_drops_the_connection_instead_of_forwarding() {
        let (stdin_tx, stdin_rx) = channel::<Vec<u8>>();
        let (stdout_tx, stdout_rx) = channel();
        let bytes = Vec::from(((MAX_TO_EXTENSION + 1) as u32).to_le_bytes());
        let ends = Mutex::new(Some((
            Box::new(std::io::Cursor::new(bytes)) as Box<dyn Read + Send>,
            Box::new(std::io::sink()) as Box<dyn Write + Send>,
        )));
        std::thread::spawn(move || {
            run(
                reader(stdin_rx),
                ChannelWriter(stdout_tx),
                move || lock(&ends).take(),
                || {},
                Duration::from_millis(10),
            )
        });
        assert_eq!(stdout_rx.recv_timeout(WAIT).unwrap(), framed(CONNECTED));
        assert_eq!(stdout_rx.recv_timeout(WAIT).unwrap(), framed(DISCONNECTED));
        drop(stdin_tx);
    }
}
