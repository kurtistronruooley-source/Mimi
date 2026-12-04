// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CaptionSpeaker } from "./CaptionSpeaker";
import { Timeline } from "./Timeline";
import { speechPlay, speechPlayText, speechStop, useSpeechState } from "../../lib/speech";
import { DetachedSpeechContext } from "./speechLayerContext";
import { listen } from "@tauri-apps/api/event";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));

vi.mock("../../lib/speech", async importOriginal => ({
  ...await importOriginal<typeof import("../../lib/speech")>(),
  observeSpeech: vi.fn(),
  speechPlay: vi.fn().mockResolvedValue(undefined),
  speechPlayText: vi.fn().mockResolvedValue(undefined),
  speechStop: vi.fn().mockResolvedValue(undefined),
}));
const originalScrollTo = HTMLElement.prototype.scrollTo;
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  HTMLElement.prototype.scrollTo = vi.fn();
  useSpeechState.setState({ reference: null, phase: "idle", error: null });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); HTMLElement.prototype.scrollTo = originalScrollTo; vi.clearAllMocks(); vi.unstubAllGlobals();
});
it("sends only source-scoped references, toggles stop and can replace the other source", async () => {
  const parentClick = vi.fn();
  await act(async () => root.render(<div onClick={parentClick}><CaptionSpeaker reference="system:1"/><CaptionSpeaker reference="microphone:1"/></div>));
  const buttons = host.querySelectorAll<HTMLButtonElement>("button");
  expect(buttons[0].querySelector(".caption-speaker-icon--idle")).not.toBeNull();
  expect(buttons[0].querySelector(".caption-speaker-stop")).toBeNull();
  await act(async () => buttons[0].click());
  expect(speechPlay).toHaveBeenLastCalledWith("system:1"); expect(parentClick).not.toHaveBeenCalled();
  await act(async () => useSpeechState.setState({ reference: "system:1", phase: "loading" }));
  expect(buttons[0].getAttribute("aria-label")).toBe("正在合成语音");
  expect(buttons[0].getAttribute("aria-busy")).toBe("true");
  expect(buttons[0].querySelector(".caption-speaker-spinner")).not.toBeNull();
  expect(buttons[0].querySelector(".caption-speaker-icon--idle")).toBeNull();
  await act(async () => useSpeechState.setState({ reference: "system:1", phase: "playing" }));
  expect(buttons[0].getAttribute("aria-label")).toBe("正在播放");
  expect(buttons[0].querySelector(".caption-speaker-wave")).not.toBeNull();
  expect(buttons[0].querySelector(".caption-speaker-stop")).not.toBeNull();
  expect(buttons[0].querySelector(".caption-speaker-icon--playing")).not.toBeNull();
  expect(buttons[0].querySelector(".caption-speaker-icon--idle")).toBeNull();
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

it("supports selection popup and distinct idle/loading/playing indicators in normal mode even when selectionSpeechMode is off", async () => {
  vi.useFakeTimers();
  try {
    await act(async () => root.render(
      <Timeline
        blocks={[{ id: "history-1", createdAt: 1, presentation: "latestCommitted", source: "Hello world", translation: "你好世界" }]}
        fontSize={18}
        alignment="left"
        color="white"
        displayMode="bilingual"
        blendsWithBackground={false}
        selectionSpeechMode={false}
      />,
    ));
    const selectable = host.querySelector<HTMLElement>('[data-caption-selectable="true"]');
    expect(selectable).not.toBeNull();
    const textNode = selectable!.querySelector("span")?.firstChild ?? selectable!.firstChild!;
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(textNode);
    selection.removeAllRanges();
    selection.addRange(range);

    await act(async () => {
      selectable!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, clientX: 10, clientY: 10 }));
      vi.runAllTimers();
    });
    expect(speechPlayText).not.toHaveBeenCalled();
    const popup = host.querySelector<HTMLButtonElement>(".selection-speech-button");
    expect(popup).not.toBeNull();
    expect(popup!.getAttribute("aria-label")).toBe("朗读选中内容");
    expect(popup!.querySelector(".caption-speaker-icon--idle")).not.toBeNull();

    await act(async () => popup!.click());
    expect(speechPlayText).toHaveBeenCalledWith("Hello world");

    await act(async () => useSpeechState.setState({ reference: "selection:1", phase: "loading" }));
    expect(popup!.getAttribute("aria-label")).toBe("正在合成语音");
    expect(popup!.querySelector(".caption-speaker-spinner")).not.toBeNull();
    expect(popup!.querySelector(".caption-speaker-icon--idle")).toBeNull();

    await act(async () => useSpeechState.setState({ reference: "selection:1", phase: "playing" }));
    expect(popup!.getAttribute("aria-label")).toBe("正在播放");
    expect(popup!.querySelector(".caption-speaker-icon--playing")).not.toBeNull();
    expect(popup!.querySelector(".caption-speaker-stop")).not.toBeNull();
    expect(popup!.querySelector(".caption-speaker-wave")).not.toBeNull();

    await act(async () => popup!.click());
    expect(speechStop).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
