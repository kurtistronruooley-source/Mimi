//! Explicit, bounded caption playback. Secrets and caption text never enter events.
use crate::core::audio_input::AudioSource;
use crate::core::models::SubtitleSnapshot;
use crate::settings_store::Preferences;
use serde::{Deserialize, Serialize};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

#[cfg(windows)]
mod windows_http;

/// Formal Chinese male multilingual voice, suitable for lecture-style playback.
pub const DEFAULT_VOICE: &str = "zh-CN-YunyiMultilingualNeural";
const VOICES: &[&str] = &[
    DEFAULT_VOICE,
    "zh-CN-XiaoxiaoMultilingualNeural",
    "zh-CN-XiaoyuMultilingualNeural",
    "zh-CN-YunfanMultilingualNeural",
    "en-US-AvaMultilingualNeural",
    "en-US-AndrewMultilingualNeural",
    "en-US-EmmaMultilingualNeural",
    "en-US-BrianMultilingualNeural",
    "en-GB-AdaMultilingualNeural",
    "en-GB-OllieMultilingualNeural",
    "es-ES-ArabellaMultilingualNeural",
    "es-ES-TristanMultilingualNeural",
    "es-MX-DaliaMultilingualNeural",
    "es-MX-JorgeMultilingualNeural",
    "fr-FR-VivienneMultilingualNeural",
    "fr-FR-RemyMultilingualNeural",
    "de-DE-SeraphinaMultilingualNeural",
    "de-DE-FlorianMultilingualNeural",
    "it-IT-IsabellaMultilingualNeural",
    "it-IT-MarcelloMultilingualNeural",
];
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct SpeechPreferences {
    pub engine: String,
    pub voice: String,
    pub rate: f64,
}
impl Default for SpeechPreferences {
    fn default() -> Self {
        Self {
            engine: "azure".into(),
            voice: DEFAULT_VOICE.into(),
            rate: 1.0,
        }
    }
}
impl SpeechPreferences {
    pub fn valid(&self) -> bool {
        matches!(self.engine.as_str(), "azure" | "system")
            && (0.5..=2.0).contains(&self.rate)
            && self.voice.len() <= 512
            && !self.voice.chars().any(char::is_control)
            && (self.engine != "azure" || VOICES.contains(&self.voice.as_str()))
    }
}
// Private login payload: never derive Debug or expose this through IPC.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechCredential {
    pub key: String,
    pub region: String,
    pub version: u64,
}
impl SpeechCredential {
    fn valid(&self) -> bool {
        self.version > 0
            // Azure Speech subscription keys are commonly 32 hex characters,
            // but newer Speech resources may issue longer alphanumeric keys.
            // Keep the credential bounded and reject separators/whitespace.
            && (32..=128).contains(&self.key.len())
            && self.key.bytes().all(|c| c.is_ascii_alphanumeric())
            && (2..=32).contains(&self.region.len())
            && self
                .region
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
    }
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Voice {
    pub id: String,
    pub name: String,
    pub languages: Vec<String>,
    pub available: bool,
}
#[derive(Serialize)]
pub struct VoiceList {
    pub configured: bool,
    pub voices: Vec<Voice>,
}
#[derive(Clone)]
struct Caption {
    reference: String,
    text: String,
    language: String,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlaybackEvent {
    reference: Option<String>,
    phase: &'static str,
    error: Option<&'static str>,
}

pub struct Speech {
    app: AppHandle,
    epoch: AtomicU64,
    credential_ready: AtomicBool,
    ui_test: bool,
    current: Mutex<Option<String>>,
    captions: Mutex<Vec<Caption>>,
    operation: tokio::sync::Mutex<()>,
    playback: Mutex<()>,
    #[cfg(not(windows))]
    client: reqwest::Client,
    system_worker: Arc<tokio::sync::Semaphore>,
    voice_cache: Mutex<Option<(u64, std::time::Instant, Vec<Voice>)>>,
    #[cfg(windows)]
    store: Option<crate::settings_store::ProtectedPasswordStore>,
}
impl Speech {
    pub fn new(app: AppHandle, ui_test: bool) -> Arc<Self> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        #[cfg(windows)]
        let store = (!ui_test)
            .then(|| app.path().app_config_dir().ok())
            .flatten()
            .map(|p| {
                crate::settings_store::ProtectedPasswordStore::new(p.join("speech-credentials"))
            });
        #[cfg(not(windows))]
        let _ = ui_test;
        Arc::new(Self {
            app,
            epoch: AtomicU64::new(0),
            credential_ready: AtomicBool::new(false),
            ui_test,
            current: Mutex::new(None),
            captions: Mutex::new(Vec::new()),
            operation: tokio::sync::Mutex::new(()),
            playback: Mutex::new(()),
            #[cfg(not(windows))]
            client: reqwest::Client::builder()
                .user_agent("TeacherCui-Speech")
                .timeout(Duration::from_secs(20))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("speech HTTP client"),
            system_worker: Arc::new(tokio::sync::Semaphore::new(1)),
            voice_cache: Mutex::new(None),
            #[cfg(windows)]
            store,
        })
    }
    pub fn provision(&self, credential: Option<SpeechCredential>) -> Result<(), String> {
        self.voice_cache.lock().unwrap().take();
        self.credential_ready.store(false, Ordering::SeqCst);
        #[cfg(windows)]
        {
            use crate::settings_store::SecretStore;
            let store = self.store.as_ref().ok_or("speech_storage_unavailable")?;
            if let Some(c) = credential {
                if !c.valid() {
                    return Err("speech_configuration_invalid".into());
                }
                let mut raw =
                    serde_json::to_string(&c).map_err(|_| "speech_storage_unavailable")?;
                let result = store
                    .save("teacher-cui-speech", "azure", &raw)
                    .map_err(|_| "speech_storage_unavailable".to_string());
                // String is dropped immediately; never persist a plaintext copy.
                raw.clear();
                self.credential_ready
                    .store(result.is_ok(), Ordering::SeqCst);
                result
            } else {
                store
                    .delete("teacher-cui-speech", "azure")
                    .map_err(|_| "speech_storage_unavailable".into())
            }
        }
        #[cfg(not(windows))]
        {
            let _ = credential;
            Err("speech_platform_unavailable".into())
        }
    }
    fn credential(&self) -> Result<SpeechCredential, String> {
        if !self.credential_ready.load(Ordering::SeqCst) {
            return Err("speech_not_configured".into());
        }
        #[cfg(windows)]
        {
            use crate::settings_store::SecretStore;
            let raw = self
                .store
                .as_ref()
                .ok_or("speech_not_configured")?
                .load("teacher-cui-speech", "azure")
                .map_err(|_| "speech_storage_unavailable")?
                .ok_or("speech_not_configured")?;
            let c: SpeechCredential =
                serde_json::from_str(&raw).map_err(|_| "speech_storage_unavailable")?;
            if !c.valid() {
                return Err("speech_storage_unavailable".into());
            }
            Ok(c)
        }
        #[cfg(not(windows))]
        {
            Err("speech_platform_unavailable".into())
        }
    }
    pub fn refresh_captions(&self, s: &SubtitleSnapshot, p: &Preferences) {
        let mut captions = self.captions.lock().unwrap();
        refresh_captions(&mut captions, s, p);
    }
    fn emit(&self, reference: Option<String>, phase: &'static str, error: Option<&'static str>) {
        let _ = self.app.emit(
            "speech-state",
            PlaybackEvent {
                reference,
                phase,
                error,
            },
        );
    }
}

fn refresh_captions(captions: &mut Vec<Caption>, s: &SubtitleSnapshot, p: &Preferences) {
    let mut next = Vec::new();
    let mut add = |source: AudioSource, at: u64, text: &str| {
        if text.trim().is_empty() || text.len() > 16_000 {
            return;
        }
        let reference = caption_reference(source, at);
        let old = captions
            .iter()
            .find(|c| c.reference == reference && c.text == text);
        let language = old.map(|c| c.language.clone()).unwrap_or_else(|| {
            let target = if source == AudioSource::Microphone {
                p.microphone_target_language
            } else {
                p.target_language
            };
            serde_json::to_value(target)
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_default()
        });
        next.push(Caption {
            reference,
            text: text.into(),
            language,
        });
    };
    for pair in &s.history {
        add(pair.audio_source, pair.created_at_ms, &pair.translation);
    }
    for track in &s.tracks {
        if track.display_pair_final {
            if let (Some(pair), Some(at)) = (&track.display_pair, track.display_pair_created_at_ms)
            {
                add(track.audio_source, at, &pair.translation);
            }
        }
    }
    if s.tracks.is_empty() && s.display_pair_final {
        if let (Some(pair), Some(at)) = (&s.display_pair, s.display_pair_created_at_ms) {
            add(p.audio_input.sources()[0], at, &pair.translation);
        }
    }
    if next.len() > 64 {
        next.drain(..next.len() - 64);
    }
    *captions = next;
}

impl Speech {
    pub fn stop(&self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        let _playback = self.playback.lock().unwrap();
        native::stop();
        self.current.lock().unwrap().take();
        self.emit(None, "idle", None);
    }

