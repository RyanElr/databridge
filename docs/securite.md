# Sécurité

Ce document détaille le modèle de sécurité de l'application : ce qu'elle garantit, ce que vous devez faire de votre côté, la session, l'écoute locale et le stockage des mots de passe. Pour signaler une faille, voir [SECURITY.md](../SECURITY.md). Retour à la [présentation](../README.md).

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
- **Outils MongoDB** : seuls des binaires sûrs sont exécutés (fichier ordinaire, propriétaire courant ou root, non modifiable par d'autres, dossier hors `node_modules` et hors du dossier de l'application pour les entrées de `PATH`). Voir [Détection automatique](installation.md#détection-automatique).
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
- **Atlas** : les tests automatisés n'utilisent que des instances MongoDB locales jetables. L'auteur a réalisé avec succès des migrations vers un cluster Atlas (décembre 2026), sans que ce soit un test systématique. Sur Atlas, la liste d'accès IP et certains droits illisibles donnent des avertissements.
- **Windows et Linux non testés** ; après un arrêt brutal, les outils orphelins ne sont pas arrêtés sous Windows.
- Une archive complète est stockée par migration (espace disque).
- Sauvegardes locales non chiffrées.
- `node:sqlite` est encore marqué expérimental dans Node.
- **Installeurs non signés** (macOS : signature ad hoc, ni runtime renforcé ni notarisation, sauf secrets de signature configurés ; Windows : non signé) : avertissements Gatekeeper et SmartScreen attendus, origine attestée seulement par les sommes SHA-256 et l'attestation de provenance de la version (voir [Télécharger et vérifier les installeurs](installation.md#télécharger-et-vérifier-les-installeurs)).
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

**Vérifié à la main par l'auteur** : des migrations réussies vers un cluster Atlas (décembre 2026).

**Non vérifié** : Windows, Linux, un serveur injoignable par dépassement de délai, et l'application empaquetée après les derniers correctifs.
