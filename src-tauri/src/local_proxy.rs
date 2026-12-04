//! App-scoped local proxy sidecar manager (Windows 1.3.5+).
//! Runs a bundled `mihomo` binary bound strictly to `127.0.0.1:<ephemeral-port>`
//! with no TUN and no OS system-proxy changes, routing ONLY Google Gemini Live
//! and Azure TTS traffic through the single fastest node issued by the license server.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyStatusSnapshot {
    /// "inactive" | "starting" | "connected" | "error"
    pub state: &'static str,
    pub delay_ms: Option<u64>,
    pub error: Option<&'static str>,
}

impl Default for ProxyStatusSnapshot {
    fn default() -> Self {
        Self {
            state: "inactive",
            delay_ms: None,
            error: None,
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyFallbackNode {
    pub name: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub delay_ms: u64,
    pub node: serde_json::Value,
}

impl ProxyFallbackNode {
    pub fn is_valid(&self) -> bool {
        !self.name.trim().is_empty()
            && self.name.len() <= 200
            && self.node.is_object()
            && self
                .node
                .get("server")
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.trim().is_empty())
            && self
                .node
                .get("type")
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.trim().is_empty())
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyNodePayload {
    pub version: u64,
    pub name: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub delay_ms: u64,
    pub node: serde_json::Value,
    #[serde(default)]
    pub fallback_nodes: Vec<ProxyFallbackNode>,
}

impl ProxyNodePayload {
    pub fn is_valid(&self) -> bool {
        self.version > 0
            && !self.name.trim().is_empty()
            && self.name.len() <= 200
            && self.node.is_object()
            && self
                .node
                .get("server")
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.trim().is_empty())
            && self
                .node
                .get("type")
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.trim().is_empty())
    }
}

#[cfg(windows)]
struct JobGuard(windows_sys::Win32::Foundation::HANDLE);
#[cfg(windows)]
unsafe impl Send for JobGuard {}
#[cfg(windows)]
impl Drop for JobGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
fn attach_kill_on_close_job(child: &Child) -> Option<JobGuard> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
            windows_sys::Win32::Foundation::CloseHandle(job);
            return None;
        }
        let assigned = AssignProcessToJobObject(job, child.as_raw_handle() as _);
        if assigned == 0 {
            windows_sys::Win32::Foundation::CloseHandle(job);
            return None;
        }
        Some(JobGuard(job))
    }
}

#[derive(Default)]
struct Inner {
    version: Option<u64>,
    node_name: Option<String>,
    port: Option<u16>,
    child: Option<Child>,
    #[cfg(windows)]
    job: Option<JobGuard>,
    config_path: Option<PathBuf>,
    status: ProxyStatusSnapshot,
    pending_payload: Option<ProxyNodePayload>,
}

impl Inner {
    fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        #[cfg(windows)]
        {
            self.job = None;
        }
        self.version = None;
        self.node_name = None;
        self.port = None;
        self.status = ProxyStatusSnapshot::default();
        if let Some(path) = self.config_path.take() {
            let _ = std::fs::remove_file(path);
        }
    }

    fn is_alive(&mut self) -> bool {
        match self.child.as_mut() {
            Some(child) => matches!(child.try_wait(), Ok(None)),
            None => false,
        }
    }
}

pub struct LocalProxyManager {
    config_dir: Option<PathBuf>,
    ui_test: bool,
    inner: Mutex<Inner>,
}

impl Drop for LocalProxyManager {
    fn drop(&mut self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.stop();
        }
    }
}

impl LocalProxyManager {
    pub fn new(app: &AppHandle, ui_test: bool) -> Self {
        let config_dir = (!ui_test)
            .then(|| app.path().app_config_dir().ok())
            .flatten()
            .map(|dir| dir.join("local-proxy"));
        Self {
            config_dir,
            ui_test,
            inner: Mutex::new(Inner::default()),
        }
    }

    /// Returns `Some("http://127.0.0.1:<port>")` while the bundled proxy is alive.
    pub fn url(&self) -> Option<String> {
        let mut inner = self.inner.lock().ok()?;
        if !inner.is_alive() {
            if inner.port.is_some() {
                inner.stop();
            }
            return None;
        }
        inner.port.map(|port| format!("http://127.0.0.1:{port}"))
    }

    pub fn version(&self) -> Option<u64> {
        let mut inner = self.inner.lock().ok()?;
        if !inner.is_alive() {
            return None;
        }
        inner.version
    }

    pub fn status(&self) -> ProxyStatusSnapshot {
        let Ok(mut inner) = self.inner.lock() else {
            return ProxyStatusSnapshot::default();
        };
        if inner.port.is_some() && !inner.is_alive() {
            inner.stop();
        }
        inner.status.clone()
    }