    async fn azure_request(
        &self,
        method: &'static str,
        endpoint: String,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) -> Result<(u16, Vec<u8>), String> {
        if let Some(proxy_url) = self
            .app
            .try_state::<crate::commands::AppState>()
            .and_then(|state| state.session.local_proxy.url())
        {
            let proxy =
                reqwest::Proxy::all(&proxy_url).map_err(|_| "speech_network_failed")?;
            let client = reqwest::Client::builder()
                .user_agent("TeacherCui-Speech")
                .timeout(Duration::from_secs(20))
                .redirect(reqwest::redirect::Policy::none())
                .proxy(proxy)
                .build()
                .map_err(|_| "speech_network_failed")?;
            let method = reqwest::Method::from_bytes(method.as_bytes())
                .map_err(|_| "speech_network_failed")?;
            let mut request = client.request(method, endpoint);
            for (name, value) in headers {
                request = request.header(name, value);
            }
            let response = request
                .body(body)
                .send()
                .await
                .map_err(|_| "speech_network_failed")?;
            let status = response.status().as_u16();
            let bytes = bounded_body(response, 16 * 1024 * 1024).await?;
            return Ok((status, bytes));
        }
        #[cfg(windows)]
        {
            tokio::task::spawn_blocking(move || {
                let response = windows_http::request(method, &endpoint, &headers, &body)?;
                Ok::<_, String>((response.status, response.body))
            })
            .await
            .map_err(|_| "speech_network_failed".to_string())?
        }
        #[cfg(not(windows))]
        {
            let method = reqwest::Method::from_bytes(method.as_bytes())
                .map_err(|_| "speech_network_failed")?;
            let mut request = self.client.request(method, endpoint);
            for (name, value) in headers {
                request = request.header(name, value);
            }
            let response = request
                .body(body)
                .send()
                .await
                .map_err(|_| "speech_network_failed")?;
            let status = response.status().as_u16();
            let body = bounded_body(response, 16 * 1024 * 1024).await?;
            Ok((status, body))
        }
    }

