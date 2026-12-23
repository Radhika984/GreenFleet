# GreenFleet Optimizer

GreenFleet runs an electric delivery fleet from one screen. It watches 30 vans live on a real map of
Noida and Ghaziabad, catches battery problems before they become breakdowns, reroutes a van to the best
charger (automatically or after a dispatcher approves), plans depot charging around a cheaper solar-hour
tariff, and reports net carbon savings without inflating them.

The fleet is simulated, but everything downstream of the simulator is real: MQTT ingest, anomaly
detection, the route optimizer on the OpenStreetMap road graph, incidents, Autopilot, the charging
scheduler, carbon accounting, and the web and driver apps.

## What it does

| Area | How it works |
|---|---|
| Live telemetry | A simulator drives 30 Tata Ace EV vans along real roads and publishes `fleet/<vanId>/telemetry` at 1 Hz over MQTT (aedes broker inside the server, login per client). Each message carries position, speed, charge, pack temperature and 12 battery-module temperatures. |
| Anomaly detection | Per-van rolling baseline and z-score. Pack temperature is scored against the fleet median of vans in the same thermal mode, adjusted for how hard the van is working, with an absolute temperature guard. A first-order thermal forecast predicts when a pack will cross 50 °C. |
| Routing | A* with a haversine heuristic on the OSM road graph stored in MongoDB. Chargers are scored 50 % distance, 30 % wait, 20 % charge on arrival; the van then drives the chosen route. |
| Incidents and Autopilot | Each alert rule reroutes automatically, waits for approval, or only alerts. Every action is audited; decision time and driver acknowledgement are measured. |
| Charging | 8 depot bays. Smart scheduling finds the lowest peak load that still gets every van to its target before its shift, then uses the cheapest hours under that cap. |
| Carbon | Net CO₂ against diesel, with every factor cited and labelled verified, secondary source or assumption (CEA grid factor, T&D losses, charger efficiency, DESNZ well-to-tank). |
| Driver app | A mobile web app: alert card, route on real streets with turn instructions, Start navigation, report a problem. |

Screens: Sign in, Command (live map), Incidents, Fleet, Vehicle, Charging, Sustainability, Settings and
the Driver app. They follow the approved design in [`design/`](design/), checked by Playwright
screenshot comparisons at 390, 768 and 1440 px.

## Screenshots

Captured by the Playwright tests from the running app (simulated fleet, live data).

| | |
|---|---|
| ![Command: live map of the fleet and the needs-attention queue](docs/images/command.png) | ![Incident: an overheating battery caught, forecast and rerouted by Autopilot](docs/images/incident.png) |
| **Command**: the live map and the needs-attention queue | **Incident**: a battery caught overheating, its forecast and the Autopilot reroute |
| ![Vehicle: battery-pack heat map and predicted maintenance](docs/images/vehicle.png) | ![Sustainability: net CO₂ waterfall, scenario and scorecard](docs/images/sustainability.png) |
| **Vehicle**: the 12-module heat map and predicted maintenance | **Sustainability**: net CO₂ with every factor cited |
| ![Charging: depot bays and the smart charging plan](docs/images/charging.png) | ![Sign in](docs/images/login.png) |
| **Charging**: depot bays and the smart charging plan | **Sign in** |

<img src="docs/images/driver.png" alt="Driver app: overheat alert and turn-by-turn route to the depot" width="350">

**Driver app**: the overheat alert and the route back to the depot on real streets.

## Stack

MERN with TypeScript in npm workspaces: `client/` (React, Vite, React Router, plain CSS, hand-built SVG
charts and map), `server/` (Node 24, Express, Mongoose, Zod, socket.io, aedes), `simulator/`, `shared/`.
MongoDB runs as a single-node replica set (Docker locally), because work orders and map rebuilds use
transactions. No map, chart or UI libraries.

## Run it locally

Needs Node.js 24 and Docker Desktop.

```sh
npm install
cp .env.example .env        # then fill in the values it asks for (see below)
npm run seed                # once: downloads OSM and Open Charge Map data, seeds the database
npm run dev:all             # MongoDB (Docker), server, simulator and web app
```

Open http://localhost:5173. With `DEMO_MODE=true`, the "Try the demo" buttons sign in as the demo
dispatcher or driver from `.env`.

**`.env`.** `JWT_SECRET`, `MQTT_SIM_PASS` and `SIM_DEVICE_TOKEN` are required. `OCM_API_KEY` (free, from
openchargemap.org) is needed for the first seed. Google and Microsoft sign-in work only when their client
IDs and secrets are set; otherwise their buttons say they aren't set up. Google sign-in has been tested
with a real account; Microsoft so far only against a mocked provider. `ADMIN_EMAIL` makes the seed
create your dispatcher account and print a one-time set-password link in the terminal.

**Useful commands**

| Command | What it does |
|---|---|
| `npm run seed` | Full seed: road graph, map layers, chargers, users, vans and 13 months of history. Downloads are cached in `server/data/` (not committed). |
| `npm run seed:map` | Rebuilds only the map layers from the cached OSM data. Nothing else in the database changes; restart the server afterwards. |
| `npm run admin-link` | Prints a new set-password link for `ADMIN_EMAIL`. |
| `npm test` | Unit and integration tests (Vitest, on an in-memory MongoDB replica set). |
| `npm run test:slow` | The full-day charging test and the false-alarm sweep (about 50 min). |
| `npm run e2e` | Playwright on the real server and simulator: Chromium, Firefox, WebKit, iPhone and Android profiles. |
| `npm run typecheck` | TypeScript across all workspaces. |

## Documentation

- [`docs/requirements.md`](docs/requirements.md): requirement IDs and the traceability matrix.
- [`docs/architecture.md`](docs/architecture.md) and [`docs/data-api.md`](docs/data-api.md): modules, collections, APIs, socket events, the MQTT ACL and the storage budget.
- [`docs/design-lock.md`](docs/design-lock.md): how each screen and state maps to the design.
- [`docs/decisions.md`](docs/decisions.md): decisions made along the way, with reasons.
- [`docs/phase13-acceptance.md`](docs/phase13-acceptance.md): the final acceptance audit and test results.
- [`docs/interview-notes.md`](docs/interview-notes.md): how to demo it and what to talk about.

## Data and licences

- Map data © OpenStreetMap contributors, ODbL. Place coordinates missing from OSM come from Wikidata (CC0).
  Sources and query dates are in [`server/data/sources.json`](server/data/sources.json).
- Charging stations: OpenStreetMap; Open Charge Map is queried too (it has no station in this area).
  Queues and free bays are simulated, and the app says so ("queue is estimated").
- Fonts: IBM Plex Sans and IBM Plex Mono (SIL Open Font License), self-hosted.
