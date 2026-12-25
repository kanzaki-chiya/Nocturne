//! 扩展与桌面外壳之间的本机程序（ADR-0155 第 3 节）。分帧和命名管道也给外壳用。

pub mod frame;
#[cfg(windows)]
pub mod pipe;
pub mod relay;
