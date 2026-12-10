import dns from 'node:dns';
import net from 'node:net';
import type { MongoClient } from 'mongodb';
import type { MongoScheme, ServerIdentity } from '../../types';

/**
 * Identité serveur et règle « même base physique » (cf. ARCHITECTURE F).
 *
 * Écart volontaire par rapport à la règle initiale « même setName et même electionId » :
 * avec le protocole de réplication v1 (MongoDB ≥ 4.0), `electionId` vaut `7fffffff` suivi du
 * numéro de mandat (term). Deux replica sets distincts, tous deux à leur premier mandat,
 * ont donc le même `electionId` : ce n'est pas une preuve d'identité. Il n'est plus utilisé.
 *
 * Même serveur (`same`) si :
 *  - `processId` égal (même processus mongod/mongos) ;
 *  - ou même `setName` et intersection non vide des hôtes résolus.
 * Serveurs prouvés différents (`different`) si :
 *  - les deux sont des replica sets de `setName` différents ;
 *  - ou les topologies diffèrent (replica set / autonome / mongos) ;
 *  - ou, hors mongos : `processId` connus et différents ET hôtes résolus disjoints
 *    (`hello` est toujours adressé au primaire quand il existe : un même replica set répond
 *    par le même processus).
 * Sinon : `unknown`. Si les noms de base sont égaux et que les serveurs ne sont pas prouvés
 * différents, la migration est refusée.
 */

export type IdentityComparison = 'same' | 'different' | 'unknown';

interface HelloReply {
  setName?: string;
  hosts?: string[];
  passives?: string[];
  arbiters?: string[];
  me?: string;
  primary?: string;
  msg?: string;
  topologyVersion?: { processId?: { toHexString?: () => string } | string };
  electionId?: { toHexString?: () => string } | string;
}

const DNS_TIMEOUT_MS = 3_000;
const DEFAULT_PORT = 27017;

function hex(v: { toHexString?: () => string } | string | undefined): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') return v.toLowerCase();
  if (typeof v.toHexString === 'function') return v.toHexString().toLowerCase();
  return null;
}

/** Sépare `hôte:port`, `[ipv6]:port`, `hôte`. */
export function splitHostPort(hostPort: string, defaultPort = DEFAULT_PORT): { host: string; port: number } {
  const s = hostPort.trim();
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
  if (v6) return { host: (v6[1] as string).toLowerCase(), port: v6[2] ? Number(v6[2]) : defaultPort };
  const colons = (s.match(/:/g) ?? []).length;
  if (colons === 1) {
    const [h, p] = s.split(':') as [string, string];
    return { host: h.toLowerCase(), port: Number(p) || defaultPort };
  }
  // IPv6 nue (sans crochets) ou hôte sans port.
  return { host: s.toLowerCase(), port: defaultPort };
}

/** Vrai si l'adresse IP est une adresse de bouclage. */
export function isLoopbackIp(ip: string): boolean {
  const a = ip.toLowerCase();
  return /^127(?:\.\d{1,3}){3}$/.test(a) || a === '::1' || /^::ffff:127(?:\.\d{1,3}){3}$/.test(a);
}

