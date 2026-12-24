import { describe, expect, it } from 'vitest';
import { chargerSource, costNoteFor, hubAssumptionTitle, peakNoteFor, hubAssumptionsText, hubsCaption, sessionProfile } from './service.js';

/** Each public hub shows its real source and licence; the caption names only the sources shown. */
describe('public hub source and licence (EXT-CHS-05)', () => {
  const ODBL = '© OpenStreetMap contributors. Data available under the Open Database License (ODbL) 1.0: https://www.openstreetmap.org/copyright';

  it('an OSM hub links to its OSM element and keeps its ODbL licence', () => {
    expect(chargerSource('osm', 'node/7387205059', ODBL)).toEqual({
      source: 'osm', sourceName: 'OpenStreetMap', sourceUrl: 'https://www.openstreetmap.org/node/7387205059', licence: ODBL,
    });
    expect(chargerSource('osm', 'way/42', ODBL).sourceUrl).toBe('https://www.openstreetmap.org/way/42');
  });

  it('an Open Charge Map hub links to its OCM record', () => {
    expect(chargerSource('ocm', '1234', 'Open Charge Map, Contributors: CC BY 4.0')).toMatchObject({
      source: 'ocm', sourceName: 'Open Charge Map', sourceUrl: 'https://openchargemap.org/site/poi/details/1234',
    });
  });

  it('the caption names the sources of the hubs shown, never a fixed one', () => {
    expect(hubsCaption([{ sourceName: 'OpenStreetMap' }, { sourceName: 'OpenStreetMap' }])).toEqual({
      source: 'OpenStreetMap', sourceText: 'from OpenStreetMap · queue is estimated',
    });
    expect(hubsCaption([{ sourceName: 'OpenStreetMap' }, { sourceName: 'Open Charge Map' }]).sourceText).toBe('from Open Charge Map and OpenStreetMap · queue is estimated');
    expect(hubsCaption([])).toEqual({ source: '', sourceText: 'queue is estimated' });
  });
});

describe('charger assumptions on the Charging screen', () => {
  const hub = (o: Partial<{ sourceName: string; connectors: number; connectorsAssumed: boolean; powerKw: number; powerAssumed: boolean }>) => ({
    sourceName: 'OpenStreetMap', connectors: 2, connectorsAssumed: false, powerKw: 30, powerAssumed: false, ...o,
  });

  it('the tooltip names each assumed value and its source; none when nothing is assumed', () => {
    expect(hubAssumptionTitle(hub({}))).toBe(null);
    expect(hubAssumptionTitle(hub({ powerKw: 7.4, powerAssumed: true }))).toBe('Assumption: OpenStreetMap gives no power; 7.4 kW is used.');
    expect(hubAssumptionTitle(hub({ sourceName: 'Open Charge Map', connectors: 1, connectorsAssumed: true }))).toBe('Assumption: Open Charge Map gives no connector count; 1 connector is used.');
  });

  it('the caption lists only the assumptions the hubs shown use', () => {
    expect(hubAssumptionsText([hub({})])).toBe(null);
    expect(hubAssumptionsText([hub({}), hub({ powerKw: 7.4, powerAssumed: true })])).toBe('7.4 kW assumed where OpenStreetMap gives none');
    expect(hubAssumptionsText([hub({ powerKw: 7.4, powerAssumed: true }), hub({ connectors: 1, connectorsAssumed: true })])).toBe('7.4 kW and 1 connector assumed where OpenStreetMap gives none');
    expect(hubAssumptionsText([hub({ powerKw: 7.4, powerAssumed: true }), hub({ sourceName: 'Open Charge Map', connectors: 1, connectorsAssumed: true })])).toBe('7.4 kW and 1 connector assumed where Open Charge Map and OpenStreetMap give none');
  });
});

describe('the Energy cost note (EXT-CHS-04)', () => {
  it('smart with a saving, smart without one, and unmanaged', () => {
    expect(costNoteFor(true, 1234)).toBe('saves ₹1,234 today · ≈ ₹37,020 a month');
    expect(costNoteFor(true, 0)).toBe('no saving today against unmanaged');
    expect(costNoteFor(true, -40)).toBe('no saving today against unmanaged');
    expect(costNoteFor(false, 500)).toBe('unmanaged: everyone plugs in after shift');
  });
});

describe('the Peak depot load note (EXT-CHS-04; )', () => {
  it('"spread across the day" only when the smart peak is really below unmanaged', () => {
    expect(peakNoteFor(true, 37, 59.2, '14:30')).toBe('spread across the day');
    expect(peakNoteFor(true, 51.8, 51.9, '14:36')).toBe('at 14:36 · same as unmanaged'); // both read 52 kW
    expect(peakNoteFor(true, 52, 44, '14:36')).toBe('at 14:36 · 8 kW above unmanaged');
    expect(peakNoteFor(false, 30, 52, '18:15')).toBe('all vans at 18:15');
    expect(peakNoteFor(true, 0, 0, null)).toBe('no charging today');
  });
});

describe('a finished session at the load the battery really took (Charging peak, 24 Dec 2026)', () => {
  const H = 3_600_000;
  const t0 = Date.parse('2030-03-13T00:00:00+05:30');
  const sum = (p: [number, number, number][]) => p.reduce((a, [x, y, kw]) => a + (kw * (y - x)) / H, 0);

  it('full power first, the taper above 90 % at the end, and the recorded kWh in total', () => {
    // 80 to 100 % of 21.3 kWh at 7.4 kW: 4.73 kWh at the charger, about 61 min with the taper.
    const kwh = ((100 - 80) / 100) * 21.3 / 0.9;
    const p = sessionProfile(t0, t0 + 61 * 60_000, 80, 100, 7.4, 21.3, kwh);
    expect(sum(p)).toBeCloseTo(kwh, 6);
    // Below 90 % the battery takes the bay's full power; at the end, well under it.
    expect(p[0]![2]).toBeGreaterThan(7.0);
    expect(p[p.length - 1]![2]).toBeLessThan(4);
    // So its first quarter hour is above the session's average power (what an even spread showed).
    const avg = kwh / (61 / 60);
    const firstQuarter = sum(p.filter(([a]) => a < t0 + 15 * 60_000)) / 0.25;
    expect(firstQuarter).toBeGreaterThan(avg + 0.5);
  });

  it('falls back to the average power without both SoCs or energy', () => {
    expect(sessionProfile(t0, t0 + H, null, 90, 7.4, 21.3, 5)).toEqual([[t0, t0 + H, 5]]);
    expect(sessionProfile(t0, t0 + H, 50, 50, 7.4, 21.3, 0)).toEqual([[t0, t0 + H, 0]]);
    expect(sessionProfile(t0, t0, 50, 60, 7.4, 21.3, 2)).toEqual([]);
  });
});
