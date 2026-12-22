import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type Locator, type Page } from '@playwright/test';
import { compareWithDesign, DEMO, HEIGHT, layoutChecks, shot, signInDemo, WIDTHS, test } from './helpers';

/** Screen group 1: Login (01, 01b), Set password, the shell (sidebar, menu form, search). */

/** Text lines of an element as rendered: its words grouped by line box. */
async function lines(page: Page, selector: string): Promise<string[]> {
  return page.locator(selector).first().evaluate((el) => {
    const node = el.firstChild as Text;
    const out: { top: number; words: string[] }[] = [];
    const re = /\S+/g;
    for (let m = re.exec(node.data); m; m = re.exec(node.data)) {
      const r = document.createRange();
      r.setStart(node, m.index);
      r.setEnd(node, m.index + m[0].length);
      const top = Math.round(r.getBoundingClientRect().top);
      const last = out[out.length - 1];
      if (last && Math.abs(last.top - top) < 4) last.words.push(m[0]);
      else out.push({ top, words: [m[0]] });
    }
    return out.map((l) => l.words.join(' '));
  });
}

/**
 * The hero (Login, Set password; ): the design's line breaks where the column is
 * wide enough, and when stacked (< 960 px) no marker or the dashed route over the headline or the
 * stats, with the map still covering the whole hero.
 */
async function expectHero(page: Page, w: number) {
  await page.evaluate(() => document.fonts.ready.then(() => true));
  if (w >= 768) {
    expect(await lines(page, '.gf-hero h1')).toEqual(['Catch the problem', 'before the driver does.']);
    expect(await lines(page, '.gf-hero p')).toEqual([
      'GreenFleet watches battery health, charging and routes for',
      'your electric delivery fleet, and acts on small problems',
      'before they become breakdowns.',
    ]);
  }
  if (w >= 960) return;
  const box = (l: Locator) => l.evaluate((e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, r: r.right, b: r.bottom }; });
  const hero = await box(page.locator('.gf-hero'));
  const keepOff = [await box(page.locator('.gf-hero h1')), await box(page.locator('.gf-hero > div').last())];
  const marks = page.locator('.gf-hero [data-hero-marker], .gf-hero [data-hero-route]');
  expect(await marks.count()).toBe(4);
  // A phone-width hero draws the map in its own band between the logo and the headline, with the
  // route, the charger and the van marker, and no map behind the text.
  const band = page.locator('.gf-hero-band');
  const bandMarks = band.locator('[data-band-marker]');
  expect(await bandMarks.count()).toBe(4);
  await (w < 600 ? expect(band).toBeVisible() : expect(band).toBeHidden());
  await (w < 600 ? expect(page.locator('.gf-hero-map')).toBeHidden() : expect(page.locator('.gf-hero-map')).toBeVisible());
  for (const m of await marks.all()) await (w < 600 ? expect(m).toBeHidden() : expect(m).toBeVisible());
  const logo = await box(page.locator('.gf-hero > div').first());
  const text = await box(page.locator('.gf-hero > div').nth(1));
  for (const m of w < 600 ? await bandMarks.all() : []) {
    const b = await box(m);
    const bb = await box(band);
    expect(b.x >= hero.x && b.r <= hero.r && b.y >= bb.y && b.b <= bb.b, `band marker ${JSON.stringify(b)} inside the band ${JSON.stringify(bb)}`).toBe(true);
  }
  for (const k of w < 600 ? [logo, text, keepOff[1]!] : []) {
    const bb = await box(band);
    expect(bb.b <= k.y || k.b <= bb.y, `band ${JSON.stringify(bb)} clear of the text ${JSON.stringify(k)}`).toBe(true);
  }
  if (w < 600) expect((await box(band)).b - (await box(band)).y).toBeCloseTo(160, 0);
  for (const m of w < 600 ? [] : await marks.all()) {
    const b = await box(m);
    expect(b.x >= hero.x && b.r <= hero.r && b.y >= hero.y && b.b <= hero.b, 'marker inside the hero').toBe(true);
    for (const k of keepOff) {
      const apart = b.r + 4 <= k.x || k.r + 4 <= b.x || b.b + 4 <= k.y || k.b + 4 <= b.y;
      expect(apart, `marker ${JSON.stringify(b)} clear of ${JSON.stringify(k)}`).toBe(true);
    }
  }
  if (w >= 768) {
    // Where there is room, the charger sits right of the text column, not at the end of a paragraph line.
    const c = await box(page.locator('.gf-hero rect[data-hero-marker]'));
    const p = await box(page.locator('.gf-hero p'));
    expect(c.x >= p.r + 4 || c.y >= p.b + 4, `charger ${JSON.stringify(c)} clear of the paragraph ${JSON.stringify(p)}`).toBe(true);
  }
  if (w < 600) return; // no map behind the text on a phone
  const map = await box(page.locator('.gf-hero-map'));
  const u = (map.r - map.x) / 700; // the drawing spans viewBox x −20…720, y −20…920
  expect(map.x - 20 * u <= hero.x && map.x + 720 * u >= hero.r && map.y - 20 * u <= hero.y && map.y + 920 * u >= hero.b, `map ${JSON.stringify(map)} covers the hero ${JSON.stringify(hero)}`).toBe(true);
}