/** Forme normalisée `ip:port` (bouclage ramené à `127.0.0.1`, IPv6 entre crochets). */
export function normalizeAddress(ip: string, port: number): string {
  if (isLoopbackIp(ip)) return `127.0.0.1:${port}`;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return `${mapped[1]}:${port}`;
  return net.isIPv6(ip) ? `[${ip.toLowerCase()}]:${port}` : `${ip}:${port}`;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Délai dépassé pour la résolution DNS.')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

export type Lookup = (host: string) => Promise<string[]>;
export type ResolveSrv = (name: string) => Promise<{ name: string; port: number }[]>;

const defaultLookup: Lookup = async (host) =>
  (await withTimeout(dns.promises.lookup(host, { all: true, verbatim: true }), DNS_TIMEOUT_MS)).map((r) => r.address);

const defaultResolveSrv: ResolveSrv = async (name) => withTimeout(dns.promises.resolveSrv(name), DNS_TIMEOUT_MS);

/** Résout une liste `hôte:port` en adresses `ip:port` normalisées (les échecs DNS sont ignorés). */
export async function resolveHosts(hostPorts: readonly string[], lookup: Lookup = defaultLookup): Promise<string[]> {
  const out = new Set<string>();
  await Promise.all(
    hostPorts.map(async (hp) => {
      const { host, port } = splitHostPort(hp);
      if (net.isIP(host)) {
        out.add(normalizeAddress(host, port));
        return;
      }
      if (host === 'localhost') out.add(normalizeAddress('127.0.0.1', port));
      try {
        for (const ip of await lookup(host)) out.add(normalizeAddress(ip, port));
      } catch {
        /* hôte non résolu : ignoré, l'identité reste fondée sur le reste */
      }
    }),
  );
  return [...out].sort();
}

/** Hôtes d'amorçage d'un profil : SRV résolu pour mongodb+srv, sinon les hôtes saisis. */
export async function seedHostPorts(
  scheme: MongoScheme,
  hosts: readonly string[],
  resolveSrv: ResolveSrv = defaultResolveSrv,
): Promise<string[]> {
  if (scheme !== 'mongodb+srv') return [...hosts];
  const out: string[] = [];
  for (const h of hosts) {
    try {
      for (const r of await resolveSrv(`_mongodb._tcp.${h}`)) out.push(`${r.name}:${r.port}`);
    } catch {
      /* SRV non résolu : ignoré */
    }
  }
  return out;
}

export interface CaptureOptions {
  scheme: MongoScheme;
  /** Hôtes du profil (utilisés pour un serveur autonome ou un mongos, sans liste `hosts`). */
  seedHosts: readonly string[];
  lookup?: Lookup;
  resolveSrv?: ResolveSrv;
  now?: () => Date;
}

/** Construit l'identité à partir d'une réponse `hello` (fonction pure + résolution DNS). */
export async function identityFromHello(hello: HelloReply, opts: CaptureOptions): Promise<ServerIdentity> {
  const isMongos = hello.msg === 'isdbgrid';
  const memberHosts = [...(hello.hosts ?? []), ...(hello.passives ?? []), ...(hello.arbiters ?? [])];
  const hosts = [...new Set(memberHosts)].sort();
  const toResolve = new Set<string>(hosts);
  if (hello.me) toResolve.add(hello.me);
  if (hosts.length === 0) {
    for (const h of await seedHostPorts(opts.scheme, opts.seedHosts, opts.resolveSrv)) toResolve.add(h);
  }
  return {
    setName: hello.setName ?? null,
    hosts,
    me: hello.me ?? null,
    primary: hello.primary ?? null,
    processId: hex(hello.topologyVersion?.processId),
    electionId: hex(hello.electionId),
    isMongos,
    resolvedHosts: await resolveHosts([...toResolve], opts.lookup),
    capturedAt: (opts.now ?? (() => new Date()))().toISOString(),
  };
}

/** Capture l'identité via `hello` (lecture seule), adressé au primaire s'il existe. */
export async function captureIdentity(client: MongoClient, opts: CaptureOptions): Promise<ServerIdentity> {
  const hello = (await client.db('admin').command({ hello: 1 }, { readPreference: 'primaryPreferred' })) as HelloReply;
  return identityFromHello(hello, opts);
}

function topologyOf(i: ServerIdentity): 'mongos' | 'replicaSet' | 'standalone' {
  if (i.isMongos) return 'mongos';
  return i.setName ? 'replicaSet' : 'standalone';
}

/** Compare deux identités (cf. règles en tête de module). */
export function compareIdentities(a: ServerIdentity, b: ServerIdentity): IdentityComparison {
  if (a.processId && b.processId && a.processId === b.processId) return 'same';
  const shared = a.resolvedHosts.some((h) => b.resolvedHosts.includes(h));
  if (a.setName && b.setName && a.setName === b.setName && shared) return 'same';

  if (a.setName && b.setName && a.setName !== b.setName) return 'different';
  const ta = topologyOf(a);
  const tb = topologyOf(b);
  if (ta !== tb) return 'different';
  if (ta !== 'mongos' && a.processId && b.processId && a.processId !== b.processId && !shared) {
    // Hôtes inconnus des deux côtés : rien ne prouve qu'ils sont disjoints.
    if (a.resolvedHosts.length > 0 && b.resolvedHosts.length > 0) return 'different';
  }
  return 'unknown';
}

export interface SamePhysicalCheck {
  servers: IdentityComparison;
  /** Vrai si la combinaison source/destination doit être refusée. */
  blocked: boolean;
  reason: string;
}

/**
 * Règle « même base physique » : refus si les noms de base sont égaux et que l'on ne peut
 * pas PROUVER que les serveurs diffèrent. Même cluster avec un autre nom de base : autorisé.
 */
export function checkSamePhysicalDatabase(
  source: { identity: ServerIdentity; db: string },
  destination: { identity: ServerIdentity; db: string },
): SamePhysicalCheck {
  const servers = compareIdentities(source.identity, destination.identity);
  const sameName = source.db === destination.db;
  if (!sameName) {
    return {
      servers,
      blocked: false,
      reason:
        servers === 'same'
          ? 'Même serveur, noms de base différents : autorisé.'
          : 'Noms de base différents : autorisé.',
    };
  }
  if (servers === 'different') {
    return { servers, blocked: false, reason: 'Même nom de base sur deux serveurs distincts : autorisé.' };
  }
  return {
    servers,
    blocked: true,
    reason:
      servers === 'same'
        ? `La source et la destination sont la même base « ${destination.db} » sur le même serveur.`
        : `Même nom de base « ${destination.db} » et serveurs impossibles à distinguer avec certitude : refusé par sécurité.`,
  };
}
