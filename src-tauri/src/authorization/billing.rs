//! App-layer account metering only; no provider content or credentials.
use crate::settings_store::{ProtectedPasswordStore, SecretStore};
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, sync::Mutex, time::Instant};

const ERROR: &str = "billing_storage_unavailable";
const MAX_PENDING: usize = 16_000;
#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
struct Slice {
    seq: u64,
    start: u64,
    end: u64,
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
struct Journal {
    meter_id: String,
    next_seq: u64,
    pending: Vec<Slice>,
    #[serde(default)]
    draft: Option<(u64, u64)>,
}
impl Default for Journal {
    fn default() -> Self {
        Self {
            meter_id: uuid::Uuid::new_v4().to_string(),
            next_seq: 1,
            pending: Vec::new(),
            draft: None,
        }
    }
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Report {
    protocol: u8,
    meter_id: String,
    slices: Vec<Slice>,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct VerifiedBilling {
    pub protocol: u8,
    pub mode: String,
    pub revision: u64,
    pub meter_id: String,
    pub ack_seq: u64,
    pub period: Option<Period>,
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Period {
    pub id: String,
    pub name: String,
    pub started_at: u64,
    pub used_ms: u64,
}
#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BillingSnapshot {
    pub mode: String,
    pub period: Option<Period>,
    pub pending: bool,
    pub storage_error: bool,
}
#[derive(Default)]
struct State {
    username: String,
    journal: Journal,
    verified: Option<VerifiedBilling>,
    anchor: Option<(u64, Instant)>,
    cursor: Option<Instant>,
    running: bool,
    draft: Option<(u64, u64)>,
    dirty: bool,
    storage_error: bool,
}
impl State {
    fn at(&self, now: Instant) -> Option<u64> {
        self.anchor.map(|(at, base)| {
            at.saturating_add(
                now.saturating_duration_since(base)
                    .as_millis()
                    .min(u64::MAX as u128) as u64,
            )
        })
    }
    fn seal(&mut self) {
        if let Some((start, end)) = self.draft.take() {
            if self.journal.pending.len() >= MAX_PENDING {
                self.draft = Some((start, end));
                self.storage_error = true;
                return;
            }
            let seq = self.journal.next_seq;
            self.journal.pending.push(Slice { seq, start, end });
            self.journal.next_seq += 1;
            self.dirty = true;
        }
    }
    fn advance(&mut self, now: Instant, running: bool) {
        if let (Some(cursor), Some(end)) = (self.cursor, self.at(now)) {
            // The 1s monitor owns checkpoints. A suspend/stalled-monitor gap is
            // never billed as if translation had run throughout that gap.
            let elapsed = now.saturating_duration_since(cursor);
            if self.running && elapsed.as_millis() <= 5000 && !self.storage_error {
                let start = self.at(cursor).unwrap_or(end);
                if end > start {
                    if self.draft.is_some_and(|(_, previous)| previous != start) {
                        self.seal();
                    }
                    let begin = self.draft.map_or(start, |(begin, _)| begin);
                    self.draft = Some((begin, end));
                    self.dirty = true;
                    if end - begin >= 30_000 {
                        self.seal();
                    }
                }
            } else {
                self.seal();
            }
        }
        if !running {
            self.seal();
        }
        self.cursor = Some(now);
        self.running = running;
    }
}
pub(super) struct BillingMeter {
    state: Mutex<State>,
    storage: Mutex<()>,
    store: Option<ProtectedPasswordStore>,
}
impl BillingMeter {
    pub fn new(directory: Option<PathBuf>) -> Self {
        Self {
            state: Mutex::new(State::default()),
            storage: Mutex::new(()),
            store: directory.map(ProtectedPasswordStore::new),
        }
    }
    pub fn prepare(&self, username: &str) -> Result<Report, String> {
        let storage = self.storage.lock().unwrap();
        let mut s = self.state.lock().unwrap();
        let username = username.to_ascii_lowercase();
        let journal = if let Some(store) = &self.store {
            store
                .load("teacher-cui-cycle-usage", &username)
                .map_err(|_| ERROR)?
                .map(|v| serde_json::from_str::<Journal>(&v).map_err(|_| ERROR))
                .transpose()?
                .unwrap_or_default()
        } else {
            Journal::default()
        };
        if journal.pending.len() > MAX_PENDING
            || uuid::Uuid::parse_str(&journal.meter_id).is_err()
            || journal.next_seq == 0
            || journal.pending.iter().any(|p| {
                p.seq == 0
                    || p.seq >= journal.next_seq
                    || p.start >= p.end
                    || p.end - p.start > 3_600_000
            })
            || journal
                .pending
                .windows(2)
                .any(|w| w[0].seq + 1 != w[1].seq || w[0].end > w[1].start)
        {
            return Err(ERROR.into());
        }
        let mut journal = journal;
        let draft = journal.draft.take();
        if draft.is_some_and(|(start, end)| start >= end || end - start > 3_600_000) {
            return Err(ERROR.into());
        }
        *s = State {
            username,
            journal,
            draft,
            dirty: true,
            ..State::default()
        };
        drop(s);
        drop(storage);
        self.report()
    }
    pub fn report(&self) -> Result<Report, String> {
        {
            self.state.lock().unwrap().seal();
        }
        self.checkpoint()?;
        let s = self.state.lock().unwrap();
        Ok(Report {
            protocol: 1,
            meter_id: s.journal.meter_id.clone(),
            slices: s.journal.pending.iter().take(64).cloned().collect(),
        })
    }
    pub fn apply(
        &self,
        v: VerifiedBilling,
        server_time: u64,
        requested: Instant,
    ) -> Result<(), String> {
        let mut s = self.state.lock().unwrap();
        if v.protocol != 1
            || !matches!(v.mode.as_str(), "daily" | "billing")
            || v.meter_id != s.journal.meter_id
            || v.ack_seq >= s.journal.next_seq
            || v.mode == "billing" && v.period.is_none()
            || v.period.as_ref().is_some_and(|p| {
                p.started_at > server_time || p.id.len() > 64 || p.name.chars().count() > 80
            })
            || s.verified
                .as_ref()
                .is_some_and(|old| v.revision < old.revision || v.ack_seq < old.ack_seq)
        {
            return Err("authorization_unavailable".into());
        }
        let now = Instant::now().max(requested);
        let running = s.running;
        s.advance(now, running);
        s.seal();
        s.journal.pending.retain(|p| p.seq > v.ack_seq);
        s.dirty = true;
        // Do not move elapsed-time coordinates backwards on re-anchoring.
        if s.anchor.is_none() {
            let after_saved = s.journal.pending.last().map_or(0, |p| p.end);
            s.anchor = Some((server_time.max(after_saved), now));
            s.cursor = Some(now);
        } else {
            let at_now = s.at(now).unwrap_or(0).max(server_time);
            s.anchor = Some((at_now, now));
            s.cursor = Some(now);
        }
        s.verified = Some(v);
        drop(s);
        self.checkpoint()
    }
    pub fn observe(&self, running: bool, now: Instant) -> bool {
        let mut s = self.state.lock().unwrap();
        s.advance(now, running);
        running && s.storage_error
    }
    pub fn is_billing(&self) -> bool {
        self.state
            .lock()
            .unwrap()
            .verified
            .as_ref()
            .is_some_and(|v| v.mode == "billing")
    }
    pub fn snapshot(&self, now: Instant) -> Option<BillingSnapshot> {
        let mut s = self.state.lock().unwrap();
        let running = s.running;
        s.advance(now, running);
        let v = s.verified.as_ref()?;
        let mut period = v.period.clone();
        if let Some(p) = period.as_mut() {
            for i in &s.journal.pending {
                p.used_ms = p
                    .used_ms
                    .saturating_add(i.end.saturating_sub(i.start.max(p.started_at)));
            }
            if let Some((start, end)) = s.draft {
                p.used_ms = p
                    .used_ms
                    .saturating_add(end.saturating_sub(start.max(p.started_at)));
            }
        }
        Some(BillingSnapshot {
            mode: v.mode.clone(),
            period,
            pending: !s.journal.pending.is_empty() || s.draft.is_some(),
            storage_error: s.storage_error,
        })
    }
    pub fn checkpoint(&self) -> Result<(), String> {
        let _storage = self.storage.lock().unwrap();
        let s = self.state.lock().unwrap();
        if !s.dirty {
            return Ok(());
        }
        let username = s.username.clone();
        let mut journal = s.journal.clone();
        journal.draft = s.draft;
        drop(s);
        let persist = || -> Result<(), String> {
            if let Some(store) = &self.store {
                store
                    .save(
                        "teacher-cui-cycle-usage",
                        &username,
                        &serde_json::to_string(&journal).map_err(|_| ERROR)?,
                    )
                    .map_err(|_| ERROR)?;
            }
            Ok(())
        };
        let result = persist();
        let mut s = self.state.lock().unwrap();
        if s.username == username {
            s.storage_error = result.is_err() || s.journal.pending.len() >= MAX_PENDING;
            let mut current = s.journal.clone();
            current.draft = s.draft;
            if result.is_ok() && current == journal {
                s.dirty = false;
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    #[cfg(windows)]
    #[test]
    fn dpapi_tail_survives_relaunch_and_corruption_never_resets_usage() {
        let directory = tempfile::tempdir().unwrap();
        let m = BillingMeter::new(Some(directory.path().to_path_buf()));
        let r = m.prepare("student").unwrap();
        let now = Instant::now();
        m.apply(
            VerifiedBilling {
                protocol: 1,
                mode: "billing".into(),
                revision: 1,
                meter_id: r.meter_id.clone(),
                ack_seq: 0,
                period: Some(Period {
                    id: "c".into(),
                    name: "".into(),
                    started_at: 1000,
                    used_ms: 0,
                }),
            },
            1000,
            now,
        )
        .unwrap();
        let t = m.state.lock().unwrap().anchor.unwrap().1;
        m.observe(true, t);
        m.observe(true, t + Duration::from_secs(1));
        m.checkpoint().unwrap();
        drop(m);
        let reopened = BillingMeter::new(Some(directory.path().to_path_buf()));
        let report = reopened.prepare("student").unwrap();
        assert_eq!(report.meter_id, r.meter_id);
        assert_eq!(report.slices[0].end - report.slices[0].start, 1000);
        let bytes = std::fs::read(directory.path().join("credentials.dpapi")).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains(&r.meter_id));
        std::fs::write(directory.path().join("credentials.dpapi"), b"damaged").unwrap();
        assert!(BillingMeter::new(Some(directory.path().to_path_buf()))
            .prepare("student")
            .is_err());
    }
    fn fixture() -> (BillingMeter, Instant) {
        let m = BillingMeter::new(None);
        let r = m.prepare("student").unwrap();
        let now = Instant::now();
        m.apply(
            VerifiedBilling {
                protocol: 1,
                mode: "billing".into(),
                revision: 1,
                meter_id: r.meter_id,
                ack_seq: 0,
                period: Some(Period {
                    id: "cycle".into(),
                    name: "".into(),
                    started_at: 1000,
                    used_ms: 0,
                }),
            },
            1000,
            now,
        )
        .unwrap();
        let anchor = m.state.lock().unwrap().anchor.unwrap().1;
        (m, anchor)
    }
    #[test]
    fn run_once_pause_and_suspend_do_not_bill() {
        let (m, t) = fixture();
        m.observe(true, t);
        m.observe(true, t + Duration::from_secs(1));
        m.observe(false, t + Duration::from_secs(2));
        m.observe(true, t + Duration::from_secs(100));
        m.observe(true, t + Duration::from_secs(101));
        m.observe(true, t + Duration::from_secs(500));
        assert_eq!(
            m.snapshot(t + Duration::from_secs(500))
                .unwrap()
                .period
                .unwrap()
                .used_ms,
            3000
        );
        assert_eq!(
            m.report()
                .unwrap()
                .slices
                .iter()
                .map(|s| s.end - s.start)
                .sum::<u64>(),
            3000
        );
    }
    #[test]
    fn reports_are_durable_replayable_and_scoped() {
        let (m, t) = fixture();
        m.observe(true, t);
        m.observe(false, t + Duration::from_secs(1));
        let a = m.report().unwrap();
        let b = m.report().unwrap();
        assert_eq!(a.slices, b.slices);
        assert_eq!(m.prepare("other").unwrap().slices.len(), 0);
    }
    #[test]
    fn ack_removes_only_confirmed_time_and_reset_clips_pending() {
        let (m, t) = fixture();
        m.observe(true, t);
        m.observe(true, t + Duration::from_secs(1));
        m.report().unwrap();
        m.observe(false, t + Duration::from_secs(2));
        let r = m.report().unwrap();
        m.apply(
            VerifiedBilling {
                protocol: 1,
                mode: "billing".into(),
                revision: 2,
                meter_id: r.meter_id,
                ack_seq: 1,
                period: Some(Period {
                    id: "new".into(),
                    name: "".into(),
                    started_at: 2500,
                    used_ms: 0,
                }),
            },
            3000,
            t + Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(m.report().unwrap().slices.len(), 1);
        assert_eq!(
            m.snapshot(t + Duration::from_secs(2))
                .unwrap()
                .period
                .unwrap()
                .used_ms,
            500
        );
    }
}
