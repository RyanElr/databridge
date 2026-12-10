/**
 * Garde-fous des tests : aucune URI hors bouclage, aucune base hors `dbx_test_<aléatoire>`.
 * Ces contrôles sont volontairement indépendants du code applicatif.
 */

const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/i;
export const TEST_DB_RE = /^dbx_test_[a-z0-9]{10,}$/;

/** Hôtes `hôte:port` d'une URI mongodb:// (identifiants ignorés). Refuse mongodb+srv. */
function hostsOf(uri: string): string[] {
  const m = /^mongodb:\/\/(.*)$/i.exec(uri.trim());
  if (!m) throw new Error('Garde-fou de test : seules les URI mongodb:// de bouclage sont autorisées.');
  const rest = m[1] as string;
  const end = rest.search(/[/?]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const at = authority.lastIndexOf('@');
  return (at === -1 ? authority : authority.slice(at + 1)).split(',');
}

export function isLoopbackHostPort(hostPort: string): boolean {
  const v6 = /^\[([^\]]+)\](?::\d+)?$/.exec(hostPort);
  const host = v6 ? `[${v6[1]}]` : hostPort.replace(/:\d+$/, '');
  return LOOPBACK_HOST.test(host);
}

export function assertLoopbackUri(uri: string): void {
  const hosts = hostsOf(uri);
  if (hosts.length === 0 || !hosts.every(isLoopbackHostPort)) {
    throw new Error('Garde-fou de test : URI hors bouclage refusée.');
  }
}

export function assertLoopbackHosts(hosts: readonly string[]): void {
  if (hosts.length === 0 || !hosts.every(isLoopbackHostPort)) {
    throw new Error('Garde-fou de test : hôte hors bouclage refusé.');
  }
}

export function assertTestDbName(name: string): void {
  if (!TEST_DB_RE.test(name)) throw new Error(`Garde-fou de test : base « ${name} » refusée (attendu dbx_test_<aléatoire>).`);
}
