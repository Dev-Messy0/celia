# Célia

Bot WhatsApp autonome basé sur Baileys, destiné à la gestion des groupes. Les messages privés ne sont pas traités.

## Socle inclus

- Connexion WhatsApp par code de liaison et restauration locale de session.
- Gestion des groupes existante dans `system/group-handler.js` : accueil, anti-spam, anti-liens et protections réservées aux administrateurs.
- Identité conversationnelle et règles de réponse de Célia dans `system/celia-prompt.js`.
- Vérification de santé et état des sessions.

Le prompt définit le style et les limites de Célia. Le moteur de réponse IA dans les groupes reste à connecter.

## Démarrage local

1. Installer les dépendances avec `npm ci`.
2. Définir `CELIA_OWNER_NUMBER` si des fonctions propriétaire sont activées.
3. Lancer avec `npm start`.
4. Demander un code de liaison depuis une interface locale de confiance via `/pair?number=...`.

Les données de connexion WhatsApp et les fichiers d’état restent locaux et sont ignorés par Git. Ne publie jamais de session ni de clé API.
