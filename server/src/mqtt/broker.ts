import { createServer, type Server } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { Aedes, type Client } from 'aedes';
import {
  MQTT_MAX_PAYLOAD,
  TOPICS,
  eventSchema,
  simChargersSchema,
  simStatusSchema,
  telemetrySchema,
  type Cmd,
} from '@greenfleet/shared';
import type { Bus } from '../core/bus.js';
import type { Logger } from '../core/log.js';

/**
 * MQTT broker (aedes) inside the server (docs/data-api.md §4, EXT-SEC-01).
 * - Every client must log in; only the simulator account exists.
 * - The simulator may publish telemetry, events, sim/chargers and sim/status, and may
 *   subscribe only to fleet/+/cmd.
 * - Commands are published by the server in-process (no MQTT client can publish them).
 * - Payloads over 4 KB and invalid payloads are dropped and counted per van.
 */

export interface BrokerOptions {
  bind: string;
  port: number;
  simUser: string;
  simPass: string;
  log: Logger;
  bus: Bus;
}

export interface Broker {
  readonly port: number;
  publishCmd(van: string, cmd: Cmd): Promise<void>;
  stats(): { simulatorConnected: boolean; clients: number; invalid: Record<string, number>; dropped: number };
  /** Closes the simulator's connections (it reconnects by itself). Tests of the reconnect path. */
  disconnectSimulator(): number;
  close(): Promise<void>;
}

const SIM_PUBLISH = [/^fleet\/EV-\d{2,3}\/telemetry$/, /^fleet\/EV-\d{2,3}\/event$/, /^sim\/chargers$/, /^sim\/status$/];
const SIM_SUBSCRIBE = /^fleet\/(\+|EV-\d{2,3})\/cmd$/;
const CMD_TOPIC = /^fleet\/EV-\d{2,3}\/cmd$/;

const ROLE = Symbol('role');
type RoleClient = Client & { [ROLE]?: 'simulator' };

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function startBroker(opts: BrokerOptions): Promise<Broker> {
  const invalid: Record<string, number> = {};
  let dropped = 0;
  let simClients = 0;
  const count = (van: string) => {
    invalid[van] = (invalid[van] ?? 0) + 1;
  };

  const aedes = await Aedes.createBroker({
    authenticate: (client, username, password, done) => {
      const ok = !!username && !!password && safeEqual(username, opts.simUser) && safeEqual(password.toString('utf8'), opts.simPass);
      if (!ok) {
        opts.log.warn('mqtt login refused', { clientId: client.id });
        const err = Object.assign(new Error('Bad username or password'), { returnCode: 4 });
        return done(err as Parameters<typeof done>[0], false);
      }
      (client as RoleClient)[ROLE] = 'simulator';
      done(null, true);
    },
    authorizePublish: (client, packet, callback) => {
      if (client === null) {
        // Server-internal publishes: commands only.
        return callback(CMD_TOPIC.test(packet.topic) ? null : new Error('server may publish commands only'));
      }
      if ((client as RoleClient)[ROLE] === 'simulator' && SIM_PUBLISH.some((re) => re.test(packet.topic))) return callback(null);
      opts.log.warn('mqtt publish denied', { clientId: client.id, topic: packet.topic });
      callback(new Error('publish not allowed'));
    },
    authorizeSubscribe: (client, sub, callback) => {
      if ((client as RoleClient)[ROLE] === 'simulator' && SIM_SUBSCRIBE.test(sub.topic)) return callback(null, sub);
      opts.log.warn('mqtt subscribe denied', { clientId: client.id, topic: sub.topic });
      // null grants "failure" (0x80) for this subscription without dropping the connection.
      callback(null, null);
    },
  });

  const simConns = new Set<Client>();
  aedes.on('client', (c) => {
    if ((c as RoleClient)[ROLE] === 'simulator') {
      simClients++;
      simConns.add(c);
    }
  });
  aedes.on('clientDisconnect', (c) => {
    if ((c as RoleClient)[ROLE] === 'simulator') {
      simClients = Math.max(0, simClients - 1);
      simConns.delete(c);
    }
  });

  aedes.on('publish', (packet, client) => {
    if (!client || (client as RoleClient)[ROLE] !== 'simulator' || packet.topic.startsWith('$SYS')) return;
    const m = /^fleet\/(EV-\d{2,3})\/(telemetry|event)$/.exec(packet.topic);
    const van = m?.[1] ?? 'sim';
    if (packet.payload.length > MQTT_MAX_PAYLOAD) {
      dropped++;
      count(van);
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(packet.payload.toString('utf8'));
    } catch {
      count(van);
      return;
    }
    if (m?.[2] === 'telemetry') {
      const r = telemetrySchema.safeParse(json);
      if (!r.success || r.data.id !== van) return count(van);
      opts.bus.emit('telemetry', r.data);
    } else if (m?.[2] === 'event') {
      const r = eventSchema.safeParse(json);
      if (!r.success || r.data.id !== van) return count(van);
      opts.bus.emit('vanEvent', r.data);
    } else if (packet.topic === TOPICS.chargers) {
      const r = simChargersSchema.safeParse(json);
      if (!r.success) return count('sim');
      opts.bus.emit('simChargers', r.data);
    } else if (packet.topic === TOPICS.status) {
      const r = simStatusSchema.safeParse(json);
      if (!r.success) return count('sim');
      opts.bus.emit('simStatus', r.data);
    }
  });

  const server: Server = createServer(aedes.handle);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.bind, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : opts.port;
  opts.log.info('mqtt broker listening', { bind: opts.bind, port });

  return {
    port,
    publishCmd: (van, cmd) =>
      new Promise((resolve, reject) => {
        aedes.publish(
          { cmd: 'publish', topic: TOPICS.cmd(van), payload: Buffer.from(JSON.stringify(cmd)), qos: 1, retain: false, dup: false },
          (err) => (err ? reject(err) : resolve()),
        );
      }),
    stats: () => ({ simulatorConnected: simClients > 0, clients: aedes.connectedClients, invalid: { ...invalid }, dropped }),
    disconnectSimulator: () => {
      const n = simConns.size;
      for (const c of [...simConns]) c.close();
      return n;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => aedes.close(() => resolve()));
      }),
  };
}
