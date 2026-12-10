import type { MongoClient } from 'mongodb';
import type { CheckResult, ServerInfo, ServerTopology, ServerVersion } from '../../types';
import { isAtlasHost } from './uri';

/**
 * Versions et informations serveur (lecture seule : `hello`, `buildInfo`,
 * `getParameter featureCompatibilityVersion`, `serverStatus` réduit).
 */

export function parseServerVersion(raw: string): ServerVersion {
  const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(raw.trim());
  return {
    raw,
    major: m ? Number(m[1]) : 0,
    minor: m?.[2] ? Number(m[2]) : 0,
    patch: m?.[3] ? Number(m[3]) : 0,
  };
}

/** -1, 0 ou 1 selon l'ordre de (majeure, mineure, correctif). */
export function compareVersions(a: ServerVersion, b: ServerVersion): number {
  for (const k of ['major', 'minor', 'patch'] as const) {
    if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  }
  return 0;
}

interface HelloLike {
  setName?: string;
  msg?: string;
  maxWireVersion?: number;
}

export function topologyFromHello(hello: HelloLike): ServerTopology {
  if (hello.msg === 'isdbgrid') return 'sharded';
  if (hello.setName) return 'replicaSet';
  if (hello && typeof hello === 'object') return 'standalone';
  return 'unknown';
}

async function optional<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch {
    return null;
  }
}

/** Version, topologie, FCV (si lisible), moteur de stockage (si lisible). */
export async function getServerInfo(client: MongoClient, hosts: readonly string[]): Promise<ServerInfo> {
  const admin = client.db('admin');
  const [hello, build] = await Promise.all([
    admin.command({ hello: 1 }, { readPreference: 'primaryPreferred' }) as Promise<HelloLike>,
    admin.command({ buildInfo: 1 }) as Promise<{ version?: string }>,
  ]);
  const [fcvReply, status] = await Promise.all([
    optional(
      admin.command({ getParameter: 1, featureCompatibilityVersion: 1 }) as Promise<{
        featureCompatibilityVersion?: { version?: string };
      }>,
    ),
    optional(
      admin.command({
        serverStatus: 1,
        repl: 0,
        metrics: 0,
        locks: 0,
        opcounters: 0,
        opcountersRepl: 0,
        network: 0,
        connections: 0,
        wiredTiger: 0,
        tcmalloc: 0,
        asserts: 0,
        extra_info: 0,
      }) as Promise<{ storageEngine?: { name?: string } }>,
    ),
  ]);
  return {
    version: parseServerVersion(typeof build.version === 'string' ? build.version : '0.0.0'),
    topology: topologyFromHello(hello),
    fcv: fcvReply?.featureCompatibilityVersion?.version ?? null,
    storageEngine: status?.storageEngine?.name ?? null,
    maxWireVersion: typeof hello.maxWireVersion === 'number' ? hello.maxWireVersion : null,
    atlas: isAtlasHost(hosts),
  };
}

/**
 * Compatibilité de versions pour un transfert (cf. ARCHITECTURE F) :
 * - majeure destination < majeure source : bloquant ;
 * - écart de plus d'une majeure : avertissement ;
 * - collections time series avec une destination < 5.0 : bloquant.
 */
export function checkVersionCompatibility(
  source: ServerVersion,
  destination: ServerVersion,
  opts: { hasTimeseries?: boolean } = {},
): CheckResult[] {
  const checks: CheckResult[] = [];
  if (destination.major < source.major) {
    checks.push({
      id: 'version.major',
      label: 'Version du serveur de destination',
      status: 'fail',
      detail: `La destination (${destination.raw}) a une version majeure inférieure à celle de la source (${source.raw}).`,
    });
  } else if (destination.major - source.major > 1) {
    checks.push({
      id: 'version.major',
      label: 'Version du serveur de destination',
      status: 'warn',
      detail: `Plus d’une version majeure d’écart (${source.raw} → ${destination.raw}).`,
    });
  } else {
    checks.push({
      id: 'version.major',
      label: 'Version du serveur de destination',
      status: 'pass',
      detail: `${source.raw} → ${destination.raw}.`,
    });
  }
  if (opts.hasTimeseries) {
    const ok = destination.major >= 5;
    checks.push({
      id: 'version.timeseries',
      label: 'Collections de séries temporelles',
      status: ok ? 'pass' : 'fail',
      detail: ok
        ? 'La destination prend en charge les collections de séries temporelles.'
        : `Les collections de séries temporelles exigent MongoDB 5.0 ou ultérieur (destination : ${destination.raw}).`,
    });
  }
  return checks;
}
