import { afterEach, describe, expect, it } from 'vitest';
import {
  clearRegisteredSecrets,
  MASK,
  redact,
  redactError,
  redactErrorMessage,
  registerSecret,
  secretVariants,
  uriContainsPassword,
} from '@/server/security/redact';

const PWD = `p@ss:w/rd%#?&"'\\ é`;
const ENC = encodeURIComponent(PWD);

afterEach(() => clearRegisteredSecrets());

/** Aucun fragment significatif du mot de passe ne doit subsister. */
function expectNoLeak(out: string) {
  expect(out).not.toContain(PWD);
  expect(out).not.toContain(ENC);
  expect(out).not.toContain('w/rd');
  expect(out).not.toContain('p@ss');
  expect(out).not.toContain('p%40ss');
  expect(out).not.toContain('%C3%A9');
}

describe('redact : URI mongodb:// et mongodb+srv://', () => {
  it('masque un mot de passe simple et garde le reste lisible', () => {
    const out = redact('mongodb://admin:secret123@db.example.com:27017/app?authSource=admin');
    expect(out).toBe(`mongodb://admin:${MASK}@db.example.com:27017/app?authSource=admin`);
  });

  it('masque en mongodb+srv:// (insensible à la casse du schéma)', () => {
    const out = redact('MONGODB+SRV://user:hunter2@cluster0.example.net/?retryWrites=true');
    expect(out).toBe(`MONGODB+SRV://user:${MASK}@cluster0.example.net/?retryWrites=true`);
  });

  it('masque le mot de passe de test encodé (encodeURIComponent)', () => {
    const uri = `mongodb://admin:${ENC}@db.example.com:27017/app`;
    const out = redact(uri);
    expectNoLeak(out);
    expect(out).toBe(`mongodb://admin:${MASK}@db.example.com:27017/app`);
  });

  it('masque le mot de passe de test NON encodé (@ : / ? # % & " \' \\ espace é)', () => {
    const uri = `mongodb://admin:${PWD}@db.example.com:27017/app`;
    const out = redact(uri);
    expectNoLeak(out);
    expect(out).toBe(`mongodb://admin:${MASK}@db.example.com:27017/app`);
  });

  it('masque dans un texte JSON (guillemets et antislash échappés)', () => {
    const text = JSON.stringify({ uri: `mongodb+srv://admin:${PWD}@c.example.net/db`, ok: true });
    const out = redact(text);
    expectNoLeak(out);
    expect(out).not.toContain(JSON.stringify(PWD).slice(1, -1));
    expect(out).toContain('@c.example.net/db');
  });

  it('masque dans une ligne de journal et sur plusieurs lignes', () => {
    const text = [
      `2026-12-10T10:00:00 error connecting to mongodb://u:${ENC}@h1:27017,h2:27017/?replicaSet=rs0`,
      'ligne suivante intacte',
      `uri: "mongodb://u:${PWD}@h3:27017"`,
    ].join('\n');
    const out = redact(text);
    expectNoLeak(out);
    expect(out).toContain('ligne suivante intacte');
    expect(out).toContain('@h1:27017,h2:27017/?replicaSet=rs0');
  });

  it('masque un mot de passe vide ou composé de chiffres', () => {
    expect(redact('mongodb://u:12345@host:27017')).toBe(`mongodb://u:${MASK}@host:27017`);
    expect(redact('mongodb://u:@host')).toBe(`mongodb://u:${MASK}@host`);
  });

  it('ne touche pas une URI sans mot de passe', () => {
    for (const s of [
      'mongodb://host:27017/db',
      'mongodb://user@host:27017/db',
      'mongodb://h1:27017,h2:27018/?appName=a@b',
      'mongodb+srv://cluster0.example.net/',
    ]) {
      expect(redact(s)).toBe(s);
    }
  });

  it('masque une URI entièrement percent-encodée', () => {
    const encoded = encodeURIComponent(`mongodb://admin:${PWD}@h.example.com/db`);
    const out = redact(`next=${encoded}`);
    expect(out).not.toContain(encodeURIComponent(PWD));
    expect(out).toContain('%40h.example.com');
  });
});

describe('redact : secrets enregistrés dynamiquement', () => {
  it('masque la valeur brute et ses formes encodées hors URI', () => {
    const unregister = registerSecret(PWD);
    const text = [
      `brut: ${PWD}`,
      `encodé: ${ENC}`,
      `strict: ${ENC.replace(/'/g, '%27')}`,
      `minuscules: ${ENC.toLowerCase()}`,
      `json: ${JSON.stringify(PWD)}`,
    ].join('\n');
    const out = redact(text);
    expectNoLeak(out);
    expect(out).not.toContain(ENC.toLowerCase());
    expect(out).not.toContain(JSON.stringify(PWD).slice(1, -1));
    unregister();
    expect(redact(`brut: ${PWD}`)).toContain(PWD);
  });

  it('compte les enregistrements multiples', () => {
    const a = registerSecret('tOpS3cr3t');
    const b = registerSecret('tOpS3cr3t');
    a();
    expect(redact('x tOpS3cr3t y')).toBe(`x ${MASK} y`);
    b();
    expect(redact('x tOpS3cr3t y')).toBe('x tOpS3cr3t y');
  });

  it('génère les variantes attendues', () => {
    const v = secretVariants(PWD);
    expect(v).toContain(PWD);
    expect(v).toContain(ENC);
    expect(v).toContain(ENC.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  });
});

describe('redact : paires clé/valeur', () => {
  it('masque password=, "password": et --password', () => {
    const out = redact('password=abc123 {"password":"x\\"y"} --password=zzz pwd: qwerty');
    expect(out).not.toMatch(/abc123|x\\"y|zzz|qwerty/);
  });

  it('redactError ne renvoie pas la pile', () => {
    const err = new Error('auth failed for mongodb://a:b0nj0ur@h');
    const out = redactError(err);
    expect(out).not.toContain('b0nj0ur');
    expect(out).not.toContain('    at ');
  });

  it('redactErrorMessage : message seul, sans nom de classe ni secret', () => {
    const err = new Error('Pre-flight checks failed: mongodb://a:b0nj0ur@h is not empty.');
    err.name = 'MigrationError';
    const out = redactErrorMessage(err);
    expect(out.startsWith('Pre-flight checks failed:')).toBe(true);
    expect(out).not.toMatch(/MigrationError|b0nj0ur/);
    expect(redactErrorMessage('plain')).toBe('plain');
  });
});

describe('uriContainsPassword', () => {
  it('détecte les mots de passe, encodés ou non', () => {
    expect(uriContainsPassword(`mongodb://admin:${PWD}@h:27017`)).toBe(true);
    expect(uriContainsPassword(`mongodb://admin:${ENC}@h:27017`)).toBe(true);
    expect(uriContainsPassword('mongodb+srv://u:p@c.example.net')).toBe(true);
    expect(uriContainsPassword('mongodb://u:@h')).toBe(true);
    expect(uriContainsPassword('mongodb://u:27017@h')).toBe(true);
    expect(uriContainsPassword(encodeURIComponent('mongodb://u:p@h'))).toBe(true);
  });

  it('accepte les URI sans mot de passe', () => {
    expect(uriContainsPassword('mongodb://h:27017/db')).toBe(false);
    expect(uriContainsPassword('mongodb://u@h:27017/db')).toBe(false);
    expect(uriContainsPassword('mongodb://h1:27017,h2:27018/?appName=a@b')).toBe(false);
    expect(uriContainsPassword('mongodb+srv://c.example.net/?authSource=admin')).toBe(false);
  });
});
