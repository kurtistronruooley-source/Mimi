//! A clipped, button-only Windows companion. Never clip the caption window.
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

const LABEL: &str = "overlay-speech";
const MAX_BUTTONS: usize = 64;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ButtonRect {
    pub reference: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Layout {
    pub generation: u64,
    pub sequence: u64,
    pub viewport_width: f64,
    pub viewport_height: f64,
    pub pixel_ratio: f64,
    pub buttons: Vec<ButtonRect>,
}

#[derive(Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mode {
    enabled: bool,
    generation: u64,
}

#[derive(Default)]
struct Inner {
    mode: Mode,
    last_sequence: u64,
    layout: Option<Layout>,
    last_report: Option<std::time::Instant>,
}

#[derive(Default)]
pub struct SpeechLayerState(Mutex<Inner>);

impl Inner {
    fn invalidate(&mut self) {
        self.mode.generation += 1;
        self.last_sequence = 0;
        self.layout = None;
        self.last_report = None;
    }

    fn accept(&mut self, layout: Layout) -> Result<bool, String> {
        if !self.mode.enabled || layout.generation != self.mode.generation {
            return Ok(false);
        }
        if layout.sequence <= self.last_sequence {
            return Ok(false);
        }
        validate(&layout)?;
        self.last_sequence = layout.sequence;
        self.last_report = Some(std::time::Instant::now());
        let changed = self.layout.as_ref().is_none_or(|old| {
            old.buttons != layout.buttons
                || old.viewport_width != layout.viewport_width
                || old.viewport_height != layout.viewport_height
                || old.pixel_ratio != layout.pixel_ratio
        });
        if changed {
            self.layout = Some(layout);
        }
        Ok(changed)
    }
}

fn validate(layout: &Layout) -> Result<(), String> {
    let dimension = |n: f64| n.is_finite() && n > 0.0 && n <= 16384.0;
    if !dimension(layout.viewport_width)
        || !dimension(layout.viewport_height)
        || !layout.pixel_ratio.is_finite()
        || !(0.25..=8.0).contains(&layout.pixel_ratio)
        || layout.buttons.len() > MAX_BUTTONS
    {
        return Err("speech_layer_invalid_layout".into());
    }
    for button in &layout.buttons {
        let reference = button
            .reference
            .split_once(':')
            .is_some_and(|(source, at)| {
                matches!(source, "system" | "microphone")
                    && !at.is_empty()
                    && at.len() <= 20
                    && at.bytes().all(|c| c.is_ascii_digit())
                    && at.parse::<u64>().is_ok()
            });
        if !reference
            || !button.x.is_finite()
            || !button.y.is_finite()
            || !dimension(button.width)
            || !dimension(button.height)
            || button.width > 128.0
            || button.height > 128.0
            || button.x < 0.0
            || button.y < 0.0
            || button.x + button.width > layout.viewport_width + 0.5
            || button.y + button.height > layout.viewport_height + 0.5
        {
            return Err("speech_layer_invalid_layout".into());
        }
    }
    Ok(())
}

fn hide(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.hide();
    }
}

fn invalidate(app: &AppHandle) -> Mode {
    hide(app);
    let mode = {
        let state = app.state::<SpeechLayerState>();
        let mut inner = state.0.lock().unwrap();
        inner.invalidate();
        inner.mode
    };
    let _ = app.emit_to("overlay", "speech-layer-mode", mode);
    let _ = app.emit_to(LABEL, "speech-layer-layout", Option::<Layout>::None);
    mode
}

/// Called on the main thread by the existing presentation owner.
pub fn sync(app: &AppHandle, enabled: bool) {
    let enabled = cfg!(target_os = "windows") && enabled;
    let changed = {
        let state = app.state::<SpeechLayerState>();
        let mut inner = state.0.lock().unwrap();
        let changed = inner.mode.enabled != enabled;
        inner.mode.enabled = enabled;
        changed
    };
    if changed {
        invalidate(app);
        #[cfg(target_os = "windows")]
        if enabled && ensure_window(app).is_err() {
            hide(app);
            tracing::warn!("speech layer unavailable label=create_failed");
        }
    }
}

