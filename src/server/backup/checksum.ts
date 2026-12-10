import crypto from 'node:crypto';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';

/**
 * SHA-256 d'un fichier, calculé en flux (jamais chargé en mémoire).
 * Renvoie l'empreinte en hexadécimal minuscule (64 caractères).
 * `signal` interrompt la lecture (rejet `AbortError`).
 */
export async function sha256File(path: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(path, { highWaterMark: 1024 * 1024 });
  await pipeline(stream, hash, signal ? { signal } : {});
  return hash.digest('hex');
}

/** Comparaison à temps constant de deux empreintes hexadécimales. */
export function sameSha256(a: string, b: string): boolean {
  const ba = Buffer.from(a.toLowerCase(), 'utf8');
  const bb = Buffer.from(b.toLowerCase(), 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
