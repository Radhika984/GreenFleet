/**
 * Seed roster. The 12 vans, plates and drivers visible in the design are used as they are,
 * so the screens compare one-to-one. The other 18 vans and 16 drivers are fictional and
 * follow the same pattern. Vans without a driver match the design's "—" rows.
 *
 * `sohNow` and `nextServiceDays` set the seeded starting point of the battery-health
 * history and the service schedule; from then on everything is computed from live data.
 */

export interface RosterVan {
  code: string;
  plate: string | null; // null → generated (UP16/UP14 EV nnnn)
  driver: string | null;
  sohNow: number | null; // null → generated (89–99)
  nextServiceDays: number | null; // null → generated
  inServiceSince?: string; // ISO date; otherwise derived from SoH
}

export const DESIGN_VANS: RosterVan[] = [
  { code: 'EV-07', plate: 'UP16 EV 4821', driver: 'Arjun Verma', sohNow: 94, nextServiceDays: 12, inServiceSince: '2025-03-01' },
  { code: 'EV-12', plate: 'UP16 EV 6610', driver: 'Neha Singh', sohNow: 91, nextServiceDays: 30 },
  { code: 'EV-03', plate: 'UP14 EV 1187', driver: 'Vikram Rao', sohNow: 96, nextServiceDays: 41 },
  { code: 'EV-02', plate: 'UP16 EV 2290', driver: 'Pooja Nair', sohNow: 97, nextServiceDays: 55 },
  { code: 'EV-05', plate: 'UP16 EV 3302', driver: 'Rahul Mehta', sohNow: 88, nextServiceDays: 3 },
  { code: 'EV-09', plate: 'UP14 EV 0954', driver: null, sohNow: 95, nextServiceDays: 60 },
  { code: 'EV-11', plate: 'UP16 EV 5121', driver: 'Sana Khan', sohNow: 98, nextServiceDays: 72 },
  { code: 'EV-14', plate: 'UP14 EV 7734', driver: 'Deepak Joshi', sohNow: 93, nextServiceDays: 20 },
  { code: 'EV-16', plate: 'UP16 EV 3907', driver: 'Kavita Iyer', sohNow: 92, nextServiceDays: 33 },
  { code: 'EV-18', plate: 'UP16 EV 8803', driver: null, sohNow: 99, nextServiceDays: 90 },
  { code: 'EV-21', plate: 'UP14 EV 2648', driver: 'Manoj Kumar', sohNow: 86, nextServiceDays: 8 },
  { code: 'EV-24', plate: 'UP16 EV 5530', driver: null, sohNow: 96, nextServiceDays: 47 },
];

/** Vans parked at the depot without a driver (design: EV-18, EV-27, EV-30 at depot). */
export const UNASSIGNED = new Set(['EV-09', 'EV-18', 'EV-24', 'EV-27', 'EV-30']);

export const OTHER_DRIVERS = [
  'Amit Patel', 'Sunita Yadav', 'Ravi Shankar', 'Priya Menon', 'Karan Malhotra', 'Anjali Gupta',
  'Sanjay Chauhan', 'Meera Pillai', 'Rohit Saxena', 'Farhan Ali', 'Lakshmi Reddy', 'Gaurav Tiwari',
  'Nisha Bansal', 'Harish Negi', 'Pallavi Desai', 'Imran Qureshi',
];

export const FLEET_SIZE = 30;

export const DISPATCHER = { name: 'Riya Sharma' } as const;
/** The demo driver account is the design's EV-07 driver. */
export const DEMO_DRIVER_VAN = 'EV-07';

export function roster(): RosterVan[] {
  const byCode = new Map(DESIGN_VANS.map((v) => [v.code, v]));
  const others = [...OTHER_DRIVERS];
  const out: RosterVan[] = [];
  for (let i = 1; i <= FLEET_SIZE; i++) {
    const code = `EV-${String(i).padStart(2, '0')}`;
    const d = byCode.get(code);
    if (d) out.push(d);
    else out.push({ code, plate: null, driver: UNASSIGNED.has(code) ? null : others.shift()!, sohNow: null, nextServiceDays: null });
  }
  return out;
}

export function emailFor(name: string): string {
  return `${name.toLowerCase().replace(/[^a-z]+/g, '.')}@greenfleet.example`;
}
