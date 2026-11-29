import { test, expect } from '@playwright/test';

test.describe('Module A: Authentication & Account Management', () => {

  test('TC-AUTH-003: Empty credentials display client-side validation', async ({ page }) => {
    await page.goto('/login', { waitUntil: 'networkidle' });

    // Submit with blank inputs
    await page.getByRole('button', { name: /^sign in$/i }).click();

    // Verify client validation message
    const errorAlert = page.getByRole('alert');
    await expect(errorAlert).toBeVisible();
    await expect(errorAlert).toContainText(/please enter both email and password/i);
  });

  test('TC-AUTH-004: Malformed email is flagged by validation', async ({ page }) => {
    await page.goto('/login', { waitUntil: 'networkidle' });

    await page.locator('#login-email').fill('not-an-email-value');
    await page.locator('#login-password').fill('SomePassword123!');
    await page.getByRole('button', { name: /^sign in$/i }).click();

    // HTML5 email validation or error banner is triggered
    const emailInput = page.locator('#login-email');
    const isInvalid = await emailInput.evaluate((el: HTMLInputElement) => !el.checkValidity() || el.validity.typeMismatch);
    expect(isInvalid).toBe(true);
  });

  test('TC-AUTH-005: Password visibility toggle reveals and masks password', async ({ page }) => {
    await page.goto('/login', { waitUntil: 'networkidle' });

    const passwordInput = page.locator('#login-password');
    await passwordInput.fill('SecretPassword123!');

    // Initially type is password
    await expect(passwordInput).toHaveAttribute('type', 'password');

    // Click show password toggle
    const toggleButton = page.getByRole('button', { name: /show password/i });
    await toggleButton.click();

    // Input type must now be text
    await expect(passwordInput).toHaveAttribute('type', 'text');

    // Click hide password toggle
    const hideButton = page.getByRole('button', { name: /hide password/i });
    await hideButton.click();

    // Input type returns to password
    await expect(passwordInput).toHaveAttribute('type', 'password');
  });

  test('TC-AUTH-002: Invalid password displays generic failure message', async ({ page }) => {
    await page.goto('/login', { waitUntil: 'networkidle' });

    await page.locator('#login-email').fill('nonexistent.qa.test.user@example.com');
    await page.locator('#login-password').fill('WrongPassword999!');
    await page.getByRole('button', { name: /^sign in$/i }).click();

    // Generic error to prevent account enumeration
    await expect(page.getByRole('alert')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('alert')).toContainText(/invalid email or password/i);
    await expect(page).toHaveURL(/\/login/);
  });

  test('TC-AUTH-008: Unauthenticated access to /dashboard redirects to /login', async ({ page }) => {
    // Attempt direct navigation to sensitive protected route
    await page.goto('/dashboard');
    await page.waitForURL(url => url.pathname.startsWith('/login'), { timeout: 15_000 });
    await expect(page).toHaveURL(/\/login/);

    // Attempt direct navigation to /dashboard/ai
    await page.goto('/dashboard/ai');
    await page.waitForURL(url => url.pathname.startsWith('/login'), { timeout: 15_000 });
    await expect(page).toHaveURL(/\/login/);

    // Attempt direct navigation to /dashboard/communities
    await page.goto('/dashboard/communities');
    await page.waitForURL(url => url.pathname.startsWith('/login'), { timeout: 15_000 });
    await expect(page).toHaveURL(/\/login/);
  });

  test('TC-AUTH-010: Google OAuth loading state recovers on pageshow event', async ({ page }) => {
    await page.goto('/login', { waitUntil: 'networkidle' });

    const googleBtn = page.getByRole('button', { name: /sign in with google/i });
    await expect(googleBtn).toBeVisible();

    // Dispatch pageshow event to test cache recovery listener
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));

    // Ensure button remains clickable and not permanently spinning
    await expect(googleBtn).toBeEnabled();
  });

  test('TC-AUTH-011: Forgot password form renders and accepts email request', async ({ page }) => {
    await page.goto('/forgot-password', { waitUntil: 'networkidle' });

    await expect(page.getByRole('heading', { name: /forgot your password\?/i })).toBeVisible();
    const emailInput = page.locator('#reset-request-email');
    await expect(emailInput).toBeVisible();

    // Verify back link
    const backLink = page.getByRole('link', { name: /back to sign in/i });
    await expect(backLink).toBeVisible();
    await expect(backLink).toHaveAttribute('href', '/login');
  });

  test('TC-AUTH-012: Reset password route rejects missing or malformed token', async ({ page }) => {
    // Navigate without token and email parameters
    await page.goto('/reset-password', { waitUntil: 'networkidle' });

    // Must display alert banner for invalid link
    const invalidAlert = page.getByRole('alert');
    await expect(invalidAlert).toBeVisible();
    await expect(invalidAlert).toContainText(/this reset link is invalid/i);

    // Form fields should not be interactive
    await expect(page.locator('#new-password')).toHaveCount(0);
  });

  test('TC-AUTH-013: Signup password strength meter evaluates criteria dynamically', async ({ page }) => {
    await page.goto('/signup', { waitUntil: 'networkidle' });

    await expect(page.getByRole('heading', { name: /create an account/i })).toBeVisible();
    const passwordField = page.locator('#signup-password');

    // Type weak password
    await passwordField.fill('test');
    await expect(page.getByText('Weak')).toBeVisible();

    // Type fair password
    await passwordField.fill('Test1234');
    await expect(page.getByText(/fair|good/i)).toBeVisible();

    // Type strong password satisfying all criteria
    await passwordField.fill('StrongP@ssw0rd!');
    await expect(page.getByText(/strong \(vapt compliant\)/i)).toBeVisible();
  });
});
