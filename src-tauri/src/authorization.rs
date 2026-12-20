//! Desktop licensing adapter. No provider/audio data is sent to this authority.
use crate::session_manager::SessionManager;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Mutex as AsyncMutex;
mod billing;
mod quota;
use billing::BillingMeter;
pub use billing::BillingSnapshot;
mod saved_password;
use quota::QuotaMeter;
pub use quota::QuotaSnapshot;
pub use saved_password::SavedPasswordStatus;
use saved_password::SavedPasswordStore;

const PRIMARY_ORIGIN: &str = "https://nas.aiemail.xin:6688";
const FALLBACK_ORIGIN: &str = "https://zhushou.aiemail.xin";
const PRIMARY_ORIGIN_COOLDOWN: Duration = Duration::from_secs(300);
#[cfg(test)]
const ORIGIN: &str = FALLBACK_ORIGIN;
const HEARTBEAT: Duration = Duration::from_secs(30);

#[derive(Clone, Serialize)]
pub struct UpdateDownloadProgress {
    downloaded: u64,
    total: u64,
    phase: &'static str,
}

#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AuthSnapshot {
    pub billing: Option<BillingSnapshot>,
    pub quota: Option<QuotaSnapshot>,
    pub authenticated: bool,
    pub username: Option<String>,
    pub expires_at: Option<u64>,
    pub connection: &'static str,
    pub reason: Option<String>,
    pub reason_message: Option<String>,
    pub takeover_required: bool,
    pub update: Option<ClientRelease>,
    pub password_storage_error: bool,
    pub real_demo: bool,
    pub proxy_status: Option<crate::local_proxy::ProxyStatusSnapshot>,
    pub messages: BTreeMap<String, String>,
}

#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClientRelease {
    pub version: String,
    pub sha256: String,
    pub bytes: u64,
    pub required: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Verified {
    billing: Option<billing::VerifiedBilling>,
    quota: Option<quota::VerifiedQuota>,
    token: Option<String>,
    username: String,
    expires_at: u64,
    server_time: u64,
    update: Option<ClientRelease>,
    credential: Option<IssuedCredential>,
    speech_credential: Option<crate::speech::SpeechCredential>,
    #[serde(default)]
    proxy_node: Option<crate::local_proxy::ProxyNodePayload>,
    #[serde(default)]
    messages: BTreeMap<String, String>,
}
// Private authority response, never serialized or emitted over IPC.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IssuedCredential {
    #[serde(default = "default_issued_provider")]
    provider: String,
    api_key: String,
    #[serde(default)]
    workspace_id: String,
    key_id: String,
    version: u64,
}
fn default_issued_provider() -> String {
    "alibaba".into()
}
#[derive(Deserialize)]
struct Failure {
    code: String,
    challenge: Option<String>,
    update: Option<ClientRelease>,
    #[serde(default)]
    message: Option<String>,
}
struct LoginSession {
    // Intentionally not Debug/Serialize, not frontend-visible or persisted.
    token: String,
    username: String,
    expires_at: u64,
    expires_monotonic: Instant,
    offline: bool,
}
#[derive(Default)]
struct AuthState {
    generation: u64,
    session: Option<LoginSession>,
    pending: Option<(String, Instant)>,
    reason: Option<String>,
    reason_message: Option<String>,
    update: Option<ClientRelease>,
    password_storage_error: bool,
    messages: BTreeMap<String, String>,
}

impl AuthState {
    fn snapshot_at(&self, now: Instant) -> AuthSnapshot {
        let deadline = self.session.as_ref().and_then(|s| deadline_problem(s, now));
        let required = self.update.as_ref().is_some_and(|u| u.required);
        AuthSnapshot {
            billing: None,
            quota: None,
            authenticated: self.session.is_some() && deadline.is_none() && !required,
            username: self.session.as_ref().map(|s| s.username.clone()),
            expires_at: self.session.as_ref().map(|s| s.expires_at),
            connection: if self.session.as_ref().is_some_and(|s| s.offline) {
                "offline"
            } else {
                "online"
            },
            reason: deadline
                .or(required.then_some("update_required"))
                .map(str::to_owned)
                .or_else(|| self.reason.clone()),
            reason_message: self
                .reason_message
                .clone()
                .or_else(|| {
                    deadline
                        .or(required.then_some("update_required"))
                        .and_then(|code| message_for(&self.messages, code))
                })
                .or_else(|| {
                    self.reason
                        .as_deref()
                        .and_then(|code| message_for(&self.messages, code))
                }),
            takeover_required: self
                .pending
                .as_ref()
                .is_some_and(|(_, expiry)| now < *expiry),
            update: self.update.clone(),
            password_storage_error: self.password_storage_error,
            real_demo: false,
            proxy_status: None,
            messages: self.messages.clone(),
        }
    }

    fn clear_session(&mut self, reason: &str, message: Option<String>) -> Option<String> {
        let token = self.session.take().map(|s| s.token);
        self.generation = self.generation.wrapping_add(1);
        self.pending = None;
        self.reason = Some(reason.into());
        self.reason_message = message.filter(|value| valid_authority_message(value));
        token
    }

    fn apply_verified(
        &mut self,
        verified: Verified,
        requested_at: Instant,
        new_login: bool,
    ) -> Result<(), &'static str> {
        let lifetime = verified
            .expires_at
            .checked_sub(verified.server_time)
            .filter(|n| *n > 0 && *n < 100 * 366 * 86_400_000)
            .ok_or("account_expired")?;
        if verified.update.as_ref().is_some_and(|u| !valid_release(u)) {
            return Err("authorization_unavailable");
        }
        // Count network transit conservatively: a delayed response must not add
        // its round-trip time to the known expiry. Authority outages alone do
        // not end an already authenticated process session.
        let expires_monotonic = requested_at + Duration::from_millis(lifetime);
        if new_login {
            let token = verified
                .token
                .filter(|t| valid_secret(t))
                .ok_or("authorization_unavailable")?;
            if verified.update.as_ref().is_some_and(|u| u.required) {
                return Err("authorization_unavailable");
            }
            self.generation = self.generation.wrapping_add(1);
            self.pending = None;
            self.reason = None;
            self.reason_message = None;
            self.session = Some(LoginSession {
                token,
                username: verified.username,
                expires_at: verified.expires_at,
                expires_monotonic,
                offline: false,
            });
        } else if let Some(current) = self.session.as_mut() {
            current.expires_at = verified.expires_at;
            current.expires_monotonic = expires_monotonic;
            current.offline = false;
        } else {
            return Err("invalid_session");
        }
        self.update = verified.update;
        self.messages = verified
            .messages
            .into_iter()
            .filter(|(_, value)| valid_authority_message(value))
            .collect();
        Ok(())
    }
}

pub struct Authorization {
    billing: BillingMeter,
    app: AppHandle,
    state: Mutex<AuthState>,
    // Transitions and stop completion are serialized; network heartbeats are not.
    operation: AsyncMutex<()>,
    primary_client: reqwest::Client,
    fallback_client: reqwest::Client,
    primary_cooldown_until: Mutex<Option<Instant>>,
    ui_test: bool,
    /// A real-service diagnostic build may bypass the Teacher Cui authority,
    /// but only when compiled with `real-demo` and using the isolated Demo
    /// identifier. It never imports, copies, or reveals production credentials.
    real_demo: bool,
    installer: AsyncMutex<Option<(tempfile::TempPath, ClientRelease)>>,
    saved_password: SavedPasswordStore,
    quota: QuotaMeter,
    last_proxy_failover: Mutex<Option<Instant>>,
}

fn real_demo_enabled(app: &AppHandle) -> bool {
    #[cfg(feature = "real-demo")]
    {
        return app.config().identifier.as_str()
            == crate::settings_store::DEVELOPMENT_APPLICATION_IDENTIFIER;
    }
    #[cfg(not(feature = "real-demo"))]
    {
        let _ = app;
        false
    }
}

const CLIENT_PROTOCOL_VERSION: &str = env!("CARGO_PKG_VERSION");

fn version_parts(version: &str) -> Option<[u32; 4]> {
    let parts = version.split('.').collect::<Vec<_>>();
    if !(3..=4).contains(&parts.len()) {
        return None;
    }
    let mut result = [0; 4];
    for (index, part) in parts.iter().enumerate() {
        if part.len() > 4
            || part.is_empty()
            || (part.len() > 1 && part.starts_with('0'))
            || !part.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        result[index] = part.parse().ok()?;
    }
    Some(result)
}
fn valid_release(release: &ClientRelease) -> bool {
    version_parts(&release.version)
        .zip(version_parts(CLIENT_PROTOCOL_VERSION))
        .is_some_and(|(next, current)| next > current)
        && release.sha256.len() == 64
        && release.sha256.bytes().all(|b| b.is_ascii_hexdigit())
        && (1024..=64 * 1024 * 1024).contains(&release.bytes)
}

