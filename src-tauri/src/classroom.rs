//! Desktop classroom adapter. Never sends classroom data to the license server.
mod diagnostics;
#[cfg(all(test, windows))]
mod real_probe;
mod storage;
use crate::commands::AppState;
use mimi_runtime::classroom::{self as policy, Caption, Roles};
use serde::{Deserialize, Serialize};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use storage::{Lesson, LessonListItem, SavedReport, Store};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::{mpsc, oneshot};

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}
#[derive(Clone)]
struct Capture {
    account: String,
    auth_epoch: u64,
    id: String,
    started_at: u64,
    deadline: Option<u64>,
    auto: bool,
    fired: bool,
}
enum Queue {
    Caption(Capture, Caption),
    Barrier(oneshot::Sender<()>),
}
#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    phase: String,
    attempt: usize,
    step: usize,
    steps: usize,
    retry_in: u64,
    error: Option<String>,
    lesson_id: Option<String>,
    diagnostic_id: Option<String>,
    diagnostics_unavailable: bool,
    preview: Vec<policy::Section>,
}
impl Job {
    fn busy(&self) -> bool {
        matches!(self.phase.as_str(), "analyzing" | "retrying")
    }
    fn accepts_preview(&self, task: uuid::Uuid, lesson: &str) -> bool {
        self.busy()
            && self.lesson_id.as_deref() == Some(lesson)
            && self.diagnostic_id.as_deref() == Some(task.to_string().as_str())
    }
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    token: String,
    count: usize,
    requests: usize,
    from: u64,
    through: u64,
    partial: bool,
}
struct Prepared {
    diagnostic_id: uuid::Uuid,
    plan: Plan,
    account: String,
    epoch: u64,
    id: String,
    captions: Vec<Caption>,
    expires: Instant,
    roles: Roles,
}
#[derive(Default)]
struct Runtime {
    active: Option<Capture>,
    job: Job,
    prepared: Option<Prepared>,
}
pub struct Classroom {
    app: AppHandle,
    store: Arc<Store>,
    runtime: Mutex<Runtime>,
    queue: mpsc::Sender<Queue>,
    sequence: AtomicU64,
    collection_fault: AtomicBool,
    collection_limited: AtomicBool,
    fault_reported: AtomicBool,
    ui_test: bool,
    operation: tokio::sync::Mutex<()>,
    diagnostics: diagnostics::Journal,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Detail {
    id: String,
    title: String,
    started_at: u64,
    ended_at: Option<u64>,
    roles: Roles,
    deadline: Option<u64>,
    auto: bool,
    fired: bool,
    incomplete: bool,
    storage_error: bool,
    expired_reminder: bool,
    count: usize,
    first_at: Option<u64>,
    last_at: Option<u64>,
    report: Option<SavedReport>,
}
impl From<Lesson> for Detail {
    fn from(l: Lesson) -> Self {
        Self {
            id: l.id,
            title: l.title,
            started_at: l.started_at,
            ended_at: l.ended_at,
            roles: l.roles,
            deadline: l.deadline,
            auto: l.auto,
            fired: l.fired,
            incomplete: l.incomplete,
            storage_error: l.storage_error,
            expired_reminder: l.expired_reminder,
            count: l.entries.len(),
            first_at: l.entries.first().map(|e| e.at),
            last_at: l.entries.last().map(|e| e.at),
            report: l.report,
        }
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    current: Option<Detail>,
    active_id: Option<String>,
    items: Vec<LessonListItem>,
    total: usize,
    page: usize,
    job: Job,
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    Start {
        title: String,
        roles: Roles,
        consent: bool,
        deadline: Option<u64>,
        auto: bool,
    },
    End,
    Configure {
        id: String,
        deadline: Option<u64>,
        auto: bool,
        rearm: bool,
        roles: Option<Roles>,
    },
    Prepare {
        id: String,
        from: Option<u64>,
        through: Option<u64>,
    },
    Analyze {
        token: String,
        consent: bool,
    },
    Cancel,
    Delete {
        id: String,
        confirm: bool,
    },
    Export {
        id: String,
        student: bool,
        language: String,
        format: String,
    },
}
impl Classroom {
    pub fn new(app: AppHandle, ui_test: bool) -> Arc<Self> {
        let (queue, mut receiver) = mpsc::channel(64);
        let store = Arc::new(Store::new(if ui_test {
            None
        } else {
            app.path()
                .app_data_dir()
                .ok()
                .map(|p| p.join("classrooms-v1"))
        }));
        let service = Arc::new(Self {
            diagnostics: diagnostics::Journal::new(if ui_test {
                None
            } else {
                app.path()
                    .app_data_dir()
                    .ok()
                    .map(|p| p.join("diagnostics"))
            }),
            app,
            store,
            runtime: Mutex::new(Runtime::default()),
            queue,
            sequence: AtomicU64::new(1),
            collection_fault: AtomicBool::new(false),
            collection_limited: AtomicBool::new(false),
            fault_reported: AtomicBool::new(false),
            ui_test,
            operation: tokio::sync::Mutex::new(()),
        });
        let weak = Arc::downgrade(&service);
        tauri::async_runtime::spawn(async move {
            while let Some(message) = receiver.recv().await {
                let Some(service) = weak.upgrade() else { break };
                match message {
                    Queue::Barrier(done) => {
                        let _ = done.send(());
                    }
                    Queue::Caption(owner, caption) => {
                        if !service.owns(&owner.account, owner.auth_epoch) {
                            continue;
                        }
                        let s = Arc::clone(&service);
                        let owner_id = owner.id.clone();
                        let owner_epoch = owner.auth_epoch;
                        let owner_account = owner.account.clone();
                        let result = tokio::task::spawn_blocking(move || {
                            s.store.append(&owner.account, &owner.id, &caption)
                        })
                        .await;
                        // End/quit stop accepting captions before draining this queue.
                        // Preserve drain errors, but never apply old-class errors to a new class.
                        let is_current =
                            service.owns(&owner_account, owner_epoch)
                                && service.runtime.lock().unwrap().active.as_ref().is_none_or(
                                    |a| a.id == owner_id && a.auth_epoch == owner_epoch,
                                );
                        if is_current {
                            match result {
                                Ok(Ok(true)) => {}
                                Ok(Ok(false)) => {
                                    service.collection_limited.store(true, Ordering::SeqCst);
                                }
                                _ => {
                                    service.collection_fault.store(true, Ordering::SeqCst);
                                }
                            }
                        }
                        service.publish();
                    }
                }
            }
        });
        service
    }
    fn identity(&self) -> Result<(String, u64), String> {
        self.app
            .state::<AppState>()
            .session
            .authorization
            .classroom_identity()
    }
    fn owns(&self, account: &str, epoch: u64) -> bool {
        self.identity()
            .is_ok_and(|v| v.0 == account && v.1 == epoch)
    }
    fn publish(&self) {
        let _ = self.app.emit_to("classroom", "classroom-changed", ());
    }
    pub fn retire(&self) {
        self.sequence.fetch_add(1, Ordering::SeqCst);
        let mut s = self.runtime.lock().unwrap();
        let active = s.active.take();
        s.prepared = None;
        s.job = Job::default();
        drop(s);
        // Metadata only: retirement must not hold the authorization/lifecycle gate on disk I/O.
        if let Some(active) = active {
            let store = Arc::clone(&self.store);
            tauri::async_runtime::spawn_blocking(move || {
                let _ = store.update(&active.account, &active.id, |l| {
                    l.ended_at = Some(now());
                    l.auto = false;
                    l.incomplete = true;
                    Ok(())
                });
            });
        }
        self.publish();
    }
    pub fn observe(&self, pair: &crate::core::models::SubtitlePair) {
        let active = self.runtime.lock().unwrap().active.clone();
        let Some(active) = active else { return };
        if pair.created_at_ms < active.started_at
            || self.collection_fault.load(Ordering::SeqCst)
            || self.collection_limited.load(Ordering::SeqCst)
        {
            return;
        }
        if self
            .queue
            .try_send(Queue::Caption(active, Caption::from_pair(pair)))
            .is_err()
        {
            self.collection_fault.store(true, Ordering::SeqCst);
        }
    }
    async fn flush(&self) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        self.queue
            .send(Queue::Barrier(tx))
            .await
            .map_err(|_| "lesson_storage")?;
        rx.await.map_err(|_| "lesson_storage".into())
    }
    /// Normal process exit drains accepted captions before logout clears identity.
    pub async fn finish_for_quit(&self) -> Result<(), String> {
        let _operation = self.operation.lock().await;
        self.sequence.fetch_add(1, Ordering::SeqCst);
        let active = {
            let mut s = self.runtime.lock().unwrap();
            s.prepared = None;
            s.job.phase = "cancelled".into();
            s.active.take()
        };
        self.flush().await?;
        if let Some(active) = active {
            let fault = self.collection_fault.load(Ordering::SeqCst);
            let limited = self.collection_limited.load(Ordering::SeqCst);
            let store = Arc::clone(&self.store);
            tokio::task::spawn_blocking(move || {
                store.update(&active.account, &active.id, |l| {
                    l.ended_at = Some(now());
                    l.auto = false;
                    l.storage_error |= fault;
                    l.incomplete |= fault || limited;
                    Ok(())
                })
            })
            .await
            .map_err(|_| "lesson_storage")??;
        }
        Ok(())
    }
    pub fn start_monitor(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        tauri::async_runtime::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(1));
            loop {
                interval.tick().await;
                let Some(s) = weak.upgrade() else { break };
                s.tick().await;
            }
        });
    }
    async fn tick(self: &Arc<Self>) {
        let _operation = self.operation.lock().await;
        {
            let mut s = self.runtime.lock().unwrap();
            if s.prepared
                .as_ref()
                .is_some_and(|p| Instant::now() > p.expires)
            {
                s.prepared = None;
            }
        }
        let Some(active) = self.runtime.lock().unwrap().active.clone() else {
            return;
        };
        if !self.owns(&active.account, active.auth_epoch) {
            self.retire();
            return;
        }
        if self.collection_fault.load(Ordering::SeqCst) {
            if self.fault_reported.swap(true, Ordering::SeqCst) {
                return;
            }
            let store = Arc::clone(&self.store);
            let a = active.clone();
            let _ = tokio::task::spawn_blocking(move || {
                store.update(&a.account, &a.id, |l| {
                    l.storage_error = true;
                    l.incomplete = true;
                    l.auto = false;
                    Ok(())
                })
            })
            .await;
            if let Some(a) = self.runtime.lock().unwrap().active.as_mut() {
                a.auto = false;
            }
            self.publish();
            return;
        }
        let due = active.deadline.map_or(policy::Due::Wait, |end| {
            policy::due(end, now(), active.auto, active.fired)
        });
        if due == policy::Due::Wait {
            return;
        }
        {
            let mut s = self.runtime.lock().unwrap();
            let Some(a) = s.active.as_mut() else { return };
            if a.id != active.id || a.fired || !a.auto {
                return;
            }
            a.fired = true;
        }
        let store = Arc::clone(&self.store);
        let a = active.clone();
        if !matches!(
            tokio::task::spawn_blocking(move || store.update(&a.account, &a.id, |l| {
                l.fired = true;
                l.expired_reminder = due == policy::Due::Expired;
                Ok(())
            }))
            .await,
            Ok(Ok(_))
        ) {
            self.collection_fault.store(true, Ordering::SeqCst);
            return;
        }
        if due == policy::Due::Expired {
            self.publish();
            return;
        }
        let _ = show_window(&self.app, false);
        let _ = self.app.emit_to("classroom", "classroom-show-current", ());
        let result = async {
            let plan = self.prepare(&active.id, None, None).await?;
            self.analyze(&plan.token, true).await
        }
        .await;
        if let Err(e) = result {
            let mut s = self.runtime.lock().unwrap();
            if !s.job.busy() {
                s.job = Job {
                    phase: "error".into(),
                    error: Some(e),
                    lesson_id: Some(active.id),
                    ..Default::default()
                };
            }
            drop(s);
            self.publish();
        }
    }
    fn view(&self, selected: Option<&str>, page: usize) -> Result<View, String> {
        let (account, epoch) = self.identity()?;
        let all = self.store.list(&account)?;
        let total = all.len();
        let page = page.min(total.saturating_sub(1) / 20);
        let (active_id, mut job) = {
            let s = self.runtime.lock().unwrap();
            (
                s.active
                    .as_ref()
                    .filter(|a| a.account == account)
                    .map(|a| a.id.clone()),
                s.job.clone(),
            )
        };
        job.diagnostics_unavailable =
            !self.ui_test && self.diagnostics.failed.load(Ordering::SeqCst);
        let selected = selected
            .map(str::to_owned)
            .or_else(|| active_id.clone())
            .or_else(|| all.first().map(|l| l.id.clone()));
        let mut current = selected
            .map(|id| self.store.read(&account, &id).map(Detail::from))
            .transpose()?;
        if self.collection_fault.load(Ordering::SeqCst) {
            if let Some(l) = current
                .as_mut()
                .filter(|l| Some(&l.id) == active_id.as_ref())
            {
                l.storage_error = true;
                l.incomplete = true;
            }
        }
        if !self.owns(&account, epoch) {
            return Err("authorization_required".into());
        }
        Ok(View {
            current,
            active_id,
            items: all.into_iter().skip(page * 20).take(20).collect(),
            total,
            page,
            job,
        })
    }
    async fn prepare(
        &self,
        id: &str,
        from: Option<u64>,
        through: Option<u64>,
    ) -> Result<Plan, String> {
        self.flush().await?;
        let (account, epoch) = self.identity()?;
        let store = Arc::clone(&self.store);
        let a = account.clone();
        let id = id.to_owned();
        let prepared = tokio::task::spawn_blocking(move || {
            let (l, captions) = store.snapshot(&a, &id, from, through)?;
            let ranges = policy::chunks(&captions).map_err(str::to_owned)?;
            let plan = Plan {
                token: uuid::Uuid::new_v4().to_string(),
                count: captions.len(),
                requests: policy::analysis_request_count(ranges.len()),
                from: captions.first().ok_or("lesson_empty")?.at,
                through: captions.last().ok_or("lesson_empty")?.at,
                partial: l.incomplete || from.is_some() || through.is_some(),
            };
            Ok::<_, String>(Prepared {
                diagnostic_id: uuid::Uuid::new_v4(),
                plan,
                account: a,
                epoch,
                id,
                captions,
                expires: Instant::now() + Duration::from_secs(120),
                roles: l.roles,
            })
        })
        .await
        .map_err(|_| "lesson_storage")??;
        if !self.owns(&account, epoch) {
            return Err("authorization_required".into());
        }
        let plan = prepared.plan.clone();
        self.runtime.lock().unwrap().prepared = Some(prepared);
        Ok(plan)
    }
    async fn analyze(self: &Arc<Self>, token: &str, consent: bool) -> Result<(), String> {
        if !consent {
            return Err("lesson_consent".into());
        }
        if self.ui_test {
            return Err("lesson_ui_only".into());
        }
        let (account, epoch) = self.identity()?;
        let mut s = self.runtime.lock().unwrap();
        if s.job.busy() {
            return Err("lesson_busy".into());
        }
        let p = s
            .prepared
            .take()
            .filter(|p| {
                p.plan.token == token
                    && p.account == account
                    && p.epoch == epoch
                    && Instant::now() < p.expires
            })
            .ok_or("lesson_plan_expired")?;
        let generation = self.sequence.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
        s.job = Job {
            phase: "analyzing".into(),
            diagnostic_id: Some(p.diagnostic_id.to_string()),
            lesson_id: Some(p.id.clone()),
            steps: p.plan.requests,
            ..Default::default()
        };
        drop(s);
        self.publish();
        let service = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            service.run_analysis(p, generation).await;
        });
        Ok(())
    }
    fn current_job(&self, p: &Prepared, generation: u64) -> bool {
        self.sequence.load(Ordering::SeqCst) == generation && self.owns(&p.account, p.epoch)
    }
    async fn run_analysis(self: Arc<Self>, p: Prepared, generation: u64) {
        let result = self.generate(&p, generation).await;
        let _operation = self.operation.lock().await;
        if !self.current_job(&p, generation) {
            self.diagnostics.record(
                p.diagnostic_id,
                0,
                0,
                &policy::AnalysisDiagnostic {
                    stage: policy::AnalysisStage::Cancelled,
                    ..Default::default()
                },
            );
            return;
        }
        match result {
            Ok(report) => {
                let store = Arc::clone(&self.store);
                let a = p.account.clone();
                let id = p.id.clone();
                let saved = SavedReport {
                    report,
                    generated_at: now(),
                    through: p.plan.through,
                    from: p.plan.from,
                    partial: p.plan.partial,
                    references: p
                        .captions
                        .iter()
                        .map(|c| storage::CaptionIndex {
                            id: c.id.clone(),
                            at: c.at,
                            bytes: c.bytes(),
                            revision: String::new(),
                        })
                        .collect(),
                    chunked: p.plan.requests > 1,
                };
                let result = tokio::task::spawn_blocking(move || {
                    store.update(&a, &id, |l| {
                        l.report = Some(saved);
                        Ok(())
                    })
                })
                .await;
                if !self.current_job(&p, generation) {
                    return;
                }
                let mut s = self.runtime.lock().unwrap();
                s.job.phase = if matches!(result, Ok(Ok(_))) {
                    "done"
                } else {
                    "error"
                }
                .into();
                if s.job.phase == "error" {
                    s.job.error = Some("lesson_storage".into());
                }
                s.job.preview.clear();
                self.diagnostics.record(
                    p.diagnostic_id,
                    p.plan.requests,
                    0,
                    &policy::AnalysisDiagnostic {
                        stage: if s.job.phase == "done" {
                            policy::AnalysisStage::Saved
                        } else {
                            policy::AnalysisStage::Failed
                        },
                        failure: if s.job.phase == "done" {
                            None
                        } else {
                            Some("lesson_storage")
                        },
                        ..Default::default()
                    },
                );
            }
            Err(e) => {
                let mut s = self.runtime.lock().unwrap();
                s.job.phase = "error".into();
                s.job.error = Some(e);
                s.job.preview.clear();
                self.diagnostics.record(
                    p.diagnostic_id,
                    0,
                    0,
                    &policy::AnalysisDiagnostic {
                        stage: policy::AnalysisStage::Failed,
                        failure: Some("lesson_analysis_failed"),
                        ..Default::default()
                    },
                );
            }
        }
        self.publish();
    }
    async fn generate(&self, p: &Prepared, generation: u64) -> Result<policy::Report, String> {
        let client = policy::AnalysisClient::new().map_err(|e| e.code)?;
        let credentials = self
            .app
            .state::<AppState>()
            .settings
            .classroom_credentials()
            .map_err(|_| "lesson_key_invalid")?;
        let ranges = policy::chunks(&p.captions).map_err(str::to_owned)?;
        let mut reports = Vec::new();
        let mut retries = 0;
        for (step, range) in ranges.iter().enumerate() {
            let input = serde_json::json!({"task":"summarize confirmed classroom text; cutoff is provisional", "roles":p.roles,
                "from":p.plan.from,"through":p.plan.through,"incomplete":p.plan.partial,"captions":&p.captions[range.clone()]});
            let chunk_refs = p.captions[range.clone()]
                .iter()
                .map(|c| c.id.clone())
                .collect();
            let report = self
                .request(
                    &client,
                    &credentials,
                    &input,
                    &chunk_refs,
                    p,
                    generation,
                    step + 1,
                    &mut retries,
                )
                .await?;
            reports.push(report);
        }
        if reports.len() == 1 {
            return reports.pop().ok_or_else(|| "lesson_empty".into());
        }

        // Do not put an arbitrary ceiling on classroom length. Instead merge
        // bounded groups of reports repeatedly. Every intermediate request is
        // small enough for the provider context window, while the final
        // report still validates against the complete classroom reference set.
        let mut level = reports;
        let mut step = ranges.len();
        while level.len() > 1 {
            let mut next = Vec::new();
            for group in level.chunks(policy::MERGE_GROUP_SIZE) {
                let group_refs: std::collections::HashSet<String> = group
                    .iter()
                    .flat_map(|report| {
                        report
                            .sections
                            .iter()
                            .flat_map(|section| section.items.iter())
                            .chain(report.student_plan.iter())
                            .flat_map(|item| item.evidence.iter().cloned())
                    })
                    .collect();
                let input = serde_json::json!({
                    "task":"merge this bounded group of classroom reports into one coherent report; retain supplied evidence IDs",
                    "roles":p.roles,
                    "incomplete":p.plan.partial,
                    "chunkReports":group
                });
                step += 1;
                let report = self
                    .request(
                        &client,
                        &credentials,
                        &input,
                        &group_refs,
                        p,
                        generation,
                        step,
                        &mut retries,
                    )
                    .await?;
                next.push(report);
            }
            level = next;
        }
        let report = level.pop().ok_or_else(|| "lesson_empty".to_string())?;
        // A final pass is unnecessary: the hierarchical merge has already
        // produced the same complete schema and the request count is exact.
        Ok(report)
    }
    #[allow(clippy::too_many_arguments)]
    async fn request(
        &self,
        client: &policy::AnalysisClient,
        credentials: &policy::AnalysisCredentials,
        input: &serde_json::Value,
        refs: &std::collections::HashSet<String>,
        p: &Prepared,
        generation: u64,
        step: usize,
        retries: &mut usize,
    ) -> Result<policy::Report, String> {
        loop {
            if !self.current_job(p, generation) {
                return Err("lesson_cancelled".into());
            }
            {
                let mut s = self.runtime.lock().unwrap();
                s.job.phase = "analyzing".into();
                s.job.step = step;
                s.job.attempt = *retries;
                s.job.retry_in = 0;
                s.job.error = None;
                s.job.preview.clear();
            }
            self.publish();
            let attempt = *retries;
            let request = client.request_observed(credentials, input, refs, |event| match event {
                policy::AnalysisEvent::Diagnostic(diagnostic) => {
                    self.diagnostics
                        .record(p.diagnostic_id, step, attempt, &diagnostic)
                }
                policy::AnalysisEvent::Section(section)
                    if step == p.plan.requests && self.current_job(p, generation) =>
                {
                    let mut runtime = self.runtime.lock().unwrap();
                    if self.sequence.load(Ordering::SeqCst) == generation
                        && runtime.job.accepts_preview(p.diagnostic_id, &p.id)
                    {
                        runtime.job.preview.push(section);
                        runtime.job.preview.sort_by_key(|s| {
                            policy::SECTION_IDS
                                .iter()
                                .position(|id| *id == s.id)
                                .unwrap_or(usize::MAX)
                        });
                        drop(runtime);
                        self.publish();
                    }
                }
                _ => {}
            });
            tokio::pin!(request);
            let result = loop {
                tokio::select! {r=&mut request=>break r,_=tokio::time::sleep(Duration::from_millis(200))=>{
                    if !self.current_job(p,generation){
                        self.diagnostics.record(p.diagnostic_id, step, *retries, &policy::AnalysisDiagnostic{stage:policy::AnalysisStage::Cancelled,..Default::default()});
                        return Err("lesson_cancelled".into());
                    }
                }}
            };
            match result {
                Ok(report) => return Ok(report),
                Err(failure) => {
                    if !failure.retryable() || *retries >= 3 {
                        return Err(failure.code.into());
                    }
                    let delay = policy::retry_delay(*retries, failure.retry_after);
                    *retries += 1;
                    self.diagnostics.record(
                        p.diagnostic_id,
                        step,
                        *retries,
                        &policy::AnalysisDiagnostic {
                            stage: policy::AnalysisStage::RetryScheduled,
                            failure: Some(failure.code),
                            ..Default::default()
                        },
                    );
                    let until = Instant::now() + delay;
                    while Instant::now() < until {
                        if !self.current_job(p, generation) {
                            return Err("lesson_cancelled".into());
                        }
                        {
                            let mut s = self.runtime.lock().unwrap();
                            s.job.phase = "retrying".into();
                            s.job.attempt = *retries;
                            s.job.error = Some(failure.code.into());
                            s.job.retry_in =
                                until.saturating_duration_since(Instant::now()).as_secs() + 1;
                            s.job.preview.clear();
                        }
                        self.publish();
                        tokio::time::sleep(Duration::from_millis(500)).await;
                    }
                }
            }
        }
    }
}