#[cfg(target_os = "windows")]
fn ensure_window(app: &AppHandle) -> Result<(), String> {
    if app.get_webview_window(LABEL).is_some() {
        return Ok(());
    }
    let parent = app
        .get_webview_window("overlay")
        .ok_or("speech_layer_parent_missing")?;
    tauri::WebviewWindowBuilder::new(app, LABEL, tauri::WebviewUrl::App("index.html".into()))
        .title(super::dev_title("Teacher Cui · 朗读按钮"))
        .inner_size(1.0, 1.0)
        .transparent(true)
        .decorations(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .focused(false)
        .focusable(false)
        .visible(false)
        .parent(&parent)
        .map_err(|_| "speech_layer_parent_missing")?
        .build()
        .map_err(|_| "speech_layer_create_failed")?;
    Ok(())
}

fn same_viewport(app: &AppHandle, layout: &Layout) -> bool {
    app.get_webview_window("overlay")
        .and_then(|window| window.inner_size().ok())
        .is_some_and(|size| {
            (size.width as f64 - layout.viewport_width * layout.pixel_ratio).abs() <= 2.0
                && (size.height as f64 - layout.viewport_height * layout.pixel_ratio).abs() <= 2.0
        })
}

/// Owned Windows windows do not follow their owner automatically.
#[cfg(target_os = "windows")]
pub fn follow(app: &AppHandle, dpi_changed: bool) {
    if dpi_changed {
        invalidate(app);
        return;
    }
    let layout = app
        .state::<SpeechLayerState>()
        .0
        .lock()
        .unwrap()
        .layout
        .clone();
    if let Some(layout) = layout {
        if !same_viewport(app, &layout) {
            invalidate(app);
        } else if let (Some(parent), Some(layer)) = (
            app.get_webview_window("overlay"),
            app.get_webview_window(LABEL),
        ) {
            if parent
                .inner_position()
                .and_then(|position| layer.set_position(position))
                .is_err()
            {
                invalidate(app);
            }
        }
    }
}

#[cfg(target_os = "windows")]
pub fn install_watchdog(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            let expired = {
                let state = app.state::<SpeechLayerState>();
                let inner = state.0.lock().unwrap();
                inner
                    .last_report
                    .is_some_and(|at| at.elapsed().as_millis() > 1500)
            };
            if expired {
                let app_on_main = app.clone();
                let _ = app.run_on_main_thread(move || {
                    let expired = {
                        let state = app_on_main.state::<SpeechLayerState>();
                        let inner = state.0.lock().unwrap();
                        inner
                            .last_report
                            .is_some_and(|at| at.elapsed().as_millis() > 1500)
                    };
                    if expired {
                        invalidate(&app_on_main);
                    }
                });
            }
        }
    });
}

async fn on_main<T: Send + 'static>(
    app: AppHandle,
    action: impl FnOnce(&AppHandle) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let app_on_main = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.send(action(&app_on_main));
    })
    .map_err(|_| "speech_layer_dispatch_failed")?;
    rx.await.map_err(|_| "speech_layer_dispatch_failed")?
}

