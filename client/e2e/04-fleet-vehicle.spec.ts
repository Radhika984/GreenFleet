import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { compareWithDesign, demoReset, HEIGHT, layoutChecks, overheat, shot, signInDemo, useServerClock, WIDTHS, type Region } from './helpers';

/**
 * Fleet and Vehicle (Fleet.dc.html, Vehicle.dc.html; screenshots 09–15) on the live simulated fleet:
 * the roster, the table and its controls, Add vehicle; then a van with a real injected overheat, its
 * pack at 1 Hz, health, temperature, trips and a real work order.
 */

interface VanRow { code: string; plate: string; status: string; driver: string | null; stale: boolean }
const G = '4-fleet-vehicle';
const vans = async (page: Page) => (await (await page.request.get('/api/vans')).json()) as VanRow[];
const box = async (page: Page, sel: string) => (await page.locator(sel).first().boundingBox())!;

async function signIn(page: Page, width: number, height = HEIGHT[width]!) {
  await page.setViewportSize({ width, height });
  await signInDemo(page, 'dispatcher');
  await useServerClock(page);
}

async function openFleet(page: Page, width = 1440, height?: number) {
  await signIn(page, width, height);
  await page.goto('/fleet');
  await expect(page.getByTestId('roster').getByRole('link').first()).toBeVisible();
  await expect(page.locator('.gf-table tbody tr')).toHaveCount(12);
  await page.evaluate(() => document.fonts.ready.then(() => true));
}

/**
 * What 09–11 fix on Fleet; van colours, pills and charge bars follow the live fleet and are masked.
 * IBM Plex lines are 1–2 px taller than the screenshots' system font, so each part has its own offset.
 */
async function fleetRegions(page: Page, footY: number): Promise<Region[]> {
  const hero = await box(page, '.gf-dark-hero');
  const btn = (await page.getByRole('button', { name: 'Export CSV' }).boundingBox())!;
  const card = await box(page, 'section[aria-label="Vehicles"]');
  const foot = await box(page, 'section[aria-label="Vehicles"] > div:last-child');
  expect(Math.abs(hero.height - 262), 'hero height').toBeLessThanOrEqual(10);
  expect(Math.abs(foot.y - card.y - (footY - 296)), 'rows are as high as the design').toBeLessThanOrEqual(3);
  return [
    { name: 'sidebar', x: 0, y: 0, width: 233, height: 430 },
    { name: 'hero top', x: 233, y: 0, width: 780, height: 100 },
    { name: 'hero buttons', x: btn.x - 8, y: btn.y - 6, width: 1440 - btn.x + 8, height: btn.height + 12, dy: 51 - btn.y },
    { name: 'hero bottom', x: 233, y: hero.y + hero.height - 40, width: 1207, height: 48, dy: 280 - hero.y - hero.height },
    { name: 'tabs, search and table head', x: 233, y: card.y - 4, width: 1207, height: 110, dy: 296 - card.y },
    { name: 'pages', x: 233, y: foot.y, width: 1207, height: foot.height + 8, dy: footY - foot.y },
  ];
}
const fleetMasks = (page: Page) => [page.getByTestId('roster').locator('a'), page.getByTestId('legend'), page.locator('.gf-search-field input'), page.locator('.gf-search-field svg')];

