# Politique de sécurité

## Signaler une faille

Ne publiez pas de faille dans un ticket, une discussion ou une *pull request* publics.

Utilisez le signalement privé de GitHub : onglet **Security** du dépôt, puis **Report a vulnerability** (<https://github.com/RyanElr/databridge/security/advisories/new>). Décrivez la version concernée, le système, les étapes pour reproduire et l'impact. N'incluez aucun identifiant ni aucune donnée réelle.

Projet personnel maintenu sur le temps libre : les réponses se font au mieux, sans délai garanti. Merci de laisser un délai raisonnable de correction avant toute divulgation publique.

## Versions prises en charge

Seule la dernière version publiée reçoit des correctifs.

## Périmètre

Dans le périmètre :

- le serveur local (contrôles `Host`, `Origin`, anti-CSRF, secret de session, écoute limitée à la boucle locale) ;
- la gestion des mots de passe (trousseau du système, mémoire de session, masquage dans les journaux et rapports) ;
- les garanties sur les données : source jamais modifiée, jamais d'écrasement ni de suppression de données MongoDB, fichiers temporaires et sauvegardes protégés ;
- l'application de bureau Electron (isolement de la fenêtre, navigation, fusibles) ;
- les workflows GitHub Actions et la chaîne de publication des installeurs.

Hors périmètre :

- les MongoDB Database Tools, MongoDB et les dépendances tierces (à signaler à leurs auteurs) ;
- l'absence de signature Developer ID / Windows des installeurs, déjà documentée ;
- un attaquant qui contrôle déjà le compte de l'utilisateur sur la machine (limite documentée du secret de session) ;
- les sauvegardes non chiffrées, limite documentée.