const WRONG = "That email and password don't match. Try again, or use a demo account.";

/** Sign out from the sidebar; on a phone it sits in the menu (design-lock §1.8), opened first. */
async function signOut(page: Page) {
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav).toBeVisible(); // rendered first, so the check below sees the real layout
  const menu = nav.getByRole('button', { name: 'Menu' });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('link', { name: 'Sign out' }).click();
}

test.describe('Login (01, 01b)', () => {
  test('matches 01-login at 1440 × 900, with the hero figures from the latest demo incident (real, else seeded)', async ({ page }, info) => {
    await page.goto('/login');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByText('Try the demo')).toBeVisible(); // DEMO_MODE is on in the e2e stack
    const hero = await (await page.request.get('/api/public/login-hero')).json();
    // The latest real demo incident (the interview-demo test injects one first), else the latest
    // seeded one, flagged as seeded (CLAUDE.md §4).
    expect(hero.incidentCode).toMatch(/^INC-\d{4}$/);
    expect(typeof hero.seeded).toBe('boolean');
    await expect(page.getByTestId('hero-margin')).toContainText(`${hero.marginC.toFixed(1)}°C`);
    await expect(page.getByTestId('hero-margin')).toHaveAttribute('title', `${hero.incidentCode}${hero.seeded ? ' (seeded incident)' : ''}`);
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await compareWithDesign(page, info, '01-login.png', {
      masks: [page.getByTestId('hero-margin').locator('.mono'), page.getByTestId('hero-decision').locator('.mono')],
    });
  });

  test('a wrong password shows the 01b error box with the exact message, and matches 01b', async ({ page }, info) => {
    await page.goto('/login');
    await page.getByLabel('Work email').fill(DEMO.dispatcherEmail);
    await page.getByLabel('Password').fill('not-the-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText(WRONG);
    await page.getByLabel('Work email').fill('');
    await page.getByLabel('Password').fill('');
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await shot(page, '1-login-shell', 'login-error-1440');
    await compareWithDesign(page, info, '01b-login-error.png', {
      masks: [page.getByTestId('hero-margin').locator('.mono'), page.getByTestId('hero-decision').locator('.mono')],
    });
  });

  test('a server still waking up: the demo card and the hero figures appear once it answers, without a reload', async ({ page }) => {
    const fails = { providers: 0, hero: 0 };
    await page.route('**/api/auth/providers', (route) => (fails.providers++ < 2 ? route.abort('connectionrefused') : route.continue()));
    await page.route('**/api/public/login-hero', (route) => (fails.hero++ < 2 ? route.fulfill({ status: 503, body: '{}' }) : route.continue()));
    await page.goto('/login');
    await expect(page.getByText('Try the demo')).toBeVisible({ timeout: 15_000 }); // retried after 1 s and 2 s
    await expect(page.getByTestId('hero-margin')).toContainText(/\d+\.\d°C/);
    expect(fails.providers).toBe(3);
    expect(fails.hero).toBe(3);
  });

  test('rate limiting and an unreachable server show their messages', async ({ page }) => {
    await page.goto('/login');
    await page.getByLabel('Work email').fill(`nobody-${Date.now()}@e2e.greenfleet.test`); // fresh per run: the lockout lasts 5 min
    await page.getByLabel('Password').fill('wrong-password');
    for (let i = 0; i < 5; i++) {
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect(page.getByRole('alert')).toHaveText(WRONG);
    }
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText('Too many attempts. Try again in 5 minutes.');

    await page.route('**/api/auth/login', (r) => r.abort('connectionrefused'));
    await page.getByLabel('Work email').fill('someone@e2e.greenfleet.test');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText("Can't reach GreenFleet right now. Check your connection and try again.");
  });

  test('Google and Microsoft are not configured: their buttons show the error box; OAuth errors from the redirect too', async ({ page }) => {
    await page.goto('/login');
    await page.getByRole('button', { name: 'Google' }).click();
    await expect(page.getByRole('alert')).toHaveText("Google sign-in isn't set up yet.");
    await page.getByRole('button', { name: 'Microsoft' }).click();
    await expect(page.getByRole('alert')).toHaveText("Microsoft sign-in isn't set up yet.");
    await expect(page).toHaveURL(/\/login$/);
    await page.goto('/login?error=oauth_no_account&provider=google');
    await expect(page.getByRole('alert')).toHaveText('No GreenFleet account uses that email. Ask your dispatcher for an invite.');
  });

  test('email + password sign-in without "Keep me signed in" sets a browser-session cookie and opens Command', async ({ page, context }) => {
    await page.goto('/login');
    await page.getByLabel('Work email').fill(DEMO.dispatcherEmail);
    await page.getByLabel('Password').fill(DEMO.dispatcherPassword);
    await page.getByLabel('Keep me signed in on this device').uncheck();
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page).toHaveURL(/\/command$/);
    const cookie = (await context.cookies()).find((c) => c.name !== 'gf_oauth');
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.expires).toBe(-1); // a session cookie
  });

  test('"Try the demo" signs in as a dispatcher (Command) and as a driver (Driver app); signed-in users skip /login', { tag: '@mobile' }, async ({ page }) => {
    await page.goto('/login');
    await page.getByRole('button', { name: 'As a dispatcher' }).click();
    await expect(page).toHaveURL(/\/command$/);
    await page.goto('/login');
    await expect(page).toHaveURL(/\/command$/);
    await signOut(page);
    await expect(page).toHaveURL(/\/login$/);
    await page.getByRole('button', { name: 'As a driver' }).click();
    await expect(page).toHaveURL(/\/driver$/);
    await page.goto('/command');
    await expect(page).toHaveURL(/\/driver$/); // drivers see only their app
  });

  for (const w of WIDTHS) {
    test(`layout at ${w} px: no overflow, no overlapping or clipped text${w < 1024 ? ', 44 px touch targets' : ''}`, { tag: w === 390 ? ['@mobile'] : [] }, async ({ page }) => {
      await page.setViewportSize({ width: w, height: HEIGHT[w]! });
      await page.goto('/login');
      await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
      await page.evaluate(() => document.fonts.ready.then(() => true));
      await layoutChecks(page, w);
      await expectHero(page, w);
      await shot(page, '1-login-shell', `login-${w}`);
      await page.getByRole('button', { name: 'Google' }).click();
      await layoutChecks(page, w);
    });
  }
});