    pub fn needs_failover(&self) -> bool {
        let Ok(inner) = self.inner.lock() else {
            return false;
        };
        inner.status.state == "error" && inner.status.error == Some("network_unreachable")
    }

    pub fn mark_switching(&self) -> ProxyStatusSnapshot {
        let Ok(mut inner) = self.inner.lock() else {
            return ProxyStatusSnapshot::default();
        };
        let previous = inner.status.clone();
        if inner.status.state != "inactive" {
            inner.status = ProxyStatusSnapshot {
                state: "starting",
                delay_ms: None,
                error: None,
            };
        }
        previous
    }

    pub fn restore_status(&self, previous: ProxyStatusSnapshot) {
        if let Ok(mut inner) = self.inner.lock() {
            if inner.status.state == "starting" {
                inner.status = previous;
            }
        }
    }

    pub fn stop(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.pending_payload = None;
            inner.stop();
        }
    }

    /// Apply a newly pushed proxy bundle immediately when idle, or defer it
    /// while a live translation session is actively streaming over the healthy
    /// local proxy so background heartbeats never sever an active WebSocket.
    pub fn apply_or_defer(&self, payload: Option<ProxyNodePayload>, defer_while_active: bool) {
        if self.ui_test {
            return;
        }
        if defer_while_active {
            if let Some(next) = payload {
                if !next.is_valid() {
                    return;
                }
                if let Ok(mut inner) = self.inner.lock() {
                    if inner.is_alive() && inner.status.state == "connected" {
                        if inner.version != Some(next.version)
                            || inner.node_name.as_deref() != Some(next.name.as_str())
                        {
                            inner.pending_payload = Some(next);
                            tracing::info!(
                                "deferred local proxy update until translation pauses or recovers"
                            );
                        }
                        return;
                    }
                }
                self.apply(Some(next));
                return;
            }
        }
        self.apply(payload);
    }

    /// Flush a deferred proxy bundle update (called once translation stops or
    /// right before recovery retries after a transport drop).
    pub fn apply_pending_if_any(&self) -> bool {
        let pending = self
            .inner
            .lock()
            .ok()
            .and_then(|mut inner| inner.pending_payload.take());
        let Some(payload) = pending else {
            return false;
        };
        self.apply(Some(payload));
        true
    }

    /// Start or hot-reload the local proxy for the issued node bundle, then
    /// verify end-to-end tunnel connectivity so the UI can report live status.
    pub fn apply(&self, payload: Option<ProxyNodePayload>) {
        if self.ui_test {
            return;
        }
        if let Ok(mut inner) = self.inner.lock() {
            inner.pending_payload = None;
        }
        let Some(payload) = payload else {
            self.stop();
            return;
        };
        if !payload.is_valid() {
            tracing::warn!("local proxy node rejected: invalid payload");
            return;
        }
        {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            if inner.version == Some(payload.version)
                && inner.node_name.as_deref() == Some(payload.name.as_str())
                && inner.is_alive()
                && inner.status.state == "connected"
            {
                return;
            }
            inner.status = ProxyStatusSnapshot {
                state: "starting",
                delay_ms: None,
                error: None,
            };
        }
        let Some(binary) = find_mihomo_binary() else {
            if let Ok(mut inner) = self.inner.lock() {
                inner.status = ProxyStatusSnapshot {
                    state: "error",
                    delay_ms: None,
                    error: Some("binary_missing"),
                };
            }
            tracing::info!("local proxy binary not bundled; skipping local proxy startup");
            return;
        };
        let Some(config_dir) = self.config_dir.as_ref() else {
            return;
        };
        let Ok(port) = allocate_loopback_port() else {
            tracing::warn!("local proxy could not allocate loopback port");
            return;
        };
        if std::fs::create_dir_all(config_dir).is_err() {
            return;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(config_dir, std::fs::Permissions::from_mode(0o700));
        }
        let config_path = config_dir.join("config.yaml");
        let config_json =
            build_mihomo_config(port, &payload.name, &payload.node, &payload.fallback_nodes);
        if std::fs::write(&config_path, config_json.to_string()).is_err() {
            return;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&config_path, std::fs::Permissions::from_mode(0o600));
        }

        let mut command = Command::new(&binary);
        command
            .arg("-d")
            .arg(config_dir)
            .arg("-f")
            .arg(&config_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let Ok(mut child) = command.spawn() else {
            let _ = std::fs::remove_file(&config_path);
            if let Ok(mut inner) = self.inner.lock() {
                inner.status = ProxyStatusSnapshot {
                    state: "error",
                    delay_ms: None,
                    error: Some("spawn_failed"),
                };
            }
            tracing::warn!("local proxy process failed to spawn");
            return;
        };

        #[cfg(windows)]
        let job = attach_kill_on_close_job(&child);

        // Wait briefly for the loopback listener to accept connections.
        let ready = wait_for_loopback_ready(port, &mut child);
        if !ready {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(&config_path);
            if let Ok(mut inner) = self.inner.lock() {
                inner.status = ProxyStatusSnapshot {
                    state: "error",
                    delay_ms: None,
                    error: Some("listener_timeout"),
                };
            }
            tracing::warn!(
                version = payload.version,
                "local proxy failed to open loopback listener in time"
            );
            return;
        }

        if let Ok(mut inner) = self.inner.lock() {
            inner.stop();
            inner.version = Some(payload.version);
            inner.node_name = Some(payload.name.clone());
            inner.port = Some(port);
            inner.child = Some(child);
            #[cfg(windows)]
            {
                inner.job = job;
            }
            inner.config_path = Some(config_path);
            inner.status = ProxyStatusSnapshot {
                state: "starting",
                delay_ms: None,
                error: None,
            };
        }

        // Verify actual tunnel connectivity through the local proxy (retry once
        // after 1s to filter out cold-start DNS/TLS hiccups).
        let probe_result = probe_local_proxy_tunnel(port).or_else(|()| {
            std::thread::sleep(Duration::from_secs(1));
            probe_local_proxy_tunnel(port)
        });
        if let Ok(mut inner) = self.inner.lock() {
            if inner.version == Some(payload.version) && inner.port == Some(port) {
                inner.status = match probe_result {
                    Ok(ms) => ProxyStatusSnapshot {
                        state: "connected",
                        delay_ms: Some(ms),
                        error: None,
                    },
                    Err(()) => ProxyStatusSnapshot {
                        state: "error",
                        delay_ms: None,
                        error: Some("network_unreachable"),
                    },
                };
            }
        }
        tracing::info!(
            version = payload.version,
            ok = probe_result.is_ok(),
            "local proxy ready on loopback"
        );
    }
}

