# Testing

How GreenFleet is tested, what the latest runs found, and what is not covered.

## Test types

| Type | Tool | What it covers |
|---|---|---|
| Unit | Vitest | pure logic: geometry and projection, the anomaly detector and forecast, A* routing and charger scoring, the charging scheduler, carbon factors, the scorecard, backtest wording, chart geometry in the client |
| Integration | Vitest, Supertest, mongodb-memory-server (a replica set) | the real Express app, MQTT broker and simulator on an in-memory database: ingest, incidents and Autopilot, auth and sessions, work orders in one transaction, charging, carbon, alert rules, demo injection, restarts |
| API contract | Vitest, Supertest | every endpoint (57 routes): authentication, roles, input validation and the error shape |
| Long-running | Vitest, a sweep script | a full simulated day of depot charging in both charging modes, decision time, and the false-alarm sweep |
| End-to-end | Playwright | every screen and state on the real server, simulator and database, whole user journeys, failed loads, three screen widths and phones |
| Visual | Playwright | each of the 26 design screenshots compared with the built screen |

## How to run them

| Command | Runs | Time |
|---|---|---|
| `npm run typecheck` | TypeScript in every workspace | about 1 min |
| `npm test` | the normal suite: unit, integration and API contract in all four workspaces | about 5 min |
| `npm run test:slow` | the full-day test, decision time and the sweep | about 50 min |
| `cd client && npx playwright test --project=chromium` | the end-to-end tests in one browser | about 15 min |

The end-to-end stack starts its own server, simulator and in-memory database, on a fixed clock in March 2030.

## Latest results

| Run | Result |
|---|---|
| Typecheck | clean |
| Normal suite | 574 / 574: shared 34, simulator 17, server 465, client 58. None skipped |
| Long-running tests | 11 / 11 |
| False-alarm sweep | 0 false alarms in 540 scored van-days; 198 / 198 injected faults caught |
| End-to-end, Chromium | 89 / 89 |

Chromium runs on every change. The full browser matrix below last ran on 23 Dec 2026.

## Browsers

| Browser | Tests | Result |
|---|---|---|
| Chromium | all 89 | 89 / 89 |
| Firefox | all 89 | 88 / 89 in the full run; the failure was a test fault, fixed, then passed |
| WebKit | all 89 | 87 / 89 in the full run; both failures were test faults, fixed, then passed |
| Android (Pixel 7 emulation) | the 10 phone tests | 10 / 10 |
| iPhone 13 (emulation) | the 10 phone tests | 10 / 10 |

Every screen is also checked at 390, 768 and 1440 px: no horizontal overflow, no overlapping or clipped text, and
touch targets of at least 44 px on phones and tablets.

## Visual comparison

- All 26 design screenshots are compared pixel by pixel with a 1 % limit.
  - 24 of 26 are at or below 0.37 %.
  - The two Command captures, with the live map around them, are at 0.30 to 0.64 %.
- Live values (numbers, bars, bays) are masked, because the design's numbers are samples.
- The map uses real OpenStreetMap roads, so it is compared by tone instead: the shares of land, blocks, parks and
  streets against design 02.

## False-alarm sweep

`npm run sweep` runs the simulator and the anomaly detector together on an accelerated clock:
- 30 vans, a 24 h warm-up, then 48 scored hours;
- 3 seeds, each at air temperatures of 8, 21 and 38 °C;
- highway, stop-and-go, drive-then-charge, long idles and depot returns;
- then injected battery faults.

The target is at most 0.01 false alarms per van-day and every injected fault caught.

| | Result |
|---|---|
| Scored van-days | 540 |
| False alarms | 0 |
| "High pack temperature" warnings | 0 |
| Injected faults caught | 198 / 198 |
| Time from fault to alarm | median 23 s, max 31 s |

## Alert-rule backtest

Settings › Alert rules replays the last 30 days of per-minute history at each sensitivity. It judges every alert
against labelled episodes, never against the detector's own records.
- A real event is an episode that reached 46 °C or more.
- An early warning is a labelled episode below 46 °C.

The seeded history used in the tests gives:

| Sensitivity | Alerts | False alarms | Real events caught | Early warnings flagged |
|---|---|---|---|---|
| z 2.5 | 56 | 23 | 8 / 8 | 25 / 25 |
| z 3.0 (default) | 33 | 2 | 8 / 8 | 23 / 25 |
| z 3.5 | 28 | 0 | 8 / 8 | 20 / 25 |

Every real event was caught at least 9 °C before the 50 °C limit.

A synthetic hot day (the same history shifted to packs of about 40 °C) adds 0 false alarms from the forecast and
0 "High pack temperature" warnings at every sensitivity.

## Security checks

- Unknown fields, wrong types and out-of-range values answer 400 on every endpoint.
- Every protected endpoint answers 401 without a valid session and 403 for the wrong role.
- Sessions:
  - forged, expired and `alg: none` tokens are refused;
  - sessions are revoked on sign-out;
  - live connections close when the session expires.
- Injection:
  - strict schemas refuse `$` and dotted keys;
  - search text is escaped;
  - CSV cells can't run as formulas.
- Errors have one shape and never include stack traces.
- Data integrity: of two approvals sent at once, one wins and the other gets 409.
- `npm audit` reports 0 known vulnerabilities.
- The git history was checked for secrets. `.env` was never committed.

## Not tested

- **Sign-in with a real Microsoft account.** No Microsoft client ID is configured. The flow, including the guard
  against unverified email claims, is tested against a mocked provider. Real Google sign-in has been tested by
  hand.
- **Hosting.** Nothing is deployed yet. The content security policy with the built client, and secure cookies
  behind a proxy, are untested.
- **Full Docker Compose stack.** MongoDB from `docker-compose.yml` was used throughout. `docker compose up` with
  the server image built from the `Dockerfile` has not been run end to end.
- **Load and soak testing.** Not done. The rate limits themselves are tested.
- **Other time zones.** The org time zone is stored and the scheduled jobs follow it, but daily totals are still
  split at India midnight.
