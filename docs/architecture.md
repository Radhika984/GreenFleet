# GreenFleet Optimizer: architecture

How the pieces fit together. The REST API, socket events, MQTT topics, collections and business rules
are in [`api.md`](api.md); the reasons behind the main choices are in
[`design-decisions.md`](design-decisions.md).

## 1. Overview

GreenFleet is an npm-workspaces monorepo in TypeScript:

| Workspace | What it is |
|---|---|
| `server/` | Node 24, Express, Mongoose, Zod, socket.io and an aedes MQTT broker in the same process. Owns all business state. |
| `simulator/` | Stands in for the physical world: 30 vans driving real roads, battery and thermal models, depot bays and public-hub queues, and the drivers' phones. |
| `client/` | React + Vite single-page app: the dispatcher screens and the mobile Driver app. Plain CSS, hand-built SVG for charts and the map. |
| `shared/` | Zod schemas and types for MQTT, REST and sockets, the cited constants, and pure functions used by both sides (geometry, range, carbon, tariff, scorecard). |

## 2. Topology

```
LOCAL (Docker Compose)                         HOSTED (one Node service)
┌────────────┐  MQTT/TCP :1883 (compose net)    ┌───────────────────────────────────────┐
│ simulator  │──────────────┐                   │ node process                          │
│ (process)  │◀─ socket.io ─┼──┐                │  ├ Express API + static client        │
└────────────┘              ▼  │                │  ├ socket.io                          │
                    ┌──────────────────┐        │  ├ aedes on 127.0.0.1:1883 (private)  │
browser ─HTTP/WS──▶ │ server           │        │  └ simulator (started in-process,     │
                    │ API + aedes +    │        │     same MQTT/socket client code)     │
                    │ socket.io        │        └───────────────┬───────────────────────┘
                    └────────┬─────────┘                        │
                         ┌───▼────┐                        ┌────▼─────────────┐
                         │ mongo  │                        │ MongoDB Atlas M0 │
                         └────────┘                        └──────────────────┘
```

- The simulator code is the same in both modes. Locally it runs as its own process; hosted, the server
  starts it in-process when `SIMULATOR_MODE=inprocess`.
- In both modes the simulator talks to the server **only** over MQTT (telemetry, events, commands) and
  socket.io (simulated driver phones), exactly as real vans and phones would. It reads the road graph
  from MongoDB and never writes business data, so it could be replaced by real vans.
- MongoDB runs as a replica set (a single node locally) because work orders and map rebuilds use
  transactions.

## 3. Who owns what

| Concern | Handled by | Why |
|---|---|---|
| Physical world: position along an edge, speed, charge, module temperatures, voltage, faults, hub queues, bay hardware faults, a phone's confirmation delay | **Simulator** | It stands in for vans, chargers and phones. |
| Business state: vans, drivers, drop lists, routes, charging plan, bay assignments, incidents, rules, work orders, messages, audit | **Server (MongoDB)** | One source of truth that survives a simulator restart. |
| Live latest state per van | Server in-memory cache, snapshotted to MongoDB every minute | 1 Hz reads without database load. |

