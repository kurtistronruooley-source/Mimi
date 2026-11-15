# Teacher Cui 1.2.6 — silence stop and caption speech

- Silence stop defaults off; choices 30/60/90/120 minutes. All selected sources must be observed silent. Any sound resets; unknown capture/recovery/sleep cannot advance. Pause/start/resume/settings changes reset. Full Stop preserves login and captions and ends usage/recovery.
- Windows system-wide loopback may stop producing PCM when no app renders. A live recently validated capture worker and successful native endpoint-meter silence check can confirm that case without fabricating PCM or treating meter errors as zero. Application-only capture remains conservative when PCM is unknown.
- Native caption references authorize only retained confirmed translations, frozen with their target language. No arbitrary frontend text synthesis, drafts, autoplay or transcript logging. Both source lanes have a speaker action; one playback owner, cancellation and replacement.
- Default Azure official YunyiMultilingualNeural at normal speed, a formal male multilingual voice suited to lecture-style playback. Curated 20 voices, actual resource availability checked. Windows installed voices selectable; no silent engine fallback. Playback uses default output and does not pause translation; loopback may retranscribe it.
- Azure key is an encrypted versioned server configuration issued on login to native only, stored in a separate DPAPI file. No key in installer/frontend/snapshots/logs. Existing authorized processes may keep using cached credentials through platform outages; cold start still requires online login.
- Preserve all daily/billing/translation/key-pool behaviors and global minimum client version. Ship EXE, checksum, bilingual notes and service package; list unverified native/JNI/provider checks explicitly.

## Immersive speaker-only interaction (1.2.8)

- Persist `immersiveSpeechOnly` in the shared settings snapshot and native preferences; the default remains off and existing installations keep their current immersive behavior.
- When immersive mode and this option are both enabled, the native subtitle window is made hit-testable and the timeline disables its own pointer interactions. Caption speaker wrappers explicitly opt back in, so only the per-caption read-aloud buttons respond; ordinary and non-immersive modes are unchanged.
- Keep the option available in the subtitle settings surface with localized help text and retain source-lane separation, scrolling, drag/resize and existing read-aloud state.
