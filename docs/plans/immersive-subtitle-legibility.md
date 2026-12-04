# Immersive subtitle legibility

## Problem

Immersive Mode removed the subtitle panel and relied on a wide, blurred black
`text-shadow` (up to 12px). Over light or busy content that blur became a grey
haze around the glyphs, and bilingual reference text was additionally rendered
at 86% opacity with weight 400, so captions were hard to read.

## Decision

- Default treatment **Outline**: eight unblurred offset shadows forming a crisp
  dark outline (1.2–2.2px, scaled with lane font size) plus one short drop
  shadow. Chosen over `-webkit-text-stroke`, which thins glyphs and behaves
  differently in WebView2 and WebKit.
- While immersive, reference text is fully opaque and weights rise
  (reference 400→500, translation 500→600). Panel mode is unchanged.
- New preference `immersive_text_style` (`outline` | `backdrop`, default
  `outline`, unknown values fall back to `outline`). **Backdrop** wraps each lane's
  text in an inline translucent panel (`box-decoration-break: clone`) so every
  wrapped line gets its own background, with only a faint text shadow.
- Exposed in Settings → Subtitles next to pulse style; the subtitle preview
  reflects the choice. Text selection, speech, click-through and immersive input
  behavior are unaffected.

## Verification

- `src/lib/subtitleTypography.test.ts` covers outline sharpness/scaling, immersive
  weight/opacity and backdrop gating.
- Native visual check of both styles over light and dark content is required on
  Windows (`npm run tauri:dev`) and the macOS signed preview.
