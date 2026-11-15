import { useRef, useState } from "react";
import { LanguageSelect } from "../../components/LanguageSelect";
import { useStore } from "../../lib/store";
import { targetLanguagesForSettings } from "../../lib/providerCapabilities";
import { settingsForAudioSource, sourceTargetLabel } from "../../lib/audioSourceLanguages";
import { languageActionErrorMessage } from "../../lib/connectionDiagnostics";
import { targetLanguageOptionLabel } from "../../lib/speechLanguageGuidance";
import { I18N } from "../../lib/i18n";
import type { SettingsSnapshot } from "../../lib/types";
import { SettingsRow } from "./SettingsPrimitives";
import { useSettingsToast } from "./useSettingsToast";

/** Reconfigure while stopped, keeping the other source and active session intact. */
export function MicrophoneLanguageControl({ settings, disabled = false }: { settings: SettingsSnapshot; disabled?: boolean }) {
  const session = useStore(state => state.session);
  const save = useStore(state => state.saveSettings);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const { beginToast } = useSettingsToast();
  if (!settings.microphoneInputAvailable) return null;
  const microphone = { ...settingsForAudioSource(settings, "microphone"), languageCapabilities: undefined };
  const targets = targetLanguagesForSettings(microphone);
  const requiresStop = session.isActive || session.isPaused || session.status.kind === "connecting" || session.status.kind === "stopping";
  const label = sourceTargetLabel("microphone");
  const choose = async (value: string) => {
    const target = targets.find(language => language === value);
    if (!target || disabled || requiresStop || inFlight.current) return;
    inFlight.current = true; setBusy(true);
    const notify = beginToast();
    try { await save({ microphoneTargetLanguage: target }); }
    catch (error) { notify(languageActionErrorMessage(error, I18N.settings.languageSaveFailed), true); }
    finally { inFlight.current = false; setBusy(false); }
  };
  return <SettingsRow label={label} description="仅影响麦克风。停止翻译后可修改；系统声音的目标语言保持不变。">
    <LanguageSelect label={label} value={microphone.targetLanguage}
      options={targets.map(value => ({ value, label: targetLanguageOptionLabel(microphone, value) }))}
      disabled={disabled || busy || requiresStop || targets.length === 0}
      onChange={value => { void choose(value); }} />
  </SettingsRow>;
}
