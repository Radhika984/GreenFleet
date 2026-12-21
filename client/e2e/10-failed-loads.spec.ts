import { expect } from '@playwright/test';
import { failUntilTryAgain, HEIGHT, layoutChecks, signInDemo, test, useServerClock, WIDTHS } from './helpers';

/**
 * Phase 11: a failed load says so in the design's error box, "Try again" recovers, and the state keeps the
 * layout at every width. (Login, Incidents, Fleet and Charging hubs: in their own specs.)
 */
const LOADS: { name: string; path: string; api: string; text: string | RegExp; role?: 'driver' }[] = [
  { name: 'Command queue', path: '/command', api: '**/api/incidents/attention', text: "Couldn't load the queue." },
  { name: 'Vehicle', path: '/vehicles/EV-05', api: '**/api/vans/EV-05', text: "Couldn't load this vehicle." },
  { name: 'Vehicle trips', path: '/vehicles/EV-05?tab=trips', api: '**/api/vans/EV-05/trips', text: "Couldn't load today's trips." },
  { name: 'Charging plan', path: '/charging', api: '**/api/charging/plan', text: /^Couldn't load / },
  { name: 'Sustainability', path: '/sustainability', api: '**/api/carbon?**', text: "Couldn't load the sustainability figures." },
  { name: 'Alert rules', path: '/settings/alert-rules', api: '**/api/rules', text: "Couldn't load these settings." },
  { name: 'Integrations', path: '/settings/integrations', api: '**/api/integrations', text: "Couldn't load these settings." },
  { name: 'Driver app', path: '/driver', api: '**/api/driver/state', text: /^Can't reach GreenFleet right now/, role: 'driver' },
];

for (const l of LOADS) {
  test(`${l.name}: a failed load says so at every width, and Try again recovers`, async ({ page }) => {
    await signInDemo(page, l.role ?? 'dispatcher');
    await useServerClock(page);
    await failUntilTryAgain(page, l.api);
    await page.goto(l.path);
    const message = page.getByText(l.text);
    await expect(message).toBeVisible();
    for (const w of WIDTHS) {
      await page.setViewportSize({ width: w, height: HEIGHT[w]! });
      await expect(message).toBeVisible();
      await layoutChecks(page, w);
    }
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(message).toHaveCount(0);
  });
}
