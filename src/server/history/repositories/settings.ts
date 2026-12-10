import type { SettingsStore } from '../../config/settings';
import { transaction, type Database } from '../sqlite';

interface SettingRow {
  key: string;
  value_json: string;
}

/** Table clé -> JSON. La validation des valeurs est faite par `config/settings.ts`. */
export class SettingsRepository implements SettingsStore {
  constructor(private readonly db: Database) {}

  getAll(): Record<string, unknown> {
    const rows = this.db.prepare('SELECT key, value_json FROM settings').all() as unknown as SettingRow[];
    const out: Record<string, unknown> = {};
    for (const r of rows) {
      try {
        out[r.key] = JSON.parse(r.value_json);
      } catch {
        // valeur illisible : ignorée (la valeur par défaut s'appliquera)
      }
    }
    return out;
  }

  get(key: string): unknown {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as SettingRow | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(row.value_json);
    } catch {
      return undefined;
    }
  }

  set(key: string, value: unknown): void {
    this.setMany({ [key]: value });
  }

  setMany(values: Record<string, unknown>): void {
    const stmt = this.db.prepare(
      'INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json',
    );
    transaction(this.db, () => {
      for (const [k, v] of Object.entries(values)) {
        if (v === undefined) continue;
        stmt.run(k, JSON.stringify(v));
      }
    });
  }

  delete(key: string): boolean {
    const r = this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    return Number(r.changes) > 0;
  }
}
