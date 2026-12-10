import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseByteAmount, stripTimestamp, type ParsedToolLine } from '@/server/process/parsers/common';
import { parseMongodumpLine } from '@/server/process/parsers/mongodump';
import { parseMongorestoreLine } from '@/server/process/parsers/mongorestore';
import { clearRegisteredSecrets, redact, registerSecret } from '@/server/security/redact';

/** Sorties stderr réelles capturées avec mongodump / mongorestore 100.16.1 et mongod 8.3. */
const FIXTURES = path.join(process.cwd(), 'tests', 'fixtures', 'stderr');
const PWD = `p@ss:w/rd%#?&"'\\ é`;

function lines(name: string): string[] {
  return fs
    .readFileSync(path.join(FIXTURES, name), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.length > 0);
}

function parseAll(name: string, parse: (l: string) => { parsed: ParsedToolLine }): ParsedToolLine[] {
  return lines(name).map((l) => parse(redact(l)).parsed);
}

afterEach(() => clearRegisteredSecrets());

describe('utilitaires', () => {
  it('retire l’horodatage de l’outil', () => {
    expect(stripTimestamp('2026-12-10T11:27:37.101+0100\tdone dumping `a.b` (3 documents)')).toBe(
      'done dumping `a.b` (3 documents)',
    );
    expect(stripTimestamp('sans horodatage')).toBe('sans horodatage');
  });

  it('convertit les quantités en puissances de 1024', () => {
    expect(parseByteAmount('272MB')).toBe(272 * 1024 * 1024);
    expect(parseByteAmount('1.5GB')).toBe(Math.round(1.5 * 1024 ** 3));
    expect(parseByteAmount('512B')).toBe(512);
    expect(parseByteAmount('12.0 KB')).toBe(12 * 1024);
    expect(parseByteAmount('abc')).toBeNull();
  });
});

describe('parseur mongodump (fixtures réelles)', () => {
  it('petite base : début et fin par collection, noms hostiles compris', () => {
    const parsed = parseAll('mongodump-100.16.1-small.txt', parseMongodumpLine);
    expect(parsed.filter((p) => p.kind === 'collectionStart').map((p) => (p as { ns: string }).ns)).toEqual([
      'dbx_test_src.small',
      'dbx_test_src.big',
      'dbx_test_src.-dash',
      'dbx_test_src.we ird*"c\\b',
    ]);
    const done = parsed.filter((p): p is Extract<ParsedToolLine, { kind: 'collectionDone' }> => p.kind === 'collectionDone');
    expect(done).toEqual([
      { kind: 'collectionDone', ns: 'dbx_test_src.small', docs: 3 },
      { kind: 'collectionDone', ns: 'dbx_test_src.-dash', docs: 1 },
      { kind: 'collectionDone', ns: 'dbx_test_src.we ird*"c\\b', docs: 1 },
      { kind: 'collectionDone', ns: 'dbx_test_src.big', docs: 200000 },
    ]);
    expect(parsed.some((p) => p.kind === 'log')).toBe(false);
  });

  it('grosse collection : barre de progression réelle', () => {
    const parsed = parseAll('mongodump-100.16.1-progress.txt', parseMongodumpLine);
    const progress = parsed.filter((p) => p.kind === 'docsProgress');
    expect(progress).toEqual([
      { kind: 'docsProgress', ns: 'dbx_test_src.huge', docsDone: 1236447, docsTotal: 1500000, percent: 82.4 },
      { kind: 'docsProgress', ns: 'dbx_test_src.huge', docsDone: 1500000, docsTotal: 1500000, percent: 100 },
    ]);
    expect(parsed.at(-1)).toEqual({ kind: 'collectionDone', ns: 'dbx_test_src.huge', docs: 1500000 });
  });

  it('annulation : signal puis erreur', () => {
    const parsed = parseAll('mongodump-100.16.1-cancel.txt', parseMongodumpLine);
    expect(parsed.map((p) => p.kind)).toEqual(['collectionStart', 'signal', 'error']);
    expect(parsed[1]).toEqual({ kind: 'signal', signal: 'interrupt' });
    expect((parsed[2] as { message: string }).message).toContain('received termination signal');
  });

  it('échec d’authentification : l’outil écrit l’URI complète, redact() masque le mot de passe', () => {
    const raw = lines('mongodump-100.16.1-authfail.txt');
    expect(raw.join('\n')).toContain(encodeURIComponent(PWD)); // l'outil le divulgue bien
    const unregister = registerSecret(PWD);
    const res = raw.map((l) => parseMongodumpLine(redact(l)));
    unregister();
    const err = res.find((r) => r.parsed.kind === 'error');
    expect(err?.level).toBe('error');
    expect(err?.message).toContain('Authentication failed');
    for (const r of res) {
      expect(r.message).not.toContain(encodeURIComponent(PWD));
      expect(r.message).not.toContain('p%40ss');
    }
  });

  it('même sans secret enregistré, le motif d’URI masque le mot de passe', () => {
    const res = lines('mongodump-100.16.1-authfail.txt').map((l) => parseMongodumpLine(redact(l)));
    for (const r of res) expect(r.message).not.toContain('p%40ss');
  });

  it('ligne non reconnue : journal seulement', () => {
    const r = parseMongodumpLine('2026-12-10T11:27:37.101+0100\tquelque chose de nouveau 12/40 (30%)');
    expect(r.parsed).toEqual({ kind: 'log' });
    expect(r.level).toBe('info');
  });
});

