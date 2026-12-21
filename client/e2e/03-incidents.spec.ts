import { expect, test, type Page } from '@playwright/test';
import { compareWithDesign, HEIGHT, layoutChecks, shot, signInDemo, useServerClock, WIDTHS, type Region } from './helpers';

/**
 * Incidents (Incident.dc.html; screenshots 06, 07, 08): a real injected overheat, rerouted by
 * Autopilot, on its own page; the override; the resolved list; every control. The seeded resolved
 * incidents (INC-2401 to 2405) are stable and carry the states that a live one passes in seconds.
 */

const CONTROL = 'http://127.0.0.1:4101';
interface Item { code: string; kind: string; title: string; sub: string; status: string }
interface Detail {
  code: string; vanId: string; state: string; managedBy: string; type: string; injected: boolean;
  facts: Record<string, number | string | null>; reroute: { optionId: string | null; routeId: string | null; arrivedAt: string | null } | null;
  chart: { points: [number, number][]; limitC: number; forecastAt: number | null } | null;
  candidates: { name: string; chosen: boolean; score: number }[]; events: { kind: string; text: string }[];
}

const list = async (page: Page, state: 'open' | 'resolved') => (await (await page.request.get(`/api/incidents?state=${state}`)).json()) as { counts: { open: number; resolved: number }; items: Item[] };
const detail = async (page: Page, code: string) => (await (await page.request.get(`/api/incidents/${code}`)).json()) as Detail;

async function signIn(page: Page, width = 1440) {
  await page.setViewportSize({ width, height: width === 1440 ? 1080 : HEIGHT[width]! });
  await signInDemo(page, 'dispatcher');
  await useServerClock(page);
}

/** A clean demo state, then a real overheat on the driving van farthest from the depot (as Command's 02 test). */
async function overheat(page: Page): Promise<Detail> {
  const reset = await page.request.post(`${CONTROL}/demo-reset`);
  expect(reset.status(), await reset.text()).toBe(200);
  const meta = await (await page.request.get('/api/map/meta')).json() as { depot: { x: number; y: number } };
  const vans = await (await page.request.get('/api/vans')).json() as { code: string; status: string }[];
  const states = await Promise.all(vans.filter((v) => v.status === 'moving').map(async (v) => {
    const st = await (await page.request.get(`/api/driver/state?van=${v.code}`)).json() as { route: { paths: [number, number][][] } | null };
    const p = st.route?.paths[0]?.[0];
    return { code: v.code, m: p ? Math.hypot(p[0] - meta.depot.x, p[1] - meta.depot.y) : 0 };
  }));
  const far = states.sort((a, b) => b.m - a.m)[0]!;
  const r = await page.request.post('/api/demo/inject', { data: { vanCode: far.code } });
  expect([200, 202], await r.text()).toContain(r.status());
  let found: Detail | null = null;
  await expect.poll(async () => {
    for (const it of (await list(page, 'open')).items.filter((x) => x.kind === 'battery_heat')) {
      const d = await detail(page, it.code);
      if (d.vanId === far.code && d.injected && d.reroute?.routeId) found = d;
    }
    return found !== null;
  }, { timeout: 150_000, intervals: [500] }).toBe(true);
  return found!;
}

/** The parts of the screen the design fixes, each at its offset from the live layout. */
async function regions(page: Page, D: { facts: number; chart: number; bottom: number }): Promise<Region[]> {
  const b = async (sel: string) => (await page.locator(sel).first().boundingBox())!;
  const facts = await b('.gf-inc-detail > div:has(> .card .mono)');
  const chart = await b('.gf-inc-detail > section');
  const bottom = await b('.gf-inc-detail section.card');
  return [
    { name: 'sidebar', x: 0, y: 0, width: 233, height: 430 },
    { name: 'list head and tabs', x: 233, y: 0, width: 280, height: 100 },
    { name: 'list border', x: 508, y: 400, width: 8, height: 400 },
    { name: 'facts', x: facts.x, y: facts.y, width: facts.width, height: 82, dy: D.facts - facts.y },
    { name: 'chart head', x: chart.x, y: chart.y, width: chart.width, height: 60, dy: D.chart - chart.y },
    { name: 'chart left edge', x: chart.x, y: chart.y, width: 18, height: 340, dy: D.chart - chart.y },
    { name: 'timeline card top', x: bottom.x, y: bottom.y, width: bottom.width, height: 40, dy: D.bottom - bottom.y },
  ];
}

