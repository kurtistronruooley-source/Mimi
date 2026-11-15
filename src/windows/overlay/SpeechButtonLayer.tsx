import { useEffect, useLayoutEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { CaptionSpeaker } from "./CaptionSpeaker";
import type { SpeechLayerLayout } from "./speechLayer";
import type { SpeechState } from "../../lib/speech";

/** No store hydration, subtitle text, account snapshots or credentials here. */
export function SpeechButtonLayer() {
  const [layout, setLayout] = useState<SpeechLayerLayout | null>(null);
  const [ratio, setRatio] = useState(devicePixelRatio);
  useEffect(() => {
    let disposed = false, revision = 0;
    let remove: (() => void) | undefined;
    let removeErrors: (() => void) | undefined;
    void listen<SpeechState>("speech-state", event => {
      if (!disposed && event.payload.phase === "error" && event.payload.reference) {
        void invoke("speech_layer_error", { reference: event.payload.reference }).catch(() => {});
      }
    }).then(unlisten => { if (disposed) unlisten(); else removeErrors = unlisten; }).catch(() => {});
    void listen<SpeechLayerLayout | null>("speech-layer-layout", event => {
      revision++;
      if (!disposed) setLayout(event.payload);
    }).then(unlisten => {
      if (disposed) { unlisten(); return; }
      remove = unlisten;
      const at = revision;
      return invoke<SpeechLayerLayout | null>("speech_layer_ready").then(value => {
        if (!disposed && revision === at) setLayout(value);
      });
    }).catch(() => { if (!disposed) setLayout(null); });
    const resize = () => setRatio(devicePixelRatio);
    window.addEventListener("resize", resize);
    return () => { disposed = true; remove?.(); removeErrors?.(); window.removeEventListener("resize", resize); };
  }, []);
  useLayoutEffect(() => {
    if (layout) void invoke("speech_layer_commit", { generation: layout.generation, sequence: layout.sequence }).catch(() => setLayout(current => current === layout ? null : current));
  }, [layout, ratio]);
  const scale = (layout?.pixelRatio ?? ratio) / ratio;
  return <div aria-label="字幕朗读按钮层" style={{ position: "fixed", inset: 0, pointerEvents: "none" }}>
    {layout?.buttons.map((button, index) => <div key={`${button.reference}:${index}`} style={{ position: "absolute", left: button.x * scale, top: button.y * scale,
      width: button.width, height: button.height, transform: `scale(${scale})`, transformOrigin: "0 0", pointerEvents: "auto" }}>
      <CaptionSpeaker reference={button.reference} detachedButton onFailure={() => {
        void invoke("speech_layer_error", { reference: button.reference }).catch(() => {});
      }} />
    </div>)}
  </div>;
}