fn probe_local_proxy_tunnel(port: u16) -> Result<u64, ()> {
    let proxy = reqwest::Proxy::all(format!("http://127.0.0.1:{port}")).map_err(|_| ())?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(5_000))
        .redirect(reqwest::redirect::Policy::none())
        .proxy(proxy)
        .build()
        .map_err(|_| ())?;
    let started = Instant::now();
    let result = tauri::async_runtime::block_on(async move {
        client
            .get("https://generativelanguage.googleapis.com/")
            .send()
            .await
    });
    match result {
        Ok(_) => Ok(started.elapsed().as_millis().max(1) as u64),
        Err(_) => Err(()),
    }
}

fn allocate_loopback_port() -> std::io::Result<u16> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    Ok(listener.local_addr()?.port())
}

fn wait_for_loopback_ready(port: u16, child: &mut Child) -> bool {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    for _ in 0..25 {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return false;
        }
        if std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(80))
            .is_ok()
        {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(80));
    }
    false
}

pub(crate) fn build_mihomo_config(
    port: u16,
    node_name: &str,
    node: &serde_json::Value,
    fallback_nodes: &[ProxyFallbackNode],
) -> serde_json::Value {
    let mut proxies: Vec<serde_json::Value> = vec![node.clone()];
    let mut names: Vec<String> = vec![node_name.to_string()];
    for fallback in fallback_nodes {
        if !fallback.is_valid() || names.iter().any(|existing| existing == &fallback.name) {
            continue;
        }
        names.push(fallback.name.clone());
        proxies.push(fallback.node.clone());
    }

    let proxy_groups = if names.len() > 1 {
        let mut global_proxies = vec!["AUTO".to_string()];
        global_proxies.extend(names.iter().cloned());
        serde_json::json!([
            {
                "name": "AUTO",
                "type": "url-test",
                "proxies": names,
                "url": "https://generativelanguage.googleapis.com/",
                "interval": 180,
                "timeout": 4000,
                "tolerance": 150,
                "lazy": false
            },
            {
                "name": "GLOBAL",
                "type": "select",
                "proxies": global_proxies
            }
        ])
    } else {
        serde_json::json!([
            {
                "name": "GLOBAL",
                "type": "select",
                "proxies": [node_name]
            }
        ])
    };

    serde_json::json!({
        "mixed-port": port,
        "allow-lan": false,
        "bind-address": "127.0.0.1",
        "mode": "global",
        "log-level": "silent",
        "ipv6": false,
        "find-process-mode": "off",
        "tcp-concurrent": true,
        "unified-delay": true,
        "keep-alive-interval": 15,
        "keep-alive-idle": 60,
        "dns": {
            "enable": true,
            "ipv6": false,
            "nameserver": [
                "223.5.5.5",
                "119.29.29.29",
                "https://dns.alidns.com/dns-query",
                "https://doh.pub/dns-query"
            ]
        },
        "proxies": proxies,
        "proxy-groups": proxy_groups
    })
}

