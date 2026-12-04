import { Select } from "../../components/Select";
import { useStore } from "../../lib/store";
import { SettingsRow, SettingsSelect } from "./SettingsPrimitives";
import { useSettingsToast } from "./useSettingsToast";

const LAYOUT_OPTIONS = [
  { value: "vertical", label: "上下排列" },
  { value: "horizontal", label: "左右排列" },
];

/** Shared by the ordinary settings and the floating appearance editor. */
export function SourceLayoutControl({ disabled = false, compact = false }: { disabled?: boolean; compact?: boolean }) {
  const value = useStore(state => state.settings.sourceLayout ?? "horizontal");
  const save = useStore(state => state.saveSettings);
  const { runWithToast } = useSettingsToast();
  const handleChange = (next: string) => {
    void runWithToast(() => save({ sourceLayout: next as "vertical" | "horizontal" }), "布局保存失败，请重试。");
  };
  if (compact) {
    return <div className="overlay-control-picker">
      <span>双音源字幕布局</span>
      <Select label="双音源字幕布局" value={value} disabled={disabled}
        options={LAYOUT_OPTIONS} onChange={handleChange} />
    </div>;
  }
  return <SettingsRow label="双音源字幕布局">
    <SettingsSelect label="双音源字幕布局" value={value} disabled={disabled}
      options={LAYOUT_OPTIONS} onChange={handleChange} />
  </SettingsRow>;
}
