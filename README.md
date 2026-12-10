# DataBridge

[![Licence : MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)

DataBridge est une application locale (macOS, Windows, Linux) pour gérer, migrer, dupliquer, sauvegarder, restaurer et comparer des bases MongoDB. C'est une alternative à MongoDB Compass, spécialisée dans le transfert d'une base vers une autre base ou un autre cluster.

L'interface et cette documentation sont en français.

Projet personnel open source sous licence [MIT](LICENSE). Aucune garantie : répétez toujours une opération sur une copie avant de l'appliquer à des données importantes.

> Documentation à jour au 2026-12-10 (version 0.1.0), rédigée à partir du code du dépôt (`package.json`, `scripts/`, `electron/`, `src/`, `tests/`). Les points non confirmés sont marqués « À vérifier ».

## Télécharger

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

## Sommaire

0. [Télécharger](#télécharger)
1. [Fonctionnalités](#fonctionnalités)
2. [Prérequis](#prérequis)
3. [Installation](#installation)
4. [Installer les MongoDB Database Tools](#installer-les-mongodb-database-tools)
5. [Démarrer l'application](#démarrer-lapplication)
6. [Configurer les connexions](#configurer-les-connexions)
7. [Migrer une base](#migrer-une-base)
8. [Sauvegardes, restauration et comparaison](#sauvegardes-restauration-et-comparaison)
9. [Précautions de sécurité](#précautions-de-sécurité)
10. [Limites connues](#limites-connues)
11. [État de la vérification](#état-de-la-vérification)
12. [Que faire après un échec](#que-faire-après-un-échec)
13. [Variables d'environnement](#variables-denvironnement)
14. [Scripts npm](#scripts-npm)
15. [Développement](#développement)

## Fonctionnalités

| Écran (menu de gauche) | Rôle |
|---|---|
| Vue d'ensemble | Tableau de bord : statistiques tirées de l'historique local et des connexions. |
| Connexions | Enregistrer, tester, modifier et supprimer des connexions MongoDB (supprimer une connexion ne touche jamais à la base). |
| Explorateur | Parcourir les bases, collections, tailles et index d'une connexion, en lecture seule. |
| Migrations | Assistant en six étapes pour copier une base vers une **nouvelle** base, avec vérification. |
| Sauvegardes | Créer une sauvegarde, importer une archive, vérifier son intégrité (SHA-256), la télécharger ou supprimer le fichier. |
| Restauration | Restaurer une archive vers une **nouvelle** base, avec les mêmes garde-fous qu'une migration. |
| Comparaison | Comparer deux bases (rapide, empreinte ou approfondie), sans rien modifier. Le niveau hash lance `dbHash` sur les deux bases et affiche un avertissement. |
| Activité | Historique des opérations : progression, journal, rapports (export JSON, Markdown ou CSV). |
| Réglages | Dossier des outils MongoDB, dossier des sauvegardes, limites de concurrence, préférence de lecture, thème. |

Le moteur s'appuie sur `mongodump` et `mongorestore` (MongoDB Database Tools). L'historique est conservé dans une base SQLite locale.

MongoDB est le seul moteur implémenté. Voir [Ajouter un autre moteur](#ajouter-un-autre-moteur-de-base-de-données).

## Prérequis

| Élément | Version | Remarque |
|---|---|---|
| Node.js | 22.13 ou plus (`engines` de `package.json`) | Le projet a été développé sous Node 23.11, qui n'est plus maintenu : installez **Node 24 LTS**. Node 22.13 minimum est exigé parce que l'historique utilise le module intégré `node:sqlite`. |
| npm | Celui fourni avec Node | Les dépendances sont épinglées dans `package-lock.json`. |
| MongoDB Database Tools | 100.9 minimum (testé avec 100.16.1) | **Non embarqués** : à installer séparément, voir [la section dédiée](#installer-les-mongodb-database-tools). |
| Accès réseau | | Vers les serveurs MongoDB à migrer. L'application elle-même n'écoute que sur 127.0.0.1. |

Pour construire l'installeur de bureau, il faut en plus un système identique à celui de la cible (pas d'empaquetage croisé), voir [Construire l'installeur](#construire-linstalleur).

## Installation

Depuis la racine du projet :

```bash
node --version      # doit afficher v22.13 ou plus, idéalement v24.x
npm install
```

Vérification : `npm run typecheck` doit se terminer sans erreur.

## Installer les MongoDB Database Tools

L'application a besoin de `mongodump` et `mongorestore`, en version 100.9 ou plus récente. Elle ne les installe pas et ne les embarque pas.

### macOS

Avec Homebrew :

```bash
brew tap mongodb/brew
brew install mongodb-database-tools
mongodump --version
```

> ⚠️ Sur un Mac testé en décembre 2026, `brew install mongodb-database-tools` a exigé d'abord d'approuver la formule, puis un Xcode à jour :
>
> ```bash
> brew trust --formula mongodb/brew/mongodb-database-tools
> ```
>
> Ce comportement dépend de la version de Homebrew et de votre poste. Si Homebrew bloque, suivez le message qu'il affiche, ou téléchargez l'archive officielle (lien en bas de cette section).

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

Deux modes. **Lancez toujours l'application par les scripts npm** (`npm start`, `npm run dev`, `npm run desktop`…) : ils fixent `HOSTNAME=127.0.0.1` et préparent l'environnement. Les deux modes utilisent le même dossier de données (voir [Où sont les données](#où-sont-les-données)). Ne lancez pas les deux en même temps : l'application de bureau le détecte et vous le signale, car deux serveurs sur le même dossier peuvent marquer les opérations de l'autre comme interrompues.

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

Pourquoi ce lien : sans lui, tout programme ou tout autre compte de la machine pouvait joindre `127.0.0.1:4477`, lire la page et piloter l'application (donc vos connexions). Avec le secret de session, il faut en plus connaître le lien affiché dans **votre** terminal. Ce que cela ne couvre pas : un programme de **votre propre compte** capable de lire l'environnement du processus de l'application ou le stockage de votre navigateur (cookies) obtient aussi l'accès. Voir [Précautions de sécurité](#précautions-de-sécurité).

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

### Construire l'installeur

```bash
npm run dist
```

Cette commande construit l'application (`npm run build`, `npm run build:electron`) puis lance `electron-builder`. Les fichiers sont écrits dans `release/`. Formats configurés (`electron-builder.json`) : macOS `dmg` et `zip`, Windows `nsis`, Linux `AppImage` et `deb`. La commande ne publie rien (`--publish never`).

Les installeurs diffusés sont construits par GitHub Actions (`.github/workflows/release.yml`) lorsqu'une étiquette `vX.Y.Z` est poussée : un runner par système et par architecture, sommes SHA-256 (`SHA256SUMS.txt`), attestation de provenance, puis une version GitHub créée en **brouillon** et publiée à la main après relecture. Si les secrets de signature Apple sont configurés dans le dépôt, l'application macOS est signée par un certificat Developer ID et notarisée ; sinon elle reste signée « ad hoc ».

Limites à connaître :

- **Pas d'empaquetage croisé** : l'installeur se construit sur le système qui sera sa cible, avec la même architecture (`scripts/after-pack.mjs` refuse sinon). Les modules natifs du serveur (coffre du système) viennent de la machine de build.
- **Installeur non signé par défaut.** Sur macOS, sans les secrets de signature, la signature est « ad hoc » (`identity: "-"`), sans runtime renforcé (`hardenedRuntime: false`) ni notarisation : Gatekeeper bloque le premier lancement sur toute autre machine (procédure dans [Télécharger](#télécharger)). Sous Windows, SmartScreen avertit. Ne diffusez pas un installeur construit sur votre poste : seuls ceux de la CI, accompagnés de leurs sommes SHA-256, sont publiés.
- **Windows et Linux n'ont jamais été testés.** Seule l'application macOS (Apple silicon) a été construite et essayée.
- Les MongoDB Database Tools ne sont pas inclus dans l'installeur.

## Configurer les connexions

Écran **Connexions** > ajout d'une connexion. Deux modes de saisie.

### Chaîne de connexion (URI)

Collez une URI `mongodb://` ou `mongodb+srv://` :

```text
mongodb+srv://utilisateur@cluster.example.net/?retryWrites=true
mongodb://localhost:27017
```

Un mot de passe contenu dans l'URI est extrait et rangé à part : **le profil enregistré ne contient jamais de mot de passe**. Vous pouvez aussi le saisir dans le champ « Mot de passe ».

### Champs séparés

Schéma (`mongodb` ou `mongodb+srv`), hôtes (un par ligne, `hôte:port` ; un seul nom DNS sans port pour `mongodb+srv`), utilisateur, mot de passe, base d'authentification (souvent `admin`), mécanisme d'authentification, TLS et fichier d'autorité de certification, options (`clé=valeur`, une par ligne, par exemple `replicaSet=rs0`).

### Atlas et serveur local

- **Atlas** : utilisez l'URI `mongodb+srv://…` fournie par Atlas. Si la connexion expire, l'application suppose que votre adresse IP n'est pas dans la liste d'accès : dans Atlas, menu *Network Access*, ajoutez votre IP actuelle.
- **Local** : `mongodb://localhost:27017`, sans utilisateur si l'authentification est désactivée (l'application le signale, voir ci-dessous).
- **TLS** : un fichier CA personnalisé (PEM, chemin absolu) est accepté. Les options qui affaiblissent TLS (`tlsInsecure`, `tlsAllowInvalid…`) et celles qui contiennent un secret sont refusées : un certificat invalide n'est jamais accepté.
- **Authentification `PLAIN` sans TLS** (le mot de passe circulerait en clair) : refusée (erreur `INSECURE_AUTH`) sauf vers un hôte local (`localhost`, `127.0.0.0/8`, `::1`).
- **TLS désactivé vers un hôte distant** : autorisé, mais un avertissement s'affiche (et un contrôle d'avertissement au contrôle à blanc) : données et métadonnées circulent en clair sur le réseau (`src/server/engines/mongodb/transport.ts`).

### Caractères spéciaux dans le mot de passe

Le mot de passe peut contenir `@ : / ? # % & " '` ou un espace. Dans le champ « Mot de passe » ou dans les champs séparés, saisissez-le tel quel : l'application l'encode elle-même pour les outils. Dans une URI collée, un mot de passe non encodé est toléré (l'analyse se replie sur le dernier `@` suivi d'une liste d'hôtes valide) ; en cas de doute, encodez-le (`@` devient `%40`) ou utilisez le champ « Mot de passe ».

La gestion du mot de passe `p@ss:w/rd%#?&"'\ é` est couverte par les tests (par exemple `tests/unit/mongoUri.test.ts`, `tests/unit/redact.test.ts` et `tests/unit/toolConfigFile.test.ts`).

### Où est rangé le mot de passe

| Choix | Conséquence |
|---|---|
| **Coffre du système** (case « Enregistrer le mot de passe dans le trousseau du système ») | Trousseau macOS, gestionnaire d'identifiants Windows, Secret Service sous Linux (service `databridge`). Le mot de passe survit au redémarrage. Facultatif. Un mot de passe enregistré par une version précédente sous l'ancien nom du service est retrouvé automatiquement, puis recopié sous le nouveau nom. |
| Case décochée | Le mot de passe reste **en mémoire** et est perdu à l'arrêt de l'application. |
| Coffre indisponible | Au démarrage, l'application teste le coffre. S'il ne répond pas, elle **se replie sur la mémoire** et l'indique (pastille « Cette session »). |

**Modifier l'adresse d'une connexion** (hôtes, schéma ou URI) : le mot de passe enregistré est **oublié**, pour qu'il ne soit pas envoyé à un autre serveur sans que vous le sachiez. Cochez « Garder le mot de passe enregistré pour la nouvelle adresse » dans la fenêtre de modification pour le conserver (`src/app/api/connections/_lib/service.ts`, `ConnectionEditDialog.tsx`).

Dans tous les cas, le mot de passe n'est écrit ni dans SQLite, ni dans les journaux, ni dans les réponses de l'API, ni dans la ligne de commande des outils (il passe par un fichier de configuration temporaire en 0600, supprimé après chaque outil).

### Rôles MongoDB recommandés

| Côté | Rôle | Pourquoi |
|---|---|---|
| **Source** | `read` sur la base (compte **en lecture seule** recommandé) | L'application ne fait que lire. Si le compte source peut écrire, un avertissement s'affiche au contrôle à blanc. |
| **Destination** | `readWrite` **plus** `dbAdmin` (ou le rôle `restore`) sur la base | `readWrite` seul **ne suffit pas** : la restauration utilise `bypassDocumentValidation`, que ce rôle n'inclut pas. Le contrôle à blanc le détecte et bloque avec ce conseil. |

Sur Atlas, les droits du compte ne sont parfois pas lisibles : le contrôle à blanc affiche alors un avertissement (et non un échec), et les droits sont vérifiés pendant l'exécution.

Le bouton « Tester la connexion » vérifie la connexion, la version du serveur et son identité.

## Migrer une base

### Principe

Une migration copie une base (ou une sélection de collections) vers une **nouvelle base** vide, éventuellement sur un autre cluster. La base d'origine n'est jamais modifiée. Le nom de la destination peut être le même que celui de la source si le serveur est différent, ou un autre nom sur le même serveur.

### Les six étapes de l'assistant (Migrations > Nouvelle migration)

| # | Étape | Ce que vous faites |
|---|---|---|
| 1 | Choisir la source | Choisir la connexion et la base source. Les bases système (`admin`, `local`, `config`) sont refusées. |
| 2 | Choisir la destination | Choisir la connexion et le **nom de la nouvelle base**. L'assistant signale si elle existe déjà et n'est pas vide. |
| 3 | Choisir les collections | Toutes les collections, ou une sélection. |
| 4 | Configurer la migration | Niveau de vérification (`quick`, `hash`, `deep` ; **`deep` par défaut**), option « Calculer l’empreinte de la base source (peut bloquer brièvement les écritures sur la source) » (décochée par défaut), préférence de lecture de la source, parallélisme des outils. |
| 5 | Vérifier et simuler | Lancer la **simulation** (« Lancer la simulation », contrôle à blanc). Impossible de continuer tant qu'un contrôle est en échec. |
| 6 | Exécuter et vérifier | Résumé, puis « Lancer la migration » : il faut **saisir le nom exact de la base de destination** pour confirmer. |

### Ce que fait le contrôle à blanc (dry-run)

Il se connecte aux deux serveurs et vérifie tout **sans rien écrire**. Il contrôle notamment :

- les noms de bases et de collections (règles MongoDB, 63 octets au plus pour une base) ;
- que la source et la destination ne sont pas la même base physique ; si les noms sont égaux et qu'on ne peut pas **prouver** que les serveurs diffèrent, la migration est refusée ;
- la présence des MongoDB Database Tools (100.9 minimum) ;
- les droits de lecture sur la source et d'écriture sur la destination ;
- que la destination est **vide** (collections et vues comprises) et qu'aucune base homonyme à la casse près n'existe ;
- la compatibilité des versions (la version majeure de la destination ne doit pas être inférieure à celle de la source ; plus d'une version d'écart donne un avertissement ; les collections séries temporelles exigent MongoDB 5.0 ou plus) ;
- la taille estimée et l'espace disque libre dans le dossier des sauvegardes (il faut 1,2 fois la taille des données) ;
- un avertissement si TLS est désactivé vers un hôte distant (source ou destination) ;
- les index qui seront reconstruits et les vues dont la collection d'origine n'est pas sélectionnée.

Le rapport est enregistré. Il porte une empreinte (`planHash`) du plan et des connexions : si vous modifiez une connexion ou si les collections de la source changent ensuite, il devient « périmé » et il faut le relancer. Un contrôle à blanc est valable 24 heures.

### Déroulé réel

Quand vous confirmez, l'exécution rejoue le contrôle à blanc puis enchaîne (`src/server/migration/executor.ts`) :

```mermaid
flowchart LR
  A[Pré-vérifications] --> B[Empreinte de la source]
  B --> C[Sauvegarde mongodump]
  C --> D[SHA-256 puis renommage de l'archive]
  D --> E[Destination vide ?]
  E --> F[mongorestore avec renommage]
  F --> G[Vérification]
```

1. **Pré-vérifications** : le contrôle à blanc est rejoué. Refus si le plan a changé ou si un contrôle bloque.
2. **Empreinte de la source** : liste des collections, index, nombre exact de documents. **`dbHash` n'est exécuté sur la source que si l'option `hashSource` est cochée** (limité à 60 s, voir plus bas). En parallèle, l'application surveille les écritures sur la source (flux de modifications, en lecture seule) quand le serveur le permet.
3. **Sauvegarde** : `mongodump` écrit une archive compressée dans `<backupDir>/<identifiant-opération>.archive.gz.partial` (fichier en 0600). **Il n'y a jamais de tube direct dump vers restore** : l'archive est la sauvegarde de sécurité et reste enregistrée dans l'écran Sauvegardes (origine « Migration »).
4. **SHA-256** de l'archive, enregistré dans l'historique, puis **renommage** en `<identifiant-opération>.archive.gz`. Une archive n'existe donc sous son nom définitif que complète et vérifiée.
5. **Vérification que la destination est toujours vide**, juste avant d'écrire. Elle passe alors à l'état « Partielle » (`partial`).
6. **Restauration** : `mongorestore` lit l'archive et renomme la base (`--nsFrom` / `--nsTo`). La destination passe à « Complète » (`complete`).
7. **Vérification** (voir ci-dessous), comparaison de l'empreinte de la source avant/après, rapport enregistré. Le rapport indique **par quel moyen** chaque contrôle a été fait (par exemple « prouvé par dbHash des deux côtés » ou « document par document, lectures par curseurs, sans dbHash »).

Les fichiers temporaires (configuration des outils) sont supprimés dans tous les cas.

### Niveaux de vérification : ce qu'ils prouvent

| Niveau | Ce qui est comparé | Ce que cela prouve |
|---|---|---|
| `quick` | Collections, types et options, validateurs, index, nombre **exact** de documents | Que la structure et les comptes concordent. **Ne prouve pas** que le contenu est identique : des comptes égaux n'excluent pas des documents différents. |
| `hash` | `quick` + empreinte serveur `dbHash` de chaque collection, **exécutée sur la source et sur la destination** (limite de 60 s par `dbHash`) | Des empreintes égales **prouvent** un contenu identique. Si l'empreinte diffère, n'est pas disponible (droits, certains Atlas) ou dépasse 60 s, la collection est comparée document par document. Un avertissement s'affiche dans l'assistant et dans Comparaison. |
| `deep` (**défaut de l'assistant**) | `quick` + comparaison document par document du BSON brut (types et ordre des champs compris), par curseurs, **sans verrou** | **Prouve** un contenu identique. Lit tous les documents des deux bases : le plus lent. |

**Pourquoi `dbHash` n'est plus lancé d'office sur la source.** Mesure faite sur une instance locale MongoDB 8.3.16 (base de 700 000 documents, 664 Mo) : pendant un `dbHash` de 1,7 s, **toutes les écritures de la base ont été bloquées 1,7 s** (verrou partagé sur la base), contre 9 ms en médiane sans `dbHash`. Une extrapolation prudente donne **plusieurs dizaines de secondes sur une base de 10 Go**. Cette mesure vient d'une seule machine, d'une seule version, avec des données très compressibles : elle donne un ordre de grandeur, pas une garantie. En conséquence :

- l'assistant propose `deep` par défaut ;
- `dbHash` sur la source n'a lieu que si vous cochez « Calculer l’empreinte de la base source (peut bloquer brièvement les écritures sur la source) » (avant et après la copie, 60 s au plus) ou si vous choisissez le niveau `hash` ;
- sans `dbHash` sur la source, une modification qui ne change pas les comptes n'est détectée que par le flux de modifications ; le rapport le dit.

Particularités :

- Les collections **séries temporelles** ne peuvent pas être lues dans l'ordre de `_id` : leur contenu **n'est pas vérifié** (note dans le rapport). Les **vues** sont comparées sur leur définition.
- Les rapports n'exportent que des identifiants `_id` et des chemins de champs, jamais les valeurs des documents.
- Si la vérification de contenu ne peut pas être menée à bout, le rapport l'indique (« content NOT verified ») ; elle n'est jamais marquée réussie par défaut.

### Si la source reçoit des écritures pendant la migration

La copie reflète la source **au moment du dump** (`mongodump`), pas son état à la fin. Dès que des écritures sur la source sont détectées (par le flux de modifications ou par des empreintes avant/après différentes), le contrôle `source.unchanged` est **en échec** et le résultat global est `failed` **à tous les niveaux**, même si le nombre de documents n'a pas changé. L'opération se termine alors en `VERIFICATION_FAILED` ; l'application signale `SOURCE_WRITES_DETECTED` et précise que les écritures viennent d'un autre client (elle n'écrit jamais sur la source). Relancez pendant une **fenêtre de maintenance** sans écriture sur la source. Les écritures concurrentes sont **détectées, pas empêchées** ; si le flux de modifications n'est pas disponible (serveur non répliqué, droit manquant), l'état « source inchangée » reste `unknown` et une écriture qui ne change pas les comptes peut passer inaperçue.

### Suivi et annulation

L'écran de l'opération montre l'étape en cours, la progression et le journal. `mongodump` et `mongorestore` n'écrivent une ligne de progression que toutes les 3 secondes environ : pour une petite base, la barre reste « indéterminée » (l'application n'invente jamais de pourcentage). Un bouton permet d'annuler : l'opération passe à `cancelled` et, si l'écriture avait commencé, la destination reste **partielle et non supprimée**. Si c'est l'**application** qui s'arrête pendant l'opération (`Ctrl+C`, fermeture de la fenêtre confirmée), le statut est `interrupted` (code `INTERRUPTED`), pas `cancelled`, avec la même règle pour la destination.

## Sauvegardes, restauration et comparaison

### Sauvegardes

- **Nouvelle sauvegarde** : `mongodump` d'une base (ou de collections) vers une archive compressée dans le dossier des sauvegardes. Lecture seule sur la source.
- **Importer une archive** : téléverse un fichier produit par `mongodump --archive --gzip` ; il est inspecté (liste des bases et collections), rien n'est restauré. Taille maximale par défaut : 50 Gio (`DATABRIDGE_IMPORT_MAX_BYTES`). L'inspection refuse une archive qui dépasse 10 000 espaces de noms, dont un nom (`base.collection`) dépasse 255 octets, ou dont les métadonnées dépassent 64 Mio (`src/server/backup/archiveInspect.ts`).
- **Vérifier l'intégrité** : recalcule le SHA-256 et inspecte l'archive (en-tête, longueurs, sommes de contrôle). Le statut devient `ok`, `corrupted` ou `missing` (affichés « Intacte », « Corrompue », « Manquante »).
- **Télécharger** : téléchargement par un ticket à usage unique valable 60 secondes.
- **Supprimer** : supprime le **fichier** de sauvegarde et son enregistrement (saisie du nom de la base demandée). Ne touche jamais à MongoDB.

Les archives ne sont pas chiffrées.

### Restauration

Restaure une archive vers une **nouvelle base vide**, avec un contrôle à blanc, une confirmation par saisie du nom de la destination, jamais de `--drop`, et la même règle d'état « Partielle » (`partial`) en cas d'échec. La vérification compare la destination à ce que contient l'archive (au niveau `hash` ou `deep` : empreinte du contenu relue document par document).

Règles propres à la restauration (`src/server/backup/restoreService.ts`) :

- les espaces de noms `system.*` d'une archive (dont `system.js`, fonctions JavaScript stockées) ne sont **jamais restaurés** ; le contrôle `archive.namespaces` les liste ;
- si des vues ou des validateurs contiennent `$function`, `$where` ou `$accumulator` (JavaScript exécuté par le serveur), le contrôle `archive.serverJavaScript` affiche un avertissement ;
- le contrôle à blanc d'une restauration expire après 24 h (`DRY_RUN_EXPIRED`) et devient périmé si le profil de la connexion de destination change (`PLAN_STALE`) : il faut alors le relancer.

### Comparaison

Compare deux bases (A et B), en lecture seule, aux niveaux `quick`, `hash` ou `deep` (voir plus haut). Le niveau `hash` exécute `dbHash` sur A **et** sur B, ce qui peut bloquer brièvement les écritures sur ces bases : un avertissement le rappelle, et il vaut mieux l'éviter sur une base de production en service. Le résultat est « Identiques » (prouvé), « Différentes » ou « Non vérifié » : un niveau `quick` sans écart reste « non vérifié ». Le rapport est exportable en JSON, Markdown ou CSV. Dans l'export CSV, toutes les cellules sont entre guillemets, les listes sont séparées par ` | ` et les cellules commençant par `=`, `+`, `-`, `@`, tabulation ou retour chariot sont préfixées d'une apostrophe pour neutraliser les formules de tableur.

## Précautions de sécurité

### Ce que l'application garantit

Chaque point ci-dessous est vérifié dans le code et couvert par des tests.

- **La source n'est jamais modifiée** : seules des commandes de lecture lui sont envoyées.
- **Jamais de `--drop`** : les arguments des outils sont construits par une liste blanche stricte ; `--drop`, `--oplog`, `--uri`, `--password`, etc. sont interdits (`src/server/process/argBuilder.ts`).
- **La destination doit être vide** (ou inexistante), vérifiée au contrôle à blanc puis une seconde fois juste avant l'écriture. L'application n'écrase jamais de données.
- **Aucune suppression automatique dans MongoDB**, même après un échec ou une annulation.
- **Confirmation saisie** : pour lancer une migration ou une restauration, il faut taper le nom exact de la base de destination.
- **Secrets hors des journaux et hors de SQLite** : les journaux, rapports et réponses de l'API sont filtrés ; le mot de passe n'apparaît pas dans la ligne de commande des outils ; les outils ne reçoivent ni les variables `MONGO*` ni `DATABRIDGE_*`.
- **Écoute locale uniquement, sans dérogation** : le serveur écoute sur `127.0.0.1` et **refuse de démarrer, avant d'ouvrir le port**, si `HOSTNAME` est absent, vide ou n'est pas une adresse locale. Aucune variable ne permet de l'outrepasser.
- **Secret de session de lancement** : en mode navigateur, l'accès passe par un lien à usage unique affiché dans le terminal, qui pose un cookie `HttpOnly` ; sans ce cookie, pages et API répondent 401 (seul `/api/health` répond, avec le statut seul). Dans Electron, c'est automatique. Cela empêche les **autres programmes et les autres comptes** de la machine de piloter l'application.
- **Protection contre les sites tiers** : contrôle de l'en-tête `Host` (parade au DNS rebinding), de `Origin` et de `Sec-Fetch-Site`, jeton anti-CSRF obligatoire pour les requêtes d'écriture, aucun en-tête CORS, politique de sécurité de contenu (CSP) stricte.
- **Dossier de données** en 0700 et fichiers en 0600 (sous Windows, cela dépend des droits du profil utilisateur).
- **Dossier des sauvegardes** : l'application ne change les droits que des dossiers **qu'elle crée**. Un dossier existant accessible à d'autres utilisateurs (ou appartenant à un autre propriétaire) est **refusé**, jamais « réparé ». La racine d'un disque, le dossier personnel et les dossiers système sont refusés. Un dossier qui semble synchronisé (iCloud Drive, Dropbox, OneDrive, Google Drive) donne un avertissement : les sauvegardes contiennent vos données et partiraient dans le nuage (`src/server/security/fsPerms.ts`, `src/server/config/settings.ts`).
- **Outils MongoDB** : seuls des binaires sûrs sont exécutés (fichier ordinaire, propriétaire courant ou root, non modifiable par d'autres, dossier hors `node_modules` et hors du dossier de l'application pour les entrées de `PATH`). Voir [Détection automatique](#détection-automatique).
- **Connexions** : authentification `PLAIN` sans TLS refusée hors hôte local ; avertissement si TLS est désactivé vers un hôte distant.
- **Restauration** : les collections `system.*` d'une archive ne sont jamais restaurées ; les archives importées ont des plafonds (espaces de noms, taille des noms et des métadonnées).

### Ce que vous devez faire

- **Prévoir une fenêtre de maintenance** : coupez les écritures sur la source pendant la migration. L'application les détecte, elle ne les empêche pas.
- **Utiliser un compte en lecture seule** (rôle `read`) pour la source.
- **Protéger les archives** : les sauvegardes sont **non chiffrées** et contiennent toutes les données. Une archive complète est conservée à chaque migration, dans le dossier des sauvegardes. Restreignez l'accès à ce dossier et supprimez les archives devenues inutiles.
- **Ne pas exposer le port.** Ne redirigez pas le port 4477 vers le réseau : les identifiants de bases passent par ce serveur.
- **Ne pas partager le lien d'amorçage** affiché dans le terminal (c'est une clé d'accès, valable une fois). Ne collez pas le contenu du terminal dans un message ou un ticket sans l'avoir relu.
- **Limite du secret de session.** Il protège contre les autres programmes et comptes de la machine, pas contre un programme **de votre propre compte** capable de lire l'environnement du processus de l'application ou le stockage de votre navigateur. La sécurité de votre session (verrouillage, logiciels installés) reste nécessaire.
- **N'installer que les binaires publiés sur la page des versions**, après vérification de leur somme SHA-256 : sans certificat Developer ID ni signature Windows, rien d'autre n'atteste leur origine. Ne pas redistribuer un installeur construit sur un poste personnel.
- Ne pas tester sur vos bases de production avant d'avoir répété la procédure sur une copie.

## Limites connues

- **Pas de cohérence instantanée** : les écritures concurrentes sur la source sont détectées, pas empêchées.
- **Non migrés** : utilisateurs et rôles, index Atlas Search et Vector Search, triggers et fonctions Atlas, clés de partitionnement, collections Queryable Encryption (liste de conception, `docs/ARCHITECTURE.md` section H).
- `--bypassDocumentValidation` est utilisé à la restauration : des documents qui ne respectent plus le validateur actuel sont restaurés tels quels (fidélité voulue).
- **Séries temporelles** : contenu non comparable. **Vues** : comparées sur leur définition.
- **Progression** : les outils n'écrivent qu'environ toutes les 3 secondes ; format non garanti d'une version des outils à l'autre (affichage indéterminé en cas de doute).
- **Rien n'a été testé contre un vrai cluster Atlas.** Seules des instances MongoDB locales jetables ont servi aux tests. Sur Atlas, la liste d'accès IP et certains droits illisibles donnent des avertissements.
- **Windows et Linux non testés** ; après un arrêt brutal, les outils orphelins ne sont pas arrêtés sous Windows.
- Une archive complète est stockée par migration (espace disque).
- Sauvegardes locales non chiffrées.
- `node:sqlite` est encore marqué expérimental dans Node.
- **Installeurs non signés** (macOS : signature ad hoc, ni runtime renforcé ni notarisation, sauf secrets de signature configurés ; Windows : non signé) : avertissements Gatekeeper et SmartScreen attendus, origine attestée seulement par les sommes SHA-256 et l'attestation de provenance de la version (voir [Télécharger](#télécharger)).
- Le secret de session ne protège pas contre un programme du même compte qui lit l'environnement du processus ou le stockage du navigateur.
- Des outils MongoDB placés dans un dossier du projet doivent être désignés explicitement (réglage ou `DATABRIDGE_TOOLS_DIR`).
- Les outils, le serveur injoignable par dépassement de délai, Atlas, Windows et Linux : voir [État de la vérification](#état-de-la-vérification).
- MongoDB seulement : PostgreSQL, MySQL et Redis **ne sont pas implémentés**.

## État de la vérification

Recette manuelle du 2026-12-10 (version 0.1.0, macOS Apple silicon, instances MongoDB locales jetables) :

- source **inchangée** après 10 migrations, environ 8 sauvegardes et 15 comparaisons ;
- **aucune option `--drop`** observée dans les processus lancés ;
- copie **identique octet par octet** dans 4 scénarios ;
- au 2026-12-10, 454 tests unitaires (dont ceux qui utilisent les vrais `mongodump` / `mongorestore` 100.16.1) et 70 tests d'intégration passés sur macOS (Apple silicon) ;
- `npm audit --omit=dev` (relevé du 2026-12-10) : 0 vulnérabilité. `npm audit` complet : 12 (11 modérées, 1 haute sur `tar`), toutes dans la chaîne d'outils d'`electron-builder` (dépendances de développement), non corrigées.

**Non vérifié** : un vrai cluster Atlas, Windows, Linux, un serveur injoignable par dépassement de délai, et l'application empaquetée après les derniers correctifs.

## Que faire après un échec

### Où sont les données

Dossier de données (identique en mode navigateur et en mode bureau), sauf `DATABRIDGE_DATA_DIR` :

| Système | Dossier |
|---|---|
| macOS | `~/Library/Application Support/DataBridge` |
| Windows | `%APPDATA%\DataBridge` |
| Linux | `$XDG_DATA_HOME/databridge` (par défaut `~/.local/share/databridge`) |

Mise à jour depuis une version publiée sous l'ancien nom de l'application : si le dossier de l'ancien nom contient des données (`history.db`) et que le nouveau n'en contient pas, l'application continue d'utiliser l'ancien dossier tel quel. Il n'est ni renommé, ni déplacé, ni supprimé, car l'historique y référence les archives par leur chemin complet.

Contenu :

| Élément | Rôle |
|---|---|
| `history.db` (et ses fichiers `-wal` / `-shm`) | Historique SQLite : connexions (sans mot de passe), opérations, journaux, rapports, réglages. |
| `backups/` | Archives `*.archive.gz` (ou le dossier choisi dans Réglages > Dossier des sauvegardes, soumis aux règles de [Précautions de sécurité](#précautions-de-sécurité)). Une archive de migration s'appelle `<identifiant-opération>.archive.gz` ; pendant son écriture, elle porte le suffixe `.partial`. |
| `tmp/` | Fichiers temporaires des opérations en cours (supprimés ensuite). |
| `children/` | Fiches des outils lancés, pour retrouver les orphelins. |
| `Electron/` | Données de la fenêtre (mode bureau seulement). |

Le plus simple pour retrouver une archive : écran **Sauvegardes**, filtre d'origine « Migration », ou la colonne SHA-256 et la date.

### Migration échouée, annulée ou interrompue, destination partielle

C'est le cas le plus important. L'application ne supprime **jamais** rien dans MongoDB : une destination partielle reste telle quelle.

**1. Constater l'état.** Ouvrez l'opération dans **Activité**. Le rapport indique l'état de la destination :

| État de la destination | Signification | Action |
|---|---|---|
| `untouched` | Rien n'a été écrit (échec avant la restauration). | Corriger la cause, relancer. |
| `partial` | La restauration avait commencé. Le rapport liste les collections présentes (« La base de destination … est restée partielle et n’a PAS été supprimée »). | Nettoyer à la main (étape 2), puis relancer. |
| `complete` | La copie est terminée ; seule la vérification a échoué ou n'a pas fini. | Comparer (étape 4), pas de nettoyage nécessaire. |

**2. Nettoyer à la main la base de destination.** Comme la destination devait être vide ou inexistante au départ, tout ce qu'elle contient vient de cette migration, **sauf si un autre client y a écrit depuis**. Vérifiez d'abord avant de supprimer.

Avec `mongosh` (le mot de passe est demandé à l'écran, il n'apparaît pas dans la commande) :

```bash
mongosh "mongodb+srv://cluster.example.net/" --username utilisateur
```

```javascript
// Remplacez nom_destination par le nom exact de la base de destination.
use nom_destination
db.getCollectionNames()      // vérifier que ce sont bien les collections de la migration
db.dropDatabase()            // supprime toute la base : irréversible
```

Vous pouvez aussi supprimer la base depuis MongoDB Compass (survoler la base puis l'icône corbeille) ou depuis l'interface Atlas (Data Explorer / Browse Collections). Il faut un compte autorisé à supprimer la base, ce qui n'est pas le cas du compte recommandé pour la migration : utilisez un compte d'administration.

> ⚠️ À vérifier : ces commandes `mongosh` sont l'usage standard de MongoDB ; elles ne font pas partie de l'application et n'ont pas été exécutées pour ce document. Une suppression de base est irréversible : relisez le nom deux fois.

**3. Relancer.** Retournez dans Migrations > New et refaites l'assistant : un nouveau contrôle à blanc est nécessaire, et il doit passer (destination vide). Une migration échouée ne se « reprend » pas : elle recommence de zéro.

**4. Cas `complete` avec vérification en échec.** Si la vérification a échoué parce que la source a changé pendant la migration, vérifiez l'état réel avec **Comparaison** (niveau `hash` ou `deep`) entre la source et la destination.

Détails utiles :

- Si l'échec survient pendant la **sauvegarde** (`mongodump`) ou le calcul du SHA-256, la destination n'a pas été touchée. Une archive **incomplète** créée par cette opération est supprimée par l'application.
- Si l'échec survient pendant la **restauration**, l'archive complète est conservée et enregistrée dans Sauvegardes : elle peut servir à restaurer (voir plus bas).

### Opération « interrupted » après un arrêt brutal

Si l'application est tuée brutalement (coupure de courant, `kill -9`, plantage), l'opération en cours n'est pas reprise. Au **démarrage suivant**, l'application :

- marque l'opération `interrupted` en **conservant** l'état de sa destination ;
- arrête les outils `mongodump` / `mongorestore` orphelins (macOS et Linux, après vérification de leur ligne de commande ; **pas sous Windows**, où vous devez les arrêter vous-même dans le Gestionnaire des tâches) ;
- supprime les dossiers temporaires et les archives partielles orphelines (d'import, de sauvegarde ou de migration, suffixe `.partial`).

Que faire : ouvrez l'opération dans Activité, lisez l'état de la destination et agissez comme dans le tableau ci-dessus (`partial` : nettoyage manuel, puis relance).

Il n'y a plus d'archive « orpheline » à nettoyer à la main : une archive de migration est écrite sous `<identifiant>.archive.gz.partial`, renommée seulement après le calcul du SHA-256, et un fichier `.partial` laissé par un arrêt brutal est purgé au redémarrage.

Un arrêt **normal** de l'application pendant une opération (`Ctrl+C`, fermeture confirmée) donne aussi le statut `interrupted` (code `INTERRUPTED`, journal « Arrêt de l’application… »). Seule une annulation par vous donne `cancelled`.

### Archive corrompue

Dans **Sauvegardes**, utilisez « Vérifier l'intégrité » : l'application recalcule le SHA-256 et compare au SHA-256 enregistré, puis inspecte l'archive. Le statut passe à `corrupted` en cas de problème. Une archive corrompue ou une restauration qui échoue à cause d'elle ne doit pas être utilisée : relancez une nouvelle migration ou une nouvelle sauvegarde depuis la source. Si le fichier a été déplacé ou supprimé, le statut est `missing`.

### Outils introuvables

Message « mongodump was not found » ou « too old » :

1. Installez les outils (voir [section dédiée](#installer-les-mongodb-database-tools)) puis vérifiez `mongodump --version` (100.9 ou plus).
2. Ouvrez Réglages : la carte « Outils MongoDB » indique les dossiers parcourus et la raison du rejet.
3. Si l'application est lancée depuis le Finder, renseignez **MongoDB tools folder** (par exemple `/opt/homebrew/bin`).

### Verrou « RESOURCE_LOCKED »

Message « Une autre opération utilise déjà cette base. » (HTTP 409). Une autre opération active ou en attente utilise la même base sur le même serveur (la destination est verrouillée en exclusivité, la source en partage). La demande est **refusée immédiatement**, pas mise en file. Attendez la fin de l'autre opération, ou annulez-la depuis Activity, puis relancez. Les verrous sont tenus en mémoire par l'application : ils disparaissent à son arrêt.

### Restaurer depuis l'archive créée par la migration

Chaque migration laisse une archive de la source, enregistrée dans Sauvegardes avec l'origine « Migration ».

1. Ouvrez **Restauration**.
2. Choisissez l'archive dans « Archive de sauvegarde » (reconnaissable à son origine et à sa date).
3. Choisissez la base à restaurer si l'archive en contient plusieurs.
4. Choisissez la connexion de destination et un **nouveau nom de base** (vide ou inexistant).
5. Sélectionnez les collections et le niveau de vérification, lancez le contrôle à blanc, puis confirmez en saisissant le nom de la destination.

L'application ne restaure jamais par-dessus une base non vide.

> ⚠️ À vérifier : si l'application ne démarre plus, l'archive reste un fichier standard `mongodump --archive --gzip` que l'on peut restaurer avec `mongorestore` à la main (`--archive=<fichier> --gzip` avec `--nsFrom` / `--nsTo` pour renommer la base). Cette commande manuelle n'a pas été testée pour ce document et n'a pas les garde-fous de l'application.

## Variables d'environnement

Recensées par recherche de `DATABRIDGE_` dans le code.

| Variable | Rôle | Valeur par défaut |
|---|---|---|
| `DATABRIDGE_DATA_DIR` | Dossier de données (chemin **absolu**, sinon erreur). Positionnée par l'application de bureau. Les tests l'isolent par fichier. | Dossier propre au système (voir plus haut) |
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

## Développement

### Structure du projet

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

Le serveur Next est construit en mode autonome (`output: 'standalone'`) : c'est ce serveur que lancent `npm start` et l'application de bureau. Détails et choix techniques : [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### Tests

- **Unitaires** (`npm test`) : 454 tests au 2026-12-10. Ils incluent `tests/tools`, qui exécute les vrais `mongodump` / `mongorestore` ; sans ces outils, cette suite est marquée « SKIPPED (outils absents) » (ou échoue avec `DATABRIDGE_REQUIRE_TOOLS=1`).
- **Intégration** (`npm run test:integration`) : 70 tests au 2026-12-10, sur des replica sets MongoDB locaux jetables (`mongodb-memory-server`). Par défaut, le téléchargement du binaire `mongod` est **interdit** pendant les tests : il doit déjà se trouver dans le cache (`node_modules/.cache/mongodb-memory-server`, version 8.3.16 par défaut). `MONGOMS_RUNTIME_DOWNLOAD=true` autorise explicitement ce téléchargement (c'est ce que fait la tâche d'intégration de la CI).
- Chaque test reçoit son propre `DATABRIDGE_DATA_DIR` temporaire : vos vraies données ne sont jamais touchées. Les assistants de test refusent toute adresse hors `127.0.0.1` et créent des bases `dbx_test_<aléatoire>`.

> ⚠️ À vérifier : premier remplissage du cache avec `MONGOMS_RUNTIME_DOWNLOAD=true npm run test:integration` (accès réseau nécessaire), procédure non rejouée sur un poste vierge. Les tests qui exigent `mongodump` / `mongorestore` sont ignorés (« SKIPPED (outils absents) ») si ces outils sont introuvables.

Il n'existe pas de tests de bout en bout du navigateur ni de test contre un vrai cluster Atlas.

### Intégration continue et publication

- `.github/workflows/ci.yml` : à chaque push et *pull request*, sur Ubuntu avec Node 22 et 24 : `npm ci`, lint, types, tests unitaires (les suites qui exigent `mongodump` / `mongorestore` y sont ignorées, faute d'outils sur le runner) et construction. Les tests d'intégration forment une tâche séparée, **non bloquante**, qui télécharge `mongod`.
- `.github/workflows/release.yml` : sur une étiquette `vX.Y.Z` égale à la version de `package.json`, un runner par cible (macOS arm64 et x64, Windows x64, Linux x64), contrôle qu'aucun chemin de construction ou de dossier personnel ne reste dans l'application (`scripts/check-artifact-paths.mjs`), attestation de provenance, `SHA256SUMS.txt`, puis version GitHub en **brouillon**.
- Signature macOS facultative : secrets `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` (configuration produite par `scripts/ci-builder-config.mjs`). Sans eux : signature ad hoc.

### Ajouter un autre moteur de base de données

Le code d'accès aux bases passe par l'interface `DatabaseEngine` (`src/server/types/engine.ts`), enregistrée dans `src/server/engines/registry.ts`. MongoDB est la seule implémentation (`src/server/engines/mongodb/`). **PostgreSQL, MySQL et Redis ne sont pas implémentés.**

Pour en ajouter un, il faudrait implémenter l'interface pour le nouveau moteur (`open` pour une session de lecture, et les fournisseurs `migration`, `backup` et `compare`), puis l'enregistrer dans le registre. Les services (validation, contrôle à blanc enregistré, verrous, idempotence, file d'attente) sont indépendants du moteur ; en revanche, la migration et la comparaison appellent encore directement leurs exécuteurs MongoDB (`docs/ARCHITECTURE.md`, section C). C'est donc un chantier de conception, pas un simple ajout.

> ⚠️ À vérifier : l'étendue exacte du travail pour un second moteur n'a pas été évaluée dans le code.
