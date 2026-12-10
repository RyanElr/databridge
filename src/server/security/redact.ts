/**
 * Masquage des secrets dans tout texte destiné aux journaux, à SQLite, aux réponses API
 * ou aux événements SSE.
 *
 * 1. Secrets enregistrés dynamiquement (`registerSecret`) : valeur brute et ses formes
 *    encodées (encodeURIComponent, encodage strict RFC 3986, hexadécimal minuscule,
 *    `+` pour l'espace, échappement JSON).
 * 2. Mots de passe d'URI `mongodb://` et `mongodb+srv://`, même non encodés et contenant
 *    `@ : / ? # % & " ' \` ou des espaces : tout ce qui sépare `utilisateur:` du DERNIER `@`
 *    suivi d'un nom d'hôte sur la même ligne est masqué (on préfère masquer trop que pas assez).
 * 3. Paires `password=…`, `"password": "…"`, `--password=…`.
 *
 * Le registre des secrets vit sur `globalThis` (comme le runtime) pour survivre au HMR.
 */

export const MASK = '****';

interface RedactorState {
  /** variante -> nombre d'enregistrements actifs */
  variants: Map<string, number>;
}

const STATE_KEY = Symbol.for('databridge.redactor');

function state(): RedactorState {
  const g = globalThis as unknown as Record<symbol, RedactorState | undefined>;
  let s = g[STATE_KEY];
  if (!s) {
    s = { variants: new Map() };
    g[STATE_KEY] = s;
  }
  return s;
}

