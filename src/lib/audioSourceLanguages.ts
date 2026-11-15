import { I18N } from "./i18n";
import { audioInputLabel } from "./audioInput";
import type { AudioSource, SettingsSnapshot } from "./types";

type Targets = Pick<SettingsSnapshot, "targetLanguage" | "microphoneTargetLanguage">;

/** The legacy target owns the system lane; never use it for microphone output. */
export function settingsForAudioSource<T extends Targets>(settings: T, source: AudioSource): T {
  return source === "system" ? settings : {
    ...settings,
    targetLanguage: settings.microphoneTargetLanguage ?? "en",
  };
}

export function sourceTargetLabel(source: AudioSource): string {
  return `${audioInputLabel(source)} · ${I18N.settings.translateTo}`;
}
