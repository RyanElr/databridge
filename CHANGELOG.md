# Journal des modifications

Format inspiré de [Keep a Changelog](https://keepachangelog.com/fr/1.1.0/) ; versions selon [SemVer](https://semver.org/lang/fr/).

## [0.1.0] - 2026-12-10

Première version publique.

### Ajouté

- Gestion des connexions MongoDB (trousseau du système facultatif, mémoire de session sinon).
- Explorateur en lecture seule : bases, collections, tailles, index.
- Migration d'une base vers une nouvelle base vide (mongodump / mongorestore), avec simulation, sauvegarde préalable et vérification ; la source n'est jamais modifiée.
- Sauvegardes, import d'archives, vérification SHA-256, restauration vers une nouvelle base.
- Comparaison de deux bases (rapide, empreinte, approfondie).
- Historique local (SQLite), rapports JSON, Markdown et CSV.
- Mode navigateur (serveur local sur 127.0.0.1 avec secret de session) et application de bureau Electron.
- Installeurs construits par GitHub Actions : macOS (arm64, x64), Windows (x64), Linux (AppImage, deb), avec sommes SHA-256 et attestation de provenance. Windows, Linux et macOS Intel : expérimentaux.

### Modifié

- Nouveau nom de l'application : DataBridge. Un dossier de données et des mots de passe enregistrés sous l'ancien nom sont repris automatiquement, sans rien supprimer.

[0.1.0]: https://github.com/RyanElr/databridge/releases/tag/v0.1.0
