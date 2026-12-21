import { expect, type Locator, type Page } from '@playwright/test';
import { compareWithDesign, demoReset, HEIGHT, layoutChecks, shot, signInDemo, useServerClock, WIDTHS, test, type Region } from './helpers';

/** Settings (screenshots 20, 21) and its other sections, on the real rules, backtest, policy and users. */

const G = '6-settings';
const SECTIONS = ['organization', 'team', 'alert-rules', 'charging-policy', 'integrations', 'plan'] as const;
const rect = async (l: Locator) => (await l.first().boundingBox())!;
const get = async <T>(page: Page, path: string) => (await (await page.request.get(`/api${path}`)).json()) as T;

async function open(page: Page, section: string, width = 1440, height = HEIGHT[width]!) {
  await page.setViewportSize({ width, height });
  await signInDemo(page, 'dispatcher');
  await useServerClock(page);
  await page.goto(`/settings/${section}`);
  await expect(page.getByText('Loading…')).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready.then(() => true));
}
const replayed = (page: Page) => expect(page.getByTestId('backtest')).toContainText('Replayed on the last 30 days:', { timeout: 60_000 });

/** Every card of 20 / 21 at the design's own position; the replay box grows by the hot-day line. */
async function regions(page: Page): Promise<Region[]> {
  const top = async (label: string) => (await rect(page.locator(`section[aria-label="${label}"]`))).y;
  const heat = await top('Battery overheating');
  const selects = (await rect(page.locator('section[aria-label="Battery overheating"] select'))).y;
  const out: Region[] = [
    { name: 'sidebar', x: 0, y: 0, width: 233, height: 430 },
    { name: 'header', x: 233, y: 0, width: 1207, height: 66 },
    { name: 'section links', x: 233, y: (await rect(page.locator('.gf-set-nav'))).y, width: 230, height: 228, dy: 78 - (await rect(page.locator('.gf-set-nav'))).y },
    { name: 'heat head', x: 470, y: heat - 4, width: 970, height: 66, dy: 148 - heat },
    { name: 'heat selects', x: 470, y: selects - 4, width: 970, height: 60, dy: 398 - selects },
  ];
  for (const [label, y] of [['Low charge', 471], ['Idle at a drop', 578], ['Telemetry delayed', 685], ['Data sources', 792]] as const) out.push({ name: label, x: 470, y: (await top(label)) - 4, width: 970, height: 90, dy: y - (await top(label)) });
  return out;
}

test.describe('Alert rules (20, 21)', () => {
  test('matches 20 and 21: a real replay for each sensitivity; Save changes is stored and survives a reload', async ({ page }, info) => {
    test.setTimeout(180_000);
    await open(page, 'alert-rules', 1440, 1040);
    await demoReset(page); // the seeded rules
    await page.reload();
    await replayed(page);
    const box = page.getByTestId('backtest');
    const clearly = await box.textContent();
    await expect(page.getByTestId('hot-day')).toHaveText(/^Hot day \(packs about 40°C/);
    await expect(page.getByRole('radio', { name: 'Clearly (z 3.0)' })).toHaveAttribute('aria-checked', 'true');
    const masks = [page.locator('.gf-in'), page.locator('.num')];
    await shot(page, G, 'alert-rules-1440');
    await compareWithDesign(page, info, '20-settings-alert-rules.png', { regions: await regions(page), masks, maxRatio: 0.01 });

    await page.getByRole('radio', { name: 'A little (z 2.5)' }).click();
    await replayed(page);
    await expect(box).not.toHaveText(clearly!); // more alerts at the lower setting
    await page.getByLabel('Low charge limit in percent').fill('18');
    await page.getByRole('switch', { name: 'Idle at a drop rule' }).click();
    await page.getByLabel('What GreenFleet does').selectOption({ label: 'Suggest a reroute, wait for approval' });
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Saved · applies to new readings')).toBeVisible();
    await shot(page, G, 'alert-rules-saved-1440');
    await compareWithDesign(page, info, '21-settings-sensitivity-low.png', { regions: await regions(page), masks: [...masks, page.locator('.gf-toggle')], maxRatio: 0.01 });
    await page.reload();
    await expect(page.getByLabel('Low charge limit in percent')).toHaveValue('18');
    await expect(page.getByRole('switch', { name: 'Idle at a drop rule' })).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByRole('radio', { name: 'A little (z 2.5)' })).toHaveAttribute('aria-checked', 'true');
    // The daily reset restores the seeded rules for the next visitor.
    await demoReset(page);
    await page.reload();
    await expect(page.getByLabel('Low charge limit in percent')).toHaveValue('15');
  });

  test('a value out of range is refused before anything is saved', async ({ page }) => {
    await open(page, 'alert-rules');
    let puts = 0;
    page.on('request', (r) => { if (r.method() === 'PUT') puts++; });
    await page.getByLabel('Temperature limit in °C').fill('9');
    await expect(page.getByTestId('backtest')).toContainText('Enter a limit and a window');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    expect(puts).toBe(0);
  });
});

