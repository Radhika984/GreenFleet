import { expect } from '@playwright/test';
import { demoReset, expectCleanStart, incidentDetail, injectDriving, overheat, signInDemo, test } from './helpers';

/**
 * The guarantee every other spec relies on: no heat of an earlier fault reaches the
 * next test. A van is overheated, left to get hot, and reset; the same van's next incident must show
 * only its own rise.
 */
test('a van that overheated in one test starts cool in the next: its new chart shows only the new fault', async ({ page }) => {
  test.setTimeout(420_000);
  await signInDemo(page, 'dispatcher');
  const first = await overheat(page);
  const van = first.vanId;
  // Well past its detection, so real heat is left behind when the test ends.
  await expect.poll(async () => Math.max(...(await incidentDetail(page, first.code)).chart!.points.map(([, c]) => c)), { timeout: 120_000, intervals: [1000] }).toBeGreaterThan(Number(first.facts.caughtC) + 2);

  const cooled = await demoReset(page);
  console.info(`[clean] ${JSON.stringify(cooled)}`);
  expect(cooled.map((c) => c.van), 'the reset found and removed the heat').toContain(van);
  expect(await demoReset(page), 'nothing is left for a second reset').toEqual([]);

  const again = await overheat(page, van);
  expect(again.code).not.toBe(first.code);
  expectCleanStart(again);
  console.info(`[clean] ${again.vanId}: caught at ${again.facts.caughtC}, readings before ${JSON.stringify(again.chart!.points.map(([, c]) => c).slice(0, 4))}`);
});

test('a fault stopped before its alarm leaves nothing either: no late alarm, and the next fault is accepted', async ({ page }) => {
  test.setTimeout(240_000);
  await signInDemo(page, 'dispatcher');
  const vans = (await (await page.request.get('/api/vans')).json()) as { code: string; status: string }[];
  const van = await injectDriving(page, vans.filter((v) => v.status === 'moving').map((v) => v.code));
  // Long enough to warm the pack, too short for the alarm (21 to 31 s in the sweep).
  await page.waitForTimeout(12_000);
  const cooled = await demoReset(page);
  console.info(`[clean] stopped early: ${JSON.stringify(cooled)}`);
  expect(cooled.map((c) => c.van)).toContain(van);
  // Past the time the alarm would have come.
  await page.waitForTimeout(30_000);
  const open = (await (await page.request.get('/api/incidents?state=open')).json()) as { items: { kind: string }[] };
  expect(open.items.filter((x) => x.kind === 'battery_heat')).toEqual([]);
  await overheat(page);
});
