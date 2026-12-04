import { test } from "node:test";
import assert from "node:assert/strict";
import { accountPage, pageItems } from "../web/accountPagination.js";

test("account pages contain 20 rows, preserve order and handle the final page", () => {
  const accounts = Array.from({ length: 45 }, (_, i) => i + 1);
  assert.deepEqual(accountPage(accounts, 1).accounts, accounts.slice(0, 20));
  assert.deepEqual(accountPage(accounts, 2).accounts, accounts.slice(20, 40));
  const last = accountPage(accounts, 3);
  assert.deepEqual(last.accounts, [41, 42, 43, 44, 45]);
  assert.deepEqual([last.page, last.pages, last.first, last.last, last.total], [3, 3, 41, 45, 45]);
});
test("empty/search-shrunk results clamp the page without stale rows", () => {
  assert.deepEqual(accountPage([], 3), { page: 1, pages: 1, total: 0, first: 0, last: 0, accounts: [] });
  assert.equal(accountPage(["matching"], 3).page, 1);
  assert.equal(accountPage(Array(20).fill(0), 2).pages, 1);
  assert.equal(accountPage(Array(21).fill(0), 2).accounts.length, 1);
  assert.equal(accountPage([1], -1).page, 1);
});
test("pageItems renders compact numbered buttons with ellipses for large page counts", () => {
  assert.deepEqual(pageItems(1, 3), [1, 2, 3]);
  assert.deepEqual(pageItems(1, 10), [1, 2, 3, 4, "ellipsis", 10]);
  assert.deepEqual(pageItems(5, 10), [1, "ellipsis", 4, 5, 6, "ellipsis", 10]);
  assert.deepEqual(pageItems(10, 10), [1, "ellipsis", 7, 8, 9, 10]);
});
