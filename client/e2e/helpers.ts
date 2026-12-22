import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test as base, type APIRequestContext, type Locator, type Page, type TestInfo } from '@playwright/test';

const here = dirname(fileURLToPath(import.meta.url));
export const DESIGN = join(here, '../../design/screenshots');
export const WIDTHS = [390, 768, 1440] as const;
export const HEIGHT: Record<number, number> = { 390: 844, 768: 1024, 1440: 900 };

/** The e2e stack's demo accounts (server/test/e2e/stack.ts). */
export const DEMO = {
  dispatcherEmail: 'dispatcher@demo.greenfleet.test',
  dispatcherPassword: 'demo-dispatcher-pass',
  driverEmail: 'driver@demo.greenfleet.test',
  driverPassword: 'demo-driver-pass',
};

/**
 * Signs in to a demo account with its password (still a demo session). The "Try the demo" endpoint
 * allows 20 sign-ins per IP per 15 min, which repeated runs would use up; the buttons themselves
 * are tested in the Login spec. The cookie lands in the page's context.
 */
export async function signInDemo(page: Page, role: 'dispatcher' | 'driver'): Promise<void> {
  const data = role === 'dispatcher'
    ? { email: DEMO.dispatcherEmail, password: DEMO.dispatcherPassword, remember: true }
    : { email: DEMO.driverEmail, password: DEMO.driverPassword, remember: true };
  const r = await page.request.post('/api/auth/login', { data });
  expect(r.status(), await r.text()).toBe(200);
}

/** No horizontal page overflow (design-lock §1.8). */
export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const o = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: window.innerWidth }));
  expect(o.sw, `page is ${o.sw} px wide in a ${o.w} px window`).toBeLessThanOrEqual(o.w);
}

/**
 * No overlapping or clipped text: every visible text run is checked against every other one, and
 * any element that hides overflowing text must do it with the designed ellipsis.
 */
export async function expectTextLaidOut(page: Page): Promise<void> {
  const problems = await page.evaluate(() => {
    const out: string[] = [];
    const runs: { r: DOMRect; t: string; el: Element }[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = (n.textContent ?? '').trim();
      if (!t) continue;
      const el = n.parentElement!;
      if (el.closest('svg,[aria-hidden="true"],[hidden]')) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of Array.from(range.getClientRects())) {
        if (r.width < 1 || r.height < 1) continue;
        // Text under an overlay (the search card, the bell dropdown) is covered, not overlapping.
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (top && !el.contains(top) && !top.contains(el)) continue;
        runs.push({ r, t, el });
      }
    }
    for (let i = 0; i < runs.length; i++) {
      for (let j = i + 1; j < runs.length; j++) {
        const a = runs[i]!.r;
        const b = runs[j]!.r;
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 2 && oy > 2 && runs[i]!.el !== runs[j]!.el) out.push(`overlap: “${runs[i]!.t}” / “${runs[j]!.t}”`);
      }
    }
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || el.closest('svg')) continue;
      const hidesX = cs.overflowX === 'hidden' || cs.overflowX === 'clip';
      // Clipped means the box's own text runs past its edge (a decorative drawing it crops, such as
      // the Login hero map, is not text).
      const textPastEdge = () => {
        const box = el.getBoundingClientRect();
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          if (!n.textContent?.trim() || n.parentElement?.closest('svg')) continue;
          const range = document.createRange();
          range.selectNodeContents(n);
          for (const r of Array.from(range.getClientRects())) if (r.width >= 1 && (r.left < box.left - 1 || r.right > box.right + 1)) return true;
        }
        return false;
      };
      if (hidesX && el.scrollWidth > el.clientWidth + 1 && cs.textOverflow !== 'ellipsis' && el.innerText.trim() && !el.dataset.clipOk && textPastEdge()) {
        out.push(`clipped: ${el.tagName.toLowerCase()} “${el.innerText.trim().slice(0, 40)}”`);
      }
    }
    return out;
  });
  expect(problems, problems.join('\n')).toEqual([]);
}

