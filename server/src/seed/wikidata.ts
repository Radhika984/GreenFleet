/**
 * Place labels the design needs that OpenStreetMap does not map as a place.
 * Coordinates are copied from Wikidata (CC0 1.0, no attribution required), with the item
 * and revision recorded so anyone can check them. A record is used only when OSM has no
 * place of the same name; OSM always wins. Recorded in server/data/sources.json.
 */
export interface WikidataPlace {
  text: string;
  qid: string;
  lat: number;
  lon: number;
  /** Wikidata revision the coordinates were read from (P625). */
  revision: number;
  retrievedAt: string;
}

export const WIKIDATA_LICENCE = 'Wikidata: Creative Commons CC0 1.0 (public domain dedication), https://www.wikidata.org/wiki/Wikidata:Licensing';

export const WIKIDATA_PLACES: readonly WikidataPlace[] = [
  // OSM has only the neighbourhood way "Windsor Park, Indirapuram", no Indirapuram place.
  { text: 'Indirapuram', qid: 'Q6025086', lat: 28.636758333333, lon: 77.363147222222, revision: 2520883626, retrievedAt: '2026-12-11' },
];
