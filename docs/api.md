# GreenFleet: API and data model

The REST API, socket.io events, MQTT topics, MongoDB collections, storage budget and the business
rules behind the numbers the app shows. The overall structure is in
[`architecture.md`](architecture.md); the reasoning behind the main choices is in
[`design-decisions.md`](design-decisions.md). Screen numbers (02, 06 …) refer to `design/screenshots/`.

---

## 1. Cited constants

Every number the product shows or computes with lives in `shared/src/config/factors.ts` as
`{ value, unit, source, status }`. The Sustainability "How we count it" cards render from these entries.

| Constant | Value | Source | Status |
|---|---|---|---|
| Grid emission factor | **0.675 t CO₂/MWh** | CEA, *CO₂ Baseline Database for the Indian Power Sector*, v22.0, FY 2025-26 weighted average: 1,189.04 Mt ÷ 1,761.28 BU = 0.6751 | **Verified** (the primary document gives the inputs; the ratio is recomputed) |
| T&D losses | **17.63 %** | All-India T&D losses FY 2023-24, stated by the Minister of State for Power in Parliament (reported Dec 2025) | **Secondary source** (press reports of the parliamentary answer) |
| Charger efficiency | **90 %** | Typical AC charging loss | **Assumption** |
| Diesel tailpipe | **2.68 kg CO₂/l** | Project assumption. Cross-check: DESNZ 2025 *Fuels*, diesel (100 % mineral) = 2.66155 kg CO₂e/l (−0.7 %) | **Secondary source** |
| Diesel economy | **22 km/l** | Tata Ace diesel, project assumption | **Secondary source** |
| Diesel well-to-tank | **0.62409 kg CO₂e/l** (100 % mineral diesel, chosen over the UK average-blend row 0.61101 because Indian diesel is essentially unblended) | DESNZ *Greenhouse gas reporting: conversion factors 2025*, full set, sheet "WTT- fuels" | **Verified** |
| Tariff base rate | **₹7.70/kWh** (LT); HT ₹7.30 | UPPCL public notice (Section 64, Electricity Act 2003) of the UPERC-approved rate schedule FY 2026-27, **LMV-11(3)** "Public Charging Stations, BaaS…", p. 5. Demand charge: nil. Applies to Pashchimanchal VVNL (Noida and Ghaziabad). | **Verified** |
| Solar-hour rebate | **−20 % from 09:00 to 16:00**; 0 % at other hours | Same notice, p. 5: "TOD Structure and Rates for LMV-11 (3) Category" | **Verified** |
| Battery capacity | **21.3 kWh** | Tata Ace EV, manufacturer figure | **Secondary source** |
| Baseline energy use | **0.138 kWh/km** | 21.3 kWh ÷ 154 km claimed range | **Assumption** (start value; the measured 14-day value replaces it) |
| Depot bay power | **7.4 kW AC** per bay | Typical single-phase AC charger | **Assumption** |
| Battery limit | **50 °C** | Project assumption, editable in Alert rules | Config |
| Likely-avoided cost | **₹15,000+** | Roadside stop and tow | **Assumption**, always shown with "est." |

- The depot is treated as an LMV-11(3) LT connection, so it gets ₹7.70 and the solar-hour rebate.
  Public-hub sessions are costed at the same rate (assumption), because operators' prices are not
  published in the public charger data.
- Diesel per km = (2.68 + 0.62409) ÷ 22 = **0.15019 kg/km**.
- EV per km = e ÷ 0.90 ÷ 0.8237 × 0.675. At e = 0.14 this is 0.1275 kg/km.

---

## 2. Collections (MongoDB, Mongoose)

- **Keys:** `_id` is an ObjectId. Human-readable IDs are unique indexed strings.
- **References:** every relationship is a reference by `_id`. Multi-document transactions are used
  only where marked **(txn)**; MongoDB runs as a replica set (locally too) so they work.
- **Org scope:** every business document carries `orgId`. There is one org, but every query is scoped by it.

### 2.1 Identity and configuration

| Collection | Key fields | Indexes / constraints | Relations |
|---|---|---|---|
| `orgs` | `name`, `depot{name, lat, lon, nodeId}`, `timeZone`, `autopilot{enabled, changedBy, changedAt}`, `chargingPolicy{targetPct, preferSolar, maxBays, maxKw}`, `dispatchPhone` | none | 1 → many everything |
| `users` | `email` (lowercase), `name`, `role: dispatcher\|driver`, `passwordHash` (null until an invite is accepted), `vanId?`, `status: active\|invited`, `oauth{google?, microsoft?}` | `email` unique; `{orgId, role}` | driver → `vans` |
| `invites` | `tokenHash` (SHA-256), `userId`, `createdBy`, `createdAt`, `expiresAt` (7 days), `usedAt?` | `tokenHash` unique; TTL on `expiresAt` | → `users` |
| `alertRules` | `key: battery_heat\|low_charge\|idle\|telemetry_delay`, `enabled`, `action: auto\|approve\|alert` (editable for `battery_heat` only), `audience: dispatcher\|all_dispatchers`, `params{z, limitC, windowMin, guardC (45), guardAirC (14), limitAirC (17) \| pct \| min}` | `{orgId, key}` unique | none |
| `workshops` | `name`, `kind: oem\|depot` | none | none |
| `counters` | `_id: INC\|WO\|EV`, `seq` | none | Atomic `$inc` for human IDs |
| `logins` | `jti`, `userId`, `method: password\|demo\|google\|microsoft\|invite`, `remember`, `autoInjectDone`, `createdAt`, `expiresAt` (a session is valid only while its document exists; sign-out deletes it) | `jti` unique; `userId`; TTL | Demo auto-inject "once per sign-in" |
| `migrations` | `name`, `appliedAt` | `name` unique | §8 |

### 2.2 Map, chargers, fleet

