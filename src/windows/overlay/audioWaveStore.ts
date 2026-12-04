import { listen } from "@tauri-apps/api/event";
import { isTauri } from "../../lib/ipc";

export type AudioLevelsPayload = {
  system: number;
  microphone: number;
};

export type AudioWaveSource = "system" | "microphone";

export const AUDIO_WAVE_BAR_COUNT = 18;
const TICK_MS = 65;

type Subscriber = () => void;

class AudioWaveStore {
  private subscribers = new Set<Subscriber>();
  private unlisten: (() => void) | null = null;
  private listening = false;
  private settleTimer: ReturnType<typeof setInterval> | null = null;
  private lastPushAt = 0;
  private latest: AudioLevelsPayload = { system: 0, microphone: 0 };
  private smoothed: AudioLevelsPayload = { system: 0, microphone: 0 };
  private history: Record<AudioWaveSource, number[]> = {
    system: new Array<number>(AUDIO_WAVE_BAR_COUNT).fill(0),
    microphone: new Array<number>(AUDIO_WAVE_BAR_COUNT).fill(0),
  };

  subscribe(listener: Subscriber): () => void {
    this.subscribers.add(listener);
    if (this.subscribers.size === 1) {
      this.startListening();
    }
    return () => {
      this.subscribers.delete(listener);
      if (this.subscribers.size === 0) {
        this.stopListening();
      }
    };
  }

  bars(source: AudioWaveSource): readonly number[] {
    return this.history[source];
  }

  pushSample(payload: AudioLevelsPayload): void {
    this.lastPushAt = Date.now();
    this.latest = {
      system: clamp01(payload.system),
      microphone: clamp01(payload.microphone),
    };
    this.step();
    if (this.hasEnergy()) {
      this.ensureSettleTimer();
    } else {
      this.stopSettleTimer();
    }
  }

  reset(): void {
    this.latest = { system: 0, microphone: 0 };
    this.smoothed = { system: 0, microphone: 0 };
    if (!this.hasEnergy()) {
      this.stopSettleTimer();
      return;
    }
    this.history = {
      system: new Array<number>(AUDIO_WAVE_BAR_COUNT).fill(0),
      microphone: new Array<number>(AUDIO_WAVE_BAR_COUNT).fill(0),
    };
    this.stopSettleTimer();
    this.emit();
  }

  private step(): void {
    for (const source of ["system", "microphone"] as const) {
      const incoming = this.latest[source];
      const prev = this.smoothed[source];
      // Fast attack on voice onset; crisp decay settles promptly when speech stops.
      const next = incoming >= prev ? incoming : prev * 0.5;
      const clamped = next < 0.02 ? 0 : next;
      this.smoothed[source] = clamped;
      this.latest[source] = 0;
      const nextHistory = this.history[source].slice(1);
      nextHistory.push(clamped);
      this.history[source] = nextHistory;
    }
    this.emit();
  }

  private hasEnergy(): boolean {
    return (
      this.smoothed.system > 0 ||
      this.smoothed.microphone > 0 ||
      this.history.system.some(v => v > 0) ||
      this.history.microphone.some(v => v > 0)
    );
  }

  private ensureSettleTimer(): void {
    if (this.settleTimer !== null) return;
    this.settleTimer = setInterval(() => {
      if (Date.now() - this.lastPushAt < TICK_MS) return;
      if (!this.hasEnergy()) {
        this.stopSettleTimer();
        return;
      }
      this.step();
      if (!this.hasEnergy()) {
        this.stopSettleTimer();
      }
    }, TICK_MS);
  }

  private stopSettleTimer(): void {
    if (this.settleTimer !== null) {
      clearInterval(this.settleTimer);
      this.settleTimer = null;
    }
  }

  private startListening(): void {
    if (this.listening || !isTauri) return;
    this.listening = true;
    void listen<AudioLevelsPayload>("audio-levels", event => {
      this.pushSample(event.payload);
    }).then(unlisten => {
      if (!this.listening) {
        unlisten();
      } else {
        this.unlisten = unlisten;
      }
    }).catch(() => {});
  }

  private stopListening(): void {
    this.listening = false;
    this.unlisten?.();
    this.unlisten = null;
    this.stopSettleTimer();
    this.latest = { system: 0, microphone: 0 };
    this.smoothed = { system: 0, microphone: 0 };
    this.history = {
      system: new Array<number>(AUDIO_WAVE_BAR_COUNT).fill(0),
      microphone: new Array<number>(AUDIO_WAVE_BAR_COUNT).fill(0),
    };
  }

  private emit(): void {
    for (const listener of this.subscribers) {
      listener();
    }
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value >= 1 ? 1 : value;
}

export const audioWaveStore = new AudioWaveStore();
