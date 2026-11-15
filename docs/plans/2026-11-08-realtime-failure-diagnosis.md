# Realtime failure diagnosis and isolated Demo

## Goal

Improve the existing support diagnostics so a realtime failure identifies the
observed boundary (capture, provider error, WebSocket close, transport, or
protocol) without claiming a root cause that the available evidence cannot
prove. Build the customized Windows Demo with its own Tauri identifier and data
directory; do not copy production accounts or credentials.

## Behavior

- Keep diagnostics content-free. Preserve only a curated provider error class,
  a validated WebSocket close code, fixed transport error classes, timing,
  event counts, and per-source PCM/sound observations. Never retain free-form
  close reasons, provider messages, URLs, keys, audio, or subtitle text.
- Distinguish an actual remote close frame from socket errors and stream end.
  Preserve reconnect behavior for close/transport interruptions.
- Display the failure phase, any safe close status, elapsed listening interval,
  and separate system/microphone capture observations. Label inference as
  uncertain when the evidence does not identify a cause.
- Keep the raw report collapsed and preserve the existing neutral diagnostics
  layout and translations.
- Build the Demo with `local.teachercui.translate.dev`; never migrate or copy
  data from `local.teachercui.translate` implicitly.

## Verification boundaries

- Unit/integration fixtures may verify classification and privacy but do not
  count as real service or audio acceptance.
- A real test requires the user to sign into the Demo and configure its own
  service credential. Then run a short, non-sensitive sample with actual
  Windows capture and the selected live provider. Record connection, capture,
  recognition, translation, and visible subtitle outcomes separately.
- No production account takeover, credential copying, long-duration test, or
  unbounded paid retry is part of this change.