test.describe('Fleet (09–11)', () => {
  test('matches 09: every van in the roster and the table, the counts agree, pages of 12', async ({ page }, info) => {
    await signIn(page, 1440, 1200);
    await demoReset(page); // vans added by an earlier run are removed
    await openFleet(page, 1440, 1200);
    const all = await vans(page);
    expect(all).toHaveLength(30);
    await expect(page.getByTestId('roster').getByRole('link')).toHaveCount(30);
    const legend = await page.getByTestId('legend').locator('.mono').allTextContents();
    expect(legend.slice(0, 5).reduce((a, n) => a + Number(n), 0), 'the legend counts every van once').toBe(30);
    const tab = async (name: string) => Number((await page.getByRole('tab', { name }).locator('.mono').textContent())!);
    expect(await tab('All')).toBe(30);
    expect((await tab('On the road')) + (await tab('Charging')) + (await tab('At depot'))).toBe(30);
    await expect(page.getByText('Showing 12 of 30')).toBeVisible();
    await shot(page, G, 'fleet-1440');
    await compareWithDesign(page, info, '09-fleet.png', { regions: await fleetRegions(page, 1039), masks: fleetMasks(page), maxRatio: 0.01 });
    // Three pages: 12 + 12 + 6, every van once.
    const codes = async () => page.locator('.gf-table tbody a').allTextContents();
    const seen = await codes();
    await expect(page.getByRole('button', { name: 'Previous' })).toBeDisabled();
    await page.getByRole('button', { name: 'Next' }).click();
    seen.push(...(await codes()));
    await page.getByRole('button', { name: 'Next' }).click();
    await expect(page.getByText('Showing 6 of 30')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Next' })).toBeDisabled();
    seen.push(...(await codes()));
    // A van can change rank between two pages (a new incident), so compare the size and the last page only.
    expect(seen).toHaveLength(30);
    await page.getByRole('button', { name: 'Previous' }).click();
    await expect(page.getByText('Showing 12 of 30')).toBeVisible();
  });

  test('matches 10 and 11: Needs attention, then a search inside it', async ({ page }, info) => {
    test.setTimeout(300_000);
    await signIn(page, 1440, 1200);
    const inc = await overheat(page);
    await openFleet(page, 1440, 1200);
    const driver = (await vans(page)).find((v) => v.code === inc.vanId)!.driver!;
    await page.getByRole('tab', { name: 'Needs attention' }).click();
    const rows = page.locator('.gf-table tbody tr');
    await expect(rows.first()).toContainText(inc.vanId); // the critical van leads
    await expect(rows.first()).toContainText('Overheating');
    for (const t of await rows.locator('td:nth-child(2)').allTextContents()) expect(['Ready', 'On route', 'Charging']).not.toContain(t);
    await expect(page.getByTestId('roster').locator(`a[href="/vehicles/${inc.vanId}"]`)).toHaveAttribute('data-status', 'critical');
    await shot(page, G, 'fleet-needs-attention-1440');
    // 10 and 11 draw Next as active with one page only; ours is disabled there (design-lock), so its text is masked with the rest.
    const n = await rows.count();
    await compareWithDesign(page, info, '10-fleet-needs-attention.png', { regions: (await fleetRegions(page, 403 + 53 * n)).slice(0, 5), masks: fleetMasks(page), maxRatio: 0.01 });
    await page.getByLabel('Search vehicles').fill(driver);
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(driver);
    await expect(page.getByText('Showing 1 of 30')).toBeVisible();
    await shot(page, G, 'fleet-search-1440');
    await compareWithDesign(page, info, '11-fleet-search.png', { regions: await fleetRegions(page, 456), masks: fleetMasks(page), maxRatio: 0.01 });
    await page.getByLabel('Search vehicles').fill('no such van');
    await expect(page.getByText('No vehicles match “no such van”.')).toBeVisible();
  });

  test('Export CSV holds every van of the current filter, not only the page', async ({ page }) => {
    await openFleet(page);
    const download = async () => {
      const [d] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()]);
      expect(d.suggestedFilename()).toMatch(/^greenfleet-vehicles-2030-\d\d-\d\d\.csv$/);
      return readFileSync((await d.path())!, 'utf8').replace(/^\uFEFF/, '').trim().split('\r\n');
    };
    const all = await vans(page);
    const lines = await download();
    expect(lines[0]).toBe('Vehicle,Plate,Status,Driver,Charge (%),Range (km),Battery temp (°C),Battery health (%),Next service,Now');
    expect(lines).toHaveLength(all.length + 1);
    await page.getByLabel('Search vehicles').fill('EV-07');
    await expect(page.locator('.gf-table tbody tr')).toHaveCount(1);
    const one = await download();
    expect(one).toHaveLength(2);
    expect(one[1]).toContain(all.find((v) => v.code === 'EV-07')!.plate);
  });

  test('Add vehicle: a bad and a taken plate are refused, a good one joins the live fleet', async ({ page }) => {
    await openFleet(page);
    const all = await vans(page);
    await page.getByRole('button', { name: 'Add vehicle' }).click();
    const panel = page.getByRole('dialog', { name: 'Add a vehicle' });
    const save = panel.getByRole('button', { name: 'Save' });
    await expect(save).toBeDisabled();
    await panel.getByLabel('Plate').fill('nonsense');
    await save.click();
    await expect(panel.getByRole('alert')).toHaveText('Use a plate like UP16 EV 4821.');
    await panel.getByLabel('Plate').fill(all[0]!.plate);
    await save.click();
    await expect(panel.getByRole('alert')).toHaveText('That plate is already in the fleet.');
    await shot(page, G, 'fleet-add-vehicle-1440');
    await panel.getByLabel('Plate').fill('UP16 EV 9090');
    await save.click();
    await expect(panel.getByRole('status')).toContainText(/EV-\d+ added · at the depot/);
    await shot(page, G, 'fleet-vehicle-added-1440');
    await expect(page.getByTestId('roster').getByRole('link')).toHaveCount(all.length + 1);
    const code = /EV-\d+/.exec((await panel.getByRole('status').textContent())!)![0];
    // It really joins the simulation: it reports within seconds.
    await expect.poll(async () => (await vans(page)).find((v) => v.code === code)!.stale, { timeout: 30_000 }).toBe(false);
    await page.goto(`/vehicles/${code}`);
    await expect(page.locator('[data-module]')).toHaveCount(12);
    await demoReset(page);
    expect(await vans(page)).toHaveLength(30);
  });

  test('a failed load offers Try again and recovers; a roster tile opens its van', async ({ page }) => {
    await signIn(page, 1440);
    await page.route('**/api/vans', (r) => r.fulfill({ status: 500, body: '{}' }));
    await page.goto('/fleet');
    await expect(page.getByText("Couldn't load the vehicles.")).toBeVisible();
    await page.unroute('**/api/vans');
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.locator('.gf-table tbody tr')).toHaveCount(12);
    await page.getByTestId('roster').getByRole('link', { name: 'EV-05' }).click();
    await expect(page).toHaveURL(/\/vehicles\/EV-05$/);
    await expect(page.getByRole('heading', { name: 'EV-05', level: 1 })).toBeVisible();
  });
});

