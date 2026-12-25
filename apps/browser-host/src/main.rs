//! 由浏览器启动。同目录的 config.json 给出管道名和 Nocturne 程序的位置，由外壳写入。
#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
fn main() {
    use nocturne_browser_host::{pipe, relay};
    use std::path::PathBuf;
    use std::process::{Command, Stdio};
    use std::time::Duration;

    let config = || -> Option<(String, PathBuf)> {
        let path = std::env::current_exe().ok()?.with_file_name("config.json");
        let value: serde_json::Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
        Some((
            value["pipe"].as_str()?.to_string(),
            PathBuf::from(value["app"].as_str()?),
        ))
    };
    let Some((name, app)) = config() else {
        std::process::exit(1);
    };
    let server = app.clone();
    relay::run(
        std::io::stdin().lock(),
        std::io::stdout(),
        move || {
            // 核对管道另一端就是登记时的 Nocturne：别的程序抢先建了同名管道时不连
            let stream = pipe::connect(&name).ok()?;
            if !stream
                .server_image()
                .is_some_and(|image| pipe::same_file(&image, &server))
            {
                return None;
            }
            Some((Box::new(stream.clone()) as _, Box::new(stream) as _))
        },
        move || {
            let _ = Command::new(&app)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        },
        Duration::from_secs(1),
    );
}

#[cfg(not(windows))]
fn main() {}
