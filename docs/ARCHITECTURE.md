# DataBridge : architecture de référence

> Architecture de référence, révision du 2026-12-10. Les points marqués **[À VÉRIFIER]** doivent être confirmés par un test avant d'être considérés comme acquis.

## Décision

DataBridge est une application Next.js locale qui écoute sur 127.0.0.1. Elle tourne dans un seul processus Node, dont l'état serveur unique est accroché à `globalThis`. Tout ce qui touche aux données passe par `mongodump --archive --gzip` puis `mongorestore --nsFrom/--nsTo`, lancés sans shell et avec `--config` pointant vers un fichier temporaire en 0600. L'archive produite par `mongodump` sert aussi de sauvegarde avant transfert. La base de destination doit être vide, ce qui supprime tout risque d'écrasement. La sécurité HTTP repose sur quatre contrôles : `Host`, un secret de session de lancement (cookie `HttpOnly`, voir E), `Origin` et un jeton anti-CSRF. Le code d'accès à la base passe par une interface `DatabaseEngine`, et MongoDB est la seule implémentation.

## A. Arborescence

```
package.json  tsconfig.json (strict, noUncheckedIndexedAccess)  next.config.ts  vitest.config.ts
electron-builder.json  eslint.config.mjs  components.json  postcss.config.mjs
scripts/                          # lanceurs npm (sans shell, HOSTNAME=127.0.0.1, port DATABRIDGE_PORT puis PORT puis 4477)
  run-next.mjs dev.mjs build.mjs start.mjs    # start.mjs lance .next/standalone/server.js (pas de `next start`, pas d'ouverture de navigateur)
  standalone.mjs                  # préparation de .next/standalone (fichiers statiques copiés)
  build-electron.mjs desktop.mjs desktop-dev.mjs electron-bin.mjs
  after-pack.mjs                  # crochet electron-builder : copie le serveur autonome dans <Resources>/server
  make-icon.mjs                   # génère build/icon.png
electron/                         # coque de bureau, compilée vers dist-electron/ (cf. H bis)
  main.ts server.ts serverEntry.ts net.ts dataDir.ts security.ts menu.ts pages.ts windowState.ts tsconfig.json
src/
  proxy.ts                        # (middleware.ts si Next 15) contrôle Host et cookie de session sur toutes les requêtes sauf /api/backups/import ; route /auth
  instrumentation.ts              # register(): démarrage (cf. operations/cleanup.ts : refus d'un HOSTNAME non local, ops actives -> "interrupted", purge tmp, outils orphelins) puis affichage du lien d'amorçage
  app/
    layout.tsx                    # injecte <meta name="dbx-csrf"> depuis le runtime
    page.tsx                      # redirect /overview
    (shell)/layout.tsx            # AppShell + Sidebar
    (shell)/overview|connections|connections/[id]|explorer|migrations|migrations/new|
            migrations/[opId]|backups|restore|compare|compare/[opId]|activity|activity/[opId]|settings/page.tsx
    api/**/route.ts               # voir E ; chaque handler = withGuard(...) ; _lib/ = services des routes
  components/
    ui/                           # shadcn
    layout/ AppShell.tsx Sidebar.tsx nav.ts BrandMark.tsx ServiceStatus.tsx
    connections/ ConnectionsView.tsx ConnectionFormDialog.tsx ConnectionEditDialog.tsx ConnectionDetail.tsx TestResult.tsx …
    explorer/ ExplorerView.tsx DatabaseTree.tsx CollectionTable.tsx IndexList.tsx CollectionDetailsSheet.tsx
    migrations/ MigrationWizard.tsx MigrationsView.tsx plan.ts     # assistant en six étapes (WIZARD_STEPS)
    operations/ OperationProgress.tsx LogViewer.tsx CancelOperationButton.tsx DryRunView.tsx VerifyLevelPicker.tsx …
    backups/ restore/ compare/ activity/ overview/ settings/ pickers/ theme/
    common/ TypedConfirmDialog.tsx ToolsMissingBanner.tsx …
  lib/client/ api.ts (fetch + en-tête jeton + Idempotency-Key)  useOperationEvents.ts  format.ts  hooks.ts …
  server/
    runtime.ts                    # singleton
    config/ paths.ts settings.ts
    http/ guard.ts localOrigin.ts respond.ts apiErrors.ts
    security/ redact.ts tempFiles.ts fsPerms.ts csrfToken.ts sessionAuth.ts
    validation/ names.ts toolNames.ts common.ts connection.ts migration.ts backup.ts restore.ts compare.ts
    types/ index.ts engine.ts connection.ts operation.ts events.ts reports.ts backup.ts
    history/ index.ts sqlite.ts migrations/001_init.ts      # le SQL est embarqué dans un module TypeScript
             repositories/ connections.ts operations.ts logs.ts backups.ts reports.ts settings.ts
    secrets/ SecretStore.ts KeyringSecretStore.ts SessionSecretStore.ts index.ts
    engines/ registry.ts
      mongodb/ MongoEngine.ts clientPool.ts uri.ts identity.ts privileges.ts versions.ts session.ts
               explorer.ts fingerprint.ts sourceWatcher.ts destinationPoller.ts errorMapper.ts
    process/ toolLocator.ts toolsCache.ts installHints.ts argBuilder.ts toolConfigFile.ts runner.ts childRegistry.ts
             parsers/ common.ts mongodump.ts mongorestore.ts
    operations/ registry.ts eventBus.ts lockKeys.ts progress.ts progressPersistence.ts cleanup.ts
    migration/ planner.ts preflight.ts executor.ts verify.ts service.ts context.ts
    backup/ backupService.ts importService.ts restoreService.ts checksum.ts archiveInspect.ts
            shared.ts multipart.ts opContext.ts
    compare/ quick.ts dbHash.ts deep.ts bsonOrder.ts normalize.ts engine.ts service.ts verifier.ts locks.ts
    reports/ export.ts            # json | md | csv
tests/
  helpers/ replsets.ts randomDb.ts loopbackGuard.ts sourceSnapshot.ts toolsAvailable.ts toolsMongo.ts
           backupArchive.ts backupFingerprint.ts
  fixtures/stderr/ mongodump-100.16.1-*.txt mongorestore-100.16.1-*.txt
  setup/ isolateDataDir.ts        # DATABRIDGE_DATA_DIR temporaire par fichier de test
  unit/ integration/ (avec sa propre vitest.config.ts) tools/
```

## B. Choix techniques