| Collection | Key fields | Indexes | Notes |
|---|---|---|---|
| `roadNodes` | `_id: osmNodeId`, `lat`, `lon`, `x`, `y` (projected metres) | 2dsphere on `[lon, lat]` | Drivable nodes only |
| `roadEdges` | `from`, `to`, `wayId`, `lengthM`, `cls: major\|minor`, `highway`, `name?`, `ref?`, `oneway`, `speedKph`, `geom` (projected polyline) | `{from: 1}`; `{wayId, from, to}` unique | Loaded into memory at start-up for A* |
| `mapLayers` | `zoom: 0..3`, `layer: blocks\|parks\|water\|river\|major\|minor\|labels`, `chunk`, `paths` (SVG path strings, pre-projected and simplified), `labels[] {x, y, text, kind: place\|river\|road, angle, source: osm\|wikidata}` (Wikidata only for a place label OSM does not map as a place; recorded in `sources.json`) | `{zoom, layer, chunk}` unique | Each document < 1 MB |
| `chargers` | `source: ocm\|osm`, `sourceId`, `name` (raw), `displayName`, `placeLabel?`, `roadName?`, `operator?`, `lat`, `lon`, `x`, `y`, `nodeId`, `snapM`, `connectors?`, `powerKw?`, `address?`, `licence` | `{source, sourceId}` unique | Only real records: Open Charge Map plus OSM `amenity=charging_station`; within 50 m the OCM record wins; unknown facts stay null |
| `bays` | `n: 1..8`, `state: free\|reserved\|charging\|complete\|fault`, `vanId?`, `sessionId?`, `fault?` | `{orgId, n}` unique | Hardware state is mirrored from the simulator; reservation and assignment come from the server |
| `vans` | `code: EV-07` (unique), `plate` (unique), `model`, `capacityKwh`, `driverId?`, `inServiceSince`, `service{lastTyreRotationKm, lastServiceAt, lastServiceKm}`, `demoAdded?` | `code`, `plate` unique | → `users` |
| `vanState` | `v` (van code), `last` (latest telemetry), `status`, `activity`, `staleSince?`, `kmToday`, `kwhPerKm14d`, `plugged?`, `ocv` (rest-sample fit sums for voltage sag), `updatedAt` | `v` unique | Upserted from the in-memory cache every 60 s and on shutdown; restores the cache and the simulator's start positions after a restart |
| `baselines` | `v` (van code, or `*` for the fleet), `mode: drive\|charge\|idle`, per metric `{mean, variance, n}` for `packExcess` (°C above the fleet median), `discharge` (kWh/km), `sagPerKw` (V/kW), `fit {mx, my, cxx, cxy, cyy, n}` (load fit, §7), `heldBeta`, `lastMinute`, `updatedAt` | `{v, mode}` unique | Persisted every 60 s and on shutdown, so a restart does not reset detection. Built once from `telemetryMin.slim` on an empty collection. |

### 2.3 Telemetry and history (with retention)

| Collection | Shape | Retention | Indexes |
|---|---|---|---|
| `telemetryRaw` | One document per message, the §4 fields (`t` as a date) | **TTL 1 h** | `{v, t}`; TTL on `t` |
| `telemetryMin` | **Hour bucket** per van: `{v, h, n, full:{lat[], lon[], soc[], tAvg[], tMax[], mod[], kw[], volt[], spd[], km[], kwh[]}, slim:{t[], kw[], sag[]}}`. Arrays of 60, values stored as scaled int32 (lat/lon ×1e5, km and kWh ×1000, others ×10); a minute without data stays `null`, and `sag` is `null` until the van's OCV fit exists. | `full` removed after **14 days**; the whole document deleted after **31 days** (the backtest scores 30 days after a 24 h warm-up) | `{v, h}` unique; TTL on `expireAt` |
| `airMin` | Fleet air per minute: `{h, a[60] (°C ×10, the median of the vans' ambient readings; null = none), expireAt, seeded}`, one per hour. Air is shared by the fleet, so it is kept once, not per van. Used by the backtest for the hot-day guard and target. | 31 days (TTL) | `h` unique |
| `episodeLabels` | Ground truth for the backtest: `{v, from, to (null while open), kind: severe\|warm\|mild\|injected, extraC, peakC, source: seed\|demo, expireAt, seeded}`. `seed`: every abnormal episode the history generator made (normal variation is never labelled); `demo`: an injected demo fault, from injection until the simulator reports `fault_cleared`. The detector's own detections are never labels. | 31 days (TTL) | `{v, from}` unique |
| `telemetryHour` | Per van per hour: `km`, `kwh` (driving), `kwhCharged`, `tSum`/`n`, `tMax`, `driveMin`, `idleMin`, `stopMin`, `chargeMin` | Kept | `{v, h}` unique |
| `vanDaily` | Per van per day: km, kWh driven, kWh charged, `kwhOffPeak` (kWh charged in the 09:00–16:00 tariff window: grid energy at the cheaper rate, not solar generation), idle %, drops total / done / on time, max temperature, SoH, cycles, `seeded` | Kept | `{v, d}` unique |
| `fleetDaily` | Per day: sums of the above plus carbon (diesel / grid / net kg) | Kept | `d` unique |
| `healthMonthly` | Per van per month: `soh`, `cycles`, `seeded` | Kept | `{v, m}` unique |
| `vanEvents` | `vanId`, `type: battery_warm\|tyre_rotation\|service\|heat_event\|bms_derate\|discharge_high\|voltage_sag`, `at`, `data`, `seeded` | Kept | `{vanId, at}` |

### 2.4 Operations

| Collection | Key fields | Indexes | Notes |
|---|---|---|---|
| `dayPlans` | `v`, `d` (local date), `seq` (shift of the day), `drops[{n, nodeId, x, y, place, street, parcels, due, trip, status, deliveredAt?}]`, `shift{start, end}`, `state: active\|done` | `{v, d, seq}` unique; TTL 30 d | One per shift, made by the server's planner |
| `routes` | `v`, `routeId`, `purpose: drops\|charge\|depot\|reroute`, `planId?`, `trip?`, `from`, `to`, `drops[]`, `geom` (active only), `lengthM`, `startedAt`, `etaAt`, `endedAt?`, `targetId?`, `createdBy: operations\|autopilot\|userId`, `active`, `startOdo`, `endOdo`, `kwh` | `routeId` unique; `{v, active}`; `{v, startedAt}`; TTL 30 d | The simulator drives the active route. Geometry is removed when the route ends; the rest is the trip record. |
| `chargingSessions` | `date`, `vanId`, `where: bay\|hub`, `bayN?`, `chargerId?`, `plannedStart`, `plannedEnd`, `actualStart?`, `actualEnd?`, `kwh`, `offPeakKwh`, `urgent`, `movable`, `fromPct`, `toPct`, `powerKw`, `planVersion`, `mode`, `dispatchedAt?`, `status: planned\|active\|done\|cancelled`, `source: plan\|urgent\|ops`, `reason: heat\|low?`, `incidentCode?`, `label`, `createdAt` | `{date, vanId}`, `{status, vanId}`; TTL 30 d | Feeds the plan, cost and solar-hours share |
| `incidents` | `code: INC-2481`, `vanId`, `type: battery_heat\|pack_hot\|low_charge\|idle\|telemetry_delay\|driver_report\|charger_fault`, `severity`, `state: open\|resolved`, `managedBy: autopilot\|approval\|dispatcher\|alert`, `ruleKey`, `injected`, `seeded`, `openedAt`, `detectedAt`, `resolvedAt?`, `handledBy?`, `resolution?`, `facts{caughtC, marginC, z, forecastAt, trendCPerMin, decisionMs, ackMs, ackDevice, …}`, `candidates[{chargerId\|bayN\|depot, name, distanceKm, waitMin, arrivalPct, score, chosen}]`, `chart{band{lo, hi}, points[[t, c]]}`, `events[{at, kind, text, sub}]`, `costs{detourMin, lateDrops}`, `reroute{optionId, routeId, pushId, sentAt, arrivedAt}`, `resolve{faultCleared, derate, hottestC, detectionOpen}`, `actionLock` | `code` unique; `{state, openedAt}`; `{vanId, openedAt}` | The chart is kept with the incident |
| `pushes` | `vanId`, `incidentId?`, `kind: reroute\|plan\|message\|work_order`, `payload`, `sentAt`, `acks[{at, device, userId?}]`, `firstAckAt?`, `firstAckDevice?`, `pushId` (unique) | `{vanId, sentAt}` | Ack time = `firstAckAt − sentAt` |
| `workOrders` | `code: WO-0xxx`, `vanId`, `task`, `workshopId`, `workshopName`, `slot{id, label, at}`, `incidentId?`, `incidentCode?`, `coverVanId?`, `driverPushId?`, `sentToWorkshopAt`, `status: open\|completed`, `completedAt?`, `createdBy?` (null when seeded), `createdAt`, `seeded`, `seededAssumptions?` | `code` unique; `{vanId, createdAt}`; TTL 1 year on live orders only | **(txn)** the `WO` counter, the order, its `workshopQueue` entry and the audit record in one transaction, so a failed save skips no number |
| `workshopQueue` | `workshopId`, `workOrderId`, `code`, `vanId`, `task`, `slotLabel`, `slotAt`, `sentAt`, `status: queued\|done`, `seeded` | `workOrderId` unique; `{workshopId, status, slotAt}` | Each workshop's in-app queue: "workshop notified" without an email service |
| `messages` | `vanId`, `toUserId`, `fromUserId`, `fromName`, `text`, `pushId`, `sentAt`, `deliveredAt?`, `readAt?` | `{vanId, sentAt}`; TTL 30 days | none |
| `notifications` | `orgId`, `kind: incident_opened\|incident_resolved\|work_order\|van_added`, `refType`, `refId`, `title`, `sub`, `to` (null = every dispatcher; else the on-duty dispatchers it was sent to), `tone`, `href`, `at`, `readBy[]` | `{orgId, at}`; TTL 30 days | Bell, latest 8 |
| `audits` | `actor{type: user\|autopilot\|system, id}`, `action`, `target{type, id}`, `before`, `after`, `at`, `requestId` | `{at}`; `{target.type, target.id}` | Append-only (no update or delete code path). |
| `demoVans` | `v`, `fault{module, since, clearing}?`, `pace` (1 or 30) | `v` unique | Active demo faults and demo time, re-applied after a server restart or a simulator re-init |
| `demoState` | `_id: 'demo'`, `lastInjectAt`, `lastInjectSource: auto\|key`, `pending{since, source, van}?`, `lastResetDay` | `_id` | One document for the shared demo: the global cooldown, the atomic injection claim and the daily reset day |

