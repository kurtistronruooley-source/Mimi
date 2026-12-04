import { useMemo } from "react";
import type { SessionStateEvent, SettingsSnapshot, SubtitleSnapshot } from "../../lib/types";
import { subtitleStreamKey, useStableText } from "./animation";
import { visibleLiveSubtitles, type LiveTail } from "./overlayModel";
import { formatGeminiTranscriptForDisplay } from "./geminiTranscriptDisplay";

type TranslationSignals = Pick<SessionStateEvent, "detectedLanguage" | "isTranslationPending" | "isTranslationTimedOut">;

function useDisplayText(text: string, streamingProvider: boolean): string {
  return useMemo(() => streamingProvider ? formatGeminiTranscriptForDisplay(text) : text,
    [text, streamingProvider]);
}

/** Every input has its own stabilization state; another input cannot replace it. */
export function useSubtitleTail(subtitles: SubtitleSnapshot, settings: SettingsSnapshot,
  signals: TranslationSignals, running: boolean, atomicProvider: boolean, sourceIdentity: string,
  streamingProvider = false, realtimePreview = false): LiveTail {
  // Gemini Live always streams translated output with echoTargetLanguage=true.
  // In bilingual code-switching lessons (e.g. a Chinese teacher teaching English),
  // inputTranscription can report detectedLanguage="zh" matching targetLanguage="zh",
  // which would otherwise trigger same-language passthrough and show raw source in
  // translation mode or drop the translation lane in bilingual mode.
  const effectiveDetectedLanguage = streamingProvider && settings.sourceLanguage === "auto"
    && settings.targetLanguage !== "original" && signals.detectedLanguage === settings.targetLanguage
    ? null
    : signals.detectedLanguage;
  const previews = useMemo(() => visibleLiveSubtitles(subtitles, settings, effectiveDetectedLanguage,
    signals.isTranslationPending, signals.isTranslationTimedOut,
    atomicProvider && subtitles.previewPair !== undefined),
  [subtitles, settings, effectiveDetectedLanguage, signals.isTranslationPending, signals.isTranslationTimedOut, atomicProvider]);
  const source = previews.find(preview => preview.kind === "source");
  const translation = previews.find(preview => preview.kind === "translation");
  const latestCommittedAt = subtitles.history.at(-1)?.createdAt ?? null;
  const streamIdentity = `${sourceIdentity}:${streamingProvider}`;
  const displaySource = useDisplayText(source?.text ?? "", streamingProvider);
  const displayTranslation = useDisplayText(translation?.text ?? "", streamingProvider);
  const showFirstFromEmpty = subtitles.history.length === 0 && !subtitles.displayPairFinal;
  const sourceText = useStableText(displaySource, realtimePreview || source === undefined || source.isFinal || source.isStable ? 0 : streamingProvider ? 100 : 180,
    streamingProvider ? 250 : 750,
    `${streamIdentity}:${subtitleStreamKey(settings.subtitleDisplayMode, "source", source?.utteranceId, latestCommittedAt)}`, showFirstFromEmpty);
  // Continuous output transcription is already translated. Keep a short
  // coalescing window with a non-resetting maximum, independent of source
  // activity and the backend's durable confirmation heuristic.
  const translationText = useStableText(displayTranslation, realtimePreview || translation === undefined || translation.isFinal || translation.isStable ? 0 : streamingProvider ? 100 : 400,
    streamingProvider ? 250 : 1_500,
    `${streamIdentity}:${subtitleStreamKey(settings.subtitleDisplayMode, "translation", translation?.utteranceId, latestCommittedAt)}`, showFirstFromEmpty);
  const isStreaming = running && ((source !== undefined && !source.isFinal && !source.isStable) ||
    (translation !== undefined && !translation.isFinal && !translation.isStable));
  return useMemo(() => ({ source: sourceText || null, translation: translationText || null,
    utteranceId: source?.utteranceId ?? translation?.utteranceId, isStreaming }),
  [sourceText, translationText, source?.utteranceId, translation?.utteranceId, isStreaming]);
}
