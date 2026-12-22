import type { Server as HttpServer } from 'node:http';
import { rng, type Pipeline } from '@greenfleet/shared';
import { Bus } from './core/bus.js';
import type { Clock } from './core/clock.js';
import type { Logger } from './core/log.js';
import { startTelemetryRetention } from './jobs/telemetryRetention.js';
import { MapLayer } from './modules/map/model.js';
import { Operations } from './modules/ops/operations.js';
import { Planner, type Place } from './modules/ops/planner.js';
import { loadRoadGraph, type RoadGraph } from './modules/routing/graph.js';
import { RouteOptimizer } from './modules/routing/optimizer.js';
import { ChargerStatus, loadHubs } from './modules/chargers/status.js';
import { Ingest } from './modules/telemetry/ingest.js';
import { startBroker, type Broker } from './mqtt/broker.js';
import { startRealtime, type Realtime } from './realtime/io.js';
import { Org } from './models/org.js';
import { Baselines } from './modules/anomaly/baselines.js';
import { Detector, SIM_RECONNECT_GRACE_MS } from './modules/anomaly/detector.js';
import { RuleStore } from './modules/rules/store.js';
import { RulesService, type RulesServiceEnv } from './modules/rules/service.js';
import { DEMO_PACE, DemoFaults } from './modules/demo/faults.js';
import { DEMO_TARGET, DemoService, type DemoServiceDeps } from './modules/demo/service.js';
import { demoLabels } from './modules/rules/labels.js';
import { IncidentService } from './modules/incidents/service.js';
import { MessageService } from './modules/messages/service.js';
import { NotificationService } from './modules/notifications/service.js';
import { VanService } from './modules/vans/service.js';
import { WorkOrderService } from './modules/workorders/service.js';
import { ChargingService } from './modules/charging/service.js';
import { CarbonService } from './modules/carbon/service.js';
import { FleetService } from './modules/fleet/service.js';
import { MapService } from './modules/map/service.js';
import { DriverService } from './modules/driver/service.js';
import { Bay } from './modules/chargers/model.js';
import { DEFAULT_RULES } from './modules/rules/model.js';
import { VanState } from './modules/telemetry/model.js';
import { Van } from './modules/vans/model.js';
import { User } from './models/user.js';

/**
 * The live pipeline (architecture §4): road graph → bus → MQTT broker → ingest →
 * operations → socket.io, plus the in-process simulator in hosted mode.
 */

export interface RuntimeOptions {
  http: HttpServer;
  log: Logger;
  clock: Clock;
  mqtt: { bind: string; port: number; user: string; pass: string };
  jwtSecret: string;
  deviceToken: string;
  clientOrigin: string;
  /** Ends a user's sessions (module ⑥), used when a driver is given a new van (module ⑦). */
  revokeUser?: (userId: string) => Promise<void>;
  /** Session revocation check for socket.io (module ⑥). */
  sessionValid?: (s: { userId: string; role: string; jti: string | null }) => Promise<boolean>;
  aroundTheClock: boolean;
  /** Settings › Integrations (module ⑩): which keys are set (never their values) and server/data/sources.json. */
  integrations?: { env: RulesServiceEnv; sourcesPath: string };
  /** Start the simulator in this process (hosted mode, tests). */
  /** DEMO_MODE (module ⑪): auto-inject, Shift + O, demo pacing and the daily demo reset. Off when absent. */
  demo?: { enabled: boolean; timing?: DemoServiceDeps['timing'] };
  simulator?: { mongoUri: string; serverUrl: string; seed?: string; phoneDelayMs?: () => number } | null;
  seed?: string;
}

export interface Runtime {
  bus: Bus;
  broker: Broker;
  ingest: Ingest;
  ops: Operations;
  realtime: Realtime;
  rules: RuleStore;
  baselines: Baselines;
  detector: Detector;
  graph: RoadGraph;
  chargerStatus: ChargerStatus;
  optimizer: RouteOptimizer;
  planner: Planner;
  faults: DemoFaults;
  /** Module ⑪: null unless DEMO_MODE. */
  demo: DemoService | null;
  incidents: IncidentService;
  /** Module ⑦. */
  notifications: NotificationService;
  messages: MessageService;
  workOrders: WorkOrderService;
  vanService: VanService;
  /** Module ⑧. */
  charging: ChargingService;
  /** Module ⑨. */
  carbon: CarbonService;
  rulesService: RulesService;
  /** Phase 7: organization, fleet, vans, map and the Driver app. */
  fleet: FleetService;
  map: MapService;
  driver: DriverService;
  orgId: import('mongoose').Types.ObjectId;
  pipeline(): Pipeline;
  stop(): Promise<void>;
}

