use serde::Deserialize;
use tauri::WebviewWindow;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaState {
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    duration: Option<f64>,
    status: String,
    position: Option<f64>,
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod native {
    use super::MediaState;
    use souvlaki::{
        MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, MediaPosition,
        PlatformConfig,
    };
    use std::{cell::RefCell, time::Duration};
    use tauri::{AppHandle, Emitter};

    #[cfg(target_os = "macos")]
    #[link(name = "MediaPlayer", kind = "framework")]
    extern "C" {}

    // 命令与状态都在系统主线程消费；不向媒体键后端传递文件路径或音源地址。
    thread_local! {
        static CONTROLS: RefCell<Option<MediaControls>> = const { RefCell::new(None) };
    }

    pub fn init(app: &AppHandle) {
        #[cfg(target_os = "linux")]
        if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_none() {
            return;
        }

        let Ok(mut controls) = MediaControls::new(PlatformConfig {
            dbus_name: "AnhePlayer",
            display_name: "AnhePlayer",
            hwnd: None,
        }) else {
            return;
        };
        let app = app.clone();
        if let Err(error) = controls.attach(move |event| {
            let (action, position) = match event {
                MediaControlEvent::Play => ("play", None),
                MediaControlEvent::Pause | MediaControlEvent::Stop => ("pause", None),
                MediaControlEvent::Toggle => ("toggle", None),
                MediaControlEvent::Next => ("next", None),
                MediaControlEvent::Previous => ("previous", None),
                MediaControlEvent::SetPosition(position) => {
                    ("seek", Some(position.0.as_secs_f64()))
                }
                _ => return,
            };
            let _ = app.emit_to(
                "main",
                "desktop-media-command",
                serde_json::json!({
                    "action": action,
                    "position": position,
                }),
            );
        }) {
            log::warn!("[media] 未能注册系统媒体控制：{error}");
            return;
        }
        CONTROLS.with(|slot| *slot.borrow_mut() = Some(controls));
    }

    fn duration(value: Option<f64>) -> Option<Duration> {
        value.and_then(|seconds| Duration::try_from_secs_f64(seconds).ok())
    }

    pub fn update(state: MediaState) {
        CONTROLS.with(|slot| {
            let mut slot = slot.borrow_mut();
            let Some(controls) = slot.as_mut() else {
                return;
            };
            let _ = controls.set_metadata(MediaMetadata {
                title: state.title.as_deref(),
                artist: state.artist.as_deref(),
                album: state.album.as_deref(),
                duration: duration(state.duration),
                ..Default::default()
            });
            let progress = duration(state.position).map(MediaPosition);
            let _ = controls.set_playback(match state.status.as_str() {
                "playing" => MediaPlayback::Playing { progress },
                "paused" => MediaPlayback::Paused { progress },
                _ => MediaPlayback::Stopped,
            });
        });
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub use native::init;

#[tauri::command]
pub fn desktop_media_update(window: WebviewWindow, state: MediaState) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅主窗口可以更新系统播放状态".into());
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    window
        .run_on_main_thread(move || native::update(state))
        .map_err(|error| error.to_string())?;
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let _ = state;
    Ok(())
}
