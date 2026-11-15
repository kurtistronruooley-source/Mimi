# Teacher Cui 1.2.10: selective v1.6.16 stability backport

Recover only the additional `alibaba_realtime_provider_error` through the existing
shared recovery owner, first attempt after a one-second minimum (cleanup can add
time), then existing bounded backoff. No periodic 15-minute reconnect. Known
credential, quota, rate-limit and request errors stay terminal. No billing change.

Backport exact Alibaba idle timeout, observed COMMON_ERROR stream timeout and
service-unavailable classification from upstream v1.6.16 (d4004473). Do not infer
retryability from arbitrary timeout text. Distinguish requested finish from an
unsolicited session end; only the latter recovers. Preserve the generic-provider
error retry policy. All these transient errors wait at least one second.

Carry shared backoff across connections that fail immediately after handshake.
Reset only after a complete successful health round for every selected source
and the existing health interval. Retain continuous retries, not upstream's
four-attempt limit. Generation/task ownership guards must prevent retired
recovery from restarting capture after pause, stop or authorization loss.

Batch short echo-processed frames as upstream does, preserving bounded queues,
source identity and existing echo activation. This is not a claim of lower
model response latency. Extend only allowlisted content-free diagnostic labels;
never retain raw provider errors or subtitle/audio content.

Expose optional native isReconnecting, true only while recovery is connecting.
Show a refresh icon and localized Reconnecting in the existing overlay status
row, immersive and compact too. Reuse the existing font, white/neutral colors,
placement and pointer-transparent metadata. No controls or geometry changes.

Keep Stop/Pause, authorization and stale-generation guards. The existing owner
recovers the selected-source session as a whole; per-source recovery is outside
this narrow change. Confirmed subtitles remain; outage audio is not replayed.
Verify shared Rust/JNI, desktop and frontend. Build unsigned Windows x64 NSIS
1.2.10 plus SHA-256; do not install or replace server assets automatically.

Before edits, verified 1,673 source entries and the prior installer/checksum in
`E:\TeacherCuiBackups\1.2.10-before-stability-20261110-193452`.
No frontend behavior, accounts, quotas, key assignment, TTS or silence-stop
changes are in scope. Missing native/cloud/JVM checks must remain explicit.
