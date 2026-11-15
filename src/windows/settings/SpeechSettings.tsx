import { useCallback, useEffect, useState } from "react";
import { useStore } from "../../lib/store";
import { defaultSpeech, observeSpeech, speechError, speechPlay, speechStop, speechVoices, useSpeechState, type SpeechVoice } from "../../lib/speech";
import { SettingsRow, SettingsSection, SettingsSelect } from "./SettingsPrimitives";
import { useSettingsToast } from "./useSettingsToast";

export function SilenceStopSettings() {
  const minutes = useStore(s => s.settings.silenceStopMinutes ?? 0), save = useStore(s => s.saveSettings);
  const { runWithToast } = useSettingsToast();
  return <SettingsSection id="silence-stop-settings" title="静音自动停止"><SettingsRow label="无声音时停止翻译" description="所有已选择的音源持续无声音才计时；单音源只检查该路。暂停后重新计时，休眠或采集未知时不计。背景音乐及朗读也属于声音。">
    <SettingsSelect label="静音自动停止" value={String(minutes)} options={[{ value: "0", label: "关闭（默认）" }, ...[30, 60, 90, 120].map(m => ({ value: String(m), label: `${m}分钟` }))]}
      onChange={value => { void runWithToast(() => save({ silenceStopMinutes: Number(value) }), "静音停止设置保存失败。"); }}/>
  </SettingsRow></SettingsSection>;
}
export function SpeechSettings() {
  const p = useStore(s => s.settings.speech ?? defaultSpeech), save = useStore(s => s.saveSettings);
  const { runWithToast, beginToast } = useSettingsToast();
  const [voices, setVoices] = useState<SpeechVoice[]>([]), [loading, setLoading] = useState(false), [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const playback = useSpeechState();
  const saveSpeech = useCallback((next: typeof p) => { void runWithToast(() => save({ speech: next }), "朗读设置保存失败。"); }, [runWithToast, save]);
  useEffect(() => { observeSpeech(); }, []);
  useEffect(() => {
    let current = true;
    void Promise.resolve().then(() => { if (current) { setLoading(true); setError(""); } });
    void speechVoices(p.engine).then(result => { if (current) {
      setVoices(result.voices);
      if (!result.configured) setError(speechError("speech_not_configured"));
      const currentSpeech = useStore.getState().settings.speech ?? defaultSpeech;
      if (currentSpeech.engine === "system" && !currentSpeech.voice) {
        const first = result.voices.find(voice => voice.available);
        if (first) saveSpeech({ ...currentSpeech, voice: first.id });
      }
    } })
      .catch(e => { if (current) setError(speechError(e)); }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [p.engine, revision, saveSpeech]);
  const choices = (p.engine === "azure" ? voices : voices.filter(v => v.id === p.voice || v.available)).slice(0, 20);
  async function preview() { const notify = beginToast(); try { await speechPlay("preview"); } catch(e) { notify(speechError(e), true); } }
  return <SettingsSection id="speech-settings" title="字幕朗读">
    <SettingsRow label="朗读方式" description="只在点击小喇叭时朗读已确认译文。朗读时翻译仍继续，系统声音可能再次翻译朗读内容；耳机只能减少麦克风串音。微软语音会上传当前译文并可能计费，电脑内置朗读在本机合成。">
      <SettingsSelect label="朗读方式" value={p.engine} options={[{ value: "azure", label: "微软官方语音" }, { value: "system", label: "电脑内置朗读" }]}
        onChange={engine => saveSpeech({ ...p, engine: engine as typeof p.engine, voice: engine === "azure" ? defaultSpeech.voice : "" })}/>
    </SettingsRow>
    <SettingsRow label="音色" feedback={error ? <div role="alert">{error}<button className="settings-button settings-button--quiet" onClick={() => setRevision(n => n+1)}>重试</button></div> : undefined}>
      <SettingsSelect label="朗读音色" value={p.voice} disabled={loading} options={choices.map(v => ({ value: v.id, label: `${v.name} · ${v.id.split("-").slice(0, 2).join("-")}`, disabled: !v.available }))} onChange={voice => saveSpeech({ ...p, voice })}/>
    </SettingsRow>
    <SettingsRow label="语速"><SettingsSelect label="朗读语速" value={String(p.rate)} options={[0.5, 0.75, 1, 1.25, 1.5, 2].map(rate => ({ value: String(rate), label: rate === 1 ? "正常（1.0倍）" : `${rate}倍` }))} onChange={value => saveSpeech({ ...p, rate: Number(value) })}/></SettingsRow>
    <SettingsRow label="试听" feedback={playback.reference === "preview" && playback.phase === "error" ? <div role="alert">{speechError(playback.error)}</div> : undefined}><button type="button" className="settings-button settings-button--quiet" disabled={loading || !p.voice} onClick={() => { if (playback.reference === "preview" && ["loading", "playing"].includes(playback.phase)) void runWithToast(() => speechStop(), "停止朗读失败，请重试。"); else void preview(); }}>{playback.reference === "preview" && ["loading", "playing"].includes(playback.phase) ? "停止试听" : "播放试听"}</button></SettingsRow>
  </SettingsSection>;
}
