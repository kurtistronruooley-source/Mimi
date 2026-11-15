import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { isTauri } from "./ipc";

export type SpeechPreferences = { engine: "azure" | "system"; voice: string; rate: number };
export const defaultSpeech: SpeechPreferences = { engine: "azure", voice: "zh-CN-YunyiMultilingualNeural", rate: 1 };
export type SpeechVoice = { id: string; name: string; languages: string[]; available: boolean };
export type SpeechState = { reference: string | null; phase: "idle" | "loading" | "playing" | "error"; error: string | null };
export const useSpeechState = create<SpeechState>(() => ({ reference: null, phase: "idle", error: null }));
let subscription: Promise<() => void> | undefined;
export function observeSpeech() {
  if (isTauri && !subscription) subscription = listen<SpeechState>("speech-state", e => useSpeechState.setState(e.payload)).catch(() => { subscription = undefined; return () => {}; });
}
export const speechVoices = (engine: string) => isTauri
  ? invoke<{ configured: boolean; voices: SpeechVoice[] }>("speech_voices", { engine })
  : Promise.resolve({ configured: true, voices: [{ id: defaultSpeech.voice, name: "云逸 · 正式多语言", languages: ["zh-CN", "en-US", "es-ES"], available: true }] });
export function speechPlay(reference: string) {
  observeSpeech();
  return isTauri ? invoke<void>("speech_play", { reference }) : Promise.resolve();
}
export function speechPlayText(text: string) {
  observeSpeech();
  return isTauri ? invoke<void>("speech_play_text", { text }) : Promise.resolve();
}
export const speechStop = () => isTauri ? invoke<void>("speech_stop") : Promise.resolve();
export function speechError(error: unknown) {
  const messages: Record<string, string> = {
    speech_not_configured: "微软朗读尚未配置，请联系管理员；也可在语音设置中选择电脑内置朗读。",
    speech_voice_unavailable: "当前音色不可用，请在语音设置中重新选择。",
    speech_language_unavailable: "电脑未安装这段译文对应的语音包，请在 Windows 语言设置中安装语音功能后重试。",
    speech_caption_expired: "这段字幕已清除，请选择仍在显示的已确认译文。",
    speech_network_failed: "朗读连接失败，请检查网络后重试。",
    speech_auth_failed: "微软朗读鉴权失败，请联系管理员更新配置。",
    speech_rate_limited: "微软朗读请求较多，请稍后重试。",
    speech_selection_invalid: "选中的字幕内容无效或过长，请重新选择。",
    authorization_required: "请先登录后使用朗读。",
  };
  return typeof error === "string" ? messages[error] ?? "朗读失败，请检查音色、输出设备和配置后重试。" : "朗读失败，请重试。";
}