fn deadline_problem(session: &LoginSession, now: Instant) -> Option<&'static str> {
    if now >= session.expires_monotonic {
        Some("account_expired")
    } else {
        None
    }
}
fn valid_secret(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn valid_authority_message(value: &str) -> bool {
    let chars = value.chars().collect::<Vec<_>>();
    !chars.is_empty()
        && chars.len() <= 300
        && !chars.iter().any(|c| c.is_control())
        && !value.contains('<')
        && !value.contains('>')
}
fn message_for(messages: &BTreeMap<String, String>, code: &str) -> Option<String> {
    messages
        .get(code)
        .filter(|value| valid_authority_message(value))
        .cloned()
}
fn formatted_authorization_error(code: &str, message: Option<String>) -> String {
    message
        .filter(|value| valid_authority_message(value))
        .map(|value| format!("authorization_message|{code}|{value}"))
        .unwrap_or_else(|| code.to_string())
}
fn safe_reason(code: &str) -> &'static str {
    match code {
        "account_expired" => "account_expired",
        "account_disabled" => "account_disabled",
        "session_taken_over" => "session_taken_over",
        "password_changed" => "password_changed",
        "invalid_credentials" => "invalid_credentials",
        "rate_limited" => "rate_limited",
        "takeover_expired" => "takeover_expired",
        "password_policy" => "password_policy",
        "key_capacity_exhausted" => "key_capacity_exhausted",
        "key_store_unavailable" => "provider_credential_unavailable",
        _ => "invalid_session",
    }
}

enum Reply {
    Success(serde_json::Value),
    Rejected(Failure),
    Unavailable,
}

fn heartbeat_denial_reason(code: &str) -> Option<&'static str> {
    match code {
        "account_expired" | "account_disabled" | "session_taken_over" | "password_changed"
        | "invalid_session" => Some(safe_reason(code)),
        // A rate limit or generic server failure is not an account revocation.
        _ => None,
    }
}

fn authority_client_builder(timeout: Duration) -> reqwest::ClientBuilder {
    // Authorization is the first HTTP client on cold launch. Do not depend on
    // a translation provider or another unit test having initialized rustls.
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
}

impl Authorization {
    pub fn new(app: AppHandle, ui_test: bool) -> Arc<Self> {
        let primary_client = authority_client_builder(Duration::from_secs(6))
            .connect_timeout(Duration::from_millis(3500))
            .build()
            .expect("build primary direct authorization client");
        let fallback_client = authority_client_builder(Duration::from_secs(10))
            .connect_timeout(Duration::from_secs(6))
            .build()
            .expect("build fallback tunnel authorization client");
        let directory = if ui_test {
            None
        } else {
            app.path()
                .app_config_dir()
                .ok()
                .map(|path| path.join("account-login"))
        };
        Arc::new(Self {
            real_demo: !ui_test && real_demo_enabled(&app),
            app,
            state: Mutex::new(AuthState::default()),
            operation: AsyncMutex::new(()),
            primary_client,
            fallback_client,
            primary_cooldown_until: Mutex::new(None),
            ui_test,
            installer: AsyncMutex::new(None),
            billing: BillingMeter::new(
                directory
                    .as_ref()
                    .and_then(|path| path.parent())
                    .map(|path| path.join("cycle-usage")),
            ),
            quota: QuotaMeter::new(
                directory
                    .as_ref()
                    .and_then(|path| path.parent())
                    .map(|path| path.join("daily-usage")),
            ),
            saved_password: SavedPasswordStore::new(directory),
            last_proxy_failover: Mutex::new(None),
        })
    }

    pub fn snapshot(&self) -> AuthSnapshot {
        // Existing explicit UI-only mode never captures audio or opens providers.
        if self.ui_test || self.real_demo {
            return AuthSnapshot {
                billing: None,
                quota: None,
                authenticated: true,
                username: Some(if self.real_demo {
                    "真实诊断 Demo".into()
                } else {
                    "UI-only".into()
                }),
                expires_at: None,
                connection: "online",
                reason: None,
                reason_message: None,
                takeover_required: false,
                update: None,
                password_storage_error: false,
                real_demo: self.real_demo,
                proxy_status: None,
                messages: BTreeMap::new(),
            };
        }
        let now = Instant::now();
        let mut snapshot = self.state.lock().unwrap().snapshot_at(now);
        if snapshot.authenticated {
            snapshot.proxy_status = self
                .app
                .try_state::<crate::commands::AppState>()
                .map(|state| state.session.local_proxy.status());
            snapshot.billing = self.billing.snapshot(now);
            if self.billing.is_billing() {
                snapshot.quota = self.quota.snapshot(now);
                if snapshot.billing.as_ref().is_some_and(|b| b.storage_error) {
                    snapshot.reason = Some("billing_storage_unavailable".into());
                }
                return snapshot;
            }
            snapshot.quota = self.quota.snapshot(now);
            if snapshot.billing.as_ref().is_some_and(|b| b.storage_error) {
                snapshot.reason = Some("billing_storage_unavailable".into());
            }
            if snapshot
                .quota
                .as_ref()
                .is_some_and(|quota| quota.storage_error)
            {
                snapshot.reason = Some("quota_storage_unavailable".into());
            } else if snapshot
                .quota
                .as_ref()
                .is_some_and(|quota| quota.remaining_ms == 0)
            {
                snapshot.reason = Some("daily_quota_exhausted".into());
                snapshot.reason_message = message_for(
                    &self.state.lock().unwrap().messages,
                    "daily_quota_exhausted",
                );
            }
        }
        snapshot.proxy_status = self
            .app
            .try_state::<crate::commands::AppState>()
            .map(|state| state.session.local_proxy.status());
        snapshot
    }

    pub fn ensure(&self) -> Result<(), String> {
        if self.snapshot().authenticated {
            Ok(())
        } else {
            Err("authorization_required".into())
        }
    }

    /// Non-secret identity and login epoch for account-isolated classroom jobs.
    pub(crate) fn classroom_identity(&self) -> Result<(String, u64), String> {
        if self.ui_test {
            return Ok(("UI-only".into(), 0));
        }
        let state = self.state.lock().unwrap();
        if !state.snapshot_at(Instant::now()).authenticated {
            return Err("authorization_required".into());
        }
        Ok((
            state
                .session
                .as_ref()
                .ok_or("authorization_required")?
                .username
                .to_lowercase(),
            state.generation,
        ))
    }

    pub fn ensure_translation(&self) -> Result<(), String> {
        let snapshot = self.snapshot();
        if let Some(reason) = snapshot.reason.as_deref().filter(|reason| {
            matches!(
                *reason,
                "daily_quota_exhausted"
                    | "quota_storage_unavailable"
                    | "billing_storage_unavailable"
            )
        }) {
            return Err(formatted_authorization_error(
                reason,
                snapshot.reason_message,
            ));
        }
        if snapshot.authenticated {
            Ok(())
        } else {
            Err("authorization_required".into())
        }
    }

    fn publish(&self) {
        let _ = self.app.emit("authorization-state", self.snapshot());
    }

    pub fn observe_translation(&self, running: bool) {
        if !self.ui_test && !self.real_demo {
            self.billing.observe(running, Instant::now());
            if !running {
                // Finalize the tail before normal exit can stop the 1s monitor.
                let _ = self.billing.checkpoint();
            }
            self.quota
                .observe(running && !self.billing.is_billing(), Instant::now());
        }
    }

    fn ordered_origins(&self, now: Instant) -> [&'static str; 2] {
        ordered_origins_at(&self.primary_cooldown_until, now)
    }

    async fn request(&self, path: &str, token: Option<&str>, body: serde_json::Value) -> Reply {
        let Ok(bytes) = serde_json::to_vec(&body) else {
            return Reply::Unavailable;
        };
        let origins = self.ordered_origins(Instant::now());
        for origin in origins {
            let client = if origin == PRIMARY_ORIGIN {
                &self.primary_client
            } else {
                &self.fallback_client
            };
            let reply = request_against_origin(client, origin, path, token, &bytes).await;
            if !matches!(reply, Reply::Unavailable) {
                if origin == PRIMARY_ORIGIN {
                    *self.primary_cooldown_until.lock().unwrap() = None;
                }
                return reply;
            }
            if origin == PRIMARY_ORIGIN {
                *self.primary_cooldown_until.lock().unwrap() =
                    Some(Instant::now() + PRIMARY_ORIGIN_COOLDOWN);
            }
        }
        Reply::Unavailable
    }

