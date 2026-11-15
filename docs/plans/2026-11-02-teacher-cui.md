# Teacher Cui Windows customization

Base: Mimi v1.6.14, 45209c64af68ce182633c79400d1940fc6f58657.
Display name: Teacher Cui老师陪跑学员定制实时翻译助手.

- Keep independent upstream audio pipelines and every original runtime feature.
- Default auto → Simplified Chinese, translation-only, system audio selected,
  capture idle, recordings/history off. Microphone requires explicit selection.
- Add app-owned vertical/horizontal source-layout preference and reuse Timeline
  per source in normal and immersive overlays. Stable source keys preserve state.
  Existing drag/resize/lock/click-through behavior remains authoritative.
- Teal system and gold microphone text, plus source labels. Black 80% background;
  existing language-aware Microsoft YaHei font stack and user adjustments remain.
- Production identity and data directory are separate from Mimi and development.
  Disable upstream updates; deliver a current-user, unsigned NSIS installer.
- Package AES-GCM-encrypted bootstrap only in the native executable. Its AES key
  necessarily accompanies the executable: obfuscation is not extraction resistance.
  On Windows, protect all credential slots using current-user DPAPI and private ACLs.
  Workspace IDs for the managed profile also live only in that protected store.
  Public profile metadata uses a placeholder; IPC returns availability, never values.
- Claim a durable initialization marker before provisioning. Failure/interruption,
  deletion, replacement and corrupt storage never restore bundled secrets. The managed
  profile cannot be duplicated to bypass reveal protection. Replacement is write-only.
- Build inputs, envelopes and test audio stay ignored. Never log provider bodies,
  audio, credentials or transcripts. Existing key was knowingly retained by owner.
- Validate cloud access with bounded real requests. Synthetic spoken microphone
  input is authorized, but does not establish physical microphone hardware acceptance.
  Keep offline/unit evidence separate from real capture/provider/renderer results.

Security boundary: every recipient can potentially extract and spend the common key.
Reliable individual quotas and revocation require a server and are out of scope.

## Confirmed follow-up: independent microphone target and immediate previews

- System keeps the existing target setting (default zh); microphone has its own
  persisted target (default en, including migration from the first customization).
  Both targets remain provider-validated. A microphone target change requires Stop;
  it never changes system preferences. Provider prompts/protocols stay untouched.
- Use the existing shared client factory with each source's validated native
  configuration. Keep independent capture, sessions, bounded queues and reducers.
  Frontend preview selection and waiting signals use the corresponding target too.
- Reuse language pickers in settings and floating controls, with explicit source
  labels. Preserve other supported language and recognition-only options.
- For Alibaba LiveTranslate only, bypass frontend text-stabilization waits and
  render each received snapshot. Provider revisions replace the same temporary
  utterance; confirmations remain durable. This is not semantic error detection
  or a promise that incorrect confirmed translations can automatically be corrected.
- No provider/model change or additional review-model requests. Native delivery
  coalescing, cloud generation and network latency remain; measure them separately.

## Caption surface without product-title branding (1.0.2, superseded)

- Keep the existing black/white/neutral interface, Microsoft YaHei fallback stack,
  teal #4FD1C5 system and gold #FFD54F microphone labels. No new decorative header.
- Replace the idle product-name placeholder with a localized ready-to-start state.
  Use neutral native names for the subtitle canvas and its controls; retain the
  product identity in settings, tray, installer, licensing and application metadata.
- Preserve drag, resize, lock, immersive, per-source labels and layout preferences.
  Test the real idle DOM in all eight languages; preview without starting capture.
- The confirmed remote dual-source delay remains under investigation. No provider,
  AEC or buffering changes are bundled with this presentation-only adjustment.
  Remove the obsolete hardcoded 1.0.0 settings label; actual version remains in
  native package metadata and safe diagnostics.

## Visible caption title (1.0.3, corrected user intent)

- The user explicitly corrected the preceding interpretation: the subtitle
  interface must SHOW the software name, not remove it. Supersedes the 1.0.2
  branding-free direction. Keep localized idle state separate from branding.
- Show “Teacher Cui老师陪跑学员定制实时翻译助手” in a dedicated 24px title row
  above the source lanes in both normal and immersive expanded views. Use the
  existing neutral palette/font, 14px semibold title, no new background or card.
  Reserve the title in both browser and native minimum heights; preserve caption
  budgets, source layout, drag handle and all control hit targets.
- Collapsed bar shows “Teacher Cui” above the existing status, with the full
  name in its tooltip; keep its fixed geometry and controls. Restore branded
  native/document titles too. Settings/tray/licensing stay unchanged.
- Title is not a subtitle block or placeholder: provider revisions, confirmation,
  display-mode changes and empty tracks cannot replace it. No audio/provider,
  credential or latency-policy changes are part of this correction.

## Title next to language route, provider badge removal (1.0.4)

- User screenshot specifies the name immediately to the right of “自动 → 中文”,
  on the same row. Move the existing title into the language island as a sibling
  of its button, not part of the button or a new caption row. Keep normal 14px
  neutral typography and 8px gap; do not add backgrounds, decorations or motion.
- Measure natural button + title width for native sizing, clamp the actual child
  viewport against parent action bounds in CSS pixels (including Windows zoom).
  Preserve measured natural width across clamping, so widening can restore text.
  Embedded mode uses the same frontend/native bound. Long/narrow labels ellipsize
  the name first, never cover the controls; preserve full name in its title.
- Idle and immersive views without a visible language island retain the software
  name in the existing top band. Compact collapsed title remains unchanged.
  Remove the independent 24px title row and its adapter-only minimum-height cost;
  do not shrink a user's saved window or alter shared caption budgets.
- User also requests removing the Alibaba logo/text from the subtitle window:
  remove the floating provider badge, not settings/service configuration or MIT
  notices. No provider protocol, model or audio changes.
- Replace the private encrypted native bootstrap Key with the newly supplied
  value, preserving the existing workspace; never put it in public source, logs,
  environment variables or frontend. Existing installation markers/replacements
  remain respected: initialized users must explicitly replace saved credentials.
  Local envelope roundtrip checks do not validate cloud authorization/billing.
