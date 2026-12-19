import { expect, test } from '@playwright/test';
import { useServerClock } from './helpers';

/**
 * The interview demo (CLAUDE.md "Demo mode"; ): a demo dispatcher signs in and,
 * with no new visible UI, the real overheat on EV-07 shows as the critical card on Command within
 * 60 s. EV-07 is kept on delivery trips in DEMO_MODE, so the auto-inject always finds it driving.
 * Runs first in every browser project; the e2e stack's test-only control port runs the real daily
 * demo reset first, so each project starts from a clean demo state.
 */
const CONTROL = 'http://127.0.0.1:4101';

test.describe('Interview demo', () => {
  test('a demo dispatcher signs in: the EV-07 overheat is the critical card on Command within 60 s', { tag: '@mobile' }, async ({ page, request }) => {
    test.setTimeout(150_000);
    const reset = await request.post(`${CONTROL}/demo-reset`);
    expect(reset.status(), await reset.text()).toBe(200);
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
