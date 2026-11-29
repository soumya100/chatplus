import { test as setup, expect } from '@playwright/test';
import path from 'path';
import fs from 'fs';

const authFile = path.join(__dirname, '.auth/user.json');

setup('authenticate QA test account', async ({ page }) => {
  const username = process.env.TEST_USERNAME;
  const password = process.env.TEST_PASSWORD;

  if (!username || !password) {
    // When credentials are not provided, mark setup as skipped so unauthenticated
    // tests can still run without erroring out.
    setup.skip(!username || !password, 'TEST_USERNAME and TEST_PASSWORD are required for authenticated flows');
    return;
  }

  // Ensure storage state directory exists
  const authDir = path.dirname(authFile);
  if (!fs.existsSync(authDir)) {
    fs.mkdirSync(authDir, { recursive: true });
  }

  await page.goto('/login', { waitUntil: 'networkidle' });

  // Verify login form is ready
  await expect(page.getByRole('heading', { name: /welcome back/i })).toBeVisible();

  // Fill credentials safely (never log credentials)
  await page.locator('#login-email').fill(username);
  await page.locator('#login-password').fill(password);

  // Submit form
  await page.getByRole('button', { name: /^sign in$/i }).click();

  // Wait for successful dashboard navigation
  await page.waitForURL(url => url.pathname.startsWith('/dashboard'), { timeout: 30_000 });
  await expect(page).toHaveURL(/\/dashboard/);

  // Save session storage state
  await page.context().storageState({ path: authFile });
});
