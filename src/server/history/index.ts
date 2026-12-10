import { BackupsRepository } from './repositories/backups';
import { ConnectionsRepository } from './repositories/connections';
import { LogsRepository } from './repositories/logs';
import { OperationsRepository } from './repositories/operations';
import { ReportsRepository } from './repositories/reports';
import { SettingsRepository } from './repositories/settings';
import type { Database } from './sqlite';

export interface HistoryStore {
  db: Database;
  connections: ConnectionsRepository;
  operations: OperationsRepository;
  logs: LogsRepository;
  backups: BackupsRepository;
  reports: ReportsRepository;
  settings: SettingsRepository;
  close(): void;
}

export function createHistoryStore(db: Database): HistoryStore {
  return {
    db,
    connections: new ConnectionsRepository(db),
    operations: new OperationsRepository(db),
    logs: new LogsRepository(db),
    backups: new BackupsRepository(db),
    reports: new ReportsRepository(db),
    settings: new SettingsRepository(db),
    close: () => db.close(),
  };
}
