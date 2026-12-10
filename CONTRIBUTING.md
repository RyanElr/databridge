# Contribuer à DataBridge

Merci de votre intérêt. Les contributions passent par des *pull requests* sur <https://github.com/RyanElr/databridge>.

## Prérequis

- Node.js 22.13 ou plus (Node 24 LTS recommandé) et npm.
- MongoDB Database Tools (`mongodump`, `mongorestore`) 100.9 ou plus pour les tests qui les exécutent ; sans eux, ces tests sont ignorés et signalés « SKIPPED (outils absents) ».

## Commandes

```bash
npm ci                     # dépendances exactes de package-lock.json
npm run lint
npm run typecheck
npm test                   # tests unitaires (+ tests/tools si les outils sont trouvés)
npm run test:integration   # replica sets MongoDB locaux jetables (mongodb-memory-server)
npm run build
```

`DATABRIDGE_TOOLS_DIR=/chemin/vers/bin` désigne le dossier des outils MongoDB. Le binaire `mongod` des tests d'intégration doit être en cache ; `MONGOMS_RUNTIME_DOWNLOAD=true` autorise explicitement son téléchargement.

Une *pull request* doit passer lint, types, tests et construction, et ajouter des tests pour tout changement de comportement. L'interface et les messages sont en français (typographie française).

## Règles de sécurité non négociables

- **La source n'est jamais modifiée.** Aucune écriture, aucun index, aucune commande d'administration sur la base source.
- **Jamais `--drop`**, ni aucune option de `mongorestore` qui écrase ou supprime des données. La destination doit être une base nouvelle et vide ; une destination partielle n'est jamais supprimée par l'application.
- **Tests uniquement sur des bases locales jetables** (`127.0.0.1`, bases `dbx_test_<aléatoire>`, dossier de données temporaire). Jamais sur une base réelle, distante ou de production.
- Aucun secret dans le code, les journaux, les rapports, les tickets ou les captures. Les tests utilisent `DATABRIDGE_SECRET_STORE=session` (comportement par défaut sous Vitest) et n'accèdent jamais au trousseau du système.
- Le serveur n'écoute que sur la boucle locale ; ne pas affaiblir les contrôles `Host`, `Origin`, anti-CSRF ni le secret de session.

Pour une faille de sécurité, voir [SECURITY.md](SECURITY.md) : pas de ticket public.

## Licence

En contribuant, vous acceptez que votre contribution soit publiée sous la licence [MIT](LICENSE) du projet.
