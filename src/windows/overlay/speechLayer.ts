import { useEffect, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface SpeechButtonRect {
  reference: string; x: number; y: number; width: number; height: number;
}
export interface SpeechLayerLayout {
  generation: number; sequence: number; viewportWidth: number; viewportHeight: number;
  pixelRatio: number; buttons: SpeechButtonRect[];
}
interface Mode { enabled: boolean; generation: number }

export function visibleSpeechButtons(root: HTMLElement, width: number, height: number): SpeechButtonRect[] {
  const result: SpeechButtonRect[] = [];
  for (const element of root.querySelectorAll<HTMLElement>("[data-speech-reference]")) {
    if (result.length === 64) break;
    const r = element.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.left < 0 || r.top < 0 || r.right > width || r.bottom > height) continue;
    let visible = true;
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") { visible = false; break; }
      const clip = ancestor.getBoundingClientRect();
      if ((/(hidden|clip|scroll|auto)/.test(style.overflowX) && (r.left < clip.left || r.right > clip.right)) ||
          (/(hidden|clip|scroll|auto)/.test(style.overflowY) && (r.top < clip.top || r.bottom > clip.bottom))) { visible = false; break; }
    }
    if (visible) result.push({ reference: element.dataset.speechReference!, x: r.left, y: r.top, width: r.width, height: r.height });
  }
  return result;
}

/** One bounded in-flight IPC; generations fence delayed reports and remounts. */
export function useSpeechLayerPublisher(root: RefObject<HTMLElement | null>, enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    let disposed = false, frame = 0, busy = false, sequence = 0, lastSent = "", lastAt = 0;
    let mode: Mode = { enabled: false, generation: 0 };
    let unlisten: (() => void) | undefined;
    const applyMode = (next: Mode) => {
      if (disposed || next.generation < mode.generation) return;
      mode = next; sequence = 0; lastSent = ""; lastAt = 0;
    };
    const tick = (now: number) => {
      frame = requestAnimationFrame(tick);
      if (disposed || busy || !mode.enabled || !root.current || document.hidden) return;
      const geometry = { viewportWidth: innerWidth, viewportHeight: innerHeight, pixelRatio: devicePixelRatio,
        buttons: visibleSpeechButtons(root.current, innerWidth, innerHeight) };
      const signature = JSON.stringify(geometry);
      if (signature === lastSent && now - lastAt < 450) return;
      busy = true; lastSent = signature; lastAt = now;
      void invoke("speech_layer_report", { layout: { ...geometry, generation: mode.generation, sequence: ++sequence } })
        .catch(() => { lastSent = ""; })
        .finally(() => { busy = false; });
    };
    void listen<Mode>("speech-layer-mode", event => applyMode(event.payload)).then(remove => {
      if (disposed) { remove(); return; }
      unlisten = remove;
      return invoke<Mode>("speech_layer_begin").then(applyMode);
    }).catch(() => { /* Native layer remains hidden on failure. */ });
    frame = requestAnimationFrame(tick);
    return () => {
      disposed = true; cancelAnimationFrame(frame); unlisten?.();
      void invoke("speech_layer_begin").catch(() => {});
    };
  }, [root, enabled]);
}
