# Journal — agent live (plan du 16/12/2026)

Une entrée par lot du plan `docs/reports/live-agent-plan-2026-12-16.md`. Chaque entrée dit ce qui a changé, ce qui a été mesuré, ce qui a été vérifié, et ce qui ne l'a pas été.

## État de départ (avant le lot 0)

- `npm test` : 273 tests, 270 réussis, 0 échec, 3 ignorés (2 « vrai Blender », 1 « lien Opale »), environ 17 s.
- `cargo test --workspace` : 541 réussis, 0 échec, 8 ignorés (réseau ou stockage).
- Branche `codex/live-agent`, créée depuis `codex/windows-beta` (0f26eba).

## Lot 0 — Mesurer et sécuriser

### Écarts entre le plan et le code

Quand le code contredisait le plan, c'est le code qui a été suivi.

- **Bug trouvé** : le schéma de l'outil `computer` (`zaalis-extensions/src/computer.rs`) refusait toute propriété inconnue (`additionalProperties: false`) et ne déclarait pas `confirm`. Or le pont demande au modèle de renvoyer `"confirm": true` après l'accord de l'utilisateur. Le modèle ne pouvait donc pas confirmer une action sensible refusée. `confirm` est maintenant déclaré, pour l'action seule et pour chaque étape d'un `batch`, et un test le vérifie.
- **Clics sans contrôle** : sous Windows, les clics, le défilement et le glisser passaient par `mouse_event`, qui ne renvoie rien. Seul le clavier passait par `SendInput`, et son retour était ignoré. Tout passe maintenant par `SendInput`, et le nombre d'événements réellement insérés est vérifié.
- **Liste des actions** : `ACTIONS` (Node) en compte 22, avec `ask`, que le serveur redirige vers `request_user_input`. Le schéma Rust en déclare 21. Rien n'a été changé ici.
- **Processus de fond** : l'annulation d'un tour arrêtait l'outil `run` et les sous-agents, qui reçoivent un jeton enfant. Elle n'arrêtait pas les processus lancés par `process start`.
- **`/api/automation/stop` et `/status`** ne vérifient pas l'utilisateur. Tout utilisateur connecté au serveur peut arrêter le contrôle du PC en cours. Ce n'est pas une faiblesse (arrêter est toujours sûr), donc rien n'a été changé. `status` montre en revanche les derniers événements à tout utilisateur connecté. Point à revoir si le serveur devient multi-utilisateur.

### Ce qui a changé

