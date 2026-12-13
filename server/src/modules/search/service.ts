import type { Types } from 'mongoose';
import { User } from '../../models/user.js';
import { Incident } from '../incidents/model.js';
import type { IncidentType } from '../incidents/model.js';
import { INCIDENT_TITLE } from '../incidents/service.js';
import type { Activity, Ingest, VanStatus } from '../telemetry/ingest.js';
import { Van } from '../vans/model.js';

/**
 * Search / Ctrl K (EXT-SH-04, design-lock §5.1): vans by code or plate (also the plate's digits:
 * "4821" finds UP16 EV 4821), drivers by name, incidents by code. At most 8 rows: vans first,
 * then drivers, then incidents (newest first). Matching is case-insensitive "contains" on an
 * escaped literal, never a user-supplied pattern.
 */

export interface SearchRow {
  type: 'van' | 'driver' | 'incident';
  /** The kind line (design-lock §5.1): "Vehicle", "Driver" or "Incident · {type}". */
  kind: string;
  title: string;
  sub: string;
  tone: VanStatus | 'neutral' | 'critical' | 'watch' | 'ok';
  /** Incident rows only: when it opened or resolved. */
  at: string | null;
  href: string;
}

const ACTIVITY_TEXT: Record<Activity, string> = {
  driving: 'Driving',
  at_drop: 'At a drop',
  idle: 'Idle',
  queued: 'Queued at a charger',
  charging: 'Charging',
  depot: 'At the depot',
  stopped: 'Stopped',
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const MAX_RESULTS = 8;

export async function search(q: string, ctx: { orgId: Types.ObjectId; ingest?: Ingest | null }): Promise<SearchRow[]> {
  const text = q.trim();
  if (!text) return [];
  const re = new RegExp(escape(text), 'i');
  // Plates are stored "UP16 EV 4821": also match with the spaces removed ("up16ev4821").
  const compact = text.replace(/\s+/g, '');
  const plateRe = new RegExp(compact.split('').map(escape).join('\\s*'), 'i');

  const [vans, drivers, incidents] = await Promise.all([
    Van.find({ orgId: ctx.orgId, $or: [{ code: re }, { plate: plateRe }] }, { code: 1, plate: 1 }).sort({ code: 1 }).limit(MAX_RESULTS).lean(),
    User.find({ orgId: ctx.orgId, role: 'driver', name: re }, { name: 1, vanId: 1 }).sort({ name: 1 }).limit(MAX_RESULTS).lean(),
    Incident.find({ orgId: ctx.orgId, code: re }, { code: 1, vanId: 1, type: 1, state: 1, severity: 1, openedAt: 1, resolvedAt: 1, resolution: 1 }).sort({ openedAt: -1 }).limit(MAX_RESULTS).lean(),
  ]);

  const rows: SearchRow[] = [];
  for (const v of vans) {
    const live = ctx.ingest?.vans.get(v.code) ?? null;
    rows.push({
      type: 'van',
      kind: 'Vehicle',
      title: `${v.code} · ${v.plate}`,
      sub: live ? ACTIVITY_TEXT[ctx.ingest!.activity(live)] : 'No live data',
      tone: live ? ctx.ingest!.status(live) : 'neutral',
      at: null,
      href: `/vehicles/${v.code}`,
    });
  }
  const vanCodes = new Map(
    (await Van.find({ _id: { $in: drivers.map((d) => d.vanId).filter(Boolean) } }, { code: 1 }).lean()).map((v) => [v._id.toString(), v.code]),
  );
  for (const d of drivers) {
    const code = d.vanId ? vanCodes.get(d.vanId.toString()) : undefined;
    if (!code) continue; // a driver without a van has no page to open
    rows.push({ type: 'driver', kind: 'Driver', title: d.name, sub: code, tone: 'neutral', at: null, href: `/vehicles/${code}` });
  }
  for (const i of incidents) {
    rows.push({
      type: 'incident',
      kind: `Incident · ${INCIDENT_TITLE[i.type as IncidentType]}`,
      title: `${i.code} · ${i.vanId}`,
      sub: i.state === 'open' ? 'Open' : `Resolved${i.resolution ? ` · ${i.resolution}` : ''}`,
      tone: i.state === 'resolved' ? 'ok' : i.severity === 'critical' ? 'critical' : 'watch',
      at: (i.state === 'resolved' && i.resolvedAt ? i.resolvedAt : i.openedAt).toISOString(),
      href: `/incidents/${i.code}`,
    });
  }
  return rows.slice(0, MAX_RESULTS);
}
