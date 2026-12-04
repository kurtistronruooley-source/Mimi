//! Teacher Cui's app-layer customization. Provider protocols stay upstream.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SourceLayout {
    Vertical,
    #[default]
    Horizontal,
}

pub const MANAGED_PROFILE: &str = "teacher-cui-alibaba";
pub const GOOGLE_MANAGED_PROFILE: &str = "teacher-cui-google";
pub const WORKSPACE_SLOT: &str = "teacher-cui:workspace";
pub const WORKSPACE_PLACEHOLDER: &str = "protected-workspace";

pub fn is_managed_profile(profile_id: &str) -> bool {
    matches!(profile_id, MANAGED_PROFILE | GOOGLE_MANAGED_PROFILE)
}

#[cfg(not(windows))]
pub(super) mod protected {
    use super::super::{
        file_credentials, replace_file, sync_directory, SecretStore, SecretStoreError,
    };
    use std::{collections::BTreeMap, io::Write, path::PathBuf, sync::Mutex};

    const MAX_BYTES: u64 = 4 * 1024 * 1024;

    pub struct ProtectedStore {
        directory: PathBuf,
        access: Mutex<()>,
    }
    impl ProtectedStore {
        pub fn new(directory: PathBuf) -> Self {
            Self {
                directory,
                access: Mutex::new(()),
            }
        }
        fn path(&self) -> PathBuf {
            self.directory.join("protected.json")
        }
        /// Only used on the separate opt-in account-login store, never provider slots.
        pub fn forget_all(&self) -> Result<(), SecretStoreError> {
            let _guard = self
                .access
                .lock()
                .map_err(|_| SecretStoreError::Unavailable)?;
            let metadata = match std::fs::symlink_metadata(self.path()) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(_) => return Err(SecretStoreError::Unavailable),
            };
            if !metadata.is_file() || metadata.file_type().is_symlink() {
                return Err(SecretStoreError::Unavailable);
            }
            std::fs::remove_file(self.path()).map_err(|_| SecretStoreError::Unavailable)
        }
        fn read(&self) -> Result<BTreeMap<String, String>, SecretStoreError> {
            use std::io::Read;
            let path = self.path();
            let metadata = match std::fs::symlink_metadata(&path) {
                Ok(m) => m,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(BTreeMap::new());
                }
                Err(_) => return Err(SecretStoreError::Unavailable),
            };
            if !metadata.is_file()
                || metadata.file_type().is_symlink()
                || metadata.len() > MAX_BYTES
            {
                return Err(SecretStoreError::Unavailable);
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if metadata.mode() & 0o7777 != 0o600 || metadata.nlink() != 1 {
                    return Err(SecretStoreError::Unavailable);
                }
            }
            let mut options = std::fs::OpenOptions::new();
            options.read(true);
            #[cfg(target_os = "macos")]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.custom_flags(0x100); // O_NOFOLLOW
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.custom_flags(0x20000); // O_NOFOLLOW on Linux
            }
            let file = options
                .open(&path)
                .map_err(|_| SecretStoreError::Unavailable)?;
            let opened = file.metadata().map_err(|_| SecretStoreError::Unavailable)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if metadata.dev() != opened.dev() || metadata.ino() != opened.ino() {
                    return Err(SecretStoreError::Unavailable);
                }
            }
            let mut bytes = Vec::new();
            file.take(MAX_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| SecretStoreError::Unavailable)?;
            if bytes.len() as u64 > MAX_BYTES {
                return Err(SecretStoreError::Unavailable);
            }
            serde_json::from_slice(&bytes).map_err(|_| SecretStoreError::Unavailable)
        }
        fn write(&self, map: &BTreeMap<String, String>) -> Result<(), SecretStoreError> {
            file_credentials::private_directory(&self.directory)
                .map_err(|_| SecretStoreError::Unavailable)?;
            let bytes = serde_json::to_vec(map).map_err(|_| SecretStoreError::Unavailable)?;
            if bytes.len() as u64 > MAX_BYTES {
                return Err(SecretStoreError::Unavailable);
            }
            let mut file = tempfile::Builder::new()
                .prefix(".protected-")
                .tempfile_in(&self.directory)
                .map_err(|_| SecretStoreError::Unavailable)?;
            file_credentials::private_file(file.path())
                .map_err(|_| SecretStoreError::Unavailable)?;
            file.write_all(&bytes)
                .and_then(|_| file.as_file().sync_all())
                .map_err(|_| SecretStoreError::Unavailable)?;
            replace_file(file.path(), &self.path()).map_err(|_| SecretStoreError::Unavailable)?;
            if self.read()? != *map {
                return Err(SecretStoreError::Unavailable);
            }
            sync_directory(&self.directory);
            Ok(())
        }
        fn slot(service: &str, account: &str) -> String {
            format!("{service}\n{account}")
        }
        fn change(
            &self,
            service: &str,
            account: &str,
            value: Option<&str>,
        ) -> Result<(), SecretStoreError> {
            let _guard = self
                .access
                .lock()
                .map_err(|_| SecretStoreError::Unavailable)?;
            let mut map = self.read()?;
            let slot = Self::slot(service, account);
            if let Some(value) = value {
                map.insert(slot, value.into());
            } else {
                map.remove(&slot);
            }
            self.write(&map)
        }
    }
    impl SecretStore for ProtectedStore {
        fn load(&self, service: &str, account: &str) -> Result<Option<String>, SecretStoreError> {
            let _guard = self
                .access
                .lock()
                .map_err(|_| SecretStoreError::Unavailable)?;
            Ok(self.read()?.remove(&Self::slot(service, account)))
        }
        fn save(&self, service: &str, account: &str, value: &str) -> Result<(), SecretStoreError> {
            self.change(service, account, Some(value))
        }
        fn delete(&self, service: &str, account: &str) -> Result<(), SecretStoreError> {
            self.change(service, account, None)
        }
        fn uses_local_file(&self) -> bool {
            true
        }
        fn uses_protected_store(&self) -> bool {
            true
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn unix_roundtrip_replacement_deletion_and_corruption_fail_closed() {
            let directory = tempfile::tempdir().unwrap();
            let store = ProtectedStore::new(directory.path().join("credentials"));
            store
                .save("unit-service", "key", "unit-secret-one")
                .unwrap();
            assert_eq!(
                store.load("unit-service", "key").unwrap().as_deref(),
                Some("unit-secret-one")
            );
            store
                .save("unit-service", "key", "unit-secret-two")
                .unwrap();
            assert_eq!(
                store.load("unit-service", "key").unwrap().as_deref(),
                Some("unit-secret-two")
            );
            store.delete("unit-service", "key").unwrap();
            assert_eq!(store.load("unit-service", "key").unwrap(), None);
            std::fs::write(store.path(), b"not valid json").unwrap();
            // restore 0600 so read() doesn't reject on permissions
            file_credentials::private_file(&store.path()).unwrap();
            assert!(store.load("unit-service", "key").is_err());
        }

        #[test]
        fn missing_file_returns_empty_not_error() {
            let directory = tempfile::tempdir().unwrap();
            let store = ProtectedStore::new(directory.path().join("credentials"));
            assert_eq!(store.load("unit-service", "missing").unwrap(), None);
        }

        #[test]
        fn managed_profile_provisions_and_retires_on_cold_start() {
            use super::super::super::SettingsStore;
            let directory = tempfile::tempdir().unwrap();
            let store =
                SettingsStore::load(directory.path().into(), false, "local.teachercui.translate");
            store
                .provision_teacher_cui("sk-unix-regression-key", "ws-unix-first")
                .unwrap();
            assert!(store.configuration().is_ok());
            assert_eq!(store.credential_storage(), "localFile");
            drop(store);
            let reopened =
                SettingsStore::load(directory.path().into(), false, "local.teachercui.translate");
            assert!(reopened.configuration().is_err());
            reopened
                .provision_teacher_cui("sk-unix-regression-next", "ws-unix-next")
                .unwrap();
            assert!(reopened.configuration().is_ok());
        }
    }
}

