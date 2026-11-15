// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { setStoredUiLanguage } from "../../lib/i18n";
import { useStore } from "../../lib/store";
import { LanguageStatusCapsule } from "./LanguageStatusCapsule";
import { audioInputLabel } from "../../lib/audioInput";
import { recordingStatusLabel } from "../../lib/recordingStatus";

it("keeps the summary action and software name beside the language button without changing its toggle", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host), toggle = vi.fn();
  try {
    await act(async () => root.render(<LanguageStatusCapsule
      phase="listening" status={{ source: "自动", separator: "→", target: "中文" }}
      settings={useStore.getState().settings} isPaused={false} isWaitingForFinalTranslation={false}
      expanded={false} showBrand onToggle={toggle} />));
    const button = host.querySelector<HTMLButtonElement>("button")!;
    expect(button.nextElementSibling?.textContent).toContain("课堂总结");
    expect(button.nextElementSibling?.nextElementSibling?.getAttribute("data-testid")).toBe("overlay-product-title");
    expect(button.nextElementSibling?.nextElementSibling?.textContent).toBe("Teacher Cui同声传译助手");
    expect(button.textContent).not.toContain("Teacher Cui");
    await act(async () => button.click());
    expect(toggle).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it("keeps the original whole-island click action without a drag threshold", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host), toggle = vi.fn();
  try {
    await act(async () => root.render(<LanguageStatusCapsule
      phase="listening" status={{ source: "自动", separator: "→", target: "中文" }}
      settings={useStore.getState().settings} isPaused={false} isWaitingForFinalTranslation={false}
      expanded={false} onToggle={toggle} />));
    const button = host.querySelector<HTMLButtonElement>("button")!;
    await act(async () => button.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, button: 0, screenX: 100, screenY: 100,
    })));
    await act(async () => button.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true, button: 0, screenX: 120, screenY: 100,
    })));
    await act(async () => button.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true, button: 0, screenX: 120, screenY: 100,
    })));
    await act(async () => button.click());
    expect(toggle).toHaveBeenCalledOnce();

    await act(async () => button.click());
    expect(toggle).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it("keeps the triangle clickable without starting native drag", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host), toggle = vi.fn();
  try {
    await act(async () => root.render(<LanguageStatusCapsule
      phase="listening" status={{ source: "自动", separator: "→", target: "中文" }}
      settings={useStore.getState().settings} isPaused={false} isWaitingForFinalTranslation={false}
      expanded={false} onToggle={toggle} />));
    const triangle = host.querySelector('[data-testid="overlay-control-chevron"] svg')!;
    await act(async () => {
      triangle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      triangle.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
      triangle.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    });
    expect(toggle).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it("does not open the control panel on right-click", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host), toggle = vi.fn();
  try {
    await act(async () => root.render(<LanguageStatusCapsule
      phase="listening" status={{ source: "自动", separator: "→", target: "中文" }}
      settings={useStore.getState().settings} isPaused={false} isWaitingForFinalTranslation={false}
      expanded={false} onToggle={toggle} />));
    const button = host.querySelector<HTMLButtonElement>("button")!;
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    await act(async () => button.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(toggle).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it("keeps actual recording feedback in the existing control and replaces duplicate paused copy", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  setStoredUiLanguage("zh");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const props = {
    phase: "listening" as const, status: { source: "日语", separator: "→", target: "中文" },
    settings: { ...useStore.getState().settings, recordSessionAudio: true },
    isPaused: false, isWaitingForFinalTranslation: false, expanded: false, onToggle: () => {},
  };
  try {
    await act(async () => root.render(<LanguageStatusCapsule {...props} />));
    expect(host.querySelector("[data-recording-status]")).toBeNull();
    for (const audioRecording of ["starting", "recording", "paused", "limited", "error", "off"] as const) {
      await act(async () => root.render(<LanguageStatusCapsule {...props}
        audioRecording={audioRecording} isPaused={audioRecording === "paused"} />));
      expect(host.querySelectorAll("button")).toHaveLength(1);
      const label = recordingStatusLabel(audioRecording, "zh");
      if (!label) {
        expect(host.querySelector("[data-recording-status]")).toBeNull();
        continue;
      }
      expect(host.querySelector("button")!.getAttribute("aria-label")).toContain(label);
      expect(host.querySelector("button")!.title).toContain(label);
      expect(host.querySelector("[data-recording-status]")?.getAttribute("data-recording-status")).toBe(audioRecording);
      if (audioRecording === "paused") {
        expect(host.querySelector(".overlay-control-island__phase")).toBeNull();
        expect(host.textContent).toContain("录音暂停");
      }
    }
  } finally {
    await act(async () => root.unmount());
    host.remove(); setStoredUiLanguage("system"); vi.unstubAllGlobals();
  }
});

it.each([
  { label: "explicit off", reduced: false, pulseAnimation: false },
  { label: "inherited reduced motion", reduced: true, pulseAnimation: null },
  { label: "explicit on with reduced motion", reduced: true, pulseAnimation: true },
])("keeps the readable compact indicator in sync with all styles and $label", async ({ reduced, pulseAnimation }) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: reduced, addEventListener() {}, removeEventListener() {} }));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    for (const pulseStyle of ["syllable", "ribbon", "syllable"] as const) {
      for (const expanded of [false, true]) {
        await act(async () => root.render(<LanguageStatusCapsule
          phase="listening"
          status={{ source: "Japanese", separator: "→", target: "Chinese" }}
          settings={{ ...useStore.getState().settings, pulseStyle, pulseAnimation }}
          isPaused={false}
          isWaitingForFinalTranslation={false}
          expanded={expanded}
          onToggle={() => {}}
        />));
        const indicator = host.querySelector<HTMLElement>("[data-pulse-style]")!;
        expect(indicator.dataset.pulseStyle).toBe(pulseStyle);
        expect(indicator.dataset.clock).toBe((pulseAnimation ?? !reduced) ? "running" : "paused");
        expect(indicator.style.width).toBe("24px");
      }
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["zh", "en", "ja"] as const)("identifies selected inputs and prioritizes lifecycle feedback in %s", async language => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  setStoredUiLanguage(language);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    for (const audioInput of ["system", "microphone", "both"] as const) {
      const props = {
        phase: "listening" as const, status: { source: "Auto", separator: "→", target: "Chinese" },
        settings: { ...useStore.getState().settings, audioInput },
        isPaused: false, isWaitingForFinalTranslation: false, expanded: false, onToggle: () => {},
      };
      await act(async () => root.render(<LanguageStatusCapsule {...props} />));
      const sources = host.querySelector('[role="img"]')!;
      if (audioInput === "system") expect(sources).toBeNull();
      else {
        expect(sources.getAttribute("aria-label")).toBe(audioInputLabel(audioInput));
        expect(sources.querySelectorAll("svg")).toHaveLength(1);
      }
      expect(host.querySelector("button")!.title).toContain(audioInputLabel(audioInput));
      expect(host.querySelector("button")!.getAttribute("aria-label")).toContain(audioInputLabel(audioInput));

      await act(async () => root.render(<LanguageStatusCapsule {...props} phase="connecting" isPaused isWaitingForFinalTranslation />));
      const connecting = host.querySelector('.overlay-control-island__phase')!.textContent;
      expect(connecting).toBe({ en: "Connecting", zh: "连接中", ja: "接続中" }[language]);
      await act(async () => root.render(<LanguageStatusCapsule {...props} phase="connecting" isStopping />));
      expect(host.querySelector('.overlay-control-island__phase')!.textContent)
        .toBe({ en: "Stopping", zh: "停止中", ja: "終了中" }[language]);
      await act(async () => root.render(<LanguageStatusCapsule {...props} isPaused />));
      expect(host.querySelector('.overlay-control-island__phase')!.textContent)
        .toBe({ en: "Paused", zh: "暂停", ja: "一時停止" }[language]);
    }
  } finally {
    await act(async () => root.unmount());
    host.remove(); setStoredUiLanguage("system"); vi.unstubAllGlobals();
  }
});

