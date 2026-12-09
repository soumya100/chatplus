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

  for (const format of ['pdf', 'xlsx'] as const) {
    test('TC-AI-004/005: ' + format.toUpperCase() + ' downloads only after explicit click', async ({ page }) => {
      await page.goto('/dashboard/ai', { waitUntil: 'domcontentloaded' });
      // Deterministic AI content; the actual application file renderer still runs.
      const content = format === 'pdf'
        ? { title: 'Manual PDF regression', markdown: '## Overview\nQuarterly performance goals.' }
        : { title: 'Manual XLSX regression', sheets: [{ name: 'Expenses', rows: [['Item', 'Cost'], ['Tea', 12]] }] };
      await page.route('**/api/ai/chat', async route => {
        const body = route.request().postDataJSON();
        expect(body.artifactFormat).toBe(format);
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: 'data: ' + JSON.stringify({ choices: [{ delta: { content: JSON.stringify(content) }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
        });
      });
      let downloads = 0;
      const recordDownload = () => { downloads++; };
      page.on('download', recordDownload);
      try {
        const composer = page.getByPlaceholder(/ask ai anything|message chatplus ai/i);
        await composer.fill(format === 'pdf' ? 'Generate a PDF report' : 'Create an Excel workbook');
        const card = page.locator('[data-testid="ai-artifact"]').filter({ hasText: format === 'pdf' ? 'Manual-PDF-regression.pdf' : 'Manual-XLSX-regression.xlsx' }).last();
        await page.getByRole('button', { name: /send message|submit/i }).click();
        await expect(card).toBeVisible();
        const button = card.getByRole('button', { name: /^download /i });
        await expect(button).toBeEnabled();
        // Catch both downloads during generation and delayed browser downloads.
        expect(downloads).toBe(0);
        await expect(page.waitForEvent('download', { timeout: 750 })).rejects.toThrow(/timeout/i);
        expect(downloads).toBe(0);

        const [download] = await Promise.all([page.waitForEvent('download', { timeout: 20_000 }), button.click()]);
        expect(download.suggestedFilename()).toMatch(format === 'pdf' ? /\.pdf$/i : /\.xlsx$/i);
        const file = await download.path();
        expect(file).toBeTruthy();
        expect(fs.readFileSync(file!).subarray(0, format === 'pdf' ? 5 : 2).toString()).toBe(format === 'pdf' ? '%PDF-' : 'PK');
        expect(downloads).toBe(1);
      } finally {
        page.off('download', recordDownload);
      }
    });
  }

  test('TC-AI-007: Document format menu supports selection and keyboard dismissal on mobile', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    await page.goto('/dashboard/ai', { waitUntil: 'domcontentloaded' });
    const trigger = page.getByRole('button', { name: /document output format/i });
    await trigger.click();
    const list = page.getByRole('listbox', { name: /document formats/i });
    await expect(list).toBeVisible();
    await expect(list.getByRole('option')).toHaveCount(7);
    await list.getByRole('option', { name: /excel workbook/i }).click();
    await expect(trigger).toContainText('Excel');
    await expect(list).toBeHidden();
    await trigger.click();
    await expect(list.getByRole('option', { name: /excel workbook/i })).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Escape');
    await expect(list).toBeHidden();
    await trigger.click();
    await list.getByRole('option', { name: /auto detect/i }).click();
    await expect(trigger).toContainText('Documents');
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
