# Développement

Ce document est destiné aux contributeurs : scripts npm, structure du code, tests, intégration continue, publication et construction de l'installeur. Voir aussi [CONTRIBUTING.md](../CONTRIBUTING.md) et [ARCHITECTURE.md](ARCHITECTURE.md). Retour à la [présentation](../README.md).

## Scripts npm

| Commande | Rôle |
|---|---|
| `npm run dev` | Serveur de développement sur 127.0.0.1:4477 (rechargement à chaud). |
| `npm run build` | Compilation de production, puis préparation du serveur autonome `.next/standalone`. |
| `npm start` | Lance le serveur de production (après `npm run build`). N'ouvre pas le navigateur. |
| `npm run build:electron` | Compile le processus principal Electron (`electron/` vers `dist-electron/`). |
| `npm run desktop:dev` | Serveur de développement + fenêtre Electron. |
| `npm run desktop` | `build` + `build:electron`, puis ouvre l'application de bureau. |
| `npm run dist` | `build` + `build:electron`, puis construit l'installeur dans `release/` (`electron-builder`, sans publication). |
| `npm run lint` | ESLint sur le projet. |
| `npm run typecheck` | Vérification TypeScript (application, puis `electron/`). |
| `npm test` | Tests unitaires (`tests/unit`) et tests des outils (`tests/tools`). |
| `npm run test:integration` | Tests d'intégration sur des instances MongoDB locales jetables. |
| `npm run test:all` | `npm test` puis `npm run test:integration`. |

## Structure du projet

```text
src/app/            Pages (App Router) : (shell)/ pour les écrans, api/ pour les routes
src/components/     Composants (ui/ = shadcn, puis un dossier par écran)
src/lib/            Code côté navigateur (client/), thème, utilitaires
src/server/         Tout le code serveur
  config/           Dossiers de données et réglages
  engines/          Abstraction DatabaseEngine, registre, implémentation MongoDB
  migration/        Contrôle à blanc, exécution, vérification
  backup/           Sauvegarde, import, restauration, inspection d'archive
  compare/          Comparaison rapide, hash, approfondie
  process/          Localisation et lancement de mongodump / mongorestore
  secrets/          Coffre du système et repli en mémoire
  history/          SQLite (connexions, opérations, journaux, rapports, réglages)
  http/, security/  Garde des requêtes, masquage des secrets, droits des fichiers
  operations/       Registre des opérations, verrous, événements, nettoyage au démarrage
electron/           Coque de bureau (processus principal, fenêtre, sécurité)
scripts/            Lanceurs npm, construction du serveur autonome, crochet d'empaquetage
tests/              unit/, integration/, tools/, helpers/, fixtures/
docs/ARCHITECTURE.md  Architecture de référence
```

Le serveur Next est construit en mode autonome (`output: 'standalone'`) : c'est ce serveur que lancent `npm start` et l'application de bureau. Détails et choix techniques : [ARCHITECTURE.md](ARCHITECTURE.md).

## Tests

- **Unitaires** (`npm test`) : 454 tests au 2026-12-10. Ils incluent `tests/tools`, qui exécute les vrais `mongodump` / `mongorestore` ; sans ces outils, cette suite est marquée « SKIPPED (outils absents) » (ou échoue avec `DATABRIDGE_REQUIRE_TOOLS=1`).
- **Intégration** (`npm run test:integration`) : 70 tests au 2026-12-10, sur des replica sets MongoDB locaux jetables (`mongodb-memory-server`). Par défaut, le téléchargement du binaire `mongod` est **interdit** pendant les tests : il doit déjà se trouver dans le cache (`node_modules/.cache/mongodb-memory-server`, version 8.3.16 par défaut). `MONGOMS_RUNTIME_DOWNLOAD=true` autorise explicitement ce téléchargement (c'est ce que fait la tâche d'intégration de la CI).
- Chaque test reçoit son propre `DATABRIDGE_DATA_DIR` temporaire : vos vraies données ne sont jamais touchées. Les assistants de test refusent toute adresse hors `127.0.0.1` et créent des bases `dbx_test_<aléatoire>`.

> ⚠️ À vérifier : premier remplissage du cache avec `MONGOMS_RUNTIME_DOWNLOAD=true npm run test:integration` (accès réseau nécessaire), procédure non rejouée sur un poste vierge. Les tests qui exigent `mongodump` / `mongorestore` sont ignorés (« SKIPPED (outils absents) ») si ces outils sont introuvables.