    async fn accept(&self, value: serde_json::Value, requested_at: Instant) -> Result<(), String> {
        let mut verified: Verified =
            serde_json::from_value(value).map_err(|_| "authorization_unavailable")?;
        let token = verified.token.clone();
        // Optional speech configuration must not make translation login fail.
        // Missing configuration clears a stale cached speech resource on login.
        let speech_credential = verified.speech_credential.take();
        let proxy_node = verified.proxy_node.take();
        let quota = verified.quota.take().ok_or("authorization_unavailable")?;
        let billing = verified.billing.take().ok_or("authorization_unavailable")?;
        let provisioned = (|| -> Result<(), String> {
            let mut credential = verified
                .credential
                .take()
                .ok_or("provider_credential_unavailable")?;
            if credential.version == 0
                || credential.key_id.is_empty()
                || credential.key_id.len() > 64
            {
                return Err("provider_credential_unavailable".into());
            }
            let settings = &self.app.state::<crate::commands::AppState>().settings;
            let result = settings.provision_teacher_cui_with_provider(
                &credential.provider,
                &credential.api_key,
                &credential.workspace_id,
            );
            credential.api_key.clear();
            credential.workspace_id.clear();
            result?;
            self.billing
                .apply(billing, verified.server_time, requested_at)?;
            self.quota
                .apply(quota, verified.server_time, requested_at)?;
            self.state
                .lock()
                .unwrap()
                .apply_verified(verified, requested_at, true)
                .map_err(str::to_owned)
        })();
        if let Err(error) = provisioned {
            let _ = self
                .app
                .state::<crate::commands::AppState>()
                .settings
                .clear_teacher_cui_credential();
            if let Some(token) = token.filter(|value| valid_secret(value)) {
                let _ = self
                    .request("logout", Some(&token), serde_json::json!({}))
                    .await;
            }
            return Err(error);
        }
        let _speech_provision = self
            .app
            .state::<crate::commands::AppState>()
            .session
            .speech
            .provision(speech_credential);
        let local_proxy = Arc::clone(
            &self
                .app
                .state::<crate::commands::AppState>()
                .session
                .local_proxy,
        );
        let app_for_proxy = self.app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            local_proxy.apply(proxy_node);
            if let Some(state) = app_for_proxy.try_state::<crate::commands::AppState>() {
                state.session.authorization.publish();
            }
        });
        let _ = crate::commands::emit_settings_snapshot(
            &self.app,
            &self.app.state::<crate::commands::AppState>().settings,
        );
        self.publish();
        Ok(())
    }

    pub fn saved_password_status(&self) -> Result<SavedPasswordStatus, String> {
        self.saved_password.status()
    }

    pub async fn forget_password(&self) -> Result<(), String> {
        let _operation = self.operation.lock().await;
        self.saved_password.clear()?;
        self.state.lock().unwrap().password_storage_error = false;
        self.publish();
        Ok(())
    }

    pub async fn login(
        &self,
        username: String,
        password: String,
        save_password: bool,
        use_saved_password: bool,
    ) -> Result<AuthSnapshot, String> {
        if self.real_demo {
            return Ok(self.snapshot());
        }
        let _operation = self.operation.lock().await;
        if self.state.lock().unwrap().session.is_some() {
            return Err("already_logged_in".into());
        }
        let password = if use_saved_password {
            self.saved_password
                .read()?
                .filter(|saved| saved.username == username)
                .ok_or("saved_password_unavailable")?
                .password
        } else {
            password
        };
        if username.len() > 48 || !(7..=128).contains(&password.chars().count()) {
            return Err("invalid_credentials".into());
        }
        self.state.lock().unwrap().pending = None;
        let quota_report = self.quota.prepare(&username)?;
        let billing_report = self.billing.prepare(&username)?;
        let requested_at = Instant::now();
        let result = self.request("login", None, serde_json::json!({ "username": username, "password": password, "version": CLIENT_PROTOCOL_VERSION, "quotaReport": quota_report, "billingReport": billing_report })).await;
        match result {
            Reply::Success(value) => self.accept(value, requested_at).await?,
            Reply::Rejected(error) if error.code == "takeover_required" => {
                let challenge = error
                    .challenge
                    .filter(|v| valid_secret(v))
                    .ok_or("authorization_unavailable")?;
                self.state.lock().unwrap().pending =
                    Some((challenge, Instant::now() + Duration::from_secs(60)));
                self.publish();
            }
            Reply::Rejected(error) if error.code == "update_required" => {
                self.set_required_update(error.update, error.message)?;
            }
            Reply::Rejected(error) => {
                return Err(formatted_authorization_error(
                    safe_reason(&error.code),
                    error.message,
                ))
            }
            Reply::Unavailable => return Err("authorization_unavailable".into()),
        }
        // Persist only after successful authentication (or a verified takeover
        // challenge). Never auto-login or expose decrypted credentials over IPC.
        let verified_credentials = {
            let state = self.state.lock().unwrap();
            state.session.is_some() || state.pending.is_some()
        };
        if verified_credentials {
            let persisted = if save_password {
                self.saved_password.save(&username, &password)
            } else {
                self.saved_password.clear()
            };
            self.state.lock().unwrap().password_storage_error = persisted.is_err();
            self.publish();
        }
        Ok(self.snapshot())
    }

    pub async fn takeover(&self, confirm: bool) -> Result<AuthSnapshot, String> {
        let _operation = self.operation.lock().await;
        let pending = self.state.lock().unwrap().pending.take();
        if !confirm {
            self.publish();
            return Ok(self.snapshot());
        }
        let (challenge, expiry) = pending
            .filter(|(_, expiry)| Instant::now() < *expiry)
            .ok_or("takeover_expired")?;
        let _ = expiry;
        let requested_at = Instant::now();
        match self
            .request(
                "takeover",
                None,
                serde_json::json!({ "challenge": challenge }),
            )
            .await
        {
            Reply::Success(value) => self.accept(value, requested_at).await?,
            Reply::Rejected(error) if error.code == "update_required" => {
                self.set_required_update(error.update, error.message)?;
            }
            Reply::Rejected(error) => {
                return Err(formatted_authorization_error(
                    safe_reason(&error.code),
                    error.message,
                ))
            }
            Reply::Unavailable => return Err("authorization_unavailable".into()),
        }
        Ok(self.snapshot())
    }

    // Caller owns operation and retains it through stop: a fresh login cannot
    // race a late revocation's stop and have its new capture stopped instead.
    async fn invalidate(
        &self,
        session: &Arc<SessionManager>,
        reason: &str,
        message: Option<String>,
    ) -> Option<String> {
        let token = self.state.lock().unwrap().clear_session(reason, message);
        session.classroom.retire();
        session.local_proxy.stop();
        self.publish();
        session.stop().await;
        let _ = self.quota.checkpoint();
        self.billing.observe(false, Instant::now());
        let _ = self.billing.checkpoint();
        if let Err(_error) = self
            .app
            .state::<crate::commands::AppState>()
            .settings
            .clear_teacher_cui_credential()
        {
            tracing::warn!(
                "provider credential cleanup failed label=protected_configuration_unavailable"
            );
        }
        token
    }

    pub async fn logout(&self, session: &Arc<SessionManager>) {
        let _operation = self.operation.lock().await;
        if let Some(token) = self.invalidate(session, "logged_out", None).await {
            let _ = self
                .request(
                    "logout",
                    Some(&token),
                    serde_json::json!({ "quotaReport": self.quota.report(), "billingReport": self.billing.report().ok() }),
                )
                .await;
        }
    }

    pub async fn switch_proxy_node(
        &self,
        session: &Arc<SessionManager>,
    ) -> Result<crate::local_proxy::ProxyStatusSnapshot, String> {
        if self.ui_test || self.real_demo {
            return Ok(session.local_proxy.status());
        }
        let (token, generation) = {
            let state = self.state.lock().unwrap();
            let Some(token) = state.session.as_ref().map(|s| s.token.clone()) else {
                return Err("authorization_required".into());
            };
            (token, state.generation)
        };
        let (translating, sources) = session.authorization_usage();
        let billing_report = self
            .billing
            .report()
            .map_err(|_| "authorization_unavailable".to_string())?;
        let proxy_version = session.local_proxy.version();
        let previous_status = session.local_proxy.mark_switching();
        self.publish();

        let requested_at = Instant::now();
        let result = self
            .request(
                "heartbeat",
                Some(&token),
                serde_json::json!({
                    "translating": translating,
                    "audioSources": sources,
                    "quotaReport": self.quota.report(),
                    "billingReport": billing_report,
                    "proxyVersion": proxy_version,
                    "proxySwitchRequested": true,
                }),
            )
            .await;

        let next_node = match result {
            Reply::Success(value) => {
                let mut verified: Verified = match serde_json::from_value(value) {
                    Ok(verified) => verified,
                    Err(_) => {
                        session.local_proxy.restore_status(previous_status);
                        self.publish();
                        return Err("authorization_unavailable".into());
                    }
                };
                let next_node = verified.proxy_node.take();
                let _operation = self.operation.lock().await;
                if self.state.lock().unwrap().generation != generation {
                    session.local_proxy.restore_status(previous_status);
                    self.publish();
                    return Err("authorization_required".into());
                }
                if let Some(billing) = verified.billing.take() {
                    let _ = self.billing.apply(billing, verified.server_time, requested_at);
                }
                if let Some(quota) = verified.quota.take() {
                    let _ = self.quota.apply(quota, verified.server_time, requested_at);
                }
                let _ = self
                    .state
                    .lock()
                    .unwrap()
                    .apply_verified(verified, requested_at, false);
                next_node
            }
            Reply::Rejected(error) => {
                session.local_proxy.restore_status(previous_status);
                if let Some(reason) = heartbeat_denial_reason(&error.code) {
                    let _operation = self.operation.lock().await;
                    if self.state.lock().unwrap().generation == generation {
                        self.invalidate(session, reason, error.message).await;
                    }
                    return Err(reason.into());
                }
                self.publish();
                return Err("proxy_switch_failed".into());
            }
            Reply::Unavailable => {
                session.local_proxy.restore_status(previous_status);
                self.publish();
                return Err("proxy_switch_failed".into());
            }
        };

        if let Some(node) = next_node {
            let local_proxy = Arc::clone(&session.local_proxy);
            let _ = tauri::async_runtime::spawn_blocking(move || {
                local_proxy.apply(Some(node));
            })
            .await;
            *self.last_proxy_failover.lock().unwrap() = Some(Instant::now());
        } else {
            session.local_proxy.restore_status(previous_status);
        }
        self.publish();
        Ok(session.local_proxy.status())
    }

    /// Automatically rotates to another built-in proxy node during session
    /// recovery after a failed reconnect attempt, throttled to avoid server churn.
    pub async fn try_auto_switch_proxy_node(&self, session: &Arc<SessionManager>) -> bool {
        if self.ui_test || self.real_demo || session.local_proxy.version().is_none() {
            return false;
        }
        {
            let last = self.last_proxy_failover.lock().unwrap();
            if last.is_some_and(|at| at.elapsed() < Duration::from_secs(6)) {
                return false;
            }
        }
        self.switch_proxy_node(session).await.is_ok()
    }

    pub async fn change_password(
        &self,
        session: &Arc<SessionManager>,
        password: String,
        new_password: String,
    ) -> Result<(), String> {
        let _operation = self.operation.lock().await;
        self.ensure()?;
        if !(7..=128).contains(&new_password.chars().count()) {
            return Err("password_policy".into());
        }
        let token = self
            .state
            .lock()
            .unwrap()
            .session
            .as_ref()
            .map(|s| s.token.clone())
            .ok_or("authorization_required")?;
        match self
            .request(
                "password",
                Some(&token),
                serde_json::json!({ "password": password, "newPassword": new_password }),
            )
            .await
        {
            Reply::Success(_) => {
                // A changed password must not leave an obsolete saved credential.
                self.state.lock().unwrap().password_storage_error =
                    self.saved_password.clear().is_err();
                self.invalidate(session, "password_changed", None).await;
                Ok(())
            }
            Reply::Rejected(error) => Err(formatted_authorization_error(
                safe_reason(&error.code),
                error.message,
            )),
            Reply::Unavailable => Err("authorization_unavailable".into()),
        }
    }

    pub fn start_monitor(self: &Arc<Self>, session: Weak<SessionManager>) {
        if self.ui_test || self.real_demo {
            return;
        }
        let auth = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let mut last_heartbeat = Instant::now() - HEARTBEAT;
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let Some(session) = session.upgrade() else {
                    break;
                };
                let active = session.authorization_usage().0;
                let billing_stop = auth.billing.observe(active, Instant::now());
                let quota_stop = auth
                    .quota
                    .observe(active && !auth.billing.is_billing(), Instant::now());
                let storage_auth = Arc::clone(&auth);
                let storage_ok = tokio::task::spawn_blocking(move || {
                    storage_auth.quota.checkpoint()?;
                    storage_auth.billing.checkpoint()
                })
                .await
                .is_ok_and(|result| result.is_ok());
                if active && (quota_stop || billing_stop || !storage_ok) {
                    let _operation = auth.operation.lock().await;
                    session.stop().await;
                }
                if auth.state.lock().unwrap().session.is_some() {
                    auth.publish();
                }
                let deadline = {
                    let state = auth.state.lock().unwrap();
                    state
                        .session
                        .as_ref()
                        .and_then(|s| {
                            if state.update.as_ref().is_some_and(|u| u.required) {
                                Some("update_required")
                            } else {
                                deadline_problem(s, Instant::now())
                            }
                        })
                        .map(|p| (state.generation, p))
                };
                if let Some((generation, _)) = deadline {
                    let _operation = auth.operation.lock().await;
                    let current_reason = {
                        let state = auth.state.lock().unwrap();
                        if state.generation != generation {
                            None
                        } else {
                            state.session.as_ref().and_then(|s| {
                                deadline_problem(s, Instant::now()).or_else(|| {
                                    state
                                        .update
                                        .as_ref()
                                        .is_some_and(|u| u.required)
                                        .then_some("update_required")
                                })
                            })
                        }
                    };
                    if let Some(reason) = current_reason {
                        auth.invalidate(&session, reason, None).await;
                    }
                    continue;
                }
                if last_heartbeat.elapsed() < HEARTBEAT {
                    continue;
                }
                let current = {
                    let state = auth.state.lock().unwrap();
                    state
                        .session
                        .as_ref()
                        .map(|s| (state.generation, s.token.clone()))
                };
                last_heartbeat = Instant::now();
                let Some((generation, token)) = current else {
                    let generation = auth.state.lock().unwrap().generation;
                    let auth_request = Arc::clone(&auth);
                    // A policy request started while logged out must neither
                    // delay deadlines nor overwrite a subsequently accepted login.
                    tauri::async_runtime::spawn(async move {
                        if let Reply::Success(value) = auth_request
                            .request(
                                "client-policy",
                                None,
                                serde_json::json!({ "version": CLIENT_PROTOCOL_VERSION }),
                            )
                            .await
                        {
                            let _operation = auth_request.operation.lock().await;
                            let messages = value
                                .get("messages")
                                .cloned()
                                .and_then(|v| {
                                    serde_json::from_value::<BTreeMap<String, String>>(v).ok()
                                })
                                .map(|values| {
                                    values
                                        .into_iter()
                                        .filter(|(_, value)| valid_authority_message(value))
                                        .collect::<BTreeMap<_, _>>()
                                });
                            let update = value
                                .get("update")
                                .cloned()
                                .and_then(|v| serde_json::from_value::<Option<ClientRelease>>(v).ok())
                                .flatten();
                            let mut state = auth_request.state.lock().unwrap();
                            if state.generation != generation
                                || state.session.is_some()
                                || update.as_ref().is_some_and(|u| !valid_release(u))
                            {
                                return;
                            }
                            if let Some(update) = update {
                                state.update = Some(update);
                            }
                            if let Some(messages) = messages {
                                state.messages = messages;
                            }
                            drop(state);
                            auth_request.publish();
                        }
                    });
                    continue;
                };
                let (translating, sources) = session.authorization_usage();
                // Heartbeat I/O must not postpone known-expiry enforcement.
                let auth_request = Arc::clone(&auth);
                let session_request = Arc::clone(&session);
                tauri::async_runtime::spawn(async move {
                    let requested_at = Instant::now();
                    let Ok(billing_report) = auth_request.billing.report() else {
                        auth_request.publish();
                        return;
                    };
                    let proxy_version = session_request.local_proxy.version();
                    let auto_switch = if session_request.local_proxy.needs_failover() {
                        let mut last = auth_request.last_proxy_failover.lock().unwrap();
                        if last.is_none_or(|at| at.elapsed() >= Duration::from_secs(30)) {
                            *last = Some(Instant::now());
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    };
                    let mut payload = serde_json::json!({
                        "translating": translating,
                        "audioSources": sources,
                        "quotaReport": auth_request.quota.report(),
                        "billingReport": billing_report,
                        "proxyVersion": proxy_version,
                    });
                    if auto_switch {
                        payload["proxySwitchRequested"] = serde_json::json!(true);
                    }
                    let result = auth_request
                        .request("heartbeat", Some(&token), payload)
                        .await;
                    let _operation = auth_request.operation.lock().await;
                    if auth_request.state.lock().unwrap().generation != generation {
                        return;
                    }
                    match result {
                        Reply::Success(value) => {
                            if let Ok(mut verified) = serde_json::from_value::<Verified>(value) {
                                let billing_applied = verified
                                    .billing
                                    .take()
                                    .ok_or("authorization_unavailable")
                                    .and_then(|v| {
                                        auth_request
                                            .billing
                                            .apply(v, verified.server_time, requested_at)
                                            .map_err(|_| "authorization_unavailable")
                                    });
                                let quota_applied = verified
                                    .quota
                                    .take()
                                    .ok_or("authorization_unavailable")
                                    .and_then(|quota| {
                                        auth_request
                                            .quota
                                            .apply(quota, verified.server_time, requested_at)
                                            .map_err(|_| "authorization_unavailable")
                                    });
                                if quota_applied.is_err() || billing_applied.is_err() {
                                    auth_request.mark_offline();
                                    return;
                                }
                                let next_proxy_node = verified.proxy_node.take();
                                let applied = auth_request.state.lock().unwrap().apply_verified(
                                    verified,
                                    requested_at,
                                    false,
                                );
                                match applied {
                                    Ok(()) => {
                                        if let Some(node) = next_proxy_node {
                                            let local_proxy =
                                                Arc::clone(&session_request.local_proxy);
                                            let auth_for_proxy = Arc::clone(&auth_request);
                                            let is_translating =
                                                session_request.authorization_usage().0;
                                            tauri::async_runtime::spawn_blocking(move || {
                                                local_proxy.apply_or_defer(
                                                    Some(node),
                                                    is_translating,
                                                );
                                                auth_for_proxy.publish();
                                            });
                                        } else if !session_request.authorization_usage().0 {
                                            let local_proxy =
                                                Arc::clone(&session_request.local_proxy);
                                            let auth_for_proxy = Arc::clone(&auth_request);
                                            tauri::async_runtime::spawn_blocking(move || {
                                                if local_proxy.apply_pending_if_any() {
                                                    auth_for_proxy.publish();
                                                }
                                            });
                                        }
                                        auth_request.publish();
                                    }
                                    Err("account_expired") => {
                                        auth_request
                                            .invalidate(&session_request, "account_expired", None)
                                            .await;
                                    }
                                    _ => auth_request.mark_offline(),
                                }
                            } else {
                                auth_request.mark_offline();
                            }
                        }
                        Reply::Rejected(error) if error.code == "update_required" => {
                            if auth_request
                                .set_required_update(error.update, error.message)
                                .is_ok()
                            {
                                auth_request
                                    .invalidate(&session_request, "update_required", None)
                                    .await;
                            } else {
                                auth_request.mark_offline();
                            }
                        }
                        Reply::Rejected(error) => {
                            if let Some(reason) = heartbeat_denial_reason(&error.code) {
                                auth_request
                                    .invalidate(&session_request, reason, error.message)
                                    .await;
                            } else {
                                auth_request.mark_offline();
                            }
                        }
                        _ => auth_request.mark_offline(),
                    }
                });
            }
        });
    }

    fn mark_offline(&self) {
        if let Some(session) = self.state.lock().unwrap().session.as_mut() {
            session.offline = true;
        }
        self.publish();
    }

    fn set_required_update(
        &self,
        update: Option<ClientRelease>,
        message: Option<String>,
    ) -> Result<(), String> {
        let update = update
            .filter(|u| u.required && valid_release(u))
            .ok_or("authorization_unavailable")?;
        {
            let mut state = self.state.lock().unwrap();
            state.update = Some(update);
            state.reason_message = message.filter(|value| valid_authority_message(value));
        }
        self.publish();
        Ok(())
    }

    pub async fn download_update(
        &self,
        on_progress: impl Fn(UpdateDownloadProgress) + Send + Sync,
    ) -> Result<(), String> {
        let mut installer = self.installer.try_lock().map_err(|_| "update_busy")?;
        let release = self
            .state
            .lock()
            .unwrap()
            .update
            .clone()
            .filter(valid_release)
            .ok_or("update_unavailable")?;
        on_progress(UpdateDownloadProgress {
            downloaded: 0,
            total: release.bytes,
            phase: "downloading",
        });
        let directory = self
            .app
            .path()
            .app_cache_dir()
            .map_err(|_| "update_write_failed")?
            .join("updates");
        std::fs::create_dir_all(&directory).map_err(|_| "update_write_failed")?;
        let mut file = tempfile::Builder::new()
            .prefix("TeacherCui-setup-")
            .suffix(".exe")
            .tempfile_in(directory)
            .map_err(|_| "update_write_failed")?;
        let urls = self
            .ordered_origins(Instant::now())
            .map(|origin| format!("{origin}/api/v1/releases/{}/installer", release.version));
        download_installer_with_resume(
            &urls,
            release.bytes,
            &release.sha256,
            file.as_file_mut(),
            Duration::from_secs(1),
            &on_progress,
        )
        .await?;
        *installer = Some((file.into_temp_path(), release));
        Ok(())
    }

    pub async fn install_update(&self, session: &Arc<SessionManager>) -> Result<(), String> {
        let installer = self.installer.lock().await;
        let (path, release) = installer.as_ref().ok_or("update_not_downloaded")?;
        let expected = self
            .state
            .lock()
            .unwrap()
            .update
            .clone()
            .ok_or("update_unavailable")?;
        if expected.version != release.version || expected.sha256 != release.sha256 {
            return Err("update_unavailable".into());
        }
        // Recheck immediately before execution. Never execute a path from IPC.
        let mut file = std::fs::File::open(path).map_err(|_| "update_write_failed")?;
        let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
        let mut chunk = [0u8; 16384];
        let mut total = 0u64;
        loop {
            let count = file.read(&mut chunk).map_err(|_| "update_write_failed")?;
            if count == 0 {
                break;
            }
            total += count as u64;
            if total > release.bytes {
                return Err("update_checksum_failed".into());
            }
            hash.update(&chunk[..count]);
        }
        let actual = hash
            .finish()
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        if total != release.bytes || !actual.eq_ignore_ascii_case(&release.sha256) {
            return Err("update_checksum_failed".into());
        }
        drop(file);
        self.logout(session).await;
        std::process::Command::new(path.as_os_str())
            .spawn()
            .map_err(|_| "update_install_failed")?;
        // User explicitly requested install. Existing normal quit still finalizes history.
        crate::commands::quit_application(self.app.clone(), Arc::clone(session)).await
    }
}

