# DataBridge

**Migrate, duplicate, back up, restore and compare your MongoDB databases from your own computer, without ever touching the source.**

[![License: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/RyanElr/databridge/actions/workflows/ci.yml/badge.svg)](https://github.com/RyanElr/databridge/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/RyanElr/databridge?label=version)](https://github.com/RyanElr/databridge/releases/latest)

English | [Français](README.md)

<p align="center">
  <img src="docs/screenshots/overview.png" alt="DataBridge overview: dashboard with operation and connection statistics" width="900">
</p>

DataBridge is a local desktop tool (Next.js + Electron) built on `mongodump` and `mongorestore`. **The application interface is in French**, and so are the files in `docs/`. Personal open source project, no warranty: always rehearse an operation on a copy first.

## 🔒 Why DataBridge

- **The source database is never modified**: only read commands are sent to it.
- **Simulation before any write**: a dry run checks permissions, versions, disk space and that the destination is empty.
- **Verification after the copy**: counts, indexes, then document-by-document content (`deep` level).
- **Backups with SHA-256**: every migration leaves an archive whose integrity can be checked.
- **Database comparison**: two databases compared read-only, exportable report (JSON, Markdown, CSV).
- **Everything stays on your computer**: the server listens locally only, passwords are never written to the history.

## 🖼️ Preview

<table>
  <tr>
    <td align="center"><img src="docs/screenshots/wizard-dry-run.png" alt="Migration wizard: simulation (dry run) before any write" width="440"><br><sub>Simulation before migration</sub></td>
    <td align="center"><img src="docs/screenshots/migration-running.png" alt="Migration in progress with real progress for each step and collection" width="440"><br><sub>Real progress</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/migration-report.png" alt="Migration verification report, check by check" width="440"><br><sub>Verification report</sub></td>
    <td align="center"><img src="docs/screenshots/backups.png" alt="Backup list with SHA-256 checksum and integrity status" width="440"><br><sub>Backups</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/compare-report.png" alt="Comparison report between two MongoDB databases" width="440"><br><sub>Database comparison</sub></td>
    <td align="center"><img src="docs/screenshots/connections.png" alt="Saved MongoDB connections screen" width="440"><br><sub>Connections</sub></td>
  </tr>
  <tr>
    <td align="center" colspan="2"><img src="docs/screenshots/overview-light.png" alt="DataBridge overview with the light theme" width="600"><br><sub>Light theme</sub></td>
  </tr>
</table>

## 📦 Download

Latest release: **<https://github.com/RyanElr/databridge/releases/latest>**

| Platform | File |
|---|---|
| macOS Apple Silicon | `DataBridge-<version>-mac-arm64.dmg` |
| macOS Intel (experimental) | `DataBridge-<version>-mac-x64.dmg` |
| Windows (experimental) | `DataBridge-<version>-win-x64.exe` |
| Linux (experimental) | `DataBridge-<version>-linux-<arch>.AppImage` or `.deb` |

- Binaries are **not signed**. macOS: System Settings > Privacy & Security > "Open Anyway". Windows: SmartScreen warning.
- Windows, Linux and macOS Intel are **experimental**: never tested.
- Each release publishes `SHA256SUMS.txt`: check the checksum before installing.
- Details and verification commands (in French): [docs/installation.md](docs/installation.md#télécharger-et-vérifier-les-installeurs).

## 🚀 Quick start

1. **Install the application** (file from the table above).
2. **Install the MongoDB Database Tools** (not included): download the [official archive](https://www.mongodb.com/try/download/database-tools), unzip it, then set its `bin` folder in **Settings > MongoDB tools folder** (labels are in French in the app). Neither Homebrew nor Xcode is needed.
3. **Create two connections** (source and destination), then start **Migrations > New migration**: simulation, confirmation by typing the new database name, execution, report.

## 🛠️ From source

Node.js 22.13 or later (Node 24 LTS recommended).

```bash
npm ci
npm run build
npm start          # browser: open the single-use link printed in the terminal
npm run desktop    # or: desktop application (Electron)
```

Run `npm start` **or** `npm run desktop`, not both at the same time. Details (in French): [docs/installation.md](docs/installation.md#démarrer-lapplication).

## 🛡️ Security at a glance

- Never `--drop`: the destination must be a **new, empty** database, checked twice.
- Listens on `127.0.0.1` only; access protected by a session secret.
- Passwords kept out of logs, tool command lines and the history (system keychain optional).
- Backup archives are **not encrypted**: protect their folder.
- Do not forward the application port to the network. Details (in French): [docs/securite.md](docs/securite.md).

## ⚠️ Known limitations

- Unsigned binaries; Windows and Linux never tested.
- Atlas: checked by hand by the author only (no automated test against a real cluster).
- Not migrated: users and roles, Atlas Search / Vector Search, Atlas triggers and functions, shard keys, Queryable Encryption.
- Concurrent writes to the source: detected, not prevented (plan a maintenance window).
- MongoDB only; time series collection content is not verified.

Full list and verification status (in French): [docs/securite.md](docs/securite.md#limites-connues).

## 📚 Documentation

The documentation is written in French.

| Document | Content |
|---|---|
| [Installation and startup](docs/installation.md) | Prerequisites, MongoDB tools per system, launch, environment variables |
| [Usage](docs/utilisation.md) | Connections, migration, backups, restore, comparison, verification levels |
| [Security](docs/securite.md) | Security model, known limitations, verification status |
| [Troubleshooting](docs/depannage.md) | What to do after a failure, common messages |
| [Development](docs/developpement.md) | Scripts, tests, CI, release, installer |
| [Architecture](docs/ARCHITECTURE.md) | Reference architecture |

## 🤝 Contributing

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). To report a vulnerability, see [SECURITY.md](SECURITY.md) (no public issue).

## 📄 License

[MIT](LICENSE) © RyanElr