- **« Arrêter le travail » arrête tout le tour.** Le bouton de la barre, l'IDE et `/api/automation/stop` passent tous par `AutomationManager.stop()`, qui fait, dans l'ordre :
  1. il coupe le geste en cours : le processus PowerShell est tué, ou la requête HTTP du pont macOS est annulée ;
  2. il interrompt un `wait` ;
  3. il appelle les gestionnaires d'arrêt inscrits par le serveur ; celui-ci annule le `AbortController` du tour, le pont Node envoie `session.cancel` au cœur Rust, puis tue les processus de fond **lancés pendant ce tour** (ceux qui tournaient avant sont laissés) ;
  4. il relâche les touches et boutons que le geste coupé tenait (`release_inputs`, qui ne relâche que ce qui est réellement enfoncé, d'après `GetAsyncKeyState`) ;
  5. il ferme la barre.

  Le résultat de l'outil coupé n'est rendu à l'agent qu'après tout cela. Le cœur ne peut donc pas lancer un autre outil entre-temps.
- **Côté Rust** : `runner.rs` vérifie l'annulation avant chaque outil d'un tour séquentiel et au début de `invoke_tool_dispatch`. Avant, il ne la vérifiait qu'en haut de la boucle.
- **Mesures par tour** : un nouvel événement `round_timed` donne pour chaque tour l'attente du modèle, le premier jeton, le temps passé dans les outils (outil par outil), le nombre d'images et leur taille. `RustAgentBridge` les renvoie dans `timings`, et `AutomationManager` garde la durée et la taille d'image de chaque action (`snapshot().timings`).
- **Refus de Windows détectés** :
  - `SendInput` partiel ou nul donne l'erreur `input-blocked`, et le modèle lit « l'action n'a PAS eu lieu » ;
  - `SetCursorPos` en échec est aussi détecté ;
  - une fenêtre active d'intégrité supérieure (administrateur) donne l'erreur `input-blocked-elevated` **avant** tout geste.
- **Garde de fenêtre dans `batch`** :
  - au départ, la fenêtre active doit être celle de la dernière capture (`expect_window`, envoyé seulement si aucun geste n'a eu lieu depuis) ;
  - entre deux étapes, la fenêtre doit rester la même, du même processus, ou appartenir à la même chaîne de propriétaires (boîtes de dialogue) ;
  - un changement est accepté seulement juste après un clic, un `mouse_up`, Entrée, Échap, ou un raccourci Win, Alt ou Ctrl ; il est alors noté dans la réponse ;
  - sinon le `batch` s'arrête avec `foreground-changed`.
- **Option « Confirmer quand même les actions sensibles »** (Réglages → Modèles par défaut, FR et EN), désactivée par défaut. En Auto/Bypass, elle garde les confirmations des modes supervisés : boutons Supprimer, Envoyer ou Payer, et saisie d'un secret. Les numéros de carte et les champs mot de passe restent refusés dans tous les modes, comme avant.
- **README** : la section sur le contrôle du PC disait que l'agent refusait tout bouton Supprimer, Envoyer ou Payer. C'était faux en Auto/Bypass. Le texte décrit maintenant les modes, l'option et l'arrêt.
- **Banc de référence** :
  - `scripts/live-agent/bench.js` et `scripts/live-agent/test-app.ps1` (une petite application WinForms qui écrit son état en JSON) ;
  - le harnais ouvre et ferme lui-même ses fenêtres, et ignore la Calculatrice si une autre est déjà ouverte.

### Tests ajoutés

- `test/live-agent-stop.test.js` (bout en bout : vrai serveur, vrai `zaalis-agentd`, faux modèle, faux bureau HTTP). Le modèle demande un processus de fond, puis un `computer wait` de 8 s, puis un `run`. L'utilisateur appuie sur « Arrêter » pendant l'attente. Le test vérifie :
  - le tour se termine tout de suite (environ 1 s après l'arrêt) ;
  - la commande `run` n'est pas exécutée (pas de fichier témoin) ;
  - le modèle n'est plus appelé ;
  - aucun geste n'atteint le bureau ;
  - le processus de fond du tour est arrêté.

  **Contre-épreuve faite** : sans le branchement de l'arrêt dans `server.js`, le test échoue (« the turn did not end after the stop » : le tour continuait).
- `test/automation-manager.test.js` (+6 tests) :
  - l'arrêt coupe le geste en cours et la pause, relâche les touches, appelle les gestionnaires, puis refuse les actions suivantes ;
  - un double arrêt n'a pas d'effet de plus ;
  - la fin normale d'un tour ne court-circuite pas un arrêt en cours ;
  - l'option « confirmer quand même » ;
  - les erreurs `input-blocked` ;
  - `expect_window` et `foreground-changed`.
- `test/live-agent-desktop.test.js`, seulement avec `ZAALIS_DESKTOP_TESTS=1`, sur deux fenêtres de l'application de test. Il vérifie :
  - un `batch` s'arrête si une autre fenêtre passe devant et n'écrit nulle part ;
  - un `batch` accepte la boîte de dialogue ouverte par son propre clic ;
  - « Arrêter » relâche une touche Maj maintenue par `hold_key`.

  **Lancé sur ce PC : 2/2 réussis.**
- `runner.rs` : test du calcul de la taille des images. `computer.rs` : `confirm` présent dans le schéma.

### Mesures de départ (banc, 10 tâches × 3 passages)

Pilote scripté : il remplace le modèle et répond tout de suite. Les temps mesurent donc la mécanique (serveur, cœur, pont PowerShell), pas la réflexion d'un modèle. Le temps d'un vrai modèle sera mesuré au lot 6, avec le modèle de vision local. Rapport complet : `docs/reports/live-agent-bench/lot0-baseline.json`.

| tâche | réussite | temps médian | appels au modèle | temps outils | images |
|---|---|---|---|---|---|
| app_validate (clic sur un bouton) | 3/3 | 2803 ms | 4 | 2246 ms | 133 Ko |
| app_add_name (champ + bouton) | 3/3 | 3991 ms | 6 | 3503 ms | 134 Ko |
| app_options (case + bouton radio) | 3/3 | 4051 ms | 6 | 3548 ms | 200 Ko |
| app_scroll_select (défiler puis cliquer) | 3/3 | 3757 ms | 6 | 3270 ms | 203 Ko |
| app_shortcut (Ctrl+Maj+K ×2) | 3/3 | 2443 ms | 4 | 1973 ms | 132 Ko |
| app_menu (Fichier > Exporter) | 3/3 | 3791 ms | 6 | 3296 ms | 202 Ko |
| app_form_batch (formulaire en un batch) | 3/3 | 3176 ms | 4 | 2708 ms | 137 Ko |
| app_drag (glisser-déposer) | 3/3 | 3217 ms | 4 | 2732 ms | 132 Ko |
| app_dialog_batch (boîte de dialogue dans un batch) | 3/3 | 3515 ms | 4 | 2961 ms | 133 Ko |
| calc_multiply (Calculatrice 12×34) | 3/3 | 2660 ms | 4 | 2170 ms | 50 Ko |

Taux de réussite : 100 % (30/30).

Durée médiane par action :

| action | médiane | max |
|---|---|---|
| inspect | 774 ms | 1278 ms |
| click | 506 ms | 899 ms |
| type | 500 ms | 663 ms |
| key | 476 ms | 488 ms |
| scroll | 480 ms | 490 ms |
| batch | 1105 ms | 1347 ms |
| drag | 1091 ms | 1121 ms |

Environ 450 ms de chaque action viennent du lancement de PowerShell : c'est la cible du lot 3. Chaque contrôle après un geste coûte un appel au modèle de plus, plus une inspection : c'est la cible du lot 1.

### Suites après le lot 0

- `npm test` : 282 tests, 277 réussis, 0 échec, 5 ignorés (les 3 d'avant, plus les 2 tests de bureau sous drapeau).
- `cargo test --workspace` : 542 réussis, 0 échec, 8 ignorés.

### Non vérifié, ou limites

- **Sous-agents** : leur arrêt repose sur le jeton enfant existant. Aucun test de bout en bout ne le vérifie avec un vrai sous-agent.
- **Fenêtre administrateur** (`input-blocked-elevated`) : pas testée en vrai, car il faudrait ouvrir une fenêtre élevée, ce qui demande l'UAC. Seule la traduction du message est testée.
- **Garde de fenêtre** : vérifiée sous Windows seulement. Les ponts macOS et Linux ne renvoient pas `foreground` et ne reçoivent donc jamais `expect_window` (comportement inchangé). L'arrêt (abandon de la requête HTTP) vaut pour macOS, mais n'y a pas été testé.
- **Tâches absentes du banc** :
  - **Bloc-notes, retiré.** Le Bloc-notes de Windows 11 restaure les onglets précédents de l'utilisateur dans toute fenêtre qu'il ouvre, donc un test ne peut pas se limiter à son propre document. Pendant la mise au point, la frappe est allée dans l'onglet vide du test (0 caractère avant, 18 après). Vérifié aussi en ne cherchant que le texte du test : aucun onglet enregistré de l'utilisateur ne le contient. **En revanche, les essais ont laissé quelques onglets `note-….txt` (fichiers temporaires supprimés) dans la session du Bloc-notes.** Ils n'ont pas été supprimés, pour ne pas risquer la session de l'utilisateur : il suffit de les fermer.
  - **Explorateur, absent** : c'est aussi le bureau et la barre des tâches de l'utilisateur.
  - **Blender, absent.**

  Les remplaçants sont la tâche « boîte de dialogue » et les tâches de l'application de test.
