//! 本机程序的安置与登记（ADR-0155 第 3 节）。
//!
//! 安装目录里的程序只是原件：浏览器运行期间本机程序一直在，直接登记原件会让 Nocturne
//! 更新时文件被占用。启用时复制到用户本地数据目录下按版本命名的文件夹，登记指向那里。

use super::env::Env;
use super::Kind;
use serde_json::json;
use std::path::{Path, PathBuf};

pub const HOST_EXE: &str = "nocturne-browser-host.exe";

pub struct Install {
    /// 随包的原件
    pub source: PathBuf,
    /// 各版本文件夹的上级目录
    pub root: PathBuf,
    pub version: String,
    /// 登记名（正式版与开发版不同）
    pub name: &'static str,
    /// 允许连接的扩展 ID
    pub extensions: Vec<String>,
    pub pipe: String,
    /// Nocturne 自己的程序：本机程序核对管道服务端、点扩展图标时启动它
    pub app: PathBuf,
}

pub fn registry_key(kind: Kind, name: &str) -> String {
    format!(r"{}\NativeMessagingHosts\{name}", kind.registry_root())
}

/// 内容不同才写，避免每次启动都改文件。
fn write_if_changed(path: &Path, content: &[u8]) -> Result<(), String> {
    if std::fs::read(path).is_ok_and(|old| old == content) {
        return Ok(());
    }
    std::fs::write(path, content).map_err(|error| format!("无法写入 {}：{error}", path.display()))
}

impl Install {
    /// 版本文件夹：版本号后面带内容摘要，开发版同一版本号重新编译后也换文件夹。
    fn directory(&self, program: &[u8]) -> PathBuf {
        let digest = program
            .iter()
            .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3)
            });
        self.root.join(format!("{}-{digest:016x}", self.version))
    }

    /// 复制程序，写好登记文件，返回登记文件的位置。
    pub fn place(&self) -> Result<PathBuf, String> {
        let program = std::fs::read(&self.source)
            .map_err(|error| format!("找不到本机程序 {}：{error}", self.source.display()))?;
        let dir = self.directory(&program);
        std::fs::create_dir_all(&dir)
            .map_err(|error| format!("无法创建 {}：{error}", dir.display()))?;
        let exe = dir.join(HOST_EXE);
        write_if_changed(&exe, &program)?;
        let config = json!({ "pipe": self.pipe, "app": self.app });
        write_if_changed(&dir.join("config.json"), config.to_string().as_bytes())?;
        let manifest = json!({
            "name": self.name,
            "description": "Nocturne",
            "path": exe,
            "type": "stdio",
            "allowed_origins": self
                .extensions
                .iter()
                .map(|id| format!("chrome-extension://{id}/"))
                .collect::<Vec<_>>(),
        });
        let path = dir.join("manifest.json");
        write_if_changed(&path, format!("{manifest:#}").as_bytes())?;
        self.prune(&dir);
        Ok(path)
    }

    /// 删掉不再占用的旧版本；还在运行的留到下次。
    fn prune(&self, current: &Path) {
        for entry in std::fs::read_dir(&self.root)
            .into_iter()
            .flatten()
            .flatten()
        {
            let dir = entry.path();
            if dir == current || !dir.is_dir() {
                continue;
            }
            let exe = dir.join(HOST_EXE);
            if !exe.exists() || std::fs::remove_file(&exe).is_ok() {
                let _ = std::fs::remove_dir_all(&dir);
            }
        }
    }

    pub fn register(&self, env: &dyn Env, kind: Kind) -> Result<(), String> {
        let manifest = self.place()?;
        let manifest = manifest.to_string_lossy();
        let key = registry_key(kind, self.name);
        if env.read_key(&key).as_deref() == Some(&*manifest) {
            return Ok(());
        }
        env.write_key(&key, &manifest)
            .map_err(|error| format!("无法写入登记：{error}"))
    }

    pub fn unregister(&self, env: &dyn Env, kind: Kind) {
        env.delete_key(&registry_key(kind, self.name));
    }
}