function strictEncode(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function lowerHex(s: string): string {
  return s.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
}

function jsonInner(s: string): string {
  return JSON.stringify(s).slice(1, -1);
}

/** Toutes les formes sous lesquelles un secret peut apparaître dans un texte. */
export function secretVariants(secret: string): string[] {
  const base = [secret, encodeURIComponent(secret), strictEncode(secret)];
  const out = new Set<string>();
  for (const b of base) {
    out.add(b);
    out.add(lowerHex(b));
    out.add(b.replace(/%20/g, '+'));
  }
  for (const v of [...out]) out.add(jsonInner(v));
  out.delete('');
  return [...out];
}

/**
 * Enregistre un secret à masquer partout. Renvoie une fonction de désenregistrement
 * (à appeler quand le secret n'est plus utilisé, ex. fin d'opération).
 */
export function registerSecret(secret: string): () => void {
  if (typeof secret !== 'string' || secret.length === 0) return () => {};
  const { variants } = state();
  const list = secretVariants(secret);
  for (const v of list) variants.set(v, (variants.get(v) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    for (const v of list) {
      const n = (variants.get(v) ?? 0) - 1;
      if (n <= 0) variants.delete(v);
      else variants.set(v, n);
    }
  };
}

/** Réservé aux tests. */
export function clearRegisteredSecrets(): void {
  state().variants.clear();
}

function redactRegistered(text: string): string {
  const { variants } = state();
  if (variants.size === 0) return text;
  // Les variantes les plus longues d'abord, pour ne pas laisser de fragment.
  const sorted = [...variants.keys()].sort((a, b) => b.length - a.length);
  let out = text;
  for (const v of sorted) {
    if (out.includes(v)) out = out.split(v).join(MASK);
  }
  return out;
}

const SCHEME_RE = /mongodb(?:\+srv)?:\/\//gi;
/** Délimiteurs de fin de la partie « utilisateur » d'une URI. */
const USER_END_RE = /[:@/?#\s"'<>,;]/;
/** Ce qui suit le `@` séparant les identifiants de l'hôte. */
const HOST_START_RE = /[A-Za-z0-9[_]/;
/** Un port (et non un mot de passe) suit le `:` : chiffres puis délimiteur d'hôte. */
const PORT_RE = /^\d{1,5}(?=[,/?#\s"'<>;)\]}]|$)/;

interface CredentialSpan {
  /** index (dans la ligne) du premier caractère du mot de passe */
  start: number;
  /** index (dans la ligne) de fin exclusive (position du `@`), ou longueur de ligne */
  end: number;
}

/**
 * Dans `rest` (texte suivant `scheme://`, limité à une ligne), localise le mot de passe.
 * `null` : aucune partie mot de passe.
 */
function findPasswordSpan(rest: string): CredentialSpan | null {
  const m = USER_END_RE.exec(rest);
  if (!m || m[0] !== ':') return null;
  const colon = m.index;
  const after = rest.slice(colon + 1);
  if (PORT_RE.test(after)) return null; // hôte:port, pas d'identifiants
  // Dernier `@` suivi d'un début de nom d'hôte.
  let at = -1;
  for (let i = rest.length - 1; i > colon; i--) {
    if (rest[i] === '@' && HOST_START_RE.test(rest[i + 1] ?? '')) {
      at = i;
      break;
    }
  }
  if (at === -1) {
    // Pas d'hôte identifiable : si un `@` existe, on masque jusqu'au dernier ;
    // sinon (URI tronquée), jusqu'à la fin de la ligne.
    const lastAt = rest.lastIndexOf('@');
    return { start: colon + 1, end: lastAt > colon ? lastAt : rest.length };
  }
  return { start: colon + 1, end: at };
}

function redactUris(text: string): string {
  if (!/mongodb/i.test(text)) return text;
  let out = '';
  let cursor = 0;
  SCHEME_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SCHEME_RE.exec(text)) !== null) {
    const restStart = match.index + match[0].length;
    if (restStart < cursor) continue; // déjà masqué par un passage précédent
    const nl = text.slice(restStart).search(/[\r\n]/);
    const lineEnd = nl === -1 ? text.length : restStart + nl;
    const rest = text.slice(restStart, lineEnd);
    const span = findPasswordSpan(rest);
    if (!span) continue;
    out += text.slice(cursor, restStart + span.start) + MASK;
    cursor = restStart + span.end;
    SCHEME_RE.lastIndex = Math.max(SCHEME_RE.lastIndex, cursor);
  }
  return out + text.slice(cursor);
}

/** URI entièrement percent-encodée (ex. dans une URL) : `mongodb%3A%2F%2Fuser%3Apass%40host`. */
const ENCODED_URI_RE =
  /(mongodb(?:%2Bsrv|\+srv)?%3A%2F%2F[^\s"'%:@/]*)%3A([^\s"']*)%40(?=[A-Za-z0-9[_])/gi;

const KEY_VALUE_RE =
  /((?:["']?)(?:password|passwd|pwd|secret|token)(?:["']?)\s*[:=]\s*)("(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'|[^\s,;&}\]]+)/gi;

const CLI_PASSWORD_RE = /(--password(?:=|\s+))("(?:[^"\\]|\\.)*"|'[^']*'|\S+)/gi;

function redactKeyValues(text: string): string {
  return text
    .replace(CLI_PASSWORD_RE, (_m, prefix: string) => `${prefix}${MASK}`)
    .replace(KEY_VALUE_RE, (_m, prefix: string, value: string) => {
      const q = value[0] === '"' || value[0] === "'" ? value[0] : '';
      return `${prefix}${q}${MASK}${q}`;
    });
}

/** Masque tout secret connu ou détectable dans `text`. */
export function redact(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  let out = redactRegistered(text);
  out = redactUris(out);
  out = out.replace(ENCODED_URI_RE, (_m, head: string) => `${head}%3A${MASK}%40`);
  out = redactKeyValues(out);
  return out;
}

/** Message d'erreur sûr (sans pile) à partir de n'importe quelle valeur levée (journaux techniques). */
export function redactError(err: unknown): string {
  if (err instanceof Error) return redact(`${err.name}: ${err.message}`);
  return redact(String(err));
}

/**
 * Message d'erreur sûr destiné à l'utilisateur : le texte seul, sans pile ni nom de classe
 * interne (`MigrationError: …`). Repli sur le nom si le message est vide.
 */
export function redactErrorMessage(err: unknown): string {
  if (err instanceof Error) return redact(err.message.trim() || err.name || 'Erreur inconnue.');
  return redact(String(err));
}

/**
 * Vrai si l'URI contient une partie mot de passe (même vide : `user:@hôte`),
 * sous forme brute ou percent-encodée.
 */
export function uriContainsPassword(uri: string): boolean {
  const m = /^\s*mongodb(?:\+srv)?:\/\//i.exec(uri);
  if (!m) {
    return /mongodb(?:%2Bsrv|\+srv)?%3A%2F%2F[^\s"'%:@/]*%3A[^\s"']*%40/i.test(uri);
  }
  const rest = uri.slice(m[0].length).split(/[\r\n]/)[0] ?? '';
  const userEnd = USER_END_RE.exec(rest);
  if (!userEnd || userEnd[0] !== ':') return false;
  const after = rest.slice(userEnd.index + 1);
  if (PORT_RE.test(after)) return false;
  return rest.indexOf('@', userEnd.index) !== -1;
}
