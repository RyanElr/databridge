# Dépannage : que faire après un échec

Ce document explique où sont les données, comment réagir après une migration échouée, annulée ou interrompue, et les messages fréquents. Retour à la [présentation](../README.md).

## Où sont les données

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
| `backups/` | Archives `*.archive.gz` (ou le dossier choisi dans Réglages > Dossier des sauvegardes, soumis aux règles de [Sécurité](securite.md#précautions-de-sécurité)). Une archive de migration s'appelle `<identifiant-opération>.archive.gz` ; pendant son écriture, elle porte le suffixe `.partial`. |
| `tmp/` | Fichiers temporaires des opérations en cours (supprimés ensuite). |
| `children/` | Fiches des outils lancés, pour retrouver les orphelins. |
| `Electron/` | Données de la fenêtre (mode bureau seulement). |

Le plus simple pour retrouver une archive : écran **Sauvegardes**, filtre d'origine « Migration », ou la colonne SHA-256 et la date.

## Migration échouée, annulée ou interrompue, destination partielle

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

## Opération « interrupted » après un arrêt brutal

Si l'application est tuée brutalement (coupure de courant, `kill -9`, plantage), l'opération en cours n'est pas reprise. Au **démarrage suivant**, l'application :

- marque l'opération `interrupted` en **conservant** l'état de sa destination ;
- arrête les outils `mongodump` / `mongorestore` orphelins (macOS et Linux, après vérification de leur ligne de commande ; **pas sous Windows**, où vous devez les arrêter vous-même dans le Gestionnaire des tâches) ;
- supprime les dossiers temporaires et les archives partielles orphelines (d'import, de sauvegarde ou de migration, suffixe `.partial`).

Que faire : ouvrez l'opération dans Activité, lisez l'état de la destination et agissez comme dans le tableau ci-dessus (`partial` : nettoyage manuel, puis relance).

Il n'y a plus d'archive « orpheline » à nettoyer à la main : une archive de migration est écrite sous `<identifiant>.archive.gz.partial`, renommée seulement après le calcul du SHA-256, et un fichier `.partial` laissé par un arrêt brutal est purgé au redémarrage.

Un arrêt **normal** de l'application pendant une opération (`Ctrl+C`, fermeture confirmée) donne aussi le statut `interrupted` (code `INTERRUPTED`, journal « Arrêt de l’application… »). Seule une annulation par vous donne `cancelled`.

## Archive corrompue

Dans **Sauvegardes**, utilisez « Vérifier l'intégrité » : l'application recalcule le SHA-256 et compare au SHA-256 enregistré, puis inspecte l'archive. Le statut passe à `corrupted` en cas de problème. Une archive corrompue ou une restauration qui échoue à cause d'elle ne doit pas être utilisée : relancez une nouvelle migration ou une nouvelle sauvegarde depuis la source. Si le fichier a été déplacé ou supprimé, le statut est `missing`.

## Outils introuvables

Message « mongodump was not found » ou « too old » :

1. Installez les outils (voir [Installer les MongoDB Database Tools](installation.md#installer-les-mongodb-database-tools)) puis vérifiez `mongodump --version` (100.9 ou plus).
2. Ouvrez Réglages : la carte « Outils MongoDB » indique les dossiers parcourus et la raison du rejet.
3. Si l'application est lancée depuis le Finder, renseignez **Dossier des outils MongoDB** (par exemple `/opt/homebrew/bin`).

## Verrou « RESOURCE_LOCKED »

Message « Une autre opération utilise déjà cette base. » (HTTP 409). Une autre opération active ou en attente utilise la même base sur le même serveur (la destination est verrouillée en exclusivité, la source en partage). La demande est **refusée immédiatement**, pas mise en file. Attendez la fin de l'autre opération, ou annulez-la depuis Activity, puis relancez. Les verrous sont tenus en mémoire par l'application : ils disparaissent à son arrêt.

## Restaurer depuis l'archive créée par la migration

Chaque migration laisse une archive de la source, enregistrée dans Sauvegardes avec l'origine « Migration ».

1. Ouvrez **Restauration**.
2. Choisissez l'archive dans « Archive de sauvegarde » (reconnaissable à son origine et à sa date).
3. Choisissez la base à restaurer si l'archive en contient plusieurs.
4. Choisissez la connexion de destination et un **nouveau nom de base** (vide ou inexistant).
5. Sélectionnez les collections et le niveau de vérification, lancez le contrôle à blanc, puis confirmez en saisissant le nom de la destination.

L'application ne restaure jamais par-dessus une base non vide.

> ⚠️ À vérifier : si l'application ne démarre plus, l'archive reste un fichier standard `mongodump --archive --gzip` que l'on peut restaurer avec `mongorestore` à la main (`--archive=<fichier> --gzip` avec `--nsFrom` / `--nsTo` pour renommer la base). Cette commande manuelle n'a pas été testée pour ce document et n'a pas les garde-fous de l'application.