#[cfg(windows)]
pub(super) mod protected {
    use super::super::{file_credentials, SecretStore, SecretStoreError};
    #[cfg(test)]
    use super::*;
    #[cfg(test)]
    use base64::Engine;
    use std::{collections::BTreeMap, ffi::c_void, io::Write, path::PathBuf, sync::Mutex};

    const ENTROPY: &[u8] = b"local.teachercui.translate.dpapi.v1";
    const MAX_BYTES: u64 = 4 * 1024 * 1024;
    #[repr(C)]
    struct Blob {
        len: u32,
        data: *mut u8,
    }
    #[link(name = "crypt32")]
    unsafe extern "system" {
        fn CryptProtectData(
            input: *const Blob,
            description: *const u16,
            entropy: *const Blob,
            reserved: *mut c_void,
            prompt: *mut c_void,
            flags: u32,
            output: *mut Blob,
        ) -> i32;
        fn CryptUnprotectData(
            input: *const Blob,
            description: *mut *mut u16,
            entropy: *const Blob,
            reserved: *mut c_void,
            prompt: *mut c_void,
            flags: u32,
            output: *mut Blob,
        ) -> i32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(memory: *mut c_void) -> *mut c_void;
    }

    pub fn transform(bytes: &[u8], encrypt: bool) -> Result<Vec<u8>, SecretStoreError> {
        if bytes.len() as u64 > MAX_BYTES {
            return Err(SecretStoreError::Unavailable);
        }
        let input = Blob {
            len: bytes.len() as u32,
            data: bytes.as_ptr() as *mut u8,
        };
        let entropy = Blob {
            len: ENTROPY.len() as u32,
            data: ENTROPY.as_ptr() as *mut u8,
        };
        let mut output = Blob {
            len: 0,
            data: std::ptr::null_mut(),
        };
        // SAFETY: borrowed buffers live through this synchronous call. DPAPI owns
        // the output allocation, copied and released with LocalFree exactly once.
        unsafe {
            let ok = if encrypt {
                CryptProtectData(
                    &input,
                    std::ptr::null(),
                    &entropy,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    1,
                    &mut output,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    std::ptr::null_mut(),
                    &entropy,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    1,
                    &mut output,
                )
            };
            if ok == 0 {
                return Err(SecretStoreError::Unavailable);
            }
            let result = std::slice::from_raw_parts(output.data, output.len as usize).to_vec();
            std::ptr::write_bytes(output.data, 0, output.len as usize);
            LocalFree(output.data.cast());
            Ok(result)
        }
    }

