# Avis concernant les composants tiers

DataBridge est distribué sous licence [MIT](LICENSE). Il s'appuie sur les composants tiers ci-dessous, chacun sous sa propre licence. Le texte complet de chaque licence se trouve dans le paquet concerné (`node_modules/<paquet>/LICENSE*` dans le dépôt, `Resources/server/node_modules/<paquet>` dans l'application de bureau).

Relevé du 2026-12-10, version 0.1.0, à partir de `package.json` et du contenu du serveur autonome (`.next/standalone`). À mettre à jour à chaque changement de dépendance.

## Dépendances de production directes (`package.json`)

| Paquet | Version | Licence |
|---|---|---|
| `@napi-rs/keyring` (et son binaire natif propre à la plateforme) | 2.1.2 | MIT |
| `class-variance-authority` | 0.7.1 | Apache-2.0 |
| `clsx` | 2.1.1 | MIT |
| `geist` (polices Geist Sans et Geist Mono) | 1.9.2 | SIL Open Font License 1.1 |
| `lucide-react` | 1.89.0 | ISC |
| `mongodb` (pilote Node.js) | 7.10.0 | Apache-2.0 |
| `next` | 16.5.1 | MIT |
| `radix-ui` | 1.8.4 | MIT |
| `react` | 19.3.1 | MIT |
| `react-dom` | 19.3.1 | MIT |
| `sonner` | 2.0.8 | MIT |
| `tailwind-merge` | 3.7.3 | MIT |
| `zod` | 4.6.7 | MIT |

## Modules embarqués dans le serveur autonome (dépendances indirectes)

| Paquet | Licence |
|---|---|
| `bson`, `mongodb-connection-string-url`, `@swc/helpers` | Apache-2.0 |
| `@mongodb-js/saslprep`, `@next/env`, `client-only`, `memory-pager`, `punycode`, `sparse-bitfield`, `styled-jsx`, `tr46`, `whatwg-url` | MIT |
| `webidl-conversions` | BSD-2-Clause |

Le code de l'interface regroupé par Next.js inclut aussi des modules de `radix-ui`, `lucide-react`, `sonner` et les feuilles de style produites par Tailwind CSS (MIT) et `tw-animate-css` (MIT).

## Application de bureau

| Composant | Licence |
|---|---|
| Electron 45.7.0 | MIT |
| Chromium, Node.js et leurs dépendances, embarqués par Electron | Licences multiples (BSD, MIT, LGPL, etc.) : voir `LICENSES.chromium.html` fourni avec la distribution d’Electron (https://github.com/electron/electron) |

## Polices

Les polices Geist Sans et Geist Mono (Vercel) sont distribuées sous **SIL Open Font License 1.1** (`node_modules/geist/LICENSE.txt`). Elles sont intégrées à l'interface sans modification.

## Composants non inclus

- **sharp / libvips (LGPL-3.0)** : non embarqués. L'optimisation d'images de Next.js est désactivée (`images.unoptimized`) et ces paquets sont exclus du serveur autonome (`next.config.ts`). `sharp` ne sert qu'au script de développement `scripts/make-icon.mjs`.
- **MongoDB Database Tools** (`mongodump`, `mongorestore`) : non inclus, à installer séparément par l'utilisateur, sous leur propre licence (Apache-2.0).
- Les dépendances de développement (`electron-builder`, `vitest`, `eslint`, `typescript`, `mongodb-memory-server`, etc.) ne sont pas distribuées avec l'application.
