import type { Logger } from '../../core/log.js';
import { AlertRule, DEFAULT_RULES, type RuleDef, type RuleKey } from './model.js';

/**
 * In-memory view of the org's alert rules, reloaded from the database every 30 s and on
 * demand (the rules service calls reload() after Save). Missing rules fall back to the defaults.
 */
export class RuleStore {
  private rules = new Map<RuleKey, RuleDef>(DEFAULT_RULES.map((r) => [r.key, r]));
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly log: Logger) {}

  async start(): Promise<void> {
    await this.reload();
    this.timer = setInterval(() => void this.reload().catch((err: unknown) => this.log.error('rules reload failed', { err })), 30_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async reload(): Promise<void> {
    const docs = await AlertRule.find().lean();
    const next = new Map<RuleKey, RuleDef>(DEFAULT_RULES.map((r) => [r.key, r]));
    for (const d of docs) {
      const def = next.get(d.key as RuleKey)!;
      next.set(d.key as RuleKey, {
        key: d.key as RuleKey, enabled: d.enabled, action: d.action as RuleDef['action'], audience: d.audience as RuleDef['audience'],
        params: { ...def.params, ...Object.fromEntries(Object.entries(d.params ?? {}).filter(([, v]) => typeof v === 'number')) },
      });
    }
    this.rules = next;
  }

  get(key: RuleKey): RuleDef {
    return this.rules.get(key)!;
  }

  /** Test helper and preview: replace a rule in memory. */
  set(rule: RuleDef): void {
    this.rules.set(rule.key, rule);
  }
}
