import { expect, type Locator, type Page } from '@playwright/test';
import { compareWithDesign, demoReset, HEIGHT, layoutChecks, shot, signInDemo, useServerClock, WIDTHS, test, type Region } from './helpers';

/**
 * Charging and Sustainability (screenshots 16–19) on the live simulated fleet: the 8 bays, the real
 * Smart scheduling switch, the public hubs; net CO₂ for each period, the sliders and the report.
 */

const G = '5-charging-sustainability';
interface Plan { smart: boolean; rows: { vanCode: string }[]; stats: { costText: string; peakKw: number; solarHoursPct: number } }
interface Carbon { days: number; km: number; netT?: number; scenario: Record<string, number> }
const get = async <T>(page: Page, path: string) => (await (await page.request.get(`/api${path}`)).json()) as T;
const rect = async (l: Locator) => (await l.first().boundingBox())!;

async function open(page: Page, path: string, width = 1440, height = HEIGHT[width]!) {
  await page.setViewportSize({ width, height });
  await signInDemo(page, 'dispatcher');
  await useServerClock(page);
  await page.goto(path);
}
async function openCharging(page: Page, width = 1440, height?: number) {
  await open(page, '/charging', width, height);
  await expect(page.locator('[data-bay]')).toHaveCount(8);
  await expect(page.getByTestId('plan')).toBeVisible();
  await expect(page.locator('[data-hub]')).toHaveCount(3);
  await page.evaluate(() => document.fonts.ready.then(() => true));
}

/** 16 and 17: everything the design fixes; the bays' state, the bars and the number of rows are live. */
async function chargingRegions(page: Page): Promise<Region[]> {
  const hero = await rect(page.locator('.gf-dark-hero'));
  const plan = await rect(page.locator('section[aria-label="Today\'s charging plan"]'));
  const band = await rect(page.locator('[data-part="solar"]'));
  const stat = await rect(page.locator('.gf-stat'));
  const hubs = await rect(page.locator('section[aria-label="Public hubs nearby"]'));
  expect(Math.abs(hero.height - 301), 'hero height').toBeLessThanOrEqual(24); // two-line bay details add a line
  expect(Math.abs(band.x - 564), 'the solar window starts where the design has it').toBeLessThanOrEqual(2);
  return [
    { name: 'sidebar', x: 0, y: 0, width: 233, height: 430 },
    { name: 'hero top', x: 233, y: 0, width: 1207, height: 100 },
    { name: 'hero bottom', x: 233, y: hero.y + hero.height - 12, width: 1207, height: 14, dy: 319 - hero.y - hero.height },
    { name: 'plan head', x: 233, y: plan.y - 4, width: 1207, height: 76, dy: 335 - plan.y },
    // The strips between the bars (rows are 35 px, bars 22 px): the lines, the solar window and its edges. The
    // bars are live here and samples in the design, so the rows themselves can't be compared.
    ...[1, 2, 3].map((n) => ({ name: `plan row line ${n}`, x: 233, y: band.y + 35 * n - 5, width: 1207, height: 10, dy: 443 - band.y })),
    { name: 'stats', x: 260, y: stat.y - 4, width: 1150, height: 88, dy: 727 - stat.y },
    { name: 'hubs head', x: 233, y: hubs.y - 4, width: 1207, height: 60, dy: 840 - hubs.y },
  ];
}
const chargingMasks = (page: Page) => [page.locator('.gf-bays'), page.locator('.gf-bar'), page.locator('[data-part="now"]')];

