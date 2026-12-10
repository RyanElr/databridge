import { describe, expect, it } from 'vitest';
import {
  checkCollectionName,
  checkDbName,
  collectionListSchema,
  destinationDbNameSchema,
  sourceDbNameSchema,
} from '@/server/validation/names';
import { migrationPlanSchema } from '@/server/validation/migration';
import { connectionDraftSchema } from '@/server/validation/connection';

describe('noms de base', () => {
  it('accepte des noms valides', () => {
    for (const n of ['app', 'app_prod', 'App-2026', 'données', 'a'.repeat(63)]) {
      expect(checkDbName(n, 'destination').ok, n).toBe(true);
    }
  });

  it('refuse les caractères interdits en destination (* $ / \\ . espace ")', () => {
    for (const c of ['*', '$', '/', '\\', '.', ' ', '"', '\0', '<', '>', ':', '|', '?']) {
      expect(checkDbName(`ab${c}cd`, 'destination').ok, JSON.stringify(c)).toBe(false);
    }
  });

  it('refuse en source / \\ . espace " $ mais tolère * (nom existant)', () => {
    for (const c of ['/', '\\', '.', ' ', '"', '$']) {
      expect(checkDbName(`ab${c}cd`, 'source').ok, c).toBe(false);
    }
    expect(checkDbName('ab*cd', 'source').ok).toBe(true);
  });

  it('refuse vide, trop long (≥ 64 octets, y compris multioctet) et bases système', () => {
    expect(checkDbName('', 'source').ok).toBe(false);
    expect(checkDbName('a'.repeat(64), 'source').ok).toBe(false);
    expect(checkDbName('é'.repeat(32), 'source').ok).toBe(false); // 64 octets
    expect(checkDbName('é'.repeat(31), 'source').ok).toBe(true); // 62 octets
    for (const n of ['admin', 'local', 'config', 'ADMIN']) {
      expect(checkDbName(n, 'destination').ok, n).toBe(false);
    }
  });

  it('schémas Zod', () => {
    expect(destinationDbNameSchema.safeParse('ok_name').success).toBe(true);
    const r = destinationDbNameSchema.safeParse('bad.name');
    expect(r.success).toBe(false);
    expect(sourceDbNameSchema.safeParse(42).success).toBe(false);
  });
});

describe('noms de collection', () => {
  it('accepte des noms valides, y compris avec des points', () => {
    for (const n of ['users', 'a.b.c', 'Événements', 'x-y_z']) {
      expect(checkCollectionName(n, 'app').ok, n).toBe(true);
    }
  });

  it('refuse $, nul, system., point initial/final, vide, espace de noms trop long', () => {
    for (const n of ['', 'a$b', 'a\0b', 'system.views', '.a', 'a.']) {
      expect(checkCollectionName(n, 'app').ok, JSON.stringify(n)).toBe(false);
    }
    expect(checkCollectionName('c'.repeat(252), 'app').ok).toBe(false);
    expect(checkCollectionName('c'.repeat(251), 'app').ok).toBe(true);
  });

  it('liste sans doublon et non vide', () => {
    expect(collectionListSchema.safeParse(['a', 'b']).success).toBe(true);
    expect(collectionListSchema.safeParse([]).success).toBe(false);
    expect(collectionListSchema.safeParse(['a', 'a']).success).toBe(false);
  });
});

describe('schémas composés', () => {
  const id1 = 'conn-aaaaaaaa';
  const id2 = 'conn-bbbbbbbb';

  it('plan de migration : refuse source = destination', () => {
    const same = migrationPlanSchema.safeParse({
      source: { connectionId: id1, db: 'app' },
      destination: { connectionId: id1, db: 'app' },
    });
    expect(same.success).toBe(false);
    const okPlan = migrationPlanSchema.safeParse({
      source: { connectionId: id1, db: 'app', collections: ['users'] },
      destination: { connectionId: id2, db: 'app_copy' },
    });
    expect(okPlan.success).toBe(true);
    if (okPlan.success) expect(okPlan.data.verify).toBe('quick');
  });

  it('plan de migration : refuse un nom de destination invalide et les champs inconnus', () => {
    expect(
      migrationPlanSchema.safeParse({
        source: { connectionId: id1, db: 'app' },
        destination: { connectionId: id2, db: 'app copy' },
      }).success,
    ).toBe(false);
    expect(
      migrationPlanSchema.safeParse({
        source: { connectionId: id1, db: 'app' },
        destination: { connectionId: id2, db: 'app2' },
        drop: true,
      }).success,
    ).toBe(false);
  });

  it('connexion : refuse les options sensibles ou affaiblissant TLS', () => {
    const base = {
      mode: 'fields',
      name: 'Prod',
      scheme: 'mongodb',
      hosts: ['db.example.com:27017'],
      tls: { enabled: true },
    };
    expect(connectionDraftSchema.safeParse(base).success).toBe(true);
    expect(connectionDraftSchema.safeParse({ ...base, options: { tlsAllowInvalidCertificates: 'true' } }).success).toBe(false);
    expect(connectionDraftSchema.safeParse({ ...base, options: { password: 'x' } }).success).toBe(false);
    expect(connectionDraftSchema.safeParse({ ...base, tls: { enabled: true, allowInvalid: true } }).success).toBe(false);
    expect(connectionDraftSchema.safeParse({ ...base, scheme: 'mongodb+srv', hosts: ['c.example.net:27017'] }).success).toBe(false);
  });
});
