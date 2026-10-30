import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ headless: true,
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto('http://127.0.0.1:4188');
  await page.getByRole('button', { name: 'Сохранить сотрудника' }).waitFor();
  assert.equal(await page.getByLabel('Или добавьте сотрудника по его Telegram ID').isVisible(), false);
  await page.evaluate(() => {
    const original = window.fetch;
    window.directoryReads = 0;
    window.fetch = async (url, options) => {
      const response = await original(url, options);
      const body = await response.json();
      if (body.users && (!options || options.method === 'GET')) {
        window.directoryReads++;
        if (window.newUserArrived) body.users.push({ ...body.users[0], id: 987654321,
          firstName: 'Новый', lastName: 'Сотрудник', displayName: '', username: 'new_user' });
      }
      return { ...response, json: async () => body };
    };
  });
  await page.getByLabel('Статус доступа к боту', { exact: true }).selectOption('approved');
  await page.locator('summary').filter({ hasText: 'Самурай, Парк Швейцария' }).click();
  await page.getByLabel('Самурай, Парк Швейцария (КУХНЯ)', { exact: true }).check();
  await page.getByLabel('Имя для удобства', { exact: true }).fill('Шеф парка');
  await page.getByRole('button', { name: 'Сохранить сотрудника' }).click();
  await page.getByText('Настройки сохранены.', { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => user.firstName), 'Тестовый');
  await page.getByRole('button', { name: 'Выбрать сотрудника', exact: true }).click();
  await page.getByRole('button', { name: /Шеф парка.*123456789/ }).waitFor();
  assert.equal(await page.evaluate(() => window.directoryReads), 1);
  await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
  await page.getByLabel('Имя для удобства', { exact: true }).fill('Несохранённое имя');
  await page.evaluate(() => { window.newUserArrived = true; });
  await page.getByRole('button', { name: 'Выбрать сотрудника', exact: true }).click();
  await page.getByRole('button', { name: /Новый Сотрудник.*987654321/ }).waitFor();
  assert.equal(await page.evaluate(() => window.directoryReads), 2);
  await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
  assert.equal(await page.getByLabel('Имя для удобства').inputValue(), 'Несохранённое имя');
  await page.getByRole('button', { name: 'Выбрать сотрудника', exact: true }).click();
  await page.getByRole('button', { name: /Новый Сотрудник.*987654321/ }).click();
  assert.ok((await page.locator('.telegram-user-card').textContent()).includes('Telegram ID: 987654321'));
  assert.equal(await page.getByLabel('Или добавьте сотрудника по его Telegram ID').isVisible(), false);
  await page.locator('#telegramSettingsDetails > summary').click();
  await page.locator('#telegramSettingsDetails > summary').click();
  await page.waitForFunction(() => window.directoryReads >= 4);
  const save = page.getByRole('button', { name: 'Сохранить сотрудника' });
  await save.scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollBy(0, 350));
  const box = await save.boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height < 844, 'Save stays reachable while scrolling');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.screenshot({ path: '/private/tmp/revenue-telegram-picker-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  console.log('PASS: automatic IDs, editable name, refreshed dialog, preserved draft on close, refresh on reopen, sticky save, mobile/desktop');
} finally { await browser.close(); }
