import { describe, expect, it } from 'vitest';
import { chargerSource, costNoteFor, hubsCaption } from './service.js';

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

describe('the Energy cost note (EXT-CHS-04)', () => {
  it('smart with a saving, smart without one, and unmanaged', () => {
    expect(costNoteFor(true, 1234)).toBe('saves ₹1,234 today · ≈ ₹37,020 a month');
    expect(costNoteFor(true, 0)).toBe('no saving today against unmanaged');
    expect(costNoteFor(true, -40)).toBe('no saving today against unmanaged');
    expect(costNoteFor(false, 500)).toBe('unmanaged: everyone plugs in after shift');
  });
});
