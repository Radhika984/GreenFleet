import { expect } from '@playwright/test';
import { useServerClock, test } from './helpers';

/**
 * The interview demo (CLAUDE.md "Demo mode"; ): a demo dispatcher signs in and,
 * with no new visible UI, the real overheat on EV-07 shows as the critical card on Command within
 * 60 s. EV-07 is kept on delivery trips in DEMO_MODE, so the auto-inject always finds it driving.
 * Runs first in every browser project, from a clean van state as every test does (helpers.ts).
 */

test.describe('Interview demo', () => {
  test('a demo dispatcher signs in: the EV-07 overheat is the critical card on Command within 60 s', { tag: '@mobile' }, async ({ page }) => {
    test.setTimeout(150_000);
    await useServerClock(page);
    await page.goto('/login');
    await page.getByRole('button', { name: 'As a dispatcher' }).click();
    const t0 = Date.now();
    await expect(page).toHaveURL(/\/command$/);
    const critical = page.locator('article[data-card]').filter({ hasText: 'Critical · Battery overheating' }).filter({ hasText: 'EV-07' });
    await expect(critical).toBeVisible({ timeout: 60_000 });
    console.info(`[demo] EV-07 critical card ${((Date.now() - t0) / 1000).toFixed(1)} s after sign-in`);
    await expect(page.locator('[data-critical] text', { hasText: 'EV-07 ·' })).toHaveText(/^EV-07 · \d+\.\d°C$/);
  });
});