test.describe('Incidents (06–08)', () => {
  test('matches 06: a real overheat with its facts, chart, timeline and scores', async ({ page }, info) => {
    test.setTimeout(300_000);
    await signIn(page);
    const inc = await overheat(page);
    await page.goto(`/incidents/${inc.code}`);
    await expect(page.getByRole('heading', { level: 2 })).toHaveText(`Battery overheating · ${inc.vanId}`);
    await expect(page.getByTestId('status-pill')).toHaveText('Handled by Autopilot');
    await expect(page.getByText('Policy “Injected demo fault')).toBeVisible();
    // Facts: the server's own measurements.
    const facts = page.locator('.gf-inc-detail .card').filter({ has: page.locator('.mono') });
    await expect(facts.filter({ hasText: 'Caught at' })).toContainText(`${Number(inc.facts.caughtC).toFixed(1)}°C`);
    await expect(facts.filter({ hasText: 'Decision time' })).toContainText(/\d+(\.\d s| ms)\d+ chargers scored/);
    // The state in 06: Autopilot has it and the driver is on the way.
    await expect(facts.filter({ hasText: 'Driver acknowledged' }).first()).toContainText(/\d+\.\d s/, { timeout: 100_000 }); // the simulated driver takes 6–90 s
    // The forecast: made once the rise is long enough, then the dashed line ends on the 50 °C line.
    await expect(facts.filter({ hasText: 'Forecast' }).first()).toContainText(/50°C at \d\d:\d\d/, { timeout: 60_000 });
    const chart = page.locator('svg[role="img"]').filter({ has: page.locator('[data-part="measured"]') });
    const geo = await chart.evaluate((svg) => {
      const pts = (p: string) => svg.querySelector(`[data-part="${p}"]`)!.getAttribute('points')!.split(' ').map((q) => q.split(',').map(Number));
      return { limitY: Number(/M40 ([\d.]+)/.exec(svg.querySelector('[data-part="limit"]')!.getAttribute('d')!)![1]), forecast: pts('forecast'), measured: pts('measured'), det: Number(svg.querySelector('[data-part="detected"]')!.getAttribute('cx')), label: svg.getAttribute('aria-label')! };
    });
    expect(geo.label, 'the marker is at the temperature in "Caught at"').toContain(`Detected at ${Number(inc.facts.caughtC).toFixed(1)} degrees`);
    expect(geo.forecast[1]![1]).toBeCloseTo(geo.limitY, 0);
    expect(geo.measured[geo.measured.length - 1]![0]!, 'the measured line goes on past the detection').toBeGreaterThan(geo.det);
    for (const [x, y] of [...geo.measured, ...geo.forecast]) { expect(x).toBeGreaterThanOrEqual(40); expect(x).toBeLessThanOrEqual(612); expect(y).toBeGreaterThanOrEqual(55); expect(y).toBeLessThanOrEqual(165); }
    // Timeline and scores.
    for (const k of ['detected', 'reroute', 'acknowledged', 'planned']) await expect(page.locator(`[data-event="${k}"]`).first()).toBeVisible();
    await expect(page.locator('.gf-why tbody tr')).toHaveCount(inc.candidates.length);
    await expect(page.locator('.gf-why tr', { hasText: 'Chosen' })).toHaveCount(1);
    await expect(page.getByText(/est\. ₹15,000\+/)).toBeVisible();
    await shot(page, '3-incidents', 'incident-1440');
    await compareWithDesign(page, info, '06-incident.png', { regions: await regions(page, { facts: 171, chart: 269, bottom: 639 }), maxRatio: 0.01 });
  });

  test('matches 07: Override reroute offers real alternatives and takes the incident from Autopilot', async ({ page }, info) => {
    test.setTimeout(300_000);
    await signIn(page);
    const inc = await overheat(page);
    // Command's Override button opens the panel through this link.
    await page.goto(`/incidents/${inc.code}?override=1`);
    const panel = page.getByRole('dialog', { name: 'Override reroute' });
    await expect(panel).toContainText(`Send ${inc.vanId} somewhere else?`);
    const radios = panel.getByRole('radio');
    await expect(radios.first()).toBeChecked();
    expect(await radios.count()).toBeLessThanOrEqual(3);
    const now = inc.candidates.find((c) => c.chosen)!.name;
    expect(await panel.locator('label').allTextContents()).not.toContain(now);
    await shot(page, '3-incidents', 'incident-override-1440');
    const box = (await panel.boundingBox())!;
    await compareWithDesign(page, info, '07-incident-override.png', {
      // The panel's frame: its left edge and its top (the radio rows and buttons follow the real names).
      regions: [{ name: 'panel left', x: box.x - 3, y: box.y - 3, width: 14, height: 76, dy: 171 - box.y }, { name: 'panel top', x: box.x, y: box.y - 3, width: box.width, height: 16, dy: 171 - box.y }],
      maxRatio: 0.01,
    });
    const target = (await radios.first().locator('xpath=..').textContent())!.trim();
    await panel.getByRole('button', { name: 'Confirm override' }).click();
    await expect(panel).toBeHidden({ timeout: 15_000 });
    await expect(page.getByTestId('status-pill')).toHaveText(/^(Handled by Riya Sharma|Resolved)$/);
    await expect(page.locator('[data-event="reroute"]').last()).toContainText('Rerouted by Riya Sharma');
    const after = await detail(page, inc.code);
    expect(after.managedBy).toBe('dispatcher');
    expect(after.candidates.find((c) => c.chosen)!.name).toContain(target);
  });

  test('matches 08: the Resolved tab keeps the open incident beside it; a seeded one opens with its full story', async ({ page }, info) => {
    await signIn(page);
    await page.goto('/incidents');
    const open = await list(page, 'open');
    const tabs = page.getByRole('tablist', { name: 'Incident state' });
    await expect(tabs.getByRole('tab', { name: 'Open' })).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.getByRole('tab', { name: /^Open · \d+$/ })).toBeVisible();
    expect(open.items.length, 'the live fleet has open incidents').toBeGreaterThan(0);
    const title = page.getByRole('heading', { level: 2 });
    const before = (await title.textContent())!;
    await tabs.getByRole('tab', { name: 'Resolved' }).click();
    await expect(tabs.getByRole('tab', { name: /^Resolved · \d+$/ })).toHaveAttribute('aria-selected', 'true');
    await expect(title).toHaveText(before);
    await shot(page, '3-incidents', 'incident-resolved-list-1440');
    await compareWithDesign(page, info, '08-incident-resolved-list.png', {
      regions: [{ name: 'list head and tabs', x: 233, y: 0, width: 280, height: 100 }, { name: 'sidebar', x: 0, y: 0, width: 233, height: 430 }], maxRatio: 0.01,
    });
    const seeded = await detail(page, 'INC-2405');
    await page.locator('.gf-inc-list button').filter({ hasText: seeded.vanId }).filter({ hasText: 'Battery overheating' }).last().click();
    await expect(page).toHaveURL(/\/incidents\/INC-24\d\d$/);
    await expect(page.getByTestId('status-pill')).toHaveText('Resolved');
    await expect(page.getByRole('button', { name: 'Override reroute' })).toHaveCount(0); // nothing left to override
    await expect(page.locator('[data-event="resolved"]')).toBeVisible();
  });

  test('Message driver sends; Create work order and the van link lead to the van; the breadcrumb leads back', async ({ page }) => {
    await signIn(page);
    await page.goto('/incidents/INC-2405');
    const inc = await detail(page, 'INC-2405');
    await expect(page.getByRole('tab', { name: 'Resolved' })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('button', { name: 'Message driver' }).click();
    const panel = page.getByRole('dialog', { name: 'Message driver' });
    await panel.getByRole('textbox').fill('How is the battery now?');
    await panel.getByRole('button', { name: 'Send' }).click();
    await expect(panel.getByRole('status')).toContainText(/Sent · \d\d:\d\d:\d\d/);
    await shot(page, '3-incidents', 'incident-message-1440');
    await expect(page.getByRole('link', { name: 'Create work order' })).toHaveAttribute('href', `/vehicles/${inc.vanId}?tab=maintenance&incident=INC-2405`);
    await page.locator('.gf-inc-detail').getByRole('link', { name: 'Incidents' }).click();
    await expect(page).toHaveURL(/\/incidents$/);
    await page.goto('/incidents/INC-2405');
    await page.locator('h2').getByRole('link').click();
    await expect(page).toHaveURL(new RegExp(`/vehicles/${inc.vanId}$`));
  });

  test('an unknown incident says so; a failed list offers Try again and recovers', async ({ page }) => {
    await signIn(page);
    await page.goto('/incidents/INC-9999');
    await expect(page.getByRole('alert')).toHaveText('This incident was not found.');
    await page.route('**/api/incidents?**', (r) => r.fulfill({ status: 500, body: '{}' }));
    await page.goto('/incidents');
    await expect(page.getByText("Couldn't load the incidents.")).toBeVisible();
    await page.unroute('**/api/incidents?**');
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByText("Couldn't load the incidents.")).toBeHidden();
  });

  for (const w of WIDTHS) {
    test(`layout at ${w} px: list and incident, no overflow, overlap or clipped text${w < 1024 ? ', 44 px touch targets' : ''}`, { tag: w === 390 ? ['@mobile'] : [] }, async ({ page }) => {
      await signIn(page, w);
      await page.goto('/incidents');
      await expect(page.locator('.gf-inc-list button[role="tab"]').first()).toContainText(/\d/);
      await layoutChecks(page, w);
      await shot(page, '3-incidents', `list-${w}`);
      await page.goto('/incidents/INC-2405');
      await expect(page.getByTestId('status-pill')).toBeVisible();
      await expect(page.locator('.gf-inc-list')).toBeVisible({ visible: w >= 1072 });
      const chart = page.locator('.gf-inc-chart');
      await expect(chart.locator('text', { hasText: /reroute sent$/ })).toBeVisible(); // its timeline has the reroute
      const [card, marker, tip] = [(await chart.boundingBox())!, (await chart.locator('[data-part="detected"]').boundingBox())!, (await chart.locator('text', { hasText: /^Detected/ }).boundingBox())!];
      for (const b of [marker, tip]) {
        expect(b.x, 'the detection is in view').toBeGreaterThanOrEqual(card.x);
        expect(b.x + b.width).toBeLessThanOrEqual(card.x + card.width + 1);
      }
      await layoutChecks(page, w);
      await shot(page, '3-incidents', `incident-seeded-${w}`);
    });
  }
});
