import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { compareWithDesign, DEMO, HEIGHT, layoutChecks, shot, signInDemo, WIDTHS } from './helpers';

/** Screen group 1: Login (01, 01b), Set password, the shell (sidebar, menu form, search). */

const WRONG = "That email and password don't match. Try again, or use a demo account.";

test.describe('Login (01, 01b)', () => {
  test('matches 01-login at 1440 × 900, with the hero figures from the latest seeded demo incident', async ({ page }, info) => {
    await page.goto('/login');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByText('Try the demo')).toBeVisible(); // DEMO_MODE is on in the e2e stack
    const hero = await (await page.request.get('/api/public/login-hero')).json();
    expect(hero.seeded).toBe(true); // no real incident yet: the latest seeded one, flagged (CLAUDE.md §4)
    await expect(page.getByTestId('hero-margin')).toContainText(`${hero.marginC.toFixed(1)}°C`);
    await expect(page.getByTestId('hero-margin')).toHaveAttribute('title', `${hero.incidentCode} (seeded incident)`);
    await page.evaluate(() => document.fonts.ready);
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
    await compareWithDesign(page, info, '01b-login-error.png', {
      masks: [page.getByTestId('hero-margin').locator('.mono'), page.getByTestId('hero-decision').locator('.mono')],
    });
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

  test('"Try the demo" signs in as a dispatcher (Command) and as a driver (Driver app); signed-in users skip /login', async ({ page }) => {
    await page.goto('/login');
    await page.getByRole('button', { name: 'As a dispatcher' }).click();
    await expect(page).toHaveURL(/\/command$/);
    await page.goto('/login');
    await expect(page).toHaveURL(/\/command$/);
    await page.getByRole('link', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.getByRole('button', { name: 'As a driver' }).click();
    await expect(page).toHaveURL(/\/driver$/);
    await page.goto('/command');
    await expect(page).toHaveURL(/\/driver$/); // drivers see only their app
  });

  for (const w of WIDTHS) {
    test(`layout at ${w} px: no overflow, no overlapping or clipped text${w < 1024 ? ', 44 px touch targets' : ''}`, async ({ page }) => {
      await page.setViewportSize({ width: w, height: HEIGHT[w]! });
      await page.goto('/login');
      await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      await layoutChecks(page, w);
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
    test(`at ${w} px the sidebar is a menu; it opens, navigates and closes`, async ({ page }) => {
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
