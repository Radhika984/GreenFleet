import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type Browser, type Page } from '@playwright/test';
import { incidentDetail, overheat, signInDemo, test, useServerClock } from './helpers';

/**
 * Whole journeys through the screens, from one user's action to the other user's screen and
 * back, on the real back end. The parts of each screen are tested in 01 to 07.
 */

const get = async <T>(page: Page, path: string) => (await (await page.request.get(`/api${path}`)).json()) as T;
const VAN = 'EV-07'; // the demo driver's van
const stamp = () => String(Date.now() % 1_000_000);

async function as(browser: Browser, role: 'dispatcher' | 'driver'): Promise<Page> {
  const phone = role === 'driver';
  const p = await (await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 } })).newPage();
  await signInDemo(p, role);
  await useServerClock(p);
  return p;
}

/** Creates a work order on the Vehicle page the incident's button opened; returns its number. */
async function createWorkOrder(page: Page): Promise<string> {
  const form = page.getByRole('region', { name: 'New work order' });
  await expect(form.getByLabel('Task')).toBeEnabled();
  await form.getByRole('button', { name: 'Create work order' }).click();
  const strip = form.getByRole('status');
  await expect(strip).toContainText(/WO-\d{4} created/);
  return /WO-\d{4}/.exec((await strip.textContent())!)![0];
}

test('a fault from detection to repair: rerouted, driven to the charger, resolved, work order, and all of it still there after a reload', async ({ browser }) => {
  test.setTimeout(900_000);
  const page = await as(browser, 'dispatcher');
  const inc = await overheat(page);
  let late = 0;
  await page.goto(`/incidents/${inc.code}`);
  // The page follows the incident by itself, without a reload. The simulated driver confirms within 6–90 s.
  await expect(page.locator('[data-event="acknowledged"]')).toBeVisible({ timeout: 100_000 });
  // An overheated van is slow (its BMS limits the power), and may have 12 km to go: minutes, even at 30×.
  // The arrival shown keeps up with it: never left behind by more than one check and its smallest step.
  const ahead = await page.evaluate(() => Date.now()) - Date.now(); // the server's clock
  await expect.poll(async () => {
    const d = await incidentDetail(page, inc.code) as unknown as { reroute: { arrivedAt: string | null }; events: { kind: string; at: string }[] };
    if (d.reroute.arrivedAt) return 'arrived';
    const plan = d.events.filter((e) => e.kind === 'planned').at(-1)!;
    late = Math.max(late, Date.now() + ahead - new Date(plan.at).getTime());
    return 'driving';
  }, { timeout: 480_000, intervals: [1000] }).toBe('arrived');
  expect(late, 'the planned arrival was left in the past (ms)').toBeLessThan(20_000);
  await expect(page.locator('[data-event="arrived"]')).toBeVisible({ timeout: 15_000 });
  // Cooling restored is reported once every module is within 1 °C of its normal level: from about
  // 65 °C with the pack's 8-minute time constant that is about 27 simulated minutes, close to 60 s at 30×.
  await expect(page.locator('[data-event="fault_cleared"]')).toContainText('Cooling restored', { timeout: 150_000 });
  await expect(page.getByTestId('status-pill')).toHaveText('Resolved', { timeout: 150_000 });
  const done = await incidentDetail(page, inc.code);
  expect(done.state).toBe('resolved');
  expect(done.events.filter((e) => e.kind === 'detected')).toHaveLength(1);
  const order = done.events.map((e) => e.kind);
  expect(order.indexOf('detected')).toBeLessThan(order.indexOf('arrived'));
  expect(order.indexOf('arrived')).toBeLessThan(order.indexOf('resolved'));

  await page.getByRole('link', { name: 'Create work order' }).click();
  await expect(page).toHaveURL(new RegExp(`/vehicles/${inc.vanId}\\?tab=maintenance&incident=${inc.code}`));
  const wo = await createWorkOrder(page);
  await page.reload();
  await expect(page.getByRole('region', { name: 'Work orders' }).locator('tbody')).toContainText(wo);
  await page.goto('/incidents');
  await page.getByRole('tab', { name: /^Resolved/ }).click();
  await expect(page.locator('.gf-inc-list')).toContainText(inc.vanId);
  await page.context().close();
});

test('Autopilot off: nothing moves until the dispatcher approves; then the driver gets the route and confirms it', async ({ browser }) => {
  test.setTimeout(360_000);
  const page = await as(browser, 'dispatcher');
  const phone = await as(browser, 'driver');
  await phone.goto('/driver');
  await page.goto('/command');
  await page.getByRole('button', { name: 'Autopilot on' }).click();
  await expect(page.getByRole('button', { name: 'Autopilot off' })).toBeVisible();
  expect((await page.request.post('/api/demo/inject', { data: { vanCode: VAN } })).status()).toBeLessThan(300);

  const card = page.locator('article[data-card]').filter({ hasText: 'Critical · Battery overheating' }).filter({ hasText: VAN });
  const approve = card.getByRole('button', { name: 'Approve reroute' });
  await expect(approve).toBeVisible({ timeout: 240_000 });
  const open = await get<{ items: { code: string; kind: string }[] }>(page, '/incidents?state=open');
  const heat = await Promise.all(open.items.filter((x) => x.kind === 'battery_heat').map((x) => incidentDetail(page, x.code)));
  const code = heat.find((d) => d.vanId === VAN)!.code;
  expect(heat.find((d) => d.vanId === VAN)!.reroute?.routeId ?? null, 'no route before the approval').toBeNull();
  await expect(phone.getByRole('button', { name: 'Start navigation' })).toHaveCount(0);

  await approve.click();
  await expect.poll(async () => (await incidentDetail(page, code)).reroute?.routeId ?? null).not.toBeNull();
  await expect(phone.getByText(/^(Start navigation|Navigating)/).first()).toBeVisible({ timeout: 15_000 });
  // The simulated driver confirms within 6–90 s (final matrix, WebKit: 60 s was too short).
  await expect.poll(async () => (await incidentDetail(page, code)).facts.ackMs ?? null, { timeout: 100_000 }).not.toBeNull();
  await phone.context().close();
  await page.context().close();
});

