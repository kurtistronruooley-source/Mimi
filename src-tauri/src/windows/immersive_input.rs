//! Windows-only input bridge for immersive captions.
//!
//! The subtitle window remains click-through.  A low-level mouse hook only
//! consumes wheel events and left-button gestures that land in the caption
//! rectangle.  Short clicks are replayed with `SendInput`; a held gesture is
//! converted into selection events for the overlay WebView.  No text, keys or
//! global pointer history are retained.

use std::collections::VecDeque;
use std::ptr::null_mut;
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use windows_sys::Win32::Foundation::POINT;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_VIRTUALDESK, MOUSEINPUT,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetSystemMetrics, IsChild, PeekMessageW, SetWindowsHookExW,
    UnhookWindowsHookEx, WindowFromPoint, HHOOK, MSG, MSLLHOOKSTRUCT, PM_REMOVE,
    SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, WH_MOUSE_LL,
    WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE, WM_MOUSEWHEEL,
};

const HOLD_TO_SELECT: Duration = Duration::from_millis(450);
const MOVE_SLOP: i32 = 4;
const MAX_QUEUED_EVENTS: usize = 256;
const LLMHF_INJECTED: u32 = 0x00000001;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct ScreenRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

impl ScreenRect {
    fn from_tauri(window: &tauri::WebviewWindow) -> Option<Self> {
        let position = window.inner_position().ok()?;
        let size = window.inner_size().ok()?;
        Some(Self {
            left: position.x,
            top: position.y,
            right: position
                .x
                .saturating_add(size.width.min(i32::MAX as u32) as i32),
            bottom: position
                .y
                .saturating_add(size.height.min(i32::MAX as u32) as i32),
        })
    }