#[tauri::command]
pub async fn speech_layer_begin(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Result<Mode, String> {
    if window.label() != "overlay" {
        return Err("speech_layer_wrong_window".into());
    }
    on_main(app, |app| Ok(invalidate(app))).await
}

#[tauri::command]
pub async fn speech_layer_report(
    app: AppHandle,
    window: tauri::WebviewWindow,
    layout: Layout,
) -> Result<(), String> {
    if window.label() != "overlay" {
        return Err("speech_layer_wrong_window".into());
    }
    on_main(app, move |app| {
        let result = app
            .state::<SpeechLayerState>()
            .0
            .lock()
            .unwrap()
            .accept(layout);
        match result {
            Ok(true) => {
                hide(app);
                let layout = app
                    .state::<SpeechLayerState>()
                    .0
                    .lock()
                    .unwrap()
                    .layout
                    .clone();
                if layout
                    .as_ref()
                    .is_some_and(|layout| same_viewport(app, layout))
                {
                    app.emit_to(LABEL, "speech-layer-layout", layout)
                        .map_err(|_| "speech_layer_emit_failed".to_string())?;
                } else {
                    invalidate(app);
                }
                Ok(())
            }
            Ok(false) => Ok(()),
            Err(error) => {
                invalidate(app);
                Err(error)
            }
        }
    })
    .await
}

#[tauri::command]
pub fn speech_layer_ready(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Result<Option<Layout>, String> {
    if window.label() != LABEL {
        return Err("speech_layer_wrong_window".into());
    }
    Ok(app
        .state::<SpeechLayerState>()
        .0
        .lock()
        .unwrap()
        .layout
        .clone())
}

#[tauri::command]
pub async fn speech_layer_commit(
    app: AppHandle,
    window: tauri::WebviewWindow,
    generation: u64,
    sequence: u64,
) -> Result<(), String> {
    if window.label() != LABEL {
        return Err("speech_layer_wrong_window".into());
    }
    on_main(app, move |app| {
        let layout = {
            let state = app.state::<SpeechLayerState>();
            let inner = state.0.lock().unwrap();
            if !inner.mode.enabled {
                return Ok(());
            }
            inner
                .layout
                .clone()
                .filter(|layout| layout.generation == generation && layout.sequence == sequence)
        };
        if let Some(layout) = layout {
            #[cfg(target_os = "windows")]
            if apply_region(app, &layout).is_err() {
                invalidate(app);
                return Err("speech_layer_region_failed".into());
            }
            #[cfg(not(target_os = "windows"))]
            let _ = layout;
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub fn speech_layer_error(
    app: AppHandle,
    window: tauri::WebviewWindow,
    reference: String,
) -> Result<(), String> {
    if window.label() != LABEL || reference.len() > 32 {
        return Err("speech_layer_wrong_window".into());
    }
    app.emit_to("overlay", "speech-layer-error", reference)
        .map_err(|_| "speech_layer_emit_failed".into())
}

#[cfg(target_os = "windows")]
fn apply_region(app: &AppHandle, layout: &Layout) -> Result<(), ()> {
    use windows::Win32::Graphics::Gdi::{
        CombineRgn, CreateRectRgn, DeleteObject, SetWindowRgn, RGN_OR,
    };
    if !same_viewport(app, layout) {
        return Err(());
    }
    let parent = app.get_webview_window("overlay").ok_or(())?;
    let layer = app.get_webview_window(LABEL).ok_or(())?;
    if !parent.is_visible().unwrap_or(false) || layout.buttons.is_empty() {
        hide(app);
        return Ok(());
    }
    layer
        .set_position(parent.inner_position().map_err(|_| ())?)
        .map_err(|_| ())?;
    layer
        .set_size(parent.inner_size().map_err(|_| ())?)
        .map_err(|_| ())?;
    let hwnd = layer.hwnd().map_err(|_| ())?;
    unsafe {
        let region = CreateRectRgn(0, 0, 0, 0);
        if region.0.is_null() {
            return Err(());
        }
        for button in &layout.buttons {
            let r = physical_rect(button, layout.pixel_ratio);
            let part = CreateRectRgn(r[0], r[1], r[2], r[3]);
            if part.0.is_null() {
                let _ = DeleteObject(region.into());
                return Err(());
            }
            let combined = CombineRgn(Some(region), Some(region), Some(part), RGN_OR);
            let _ = DeleteObject(part.into());
            if combined.0 == 0 {
                let _ = DeleteObject(region.into());
                return Err(());
            }
        }
        if SetWindowRgn(windows::Win32::Foundation::HWND(hwnd.0), Some(region), true) == 0 {
            let _ = DeleteObject(region.into());
            return Err(());
        }
        // Windows owns the HRGN after SetWindowRgn succeeds.
    }
    layer.show().map_err(|_| ())?;
    Ok(())
}

#[cfg(any(target_os = "windows", test))]
fn physical_rect(button: &ButtonRect, ratio: f64) -> [i32; 4] {
    [
        (button.x * ratio).ceil() as i32,
        (button.y * ratio).ceil() as i32,
        ((button.x + button.width) * ratio).floor() as i32,
        ((button.y + button.height) * ratio).floor() as i32,
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn companion_capability_has_no_settings_credentials_or_session_admission() {
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../../capabilities/overlay-speech.json")).unwrap();
        assert_eq!(capability["windows"], serde_json::json!([LABEL]));
        assert_eq!(
            capability["permissions"],
            serde_json::json!([
                "core:event:allow-listen",
                "core:event:allow-unlisten",
                "app-overlay-speech"
            ])
        );
        let permission = include_str!("../../permissions/app.toml")
            .split("[[permission]]")
            .find(|entry| entry.contains("identifier = \"app-overlay-speech\""))
            .unwrap();
        for command in [
            "speech_layer_ready",
            "speech_layer_commit",
            "speech_layer_error",
            "speech_play",
        ] {
            assert!(permission.contains(&format!("\"{command}\"")));
            assert!(include_str!("../lib.rs").contains(&format!("::{command},")));
        }
        for command in [
            "settings_get",
            "profile_reveal_credential",
            "session_start",
            "authorization_status",
            "settings_save",
        ] {
            assert!(!permission.contains(&format!("\"{command}\"")));
        }
        let baseline: serde_json::Value =
            serde_json::from_str(include_str!("../../capabilities/default.json")).unwrap();
        assert!(!baseline["windows"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!(LABEL)));
    }
    fn layout() -> Layout {
        Layout {
            generation: 1,
            sequence: 1,
            viewport_width: 640.0,
            viewport_height: 480.0,
            pixel_ratio: 1.25,
            buttons: vec![ButtonRect {
                reference: "system:42".into(),
                x: 100.5,
                y: 200.25,
                width: 28.0,
                height: 28.0,
            }],
        }
    }
    #[test]
    fn region_contains_only_button_pixels_and_rounds_inwards() {
        assert_eq!(
            physical_rect(&layout().buttons[0], 1.25),
            [126, 251, 160, 285]
        );
    }
    #[test]
    fn rejects_unbounded_nonfinite_and_outside_rectangles() {
        let mut invalid = layout();
        invalid.buttons[0].x = f64::NAN;
        assert!(validate(&invalid).is_err());
        invalid = layout();
        invalid.buttons[0].y = 479.0;
        assert!(validate(&invalid).is_err());
        invalid = layout();
        invalid.buttons[0].reference = "caption text".into();
        assert!(validate(&invalid).is_err());
        invalid = layout();
        invalid.buttons = vec![invalid.buttons[0].clone(); 65];
        assert!(validate(&invalid).is_err());
        assert!(validate(&layout()).is_ok());
    }
    #[test]
    fn lifecycle_rejects_stale_generations_and_sequences_without_reviving_buttons() {
        let mut inner = Inner::default();
        inner.mode.enabled = true;
        inner.invalidate();
        assert!(inner.accept(layout()).unwrap());
        assert!(!inner.accept(layout()).unwrap());
        let mut heartbeat = layout();
        heartbeat.sequence = 2;
        assert!(!inner.accept(heartbeat).unwrap());
        assert_eq!(inner.layout.as_ref().unwrap().sequence, 1);
        inner.invalidate();
        assert!(!inner.accept(layout()).unwrap());
        assert!(inner.layout.is_none());
        let mut new = layout();
        new.generation = 2;
        new.buttons.clear();
        assert!(inner.accept(new).unwrap());
        assert!(inner.layout.as_ref().unwrap().buttons.is_empty());
        inner.mode.enabled = false;
        inner.invalidate();
        let mut late = layout();
        late.generation = 3;
        assert!(!inner.accept(late).unwrap());
        assert!(inner.layout.is_none());
    }
}
