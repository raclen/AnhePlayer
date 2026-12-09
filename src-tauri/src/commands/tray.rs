//! 系统托盘播放控制。
//!
//! 托盘只广播既有的 `tauri-command` 指令，真正的播放/暂停、上一首、下一首
//! 仍由主窗口 trackPlayer 统一处理；这里不持有播放器实例，也不操作窗口焦点。

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{menu::MenuItem, AppHandle, Emitter, Manager, State, WebviewWindow, Wry};

pub const TRAY_ID: &str = "main-tray";
pub const PLAY_PAUSE_ID: &str = "tray-play-pause";
pub const PREVIOUS_ID: &str = "tray-previous";
pub const NEXT_ID: &str = "tray-next";

const COMMAND_EVENT: &str = "tauri-command";

#[derive(Default, Clone, Copy)]
pub struct TrayPlaybackStatus {
    pub has_track: bool,
    pub can_skip: bool,
    pub is_playing: bool,
}

/// 托盘菜单项句柄与播放可用态。
///
/// 初始全部禁用；主窗口 renderer 在 trackPlayer 恢复完成后调用
/// `tray_sync_playback` 对齐真实状态，避免启动早期的空动作。
pub struct TrayPlaybackMenu {
    play_pause: MenuItem<Wry>,
    previous: MenuItem<Wry>,
    next: MenuItem<Wry>,
    has_track: AtomicBool,
    can_skip: AtomicBool,
}

impl TrayPlaybackMenu {
    pub fn new(play_pause: MenuItem<Wry>, previous: MenuItem<Wry>, next: MenuItem<Wry>) -> Self {
        let menu = Self {
            play_pause,
            previous,
            next,
            has_track: AtomicBool::new(false),
            can_skip: AtomicBool::new(false),
        };
        menu.apply_enabled();
        menu
    }

    fn apply_enabled(&self) {
        let has_track = self.has_track.load(Ordering::Relaxed);
        let can_skip = has_track && self.can_skip.load(Ordering::Relaxed);
        let _ = self.play_pause.set_enabled(has_track);
        let _ = self.previous.set_enabled(can_skip);
        let _ = self.next.set_enabled(can_skip);
    }

    pub fn update(&self, status: TrayPlaybackStatus) {
        self.has_track.store(status.has_track, Ordering::Relaxed);
        self.can_skip.store(status.can_skip, Ordering::Relaxed);
        self.apply_enabled();

        let label = if !status.has_track {
            "播放/暂停"
        } else if status.is_playing {
            "暂停"
        } else {
            "播放"
        };
        let _ = self.play_pause.set_text(label);
    }

    fn has_track(&self) -> bool {
        self.has_track.load(Ordering::Relaxed)
    }

    fn can_skip(&self) -> bool {
        self.has_track() && self.can_skip.load(Ordering::Relaxed)
    }
}

fn emit_command(app: &AppHandle, command: &str) {
    let _ = app.emit(
        COMMAND_EVENT,
        serde_json::json!({
            "v": 1,
            "from": "tray",
            "command": command,
        }),
    );
}

/// 处理托盘播放控制菜单项；返回是否已处理。
pub fn handle_menu_event(app: &AppHandle, id: &str) -> bool {
    let Some(menu) = app.try_state::<TrayPlaybackMenu>() else {
        return false;
    };

    match id {
        PLAY_PAUSE_ID if menu.has_track() => {
            emit_command(app, "play/pause");
            true
        }
        PREVIOUS_ID if menu.can_skip() => {
            emit_command(app, "skip-previous");
            true
        }
        NEXT_ID if menu.can_skip() => {
            emit_command(app, "skip-next");
            true
        }
        _ => false,
    }
}

/// 同步托盘播放控制的可用态与曲名 tooltip。
///
/// 仅主窗口可调用，避免歌词/迷你窗口绕开 trackPlayer 的运行时状态。
#[tauri::command]
pub fn tray_sync_playback(
    window: WebviewWindow,
    menu: State<'_, TrayPlaybackMenu>,
    has_track: bool,
    can_skip: bool,
    is_playing: bool,
    title: Option<String>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅主窗口可以同步托盘播放状态".into());
    }

    menu.update(TrayPlaybackStatus {
        has_track,
        can_skip,
        is_playing,
    });

    if let Some(tray) = window.app_handle().tray_by_id(TRAY_ID) {
        let title = title
            .as_deref()
            .map(str::trim)
            .map(|value| {
                // Windows 托盘提示长度按 UTF-16 计，预留应用名前缀的位置。
                value
                    .chars()
                    .filter(|character| !character.is_control())
                    .take(54)
                    .collect::<String>()
            })
            .filter(|value| !value.is_empty());
        let tooltip = match title {
            Some(title) => format!("AnhePlayer - {title}"),
            None => "AnhePlayer".to_string(),
        };
        let _ = tray.set_tooltip(Some(tooltip));
    }

    Ok(())
}