    fn contains(self, point: POINT) -> bool {
        point.x >= self.left && point.x < self.right && point.y >= self.top && point.y < self.bottom
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct NativeConfig {
    enabled: bool,
    selection_enabled: bool,
    overlay: ScreenRect,
    control_rect: ScreenRect,
    scale_milli: u32,
    control_hwnd: usize,
    speech_hwnd: usize,
    generation: u64,
}

#[derive(Clone, Copy)]
struct PendingGesture {
    point: POINT,
    started: Instant,
    moved: bool,
    long_press: bool,
    generation: u64,
}

#[derive(Clone, Copy)]
enum QueuedEvent {
    Wheel { delta_y: i32, point: POINT, generation: u64 },
    SelectionStart { point: POINT, generation: u64 },
    SelectionMove { point: POINT, generation: u64 },
    SelectionEnd { point: POINT, generation: u64 },
    ReplayClick { point: POINT },
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WheelPayload {
    delta_y: i32,
    x: f64,
    y: f64,
    generation: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SelectionPayload {
    x: f64,
    y: f64,
    generation: u64,
}

enum Command {
    Apply {
        app: AppHandle,
        config: NativeConfig,
    },
}

struct Runtime {
    command_tx: mpsc::Sender<Command>,
    config: Mutex<NativeConfig>,
    pending: Mutex<Option<PendingGesture>>,
    events: Mutex<VecDeque<QueuedEvent>>,
    app: Mutex<Option<AppHandle>>,
    blocked_until_rearm: Mutex<bool>,
}

fn enqueue(runtime: &Runtime, event: QueuedEvent) {
    let mut events = runtime.events.lock().unwrap();
    if events.len() >= MAX_QUEUED_EVENTS {
        // Mouse moves are replaceable previews. Preserve lifecycle/end events
        // by dropping the oldest preview first, and never let the queue grow
        // with an unbounded stream of pointer samples.
        if matches!(event, QueuedEvent::SelectionMove { .. }) {
            if let Some(index) = events
                .iter()
                .position(|queued| matches!(queued, QueuedEvent::SelectionMove { .. }))
            {
                events.remove(index);
            } else {
                return;
            }
        } else {
            events.pop_front();
        }
    }
    events.push_back(event);
}

static RUNTIME: OnceLock<Arc<Runtime>> = OnceLock::new();

fn runtime() -> Arc<Runtime> {
    RUNTIME
        .get_or_init(|| {
            let (command_tx, command_rx) = mpsc::channel();
            let runtime = Arc::new(Runtime {
                command_tx,
                config: Mutex::new(NativeConfig::default()),
                pending: Mutex::new(None),
                events: Mutex::new(VecDeque::new()),
                app: Mutex::new(None),
                blocked_until_rearm: Mutex::new(false),
            });
            let worker = Arc::clone(&runtime);
            let _ = thread::Builder::new()
                .name("mimi-immersive-input".into())
                .spawn(move || run_hook_loop(worker, command_rx));
            runtime
        })
        .clone()
}

/// Enable or disable the native observer.  This is called on Tauri's main
/// thread, so all window geometry is read before the command crosses to the
/// hook thread.
pub fn sync(app: &AppHandle, enabled: bool, selection_enabled: bool) {
    let config = build_config(app, enabled, selection_enabled);
    let rt = runtime();
    let _ = rt.command_tx.send(Command::Apply {
        app: app.clone(),
        config,
    });
}

/// Refresh geometry after a native move/resize without changing enablement.
pub fn refresh(app: &AppHandle) {
    let (enabled, selection_enabled) = RUNTIME
        .get()
        .and_then(|runtime| {
            runtime
                .config
                .lock()
                .ok()
                .map(|config| (config.enabled, config.selection_enabled))
        })
        .unwrap_or((false, false));
    if enabled {
        sync(app, true, selection_enabled);
    }
}

fn build_config(app: &AppHandle, enabled: bool, selection_enabled: bool) -> NativeConfig {
    let overlay = app
        .get_webview_window("overlay")
        .and_then(|window| ScreenRect::from_tauri(&window))
        .unwrap_or_default();
    let control_rect = app
        .get_webview_window("overlay-control")
        .filter(|window| window.is_visible().unwrap_or(false))
        .and_then(|window| ScreenRect::from_tauri(&window))
        .unwrap_or_default();
    let scale_milli = app
        .get_webview_window("overlay")
        .and_then(|window| window.scale_factor().ok())
        .map(|scale| (scale * 1000.0).round().clamp(250.0, 8000.0) as u32)
        .unwrap_or(1000);
    let hwnd = |label: &str| {
        app.get_webview_window(label)
            .and_then(|window| window.hwnd().ok())
            .map(|hwnd| hwnd.0 as usize)
            .unwrap_or_default()
    };
    NativeConfig {
        enabled,
        selection_enabled,
        overlay,
        control_rect,
        scale_milli,
        control_hwnd: hwnd("overlay-control"),
        speech_hwnd: hwnd("overlay-speech"),
        generation: 0,
    }
}

fn run_hook_loop(runtime: Arc<Runtime>, command_rx: mpsc::Receiver<Command>) {
    let mut hook: HHOOK = null_mut();
    let mut message = MSG::default();
    loop {
        while unsafe { PeekMessageW(&mut message, null_mut(), 0, 0, PM_REMOVE) } != 0 {
            // No application window is owned by this thread.  The hook only
            // needs a message queue, so there is intentionally no dispatch.
        }

        while let Ok(command) = command_rx.try_recv() {
            match command {
                Command::Apply { app, mut config } => {
                    let app_for_error = app.clone();
                    *runtime.app.lock().unwrap() = Some(app);
                    if !config.enabled {
                        *runtime.blocked_until_rearm.lock().unwrap() = false;
                    } else if *runtime.blocked_until_rearm.lock().unwrap() {
                        // A failed SendInput must not immediately reclaim the
                        // next click on every state publication. Require the
                        // user to leave and re-enter immersive mode first.
                        config.enabled = false;
                    }
                    let changed = {
                        let mut current = runtime.config.lock().unwrap();
                        let changed = current.enabled != config.enabled
                            || current.selection_enabled != config.selection_enabled
                            || current.overlay != config.overlay
                            || current.control_rect != config.control_rect
                            || current.scale_milli != config.scale_milli
                            || current.control_hwnd != config.control_hwnd
                            || current.speech_hwnd != config.speech_hwnd;
                        if changed {
                            config.generation = current.generation.wrapping_add(1).max(1);
                            *current = config;
                            *runtime.pending.lock().unwrap() = None;
                            runtime.events.lock().unwrap().clear();
                        } else {
                            config.generation = current.generation;
                        }
                        changed
                    };
                    if config.enabled && hook.is_null() {
                        hook = unsafe {
                            SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), null_mut(), 0)
                        };
                        if hook.is_null() {
                            *runtime.blocked_until_rearm.lock().unwrap() = true;
                            runtime.config.lock().unwrap().enabled = false;
                            tracing::warn!("immersive input unavailable label=hook_install_failed");
                            let _ = app_for_error.emit_to(
                                "overlay",
                                "immersive-input-error",
                                "hook_install_failed",
                            );
                        }
                    } else if !config.enabled && !hook.is_null() {
                        unsafe { UnhookWindowsHookEx(hook) };
                        hook = null_mut();
                    }
                    if changed && !config.enabled {
                        tracing::debug!("immersive input disabled");
                    }
                }
            }
        }

        let enabled = runtime.config.lock().unwrap().enabled && !hook.is_null();
        if !runtime.config.lock().unwrap().enabled && !hook.is_null() {
            unsafe { UnhookWindowsHookEx(hook) };
            hook = null_mut();
        }
        if enabled {
            process_gesture_timer(&runtime);
            drain_events(&runtime);
        }
        thread::sleep(Duration::from_millis(8));
    }
}

unsafe extern "system" fn mouse_proc(code: i32, wparam: usize, lparam: isize) -> isize {
    if code < 0 || lparam == 0 {
        return unsafe { CallNextHookEx(null_mut(), code, wparam, lparam) };
    }
    let Some(runtime) = RUNTIME.get() else {
        return unsafe { CallNextHookEx(null_mut(), code, wparam, lparam) };
    };
    let info = unsafe { &*(lparam as *const MSLLHOOKSTRUCT) };
    // Never capture or replay our own click injection.
    if info.flags & LLMHF_INJECTED != 0 {
        return unsafe { CallNextHookEx(null_mut(), code, wparam, lparam) };
    }
    let config = *runtime.config.lock().unwrap();
    if !config.enabled {
        return unsafe { CallNextHookEx(null_mut(), code, wparam, lparam) };
    }

    // Once a left-button gesture has started inside the caption, keep owning
    // its move/up sequence even if the pointer leaves the window. Otherwise a
    // release outside the overlay would strand the pending click and swallow
    // the next click as well.
    let pending_active = runtime.pending.lock().unwrap().is_some();
    let is_move_or_up = matches!(wparam as u32, WM_MOUSEMOVE | WM_LBUTTONUP);
    if pending_active && is_move_or_up {
        return match wparam as u32 {
            WM_MOUSEMOVE => {
                let mut pending = runtime.pending.lock().unwrap();
                if let Some(gesture) = pending.as_mut() {
                    if (info.pt.x - gesture.point.x).abs() > MOVE_SLOP
                        || (info.pt.y - gesture.point.y).abs() > MOVE_SLOP
                    {
                        gesture.moved = true;
                        if !gesture.long_press {
                            gesture.long_press = true;
                            enqueue(
                                runtime,
                                QueuedEvent::SelectionStart {
                                    point: gesture.point,
                                    generation: gesture.generation,
                                },
                            );
                        }
                    }
                    if gesture.long_press {
                        enqueue(
                            runtime,
                            QueuedEvent::SelectionMove {
                                point: info.pt,
                                generation: gesture.generation,
                            },
                        );
                    }
                    1
                } else {
                    unsafe { CallNextHookEx(null_mut(), code, wparam, lparam) }
                }
            }
            WM_LBUTTONUP => {
                let pending = runtime.pending.lock().unwrap().take();
                let Some(gesture) = pending else {
                    return unsafe { CallNextHookEx(null_mut(), code, wparam, lparam) };
                };
                if gesture.long_press {
                    enqueue(
                        runtime,
                        QueuedEvent::SelectionEnd {
                            point: info.pt,
                            generation: gesture.generation,
                        },
                    );
                } else {
                    enqueue(
                        runtime,
                        QueuedEvent::ReplayClick {
                            point: gesture.point,
                        },
                    );
                }
                1
            }
            _ => unreachable!(),
        };
    }
    if !config.overlay.contains(info.pt) || is_owned_surface(config, info.pt) {
        return unsafe { CallNextHookEx(null_mut(), code, wparam, lparam) };
    }

    match wparam as u32 {
        WM_MOUSEWHEEL => {
            let delta = ((info.mouseData >> 16) as i16) as i32;
            if delta != 0 {
                enqueue(
                    runtime,
                    QueuedEvent::Wheel {
                        delta_y: -delta,
                        point: info.pt,
                        generation: config.generation,
                    },
                );
            }
            1
        }
        WM_LBUTTONDOWN if config.selection_enabled => {
            *runtime.pending.lock().unwrap() = Some(PendingGesture {
                point: info.pt,
                started: Instant::now(),
                moved: false,
                long_press: false,
                generation: config.generation,
            });
            1
        }
        WM_MOUSEMOVE => unsafe { CallNextHookEx(null_mut(), code, wparam, lparam) },
        WM_LBUTTONUP => {
            // A down cannot reach this arm without a pending gesture, but
            // keep the fallback explicit for a hook race.
            unsafe { CallNextHookEx(null_mut(), code, wparam, lparam) }
        }
        _ => unsafe { CallNextHookEx(null_mut(), code, wparam, lparam) },
    }
}

fn is_owned_surface(config: NativeConfig, point: POINT) -> bool {
    if config.control_rect.contains(point) {
        return true;
    }
    let hit = unsafe { WindowFromPoint(point) } as usize;
    if hit == 0 {
        return false;
    }
    hit == config.control_hwnd
        || hit == config.speech_hwnd
        || (config.control_hwnd != 0 && unsafe { IsChild(config.control_hwnd as _, hit as _) } != 0)
        || (config.speech_hwnd != 0 && unsafe { IsChild(config.speech_hwnd as _, hit as _) } != 0)
}

fn process_gesture_timer(runtime: &Runtime) {
    let mut pending = runtime.pending.lock().unwrap();
    let Some(gesture) = pending.as_mut() else {
        return;
    };
    if gesture.long_press || gesture.started.elapsed() < HOLD_TO_SELECT {
        return;
    }
    gesture.long_press = true;
    enqueue(
        runtime,
        QueuedEvent::SelectionStart {
            point: gesture.point,
            generation: gesture.generation,
        },
    );
}

fn drain_events(runtime: &Runtime) {
    let app = runtime.app.lock().unwrap().clone();
    let Some(app) = app else { return };
    let events: Vec<_> = runtime.events.lock().unwrap().drain(..).collect();
    let config = *runtime.config.lock().unwrap();
    for event in events {
        match event {
            QueuedEvent::Wheel {
                delta_y,
                point,
                generation,
            } if generation == config.generation => {
                let _ = app.emit_to(
                    "overlay",
                    "immersive-wheel",
                    WheelPayload {
                        delta_y,
                        x: (point.x - config.overlay.left) as f64
                            / (config.scale_milli as f64 / 1000.0),
                        y: (point.y - config.overlay.top) as f64
                            / (config.scale_milli as f64 / 1000.0),
                        generation,
                    },
                );
            }
            QueuedEvent::SelectionStart { point, generation }
            | QueuedEvent::SelectionMove { point, generation }
            | QueuedEvent::SelectionEnd { point, generation }
                if generation == config.generation =>
            {
                let payload = SelectionPayload {
                    x: (point.x - config.overlay.left) as f64
                        / (config.scale_milli as f64 / 1000.0),
                    y: (point.y - config.overlay.top) as f64 / (config.scale_milli as f64 / 1000.0),
                    generation,
                };
                let event_name = match event {
                    QueuedEvent::SelectionStart { .. } => "immersive-selection-start",
                    QueuedEvent::SelectionMove { .. } => "immersive-selection-move",
                    _ => "immersive-selection-end",
                };
                let _ = app.emit_to("overlay", event_name, payload);
            }
            QueuedEvent::ReplayClick { point } if !replay_click(point) => {
                *runtime.blocked_until_rearm.lock().unwrap() = true;
                runtime.config.lock().unwrap().enabled = false;
                runtime.pending.lock().unwrap().take();
                runtime.events.lock().unwrap().clear();
                let _ = app.emit_to("overlay", "immersive-input-error", "send_input_failed");
            }
            _ => {}
        }
    }
}

fn replay_click(point: POINT) -> bool {
    let left = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    let top = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    let width = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) }.max(1);
    let height = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) }.max(1);
    let normalize = |value: i32, origin: i32, extent: i32| -> i32 {
        (((value - origin) as f64 * 65535.0 / (extent.saturating_sub(1).max(1)) as f64)
            .round()
            .clamp(0.0, 65535.0)) as i32
    };
    let x = normalize(point.x, left, width);
    let y = normalize(point.y, top, height);
    let flags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    let inputs = [
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: x,
                    dy: y,
                    mouseData: 0,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0x4D494D49,
                },
            },
        },
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: x,
                    dy: y,
                    mouseData: 0,
                    dwFlags: flags | MOUSEEVENTF_LEFTDOWN,
                    time: 0,
                    dwExtraInfo: 0x4D494D49,
                },
            },
        },
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: x,
                    dy: y,
                    mouseData: 0,
                    dwFlags: flags | MOUSEEVENTF_LEFTUP,
                    time: 0,
                    dwExtraInfo: 0x4D494D49,
                },
            },
        },
    ];
    let sent = unsafe {
        SendInput(
            inputs.len() as u32,
            inputs.as_ptr(),
            std::mem::size_of::<INPUT>() as i32,
        )
    };
    if sent != inputs.len() as u32 {
        tracing::debug!("immersive input replay failed label=send_input");
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rect_contains_uses_half_open_bounds() {
        let rect = ScreenRect {
            left: 10,
            top: 20,
            right: 30,
            bottom: 40,
        };
        assert!(rect.contains(POINT { x: 10, y: 20 }));
        assert!(!rect.contains(POINT { x: 30, y: 40 }));
    }

    #[test]
    fn hold_threshold_is_long_enough_to_preserve_clicks() {
        assert!(HOLD_TO_SELECT >= Duration::from_millis(400));
        assert!(HOLD_TO_SELECT <= Duration::from_millis(600));
    }
}
