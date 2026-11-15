//! Explicit one-request paid probe. Never runs in ordinary tests or application.
use crate::settings_store::{ProtectedPasswordStore, SecretStore, PROFILE_KEYCHAIN_SERVICE};
use mimi_runtime::classroom::{AnalysisClient, AnalysisCredentials, Caption, Roles};

#[tokio::test]
#[ignore = "Paid: explicit directory and output path plus current user authorization required"]
async fn authorized_short_classroom_model_probe() {
    let directory = std::path::PathBuf::from(
        std::env::var_os("TEACHERCUI_CLASSROOM_PROBE_DIRECTORY")
            .expect("explicit local credential directory required"),
    );
    let output = std::path::PathBuf::from(
        std::env::var_os("TEACHERCUI_CLASSROOM_PROBE_OUTPUT")
            .expect("explicit synthetic-report output required"),
    );
    assert!(
        directory.is_absolute() && output.is_absolute(),
        "absolute paths required"
    );
    let store = ProtectedPasswordStore::new(directory.join("credentials"));
    let key = store
        .load(
            PROFILE_KEYCHAIN_SERVICE,
            "provider-profile:teacher-cui-alibaba:alibabaCloud:api-key",
        )
        .ok()
        .flatten()
        .expect("saved assigned key unavailable");
    let workspace = store
        .load(PROFILE_KEYCHAIN_SERVICE, "teacher-cui:workspace")
        .ok()
        .flatten()
        .expect("saved matching workspace unavailable");
    let credentials = AnalysisCredentials { key, workspace };
    let lines = [
        ("microphone", "今天我们练习在咖啡店点单。你想喝什么？"),
        ("system", "我想买一个茶。"),
        (
            "microphone",
            "很好，你用了完整句子。茶的量词可以说一杯：我想买一杯茶。",
        ),
        ("system", "我想买一杯茶。请问多少钱？"),
        ("microphone", "十五块。你要热的还是冰的？"),
        ("system", "我要热的，不要糖。"),
        ("microphone", "现在试着一次说完整个订单。"),
        ("system", "你好，我想要一杯热茶，不要糖。请问多少钱？"),
        ("microphone", "很好！再换成咖啡。"),
        ("system", "我要两杯冰咖啡。"),
        (
            "microphone",
            "你能自己选对量词了。回家用一杯、一个、一份各造一句话，下次我们练习在餐厅点菜。",
        ),
    ];
    let captions: Vec<Caption> = lines
        .iter()
        .enumerate()
        .map(|(i, (source, text))| Caption {
            id: format!("{source}:{}", i + 1),
            at: (i as u64 + 1) * 30_000,
            source: if *source == "system" {
                mimi_runtime::core::audio_input::AudioSource::System
            } else {
                mimi_runtime::core::audio_input::AudioSource::Microphone
            },
            original: (*text).into(),
            translation: String::new(),
        })
        .collect();
    let references = captions.iter().map(|c| c.id.clone()).collect();
    let input = serde_json::json!({"task":"summarize this authorized synthetic non-sensitive classroom sample", "roles":Roles::default(),"captions":captions,"incomplete":false});
    let started = std::time::Instant::now();
    let mut first_section_ms = None;
    let mut sections = 0;
    let journal = super::diagnostics::Journal::new(Some(directory.join("diagnostics")));
    let task = uuid::Uuid::new_v4();
    let report = AnalysisClient::new()
        .unwrap()
        .request_observed(&credentials, &input, &references, |event| match event {
            mimi_runtime::classroom::AnalysisEvent::Diagnostic(d) => journal.record(task, 1, 0, &d),
            mimi_runtime::classroom::AnalysisEvent::Section(_) => {
                sections += 1;
                first_section_ms.get_or_insert(started.elapsed().as_millis());
            }
        })
        .await;
    let elapsed_ms = started.elapsed().as_millis();
    match report {
        Ok(report) => {
            assert!(
                !journal.failed.load(std::sync::atomic::Ordering::SeqCst),
                "diagnostic persistence failed"
            );
            let result = serde_json::json!({"model":mimi_runtime::classroom::MODEL,"elapsedMs":elapsed_ms,"firstSectionMs":first_section_ms,"streamedSections":sections,"sample":"synthetic non-sensitive tutor-student lesson; no audio capture", "requests":1,"report":report});
            std::fs::write(output, serde_json::to_vec_pretty(&result).unwrap())
                .expect("synthetic report output unavailable");
            println!("classroom_real_probe status=passed elapsed_ms={elapsed_ms} first_section_ms={first_section_ms:?} streamed_sections={sections} requests=1");
        }
        Err(error) => panic!(
            "classroom_real_probe status={} elapsed_ms={elapsed_ms} requests=1",
            error.code
        ),
    }
}