test('a driver reports a problem; the dispatcher turns it into a work order, which closes the report', async ({ browser }) => {
  const page = await as(browser, 'dispatcher');
  const phone = await as(browser, 'driver');
  await page.goto('/incidents');
  const note = `Rear left tyre looks soft (${stamp()})`;
  await phone.goto('/driver');
  await phone.getByRole('button', { name: 'My van' }).click();
  await phone.getByRole('button', { name: 'Report a problem' }).click();
  await phone.getByLabel('Type of problem').selectOption('Tyre or brakes');
  await phone.getByLabel('What happened').fill(note);
  await phone.getByRole('button', { name: 'Send' }).click();
  await expect(phone.getByText('Sent · dispatch has it')).toBeVisible();

  let code = '';
  await expect.poll(async () => {
    const open = await get<{ items: { code: string; kind: string }[] }>(page, '/incidents?state=open');
    for (const x of open.items.filter((i) => i.kind === 'driver_report')) if (JSON.stringify(await incidentDetail(page, x.code)).includes(note)) code = x.code;
    return code;
  }).not.toBe('');
  await page.goto(`/incidents/${code}`);
  // The note in the detail (the list item's line also quotes it, as "Driver: …").
  await expect(page.getByText(note, { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Create work order' }).click();
  await expect(page.getByRole('region', { name: 'New work order' }).getByLabel('Task')).toHaveValue('Tyre and brake check');
  const wo = await createWorkOrder(page);
  await page.goto(`/incidents/${code}`);
  await expect(page.getByTestId('status-pill')).toHaveText('Resolved');
  await expect(page.getByText(wo).first()).toBeVisible();
  await phone.context().close();
  await page.context().close();
});

test('a real invite: the new driver sets a password and drives the van; the next one replaces them and signs them out at once', async ({ browser }) => {
  // Demo sessions may not invite, so an own dispatcher account signs in first, by its one-time link.
  const admin = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const { adminInviteUrls } = JSON.parse(readFileSync(join(tmpdir(), 'greenfleet-e2e-state.json'), 'utf8')) as { adminInviteUrls: string[] };
  let link = '';
  for (const u of adminInviteUrls) if ((await admin.request.get(`/api/invites/${u.split('/').pop()}`)).ok()) { link = new URL(u).pathname; break; }
  expect(link, 'an unused test set-password link').not.toBe('');
  const setPassword = async (p: Page, path: string) => {
    await p.goto(path);
    await p.getByLabel('Password').fill('a-good-long-password');
    await p.getByRole('button', { name: 'Set password and sign in' }).click();
  };
  await setPassword(admin, link);
  await expect(admin).toHaveURL(/\/command$/);

  const van = 'EV-21';
  const invite = async (name: string) => {
    await admin.goto('/settings/team');
    await admin.getByLabel('Email').fill(`${name.toLowerCase().replace(' ', '.')}.${stamp()}@e2e.greenfleet.test`);
    await admin.getByRole('textbox', { name: 'Name' }).fill(name);
    await admin.getByLabel('Van').selectOption(van);
    const note = await admin.locator('.gf-note').allTextContents();
    await admin.getByRole('button', { name: 'Create invite' }).click();
    const url = await admin.getByRole('status').locator('.mono').textContent();
    await expect(admin.getByRole('row', { name: new RegExp(name) }).last()).toContainText('Invited');
    const p = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
    await setPassword(p, new URL(url!).pathname);
    await expect(p).toHaveURL(/\/driver$/);
    await expect(p.locator('.dr-name')).toContainText(van);
    return { p, note };
  };
  const first = await invite('Asha Rao');
  const second = await invite('Kabir Sen');
  expect(second.note.join(' ')).toContain(`${van} already has a driver (Asha Rao)`);
  // The replaced driver's open app goes to the sign-in page by itself; the new driver stays.
  await expect(first.p).toHaveURL(/\/login$/, { timeout: 10_000 });
  expect((await first.p.request.get('/api/driver/state')).status()).toBe(401);
  await expect(second.p).toHaveURL(/\/driver$/);
  for (const p of [first.p, second.p, admin]) await p.context().close();
});

test('signing out in one tab ends the other: it goes to the sign-in page by itself', async ({ page, context }) => {
  await signInDemo(page, 'dispatcher');
  await page.goto('/command');
  const other = await context.newPage();
  await other.goto('/fleet');
  await expect(other.getByRole('heading', { name: 'Fleet' }).first()).toBeVisible();
  await page.getByRole('link', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(other).toHaveURL(/\/login$/, { timeout: 10_000 });
});
