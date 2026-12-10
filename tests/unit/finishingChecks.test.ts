import { describe, expect, it } from 'vitest';
import { restorePreflightFailureMessage, restoreVerificationFailureMessage } from '@/server/backup/restoreService';
import { runPreflightChecks, type MigrationSide, type MigrationSides, type PreflightDeps } from '@/server/migration/preflight';
import type { ToolsStatus } from '@/server/process/toolLocator';
import { failedChecksMessage } from '@/server/reports/checkMessages';
import type { CheckResult, ConnectionProfile, MigrationPlan } from '@/server/types';

/**
 * Raccords de finition : contrôles de transport du contrôle à blanc de migration, messages
 * d'échec de la restauration construits depuis le DÉTAIL des contrôles.
 */

function profile(over: Partial<ConnectionProfile> = {}): ConnectionProfile {
  return {
    id: 'conn-aaaaaaaa',
    name: 'A',
    engine: 'mongodb',
    mode: 'fields',
    scheme: 'mongodb',
    hosts: ['127.0.0.1:27017'],
    tls: { enabled: false },
    options: {},
    secretStorage: 'none',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

/** Côtés injoignables : seuls les contrôles sans lecture serveur s'exécutent (aucun MongoDB). */
function unreachableSides(src: ConnectionProfile, dst: ConnectionProfile): MigrationSides {
  const side = (role: 'source' | 'destination', p: ConnectionProfile): MigrationSide => ({
    role,
    profile: p,
    secret: null,
    session: null,
    info: null,
    identity: null,
    error: 'The server refused the connection.',
    errorCode: 'CONNECTION_REFUSED',
  });
  return { source: side('source', src), destination: side('destination', dst), close: async () => {} };
}

const deps: PreflightDeps = {
  loadProfile: () => {
    throw new Error('not used');
  },
  loadSecret: async () => null,
  openSession: async () => {
    throw new Error('not used');
  },
  locateTools: async () => ({ ok: false, mongodump: null, mongorestore: null, problems: [] }) as unknown as ToolsStatus,
  backupDir: () => '/nonexistent-dir-for-test',
  freeDiskBytes: async () => null,
  now: () => new Date('2026-12-10T00:00:00Z'),
};

const plan: MigrationPlan = {
  source: { connectionId: 'conn-aaaaaaaa', db: 'dbx_test_src' },
  destination: { connectionId: 'conn-bbbbbbbb', db: 'dbx_test_dst' },
  verify: 'deep',
  tuning: {},
};

describe('migration : contrôles de transport au contrôle à blanc', () => {
  it('TLS désactivé vers un hôte distant : warn source / destination, placé après les connexions', async () => {
    const src = profile({ hosts: ['db1.example.com:27017'] });
    const dst = profile({ id: 'conn-bbbbbbbb', hosts: ['10.0.0.5:27017', 'localhost:27018'] });
    const { report } = await runPreflightChecks(plan, unreachableSides(src, dst), deps);
    const s = report.checks.find((c) => c.id === 'source.transport');
    const d = report.checks.find((c) => c.id === 'destination.transport');
    expect(s).toMatchObject({ status: 'warn', label: 'Chiffrement de la connexion source' });
    expect(s?.detail).toMatch(/^TLS est désactivé pour la connexion source vers /);
    expect(s?.detail).toContain('db1.example.com:27017');
    expect(d).toMatchObject({ status: 'warn', label: 'Chiffrement de la connexion de destination' });
    const ids = report.checks.map((c) => c.id);
    expect(ids.indexOf('source.transport')).toBeGreaterThan(ids.indexOf('destination.connection'));
    expect(ids.indexOf('destination.transport')).toBe(ids.indexOf('source.transport') + 1);
  });

  it('hôtes de bouclage ou TLS activé : aucun contrôle de transport', async () => {
    const src = profile({ hosts: ['127.0.0.1:27017'] });
    const dst = profile({ id: 'conn-bbbbbbbb', hosts: ['db2.example.com:27017'], tls: { enabled: true } });
    const { report } = await runPreflightChecks(plan, unreachableSides(src, dst), deps);
    expect(report.checks.some((c) => c.id.endsWith('.transport'))).toBe(false);
  });
});

const fail = (id: string, label: string, detail: string): CheckResult => ({ id, label, status: 'fail', detail });

describe('restauration : messages d’échec construits depuis le détail', () => {
  it('VERIFICATION_FAILED : jamais le libellé affirmatif (lecture à l’envers)', () => {
    const msg = restoreVerificationFailureMessage([
      fail('archive.unchanged', 'Archive inchangée pendant la restauration', 'Le fichier d’archive a changé pendant la restauration.'),
      fail('presence:orders', 'Présence de la collection « orders »', 'La collection « orders » est absente de la base de destination « dst ».'),
      fail('count:users', 'Nombre de documents de « users »', 'Nombre de documents de « users » différent : archive 10, destination 9'),
    ]);
    expect(msg).not.toContain('Archive inchangée pendant la restauration');
    expect(msg).not.toContain('Présence de la collection');
    expect(msg).toBe(
      'Restauration terminée mais vérification échouée : Le fichier d’archive a changé pendant la restauration. La collection « orders » est absente de la base de destination « dst ». Nombre de documents de « users » différent : archive 10, destination 9. La base restaurée a été conservée ; voir le rapport.',
    );
  });

  it('PREFLIGHT_FAILED : détail des contrôles en échec, borné, « Rien n’a été écrit. »', () => {
    const failing = Array.from({ length: 7 }, (_, i) => fail(`c${i}`, `Label ${i}`, `Problem ${i}`));
    const msg = restorePreflightFailureMessage(failing);
    expect(msg.startsWith('Échec des contrôles préalables juste avant la restauration : Problem 0. Problem 1.')).toBe(true);
    expect(msg).toContain('(2 autres contrôles échoués dans le rapport.)');
    expect(msg.endsWith('Rien n’a été écrit.')).toBe(true);
    expect(msg).not.toMatch(/Label \d/);
    expect(restorePreflightFailureMessage(failing.slice(0, 6))).toContain('(1 autre contrôle échoué dans le rapport.)');
    expect(restorePreflightFailureMessage([])).toBe('Échec des contrôles préalables juste avant la restauration ; rien n’a été écrit.');
  });

  it('failedChecksMessage : repli sur le libellé seulement si le détail est vide', () => {
    expect(failedChecksMessage([fail('x', 'Some check', '  ')], { prefix: 'Failed:', fallback: 'none' })).toBe('Failed: Some check.');
  });
});
