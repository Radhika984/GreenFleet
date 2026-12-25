import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { compareWithDesign, DEMO, HEIGHT, injectDriving, layoutChecks, mapTone, shot, signInDemo, useServerClock, WIDTHS, test, type Region } from './helpers';

/**
 * Screen group 2: Command (02–05) on the real stack: the live
 * map, the queue, the KPIs, Autopilot, the bell, the panels and demo mode. The overheating card
 * comes from the real auto-inject on sign-in (DEMO_MODE); Low charge and Idle cards are made real by
 * raising those alert rules through the Settings API (restored afterwards).
 */

interface Card { code: string; kind: string; vanId: string; severity: string; managedBy: string; facts: Record<string, unknown> | null; reroute: unknown; live: { tp: number } | null }
interface Rule { key: string; enabled: boolean; action?: string; audience?: string; params: Record<string, number> }

const attention = async (r: APIRequestContext) => (await (await r.get('/api/incidents/attention')).json()) as Card[];

let savedRules: Rule[] | null = null;
async function setRules(r: APIRequestContext, change: (rule: Rule) => Rule) {
  const body = (await (await r.get('/api/rules')).json()) as { rules: Rule[] };
  savedRules ??= body.rules.map(({ key, enabled, action, audience, params }) => ({ key, enabled, action, audience, params }));
  const rules = body.rules.map(({ key, enabled, action, audience, params }) => change({ key, enabled, action, audience, params }));
  const res = await r.put('/api/rules', { data: { rules } });
  expect(res.status(), await res.text()).toBe(200);
}

/** Clicks a van nothing is drawn over (vans can overlap at the depot), where it is; returns its code and the point. */
async function clickVan(page: Page): Promise<string> {
  const hit = await vanPoint(page);
  await page.mouse.click(hit.x, hit.y);
  return hit.id;
}
async function vanPoint(page: Page): Promise<{ id: string; x: number; y: number }> {
  const hit = await page.locator('svg [data-van] use').evaluateAll((uses) => {
    for (const u of uses) {
      const r = u.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const g = u.closest('[data-van]')!;
      if (g.contains(document.elementFromPoint(x, y)) && !g.hasAttribute('data-critical')) return { id: g.getAttribute('data-van')!, x, y };
    }
    return null;
  });
  expect(hit, 'a van nothing is drawn over').not.toBeNull();
  return hit!;
}
/** A point of the map with nothing on it: no van, charger, depot, card or overlay. */
async function emptyMapPoint(page: Page): Promise<{ x: number; y: number }> {
  const p = await page.evaluate(() => {
    const map = document.querySelector('section[aria-label="Live map"]')!.getBoundingClientRect();
    for (let fy = 0.3; fy < 0.8; fy += 0.05) {
      for (let fx = 0.1; fx < 0.9; fx += 0.05) {
        const x = map.left + map.width * fx, y = map.top + map.height * fy;
        const el = document.elementFromPoint(x, y);
        if (!el || el.closest('[data-van], [data-van-card], [data-charger], [data-depot], [data-map-overlay], [data-target-label], button, a')) continue;
        // and no van within 30 px (they move)
        const near = [...document.querySelectorAll('svg [data-van] use')].some((u) => { const r = u.getBoundingClientRect(); return Math.hypot(r.left + r.width / 2 - x, r.top + r.height / 2 - y) < 30; });
        if (!near) return { x, y };
      }
    }
    return null;
  });
  expect(p, 'an empty point of the map').not.toBeNull();
  return p!;
}
interface VanFacts { code: string; plate: string; driver: { name: string } | null; socPct: number | null; packC: number | null }
const rectOf = (page: Page, sel: string) => page.locator(sel).evaluate((e) => { const r = e.getBoundingClientRect(); return { x0: r.left, y0: r.top, x1: r.right, y1: r.bottom }; });

async function open(page: Page, width = 1440) {
  await signInDemo(page, 'dispatcher');
  await useServerClock(page);
  await page.setViewportSize({ width, height: HEIGHT[width] ?? 900 });
  await page.goto('/command');
  await expect(page.getByRole('heading', { name: 'Command', level: 1 })).toBeVisible();
  await expect(page.locator('[data-van]').first()).toBeVisible({ timeout: 20_000 });
  await page.evaluate(() => document.fonts.ready.then(() => true));
}

/**
 * The map regions' limit: 1 % on Chromium (the design screenshots' renderer); 1.5 % on Firefox and
 * WebKit, whose anti-aliasing of the live map's thin roads and labels differs.
 */
/**
 * Every map callout (reroute-target labels, critical tags) lies wholly inside the map card: none is
 * cut off by its edge (found in the group 2 screenshots, place.ts). Returns how many were checked.
 */