    pub async fn voices(&self, engine: &str) -> Result<VoiceList, String> {
        if engine == "system" {
            return tokio::task::spawn_blocking(native::voices)
                .await
                .map_err(|_| "speech_system_failed".to_string())?
                .map(|voices| VoiceList {
                    configured: true,
                    voices,
                });
        }
        if engine != "azure" {
            return Err("speech_configuration_invalid".into());
        }
        let c = match self.credential() {
            Ok(c) => c,
            Err(e) if e == "speech_not_configured" => {
                return Ok(VoiceList {
                    configured: false,
                    voices: VOICES
                        .iter()
                        .map(|id| Voice {
                            id: (*id).into(),
                            name: (*id).into(),
                            languages: vec![],
                            available: false,
                        })
                        .collect(),
                })
            }
            Err(e) => return Err(e),
        };
        if let Some((version, saved, voices)) = &*self.voice_cache.lock().unwrap() {
            if *version == c.version && saved.elapsed() < Duration::from_secs(300) {
                return Ok(VoiceList {
                    configured: true,
                    voices: voices.clone(),
                });
            }
        }
        let endpoint = format!(
            "https://{}.tts.speech.microsoft.com/cognitiveservices/voices/list",
            c.region
        );
        let (status, bytes) = self
            .azure_request(
                "GET",
                endpoint,
                vec![("Ocp-Apim-Subscription-Key".into(), c.key.clone())],
                Vec::new(),
            )
            .await?;
        if !(200..300).contains(&status) {
            return Err(http_error_code(status).into());
        }
        // The voice catalog is expected to stay small. Keep the old 4 MiB
        // bound even though the shared Windows transport allows larger TTS
        // responses, so a changed service response cannot grow unboundedly.
        if bytes.len() > 4 * 1024 * 1024 {
            return Err("speech_response_invalid".into());
        }
        let rows: Vec<serde_json::Value> =
            serde_json::from_slice(&bytes).map_err(|_| "speech_response_invalid")?;
        let list = VoiceList {
            configured: true,
            voices: VOICES
                .iter()
                .map(|id| {
                    let row = rows.iter().find(|v| v["ShortName"].as_str() == Some(id));
                    let mut languages: Vec<String> = row
                        .and_then(|v| v["SecondaryLocaleList"].as_array())
                        .map(|v| {
                            v.iter()
                                .filter_map(|l| l.as_str().map(str::to_owned))
                                .collect()
                        })
                        .unwrap_or_default();
                    if let Some(locale) = row.and_then(|v| v["Locale"].as_str()) {
                        languages.push(locale.into());
                    }
                    Voice {
                        id: (*id).into(),
                        name: row
                            .and_then(|v| v["LocalName"].as_str())
                            .unwrap_or(id)
                            .into(),
                        languages,
                        available: row.is_some(),
                    }
                })
                .collect(),
        };
        *self.voice_cache.lock().unwrap() =
            Some((c.version, std::time::Instant::now(), list.voices.clone()));
        Ok(list)
    }
    async fn cancelled(&self, epoch: u64) {
        while self.epoch.load(Ordering::SeqCst) == epoch {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    pub async fn play(
        self: &Arc<Self>,
        reference: String,
        prefs: SpeechPreferences,
    ) -> Result<(), String> {
        if self.ui_test {
            return Err("speech_ui_test_disabled".into());
        }
        if !prefs.valid() {
            return Err("speech_configuration_invalid".into());
        }
        let caption = if reference == "preview" {
            Caption {
                reference: reference.clone(),
                text: "你好，欢迎使用字幕朗读。".into(),
                language: "zh".into(),
            }
        } else {
            self.captions
                .lock()
                .unwrap()
                .iter()
                .find(|c| c.reference == reference)
                .cloned()
                .ok_or("speech_caption_expired")?
        };
        if self.current.lock().unwrap().as_deref() == Some(&reference) {
            self.stop();
            return Ok(());
        }
        self.stop();
        let epoch = self.epoch.load(Ordering::SeqCst);
        *self.current.lock().unwrap() = Some(reference.clone());
        let this = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let _operation = this.operation.lock().await;
            if this.epoch.load(Ordering::SeqCst) != epoch {
                return;
            }
            this.emit(Some(reference.clone()), "loading", None);
            let result = tokio::select! {
                _ = this.cancelled(epoch) => return,
                result = this.synthesize(&caption, &prefs) => result,
            };
            if this.epoch.load(Ordering::SeqCst) != epoch {
                return;
            }
            let result = match result {
                Ok(wav) => this.play_wave(epoch, &reference, wav).await,
                Err(error) => Err(error),
            };
            let _playback = this.playback.lock().unwrap();
            if this.epoch.load(Ordering::SeqCst) == epoch {
                native::stop();
                this.current.lock().unwrap().take();
                this.emit(
                    Some(reference),
                    if result.is_ok() { "idle" } else { "error" },
                    result.err().map(|e| safe_error(&e)),
                );
            }
        });
        Ok(())
    }

