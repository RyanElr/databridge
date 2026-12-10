import { describe, expect, it } from 'vitest';
import { evaluatePrivileges, REQUIRED_ACTIONS, type Privilege } from '@/server/engines/mongodb/privileges';

const p = (db: string, collection: string, actions: string[]): Privilege => ({ resource: { db, collection }, actions });

describe('evaluatePrivileges', () => {
  it('droits sur toute la base : pass', () => {
    const r = evaluatePrivileges([p('shop', '', [...REQUIRED_ACTIONS.read])], 'shop', 'read');
    expect(r.status).toBe('pass');
    expect(r.missing).toEqual([]);
  });

  it('droits sur toutes les bases (db vide) et anyResource', () => {
    expect(evaluatePrivileges([p('', '', [...REQUIRED_ACTIONS.write])], 'shop', 'write').status).toBe('pass');
    expect(evaluatePrivileges([{ resource: { anyResource: true }, actions: ['anyAction'] }], 'shop', 'write').status).toBe('pass');
  });

  it('droits manquants : fail avec la liste', () => {
    const r = evaluatePrivileges([p('shop', '', ['insert', 'createCollection', 'createIndex'])], 'shop', 'write');
    expect(r.status).toBe('fail');
    expect(r.missing).toEqual(['bypassDocumentValidation']);
    expect(r.detail).toMatch(/bypassDocumentValidation/);
  });

  it('autre base : fail', () => {
    expect(evaluatePrivileges([p('other', '', [...REQUIRED_ACTIONS.read])], 'shop', 'read').status).toBe('fail');
  });

  it('droits limités à certaines collections : warn', () => {
    const r = evaluatePrivileges([p('shop', 'orders', [...REQUIRED_ACTIONS.read])], 'shop', 'read');
    expect(r.status).toBe('warn');
    expect(r.readable).toBe(true);
  });

  it('privilège cluster ignoré pour une base', () => {
    expect(evaluatePrivileges([{ resource: { cluster: true }, actions: ['find'] }], 'shop', 'read').status).toBe('fail');
  });
});