/** Touch targets of at least 44 × 44 px (phones and tablets; ). */
export async function expectTouchTargets(page: Page): Promise<void> {
  const small = await page.evaluate(() => {
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('a[href],button,input,select,textarea,[role="tab"]'))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden') continue;
      // A checkbox counts with its label, which is the target.
      // An input inside a label counts with its label, which is the target.
      const label = el instanceof HTMLInputElement ? el.closest('label') : null;
      const box = label ? label.getBoundingClientRect() : r;
      if (label && !['checkbox', 'radio'].includes((el as HTMLInputElement).type) && label.querySelector('input,select,textarea') === el && label.innerText.trim() && box.height > r.height + 20) {
        // A field with a text label above it ("Work email"): the field itself is the target.
        if (r.height < 44 - 0.5) out.push(`input “${label.innerText.trim().slice(0, 30)}” ${Math.round(r.width)}×${Math.round(r.height)}`);
        continue;
      }
      if (box.height < 44 - 0.5 || box.width < 44 - 0.5) out.push(`${el.tagName.toLowerCase()} “${(el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 30)}” ${Math.round(box.width)}×${Math.round(box.height)}`);
    }
    return out;
  });
  expect(small, small.join('\n')).toEqual([]);
}

export async function layoutChecks(page: Page, width: number): Promise<void> {
  await expectNoHorizontalOverflow(page);
  await expectTextLaidOut(page);
  if (width < 1024) await expectTouchTargets(page);
}

/** Saves a screenshot for the owner's approval batch (client/screens/<group>/…). */
export async function shot(page: Page, group: string, name: string, fullPage = true): Promise<void> {
  const file = join(here, '../screens', group, `${name}.png`);
  mkdirSync(dirname(file), { recursive: true });
  await page.screenshot({ path: file, fullPage });
}

/**
 * Compares the page with a design screenshot (Phase 8; pixel for pixel outside `masks`, which
 * cover data values and the map). Both images are decoded and compared in the browser's canvas,
 * so no image library is needed. A pixel differs when any channel differs by more than `tol`.
 * Writes the diff image next to the test's output.
 */
/**
 * A part of the page compared with the design at an offset: page pixel (x, y) against design pixel
 * (x + dx, y + dy). Live screens use regions where real data moves things the design fixes (Command:
 * the queue's real cards set the map's height, so the legend and the KPI row sit lower or higher).
 */
export interface Region { x: number; y: number; width: number; height: number; dx?: number; dy?: number; name?: string }

