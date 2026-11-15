//! Private per-account/per-class protected files. No transcripts in preferences.
use crate::settings_store::{ProtectedPasswordStore, SecretStore};
pub use mimi_runtime::classroom::ArchiveEntry as CaptionIndex;
use mimi_runtime::classroom::{upsert_entry, Caption, Report, Roles};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

const ERROR: &str = "lesson_storage";
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SavedReport {
    pub report: Report,
    pub generated_at: u64,
    pub through: u64,
    pub from: u64,
    pub partial: bool,
    pub references: Vec<CaptionIndex>,
    pub chunked: bool,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Lesson {
    pub id: String,
    pub title: String,
    pub started_at: u64,
    pub ended_at: Option<u64>,
    pub roles: Roles,
    pub deadline: Option<u64>,
    pub auto: bool,
    pub fired: bool,
    pub incomplete: bool,
    pub storage_error: bool,
    pub expired_reminder: bool,
    pub entries: Vec<CaptionIndex>,
    pub bytes: usize,
    pub report: Option<SavedReport>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LessonListItem {
    pub id: String,
    pub title: String,
    pub started_at: u64,
    pub ended_at: Option<u64>,
    pub count: usize,
    pub incomplete: bool,
    pub has_report: bool,
}
impl From<&Lesson> for LessonListItem {
    fn from(l: &Lesson) -> Self {
        Self {
            id: l.id.clone(),
            title: l.title.clone(),
            started_at: l.started_at,
            ended_at: l.ended_at,
            count: l.entries.len(),
            incomplete: l.incomplete,
            has_report: l.report.is_some(),
        }
    }
}
pub struct Store {
    root: Option<PathBuf>,
    access: Mutex<()>,
}
pub fn digest(value: &str) -> String {
    ring::digest::digest(&ring::digest::SHA256, value.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn valid_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|v| v.to_string() == id)
}
impl Store {
    pub fn new(root: Option<PathBuf>) -> Self {
        // SHA-256 account/caption names can exceed MAX_PATH. Keep the Windows
        // verbatim prefix through ACL and atomic MoveFileExW calls as well.
        #[cfg(windows)]
        let root = root.and_then(|p| std::path::absolute(p).ok()).map(|p| {
            let path = p.as_os_str().to_string_lossy();
            if path.starts_with(r"\\?\") {
                p
            } else if let Some(unc) = path.strip_prefix(r"\\") {
                PathBuf::from(format!(r"\\?\UNC\{unc}"))
            } else {
                PathBuf::from(format!(r"\\?\{path}"))
            }
        });
        Self {
            root,
            access: Mutex::new(()),
        }
    }
    fn directory(&self, account: &str, id: &str) -> Result<PathBuf, String> {
        if !valid_id(id) {
            return Err(ERROR.into());
        }
        let root = self.root.as_ref().ok_or(ERROR)?;
        let account = root.join(digest(account));
        let directory = account.join(id);
        // Refuse reparse/symlink ancestors before any read/write/delete.
        for path in [root, &account, &directory] {
            check_path(path)?;
        }
        Ok(directory)
    }
    fn read_at<T: DeserializeOwned>(&self, directory: &Path) -> Result<T, String> {
        self.check_ancestors(directory)?;
        let text = ProtectedPasswordStore::new(directory.into())
            .load("classroom-v1", "data")
            .map_err(|_| ERROR)?
            .ok_or(ERROR)?;
        serde_json::from_str(&text).map_err(|_| ERROR.into())
    }
    fn write_at<T: Serialize>(&self, directory: &Path, value: &T) -> Result<(), String> {
        self.check_ancestors(directory)?;
        check_path(directory)?;
        crate::settings_store::private_classroom_directory(directory).map_err(|_| ERROR)?;
        let text = serde_json::to_string(value).map_err(|_| ERROR)?;
        ProtectedPasswordStore::new(directory.into())
            .save("classroom-v1", "data", &text)
            .map_err(|_| ERROR.into())
    }
    fn check_ancestors(&self, directory: &Path) -> Result<(), String> {
        let root = self.root.as_ref().ok_or(ERROR)?;
        let relative = directory.strip_prefix(root).map_err(|_| ERROR)?;
        check_path(root)?;
        let mut current = root.clone();
        for part in relative.components() {
            if !matches!(part, std::path::Component::Normal(_)) {
                return Err(ERROR.into());
            }
            current.push(part);
            check_path(&current)?;
        }
        Ok(())
    }
    fn read_unlocked(&self, account: &str, id: &str) -> Result<Lesson, String> {
        let lesson: Lesson = self.read_at(&self.directory(account, id)?.join("meta"))?;
        if lesson.id != id
            || lesson.entries.len() > 10_000
            || lesson.bytes > 2 * 1024 * 1024
            || !lesson.roles.valid()
            || lesson.entries.iter().any(|e| !valid_digest(&e.revision))
            || lesson
                .entries
                .iter()
                .fold(0usize, |sum, e| sum.saturating_add(e.bytes))
                != lesson.bytes
        {
            return Err(ERROR.into());
        }
        Ok(lesson)
    }
    pub fn read(&self, account: &str, id: &str) -> Result<Lesson, String> {
        let _guard = self.access.lock().unwrap();
        self.read_unlocked(account, id)
    }
    pub fn write(&self, account: &str, l: &Lesson) -> Result<(), String> {
        let _guard = self.access.lock().unwrap();
        self.write_at(&self.directory(account, &l.id)?.join("meta"), l)
    }
    pub fn update(
        &self,
        account: &str,
        id: &str,
        change: impl FnOnce(&mut Lesson) -> Result<(), String>,
    ) -> Result<Lesson, String> {
        let _guard = self.access.lock().unwrap();
        let mut l = self.read_unlocked(account, id)?;
        change(&mut l)?;
        self.write_at(&self.directory(account, id)?.join("meta"), &l)?;
        Ok(l)
    }
    pub fn append(&self, account: &str, id: &str, caption: &Caption) -> Result<bool, String> {
        let _guard = self.access.lock().unwrap();
        let mut l = self.read_unlocked(account, id)?;
        if l.incomplete || l.storage_error || l.ended_at.is_some() {
            return Ok(false);
        }
        let revision = digest(&serde_json::to_string(caption).map_err(|_| ERROR)?);
        if !upsert_entry(&mut l.entries, &mut l.bytes, caption, revision.clone()) {
            l.incomplete = true;
            self.write_at(&self.directory(account, id)?.join("meta"), &l)?;
            return Ok(false);
        }
        // Write an immutable revision first. Only the atomically replaced index
        // commits it; an interrupted revision can never corrupt an older entry.
        let caption_root = self
            .directory(account, id)?
            .join("captions")
            .join(digest(&caption.id));
        self.write_at(&caption_root.join(&revision), caption)?;
        self.write_at(&self.directory(account, id)?.join("meta"), &l)?;
        // Retire only superseded revisions of this same caption, after commit.
        for entry in std::fs::read_dir(&caption_root).map_err(|_| ERROR)? {
            let entry = entry.map_err(|_| ERROR)?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name != revision && valid_digest(&name) {
                let path = entry.path();
                reject_reparse_tree(&path)?;
                std::fs::remove_dir_all(path).map_err(|_| ERROR)?;
            }
        }
        Ok(true)
    }
    pub fn caption(&self, account: &str, id: &str, reference: &str) -> Result<Caption, String> {
        let _guard = self.access.lock().unwrap();
        let l = self.read_unlocked(account, id)?;
        let entry = l
            .entries
            .iter()
            .find(|e| e.id == reference)
            .ok_or("lesson_reference_missing")?;
        self.caption_unlocked(account, id, entry)
    }
    fn caption_unlocked(
        &self,
        account: &str,
        id: &str,
        entry: &CaptionIndex,
    ) -> Result<Caption, String> {
        let reference = &entry.id;
        let caption: Caption = self.read_at(
            &self
                .directory(account, id)?
                .join("captions")
                .join(digest(reference))
                .join(&entry.revision),
        )?;
        if caption.id != *reference || caption.at != entry.at || caption.bytes() != entry.bytes {
            return Err(ERROR.into());
        }
        Ok(caption)
    }
    pub fn snapshot(
        &self,
        account: &str,
        id: &str,
        from: Option<u64>,
        through: Option<u64>,
    ) -> Result<(Lesson, Vec<Caption>), String> {
        let _guard = self.access.lock().unwrap();
        let lesson = self.read_unlocked(account, id)?;
        let mut captions = Vec::new();
        for entry in &lesson.entries {
            if from.is_none_or(|v| entry.at >= v) && through.is_none_or(|v| entry.at <= v) {
                captions.push(self.caption_unlocked(account, id, entry)?);
            }
        }
        Ok((lesson, captions))
    }
    pub fn list(&self, account: &str) -> Result<Vec<LessonListItem>, String> {
        let _guard = self.access.lock().unwrap();
        let root = self.root.as_ref().ok_or(ERROR)?.join(digest(account));
        check_path(&root)?;
        let dirs = match std::fs::read_dir(root) {
            Ok(d) => d,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(_) => return Err(ERROR.into()),
        };
        let mut result = vec![];
        for d in dirs {
            let d = d.map_err(|_| ERROR)?;
            let id = d.file_name().to_string_lossy().into_owned();
            if !valid_id(&id) {
                continue;
            }
            let l = self.read_unlocked(account, &id)?;
            result.push(LessonListItem::from(&l));
        }
        result.sort_by_key(|l| std::cmp::Reverse(l.started_at));
        Ok(result)
    }
    pub fn delete(&self, account: &str, id: &str) -> Result<(), String> {
        let _guard = self.access.lock().unwrap();
        let directory = self.directory(account, id)?;
        self.read_unlocked(account, id)?;
        reject_reparse_tree(&directory)?;
        std::fs::remove_dir_all(directory).map_err(|_| ERROR.into())
    }
}
fn check_path(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(m) => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if m.file_attributes() & 0x400 != 0 {
                    return Err(ERROR.into());
                }
            }
            if m.file_type().is_symlink() {
                return Err(ERROR.into());
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(ERROR.into()),
    }
}
fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn reject_reparse_tree(path: &Path) -> Result<(), String> {
    check_path(path)?;
    if path.is_dir() {
        for e in std::fs::read_dir(path).map_err(|_| ERROR)? {
            reject_reparse_tree(&e.map_err(|_| ERROR)?.path())?;
        }
    }
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    fn lesson() -> Lesson {
        Lesson {
            id: uuid::Uuid::new_v4().to_string(),
            title: "测试".into(),
            started_at: 1,
            ended_at: None,
            roles: Roles::default(),
            deadline: None,
            auto: false,
            fired: false,
            incomplete: false,
            storage_error: false,
            expired_reminder: false,
            entries: vec![],
            bytes: 0,
            report: None,
        }
    }
    #[test]
    fn dpapi_roundtrip_account_isolation_revision_and_corruption() {
        let tmp = tempfile::tempdir().unwrap();
        let s = Store::new(Some(tmp.path().join("lessons")));
        let l = lesson();
        s.write("a", &l).unwrap();
        assert!(s.read("b", &l.id).is_err());
        let mut c = Caption::from_pair(&mimi_runtime::core::models::SubtitlePair::new(
            "secret classroom text".into(),
            "译文".into(),
            2,
        ));
        s.append("a", &l.id, &c).unwrap();
        c.translation = "revised".into();
        s.append("a", &l.id, &c).unwrap();
        assert_eq!(s.read("a", &l.id).unwrap().entries.len(), 1);
        assert_eq!(s.caption("a", &l.id, &c.id).unwrap().translation, "revised");
        let path = s
            .directory("a", &l.id)
            .unwrap()
            .join("captions")
            .join(digest(&c.id))
            .join(&s.read("a", &l.id).unwrap().entries[0].revision)
            .join("credentials.dpapi");
        let data = std::fs::read(&path).unwrap();
        assert!(!data.windows(21).any(|b| b == b"secret classroom text"));
        std::fs::write(path, b"corrupt").unwrap();
        assert!(s.caption("a", &l.id, &c.id).is_err());
        s.delete("a", &l.id).unwrap();
        assert!(s.read("a", &l.id).is_err());
        assert!(s.read("a", "../b").is_err());
    }

    #[test]
    fn restart_snapshot_order_range_orphan_revision_and_ended_guard() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("lessons");
        let s = Store::new(Some(root.clone()));
        let l = lesson();
        s.write("a", &l).unwrap();
        let make = |at| {
            Caption::from_pair(&mimi_runtime::core::models::SubtitlePair::new(
                "测试句".into(),
                "test".into(),
                at,
            ))
        };
        for at in [30, 10, 20] {
            assert!(s.append("a", &l.id, &make(at)).unwrap());
        }
        // An interruption after body write but before index commit must leave the
        // old committed body readable, never discover an uncommitted revision.
        let c = make(20);
        let mut orphan = c.clone();
        orphan.translation = "uncommitted".into();
        let orphan_path = s
            .directory("a", &l.id)
            .unwrap()
            .join("captions")
            .join(digest(&c.id))
            .join(digest("orphan"));
        s.write_at(&orphan_path, &orphan).unwrap();
        drop(s);
        let reopened = Store::new(Some(root));
        assert_eq!(
            reopened.caption("a", &l.id, &c.id).unwrap().translation,
            "test"
        );
        let (record, captions) = reopened.snapshot("a", &l.id, Some(15), Some(25)).unwrap();
        assert_eq!(record.entries.len(), 3);
        assert_eq!(captions.len(), 1);
        assert_eq!(captions[0].at, 20);
        let (_, all) = reopened.snapshot("a", &l.id, None, None).unwrap();
        assert_eq!(
            all.iter().map(|c| c.at).collect::<Vec<_>>(),
            vec![10, 20, 30]
        );
        reopened
            .update("a", &l.id, |l| {
                l.ended_at = Some(40);
                Ok(())
            })
            .unwrap();
        assert!(!reopened.append("a", &l.id, &make(50)).unwrap());
        assert_eq!(reopened.read("a", &l.id).unwrap().entries.len(), 3);
    }

    #[test]
    fn capacity_and_write_failure_never_silently_accept_content() {
        let tmp = tempfile::tempdir().unwrap();
        let s = Store::new(Some(tmp.path().join("lessons")));
        let l = lesson();
        s.write("a", &l).unwrap();
        let c = Caption::from_pair(&mimi_runtime::core::models::SubtitlePair::new(
            "x".repeat(2 * 1024 * 1024 + 1),
            String::new(),
            20,
        ));
        assert!(!s.append("a", &l.id, &c).unwrap());
        let record = s.read("a", &l.id).unwrap();
        assert!(record.incomplete);
        assert!(record.entries.is_empty());
        let blocked_root = tmp.path().join("not-a-directory");
        std::fs::write(&blocked_root, "blocked").unwrap();
        let broken = Store::new(Some(blocked_root));
        assert!(broken.write("a", &lesson()).is_err());
        assert!(broken.read("a", &l.id).is_err());
    }
}
