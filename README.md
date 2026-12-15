# Célia

Bot WhatsApp autonome basé sur Baileys, destiné à la gestion des groupes. Les messages privés ne sont pas traités.

## Socle inclus

- Connexion WhatsApp depuis la page d’administration à `/` avec code de liaison ou QR code. L’accès admin utilise le mot de passe configuré via `ADMIN_PASSWORD_SHA256` dans `config.js`. Si aucun mot de passe ni jeton n’est configuré, le serveur crée un jeton local dans `data/admin-token.txt` et l’affiche une seule fois dans ses logs.
- Gestion des groupes dans `system/group-handler.js` : accueil aléatoire, acceptation automatique des demandes d'adhésion, anti-spam et suppression des liens envoyés par les membres (admins exemptés; désactivation possible par groupe avec `antilink: false` dans `data/groupSetting.json`).
- Le handler de groupe est dans `handler.js`. Célia comprend les images et transcrit les audios ordinaires, répond lorsqu'on l'appelle et peut intervenir rarement dans une discussion ou relancer le groupe après une période calme.
- Les commandes de promotion, retrait des droits admin, exclusion et partage du lien du groupe ne sont exécutées qu'après vérification que l'auteur est administrateur.
- La lecture automatique des messages de groupe est activée par `AUTO_READ_GROUP_MESSAGES` dans `config.js`.
- Les messages, images et audios en vue unique sont ignorés.
- Les réponses alternent entre texte et note vocale Google Gemini TTS. Célia joint souvent un sticker illustré, avec des réponses parfois sans sticker.
- Les notes vocales entrantes sont transcrites pour détecter le prénom « Célia ».
- Le prompt de personnalité fourni est conservé dans `system/celia-prompt.txt`.
- Vérification de santé et état des sessions.

Le prompt définit le style et les limites de Célia. L'IA de groupe et ses fonctions médias utilisent Gemini.

## Démarrage local

1. Installer les dépendances avec `npm ci`.
2. Renseigner les paramètres directement dans `config.js`.
3. Lancer avec `npm start`.
4. Ouvrir `/`, saisir le mot de passe admin, puis choisir Code de liaison ou QR code.

Les données de connexion WhatsApp et les fichiers d’état restent locaux et sont ignorés par Git.

## Déploiement VPS

Le workflow `.github/workflows/deploy-vps.yml` déploie automatiquement chaque push sur `main` dans `/opt/celia`, puis redémarre le service systemd `celia`. Le VPS doit déjà avoir Node.js/npm, le service systemd `celia` configuré et le compte SSH autorisé à exécuter `sudo mkdir`, `sudo tar` et `sudo systemctl` sans interaction.

Dans **Settings → Secrets and variables → Actions**, configure les secrets `VPS_HOST`, `VPS_USER`, `VPS_SSH_PRIVATE_KEY` et `VPS_KNOWN_HOSTS` (entrée d’hôte connue vérifiée, incluant le port utilisé). `VPS_SSH_PORT` est facultatif et vaut `22` par défaut. Le déploiement conserve les dossiers `accounts/` et `data/` présents sur le serveur.
