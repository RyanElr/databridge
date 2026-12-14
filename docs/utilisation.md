# Utilisation

Ce document détaille les écrans de l'application, la configuration des connexions, la migration, les sauvegardes, la restauration, la comparaison et les niveaux de vérification. Retour à la [présentation](../README.md).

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

MongoDB est le seul moteur implémenté. Voir [Ajouter un autre moteur](developpement.md#ajouter-un-autre-moteur-de-base-de-données).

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