async function calloutsInsideMap(page: Page): Promise<number> {
  const boxes = await page.evaluate(() => {
    const map = document.querySelector('section[aria-label="Live map"]')!.getBoundingClientRect();
    return [...document.querySelectorAll('[data-target-label] text, [data-critical] [data-tag], [data-critical] text')].map((el) => {
      const b = el.getBoundingClientRect();
      return { what: el.textContent || 'tag', left: b.left - map.left, right: map.right - b.right, top: b.top - map.top, bottom: map.bottom - b.bottom };
    });
  });
  for (const b of boxes) {
    expect(Math.min(b.left, b.right, b.top, b.bottom), `"${b.what}" is cut off by the map edge: ${JSON.stringify(b)}`).toBeGreaterThanOrEqual(0);
  }
  // No reroute-target label covers another one, a charger tile, the depot marker and its caption, or
  // the map's overlays
  // (found in review: two labels printed over each other and over "Depot").
  const clashes = await page.evaluate(() => {
    const r = (el: Element) => el.getBoundingClientRect();
    const hit = (a: DOMRect, b: DOMRect) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    const labels = [...document.querySelectorAll('[data-target-label]')].map((el) => ({ what: el.textContent ?? '', box: r(el) }));
    const others = [
      ...[...document.querySelectorAll('[data-charger] rect, [data-depot]')].map((el) => ({ what: el.closest('[data-charger]')?.querySelector('title')?.textContent ?? 'Depot', box: r(el) })),
      // nor over a place name ("VASUNDHARA" under a target label)
      ...[...document.querySelectorAll('section[aria-label="Live map"] g[letter-spacing] text')].map((el) => ({ what: `the place "${el.textContent ?? ''}"`, box: r(el) })),
      // nor under the map's own overlays: filters, zoom, legend, attribution
      ...[...document.querySelectorAll('[data-map-overlay]')].map((el) => ({ what: `the overlay "${(el as HTMLElement).innerText.slice(0, 20) || (el.querySelector('[aria-label]')?.getAttribute('aria-label') ?? '')}"`, box: r(el) })),
    ];
    const out: string[] = [];
    labels.forEach((l, i) => {
      labels.slice(i + 1).forEach((m) => { if (hit(l.box, m.box)) out.push(`"${l.what}" over "${m.what}"`); });
      others.forEach((o) => { if (hit(l.box, o.box)) out.push(`"${l.what}" over ${o.what}`); });
    });
    return out;
  });
  expect(clashes, 'map callouts covering other markers').toEqual([]);
  // No charger or depot tile, and no place name, under the filter bar or another overlay, or cut by
  // the map's edge, on the default view.
  const hidden = await page.evaluate(() => {
    const r = (el: Element) => el.getBoundingClientRect();
    const hit = (a: DOMRect, b: DOMRect) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    const map = r(document.querySelector('section[aria-label="Live map"]')!);
    const overlays = [...document.querySelectorAll('[data-map-overlay]')].map(r);
    const tiles = [
      ...[...document.querySelectorAll('[data-charger]')].map((c) => ({ what: c.querySelector('title')?.textContent ?? '', box: r(c.querySelector('rect')!) })),
      ...[...document.querySelectorAll('[data-depot] rect')].map((el) => ({ what: 'Depot', box: r(el) })),
    ];
    const cut = (b: DOMRect) => hit(b, map) && (b.left < map.left - 1 || b.top < map.top - 1 || b.right > map.right + 1 || b.bottom > map.bottom + 1);
    const places = [...document.querySelectorAll('section[aria-label="Live map"] g[letter-spacing] text')].map((el) => ({ what: `the place "${el.textContent ?? ''}"`, box: r(el) }));
    return [...tiles, ...places].filter((t) => cut(t.box) || overlays.some((o) => hit(t.box, o))).map((t) => t.what);
  });
  expect(hidden, 'chargers, the depot or place names under the map overlays or cut by its edge').toEqual([]);
  return boxes.length;
}

/**
 * How far (percentage points) the map's tone may be from design 02 (measured on
 * Chromium: streets 9.7 / 8.0, blocks 6.0 / 6.4, land and blocks 79.0 / 81.7).
 */
const TONE = { streets: 4, blocks: 4, ground: 6 };

const mapLimit = (browser: string) => (browser === 'chromium' ? 0.01 : 0.015);

/** Design positions in 02–05 at 1440 × 900 (measured on the screenshots). */
const D = { mapBottom: 690, kpiTop: 707, card: { x: 1077, y: 108 }, lowCard: { x: 1077, y: 419 }, strip: { x: 1093, y: 519 } };

async function box(page: Page, selector: string) {
  const b = await page.locator(selector).first().boundingBox();
  expect(b, selector).not.toBeNull();
  return b!;
}