| Sujet | Choix | Justification |
|---|---|---|
| Node | `engines: ">=22.13"` (Node 24 LTS recommandé) | Le projet a été développé sous Node 23.11, qui n'est plus maintenu : [docs/installation.md](installation.md) recommande Node 24 LTS. |
| Next.js | 16.x stable, version exacte épinglée, React 19, App Router, `runtime = 'nodejs'` partout | Avec Next 15, remplacer `proxy.ts` par `middleware.ts`. `serverExternalPackages: ['mongodb','@napi-rs/keyring']`. |
| SQLite | `node:sqlite`, chargé par `process.getBuiltinModule('node:sqlite')` | Aucun module natif à compiler sur les 3 OS. `getBuiltinModule` évite que le bundler tente de l'empaqueter. ExperimentalWarning à filtrer. Tout passe par `history/sqlite.ts` : revenir à better-sqlite3 resterait une modification d'un seul fichier. |
| Coffre OS | `@napi-rs/keyring` | Au démarrage, test écriture/lecture/suppression d'une entrée. En cas d'échec, bascule sur `SessionSecretStore` (`Map` en mémoire perdue à l'arrêt) avec bandeau d'avertissement. Service `databridge`, compte = `connectionId` (les entrées enregistrées sous l’ancien nom du service sont reprises à la lecture, cf. `LEGACY_SECRET_SERVICE` et `LegacyFallbackSecretStore`). |
| Tests | Vitest (unitaires, outils et intégration) | Pas de tests e2e navigateur (Playwright n'est pas installé). |
| MongoDB de test | `mongodb-memory-server` 12.0.0 (`MongoMemoryReplSet`), binaire `mongod` 8.3.16 par défaut (`DATABRIDGE_TEST_MONGOD_VERSION`) | Deux replica sets séparés simulent deux clusters. Aucun téléchargement pendant les tests : le binaire doit être dans le cache (`node_modules/.cache/mongodb-memory-server`). |
| Outils en test | Suite `tests/tools/` utilisant les vrais mongodump et mongorestore (`DATABRIDGE_TOOLS_DIR` ou PATH) | Les outils tournent sur l'hôte. Elle est incluse dans `npm test` : sans outils, elle est marquée « SKIPPED (outils absents) » de façon visible, et elle échoue si `DATABRIDGE_REQUIRE_TOOLS=1`. Il n'existe pas de script `test:tools`. |
| État serveur unique | `runtime.ts` : `globalThis[Symbol.for('databridge.runtime')] ??= createRuntime()` | Registre des opérations, bus SSE, magasin de secrets, connexion SQLite, pool MongoClient, jeton CSRF. Survit au HMR. Aucune autre variable de module ne garde d'état. |

## C. Interfaces principales (`src/server/types/`)

```ts
export type EngineKind = 'mongodb'; // futur : 'postgresql' | 'mysql' | 'redis'
export interface EngineCapabilities { nativeDump: boolean; namespaceRename: boolean; serverHash: boolean; changeStreams: boolean; }

export interface DatabaseEngine {
  readonly kind: EngineKind; readonly capabilities: EngineCapabilities;
  open(profile: ConnectionProfile, secret: ConnectionSecret | null): Promise<EngineSession>;
  migration: MigrationProvider; backup: BackupProvider; compare: CompareProvider;
}
export interface EngineSession {
  serverInfo(): Promise<ServerInfo>;               // version, topologie, FCV si lisible
  identity(): Promise<ServerIdentity>;             // cf. F
  listDatabases(): Promise<DatabaseSummary[]>;
  listCollections(db: string): Promise<CollectionSummary[]>; // type, options, validator, count, sizes, indexes
  isDatabaseEmpty(db: string): Promise<boolean>;
  checkPrivileges(db: string, need: 'read' | 'write'): Promise<PrivilegeCheck>;
  close(): Promise<void>;
}
export interface MigrationProvider { preflight(p: MigrationPlan): Promise<DryRunReport>; execute(p: MigrationPlan, ctx: OperationContext): Promise<VerificationReport>; }
export interface BackupProvider { dump(r: BackupRequest, ctx: OperationContext): Promise<BackupRecord>;
  restore(r: RestoreRequest, ctx: OperationContext, expect?: RestoreExpectation): Promise<VerificationReport>; }
export interface RestoreExpectation { planHash: string; backupSha256: string } // contrôle à blanc accepté, à retrouver à l'identique
export interface CompareProvider { compare(r: CompareRequest, ctx: OperationContext): Promise<CompareReport>; }

// Modèle (mis à jour au lot 3X) : `open` ouvre une session de LECTURE ; les fournisseurs
// `migration` / `backup` / `compare` sont des EXÉCUTEURS appelés à l'intérieur d'une opération
// déjà admise par le registre (le `OperationContext` porte annulation, journal, étapes,
// progression, dossier temporaire). Validation, contrôles à blanc enregistrés, verrous,
// idempotence et file d'attente restent dans les services, indépendants du moteur.
// Sauvegarde et restauration passent par `getEngine(profil.engine).backup` ; la migration et la
// comparaison appellent encore directement leurs exécuteurs (crochets de test), auxquels les
// fournisseurs du moteur délèguent : un nouveau moteur doit fournir les quatre.

export interface ConnectionProfile {               // stocké en base, jamais de secret
  id: string; name: string; engine: EngineKind; mode: 'uri' | 'fields';
  uriWithoutPassword?: string; scheme: 'mongodb' | 'mongodb+srv'; hosts: string[];
  username?: string; authSource?: string; authMechanism?: string;
  tls: { enabled: boolean; caFile?: string; allowInvalid?: false };
  options: Record<string, string>; secretStorage: 'keyring' | 'session' | 'none';
  lastIdentity?: ServerIdentity; createdAt: string; updatedAt: string;
}
export interface ConnectionSecret { password: string } // côté serveur uniquement, jamais sérialisé
export type ConnectionProfileDTO = ConnectionProfile & { hasSecret: boolean };

export interface MigrationPlan { source: DbRef; destination: { connectionId: string; db: string };
  verify: CompareLevel;            // défaut de l'assistant : 'deep' ; `quick` toujours exécuté
  tuning: ToolTuning;
  hashSource?: boolean }           // absent = faux : `dbHash` n'est lancé sur la source que sur demande (voir F)

export type OperationType = 'migration' | 'backup' | 'restore' | 'compare' | 'import';
export type OperationStatus = 'queued' | 'running' | 'cancelling' | 'cancelled' | 'failed' | 'succeeded' | 'interrupted';
export type DestinationState = 'untouched' | 'partial' | 'complete' | 'not_applicable';
export interface Operation { id: string; type: OperationType; status: OperationStatus; phase: string;
  sourceRef?: DbRef; destRef?: DbRef; destState: DestinationState; idempotencyKey: string;
  startedAt?: string; endedAt?: string; error?: { code: string; message: string } }
export interface DbRef { connectionId: string; db: string; collections?: string[] }

export type OperationEvent = { opId: string; seq: number; ts: number } & (
  | { type: 'snapshot'; operation: Operation; progress: ProgressState }
  | { type: 'phase'; phase: string; index: number; total: number }
  | { type: 'progress'; progress: ProgressState }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; source: 'app' | 'mongodump' | 'mongorestore'; message: string }
  | { type: 'warning'; code: 'SOURCE_WRITES_DETECTED' | 'PARTIAL_DESTINATION' | string; message: string }
  | { type: 'status'; status: OperationStatus; destState: DestinationState }
  | { type: 'heartbeat' });
export interface ProgressState { phaseFraction: number | null; docsDone: number; docsTotal: number | null;
  bytesDone: number; bytesTotal: number | null; elapsedMs: number; etaMs: number | null;
  collections: { ns: string; docsDone: number; docsTotal: number | null; status: 'pending' | 'running' | 'done' | 'failed' }[] }

export type CheckResult = { id: string; label: string; status: 'pass' | 'warn' | 'fail' | 'skipped'; detail: string };
export interface DryRunReport { id: string; planHash: string; checks: CheckResult[]; blocking: boolean;
  collections: { source: string; target: string; count: number; dataSize: number; indexes: number; type: string }[];
  estimatedBytes: number; freeDiskBytes: number; sourceVersion: string; destVersion: string; toolsVersion: string; createdAt: string }
export interface VerificationReport { opId: string; result: 'passed' | 'failed' | 'not_run'; checks: CheckResult[];
  sourceUnchanged: 'yes' | 'changed' | 'unknown'; deep?: CompareReport }
export interface CompareReport { id: string; level: 'quick' | 'hash' | 'deep'; identical: boolean | null;
  collections: { name: string; presence: 'both' | 'onlyA' | 'onlyB'; countA?: number; countB?: number;
    optionsEqual?: boolean; validatorEqual?: boolean; indexDiff: { onlyA: string[]; onlyB: string[]; different: string[] };
    hash?: 'equal' | 'different' | 'unavailable'; missingInB?: number; missingInA?: number; different?: number;
    samples: { _idEJSON: string; kind: 'missingInA' | 'missingInB' | 'different'; fieldPaths?: string[] }[] }[] }
export interface BackupRecord { id: string; opId?: string; connectionId?: string; db: string; collections: string[] | 'all';
  filePath: string; sizeBytes: number; sha256: string; gzip: true; createdAt: string; durationMs: number;
  origin: 'backup' | 'migration' | 'import'; toolVersion: string; serverVersion?: string; status: 'ok' | 'corrupted' | 'missing' }
```

## D. Schéma SQLite

Fichier `<dataDir>/history.db`. `dataDir` : `~/Library/Application Support/DataBridge` (macOS), `%APPDATA%\DataBridge` (Windows), `$XDG_DATA_HOME/databridge` (Linux ; un dossier de données de l’ancien nom de l’application est repris tel quel s’il contient `history.db` et que le nouveau n’en contient pas), surchargeable par `DATABRIDGE_DATA_DIR` (indispensable pour les tests). Dossier en 0700, fichiers en 0600. `PRAGMA journal_mode=WAL; foreign_keys=ON`.

- `schema_migrations(version INTEGER PK, applied_at TEXT)`
- `connections(id TEXT PK, name TEXT UNIQUE, engine TEXT, mode TEXT, uri_without_password TEXT, scheme TEXT, hosts_json TEXT, username TEXT, auth_source TEXT, auth_mechanism TEXT, tls_json TEXT, options_json TEXT, secret_storage TEXT, last_identity_json TEXT, last_tested_at TEXT, created_at TEXT, updated_at TEXT)`. Le dépôt refuse tout `uri_without_password` qui contient encore un mot de passe.
- `operations(id TEXT PK, type TEXT, status TEXT, phase TEXT, source_conn_id TEXT, source_db TEXT, dest_conn_id TEXT, dest_db TEXT, params_json TEXT, dest_state TEXT, idempotency_key TEXT UNIQUE, docs_done INTEGER, bytes_done INTEGER, started_at TEXT, ended_at TEXT, duration_ms INTEGER, error_code TEXT, error_message TEXT, created_at TEXT)`. Index sur `(type, created_at)` et sur `status`.
- `operation_collections(op_id TEXT FK, source_ns TEXT, target_ns TEXT, docs_total INTEGER, docs_done INTEGER, bytes INTEGER, status TEXT, PRIMARY KEY(op_id, source_ns))`
- `operation_logs(id INTEGER PK AUTOINCREMENT, op_id TEXT FK, ts INTEGER, level TEXT, source TEXT, message TEXT)`. Messages toujours passés par `redact()` avant insertion.
- `backups(id TEXT PK, op_id TEXT, connection_id TEXT, db_name TEXT, collections_json TEXT, file_path TEXT UNIQUE, size_bytes INTEGER, sha256 TEXT, created_at TEXT, duration_ms INTEGER, origin TEXT, tool_version TEXT, server_version TEXT, status TEXT)`
- `reports(id TEXT PK, op_id TEXT FK, kind TEXT CHECK(kind IN ('dryrun','verification','compare')), result TEXT, plan_hash TEXT, json TEXT, created_at TEXT)`
- `settings(key TEXT PK, value_json TEXT)`. Clés : `toolsDir`, `maxConcurrentWrites`, `maxConcurrentReads`, `backupDir`, `deepCompareSampleLimit`, `readPreference`.

## E. Routes API et protection

**Protection commune**
1. `proxy.ts` s'applique à toutes les requêtes, pages et fichiers statiques compris, **sauf `POST /api/backups/import`** (Next y met le corps en tampon et le tronque au-delà de 10 Mo ; cette route reste protégée par `withGuard`). Il rejette (421) tout `Host` qui n'est pas `127.0.0.1:<port>`, `localhost:<port>` ou `[::1]:<port>` (parade au DNS rebinding : sans ce contrôle sur les pages, une page malveillante pourrait lire le jeton). Il exige ensuite le **secret de session de lancement** (voir ci-dessous) : sans lui, 401 (JSON pour `/api/`, page sobre sans script sinon), sauf pour `/auth` et `/api/health`.
2. **Secret de session de lancement** (`src/server/security/sessionAuth.ts`), cookie `dbx_session_<port>` (`HttpOnly; SameSite=Strict`, sans expiration, comparé en temps constant). Sans lui, un programme ou un autre compte de la machine pouvait lire le jeton anti-CSRF dans la page puis piloter toute l'API.
   - **Mode navigateur** (`npm start`, `npm run dev`) : le serveur génère le secret au démarrage et `instrumentation.ts` affiche dans le terminal un lien d'amorçage **à usage unique** `http://127.0.0.1:<port>/auth?k=…`. `GET /auth?k=` pose le cookie et redirige (303) vers `/` ; le lien consommé est remplacé. Une page demandée sans cookie réaffiche le lien (au plus une fois toutes les 10 s). Le secret change à chaque démarrage.
   - **Application de bureau** : Electron génère le secret, le transmet au serveur (`DATABRIDGE_SESSION_SECRET`, avec `DATABRIDGE_DESKTOP=1`, pas de lien d'amorçage) et pose le cookie dans sa session avant le premier chargement (cf. H bis).
   - `GET /api/health` sans cookie ne renvoie que `{ status: "ok" }` ; avec le cookie, l'état détaillé.
   - **Hors périmètre** : un programme du même compte capable de lire l'environnement du processus (le secret y est en mode bureau) ou le stockage du navigateur.
3. `withGuard()` s'applique à chaque handler d'API :
   - même contrôle de `Host`, puis du cookie de session (401 `UNAUTHENTICATED`), sauf `allowAnonymous` (réservé à `/api/health`) ;
   - `Origin`, s'il est présent, doit être identique à l'origine locale ;
   - `Sec-Fetch-Site` ∈ {`same-origin`, `none`} ;
   - pour toute méthode autre que GET : `Content-Type: application/json` (ou multipart pour l'import) et en-tête `X-DBX-Token` égal au jeton (`crypto.randomBytes(32)`, comparé avec `timingSafeEqual`) ;
   - validation Zod du corps ;
   - aucun en-tête CORS.
4. En-têtes (`proxy.ts`, `localOrigin.ts`) : CSP à nonce par requête (`default-src 'self'`, `script-src 'self' 'nonce-…' 'strict-dynamic'`, `frame-ancestors 'none'`, `object-src 'none'`…), `X-Frame-Options: DENY`, `X-Content-Type-Options`, `Referrer-Policy: no-referrer`, `Cross-Origin-*`, `Cache-Control: no-store` sur l'API (sauf le flux SSE, qui garde son propre en-tête).
5. **Écoute locale sans dérogation** : `HOSTNAME` absent, vide ou non local → refus de démarrer **avant l'écoute**. Garde insérée par `scripts/standalone.mjs` dans le `server.js` généré (Next écouterait sinon sur 0.0.0.0), même règle dans `electron/serverEntry.ts` ; `assertLoopbackBinding` (`operations/cleanup.ts`, appelé par `instrumentation.ts`) reste le contrôle du mode développement et un second filet. Toujours lancer par les scripts npm, qui fixent `HOSTNAME`.
6. Les requêtes d'écriture qui lancent une opération exigent `Idempotency-Key`.

| Méthode | Chemin | Rôle |
|---|---|---|
| GET | /api/health | sans cookie de session : `{ status }` seul ; avec : état, version, type de coffre (keyring ou session) |
| GET | /api/system/tools | détection mongodump/mongorestore, versions, instructions d'installation par OS |
| GET/PUT | /api/settings | réglages (dont le chemin des outils) |
| GET/POST | /api/connections | lister / créer un profil (le secret est reçu mais jamais renvoyé) |
| GET/PATCH/DELETE | /api/connections/[id] | gérer un profil (DELETE ne touche que le profil, jamais la base) |
| PUT/DELETE | /api/connections/[id]/secret | enregistrer / oublier le mot de passe |
| POST | /api/connections/test | tester un brouillon non enregistré |
| POST | /api/connections/[id]/test | ping, version, identité, droits |
| GET | /api/connections/[id]/databases | bases avec leurs tailles |
| GET | /api/connections/[id]/databases/[db]/collections | collections, nombre de documents, tailles, index, options, validateurs |
| POST | /api/migrations/dry-run | renvoie un `DryRunReport` (enregistré) |
| POST | /api/migrations | `{dryRunId, planHash, confirmation:"<nom base destination>"}` → `opId` |
| GET/POST | /api/backups | historique / lancer une sauvegarde |
| GET/DELETE | /api/backups/[id] | détail / suppression du fichier (confirmation à saisir) |
| POST | /api/backups/[id]/verify | recalcul SHA-256 + inspection de l'archive |
| POST | /api/backups/[id]/download-ticket | ticket à usage unique, valable 60 s |
| GET | /api/backups/[id]/download?ticket= | flux du fichier |
| POST | /api/backups/import | téléversement en flux (multipart) → SHA-256 + inspection |
| POST | /api/restores/dry-run · /api/restores | restauration vers une **nouvelle** base, mêmes règles que la migration |
| GET | /api/restores/[opId] | opération de restauration, contrôle à blanc associé et rapport de vérification |
| POST | /api/compare | lance une comparaison → `opId` |
| GET | /api/operations, /api/operations/[id] | liste / détail |
| GET | /api/operations/[id]/events | SSE (`text/event-stream`), reprise via `Last-Event-ID` |
| POST | /api/operations/[id]/cancel | annulation |
| GET | /api/operations/[id]/logs | journaux paginés |
| GET | /api/reports/[id], /api/reports/[id]/export?format=json\|md\|csv | consulter / exporter un rapport |
| GET | /api/dashboard/stats | statistiques réelles tirées de SQLite et des connexions |

Côté client, la SSE est lue par `fetch` + `ReadableStream` (pour envoyer l'en-tête du jeton et utiliser `AbortController`). Le format reste du SSE standard. Le bus conserve les 500 derniers événements par opération pour la reprise et émet un `heartbeat` toutes les 15 s.

## F. Moteur de migration

**Concurrence.** Le registre limite à 1 écriture et 2 lectures simultanées, avec un verrou par `(identité serveur, base)` côté source comme côté destination. La clé de serveur est calculée par UNE seule fonction pour toutes les opérations (`src/server/operations/lockKeys.ts`, `serverLockKey` : `rs:<setName>|<hosts>`, `mongos:`/`single:<hôtes résolus>`, à défaut `process:` puis `conn:<id>`). Une même `idempotency_key` (contrainte UNIQUE + verrou mémoire) renvoie l'`opId` existant.

**Déroulé (`executor.ts`)**
1. **Pré-vérifications** : le contrôle à blanc est rejoué ; refus si le `planHash` a changé. Blocages :
   - outils absents, ou version des outils < 100.9 ;
   - nom de base invalide (`names.ts` : règles MongoDB, moins de 64 octets ; `*`, `$`, `/`, `\`, `.`, espace et `"` interdits dans le nom de destination) ;
   - source = destination ;
   - même base physique (voir plus bas) ;
   - destination non vide (`listCollections` renvoie au moins une entrée, vues comprises) ;
   - droits insuffisants (`connectionStatus {showPrivileges:true}`) : `find`, `listCollections`, `listIndexes` sur la source ; `insert`, `createCollection`, `createIndex`, `bypassDocumentValidation` sur la destination. Si illisibles (Atlas) : **warn**, pas pass ;
   - version incompatible : majeure destination ≥ majeure source ; écart de plus d'une majeure en warn ; time series avec destination < 5.0 bloquant ;
   - espace disque insuffisant (`fs.statfs`, > 1,2 × `dataSize`).
2. **Empreinte S0 de la source** (`fingerprint.ts`) : `listCollections` normalisé, `listIndexes`, `countDocuments({})` par collection, `hello.lastWrite.opTime`. **`dbHash` n'est calculé que si `plan.hashSource` est vrai** (limite `SOURCE_DBHASH_MAX_TIME_MS` = 60 s ; au-delà ou si refusé : `dbHash` « unavailable », sans conclure). Mesure sur une instance locale 8.3.16 (700 000 documents, 664 Mo) : un `dbHash` de 1,7 s bloque 1,7 s toutes les écritures de la base (verrou partagé sur la base), contre 9 ms en médiane sans `dbHash` ; extrapolation prudente : plusieurs dizaines de secondes pour 10 Go (une seule machine, une seule version, données très compressibles). Démarrage de `sourceWatcher` : `db.watch()` en lecture seule si replica set et droit `changeStream`. Sinon statut `unknown`.
3. **Sauvegarde avant transfert** : `mongodump` vers `<backupDir>/<opId>.archive.gz.partial` (0600) ; SHA-256 ; **renommage** en `<opId>.archive.gz` seulement ensuite ; `BackupRecord` d'origine `migration`. Après un arrêt brutal, le `.partial` est purgé au démarrage suivant (`cleanup.ts`) : il n'y a pas d'archive orpheline sous le nom final. Jamais de tube direct dump → restore : l'archive est la sauvegarde.
4. **Destination revérifiée vide** juste avant d'écrire (TOCTOU). Puis `destState='partial'` et `mongorestore`.
5. **Vérification** : comparaison rapide (voir G) source/destination, puis `hash` ou `deep` selon le niveau (défaut de l'assistant : `deep`, par curseurs, sans verrou ; `hash` exécute `dbHash` des deux côtés, avec repli document par document). Le rapport indique par quel moyen chaque contrôle a été fait (`dbHash` ou document par document). Empreinte S1 comparée à S0 et aux événements du watcher ; si différence ou événement : avertissement `SOURCE_WRITES_DETECTED`, `sourceUnchanged='changed'` et **contrôle `source.unchanged` en `fail`, donc résultat `failed` à tous les niveaux**, même si les comptes sont identiques (`VERIFICATION_FAILED`). La copie reflète la source au moment du dump ; fenêtre de maintenance recommandée. Puis `destState='complete'`, rapport enregistré (`passed` / `failed` / `not_run`).
6. **`finally`** : suppression du fichier de config temporaire et de `tmp/<opId>/`, libération des verrous.

**Fichier de configuration (`toolConfigFile.ts`)**
- `<dataDir>/tmp/<opId>/` (0700), ouvert avec `fs.open(path,'wx',0o600)`.
- Contenu : `uri: "<URI complète, user/mot de passe encodés par encodeURIComponent>"`, valeur écrite avec `JSON.stringify` (une chaîne JSON est une chaîne YAML valide).
- Vérifié avec mongodump / mongorestore 100.16.1 et le mot de passe de test `p@ss:w/rd%#?&"'\ é` (en-tête de `toolConfigFile.ts`).
- Balayage au démarrage des `tmp/*` orphelins.

**Arguments autorisés** (`argBuilder.ts`, liste blanche typée, aucune chaîne libre)
- mongodump : `--config=<f> --db=<src> --archive=<f> --gzip`, un `--excludeCollection=<c>` par collection non sélectionnée (ou `--collection=<c>` si une seule), options `--readPreference=<mode>` et `--numParallelCollections=<n>`.
- mongorestore : `--config=<f> --archive=<f> --gzip --nsInclude=<src>.<c>` (une par collection) `--nsFrom=<src>.* --nsTo=<dst>.* --stopOnError --bypassDocumentValidation --writeConcern={w:"majority"}` (`{w:1}` en standalone), option `--numInsertionWorkersPerCollection=<n>`.
- Dans les motifs ns, `\` et `*` sont échappés par `\` (vérifié avec 100.16.1) ; `$` est refusé (`escapeNsPattern`).
- **Interdits** (test sur toutes les combinaisons) : `--drop`, `--preserveUUID`, `--uri`, `--password`, `-p`, `--host`, `--username`, `--oplogReplay`, `--oplog`, `--noIndexRestore`, `--noOptionsRestore`, `--restoreDbUsersAndRoles`, `--dumpDbUsersAndRoles`, `--query`, `--dir`, `--out`, `--archive` sans fichier, `--fixDottedHashIndex`.

**Exécution (`runner.ts`)**
- `spawn(absPath, args, {shell:false, windowsHide:true, stdio:['ignore','pipe','pipe'], env: minimal sans variables MONGO*})`.
- `toolLocator` cherche dans l'ordre : réglage `toolsDir`, `DATABRIDGE_TOOLS_DIR`, chaque entrée de PATH parcourue en Node (sans `which`), dossiers usuels (macOS : `/opt/homebrew/bin`, `/usr/local/bin` ; Linux : `/usr/bin`, `/usr/local/bin` ; Windows : `C:\Program Files\MongoDB\Tools\100\bin`). Seules les entrées absolues de PATH sont retenues ; sont aussi ignorées (PATH et dossiers usuels) les entrées contenant un segment `node_modules` ou situées dans le dossier de l'application (`DATABRIDGE_APP_DIR`, posée par `scripts/run-next.mjs`, qui nettoie aussi PATH) ; seuls le réglage et `DATABRIDGE_TOOLS_DIR` peuvent désigner un tel dossier. Un binaire est refusé s'il n'est pas un fichier ordinaire exécutable, s'il appartient à un autre utilisateur (hors root) ou s'il est modifiable par le groupe ou les autres (fichier et dossier parent). Le résultat est mis en cache (`toolsCache.ts`). Validation par `--version`.
- Instructions affichées : macOS `brew tap mongodb/brew && brew install mongodb-database-tools` ; Windows `winget install MongoDB.DatabaseTools` ou MSI officiel ; Linux paquet `.deb`/`.rpm` `mongodb-database-tools`. Sur certains Mac, Homebrew peut exiger en plus `brew trust --formula mongodb/brew/mongodb-database-tools` (constaté sur macOS avec Homebrew en décembre 2026 ; pas dans `installHints.ts`).

**Progression réelle**
- stderr découpé par ligne, `redact()` puis parseur. Formats attendus **[À VÉRIFIER sur fixtures]** :
  - dump : `\[[#.]+\]\s+(\S+)\s+(\d+)/(\d+)\s+\(([\d.]+)%\)` puis `done dumping (\S+) \((\d+) documents?\)` ;
  - restore : `\[[#.]+\]\s+(\S+)\s+([\d.]+\s?[KMG]?B)/([\d.]+\s?[KMG]?B)` puis `finished restoring (\S+) \((\d+) documents?, (\d+) failures?\)`, `restoring indexes for collection`, `(\d+) document\(s\) restored successfully\. (\d+) document\(s\) failed`.
- **Constats réels (lot 1B, outils 100.16.1), qui priment sur les regex ci-dessus** : depuis une archive, mongorestore écrit `base.coll  133MB` sans barre ni total (octets BSON non compressés, base 1024) : le total vient donc des `dataSize` du contrôle à blanc. `done dumping` entoure le nom d'accents graves. Les outils n'écrivent une ligne de progression que toutes les ~3 s ; un dump plus court n'en écrit aucune. `$` est refusé par mongorestore dans les motifs ns, même échappé : `argBuilder` le refuse. `--nsInclude=<src>.*` est toujours ajouté. En cas d'échec d'authentification, mongodump écrit l'URI complète avec le mot de passe sur stderr : **aucune ligne brute des outils ne doit contourner le runner**, qui la masque. Le fichier `--config` fonctionne avec le mot de passe de test à caractères spéciaux.
- Seconde source réelle pendant le restore : `estimatedDocumentCount` des collections de destination toutes les 2 s.
- Lignes non reconnues : logs seulement.
- Total = somme des `dataSize` mesurés au contrôle à blanc. ETA = octets restants / débit lissé (EWMA, α=0,3), `null` pendant les 5 premières secondes ou sans donnée. Barre indéterminée dans ce cas, **jamais d'interpolation**. Progression globale = « étape i/N et fraction réelle de l'étape ».

**Arrêt brutal du serveur.** Chaque outil lancé est inscrit dans `<dataDir>/children/<pid>.json` (0600). Au démarrage suivant, un outil dont le serveur propriétaire n'existe plus n'est arrêté (SIGTERM puis SIGKILL) que si `ps` confirme sa ligne de commande (exécutable enregistré et `--config=<fichier de l'opération>`). Sous Windows : aucune vérification fiable, aucun arrêt (limite connue). Les archives partielles et dossiers temporaires orphelins sont ensuite purgés.

**Annulation**
- `AbortController` → macOS/Linux `child.kill('SIGINT')`, SIGTERM après 10 s, SIGKILL après 20 s ; Windows `child.kill()`.
- Statut `cancelled`, `destState` `untouched` avant le restore, sinon `partial`. Le rapport liste les collections créées dans la destination. **Aucune suppression automatique.** Même traitement en cas d'échec.
- **Arrêt de l'application** pendant une opération (SIGINT / SIGTERM, fermeture confirmée de la fenêtre) : même arrêt des outils, mais statut `interrupted` (code `INTERRUPTED`, journal « Arrêt de l’application… »), jamais `cancelled` ; `destState` conservé. Seule une annulation demandée par l'utilisateur donne `cancelled`.

**« Même base physique » (`identity.ts`)**
- `ServerIdentity` à partir de `hello` : `setName`, `hosts` triés, `me`, `primary`, `topologyVersion.processId`, `electionId`, `msg==='isdbgrid'`.
- Noms d'hôtes résolus (SRV, puis `dns.lookup` A/AAAA), normalisés en `ip:port` (bouclage normalisé).
- Même serveur si : `processId` égal ; ou même `setName` et intersection non vide des hôtes résolus. La règle « même `setName` et même `electionId` » a été **abandonnée** après test (lot 1A) : deux replica sets distincts peuvent avoir le même `electionId`, qui dépend du mandat et non du cluster. La règle effective est décrite en tête de `src/server/engines/mongodb/identity.ts` (résultat `same` / `different` / `unknown`).
- Droits d'écriture : le rôle `readWrite` seul ne suffit pas, car il n'inclut pas `bypassDocumentValidation` exigé par la restauration ; l'interface doit conseiller d'ajouter `dbAdmin` ou `restore`.
- Si les noms de base sont égaux et que l'on ne peut pas **prouver** que les serveurs diffèrent, la migration est **refusée**. Même cluster avec un nom de destination différent : autorisé.

## G. Comparaison

1. **Rapide** (toujours) : listes de collections normalisées. Options (`capped`, `size`, `max`, `collation`, `timeseries`, `clusteredIndex`, `validator`, `validationLevel`, `validationAction`, `viewOn`, `pipeline`) sans `uuid`, clés triées. Index comparés sur `key`, `unique`, `sparse`, `partialFilterExpression`, `expireAfterSeconds`, `collation`, `weights`… ; `v` et `ns` ignorés. Comptes par `countDocuments({})`. Si tout correspond, `identical` reste `null` (« métadonnées identiques, contenu non vérifié ») : des comptes égaux ne prouvent rien.
2. **Hash** (optionnel, jamais choisi d'office) : `dbHash {collections:[…]}` des deux côtés, avec `maxTimeMS` = 60 s (`compare/dbHash.ts`). Égal ⇒ contenu identique. Différent, indisponible ou délai dépassé ⇒ mode approfondi pour cette collection. `dbHash` prend un verrou partagé sur la base (mesure : voir F, étape 2) : l'interface affiche un avertissement au niveau `hash`, y compris dans Compare (`VerifyLevelPicker.tsx`). Le niveau par défaut de l'assistant de migration est `deep`.
3. **Approfondi** (optionnel) : jointure par fusion en flux.
   - Deux curseurs `find({}, {raw:true}).sort({_id:1}).hint({_id:1}).collation({locale:'simple'})`, `batchSize 1000`, `secondaryPreferred` ; mémoire en O(lot).
   - Avancement selon `bsonOrder.ts` (ordre canonique BSON).
   - `_id` égaux : comparaison des `Buffer` (strict : types BSON et ordre des champs), chemins de champs différents en option. `_id` plus petit d'un côté : manquant de l'autre.
   - Compteurs exhaustifs, `deepCompareSampleLimit` échantillons gardés (1 000 par défaut).
   - Les rapports n'exportent que les `_id` en EJSON et les chemins de champs, **jamais les valeurs**.
   - Annulable entre deux lots.

## H. Risques et limites

> Ces limites sont reprises dans [securite.md](securite.md#limites-connues).

- Pas de cohérence instantanée : `--oplog` ne fonctionne qu'avec un dump de toute l'instance. Les écritures concurrentes sont détectées, pas empêchées ; une fois détectées, la vérification échoue à tous les niveaux (voir F, étape 5).
- Le secret de session ne couvre pas un programme du même compte qui lit l'environnement du processus ou le stockage du navigateur.
- Non migrés : utilisateurs et rôles ; index Atlas Search / Vector Search ; triggers et fonctions Atlas ; clés de partitionnement ; collections Queryable Encryption.
- `--bypassDocumentValidation` restaure tels quels des documents qui ne respectent pas le validateur actuel (fidélité voulue).
- Format de progression des outils non garanti d'une version à l'autre : en cas de doute, affichage indéterminé.
- Repli en session : identifiants perdus à l'arrêt. Sous Windows, 0600 dépend des ACL du profil.
- Une archive complète est stockée par migration. Sauvegardes locales non chiffrées.
- `node:sqlite` encore marqué expérimental.
- Atlas : liste d'accès IP et certains droits illisibles (warn).

**Garde-fous complémentaires (revue de sécurité du 2026-12-10)**

- Connexions (`engines/mongodb/transport.ts`, `api/connections/_lib/service.ts`) : `authMechanism=PLAIN` sans TLS refusé hors hôte local (`INSECURE_AUTH`) ; avertissement si TLS est désactivé vers un hôte distant ; changer l'adresse d'une connexion fait oublier le mot de passe enregistré, sauf `keepPassword` (case « Keep the saved password for the new address »).
- Restauration (`backup/restoreService.ts`, `validation/toolNames.ts`) : espaces de noms `system.*` (dont `system.js`) jamais restaurés (contrôle `archive.namespaces`) ; avertissement `archive.serverJavaScript` si des vues ou validateurs contiennent `$function`, `$where` ou `$accumulator` ; contrôle à blanc valable 24 h (`DRY_RUN_EXPIRED`), périmé si le profil de destination change (`PLAN_STALE`).
- Archives importées (`backup/archiveInspect.ts`) : au plus 10 000 espaces de noms, nom `base.collection` ≤ 255 octets, 64 Mio de métadonnées ; au-delà, refus.
- Dossier des sauvegardes (`security/fsPerms.ts`, `config/settings.ts`) : droits modifiés seulement sur les dossiers créés par l'application ; dossier existant accessible à d'autres utilisateurs ou à un autre propriétaire refusé ; racine, dossier personnel et dossiers système refusés ; avertissement pour un dossier synchronisé (iCloud Drive, Dropbox, OneDrive, Google Drive).
- Export CSV (`reports/export.ts`) : toutes les cellules entre guillemets, listes séparées par ` | `, cellules débutant par `=`, `+`, `-`, `@`, tabulation ou retour chariot préfixées d'une apostrophe.

## H bis. Application de bureau Electron (ajout du 2026-12-10, demandé par l'utilisateur)

L'application est livrable comme application de bureau Electron (45.7.0, `package.json`), en plus du mode navigateur (`npm start`) qui reste disponible.

- `next.config.ts` : `output: 'standalone'`. `npm start` et Electron lancent tous deux `.next/standalone/server.js` (préparé par `scripts/build.mjs` et `scripts/standalone.mjs`) ; `next start` n'est plus utilisé.
- `electron/main.ts` (TypeScript compilé par `tsc -p electron/tsconfig.json` en modules ES « NodeNext » vers `dist-electron/`, dossier disjoint de `src/`) :
  1. **dossier de données** : le même que le mode navigateur (`electron/dataDir.ts`, cohérence avec `config/paths.ts` vérifiée par un test unitaire), pas `app.getPath('userData')` par défaut ; les données Chromium sont placées à part dans `<dossier>/Electron`. `DATABRIDGE_DATA_DIR` (absolu) a priorité ;
  2. **instance unique** (`requestSingleInstanceLock`) ; si un serveur en mode navigateur répond sur 4477 avec le même dossier de données, une boîte de dialogue propose de quitter ou de démarrer quand même ;
  3. choisit le port (`DATABRIDGE_PORT` imposé, erreur s'il est occupé ; sinon 4477 s'il est libre, sinon un port libre) ;
  4. génère le **secret de session** (voir E.2) et lance le serveur autonome dans un `utilityProcess` Electron (`electron/server.ts`, `serverEntry.ts` ; le Node d'Electron, pas celui du système) avec `HOSTNAME=127.0.0.1`, `PORT`, `DATABRIDGE_PORT`, `DATABRIDGE_DATA_DIR`, `DATABRIDGE_SESSION_SECRET`, `DATABRIDGE_DESKTOP=1`, `NODE_ENV=production` ; `NODE_OPTIONS`, `ELECTRON_RUN_AS_NODE` et tout `DATABRIDGE_SESSION_SECRET` / `DATABRIDGE_DESKTOP` hérités ne sont jamais transmis. `serverEntry.ts` refuse de charger le serveur si `HOSTNAME` n'est pas local ;
  5. attend que le serveur réponde (`/api/health`, avec le cookie ; sans cookie la réponse ne contient que le statut), **pose le cookie de session dans la session Electron** (`httpOnly`, `sameSite: strict`) puis affiche une `BrowserWindow` sur `http://127.0.0.1:<port>` ;
  6. à la fermeture : confirmation si des opérations tournent, arrêt propre du serveur (opérations arrêtées au statut `interrupted`, cf. F), puis sortie. SIGINT / SIGTERM sont convertis en demande de fermeture.
- Mode développement (`npm run desktop:dev`) : `scripts/desktop-dev.mjs` génère le secret, lance `next dev` (Node du système, avec `DATABRIDGE_SESSION_SECRET` et `DATABRIDGE_DESKTOP=1`) et Electron avec `DATABRIDGE_DESKTOP_DEV_URL` et le même secret ; Electron ne lance alors aucun serveur. `DATABRIDGE_DESKTOP_DEV_URL` est ignorée par l'application empaquetée.
- **Mode masqué `DATABRIDGE_HEADLESS=1`** (vérifications automatisées uniquement, **hors application empaquetée** : sans effet si `app.isPackaged`) : fenêtre jamais affichée ni activée, pas d'icône dans le Dock, aucune boîte de dialogue (la confirmation de fermeture est acceptée et journalisée, un conflit de dossier fait quitter). `DATABRIDGE_HEADLESS_CAPTURE=<chemin absolu .png>` : capture de la page (même restriction).
- Variables internes recensées : `DATABRIDGE_SESSION_SECRET`, `DATABRIDGE_DESKTOP`, `DATABRIDGE_APP_DIR`, `DATABRIDGE_DESKTOP_DEV_URL` (positionnées par les scripts et Electron, jamais par l'utilisateur).
- Sécurité de la fenêtre : `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, pas de preload ; `electron/security.ts` refuse toute navigation ou ouverture de fenêtre hors de l'origine locale et n'accorde aucune permission web. Fusibles Electron (`electron-builder.json`) : `runAsNode` et `enableNodeOptionsEnvironmentVariable` et `enableNodeCliInspectArguments` désactivés, `onlyLoadAppFromAsar` activé. Le fusible de chiffrement des cookies (`enableCookieEncryption`) est **désactivé** (`electron-builder.json`). Le jeton anti-CSRF passe par une balise `<meta>` et un en-tête ; le cookie de session de lancement, lui, est posé par Electron sans date d'expiration : c'est un cookie de session, que Chromium n'écrit pas sur disque. **Vérifié le 2026-12-10** (Electron non empaqueté, mode masqué, dossier de données temporaire) : page chargée avec le cookie, mais table `cookies` du fichier `<dossier de données>/Electron/Cookies` vide et aucune occurrence de `dbx_session` dans le profil, après plus de 30 s de fonctionnement (délai d'écriture de Chromium) puis après l'arrêt. Le fusible désactivé n'apporte pas de chiffrement : ne jamais ajouter de date d'expiration à ce cookie. Le thème (clair/sombre) utilise aussi un cookie.
- La protection HTTP (E), secret de session compris, reste obligatoire : le serveur local reste joignable par les autres programmes de la machine, qui n'ont pas le cookie.
- Version d'Electron : le Node embarqué doit être ≥ 22.13 (pour `node:sqlite`). **[À VÉRIFIER]** que `node:sqlite` et `@napi-rs/keyring` se chargent bien dans le `utilityProcess` empaqueté sur Windows et Linux (non testés) ; sur macOS, non confirmé par cette révision de la documentation.
- Outils MongoDB : non embarqués ; `toolLocator` les cherche comme en mode navigateur (attention : une application lancée depuis le Finder n'hérite pas du PATH du shell, d'où les chemins `/opt/homebrew/bin` et `/usr/local/bin` et le réglage `toolsDir`).
- Empaquetage : `electron-builder` (`npm run dist` = `build` + `build:electron` + `electron-builder --publish never`, sortie dans `release/`). Cibles : macOS `dmg` + `zip`, Windows `nsis`, Linux `AppImage` + `deb`. **Le serveur autonome est copié dans `<Resources>/server` par `scripts/after-pack.mjs`** (`extraResources` écarte les dossiers `node_modules`, indispensables au serveur). Le crochet **refuse l'empaquetage croisé** (plateforme ou architecture différentes de la machine de build : les modules natifs, dont le coffre du système, viennent de cette machine).
- Signature : **non signé**. Sur macOS, signature ad hoc (`identity: "-"`, `hardenedRuntime: false`), pas de notarisation : Gatekeeper bloquera l'application sur une autre machine. **Politique de diffusion :** seuls les installeurs construits par GitHub Actions (`.github/workflows/release.yml`, étiquette `vX.Y.Z`) sont publiés, avec `SHA256SUMS.txt` et une attestation de provenance, dans une version GitHub créée en brouillon. Sans secrets de signature, macOS reste en signature ad hoc (Gatekeeper bloque le premier lancement) et Windows non signé (avertissement SmartScreen) ; avec les secrets `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` et `APPLE_TEAM_ID`, la CI signe par Developer ID (runtime renforcé) et notarise. Windows et Linux : expérimentaux, jamais testés.
- Scripts : `npm run desktop:dev` (Next dev + Electron), `npm run desktop` (build + Electron), `npm run dist` (installeur de l'OS courant).

## I. Ordre de construction

- **Lot 0** : projet, TS strict, ESLint, Tailwind, shadcn ; `server/types/*`, `validation/*`, `runtime.ts`, `config/paths.ts`, `http/*`, `proxy.ts`, `security/*`, `history/*`, `operations/{registry,eventBus,progress}.ts`, `lib/client/*` ; tests guard, redact, names. Contrats figés à la fin.
- **Lot 1** (parallèle, fichiers disjoints) : A connexions (`secrets/*`, `engines/mongodb/{uri,clientPool,identity,privileges,versions,explorer,errorMapper}.ts`, `engines/registry.ts`, `api/connections/**`) ; B processus (`process/**`, fixtures, test de la liste noire) ; C UI de base (layout, connexions, explorateur, réglages, `api/system/tools`, `api/settings`).
- **Lot 2** (parallèle) : D `backup/**`, `api/backups/**`, `api/restores/**` ; E `migration/**`, `engines/mongodb/{fingerprint,sourceWatcher,MongoEngine}.ts`, `api/migrations/**` ; F `compare/**`, `reports/**`, `api/compare`, `api/reports/**` ; G composants et pages migration / opérations / sauvegardes / restauration / comparaison.
- **Lot 3** : `api/operations/**`, `api/dashboard`, pages Activity et Overview, `instrumentation.ts`, README. (Les tests e2e et les fichiers `docker/` prévus à l'origine n'ont pas été réalisés.)

**Tests obligatoires**
- Les helpers refusent toute URI hors bouclage et utilisent des bases `dbx_test_<random>`, supprimées uniquement par le helper, jamais par l'application.
- Immuabilité de la source : S0 et S1 identiques (options, index, comptes ; `dbHash` seulement si `hashSource`) et zéro événement de change stream pendant migration, sauvegarde et comparaison.
- Refus : destination non vide, même base (y compris `localhost` contre `127.0.0.1`), `--drop` impossible.
- Annulation : destination signalée `partial`, non supprimée.
- Mot de passe absent des logs, de SQLite, des réponses API et des arguments lancés.
- Fichier de config supprimé après succès, échec et annulation.
- Double soumission : un seul `opId`.
