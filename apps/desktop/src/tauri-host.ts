import { getVersion } from "@tauri-apps/api/app";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { homeDir } from "@tauri-apps/api/path";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { openUrl as tauriOpenUrl, revealItemInDir as tauriReveal } from "@tauri-apps/plugin-opener";
import { relaunch as tauriRelaunch } from "@tauri-apps/plugin-process";
import { check as checkForUpdate } from "@tauri-apps/plugin-updater";

import type { FontFamily } from "./appearance";
import { isAllowedExternalUrl } from "./external-url";
import type {
  AgentBrowserStatus,
  AgentWatchMessage,
  AgentWatchSnapshot,
  ArtifactViewMessage,
  BrowserMessage,
  DesktopHost,
  FileAppList,
  TerminalMessage,
  UserBrowserStatus,
} from "./host";
import type { NotifyResult } from "./notify";
import { decodePickedImages } from "./picked-images";
import { isWindows } from "./platform";
import type { BackendMessage } from "./types";
import { asDesktopError } from "./transport";
import { parseRawChangelog } from "./versions";

export function createTauriHost(): DesktopHost {
  const paths = (globalThis as typeof globalThis & { __NOCTURNE_SESSION_PATHS__?: unknown })
    .__NOCTURNE_SESSION_PATHS__;
  const sessionPaths =
    typeof paths === "object" &&
    paths !== null &&
    "sessionsDir" in paths &&
    typeof paths.sessionsDir === "string" &&
    "plainWorkspace" in paths &&
    typeof paths.plainWorkspace === "string"
      ? { sessionsDir: paths.sessionsDir, plainWorkspace: paths.plainWorkspace }
      : undefined;
  return {
    sessionPaths,
    invoke: (cmd: string, args?: Record<string, unknown>) => invoke<unknown>(cmd, args),
    createChannel(onMessage) {
      const channel = new Channel<BackendMessage>();
      channel.onmessage = onMessage;
      return channel;
    },
    async openUrl(url: string): Promise<void> {
      if (!isAllowedExternalUrl(url)) return;
      await tauriOpenUrl(url);
    },
    // 经外壳命令：会直接执行的文件类型改为在资源管理器中显示（editor.rs）
    async openPath(path) {
      await invoke("open_with_default", { path });
    },
    revealItem: (path) => tauriReveal(path),
    terminals: {
      open({ shell, cwd, cols, rows }, onMessage) {
        const channel = new Channel<TerminalMessage>();
        channel.onmessage = onMessage;
        return invoke<number>("terminal_open", { shell, cwd, cols, rows, channel });
      },
      write: (id, data) => invoke("terminal_write", { id, data }),
      resize: (id, cols, rows) => invoke("terminal_resize", { id, cols, rows }),
      close: (id) => invoke("terminal_close", { id }),
      readClipboard: () => invoke<string>("terminal_read_clipboard"),
      writeClipboard: (text) => invoke("terminal_write_clipboard", { text }),
      loginShell: () => invoke<string | null>("terminal_login_shell"),
    },
    browsers: {
      create(url, bounds, onMessage) {
        const channel = new Channel<BrowserMessage>();
        channel.onmessage = onMessage;
        return invoke<number>("browser_create", { url, bounds, channel });
      },
      navigate: (id, url) => invoke("browser_navigate", { id, url }),
      layout: (id, bounds) => invoke("browser_layout", { id, bounds }),
      action: (id, action) => invoke("browser_action", { id, action }),
      async capture(id) {
        return new Uint8Array(await invoke<ArrayBuffer>("browser_capture", { id }));
      },
      destroy: (id) => invoke("browser_destroy", { id }),
      dataSizes: () => invoke<{ user: number; agent: number }>("browser_data_sizes"),
      clearData: (which) => invoke<number>("browser_data_clear", { which }),
      setDownloads: (ask, dir) =>
        invoke<{ defaultDir: string | null }>("browser_downloads_set", { ask, dir }),
    },
    artifactViews: {
      create(embedUrl, allowedOrigins, bounds, onMessage, closeOnEscape = false) {
        const channel = new Channel<ArtifactViewMessage>();
        channel.onmessage = onMessage;
        return invoke<number>("artifact_view_create", {
          embedUrl,
          allowedOrigins,
          bounds,
          channel,
          closeOnEscape,
        });
      },
      navigate: (id, embedUrl, allowedOrigins) =>
        invoke("artifact_view_navigate", { id, embedUrl, allowedOrigins }),
      setOrigins: (id, allowedOrigins) =>
        invoke("artifact_view_set_origins", { id, allowedOrigins }),
      layout: (id, bounds) => invoke("artifact_view_layout", { id, bounds }),
      async capture(id, purpose) {
        const thumbnail = purpose === "thumbnail";
        return new Uint8Array(
          await invoke<ArrayBuffer>("artifact_view_capture", { id, thumbnail }),
        );
      },
      clearSiteCookies: (origin) => invoke("artifact_view_clear_site_cookies", { origin }),
      destroy: (id) => invoke("artifact_view_destroy", { id }),
    },
    agentBrowser: {
      watch(onMessage) {
        const channel = new Channel<AgentWatchMessage>();
        channel.onmessage = onMessage;
        return invoke<AgentWatchSnapshot>("agent_browser_watch", { channel });
      },
      uiState: (ui) => invoke("agent_browser_ui_state", { ui }),
      presented: (input) => invoke("agent_browser_presented", input),
      control: (tabId, action) =>
        invoke<{ revision: number; state?: string }>("agent_browser_control", {
          tabId,
          action,
        }),
      dialog: (tabId, accept, text) =>
        invoke("agent_browser_dialog", { tabId, accept, text: text ?? null }),
      setEnabled: (enabled) => invoke<AgentBrowserStatus>("agent_browser_set_enabled", { enabled }),
      status: () => invoke<AgentBrowserStatus>("agent_browser_status"),
    },
    ...(isWindows()
      ? {
          userBrowser: {
            status: () => invoke<UserBrowserStatus[]>("user_browser_status"),
            consent: (browser) =>
              invoke<{ storeUrl: string | null }>("user_browser_consent", { browser }),
            openStore: async (browser, url) => {
              await invoke("user_browser_open_url", { browser, url });
            },
            setEnabled: async (browser, enabled) => {
              await invoke("user_browser_set_enabled", { browser, enabled });
            },
            siteIcon: (site) => invoke<string | null>("user_browser_site_icon", { site }),
            onChanged(handler) {
              let disposed = false;
              let stop: (() => void) | undefined;
              void listen("user-browser-changed", () => {
                handler();
              }).then((unlisten) => {
                if (disposed) unlisten();
                else stop = unlisten;
              });
              return () => {
                disposed = true;
                stop?.();
              };
            },
          },
        }
      : {}),
    async detectEditors() {
      try {
        return await invoke<{ vscode: boolean; cursor: boolean }>("detect_editors");
      } catch {
        return { vscode: false, cursor: false };
      }
    },
    // 读取失败时列表只剩「默认」，不出错误文字
    async listFonts() {
      try {
        return await invoke<FontFamily[]>("list_fonts");
      } catch {
        return [];
      }
    },
    async openInEditor(editor, path, line) {
      await invoke("open_in_editor", {
        editor,
        path,
        ...(line !== undefined ? { line } : {}),
      });
    },
    // 外壳的 { code, message } 包成 Error，前端顶栏下方的错误行直接显示中文 message
    fileApps: {
      async list(path) {
        try {
          return await invoke<FileAppList>("list_file_apps", { path });
        } catch (error) {
          throw asDesktopError(error);
        }
      },
      async open(path, id, line) {
        try {
          await invoke("open_file_with_app", {
            path,
            id,
            ...(line !== undefined ? { line } : {}),
          });
        } catch (error) {
          throw asDesktopError(error);
        }
      },
      ...(isWindows()
        ? {
            async openWithDialog(path: string) {
              try {
                await invoke("open_file_with_dialog", { path });
              } catch (error) {
                throw asDesktopError(error);
              }
            },
          }
        : {}),
    },
    pickFolder: () => openDialog({ directory: true, multiple: false }),
    pickExecutable: () =>
      openDialog({ multiple: false, filters: [{ name: "exe", extensions: ["exe"] }] }),
    async pickImages() {
      return decodePickedImages(await invoke<ArrayBuffer>("pick_files"));
    },
    async homeDir() {
      try {
        return await homeDir();
      } catch {
        return null;
      }
    },
    appVersion: () => getVersion(),
    async checkUpdate() {
      const update = await checkForUpdate();
      if (update === null) return null;
      return {
        version: update.version,
        notes: update.body ?? null,
        changelog: parseRawChangelog(update.rawJson.changelog),
        downloadAndInstall(onProgress) {
          let downloaded = 0;
          let total: number | undefined;
          return update.downloadAndInstall((event) => {
            if (onProgress === undefined) return;
            if (event.event === "Started") {
              downloaded = 0;
              total = event.data.contentLength;
              onProgress(0, total);
            } else if (event.event === "Progress") {
              downloaded += event.data.chunkLength;
              onProgress(downloaded, total);
            }
          });
        },
      };
    },
    relaunch: () => tauriRelaunch(),
    // 关闭请求（ADR-0070 §6）：外壳拦住关闭并问界面；有待发输入时界面先提醒
    onCloseRequested(handler) {
      let disposed = false;
      let unlisten: (() => void) | undefined;
      void listen("app-close-requested", () => {
        handler();
      }).then((off) => {
        if (disposed) off();
        else unlisten = off;
      });
      return () => {
        disposed = true;
        unlisten?.();
      };
    },
    quitApp: async () => {
      await invoke("app_close");
    },
    restartApp: async () => {
      await invoke("app_restart");
    },
    cancelQuit: async () => {
      await invoke("app_close_cancel");
    },
    note(line) {
      void invoke("app_note", { line }).catch(() => undefined);
    },
    // 外壳 WinRT toast：同一会话同 tag/group，新的替换旧的；失败降级成一条外壳日志
    async notify({ sessionId, title, body, sound }) {
      try {
        return await invoke<NotifyResult>("notify_show", { sessionId, title, body, sound });
      } catch (error) {
        return { shown: false, reason: "error", detail: String(error) };
      }
    },
    async dismissNotification(sessionId) {
      try {
        await invoke("notify_dismiss", { sessionId });
      } catch {
        // 撤通知失败无关紧要：窗口已切到该会话，历史里的旧通知会自然过期
      }
    },
    // 任务栏闪烁：Informational（只闪任务栏按钮，不闪整个窗口）——通知不是紧急
    // 错误，只是「回来看一眼」；Windows 上闪到窗口获得焦点为止
    async requestAttention() {
      try {
        await getCurrentWindow().requestUserAttention(UserAttentionType.Informational);
      } catch {
        // 非 Windows 或窗口已关闭：静默
      }
    },
    onNotificationActivated(handler) {
      let stop: (() => void) | undefined;
      void listen<string>("notify-activated", (event) => {
        handler(event.payload);
      }).then((unlisten) => {
        stop = unlisten;
      });
      return () => {
        stop?.();
      };
    },
    setComputerHotkey: (active) => invoke<boolean>("computer_set_hotkey", { active }),
    onComputerStopHotkey(handler) {
      let stop: (() => void) | undefined;
      void listen("computer-stop-hotkey", () => {
        handler();
      }).then((unlisten) => {
        stop = unlisten;
      });
      return () => {
        stop?.();
      };
    },
  };
}
