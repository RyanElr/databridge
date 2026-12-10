import { randomBytes } from 'node:crypto';
import type { MongoClient } from 'mongodb';
import { assertTestDbName } from './loopbackGuard';

/** Nom de base de test aléatoire : `dbx_test_<12 caractères hexadécimaux>`. */
export function randomTestDbName(): string {
  const name = `dbx_test_${randomBytes(6).toString('hex')}`;
  assertTestDbName(name);
  return name;
}

/** Suppression d'une base de test : réservée aux helpers, jamais faite par l'application. */
export async function dropTestDb(client: MongoClient, name: string): Promise<void> {
  assertTestDbName(name);
  await client.db(name).dropDatabase();
}