it.each(["Windows NT 10.0", "Macintosh", "Linux x86_64"])("measures collapsed content and preserves platform-specific DPI behavior on %s", async platform => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("devicePixelRatio", 1);
  const userAgent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(platform);
  const windowsDpiReports = platform.startsWith("Windows") ? 1 : 0;
  const callbacks: (() => void)[] = [];
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { callbacks.push(callback); }
    observe() {}
    disconnect = disconnect;
  });
  let width = 148.2;
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(() => ({ width } as DOMRect));
  const onWidthChange = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const props = {
    phase: "listening" as const,
    status: { source: "Automatic", separator: "→", target: "Chinese" },
    settings: { ...useStore.getState().settings, sourceLanguage: "auto" as const, targetLanguage: "zh" as const },
    isPaused: false,
    isWaitingForFinalTranslation: false,
    expanded: false,
    onToggle: () => {},
    onWidthChange,
  };
  try {
    setStoredUiLanguage("zh");
    await act(async () => root.render(<LanguageStatusCapsule {...props} />));
    expect(onWidthChange).toHaveBeenCalledExactlyOnceWith(149);
    expect(callbacks).toHaveLength(1);
    width = 148.8;
    callbacks[0]();
    expect(onWidthChange).toHaveBeenCalledOnce();

    vi.stubGlobal("devicePixelRatio", 1.5);
    window.dispatchEvent(new Event("resize"));
    callbacks[0]();
    expect(onWidthChange).toHaveBeenCalledTimes(1 + windowsDpiReports);

    setStoredUiLanguage("ja");
    width = 198.4;
    await act(async () => root.render(<LanguageStatusCapsule {...props} phase="error" />));
    expect(host.textContent).toContain("エラー");
    callbacks[0]();
    expect(onWidthChange).toHaveBeenLastCalledWith(199);

    setStoredUiLanguage("en");
    width = 245.1;
    await act(async () => root.render(<LanguageStatusCapsule {...props} isPaused />));
    expect(host.textContent).toContain("Paused");
    callbacks[0]();
    expect(onWidthChange).toHaveBeenLastCalledWith(246);

    width = 280;
    await act(async () => root.render(<LanguageStatusCapsule {...props} expanded />));
    expect(disconnect).toHaveBeenCalledOnce();
    expect(callbacks).toHaveLength(1);
    expect(onWidthChange).toHaveBeenCalledTimes(3 + windowsDpiReports);
    callbacks[0]();
    window.dispatchEvent(new Event("resize"));
    expect(onWidthChange).toHaveBeenCalledTimes(3 + windowsDpiReports);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    bounds.mockRestore();
    userAgent.mockRestore();
    setStoredUiLanguage("system");
    vi.unstubAllGlobals();
  }
});

it.each(["zh", "en", "ja"] as const)("keeps %s visible and accessible capsule labels free of translation mode names", async (language) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  setStoredUiLanguage(language);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    for (const translationMode of ["lowLatency", "highQuality", "turbo"] as const) {
      for (const expanded of [false, true]) {
        await act(async () => root.render(<LanguageStatusCapsule
          phase="listening"
          status={{ source: "Japanese", separator: "→", target: "Chinese" }}
          settings={{ ...useStore.getState().settings, translationMode }}
          isPaused={false}
          isWaitingForFinalTranslation={false}
          expanded={expanded}
          onToggle={() => {}}
        />));
        const button = host.querySelector("button")!;
        const allLabels = `${button.textContent} ${button.title} ${button.getAttribute("aria-label")}`;
        expect(allLabels).not.toMatch(/Turbo|极速|最速|低延迟|低遅延|高质量|高品質|Live|Quality/i);
        expect(host.querySelector(".overlay-control-island__divider, .overlay-control-island__mode")).toBeNull();
        expect(button.querySelector("svg")).not.toBeNull();
      }
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    setStoredUiLanguage("system");
    vi.unstubAllGlobals();
  }
});
