import { expect, type Browser, type Locator, type Page } from '@playwright/test';
import { CONTROL, compareWithDesign, demoReset, incidentDetail, layoutChecks, shot, signInDemo, useServerClock, test, type Region } from './helpers';

/**
 * Driver app (Driver.dc.html; screenshots 22–25) for the demo driver (EV-07) on the live fleet: a real
 * overheat, the acknowledgement, the drops, a message, a report, and the dispatcher's read-only view.
 */

const G = '7-driver';
const VAN = 'EV-07';
interface State { pendingPushId: string | null; navigating: unknown; alert: unknown; route: { paths: [number, number][][]; distanceM: number } | null; position: { x: number; y: number; status: string } | null; timeScale: number }
const get = async <T>(page: Page, path: string) => (await (await page.request.get(`/api${path}`)).json()) as T;
const rect = async (l: Locator) => (await l.first().boundingBox())!;

/** A dispatcher in a browser context of their own, beside the driver. */
async function dispatcher(browser: Browser): Promise<Page> {
  const p = await (await browser.newContext()).newPage();
  await signInDemo(p, 'dispatcher');
  return p;
}
async function openDriver(page: Page, width = 390, height = 844) {
  await page.setViewportSize({ width, height });
  await signInDemo(page, 'driver');
  await useServerClock(page);
  await page.goto('/driver');
  await expect(page.locator('.dr-name')).toContainText(VAN);
  await page.evaluate(() => document.fonts.ready.then(() => true));
}

/** EV-07 overheats for real. If it stands still, the request makes it leave on its next trip, and the fault starts as it drives. */
async function overheatEv07(d: Page): Promise<string> {
  await demoReset(d);
  const r = await d.request.post('/api/demo/inject', { data: { vanCode: VAN } });
  expect([200, 202], await r.text()).toContain(r.status());
  let code = '';
  await expect.poll(async () => {
    for (const it of (await get<{ items: { code: string; kind: string }[] }>(d, '/incidents?state=open')).items.filter((x) => x.kind === 'battery_heat')) {
      const i = await incidentDetail(d, it.code);
      if (i.vanId === VAN && i.injected && i.reroute?.routeId) code = i.code;
    }
    return code;
  }, { timeout: 240_000, intervals: [250] }).not.toBe('');
  return code;
}

/** Each part of the phone at the design's own place (the canvas is 700 × 912 with the phone at 155 / 34). */
const at = (name: string, b: { y: number; height: number }, designY: number, height = b.height): Region => ({ name, x: 156, y: b.y - 2, width: 388, height: height + 4, dy: designY - b.y });
const frame: Region[] = [{ name: 'canvas and header', x: 0, y: 0, width: 700, height: 92 }, { name: 'left ground', x: 0, y: 92, width: 154, height: 820 }, { name: 'right ground', x: 548, y: 92, width: 152, height: 820 }, { name: 'tabs', x: 156, y: 812, width: 388, height: 64 }];