test.describe('the other sections (built from the same parts)', () => {
  test('Organization and Team: the real records; a demo session may not change them', async ({ page }) => {
    await open(page, 'organization');
    await expect(page.getByRole('textbox', { name: 'Name' })).not.toHaveValue('');
    await expect(page.getByLabel('Depot latitude')).toHaveValue(/^28\.6/);
    await shot(page, G, 'organization-1440');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByRole('alert')).toContainText(/demo/i);

    await page.getByRole('link', { name: 'Team and roles' }).click();
    const users = await get<{ email: string }[]>(page, '/users');
    await expect(page.locator('.gf-table tbody tr')).toHaveCount(users.length);
    await page.getByLabel('Email').fill('new.driver@e2e.greenfleet.test');
    await page.getByRole('textbox', { name: 'Name' }).fill('New Driver');
    await page.getByRole('combobox', { name: /^Van/ }).selectOption('EV-07');
    await expect(page.getByText(/EV-07 already has a driver/)).toBeVisible();
    await shot(page, G, 'team-1440');
    await page.getByRole('button', { name: 'Create invite' }).click();
    await expect(page.getByRole('alert')).toContainText(/demo/i);
    expect(await get<unknown[]>(page, '/users')).toHaveLength(users.length);
  });

  test('Team: a created invite shows its one-time link and Copy', async ({ page }) => {
    // Demo sessions may not invite, so the server's answer is stubbed; the real invite flow is tested in the server suite.
    await page.route('**/api/users/invites', (r) => r.fulfill({ json: { inviteUrl: 'http://127.0.0.1:5174/invite/sample-token', expiresAt: '2030-03-20T09:00:00Z' } }));
    await open(page, 'team');
    await page.getByLabel('Email').fill('new.person@e2e.greenfleet.test');
    await page.getByRole('textbox', { name: 'Name' }).fill('New Person');
    await page.getByLabel('Role').selectOption('dispatcher');
    await page.getByRole('button', { name: 'Create invite' }).click();
    await expect(page.getByText('One-time link for New Person — shown once.')).toBeVisible();
    await expect(page.getByText('/invite/sample-token')).toBeVisible();
    await shot(page, G, 'team-invite-1440');
  });

  test('Charging policy: refused out of range, saved, and the plan follows', async ({ page }) => {
    await open(page, 'charging-policy');
    const before = await get<{ targetPct: number }>(page, '/charging-policy');
    await page.getByRole('textbox', { name: 'Depot bays in use at once' }).fill('9');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByRole('alert')).toContainText('use 1 to 8');
    await page.getByRole('textbox', { name: 'Depot bays in use at once' }).fill('4');
    await page.getByLabel('Target charge in percent').fill('90');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Saved · the plan is updated')).toBeVisible();
    expect(await get(page, '/charging-policy')).toMatchObject({ targetPct: 90, maxBays: 4 });
    await shot(page, G, 'charging-policy-1440');
    await demoReset(page);
    expect((await get<{ targetPct: number }>(page, '/charging-policy')).targetPct).toBe(before.targetPct);
  });

  test('Integrations and Plan show the real status', async ({ page }) => {
    await open(page, 'integrations');
    await expect(page.locator('section[aria-label="MQTT broker"]')).toContainText('30 connected');
    await expect(page.locator('section[aria-label="Google sign-in"]')).toContainText('Not set up');
    await expect(page.locator('section[aria-label="Tariff"]')).toContainText('₹7.70/kWh');
    await shot(page, G, 'integrations-1440');
    await page.getByRole('link', { name: 'Plan and billing' }).click();
    await expect(page.getByText('All features for 30 vans. No payments are taken.')).toBeVisible();
    await shot(page, G, 'plan-1440');
  });
});

for (const width of WIDTHS) {
  test(`layout at ${width} px: every section, no overflow, overlap or clipped text${width < 1024 ? ', 44 px touch targets' : ''}${width === 390 ? ' @mobile' : ''}`, async ({ page }) => {
    for (const s of SECTIONS) {
      await open(page, s, width);
      if (s === 'alert-rules') await replayed(page);
      await layoutChecks(page, width);
      if (width < 1440) await shot(page, G, `${s}-${width}`);
    }
  });
}
