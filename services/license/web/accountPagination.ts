export const ACCOUNTS_PER_PAGE = 20;

export function accountPage<T>(accounts: readonly T[], requestedPage: number) {
  const total = accounts.length;
  const pages = Math.max(1, Math.ceil(total / ACCOUNTS_PER_PAGE));
  const page = Math.min(pages, Math.max(1, Math.trunc(requestedPage) || 1));
  const offset = (page - 1) * ACCOUNTS_PER_PAGE;
  return { page, pages, total, first: total ? offset + 1 : 0,
    last: Math.min(offset + ACCOUNTS_PER_PAGE, total),
    accounts: accounts.slice(offset, offset + ACCOUNTS_PER_PAGE) };
}

export function pageItems(current: number, total: number): (number | "ellipsis")[] {
  if (total <= 7) return Array.from({ length: total }, (_, index) => index + 1);
  const pages = new Set<number>([1, total, current, current - 1, current + 1]);
  if (current <= 3) { pages.add(2); pages.add(3); pages.add(4); }
  if (current >= total - 2) { pages.add(total - 1); pages.add(total - 2); pages.add(total - 3); }
  const sorted = [...pages].filter(value => value >= 1 && value <= total).sort((a, b) => a - b);
  const items: (number | "ellipsis")[] = [];
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0 && sorted[i]! - sorted[i - 1]! > 1) items.push("ellipsis");
    items.push(sorted[i]!);
  }
  return items;
}
