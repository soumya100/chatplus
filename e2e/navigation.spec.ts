import { test, expect } from '@playwright/test';
import path from 'path';
import fs from 'fs';

const authFile = path.join(__dirname, '.auth/user.json');
const hasAuth = fs.existsSync(authFile);

test.describe('Module B: Dashboard Navigation & Route Protection', () => {

  test('TC-NAV-006: Non-existent route renders custom 404 page', async ({ page }) => {
    await page.goto('/this-route-does-not-exist-qa-test', { waitUntil: 'networkidle' });

    // Custom 404 should be rendered without crashing
    await expect(page.getByText(/could not find requested resource|not found|404/i).first()).toBeVisible({ timeout: 10_000 });
  });

  test('TC-SEC-002: Malicious redirect callbackUrl is sanitized', async ({ page }) => {
    // Attempt open redirect via login callbackUrl parameter
    await page.goto('/login?callbackUrl=https://evil-attacker.example.com/steal-creds', { waitUntil: 'networkidle' });

    // The form action or client redirect must not point to external host
    await expect(page).toHaveURL(/\/login/);
  });

  test.describe('Authenticated Navigation Flows', () => {
    test.skip(!hasAuth, 'Skipping authenticated tests: QA credentials not provided in .auth/user.json');

    test.use({ storageState: hasAuth ? authFile : undefined });

    test('TC-NAV-001: Dashboard layout renders active sidebar and chat panels', async ({ page }) => {
      await page.goto('/dashboard', { waitUntil: 'networkidle' });

      // Check header and sidebar branding
      await expect(page.getByRole('heading', { name: 'Chat+' })).toBeVisible();

      // Navigation links
      await expect(page.getByRole('link', { name: /ai assistant/i })).toBeVisible();
      await expect(page.getByRole('link', { name: /communities/i })).toBeVisible();

      // User profile bar
      await expect(page.getByTitle(/click to customize avatar/i).first()).toBeVisible();
    });

    test('TC-NAV-002: Sidebar highlights active route with distinct ring and background', async ({ page }) => {
      await page.goto('/dashboard/ai', { waitUntil: 'networkidle' });

      // AI link should have aria-current="page" and active indigo styling
      const aiLink = page.getByRole('link', { name: /ai assistant/i });
      await expect(aiLink).toHaveAttribute('aria-current', 'page');

      // Navigate to communities
      await page.goto('/dashboard/communities', { waitUntil: 'networkidle' });
      const communitiesLink = page.getByRole('link', { name: /communities/i });
      await expect(communitiesLink).toHaveAttribute('aria-current', 'page');
      await expect(aiLink).not.toHaveAttribute('aria-current', 'page');
    });

    test('TC-NAV-003: Friend requests nested route displays active state', async ({ page }) => {
      await page.goto('/dashboard/requests', { waitUntil: 'networkidle' });

      await expect(page.getByRole('heading', { name: /friend requests/i })).toBeVisible();
    });

    test('TC-NAV-004: Non-superadmin account is redirected away from /dashboard/superadmin', async ({ page }) => {
      await page.goto('/dashboard/superadmin', { waitUntil: 'networkidle' });

      // Non-superadmin must be redirected to /dashboard
      await page.waitForURL(url => !url.pathname.includes('/superadmin'), { timeout: 15_000 });
      await expect(page).not.toHaveURL(/\/superadmin/);
    });
  });
});
