import { test, expect } from '@playwright/test';

test('runs on its own', async ({ page }) => {
  await page.goto('/');
});

test.skip('skips itself', async ({ page }) => {
  await page.goto('/');
});

test.describe.skip('Checkout', () => {
  test('pays by card', async ({ page }) => {
    await page.goto('/checkout');
  });

  test.describe('with a coupon', () => {
    test('applies the coupon', async ({ page }) => {
      await page.goto('/checkout?coupon=SAVE10');
    });
  });
});

test.describe.fixme('Search', () => {
  test('finds a product', async ({ page }) => {
    await page.goto('/search?q=boots');
  });
});

test.describe('Mobile menu', () => {
  test.skip(({ isMobile }) => !isMobile, 'Mobile only');

  test('opens the menu', async ({ page }) => {
    await page.getByRole('button', { name: 'Menu' }).click();
  });
});

test.describe('Firefox only', () => {
  test.beforeEach(async ({ browserName }) => {
    test.skip(browserName !== 'firefox', 'Firefox only');
  });

  test('prints the page', async ({ page }) => {
    await page.goto('/print');
  });

  test.describe.skip('Archived', () => {
    test('lists archived orders', async ({ page }) => {
      await page.goto('/orders?archived=1');
    });
  });
});

test.describe('Profile', () => {
  test('edits the name', async ({ page }) => {
    await page.goto('/profile');
  });
});
