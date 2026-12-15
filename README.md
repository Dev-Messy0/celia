# Célia

Bot WhatsApp autonome basé sur Baileys, destiné à la gestion des groupes. Les messages privés ne sont pas traités.

## Socle inclus

- Connexion WhatsApp par code de liaison et restauration locale de session.
- Gestion des groupes existante dans `system/group-handler.js` : accueil, anti-spam, anti-liens et protections réservées aux administrateurs.
- Le handler IA de groupe est dans `handler.js`. Il répond dans les groupes quand Célia est mentionnée, appelée par son prénom ou quand on répond à l'un de ses messages.
- Les réponses alternent entre texte et note vocale Google Gemini TTS. Célia joint souvent un sticker illustré, avec des réponses parfois sans sticker.
- Le prompt de personnalité fourni est conservé dans `system/celia-prompt.txt`.
- Vérification de santé et état des sessions.

Le prompt définit le style et les limites de Célia. Le moteur de réponse IA dans les groupes reste à connecter.

## Démarrage local

1. Installer les dépendances avec `npm ci`.
2. Copier `.env.example` vers `.env`, puis renseigner `CELIA_GEMINI_API_KEY`. `CELIA_TTS_MODEL` et `CELIA_TTS_VOICE` permettent de choisir la synthèse vocale et la voix.
3. Définir `CELIA_OWNER_NUMBER` si des fonctions propriétaire sont activées.
4. Lancer avec `npm start`.
5. Demander un code de liaison depuis une interface locale de confiance via `/pair?number=...`.

Les données de connexion WhatsApp et les fichiers d’état restent locaux et sont ignorés par Git. Ne publie jamais de session ni de clé API.