test.describe('Driver app (22–25)', () => {
  test.afterAll(async ({ request }) => { await request.post(`${CONTROL}/pace?on=1`); });

  test('matches 22 and 23: the hot battery, the route to the charger, and Start navigation confirms it', async ({ page, browser }, info) => {
    test.setTimeout(360_000);
    const d = await dispatcher(browser);
    expect((await d.request.post(`${CONTROL}/pace?on=0`)).status()).toBe(200); // real time: the van needs minutes to arrive
    await openDriver(page, 700, 912);
    const code = await overheatEv07(d);
    const start = page.getByRole('button', { name: 'Start navigation' });
    await expect(start).toBeVisible({ timeout: 10_000 });
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Battery running hot');
    await expect(alert).toContainText(/(Head to (?!Return).+|Return to the depot) now\./);
    const masks = [page.locator('.dr-map')];
    const parts = async (): Promise<Region[]> => [
      ...frame,
      at('alert top', await rect(alert), 95, 40),
      at('tiles', await rect(page.locator('.dr-tiles')), 483),
      at('Call dispatch', await rect(page.getByRole('link', { name: 'Call dispatch' })), 622),
    ];
    await expect(page.locator('.dr-map svg[data-settled]')).toBeAttached({ timeout: 10_000 }); // the map has framed the new route
    await shot(page, G, 'driver-now');
    await compareWithDesign(page, info, '22-driver-now.png', { regions: [...(await parts()), at('Start navigation', await rect(start), 554)], masks, maxRatio: 0.01 });
    expect((await get<State>(page, '/driver/state')).pendingPushId, 'still waiting for the driver').not.toBeNull();
    await start.click();
    await expect(page.getByText(/^Navigating( · arrive \d\d:\d\d)?$/)).toBeVisible();
    await expect(start).toHaveCount(0);
    await expect(page.locator('.dr-map svg[data-settled]')).toBeAttached({ timeout: 10_000 }); // the map has framed the new route
    await shot(page, G, 'driver-navigating');
    await compareWithDesign(page, info, '23-driver-navigating.png', { regions: [...(await parts()), at('Navigating', await rect(page.locator('.dr-ok')), 554)], masks, maxRatio: 0.01 });
    // The acknowledgement is on the incident; when the incident closes, the alert goes.
    expect((await incidentDetail(d, code)).facts.ackMs, 'a measured acknowledgement').not.toBeNull();
    await demoReset(d);
    await expect(alert).toHaveCount(0, { timeout: 15_000 });
    await d.context().close();
  });

  test('matches 24 and 25: today\'s drops from the simulator, and the van', async ({ page }, info) => {
    await openDriver(page, 700, 912);
    await page.getByRole('button', { name: 'Today' }).click();
    const t = await get<{ done: number; total: number; items: { kind: string }[] }>(page, '/driver/today');
    await expect(page.getByText(/^\d+ of \d+ done$/)).toHaveText(`${t.done} of ${t.total} done`);
    await expect(page.locator('.dr-row')).toHaveCount(t.items.length);
    const card = page.locator('.dr-card');
    await shot(page, G, 'driver-today');
    await compareWithDesign(page, info, '24-driver-today.png', { regions: [...frame, at('progress', await rect(card), 95, 34)], maxRatio: 0.01 });

    await page.getByRole('button', { name: 'My van' }).click();
    await expect(page.getByText('Battery health')).toBeVisible();
    await expect(card).toContainText(/Charge\d+% · \d+ km/);
    await shot(page, G, 'driver-my-van');
    const report = page.getByRole('button', { name: 'Report a problem' });
    await compareWithDesign(page, info, '25-driver-my-van.png', { regions: [...frame, at('van card', await rect(card), 95, 40), at('Report a problem', await rect(report), 300)], maxRatio: 0.01 });
  });

  test('a dispatcher\'s message appears at once and a tap marks it read; a report becomes an incident', async ({ page, browser }) => {
    const d = await dispatcher(browser);
    await openDriver(page);
    const text = `Gate 2 is closed, use gate 3 (${Date.now() % 100000})`;
    expect((await d.request.post('/api/messages', { data: { vanCode: VAN, text } })).status()).toBeLessThan(300);
    const msg = page.getByRole('button', { name: /Message from/ }).filter({ hasText: text });
    await expect(msg).toBeVisible();
    await shot(page, G, 'driver-message-390');
    await msg.click();
    await expect(msg).toHaveCount(0);

    await page.getByRole('button', { name: 'My van' }).click();
    await page.getByRole('button', { name: 'Report a problem' }).click();
    await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
    await page.getByLabel('Type of problem').selectOption('Tyre or brakes');
    const note = `Rear left tyre looks soft (${Date.now() % 100000})`;
    await page.getByLabel('What happened').fill(note);
    await shot(page, G, 'driver-report-390');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByText('Sent · dispatch has it')).toBeVisible();
    await shot(page, G, 'driver-report-sent-390');
    const open = (await get<{ items: { code: string; kind: string; vanId?: string }[] }>(d, '/incidents?state=open')).items.filter((x) => x.kind === 'driver_report');
    const details = await Promise.all(open.map((x) => incidentDetail(d, x.code)));
    expect(details.some((x) => x.vanId === VAN && JSON.stringify(x).includes(note))).toBe(true);
    await d.context().close();
  });

  test('read-only for a dispatcher: nothing can be confirmed or reported, Back returns to the van', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await signInDemo(page, 'dispatcher');
    await useServerClock(page);
    await page.goto('/driver?van=EV-12');
    await expect(page.locator('.dr-name')).toContainText('EV-12');
    await expect(page.getByRole('link', { name: 'Call dispatch' })).toHaveAttribute('href', 'tel:+911200000000');
    await page.getByRole('button', { name: 'My van' }).click();
    await expect(page.getByRole('button', { name: 'Report a problem' })).toBeDisabled();
    await shot(page, G, 'driver-read-only-1440');
    await page.getByRole('link', { name: 'Back' }).click();
    await expect(page).toHaveURL(/\/vehicles\/EV-12$/);
    await page.goto('/driver');
    await expect(page).toHaveURL(/\/command$/);
  });

  test('Sign out ends the driver\'s session; a dispatcher page sends a driver to their app', async ({ page }) => {
    await openDriver(page);
    await page.goto('/fleet');
    await expect(page).toHaveURL(/\/driver$/);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login$/);
    expect((await page.request.get('/api/driver/state')).status()).toBe(401);
  });
});

for (const [width, height] of [[390, 844], [768, 1024], [1440, 900]] as const) {
  test(`layout at ${width} px: every tab, no overflow, overlap or clipped text${width < 1024 ? ', 44 px touch targets' : ''}${width === 390 ? ' @mobile' : ''}`, async ({ page }) => {
    await openDriver(page, width, height);
    for (const tab of ['Now', 'Today', 'My van']) {
      await page.getByRole('button', { name: tab, exact: true }).click();
      await expect(page.getByText('Loading…')).toHaveCount(0);
      await layoutChecks(page, width);
      if (width === 390) await shot(page, G, `driver-${tab.toLowerCase().replace(' ', '-')}-390`);
    }
  });
}
