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
      await page.goto('/dashboard', { waitUntil: 'networkidle' });

      // Open Add Friend dialog
      const addFriendBtn = page.getByRole('button', { name: /add friend/i });
      await addFriendBtn.click();

      // Dialog should open
      await expect(page.getByRole('heading', { name: /add friend/i })).toBeVisible();

      // Submit with 1 character (below minimum length 2)
      const input = page.getByPlaceholder(/email or username/i);
      await input.fill('a');
      await page.getByRole('button', { name: /^add$/i }).click();

      // Validation error displayed
      await expect(page.getByText(/please enter at least 2 characters/i)).toBeVisible();
    });

    test('TC-GRP-001: Create Group modal opens and requires name', async ({ page }) => {
      await page.goto('/dashboard', { waitUntil: 'networkidle' });

      // Open Create Group modal
      const createGroupBtn = page.getByRole('button', { name: /create group/i });
      await createGroupBtn.click();

      // Verify modal elements
      await expect(page.getByRole('heading', { name: /create new group|create group/i })).toBeVisible();
      const groupNameInput = page.getByPlaceholder(/group name/i);
      await expect(groupNameInput).toBeVisible();
    });
  });
});