#[tauri::command]
pub async fn classroom_open(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.session.authorization.ensure()?;
    show_window(&app, true)
}
fn show_window(app: &AppHandle, focus: bool) -> Result<(), String> {
    let window = if let Some(w) = app.get_webview_window("classroom") {
        w
    } else {
        let monitor = app
            .get_webview_window("overlay")
            .and_then(|w| w.current_monitor().ok().flatten());
        let mut builder = tauri::WebviewWindowBuilder::new(
            app,
            "classroom",
            tauri::WebviewUrl::App("index.html".into()),
        )
        .title("课堂总结 · Teacher Cui")
        .inner_size(480.0, 720.0)
        .min_inner_size(380.0, 420.0)
        .resizable(true)
        .transparent(true)
        .always_on_top(true)
        .focused(focus)
        .visible(false);
        if let Some(m) = monitor {
            let scale = m.scale_factor();
            let size = m.size().to_logical::<f64>(scale);
            let pos = m.position().to_logical::<f64>(scale);
            builder = builder
                .inner_size(
                    480.0f64.min(size.width - 32.0),
                    720.0f64.min(size.height - 64.0),
                )
                .position(pos.x + (size.width - 496.0).max(0.0), pos.y + 32.0);
        }
        builder.build().map_err(|_| "lesson_window")?
    };
    if !focus {
        window.set_focusable(false).map_err(|_| "lesson_window")?;
    }
    window.show().map_err(|_| "lesson_window")?;
    window.set_focusable(true).map_err(|_| "lesson_window")?;
    if focus {
        window.set_focus().map_err(|_| "lesson_window")?;
    }
    Ok(())
}
#[tauri::command]
pub async fn classroom_view(
    state: State<'_, AppState>,
    selected: Option<String>,
    page: usize,
) -> Result<View, String> {
    let s = Arc::clone(&state.session.classroom);
    tokio::task::spawn_blocking(move || s.view(selected.as_deref(), page))
        .await
        .map_err(|_| "lesson_storage")?
}
#[tauri::command]
pub async fn classroom_evidence(
    state: State<'_, AppState>,
    id: String,
    reference: String,
) -> Result<Caption, String> {
    let s = Arc::clone(&state.session.classroom);
    let (a, epoch) = s.identity()?;
    let store = Arc::clone(&s.store);
    let c = tokio::task::spawn_blocking(move || store.caption(&a, &id, &reference))
        .await
        .map_err(|_| "lesson_storage")??;
    if !s.identity().is_ok_and(|v| v.1 == epoch) {
        return Err("authorization_required".into());
    }
    Ok(c)
}
#[tauri::command]
pub async fn classroom_command(
    state: State<'_, AppState>,
    request: Request,
) -> Result<serde_json::Value, String> {
    let s = Arc::clone(&state.session.classroom);
    let _operation = s.operation.lock().await;
    let (account, epoch) = s.identity()?;
    match request {
        Request::Start {
            title,
            roles,
            consent,
            deadline,
            auto,
        } => {
            if !consent {
                return Err("lesson_consent".into());
            }
            if !roles.valid() || title.chars().count() > 100 || title.chars().any(char::is_control)
            {
                return Err("lesson_invalid_settings".into());
            }
            if s.ui_test {
                return Err("lesson_ui_only".into());
            }
            if s.runtime.lock().unwrap().active.is_some() {
                return Err("lesson_active".into());
            }
            if auto && deadline.is_none_or(|d| d <= now()) {
                return Err("lesson_deadline".into());
            }
            let at = now();
            let id = uuid::Uuid::new_v4().to_string();
            let l = Lesson {
                id: id.clone(),
                title: if title.trim().is_empty() {
                    "汉语课堂".into()
                } else {
                    title.trim().into()
                },
                started_at: at,
                ended_at: None,
                roles,
                deadline,
                auto,
                fired: false,
                incomplete: false,
                storage_error: false,
                expired_reminder: false,
                entries: vec![],
                bytes: 0,
                report: None,
            };
            let store = Arc::clone(&s.store);
            let a = account.clone();
            tokio::task::spawn_blocking(move || store.write(&a, &l))
                .await
                .map_err(|_| "lesson_storage")??;
            if !s.owns(&account, epoch) {
                return Err("authorization_required".into());
            }
            s.collection_fault.store(false, Ordering::SeqCst);
            s.collection_limited.store(false, Ordering::SeqCst);
            s.fault_reported.store(false, Ordering::SeqCst);
            s.runtime.lock().unwrap().active = Some(Capture {
                account,
                auth_epoch: epoch,
                id: id.clone(),
                started_at: at,
                deadline,
                auto,
                fired: false,
            });
            s.publish();
            Ok(serde_json::json!({"id":id}))
        }
        Request::End => {
            let active = s
                .runtime
                .lock()
                .unwrap()
                .active
                .take()
                .ok_or("lesson_no_active")?;
            s.flush().await?;
            let fault = s.collection_fault.load(Ordering::SeqCst);
            let limited = s.collection_limited.load(Ordering::SeqCst);
            let store = Arc::clone(&s.store);
            tokio::task::spawn_blocking(move || {
                store.update(&account, &active.id, |l| {
                    l.ended_at = Some(now());
                    l.auto = false;
                    l.storage_error |= fault;
                    l.incomplete |= fault || limited;
                    Ok(())
                })
            })
            .await
            .map_err(|_| "lesson_storage")??;
            s.publish();
            Ok(serde_json::Value::Null)
        }
        Request::Configure {
            id,
            deadline,
            auto,
            rearm,
            roles,
        } => {
            if roles.as_ref().is_some_and(|r| !r.valid()) {
                return Err("lesson_invalid_settings".into());
            }
            if auto && deadline.is_none_or(|d| d <= now()) {
                return Err("lesson_deadline".into());
            }
            {
                let state = s.runtime.lock().unwrap();
                state
                    .active
                    .as_ref()
                    .filter(|a| a.id == id)
                    .ok_or("lesson_no_active")?;
            }
            let store = Arc::clone(&s.store);
            let saved_id = id.clone();
            let a = account.clone();
            tokio::task::spawn_blocking(move || {
                store.update(&a, &saved_id, |l| {
                    l.deadline = deadline;
                    l.auto = auto;
                    l.expired_reminder = false;
                    if let Some(roles) = roles {
                        l.roles = roles;
                    }
                    if rearm {
                        l.fired = false;
                    }
                    Ok(())
                })
            })
            .await
            .map_err(|_| "lesson_storage")??;
            if !s.owns(&account, epoch) {
                return Err("authorization_required".into());
            }
            {
                let mut state = s.runtime.lock().unwrap();
                let a = state
                    .active
                    .as_mut()
                    .filter(|a| a.id == id)
                    .ok_or("lesson_no_active")?;
                a.deadline = deadline;
                a.auto = auto;
                if rearm {
                    a.fired = false;
                }
            }
            s.publish();
            Ok(serde_json::Value::Null)
        }
        Request::Prepare { id, from, through } => {
            serde_json::to_value(s.prepare(&id, from, through).await?)
                .map_err(|_| "lesson_invalid_settings".into())
        }
        Request::Analyze { token, consent } => {
            s.analyze(&token, consent).await?;
            Ok(serde_json::Value::Null)
        }
        Request::Cancel => {
            s.sequence.fetch_add(1, Ordering::SeqCst);
            let mut state = s.runtime.lock().unwrap();
            state.prepared = None;
            state.job.phase = "cancelled".into();
            state.job.error = None;
            state.job.preview.clear();
            drop(state);
            s.publish();
            Ok(serde_json::Value::Null)
        }
        Request::Delete { id, confirm } => {
            if !confirm {
                return Err("lesson_confirmation".into());
            }
            {
                let state = s.runtime.lock().unwrap();
                if state.active.as_ref().is_some_and(|a| a.id == id)
                    || state.job.busy() && state.job.lesson_id.as_deref() == Some(&id)
                {
                    return Err("lesson_busy".into());
                }
            }
            let store = Arc::clone(&s.store);
            tokio::task::spawn_blocking(move || store.delete(&account, &id))
                .await
                .map_err(|_| "lesson_storage")??;
            s.publish();
            Ok(serde_json::Value::Null)
        }
        Request::Export {
            id,
            student,
            language,
            format,
        } => {
            if !matches!(language.as_str(), "zh" | "en" | "both")
                || !matches!(format.as_str(), "md" | "txt")
            {
                return Err("lesson_invalid_settings".into());
            }
            let store = Arc::clone(&s.store);
            let l = tokio::task::spawn_blocking(move || store.read(&account, &id))
                .await
                .map_err(|_| "lesson_storage")??;
            let report = l.report.ok_or("lesson_no_report")?;
            let content = export_report(&l.title, &report, student, &language, &format);
            let app = s.app.clone();
            let path = tokio::task::spawn_blocking(move || {
                app.dialog()
                    .file()
                    .set_file_name(format!("TeacherCui-lesson.{}", format))
                    .blocking_save_file()
            })
            .await
            .map_err(|_| "lesson_export")?;
            if let Some(path) = path {
                let path = path.into_path().map_err(|_| "lesson_export")?;
                if !s.identity().is_ok_and(|v| v.1 == epoch) {
                    return Err("authorization_required".into());
                }
                tokio::task::spawn_blocking(move || std::fs::write(path, content))
                    .await
                    .map_err(|_| "lesson_export")?
                    .map_err(|_| "lesson_export")?;
                return Ok(serde_json::json!({"saved":true}));
            }
            Ok(serde_json::json!({"saved":false}))
        }
    }
}
fn export_report(
    title: &str,
    saved: &SavedReport,
    student: bool,
    language: &str,
    format: &str,
) -> String {
    let mut text = format!("{}{}\n\n", if format == "md" { "# " } else { "" }, title);
    let groups: Vec<(&str, &[policy::Insight])> = if student {
        vec![("学生版计划", &saved.report.student_plan)]
    } else {
        saved
            .report
            .sections
            .iter()
            .map(|s| (section_title(&s.id), s.items.as_slice()))
            .collect()
    };
    for (heading, items) in groups {
        text.push_str(&format!(
            "{}{heading}\n",
            if format == "md" { "## " } else { "" }
        ));
        for item in items {
            if language != "en" {
                text.push_str(&item.text.zh);
                text.push('\n');
            }
            if language != "zh" {
                text.push_str(&item.text.en);
                text.push('\n');
            }
            text.push('\n');
        }
    }
    text
}

fn section_title(id: &str) -> &str {
    match id {
        "keypoints" => "本课要点",
        "progress" => "学生进步",
        "practiceNeeds" => "待巩固点",
        "nextLesson" => "下节课计划",
        "exercises" => "巩固练习",
        "ending" => "精彩收尾",
        _ => "课堂讲评",
    }
}

#[cfg(test)]
mod progress_tests {
    use super::*;
    #[test]
    fn only_the_current_busy_task_and_lesson_may_publish_provisional_modules() {
        let task = uuid::Uuid::new_v4();
        let mut job = Job {
            phase: "analyzing".into(),
            lesson_id: Some("lesson-a".into()),
            diagnostic_id: Some(task.to_string()),
            ..Default::default()
        };
        assert!(job.accepts_preview(task, "lesson-a"));
        assert!(!job.accepts_preview(uuid::Uuid::new_v4(), "lesson-a"));
        assert!(!job.accepts_preview(task, "lesson-b"));
        for phase in ["cancelled", "error", "done", ""] {
            job.phase = phase.into();
            assert!(!job.accepts_preview(task, "lesson-a"));
        }
    }
}
