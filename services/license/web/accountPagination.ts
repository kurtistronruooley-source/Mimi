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
