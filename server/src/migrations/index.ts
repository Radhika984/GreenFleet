import type { MigrationDef } from '../db/migrations.js';
import { m001AlertRules } from './001-alert-rules.js';
import { m002BaselinesExcess } from './002-baselines-excess.js';
import { m003HeatAirOffsets } from './003-heat-air-offsets.js';
import { m004BaselinesLoad } from './004-baselines-load.js';
import { m005BaselinesAbsLoad } from './005-baselines-abs-load.js';
import { m006BaselinesThermalMode } from './006-baselines-thermal-mode.js';
import { m007BaselinesTwoLoads } from './007-baselines-two-loads.js';
import { m008OffPeakNames } from './008-off-peak-names.js';
import { m009BaselinesReplayFixes } from './009-baselines-replay-fixes.js';
import { m010GuardAir14 } from './010-guard-air-14.js';

/**
 * Registered data migrations, in order (server/src/migrations/NNN-name.ts).
 * Modules add theirs here.
 */
export const migrations: readonly MigrationDef[] = [m001AlertRules, m002BaselinesExcess, m003HeatAirOffsets, m004BaselinesLoad, m005BaselinesAbsLoad, m006BaselinesThermalMode, m007BaselinesTwoLoads, m008OffPeakNames, m009BaselinesReplayFixes, m010GuardAir14];
