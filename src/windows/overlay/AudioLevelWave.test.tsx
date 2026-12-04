// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AudioLevelWave } from "./AudioLevelWave";
import { audioWaveStore } from "./audioWaveStore";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  audioWaveStore.reset();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  audioWaveStore.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("animates system and microphone waves independently and settles back to quiet", async () => {
  await act(async () => {
    root.render(
      <>
        <AudioLevelWave source="system" colorHex="#58d8ff" active />
        <AudioLevelWave source="microphone" colorHex="#ffd166" active />
      </>,
    );
  });

  const sysWave = host.querySelector<HTMLElement>('[data-testid="audio-level-wave-system"]')!;
  const micWave = host.querySelector<HTMLElement>('[data-testid="audio-level-wave-microphone"]')!;
  expect(sysWave.dataset.active).toBe("false");
  expect(micWave.dataset.active).toBe("false");

  // Microphone voice moves only the microphone wave.
  await act(async () => {
    audioWaveStore.pushSample({ system: 0, microphone: 0.72 });
  });
  expect(sysWave.dataset.active).toBe("false");
  expect(micWave.dataset.active).toBe("true");
  const micBars = [...micWave.querySelectorAll<HTMLElement>(".audio-level-wave__bar")];
  expect(parseInt(micBars[micBars.length - 1].style.height, 10)).toBeGreaterThan(6);

  // System audio moves only the system wave when mic is silent.
  await act(async () => {
    vi.advanceTimersByTime(2200);
  });
  expect(micWave.dataset.active).toBe("false");

  await act(async () => {
    audioWaveStore.pushSample({ system: 0.64, microphone: 0 });
  });
  expect(sysWave.dataset.active).toBe("true");
  expect(micWave.dataset.active).toBe("false");
});

it("immediately flattens when active becomes false", async () => {
  await act(async () => {
    root.render(<AudioLevelWave source="microphone" colorHex="#ffd166" active />);
  });
  await act(async () => {
    audioWaveStore.pushSample({ system: 0, microphone: 0.9 });
  });
  const micWave = host.querySelector<HTMLElement>('[data-testid="audio-level-wave-microphone"]')!;
  expect(micWave.dataset.active).toBe("true");

  await act(async () => {
    root.render(<AudioLevelWave source="microphone" colorHex="#ffd166" active={false} />);
  });
  expect(micWave.dataset.active).toBe("false");
});
