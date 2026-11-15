//! Private bounded content-free JSONL. No generic string/value logging API.
use mimi_runtime::classroom::AnalysisDiagnostic;
use serde::Serialize;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};

const LIMIT: u64 = 512 * 1024;
pub(super) struct Journal {
    directory: Option<PathBuf>,
    access: Mutex<()>,
    pub failed: AtomicBool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Record<'a> {
    schema: &'static str,
    app_version: &'static str,
    at_ms: u64,
    task: uuid::Uuid,
    step: usize,
    attempt: usize,
    observation: &'a AnalysisDiagnostic,
}
impl Journal {
    pub fn new(directory: Option<PathBuf>) -> Self {
        let unavailable = directory.is_none();
        Self {
            directory,
            access: Mutex::new(()),
            failed: AtomicBool::new(unavailable),
        }
    }
    pub fn record(
        &self,
        task: uuid::Uuid,
        step: usize,
        attempt: usize,
        observation: &AnalysisDiagnostic,
    ) {
        let Some(directory) = &self.directory else {
            return;
        };
        let _guard = self.access.lock().unwrap();
        let result = self.append(directory, task, step, attempt, observation);
        self.failed.store(result.is_err(), Ordering::SeqCst);
        if result.is_err() {
            tracing::warn!(
                failure = "lesson_diagnostics_storage",
                "classroom_diagnostic_write_failed"
            );
        }
    }
    fn append(
        &self,
        directory: &Path,
        task: uuid::Uuid,
        step: usize,
        attempt: usize,
        observation: &AnalysisDiagnostic,
    ) -> std::io::Result<()> {
        crate::settings_store::private_diagnostic_directory(directory)?;
        let current = directory.join("classroom.jsonl");
        let previous = directory.join("classroom.previous.jsonl");
        for path in [&current, &previous] {
            reject_link(path)?;
        }
        if current
            .metadata()
            .map(|m| m.len() >= LIMIT)
            .unwrap_or(false)
        {
            // Exact two task-owned log files only; never remove user classroom data.
            match fs::remove_file(&previous) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
            fs::rename(&current, &previous)?;
        }
        let record = Record {
            schema: "teacher-cui.classroom.diagnostics.v1",
            app_version: env!("CARGO_PKG_VERSION"),
            at_ms: super::now(),
            task,
            step,
            attempt,
            observation,
        };
        let mut bytes = serde_json::to_vec(&record)?;
        bytes.push(b'\n');
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&current)?;
        crate::settings_store::private_diagnostic_file(&current)?;
        file.write_all(&bytes)?;
        file.sync_data()
    }
}
fn reject_link(path: &Path) -> std::io::Result<()> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err(std::io::ErrorKind::PermissionDenied.into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn persists_typed_content_free_records_and_rotates_only_its_two_files() {
        let temp = tempfile::tempdir().unwrap();
        let directory = temp.path().join("diagnostics");
        let journal = Journal::new(Some(directory.clone()));
        let task = uuid::Uuid::new_v4();
        let d = AnalysisDiagnostic {
            failure: Some("lesson_invalid_evidence"),
            reference_count: 83,
            invalid_reference_count: 2,
            ..Default::default()
        };
        journal.record(task, 1, 0, &d);
        let current = directory.join("classroom.jsonl");
        let value: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&current).unwrap()).unwrap();
        assert_eq!(value["observation"]["invalidReferenceCount"], 2);
        assert_eq!(value["task"], task.to_string());
        let keys: Vec<_> = value["observation"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert!(!keys.iter().any(|k| [
            "text", "audio", "key", "token", "captions", "report", "endpoint", "account"
        ]
        .contains(k)));
        fs::write(directory.join("keep.txt"), b"unrelated").unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&current)
            .unwrap()
            .set_len(LIMIT)
            .unwrap();
        journal.record(task, 2, 1, &d);
        assert_eq!(
            directory
                .join("classroom.previous.jsonl")
                .metadata()
                .unwrap()
                .len(),
            LIMIT
        );
        assert_eq!(fs::read(directory.join("keep.txt")).unwrap(), b"unrelated");
        assert!(!journal.failed.load(Ordering::SeqCst));
        assert!(current.metadata().unwrap().len() < 4096);
        let reopened = Journal::new(Some(directory.clone()));
        reopened.record(task, 3, 1, &d);
        assert_eq!(fs::read_to_string(current).unwrap().lines().count(), 2);
    }
    #[test]
    fn write_failure_is_observable_without_breaking_analysis_or_touching_other_files() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("not-a-directory");
        fs::write(&path, b"keep").unwrap();
        let journal = Journal::new(Some(path.clone()));
        journal.record(uuid::Uuid::new_v4(), 1, 0, &AnalysisDiagnostic::default());
        assert!(journal.failed.load(Ordering::SeqCst));
        assert_eq!(fs::read(path).unwrap(), b"keep");
    }
}