/// One explicitly requested real-data probe. It reads the latest locally saved
/// lesson for the signed-in account, uploads only confirmed caption text once,
/// and writes metadata-only results. It is impossible to run accidentally.
#[tokio::test]
#[ignore = "Paid and content-bearing: requires explicit confirm-current-lesson flag"]
async fn authorized_current_classroom_model_probe() {
    assert_eq!(
        std::env::var("TEACHERCUI_CLASSROOM_REAL_DATA").as_deref(),
        Ok("confirm-current-lesson"),
        "set explicit real-data confirmation"
    );
    let directory = std::path::PathBuf::from(
        std::env::var_os("TEACHERCUI_CLASSROOM_PROBE_DIRECTORY")
            .expect("explicit local credential directory required"),
    );
    let output = std::path::PathBuf::from(
        std::env::var_os("TEACHERCUI_CLASSROOM_PROBE_OUTPUT")
            .expect("explicit metadata output path required"),
    );
    assert!(directory.is_absolute() && output.is_absolute());
    let credential_store = ProtectedPasswordStore::new(directory.join("credentials"));
    let key = credential_store
        .load(
            PROFILE_KEYCHAIN_SERVICE,
            "provider-profile:teacher-cui-alibaba:alibabaCloud:api-key",
        )
        .ok()
        .flatten()
        .expect("saved assigned key unavailable");
    let workspace = credential_store
        .load(PROFILE_KEYCHAIN_SERVICE, "teacher-cui:workspace")
        .ok()
        .flatten()
        .expect("saved matching workspace unavailable");
    let app_data = std::path::PathBuf::from(std::env::var_os("APPDATA").expect("APPDATA required"))
        .join("local.teachercui.translate");
    let account_store = ProtectedPasswordStore::new(app_data.join("account-login"));
    let raw = account_store
        .load("teacher-cui-account-login", "last-account")
        .ok()
        .flatten()
        .expect("saved account identity unavailable");
    let account = serde_json::from_str::<serde_json::Value>(&raw)
        .ok()
        .and_then(|v| {
            v.get("username")
                .and_then(|v| v.as_str())
                .map(str::to_owned)
        })
        .filter(|v| !v.is_empty())
        .expect("saved account identity invalid");
    let lesson_store = super::storage::Store::new(Some(app_data.join("classrooms-v1")));
    let lessons = lesson_store
        .list(&account)
        .expect("current classroom list unavailable");
    let expected_id =
        std::env::var("TEACHERCUI_CLASSROOM_LESSON_ID").expect("explicit lesson id required");
    let lesson = lessons
        .iter()
        .find(|l| l.id == expected_id)
        .expect("requested classroom unavailable for saved account");
    let (metadata, captions) = lesson_store
        .snapshot(&account, &lesson.id, None, None)
        .expect("current classroom snapshot unavailable");
    assert!(!captions.is_empty() && captions.len() <= 10_000);
    assert_eq!(
        captions.len(),
        83,
        "requested failed classroom should contain 83 confirmed captions"
    );
    assert_eq!(
        mimi_runtime::classroom::chunks(&captions).unwrap().len(),
        1,
        "this probe is authorized for one production-sized request only"
    );
    let references = captions.iter().map(|c| c.id.clone()).collect();
    let input = serde_json::json!({
        "task":"summarize this tutor's current classroom snapshot; use only confirmed captions",
        "roles": metadata.roles,
        "incomplete": metadata.incomplete,
        "captions": captions
    });
    let started = std::time::Instant::now();
    let mut first_section_ms = None;
    let mut sections = 0usize;
    let journal = super::diagnostics::Journal::new(Some(directory.join("diagnostics")));
    let task = uuid::Uuid::new_v4();
    let result = AnalysisClient::new()
        .unwrap()
        .request_observed(
            &AnalysisCredentials { key, workspace },
            &input,
            &references,
            |event| match event {
                mimi_runtime::classroom::AnalysisEvent::Diagnostic(d) => {
                    journal.record(task, 1, 0, &d)
                }
                mimi_runtime::classroom::AnalysisEvent::Section(_) => {
                    sections += 1;
                    first_section_ms.get_or_insert(started.elapsed().as_millis());
                }
            },
        )
        .await;
    let elapsed_ms = started.elapsed().as_millis();
    match result {
        Ok(report) => {
            assert!(!journal.failed.load(std::sync::atomic::Ordering::SeqCst));
            ProtectedPasswordStore::new(directory.join("real-classroom-result"))
                .save("classroom-probe","report",&serde_json::to_string(&report).unwrap())
                .expect("encrypted report output unavailable");
            std::fs::write(
                &output,
                serde_json::to_vec_pretty(&serde_json::json!({
                    "status":"passed",
                    "model":mimi_runtime::classroom::MODEL,
                    "elapsedMs":elapsed_ms,
                    "firstSectionMs":first_section_ms,
                    "streamedSections":sections,
                    "captionCount":captions.len(),
                    "referenceCount":references.len(),
                    "lessonWasIncomplete":metadata.incomplete,
                    "task":task
                }))
                .unwrap(),
            )
            .expect("metadata output unavailable");
            println!("classroom_real_data_probe status=passed elapsed_ms={elapsed_ms} first_section_ms={first_section_ms:?} streamed_sections={sections} caption_count={} requests=1", captions.len());
        }
        Err(error) => panic!(
            "classroom_real_data_probe status={} elapsed_ms={elapsed_ms} streamed_sections={sections} caption_count={} requests=1",
            error.code,
            captions.len()
        ),
    }
}
