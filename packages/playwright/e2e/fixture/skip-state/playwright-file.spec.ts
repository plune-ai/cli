import { test } from '@playwright/test';

test.skip(({ browserName }) => browserName === 'webkit', 'Not on WebKit');

test('uploads a file', async ({ page }) => {
  await page.goto('/upload');
});

test.describe.skip('Drag and drop', () => {
  test('drops a file', async ({ page }) => {
    await page.goto('/upload');
  });
});