test.describe('Charging (16, 17)', () => {
  test('matches 16 and 17: bays, plan and hubs are the live ones; the switch really re-plans', async ({ page }, info) => {
    test.setTimeout(120_000);
    await open(page, '/charging', 1440, 1080);
    await demoReset(page);
    await openCharging(page, 1440, 1080);
    // Every bay's state adds up in the subtitle, and a bay in use names its van.
    const bays = await page.locator('[data-bay]').evaluateAll((els) => els.map((e) => ({ state: (e as HTMLElement).dataset.state!, link: e.querySelector('a')?.textContent ?? null })));
    for (const b of bays.filter((x) => ['charging', 'complete', 'reserved'].includes(x.state))) expect(b.link).toMatch(/^EV-\d\d$/);
    await expect(page.locator('.gf-dark-hero')).toContainText(/\d charging · \d complete · \d reserved · \d free · \d fault · .*₹7\.70\/kWh/);
    const toggle = page.getByRole('switch', { name: 'Smart scheduling' });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    const smart = await get<Plan>(page, '/charging/plan');
    expect(smart.smart).toBe(true);
    await shot(page, G, 'charging-1440');
    await compareWithDesign(page, info, '16-charging.png', { regions: await chargingRegions(page), masks: chargingMasks(page), maxRatio: 0.01 });

    const put = page.waitForResponse((r) => r.url().endsWith('/api/charging/smart') && r.request().method() === 'PUT');
    await toggle.click();
    expect((await put).status()).toBe(200);
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    const plain = await get<Plan>(page, '/charging/plan');
    expect(plain.smart).toBe(false);
    await expect(page.locator('.gf-stat').first()).toContainText(plain.stats.costText);
    await page.waitForTimeout(700); // the bars slide for 0.6 s
    await shot(page, G, 'charging-smart-off-1440');
    await compareWithDesign(page, info, '17-charging-smart-off.png', { regions: await chargingRegions(page), masks: chargingMasks(page), maxRatio: 0.01 });

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect((await get<Plan>(page, '/charging/plan')).smart).toBe(true);
  });

  test('hubs name their real source; the policy button and a bay link lead on; a failed load offers Try again', async ({ page }) => {
    await openCharging(page);
    const hubs = page.locator('section[aria-label="Public hubs nearby"]');
    await expect(hubs).toContainText('from OpenStreetMap · queue is estimated');
    await expect(hubs).not.toContainText('Open Charge Map');
    for (const h of await page.locator('[data-hub] a').all()) await expect(h).toHaveAttribute('href', /^https:\/\/www\.openstreetmap\.org\/(node|way|relation)\/\d+$/);
    await page.getByRole('link', { name: 'Charging policy' }).click();
    await expect(page).toHaveURL(/\/settings\/charging-policy$/);
    let broken = true;
    await page.route('**/api/charging/hubs', (r) => (broken ? r.abort() : r.continue()));
    await page.goto('/charging');
    await expect(page.getByText("Couldn't load the public hubs.")).toBeVisible();
    // The page also reloads by itself (every 15 s, and when the live connection starts): stop its timers
    // first, so it is the button that brings the hubs back.
    await page.waitForLoadState('networkidle');
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)));
    broken = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.locator('[data-hub]')).toHaveCount(3);
  });
});

async function openSustainability(page: Page, width = 1440, height?: number, query = '') {
  await open(page, `/sustainability${query}`, width, height);
  await expect(page.getByTestId('scenario')).not.toHaveText('—');
  await page.evaluate(() => document.fonts.ready.then(() => true));
}

