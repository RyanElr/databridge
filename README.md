# DataBridge

**Migrez, dupliquez, sauvegardez, restaurez et comparez vos bases MongoDB depuis votre poste, sans jamais toucher à la source.**

[![Licence : MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/RyanElr/databridge/actions/workflows/ci.yml/badge.svg)](https://github.com/RyanElr/databridge/actions/workflows/ci.yml)
[![Dernière version](https://img.shields.io/github/v/release/RyanElr/databridge?label=version)](https://github.com/RyanElr/databridge/releases/latest)

[English](README.en.md) | Français

<p align="center">
  <img src="docs/screenshots/overview.png" alt="Vue d'ensemble de DataBridge : tableau de bord avec les statistiques des opérations et des connexions" width="900">
</p>

DataBridge est un outil de bureau local (Next.js + Electron) qui s'appuie sur `mongodump` et `mongorestore`. L'interface est en français. Projet personnel open source, sans garantie : répétez toujours une opération sur une copie.

## 🔒 Pourquoi DataBridge

- **La base source n'est jamais modifiée** : seules des lectures lui sont envoyées.
- **Simulation avant toute écriture** : un contrôle à blanc vérifie droits, versions, espace disque et destination vide.
- **Vérification après la copie** : comptes, index, puis contenu document par document (niveau `deep`).
- **Sauvegardes avec SHA-256** : chaque migration laisse une archive dont l'intégrité se contrôle.
- **Comparaison de bases** : deux bases comparées en lecture seule, rapport exportable (JSON, Markdown, CSV).
- **Tout reste sur votre poste** : le serveur n'écoute qu'en local, les mots de passe ne sont jamais écrits dans l'historique.

## 🖼️ Aperçu

<table>
  <tr>
    <td align="center"><img src="docs/screenshots/wizard-dry-run.png" alt="Assistant de migration : simulation (contrôle à blanc) avant toute écriture" width="440"><br><sub>Simulation avant migration</sub></td>
    <td align="center"><img src="docs/screenshots/migration-running.png" alt="Migration en cours avec progression réelle des étapes et de chaque collection" width="440"><br><sub>Progression réelle</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/migration-report.png" alt="Rapport de vérification d'une migration, contrôle par contrôle" width="440"><br><sub>Rapport de vérification</sub></td>
    <td align="center"><img src="docs/screenshots/backups.png" alt="Liste des sauvegardes avec somme SHA-256 et statut d'intégrité" width="440"><br><sub>Sauvegardes</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/compare-report.png" alt="Rapport de comparaison entre deux bases MongoDB" width="440"><br><sub>Comparaison de bases</sub></td>
    <td align="center"><img src="docs/screenshots/connections.png" alt="Écran des connexions MongoDB enregistrées" width="440"><br><sub>Connexions</sub></td>
  </tr>
  <tr>
    <td align="center" colspan="2"><img src="docs/screenshots/overview-light.png" alt="Vue d'ensemble de DataBridge avec le thème clair" width="600"><br><sub>Thème clair</sub></td>
  </tr>
</table>

## 📦 Télécharger

Dernière version : **<https://github.com/RyanElr/databridge/releases/latest>**

| Plateforme | Fichier |
|---|---|
| macOS Apple Silicon | `DataBridge-<version>-mac-arm64.dmg` |
| macOS Intel (expérimental) | `DataBridge-<version>-mac-x64.dmg` |
| Windows (expérimental) | `DataBridge-<version>-win-x64.exe` |
| Linux (expérimental) | `DataBridge-<version>-linux-<arch>.AppImage` ou `.deb` |

- Les binaires ne sont **pas signés**. macOS : Réglages Système > Confidentialité et sécurité > « Ouvrir quand même ». Windows : avertissement SmartScreen.
- Windows, Linux et macOS Intel sont **expérimentaux** : jamais testés.
- Chaque version publie `SHA256SUMS.txt` : vérifiez la somme avant d'installer.
- Détail et commandes de vérification : [docs/installation.md](docs/installation.md#télécharger-et-vérifier-les-installeurs).

## 🚀 Démarrage rapide

1. **Installez l'application** (fichier du tableau ci-dessus).
2. **Installez les MongoDB Database Tools** (non inclus) : téléchargez l'[archive officielle](https://www.mongodb.com/try/download/database-tools), décompressez-la, puis indiquez son dossier `bin` dans **Réglages > Dossier des outils MongoDB**. Ni Homebrew ni Xcode nécessaires.
3. **Créez deux connexions** (source et destination), puis lancez **Migrations > Nouvelle migration** : simulation, confirmation en tapant le nom de la nouvelle base, exécution, rapport.

## 🛠️ Depuis les sources

Node.js 22.13 ou plus (Node 24 LTS recommandé).

```bash
npm ci
npm run build
npm start          # navigateur : ouvrez le lien à usage unique affiché dans le terminal
npm run desktop    # ou : application de bureau (Electron)
```

Lancez `npm start` **ou** `npm run desktop`, pas les deux en même temps. Détails : [docs/installation.md](docs/installation.md#démarrer-lapplication).

## 🛡️ Sécurité en bref

- Jamais de `--drop` : la destination doit être une base **nouvelle et vide**, vérifiée deux fois.
- Écoute sur `127.0.0.1` uniquement ; accès protégé par un secret de session.
- Mots de passe hors des journaux, de la ligne de commande des outils et de l'historique (trousseau du système en option).
- Les archives de sauvegarde ne sont **pas chiffrées** : protégez leur dossier.
- Ne redirigez pas le port de l'application vers le réseau. Détail : [docs/securite.md](docs/securite.md).

## ⚠️ Limites connues

- Binaires non signés ; Windows et Linux jamais testés.
- Atlas : vérifié à la main par l'auteur seulement (pas de test automatisé contre un vrai cluster).
- Non migrés : utilisateurs et rôles, Atlas Search / Vector Search, triggers et fonctions Atlas, clés de partitionnement, Queryable Encryption.
- Écritures concurrentes sur la source : détectées, pas empêchées (prévoyez une fenêtre de maintenance).
- MongoDB uniquement ; contenu des collections séries temporelles non vérifié.

Liste complète et état de la vérification : [docs/securite.md](docs/securite.md#limites-connues).

## 📚 Documentation

| Document | Contenu |
|---|---|
| [Installation et démarrage](docs/installation.md) | Prérequis, outils MongoDB par système, lancement, variables d'environnement |
| [Utilisation](docs/utilisation.md) | Connexions, migration, sauvegardes, restauration, comparaison, niveaux de vérification |
| [Sécurité](docs/securite.md) | Modèle de sécurité, limites connues, état de la vérification |
| [Dépannage](docs/depannage.md) | Que faire après un échec, messages fréquents |
| [Développement](docs/developpement.md) | Scripts, tests, CI, publication, installeur |
| [Architecture](docs/ARCHITECTURE.md) | Architecture de référence |

## 🤝 Contribuer

Les contributions sont les bienvenues : voir [CONTRIBUTING.md](CONTRIBUTING.md). Pour signaler une faille, voir [SECURITY.md](SECURITY.md) (pas de ticket public).

## 📄 Licence

[MIT](LICENSE) © RyanElr
