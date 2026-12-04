import { useContext, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { DetachedSpeechContext } from "./speechLayerContext";
import { observeSpeech, speechError, speechPlay, useSpeechState } from "../../lib/speech";
import "./caption-speech.css";

export function SpeechStatusIcon({ phase }: { phase: "idle" | "loading" | "playing" }) {
  if (phase === "loading") {
    return <span className="caption-speaker-spinner" aria-hidden="true" />;
  }
  if (phase === "playing") {
    return (
      <svg className="caption-speaker-icon caption-speaker-icon--playing" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect className="caption-speaker-stop" x="3.5" y="7.5" width="7" height="9" rx="1.5" fill="currentColor" stroke="none" />
        <path className="caption-speaker-wave" d="M14 8v8M17.5 5.5v13M21 9.5v5" />
      </svg>
    );
  }
  return (
    <svg className="caption-speaker-icon caption-speaker-icon--idle" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11 5 6 9H3v6h3l5 4V5Z" />
      <path d="M15.5 8.5a5 5 0 0 1 0 7" />
    </svg>
  );
}

export function CaptionSpeaker({ reference, detachedButton = false, onFailure }: { reference: string; detachedButton?: boolean; onFailure?: () => void }) {
  const placeholder = useContext(DetachedSpeechContext);
  const state = useSpeechState(), [error, setError] = useState("");
  const sameReference = state.reference === reference;
  const synthesizing = sameReference && state.phase === "loading";
  const playing = sameReference && state.phase === "playing";
  const active = synthesizing || playing;
  const failure = error || (state.reference === reference && state.error ? speechError(state.error) : "");
  useEffect(() => { observeSpeech(); }, []);
  useEffect(() => {
    if (!placeholder) return;
    let disposed = false;
    let remove: (() => void) | undefined;
    void listen<string>("speech-layer-error", event => {
      if (!disposed && event.payload === reference) setError(speechError(null));
    }).then(unlisten => { if (disposed) unlisten(); else remove = unlisten; }).catch(() => {});
    return () => { disposed = true; remove?.(); };
  }, [placeholder, reference]);
  useEffect(() => { if (!error) return; const timer = setTimeout(() => setError(""), 8000); return () => clearTimeout(timer); }, [error]);
  const label = synthesizing ? "正在合成语音" : playing ? "正在播放" : "朗读这段译文";
  const title = synthesizing ? "正在合成语音（点击停止）" : playing ? "正在播放（点击停止）" : "朗读译文";
  if (placeholder) return <span className="caption-speaker-wrap" style={{ pointerEvents: "none" }}>
    <span data-speech-reference={reference} aria-hidden="true" style={{ display: "inline-block", width: 28, height: 28 }} />
    {error && <span className="caption-speech-error" role="alert" style={{ pointerEvents: "none" }}>{error}</span>}
  </span>;
  return <span className="caption-speaker-wrap" data-overlay-interactive style={detachedButton ? { marginLeft: 0 } : undefined}>
    <button type="button" className={`caption-speaker${synthesizing ? " caption-speaker--loading" : playing ? " caption-speaker--playing" : ""}`} aria-label={label} title={title} aria-pressed={active} aria-busy={synthesizing || undefined}
      onPointerDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); setError(""); void speechPlay(reference).catch(err => { if (onFailure) onFailure(); else setError(speechError(err)); }); }}>
      <SpeechStatusIcon phase={synthesizing ? "loading" : playing ? "playing" : "idle"} />
    </button>{failure && !detachedButton && <span className="caption-speech-error" role="alert" onClick={e => e.stopPropagation()}>{failure}<button type="button" aria-label="关闭朗读提示" onClick={() => { setError(""); useSpeechState.setState({ error: null }); }}>×</button></span>}
  </span>;
}