export async function compareWithDesign(
  page: Page, info: TestInfo, design: string, opts: { masks?: Locator[]; maxRatio?: number; tol?: number; maskText?: boolean; shift?: number; regions?: Region[] } = {},
): Promise<{ ratio: number; diffPixels: number }> {
  const expected = readFileSync(join(DESIGN, design)).toString('base64');
  const rects = [];
  for (const m of opts.masks ?? []) {
    for (const b of await m.all()) {
      const r = await b.boundingBox();
      if (r) rects.push(r);
    }
  }
  // The design screenshots were rendered in the system font (SF Pro / SF Mono), not IBM Plex, so
  // glyph pixels cannot match; text runs (padded 4 px) are masked and checked by position instead.
  if (opts.maskText !== false) {
    rects.push(...(await page.evaluate(() => {
      const out: { x: number; y: number; width: number; height: number }[] = [];
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (!(n.textContent ?? '').trim()) continue;
        const r = document.createRange();
        r.selectNodeContents(n);
        // SF Pro is about 15 % wider than Plex: widen each run so the design's glyphs are covered too.
        for (const b of Array.from(r.getClientRects())) out.push({ x: b.left - 4, y: b.top - 4, width: b.width * 1.15 + 8, height: b.height + 8 });
      }
      for (const el of Array.from(document.querySelectorAll('input'))) {
        const ph = (el as HTMLInputElement).placeholder;
        if (!ph) continue;
        const b = el.getBoundingClientRect();
        out.push({ x: b.left + 8, y: b.top + 6, width: b.width - 16, height: b.height - 12 });
      }
      return out;
    })));
  }
  // With regions (live screens), the whole page: a long live queue can make it taller than the
  // window, and each region is compared where it really is (its dx/dy map it onto the design).
  const actual = (await page.screenshot({ fullPage: !!opts.regions })).toString('base64');
  // Boxes are measured in the window; a full-page image is in page coordinates: add the scroll.
  const scroll = opts.regions ? await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY })) : { x: 0, y: 0 };
  const shiftBox = <T extends { x: number; y: number }>(b: T): T => ({ ...b, x: b.x + scroll.x, y: b.y + scroll.y });
  const res = await page.evaluate(async ({ a, e, rects, tol, shift, regions }) => {
    const load = (src: string) => new Promise<HTMLImageElement>((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = `data:image/png;base64,${src}`; });
    const [ia, ie] = await Promise.all([load(a), load(e)]);
    // Page pixels are indexed in the page image (w × h), design pixels in the design image (we × he).
    const w = regions ? ia.width : Math.min(ia.width, ie.width);
    const h = regions ? ia.height : Math.min(ia.height, ie.height);
    const we = regions ? ie.width : w;
    const he = regions ? ie.height : h;
    const ctx = (img: HTMLImageElement, cw: number, ch: number) => { const c = document.createElement('canvas'); c.width = cw; c.height = ch; const x = c.getContext('2d')!; x.drawImage(img, 0, 0); return x.getImageData(0, 0, cw, ch); };
    const da = ctx(ia, w, h).data;
    const de = ctx(ie, we, he).data;
    const out = document.createElement('canvas'); out.width = w; out.height = h;
    const ox = out.getContext('2d')!;
    const diff = ox.createImageData(w, h);
    let n = 0;
    let counted = 0;
    const masked = (x: number, y: number) => rects.some((r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const reg = regions ? regions.find((r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) : null;
        if (masked(x, y) || (regions && !reg)) { diff.data[i] = 200; diff.data[i + 1] = 200; diff.data[i + 2] = 255; diff.data[i + 3] = 255; continue; }
        // Whole pixels: a fractional offset indexes a different pixel, or none (which would count as a match).
        const ox0 = Math.round(reg?.dx ?? 0), oy0 = Math.round(reg?.dy ?? 0);
        counted++;
        const ex = x + ox0, ey = y + oy0;
        if (ex < 0 || ey < 0 || ex >= we || ey >= he) { counted--; continue; }
        const k = (ey * we + ex) * 4; if (de[k] === undefined) throw new Error(`no design pixel at ${ex},${ey}`);
        const d = Math.max(Math.abs(da[i]! - de[k]!), Math.abs(da[i + 1]! - de[k + 1]!), Math.abs(da[i + 2]! - de[k + 2]!));
        let off = d > tol;
        // Spatial tolerance: font metrics move boxes by a few px; a pixel matches if the design has it within `shift` px.
        for (let dy = -shift; off && dy <= shift; dy++) {
          for (let dx = -shift; off && dx <= shift; dx++) {
            const xx = ex + dx, yy = ey + dy;
            if (xx < 0 || yy < 0 || xx >= we || yy >= he) continue;
            const j = (yy * we + xx) * 4;
            if (Math.max(Math.abs(da[i]! - de[j]!), Math.abs(da[i + 1]! - de[j + 1]!), Math.abs(da[i + 2]! - de[j + 2]!)) <= tol) off = false;
          }
        }
        if (off) n++;
        const g = Math.round((da[i]! + da[i + 1]! + da[i + 2]!) / 12 + 170);
        diff.data[i] = off ? 255 : g; diff.data[i + 1] = off ? 0 : g; diff.data[i + 2] = off ? 0 : g; diff.data[i + 3] = 255;
      }
    }
    ox.putImageData(diff, 0, 0);
    return { diffPixels: n, ratio: n / Math.max(1, counted), png: out.toDataURL('image/png').split(',')[1]!, size: [ia.width, ia.height, ie.width, ie.height] };
  }, {
    a: actual, e: expected, rects: rects.map(shiftBox), tol: opts.tol ?? 48, shift: opts.shift ?? 3,
    // A region's dx/dy were measured from its window position; keep its design target where it was.
    regions: opts.regions ? opts.regions.map((r) => ({ ...shiftBox(r), dx: (r.dx ?? 0) - scroll.x, dy: (r.dy ?? 0) - scroll.y })) : null,
  });
  const out = info.outputPath(`diff-${design}`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, Buffer.from(res.png, 'base64'));
  await info.attach(`diff-${design}`, { path: out, contentType: 'image/png' });
  console.info(`[design] ${design}: ${(res.ratio * 100).toFixed(2)} % of compared pixels differ (${res.diffPixels})`);
  if (!opts.regions) expect(res.size.slice(0, 2), 'screenshot size').toEqual(res.size.slice(2, 4));
  else expect(res.size[0], 'screenshot width').toBe(res.size[2]);
  expect(res.ratio, `differs from ${design}; see ${out}`).toBeLessThanOrEqual(opts.maxRatio ?? 0.005);
  return res;
}

