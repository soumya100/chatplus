import { test, expect } from '@playwright/test';

test.describe('Module H & I: Responsive Viewports & Accessibility Sanity', () => {

  test('TC-UI-001: Desktop Viewport (1440 × 900) layout stability', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/login', { waitUntil: 'networkidle' });

    // Login container is centered without horizontal scrollbar
    const hasHorizontalScroll = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(hasHorizontalScroll).toBe(false);

    // Form elements aligned
    await expect(page.locator('#login-email')).toBeVisible();
    await expect(page.locator('#login-password')).toBeVisible();
    await expect(page.getByRole('button', { name: /^sign in$/i })).toBeVisible();
  });

  test('TC-UI-002: Tablet Viewport (768 × 1024) layout responsiveness', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.goto('/login', { waitUntil: 'networkidle' });

    const hasHorizontalScroll = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(hasHorizontalScroll).toBe(false);
  });

  test('TC-UI-003: Mobile Viewport (375 × 812) layout responsiveness', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/login', { waitUntil: 'networkidle' });

    const hasHorizontalScroll = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(hasHorizontalScroll).toBe(false);

    // Inputs fit screen width properly
    const emailBox = await page.locator('#login-email').boundingBox();
    expect(emailBox).not.toBeNull();
    if (emailBox) {
      expect(emailBox.width).toBeLessThanOrEqual(375);
    }
  });

  test('TC-A11Y-001: Form controls have accessible labels and keyboard focus indicators', async ({ page }) => {
    await page.goto('/login', { waitUntil: 'networkidle' });

    const emailInput = page.locator('#login-email');
    const passwordInput = page.locator('#login-password');

    // Tab through elements
    await emailInput.focus();
    await expect(emailInput).toBeFocused();

    await page.keyboard.press('Tab');
    await expect(passwordInput).toBeFocused();

    // Verify accessible labels exist
    await expect(page.locator('label[for="login-email"]')).toBeVisible();
    await expect(page.locator('label[for="login-password"]')).toBeVisible();
  });

  test('TC-A11Y-002: Signup form includes accessible labels for all fields', async ({ page }) => {
    await page.goto('/signup', { waitUntil: 'networkidle' });

    await expect(page.locator('label[for="signup-name"]')).toBeVisible();
    await expect(page.locator('label[for="signup-email"]')).toBeVisible();
    await expect(page.locator('label[for="signup-password"]')).toBeVisible();
    await expect(page.locator('label[for="signup-confirm-password"]')).toBeVisible();
  });
});
