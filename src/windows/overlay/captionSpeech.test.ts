import { describe, it, expect } from "vitest";
import { withSpeechReferences, type SubtitleBlock } from "./overlayModel";
import type { SubtitleSnapshot } from "../../lib/types";
describe("confirmed caption speech ownership", () => {
  const block: SubtitleBlock = { id: "live", audioSource: "microphone", presentation: "live", source: null, translation: "Hello", createdAt: null };
  const s = { tracks: [{ audioSource: "microphone", displayPair: { source: "你好", translation: "Hello" }, displayPairFinal: false, displayPairCreatedAt: 20 }] } as SubtitleSnapshot;
  it("does not expose a speaker for a draft", () => { expect(withSpeechReferences([block], s)[0].speechReference).toBeUndefined(); });
  it("supports final captions without enabling history", () => { const final = { ...s, tracks: s.tracks!.map(t => ({ ...t, displayPairFinal: true })) }; expect(withSpeechReferences([block], final)[0].speechReference).toBe("microphone:20"); });
  it("keeps a system-only final caption playable", () => {
    const systemBlock = { ...block, audioSource: "system" as const };
    const final = {
      tracks: [{ audioSource: "system" as const, displayPair: { translation: "Hello" }, displayPairFinal: true, displayPairCreatedAt: 42 }],
    };
    expect(withSpeechReferences([systemBlock], final)[0].speechReference).toBe("system:42");
  });
  it("never pairs a system caption with a microphone final", () => { expect(withSpeechReferences([{ ...block, audioSource: "system" }], s)[0].speechReference).toBeUndefined(); });
});
