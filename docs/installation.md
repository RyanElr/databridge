# Installation et démarrage

Ce document détaille le téléchargement, les prérequis, l'installation des MongoDB Database Tools, le lancement de l'application et les variables d'environnement. Retour à la [présentation](../README.md).

> Contenu repris de l'ancien README, à jour au 2026-12-10 (version 0.1.0), rédigé à partir du code du dépôt (`package.json`, `scripts/`, `electron/`, `src/`, `tests/`). Les points non confirmés sont marqués « À vérifier ».

## Télécharger et vérifier les installeurs

Les installeurs sont publiés sur la page des versions : **<https://github.com/RyanElr/databridge/releases/latest>**.

| Système | Fichiers | État |
|---|---|---|
| macOS (Apple silicon) | `DataBridge-<version>-mac-arm64.dmg`, `DataBridge-<version>-mac-arm64.zip` | Application essayée sur macOS Apple silicon (construction locale) ; installeur de la CI à confirmer |
| macOS (Intel) | `DataBridge-<version>-mac-x64.dmg`, `DataBridge-<version>-mac-x64.zip` | **Expérimental**, jamais testé |
| Windows (x64) | `DataBridge-<version>-win-x64.exe` (installeur NSIS) | **Expérimental**, jamais testé |
| Linux (x64) | `DataBridge-<version>-linux-<arch>.AppImage`, `DataBridge-<version>-linux-<arch>.deb` | **Expérimental**, jamais testé |

Ces fichiers sont construits par GitHub Actions (`.github/workflows/release.yml`) à partir de l'étiquette de version, jamais sur un poste personnel. À savoir avant d'installer :