---

## 3. Storage estimate (Atlas M0: 512 MB)

Conservative assumptions: uncompressed BSON (WiredTiger compression reduces it further), a 40-van
fleet (30 + headroom), year-one totals.

| Data | Calculation | Size |
|---|---|---|
| `telemetryRaw` (1 h) | 40 × 3,600 docs × ~230 B | 33 MB |
| `telemetryMin` full (14 d) | 40 × 1,440 × 14 × 11 values × 8 B | 71 MB |
| `telemetryMin` slim (days 15–31) | 40 × 1,440 × 17 × 3 values × 8 B | 23.5 MB |
| `airMin` + `episodeLabels` (31 days) | 744 hour docs + labels | 0.5 MB |
| `telemetryHour` (1 year) | 40 × 8,760 × ~140 B | 49 MB |
| `vanDaily` + `fleetDaily` + `healthMonthly` (13 months seeded + 1 year) | 40 × 760 × ~250 B + small | 8 MB |
| Road graph (18,310 nodes, 24,992 edges, measured) | | 11.9 MB |
| `mapLayers` (4 zooms, measured) | | 3.4 MB |
| Incidents with chart (1 year) | ~40/day × 365 × ~4 KB | 58 MB |
| Plans, sessions, pushes, messages, notifications (30 d TTL), work orders (1 year) | | ~25 MB |
| `audits` (1 year) | ~300/day × 365 × ~400 B | 44 MB |
| Indexes (≈ 15 % of data) | | ~55 MB |
| **Year-one total** | | **≈ 382 MB** (75 % of 512 MB) |

- **After a fresh seed** the database holds 33.2 MB (data + indexes): the road graph 11.9 MB, the
  map layers 3.4 MB, 31 days of seeded per-minute series ≈ 14 MB, 13 months of seeded aggregates and
  events 2.9 MB.
- **Growth:** about 155 MB a year, from hourly data, incidents and audits, which are kept. The storage
  guard (§3.1) trims per-minute data first; a retention limit for hourly data and audits is not
  implemented yet, so a long-running hosted install would need one after its first year.
- **Throughput:** raw telemetry is buffered and written with one `insertMany` per second; minute
  buckets, `vanState` and `baselines` with one `bulkWrite` each per minute. That is ≈ 1–5 operations/s.

### 3.1 Storage guard and reporting

- **Storage guard.** A daily job (03:30 org time, and once at start-up) reads `db.stats()`
  (`dataSize + indexSize`) against `STORAGE_LIMIT_MB` (default 512). Above **85 %** it deletes the
  oldest `telemetryMin` hour buckets first, in batches, re-checking after each, until usage is ≤ 80 %.
  It never deletes incidents, audits or aggregates. Each run is logged, and an audit entry (actor
  `system`) is written when it deletes anything.
- **Reporting.** `GET /api/health` returns `db.sizeMb`, `db.limitMb` and `db.pct`. Settings ›
  Integrations shows "{used} MB of {limit} MB ({pct} %)", OK below 85 % and Watch at 85 % or more,
  plus the last guard run.
- **Retries.** A scheduled job that fails (typically while the database is unreachable) is retried
  after **1, 5 and 15 minutes** instead of waiting for its next schedule; after that it waits for the
  next schedule. This applies to the storage guard, telemetry retention and the hourly kWh/km refresh
  (`server/src/jobs/retry.ts`); loops that run every 1–60 s already try again within a minute.

---

## 4. MQTT (aedes, inside the server)

| Topic | Publisher | Subscriber | Payload (Zod, `shared/src/mqtt.ts`) |
|---|---|---|---|
| `fleet/{van}/telemetry` | simulator | server | `{v:1, id, t (ms), lat, lon, hdg, spd (km/h), soc (%), tp (°C, pack = mean of modules), mt[12] (°C), kw (discharge +/charge −), volt (V), odo (km), ts (time scale), amb? (ambient air °C)}` |
| `fleet/{van}/event` | simulator | server | `{v:1, id, t, type: arrived\|drop_delivered\|plan_complete\|plugged\|unplugged\|charge_complete\|queued\|idle_start\|idle_end\|fault_cleared\|bms_derate\|bms_derate_end, data}` |
| `fleet/{van}/cmd` | server | simulator | `{v:1, cmdId, type, data}`, `type` one of: `init`, `route` (`legs[{kind: drop\|depot\|bay\|hub, dropN?, points, speeds, dwellS}]`), `charge`, `park`, `inject_fault`, `clear_fault`, `time_scale` (1–60), `add_van`, `remove_van` |
| `sim/chargers` | simulator | server | `{v:1, t, bays[{n, hw: ok\|fault, plugged}], hubs[{chargerId, connectors, free, queue}]}` every 10 s, at start-up and on every reconnect |
| `sim/status` | simulator (retained, last will "offline") | server | `{v:1, t, state: online\|offline, vans, version}`; "online" makes the server (re)initialise the fleet |