/** Map palette (design-lock §7.4) for the map-tone comparison: each pixel goes to the nearest colour within 6. */
export const MAP_PALETTE = { land: '#EEECE5', blocks: '#E6E3DA', parks: '#DDE7D3', water: '#C8DCE5', streets: '#FCFBF9', casing: '#D9D4C7' } as const;
export type Tone = Record<keyof typeof MAP_PALETTE | 'other', number>;

/**
 * The map's tone (CLAUDE.md §10 Phase 11 "compare the map area by style"): the share
 * of each map colour inside a box of the page and of a design screenshot, in percent. Real roads differ
 * from the design's, so the map is compared by how much land, block, park, water and street it shows.
 */
export async function mapTone(page: Page, box: Region, design: string, designBox: Region): Promise<{ built: Tone; design: Tone }> {
  const built = (await page.screenshot()).toString('base64');
  const expected = readFileSync(join(DESIGN, design)).toString('base64');
  return page.evaluate(async ({ a, e, box, designBox, palette }) => {
    const load = (src: string) => new Promise<HTMLImageElement>((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = `data:image/png;base64,${src}`; });
    const rgb = Object.entries(palette).map(([k, h]) => [k, [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16))] as const);
    const tone = (img: HTMLImageElement, b: { x: number; y: number; width: number; height: number }) => {
      const c = document.createElement('canvas'); c.width = b.width; c.height = b.height;
      const x = c.getContext('2d')!; x.drawImage(img, -b.x, -b.y);
      const d = x.getImageData(0, 0, b.width, b.height).data;
      const n: Record<string, number> = Object.fromEntries([...rgb.map(([k]) => [k, 0]), ['other', 0]]);
      for (let i = 0; i < d.length; i += 4) {
        let best = 'other', bd = 7;
        for (const [k, v] of rgb) { const dd = Math.max(Math.abs(d[i]! - v[0]!), Math.abs(d[i + 1]! - v[1]!), Math.abs(d[i + 2]! - v[2]!)); if (dd < bd) { bd = dd; best = k; } }
        n[best]!++;
      }
      const total = b.width * b.height;
      return Object.fromEntries(Object.entries(n).map(([k, v]) => [k, Math.round((1000 * v) / total) / 10]));
    };
    const [ia, ie] = await Promise.all([load(a), load(e)]);
    return { built: tone(ia, box), design: tone(ie, designBox) } as never;
  }, { a: built, e: expected, box: { ...box, x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }, designBox, palette: MAP_PALETTE });
}

/** The e2e server runs on its own clock (2030); the browser is set to it so ages and the live clock agree. */
export async function useServerClock(page: Page): Promise<void> {
  const { clockOffsetMs } = JSON.parse(readFileSync(join(tmpdir(), 'greenfleet-e2e-state.json'), 'utf8')) as { clockOffsetMs?: number };
  await page.clock.install({ time: Date.now() + (clockOffsetMs ?? 0) });
}

/** The e2e stack's control port (server/test/e2e/stack.ts). */
export const CONTROL = 'http://127.0.0.1:4101';
/** The vans that still held an earlier fault's heat, and were cooled. */
export type Cooled = { van: string; hottestC: number; overC: number }[];
/** Clean demo and van state. The stack answers 500, naming the vans, if any fault, demo pace or leftover heat remains. */
export async function cleanState(request: APIRequestContext): Promise<Cooled> {
  const r = await request.post(`${CONTROL}/demo-reset`);
  expect(r.status(), await r.text()).toBe(200);
  return ((await r.json()) as { cooled: Cooled }).cooled;
}
export const demoReset = (page: Page): Promise<Cooled> => cleanState(page.request);

/**
 * Every spec uses this `test`: each test starts from a clean, checked van state,
 * so no fault or heat of an earlier test, in any browser project, reaches it.
 */