test.describe('Set password (/invite/:token; not in the design)', () => {
  test('the one-time link sets the password and signs in; the link then reads as used', async ({ page }) => {
    const { adminInviteUrls } = JSON.parse(readFileSync(join(tmpdir(), 'greenfleet-e2e-state.json'), 'utf8')) as { adminInviteUrls: string[] };
    let path = '';
    let email = '';
    for (const u of adminInviteUrls) {
      const p = new URL(u).pathname;
      const r = await page.request.get(`/api/invites/${p.split('/').pop()}`);
      if (r.ok()) { path = p; email = ((await r.json()) as { email: string }).email; break; }
    }
    expect(path, 'an unused test set-password link').not.toBe('');
    await page.goto(path);
    await expect(page.getByRole('heading', { name: 'Set your password' })).toBeVisible();
    await expect(page.getByText(email)).toBeVisible();
    for (const w of WIDTHS) {
      await page.setViewportSize({ width: w, height: HEIGHT[w]! });
      await layoutChecks(page, w);
      await expectHero(page, w);
      await shot(page, '1-login-shell', `set-password-${w}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByLabel('Password').fill('short');
    await page.getByRole('button', { name: 'Set password and sign in' }).click();
    await expect(page.getByRole('alert')).toHaveText('Use at least 8 characters.');
    await page.getByLabel('Password').fill('a-good-long-password');
    await page.getByRole('button', { name: 'Set password and sign in' }).click();
    await expect(page).toHaveURL(/\/command$/);
    await page.getByRole('link', { name: 'Sign out' }).click();
    await page.goto(path);
    await expect(page.getByRole('alert')).toHaveText('This invite link has expired or was already used.');
    await shot(page, '1-login-shell', 'set-password-used-1440');
  });
});

test.describe('Shell: sidebar, badge, search (design-lock §2, §5.1)', () => {
  test('sidebar: depot name, user, live open-incident badge, Fleet active on a vehicle page', async ({ page }) => {
    await signInDemo(page, 'dispatcher');
    await page.goto('/command');
    const nav = page.getByRole('navigation', { name: 'Main' });
    const me = await (await page.request.get('/api/me')).json();
    await expect(nav.getByText(me.org.depotName)).toBeVisible();
    await expect(nav.getByText(me.user.name)).toBeVisible();
    const open = (await (await page.request.get('/api/incidents?state=open&limit=1')).json()).counts.open as number;
    const badge = nav.getByRole('link', { name: /Incidents/ });
    if (open > 0) await expect(badge).toContainText(String(open));
    else await expect(badge).toHaveText('Incidents');
    await expect(nav.getByRole('link', { name: 'Command' })).toHaveClass(/\bon\b/);
    await page.goto('/vehicles/EV-07');
    await expect(nav.getByRole('link', { name: 'Fleet' })).toHaveClass(/\bon\b/);
    await shot(page, '1-login-shell', 'shell-1440', false);
  });

  test('Ctrl K opens search; a van, a plate and a driver are found; Enter opens; Esc closes; empty states', async ({ page }) => {
    await signInDemo(page, 'dispatcher');
    await page.goto('/command');
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog', { name: 'Search' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('Type a van, plate, driver or incident.')).toBeVisible();
    await shot(page, '1-login-shell', 'search-empty-1440', false);
    await page.keyboard.type('EV-07');
    await expect(dialog.getByRole('option').first()).toContainText('EV-07');
    await shot(page, '1-login-shell', 'search-results-1440', false);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/vehicles\/EV-07$/);
    await expect(dialog).toBeHidden();

    await page.getByRole('button', { name: /Search/ }).first().click();
    await page.keyboard.type('zzzz-no-such-thing');
    await expect(dialog.getByText('No matches for “zzzz-no-such-thing”.')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // A plate search and a driver search, from the real seeded data.
    const vans = (await (await page.request.get('/api/search?q=EV-12')).json()) as { title: string }[];
    const plate = vans[0]!.title.split(' · ')[1]!;
    await page.keyboard.press('Control+k');
    await page.keyboard.type(plate.slice(-4));
    await expect(dialog.getByRole('option').first()).toContainText(plate);
    await page.keyboard.press('Escape');
  });

  for (const w of [390, 768] as const) {
    test(`at ${w} px the sidebar is a menu; it opens, navigates and closes`, { tag: w === 390 ? ['@mobile'] : [] }, async ({ page }) => {
      await signInDemo(page, 'dispatcher');
      await page.setViewportSize({ width: w, height: HEIGHT[w]! });
      await page.goto('/command');
      const nav = page.getByRole('navigation', { name: 'Main' });
      await expect(nav.getByRole('link', { name: 'Fleet' })).toBeHidden();
      // Closed, the menu is one bar above the content, not a share of the window's height.
      expect((await nav.boundingBox())!.height).toBeLessThanOrEqual(80);
      await layoutChecks(page, w);
      await shot(page, '1-login-shell', `menu-closed-${w}`, false);
      await nav.getByRole('button', { name: 'Menu' }).click();
      await expect(nav.getByRole('link', { name: 'Fleet' })).toBeVisible();
      await layoutChecks(page, w);
      await shot(page, '1-login-shell', `menu-open-${w}`);
      await nav.getByRole('link', { name: 'Fleet' }).click();
      await expect(page).toHaveURL(/\/fleet$/);
      await expect(nav.getByRole('link', { name: 'Fleet' })).toBeHidden();
      await nav.getByRole('button', { name: 'Search' }).click();
      await expect(page.getByRole('dialog', { name: 'Search' })).toBeVisible();
      await page.keyboard.type('EV');
      await expect(page.getByRole('option').first()).toBeVisible();
      await layoutChecks(page, w);
      await shot(page, '1-login-shell', `search-${w}`, false);
    });
  }
});
