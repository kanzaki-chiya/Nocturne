//! 用户浏览器（ADR-0155）目前只支持 Windows：其他平台上接口都在，但没有可用的浏览器。

pub mod commands {
    #[tauri::command]
    pub async fn user_browser_status() -> Vec<()> {
        Vec::new()
    }

    #[tauri::command]
    pub async fn user_browser_consent(browser: String) -> Result<(), String> {
        let _ = browser;
        Err("只支持 Windows".into())
    }

    #[tauri::command]
    pub async fn user_browser_set_enabled(browser: String, enabled: bool) -> Result<(), String> {
        let _ = (browser, enabled);
        Err("只支持 Windows".into())
    }

    #[tauri::command]
    pub async fn user_browser_site_icon(site: String) -> Option<String> {
        let _ = site;
        None
    }

    #[tauri::command]
    pub async fn user_browser_open_url(browser: String, url: String) -> Result<(), String> {
        let _ = (browser, url);
        Err("只支持 Windows".into())
    }
}