describe('parseur mongorestore (fixtures réelles)', () => {
  it('petite base : métadonnées, début, fin, index, bilan', () => {
    const parsed = parseAll('mongorestore-100.16.1-small.txt', parseMongorestoreLine);
    expect(parsed.filter((p) => p.kind === 'collectionSeen').length).toBe(4);
    expect(parsed.filter((p) => p.kind === 'collectionStart').length).toBe(4);
    expect(parsed).toContainEqual({ kind: 'collectionDone', ns: 'dbx_test_dst1.we ird*"c\\b', docs: 1, failures: 0 });
    expect(parsed).toContainEqual({ kind: 'collectionDone', ns: 'dbx_test_dst1.big', docs: 200000, failures: 0 });
    expect(parsed).toContainEqual({ kind: 'indexes', ns: 'dbx_test_dst1.-dash', hasIndexes: false });
    expect(parsed.at(-1)).toEqual({ kind: 'summary', restored: 200005, failed: 0 });
    // « preparing collections to restore from » n'a pas d'effet sur la progression.
    expect(parsed[0]).toEqual({ kind: 'log' });
  });

  it('grosse collection : progression en octets sans total (format réel depuis une archive)', () => {
    const parsed = parseAll('mongorestore-100.16.1-progress.txt', parseMongorestoreLine);
    const bytes = parsed.filter((p) => p.kind === 'bytesProgress');
    expect(bytes).toEqual([
      { kind: 'bytesProgress', ns: 'dbx_test_dsth.huge', bytesDone: 133 * 1024 ** 2, bytesTotal: null },
      { kind: 'bytesProgress', ns: 'dbx_test_dsth.huge', bytesDone: 269 * 1024 ** 2, bytesTotal: null },
      { kind: 'bytesProgress', ns: 'dbx_test_dsth.huge', bytesDone: 272 * 1024 ** 2, bytesTotal: null },
    ]);
    expect(parsed).toContainEqual({ kind: 'indexes', ns: 'dbx_test_dsth.huge', hasIndexes: true });
    // La ligne de détail de l'index (« index: &idx.IndexDocument{…} ») reste un simple journal.
    expect(parsed.filter((p) => p.kind === 'log').length).toBe(2);
  });

  it('forme avec barre et total (restauration depuis un dossier) reconnue par prudence', () => {
    const r = parseMongorestoreLine('[##########..............]  db.c  1.2MB/4.5MB  (26.7%)');
    expect(r.parsed).toEqual({
      kind: 'bytesProgress',
      ns: 'db.c',
      bytesDone: Math.round(1.2 * 1024 ** 2),
      bytesTotal: Math.round(4.5 * 1024 ** 2),
    });
  });

  it('annulation : signal, lecture interrompue, erreur, bilan partiel', () => {
    const parsed = parseAll('mongorestore-100.16.1-cancel.txt', parseMongorestoreLine);
    expect(parsed).toContainEqual({ kind: 'signal', signal: 'interrupt' });
    expect(parsed).toContainEqual({ kind: 'terminated', ns: 'dbx_test_dstc.huge' });
    expect(parsed).toContainEqual({ kind: 'summary', restored: 485017, failed: 0 });
    expect(parsed.some((p) => p.kind === 'error')).toBe(true);
  });

  it('collection existante et doublons : avertissement, échecs comptés, erreur', () => {
    const res = lines('mongorestore-100.16.1-duplicate.txt').map((l) => parseMongorestoreLine(redact(l)));
    const kinds = res.map((r) => r.parsed);
    expect(kinds).toContainEqual({ kind: 'existingCollection', ns: 'dbx_test_dst1.small' });
    expect(kinds).toContainEqual({ kind: 'collectionDone', ns: 'dbx_test_dst1.small', docs: 0, failures: 3 });
    expect(kinds).toContainEqual({ kind: 'summary', restored: 0, failed: 3 });
    expect(res.find((r) => r.parsed.kind === 'existingCollection')?.level).toBe('warn');
    expect(res.find((r) => r.parsed.kind === 'error')?.message).toContain('E11000');
  });

  it('lignes non reconnues ou ambiguës : journal sans effet', () => {
    for (const l of ['Failed: a.b  5MB', 'texte libre  12MB', 'db.coll 12MB', 'db.coll  12 pommes']) {
      expect(parseMongorestoreLine(l).parsed.kind === 'bytesProgress', l).toBe(false);
    }
  });
});
