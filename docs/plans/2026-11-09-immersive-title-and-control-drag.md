# Immersive title de-duplication and control-island drag

- Render the Teacher Cui title exactly once: next to the native language
  island whenever that island is visible, otherwise in the subtitle canvas.
- In Immersive Mode the compact `自动 → 中文` island remains visible as the
  only control chrome. The parent subtitle window stays click-through so the
  rest of the screen remains operable; the optional speaker-only setting keeps
  only caption speaker buttons hit-testable.
- Owner correction: the whole compact `自动 → 中文` island uses the original
  source / 1.2.2 click-only interaction. Primary click toggles the control panel,
  including its triangle; right-click does nothing. There is no island drag
  handler, drag threshold or grab cursor. The separate ordinary white subtitle
  handle continues to move the parent window. An explicitly opened panel
  survives subtitle broadcasts, including in immersive mode.
- Inactive and collapsed overlays keep their previous hidden control behavior.

## 1.2.9 interaction regression repair

- Preserve the 1.2.2/upstream distinction: normal unlocked windows intercept
  clicks and support dragging/resizing; explicit lock makes them click-through.
  Never migrate a user's lock preference silently.
- Invalidate cached native hit testing on presentation preference changes and
  when showing a previously hidden window, then reapply the selected policy.
- Confirmed single-system captions use `system:<createdAt>` for speech. In dual
  mode source ownership must not depend on the incoming track order.
- Version remains 1.2.9; translation, authorization and billing are unchanged.
