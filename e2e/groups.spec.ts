import { test, expect } from '@playwright/test';
import path from 'path';
import fs from 'fs';

const authFile = path.join(__dirname, '.auth/user.json');
const hasAuth = fs.existsSync(authFile);

test.describe('Module F & G: Groups, Communities & Form Boundaries', () => {

  test('TC-GRP-004: Direct access to unauthorized group chat returns 404 or redirects to login', async ({ page }) => {
    // Attempt direct access to arbitrary group
    await page.goto('/dashboard/chats/group--unauthorized-group-qa-test');

    const isLogin = page.url().includes('/login');
    const isNotFound = await page.getByText(/could not find requested resource|not found|404/i).isVisible();
    expect(isLogin || isNotFound).toBe(true);
  });

  test.describe('Authenticated Group & Modal Interactions', () => {
    test.skip(!hasAuth, 'Skipping authenticated group tests: QA credentials not provided');
    test.use({ storageState: hasAuth ? authFile : undefined });

    test('TC-FRM-001: Add Friend dialog boundary validation', async ({ page }) => {
      await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });

      // Open Add Friend dialog
      const addFriendBtn = page.getByRole('button', { name: /add friend/i });
      await addFriendBtn.click();

      await expect(page.getByRole('heading', { name: /add a friend/i })).toBeVisible();
      const input = page.getByRole('textbox', { name: /search users by name/i });
      await input.fill(' ');
      await expect(page.getByRole('region', { name: 'User search results' })).toContainText('Type at least 1 character');
      await input.press('Escape');
      await expect(input).toBeHidden();
    });

    test('TC-GRP-001: Create Group modal opens and requires name', async ({ page }) => {
      await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });

      // Open Create Group modal
      const createGroupBtn = page.getByRole('button', { name: /create group/i });
      await createGroupBtn.click();

      // Verify modal elements
      await expect(page.getByRole('heading', { name: /create new group|create group/i })).toBeVisible();
      const dialog = page.getByRole('dialog');
      const input = dialog.getByRole('textbox', { name: 'Group Name' });
      const submit = dialog.getByRole('button', { name: 'Create Group', exact: true });
      await input.fill('   ');
      await expect(submit).toBeDisabled();
      await input.fill('QA draft');
      await expect(submit).toBeEnabled();
      const member = dialog.locator('button[aria-pressed]').first();
      if (await member.count()) {
        await member.focus();
        await member.press('Space');
        await expect(member).toHaveAttribute('aria-pressed', 'true');
        await member.press('Enter');
        await expect(member).toHaveAttribute('aria-pressed', 'false');
      }
      await dialog.getByRole('button', { name: 'Close create group dialog' }).click();
      await expect(dialog).toBeHidden();
    });
  });
});