fn find_mihomo_binary() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("MIMI_MIHOMO_PATH") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Some(p);
        }
    }
    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let names: &[&str] = if cfg!(windows) {
        &[
            "mihomo.exe",
            "mihomo-x86_64-pc-windows-msvc.exe",
            "binaries\\mihomo-x86_64-pc-windows-msvc.exe",
        ]
    } else if cfg!(target_os = "macos") {
        &[
            "mihomo",
            "mihomo-aarch64-apple-darwin",
            "mihomo-x86_64-apple-darwin",
        ]
    } else {
        &["mihomo"]
    };
    for name in names {
        let candidate = exe_dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    // Dev build fallback: src-tauri/binaries/ next to Cargo.toml.
    let dev_names: &[&str] = if cfg!(windows) {
        &["mihomo-x86_64-pc-windows-msvc.exe"]
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        &["mihomo-aarch64-apple-darwin", "mihomo"]
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        &["mihomo-x86_64-apple-darwin", "mihomo"]
    } else {
        &["mihomo"]
    };
    for name in dev_names {
        let dev_candidate = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("binaries")
            .join(name);
        if dev_candidate.is_file() {
            return Some(dev_candidate);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_loopback_only_global_config_for_single_node() {
        let node = serde_json::json!({
            "name": "日本 东京 01",
            "type": "trojan",
            "server": "jp.example.com",
            "port": 443,
            "password": "unit"
        });
        let cfg = build_mihomo_config(19876, "日本 东京 01", &node, &[]);
        assert_eq!(cfg["mixed-port"], 19876);
        assert_eq!(cfg["allow-lan"], false);
        assert_eq!(cfg["bind-address"], "127.0.0.1");
        assert_eq!(cfg["mode"], "global");
        assert_eq!(cfg["tcp-concurrent"], true);
        assert_eq!(cfg["keep-alive-interval"], 15);
        assert_eq!(cfg["dns"]["enable"], true);
        assert_eq!(cfg["proxies"].as_array().unwrap().len(), 1);
        assert_eq!(cfg["proxy-groups"][0]["name"], "GLOBAL");
        assert_eq!(cfg["proxy-groups"][0]["proxies"][0], "日本 东京 01");
    }

    #[test]
    fn builds_local_url_test_group_when_fallback_nodes_present() {
        let primary = serde_json::json!({
            "name": "Pro-日本-01",
            "type": "vmess",
            "server": "jp1.example.com",
            "port": 443
        });
        let fallbacks = vec![
            ProxyFallbackNode {
                name: "Pro-美国-01".into(),
                delay_ms: 900,
                node: serde_json::json!({
                    "name": "Pro-美国-01",
                    "type": "vless",
                    "server": "us1.example.com",
                    "port": 443
                }),
            },
            // Duplicate primary should be ignored cleanly.
            ProxyFallbackNode {
                name: "Pro-日本-01".into(),
                delay_ms: 800,
                node: primary.clone(),
            },
        ];
        let cfg = build_mihomo_config(19877, "Pro-日本-01", &primary, &fallbacks);
        assert_eq!(cfg["proxies"].as_array().unwrap().len(), 2);
        assert_eq!(cfg["proxy-groups"][0]["name"], "AUTO");
        assert_eq!(cfg["proxy-groups"][0]["type"], "url-test");
        assert_eq!(cfg["proxy-groups"][0]["lazy"], false);
        assert_eq!(cfg["proxy-groups"][0]["proxies"].as_array().unwrap().len(), 2);
        assert_eq!(cfg["proxy-groups"][1]["name"], "GLOBAL");
        assert_eq!(cfg["proxy-groups"][1]["proxies"][0], "AUTO");
    }

    #[test]
    fn payload_validation_rejects_empty_or_malformed_nodes() {
        let valid = ProxyNodePayload {
            version: 1,
            name: "US 01".into(),
            delay_ms: 120,
            node: serde_json::json!({"name": "US 01", "type": "trojan", "server": "us.example.com", "port": 443}),
            fallback_nodes: vec![],
        };
        assert!(valid.is_valid());
        let zero_version = ProxyNodePayload {
            version: 0,
            ..valid.clone()
        };
        assert!(!zero_version.is_valid());
        let missing_server = ProxyNodePayload {
            node: serde_json::json!({"name": "US 01", "type": "trojan"}),
            ..valid
        };
        assert!(!missing_server.is_valid());
    }
}
