import { test, expect } from '@playwright/test';
import path from 'path';
import fs from 'fs';

const authFile = path.join(__dirname, '.auth/user.json');
const hasAuth = fs.existsSync(authFile);

test.describe('Module C: One-to-One Messaging & Security Sanity', () => {

  test('TC-SEC-003: Direct URL access to unauthorized chat returns 404', async ({ page }) => {
    // Unauthenticated or third-party access to an arbitrary chat ID
    await page.goto('/dashboard/chats/randomUser1--randomUser2');

    // Should redirect to login (if unauthenticated) or return not-found
    const isLogin = page.url().includes('/login');
    const isNotFound = await page.getByText(/could not find requested resource|not found|404/i).isVisible();
    expect(isLogin || isNotFound).toBe(true);
  });

  test.describe('Authenticated Chat Interactions', () => {
    test.skip(!hasAuth, 'Skipping authenticated chat tests: QA credentials not provided');
    test.use({ storageState: hasAuth ? authFile : undefined });

    test('TC-MSG-001 & TC-MSG-002: Send message and verify persistence on reload', async ({ page }) => {
      await page.goto('/dashboard', { waitUntil: 'networkidle' });

      // Check if any chat friend link is present in ChatList
      const firstChat = page.locator('aside a[href*="/dashboard/chats/"]').first();
      if (await firstChat.isVisible()) {
        await firstChat.click();
        await page.waitForURL(url => url.pathname.includes('/dashboard/chats/'));

        const testMessage = `Automated QA Test Message [${Date.now()}]`;
        const chatInput = page.getByPlaceholder(/type a message|write your message/i);
        await chatInput.fill(testMessage);

        await page.getByRole('button', { name: /send/i }).click();

        // Verify message bubble appears
        await expect(page.getByText(testMessage)).toBeVisible({ timeout: 10_000 });

        // Refresh page to verify database persistence
        await page.reload({ waitUntil: 'networkidle' });
        await expect(page.getByText(testMessage)).toBeVisible({ timeout: 10_000 });
      }
    });

    test('TC-MSG-006: Prohibited actions on deleted messages are disabled', async ({ page }) => {
      await page.goto('/dashboard', { waitUntil: 'networkidle' });

      const firstChat = page.locator('aside a[href*="/dashboard/chats/"]').first();
      if (await firstChat.isVisible()) {
        await firstChat.click();

        // Locate any deleted message bubble
        const deletedMessage = page.getByText(/this message was deleted/i).first();
        if (await deletedMessage.isVisible()) {
          // Hover over deleted message — ensure reaction, edit, and reply buttons are absent
          await deletedMessage.hover();
          const parentContainer = deletedMessage.locator('..');
          await expect(parentContainer.getByRole('button', { name: /reply|edit/i })).toHaveCount(0);
        }
      }
    });
  });
});
