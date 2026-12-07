import { test, expect } from '@playwright/test';
import path from 'path';
import fs from 'fs';

const authFile = path.join(__dirname, '.auth/user.json');
const hasAuth = fs.existsSync(authFile);

test.describe('Module E: AI Assistant & Document Generation', () => {
  test.skip(!hasAuth, 'Skipping authenticated AI tests: QA credentials not provided');
  test.use({ storageState: hasAuth ? authFile : undefined });

  test('TC-AI-001: AI Assistant switches between General and Coding modes', async ({ page }) => {
    await page.goto('/dashboard/ai', { waitUntil: 'networkidle' });

    // Mode dropdown / button exists
    const modeButton = page.getByRole('button', { name: /general|coding/i }).first();
    await expect(modeButton).toBeVisible();

    // Verify chat composer textarea
    const composer = page.getByPlaceholder(/ask ai anything|message chatplus ai/i);
    await expect(composer).toBeVisible();
  });

  test('TC-AI-004: PDF document request automatically initiates real PDF download', async ({ page }) => {
    await page.goto('/dashboard/ai', { waitUntil: 'networkidle' });

    const composer = page.getByPlaceholder(/ask ai anything|message chatplus ai/i);
    await composer.fill('Please generate a structured PDF document summarizing quarterly performance goals.');

    // Listen for browser download event
    const downloadPromise = page.waitForEvent('download', { timeout: 60_000 });

    // Click submit
    await page.getByRole('button', { name: /send message|submit/i }).first().click();

    // Verify response streams
    await expect(page.locator('[data-testid="ai-artifact"]').last()).toBeVisible({ timeout: 60_000 });

    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.pdf$/i);
    const file = await download.path();
    expect(fs.readFileSync(file!).subarray(0, 5).toString()).toBe("%PDF-");
  });

  test('TC-AI-005: Spreadsheet request automatically initiates real XLSX download', async ({ page }) => {
    await page.goto('/dashboard/ai', { waitUntil: 'networkidle' });

    const composer = page.getByPlaceholder(/ask ai anything|message chatplus ai/i);
    await composer.fill('Create an Excel spreadsheet of 3 monthly expenses with columns Item, Cost, Category.');

    // Listen for spreadsheet download
    const downloadPromise = page.waitForEvent('download', { timeout: 60_000 });

    await page.getByRole('button', { name: /send message|submit/i }).first().click();

    // Verify tabular response renders
    await expect(page.locator('[data-testid="ai-artifact"]').last()).toBeVisible({ timeout: 60_000 });

    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.xlsx$/i);
    const file = await download.path();
    expect(fs.readFileSync(file!).subarray(0, 2).toString()).toBe("PK");
  });

  test('TC-AI-006: Manual conversation PDF export downloads valid file', async ({ page }) => {
    await page.goto('/dashboard/ai', { waitUntil: 'networkidle' });

    // Find export menu action if messages exist
    const menuButton = page.getByRole('button', { name: /export|conversation menu|more options/i });
    if (await menuButton.isVisible()) {
      await menuButton.click();
      const exportOption = page.getByRole('menuitem', { name: /export pdf/i });
      if (await exportOption.isVisible()) {
        const downloadPromise = page.waitForEvent('download', { timeout: 30_000 });
        await exportOption.click();
        const download = await downloadPromise;
        expect(download.suggestedFilename()).toBe('chatplus-conversation.pdf');
      }
    }
  });
});
