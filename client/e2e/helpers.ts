import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Locator, type Page, type TestInfo } from '@playwright/test';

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
      if (hidesX && el.scrollWidth > el.clientWidth + 1 && cs.textOverflow !== 'ellipsis' && el.innerText.trim() && !el.dataset.clipOk) {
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
      if (label && (el as HTMLInputElement).type !== 'checkbox' && label.querySelector('input,select,textarea') === el && label.innerText.trim() && box.height > r.height + 20) {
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
export async function compareWithDesign(
  page: Page, info: TestInfo, design: string, opts: { masks?: Locator[]; maxRatio?: number; tol?: number; maskText?: boolean; shift?: number } = {},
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
  const actual = (await page.screenshot({ fullPage: false })).toString('base64');
  const res = await page.evaluate(async ({ a, e, rects, tol, shift }) => {
    const load = (src: string) => new Promise<HTMLImageElement>((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = `data:image/png;base64,${src}`; });
    const [ia, ie] = await Promise.all([load(a), load(e)]);
    const w = Math.min(ia.width, ie.width);
    const h = Math.min(ia.height, ie.height);
    const ctx = (img: HTMLImageElement) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d')!; x.drawImage(img, 0, 0); return x.getImageData(0, 0, w, h); };
    const da = ctx(ia).data;
    const de = ctx(ie).data;
    const out = document.createElement('canvas'); out.width = w; out.height = h;
    const ox = out.getContext('2d')!;
    const diff = ox.createImageData(w, h);
    let n = 0;
    let counted = 0;
    const masked = (x: number, y: number) => rects.some((r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (masked(x, y)) { diff.data[i] = 200; diff.data[i + 1] = 200; diff.data[i + 2] = 255; diff.data[i + 3] = 255; continue; }
        counted++;
        const d = Math.max(Math.abs(da[i]! - de[i]!), Math.abs(da[i + 1]! - de[i + 1]!), Math.abs(da[i + 2]! - de[i + 2]!));
        let off = d > tol;
        // Spatial tolerance: font metrics move boxes by a few px; a pixel matches if the design has it within `shift` px.
        for (let dy = -shift; off && dy <= shift; dy++) {
          for (let dx = -shift; off && dx <= shift; dx++) {
            const xx = x + dx, yy = y + dy;
            if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
            const j = (yy * w + xx) * 4;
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
  }, { a: actual, e: expected, rects, tol: opts.tol ?? 48, shift: opts.shift ?? 3 });
  const out = info.outputPath(`diff-${design}`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, Buffer.from(res.png, 'base64'));
  await info.attach(`diff-${design}`, { path: out, contentType: 'image/png' });
  console.info(`[design] ${design}: ${(res.ratio * 100).toFixed(2)} % of compared pixels differ (${res.diffPixels})`);
  expect(res.size.slice(0, 2), 'screenshot size').toEqual(res.size.slice(2, 4));
  expect(res.ratio, `differs from ${design}; see ${out}`).toBeLessThanOrEqual(opts.maxRatio ?? 0.005);
  return res;
}
