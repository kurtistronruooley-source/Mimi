use super::Voice;
use std::{fs, io::Write, path::PathBuf, sync::Mutex};
use windows::{
    core::{HSTRING, PCWSTR},
    Media::SpeechSynthesis::SpeechSynthesizer,
    Storage::Streams::{Buffer, DataReader, InputStreamOptions},
    Win32::{
        Media::Audio::{PlaySoundW, SND_ASYNC, SND_FILENAME, SND_NODEFAULT},
        System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
    },
};

// WinMM's SND_MEMORY + SND_ASYNC combination is not reliable across Windows
// audio devices (a short click followed by silence is a common symptom). Use a
// unique, short-lived WAV file with SND_FILENAME + SND_ASYNC instead. The file
// is held only until the matching stop call and is never exposed to the UI.
struct PlaybackFile {
    path: PathBuf,
    wide_path: Vec<u16>,
}

static PLAYBACK_FILE: Mutex<Option<PlaybackFile>> = Mutex::new(None);

fn wide_path(path: &std::path::Path) -> Vec<u16> {
    path.as_os_str()
        .to_string_lossy()
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect()
}

struct Apartment;
impl Apartment {
    fn new() -> windows::core::Result<Self> {
        // Dedicated blocking worker; balance successful initialization on this thread.
        unsafe {
            RoInitialize(RO_INIT_MULTITHREADED)?;
        }
        Ok(Self)
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe {
            RoUninitialize();
        }
    }
}

pub fn voices() -> Result<Vec<Voice>, String> {
    let read = || -> windows::core::Result<Vec<Voice>> {
        let _apartment = Apartment::new()?;
        let voices = SpeechSynthesizer::AllVoices()?;
        let mut result = Vec::new();
        for index in 0..voices.Size()?.min(100) {
            let voice = voices.GetAt(index)?;
            result.push(Voice {
                id: voice.Id()?.to_string(),
                name: voice.DisplayName()?.to_string(),
                languages: vec![voice.Language()?.to_string()],
                available: true,
            });
        }
        Ok(result)
    };
    read().map_err(|_| "speech_system_failed".into())
}
pub fn synthesize(text: &str, id: &str, rate: f64) -> Result<Vec<u8>, String> {
    let read = || -> windows::core::Result<Vec<u8>> {
        let _apartment = Apartment::new()?;
        let synth = SpeechSynthesizer::new()?;
        let voices = SpeechSynthesizer::AllVoices()?;
        let mut found = false;
        for index in 0..voices.Size()?.min(100) {
            let voice = voices.GetAt(index)?;
            if voice.Id()? == id {
                synth.SetVoice(&voice)?;
                found = true;
                break;
            }
        }
        if !found {
            return Err(windows::core::Error::from_hresult(windows::core::HRESULT(
                0x80070057u32 as i32,
            )));
        }
        synth.Options()?.SetSpeakingRate(rate)?;
        let operation = synth.SynthesizeTextToStreamAsync(&HSTRING::from(text))?;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while operation.Status()?.0 == 0 {
            if std::time::Instant::now() >= deadline {
                let _ = operation.Cancel();
                return Err(windows::core::Error::from_hresult(windows::core::HRESULT(
                    0x800705B4u32 as i32,
                )));
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let stream = operation.get()?;
        let size = stream.Size()?;
        if size == 0 || size > 16 * 1024 * 1024 {
            return Err(windows::core::Error::from_hresult(windows::core::HRESULT(
                0x80070057u32 as i32,
            )));
        }
        let buffer = Buffer::Create(size as u32)?;
        let buffer = stream
            .ReadAsync(&buffer, size as u32, InputStreamOptions::None)?
            .get()?;
        let reader = DataReader::FromBuffer(&buffer)?;
        let mut bytes = vec![0; buffer.Length()? as usize];
        reader.ReadBytes(&mut bytes)?;
        synth.Close()?;
        Ok(bytes)
    };
    read().map_err(|_| "speech_system_failed".into())
}
pub fn play(wav: &[u8]) -> Result<(), String> {
    if wav.len() < 12 {
        return Err("speech_response_invalid".into());
    }
    let mut current = PLAYBACK_FILE.lock().map_err(|_| "speech_playback_failed")?;
    unsafe {
        let _ = PlaySoundW(PCWSTR::null(), None, SND_NODEFAULT);
    }
    if let Some(path) = current.take() {
        let _ = fs::remove_file(path.path);
    }
    let mut file = tempfile::Builder::new()
        .prefix("TeacherCui-speech-")
        .suffix(".wav")
        .tempfile()
        .map_err(|_| "speech_playback_failed")?;
    crate::settings_store::protect_temp_speech_file(file.path())
        .map_err(|_| "speech_playback_failed")?;
    file.write_all(wav)
        .and_then(|_| file.as_file().sync_all())
        .map_err(|_| "speech_playback_failed")?;
    let (_, path) = file.keep().map_err(|_| "speech_playback_failed")?;
    // Keep the UTF-16 path in the same owned slot as the file. WinMM normally
    // copies a filename, but retaining it through playback also covers
    // drivers that defer the filename read after PlaySoundW returns.
    let entry = PlaybackFile {
        wide_path: wide_path(&path),
        path,
    };
    let ok = unsafe {
        PlaySoundW(
            PCWSTR(entry.wide_path.as_ptr()),
            None,
            SND_ASYNC | SND_FILENAME | SND_NODEFAULT,
        )
    };
    if ok.as_bool() {
        *current = Some(entry);
        Ok(())
    } else {
        let _ = fs::remove_file(entry.path);
        Err("speech_playback_failed".into())
    }
}
pub fn stop() {
    let Ok(mut current) = PLAYBACK_FILE.lock() else {
        return;
    };
    unsafe {
        let _ = PlaySoundW(PCWSTR::null(), None, SND_NODEFAULT);
    }
    if let Some(path) = current.take() {
        let _ = fs::remove_file(path.path);
    }
}
