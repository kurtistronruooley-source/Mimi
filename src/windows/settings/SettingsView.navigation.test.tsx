// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18N, setStoredUiLanguage } from "../../lib/i18n";
import { useStore } from "../../lib/store";
import type { SettingsNavigationTarget } from "../../lib/ipc";
import type { SettingsSnapshot } from "../../lib/types";
import { SettingsView } from "./SettingsView";
import { AuthorizationContext, signedOut } from "../../lib/authorization";

const native = vi.hoisted(() => ({ listen: vi.fn(), ready: vi.fn(), archive: vi.fn(), unlisten: vi.fn() }));
vi.mock("../../lib/ipc", async original => ({
  ...await original<typeof import("../../lib/ipc")>(), isTauri: true,
  listenSettingsNavigation: native.listen, announceSettingsNavigationReady: native.ready,
  appDesktopShortcutCommands: vi.fn().mockResolvedValue(null),
  sessionArchiveState: native.archive, sessionHistoryList: vi.fn().mockResolvedValue([]),
}));
// These unrelated pages do not participate in the native navigation contract.
vi.mock("./ServiceProfiles", () => ({ ServiceProfiles: ({ appleResourcesRequest, profileEditorRequest }: { appleResourcesRequest: number; profileEditorRequest: number }) => <div data-apple-resource-request={appleResourcesRequest} data-profile-editor-request={profileEditorRequest} /> }));
vi.mock("./SoftwareUpdate", () => ({ SoftwareUpdate: () => null }));
vi.mock("./WindowsAudioSource", () => ({ WindowsAudioSource: () => null }));
vi.mock("./SupportDiagnostics", () => ({ SupportDiagnostics: () => null }));
vi.mock("./QuickStartGuide", () => ({ QuickStartGuide: () => null }));

const initial = useStore.getState();
let host: HTMLDivElement, root: Root;
let navigate!: (target: SettingsNavigationTarget) => void;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  Element.prototype.scrollTo = vi.fn();
  setStoredUiLanguage("en"); window.history.replaceState(null, "", "#subtitle-settings");
  native.listen.mockReset().mockImplementation((handler: typeof navigate) => { navigate = handler; return Promise.resolve(native.unlisten); });
  native.ready.mockReset().mockResolvedValue(undefined); native.unlisten.mockReset();
  native.archive.mockReset().mockResolvedValue({ transcriptCount: 0, transcriptLimited: false, audioBytes: 0, audioLimited: false, sampleRate: null, historySaveError: true });
  useStore.setState({ ...initial, initializationStatus: "ready", hasSettingsSnapshot: true,
    settings: { ...initial.settings, profiles: initial.settings.profiles.map(profile => ({ ...profile, credentialState: "present" })) },
    session: { ...initial.session, status: { kind: "idle" }, isActive: false, isPaused: false },
  }, true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount()); host.remove(); useStore.setState(initial, true);
  setStoredUiLanguage("system"); window.history.replaceState(null, "", window.location.pathname); vi.unstubAllGlobals(); vi.useRealTimers();
});

it("routes a failed native quit to export, focuses its nav action and shows the existing safe save failure beside a reachable retry", async () => {
  const quit = vi.fn().mockRejectedValue(new Error("synthetic quit failure"));
  useStore.setState({ quit });
  await act(async () => root.render(<SettingsView />));
  expect(native.ready).toHaveBeenCalledOnce();
  await act(async () => navigate("export"));
  const exportNavigation = host.querySelector<HTMLButtonElement>("#settings-category-export")!;
  expect(exportNavigation.getAttribute("aria-current")).toBe("page");
  expect(document.activeElement).toBe(exportNavigation);
  expect(window.location.hash).toBe("#session-export");
  expect(host.querySelector("#session-export [role=alert]")?.textContent).toBe(I18N.settings.historySaveFailed);
  const retry = host.querySelector<HTMLButtonElement>(".settings-quit-button")!;
  expect(retry.disabled).toBe(false);
  await act(async () => retry.click());
  expect(quit).toHaveBeenCalledOnce();
  expect(host.querySelector('.settings-toast[role="alert"]')?.textContent).toBe(I18N.tray.quitFailed);
  expect(host.querySelector(".settings-sidebar .settings-feedback, .settings-quit-error")).toBeNull();
  expect(host.textContent).not.toContain("synthetic quit failure");
});

