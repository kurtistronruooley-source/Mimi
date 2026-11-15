// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CaptionSpeaker } from "./CaptionSpeaker";
import { speechPlay, useSpeechState } from "../../lib/speech";
import { DetachedSpeechContext } from "./speechLayerContext";
import { listen } from "@tauri-apps/api/event";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));

vi.mock("../../lib/speech", async importOriginal => ({
  ...await importOriginal<typeof import("../../lib/speech")>(),
  observeSpeech: vi.fn(), speechPlay: vi.fn().mockResolvedValue(undefined),
}));
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useSpeechState.setState({ reference: null, phase: "idle", error: null });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); vi.clearAllMocks(); vi.unstubAllGlobals();
});
it("sends only source-scoped references, toggles stop and can replace the other source", async () => {
  const parentClick = vi.fn();
  await act(async () => root.render(<div onClick={parentClick}><CaptionSpeaker reference="system:1"/><CaptionSpeaker reference="microphone:1"/></div>));
  const buttons = host.querySelectorAll<HTMLButtonElement>("button");
  await act(async () => buttons[0].click());
  expect(speechPlay).toHaveBeenLastCalledWith("system:1"); expect(parentClick).not.toHaveBeenCalled();
  await act(async () => useSpeechState.setState({ reference: "system:1", phase: "loading" }));
  expect(buttons[0].getAttribute("aria-label")).toBe("正在合成语音");
  expect(buttons[0].getAttribute("aria-busy")).toBe("true");
  expect(buttons[0].querySelector(".caption-speaker-spinner")).not.toBeNull();
  await act(async () => useSpeechState.setState({ reference: "system:1", phase: "playing" }));
  expect(buttons[0].getAttribute("aria-label")).toBe("正在播放");
  expect(buttons[0].querySelector(".caption-speaker-wave")).not.toBeNull();
  expect(buttons[1].getAttribute("aria-pressed")).toBe("false");
  await act(async () => buttons[0].click());
  expect(speechPlay).toHaveBeenLastCalledWith("system:1");
  await act(async () => useSpeechState.setState({ reference: null, phase: "idle", error: null }));
  await act(async () => buttons[1].click());
  expect(speechPlay).toHaveBeenLastCalledWith("microphone:1");
});
it("shows sanitized errors beside the action and dismisses them", async () => {
  vi.mocked(speechPlay).mockRejectedValueOnce("private provider detail");
  await act(async () => root.render(<CaptionSpeaker reference="microphone:2"/>));
  await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("朗读失败");
  expect(host.textContent).not.toContain("private provider detail");
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="关闭朗读提示"]')!.click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("reserves one icon slot without a second clickable button in the main immersive window", async () => {
  await act(async () => root.render(<DetachedSpeechContext.Provider value><CaptionSpeaker reference="system:42" /></DetachedSpeechContext.Provider>));
  expect(host.querySelector("button")).toBeNull();
  expect(host.querySelector('[data-speech-reference="system:42"]')).not.toBeNull();
  const callback = vi.mocked(listen).mock.calls.find(([name]) => name === "speech-layer-error")![1];
  await act(async () => callback({ payload: "system:42" } as never));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("朗读失败");
  expect(host.querySelector('[role="alert"]')?.querySelector("button")).toBeNull();
});

it("companion uses the same playback reference without a region-expanding error popup", async () => {
  const failure = vi.fn();
  vi.mocked(speechPlay).mockRejectedValueOnce("private error");
  await act(async () => root.render(<CaptionSpeaker reference="system:42" detachedButton onFailure={failure} />));
  await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
  expect(speechPlay).toHaveBeenLastCalledWith("system:42");
  expect(failure).toHaveBeenCalledOnce();
  expect(host.querySelector('[role="alert"]')).toBeNull();
});