test.describe('Vehicle (12–15)', () => {
  test('matches 12–15: an overheating van, its trips, and a work order created from the incident', async ({ page }, info) => {
    test.setTimeout(300_000);
    await signIn(page, 1440, 920);
    const inc = await overheat(page);
    await page.goto(`/vehicles/${inc.vanId}`);
    await expect(page.getByTestId('van-status')).toContainText('Overheating');
    await expect(page.locator('[data-module]')).toHaveCount(12);
    // The pack: the injected module leads, blinks from 43 °C, and the readings move at 1 Hz.
    const hottest = page.getByText('Hottest module').locator('xpath=following-sibling::div[1]');
    await expect(page.locator('[data-part="hot"]')).toBeVisible();
    await expect(page.getByText(/^module 4/)).toBeVisible();
    const packText = () => page.locator('[data-module] text').allTextContents();
    const first = await packText();
    await expect.poll(async () => (await packText()).join() !== first.join(), { timeout: 10_000 }).toBe(true);
    expect(Number((await hottest.textContent())!.replace('°C', ''))).toBeGreaterThanOrEqual(43);
    await expect(page.getByRole('link', { name: `See incident ${inc.code}` })).toHaveAttribute('href', `/incidents/${inc.code}`);
    await expect(page.locator('[data-part="soh"]')).toBeVisible();
    await expect(page.locator('.gf-veh-chart circle')).toBeVisible(); // now; the line itself is tested below
    await expect(page.getByRole('region', { name: 'Incident history' }).getByRole('link').first()).toContainText(/Battery overheating\s*today/);
    await shot(page, G, 'vehicle-overview-1440');
    const hero = await box(page, '.gf-dark-hero');
    expect(Math.abs(hero.y - 163), 'the header is as high as the design (Plex lines are 1–2 px taller)').toBeLessThanOrEqual(6);
    const card = async (name: string) => (await page.locator('section.card', { has: page.getByRole('heading', { name }) }).boundingBox())!;
    const [health, temp, pred, hist] = [await card('Battery health'), await card('Battery temperature today'), await card('Predicted maintenance'), await card('Incident history')];
    await compareWithDesign(page, info, '12-vehicle-overview.png', {
      regions: [
        { name: 'sidebar', x: 0, y: 0, width: 233, height: 430 },
        { name: 'header and tabs', x: 233, y: 0, width: 1207, height: 158, dy: 163 - hero.y },
        { name: 'pack', x: hero.x, y: hero.y, width: hero.width, height: 210, dy: 163 - hero.y },
        { name: 'health head', x: health.x, y: health.y, width: health.width, height: 44, dy: 406 - health.y },
        { name: 'temperature head', x: temp.x, y: temp.y, width: temp.width, height: 44, dy: 617 - temp.y },
        { name: 'maintenance head', x: pred.x, y: pred.y, width: pred.width, height: 46, dy: 163 - pred.y },
        { name: 'history head', x: hist.x, y: hist.y, width: hist.width, height: 36, dy: 466 - hist.y },
      ],
      masks: [page.locator('[data-module]'), page.getByTestId('van-status')], maxRatio: 0.01,
    });

    await page.getByRole('tab', { name: 'Trips today' }).click();
    await expect(page).toHaveURL(/tab=trips$/);
    const trips = (await (await page.request.get(`/api/vans/${inc.vanId}/trips`)).json()) as { trips: unknown[] };
    expect(trips.trips.length).toBeGreaterThan(0);
    await expect(page.getByRole('region', { name: 'Trips today' }).locator('tbody')).toContainText('Reroute →');
    await shot(page, G, 'vehicle-trips-1440');
    await compareWithDesign(page, info, '13-vehicle-trips.png', { regions: [{ name: 'tabs and table head', x: 233, y: 95, width: 1207, height: 108, dy: 163 - hero.y }], maxRatio: 0.01 });

    await page.getByRole('button', { name: 'Create work order' }).click();
    const form = page.getByRole('region', { name: 'New work order' });
    await expect(form.getByLabel('Task')).toBeEnabled();
    await page.goto(`/vehicles/${inc.vanId}?tab=maintenance&incident=${inc.code}`); // the Incident page's button
    await expect(form.getByLabel('Task')).toHaveValue('Battery cooling system inspection');
    const code = /WO-\d{4}/.exec((await form.textContent())!)![0];
    await shot(page, G, 'vehicle-work-order-1440');
    const f = (await form.boundingBox())!;
    const orderRegions: Region[] = [{ name: 'tabs', x: 233, y: 95, width: 1207, height: 62, dy: 163 - f.y }, { name: 'form', x: f.x, y: f.y, width: f.width, height: 200, dy: 163 - f.y }];
    await compareWithDesign(page, info, '14-vehicle-work-order.png', { regions: orderRegions, masks: [form.locator('select')], maxRatio: 0.01 });
    await form.getByLabel('When').selectOption({ label: 'Tomorrow 08:00' });
    await form.getByRole('button', { name: 'Create work order' }).click();
    const strip = form.getByRole('status');
    await expect(strip).toHaveText(`${code} created · workshop and driver notified`);
    await expect(page.getByRole('region', { name: 'Work orders' }).locator('tbody tr').first()).toContainText(new RegExp(`${code}.*Sent to .* · .*Open`));
    await shot(page, G, 'vehicle-work-order-created-1440');
    const s = (await strip.boundingBox())!;
    await compareWithDesign(page, info, '15-vehicle-work-order-created.png', {
      regions: [orderRegions[0]!, { ...orderRegions[1]!, height: 190 }, { name: 'created', x: s.x, y: s.y, width: s.width, height: s.height, dy: 420 - s.y }],
      masks: [form.locator('select')], maxRatio: 0.01,
    });
  });

  test("Message driver sends; Driver's view opens that van's app; a recurring heat problem makes the cooling check due", async ({ page }) => {
    await signIn(page, 1440);
    // EV-07 has three heat events in the seeded last 30 days.
    await page.goto('/vehicles/EV-07');
    const predicted = page.locator('section', { has: page.getByRole('heading', { name: 'Predicted maintenance' }) });
    await expect(predicted.locator('div', { hasText: /^Battery cooling checkNow/ }).first()).toContainText(/heat event in 30 days/);
    await expect(page.getByText(/^module \d+ · cooling check due$/)).toBeVisible();
    await page.getByRole('tab', { name: 'Maintenance' }).click();
    await expect(page.getByRole('region', { name: 'New work order' }).getByLabel('Task')).toHaveValue('Battery cooling system inspection');
    await page.goto('/vehicles/EV-05');
    await expect(page.getByRole('link', { name: "Driver's view" })).toHaveAttribute('href', '/driver?van=EV-05');
    await page.getByRole('button', { name: 'Message driver' }).click();
    const panel = page.getByRole('dialog', { name: 'Message driver' });
    await panel.getByRole('textbox').fill('Please check the tyres before you leave.');
    await panel.getByRole('button', { name: 'Send' }).click();
    await expect(panel.getByRole('status')).toContainText(/Sent · \d\d:\d\d:\d\d/);
    await page.getByRole('button', { name: 'Create work order' }).click();
    await page.getByRole('region', { name: 'New work order' }).getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('main').getByRole('link', { name: 'Fleet', exact: true }).click();
    await expect(page).toHaveURL(/\/fleet$/);
  });

  test("today's temperature line grows with each real minute", async ({ page }) => {
    test.setTimeout(240_000);
    await signIn(page, 1440);
    await page.goto('/vehicles/EV-05');
    const points = async () => (await page.locator('[data-part="temp"]').evaluateAll((els) => els.map((e) => e.getAttribute('points')!.split(' ').length))).reduce((a, n) => a + n, 0);
    await expect.poll(points, { timeout: 200_000, intervals: [2_000] }).toBeGreaterThanOrEqual(3);
    await expect(page.locator('[data-part="temp"]').first()).toBeVisible();
  });

  test('an unknown van says so and leads back to the fleet', async ({ page }) => {
    await signIn(page, 1440);
    await page.goto('/vehicles/EV-99');
    await expect(page.getByRole('alert')).toHaveText('This vehicle was not found.');
    await page.getByRole('link', { name: 'All vehicles' }).click();
    await expect(page).toHaveURL(/\/fleet$/);
  });
});