export const test = base.extend<{ cleanVans: void }>({
  cleanVans: [async ({ request }, use) => { await cleanState(request); await use(); }, { auto: true, timeout: 45_000 }],
});

export interface IncidentDetail {
  code: string; vanId: string; state: string; detectedAt: string | null; managedBy: string; type: string; injected: boolean;
  facts: Record<string, number | string | null>; reroute: { optionId: string | null; routeId: string | null; arrivedAt: string | null } | null;
  chart: { points: [number, number][]; limitC: number; forecastAt: number | null } | null;
  candidates: { name: string; chosen: boolean; score: number }[]; events: { kind: string; text: string }[];
}
export const incidentDetail = async (page: Page, code: string) => (await (await page.request.get(`/api/incidents/${code}`)).json()) as IncidentDetail;

/**
 * Injects the overheat on the first of these vans that is driving now, and returns it. A van standing at
 * a drop answers 202 and would get its fault only when it leaves (at most 2 min later, or never), so that
 * request is dropped and the next van is asked.
 */
export async function injectDriving(page: Page, vans: string[]): Promise<string> {
  for (const end = Date.now() + 180_000; Date.now() < end; ) {
    for (const van of vans) {
      const r = await page.request.post('/api/demo/inject', { data: { vanCode: van } });
      expect([200, 202], await r.text()).toContain(r.status());
      if (r.status() === 200) return van;
      await demoReset(page);
    }
    await page.waitForTimeout(2_000);
  }
  throw new Error(`none of ${vans.join(', ')} drove within 3 minutes`);
}

/** A clean demo state, then a real overheat on the driving van farthest from the depot (as Command's 02 test). */
export async function overheat(page: Page, van?: string): Promise<IncidentDetail> {
  await demoReset(page);
  const meta = await (await page.request.get('/api/map/meta')).json() as { depot: { x: number; y: number } };
  const vans = await (await page.request.get('/api/vans')).json() as { code: string; status: string }[];
  const states = await Promise.all(vans.filter((v) => v.status === 'moving').map(async (v) => {
    const st = await (await page.request.get(`/api/driver/state?van=${v.code}`)).json() as { route: { paths: [number, number][][] } | null };
    const p = st.route?.paths[0]?.[0];
    return { code: v.code, m: p ? Math.hypot(p[0] - meta.depot.x, p[1] - meta.depot.y) : 0 };
  }));
  const code = await injectDriving(page, van ? [van] : states.sort((a, b) => b.m - a.m).map((s) => s.code));
  let found: IncidentDetail | null = null;
  await expect.poll(async () => {
    for (const it of ((await (await page.request.get('/api/incidents?state=open')).json()) as { items: { code: string; kind: string }[] }).items.filter((x) => x.kind === 'battery_heat')) {
      const d = await incidentDetail(page, it.code);
      if (d.vanId === code && d.injected && d.reroute?.routeId) found = d;
    }
    return found !== null;
  }, { timeout: 150_000, intervals: [500] }).toBe(true);
  expectCleanStart(found!);
  return found!;
}

/** The chart before the detection shows this fault only: nothing at the limit, no old heat. */
export function expectCleanStart(d: IncidentDetail): void {
  const at = new Date(d.detectedAt!).getTime();
  const before = d.chart!.points.filter(([t]) => t < at).map(([, c]) => c);
  expect(before.length, 'readings before the detection').toBeGreaterThan(0);
  expect(Math.max(...before), 'hottest reading before the detection').toBeLessThan(d.chart!.limitC);
  expect(Math.max(...before), 'hottest reading before the detection').toBeLessThanOrEqual(Number(d.facts.caughtC) + 0.1);
}

/**
 * These requests fail until "Try again" is clicked. The pages also reload by themselves on live events, so
 * lifting the failure before the click would let a page recover on its own and take the button away.
 */
export async function failUntilTryAgain(page: Page, url: string): Promise<void> {
  await page.addInitScript(() => {
    document.addEventListener('click', (e) => { if ((e.target as Element).closest?.('button')?.textContent === 'Try again') (window as unknown as { tried: boolean }).tried = true; }, { capture: true });
  });
  await page.route(url, async (r) => ((await page.evaluate(() => (window as unknown as { tried?: boolean }).tried === true).catch(() => false)) ? r.continue() : r.fulfill({ status: 500, body: '{}' })));
}