    /// Plays a bounded, user-selected piece of visible subtitle text. The
    /// text is never added to the durable caption cache or diagnostics; it
    /// lives only for this playback operation.
    pub async fn play_text(
        self: &Arc<Self>,
        text: String,
        language: String,
        prefs: SpeechPreferences,
    ) -> Result<(), String> {
        if self.ui_test {
            return Err("speech_ui_test_disabled".into());
        }
        let text = text.trim().to_owned();
        if !valid_selection_text(&text) { return Err("speech_selection_invalid".into()); }
        if !prefs.valid() || language.len() > 32 || language.chars().any(char::is_control) {
            return Err("speech_configuration_invalid".into());
        }
        self.stop();
        let reference = format!("selection:{}", self.epoch.load(Ordering::SeqCst) + 1);
        let caption = Caption { reference: reference.clone(), text, language };
        let epoch = self.epoch.load(Ordering::SeqCst);
        *self.current.lock().unwrap() = Some(reference.clone());
        let this = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let _operation = this.operation.lock().await;
            if this.epoch.load(Ordering::SeqCst) != epoch {
                return;
            }
            this.emit(Some(reference.clone()), "loading", None);
            let result = tokio::select! {
                _ = this.cancelled(epoch) => return,
                result = this.synthesize(&caption, &prefs) => result,
            };
            if this.epoch.load(Ordering::SeqCst) != epoch {
                return;
            }
            let result = match result {
                Ok(wav) => this.play_wave(epoch, &reference, wav).await,
                Err(error) => Err(error),
            };
            let _playback = this.playback.lock().unwrap();
            if this.epoch.load(Ordering::SeqCst) == epoch {
                native::stop();
                this.current.lock().unwrap().take();
                this.emit(
                    Some(reference),
                    if result.is_ok() { "idle" } else { "error" },
                    result.err().map(|e| safe_error(&e)),
                );
            }
        });
        Ok(())
    }
    async fn synthesize(
        &self,
        caption: &Caption,
        prefs: &SpeechPreferences,
    ) -> Result<Vec<u8>, String> {
        let mut engine = prefs.engine.as_str();
        let mut voices = self.voices(engine).await?;
        if engine != "system" && !voices.configured {
            if let Ok(system_voices) = self.voices("system").await {
                if system_voices.configured && !system_voices.voices.is_empty() {
                    engine = "system";
                    voices = system_voices;
                }
            }
        }
        let (voice, locale) = if engine == "system" {
            select_system_voice(
                &voices.voices,
                &prefs.voice,
                &caption.language,
                caption.reference == "preview",
            )?
        } else {
            let voice = voices
                .voices
                .iter()
                .find(|v| v.id == prefs.voice && v.available)
                .ok_or("speech_voice_unavailable")?;
            let locale =
                voice_locale_for_caption(voice, &caption.language, caption.reference == "preview")
                    .ok_or("speech_language_unavailable")?;
            (voice, locale.as_str())
        };
        if engine == "system" {
            let text = if caption.reference == "preview" && !locale.starts_with("zh") {
                "Hello. Welcome to caption speech.".into()
            } else {
                caption.text.clone()
            };
            let voice = voice.id.clone();
            let rate = prefs.rate;
            let permit = Arc::clone(&self.system_worker)
                .acquire_owned()
                .await
                .map_err(|_| "speech_system_failed")?;
            return tokio::task::spawn_blocking(move || {
                let _permit = permit;
                native::synthesize(&text, &voice, rate)
            })
            .await
            .map_err(|_| "speech_system_failed".to_string())?;
        }
        let c = self.credential()?;
        self.app
            .state::<crate::commands::AppState>()
            .session
            .authorization
            .ensure_translation()?;
        let text = if caption.reference == "preview" && !locale.starts_with("zh") {
            "Hello. This is a caption speech preview.".to_owned()
        } else {
            caption.text.clone()
        };
        let ssml = format!("<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='{}'><voice name='{}'><lang xml:lang='{}'><prosody rate='{:+.0}%'>{}</prosody></lang></voice></speak>", escape(locale), escape(&voice.id), escape(locale), (prefs.rate-1.0)*100.0, escape(&text));
        let endpoint = format!(
            "https://{}.tts.speech.microsoft.com/cognitiveservices/v1",
            c.region
        );
        let (status, bytes) = self
            .azure_request(
                "POST",
                endpoint,
                vec![
                    ("Ocp-Apim-Subscription-Key".into(), c.key.clone()),
                    ("Content-Type".into(), "application/ssml+xml".into()),
                    (
                        "X-Microsoft-OutputFormat".into(),
                        "riff-24khz-16bit-mono-pcm".into(),
                    ),
                ],
                ssml.into_bytes(),
            )
            .await?;
        if !(200..300).contains(&status) {
            return Err(http_error_code(status).into());
        }
        Ok(bytes)
    }
    async fn play_wave(&self, epoch: u64, reference: &str, wav: Vec<u8>) -> Result<(), String> {
        let duration = wave_duration(&wav).ok_or("speech_response_invalid")?;
        self.app
            .state::<crate::commands::AppState>()
            .session
            .authorization
            .ensure_translation()?;
        {
            let _playback = self.playback.lock().unwrap();
            if self.epoch.load(Ordering::SeqCst) != epoch {
                return Ok(());
            }
            native::play(&wav)?;
            self.emit(Some(reference.into()), "playing", None);
        }
        tokio::select! { _ = self.cancelled(epoch) => (), _ = tokio::time::sleep(duration + Duration::from_millis(250)) => () }
        // Stop before releasing the memory backing asynchronous WinMM playback.
        let _playback = self.playback.lock().unwrap();
        native::stop();
        drop(wav);
        Ok(())
    }
}
fn caption_reference(source: AudioSource, at: u64) -> String {
    format!(
        "{}:{at}",
        if source == AudioSource::Microphone {
            "microphone"
        } else {
            "system"
        }
    )
}
fn valid_selection_text(text: &str) -> bool {
    !text.is_empty() && text.chars().count() <= 1000 && !text.chars().any(char::is_control)
}
fn language_matches(language: &str, locale: &str) -> bool {
    !matches!(language, "original" | "zh_en")
        && language.split(['-', '_']).next() == locale.split(['-', '_']).next()
}

fn voice_locale_for_caption<'a>(
    voice: &'a Voice,
    language: &str,
    preview: bool,
) -> Option<&'a String> {
    if preview {
        voice
            .languages
            .iter()
            .find(|locale| language_matches("zh", locale))
            .or_else(|| voice.languages.first())
    } else {
        voice
            .languages
            .iter()
            .find(|locale| language_matches(language, locale))
    }
}