Server → simulator commands go over `fleet/<vanId>/cmd` (drive this route, charge here, inject or clear
a fault, set the time scale). The simulator publishes `fleet/<vanId>/telemetry` at 1 Hz,
`fleet/<vanId>/event` (drop delivered, arrived, plugged in, charge complete …) and `sim/chargers`. The
broker requires a login per client, and only the simulator may publish telemetry (ACL in
[`api.md` §4](api.md#4-mqtt-aedes-inside-the-server)).

## 4. Server (`server/src`)

```
index.ts           start: env → db → migrations and indexes → jobs → HTTP → live pipeline
runtime.ts         wires the live pipeline: broker, ingest, detector, incidents, operations, scheduler, demo
app.ts             Express: helmet, CORS, cookies, JSON limit, rate limits, routes, error handler
config/env.ts      Zod-validated environment (fails fast; secrets reported only as set / not set)
core/              errors, validation middleware, auth guards, audit, typed event bus, clock, logger
db/                Mongoose connection, migration runner
migrations/        versioned data migrations, run at start-up
models/            org, users, counters, audits, job runs
mqtt/broker.ts     aedes with per-client credentials and the topic ACL
realtime/io.ts     socket.io: cookie handshake, rooms org / van:<id> / user:<id> / session:<jti>
jobs/              storage guard, telemetry retention, retry with backoff
routes/            REST routers: auth, fleet, incidents, charging, carbon, rules, work, demo, health
seed/              Overpass → road graph and map layers, chargers, fleet, users, 13 months of history
modules/
  telemetry/       MQTT ingest → validation → cache, raw TTL insert, minute buckets, hourly and daily rollups
  anomaly/         baselines (persisted), fleet-relative z-score, load adjustment, first-order forecast
  incidents/       lifecycle, timeline, Autopilot policy, approvals, overrides, driver reports
  routing/         road graph, A*, Dijkstra for candidates, charger scoring, detour cost, turn instructions
  chargers/        public stations and their simulated queues
  charging/        scheduler (smart / unmanaged), tariff, bays, plan statistics, cover-van finder
  ops/             shift planner and operations: dispatches the simulated fleet trip by trip
  rules/           alert rules, rule store, backtest, ground-truth labels
  carbon/          periods, waterfall, scenario, scorecard
  auth/            passwords, sessions, OAuth (Google, Microsoft), invites
  vans/ fleet/ driver/ map/ maintenance/ messages/ notifications/ search/ workorders/
  demo/            demo injection, demo time, daily reset (DEMO_MODE only)
```

Services are classes or plain functions that take their dependencies, so they are tested without
HTTP. Routes validate input with Zod and call services; services throw `AppError`, and one error
handler turns it into `{error: {code, message}}`.

**Processing pipeline** (in process, driven by the event bus):

```
MQTT telemetry → ingest (Zod) → cache + raw insert + minute buckets
   ├→ detector (z, forecast, guard, thresholds) ─→ incidents.open/update → Autopilot policy
   │                                                 ├ auto: optimizer → reroute → driver push
   │                                                 ├ approval: wait for a dispatcher
   │                                                 └ alert only
   ├→ charging (bay progress, plan follow-up)
   └→ socket emits (org, van:<id>), throttled to 1 Hz
```

Decision time is measured with `performance.now()`, from the detection to the moment the route command
is published.

## 5. Simulator (`simulator/src`)

```
index.ts / main.ts   start(options): standalone or imported in-process; 1 Hz tick, per-van time scale
van.ts               follows route polylines on the road graph; speed by road class and traffic; drops
battery.ts           charge and discharge, 12-module thermal model (pack = mean of modules),
                     voltage sag, cooling-failure fault, BMS derating
chargers.ts          depot bay hardware (incl. connector faults), public-hub queues
phones.ts            one socket.io client per driver; confirms pushes after a sampled delay
config.ts            model constants, each labelled as a simulation assumption
```

## 6. Client (`client/src`)

```
main.tsx, App.tsx    React Router; route guards by role
styles/base.css      design tokens as CSS variables and the design's classes
lib/                 fetch wrapper (maps error codes to the designed messages), socket singleton,
                     session context, display formats in the org time zone
shell/               sidebar / phone menu, search (Ctrl K), list items, switch, icons, login hero
pages/               Login, Invite, Command, Incidents, Fleet, Vehicle, Charging, Sustainability,
                     Settings, Driver, Report (print)
command/ incidents/ fleet/ vehicle/ charging/ sustainability/ settings/ driver/
                     screen parts: map card, queue, bell, charts, plan timeline, waterfall, route map
e2e/                 Playwright specs, run against the real server and simulator
```

- The map is served by the API pre-projected and simplified per zoom level, so the client draws plain
  SVG without a map library. Vans are interpolated between 1 Hz points with `requestAnimationFrame`.
- No state or data-fetching library: pages fetch on mount, keep UI state locally, and apply socket
  events on top. On reconnect they re-fetch a snapshot.
- Layouts are responsive (390 px phones, 768 px tablets, 1280–1440 px laptops): columns stack, the
  sidebar becomes a menu, tables scroll or become cards, without new visual styles.

## 7. Cross-cutting behaviour

| Concern | Design |
|---|---|
| Auth | Email + password (bcrypt) or OAuth (authorization code + PKCE, written with `fetch`). A JWT in an httpOnly SameSite cookie, backed by a `logins` document so sign-out and role changes revoke it at once. The socket.io handshake reads the same cookie. |
| Authorization | Route-level role checks. Driver endpoints are scoped to the driver's van. Socket rooms are joined server-side only. A dispatcher's view of a Driver app is read-only, enforced on the server. |
| Errors | Services throw `AppError`; one handler returns `{error: {code, message}}`, with no stack trace in production. Unknown errors are logged with a request ID and returned as a generic 500. |
| Validation | Zod at every boundary: HTTP, sockets, MQTT and the environment, with Mongoose schema validation behind it. |
| Audit | `audits` collection, append-only, written in the same service call as the change. |
| Time | Org time zone (Asia/Kolkata) for every displayed time and every "today"; stored as UTC. An injectable clock makes tests deterministic. |
| Real time | Socket emits throttled to 1 Hz per van; the client interpolates. |
| Security headers | helmet with a self-only CSP (fonts are self-hosted); CORS for the client origin only. |
| Rate limits | Sign-in limits by email, IP and both, plus a general API limit. |
| Logging | One JSON line per request and per pipeline decision. Passwords, tokens and keys are never logged. |
| Storage | Sized for the MongoDB Atlas free tier: raw telemetry 1 h, per-minute data 14 days (a slim series 31 days), aggregates kept, and a storage guard ([`api.md` §3](api.md#3-storage-estimate-atlas-m0-512-mb)). |

## 8. Testing layout

- `shared/`, `simulator/`: Vitest for the formulas and the physical models.
- `server/`: Vitest unit tests next to the code; integration tests in `server/test` with Supertest on an
  in-memory MongoDB replica set, a real aedes broker and the real simulator. The slow suite (a full
  simulated day and the false-alarm sweep) runs separately.
- `client/`: Vitest for screen logic; Playwright in `client/e2e` against the real server and simulator,
  with design-screenshot comparisons at 390, 768 and 1440 px.

Details and latest results are in [`testing.md`](testing.md).