    pub struct ProtectedStore {
        directory: PathBuf,
        access: Mutex<()>,
    }
    impl ProtectedStore {
        pub fn new(directory: PathBuf) -> Self {
            Self {
                directory,
                access: Mutex::new(()),
            }
        }
        fn path(&self) -> PathBuf {
            self.directory.join("credentials.dpapi")
        }
        /// Only used on the separate opt-in account-login store, never provider slots.
        pub fn forget_all(&self) -> Result<(), SecretStoreError> {
            let _guard = self
                .access
                .lock()
                .map_err(|_| SecretStoreError::Unavailable)?;
            let metadata = match std::fs::symlink_metadata(self.path()) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(_) => return Err(SecretStoreError::Unavailable),
            };
            use std::os::windows::fs::MetadataExt;
            if !metadata.is_file() || metadata.file_attributes() & 0x400 != 0 {
                return Err(SecretStoreError::Unavailable);
            }
            std::fs::remove_file(self.path()).map_err(|_| SecretStoreError::Unavailable)
        }
        fn read(&self) -> Result<BTreeMap<String, String>, SecretStoreError> {
            let path = self.path();
            let metadata = match std::fs::symlink_metadata(&path) {
                Ok(value) => value,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
                Err(_) => return Err(SecretStoreError::Unavailable),
            };
            use std::os::windows::fs::MetadataExt;
            if !metadata.is_file()
                || metadata.file_attributes() & 0x400 != 0
                || metadata.len() > MAX_BYTES
            {
                return Err(SecretStoreError::Unavailable);
            }
            let bytes = std::fs::read(path).map_err(|_| SecretStoreError::Unavailable)?;
            let mut plain = transform(&bytes, false)?;
            let result = serde_json::from_slice(&plain).map_err(|_| SecretStoreError::Unavailable);
            plain.fill(0);
            result
        }
        fn write(&self, map: &BTreeMap<String, String>) -> Result<(), SecretStoreError> {
            file_credentials::private_directory(&self.directory)
                .map_err(|_| SecretStoreError::Unavailable)?;
            let mut plain = serde_json::to_vec(map).map_err(|_| SecretStoreError::Unavailable)?;
            let encrypted = transform(&plain, true);
            plain.fill(0);
            let encrypted = encrypted?;
            let mut file = tempfile::Builder::new()
                .prefix(".protected-")
                .tempfile_in(&self.directory)
                .map_err(|_| SecretStoreError::Unavailable)?;
            file_credentials::private_file(file.path())
                .map_err(|_| SecretStoreError::Unavailable)?;
            file.write_all(&encrypted)
                .and_then(|_| file.as_file().sync_all())
                .map_err(|_| SecretStoreError::Unavailable)?;
            super::super::replace_file(file.path(), &self.path())
                .map_err(|_| SecretStoreError::Unavailable)?;
            if self.read()? != *map {
                return Err(SecretStoreError::Unavailable);
            }
            Ok(())
        }
        fn slot(service: &str, account: &str) -> String {
            format!("{service}\n{account}")
        }
        fn change(
            &self,
            service: &str,
            account: &str,
            value: Option<&str>,
        ) -> Result<(), SecretStoreError> {
            let _guard = self
                .access
                .lock()
                .map_err(|_| SecretStoreError::Unavailable)?;
            let mut map = self.read()?;
            let slot = Self::slot(service, account);
            if let Some(value) = value {
                map.insert(slot, value.into());
            } else {
                map.remove(&slot);
            }
            self.write(&map)
        }
    }
    impl SecretStore for ProtectedStore {
        fn load(&self, service: &str, account: &str) -> Result<Option<String>, SecretStoreError> {
            let _guard = self
                .access
                .lock()
                .map_err(|_| SecretStoreError::Unavailable)?;
            Ok(self.read()?.remove(&Self::slot(service, account)))
        }
        fn save(&self, service: &str, account: &str, value: &str) -> Result<(), SecretStoreError> {
            self.change(service, account, Some(value))
        }
        fn delete(&self, service: &str, account: &str) -> Result<(), SecretStoreError> {
            self.change(service, account, None)
        }
        fn uses_local_file(&self) -> bool {
            true
        }
        fn uses_dpapi(&self) -> bool {
            true
        }
    }

    #[cfg(test)]
    #[derive(Deserialize)]
    struct Envelope {
        key: String,
        nonce: String,
        ciphertext: String,
    }
    #[cfg(test)]
    #[derive(Deserialize)]
    pub struct Bootstrap {
        #[serde(rename = "apiKey")]
        pub api_key: String,
        #[serde(rename = "workspaceId")]
        pub workspace_id: String,
    }
    #[cfg(test)]
    fn decode_bundle(bytes: &[u8]) -> Result<Bootstrap, SecretStoreError> {
        let envelope: Envelope =
            serde_json::from_slice(bytes).map_err(|_| SecretStoreError::Unavailable)?;
        let decode = |s: &str| {
            base64::engine::general_purpose::STANDARD
                .decode(s)
                .map_err(|_| SecretStoreError::Unavailable)
        };
        let mut key = decode(&envelope.key)?;
        let nonce: [u8; 12] = decode(&envelope.nonce)?
            .try_into()
            .map_err(|_| SecretStoreError::Unavailable)?;
        let mut ciphertext = decode(&envelope.ciphertext)?;
        let unbound = ring::aead::UnboundKey::new(&ring::aead::AES_256_GCM, &key)
            .map_err(|_| SecretStoreError::Unavailable);
        key.fill(0);
        let key = ring::aead::LessSafeKey::new(unbound?);
        let plain = key
            .open_in_place(
                ring::aead::Nonce::assume_unique_for_key(nonce),
                ring::aead::Aad::from(ENTROPY),
                &mut ciphertext,
            )
            .map_err(|_| SecretStoreError::Unavailable)?;
        let result = serde_json::from_slice(plain).map_err(|_| SecretStoreError::Unavailable);
        ciphertext.fill(0);
        result
    }

    #[cfg(test)]
    pub fn claim_initialization(directory: &std::path::Path) -> Result<bool, SecretStoreError> {
        file_credentials::private_directory(directory)
            .map_err(|_| SecretStoreError::Unavailable)?;
        let marker = directory.join("teacher-cui-initialized");
        match std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&marker)
        {
            Ok(mut file) => {
                file.write_all(b"1")
                    .and_then(|_| file.sync_all())
                    .map_err(|_| SecretStoreError::Unavailable)?;
                Ok(true)
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
            Err(_) => Err(SecretStoreError::Unavailable),
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn dpapi_roundtrip_replacement_deletion_and_corruption_fail_closed() {
            let directory = tempfile::tempdir().unwrap();
            let store = ProtectedStore::new(directory.path().join("credentials"));
            store
                .save("unit-service", "key", "unit-secret-one")
                .unwrap();
            let encrypted = std::fs::read(store.path()).unwrap();
            assert!(!encrypted.windows(15).any(|part| part == b"unit-secret-one"));
            assert_eq!(
                store.load("unit-service", "key").unwrap().as_deref(),
                Some("unit-secret-one")
            );
            store
                .save("unit-service", "key", "unit-secret-two")
                .unwrap();
            assert_eq!(
                store.load("unit-service", "key").unwrap().as_deref(),
                Some("unit-secret-two")
            );
            store.delete("unit-service", "key").unwrap();
            assert_eq!(store.load("unit-service", "key").unwrap(), None);
            std::fs::write(store.path(), b"damaged ciphertext").unwrap();
            assert!(store.load("unit-service", "key").is_err());
            assert!(store.save("unit-service", "key", "replacement").is_err());
            assert!(transform(b"not DPAPI", false).is_err());
        }

        #[test]
        fn initialization_is_claimed_before_work_and_never_repeated() {
            let directory = tempfile::tempdir().unwrap();
            assert!(claim_initialization(directory.path()).unwrap());
            // No credential file exists: simulate a crash immediately after claiming.
            assert!(!claim_initialization(directory.path()).unwrap());
            let store = ProtectedStore::new(directory.path().join("credentials"));
            store.save("unit-service", "key", "unit-secret").unwrap();
            std::fs::remove_file(store.path()).unwrap();
            assert!(!claim_initialization(directory.path()).unwrap());
            assert_eq!(store.load("unit-service", "key").unwrap(), None);
        }

        #[test]
        fn managed_credentials_cannot_be_revealed_or_duplicated_through_native_api() {
            use super::super::super::{SettingsStore, PROFILE_KEYCHAIN_SERVICE};
            use crate::core::credentials::CredentialRevealField;
            let directory = tempfile::tempdir().unwrap();
            let store = SettingsStore::in_memory(
                Box::new(ProtectedStore::new(directory.path().join("credentials"))),
                false,
            );
            store
                .secret
                .save(PROFILE_KEYCHAIN_SERVICE, WORKSPACE_SLOT, "unit-workspace")
                .unwrap();
            assert_eq!(
                store
                    .reveal_credential(MANAGED_PROFILE, CredentialRevealField::ApiKey, None)
                    .unwrap_err(),
                "credential_reveal_disabled"
            );
            assert!(store.duplicate_profile(MANAGED_PROFILE, "copy").is_err());
            assert_eq!(store.credential_storage(), "dpapiFile");
        }

        #[test]
        fn issued_pair_is_dpapi_persisted_replaced_and_cleared_without_reveal() {
            use super::super::super::{SettingsStore, PROFILE_KEYCHAIN_SERVICE};
            let directory = tempfile::tempdir().unwrap();
            let store = SettingsStore::in_memory(
                Box::new(ProtectedStore::new(directory.path().join("credentials"))),
                false,
            );
            store.initialize_teacher_cui(directory.path()).unwrap();
            assert!(store.provision_teacher_cui("invalid", "ws-unit").is_err());
            store
                .provision_teacher_cui("sk-regression-first", "ws-first")
                .unwrap();
            let bytes =
                std::fs::read(directory.path().join("credentials/credentials.dpapi")).unwrap();
            assert!(!bytes
                .windows(19)
                .any(|value| value == b"sk-regression-first"));
            let reopened = ProtectedStore::new(directory.path().join("credentials"));
            assert_eq!(
                reopened
                    .load(PROFILE_KEYCHAIN_SERVICE, WORKSPACE_SLOT)
                    .unwrap()
                    .as_deref(),
                Some("ws-first")
            );
            store
                .provision_teacher_cui("sk-regression-second", "ws-second")
                .unwrap();
            assert_eq!(
                reopened
                    .load(PROFILE_KEYCHAIN_SERVICE, WORKSPACE_SLOT)
                    .unwrap()
                    .as_deref(),
                Some("ws-second")
            );
            store
                .provision_teacher_cui_with_provider(
                    "google",
                    "AQ.test-google-key-000000000000000000000000",
                    "",
                )
                .unwrap();
            assert_eq!(
                store.active_profile().unwrap().id,
                GOOGLE_MANAGED_PROFILE
            );
            assert!(store.configuration().is_ok());
            store.clear_teacher_cui_credential().unwrap();
            assert_eq!(
                reopened
                    .load(PROFILE_KEYCHAIN_SERVICE, WORKSPACE_SLOT)
                    .unwrap(),
                None
            );
        }

        #[test]
        fn cold_upgrade_retires_managed_pair_but_preserves_preferences_and_other_secrets() {
            use super::super::super::{SettingsStore, PROFILE_KEYCHAIN_SERVICE};
            let directory = tempfile::tempdir().unwrap();
            {
                let store = SettingsStore::load(
                    directory.path().into(),
                    false,
                    "local.teachercui.translate",
                );
                store
                    .provision_teacher_cui("sk-old-upgrade-regression", "ws-old-upgrade")
                    .unwrap();
                store
                    .secret
                    .save(
                        PROFILE_KEYCHAIN_SERVICE,
                        "unrelated-profile",
                        "preserve-custom",
                    )
                    .unwrap();
                store
                    .save_preferences(|prefs| {
                        prefs.source_layout = SourceLayout::Horizontal;
                        prefs.font_size = 48.0;
                    })
                    .unwrap();
                assert!(store.configuration().is_ok());
            }
            let restored =
                SettingsStore::load(directory.path().into(), false, "local.teachercui.translate");
            assert_eq!(
                restored.preferences().source_layout,
                SourceLayout::Horizontal
            );
            assert_eq!(restored.preferences().font_size, 48.0);
            assert!(restored.configuration().is_err());
            assert_eq!(
                restored
                    .secret
                    .load(PROFILE_KEYCHAIN_SERVICE, WORKSPACE_SLOT)
                    .unwrap(),
                None
            );
            assert_eq!(
                restored
                    .secret
                    .load(PROFILE_KEYCHAIN_SERVICE, "unrelated-profile")
                    .unwrap()
                    .as_deref(),
                Some("preserve-custom")
            );
            restored
                .provision_teacher_cui("sk-new-upgrade-regression", "ws-new-upgrade")
                .unwrap();
            assert!(restored.configuration().is_ok());
        }

        #[test]
        fn authenticated_bundle_rejects_tampering() {
            let key_bytes = [7u8; 32];
            let nonce = [3u8; 12];
            let mut content = br#"{"apiKey":"unit-key","workspaceId":"unit-workspace"}"#.to_vec();
            let key = ring::aead::LessSafeKey::new(
                ring::aead::UnboundKey::new(&ring::aead::AES_256_GCM, &key_bytes).unwrap(),
            );
            key.seal_in_place_append_tag(
                ring::aead::Nonce::assume_unique_for_key(nonce),
                ring::aead::Aad::from(ENTROPY),
                &mut content,
            )
            .unwrap();
            let encode = |data: &[u8]| base64::engine::general_purpose::STANDARD.encode(data);
            let envelope = |ciphertext: &[u8]| {
                serde_json::to_vec(&serde_json::json!({"key": encode(&key_bytes), "nonce": encode(&nonce), "ciphertext": encode(ciphertext)})).unwrap()
            };
            let decoded = decode_bundle(&envelope(&content)).unwrap();
            assert_eq!(decoded.api_key, "unit-key");
            assert_eq!(decoded.workspace_id, "unit-workspace");
            content[0] ^= 1;
            assert!(decode_bundle(&envelope(&content)).is_err());
            assert!(decode_bundle(b"null").is_err());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::Preferences;
    use super::*;
    #[test]
    fn teacher_cui_defaults_and_layout_survive_serialization() {
        let mut prefs = Preferences::default();
        let json = serde_json::to_value(&prefs).unwrap();
        assert_eq!(json["source_language"], "auto");
        assert_eq!(json["target_language"], "zh");
        assert_eq!(json["microphone_target_language"], "en");
        assert_eq!(json["subtitle_color"], "teal");
        assert_eq!(json["microphone_subtitle_color"], "yellow");
        assert_eq!(json["subtitle_display_mode"], "translation");
        assert_eq!(json["audio_input"], "system");
        assert_eq!(json["ui_language"], "zh");
        assert_eq!(prefs.font_size, 20.0);
        assert_eq!(prefs.source_layout, SourceLayout::Horizontal);
        assert!(prefs.show_subtitle_dividers);
        assert!(!prefs.retain_session_history && !prefs.record_session_audio);
        for layout in [SourceLayout::Horizontal, SourceLayout::Vertical] {
            prefs.source_layout = layout;
            let restored: Preferences =
                serde_json::from_slice(&serde_json::to_vec(&prefs).unwrap()).unwrap();
            assert_eq!(restored.source_layout, layout);
        }
        let legacy: Preferences = serde_json::from_str("{}").unwrap();
        assert_eq!(legacy.source_layout, SourceLayout::Horizontal);
        assert_eq!(
            legacy.microphone_target_language,
            super::super::TargetLanguage::English
        );
    }
}
