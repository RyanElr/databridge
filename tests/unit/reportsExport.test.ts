import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as exportRoute from '@/app/api/reports/[id]/export/route';
import * as reportRoute from '@/app/api/reports/[id]/route';
import { getListenPort } from '@/server/http/localOrigin';
import { CSV_LIST_SEPARATOR, csvCell } from '@/server/reports/export';
import { getRuntime, resetRuntimeForTests } from '@/server/runtime';
import { UNKNOWN_FREE_DISK } from '@/server/types';
import { registerSecret } from '@/server/security/redact';
import type { CompareReport, DryRunReport, VerificationReport } from '@/server/types';
import { sessionCookie } from '../helpers/session';

/** Consultation et export (JSON, Markdown, CSV) des rapports enregistrés. */

const HOST = () => `127.0.0.1:${getListenPort()}`;
const get = (url: string, token = true) =>
  new Request(`http://${HOST()}${url}`, { headers: { host: HOST(), cookie: sessionCookie(), ...(token ? { 'x-dbx-token': getRuntime().csrfToken } : {}) } });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

const SECRET = 'S3cr3t-Pa55word!';

const compare: CompareReport = {
  id: 'cmp-report-0001',
  level: 'deep',
  identical: false,
  summary: 'Différences trouvées entre « a » (A) et « b » (B).',
  collections: [
    {
      name: 'orders',
      presence: 'both',
      countA: 3,
      countB: 3,
      optionsEqual: true,
      validatorEqual: false,
      indexDiff: { onlyA: ['a_1'], onlyB: [], different: ['b_1'] },
      contentCheck: 'deep',
      contentEqual: false,
      missingInA: 1,
      missingInB: 0,
      different: 1,
      samples: [
        { _idEJSON: '{"$numberInt":"7"}', kind: 'different', fieldPaths: ['total', '=cmd|x'] },
        { _idEJSON: '{"$oid":"000000000000000000000001"}', kind: 'missingInA' },
      ],
    },
    { name: 'gone', presence: 'onlyA', countA: 2, indexDiff: { onlyA: [], onlyB: [], different: [] }, samples: [] },
  ],
};

const dryrun: DryRunReport = {
  id: 'dry-report-0001',
  planHash: 'f'.repeat(64),
  checks: [{ id: 'tools', label: 'Outils MongoDB', status: 'pass', detail: `mongodump 100.16.1 ${SECRET}` }],
  blocking: false,
  collections: [{ source: 'src.orders', target: 'dst.orders', count: 3, dataSize: 300, indexes: 2, type: 'collection' }],
  estimatedBytes: 300,
  freeDiskBytes: 1_000_000,
  sourceVersion: '8.0.4',
  destVersion: '8.0.4',
  toolsVersion: '100.16.1',
  createdAt: '2026-12-01T10:00:00.000Z',
};

const verification: VerificationReport = {
  opId: 'op-verif-0001',
  result: 'failed',
  checks: [{ id: 'counts', label: 'Nombres de documents', status: 'fail', detail: '1 collection diffère' }],
  sourceUnchanged: 'yes',
  deep: compare,
};

beforeAll(() => {
  resetRuntimeForTests();
  registerSecret(SECRET);
  const reports = getRuntime().history().reports;
  reports.create({ id: compare.id, kind: 'compare', result: 'different', report: compare });
  reports.create({ id: dryrun.id, kind: 'dryrun', result: 'ok', planHash: dryrun.planHash, report: dryrun });
  reports.create({ id: 'ver-report-0001', kind: 'verification', result: 'failed', report: verification });
  reports.create({
    id: 'dry-report-0002',
    kind: 'dryrun',
    result: 'ok',
    planHash: dryrun.planHash,
    report: { ...dryrun, id: 'dry-report-0002', freeDiskBytes: UNKNOWN_FREE_DISK },
  });
});

afterAll(() => resetRuntimeForTests());

async function exp(id: string, format: string) {
  return exportRoute.GET(get(`/api/reports/${id}/export?format=${format}`), ctx(id));
}

describe('GET /api/reports/[id]', () => {
  it('renvoie le rapport désérialisé, 404 sinon, jeton exigé', async () => {
    const res = await reportRoute.GET(get(`/api/reports/${compare.id}`), ctx(compare.id));
    const body = (await res.json()) as { data: { kind: string; result: string; report: CompareReport } };
    expect(body.data.kind).toBe('compare');
    expect(body.data.report.collections[0]?.different).toBe(1);
    expect((await reportRoute.GET(get('/api/reports/missing-report'), ctx('missing-report'))).status).toBe(404);
    expect((await reportRoute.GET(get(`/api/reports/${compare.id}`, false), ctx(compare.id))).status).toBe(403);
  });
});

