import { useRef, useState } from "react";
import { LanguageSelect } from "../../components/LanguageSelect";
import { useStore } from "../../lib/store";
import { targetLanguagesForSettings } from "../../lib/providerCapabilities";
import { settingsForAudioSource, sourceTargetLabel } from "../../lib/audioSourceLanguages";
import { languageActionErrorMessage } from "../../lib/connectionDiagnostics";
import { targetLanguageOptionLabel } from "../../lib/speechLanguageGuidance";
import { I18N } from "../../lib/i18n";
import type { SettingsSnapshot } from "../../lib/types";
import { SettingsHelp } from "./SettingsHelp";
import { SettingsRow } from "./SettingsPrimitives";
import { useSettingsToast } from "./useSettingsToast";

const MICROPHONE_LANGUAGE_HELP = "仅影响麦克风，支持随时修改；系统声音的目标语言保持不变。";

/** Reconfigure microphone target language anytime without affecting system audio's target language. */
export function MicrophoneLanguageControl({ settings, disabled = false, compact = false }: { settings: SettingsSnapshot; disabled?: boolean; compact?: boolean }) {
  const session = useStore(state => state.session);
  const save = useStore(state => state.saveSettings);
  const switchMicrophoneTargetLanguage = useStore(state => state.switchMicrophoneTargetLanguage);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const { beginToast } = useSettingsToast();
  if (!settings.microphoneInputAvailable) return null;
  const microphone = { ...settingsForAudioSource(settings, "microphone"), languageCapabilities: undefined };
  const targets = targetLanguagesForSettings(microphone);
  const isChanging = session.status.kind === "connecting" || session.status.kind === "stopping";
  const sessionOwnsLanguages = session.isActive || session.isPaused;
  const label = sourceTargetLabel("microphone");
  const choose = async (value: string) => {
    const target = targets.find(language => language === value);
    if (!target || disabled || isChanging || inFlight.current) return;
    inFlight.current = true; setBusy(true);
    const notify = beginToast();
    try {
      if (sessionOwnsLanguages) await switchMicrophoneTargetLanguage(target);
      else await save({ microphoneTargetLanguage: target });
      notify(I18N.settings.languageSaved);
    } catch (error) {
      notify(languageActionErrorMessage(error, I18N.settings.languageSaveFailed), true);
    } finally {
      inFlight.current = false; setBusy(false);
    }
  };
  const picker = <LanguageSelect label={label} value={microphone.targetLanguage}
    options={targets.map(value => ({ value, label: targetLanguageOptionLabel(microphone, value) }))}
    disabled={disabled || busy || isChanging || targets.length === 0}
    onChange={value => { void choose(value); }} />;
  if (compact) {
    return <div className="overlay-control-picker">
      <span>{label} <SettingsHelp text={MICROPHONE_LANGUAGE_HELP} label={I18N.settings.helpLabel} /></span>
      {picker}
    </div>;
  }
  return <SettingsRow label={label} description={MICROPHONE_LANGUAGE_HELP}>{picker}</SettingsRow>;
}
