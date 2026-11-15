import { useStore } from "../../lib/store";
import { SettingsRow, SettingsSelect } from "./SettingsPrimitives";
import { useSettingsToast } from "./useSettingsToast";

/** Shared by the ordinary settings and the floating appearance editor. */
export function SourceLayoutControl({ disabled = false }: { disabled?: boolean }) {
  const value = useStore(state => state.settings.sourceLayout ?? "vertical");
  const save = useStore(state => state.saveSettings);
  const { runWithToast } = useSettingsToast();
  return <SettingsRow label="双音源字幕布局">
    <SettingsSelect label="双音源字幕布局" value={value} disabled={disabled}
      options={[{ value: "vertical", label: "上下排列" }, { value: "horizontal", label: "左右排列" }]}
      onChange={next => { void runWithToast(() => save({ sourceLayout: next as "vertical" | "horizontal" }), "布局保存失败，请重试。"); }} />
  </SettingsRow>;
}
