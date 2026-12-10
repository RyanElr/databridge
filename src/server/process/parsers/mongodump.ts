import { FAILED_RE, SIGNAL_RE, stripTimestamp, toInt, type ParsedLineResult } from './common';

/**
 * Parseur de stderr de mongodump (format relevé sur mongodump 100.16.1, cf.
 * tests/fixtures/stderr/mongodump-100.16.1-*.txt) :
 *
 *   writing `db.coll` to "archive `/chemin/archive.gz`"
 *   [###################.....]  db.coll  1236447/1500000  (82.4%)
 *   done dumping `db.coll` (1500000 documents)
 *   signal 'interrupt' received; attempting to shut down
 *   Failed: error writing data for collection `db.coll` to disk: received termination signal
 *
 * Écart avec l'architecture : `done dumping` entoure l'espace de noms d'accents graves, et
 * un espace de noms peut contenir des espaces : la regex `(\S+)` d'origine ne convenait pas.
 * La barre de progression n'apparaît qu'au bout d'une seconde environ (collections rapides :
 * aucune ligne de progression, seulement `done dumping`).
 */

const WRITING_RE = /^writing `(.+)` to "?archive `.*`"?$|^writing `(.+)` to /;
const PROGRESS_RE = /^\[[#.]+\]\s+(.*\S)\s+(\d+)\/(\d+)\s+\(([\d.]+)%\)$/;
const DONE_RE = /^done dumping `(.+)` \((\d+) documents?\)$/;

export function parseMongodumpLine(redactedLine: string): ParsedLineResult {
  const message = stripTimestamp(redactedLine);
  let m: RegExpExecArray | null;

  if ((m = PROGRESS_RE.exec(message))) {
    const docsDone = toInt(m[2]);
    const docsTotal = toInt(m[3]);
    const percent = Number.parseFloat(m[4] ?? '');
    return {
      message,
      level: 'info',
      parsed: {
        kind: 'docsProgress',
        ns: m[1] ?? '',
        docsDone,
        docsTotal,
        percent: Number.isFinite(percent) ? percent : 0,
      },
    };
  }
  if ((m = DONE_RE.exec(message))) {
    return { message, level: 'info', parsed: { kind: 'collectionDone', ns: m[1] ?? '', docs: toInt(m[2]) } };
  }
  if ((m = WRITING_RE.exec(message))) {
    return { message, level: 'info', parsed: { kind: 'collectionStart', ns: m[1] ?? m[2] ?? '' } };
  }
  if ((m = SIGNAL_RE.exec(message))) {
    return { message, level: 'warn', parsed: { kind: 'signal', signal: m[1] ?? '' } };
  }
  if ((m = FAILED_RE.exec(message))) {
    return { message, level: 'error', parsed: { kind: 'error', message: m[1] ?? message } };
  }
  return { message, level: 'info', parsed: { kind: 'log' } };
}
