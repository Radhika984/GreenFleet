import mqtt, { type MqttClient } from 'mqtt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Telemetry } from '@greenfleet/shared';
import { Bus } from '../core/bus.js';
import { createMemoryLogger } from '../core/log.js';
import { startBroker, type Broker } from './broker.js';

const USER = 'simulator';
const PASS = 'test-pass-0123456789';

const telemetry = (over: Partial<Telemetry> = {}): Telemetry => ({
  v: 1, id: 'EV-07', t: Date.now(), lat: 28.65, lon: 77.37, hdg: 90, spd: 30, soc: 50, tp: 33,
  mt: Array.from({ length: 12 }, () => 33), kw: 6, volt: 320, odo: 1000, ts: 1, ...over,
});

const connect = (opts: mqtt.IClientOptions) =>
  new Promise<{ client: MqttClient | null; error: Error | null }>((resolve) => {
    const c = mqtt.connect({ host: '127.0.0.1', reconnectPeriod: 0, connectTimeout: 3000, ...opts });
    c.once('connect', () => resolve({ client: c, error: null }));
    c.once('error', (error) => {
      c.end(true);
      resolve({ client: null, error });
    });
  });

describe('MQTT broker ACL (EXT-SEC-01)', () => {
  const bus = new Bus();
  const log = createMemoryLogger();
  let broker: Broker;
  const received: { telemetry: Telemetry[] } = { telemetry: [] };

  beforeAll(async () => {
    broker = await startBroker({ bind: '127.0.0.1', port: 0, simUser: USER, simPass: PASS, log, bus });
    bus.on('telemetry', (t) => void received.telemetry.push(t));
  });
  afterAll(async () => {
    await broker.close();
  });

  it('refuses anonymous clients and wrong passwords', async () => {
    const anon = await connect({ port: broker.port });
    expect(anon.client).toBeNull();
    expect(anon.error?.message).toMatch(/Bad username or password|Not authorized/i);
    const wrong = await connect({ port: broker.port, username: USER, password: 'wrong-password-000' });
    expect(wrong.client).toBeNull();
    const otherUser = await connect({ port: broker.port, username: 'server', password: PASS });
    expect(otherUser.client).toBeNull();
  });

  it('accepts the simulator, validates telemetry and forwards it', async () => {
    const { client } = await connect({ port: broker.port, username: USER, password: PASS });
    expect(client).not.toBeNull();
    expect(broker.stats().simulatorConnected).toBe(true);
    await client!.publishAsync('fleet/EV-07/telemetry', JSON.stringify(telemetry()), { qos: 1 });
    // Invalid: wrong van in the topic, bad JSON, schema violation, oversized.
    await client!.publishAsync('fleet/EV-08/telemetry', JSON.stringify(telemetry()), { qos: 1 });
    await client!.publishAsync('fleet/EV-07/telemetry', '{not json', { qos: 1 });
    await client!.publishAsync('fleet/EV-07/telemetry', JSON.stringify({ ...telemetry(), soc: 140 }), { qos: 1 });
    await client!.publishAsync('fleet/EV-07/telemetry', JSON.stringify({ ...telemetry(), pad: 'x'.repeat(5000) }), { qos: 1 });
    await new Promise((r) => setTimeout(r, 100));
    expect(received.telemetry).toHaveLength(1);
    expect(received.telemetry[0]!.id).toBe('EV-07');
    const s = broker.stats();
    expect(s.invalid['EV-08']).toBe(1);
    expect(s.invalid['EV-07']).toBe(3);
    expect(s.dropped).toBe(1);
    await client!.endAsync();
  });

  it('lets the simulator publish only its topics and subscribe only to commands', async () => {
    const { client } = await connect({ port: broker.port, username: USER, password: PASS });
    // Subscribing to telemetry is refused (SUBACK 0x80); the connection stays up.
    await expect(client!.subscribeAsync('fleet/+/telemetry', { qos: 1 })).rejects.toThrow(/Subscribe error/);
    await expect(client!.subscribeAsync('sim/#', { qos: 1 })).rejects.toThrow(/Subscribe error/);
    expect(client!.connected).toBe(true);
    const okSub = await client!.subscribeAsync('fleet/+/cmd', { qos: 1 });
    expect(okSub[0]!.qos).toBe(1);

    // A command published by a client never reaches the command subscribers.
    const seen: string[] = [];
    client!.on('message', (topic) => seen.push(topic));
    const spoof = await connect({ port: broker.port, username: USER, password: PASS });
    await new Promise<void>((resolve) => {
      spoof.client!.publish('fleet/EV-07/cmd', JSON.stringify({ v: 1, cmdId: 'x', type: 'park', data: {} }), { qos: 0 }, () => resolve());
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(seen).toEqual([]);
    spoof.client!.end(true);

    // The server's own (in-process) commands do arrive.
    await broker.publishCmd('EV-07', { v: 1, cmdId: 'c1', type: 'park', data: {} });
    await new Promise((r) => setTimeout(r, 100));
    expect(seen).toEqual(['fleet/EV-07/cmd']);
    await client!.endAsync();
    expect(log.lines.some((l) => l.msg === 'mqtt publish denied')).toBe(true);
  });
});
