import { expect, test } from '@playwright/test';

test('demo checkout fixture exposes the seeded pricing bug', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('coupon-input').fill('FULL100_MINUS20');
  await page.getByTestId('preview-button').click();

  await expect(page.getByTestId('final-price')).toContainText('75.00');
  await expect(page.getByTestId('formula')).toContainText('originalPrice * memberRate - couponDiscount');
});