**ACL, enforced in `authorizePublish` / `authorizeSubscribe`:**
- Anonymous connections are refused.
- Client `simulator` (`MQTT_SIM_USER` / `MQTT_SIM_PASS`) may **publish** only `fleet/+/telemetry`,
  `fleet/+/event`, `sim/chargers`, `sim/status`, and **subscribe** only to `fleet/+/cmd`.
- The server does not connect as a client: it publishes commands through `aedes.publish` in process,
  so no other client can publish `cmd`.
- Payloads over 4 KB are dropped. Invalid payloads are dropped and counted per van (shown in
  Settings › Integrations).
- Hosted mode binds the broker to `127.0.0.1` only.

---

## 5. socket.io

- **Handshake:** the session cookie (`gf_session`), as for REST. Simulated phones use a separate
  device token (`SIM_DEVICE_TOKEN`) that can only join `van:*` rooms and send `driver:ack`.
- **Rooms:** `org` (dispatchers), `van:{id}` (that van's driver, dispatchers viewing it, simulated
  phones), `user:{id}`, `session:{jti}`.

| Direction | Event | Room / sender | Payload | Used by |
|---|---|---|---|---|
| S→C | `fleet:positions` | org, 1 Hz batch | `[{id, x, y, hdg, spd, status, stale}]` | Command map |
| S→C | `van:update` | van:{id}, 1 Hz | x, y, hdg, ts, soc, rangeKm, tp, mt[12], odo, kmToday, status, activity | Vehicle, Driver |
| S→C | `fleet:counts` | org | `{all, moving, charging, attention, depot, legend{…}}` | Command filters, Fleet legend, KPIs |
| S→C | `incident:upsert` | org (+ van:{id}) | Incident list item + changed facts | Queue, Incidents, badge |
| S→C | `incident:closed` | org | `{id}` | Queue, badge |
| S→C | `bays:update` / `plan:update` | org | Bay tiles / plan rows + stats | Charging |
| S→C | `notification:new` | org | Notification row | Bell |
| S→C | `org:autopilot` | org | `{enabled, by, at}` | Command toggle |
| S→C | `driver:push` | van:{id} | `{pushId, kind, incidentId?, alert{title, body}, route?, message?}` | Driver app, simulated phone |
| S→C | `demo:pace` | org, van:{id} | `{vanId, scale}` | Demo-time pill text |
| C→S | `command:opened` | dispatcher | `{}` | Demo auto-inject check |
| C→S | `driver:ack` | driver app or simulated phone | `{pushId, device}` → ack `{ok, firstAck, ackAt, arriveAt}`. The device name comes from the phone's token, or is "driver app" for a driver session; a name in the payload is ignored | Acknowledgement time |
| C→S | `van:watch` / `van:unwatch` | dispatcher | `{vanId}` | Read-only Driver view, Vehicle page |

On reconnect, clients re-fetch their REST snapshot and then apply events. The server never replays events.

---

## 6. REST API contract

Common rules:
- Base `/api`, JSON. Authentication by cookie unless marked **public**. Roles: **D** = dispatcher, **Dr** = driver.
- Zod validates `params`, `query` and `body`. Unknown fields are rejected (`strict`), in the query too:
  an endpoint that takes no query answers 400 to any query field. Exceptions: `GET /health` (uptime
  checkers add cache-busting parameters) and the OAuth redirects (the provider sets the query). Keys
  starting with `$` or containing `.` are rejected everywhere.
- Error shape: `{error: {code, message, fields?}}`.

  | Status | Code |
  |---|---|
  | 400 | `VALIDATION` |
  | 401 | `UNAUTHENTICATED` / `BAD_CREDENTIALS` |
  | 403 | `FORBIDDEN` / `READ_ONLY` / `DEMO_LOCKED` (a demo session) |
  | 404 | `NOT_FOUND` |
  | 409 | `CONFLICT` / `PLATE_TAKEN` / `STATE_CHANGED` / `INCIDENT_OPEN` / `INJECT_PENDING` |
  | 422 | `NO_OPTIONS` / `OUT_OF_AREA` / `NO_DRIVER` |
  | 429 | `RATE_LIMITED` / `DEMO_COOLDOWN` |
  | 503 | `UNAVAILABLE` |
  | 500 | `INTERNAL` (generic message only) |

- Times are ISO 8601 UTC. The client formats them in the org time zone.

### 6.1 Auth and session

| Method & path | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `POST /auth/login` | public, rate-limited (failures: 5 / 5 min per email+IP, 20 / 15 min per email, 30 / 15 min per IP) | `{email, password, remember}` | 200 `{user}` + Set-Cookie | 400, 401 `BAD_CREDENTIALS`, 429 `RATE_LIMITED` (`retryAfterS`) |
| `POST /auth/demo` | public; 404 unless `DEMO_MODE`; 20 / 15 min per IP | `{role: dispatcher\|driver}` | 200 `{user}` + cookie | 404 |
| `POST /auth/logout` | any | none | 204, clears the cookie | none |
| `GET /me` | any | none | `{user{id, name, initials, role, vanId}, org{name, depotName, timeZone, autopilot, demoMode, dispatchPhone}}` | 401 |
| `GET /auth/providers` | public | none | `{google, microsoft, demo}` (booleans) | none |
| `GET /auth/oauth/:provider/start` | public | `provider ∈ google\|microsoft` | 302 to the provider (state + PKCE in a 10-min httpOnly cookie); not configured → 302 `/login?error=oauth_not_configured&provider=…` | none |
| `GET /auth/oauth/:provider/callback` | public | `code, state` | 302 to `/command` or `/driver` + cookie | 302 `/login?error=oauth_state\|oauth_no_account\|oauth_failed` |
| `GET /public/login-hero` | public | none | `{marginC, decisionS, incidentCode, seeded}` | none |
| `GET /health` | public | none | `{ok, version, uptimeS, db{connected, sizeMb, limitMb, pct}, pipeline{broker, simulator, vansReporting, messagesPerS, invalid, lastMessageAt}}` | 503 if the database is down |
| `GET /invites/:token` | public | none | `{email, name}` | 404 (expired or used) |
| `POST /invites/:token/accept` | public; 10 / 15 min per IP | `{password}` (8–128) | 200 `{user}` + cookie | 400, 404 |

### 6.2 Organization, settings, users

