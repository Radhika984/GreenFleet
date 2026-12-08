import type { MigrationDef } from '../db/migrations.js';

/**
 * Registered data migrations, in order (server/src/migrations/NNN-name.ts).
 * None yet: the foundation has no stored data to transform. Modules add theirs here.
 */
export const migrations: readonly MigrationDef[] = [];
