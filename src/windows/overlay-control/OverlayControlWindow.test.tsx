// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { OverlayControlMode } from "../../lib/ipc";
import { OverlayControlWindow } from "./OverlayControlWindow";
import { useStore } from "../../lib/store";

const native = vi.hoisted(() => ({
  onMode: undefined as ((mode: OverlayControlMode) => void) | undefined,
  reportWidth: vi.fn(async () => {}),
  moveOverlay: vi.fn(async () => {}),
  togglePanel: vi.fn(async () => {}),
}));

vi.mock("../../lib/ipc", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/ipc")>(),
  isTauri: true,
  overlayControlGetState: async () => "hidden",
  overlayMoveStart: native.moveOverlay,
  overlayPopoverToggle: native.togglePanel,
  overlayControlSetIslandWidth: native.reportWidth,
  listenOverlayControlMode: async (callback: (mode: OverlayControlMode) => void) => {
    native.onMode = callback;
    return () => { native.onMode = undefined; };
  },
}));

// Mounting the actual panel starts its independent capture-status reads.
// The hidden measurement capsule must never mount that surface.
vi.mock("./OverlayControlPanel", () => ({
  OverlayControlPanel: () => <section data-testid="panel" />,
}));

it("keeps the collapsed capsule measured across hidden/panel modes without exposing it or mounting a hidden panel", async () => {
  const previousSession = useStore.getState().session;
  useStore.setState({ session: { ...previousSession, isActive: true, isPaused: false, status: { kind: "listening" } } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const callbacks: (() => void)[] = [];
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { callbacks.push(callback); }
    observe() {}
    disconnect = disconnect;
  });
  let width = 130.2;
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) { return { width: this.hasAttribute("data-classroom-button") ? 96 : width } as DOMRect; });
  const titleWidth = vi.spyOn(Element.prototype, "scrollWidth", "get")
    .mockImplementation(function (this: Element) { return this.getAttribute("data-testid") === "overlay-product-title" ? 269 : 0; });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<OverlayControlWindow />));
    const capsule = host.querySelector("button")!;
    const measurement = capsule.closest(".overlay-control-island-measure")!;
    const indicator = capsule.querySelector<HTMLElement>(".sound-light")!;
    const originalTrack = indicator.querySelector(".sound-light__wave");
    expect(indicator.dataset.clock).toBe("paused");
    expect(native.reportWidth).toHaveBeenCalledExactlyOnceWith(512);
    expect(capsule.parentElement?.className).toBe("overlay-control-brand-row");
    expect(measurement.getAttribute("aria-hidden")).toBe("true");
    expect(host.querySelector('[data-testid="panel"]')).toBeNull();

    await act(async () => native.onMode?.("panel"));
    expect(host.querySelector('[data-testid="panel"]')).not.toBeNull();
    expect(measurement.getAttribute("aria-hidden")).toBe("true");
    expect(indicator.dataset.clock).toBe("paused");
    width = 156.1;
    callbacks[0]();
    expect(native.reportWidth).toHaveBeenLastCalledWith(538);

    await act(async () => native.onMode?.("island"));
    expect(host.querySelector("button")).toBe(capsule);
    expect(measurement.getAttribute("aria-hidden")).toBeNull();
    expect(indicator.dataset.clock).toBe("running");
    expect(indicator.querySelector(".sound-light__wave")).toBe(originalTrack);
    expect(host.querySelector('[data-testid="panel"]')).toBeNull();
    expect(callbacks).toHaveLength(1);
    expect(native.reportWidth).toHaveBeenCalledTimes(2);
    await act(async () => capsule.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true, button: 0, screenX: 100, screenY: 100,
    })));
    expect(native.moveOverlay).not.toHaveBeenCalled();
    await act(async () => capsule.click());
    expect(native.togglePanel).toHaveBeenCalledOnce();
    await act(async () => capsule.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, button: 2,
    })));
    expect(native.togglePanel).toHaveBeenCalledOnce();
    expect(native.moveOverlay).not.toHaveBeenCalled();

    await act(async () => native.onMode?.("hidden"));
    expect(measurement.getAttribute("aria-hidden")).toBe("true");
    expect(indicator.dataset.clock).toBe("paused");
    expect(host.querySelector('[data-testid="panel"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    useStore.setState({ session: previousSession });
    host.remove();
    bounds.mockRestore();
    titleWidth.mockRestore();
    native.reportWidth.mockClear();
    native.moveOverlay.mockClear();
    native.togglePanel.mockClear();
    vi.unstubAllGlobals();
  }
  expect(disconnect).toHaveBeenCalledOnce();
});