| Method & path | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `GET /org` | D | none | `{name, depot{name, lat, lon, snappedTo \| null}, timeZone, dispatchPhone}` | none |
| `PATCH /org` | D, audited; not in a demo session | `{name?, depot{lat, lon}?, timeZone? (IANA), dispatchPhone?}`, at least one | Updated org. The depot snaps to the nearest road node within 1 km; the bays move with it, parked vans are placed at the new depot, vans on the road go there at their next decision, and the charging plan is re-made | 400, 403 `DEMO_LOCKED`, 422 `OUT_OF_AREA` |
| `PUT /org/autopilot` | D, audited | `{enabled}` | `{enabled, by, at}` + `org:autopilot` | none |
| `GET /rules` | D | none | `{rules[], dataSources{…}}` | none |
| `PUT /rules` | D, audited | `{rules[{key, enabled, action?, audience?, params}]}` (ranges in §10; `action` only for `battery_heat`; each rule once). The rule store reloads at once, so new thresholds apply to the next readings | `{rules, savedAt}` | 400 |
| `POST /rules/backtest` | D | `{z ∈ 2.5\|3.0\|3.5, limitC, windowMin}` | `{z, days, alerts, falseAlarms, realEvents, caught, missed, minMarginC, late, earlyWarnings, warned, forecastAlerts, guardOnly, text, hotDay{…} \| null}`. One replay scores all three z and is cached per limit and window; refreshed in the background when older than 10 min, never shown when older than a day; it yields to other work after every replayed hour | 400 |
| `GET /charging-policy` / `PUT` | D, audited | `{targetPct, preferSolar, maxBays, maxKw}` | Policy; a PUT re-plans | 400 |
| `GET /integrations` | D | none | `{mqtt{…}, osm{…}, ocm{keySet, stations}, google{configured}, microsoft{configured}, tariff{…}, storage{usedMb, limitMb, pct, lastGuardRun}}` (keys reported as set / not set only) | none |
| `GET /users` | D | none | `[{id, name, email, role, van, status}]` | none |
| `POST /users/invites` | D, audited; not in a demo session | `{email, name, role, vanId?}` (`vanId` required for a driver, refused for a dispatcher) | 201 `{inviteUrl, expiresAt, replacesDriver}`: `{CLIENT_ORIGIN}/invite/{token}`, valid 7 days, shown once; only its hash is stored | 400, 403 `DEMO_LOCKED`, 409 `CONFLICT` |

### 6.3 Fleet, vans, map

| Method & path | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `GET /fleet/summary` | D | none | `{counts, legend, kpis{onRoad, fleetSize, charging, atDepot, fleetSocPct, rangeKm, drops{done, total, onTimePct}, co2TodayKg}, healthMedian, dueForService}` | none |
| `GET /vans` | D | none | `[{id, code, plate, status, statusText, driver \| null, socPct, rangeKm, packC, sohPct, nextService{label, days, title}, now, stale, staleMin}]` (the client filters, pages and exports CSV) | none |
| `POST /vans` | D, audited | `{plate, model: 'Tata Ace EV', driverId \| null}` | 201 `{van}`, then `cmd add_van` to the simulator | 400, 403 `DEMO_LOCKED` (demo fleet full), 409 `PLATE_TAKEN` |
| `GET /vans/:code` | D; Dr own van | none | `{code, plate, model, capacityKwh, driver, status, statusText, activity, stale, socPct, rangeKm, packC, modules[12], hottest{module, c, blink (≥ 43 °C)}, derating, band \| null, odo, kmToday, kwhPerKm14d, sohPct, openIncident \| null, …}` | 403, 404 |
| `GET /vans/:code/health` | D | `?months=12` (1–24) | `{months[{month, sohPct, fleetMedianPct, seeded}], cycles}` | 404 |
| `GET /vans/:code/temperature-today` | D | none | `{from, points[[t, °C]], band \| null, incidentCode \| null}` | 404 |
| `GET /vans/:code/trips` | D | `?date=YYYY-MM-DD` | `{date, baselineKwhPerKm, trips[{startedAt, from, to, purpose, km, kwh, kwhPerKm, drops, inProgress, high}]}` (high = above the 14-day baseline + 10 %) | 404 |
| `GET /vans/:code/maintenance` | D | none | `{predicted[{key, title, due, dueDays, urgent, reason}], history[…] (latest 10)}` | 404 |
| `GET /drivers` | D | `?unassigned` | `[{id, name, vanCode?}]` | none |
| `GET /map/meta` | any | none | `{bbox, projection, size{w, h}, depot{x, y}, zooms[{level, factor}], attribution}` | none |
| `GET /map/layers` | any | `?zoom=0..3` | `{zoom, layers{blocks, parks, water, river, major, minor, labels[]}}`, strong ETag; `If-None-Match` → 304 | none |
| `GET /map/in-use` | D | none | `{paths[]}`: the active routes simplified for zoom 0, where side streets are not drawn | none |
| `GET /chargers` | D | none | `[{id, name, connectors, location, x, y, free, queue, waitMin, estimated: true, context}]` | none |

### 6.4 Incidents, approvals, routing

| Method & path | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `GET /incidents` | D | `?state=open\|resolved&limit=50` | `{counts{open, resolved}, items[{code, kind, title, sub, status, when, tone}]}` | none |
| `GET /incidents/attention` | D | none | Needs-attention cards, sorted by severity | none |
| `GET /incidents/:code` | D | none | Full incident (facts, chart, events, candidates, costs, managedBy, policyText, injected) | 404 |
| `GET /incidents/:code/options` | D | none | `{options[≤ 3 real hubs by score], depot \| null, widened}`, scored live | 422 `NO_OPTIONS` |
| `POST /incidents/:code/approve` | D, audited | `{optionId?}` (default: best) | `{incident}`, then route or plan, `cmd`, `driver:push` | 409 `STATE_CHANGED` |
| `POST /incidents/:code/override` | D, audited | `{optionId \| 'depot'}` | `{incident}` with `managedBy: dispatcher` | 409, 422 |

### 6.5 Messages, notifications, search, work orders

