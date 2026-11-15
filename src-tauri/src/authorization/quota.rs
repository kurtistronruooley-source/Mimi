//! Account metering adapter; no audio, captions, passwords or bearer tokens.
use crate::settings_store::{ProtectedPasswordStore, SecretStore};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, path::PathBuf, sync::Mutex, time::Instant};

const DAY: u64 = 86_400_000;
const OFFSET: u64 = 8 * 3_600_000;
const STORAGE_ERROR: &str = "quota_storage_unavailable";
fn day(at: u64) -> u64 {
    at.saturating_add(OFFSET) / DAY
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct VerifiedQuota {
    pub day: u64,
    pub limit_ms: u64,
    pub used_ms: u64,
    pub reported_ms: u64,
    pub meter_id: String,
    pub notice: String,
    pub notification: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReportDay {
    day: u64,
    used_ms: u64,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Report {
    meter_id: String,
    days: Vec<ReportDay>,
}
#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaSnapshot {
    pub day: u64,
    pub limit_ms: u64,
    pub used_ms: u64,
    pub remaining_ms: u64,
    pub notice: String,
    pub notification: String,
    pub storage_error: bool,
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
struct Journal {
    meter_id: String,
    days: BTreeMap<u64, u64>,
}
impl Default for Journal {
    fn default() -> Self {
        Self {
            meter_id: uuid::Uuid::new_v4().to_string(),
            days: BTreeMap::new(),
        }
    }
}
#[derive(Default)]
struct Meter {
    username: String,
    journal: Journal,
    budget: Option<VerifiedQuota>,
    anchor: Option<(u64, Instant)>,
    cursor: Option<Instant>,
    running: bool,
    force_stop: bool,
    dirty: bool,
    storage_error: bool,
}
impl Meter {
    fn time_at(&self, now: Instant) -> Option<u64> {
        self.anchor.map(|(at, instant)| {
            at.saturating_add(
                now.saturating_duration_since(instant)
                    .as_millis()
                    .min(u64::MAX as u128) as u64,
            )
        })
    }
    fn snapshot(&self, now: Instant) -> Option<QuotaSnapshot> {
        let budget = self.budget.as_ref()?;
        let current_day = day(self.time_at(now)?);
        let local = self.journal.days.get(&current_day).copied().unwrap_or(0);
        let used = if current_day == budget.day {
            budget
                .used_ms
                .saturating_add(local.saturating_sub(budget.reported_ms))
        } else {
            local
        };
        Some(QuotaSnapshot {
            day: current_day,
            limit_ms: budget.limit_ms,
            used_ms: used,
            remaining_ms: budget.limit_ms.saturating_sub(used),
            notice: budget.notice.clone(),
            notification: budget.notification.clone(),
            storage_error: self.storage_error,
        })
    }
    fn advance(&mut self, now: Instant, running: bool) {
        let Some(end) = self.time_at(now) else {
            self.running = false;
            return;
        };
        let mut start = self
            .cursor
            .and_then(|cursor| self.time_at(cursor))
            .unwrap_or(end)
            .min(end);
        if self.running && !self.force_stop {
            while start < end {
                let current_day = day(start);
                let boundary = (current_day + 1) * DAY - OFFSET;
                let span = (end.min(boundary) - start).min(DAY);
                let Some(budget) = self.budget.as_ref() else {
                    break;
                };
                let local = self.journal.days.get(&current_day).copied().unwrap_or(0);
                let used = if current_day == budget.day {
                    budget
                        .used_ms
                        .saturating_add(local.saturating_sub(budget.reported_ms))
                } else {
                    local
                };
                let available = budget.limit_ms.saturating_sub(used);
                let charge = span.min(available);
                if charge > 0 {
                    *self.journal.days.entry(current_day).or_default() =
                        local.saturating_add(charge).min(DAY);
                    self.dirty = true;
                }
                if span >= available {
                    self.force_stop = true;
                    break;
                }
                start += span;
            }
        }
        let today = day(end);
        self.journal
            .days
            .retain(|entry, _| *entry >= today.saturating_sub(1) && *entry <= today);
        self.cursor = Some(now);
        self.running = running;
        if !running {
            self.force_stop = false;
        }
    }
}

pub(super) struct QuotaMeter {
    inner: Mutex<Meter>,
    storage: Mutex<()>,
    store: Option<ProtectedPasswordStore>,
}
impl QuotaMeter {
    pub fn new(directory: Option<PathBuf>) -> Self {
        Self {
            inner: Mutex::new(Meter::default()),
            storage: Mutex::new(()),
            store: directory.map(ProtectedPasswordStore::new),
        }
    }
    pub fn prepare(&self, username: &str) -> Result<Report, String> {
        // Use the same lock order as checkpoint: never load an older journal
        // while a previous account checkpoint is still replacing it.
        let storage = self.storage.lock().unwrap();
        let mut state = self.inner.lock().unwrap();
        let username = username.to_ascii_lowercase();
        let journal = if let Some(store) = &self.store {
            store
                .load("teacher-cui-daily-usage", &username)
                .map_err(|_| STORAGE_ERROR)?
                .map(|raw| serde_json::from_str::<Journal>(&raw).map_err(|_| STORAGE_ERROR))
                .transpose()?
                .unwrap_or_default()
        } else {
            Journal::default()
        };
        if journal.days.len() > 2
            || journal.days.values().any(|used| *used > DAY)
            || uuid::Uuid::parse_str(&journal.meter_id).is_err()
        {
            return Err(STORAGE_ERROR.into());
        }
        *state = Meter {
            username,
            journal,
            dirty: true,
            ..Meter::default()
        };
        drop(state);
        drop(storage);
        self.checkpoint()?;
        Ok(self.report())
    }
    pub fn report(&self) -> Report {
        let state = self.inner.lock().unwrap();
        Report {
            meter_id: state.journal.meter_id.clone(),
            days: state
                .journal
                .days
                .iter()
                .map(|(day, used_ms)| ReportDay {
                    day: *day,
                    used_ms: *used_ms,
                })
                .collect(),
        }
    }
    pub fn apply(
        &self,
        quota: VerifiedQuota,
        server_time: u64,
        requested: Instant,
    ) -> Result<(), String> {
        let mut state = self.inner.lock().unwrap();
        if quota.day != day(server_time)
            || quota.limit_ms > DAY
            || quota.used_ms > DAY * 1_000_000
            || quota.reported_ms > DAY
            || quota.notice.chars().count() > 300
            || quota.notification.chars().count() > 300
            || quota.meter_id != state.journal.meter_id
            || quota.reported_ms > state.journal.days.get(&quota.day).copied().unwrap_or(0)
        {
            return Err("authorization_unavailable".into());
        }
        let now = Instant::now().max(requested);
        let running = state.running;
        state.advance(now, running);
        state.anchor = Some((server_time, requested));
        state.cursor = Some(now);
        state.budget = Some(quota);
        Ok(())
    }
    pub fn observe(&self, running: bool, now: Instant) -> bool {
        let mut state = self.inner.lock().unwrap();
        state.advance(now, running);
        running
            && (state.force_stop
                || state.storage_error
                || state
                    .snapshot(now)
                    .is_some_and(|quota| quota.remaining_ms == 0))
    }
    pub fn snapshot(&self, now: Instant) -> Option<QuotaSnapshot> {
        let mut state = self.inner.lock().unwrap();
        let running = state.running;
        state.advance(now, running);
        state.snapshot(now)
    }
    pub fn checkpoint(&self) -> Result<(), String> {
        let _storage = self.storage.lock().unwrap();
        let state = self.inner.lock().unwrap();
        if !state.dirty {
            return Ok(());
        }
        let username = state.username.clone();
        let journal = state.journal.clone();
        drop(state);
        let persist = || -> Result<(), String> {
            if let Some(store) = &self.store {
                let raw = serde_json::to_string(&journal).map_err(|_| STORAGE_ERROR)?;
                store
                    .save("teacher-cui-daily-usage", &username, &raw)
                    .map_err(|_| STORAGE_ERROR)?;
            }
            Ok(())
        };
        let result = persist();
        let mut state = self.inner.lock().unwrap();
        if state.username == username {
            state.storage_error = result.is_err();
            if result.is_ok() && state.journal == journal {
                state.dirty = false;
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    fn meter(limit: u64, at: u64) -> (QuotaMeter, Instant) {
        let meter = QuotaMeter::new(None);
        let report = meter.prepare("student").unwrap();
        let now = Instant::now();
        meter
            .apply(
                VerifiedQuota {
                    day: day(at),
                    limit_ms: limit,
                    used_ms: 0,
                    reported_ms: 0,
                    meter_id: report.meter_id,
                    notice: "notice".into(),
                    notification: "notification".into(),
                },
                at,
                now,
            )
            .unwrap();
        (meter, now)
    }
    #[test]
    fn silence_counts_once_pause_and_stop_do_not_and_exhaustion_is_local() {
        let (m, now) = meter(60_000, 1_000_000);
        m.observe(true, now);
        m.observe(false, now + Duration::from_secs(20));
        m.observe(true, now + Duration::from_secs(200));
        assert_eq!(
            m.snapshot(now + Duration::from_secs(210))
                .unwrap()
                .remaining_ms,
            30_000
        );
        assert!(m.observe(true, now + Duration::from_secs(240)));
        assert_eq!(
            m.snapshot(now + Duration::from_secs(500))
                .unwrap()
                .remaining_ms,
            0
        );
    }
    #[test]
    fn beijing_midnight_resets_but_does_not_restart_stopped_capture() {
        let at = 100 * DAY - OFFSET - 10_000;
        let (m, now) = meter(60_000, at);
        m.observe(true, now);
        m.observe(false, now + Duration::from_secs(5));
        let next = m.snapshot(now + Duration::from_secs(11)).unwrap();
        assert_eq!(next.remaining_ms, 60_000);
        assert!(!m.inner.lock().unwrap().running);
        assert_eq!(m.report().days.len(), 1);
    }
    #[test]
    fn delayed_ack_preserves_time_consumed_during_network_request_and_admin_notices() {
        let (m, now) = meter(60_000, 1_000_000);
        m.observe(true, now);
        m.observe(true, now + Duration::from_secs(20));
        let report = m.report();
        let mut state = m.inner.lock().unwrap();
        state.budget.as_mut().unwrap().used_ms = 20_000;
        state.budget.as_mut().unwrap().reported_ms = report.days[0].used_ms;
        drop(state);
        assert_eq!(
            m.snapshot(now + Duration::from_secs(25))
                .unwrap()
                .remaining_ms,
            35_000
        );
        assert_eq!(
            m.snapshot(now + Duration::from_secs(25))
                .unwrap()
                .notification,
            "notification"
        );
    }
    #[test]
    fn exhaustion_before_midnight_cannot_silently_continue_after_suspend() {
        let at = 100 * DAY - OFFSET - 10_000;
        let (m, now) = meter(5_000, at);
        m.observe(true, now);
        assert!(m.observe(true, now + Duration::from_secs(20)));
        assert_eq!(
            m.snapshot(now + Duration::from_secs(20))
                .unwrap()
                .remaining_ms,
            5_000
        );
        assert!(m.observe(true, now + Duration::from_secs(30)));
        m.observe(false, now + Duration::from_secs(30));
        assert!(!m.observe(true, now + Duration::from_secs(31)));
        assert_eq!(
            m.snapshot(now + Duration::from_secs(32))
                .unwrap()
                .remaining_ms,
            4_000
        );
    }
    #[cfg(windows)]
    #[test]
    fn corrupt_journal_blocks_login_without_replacing_evidence() {
        let dir = tempfile::tempdir().unwrap();
        let m = QuotaMeter::new(Some(dir.path().to_owned()));
        m.prepare("student").unwrap();
        let path = dir.path().join("credentials.dpapi");
        std::fs::write(&path, b"corrupt-test-journal").unwrap();
        assert!(m.prepare("student").is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"corrupt-test-journal");
    }
    #[cfg(windows)]
    #[test]
    fn checkpoint_survives_restart_and_is_dpapi_encrypted() {
        let dir = tempfile::tempdir().unwrap();
        let m = QuotaMeter::new(Some(dir.path().to_owned()));
        let first = m.prepare("student").unwrap();
        m.inner.lock().unwrap().journal.days.insert(20000, 12_000);
        m.inner.lock().unwrap().dirty = true;
        m.checkpoint().unwrap();
        let reopened = QuotaMeter::new(Some(dir.path().to_owned()));
        let report = reopened.prepare("STUDENT").unwrap();
        assert_eq!(report.meter_id, first.meter_id);
        assert_eq!(report.days[0].used_ms, 12_000);
        let bytes = std::fs::read(dir.path().join("credentials.dpapi")).unwrap();
        assert!(!bytes
            .windows(first.meter_id.len())
            .any(|part| part == first.meter_id.as_bytes()));
    }
}
