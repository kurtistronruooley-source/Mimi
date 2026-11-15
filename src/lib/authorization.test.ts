import { describe, expect, it } from "vitest";
import { authorizationErrorMessage } from "./authorization";

describe("backend-controlled authorization messages", () => {
  it("prefers a validated backend message and supports encoded start errors", () => {
    expect(authorizationErrorMessage("daily_quota_exhausted", { daily_quota_exhausted: "后台提示" })).toBe("后台提示");
    expect(authorizationErrorMessage("authorization_message|daily_quota_exhausted|额度已用完。", {})).toBe("额度已用完。");
  });
  it("rejects unsafe remote text and keeps the local fallback", () => {
    expect(authorizationErrorMessage("daily_quota_exhausted", { daily_quota_exhausted: "<script>" })).toContain("今日翻译额度");
    expect(authorizationErrorMessage("authorization_message|daily_quota_exhausted|<script>", {})).toBeNull();
    expect(authorizationErrorMessage("daily_quota_exhausted", { daily_quota_exhausted: "换行\n文案" })).toContain("今日翻译额度");
  });
});