export async function startRuntime(o: RuntimeOptions): Promise<Runtime> {
  const t0 = performance.now();
  const graph = await loadRoadGraph();
  const labels = await MapLayer.findOne({ zoom: 0, layer: 'labels' }, { labels: 1 }).lean();
  const places: Place[] = (labels?.labels ?? [])
    .filter((l) => l.kind === 'place' && l.text && typeof l.x === 'number' && typeof l.y === 'number')
    .map((l) => ({ text: l.text!, x: l.x!, y: l.y! }));
  const r = rng(o.seed ?? `ops:${Date.now()}`);
  const rand = () => r.next();
  const planner = new Planner(graph, places, rand);
  o.log.info('road graph loaded', { nodes: graph.size, edges: graph.edges.length, places: places.length, anchors: planner.anchorPlaces.length, ms: Math.round(performance.now() - t0) });

  const org = await Org.findOne({}, { _id: 1, 'depot.nodeId': 1 }).lean();
  if (!org?.depot?.nodeId || !graph.has(org.depot.nodeId)) throw new Error('depot node missing from the road graph (run the seed)');

  const bus = new Bus((event, err) => o.log.error('bus listener failed', { event, err }));
  let simState: 'online' | 'offline' = 'offline';
  let simSince: number | null = null;
  bus.on('simStatus', (s) => {
    if (s.state !== simState || simSince === null) {
      simSince = o.clock.now().getTime();
      if (s.state === 'offline') o.log.warn('simulator offline: per-van telemetry delays paused');
      else o.log.info('simulator online: per-van telemetry delays resume after the grace period', { graceS: SIM_RECONNECT_GRACE_MS / 1000 });
    }
    simState = s.state;
  });

  const rules = new RuleStore(o.log);
  await rules.start();
  const baselines = new Baselines(o.log, o.clock);
  const b = await baselines.load();
  o.log.info('anomaly baselines', { ...b, entries: baselines.size() });

  const broker = await startBroker({ bind: o.mqtt.bind, port: o.mqtt.port, simUser: o.mqtt.user, simPass: o.mqtt.pass, log: o.log, bus });
  let demo: DemoService | null = null;
  // Van status colours come from open incidents (set once the incident service exists).
  let incidents: IncidentService | null = null;
  const ingest = new Ingest({
    bus, log: o.log, clock: o.clock, depot: graph.xyOf(org.depot.nodeId),
    attention: (code) => incidents?.attention(code) ?? null,
    staleMs: () => (rules.get('telemetry_delay').params.min ?? 3) * 60_000,
  });
  await ingest.start();
  // After the ingest: it scores each sample once the ingest has applied it.
  const detector = new Detector({
    bus, ingest, baselines, rules, log: o.log, clock: o.clock,
    simulatorGate: { onlineSince: () => (simState === 'online' ? simSince : null), graceMs: SIM_RECONNECT_GRACE_MS },
  });
  // Open alarms continue across a restart: restored from the open incidents
  // before the first sample is scored.
  detector.restore(await IncidentService.openAlarms(org._id));
  detector.start();
  const stopRetention = startTelemetryRetention({ clock: o.clock, log: o.log });
  const realtime = startRealtime({
    http: o.http, bus, ingest, log: o.log, clock: o.clock, jwtSecret: o.jwtSecret, deviceToken: o.deviceToken, clientOrigin: o.clientOrigin,
    onAck: (a) => incidents?.ack(a.pushId, a.vanCode, a.device, a.at) ?? Promise.resolve(null),
    ...(o.sessionValid ? { sessionValid: o.sessionValid } : {}),
    onCommandOpened: (s) => demo?.onCommandOpened(s) ?? Promise.resolve(false),
  });
  const ops = new Operations({
    bus, sink: broker, ingest, graph, planner, log: o.log, clock: o.clock, rand, aroundTheClock: o.aroundTheClock,
    demoVan: o.demo?.enabled ? DEMO_TARGET : null,
  });
  await ops.start();
  const chargerStatus = new ChargerStatus({
    bus, ingest, log: o.log, orgId: org._id, codeOf: (id) => ops.codeOf(id), targetPct: () => ops.chargeTargetPct, waitingForBay: () => ops.waitingForBay(),
  });
  await chargerStatus.start();
  const hubs = await loadHubs();
  const optimizer = new RouteOptimizer(graph, { nodeId: org.depot.nodeId, name: 'Return to depot' }, hubs, chargerStatus);
  o.log.info('route optimizer ready', { hubs: hubs.length });
  const emit = (room: string, event: string, payload: unknown) => realtime.io.to(room).emit(event, payload);
  const faults = new DemoFaults({ bus, sink: broker, log: o.log, initialised: () => ops.whenInitialised(), now: () => o.clock.now().getTime(), labels: demoLabels(o.log), emit });
  await faults.start();
  const notifications = new NotificationService({ orgId: org._id, clock: o.clock, log: o.log, emit, onDuty: () => realtime.onDutyDispatchers() });
  const notify = (n: Parameters<NotificationService['safeNotify']>[0]) => notifications.safeNotify(n);
  const charging = new ChargingService({
    orgId: org._id, clock: o.clock, log: o.log, bus, ingest, ops, emit, depot: graph.xyOf(org.depot.nodeId),
    hubStatus: (id) => chargerStatus.hub(id),
  });
  await charging.start();
  const carbon = new CarbonService({ clock: o.clock, ingest, ...(o.demo?.enabled ? { demoPace: DEMO_PACE } : {}) });
  incidents = new IncidentService({
    bus, log: o.log, clock: o.clock, rules, ingest, ops, optimizer, graph, planner, faults, hubs, orgId: org._id, emit, notify, charging,
    demoPacing: !!o.demo?.enabled,
    series: (code) => detector.series(code),
  });
  const inc = incidents;
  const messages = new MessageService({
    orgId: org._id, clock: o.clock, log: o.log, emit, driverConnected: (van) => realtime.driverConnected(van),
    acknowledgeReports: (van, by) => inc.acknowledgeReports(van, by),
  });
  const workOrders = new WorkOrderService({
    orgId: org._id, clock: o.clock, log: o.log, emit, notify, resolveReport: (code, wo, by) => inc.resolveReportByWorkOrder(code, wo, by),
    cover: (van, at) => charging.cover(van, at),
  });
  const vanService = new VanService({
    orgId: org._id, clock: o.clock, log: o.log, notify, addToSimulation: (code) => ops.addVan(code),
    ...(o.revokeUser ? { revokeUser: o.revokeUser } : {}),
  });
  const fleet = new FleetService({
    orgId: org._id, clock: o.clock, log: o.log, ingest, graph,
    band: (code) => detector.state(code)?.band ?? null,
    targetPct: () => ops.chargeTargetPct,
    placeOf: (x, y) => planner.placeOf(x, y),
    co2TodayKg: () => carbon.today().netKg,
    // Settings › Organization moved the depot (Q9): every part of the pipeline that knows it follows.
    relocateDepot: async (nodeId, xy) => {
      ingest.setDepot(xy);
      optimizer.setDepotNode(nodeId);
      charging.setDepot(xy);
      const moved = await ops.relocateDepot(nodeId);
      charging.requestReplan('depot moved');
      return moved;
    },
  });
  const map = new MapService({ graph, positions: () => ingest.positions() });
  const driver = new DriverService({
    clock: o.clock, ingest, graph, messages, hubStatus: (id) => chargerStatus.hub(id), freeBays: () => chargerStatus.depot().freeBays,
    nextService: (code) => fleet.nextServiceFor(code),
  });
  await incidents.start();
  // The daily demo reset's restore, set once the rules service exists below.
  const demoHooks: { restore: (() => Promise<{ restored: string[]; vansRemoved: string[] }>) | null } = { restore: null };
  if (o.demo?.enabled) {
    demo = new DemoService({
      orgId: org._id, clock: o.clock, log: o.log, faults,
      heatIncidentOpen: () => inc.heatIncidentOpen(),
      closeInjected: (reason) => inc.closeInjected(reason),
      // An injection is a new episode: an old heat alarm still held for the van ends (decisions D-002).
      newEpisode: (code) => void detector.release(code, 'battery_heat'),
      knownVan: (code) => ingest.vans.has(code),
      restore: async () => (demoHooks.restore ? demoHooks.restore() : { restored: [], vansRemoved: [] }),
      isDriving: (code) => {
        const l = ingest.vans.get(code);
        return !!l && !ingest.isStale(l) && ingest.activity(l) === 'driving';
      },
      dispatch: (code) => ops.demoDispatch(code),
      ...(o.demo.timing ? { timing: o.demo.timing } : {}),
    });
    await demo.start();
    o.log.info('demo mode on', { target: 'EV-07' });
  }
  o.log.info('incidents ready', { open: incidents.openCount(), autopilot: incidents.autopilotState.enabled });

  let sim: { stop(): Promise<void> } | null = null;
  if (o.simulator) {
    const { startSimulator } = await import('@greenfleet/simulator');
    sim = await startSimulator({
      mqttUrl: `mqtt://127.0.0.1:${broker.port}`,
      mqttUser: o.mqtt.user,
      mqttPass: o.mqtt.pass,
      serverUrl: o.simulator.serverUrl,
      deviceToken: o.deviceToken,
      mongoUri: o.simulator.mongoUri,
      log: o.log,
      // The in-process simulator shares the server's clock (the system clock in production; a fixed
      // test clock makes time-of-day behaviour the same on every run).
      now: () => o.clock.now().getTime(),
      ...(o.simulator.seed ? { seed: o.simulator.seed } : {}),
      ...(o.simulator.phoneDelayMs ? { phoneDelayMs: o.simulator.phoneDelayMs } : {}),
    });
    o.log.info('simulator started in process');
  }

  // Messages per second over a 10 s window, for the status line.
  let lastReceived = 0;
  let rate = 0;
  const rateTimer = setInterval(() => {
    const now = ingest.getStats().received;
    rate = (now - lastReceived) / 10;
    lastReceived = now;
  }, 10_000);
  rateTimer.unref();

  const pipeline = (): Pipeline => {
    const now = o.clock.now().getTime();
    let last = 0;
    let reporting = 0;
    for (const v of ingest.vans.values()) {
      last = Math.max(last, v.recvAt);
      if (now - v.recvAt <= ingest.staleMs()) reporting++;
    }
    const b = broker.stats();
    return {
      broker: true,
      simulator: simState,
      simulatorSince: simSince !== null ? new Date(simSince).toISOString() : null,
      vanDelayChecksFrom: simState === 'online' && simSince !== null ? new Date(simSince + SIM_RECONNECT_GRACE_MS).toISOString() : null,
      vansReporting: reporting,
      messagesPerS: Math.round(rate * 10) / 10,
      invalid: Object.values(b.invalid).reduce((a, n) => a + n, 0),
      lastMessageAt: last ? new Date(last).toISOString() : null,
    };
  };

  const rulesService = new RulesService({
    orgId: org._id, clock: o.clock, log: o.log, rules, pipeline,
    env: o.integrations?.env ?? { STORAGE_LIMIT_MB: 512 }, sourcesPath: o.integrations?.sourcesPath ?? 'data/sources.json',
  });
  if (o.integrations) rulesService.prime();

  /**
   * Daily demo reset: what a demo session may change goes back to the seeded
   * values (alert rules, Autopilot, smart charging, charging policy), each through its own service so
   * the live pipeline follows and each change is audited as the system; the vans added in the demo
   * are removed (their driver keeps no van, their open incidents close with "Demo reset").
   */
  demoHooks.restore = async () => {
    const sys = { id: null, name: 'Demo reset' };
    const restored: string[] = [];
    const rulesNow = JSON.stringify((await rulesService.list()).rules);
    const defaults = DEFAULT_RULES.map((r) => ({ key: r.key, enabled: r.enabled, action: r.action, audience: r.audience, params: { ...r.params } }));
    await rulesService.save(defaults, sys);
    if (JSON.stringify((await rulesService.list()).rules) !== rulesNow) restored.push('alert rules');
    if (!incidents.autopilotState.enabled) {
      await incidents.setAutopilot(true, sys);
      restored.push('autopilot');
    }
    if (!charging.smart()) {
      await charging.setSmart(true, sys);
      restored.push('smart charging');
    }
    const policy = ChargingService.defaultPolicy(await Bay.countDocuments({ orgId: org._id }), charging.bayPowerKw);
    if (JSON.stringify(charging.getPolicy()) !== JSON.stringify(policy)) {
      await charging.setPolicy(policy, sys);
      restored.push('charging policy');
    }
    const vansRemoved: string[] = [];
    for (const v of await Van.find({ orgId: org._id, demoAdded: true }, { code: 1 }).lean()) {
      await incidents.closeForVan(v.code, 'Demo reset');
      await ops.removeVan(v.code);
      ingest.vans.delete(v.code);
      await VanState.deleteOne({ v: v.code });
      for (const u of await User.find({ vanId: v._id }, { _id: 1 }).lean()) {
        await User.updateOne({ _id: u._id }, { $set: { vanId: null } });
        await o.revokeUser?.(u._id.toString());
      }
      await Van.deleteOne({ _id: v._id });
      vansRemoved.push(v.code);
    }
    return { restored, vansRemoved };
  };

  return {
    bus, broker, ingest, ops, realtime, graph, planner, pipeline, rules, baselines, detector, chargerStatus, optimizer, faults, demo, incidents: incidents,
    notifications, messages, workOrders, vanService, charging, carbon, rulesService, fleet, map, driver, orgId: org._id,
    async stop() {
      demo?.stop();
      await incidents!.stop();
      await charging.stop();
      faults.stop();
      chargerStatus.stop();
      clearInterval(rateTimer);
      stopRetention();
      if (sim) await sim.stop();
      await ops.stop();
      await ingest.stop();
      await detector.stop();
      rules.stop();
      await broker.close();
      await realtime.stop();
    },
  };
}