const MAX_UPDATE_DOWNLOAD_ATTEMPTS: usize = 4;

fn ordered_origins_at(
    cooldown_until: &Mutex<Option<Instant>>,
    now: Instant,
) -> [&'static str; 2] {
    let cooling = cooldown_until
        .lock()
        .unwrap()
        .is_some_and(|until| now < until);
    if cooling {
        [FALLBACK_ORIGIN, PRIMARY_ORIGIN]
    } else {
        [PRIMARY_ORIGIN, FALLBACK_ORIGIN]
    }
}

async fn request_against_origin(
    client: &reqwest::Client,
    origin: &str,
    path: &str,
    token: Option<&str>,
    body: &[u8],
) -> Reply {
    let mut request = client
        .post(format!("{origin}/api/v1/{path}"))
        .header("Content-Type", "application/json")
        .body(body.to_vec());
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    let Ok(mut response) = request.send().await else {
        return Reply::Unavailable;
    };
    let status = response.status();
    if (status.is_server_error() && status.as_u16() != 503)
        || status.is_redirection()
        || response.content_length().is_some_and(|n| n > 32768)
    {
        return Reply::Unavailable;
    }
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) if bytes.len() + chunk.len() <= 32768 => {
                bytes.extend_from_slice(&chunk)
            }
            Ok(None) => break,
            _ => return Reply::Unavailable,
        }
    }
    if status.is_success() {
        return if status.as_u16() == 204 {
            Reply::Success(serde_json::json!({}))
        } else {
            serde_json::from_slice(&bytes)
                .map(Reply::Success)
                .unwrap_or(Reply::Unavailable)
        };
    }
    serde_json::from_slice(&bytes)
        .map(Reply::Rejected)
        .unwrap_or(Reply::Unavailable)
}

