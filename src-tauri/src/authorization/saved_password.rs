//! Explicit opt-in only. Never return the saved password over IPC.
use crate::settings_store::{ProtectedPasswordStore, SecretStore};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedPasswordStatus {
    pub supported: bool,
    pub username: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SavedCredentials {
    pub username: String,
    pub password: String,
}

pub(super) struct SavedPasswordStore {
    store: Option<ProtectedPasswordStore>,
}

impl SavedPasswordStore {
    pub fn new(directory: Option<PathBuf>) -> Self {
        Self {
            store: directory.map(ProtectedPasswordStore::new),
        }
    }

    pub fn status(&self) -> Result<SavedPasswordStatus, String> {
        Ok(SavedPasswordStatus {
            supported: self.store.is_some(),
            username: self.read()?.map(|credentials| credentials.username),
        })
    }

    pub fn read(&self) -> Result<Option<SavedCredentials>, String> {
        if let Some(store) = &self.store {
            let raw = store
                .load("teacher-cui-account-login", "last-account")
                .map_err(|_| "saved_password_unavailable")?;
            return raw
                .map(|raw| {
                    let credentials: SavedCredentials =
                        serde_json::from_str(&raw).map_err(|_| "saved_password_unavailable")?;
                    if credentials.username.is_empty()
                        || credentials.username.len() > 48
                        || !(7..=128).contains(&credentials.password.chars().count())
                    {
                        return Err("saved_password_unavailable".into());
                    }
                    Ok(credentials)
                })
                .transpose();
        }
        Ok(None)
    }

    pub fn save(&self, username: &str, password: &str) -> Result<(), String> {
        if let Some(store) = &self.store {
            if username.is_empty()
                || username.len() > 48
                || !(7..=128).contains(&password.chars().count())
            {
                return Err("saved_password_unavailable".into());
            }
            let raw = serde_json::to_string(&SavedCredentials {
                username: username.into(),
                password: password.into(),
            })
            .map_err(|_| "saved_password_unavailable")?;
            return store
                .save("teacher-cui-account-login", "last-account", &raw)
                .map_err(|_| "saved_password_unavailable".into());
        }
        let _ = (username, password);
        Err("saved_password_unavailable".into())
    }

    pub fn clear(&self) -> Result<(), String> {
        if let Some(store) = &self.store {
            return store
                .forget_all()
                .map_err(|_| "saved_password_unavailable".into());
        }
        Ok(())
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[test]
    fn opted_in_password_is_dpapi_encrypted_and_never_in_status() {
        let dir = tempfile::tempdir().unwrap();
        let store = SavedPasswordStore::new(Some(dir.path().to_owned()));
        assert!(store.status().unwrap().username.is_none());
        store.save("student01", "Test!1234").unwrap();
        let encrypted = std::fs::read(dir.path().join("credentials.dpapi")).unwrap();
        assert!(!encrypted.windows(9).any(|slice| slice == b"Test!1234"));
        let reopened = SavedPasswordStore::new(Some(dir.path().to_owned()));
        assert_eq!(reopened.read().unwrap().unwrap().password, "Test!1234");
        let status = serde_json::to_string(&reopened.status().unwrap()).unwrap();
        assert!(!status.contains("Test!1234") && !status.contains("password"));
        store.clear().unwrap();
        assert!(reopened.read().unwrap().is_none());
    }
    #[test]
    fn corrupt_saved_password_fails_closed_and_can_be_forgotten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("credentials.dpapi");
        std::fs::write(&path, b"not ciphertext").unwrap();
        let store = SavedPasswordStore::new(Some(dir.path().to_owned()));
        assert!(store.read().is_err());
        store.clear().unwrap();
        assert!(store.read().unwrap().is_none());
        store.save("student01", "New!1234").unwrap();
        assert_eq!(store.read().unwrap().unwrap().password, "New!1234");
    }
}