Il n'existe pas de tests de bout en bout du navigateur ni de test automatisé contre un vrai cluster Atlas.

Les variables d'environnement propres aux tests sont décrites dans [Variables d'environnement](installation.md#variables-denvironnement).

## Intégration continue et publication

- `.github/workflows/ci.yml` : à chaque push et *pull request*, sur Ubuntu avec Node 22 et 24 : `npm ci`, lint, types, tests unitaires (les suites qui exigent `mongodump` / `mongorestore` y sont ignorées, faute d'outils sur le runner) et construction. Les tests d'intégration forment une tâche séparée, **non bloquante**, qui télécharge `mongod`.
- `.github/workflows/release.yml` : sur une étiquette `vX.Y.Z` égale à la version de `package.json`, un runner par cible (macOS arm64 et x64, Windows x64, Linux x64), contrôle qu'aucun chemin de construction ou de dossier personnel ne reste dans l'application (`scripts/check-artifact-paths.mjs`), attestation de provenance, `SHA256SUMS.txt`, puis version GitHub en **brouillon**.
- Signature macOS facultative : secrets `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` (configuration produite par `scripts/ci-builder-config.mjs`). Sans eux : signature ad hoc.

## Construire l'installeur

```bash
npm run dist
```

Cette commande construit l'application (`npm run build`, `npm run build:electron`) puis lance `electron-builder`. Les fichiers sont écrits dans `release/`. Formats configurés (`electron-builder.json`) : macOS `dmg` et `zip`, Windows `nsis`, Linux `AppImage` et `deb`. La commande ne publie rien (`--publish never`).

Les installeurs diffusés sont construits par GitHub Actions (`.github/workflows/release.yml`) lorsqu'une étiquette `vX.Y.Z` est poussée : un runner par système et par architecture, sommes SHA-256 (`SHA256SUMS.txt`), attestation de provenance, puis une version GitHub créée en **brouillon** et publiée à la main après relecture. Si les secrets de signature Apple sont configurés dans le dépôt, l'application macOS est signée par un certificat Developer ID et notarisée ; sinon elle reste signée « ad hoc ».

Limites à connaître :

- **Pas d'empaquetage croisé** : l'installeur se construit sur le système qui sera sa cible, avec la même architecture (`scripts/after-pack.mjs` refuse sinon). Les modules natifs du serveur (coffre du système) viennent de la machine de build.
- **Installeur non signé par défaut.** Sur macOS, sans les secrets de signature, la signature est « ad hoc » (`identity: "-"`), sans runtime renforcé (`hardenedRuntime: false`) ni notarisation : Gatekeeper bloque le premier lancement sur toute autre machine (procédure dans [Télécharger et vérifier les installeurs](installation.md#télécharger-et-vérifier-les-installeurs)). Sous Windows, SmartScreen avertit. Ne diffusez pas un installeur construit sur votre poste : seuls ceux de la CI, accompagnés de leurs sommes SHA-256, sont publiés.
- **Windows et Linux n'ont jamais été testés.** Seule l'application macOS (Apple silicon) a été construite et essayée.
- Les MongoDB Database Tools ne sont pas inclus dans l'installeur.

## Ajouter un autre moteur de base de données

Le code d'accès aux bases passe par l'interface `DatabaseEngine` (`src/server/types/engine.ts`), enregistrée dans `src/server/engines/registry.ts`. MongoDB est la seule implémentation (`src/server/engines/mongodb/`). **PostgreSQL, MySQL et Redis ne sont pas implémentés.**

Pour en ajouter un, il faudrait implémenter l'interface pour le nouveau moteur (`open` pour une session de lecture, et les fournisseurs `migration`, `backup` et `compare`), puis l'enregistrer dans le registre. Les services (validation, contrôle à blanc enregistré, verrous, idempotence, file d'attente) sont indépendants du moteur ; en revanche, la migration et la comparaison appellent encore directement leurs exécuteurs MongoDB ([ARCHITECTURE.md](ARCHITECTURE.md), section C). C'est donc un chantier de conception, pas un simple ajout.

> ⚠️ À vérifier : l'étendue exacte du travail pour un second moteur n'a pas été évaluée dans le code.