/** The regions of Command that the design fixes, each at its offset from the live layout. */
async function commandRegions(page: Page): Promise<Region[]> {
  const map = await box(page, 'section[aria-label="Live map"]');
  const kpi = await box(page, 'section[aria-label="Today"]');
  const legend = await box(page, '.gf-map-legend');
  const attr = await box(page, '.gf-map-attr');
  const dyMap = D.mapBottom - (map.y + map.height);
  return [
    { name: 'sidebar', x: 0, y: 0, width: 233, height: 430 },
    { name: 'header', x: 233, y: 0, width: 1207, height: 78 },
    { name: 'map top overlays', x: map.x, y: map.y, width: map.width, height: 64 },
    { name: 'legend', x: legend.x - 2, y: legend.y - 2, width: legend.width + 4, height: legend.height + 4, dy: dyMap },
    { name: 'attribution', x: attr.x - 2, y: attr.y - 2, width: attr.width + 4, height: attr.height + 4, dy: dyMap },
    // The map's left edge down to where the design's map ends (a long live queue stretches the map).
    { name: 'map card edges', x: map.x, y: map.y, width: 4, height: Math.min(map.height, D.mapBottom - map.y) - 40 },
    { name: 'queue heading', x: 1076, y: 79, width: 340, height: 22 },
    { name: 'KPI row', x: kpi.x, y: kpi.y, width: kpi.width, height: kpi.height, dy: D.kpiTop - kpi.y },
  ];
}

