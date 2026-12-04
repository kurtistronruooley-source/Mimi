import { subtitleColorHex } from "./subtitleColor";
import { hexToRgba, type ImmersiveTextStyle, type SubtitleColor, type SubtitleDisplayMode } from "./types";

export const MIN_SUBTITLE_FONT_SIZE = 14;
export const MAX_SUBTITLE_FONT_SIZE = 48;
export const DEFAULT_SUBTITLE_FONT_SIZE = 16;
export const SUBTITLE_LINE_HEIGHT = 1.32;
export const SUBTITLE_SOURCE_SCALE = 0.9;
/** Backdrop text needs only a faint lift; the panel supplies the contrast. */
export const IMMERSIVE_BACKDROP_TEXT_SHADOW = "0 1px 2px rgba(0,0,0,0.6)";
export const IMMERSIVE_BACKDROP_COLOR = "rgba(0,0,0,0.58)";

/**
 * A crisp, unblurred dark outline built from eight offset shadows plus one
 * short drop shadow. Unlike a wide blur it stays sharp over light content and
 * never thins the glyph (as `-webkit-text-stroke` does), so it works the same
 * in WebView2 and WebKit.
 */
export function immersiveOutlineShadow(fontSize: number): string {
  const width = Math.round(Math.min(2.2, Math.max(1.2, fontSize / 12)) * 10) / 10;
  const diagonal = Math.round(width * 0.72 * 10) / 10;
  const color = "rgba(0,0,0,0.92)";
  return [
    `${width}px 0 0 ${color}`, `-${width}px 0 0 ${color}`,
    `0 ${width}px 0 ${color}`, `0 -${width}px 0 ${color}`,
    `${diagonal}px ${diagonal}px 0 ${color}`, `-${diagonal}px ${diagonal}px 0 ${color}`,
    `${diagonal}px -${diagonal}px 0 ${color}`, `-${diagonal}px -${diagonal}px 0 ${color}`,
    "0 2px 3px rgba(0,0,0,0.55)",
  ].join(", ");
}

export function immersiveTextShadow(style: ImmersiveTextStyle, fontSize: number): string {
  return style === "backdrop" ? IMMERSIVE_BACKDROP_TEXT_SHADOW : immersiveOutlineShadow(fontSize);
}

/** Compatibility default used by metadata rows that have no lane font size. */
export const IMMERSIVE_TEXT_SHADOW = immersiveOutlineShadow(13);

export function normalizeSubtitleFontSize(value: number): number {
  return Number.isFinite(value)
    ? Math.min(MAX_SUBTITLE_FONT_SIZE, Math.max(MIN_SUBTITLE_FONT_SIZE, value))
    : DEFAULT_SUBTITLE_FONT_SIZE;
}

export function subtitleLaneFontSize(fontSize: number, displayMode: SubtitleDisplayMode, kind: "source" | "translation"): number {
  return kind === "source" && displayMode === "bilingual"
    ? Math.max(12, fontSize * SUBTITLE_SOURCE_SCALE)
    : fontSize;
}

export function subtitleLineHeight(fontSize: number): number {
  return Math.ceil(fontSize * SUBTITLE_LINE_HEIGHT);
}

interface SubtitleTextStyleOptions {
  fontSize: number;
  /** Resolved CSS family stack, reused while the selected font is unchanged. */
  fontFamily: string;
  displayMode: SubtitleDisplayMode;
  kind: "source" | "translation";
  color: SubtitleColor;
  blendsWithBackground?: boolean;
  immersiveTextStyle?: ImmersiveTextStyle;
  immersiveTextBold?: boolean;
  tintReference?: boolean;
  keepTextOpaque?: boolean;
  preserveLineBreaks?: boolean;
}

/** The live lanes and settings sample share the same reading typography. */
export function subtitleTextStyle({
  fontSize, fontFamily, displayMode, kind, color, blendsWithBackground = false,
  immersiveTextStyle = "outline", immersiveTextBold = true, tintReference = false, keepTextOpaque = false, preserveLineBreaks = false,
}: SubtitleTextStyleOptions) {
  const isReference = kind === "source" && displayMode === "bilingual";
  const laneFontSize = subtitleLaneFontSize(fontSize, displayMode, kind);
  // Without a panel behind it, immersive text needs full opacity; bold weight
  // is user-configurable so both bold and regular styles stay legible.
  const opaque = keepTextOpaque || blendsWithBackground;
  const weight = blendsWithBackground
    ? (immersiveTextBold ? (isReference ? 600 : 700) : 400)
    : (isReference ? 400 : 500);
  return {
    fontSize: laneFontSize,
    fontFamily,
    fontWeight: weight,
    color: hexToRgba(isReference && !tintReference ? "#FFFFFF" : subtitleColorHex(color), isReference && !opaque ? 0.86 : 1),
    lineHeight: `${subtitleLineHeight(laneFontSize)}px`,
    overflowWrap: "break-word" as const,
    whiteSpace: preserveLineBreaks ? "pre-line" as const : undefined,
    textShadow: blendsWithBackground ? immersiveTextShadow(immersiveTextStyle, laneFontSize) : undefined,
  };
}

/** Inline per-line panel for the backdrop style; `undefined` otherwise. */
export function immersiveBackdropStyle(blendsWithBackground: boolean, style: ImmersiveTextStyle) {
  if (!blendsWithBackground || style !== "backdrop") return undefined;
  return {
    backgroundColor: IMMERSIVE_BACKDROP_COLOR,
    borderRadius: 4,
    padding: "0.06em 0.3em",
    boxDecorationBreak: "clone" as const,
    WebkitBoxDecorationBreak: "clone" as const,
  };
}
