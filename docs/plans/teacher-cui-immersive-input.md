# Teacher Cui immersive input bridge

## Scope

Windows immersive mode keeps the subtitle canvas click-through while retaining
wheel scrolling and long-press selection. The native low-level mouse hook is
enabled only while an active, expanded immersive session is running and the
immersive “speech only” mode is off.

## Interaction contract

- Wheel events in the subtitle rectangle become `immersive-wheel` events.
- A left press in the subtitle rectangle is held for 450 ms to distinguish a
  selection gesture from a click. Short presses are replayed with `SendInput`
  to the application underneath; held presses emit start/move/end selection
  points to the overlay.
- Control-island and speech-layer child windows are excluded from the hook.
- Injected replay events are ignored by the hook to prevent feedback loops.
- Geometry changes advance a generation; stale points are discarded. The
  event queue is bounded and replaceable move previews are coalesced.

The hook stores only rectangles, coordinates, timestamps and generation values.
It never receives or records keyboard content, subtitle text, audio, keys or
credentials. If hook installation or event forwarding fails, the caption
window remains fully click-through; native Windows and high-integrity-window
limitations are reported as an acceptance boundary.

macOS and Linux retain their existing immersive hit-testing behavior in this
release.