it("managed client removes service navigation and redirects legacy/native links to General", async () => {
  window.history.replaceState(null, "", "#service-profiles");
  await act(async () => root.render(<SettingsView managed />));
  expect(host.querySelector("#settings-category-service")).toBeNull();
  expect(host.querySelector("#service-profiles-panel")).toBeNull();
  expect(host.querySelector("#settings-category-general")?.getAttribute("aria-current")).toBe("page");
  expect(host.textContent).not.toContain("手动安装新版更新");
  expect(host.textContent).not.toContain("v1.6.14");
  for (const target of ["service", "activeProfile", "appleSpeechResources"] as const) {
    await act(async () => navigate(target));
    expect(window.location.hash).toBe("#application-settings");
    expect(host.querySelector("#service-profiles-panel")).toBeNull();
  }
});

it("shows the daily allowance on General only for the managed client", async () => {
  const auth = { ...signedOut, authenticated: true, username: "student", quota: { day: 20000, limitMs: 3600000, usedMs: 0, remainingMs: 3600000, notice: "由于模型费用昂贵，默认每日翻译时长为60分钟。", notification: "课程安排已更新", storageError: false } };
  window.history.replaceState(null, "", "#application-settings");
  await act(async () => root.render(<AuthorizationContext value={auth}><SettingsView managed /></AuthorizationContext>));
  const general = host.querySelector("#application-settings-panel")!;
  expect(general.classList.contains("is-inactive")).toBe(false);
  expect(general.querySelector(".account-quota")?.textContent).toContain("60分00秒");
  expect(general.querySelector(".account-quota")?.textContent).toContain(auth.quota.notice);
  expect(general.querySelector(".account-quota")?.textContent).toContain("课程安排已更新");
  await act(async () => host.querySelector<HTMLButtonElement>("#settings-category-subtitles")!.click());
  expect(host.querySelector("#application-settings-panel")?.classList.contains("is-inactive")).toBe(true);
  expect(host.querySelector(".settings-console__frame > .account-quota")).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>("#settings-category-general")!.click());
  expect(host.querySelector("#application-settings-panel")?.classList.contains("is-inactive")).toBe(false);
  expect(host.querySelectorAll("#application-settings-panel .account-quota")).toHaveLength(1);
});

it("preserves the existing service navigation intent", async () => {
  await act(async () => root.render(<SettingsView />));
  await act(async () => navigate("service"));
  const service = host.querySelector<HTMLButtonElement>("#settings-category-service")!;
  expect(service.getAttribute("aria-current")).toBe("page");
  expect(document.activeElement).toBe(service);
  expect(window.location.hash).toBe("#service-profiles");
});

it("opens subtitles when an existing configured profile arrives after the empty native placeholder", async () => {
  window.history.replaceState(null, "", window.location.pathname);
  useStore.setState({ initializationStatus: "loading" });
  await act(async () => root.render(<SettingsView />));
  expect(host.querySelector("#settings-category-service")?.getAttribute("aria-current")).toBe("page");
  await act(async () => useStore.setState({ initializationStatus: "ready", settings: { ...initial.settings,
    activeProfileId: "existing", profiles: [{ id: "existing", provider: "googleGeminiLive", name: "Existing service", credentialState: "present" }] } }));
  expect(host.querySelector("#settings-category-subtitles")?.getAttribute("aria-current")).toBe("page");
});

const recognitionOnlyCases = (["customDashScopeASR", "customOpenAIASR"] as const).flatMap(provider =>
  (["ready", "loading"] as const).flatMap(initializationStatus =>
    ([{ targetLanguage: "original", category: "subtitles" }, { targetLanguage: "zh", category: "service" }] as const)
      .map(selection => ({ provider, initializationStatus, ...selection }))));

it.each(recognitionOnlyCases)("opens $category for $provider → $targetLanguage after initial $initializationStatus", async ({ provider, initializationStatus, targetLanguage, category }) => {
  window.history.replaceState(null, "", window.location.pathname);
  const settings: SettingsSnapshot = { ...initial.settings, activeProfileId: "recognition-only", targetLanguage,
    profiles: [{ id: "recognition-only", provider, name: "Configured recognition", credentialState: "missing",
      speechCredentialState: "present", textCredentialState: "missing", textTranslation: "deepL" }] };
  useStore.setState({ initializationStatus, settings: initializationStatus === "ready" ? settings : initial.settings });
  await act(async () => root.render(<SettingsView />));
  if (initializationStatus === "loading") {
    await act(async () => useStore.setState({ initializationStatus: "ready", settings }));
  }
  expect(host.querySelector(`#settings-category-${category}`)?.getAttribute("aria-current")).toBe("page");
  if (targetLanguage === "original") {
    const start = host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${I18N.settings.liveSubtitles}"]`);
    expect(start).not.toBeNull();
    expect(start!.disabled).toBe(false);
    expect(host.querySelector("#settings-session-status")?.textContent).toBe(I18N.settings.sessionIdle);
  }
});

