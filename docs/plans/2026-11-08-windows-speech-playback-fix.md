# Teacher Cui 1.2.8 — Windows caption speech playback repair

## Scope

- Keep Windows system speech language-aware. If the selected installed voice
  does not match a confirmed caption language, select another installed voice
  for that language; if none is installed, return a clear Windows speech-pack
  message. Azure voice selection remains independent of local voice packs.
- Avoid WinMM's unreliable `SND_MEMORY | SND_ASYNC` combination. Write the
  bounded WAV response to a uniquely named temporary file, play it with
  `SND_FILENAME | SND_ASYNC`, and stop/delete that file together so a short
  preview cannot be cut off by a buffer lifetime or pointer issue.
- Parse RIFF chunks in any valid order, use the WAV byte rate (not sample rate)
  for duration, and reject empty/implausibly short or long responses before
  playback.

## Verification

- Rust speech tests cover language fallback, missing-language errors, padded
  RIFF chunk order, byte-rate duration and short-response rejection.
- The Windows native synthesis/playback lifecycle test completed a short
  non-sensitive sentence and stopped normally after the parsed duration.
- An opt-in real Azure Speech test used the locally protected credential and
  returned HTTP 200 with a 3.72-second WAV. The default-output WASAPI loopback
  observed 213 non-zero callbacks during playback, and no temporary WAV file
  remained afterward. The test emits status, byte count, duration and callback
  count only; it never prints a key or audio content.
- Frontend typecheck, build, lint and 2,905 Vitest tests passed. The release
  executable reports version 1.2.8 and the installer scan found no embedded
  API key, workspace ID or sealed-key material. Real Azure playback remains
  dependent on a logged-in account receiving a valid Speech credential.