test.describe('Sustainability (18, 19)', () => {
  test('matches 18 and 19: the periods, the sliders on the real factors, the method', async ({ page }, info) => {
    await openSustainability(page, 1440, 1000);
    const hero = await rect(page.locator('.gf-dark-hero'));
    const regions = async (): Promise<Region[]> => {
      const what = await rect(page.locator('section[aria-label="What would move the number"]'));
      const box = await rect(page.getByTestId('scenario').locator('..'));
      const method = await rect(page.locator('section[aria-label="How we count it"]'));
      return [
        { name: 'sidebar', x: 0, y: 0, width: 233, height: 430 },
        { name: 'header', x: 233, y: 0, width: 1207, height: 66 },
        { name: 'hero left', x: 233, y: hero.y - 4, width: 440, height: 60, dy: 78 - hero.y },
        { name: 'hero bottom', x: 233, y: hero.y + hero.height - 20, width: 1207, height: 24, dy: 393 - hero.y - hero.height },
        { name: 'scenario head', x: 233, y: what.y - 4, width: 680, height: 60, dy: 409 - what.y },
        { name: 'scenario result', x: 266, y: box.y - 2, width: 634, height: box.height + 2, dy: 583 - box.y },
        { name: 'method', x: 233, y: method.y - 4, width: 1207, height: 130, dy: 679 - method.y },
      ];
    };
    // Tags are text in a fixed pill: their widths follow the font.
    const masks = [page.locator('.gf-tag'), page.locator('input[type="range"]'), page.locator('.gf-periods')];
    await shot(page, G, 'sustainability-1440');
    await compareWithDesign(page, info, '18-sustainability.png', { regions: await regions(), masks, maxRatio: 0.01 });

    const result = page.getByTestId('scenario');
    const num = async () => Number((await result.textContent())!.replace('−', '-').replace(/[^-\d.]/g, ''));
    const base = await num();
    const [solar, grid] = [page.getByLabel(/rooftop solar/), page.getByLabel(/Grid emission factor/)];
    await solar.fill('30');
    const withSolar = await num();
    expect(withSolar, 'rooftop solar avoids more').toBeGreaterThan(base);
    await grid.fill('0.55');
    expect(await num(), 'a cleaner grid avoids more').toBeGreaterThan(withSolar);
    await shot(page, G, 'sustainability-scenario-1440');
    await compareWithDesign(page, info, '19-sustainability-scenario.png', { regions: await regions(), masks, maxRatio: 0.01 });

    for (const [tab, q] of [['Last month', 'last'], ['Year to date', 'ytd']] as const) {
      await page.getByRole('tab', { name: tab }).click();
      await expect(page).toHaveURL(new RegExp(`period=${q}$`));
      await expect(page.getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true');
      const c = await get<Carbon>(page, `/carbon?period=${q}`);
      await expect(page.locator('header').filter({ hasText: 'Sustainability' })).toContainText(`${Math.round(c.km).toLocaleString('en-US')} km`);
    }
  });

  test('Download report opens the print page of the same period and prints it once', async ({ page, context, browserName }) => {
    await openSustainability(page, 1440, 1000, '?period=last');
    const net = await page.locator('.gf-dark-hero .mono').first().textContent();
    await context.addInitScript(() => { (window as unknown as { prints: number }).prints = 0; window.print = () => { (window as unknown as { prints: number }).prints++; }; });
    const [report] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: 'Download report' }).click()]);
    await expect(report).toHaveURL(/\/sustainability\/report\?period=last$/);
    await expect(report.locator('.gf-dark-hero .mono').first()).toHaveText(net!);
    await expect.poll(() => report.evaluate(() => (window as unknown as { prints: number }).prints)).toBe(1);
    await expect(report).toHaveTitle(/^GreenFleet sustainability report · /);
    await expect(report.getByText('How we count it')).toBeVisible();
    await report.emulateMedia({ media: 'print' });
    await expect(report.getByRole('button', { name: 'Save as PDF' })).toBeHidden();
    await shot(report, G, 'report-print');
    if (browserName !== 'chromium') return; // Playwright makes PDFs in Chromium only; everything above runs in every browser
    const pdf = await report.pdf({ preferCSSPageSize: true, printBackground: true });
    expect((pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length, 'pages of A4').toBeLessThanOrEqual(2);
  });
});

for (const width of WIDTHS) {
  test(`layout at ${width} px: Charging, Sustainability and the report, no overflow, overlap or clipped text${width < 1024 ? ', 44 px touch targets' : ''}${width === 390 ? ' @mobile' : ''}`, async ({ page }) => {
    await openCharging(page, width);
    await layoutChecks(page, width);
    if (width < 1440) await shot(page, G, `charging-${width}`);
    await page.goto('/sustainability');
    await expect(page.getByTestId('scenario')).not.toHaveText('—');
    await layoutChecks(page, width);
    if (width < 1440) await shot(page, G, `sustainability-${width}`);
    await page.addInitScript(() => { window.print = () => undefined; });
    await page.goto('/sustainability/report');
    await expect(page.getByText('How we count it')).toBeVisible();
    await layoutChecks(page, width);
  });
}
