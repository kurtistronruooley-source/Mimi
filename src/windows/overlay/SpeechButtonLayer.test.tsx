// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { SpeechButtonLayer } from "./SpeechButtonLayer";
import { speechPlay } from "../../lib/speech";

const listeners = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn((name: string, callback: (event: { payload: unknown }) => void) => {
  listeners.set(name, callback); return Promise.resolve(() => listeners.delete(name));
}) }));
vi.mock("../../lib/speech", async importOriginal => ({
  ...await importOriginal<typeof import("../../lib/speech")>(),
  observeSpeech: vi.fn(), speechPlay: vi.fn().mockResolvedValue(undefined),
}));
let host: HTMLDivElement, root: Root;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("devicePixelRatio", 1.25);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(<SpeechButtonLayer />));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.clearAllMocks(); vi.unstubAllGlobals(); listeners.clear(); });
it("acknowledges rendered button geometry, shares playback, and clears without residual targets", async () => {
  const layout = { generation: 3, sequence: 8, viewportWidth: 640, viewportHeight: 480, pixelRatio: 1.25,
    buttons: [{ reference: "system:4", x: 20, y: 40, width: 28, height: 28 }, { reference: "microphone:5", x: 20, y: 240, width: 28, height: 28 }] };
  await act(async () => listeners.get("speech-layer-layout")!({ payload: layout }));
  expect(host.querySelectorAll("button")).toHaveLength(2);
  expect(invoke).toHaveBeenCalledWith("speech_layer_commit", { generation: 3, sequence: 8 });
  await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
  expect(speechPlay).toHaveBeenCalledWith("system:4");
  await act(async () => listeners.get("speech-layer-layout")!({ payload: null }));
  expect(host.querySelectorAll("button")).toHaveLength(0);
  expect(invoke).not.toHaveBeenCalledWith("settings_get");
});
it("forwards only a reference for asynchronous playback failures", async () => {
  await act(async () => listeners.get("speech-state")!({ payload: { phase: "error", reference: "microphone:5", error: "speech_network_failed" } }));
  expect(invoke).toHaveBeenCalledWith("speech_layer_error", { reference: "microphone:5" });
  expect(host.querySelector('[role="alert"]')).toBeNull();
});
