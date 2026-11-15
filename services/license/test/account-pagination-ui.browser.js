// Only disposable loopback fixtures; never create or edit production accounts.
async page => {
  const check = (value, label) => { if (!value) throw Error(label); };
  if (!page.url().startsWith('http://127.0.0.1:18461/')) throw Error('Disposable loopback preview required');
  await page.unrouteAll({ behavior: 'wait' });
  let count = 45, fail = false;
  await page.route('**/api/v1/admin/accounts', async route => {
    if (fail) return route.abort();
    const response = await route.fetch();
    const data = await response.json();
    const seed = data.accounts[0];
    data.accounts = Array.from({ length: count }, (_, index) => ({ ...seed,
      id: `paging-${index + 1}`, username: `page-student-${String(index + 1).padStart(2, '0')}`,
      ownerName: `分页学员${index + 1}`, disabled: 0, lastSeen: index < 25 ? data.serverTime : null,
      expiresAt: data.serverTime + 86400000,
    }));
    await route.fulfill({ response, json: data });
  });
  await page.goto('http://127.0.0.1:18461/preview');
  const rows = page.locator('main > .table-scroll tbody tr');
  const pager = page.getByRole('navigation', { name: '账号分页' });
  const search = page.getByRole('searchbox');
  await page.getByRole('button', { name: 'page-student-01', exact: true }).waitFor();
  check(await rows.count() === 20, 'First page must show 20 rows');
  check(await pager.getByRole('button', { name: '上一页' }).isDisabled(), 'First previous disabled');
  await pager.getByRole('button', { name: '下一页' }).click();
  check(await rows.count() === 20 && (await rows.first().innerText()).includes('page-student-21'), 'Second page order');
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await page.waitForTimeout(500);
  check((await rows.first().innerText()).includes('page-student-21'), 'Refresh must retain page');
  await page.clock.install(); await page.clock.runFor(30100); await page.clock.resume();
  await page.waitForTimeout(500);
  check((await rows.first().innerText()).includes('page-student-21'), 'Automatic polling must retain page');
  fail = true; await page.getByRole('button', { name: '刷新', exact: true }).click();
  await page.locator('.refresh-state .error').waitFor();
  check(await rows.count() === 20, 'Refresh failure must retain rows');
  fail = false;
  await pager.getByRole('button', { name: '下一页' }).click();
  check(await rows.count() === 5 && (await rows.first().innerText()).includes('page-student-41'), 'Last page has 5');
  check(await pager.getByRole('button', { name: '下一页' }).isDisabled(), 'Last next disabled');
  await search.fill('page-student-45');
  check(await rows.count() === 1 && (await pager.innerText()).includes('第 1 / 1 页'), 'Search all accounts then reset page');
  await search.fill('');
  await page.getByRole('combobox', { name: '在线状态' }).selectOption('online');
  check(await rows.count() === 20, 'Online first page');
  await pager.getByRole('button', { name: '下一页' }).click();
  check(await rows.count() === 5, 'Online second page');
  await page.getByRole('combobox', { name: '在线状态' }).selectOption('offline');
  check(await rows.count() === 20 && (await pager.innerText()).includes('第 1 / 1 页'), 'Status filter resets page');
  await search.fill('not-found');
  check(await rows.count() === 0 && await pager.getByRole('button', { name: '下一页' }).isDisabled(), 'Empty results');
  await search.fill(''); await page.getByRole('combobox', { name: '在线状态' }).selectOption('all');
  await pager.getByRole('button', { name: '下一页' }).click();
  await pager.getByRole('button', { name: '下一页' }).click();
  count = 3;
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('main > .table-scroll tbody tr').length === 3);
  check((await pager.innerText()).includes('第 1 / 1 页'), 'Shrinking result must clamp page');
  await page.setViewportSize({ width: 520, height: 800 });
  const bounds = await pager.boundingBox();
  check(bounds.x >= 0 && bounds.x + bounds.width <= 520, 'Narrow pagination must fit');
  await page.screenshot({ path: 'output/playwright/teacher-cui-account-pagination.png', fullPage: true });
  await page.unrouteAll({ behavior: 'wait' });
  console.log('PASS: 20/20/5 rows, boundaries, search/status/empty, polling/failure retention, shrink clamp, narrow pagination');
}
