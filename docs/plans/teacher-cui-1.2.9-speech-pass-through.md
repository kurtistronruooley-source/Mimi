# Teacher Cui 1.2.9: Windows immersive speech-only hit testing

The caption window stays always-on-top and native mouse-transparent whenever
immersive mode is active. CSS pointer-events alone cannot forward input to a
different application's window. Do not enable hit testing on the whole canvas
to expose speech buttons, and never clip the main caption window.

A nonactivating owned transparent `overlay-speech` window paints the shared
speaker component. Its Windows HRGN is the union of visible speaker rectangles;
only these rectangles receive native input. The caption window retains empty
28px placeholders, preserving wrapping without duplicate icons. Control-island
behavior and ordinary unlocked/locked caption interaction remain unchanged.

The internal capability transmits only source-scoped numeric caption references,
CSS rectangles, viewport dimensions, DPR, generation and sequence. No caption
text, account snapshot, credentials or playback implementation is duplicated.
The companion can only observe events, acknowledge geometry and invoke the
existing authorized speech playback command.

Main-thread presentation owns enabling and invalidation. Viewport/DPI changes,
publisher remounts and mode changes invalidate generations. A single in-flight
publisher coalesces measurements; a 1.5-second native lease hides stale targets.
The companion acknowledges committed DOM before region/show. Failed sync hides
the companion, never restores full-window hit testing. Errors are generic,
noninteractive, auto-expiring notifications on the main caption surface.

Scope: Windows adapter and desktop presentation only; no provider, authorization,
billing, voice or shared subtitle-runtime changes. Native acceptance must test
actual underlying-app clicks/scroll/drag, speaker playback, movement and DPI;
unit tests and DOM previews are not a substitute. Keep version 1.2.9, build a new
unsigned installer and checksum, without installing or replacing server assets.