test.describe('Command (02–05)', () => {
  test.afterAll(async ({ request }) => {
    if (!savedRules) return;
    await request.post('/api/auth/login', { data: { email: DEMO.dispatcherEmail, password: DEMO.dispatcherPassword, remember: true } });
    const res = await request.put('/api/rules', { data: { rules: savedRules } });
    expect(res.status(), await res.text()).toBe(200);
  });

  test('matches 02: a real injected overheat shows as the critical card, the map tag and the reroute line', async ({ page, browserName }, info) => {
    test.setTimeout(300_000);
    // The design's state 02: a van well out on its round, rerouted to a charger. The fault is
    // injected through the Shift + O endpoint on the driving van farthest from the depot. (The
    // sign-in auto-inject on EV-07 is 00-demo.spec.ts; EV-07 often starts from the depot, where
    // the reroute is a short way back and done in seconds at demo time ×30.)
    await signInDemo(page, 'dispatcher');
    const meta = await (await page.request.get('/api/map/meta')).json() as { depot: { x: number; y: number } };
    const vans = await (await page.request.get('/api/vans')).json() as { code: string; status: string }[];
    const far: { code: string; m: number }[] = [];
    for (const v of vans.filter((x) => x.status === 'moving')) {
      const st = await (await page.request.get(`/api/driver/state?van=${v.code}`)).json() as { route: { paths: [number, number][][] } | null };
      const p = st.route?.paths[0]?.[0];
      const m = p ? Math.hypot(p[0] - meta.depot.x, p[1] - meta.depot.y) : 0;
      if (m > 1500) far.push({ code: v.code, m });
    }
    expect(far.length, 'vans on the road away from the depot').toBeGreaterThan(0);
    const van = await injectDriving(page, far.sort((a, b) => b.m - a.m).map((v) => v.code));
    console.info(`[02] injected on ${van}, ${(far.find((v) => v.code === van)!.m / 1000).toFixed(1)} km from the depot`);
    await open(page);
    const critical = page.locator(`article[data-card]`).filter({ hasText: 'Critical · Battery overheating' }).filter({ hasText: van });
    await expect(critical).toBeVisible({ timeout: 150_000 });
    await expect(critical.getByRole('link', { name: 'Open incident' }).or(critical.getByRole('button', { name: 'Approve reroute' }))).toBeVisible();
    await expect(critical.getByRole('button', { name: 'Override' })).toBeVisible();
    // The map: the critical van at scale 1.3 with its tag; the van's pack temperature as on the card.
    // (Another van may be critical at the same time: its own tag.)
    await expect(page.locator('[data-critical] text', { hasText: `${van} ·` })).toHaveText(new RegExp(`^${van} · \\d+\\.\\d°C$`));
    // Autopilot reroutes it (seeded rule: reroute automatically): the dashed line and the target label.
    await expect(critical).toContainText('Autopilot rerouted', { timeout: 30_000 });
    await expect(page.locator(`[data-route="${van}"] polyline`).first()).toBeVisible({ timeout: 15_000 });
    const st = await (await page.request.get(`/api/driver/state?van=${van}`)).json() as { route: { target: { name: string } } | null };
    const target = st.route!.target.name;
    const shown = target.length > 24 ? target.slice(0, 23).trimEnd() : target;
    // Its label (other vans may be rerouted too, each with their own label).
    await expect(page.locator('svg text', { hasText: shown }).first()).toBeVisible();
    await expect(page.locator('svg text', { hasText: /^Reroute target/ }).first()).toBeVisible();
    // A hub target gets the accent border; "Return to depot" is the depot marker.
    const hubNames = await page.locator('[data-charger] title').allTextContents();
    const toHub = hubNames.includes(target);
    console.info(`[02] reroute target: ${target} (${toHub ? 'hub' : 'depot'})`);
    if (toHub) await expect(page.locator('[data-charger]').filter({ has: page.locator('title', { hasText: target }) }).locator('rect')).toHaveAttribute('stroke', '#2347E6');
    else expect(target).toBe('Return to depot');
    // This van's tag and target label at least, and any other van's, all whole.
    expect(await calloutsInsideMap(page)).toBeGreaterThanOrEqual(4);
    await shot(page, '2-command', 'command-1440', false);
    const res = await compareWithDesign(page, info, '02-command.png', {
      regions: [
        ...(await commandRegions(page)),
        // The critical card's head, van line and mini-stats (its Autopilot sentence is real text, wrapped as it comes).
        await (async () => { const b = await critical.boundingBox(); return { name: 'critical card', x: b!.x, y: b!.y, width: Math.min(b!.width, 338), height: 140, dx: D.card.x - b!.x, dy: D.card.y - b!.y }; })(),
      ],
      maxRatio: mapLimit(browserName),
    });
    console.info(`[design] 02-command.png: ${(res.ratio * 100).toFixed(2)} % of compared pixels differ (${res.diffPixels})`);
  });

  test('the map: every van from telemetry, moving between 1 Hz points, rotated, with trails; OSM layers in the design style', async ({ page }) => {
    await open(page);
    const summary = await (await page.request.get('/api/fleet/summary')).json() as { counts: { all: number } };
    await expect(page.locator('svg [data-van]')).toHaveCount(summary.counts.all);
    // Vans move: some van's transform changes within 2 s (interpolated between telemetry points).
    const read = () => page.locator('svg [data-van]').evaluateAll((els) => els.map((e) => e.getAttribute('transform')));
    const a = await read();
    await page.waitForTimeout(2000);
    const b = await read();
    expect(a.some((t, i) => t !== b[i])).toBe(true);
    // Rotated to heading, and moving vans leave a 16 % trail.
    expect(await page.locator('svg [data-van] use').first().getAttribute('transform')).toMatch(/^rotate\(/);
    await expect(page.locator('g[stroke-opacity="0.16"] polyline').first()).toBeAttached();
    // The design's map style with real OSM geometry.
    for (const [sel, n] of [['g[fill="#E6E3DA"] path', 1], ['g[fill="#DDE7D3"] path', 1], ['g[stroke="#FAF9F6"][stroke-width="3"] path', 1], ['g[stroke="#D9D4C7"][stroke-width="10"] path', 1], ['g[stroke="#FFFFFF"][stroke-width="7"] path', 1], ['g[stroke="#C8DCE5"][stroke-width="22"] path', 1]] as const) {
      expect(await page.locator(`section[aria-label="Live map"] ${sel}`).count(), sel).toBeGreaterThanOrEqual(n);
    }
    await expect(page.locator('section[aria-label="Live map"] [data-depot] text')).toHaveText('Depot');
    const chargers = await (await page.request.get('/api/chargers')).json() as unknown[];
    await expect(page.locator('[data-charger]')).toHaveCount(chargers.length);
    await expect(page.locator('.gf-map-attr')).toHaveText('© OpenStreetMap contributors · demo data');
    const labels = await page.locator('section[aria-label="Live map"] text[letter-spacing], section[aria-label="Live map"] g[letter-spacing] text').allTextContents();
    expect(labels.length).toBeGreaterThan(0);
    for (const t of labels) { expect(t).toBe(t.toUpperCase()); expect(t.length).toBeLessThanOrEqual(18); }

    // Generalisation by zoom: at ×1 the major and secondary roads, the tertiary
    // streets and the roads the vans are using; side streets and buildings from ×1.5 up.
    const minor = 'section[aria-label="Live map"] g[data-layer="minor"]';
    await expect(page.locator(`${minor} [data-in-use]`).first()).toBeAttached({ timeout: 20_000 });
    const inUse = await (await page.request.get('/api/map/in-use')).json() as { paths: string[] };
    expect(inUse.paths.length, 'active routes').toBeGreaterThan(0);
    const ink = (sel: string) => page.locator(sel).evaluateAll((els) => els.reduce((n, e) => n + (e.getAttribute('d') ?? '').length, 0));
    const z0 = await ink(`${minor} path:not([data-in-use])`);
    const b0 = await ink('section[aria-label="Live map"] g[fill="#E6E3DA"] path');
    // The map's tone at ×1 matches design 02 (the map compared by style): the
    // map body between the filter bar and the legend, at the same place in both images.
    const tone = await mapTone(page, { x: 262, y: 144, width: 792, height: 450 }, '02-command.png', { x: 262, y: 144, width: 792, height: 450 });
    console.info(`[02] map tone built ${JSON.stringify(tone.built)} design ${JSON.stringify(tone.design)}`);
    expect(Math.abs(tone.built.streets - tone.design.streets), 'street share vs design 02').toBeLessThanOrEqual(TONE.streets);
    expect(Math.abs(tone.built.blocks - tone.design.blocks), 'block share vs design 02').toBeLessThanOrEqual(TONE.blocks);
    expect(Math.abs(tone.built.land + tone.built.blocks - tone.design.land - tone.design.blocks), 'land and block share vs design 02').toBeLessThanOrEqual(TONE.ground);
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await expect(page.locator(`${minor} [data-in-use]`)).toHaveCount(0);
    await expect.poll(() => ink(`${minor} path`), { timeout: 15_000 }).toBeGreaterThan(z0 * 3);
    expect(await ink('section[aria-label="Live map"] g[fill="#E6E3DA"] path')).toBeGreaterThan(b0 * 2);
  });

  test('zoom + / − step ×1 → ×3.4 and disable at the ends; dragging pans', async ({ page }) => {
    await open(page);
    const zin = page.getByRole('button', { name: 'Zoom in' });
    const zout = page.getByRole('button', { name: 'Zoom out' });
    await expect(zout).toBeDisabled();
    const scale = () => page.locator('section[aria-label="Live map"] svg > g[transform*="scale"]').getAttribute('transform');
    // The base (cover) scale follows the map card's size: read it once the layout has settled.
    await expect.poll(async () => {
      const a = await scale();
      await page.waitForTimeout(500);
      return a === (await scale());
    }, { timeout: 15_000 }).toBe(true);
    const s0 = await scale();
    for (let i = 0; i < 3; i++) await zin.click();
    await expect(zin).toBeDisabled();
    const s3 = await scale();
    const f = (t: string | null) => Number(/scale\(([\d.]+)\)/.exec(t ?? '')![1]);
    expect(f(s3) / f(s0)).toBeCloseTo(3.4, 1);
    const map = await box(page, 'section[aria-label="Live map"]');
    const before = await scale();
    await page.mouse.move(map.x + map.width / 2, map.y + map.height / 2 + 100);
    await page.mouse.down();
    await page.mouse.move(map.x + map.width / 2 + 120, map.y + map.height / 2 + 160, { steps: 6 });
    await page.mouse.up();
    expect(await scale()).not.toBe(before);
    for (let i = 0; i < 3; i++) await zout.click();
    await expect(zout).toBeDisabled();
  });

  test('04: the Needs attention filter dims moving and charging vans and chargers to 0.15; counts are live', async ({ page, browserName }, info) => {
    await open(page);
    const counts = await (await page.request.get('/api/fleet/summary')).json() as { counts: Record<string, number> };
    const group = page.getByRole('group', { name: 'Filter vehicles' });
    await expect(group.getByRole('button', { name: /^All/ })).toContainText(String(counts.counts.all));
    await group.getByRole('button', { name: /^Needs attention/ }).click();
    await expect(group.getByRole('button', { name: /^Needs attention/ })).toHaveAttribute('aria-pressed', 'true');
    const opacityOf = (sel: string) => page.locator(sel).first().evaluate((e) => getComputedStyle(e.closest('g[style*="opacity"]')!).opacity);
    expect(await opacityOf('[data-charger]')).toBe('0.15');
    const vans = await (await page.request.get('/api/vans')).json() as { code: string; status: string }[];
    const mover = vans.find((v) => v.status === 'moving');
    if (mover) expect(await opacityOf(`[data-van="${mover.code}"]`)).toBe('0.15');
    const hot = vans.find((v) => v.status === 'critical' || v.status === 'watch');
    if (hot) expect(await opacityOf(`[data-van="${hot.code}"]`)).toBe('1');
    await shot(page, '2-command', 'command-filter-attention-1440', false);
    const res = await compareWithDesign(page, info, '04-command-filter-attention.png', { regions: (await commandRegions(page)).filter((r) => r.name !== 'header'), maxRatio: mapLimit(browserName) });
    console.info(`[design] 04-command-filter-attention.png: ${(res.ratio * 100).toFixed(2)} % (${res.diffPixels})`);
    await group.getByRole('button', { name: /^All/ }).click();
  });

  test('05: Autopilot off is an audited org setting; the button shows the off state; it turns back on', async ({ page }, info) => {
    await open(page);
    const btn = page.getByRole('button', { name: /^Autopilot (on|off)$/ });
    await expect(btn).toHaveText('Autopilot on');
    await btn.click();
    await expect(btn).toHaveText('Autopilot off');
    await expect(btn).toHaveAttribute('aria-pressed', 'false');
    expect(((await (await page.request.get('/api/me')).json()) as { org: { autopilot: boolean } }).org.autopilot).toBe(false);
    const res = await compareWithDesign(page, info, '05-command-autopilot-off.png', { regions: (await commandRegions(page)).filter((r) => r.name === 'header'), maxRatio: 0.01 });
    console.info(`[design] 05-command-autopilot-off.png (header): ${(res.ratio * 100).toFixed(2)} % (${res.diffPixels})`);
    await btn.click();
    await expect(btn).toHaveText('Autopilot on');
  });

  test('03: Approve plan on a real low-charge card books the stop and shows "Approved · driver notified"', async ({ page }, info) => {
    test.setTimeout(180_000);
    await open(page);
    await setRules(page.request, (r) => (r.key === 'low_charge' ? { ...r, params: { ...r.params, pct: 50 } } : r));
    // Cards with a suggested stop (a van with no reachable charger has nothing to approve).
    const lows = page.locator('article[data-card]').filter({ hasText: 'Low charge' }).filter({ hasText: 'Suggested: top up at' })
      .filter({ has: page.getByRole('button', { name: 'Approve plan' }) });
    await expect(lows.first()).toBeVisible({ timeout: 120_000 });
    // The suggestion is live-scored: between render and click a charger can stop being the van's option,
    // and the server then answers 422 "That option is no longer available" in the card (a real state).
    // Try up to 3 cards; one must book its stop.
    const codes = (await lows.evaluateAll((els) => els.map((e) => e.getAttribute('data-card')!))).slice(0, 3);
    let done: ReturnType<Page['locator']> | null = null;
    let stripBox: { x: number; y: number; width: number; height: number } | null = null;
    for (const code of codes) {
      const card = page.locator(`article[data-card="${code}"]`);
      if (!(await card.isVisible())) continue;
      await card.getByRole('button', { name: 'Approve plan' }).click();
      const strip = card.locator('.okstrip');
      const alert = card.locator('[role=alert]');
      await expect(strip.or(alert).first()).toBeVisible({ timeout: 30_000 });
      if (await strip.isVisible()) {
        // Measured now: the card may leave the queue later (its van reaches the charger).
        stripBox = await strip.boundingBox();
        done = card;
        // The state 03 shows, captured at once with the pointer off the buttons (the visual review
        // found the shot taken later showed another card's hovered Approve button instead).
        await page.mouse.move(5, 5);
        await expect(strip).toBeVisible();
        await shot(page, '2-command', 'command-plan-approved-1440', false);
        break;
      }
      await expect(alert).toContainText(/no longer available|can be reached/); // the suggestion went stale meanwhile
      console.info(`[03] ${code}: ${await alert.innerText()} — trying the next card`);
    }
    expect(done, 'one low-charge card books its stop').not.toBeNull();
    expect(stripBox).not.toBeNull();
    const strip = stripBox;
    const res = await compareWithDesign(page, info, '03-command-plan-approved.png', {
      regions: [{ name: 'success strip', x: strip!.x, y: strip!.y, width: strip!.width, height: strip!.height, dx: D.strip.x - strip!.x, dy: D.strip.y - strip!.y }],
      maxRatio: 0.01,
    });
    console.info(`[design] 03-command-plan-approved.png (strip): ${(res.ratio * 100).toFixed(2)} % (${res.diffPixels})`);
  });

  test('Choose another: up to 3 real options as radio rows, the best checked; Confirm approves it', async ({ page }) => {
    test.setTimeout(240_000);
    await open(page);
    await setRules(page.request, (r) => (r.key === 'low_charge' ? { ...r, params: { ...r.params, pct: 50 } } : r));
    const lows = page.locator('article[data-card]').filter({ has: page.getByRole('button', { name: 'Choose another' }) });
    await expect(lows.first()).toBeVisible({ timeout: 120_000 });
    // A card can legitimately leave while its panel is open (the van recovered, or it was approved
    // elsewhere): then the next card is used, up to 3.
    const codes = (await lows.evaluateAll((els) => els.map((e) => e.getAttribute('data-card')!))).slice(0, 3);
    let confirmed = false;
    for (const code of codes) {
      const card = page.locator(`article[data-card="${code}"]`);
      const open = card.getByRole('button', { name: 'Choose another' });
      if (!(await open.isVisible())) continue;
      await open.click();
      // The panel follows its card (a sibling under it in the queue).
      const panel = page.locator(`article[data-card="${code}"] + [role="dialog"][aria-label="Choose another stop"]`);
      const r = await chooseAnother(page, panel);
      if (r === 'gone') {
        console.info(`[choose] ${code} left the queue or was approved meanwhile — trying the next card`);
        continue;
      }
      confirmed = true;
      break;
    }
    expect(confirmed, 'Choose another confirmed on one card').toBe(true);
  });

  async function chooseAnother(page: Page, panel: ReturnType<Page['locator']>): Promise<'done' | 'gone'> {
    try {
      await expect(panel).toContainText(/Choose another stop for EV-\d+/);
      await expect(panel).toContainText('Scored like a reroute. The driver is notified when you confirm.');
      await expect(panel.getByText('Loading…')).toHaveCount(0, { timeout: 15_000 });
      const radios = panel.getByRole('radio');
      const n = await radios.count();
      if (n === 0) {
        await expect(panel.getByRole('alert')).toContainText('No other charger can be reached');
        return 'done';
      }
      expect(n).toBeLessThanOrEqual(3);
      await expect(radios.first()).toBeChecked();
      for (const t of await panel.locator('label').allTextContents()) expect(t).toMatch(/ · \d+(\.\d)? km · \d+ min wait$/);
      await shot(page, '2-command', 'command-choose-another-1440', false);
      await panel.getByRole('button', { name: 'Confirm' }).click({ timeout: 10_000 });
    } catch (err) {
      if (await panel.isHidden()) return 'gone';
      throw err;
    }
    // Confirmed: the panel closes and the card shows "Approved · driver notified" (or leaves the queue).
    // A 422 (the option stopped being live-scored in between) shows in the panel: then the next card.
    const alert = panel.getByRole('alert');
    await expect(async () => expect((await panel.isHidden()) || (await alert.isVisible())).toBe(true)).toPass({ timeout: 15_000 });
    if (await panel.isHidden()) return 'done';
    await expect(alert).toContainText(/no longer available/);
    return 'gone';
  }

  test('Idle card: Message driver sends a real message ("Sent · hh:mm:ss"); a van with no driver shows the note', async ({ page }) => {
    test.setTimeout(240_000);
    await open(page);
    await setRules(page.request, (r) => (r.key === 'idle' ? { ...r, params: { ...r.params, min: 1 } } : r));
    // Idling at a drop is random in the simulator (4 % of drops); the stack's test-only control makes
    // every driver idle at their next drop for this test, then puts it back.
    expect((await page.request.post('http://127.0.0.1:4101/sim-idle?on=1')).status()).toBe(200);
    try {
      await expect.poll(async () => (await attention(page.request)).filter((c) => c.kind === 'idle').length, { timeout: 180_000 }).toBeGreaterThan(0);
    } finally {
      expect((await page.request.post('http://127.0.0.1:4101/sim-idle?on=0')).status()).toBe(200);
    }
    const idle = (await attention(page.request)).find((c) => c.kind === 'idle' && c.facts?.driverName) ?? (await attention(page.request)).find((c) => c.kind === 'idle')!;
    const card = page.locator(`article[data-card="${idle.code}"]`);
    await expect(card).toContainText(`${idle.vanId} waiting at`);
    await card.getByRole('button', { name: 'Message driver' }).click();
    const panel = page.getByRole('dialog', { name: 'Message driver' });
    await expect(panel).toContainText(`(${idle.vanId})`);
    await expect(panel).toContainText("Shows on the driver's phone at once.");
    if (!idle.facts?.driverName) {
      await expect(panel).toContainText(`${idle.vanId} has no driver assigned.`);
      return;
    }
    const send = panel.getByRole('button', { name: 'Send' });
    await expect(send).toBeDisabled();
    await panel.getByRole('textbox', { name: 'Message' }).fill('Please call the customer again, then move on.');
    await shot(page, '2-command', 'command-message-driver-1440', false);
    await send.click();
    await expect(panel.getByRole('status')).toHaveText(/^Sent · \d{2}:\d{2}:\d{2}$/);
    await shot(page, '2-command', 'command-message-sent-1440', false);
    await expect(panel).toBeHidden({ timeout: 8000 });
  });

  test('the bell lists the latest 8 events; Mark all read clears the dot; a row opens its target', async ({ page }) => {
    test.setTimeout(150_000);
    await open(page);
    // The live demo raises events all the time; new ones may arrive at any moment during the test,
    // so it checks what the dropdown shows and what the server holds, not one against the other.
    await expect(page.getByTestId('bell-dot')).toBeVisible({ timeout: 90_000 });
    const bell = page.getByRole('button', { name: /^Notifications/ });
    await bell.click();
    const card = page.getByRole('dialog', { name: 'Notifications' });
    await expect(card).toBeVisible();
    await expect(card.getByText('Loading…')).toHaveCount(0);
    const rows = card.locator('button').filter({ hasNotText: 'Mark all read' });
    const n = await rows.count();
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThanOrEqual(8);
    await shot(page, '2-command', 'command-bell-1440', false);
    type Note = { id: string; read: boolean };
    const listed = async () => (await (await page.request.get('/api/notifications?limit=8')).json() as { items: Note[] }).items;
    const before = (await listed()).filter((i) => !i.read).map((i) => i.id);
    await card.getByRole('button', { name: 'Mark all read' }).click();
    // Every event unread at the click is read on the server; the dot goes (unless a newer one came).
    await expect.poll(async () => (await listed()).filter((i) => before.includes(i.id) && !i.read).length, { timeout: 15_000 }).toBe(0);
    await expect.poll(async () => (await page.getByTestId('bell-dot').count()) === 0 || (await listed()).some((i) => !i.read && !before.includes(i.id)), { timeout: 15_000 }).toBe(true);
    await page.keyboard.press('Escape');
    await expect(card).toBeHidden();
    // A row opens its target page.
    await bell.click();
    await rows.first().click();
    await expect(card).toBeHidden();
    await expect(page).toHaveURL(/\/(incidents|vehicles|fleet|charging|sustainability|settings|driver)(\/|\?|$)/);
  });

  test('KPI tiles are the server figures; the CO₂ tile links to Sustainability; the live clock runs in the org time zone', async ({ page }) => {
    await open(page);
    const s = await (await page.request.get('/api/fleet/summary')).json() as { kpis: { onRoad: number; fleetSize: number; drops: { done: number; total: number } } };
    const today = page.locator('section[aria-label="Today"]');
    await expect(today).toContainText(`/${s.kpis.fleetSize}`);
    await expect(today).toContainText(`/${s.kpis.drops.total}`);
    await today.getByRole('link').click();
    await expect(page).toHaveURL(/\/sustainability$/);
    await page.goBack();
    const clock = page.getByTestId('live-pill').locator('.mono');
    await expect(clock).toHaveText(/^\d{2}:\d{2}:\d{2}$/);
    const t1 = await clock.textContent();
    await page.waitForTimeout(1500);
    expect(await clock.textContent()).not.toBe(t1);
  });

  test('Shift + O asks the server to inject the fault on the van selected on the map (DEMO_MODE; no visible UI)', async ({ page }) => {
    await open(page);
    const id = await clickVan(page);
    const req = page.waitForRequest((r) => r.url().endsWith('/api/demo/inject') && r.method() === 'POST');
    await page.keyboard.press('Shift+O');
    expect((await req).postDataJSON()).toEqual({ vanCode: id });
  });

  test('clicking a van opens its card beside it: code, plate, status, battery, pack, driver; Open vehicle opens its page', async ({ page }) => {
    await open(page);
    const hit = await vanPoint(page);
    await page.mouse.click(hit.x, hit.y);
    const card = page.getByRole('dialog', { name: `${hit.id} details` });
    await expect(card).toBeVisible();
    const van = await (await page.request.get(`/api/vans/${hit.id}`)).json() as VanFacts;
    await expect(card).toContainText(van.plate);
    await expect(card.getByTestId('van-card-status')).toBeVisible();
    await expect(card.getByTestId('van-card-soc')).toHaveText(/^\d{1,3}%$/);
    await expect(card.getByTestId('van-card-pack')).toHaveText(/^\d{1,2}\.\d°C$/);
    await expect(card.getByTestId('van-card-driver')).toHaveText(van.driver?.name ?? 'none assigned');
    // Beside the van, not over it, and wholly inside the map.
    const c = await rectOf(page, `[data-van-card="${hit.id}"]`);
    const m = await rectOf(page, 'section[aria-label="Live map"]');
    expect(c.x0 >= m.x0 && c.x1 <= m.x1 && c.y0 >= m.y0 && c.y1 <= m.y1, 'the card is inside the map').toBe(true);
    const at = await page.locator(`svg [data-van="${hit.id}"] use`).evaluate((u) => { const r = u.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    expect(at.x < c.x0 || at.x > c.x1, 'the card does not cover its van').toBe(true);
    expect(Math.min(Math.abs(c.x0 - at.x), Math.abs(at.x - c.x1)), 'next to the van').toBeLessThan(40);
    await shot(page, '2-command', 'van-card-1440', false);
    await card.getByRole('link', { name: 'Open vehicle' }).click();
    await expect(page).toHaveURL(new RegExp(`/vehicles/${hit.id}$`));
    await expect(page.getByRole('heading', { name: hit.id, level: 1 })).toBeVisible();
  });

  test('a click elsewhere or Escape closes the card; the clicked van stays selected for Shift + O', async ({ page }) => {
    await open(page);
    const id = await clickVan(page);
    const card = page.getByRole('dialog', { name: `${id} details` });
    await expect(card).toBeVisible();
    await card.click({ position: { x: 20, y: 12 } }); // inside the card: stays open
    await expect(card).toBeVisible();
    const empty = await emptyMapPoint(page);
    await page.mouse.click(empty.x, empty.y);
    await expect(card).toBeHidden();
    const req = page.waitForRequest((r) => r.url().endsWith('/api/demo/inject') && r.method() === 'POST');
    await page.keyboard.press('Shift+O');
    expect((await req).postDataJSON()).toEqual({ vanCode: id });
    await clickVan(page);
    await expect(page.locator('[data-van-card]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-van-card]')).toBeHidden();
    // A click outside the map closes it too.
    await clickVan(page);
    await expect(page.locator('[data-van-card]')).toBeVisible();
    await page.getByRole('heading', { name: 'Command', level: 1 }).click();
    await expect(page.locator('[data-van-card]')).toBeHidden();
  });

  test('on a phone the van card is docked across the map, whole, with a 44 px button', { tag: ['@mobile'] }, async ({ page }) => {
    await open(page, 390);
    await page.locator('section[aria-label="Live map"]').scrollIntoViewIfNeeded();
    const id = await clickVan(page);
    const card = page.getByRole('dialog', { name: `${id} details` });
    await expect(card).toBeVisible();
    await expect(card.getByTestId('van-card-soc')).toHaveText(/^\d{1,3}%$/);
    const c = await rectOf(page, `[data-van-card="${id}"]`);
    const m = await rectOf(page, 'section[aria-label="Live map"]');
    expect(c.x0 >= m.x0 && c.x1 <= m.x1 && c.y0 >= m.y0 && c.y1 <= m.y1, 'the card is inside the map').toBe(true);
    await layoutChecks(page, 390);
    await shot(page, '2-command', 'van-card-390', false);
    await card.getByRole('link', { name: 'Open vehicle' }).click();
    await expect(page).toHaveURL(new RegExp(`/vehicles/${id}$`));
  });

  for (const w of WIDTHS) {
    test(`layout at ${w} px: no overflow, no overlapping or clipped text${w < 1024 ? ', 44 px touch targets' : ''}`, { tag: w === 390 ? ['@mobile'] : [] }, async ({ page }) => {
      await open(page, w);
      await expect(page.locator('section[aria-label="Today"] .card').first()).toBeVisible();
      await layoutChecks(page, w);
      await calloutsInsideMap(page); // whichever callouts are on the map now
      await shot(page, '2-command', `command-${w}`);
    });
  }
});