| Method & path | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `POST /messages` | D, audited | `{vanCode, text (1–500)}` | `{id, sentAt, delivered}` (delivered = the driver's app or simulated phone was connected) | 404, 422 `NO_DRIVER` |
| `GET /notifications` | D | `?limit=8` | `{unread, items[]}` | none |
| `POST /notifications/read` | D | `{ids[] \| 'all'}` | `{unread}` | none |
| `GET /search` | D | `?q` (1–64) | `[{type: van\|driver\|incident, title, sub, tone, href}]` (≤ 8) | none |
| `GET /vans/:code/work-orders/draft` | D | `?incident=`, `?slot=after_shift\|tomorrow_0800` | `{nextCode, task, workshops[], slots[], slotId, cover \| null}` | none |
| `POST /work-orders` | D, audited, (txn) | `{vanCode, task (3–120), workshopId, slotId, incidentCode?}` | 201 `{code, createdAt, driverNotified, sentTo{workshop, at}}` | 400, 409 `CONFLICT` |
| `GET /vans/:code/work-orders` | D | none | Work orders, newest first | 404 |
| `GET /workshops` | D | none | `[{id, name, kind, queued}]` | none |
| `GET /workshops/:id/queue` | D | none | `{workshop, queued[], done[] (latest 10)}` | 404 |

### 6.6 Charging and carbon

| Method & path | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `GET /charging/bays` | D | none | `{counts, tariffText, bays[8]}` | none |
| `GET /charging/plan` | D | none | `{smart, now, planVersion, rows[], stats{costRs, costText, costNote, savingRs, monthlyRs, peakKw, peakNote, peakAt, solarHoursPct, kwh, unmanaged{costRs, peakKw, solarHoursPct}, tariff}, short[]}` | none |
| `GET /charging/hubs` | D | none | `{source, sourceText, assumptionsText, queueEstimated, hubs[{id, name, source, sourceName, sourceUrl, licence, connectors, connectorsAssumed, powerKw, powerAssumed, assumptionTitle, location, free, queue, waitMin, arriving[], charging[], distanceKm, context}]}`. `sourceText` names only the sources of the hubs listed ("from OpenStreetMap · queue is estimated" in this area). `assumptionsText` and per-hub `assumptionTitle` mark assumed power or connector counts | none |
| `PUT /charging/smart` | D, audited | `{enabled}` | New plan (re-planned, sent to the simulator) | none |
| `GET /carbon` | D | `?period=month\|last\|ytd` | `{period, from, to, label, km, dieselT, gridT, netT, scenario{…}, scorecard{grade, mean, metrics[4], lever, note} \| null, factors[4], methodNotes[], days, seededDays}`. `methodNotes`: lines inside the "How we count it" card; in `DEMO_MODE` only, the demo-time line | 400 |
| `GET /carbon/today` | D | none | `{km, kwh, dieselKg, gridKg, netKg}` (Command "CO₂ avoided today") | none |

### 6.7 Driver and demo

| Method & path | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `GET /driver/state` | Dr (own van); D with `?van=` (read-only) | `?van` | `{van{…}, readOnly, dispatchPhone, alert \| null, messages[], route{paths, instruction, distanceM, etaMin, arriveAt, target} \| null, position \| null, timeScale, tiles{socPct, packC, rangeKm, hot, stale}, pendingPushId \| null, navigating \| null}` | 400, 403, 404 |
| `GET /driver/today` | Dr; D read-only (`?van`) | `?van` | `{done, total, items[]}`: the charging stop first, then pending drops, then delivered ones | 400, 403, 404 |
| `POST /driver/messages/:id/read` | Dr | none | 204 | 403 `READ_ONLY` |
| `POST /driver/reports` | Dr | `{type, note (1–500)}` | `{incidentCode}` | 403 `READ_ONLY` |
| `POST /demo/inject` | D; mounted only when `DEMO_MODE` | `{vanCode?}` (default EV-07) | 200 `{status: 'injected'}`; 202 `{status: 'waiting', maxWaitS: 120}` when the van is not driving | 404, 409 `INCIDENT_OPEN` / `INJECT_PENDING`, 429 `DEMO_COOLDOWN` |

Acknowledgements go over the `driver:ack` socket event (§5), so the first acknowledgement always
takes the same path.

---

## 7. Business logic definitions

| Item | Definition |
|---|---|
| Van status | critical (open critical incident) > watch (any other open incident) > charging (plugged) > depot (at the depot, not plugged) > moving. A stale van changes colour only. |
| Baseline | Per van and mode (drive / charge / idle): exponentially weighted mean and variance on per-minute values, half-life 3 days counted as 4,320 samples. Weight `max(α, 1/(n+1))`, so the start is a plain running mean. A van with fewer than 120 minutes in a mode uses the fleet baseline. Minutes inside an open heat or warm episode are not learnt. A minute already learnt (≤ `lastMinute`) is skipped, so a restart never counts it twice. |
| Thermal mode | For pack temperature, the mode comes from the van's load averaged over the pack's thermal time constant (τ = 8 min). Idle only when the 8-minute average of \|kW\| is below 1 kW; otherwise the sign of the signed average picks charge or drive. A van that has just stopped stays in the driving group until its pack has cooled, and a van between driving and charging is never compared with parked vans. Discharge and sag use the instantaneous mode. |
| Metrics | **Pack excess** = pack °C − the fleet median pack °C at that moment, over reporting vans in the same thermal mode; with fewer than 5 vans in the mode, the median of all reporting vans. A mode group becomes the comparison only after it has held ≥ 5 vans for 8 min. **Discharge** = kW ÷ km/h (kWh/km), at ≥ 10 km/h. **Sag per kW** = voltage sag ÷ kW, at ≥ 2 kW. SD floors 0.5 °C, 0.01 kWh/km, 0.05 V/kW. |
| Load adjustment | z is taken on **excess − β_drive · ΔL_drive − β_charge · ΔL_charge**: ΔL is the van's 8-minute average of its driving kW (or charging kW) minus the median over its comparison group. β_drive and β_charge (°C per kW) are a joint least-squares fit per van and mode, exponentially weighted like the baselines, learnt **only** from minutes with no heat or warm episode, no BMS derate and every module < 50 °C. A van's own β is used when it has ≥ 240 minutes, is precise (standard error ≤ 0.1 °C/kW) and lies in 0–2 °C/kW; otherwise the fleet's; when neither is precise, the last precise β is held (the van's own up to 14 days old, then the fleet's) and persisted. Each van's source, held age and reason are logged. |
| z-score and alarm | `z = (x − mean) / max(sd, floor)` on each 1 Hz sample. `battery_heat` fires after **10 consecutive seconds** of z ≥ the rule's z **or** a forecast crossing the target within the rule's window (15 min). A pack at the **guard** for 10 s with z below the rule's z opens `pack_hot` ("High pack temperature", warning) instead; it escalates to `battery_heat` if z reaches the rule. Guard = max(45 °C, air + 14 °C), forecast target = max(50 °C, air + 17 °C), from the ambient reading in telemetry; 45 / 50 °C without one. A heat alarm clears after 120 s with z < 2.0, no forecast crossing, the pack below the guard, **no BMS derate and every module below 50 °C**. Discharge and sag use the same z and debounce and become van timeline events, not incidents. |
| Battery warm | z ≥ 2.5 for ≥ 60 s that ends without a heat alarm is recorded as a `battery_warm` van event. Both feed the predicted cooling check. |
| Threshold rules | From Alert rules: **low charge** when SoC < pct with drops left and not plugged in; **idle** at a drop longer than min; **telemetry delayed** when no message for > min. While the simulator reports offline, no per-van delay opens (the outage shows once in `/api/health` and Settings); 2 minutes after it is back, per-van checks resume. |
| Normal band | For the chart: the fleet median + β · load difference + the van's mean adjusted excess ± 2σ. |
| Voltage sag | Expected open-circuit voltage at that SoC (a linear fit per van on rest samples) minus the measured voltage under load, used only within the SoC range the fit was made on. |
| Forecast | Over the last 5 min (needs a 60 s span): the least-squares slope is the trend shown; the forecast fits a first-order approach to a steady state with τ = 8 min, T(t) = T∞ − A·e^(−t/τ). If the slope > 0.05 °C/min and T∞ > target: `crossAt = t_last + τ·ln((T∞ − T_last) / (T∞ − target))`. A pack that levels off below the target is not forecast to cross; a fault-speed rise is forecast minutes ahead. |
| Charger candidates | The depot (if a bay is free before arrival) plus real public chargers within 5 km by road; if fewer than 3, the whole area. Options arriving below 5 % are excluded. A charger without a reported queue is skipped rather than given an invented wait. |
| Charger score | `0.5 · clamp(1 − d/8 km) + 0.3 · clamp(1 − w/30 min) + 0.2 · clamp((a − 10 %)/30 %)`, d = route distance, w = estimated wait, a = arrival SoC. For heat incidents, an option arriving after the forecast crossing gets −0.2. Ties go to the shorter distance. |
| Estimated wait | 0 if a connector or bay is free on arrival; otherwise `(queue + 1) × 25 min ÷ connectors`. Labelled "estimated". |
| Incident policy | A detection opens an incident (one open per van and type; a repeat detection adds no row). battery_heat is critical; pack_hot, low_charge, idle, telemetry_delay are warnings. The rule's action decides: **alert** → `managedBy: alert`; **auto** with Autopilot on → reroute at once; **auto** with Autopilot off, or **approve** → wait for a dispatcher. Only battery_heat and low_charge can reroute. Approve and override take a per-incident lock by conditional update, so concurrent actions get 409 `STATE_CHANGED`. Every action is audited. |
| Incident resolution | **battery_heat:** when the fault is cleared, the BMS derate has ended and the hottest module is below 50 °C, whatever the pack z. Arrival at the chosen charger clears an injected fault (demo assumption, shown as "Cooling restored"). **Others:** when their detection clears. Driver reports: messaging the driver acknowledges them; a work order created from one resolves it. |
| Timeline events | rising, detected, approval, reroute (with the score parts that decided it), planned, acknowledged, arrived, derate / derate_end, fault_cleared, note, resolved. |
| Seeded incidents | Five resolved incidents built from the seeded history: the minutes are replayed through the same baselines, and an episode becomes an incident only where the rule alarms. Positions, charge and acknowledgement times are seed assumptions, listed in `facts.seededAssumptions`. Numbered from INC-2401. |
| Decision time | `performance.now()` from detection to the route command (Autopilot), or from the approval click to the command. |
| Ack time | `firstAckAt − push.sentAt`, with the first device's name. |
| Range | `soc/100 × 21.3 ÷ kwhPerKm14d` (0.138 before data exists). |
| Detour cost | New ETA of the remaining drops − old ETA, plus the drops made late by the detour (already late ones are not counted). Free-flow time ÷ 0.775 (the simulator's mean traffic factor) plus dwell. A van already heading to charge at the depot has that stop as its baseline. |
| Reroute | Replaces the van's route with the optimizer's path. At a hub the van tops up only what its remaining drops and the way back need (the low-charge threshold + 5 points on arrival back), then continues. Hubs with no published power use 7.4 kW and with no connector count 1 connector; both are marked as assumptions. |
| Turn instruction | The next change of street name or ref ahead of the van; direction from the geometry: < 20° continue, < 60° bear, < 130° turn, < 165° sharp, else U-turn. |
| Planner | Per shift, 15–20 drops per van on residential nodes, named from the nearest OSM place and street, ordered nearest-neighbour; due = ETA + 20–60 min slack. |
| Scheduler | 15-minute slots up to the next 08:00 at least 12 h ahead. Each van must reach its target before each shift it starts (a van parked off shift within 2 points of it counts as there). **Unmanaged:** a van plugs in at its floor, at shift end, or when parked below target − 5 %, and charges at once. **Smart**, in strict order: no more vans short (below target or the 10 % reserve) than unmanaged; then the lowest peak, found as the fewest bays' worth of depot load that still meets every target; then, under that cap, the cheapest slots. If the search cannot beat unmanaged on that order, the unmanaged plan is used. Fixed sessions (plugged in, urgent stops) never move. **Stats:** today's measured kWh plus the plan to midnight; peak = the highest quarter-hour depot kW; "Charged in solar hours" = off-peak kWh ÷ kWh, a tariff share, not a clean-energy share. Saving = unmanaged − smart, "≈ a month" = × 30. |
| Cover van | A van at the depot without its own drops in the slot, with SoC × range ≥ 1.2 × the drops' route km. Highest SoC wins; none → no line. |
| Predicted maintenance | Battery cooling check (≥ 3 heat or warm episodes in 30 days → now; 2 → soon), tyre rotation every 10,000 km, brake pads from a stop-weighted wear estimate (30,000 km), service every 15,000 km or 6 months. Constants are labelled assumptions. |
| Backtest | Replays the per-minute series (seeded and live) through the detector's own pieces: fresh baselines learn minute by minute, and each minute is scored against the baseline before it. The rule's z does not change what is learnt, so one replay scores 2.5, 3.0 and 3.5. The last 30 days are scored after a 24 h warm-up. **Ground truth** is `episodeLabels`, never the detector's own records: an alert is correct if it overlaps a labelled episode on that van, false otherwise. **Real events** reached ≥ 46 °C; **early warnings** are labelled episodes below 46 °C. "High pack temperature" alerts are counted apart. The **hot-day scenario** shifts the same minutes so the median driving pack is 40 °C, which tests the forecast target and the guard. |
| Seeded episodes | So the sensitivity control means something, the seeded history has labelled episodes of varying severity (severe ≈ 16–20 °C above normal, warm 6–9 °C, mild 1.1–1.9 °C) and unlabelled normal variation (≈ 1 °C) that only z 2.5 flags. Each draw has its own random stream per van-day. |
| Carbon period | km and battery kWh are summed first. Diesel kg = km ÷ 22 × (2.68 + 0.62409). Grid kg = kWh ÷ 0.90 ÷ (1 − 0.1763) × 0.675. Net = diesel − grid; a negative net stays negative. Rounding half-even. Kilowatt-hours charged in the 09:00–16:00 window are grid kWh with the same factor. |
| KPIs | On the road = moving + attention. Fleet charge = mean SoC. Range left = Σ range. Deliveries = done / total today. On time = delivered ≤ due ÷ delivered. CO₂ today = today's net. |
| Sessions and OAuth | JWT HS256 `{sub, role, vanId, jti}` + a `logins` document; REST and sockets accept it only while that document exists and the user is still active with the same role, so sign-out or a role change revokes it at once. "Keep me signed in": a 7-day cookie; otherwise a browser-session cookie whose token expires after 12 h. Unknown email, invited user and wrong password give the same 401 after a bcrypt comparison. OAuth uses state + PKCE (S256); Google identity from userinfo, Microsoft from the ID token (`aud`, `iss`, `exp` checked). A first OAuth sign-in links to an existing user by email only when the email is verified: Google `email_verified`; Microsoft `xms_edov` true or the personal-accounts tenant (nOAuth guard). Only active users sign in. |
| Admin account | With `ADMIN_EMAIL` set, the seed (and `npm run admin-link`) creates an active dispatcher with no password and prints a one-time set-password link (7 days) to an interactive terminal only. |
| Invites | Accepting sets the password, activates the user and assigns the van; a previous driver of that van loses it and their sessions at once (audited). The link works once. |
| Messages, bell, search, work orders | Messages are stored and pushed to the van; messaging a driver acknowledges their open reports. Bell rows for incidents opened and resolved, work orders and added vans, read state per dispatcher. Search: vans by code or plate (spaces ignored), drivers with a van by name, incidents by code; ≤ 8 rows. Work orders: number, order, workshop queue entry and audit in one transaction; seeded completed orders end at WO-0192, so the first live order is WO-0193. |
| Demo injection | `DEMO_MODE` only. On a dispatcher's first Command load per sign-in, after 6 s, a cooling failure is injected on EV-07 module 4, only if no overheating incident is open and the last injection was ≥ 10 min ago (Shift + O: ≥ 2 min). The claim is atomic in MongoDB, so two dispatchers signing in together inject once. A van that is not driving is waited for up to 2 min, then the request is dropped and logged. |
| Demo time | `DEMO_MODE` only. When an injected heat incident's van is rerouted, that van alone runs at 30× until the incident closes, marked in the timeline ("Demo time ×30"), the policy line and one line in the Sustainability method card. Its estimated arrival is rescaled everywhere it is shown. Decision and acknowledgement times are measured in real time. |
| Demo sessions and daily reset | A demo session may run live operations but may not invite users or edit the organization, and may add vans only while the fleet has fewer than 40. At 03:00 org time a daily reset closes open demo incidents ("Demo reset"), clears demo faults, returns paced vans to 1×, restores rules, Autopilot, smart charging and the charging policy, and removes vans added in demo sessions; audited. |
| Energy accounting | Each van's kWh/km is all-in (auxiliary load included). Per message: kWh = kW × seconds × time scale ÷ 3600 (gaps over 5 s count nothing). km = odometer delta. |
| Injected fault (simulator) | A cooling failure: 10 °C/min on the faulty module (a demo assumption, so a driving van alarms within 60 s), 0.8× on its neighbours and 0.6× on the others; the faulty module gets no cooling and its neighbours half. It keeps rising until cleared. |
| BMS protection (simulator) | From 60 °C on any module, power is derated linearly to 30 % at 65 °C (speed and charging), and the fault's heat input falls to zero by 65 °C, so the module levels off at 60–65 °C. Ends below 58 °C. Each episode is one `bms_derate` timeline event. |
| Voltage model (simulator) | Open-circuit 300 V (empty) → 345 V (full); pack resistance 0.27 Ω, so sag ≈ 0.85 V per kW. |

---

## 8. Integrity, migrations, security, logging

- **Integrity:** unique indexes on every human ID, plate and email; human IDs from atomic counters;
  incident state changes by conditional update (the loser of two concurrent actions gets 409
  `STATE_CHANGED`); work-order creation is one transaction; references are checked before writing.
- **Migrations:** versioned scripts `server/src/migrations/NNN-name.ts` run at start-up in order and are
  recorded in `migrations`; `syncIndexes()` runs after them. Seeds are idempotent upserts and every
  seeded document has `seeded: true`. A seeded history row is inserted only where no live row exists.
- **Security:** helmet (CSP `default-src 'self'`); CORS for `CLIENT_ORIGIN` only; cookie `httpOnly`,
  `SameSite=Lax`, `Secure` in production; JWT HS256 with `JWT_SECRET` (≥ 32 bytes); bcrypt cost 12;
  invite tokens are 32 random bytes stored as SHA-256 hashes; OAuth state + PKCE; Zod on every input,
  `$`-prefixed keys rejected; JSON body limit 32 KB; a general limit of 300 requests/min per IP plus the
  sign-in limits; the read-only Driver view is enforced on the server (`READ_ONLY`).
- **Logging and audit:** JSON lines `{t, level, reqId, route, status, ms}` and pipeline decisions.
  Secrets, cookies, tokens and passwords are never logged. The audit records actor, action, before and
  after for every change.

---

## 9. Environment (`.env.example`)

`NODE_ENV`, `PORT`, `CLIENT_ORIGIN`, `MONGODB_URI`, `JWT_SECRET`, `DEMO_MODE`,
`DEMO_DISPATCHER_EMAIL`, `DEMO_DISPATCHER_PASSWORD`, `DEMO_DRIVER_EMAIL`, `DEMO_DRIVER_PASSWORD`,
`MQTT_BIND` (default `127.0.0.1`), `MQTT_PORT`, `MQTT_HOST`, `MQTT_SIM_USER`, `MQTT_SIM_PASS`
(required, ≥ 16), `SIM_DEVICE_TOKEN` (required, ≥ 24), `SIMULATOR_MODE` (`separate|inprocess`),
`OPS_AROUND_THE_CLOCK` (default `true`), `OCM_API_KEY`, `OVERPASS_URL`, `GOOGLE_CLIENT_ID`,
`GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_TENANT` (default
`common`), `OAUTH_REDIRECT_BASE`, `STORAGE_LIMIT_MB` (default 512), `ADMIN_EMAIL` (optional).

---

## 10. Validation rules

| Field | Rule |
|---|---|
| Email | RFC-lite, ≤ 254 chars, lowercased |
| Password | 8–128 chars |
| Telemetry | Zod schema in `shared/`. lat/lon inside the area ± 0.01°, heading 0–360, speed 0–120 km/h, charge 0–100, temperatures −10…90 °C, exactly 12 module temperatures, voltage 0–500 V. A lower odometer reading is not counted as distance; the rest of the message is kept. |
| Plate | Normalised to "UP16 EV 4821": state letters, 1–2 district digits, 1–3 series letters, 4 digits; unique |
| Battery limit / forecast window | 40–60 °C / 5–60 min |
| Low charge / idle / telemetry delay | 5–50 % / 1–120 min / 1–60 min |
| Sensitivity | one of 2.5, 3.0, 3.5 |
| Message / driver-report note | 1–500 chars, trimmed |
| Work order task | 3–120 chars; workshop and slot must be offered options |
| Charging policy target | 50–100 % |
| IDs in URLs | Must exist; otherwise 404, never 500 |

---

## 11. Scorecard formula

Each metric is scored 0–100, and the bar width equals the score.

| Metric | Score | Basis |
|---|---|---|
| Energy per km (e, kWh/km) | (0.30 − e) ÷ (0.30 − 0.10) × 100, clamped | carbon (range is an assumption bracketing the Tata Ace EV ≈ 0.14) |
| Charged in solar hours | the % itself | cost: the window is a cheaper grid tariff, so it lowers cost, never CO₂ |
| Clean-energy share | % of kWh from a clean source (0: no depot PV is modelled; the tariff window does not count) | carbon (config `depotCleanShare`) |
| Idle time (i, % of shift) | (1 − i ÷ 60 %) × 100, clamped | operations (assumption) |

- **Grade:** the mean of the 4 scores. A ≥ 75, B ≥ 55, C ≥ 40, D ≥ 25, otherwise E. The grade is a
  fleet scorecard, not a CO₂ figure; no CO₂ value depends on it or on the solar-hours share.
- **Biggest lever:** the lowest-scoring metric.
- **Bar colour:** green `#13795B` at ≥ 50, watch `#D98A0B` below; at least 2 % wide.
- **Check with the design's inputs:** 80, 71, 0 and 90 give a mean of 60.25 ⇒ **B**, and the biggest
  lever is clean energy.