for (const w of WIDTHS) {
  test(`layout at ${w} px: Fleet and Vehicle, no overflow, overlap or clipped text${w < 1024 ? ', 44 px touch targets' : ''}`, { tag: w === 390 ? ['@mobile'] : [] }, async ({ page }) => {
    await openFleet(page, w);
    await layoutChecks(page, w);
    await shot(page, G, `fleet-${w}-live`);
    await page.getByRole('button', { name: 'Add vehicle' }).click();
    await expect(page.getByRole('dialog', { name: 'Add a vehicle' })).toBeVisible();
    await layoutChecks(page, w);
    await page.goto('/vehicles/EV-05');
    await expect(page.locator('[data-module]')).toHaveCount(12);
    await expect(page.locator('[data-part="soh"]')).toBeVisible();
    await layoutChecks(page, w);
    await shot(page, G, `vehicle-${w}-live`);
    await page.getByRole('tab', { name: 'Trips today' }).click();
    await expect(page.getByRole('region', { name: 'Trips today' })).toBeVisible();
    await layoutChecks(page, w);
    await page.getByRole('tab', { name: 'Maintenance' }).click();
    await expect(page.getByRole('region', { name: 'New work order' }).getByLabel('Task')).toBeEnabled();
    await layoutChecks(page, w);
    await shot(page, G, `vehicle-maintenance-${w}-live`);
  });
}
