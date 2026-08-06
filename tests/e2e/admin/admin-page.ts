import { expect, type Locator, type Page } from '@playwright/test';

export class AdminPage {
  readonly password: Locator;
  readonly signInButton: Locator;
  readonly saveButton: Locator;

  constructor(readonly page: Page) {
    this.password = page.getByLabel('Password');
    this.signInButton = page.getByRole('button', { name: 'Sign in' });
    this.saveButton = page.getByRole('button', { name: 'Save configuration' });
  }

  async signIn(password: string): Promise<void> {
    await this.page.goto('/admin/login');
    await this.password.fill(password);
    await Promise.all([this.page.waitForURL('**/admin'), this.signInButton.click()]);
    await expect(this.page.getByRole('heading', { name: 'Configuration' })).toBeVisible();
  }

  async saveCompany(value: string, expectSaved = true): Promise<void> {
    await this.page.getByLabel('Greenhouse company IDs').fill(value);
    if (expectSaved) await Promise.all([this.page.waitForURL('**/admin?status=saved'), this.saveButton.click()]);
    else await this.saveButton.click();
  }
}