fn content_range_matches(header: &str, start: u64, total_bytes: u64) -> bool {
    let Some(spec) = header.trim().strip_prefix("bytes ") else {
        return false;
    };
    let Some((range, size)) = spec.split_once('/') else {
        return false;
    };
    let Some((range_start, range_end)) = range.split_once('-') else {
        return false;
    };
    range_start.parse::<u64>().ok() == Some(start)
        && range_end.parse::<u64>().ok() == Some(total_bytes.saturating_sub(1))
        && size.parse::<u64>().ok() == Some(total_bytes)
}

async fn download_installer_with_resume(
    urls: &[String],
    expected_bytes: u64,
    expected_sha256: &str,
    file: &mut std::fs::File,
    retry_base_delay: Duration,
    on_progress: &(impl Fn(UpdateDownloadProgress) + Send + Sync),
) -> Result<(), String> {
    use std::io::Seek;

    if urls.is_empty() {
        return Err("update_download_failed".into());
    }

    let client = authority_client_builder(Duration::from_secs(300))
        .connect_timeout(Duration::from_secs(12))
        .build()
        .map_err(|_| "update_download_failed")?;

    let mut total = 0u64;
    let mut last_progress = Instant::now();
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);

    for attempt in 0..MAX_UPDATE_DOWNLOAD_ATTEMPTS {
        if attempt > 0 && !retry_base_delay.is_zero() {
            let multiplier = 1u32 << (attempt.saturating_sub(1).min(3));
            tokio::time::sleep(retry_base_delay.saturating_mul(multiplier)).await;
        }

        let url = &urls[attempt % urls.len()];
        let mut request = client.get(url);
        if total > 0 {
            request = request.header(reqwest::header::RANGE, format!("bytes={total}-"));
        }

        let mut response = match request.send().await {
            Ok(response) => response,
            Err(_) => continue,
        };

        let status = response.status();
        if total > 0 && status == reqwest::StatusCode::PARTIAL_CONTENT {
            let range_ok = response
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|value| value.to_str().ok())
                .is_some_and(|header| content_range_matches(header, total, expected_bytes));
            let remaining = expected_bytes.saturating_sub(total);
            let length_ok = response
                .content_length()
                .is_none_or(|size| size == remaining);
            if !range_ok || !length_ok {
                continue;
            }
        } else if status == reqwest::StatusCode::OK {
            if response
                .content_length()
                .is_some_and(|size| size != expected_bytes)
            {
                return Err("update_download_failed".into());
            }
            if total > 0 {
                file.set_len(0).map_err(|_| "update_write_failed")?;
                file.seek(std::io::SeekFrom::Start(0))
                    .map_err(|_| "update_write_failed")?;
                total = 0;
                hash = ring::digest::Context::new(&ring::digest::SHA256);
            }
        } else {
            continue;
        }

        let mut stream_failed = false;
        while let Some(chunk_result) = response.chunk().await.transpose() {
            let chunk = match chunk_result {
                Ok(chunk) => chunk,
                Err(_) => {
                    stream_failed = true;
                    break;
                }
            };
            total = total.saturating_add(chunk.len() as u64);
            if total > expected_bytes {
                return Err("update_checksum_failed".into());
            }
            hash.update(&chunk);
            file.write_all(&chunk).map_err(|_| "update_write_failed")?;
            if last_progress.elapsed() >= Duration::from_millis(100) || total == expected_bytes {
                on_progress(UpdateDownloadProgress {
                    downloaded: total,
                    total: expected_bytes,
                    phase: "downloading",
                });
                last_progress = Instant::now();
            }
        }

        if !stream_failed && total == expected_bytes {
            break;
        }
    }

    if total != expected_bytes {
        return Err("update_download_failed".into());
    }

    on_progress(UpdateDownloadProgress {
        downloaded: total,
        total: expected_bytes,
        phase: "verifying",
    });
    let actual = hash
        .finish()
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    if !actual.eq_ignore_ascii_case(expected_sha256) {
        return Err("update_checksum_failed".into());
    }
    file.sync_all().map_err(|_| "update_write_failed")?;
    on_progress(UpdateDownloadProgress {
        downloaded: total,
        total: expected_bytes,
        phase: "ready",
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    /// Explicit operator run only. Read a temporary student's credentials from
    /// stdin, not argv/env/disk. No capture, provider connection or paid audio.
    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "manual deployed HTTPS + Windows DPAPI check with temporary account via stdin"]
    async fn deployed_login_pair_enters_native_dpapi_without_offline_relaunch() {
        use crate::settings_store::SettingsStore;
        let mut input = Vec::new();
        std::io::stdin().take(4097).read_to_end(&mut input).unwrap();
        assert!(input.len() <= 4096, "bounded operator input required");
        let mut body: serde_json::Value = serde_json::from_slice(&input).expect("operator input");
        input.fill(0);
        let quota_directory = tempfile::tempdir().unwrap();
        let quota = QuotaMeter::new(Some(quota_directory.path().into()));
        body["quotaReport"] = serde_json::to_value(
            quota
                .prepare(body["username"].as_str().expect("temporary username"))
                .unwrap(),
        )
        .unwrap();
        body["version"] = serde_json::json!(env!("CARGO_PKG_VERSION"));
        let client = authority_client_builder(Duration::from_secs(20))
            .build()
            .unwrap();
        let started = Instant::now();
        let response = client
            .post(format!("{ORIGIN}/api/v1/login"))
            .header("Content-Type", "application/json")
            .body(serde_json::to_vec(&body).unwrap())
            .send()
            .await
            .expect("authority reachable");
        body = serde_json::Value::Null;
        drop(body);
        assert!(response.status().is_success(), "temporary login rejected");
        let bytes = response.bytes().await.expect("bounded login response");
        assert!(bytes.len() <= 16384);
        let mut verified: Verified =
            serde_json::from_slice(&bytes).expect("native response contract");
        let token = verified.token.clone().expect("issued session token");
        let directory = tempfile::tempdir().unwrap();
        let store =
            SettingsStore::load(directory.path().into(), false, "local.teachercui.translate");
        let outcome: Result<(), &'static str> = async {
            quota.apply(verified.quota.take().ok_or("missing quota")?, verified.server_time, started).map_err(|_| "quota contract failed")?;
            let credential = verified
                .credential
                .take()
                .ok_or("missing credential pair")?;
            store
                .provision_teacher_cui(&credential.api_key, &credential.workspace_id)
                .map_err(|_| "DPAPI provisioning failed")?;
            store
                .configuration()
                .map_err(|_| "native runtime configuration failed")?;
            let encrypted = std::fs::read(directory.path().join("credentials/credentials.dpapi"))
                .map_err(|_| "DPAPI file missing")?;
            for secret in [&credential.api_key, &credential.workspace_id] {
                if encrypted
                    .windows(secret.len())
                    .any(|part| part == secret.as_bytes())
                {
                    return Err("plaintext found in protected file");
                }
            }
            let mut state = AuthState::default();
            state.apply_verified(verified, started, true)?;
            if !state.snapshot_at(Instant::now()).authenticated {
                return Err("native login not accepted");
            }
            let reopened =
                SettingsStore::load(directory.path().into(), false, "local.teachercui.translate");
            if reopened.configuration().is_ok() {
                return Err("cold restart retained managed provider credentials");
            }
            if AuthState::default()
                .snapshot_at(Instant::now())
                .authenticated
            {
                return Err("offline relaunch accepted");
            }
            let beat = client
                .post(format!("{ORIGIN}/api/v1/heartbeat"))
                .bearer_auth(&token)
                .header("Content-Type", "application/json")
                .body(serde_json::to_vec(&serde_json::json!({ "audioSources": "both", "translating": false, "quotaReport": quota.report() })).unwrap())
                .send()
                .await
                .map_err(|_| "heartbeat failed")?;
            if !beat.status().is_success() {
                return Err("heartbeat rejected");
            }
            let value: serde_json::Value =
                serde_json::from_slice(&beat.bytes().await.map_err(|_| "heartbeat body failed")?)
                    .map_err(|_| "heartbeat contract failed")?;
            if value.get("credential").is_some() || value.get("token").is_some() {
                return Err("heartbeat reissued secret");
            }
            Ok(())
        }
        .await;
        let logout = client
            .post(format!("{ORIGIN}/api/v1/logout"))
            .bearer_auth(&token)
            .header("Content-Type", "application/json")
            .body("{}")
            .send()
            .await
            .expect("temporary logout reachable");
        assert!(logout.status().is_success(), "temporary logout rejected");
        store
            .clear_teacher_cui_credential()
            .expect("temporary DPAPI cleanup");
        assert!(outcome.is_ok(), "{}", outcome.err().unwrap_or("unknown"));
    }

    #[tokio::test]
    async fn authorization_client_initializes_tls_in_a_fresh_process() {
        const FLAG: &str = "MIMI_AUTHORIZATION_TLS_COLD_TEST";
        if std::env::var(FLAG).as_deref() == Ok("1") {
            assert!(rustls::crypto::CryptoProvider::get_default().is_none());
            authority_client_builder(Duration::from_secs(8))
                .build()
                .unwrap();
            assert!(rustls::crypto::CryptoProvider::get_default().is_some());
            return;
        }
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "authorization::tests::authorization_client_initializes_tls_in_a_fresh_process",
                "--nocapture",
            ])
            .env(FLAG, "1")
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "cold TLS regression: {}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
    fn session() -> LoginSession {
        let now = Instant::now();
        LoginSession {
            token: "test-secret-not-serialized".into(),
            username: "student".into(),
            expires_at: 1234,
            expires_monotonic: now + Duration::from_secs(120),
            offline: false,
        }
    }
    #[test]
    fn authority_outage_has_no_five_minute_deadline_but_expiry_is_enforced() {
        let mut s = session();
        let start = s.expires_monotonic - Duration::from_secs(120);
        assert_eq!(deadline_problem(&s, start + Duration::from_secs(119)), None);
        assert_eq!(
            deadline_problem(&s, start + Duration::from_secs(120)),
            Some("account_expired")
        );
        s.expires_monotonic = start + Duration::from_secs(1000);
        assert_eq!(deadline_problem(&s, start + Duration::from_secs(299)), None);
        assert_eq!(deadline_problem(&s, start + Duration::from_secs(300)), None);
        assert_eq!(deadline_problem(&s, start + Duration::from_secs(999)), None);
        assert_eq!(
            deadline_problem(&s, start + Duration::from_secs(1000)),
            Some("account_expired")
        );
    }
    #[test]
    fn snapshot_contract_cannot_serialize_tokens_or_passwords() {
        let snapshot = AuthSnapshot {
            billing: None,
            quota: None,
            authenticated: true,
            username: Some("student".into()),
            expires_at: Some(1234),
            connection: "online",
            reason: None,
            reason_message: None,
            takeover_required: false,
            update: None,
            password_storage_error: false,
            real_demo: false,
            proxy_status: None,
            messages: BTreeMap::new(),
        };
        let json = serde_json::to_string(&snapshot).unwrap();
        for forbidden in [
            "\"token\":",
            "\"password\":",
            "\"challenge\":",
            "test-secret",
        ] {
            assert!(!json.contains(forbidden));
        }
        assert!(serde_json::from_str::<Verified>(
            r#"{"username":"student","expiresAt":10,"serverTime":1}"#
        )
        .is_ok());
    }
    #[test]
    fn secrets_and_error_labels_are_bounded() {
        assert!(valid_secret(&"a".repeat(43)));
        assert!(!valid_secret(&"a".repeat(44)));
        assert!(!valid_secret(&format!("{}!", "a".repeat(42))));
        assert_eq!(
            safe_reason("provider key or server body"),
            "invalid_session"
        );
        for code in [
            "rate_limited",
            "request_failed",
            "invalid_origin",
            "unknown",
        ] {
            assert_eq!(heartbeat_denial_reason(code), None);
        }
        for code in [
            "account_expired",
            "account_disabled",
            "session_taken_over",
            "password_changed",
            "invalid_session",
        ] {
            assert_eq!(heartbeat_denial_reason(code), Some(safe_reason(code)));
        }
    }

    fn verified(update: Option<ClientRelease>) -> Verified {
        Verified {
            billing: None,
            quota: None,
            token: Some("a".repeat(43)),
            username: "student".into(),
            server_time: 1000,
            expires_at: 601000,
            update,
            credential: None,
            speech_credential: None,
            proxy_node: None,
            messages: BTreeMap::new(),
        }
    }
    fn release() -> ClientRelease {
        ClientRelease {
            version: "9999.0.0".into(),
            sha256: "ab".repeat(32),
            bytes: 2048,
            required: true,
        }
    }
    #[test]
    fn release_metadata_rejects_old_versions_paths_hashes_and_unbounded_downloads() {
        let good = release();
        assert!(valid_release(&good));
        for version in [
            CLIENT_PROTOCOL_VERSION,
            "1.0.0",
            "01.2.3",
            "../setup",
            "9999.0.0/installer",
            "9999.0",
        ] {
            assert!(!valid_release(&ClientRelease {
                version: version.into(),
                ..good.clone()
            }));
        }
        for bytes in [0, 1023, 64 * 1024 * 1024 + 1, u64::MAX] {
            assert!(!valid_release(&ClientRelease {
                bytes,
                ..good.clone()
            }));
        }
        assert!(!valid_release(&ClientRelease {
            sha256: "z".repeat(64),
            ..good
        }));
    }
    #[test]
    fn fresh_process_has_no_login_and_revocation_advances_response_owner() {
        let mut state = AuthState::default();
        let now = Instant::now();
        assert!(!state.snapshot_at(now).authenticated);
        state.apply_verified(verified(None), now, true).unwrap();
        let old_generation = state.generation;
        state.pending = Some(("b".repeat(43), now + Duration::from_secs(60)));
        assert!(state.snapshot_at(now).authenticated);
        assert_eq!(
            state.clear_session("session_taken_over", None),
            Some("a".repeat(43))
        );
        assert_ne!(state.generation, old_generation);
        let snapshot = state.snapshot_at(now);
        assert!(!snapshot.authenticated && !snapshot.takeover_required);
        assert_eq!(snapshot.reason.as_deref(), Some("session_taken_over"));
        state.apply_verified(verified(None), now, true).unwrap();
        assert_ne!(state.generation, old_generation);
        assert!(state.snapshot_at(now).authenticated);
        assert!(state.snapshot_at(now).reason.is_none());
    }
    #[test]
    fn outage_preserves_login_until_known_expiry_and_renewal_uses_server_expiry() {
        let mut state = AuthState::default();
        let requested = Instant::now();
        state
            .apply_verified(verified(None), requested, true)
            .unwrap();
        state.session.as_mut().unwrap().offline = true;
        assert_eq!(
            state
                .snapshot_at(requested + Duration::from_secs(299))
                .connection,
            "offline"
        );
        assert!(
            state
                .snapshot_at(requested + Duration::from_secs(300))
                .authenticated
        );
        assert!(
            state
                .snapshot_at(requested + Duration::from_secs(599))
                .authenticated
        );
        assert_eq!(
            state
                .snapshot_at(requested + Duration::from_secs(600))
                .reason
                .as_deref(),
            Some("account_expired")
        );
        let mut renewal = verified(None);
        renewal.expires_at = 11000;
        state
            .apply_verified(renewal, requested + Duration::from_secs(100), false)
            .unwrap();
        assert!(
            state
                .snapshot_at(requested + Duration::from_secs(109))
                .authenticated
        );
        let expired = state.snapshot_at(requested + Duration::from_secs(110));
        assert!(!expired.authenticated);
        assert_eq!(expired.reason.as_deref(), Some("account_expired"));
    }
    #[test]
    fn mandatory_policy_blocks_existing_session_and_invalid_metadata_never_renews_it() {
        let mut state = AuthState::default();
        let now = Instant::now();
        state.apply_verified(verified(None), now, true).unwrap();
        state
            .apply_verified(verified(Some(release())), now, false)
            .unwrap();
        assert!(!state.snapshot_at(now).authenticated);
        assert_eq!(
            state.snapshot_at(now).reason.as_deref(),
            Some("update_required")
        );
        let invalid = ClientRelease {
            sha256: "bad".into(),
            ..release()
        };
        assert_eq!(
            state.apply_verified(
                verified(Some(invalid)),
                now + Duration::from_secs(60),
                false
            ),
            Err("authorization_unavailable")
        );
        assert_eq!(
            state.session.as_ref().unwrap().expires_monotonic,
            now + Duration::from_secs(600)
        );
        assert!(!state.snapshot_at(now).authenticated);
    }

    #[test]
    fn hours_of_authority_outage_preserve_session_owner_and_recovery_does_not_relogin() {
        let mut state = AuthState::default();
        let start = Instant::now();
        let mut login = verified(None);
        login.expires_at = 1000 + 86_400_000;
        state.apply_verified(login, start, true).unwrap();
        let generation = state.generation;
        state.session.as_mut().unwrap().offline = true;
        for seconds in [301, 3600, 28_800] {
            let snapshot = state.snapshot_at(start + Duration::from_secs(seconds));
            assert!(snapshot.authenticated);
            assert_eq!(snapshot.connection, "offline");
            assert!(snapshot.reason.is_none());
            assert_eq!(state.generation, generation);
        }
        let mut response = verified(None);
        response.expires_at = 1000 + 86_400_000;
        response.server_time = 1000 + 28_800_000;
        state
            .apply_verified(response, start + Duration::from_secs(28_800), false)
            .unwrap();
        assert_eq!(state.generation, generation);
        assert_eq!(state.session.as_ref().unwrap().token, "a".repeat(43));
        assert_eq!(
            state
                .snapshot_at(start + Duration::from_secs(28_800))
                .connection,
            "online"
        );
        assert_eq!(
            state.session.as_ref().unwrap().expires_monotonic,
            start + Duration::from_secs(86_400)
        );
        state.clear_session("account_disabled", None);
        assert!(
            !state
                .snapshot_at(start + Duration::from_secs(28_800))
                .authenticated
        );
    }

    #[tokio::test]
    async fn resumable_download_recovers_mid_stream_drop_via_http_206_range() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let payload: Vec<u8> = (0..40_960u32).map(|i| (i % 251) as u8).collect();
        let expected_sha = ring::digest::digest(&ring::digest::SHA256, &payload)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let split = payload.len() / 2;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_payload = payload.clone();
        let server = tokio::spawn(async move {
            // Attempt 1: send HTTP 200 with full Content-Length, then drop after half.
            let (mut s1, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = s1.read(&mut buf).await.unwrap();
            let hdr1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n",
                server_payload.len()
            );
            s1.write_all(hdr1.as_bytes()).await.unwrap();
            s1.write_all(&server_payload[..split]).await.unwrap();
            s1.shutdown().await.unwrap();
            drop(s1);

            // Attempt 2: verify Range header and send HTTP 206 with the remaining bytes.
            let (mut s2, _) = listener.accept().await.unwrap();
            let n = s2.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(
                req.to_ascii_lowercase()
                    .contains(&format!("range: bytes={split}-")),
                "expected Range header in retry request, got: {req}"
            );
            let remaining = server_payload.len() - split;
            let hdr2 = format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                split,
                server_payload.len() - 1,
                server_payload.len(),
                remaining
            );
            s2.write_all(hdr2.as_bytes()).await.unwrap();
            s2.write_all(&server_payload[split..]).await.unwrap();
            s2.shutdown().await.unwrap();
        });

        let mut tmp = tempfile::NamedTempFile::new().unwrap();
        let url = format!("http://{addr}/api/v1/releases/1.3.12/installer");
        download_installer_with_resume(
            std::slice::from_ref(&url),
            payload.len() as u64,
            &expected_sha,
            tmp.as_file_mut(),
            Duration::ZERO,
            &|_| {},
        )
        .await
        .expect("resumable download should complete after mid-stream drop");

        server.await.unwrap();
        let written = std::fs::read(tmp.path()).unwrap();
        assert_eq!(written, payload);
    }

    #[tokio::test]
    async fn resumable_download_resets_cleanly_when_retry_returns_full_200() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let payload: Vec<u8> = (0..16_384u32).map(|i| ((i * 7) % 251) as u8).collect();
        let expected_sha = ring::digest::digest(&ring::digest::SHA256, &payload)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let split = 4096;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_payload = payload.clone();
        let server = tokio::spawn(async move {
            // Attempt 1: truncated 200.
            let (mut s1, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = s1.read(&mut buf).await.unwrap();
            let hdr1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                server_payload.len()
            );
            s1.write_all(hdr1.as_bytes()).await.unwrap();
            s1.write_all(&server_payload[..split]).await.unwrap();
            drop(s1);

            // Attempt 2: server ignores Range and returns full 200.
            let (mut s2, _) = listener.accept().await.unwrap();
            let _ = s2.read(&mut buf).await.unwrap();
            let hdr2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                server_payload.len()
            );
            s2.write_all(hdr2.as_bytes()).await.unwrap();
            s2.write_all(&server_payload).await.unwrap();
            s2.shutdown().await.unwrap();
        });

        let mut tmp = tempfile::NamedTempFile::new().unwrap();
        let url = format!("http://{addr}/api/v1/releases/1.3.12/installer");
        download_installer_with_resume(
            std::slice::from_ref(&url),
            payload.len() as u64,
            &expected_sha,
            tmp.as_file_mut(),
            Duration::ZERO,
            &|_| {},
        )
        .await
        .expect("download should reset cleanly when server replies 200");

        server.await.unwrap();
        let written = std::fs::read(tmp.path()).unwrap();
        assert_eq!(written, payload);
    }

    #[tokio::test]
    async fn dual_origin_fails_over_and_resumes_installer_across_primary_and_fallback() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let now = Instant::now();
        let cooldown = Mutex::new(None);
        assert_eq!(
            ordered_origins_at(&cooldown, now),
            [PRIMARY_ORIGIN, FALLBACK_ORIGIN]
        );
        *cooldown.lock().unwrap() = Some(now + PRIMARY_ORIGIN_COOLDOWN);
        assert_eq!(
            ordered_origins_at(&cooldown, now + Duration::from_secs(30)),
            [FALLBACK_ORIGIN, PRIMARY_ORIGIN]
        );
        assert_eq!(
            ordered_origins_at(&cooldown, now + PRIMARY_ORIGIN_COOLDOWN),
            [PRIMARY_ORIGIN, FALLBACK_ORIGIN]
        );

        // Primary drops half-way through installer download; fallback resumes via HTTP 206.
        let payload: Vec<u8> = (0..32_768u32).map(|i| ((i * 13) % 251) as u8).collect();
        let expected_sha = ring::digest::digest(&ring::digest::SHA256, &payload)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let split = 12_288;

        let primary_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let primary_addr = primary_listener.local_addr().unwrap();
        let fallback_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fallback_addr = fallback_listener.local_addr().unwrap();

        let p1 = payload.clone();
        let primary_server = tokio::spawn(async move {
            let (mut s, _) = primary_listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf).await.unwrap();
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                p1.len()
            );
            s.write_all(hdr.as_bytes()).await.unwrap();
            s.write_all(&p1[..split]).await.unwrap();
        });

        let p2 = payload.clone();
        let fallback_server = tokio::spawn(async move {
            let (mut s, _) = fallback_listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let n = s.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(
                req.to_ascii_lowercase()
                    .contains(&format!("range: bytes={split}-")),
                "fallback must receive Range header from primary partial progress: {req}"
            );
            let remaining = p2.len() - split;
            let hdr = format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                split,
                p2.len() - 1,
                p2.len(),
                remaining
            );
            s.write_all(hdr.as_bytes()).await.unwrap();
            s.write_all(&p2[split..]).await.unwrap();
            s.shutdown().await.unwrap();
        });

        let urls = vec![
            format!("http://{primary_addr}/api/v1/releases/1.3.12/installer"),
            format!("http://{fallback_addr}/api/v1/releases/1.3.12/installer"),
        ];
        let mut tmp = tempfile::NamedTempFile::new().unwrap();
        download_installer_with_resume(
            &urls,
            payload.len() as u64,
            &expected_sha,
            tmp.as_file_mut(),
            Duration::ZERO,
            &|_| {},
        )
        .await
        .expect("installer download should seamlessly fail over from primary to fallback");

        primary_server.await.unwrap();
        fallback_server.await.unwrap();
        assert_eq!(std::fs::read(tmp.path()).unwrap(), payload);
    }
}
