import { describe, expect, it } from "vitest";
import { immersiveBackdropStyle, immersiveOutlineShadow, subtitleTextStyle } from "./subtitleTypography";

const base = { fontSize: 18, fontFamily: "system-ui", displayMode: "bilingual" as const, color: "teal" as const };

describe("immersive subtitle legibility", () => {
  it("uses a crisp unblurred outline instead of a wide blur by default", () => {
    const style = subtitleTextStyle({ ...base, kind: "translation", blendsWithBackground: true });
    expect(style.textShadow).toBe(immersiveOutlineShadow(style.fontSize));
    // Every outline layer has zero blur; only the final short drop shadow blurs.
    const layers = immersiveOutlineShadow(18).split(", ");
    expect(layers.slice(0, 8).every(layer => / 0 rgba/.test(layer))).toBe(true);
    expect(immersiveOutlineShadow(18)).not.toContain("12px");
  });

  it("scales the outline with the lane size within bounds", () => {
    expect(immersiveOutlineShadow(14)).toContain("1.2px 0 0");
    expect(immersiveOutlineShadow(48)).toContain("2.2px 0 0");
  });

  it("supports bold and regular weights while immersive", () => {
    const reference = subtitleTextStyle({ ...base, kind: "source", blendsWithBackground: true });
    const translation = subtitleTextStyle({ ...base, kind: "translation", blendsWithBackground: true });
    expect(reference.fontWeight).toBe(600);
    expect(reference.color).toMatch(/,\s*1\)$/);
    expect(translation.fontWeight).toBe(700);
    const regularRef = subtitleTextStyle({ ...base, kind: "source", blendsWithBackground: true, immersiveTextBold: false });
    const regularTrans = subtitleTextStyle({ ...base, kind: "translation", blendsWithBackground: true, immersiveTextBold: false });
    expect(regularRef.fontWeight).toBe(400);
    expect(regularTrans.fontWeight).toBe(400);
    const normal = subtitleTextStyle({ ...base, kind: "source" });
    expect(normal.fontWeight).toBe(400);
    expect(normal.textShadow).toBeUndefined();
  });

  it("applies a per-line backdrop only for the backdrop style in immersive mode", () => {
    expect(immersiveBackdropStyle(true, "outline")).toBeUndefined();
    expect(immersiveBackdropStyle(false, "backdrop")).toBeUndefined();
    expect(immersiveBackdropStyle(true, "backdrop")).toMatchObject({ boxDecorationBreak: "clone" });
    const style = subtitleTextStyle({ ...base, kind: "translation", blendsWithBackground: true, immersiveTextStyle: "backdrop" });
    expect(style.textShadow).not.toBe(immersiveOutlineShadow(style.fontSize));
  });
});
