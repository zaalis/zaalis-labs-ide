# Plan des gros chantiers

Établi le 2026-12-22 à partir du commit `4f3ffd5`.

## État

| Chantier | État | Commits | Reste à faire |
| --- | --- | --- | --- |
| 1. Sécurité restante | fait | `8a1aa0a` | rien |
| 2. Découpage de `server.js` | fait | `951a24b`, `913f7ba` | les types ne sont contrôlés que sur les modules du serveur |
| 3. SQLite | fait | `50c4869` | retirer l'import JSON dans deux versions au plus tôt |
| 4. Revues de PR et issues | fait | `73f0b4e`, `810bdc9` | un essai sur une vraie PR de test |
| 5. Allègement du dépôt | contrôle CI fait, réécriture répétée sur une copie | `810bdc9` | médias vers les Releases, réécriture réelle : votre accord est nécessaire |

La suite est le plan d'origine, gardé tel quel.

## Ordre conseillé

| Ordre | Chantier | Taille | Risque | Pourquoi à cette place |
| --- | --- | --- | --- | --- |
| 1 | Sécurité restante | petite | faible à moyen | gain immédiat, peu de code |
| 2 | Découpage de `server.js` | grosse | moyen | rend les chantiers 3 et 4 plus sûrs |
| 3 | SQLite | grosse | élevé (données) | après le découpage, le stockage est isolé |
| 4 | Revues de PR et issues | moyenne | faible | nouveauté, plus simple à ajouter dans un module à part |
| 5 | Allègement du dépôt | petite à moyenne | élevé (irréversible) | à faire seul, branches fusionnées |

Chaque étape fait un commit et se termine par `npm test`, `cargo test` et une compilation.

## 1. Sécurité restante

**Clé du coffre.** Aujourd'hui elle dérive du fichier `secret`, lisible par tout programme de l'utilisateur.

1. Sous Windows, chiffrer le contenu de `secret` avec DPAPI (compte courant). Ailleurs, garder le fichier avec des droits `0600`.
2. Migrer au démarrage : lire l'ancien secret, l'écrire protégé, relire, puis seulement remplacer.
3. Garder la même valeur de secret, pour que les clés API, les sessions et les liens mobiles restent valides.

Fini quand : un test couvre la migration, et une clé enregistrée avant reste lisible après.
Limite : DPAPI protège d'un autre compte et d'une copie du disque, pas d'un programme lancé sous le même compte.

**Mises à jour.** Comparer le SHA-256 du fichier téléchargé à l'empreinte que GitHub publie pour chaque fichier de release, avant de lancer l'installateur. Refuser si elle manque ou diffère.

**Lien de réinitialisation.** Ne plus le renvoyer dans la réponse quand le navigateur ne s'ouvre pas. L'écrire dans un fichier du dossier de données et afficher son chemin.

## 2. Découpage de `server.js`

`server.js` fait 5 821 lignes et seuls deux modules de routes sont déjà sortis (dont `git-routes.js`, le modèle à suivre : `register(app, dépendances)`).

1. Avant tout : un test qui liste toutes les routes (méthode et chemin). Il doit rester identique à chaque étape.
2. Sortir le socle partagé : dossiers de données, coffre, utilisateurs, authentification.
3. Sortir un domaine par commit, du plus isolé au plus lié : VM et essaim (28 routes), MCP et skills (16), modèles locaux GGUF et Ollama, abonnements (Claude Code, ChatGPT, Antigravity), terminal et fichiers, discussions, mise à jour, mobile.
4. Ajouter ensuite ESLint et `// @ts-check` sur les nouveaux modules seulement.
5. Traiter les 240 blocs `catch` vides module par module : journaliser, ou commenter pourquoi l'erreur est ignorée.

Fini quand : `server.js` ne fait plus que démarrer et assembler, et l'exécutable compilé répond sur les mêmes routes.
Ne pas faire en même temps : changer un comportement. On déplace seulement.

## 3. Passage à SQLite

Aujourd'hui les utilisateurs sont dans `users.json` et les discussions dans le dossier `chats`, en fichiers réécrits en entier. Le noyau Rust utilise déjà SQLite (`zaalis-store`).

1. Vérification préalable, bloquante : `node:sqlite` doit fonctionner dans l'exécutable produit par `pkg` (cible Node 22). Sinon choisir entre changer de cible Node et embarquer un module natif.
2. Créer une couche de stockage avec la même interface que le code actuel, d'abord sur les fichiers JSON.
3. Ajouter la version SQLite derrière cette interface, avec les mêmes tests sur les deux.
4. Migration au premier démarrage : sauvegarde des JSON, import dans une transaction, comptage comparé. En cas d'échec, continuer sur les JSON.
5. Migrer les discussions d'abord, les utilisateurs et les clés ensuite.
6. Garder la sauvegarde JSON pendant au moins deux versions, avec un export pour revenir en arrière.

Fini quand : la migration est testée sur une copie de vraies données, y compris un fichier abîmé et une interruption au milieu.

## 4. Revues de PR et issues

S'appuyer sur `workspace.rs` (appels API GitHub et droits par dépôt), pas sur de nouveaux appels `gh`.

1. Lire : liste des PR et des issues, diff d'une PR, commentaires existants.
2. `/issue <n>` : créer la branche et mettre le texte de l'issue dans le brouillon, présenté comme une donnée et non comme une instruction.
3. `/review <n>` : l'agent prépare les remarques par fichier et ligne, affichées dans l'IDE.
4. Publier seulement après confirmation explicite, en un seul envoi de revue. Jamais d'approbation ni de fusion automatique.

Fini quand : tests avec une API GitHub simulée, puis un essai réel sur une PR de test.

## 5. Allègement du dépôt

L'historique pèse 1,49 Gio, mais les fichiers actuels environ 96 Mo. La cause principale est `native/installer/zaalis-setup.exe` (environ 1,3 Go dans l'historique), suivi des vidéos `video-pub` (environ 190 Mo).

Étape sans risque :

1. Sortir `glyphes/media` et les autres gros médias vers les Releases.
2. Ajouter un contrôle en CI qui refuse tout nouveau fichier de plus de 5 Mo.

Étape irréversible, seulement avec votre accord explicite :

3. Sauvegarde complète (`git clone --mirror`) gardée hors de GitHub.
4. Fusionner ou fermer toutes les branches et PR ouvertes.
5. Retirer l'installateur et les vidéos de l'historique avec `git filter-repo`, puis forcer le push.

Conséquences : tous les identifiants de commit changent, les clones et forks existants doivent être refaits, les liens vers d'anciens commits peuvent casser. Vérifier que les releases et leurs fichiers restent intacts.

## Hors de ce plan

Traduction du noyau Rust, accessibilité, polices hors ligne, politique de confidentialité, shell persistant et export de diff dans les VM, affichage du coût, lint après édition.

## Décisions qui vous reviennent

1. Le droit GitHub par défaut passe-t-il en lecture seule ?
2. L'inscription doit-elle se fermer après le premier compte ?
3. Acceptez-vous de réécrire l'historique Git (étape 5, points 3 à 5) ?
4. Achetez-vous un certificat pour signer l'installateur ?
5. Quand fusionner `codex/windows-beta` dans `main` ? À faire avant le chantier 2, pour éviter de gros conflits.