it.each(["ready", "loading"] as const)("preserves an explicit settings hash for a recognition-only profile after initial %s", async initializationStatus => {
  window.history.replaceState(null, "", "#application-settings");
  const settings: SettingsSnapshot = { ...initial.settings, activeProfileId: "recognition-only", targetLanguage: "original",
    profiles: [{ id: "recognition-only", provider: "customDashScopeASR", name: "Configured recognition", credentialState: "missing",
      speechCredentialState: "present", textCredentialState: "missing", textTranslation: "deepL" }] };
  useStore.setState({ initializationStatus, settings: initializationStatus === "ready" ? settings : initial.settings });
  await act(async () => root.render(<SettingsView />));
  if (initializationStatus === "loading") await act(async () => useStore.setState({ initializationStatus: "ready", settings }));
  expect(host.querySelector("#settings-category-general")?.getAttribute("aria-current")).toBe("page");
  expect(window.location.hash).toBe("#application-settings");
});

it("keeps a fresh install on services and preserves navigation after its first profile is added", async () => {
  window.history.replaceState(null, "", window.location.pathname);
  await act(async () => root.render(<SettingsView />));
  expect(host.querySelector("#settings-category-service")?.getAttribute("aria-current")).toBe("page");
  await act(async () => host.querySelector<HTMLButtonElement>("#settings-category-subtitles")!.click());
  expect(host.querySelector("#settings-session-status")?.textContent).toBe(I18N.settings.sessionSetupRequired);
  await act(async () => host.querySelector<HTMLButtonElement>("#settings-category-general")!.click());
  await act(async () => useStore.setState({ settings: { ...initial.settings,
    activeProfileId: "first", profiles: [{ id: "first", provider: "googleGeminiLive", name: "First service", credentialState: "present" }] } }));
  expect(host.querySelector("#settings-category-general")?.getAttribute("aria-current")).toBe("page");
});

it("routes repeated Apple resource intents to the service page without losing the specific destination", async () => {
  await act(async () => root.render(<SettingsView />));
  await act(async () => navigate("appleSpeechResources"));
  expect(host.querySelector("#settings-category-service")?.getAttribute("aria-current")).toBe("page");
  expect(host.querySelector("[data-apple-resource-request]")?.getAttribute("data-apple-resource-request")).toBe("1");
  await act(async () => navigate("export"));
  expect(host.querySelector("[data-apple-resource-request]")?.getAttribute("data-apple-resource-request")).toBe("0");
  await act(async () => navigate("appleSpeechResources"));
  expect(host.querySelector("#settings-category-service")?.getAttribute("aria-current")).toBe("page");
  expect(host.querySelector("[data-apple-resource-request]")?.getAttribute("data-apple-resource-request")).toBe("2");
});

it("routes repeated current-configuration intents to the detail request without focusing category navigation", async () => {
  await act(async () => root.render(<SettingsView />));
  await act(async () => navigate("activeProfile"));
  expect(host.querySelector("#settings-category-service")?.getAttribute("aria-current")).toBe("page");
  expect(host.querySelector("[data-profile-editor-request]")?.getAttribute("data-profile-editor-request")).toBe("1");
  await act(async () => navigate("export"));
  expect(host.querySelector("[data-profile-editor-request]")?.getAttribute("data-profile-editor-request")).toBe("0");
  await act(async () => navigate("activeProfile"));
  expect(host.querySelector("[data-profile-editor-request]")?.getAttribute("data-profile-editor-request")).toBe("2");
  expect(host.querySelector("[data-apple-resource-request]")?.getAttribute("data-apple-resource-request")).toBe("0");
});


it("resets the shared viewport after category and diagnostics navigation", async () => {
  await act(async () => root.render(<SettingsView />));
  const scroll = host.querySelector<HTMLElement>(".settings-console__scroll")!;
  scroll.scrollTop = 720;
  await act(async () => host.querySelector<HTMLButtonElement>("#settings-category-general")!.click());
  expect(scroll.scrollTop).toBe(0);
  scroll.scrollTop = 480;
  await act(async () => host.querySelector<HTMLButtonElement>("#settings-category-diagnostics")!.click());
  expect(scroll.scrollTop).toBe(0);
  scroll.scrollTop = 320;
  await act(async () => host.querySelector<HTMLButtonElement>("#settings-diagnostics-back")!.click());
  expect(scroll.scrollTop).toBe(0);
  expect(document.activeElement).toBe(host.querySelector("#settings-category-diagnostics"));
  scroll.scrollTop = 600;
  await act(async () => navigate("activeProfile"));
  expect(scroll.scrollTop).toBe(0);
});