/// Select an installed Windows voice for the language of the caption.
///
/// The settings page stores one preferred voice, but a single Windows voice
/// normally supports only one locale. Keep the preferred voice when possible;
/// for a different caption language, use another installed voice instead of
/// failing before the native synthesizer is called.
fn select_system_voice<'a>(
    voices: &'a [Voice],
    preferred_id: &str,
    language: &str,
    preview: bool,
) -> Result<(&'a Voice, &'a str), &'static str> {
    if !voices.iter().any(|voice| voice.available) {
        return Err("speech_voice_unavailable");
    }

    let preferred = voices
        .iter()
        .find(|voice| voice.available && voice.id == preferred_id);
    if preview {
        if let Some(voice) = preferred {
            if let Some(locale) = voice.languages.first() {
                return Ok((voice, locale));
            }
        }
        return voices
            .iter()
            .filter(|voice| voice.available)
            .find_map(|voice| {
                voice
                    .languages
                    .first()
                    .map(|locale| (voice, locale.as_str()))
            })
            .ok_or("speech_language_unavailable");
    }

    let matching = |voice: &'a Voice| {
        voice
            .languages
            .iter()
            .find(|locale| language_matches(language, locale))
            .map(|locale| (voice, locale.as_str()))
    };
    preferred
        .and_then(matching)
        .or_else(|| {
            voices
                .iter()
                .filter(|voice| voice.available && voice.id != preferred_id)
                .find_map(matching)
        })
        .ok_or("speech_language_unavailable")
}
fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('\'', "&apos;")
        .replace('"', "&quot;")
}
fn http_error_code(status: u16) -> &'static str {
    match status {
        401 | 403 => "speech_auth_failed",
        429 => "speech_rate_limited",
        _ => "speech_service_failed",
    }
}
fn safe_error(s: &str) -> &'static str {
    match s {
        "speech_not_configured" => "speech_not_configured",
        "speech_voice_unavailable" => "speech_voice_unavailable",
        "speech_language_unavailable" => "speech_language_unavailable",
        "speech_network_failed" => "speech_network_failed",
        "speech_auth_failed" => "speech_auth_failed",
        "speech_rate_limited" => "speech_rate_limited",
        "speech_selection_invalid" => "speech_selection_invalid",
        "speech_configuration_invalid" => "speech_configuration_invalid",
        _ => "speech_playback_failed",
    }
}
async fn bounded_body(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "speech_network_failed")?
    {
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err("speech_response_invalid".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}
fn wave_duration(wav: &[u8]) -> Option<Duration> {
    if wav.len() < 12 || &wav[..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return None;
    }
    let mut pos = 12usize;
    let mut byte_rate = 0u32;
    let mut data_size = None;
    while pos.checked_add(8)? <= wav.len() {
        let size = u32::from_le_bytes(wav[pos + 4..pos + 8].try_into().ok()?) as usize;
        let start = pos + 8;
        let end = start.checked_add(size)?;
        if end > wav.len() {
            return None;
        }
        if &wav[pos..pos + 4] == b"fmt " && size >= 16 {
            // PCM format: byte rate is the number of bytes per second. Keep
            // this separate from sample rate; using sample rate here makes a
            // 16-bit stream appear twice as fast and can stop async playback
            // while WinMM is still consuming the buffer.
            byte_rate = u32::from_le_bytes(wav[start + 8..start + 12].try_into().ok()?);
        }
        if &wav[pos..pos + 4] == b"data" {
            data_size = Some(size);
        }
        pos = end.checked_add(size % 2)?;
    }
    let size = data_size?;
    if byte_rate == 0 {
        return None;
    }
    let duration = Duration::from_secs_f64(size as f64 / f64::from(byte_rate));
    (duration >= Duration::from_millis(20) && duration <= Duration::from_secs(600))
        .then_some(duration)
}

#[cfg(windows)]
mod native;
#[cfg(not(windows))]
mod native {
    use super::*;
    pub fn stop() {}
    pub fn play(_: &[u8]) -> Result<(), String> {
        Err("speech_platform_unavailable".into())
    }
    pub fn voices() -> Result<Vec<Voice>, String> {
        Err("speech_platform_unavailable".into())
    }
    pub fn synthesize(_: &str, _: &str, _: f64) -> Result<Vec<u8>, String> {
        Err("speech_platform_unavailable".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn defaults_and_validation() {
        assert_eq!(VOICES.len(), 20);
        assert!(SpeechPreferences::default().valid());
        let mut p = SpeechPreferences {
            rate: f64::NAN,
            ..Default::default()
        };
        assert!(!p.valid());
        p.rate = 1.0;
        p.voice = "unknown".into();
        assert!(!p.valid());
        assert_eq!(escape("<&'\""), "&lt;&amp;&apos;&quot;");
        assert!(language_matches("es", "es-MX"));
        assert!(!language_matches("ru", "es-ES"));
        assert!(language_matches("zh_tw", "zh-CN"));
        assert!(!language_matches("zh_en", "zh-CN"));
        assert!(SpeechCredential {
            key: "A".repeat(84),
            region: "eastus2".into(),
            version: 1,
        }
        .valid());
        assert!(!SpeechCredential {
            key: "a".repeat(31),
            region: "eastus2".into(),
            version: 1,
        }
        .valid());
        assert!(valid_selection_text("Selected caption"));
        assert!(!valid_selection_text("\n\t"));
        assert!(!valid_selection_text(&"a".repeat(1001)));
    }
    #[test]
    fn wave_parser_rejects_invalid_lengths() {
        assert!(wave_duration(b"RIFFbad").is_none());
    }
    #[test]
    fn azure_preview_uses_chinese_locale_when_the_voice_supports_it() {
        let voice = Voice {
            id: "multilingual".into(),
            name: "Multilingual".into(),
            languages: vec!["en-US".into(), "zh-CN".into(), "es-ES".into()],
            available: true,
        };
        assert_eq!(
            voice_locale_for_caption(&voice, "zh", true).map(String::as_str),
            Some("zh-CN")
        );
    }
    #[test]
    fn azure_preview_falls_back_to_first_voice_locale_for_non_chinese_voice() {
        let voice = Voice {
            id: "english".into(),
            name: "English".into(),
            languages: vec!["en-US".into()],
            available: true,
        };
        assert_eq!(
            voice_locale_for_caption(&voice, "zh", true).map(String::as_str),
            Some("en-US")
        );
    }
    #[test]
    fn azure_caption_uses_requested_locale_without_preview_fallback() {
        let voice = Voice {
            id: "multilingual".into(),
            name: "Multilingual".into(),
            languages: vec!["en-US".into(), "zh-CN".into(), "es-ES".into()],
            available: true,
        };
        assert_eq!(
            voice_locale_for_caption(&voice, "es", false).map(String::as_str),
            Some("es-ES")
        );
        assert_eq!(voice_locale_for_caption(&voice, "fr", false), None);
    }
    #[test]
    fn wave_parser_uses_byte_rate_and_accepts_padded_chunk_order() {
        fn chunk(tag: &[u8; 4], body: &[u8]) -> Vec<u8> {
            let mut out = Vec::new();
            out.extend_from_slice(tag);
            out.extend_from_slice(&(body.len() as u32).to_le_bytes());
            out.extend_from_slice(body);
            if !body.len().is_multiple_of(2) {
                out.push(0);
            }
            out
        }
        let mut fmt = vec![1, 0, 1, 0]; // PCM, mono
        fmt.extend_from_slice(&24_000u32.to_le_bytes());
        fmt.extend_from_slice(&48_000u32.to_le_bytes()); // byte rate
        fmt.extend_from_slice(&2u16.to_le_bytes());
        fmt.extend_from_slice(&16u16.to_le_bytes());
        let data = vec![0u8; 48_000]; // one second of PCM16 mono at 24 kHz
        let mut wav = b"RIFF\0\0\0\0WAVE".to_vec();
        wav.extend(chunk(b"data", &data));
        wav.extend(chunk(b"fmt ", &fmt));
        let size = (wav.len() - 8) as u32;
        wav[4..8].copy_from_slice(&size.to_le_bytes());
        assert_eq!(wave_duration(&wav), Some(Duration::from_secs(1)));
    }
    #[test]
    fn wave_parser_rejects_too_short_audio() {
        let mut wav = b"RIFF\0\0\0\0WAVE".to_vec();
        let fmt = [
            1u8, 0, 1, 0, 0xC0, 0x5D, 0, 0, 0x80, 0xBB, 0, 0, 2, 0, 16, 0,
        ];
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&(fmt.len() as u32).to_le_bytes());
        wav.extend_from_slice(&fmt);
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&2u32.to_le_bytes());
        wav.extend_from_slice(&[0, 0]);
        let size = (wav.len() - 8) as u32;
        wav[4..8].copy_from_slice(&size.to_le_bytes());
        assert!(wave_duration(&wav).is_none());
    }
    #[test]
    fn system_voice_falls_back_to_an_installed_language_voice() {
        let voices = vec![
            Voice {
                id: "zh".into(),
                name: "Chinese".into(),
                languages: vec!["zh-CN".into()],
                available: true,
            },
            Voice {
                id: "en".into(),
                name: "English".into(),
                languages: vec!["en-US".into()],
                available: true,
            },
        ];
        let (voice, locale) = select_system_voice(&voices, "zh", "en", false).unwrap();
        assert_eq!(voice.id, "en");
        assert_eq!(locale, "en-US");
    }
    #[test]
    fn system_voice_keeps_preferred_voice_when_language_matches() {
        let voices = vec![Voice {
            id: "en".into(),
            name: "English".into(),
            languages: vec!["en-US".into()],
            available: true,
        }];
        let (voice, locale) = select_system_voice(&voices, "en", "en", false).unwrap();
        assert_eq!(voice.id, "en");
        assert_eq!(locale, "en-US");
    }
    #[test]
    fn system_voice_reports_missing_language_only_when_no_installed_voice_matches() {
        let voices = vec![Voice {
            id: "zh".into(),
            name: "Chinese".into(),
            languages: vec!["zh-CN".into()],
            available: true,
        }];
        assert!(matches!(
            select_system_voice(&voices, "zh", "en", false),
            Err("speech_language_unavailable")
        ));
    }
    #[test]
    fn system_only_final_without_history_has_a_playable_reference() {
        let mut snapshot = SubtitleSnapshot {
            display_pair: Some(
                serde_json::from_value(serde_json::json!({
                    "source": "source", "translation": "translation"
                }))
                .unwrap(),
            ),
            display_pair_final: true,
            display_pair_created_at_ms: Some(42),
            ..Default::default()
        };
        let mut captions = Vec::new();
        refresh_captions(&mut captions, &snapshot, &Preferences::default());
        assert_eq!(captions.len(), 1);
        assert_eq!(captions[0].reference, "system:42");
        snapshot.display_pair_final = false;
        refresh_captions(&mut captions, &snapshot, &Preferences::default());
        assert!(captions.is_empty());
    }

    #[test]
    fn caption_language_is_frozen_sources_are_distinct_and_clear_retires_references() {
        use crate::core::models::{SubtitlePair, TargetLanguage};
        let mut snapshot = SubtitleSnapshot::default();
        snapshot
            .history
            .push(SubtitlePair::new("source".into(), "translation".into(), 1));
        let mut microphone = SubtitlePair::new("source".into(), "translation".into(), 1);
        microphone.audio_source = AudioSource::Microphone;
        snapshot.history.push(microphone);
        let mut captions = Vec::new();
        let mut preferences = Preferences::default();
        refresh_captions(&mut captions, &snapshot, &preferences);
        assert_eq!(captions.len(), 2);
        assert_ne!(captions[0].reference, captions[1].reference);
        assert_eq!(captions[1].language, "en");
        preferences.microphone_target_language = TargetLanguage::Spanish;
        refresh_captions(&mut captions, &snapshot, &preferences);
        assert_eq!(captions[1].language, "en");
        refresh_captions(&mut captions, &SubtitleSnapshot::default(), &preferences);
        assert!(captions.is_empty());
    }
    #[cfg(windows)]
    #[test]
    #[ignore = "explicit local Windows synthesis check; no capture, provider network or playback"]
    fn windows_installed_voice_synthesis() {
        let voices = native::voices().expect("enumerate installed voices");
        let voice = voices
            .first()
            .expect("at least one installed Windows voice");
        let wav = native::synthesize("Welcome to caption speech.", &voice.id, 1.0)
            .expect("native speech synthesis");
        let duration = wave_duration(&wav).expect("nonempty RIFF output");
        assert!(duration > Duration::from_millis(100));
        println!(
            "Installed voices: {}; synthesized bytes: {}; duration_ms: {}",
            voices.len(),
            wav.len(),
            duration.as_millis()
        );
    }
    #[cfg(windows)]
    #[test]
    #[ignore = "explicit local Windows playback check; plays a short non-sensitive sentence"]
    fn windows_system_playback_lifecycle() {
        let voices = native::voices().expect("enumerate installed voices");
        let voice = voices
            .first()
            .expect("at least one installed Windows voice");
        let wav = native::synthesize("Welcome to Teacher Cui.", &voice.id, 1.0)
            .expect("native speech synthesis");
        let duration = wave_duration(&wav).expect("nonempty RIFF output");
        native::play(&wav).expect("native playback start");
        std::thread::sleep(duration + Duration::from_millis(250));
        native::stop();
        println!(
            "System playback lifecycle passed: bytes={}, duration_ms={}",
            wav.len(),
            duration.as_millis()
        );
    }
    #[cfg(windows)]
    #[test]
    #[ignore = "explicit paid Windows Azure Speech check; requires TEACHERCUI_REAL_AZURE_SPEECH=1"]
    fn windows_real_azure_tts_playback() {
        use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
        if std::env::var("TEACHERCUI_REAL_AZURE_SPEECH").as_deref() != Ok("1") {
            println!("Set TEACHERCUI_REAL_AZURE_SPEECH=1 to run the real Azure check.");
            return;
        }
        use crate::settings_store::SecretStore;
        let app_data = std::env::var_os("APPDATA").expect("APPDATA");
        let store = crate::settings_store::ProtectedPasswordStore::new(
            std::path::PathBuf::from(app_data)
                .join("local.teachercui.translate")
                .join("speech-credentials"),
        );
        let raw = store
            .load("teacher-cui-speech", "azure")
            .expect("load protected speech credential")
            .expect("saved Azure Speech credential");
        let credential: SpeechCredential =
            serde_json::from_str(&raw).expect("valid protected speech credential");
        assert!(credential.valid(), "protected speech credential is invalid");
        let endpoint = format!(
            "https://{}.tts.speech.microsoft.com/cognitiveservices/v1",
            credential.region
        );
        let ssml = "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'><voice name='zh-CN-YunyiMultilingualNeural'><prosody rate='+0%'>你好，这是 Teacher Cui 实时翻译试听。</prosody></voice></speak>";
        let response = windows_http::request(
            "POST",
            &endpoint,
            &[
                ("Ocp-Apim-Subscription-Key".into(), credential.key.clone()),
                ("Content-Type".into(), "application/ssml+xml".into()),
                (
                    "X-Microsoft-OutputFormat".into(),
                    "riff-24khz-16bit-mono-pcm".into(),
                ),
            ],
            ssml.as_bytes(),
        )
        .expect("Azure Speech request");
        let status = response.status;
        let bytes = response.body;
        assert!(
            (200..300).contains(&status),
            "Azure Speech HTTP status {status}"
        );
        let duration = wave_duration(&bytes).expect("Azure returned a valid RIFF WAV");
        let device = cpal::default_host()
            .default_output_device()
            .expect("default output device");
        let config = device.default_output_config().expect("output config");
        let levels = Arc::new(Mutex::new(Vec::<(u128, f32)>::new()));
        let started = std::time::Instant::now();
        let observed = Arc::clone(&levels);
        let observe = move |samples: &[f32]| {
            let peak = samples
                .iter()
                .fold(0f32, |peak, value| peak.max(value.abs()));
            let mut levels = observed.lock().unwrap();
            if levels.len() < 500 {
                levels.push((started.elapsed().as_millis(), peak));
            }
        };
        let stream = match config.sample_format() {
            cpal::SampleFormat::F32 => device
                .build_input_stream(
                    config.into(),
                    move |samples: &[f32], _| observe(samples),
                    |_| {},
                    None,
                )
                .expect("WASAPI loopback stream"),
            other => panic!("unsupported local loopback test format: {other:?}"),
        };
        stream.play().expect("start WASAPI loopback");
        std::thread::sleep(Duration::from_millis(200));
        native::play(&bytes).expect("play Azure WAV");
        std::thread::sleep(duration + Duration::from_millis(500));
        native::stop();
        drop(stream);
        let observed = levels.lock().unwrap();
        let active_late = observed
            .iter()
            .filter(|(ms, peak)| *ms >= 1_500 && *ms < duration.as_millis() && *peak > 0.005)
            .count();
        println!(
            "Azure TTS playback: status={}, bytes={}, duration_ms={}, late_active_callbacks={}",
            status,
            bytes.len(),
            duration.as_millis(),
            active_late
        );
        assert!(active_late >= 3, "no sustained audio on the default output");
    }
    #[cfg(windows)]
    #[test]
    #[ignore = "explicit paid Windows Azure Speech voice matrix; requires TEACHERCUI_REAL_AZURE_SPEECH=1"]
    fn windows_real_azure_tts_voice_matrix() {
        if std::env::var("TEACHERCUI_REAL_AZURE_SPEECH").as_deref() != Ok("1") {
            println!("Set TEACHERCUI_REAL_AZURE_SPEECH=1 to run the real Azure voice check.");
            return;
        }
        use crate::settings_store::SecretStore;
        let app_data = std::env::var_os("APPDATA").expect("APPDATA");
        let store = crate::settings_store::ProtectedPasswordStore::new(
            std::path::PathBuf::from(app_data)
                .join("local.teachercui.translate")
                .join("speech-credentials"),
        );
        let raw = store
            .load("teacher-cui-speech", "azure")
            .expect("load protected speech credential")
            .expect("saved Azure Speech credential");
        let credential: SpeechCredential =
            serde_json::from_str(&raw).expect("valid protected speech credential");
        assert!(credential.valid(), "protected speech credential is invalid");

        fn pcm_metrics(wav: &[u8]) -> Option<(usize, u64, u32, u32)> {
            if wav.len() < 12 || &wav[..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
                return None;
            }
            let mut pos = 12usize;
            let mut byte_rate = 0u32;
            let mut data: Option<&[u8]> = None;
            while pos.checked_add(8)? <= wav.len() {
                let size = u32::from_le_bytes(wav[pos + 4..pos + 8].try_into().ok()?) as usize;
                let start = pos + 8;
                let end = start.checked_add(size)?;
                if end > wav.len() {
                    return None;
                }
                match &wav[pos..pos + 4] {
                    b"fmt " if size >= 16 => {
                        byte_rate = u32::from_le_bytes(wav[start + 8..start + 12].try_into().ok()?);
                    }
                    b"data" => data = Some(&wav[start..end]),
                    _ => {}
                }
                pos = end.checked_add(size % 2)?;
            }
            let pcm = data?;
            if byte_rate == 0 || pcm.len() < 2 || !pcm.len().is_multiple_of(2) {
                return None;
            }
            let mut peak = 0u32;
            let mut sum = 0u64;
            for offset in (0..pcm.len()).step_by(2) {
                let value = i16::from_le_bytes([pcm[offset], pcm[offset + 1]]) as i32;
                let absolute = value.unsigned_abs();
                peak = peak.max(absolute);
                sum = sum.saturating_add(u64::from(absolute * absolute));
            }
            let sample_count = (pcm.len() / 2) as u64;
            let rms = ((sum as f64 / sample_count as f64).sqrt()).round() as u32;
            Some((
                pcm.len(),
                pcm.len() as u64 * 1_000 / u64::from(byte_rate),
                peak,
                rms,
            ))
        }

        let voices = [
            (
                "zh-CN-YunyiMultilingualNeural",
                "zh-CN",
                "你好，这是字幕朗读试听。",
            ),
            (
                "en-US-AvaMultilingualNeural",
                "en-US",
                "Hello. This is a caption speech preview.",
            ),
            (
                "es-ES-ArabellaMultilingualNeural",
                "es-ES",
                "Hola. Esta es una prueba de voz.",
            ),
            (
                "de-DE-SeraphinaMultilingualNeural",
                "de-DE",
                "Hallo. Dies ist eine Sprachprobe.",
            ),
        ];
        use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
        let device = cpal::default_host()
            .default_output_device()
            .expect("default output device");
        let config = device.default_output_config().expect("output config");
        let levels = Arc::new(Mutex::new(Vec::<(u128, f32)>::new()));
        let started = std::time::Instant::now();
        let observed = Arc::clone(&levels);
        let observe = move |samples: &[f32]| {
            let peak = samples
                .iter()
                .fold(0f32, |peak, value| peak.max(value.abs()));
            let mut levels = observed.lock().unwrap();
            if levels.len() < 2_000 {
                levels.push((started.elapsed().as_millis(), peak));
            }
        };
        let stream = match config.sample_format() {
            cpal::SampleFormat::F32 => device
                .build_input_stream(
                    config.into(),
                    move |samples: &[f32], _| observe(samples),
                    |_| {},
                    None,
                )
                .expect("WASAPI loopback stream"),
            other => panic!("unsupported local loopback test format: {other:?}"),
        };
        stream.play().expect("start WASAPI loopback");
        std::thread::sleep(Duration::from_millis(250));
        for (voice, locale, text) in voices {
            let endpoint = format!(
                "https://{}.tts.speech.microsoft.com/cognitiveservices/v1",
                credential.region
            );
            let ssml = format!(
                "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='{locale}'><voice name='{voice}'><lang xml:lang='{locale}'><prosody rate='+0%'>{}</prosody></lang></voice></speak>",
                escape(text)
            );
            let response = windows_http::request(
                "POST",
                &endpoint,
                &[
                    ("Ocp-Apim-Subscription-Key".into(), credential.key.clone()),
                    ("Content-Type".into(), "application/ssml+xml".into()),
                    (
                        "X-Microsoft-OutputFormat".into(),
                        "riff-24khz-16bit-mono-pcm".into(),
                    ),
                ],
                ssml.as_bytes(),
            )
            .expect("Azure Speech request");
            let metrics = pcm_metrics(&response.body);
            println!(
                "Azure voice matrix: voice={}, status={}, bytes={}, duration_ms={}, peak={}, rms={}",
                voice,
                response.status,
                response.body.len(),
                metrics.map_or(0, |m| m.1),
                metrics.map_or(0, |m| m.2),
                metrics.map_or(0, |m| m.3)
            );
            assert!(
                (200..300).contains(&response.status),
                "Azure rejected voice"
            );
            let (bytes, duration_ms, peak, rms) = metrics.expect("valid PCM WAV");
            assert!(bytes > 1_000 && duration_ms >= 100 && peak > 500 && rms > 20);
            let play_start_ms = started.elapsed().as_millis();
            native::play(&response.body).expect("play Azure WAV");
            std::thread::sleep(Duration::from_millis(duration_ms + 500));
            native::stop();
            let active_callbacks = levels
                .lock()
                .unwrap()
                .iter()
                .filter(|(ms, level)| {
                    *ms >= play_start_ms + 300
                        && *ms < play_start_ms + u128::from(duration_ms.saturating_sub(200))
                        && *level > 0.005
                })
                .count();
            println!(
                "Azure voice playback: voice={}, active_callbacks={}",
                voice, active_callbacks
            );
            assert!(
                active_callbacks >= 3,
                "no sustained audio on the default output"
            );
        }
        drop(stream);
    }
}
