import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { AdminPage } from './admin-page';
import { PASSWORD, reset } from './fixtures';

const snapshots = { animations: 'disabled', caret: 'hide', scale: 'css', maxDiffPixels: 0 } as const;
const axeTags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function ready(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(() => document.fonts.check('16px "IBM Plex Sans"'))).toBe(true);
}

async function screenshot(page: Page, name: string): Promise<void> {
  await ready(page);
  await expect(page).toHaveScreenshot(name, snapshots);
}

async function accessibility(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(axeTags).options({ rules: { 'color-contrast-enhanced': { enabled: true }, 'target-size': { enabled: true } } }).analyze();
  expect(results.violations).toEqual([]);
  await expect(page.getByRole('main')).toBeVisible();
  const controls = page.locator('button:visible, a:visible, input:not([type=hidden]):visible, textarea:visible');
  expect(await controls.count()).toBeGreaterThan(0);
  expect(await controls.evaluateAll((items: HTMLElement[]) => items.every((item) => item.getBoundingClientRect().width >= 44 && item.getBoundingClientRect().height >= 44))).toBe(true);
  await page.evaluate(() => { document.body.tabIndex = -1; document.body.focus(); });
  for (let index = 0; index < await controls.count(); index += 1) { await page.keyboard.press('Tab'); await expect(controls.nth(index)).toBeFocused(); expect(parseFloat(await controls.nth(index).evaluate((item) => getComputedStyle(item).outlineWidth))).toBeGreaterThanOrEqual(2); }
  await page.evaluate(() => { document.body.removeAttribute('tabindex'); (document.activeElement as HTMLElement | null)?.blur(); scrollTo(0, 0); });
}

test.beforeEach(async ({ baseURL }) => reset(baseURL!));

test('admin states remain visual, accessible, and protected', async ({ browser, page, baseURL }) => {
  const admin = new AdminPage(page);
  await page.goto('/admin/login');
  await admin.password.fill('wrong password');
  await admin.signInButton.click();
  await expect(page.getByRole('status')).toContainText('Login failed');
  await accessibility(page);
  await screenshot(page, 'login.png');

  await reset(baseURL!);
  await admin.signIn(PASSWORD);
  await expect(page.getByLabel('Greenhouse company IDs')).toBeEditable();
  await expect(page.getByRole('heading', { name: 'Server-owned context' })).toBeVisible();
  await expect(page.getByText('TELEGRAM_BOT_TOKEN')).toHaveCount(0);
  await accessibility(page);
  await screenshot(page, 'configuration.png');

  const otherContext = await browser.newContext();
  const other = new AdminPage(await otherContext.newPage());
  await other.signIn(PASSWORD);
  await other.saveCompany('NXP:newer');
  await otherContext.close();
  await admin.saveCompany('NXP:submitted', false);
  await expect(page.getByRole('heading', { name: 'Configuration conflict' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Configuration changed');
  await accessibility(page);
  await screenshot(page, 'stale-conflict.png');

  await reset(baseURL!);
  await admin.signIn(PASSWORD);
  await page.getByRole('link', { name: 'View revision history' }).click();
  await expect(page.getByRole('heading', { name: 'Revision history' })).toBeVisible();
  const confirmation = page.getByLabel('I understand this creates a new revision');
  await confirmation.check();
  await accessibility(page);
  await screenshot(page, 'history-restore.png');
  await Promise.all([page.waitForURL('**/admin/history?status=restored'), page.getByRole('button', { name: /Restore revision/ }).click()]);
  await expect(page.getByText('Revision 2', { exact: true })).toBeVisible();

  const csrf = await page.evaluate(async () => (await fetch('/admin', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'greenhouse=NXP:forged' })).status);
  expect(csrf).toBe(403);
});
