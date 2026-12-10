import { FAILED_RE, SIGNAL_RE, parseByteAmount, stripTimestamp, toInt, type ParsedLineResult } from './common';

/**
 * Parseur de stderr de mongorestore (format relevé sur mongorestore 100.16.1, cf.
 * tests/fixtures/stderr/mongorestore-100.16.1-*.txt) :
 *
 *   preparing collections to restore from
 *   reading metadata for `dst.coll` from "archive `/chemin/archive.gz`"
 *   restoring `dst.coll` from "archive `/chemin/archive.gz`"
 *   dst.coll  133MB                                   ← progression (archive : pas de total)
 *   finished restoring `dst.coll` (1500000 documents, 0 failures)
 *   restoring indexes for collection `dst.coll` from metadata
 *   no indexes to restore for collection `dst.coll`
 *   restoring to existing collection `dst.coll` without dropping
 *   terminating read on `dst.coll`
 *   1500000 document(s) restored successfully. 0 document(s) failed to restore.
 *
 * Écart avec l'architecture : en restauration depuis une archive (notre cas, toujours),
 * la ligne de progression n'a NI barre NI total (`<ns>  <octets>`), car la taille non
 * compressée est inconnue. Le total vient donc des `dataSize` mesurés au contrôle à blanc.
 * La forme avec barre et total (`[###..]  ns  1.2MB/4.5MB  (26.7%)`), produite pour une
 * restauration depuis un dossier, reste reconnue par prudence.
 * Les octets affichés sont des octets BSON non compressés, en puissances de 1024.
 */

const SEEN_RE = /^reading metadata for `(.+)` from /;
const START_RE = /^restoring `(.+)` from /;
const BAR_RE = /^\[[#.]+\]\s+(.*\S)\s+([\d.]+\s?[KMGTP]?i?B)\/([\d.]+\s?[KMGTP]?i?B)\s+\(([\d.]+)%\)$/i;
/**
 * `ns  133MB` : base (sans espace ni point, cf. names.ts) + `.` + collection, deux espaces
 * ou plus, quantité. Ancré en début de ligne : une ligne `Failed: …` ne peut pas correspondre.
 */
const BYTES_RE = /^([^\s.:`]+\.\S(?:.*\S)?)\s{2,}(\d+(?:\.\d+)?\s?[KMGTP]?i?B)$/i;
const DONE_RE = /^finished restoring `(.+)` \((\d+) documents?, (\d+) failures?\)$/;
const INDEXES_RE = /^restoring indexes for collection `(.+)` from metadata$/;
const NO_INDEXES_RE = /^no indexes to restore for collection `(.+)`$/;
const SUMMARY_RE = /^(\d+) document\(s\) restored successfully\. (\d+) document\(s\) failed to restore\.$/;
const EXISTING_RE = /^restoring to existing collection `(.+)` without dropping$/;
const TERMINATED_RE = /^terminating read on `(.+)`$/;

export function parseMongorestoreLine(redactedLine: string): ParsedLineResult {
  const message = stripTimestamp(redactedLine);
  let m: RegExpExecArray | null;

  if ((m = BAR_RE.exec(message))) {
    const done = parseByteAmount(m[2] ?? '');
    const total = parseByteAmount(m[3] ?? '');
    if (done !== null) {
      return { message, level: 'info', parsed: { kind: 'bytesProgress', ns: m[1] ?? '', bytesDone: done, bytesTotal: total } };
    }
  }
  if ((m = BYTES_RE.exec(message))) {
    const done = parseByteAmount(m[2] ?? '');
    if (done !== null) {
      return { message, level: 'info', parsed: { kind: 'bytesProgress', ns: m[1] ?? '', bytesDone: done, bytesTotal: null } };
    }
  }
  if ((m = DONE_RE.exec(message))) {
    const failures = toInt(m[3]);
    return {
      message,
      level: failures > 0 ? 'warn' : 'info',
      parsed: { kind: 'collectionDone', ns: m[1] ?? '', docs: toInt(m[2]), failures },
    };
  }
  if ((m = SUMMARY_RE.exec(message))) {
    const failed = toInt(m[2]);
    return { message, level: failed > 0 ? 'warn' : 'info', parsed: { kind: 'summary', restored: toInt(m[1]), failed } };
  }
  if ((m = INDEXES_RE.exec(message))) {
    return { message, level: 'info', parsed: { kind: 'indexes', ns: m[1] ?? '', hasIndexes: true } };
  }
  if ((m = NO_INDEXES_RE.exec(message))) {
    return { message, level: 'info', parsed: { kind: 'indexes', ns: m[1] ?? '', hasIndexes: false } };
  }
  if ((m = EXISTING_RE.exec(message))) {
    return { message, level: 'warn', parsed: { kind: 'existingCollection', ns: m[1] ?? '' } };
  }
  if ((m = TERMINATED_RE.exec(message))) {
    return { message, level: 'warn', parsed: { kind: 'terminated', ns: m[1] ?? '' } };
  }
  if ((m = START_RE.exec(message))) {
    return { message, level: 'info', parsed: { kind: 'collectionStart', ns: m[1] ?? '' } };
  }
  if ((m = SEEN_RE.exec(message))) {
    return { message, level: 'info', parsed: { kind: 'collectionSeen', ns: m[1] ?? '' } };
  }
  if ((m = SIGNAL_RE.exec(message))) {
    return { message, level: 'warn', parsed: { kind: 'signal', signal: m[1] ?? '' } };
  }
  if ((m = FAILED_RE.exec(message))) {
    return { message, level: 'error', parsed: { kind: 'error', message: m[1] ?? message } };
  }
  return { message, level: 'info', parsed: { kind: 'log' } };
}