describe('GET /api/reports/[id]/export', () => {
  it('JSON : pièce jointe, contenu complet, secret masqué', async () => {
    const res = await exp(dryrun.id, 'json');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="databridge-dryrun-dry-report-0001.json"');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    const json = JSON.parse(text) as { kind: string; report: DryRunReport };
    expect(json.kind).toBe('dryrun');
    expect(json.report.collections[0]?.target).toBe('dst.orders');
  });

  it('Markdown : comparaison, contrôle à blanc et vérification', async () => {
    const md = await (await exp(compare.id, 'md')).text();
    expect(md).toContain('# Rapport de comparaison');
    expect(md).toContain('- Identiques : **non (différences trouvées)**');
    expect(md).toContain('- Niveau : document par document');
    expect(md).toContain('| orders | les deux | 3 | 3 | oui | non | A seulement : a_1 ; différents : b_1 | — | différent | 1 | 0 | 1 |');
    expect(md).toContain('| gone | A seulement | 2 |');
    expect(md).toContain('| orders | différent | `{"$numberInt":"7"}` |');
    expect(md).toContain('| orders | absent de A |');
    expect(md).toContain('## Exemples (_id et chemins de champs uniquement, jamais de valeurs)');
    expect(md).not.toMatch(/Comparison|Presence|Samples|Level|Identical|only A/);
    const dry = await (await exp(dryrun.id, 'md')).text();
    expect(dry).toContain('# Rapport de simulation');
    expect(dry).toContain('- Octets libres sur le disque : 1000000');
    expect(dry).toContain('| Contrôle | Statut | Détail |');
    expect(dry).toContain('| Outils MongoDB | réussi |');
    expect(dry).toContain('| src.orders | dst.orders | 3 | 300 | 2 | collection |');
    // Espace disque non mesuré (convention unique -1) : « inconnu », jamais un nombre.
    const unknownDisk = await (await exp('dry-report-0002', 'md')).text();
    expect(unknownDisk).toContain('- Octets libres sur le disque : inconnu');
    expect(dry).not.toContain(SECRET);
    const ver = await exp('ver-report-0001', 'md');
    expect(ver.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    const vtext = await ver.text();
    expect(vtext).toContain('# Rapport de vérification');
    expect(vtext).toContain('- Vérification : **échouée**');
    expect(vtext).toContain('- Source inchangée : oui');
    expect(vtext).toContain('| Nombres de documents | échoué | 1 collection diffère |');
    expect(vtext).toContain('## Comparaison du contenu');
  });

  it('CSV : lignes collection et échantillon, formules neutralisées', async () => {
    const res = await exp(compare.id, 'csv');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="databridge-compare-cmp-report-0001.csv"');
    const lines = (await res.text()).trim().split('\r\n');
    expect(lines[0]).toMatch(/^"ligne","collection","présence","documents_a","documents_b"/);
    expect(lines[1]).toMatch(/^"résumé",(?:"",){10}"document par document","non",/);
    expect(lines.filter((l) => l.startsWith('"collection",'))).toHaveLength(2);
    expect(lines.find((l) => l.startsWith('"collection","orders"'))).toMatch(/^"collection","orders","les deux","3","3","oui","non","a_1","","b_1","","document par document","non","1","0","1"/);
    expect(lines.filter((l) => l.startsWith('"exemple",'))).toHaveLength(2);
    expect(lines.find((l) => l.startsWith('"exemple","orders"'))).toContain('"différent","{""$numberInt"":""7""}"');
    expect(csvCell('=SUM(A1)')).toBe(`"'=SUM(A1)"`);
    expect(csvCell('-1')).toBe(`"'-1"`);
    expect(csvCell(-1)).toBe('"-1"');
    expect(csvCell(null)).toBe('""');
    const dry = await (await exp(dryrun.id, 'csv')).text();
    expect(dry.split('\r\n')[0]).toBe('"ligne","id","libellé","statut","détail","source","cible","documents","taille_des_données","index","type"');
    expect(dry).toContain('"contrôle","tools","Outils MongoDB","réussi"');
    expect(dry).toContain('"résumé","dry-report-0001","bloquant","non"');
    expect(dry).not.toContain(SECRET);
    const ver = await (await exp('ver-report-0001', 'csv')).text();
    expect(ver).toContain('"contrôle","counts","Nombres de documents","échoué"');
    expect(ver).toContain('"résumé","ver-report-0001","vérification","échouée","source inchangée : oui"');
    expect(ver.split('\r\n').filter((l) => l.startsWith('"exemple",'))).toHaveLength(2);
  });

  it('CSV : « a;=1+1 » reste une seule cellule citée, formules en tête neutralisées, listes jointes par « | »', () => {
    expect(csvCell('a;=1+1')).toBe('"a;=1+1"');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi""' + '"');
    for (const lead of ['=', '+', '-', '@', '\t', '\r']) expect(csvCell(`${lead}1+1`)).toBe(`"'${lead}1+1"`);
    expect(csvCell('line1\nline2')).toBe('"line1\nline2"');
    expect(CSV_LIST_SEPARATOR).toBe(' | ');
  });

  it('format invalide : 400 ; rapport inconnu : 404', async () => {
    expect((await exp(compare.id, 'xml')).status).toBe(400);
    expect((await exp('missing-report', 'json')).status).toBe(404);
  });
});