- **Les MongoDB Database Tools ne sont pas inclus.** Installez `mongodump` et `mongorestore` séparément, voir [Installer les MongoDB Database Tools](#installer-les-mongodb-database-tools).
- **macOS : application non signée par un certificat Developer ID et non notarisée** (signature « ad hoc »). Gatekeeper bloque donc le premier lancement. Si vous faites confiance au fichier téléchargé (sommes SHA-256 vérifiées) : essayez d'ouvrir l'application une fois, fermez l'alerte, puis ouvrez **Réglages Système > Confidentialité et sécurité** et cliquez **« Ouvrir quand même »** en face de DataBridge, puis confirmez. Depuis macOS 15 (Sequoia), le clic droit > Ouvrir ne suffit plus ; sur les versions antérieures, il propose aussi « Ouvrir ». Ne désactivez pas Gatekeeper et ne retirez pas l'attribut de quarantaine en ligne de commande : si macOS indique que l'application est « endommagée », ne contournez pas l'alerte, supprimez le fichier et signalez-le dans les tickets du dépôt.
- **Windows : installeur non signé.** Microsoft Defender SmartScreen affiche un avertissement (« Windows a protégé votre ordinateur ») ; « Informations complémentaires » puis « Exécuter quand même » permet de poursuivre si vous avez vérifié la somme SHA-256. Si Smart App Control est actif, il peut bloquer l'installeur sans proposer de le lancer.
- **Windows et Linux sont expérimentaux** : ces installeurs sont construits automatiquement mais n'ont jamais été testés. Signalez les problèmes rencontrés.
- **Risque réel d'un binaire non signé** : rien ne garantit, au-delà des sommes SHA-256 publiées avec la version, que le fichier est bien celui construit par la CI de ce dépôt. Téléchargez uniquement depuis la page des versions ci-dessus et vérifiez la somme avant d'installer. L'application manipule vos identifiants de bases de données : n'installez pas une copie obtenue ailleurs.

**Vérifier les sommes SHA-256.** Chaque version publie un fichier `SHA256SUMS.txt`. Placez-le dans le dossier des fichiers téléchargés, puis :

```bash
# macOS
shasum -a 256 --check --ignore-missing SHA256SUMS.txt
# Linux
sha256sum --check --ignore-missing SHA256SUMS.txt
```

```powershell
# Windows (PowerShell) : comparer la valeur affichée à la ligne correspondante de SHA256SUMS.txt
Get-FileHash .\DataBridge-<version>-win-x64.exe -Algorithm SHA256
```

Chaque ligne attendue doit afficher `OK`. Une différence : n'installez pas le fichier.

## Prérequis

| Élément | Version | Remarque |
|---|---|---|
| Node.js | 22.13 ou plus (`engines` de `package.json`) | Le projet a été développé sous Node 23.11, qui n'est plus maintenu : installez **Node 24 LTS**. Node 22.13 minimum est exigé parce que l'historique utilise le module intégré `node:sqlite`. |
| npm | Celui fourni avec Node | Les dépendances sont épinglées dans `package-lock.json`. |
| MongoDB Database Tools | 100.9 minimum (testé avec 100.16.1) | **Non embarqués** : à installer séparément, voir [la section dédiée](#installer-les-mongodb-database-tools). |
| Accès réseau | | Vers les serveurs MongoDB à migrer. L'application elle-même n'écoute que sur 127.0.0.1. |

Pour construire l'installeur de bureau, il faut en plus un système identique à celui de la cible (pas d'empaquetage croisé), voir [Construire l'installeur](developpement.md#construire-linstalleur).

## Installation depuis les sources

Depuis la racine du projet :

```bash
node --version      # doit afficher v22.13 ou plus, idéalement v24.x
npm install
```

Vérification : `npm run typecheck` doit se terminer sans erreur.

## Installer les MongoDB Database Tools

L'application a besoin de `mongodump` et `mongorestore`, en version 100.9 ou plus récente. Elle ne les installe pas et ne les embarque pas.

### macOS

Méthode recommandée, sans Homebrew ni Xcode :

1. Téléchargez l'archive macOS (`.zip`) depuis la [page officielle des MongoDB Database Tools](https://www.mongodb.com/try/download/database-tools), en `arm64` (Apple Silicon) ou `x86_64` (Intel).
2. Décompressez-la : elle contient un dossier `bin` avec `mongodump` et `mongorestore`.
3. Dans l'application, indiquez ce dossier `bin` dans **Réglages > Dossier des outils MongoDB**.

Autre possibilité, avec Homebrew :

```bash
brew tap mongodb/brew
brew install mongodb-database-tools
mongodump --version
```

> ⚠️ Homebrew peut exiger d'approuver la formule (`brew trust --formula mongodb/brew/mongodb-database-tools`) puis une version récente de Xcode (constaté sur un Mac en décembre 2026). Si c'est le cas, utilisez l'archive officielle ci-dessus : elle n'a besoin ni de Homebrew ni de Xcode.

### Windows

Dans PowerShell :

```powershell
winget install MongoDB.DatabaseTools
```

Ou téléchargez l'installeur MSI officiel. Le dossier habituel est `C:\Program Files\MongoDB\Tools\100\bin`.

> ⚠️ À vérifier : l'installation sous Windows n'a pas été testée dans ce projet (seul macOS l'a été).

### Linux

Téléchargez le paquet `mongodb-database-tools` correspondant à votre distribution (`.deb` pour Debian/Ubuntu, `.rpm` pour RHEL/Fedora) sur la page officielle, puis :

```bash
sudo apt install ./mongodb-database-tools-*.deb     # Debian / Ubuntu
sudo dnf install ./mongodb-database-tools-*.rpm     # RHEL / Fedora
mongodump --version
```

> ⚠️ À vérifier : non testé sous Linux.

Page officielle de téléchargement : <https://www.mongodb.com/try/download/database-tools>

### Détection automatique

L'application cherche `mongodump` et `mongorestore` dans cet ordre (résultat gardé en cache, recalculé si le réglage ou `PATH` change) (`src/server/process/toolLocator.ts`) et retient le premier dossier qui contient un outil dont `--version` répond 100.9 ou plus :

1. le réglage **Dossier des outils MongoDB** (Réglages > Dossiers) ;
2. la variable d'environnement `DATABRIDGE_TOOLS_DIR` ;
3. chaque dossier **absolu** de la variable `PATH` (voir les exclusions ci-dessous) ;
4. les dossiers usuels : `/opt/homebrew/bin` et `/usr/local/bin` (macOS), `/usr/bin` et `/usr/local/bin` (Linux), `C:\Program Files\MongoDB\Tools\100\bin` (Windows).

Entrées de `PATH` ignorées : les entrées relatives (`.`, vide…), celles qui contiennent un segment `node_modules` (npm y ajoute `node_modules/.bin`) et celles situées dans le dossier de l'application. Seuls le réglage et `DATABRIDGE_TOOLS_DIR` peuvent désigner un tel dossier. **Conséquence pratique : des outils placés dans un dossier du projet doivent être désignés explicitement** (réglage ou `DATABRIDGE_TOOLS_DIR`). Le lanceur `scripts/run-next.mjs` nettoie aussi `PATH` de la même façon pour le serveur qu'il démarre et lui transmet `DATABRIDGE_APP_DIR`.

Un binaire n'est retenu que s'il est un fichier ordinaire exécutable, appartenant à l'utilisateur courant ou à root, et non modifiable par le groupe ni par les autres (le fichier comme le dossier qui le contient, sous macOS et Linux). Sinon il est rejeté et la raison s'affiche dans Réglages (`src/server/process/toolLocator.ts`).

Le résultat s'affiche dans Réglages (carte « Outils MongoDB ») : chemin, version et origine de chaque outil, ou la raison du rejet (introuvable, version trop ancienne, version illisible).

**Attention : application lancée depuis le Finder.** Une application ouverte par double-clic n'hérite pas du `PATH` de votre terminal. Si les outils sont dans un dossier hors des emplacements usuels, renseignez leur dossier dans Réglages > Dossiers > **Dossier des outils MongoDB** (chemin absolu, par exemple `/opt/homebrew/bin`).

## Démarrer l'application

Deux modes. **Lancez toujours l'application par les scripts npm** (`npm start`, `npm run dev`, `npm run desktop`…) : ils fixent `HOSTNAME=127.0.0.1` et préparent l'environnement. Les deux modes utilisent le même dossier de données (voir [Où sont les données](depannage.md#où-sont-les-données)). Ne lancez pas les deux en même temps : l'application de bureau le détecte et vous le signale, car deux serveurs sur le même dossier peuvent marquer les opérations de l'autre comme interrompues.

### Mode navigateur

```bash
npm run build
npm start
```

Le navigateur **n'est pas ouvert automatiquement**. Au démarrage, le terminal affiche un **lien d'amorçage à usage unique** :

```text
DataBridge: open this single-use sign-in link in your browser
http://127.0.0.1:4477/auth?k=…
```

Ouvrez ce lien dans votre navigateur : l'application pose un cookie de session (`HttpOnly`, `SameSite=Strict`, sans date d'expiration) puis vous redirige vers l'accueil. Le lien consommé ne fonctionne plus.

- **Sans ce cookie, toutes les pages et toute l'API répondent 401**, avec une page qui explique quoi faire. `GET /api/health` est la seule exception : sans cookie, il ne renvoie que `{ status: "ok" }`.
- Lien perdu ou déjà utilisé : demandez une page sans cookie (par exemple <http://127.0.0.1:4477>) ; un nouveau lien est réaffiché dans le terminal (au plus une fois toutes les 10 secondes). Redémarrer l'application en affiche aussi un nouveau, et change le secret de session.
- Le cookie est propre au port (`dbx_session_<port>`) : deux instances sur des ports différents ne se gênent pas.
- Le port par défaut est 4477. Pour en changer : `DATABRIDGE_PORT=4500 npm start`.
- `npm start` exige un build préalable (`npm run build`) et le dit sinon.
- Arrêt : `Ctrl+C` dans le terminal. Les opérations en cours sont arrêtées proprement (les outils reçoivent un signal d'arrêt, la destination partielle est conservée, jamais supprimée) et passent au statut **`interrupted`** (code `INTERRUPTED`, journal « Arrêt de l’application… »), pas `cancelled` : ce n'est pas vous qui les avez annulées.

Pourquoi ce lien : sans lui, tout programme ou tout autre compte de la machine pouvait joindre `127.0.0.1:4477`, lire la page et piloter l'application (donc vos connexions). Avec le secret de session, il faut en plus connaître le lien affiché dans **votre** terminal. Ce que cela ne couvre pas : un programme de **votre propre compte** capable de lire l'environnement du processus de l'application ou le stockage de votre navigateur (cookies) obtient aussi l'accès. Voir [Sécurité](securite.md).

Pour le développement avec rechargement à chaud : `npm run dev` (même adresse, même lien d'amorçage).

**Écoute réseau.** Le serveur n'écoute que sur la boucle locale. Si `HOSTNAME` est absent, vide ou n'est pas une adresse locale (`127.0.0.1`, `localhost`, `::1`), il **refuse de démarrer avant d'ouvrir le port** : la garde est insérée dans le `server.js` généré par `scripts/standalone.mjs` et, pour l'application de bureau, dans `electron/serverEntry.ts`. Il n'existe plus aucune variable pour lever ce refus.

### Mode bureau (Electron)

Application de bureau facultative : même interface dans une fenêtre dédiée, sans navigateur.

```bash
npm run desktop         # construit tout, puis ouvre la fenêtre
```

Cette commande enchaîne `npm run build`, `npm run build:electron` puis le lancement d'Electron (Electron 45.7.0). Pendant le développement : `npm run desktop:dev` (serveur de développement + fenêtre).

Fonctionnement (`electron/`) :

- le serveur Next tourne dans un processus Electron séparé sur `127.0.0.1`, port 4477 s'il est libre, sinon un port libre (avec `DATABRIDGE_PORT`, ce port est imposé et le démarrage échoue s'il est occupé) ;
- tout est automatique pour la session : Electron génère le secret, le transmet au serveur et pose le cookie dans sa fenêtre avant le premier chargement. Il n'y a pas de lien d'amorçage ;
- à la fermeture avec des opérations en cours, une confirmation est demandée ; confirmer arrête les opérations proprement (statut `interrupted`) ;
- une seule instance par dossier de données ;
- la fenêtre est isolée (`contextIsolation`, `sandbox`, pas d'accès Node) et refuse toute navigation hors de l'adresse locale.

## Variables d'environnement

Recensées par recherche de `DATABRIDGE_` dans le code.

| Variable | Rôle | Valeur par défaut |
|---|---|---|
| `DATABRIDGE_DATA_DIR` | Dossier de données (chemin **absolu**, sinon erreur). Positionnée par l'application de bureau. Les tests l'isolent par fichier. | Dossier propre au système (voir [Où sont les données](depannage.md#où-sont-les-données)) |
| `DATABRIDGE_PORT` | Port d'écoute. Les scripts lisent `DATABRIDGE_PORT`, puis `PORT`. En mode bureau, un port occupé fait échouer le démarrage. | `4477` |
| `DATABRIDGE_TOOLS_DIR` | Dossier contenant `mongodump` et `mongorestore` (deuxième dans l'ordre de recherche, après le réglage de l'interface). | Recherche automatique |
| `DATABRIDGE_IMPORT_MAX_BYTES` | Taille maximale d'une archive importée, en octets. | 50 Gio |
| `DATABRIDGE_SECRET_STORE` | `session` force le stockage des mots de passe en mémoire. `keyring` tente le coffre du système (utile surtout pour les tests, qui l'évitent par défaut). | Test du coffre du système au démarrage |
| `DATABRIDGE_HEADLESS` | `1` : mode masqué d'Electron pour des vérifications automatisées (aucune fenêtre ni boîte de dialogue). **N'agit que hors application empaquetée** (`electron/main.ts`). | |
| `DATABRIDGE_HEADLESS_CAPTURE` | Chemin absolu d'un `.png` où Electron enregistre une capture de la page (avec le mode masqué, donc hors application empaquetée). | |

Variables **internes** : positionnées par les scripts et par Electron, **ne les définissez pas vous-même**.

| Variable | Rôle |
|---|---|
| `DATABRIDGE_SESSION_SECRET` | Secret de session transmis par Electron (ou par `npm run desktop:dev`) au serveur ; le serveur en génère un lui-même en mode navigateur. Les outils MongoDB ne reçoivent aucune variable `DATABRIDGE_*`. |
| `DATABRIDGE_DESKTOP` | `1` : session de l'application de bureau (cookie posé par Electron, pas de lien d'amorçage). Positionnée par `electron/server.ts` et `scripts/desktop-dev.mjs`. |
| `DATABRIDGE_APP_DIR` | Dossier de l'application, positionné par `scripts/run-next.mjs` : sert à ignorer les entrées de `PATH` situées dans le projet lors de la recherche des outils. |
| `DATABRIDGE_DESKTOP_DEV_URL` | Adresse du serveur de développement, positionnée par `npm run desktop:dev` (ignorée par l'application empaquetée). |

Variables **de test** (jamais utilisées par l'application elle-même) :

| Variable | Rôle |
|---|---|
| `DATABRIDGE_REQUIRE_TOOLS` | `1` : les tests des outils **échouent** si `mongodump` / `mongorestore` manquent (sinon ils sont marqués « SKIPPED »). |
| `DATABRIDGE_TEST_MONGOD_VERSION` | Version du binaire `mongod` en cache à utiliser (défaut `8.3.16`). |

> `DATABRIDGE_SECRET` apparaît seulement dans `tests/unit/runner.test.ts`, comme valeur factice pour vérifier que les outils ne reçoivent aucune variable `DATABRIDGE_*` : ce n'est pas une variable de l'application.

Variables de Next.js et du système utilisées : `HOSTNAME` (forcée à `127.0.0.1` par les scripts), `PORT`, `NEXT_TELEMETRY_DISABLED=1` (télémétrie coupée par les scripts), `APPDATA` (Windows), `XDG_DATA_HOME` (Linux).
