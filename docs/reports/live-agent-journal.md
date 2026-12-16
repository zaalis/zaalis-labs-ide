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

## Lot 1 — Supprimer les temps morts

### Ce qui a changé

- **Nouvel état renvoyé après un geste (Windows).** Gestes concernés : `click`, `double_click`, `triple_click`, `drag`, `scroll`, `mouse_up`, `type`, `key`, `activate_app` et `batch`.
  - Quand le geste réussit, le pont PowerShell attend que la fenêtre active soit calme : trois échantillons identiques, environ 90 ms d'écart, au plus 1,5 s. Il l'inspecte ensuite dans le même processus, sans relancer PowerShell.
  - La réponse au modèle dit « Écran stable après N ms. Nouvel état (inutile de refaire inspect pour vérifier) : … ». Si l'écran bouge encore, elle le dit aussi.
  - L'inspection reprend les réglages du dernier `inspect` du modèle : taille, éléments, OCR.
- **Seulement les changements**, quand la fenêtre (hwnd) et son cadrage (position, taille, taille d'image) sont ceux de la capture précédente, et que les deux arbres sont complets :
  - la réponse liste les éléments ajoutés, modifiés (avec leur nouveau cadre) et disparus, ainsi que les lignes OCR nouvelles et disparues ;
  - pas de nouvelle image, sauf si seuls les pixels ont changé (canevas, vue 3D) ;
  - **l'état complet est renvoyé en cas de doute** : autre fenêtre, fenêtre déplacée ou redimensionnée, arbre tronqué, erreur d'OCR ou d'UIA, premier regard, ou écran presque entièrement nouveau (plus de 60 % des éléments changés).
- **`wait_for`** (texte, rôle facultatif, `gone`, délai de 0,5 à 30 s) :
  - attend un texte ou un contrôle (UIA, sinon OCR) au lieu d'un délai fixe, puis donne l'état de l'écran ;
  - l'arrêt l'interrompt tout de suite ;
  - implémenté dans `AutomationManager` en interrogeant `inspect`, donc il fonctionne avec tous les ponts ; il n'est pas accepté dans un `batch` ;
  - ajouté au schéma Rust (22 actions), avec la description de l'outil.
- **macOS et Linux : comportement inchangé.** `lookAfter` n'est activé que pour le pont Windows natif. Un pont qui ignore `after` répond comme avant, et un test le vérifie.

### Mesures (banc, 10 tâches × 3 passages, même pilote scripté)

Rapport : `docs/reports/live-agent-bench/lot1.json`.

| | lot 0 | lot 1 |
|---|---|---|
| Réussite | 30/30 | 30/30 |
| Appels au modèle (total) | 144 | **105 (−27 %)** |
| Images envoyées (total) | 4,4 Mo | **1,9 Mo (−57 %)** |
| Temps total, pilote instantané | 102,5 s | 101,4 s |
| `click` (médiane) | 506 ms | 1202 ms (geste + attente de stabilité + inspection) |
| `inspect` seul (médiane) | 774 ms | 753 ms |

Appels au modèle par tâche (lot 0 → lot 1) :

| tâche | lot 0 | lot 1 |
|---|---|---|
| validate | 4 | 3 |
| add_name | 6 | 5 |
| options | 6 | 4 |
| scroll_select | 6 | 4 |
| shortcut | 4 | 3 |
| menu | 6 | 4 |
| form_batch | 4 | 3 |
| drag | 4 | 3 |
| dialog_batch | 4 | 3 |
| calc | 4 | 3 |

**Critère « Validé quand » atteint** : chaque « geste puis contrôle » prend un appel au modèle au lieu de deux, sur toutes les tâches, sans baisse de réussite.

Avec un pilote qui répond en 0 ms, le temps total reste le même : environ 0,6 s de plus par geste, mais un appel au modèle de moins par contrôle. Avec un vrai modèle (1 à 5 s par appel), le gain est d'environ 39 appels × la latence du modèle sur le banc. Il n'est pas encore mesuré : ce sera fait au lot 6, avec le modèle local.

### Tests

- `test/automation-manager.test.js` (+6) :
  - nouvel état en un seul appel, avec les réglages du modèle ;
  - liste des changements ;
  - état complet dans chaque cas de doute ;
  - écran encore en mouvement, et image renvoyée quand seuls les pixels changent ;
  - aucun changement sans prise en charge du pont (macOS, Linux), ni pour un geste en échec ;
  - `wait_for` sur un texte, un contrôle et `gone` ;
  - délai dépassé et arrêt.
- `test/live-agent-desktop.test.js` (+1, avec `ZAALIS_DESKTOP_TESTS=1`) : sur l'application de test, un vrai clic renvoie « Validé » dans l'état stable, et `wait_for` le trouve. **3/3 réussis sur ce PC.**
- Schéma Rust : `wait_for` présent, absent des étapes d'un `batch`, `timeout` ≤ 30.
- Suites : `npm test` 288 tests (283 réussis, 0 échec, 5 ignorés) ; `cargo test --workspace` 542 réussis, 0 échec, 8 ignorés.

### Non vérifié, ou limites

- Le temps gagné avec un vrai modèle n'est pas mesuré (le pilote est scripté).
- **Attente de stabilité** :
  - une animation continue (vidéo, spinner) atteint toujours le plafond de 1,5 s, et c'est signalé au modèle ;
  - un changement qui arrive plus de 200 ms après un écran calme peut être manqué : c'est alors l'état du lot 0, et le modèle peut refaire `inspect` ou utiliser `wait_for`.
- **`wait_for` sous Windows** interroge environ toutes les 0,8 s, à cause du démarrage de PowerShell. Le lot 3 doit réduire ce délai.
- **Écart avec le plan** : celui-ci parle des « éléments modifiés quand la fenêtre est la même ». Un `inspect` demandé explicitement par le modèle reste complet. Seul l'état qui suit un geste est envoyé en différence, car un `inspect` explicite sert souvent à reprendre ses repères.

## Lot 2 — consignes pendant la tâche et reprise en main (2026-12-16)

### Ce qui a changé

- **Protocole** (`zaalis-protocol`) :
  - nouvelle méthode `session.steer {session_id, text, urgent, id?}` ;
  - nouvel événement `steer_applied {agent_id, id, text, urgent}` ;
  - liaisons JS régénérées.
- **Cœur** (`zaalis-agent`) :
  - la session tient une file de consignes, vidée au début de chaque tour, avec au plus 8 000 caractères par consigne ;
  - `runner.rs` lit la file en haut de chaque tour de modèle de l'agent principal, donc après les résultats d'outils et avant l'appel suivant. Il émet `steer_applied` et ajoute la consigne à l'historique, avec un préfixe qui dit qu'elle prime sur les précédentes. Elle n'est jamais collée au message d'images des outils, qui est retiré au tour suivant ;
  - chaque tour du modèle a son propre jeton d'annulation, enfant de celui du tour complet. Une consigne urgente l'annule : le flux du modèle s'arrête, ses appels d'outils ne sont pas exécutés, le texte déjà écrit est gardé avec la mention « [interrompu par l'utilisateur] », et le tour suivant commence aussitôt avec la consigne. Une consigne urgente qui arrive entre deux tours annule le tour qui allait commencer ;
  - une consigne arrivée pendant que l'agent concluait relance un tour au lieu d'être perdue ;
  - les sous-agents ne lisent pas les consignes : seul l'agent principal les reçoit.
- **Démon** (`zaalis-agentd`) : `session.steer` est dispatché vers `AgentSession::steer`.
- **Node** :
  - `RustAgentBridge.steer(userId, sessionId, …)` vérifie que la session appartient à l'utilisateur ;
  - route `POST /api/agent-steer` (authentifiée). Une consigne urgente appelle aussi `automationManager.interrupt`, et une consigne rend la main au bureau s'il était en pause.
- **`AutomationManager`** :
  - un contrôleur d'abandon par action, combiné avec celui de la session (`AbortSignal.any`) ;
  - `interrupt()` coupe le geste ou l'attente en cours et relâche ce qu'il tenait, sans arrêter la session ;
  - nouvel état `paused`, avec `pause()` et `resume()`. La pause coupe le geste en cours. Pendant la pause, un appel `computer` attend la reprise ou l'arrêt, jusqu'à 100 s ; au-delà, il est refusé avec une consigne d'attente ;
  - nouveaux messages pour le modèle : « interrompue par une nouvelle consigne » et « l'utilisateur a pris la main ».
- **Reprise en main** : dans la barre Windows (processus WPF existant), des crochets bas niveau souris et clavier, `WH_MOUSE_LL` et `WH_KEYBOARD_LL`, en C# dans le script :
  - les entrées marquées `LLMHF_INJECTED` ou `LLKHF_INJECTED` (avec leurs variantes à faible intégrité) sont celles de l'agent, et sont ignorées ;
  - une vraie entrée met en pause : déplacement de plus de 24 px en moins de 300 ms, clic ou molette ;
  - deux Échap réels en moins de 700 ms arrêtent la tâche ;
  - rien n'est avalé : chaque événement continue vers Windows ;
  - la barre affiche « Reprendre » pendant la pause. Après une reprise, les mouvements sont ignorés pendant 3 s, le temps de s'écarter de la barre ;
  - routes `pause-bridge`, `resume-bridge` et `state-bridge`, protégées par le même secret que `stop-bridge` ; elles ne peuvent ni démarrer ni faire agir une tâche ;
  - route authentifiée `/api/automation/resume`, pour l'utilisateur propriétaire ;
  - `ZAALIS_OVERLAY_TAKEOVER=0` désactive les crochets, et `ZAALIS_OVERLAY_TAKEOVER_LOG` écrit un diagnostic.
- **Interface** :
  - chaque message en attente a un bouton « Envoyer maintenant » (FR) / « Send now » (EN) pendant un tour en cours, en conversation simple comme en équipe Rust ;
  - un message avec pièce jointe attend la fin du tour ;
  - un message que l'agent n'a pas lu revient en tête de la file à la fin du tour ;
  - la frise affiche « Consigne prise en compte… ».
- **README** : deux lignes, sur « Envoyer maintenant » et sur la reprise en main.

### Constats

- `SetCursorPos`, utilisé par le pont pour placer le curseur, ne passe pas par les crochets bas niveau. Les clics, la molette et les touches du pont (`SendInput`) y arrivent marqués comme injectés. Vérifié avec une sonde sur ce PC.
- Le plan parle d'une file lue « après les résultats d'outils ». Une consigne non urgente n'interrompt donc pas une commande `run` déjà lancée. Une consigne urgente coupe le flux du modèle et les gestes ou attentes `computer`, mais pas une commande shell en cours, qui va à son terme ou s'arrête avec « Arrêter ».
- Un logiciel tiers qui injecte des entrées (prise en main à distance, macros) est vu comme l'agent, et ne met donc pas en pause.

### Mesures

| mesure | résultat |
|---|---|
| geste réel coupé (`hold_key` Maj), consigne urgente → touche relâchée, 5 essais | médiane 432 ms (430 à 450) |
| idem, reprise en main (`pause`) | médiane 437 ms (430 à 453) |
| consigne urgente → flux du modèle coupé (e2e, vrai `zaalis-agentd`) | < 1,5 s (borne du test) ; tour suivant < 2 s |
| consigne urgente → attente `wait` de 8 s coupée (e2e) | tour suivant < 2 s |
| crochets : gestes de l'agent (déplacement, glisser, clic, molette, Échap ×2, frappe) | 12 événements injectés vus, 0 pause, 0 arrêt |
| banc lot2 | 30/30 ; somme des médianes 31,7 s (lot 1 : 32,7 s) ; même nombre de tours (35) |

Les ~430 ms viennent surtout du démarrage d'un PowerShell pour `release_inputs`. Le geste lui-même est coupé dès l'abandon, car le PowerShell en cours est tué. Le lot 3, avec son processus permanent, doit réduire ce délai.

### Tests

- Rust :
  - `push_instruction`, qui ne colle pas la consigne au message d'images ;
  - consigne lue au tour suivant, après le résultat d'outil, avec `steer_applied` ;
  - consigne urgente qui coupe le flux et ses appels d'outils (le fichier demandé n'est pas écrit) ;
  - consigne d'un tour précédent abandonnée ;
  - consigne vide refusée.
- `test/live-agent-steer.test.js` (nouveau, vrai serveur et vrai `zaalis-agentd`) :
  - « plus lentement » est pris en compte dans le même tour, sans relancer la tâche ;
  - une consigne urgente coupe le modèle ;
  - une consigne urgente coupe un `wait` du bureau sans arrêter la session ;
  - une session inconnue est refusée.
- `test/automation-manager.test.js` (+3) : interruption, pause puis reprise, arrêt pendant une pause.
- `test/pending-queue.test.js` (+2) : consigne lue ou rendue à la file, envoi refusé.
- `test/live-agent-desktop.test.js` (+1) : consigne urgente puis reprise en main sur un vrai `hold_key`. **4/4 réussis sur ce PC.**
- Vérification visuelle de l'interface (serveur de démonstration) : les boutons s'affichent en FR et en EN, et sont désactivés pour un message avec pièce jointe.
- Suites : `npm test` 298 tests (292 réussis, 0 échec, 6 ignorés : Blender ×2, bureau ×3, Opale) ; `cargo test --workspace` 546 réussis, 0 échec, 8 ignorés.

### « Validé quand »

- « plus lentement » est pris en compte sans relancer la tâche : **oui**, de bout en bout, avec un pilote scripté. Le message arrive après le résultat d'outil, dans le même tour, avec un seul message de tâche.
- Toute action cesse dès qu'on touche la souris : **vérifié côté agent seulement**. Les gestes de l'agent ne déclenchent pas la pause, et `pause()` coupe un vrai geste en environ 0,44 s. **Un vrai mouvement de souris de l'utilisateur n'a pas été testé** : on ne peut pas le simuler, puisque toute entrée simulée est marquée comme injectée. C'est un essai manuel.

### Non vérifié

- La reprise en main avec la vraie souris et le double Échap réel : essais manuels.
- L'effet d'une consigne sur un vrai modèle : le pilote du test est scripté.
- Les sous-agents ne reçoivent pas les consignes. C'est voulu, mais ce n'est pas testé en équipe Rust de bout en bout.
- Linux et macOS : pas de crochets de reprise en main. Le reste (file, interruption) ne dépend pas de la plateforme, et les tests e2e passent par le faux bureau HTTP.

## Lot 3 — moteur natif Windows `zaalis-computerd` (2026-12-16)

### Ce qui a changé

- Nouvelle crate `rust/crates/zaalis-computerd`. C'est un processus permanent qui reçoit et renvoie du JSON par lignes sur stdin/stdout : `{"id","action"}` → `{"id","result"}`, et `{"cancel":id}` pour un arrêt. `unsafe` n'est permis que dans cette crate (`#![allow(unsafe_code)]`) ; le reste du workspace garde `deny`.
  - Il reprend le script du pont PowerShell (`BRIDGE_SCRIPT`), avec les mêmes champs, les mêmes erreurs et les mêmes délais entre gestes : status, request_permissions, cursor_position, move, click, double_click, triple_click, drag, scroll, type, key, hold_key, mouse_down, mouse_up, release_inputs, observe, inspect, wait, batch, et `after`.
  - Entrées : `SendInput`, dont la réponse est vérifiée (« input-blocked: SendInput a insere X/Y evenements »). Frappe en unités UTF-16 avec `KEYEVENTF_UNICODE`, par paquets de 64. Drapeau « étendu » pour les flèches. `VkKeyScanW` pour les caractères.
  - Protections reprises telles quelles :
    - champ mot de passe, détecté par `ES_PASSWORD` et par `IsPassword` d'UIA → `password-field` pour `type`, et pour les touches qui écrivent ou collent ;
    - cible sensible (`guard`) : élément sous le point ou élément qui a le focus, plus 3 parents → `sensitive-target` ;
    - fenêtre administrateur (niveaux d'intégrité) → `input-blocked-elevated` ;
    - lot interrompu si une autre application passe au premier plan → `foreground-changed`.
  - Perception :
    - écrans par `EnumDisplayMonitors` (principal d'abord) ;
    - processus en `PER_MONITOR_AWARE_V2` : coordonnées en pixels physiques sur chaque écran ;
    - capture GDI `BitBlt`, réduction par moyenne de zone, PNG maison (flate2) ;
    - signature 64×36, identique à celle du pont ;
    - OCR `Windows.Media.Ocr`, moteur créé une seule fois ;
    - arbre UIA par une requête de cache (`ElementFromHandleBuildCache`, parcours en largeur, mêmes limites : 220 éléments, 5000 nœuds, 2,5 s) ;
    - `open_windows`.
  - Chaque requête a son propre thread COM (MTA) : un `cancel` coupe un `hold_key`, un `drag` ou un `wait` en cours de route, et relâche ce qui était tenu.
- `src/runtime/windows-computerd.js` (nouveau) : client du moteur.
  - Il est lancé à la première action et ne retient pas Node quand il est inactif.
  - Un arrêt envoie `cancel`. Un délai dépassé renvoie une erreur `timeout`. Un plantage répond `computerd-exited` à toutes les requêtes en cours, puis le moteur redémarre à la requête suivante.
  - Après 3 plantages en 60 s, PowerShell prend le relais.
- `src/runtime/windows-computer.js` : `call()` passe par le moteur natif pour les actions qu'il porte. Le reste (lancement d'application, presse-papiers, menus, halo) reste sur PowerShell, comme un lot qui contient l'une de ces actions.
  - Après un plantage, une lecture est redemandée à PowerShell.
  - Un geste ne l'est pas, car il a peut-être déjà eu lieu : le modèle reçoit « inspect before retrying ».
- Retour à PowerShell :
  - réglage **Paramètres › Utiliser l'ancien moteur PowerShell** (`computerPowerShellEngine`), transmis par `AutomationManager.start({engine})` à chaque action, y compris au `release_inputs` qui suit un arrêt ;
  - ou la variable `ZAALIS_COMPUTER_ENGINE=powershell`.
- Empaquetage :
  - `npm run build:cli` compile `-p zaalis-computerd` ;
  - `scripts/stage-rust-binaries.ps1` copie `zaalis-computerd.exe` dans `native/dist` ;
  - `native/installer.iss` l'installe et l'arrête avant une mise à jour (`taskkill`) ;
  - `native/build_installer.bat` vérifie sa présence ;
  - `scripts/release/manifest.js` l'inclut.
- Licences : `docs/third-party/zaalis-computerd.md`. Toutes les dépendances sont sous MIT, Apache-2.0, Unlicense, Zlib ou 0BSD ; aucune GPL, AGPL ni FSL.
- `scripts/live-agent/test-app.ps1` : un champ masqué « Secret » et un bouton « Supprimer » inoffensif (un compteur), pour les tests de garde.
- README : une ligne.

### Écarts avec le plan

- **Capture GDI (`BitBlt`) au lieu de Windows Graphics Capture.** C'est ce que fait le pont PowerShell (`CopyFromScreen`) : le résultat est le même, au pixel près, et une capture complète en 4K ne coûte que quelques dizaines de ms. WGC servira au flux continu du lot 6 si c'est nécessaire.
- **Pas d'abonnement aux événements UIA, ni d'actions par motifs `Invoke` / `SetValue`.** Le plan les marque comme optionnels. Ils ne sont pas faits ici, et aucun nouveau chemin d'action n'est ajouté : seuls les gestes existants, avec leurs gardes.
- Les noms des éléments viennent du client UIA moderne (COM), et non plus du client .NET. Pour un contrôle WinForms qui déclare un `AccessibleName`, le moteur natif renvoie ce nom, celui que lit le Narrateur : « Libellé Courriel » pour l'étiquette, « Courriel » pour le champ. Le client .NET renvoyait le texte de l'étiquette (« Courriel ») et ne voyait pas les champs. Le moteur natif voit plus de contrôles : par exemple le champ masqué, marqué `password: true`. Une case à cocher WinForms y apparaît comme `CheckBox` au lieu de `Button`. Le pilote du banc (`fieldNear`) cherche donc d'abord un champ qui porte le nom demandé.

### Mesures

| | PowerShell (lot 2) | natif (lot 3) |
|---|---|---|
| `cursor_position`, médiane sur 20 | 427 à 445 ms | **0,1 à 0,3 ms** |
| `inspect` complet (image, OCR, UIA), application de test 4K, médiane sur 7 | 1185 à 1326 ms | **176 à 230 ms** |
| arrêt d'un `hold_key` Maj jusqu'au relâchement, 5 essais | médiane 499 ms | **médiane 1 ms** |
| banc, 10 tâches × 3 passages, somme des médianes | 31,7 s | **12,9 s** |
| banc, tours de modèle | 35 | 35 |
| banc, réussite | 30/30 | 30/30 |

Rapport : `docs/reports/live-agent-bench/lot3.json`. Par tâche, en médiane : app_validate 2343 → 821 ms, calc_multiply 2334 → 573 ms, app_dialog_batch 3143 → 1600 ms.

Banc sur le secours PowerShell (`ZAALIS_COMPUTER_ENGINE=powershell`, 1 passage) : 8/10 au premier essai. Les deux échecs viennent de la reprise en main du lot 2 : « l'utilisateur a pris la main (il a bougé la souris) ». La vraie souris a bougé pendant l'essai. Relancées seules (2 passages), les deux tâches réussissent 2/2.

### Tests

- `test/computer-contract.test.js` (nouveau, `ZAALIS_DESKTOP_TESTS=1`), écrit avant le moteur, qui fait la même séquence sur les deux moteurs dans l'application de test :
  - status, move/cursor, inspect, observe, clic, frappe « Zoé ✓ », touche inconnue, Ctrl+Maj+K, champ masqué (`password-field` pour `type` et `key`), clic gardé sur « Supprimer » (`sensitive-target`, le compteur reste à 0), clic non gardé (le compteur passe à 1), `hold_key`, `release_inputs`, `scroll`, `drag`, `mouse_down`/`mouse_up`, `batch` avec `expect_window` et `after`, puis l'état final de l'application ;
  - les formes des réponses sont comparées entre moteurs. Les cibles sont repérées une fois dans l'arbre natif, puisque le client .NET ne voit pas le champ masqué ;
  - lot interrompu par une autre fenêtre (`foreground-changed`), sur les deux moteurs ;
  - vitesse du moteur natif (`cursor_position` < 20 ms, `inspect` < 400 ms).
  - **3/3 réussis sur ce PC.**
- `test/windows-computerd.test.js` (nouveau, avec un faux moteur `test/fixtures/fake-computerd.js`) : réponses par numéro, arrêt (`cancel` envoyé, le moteur reste utilisable), délai dépassé, plantage (requêtes en cours, redémarrage, retrait après 3 plantages), choix des actions natives.
- `test/automation-manager.test.js` (+1) : le choix du moteur accompagne chaque action.
- Rust : `png` (décodage vérifié), `resample` (2), `keys` (noms, F1 à F24, modificateurs, touches qui écrivent), `uia` (rôles et classes héritées).
- Tests de bureau existants, qui passent maintenant par le moteur natif par défaut : **4/4 réussis** (lot interrompu, arrêt d'une touche tenue, état stable et `wait_for`, consigne urgente et reprise en main). Lancés en même temps que le contrat, deux tests échouent parce que les fenêtres se disputent le premier plan : il faut `--test-concurrency=1`, et en série c'est 7/7.
- Suites :
  - `cargo test --workspace` : 551 réussis, 0 échec, 8 ignorés ;
  - `npm test` : 308 tests, 296 réussis, 10 ignorés, 2 échecs, décrits dans « Constats ».

### Constats

- `test/conversation-runtime.test.js` échoue aujourd'hui sur ce PC, **et de la même façon sur `main` et sur le commit du lot 2** (vérifié dans des copies temporaires). La compétence « opale » apparaît puis disparaît entre deux tours : l'application Opale ouverte sur ce PC change la liste des compétences, donc la révision, et `RustAgentBridge` repart sur une nouvelle session. Le problème vient de l'environnement, pas du lot 3. Il passait au lot 2, sans doute parce qu'Opale n'était pas ouverte.
- Second échec : `findAgentd supports the installed side-by-side layout` échoue seulement quand `ZAALIS_AGENTD_PATH` est défini. Il faut le définir pour tester le démon de la branche, car `native/dist/zaalis-agentd.exe` date du 29 novembre. Sans cette variable, le test passe.

### « Validé quand »

- `cursor_position` < 20 ms : **oui**, 0,1 à 0,3 ms.
- `inspect` < 400 ms : **oui**, 176 à 230 ms sur l'application de test en 4K.
- Mêmes actions et mêmes réponses : **oui**, pour les 19 actions natives, par le test de contrat. Les deux autres actions (`activate_app`, presse-papiers, menus) passent toujours par PowerShell.
- PowerShell en secours : **oui**, par le réglage, par la variable, en cas de binaire absent et après des plantages répétés. Le banc complet tourne sur les deux moteurs.

### Non vérifié

- **Mise à l'échelle 150 % et deux écrans** : l'écran de ce PC est unique, en 4K à 100 %. Le code gère plusieurs écrans et le DPI par écran, mais seulement sur ce PC. C'est un essai manuel.
- **L'installateur** n'a pas été construit : il manque Inno Setup et les autres binaires. Seuls les scripts sont modifiés.
- Une fenêtre réellement administrateur (`input-blocked-elevated`) : le code est repris du pont, mais pas essayé.
- Les sessions Windows verrouillées ou le bureau sécurisé (UAC), où `SendInput` est refusé : le contrôle de la réponse est en place, mais pas essayé.
- Linux et macOS : rien ne change à l'exécution, et le client JS ne démarre le moteur que sous Windows. La crate ne compile son module `win` que sous Windows : `cargo check -p zaalis-computerd --target x86_64-apple-darwin` passe sans avertissement. Linux n'a pas été vérifié : sa cible n'est pas installée ici.

## Lot 4 — annotations à l'écran et mode « montre-moi » (2026-12-16)

### Ce qui a changé

- Nouvelle action `annotate` de l'outil `computer`. C'est une action et non un outil séparé : elle reprend la conversion des coordonnées de la dernière image, la permission `computer` et les plateformes.
  - Formes (1 à 8 par appel) :
    - `circle` entoure un cadre `x, y, width, height`, ou un point `x, y` ;
    - `box` encadre ;
    - `arrow` pointe sur `x, y` (départ `from_x, from_y` facultatif) ;
    - `text` affiche une étiquette.
  - Chaque forme accepte un `text` court (120 caractères). `seconds` règle la durée (5 s par défaut, 30 au plus). `clear: true` efface tout.
  - Schéma Rust : `annotate` ne peut pas être une étape de `batch`, et `seconds` monte à 30 seulement pour `annotate`.
  - Garde : `annotate` ne compte pas comme un changement du bureau. Le mode Semi ne demande donc pas d'accord, comme pour `observe`.
- Dessin sous Windows : un processus WPF permanent (`ANNOTATE_SCRIPT` dans `windows-computer.js`), lancé au premier appel puis réutilisé, qui reçoit du JSON par lignes. Chaque dessin est une fenêtre :
  - transparente et toujours au premier plan ;
  - traversée par les clics et jamais activée (`WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW`) ;
  - exclue des captures (`SetWindowDisplayAffinity`, `WDA_EXCLUDEFROMCAPTURE`) ;
  - dimensionnée en pixels physiques (`PER_MONITOR_AWARE_V2`, canevas étiré sur la taille réelle de la fenêtre) ;
  - tracée en violet sur un contour sombre, pour rester lisible sur fond clair comme sur fond sombre.
  - Avec `ZAALIS_ANNOTATE_CAPTURABLE=1`, les dessins restent dans les captures : c'est ce qui permet aux tests de vérifier où ils tombent.
  - Le processus s'arrête avec le halo (`overlay_stop`). Linux et macOS répondent « annotate n'est pas disponible », et le modèle reçoit la consigne de décrire l'endroit avec des mots.
- **Halo d'activité : il polluait les captures du modèle.** Mesure faite avant la correction : pendant une tâche, 33 % de la bordure de l'image envoyée au modèle était violette, sur les deux moteurs. Le cadre et la barre « Arrêter le travail » sont maintenant exclus des captures (`WDA_EXCLUDEFROMCAPTURE`). Mesure après : 0 %. La barre en était exclue elle aussi : le modèle ne doit ni la lire ni viser son bouton.
- Mode « montre-moi » :
  - le bouton de contrôle du PC a trois états, dans l'ordre des clics : désactivé, contrôle (orange), montre-moi (violet) ;
  - la requête porte `computerShowMe`, puis `AutomationManager.start({showMe})` ;
  - tout geste qui modifie le bureau (`CHANGING` : clic, frappe, touches, glisser, molette, presse-papiers en écriture, lancement d'application, `batch`) est refusé, et le message renvoie vers `annotate` ;
  - regarder, désigner et `cursor_position` restent permis ;
  - les consignes système du tour décrivent le mode dès le départ ;
  - textes FR et EN (`locale.js`).
- README : une ligne.

### Mesures

| | valeur |
|---|---|
| premier dessin (démarrage de WPF compris) | 575 à 663 ms |
| dessins suivants | 57 à 70 ms |
| centre du cercle (mode capturable) par rapport au centre du bouton « Valider » | 1 px |
| pixels violets dans la capture, mode normal | 0 |
| clic de l'utilisateur à travers le dessin | atteint le bouton (`validated` passe à `true`) |
| bordure violette dans les captures pendant une tâche, avant / après | 33 % / 0 % |
| banc lot4 | 30/30 ; somme des médianes 12,8 s (lot 3 : 12,9 s) ; 35 tours |

### Tests

- `test/live-agent-annotate.test.js` (nouveau, `ZAALIS_DESKTOP_TESTS=1`) :
  - en mode montre-moi, un clic de l'IA est refusé, et l'application ne reçoit rien ;
  - le cercle, dessiné en coordonnées de l'image du modèle, est centré sur « Valider » à ±4 px près ;
  - une étiquette s'affiche sous le bouton ;
  - `clear` efface tout ;
  - une flèche part bien du coin indiqué ;
  - en mode normal, aucun pixel violet dans la capture, et le clic traverse le dessin ;
  - halo et barre absents des captures, sur les deux moteurs.
  - **2/2 réussis.**
- `test/automation-manager.test.js` (+3) :
  - validation des formes, conversion vers l'écran (échelle et origine de la capture), `clear` ;
  - message honnête quand le bureau ne sait pas dessiner ;
  - mode montre-moi : 8 gestes refusés, regarder et désigner permis.
- Rust :
  - schéma : `annotate` est proposé, mais pas comme étape de `batch`, et les limites sont vérifiées ;
  - `annotate` n'est pas sensible ;
  - garde : `annotate` est permis en mode Semi.
- Interface vérifiée dans le serveur de démonstration : les trois états du bouton, ses titres, ses couleurs (orange, puis violet) et les messages affichés.
- Tests de bureau, tous en série : **9/9**.
- Suites :
  - `cargo test --workspace` : 551 réussis, 0 échec, 8 ignorés ;
  - `npm test` : 313 tests, 299 réussis, 12 ignorés, 2 échecs. Ce sont les deux mêmes qu'au lot 3, liés à l'environnement : la compétence Opale, et la variable `ZAALIS_AGENTD_PATH`.

### « Validé quand »

- L'entourage tombe sur le bon bouton : **oui**, mesuré à 1 px près dans une capture faite exprès en mode capturable.
- Il n'apparaît pas dans la capture : **oui**, 0 pixel violet, sur les deux moteurs.

### Non vérifié

- **La visibilité réelle pour l'utilisateur** : aucune capture ne peut la montrer, puisque l'exclusion vaut pour toutes les captures, y compris celles des outils d'enregistrement d'écran et de partage. C'est un essai manuel : les annotations doivent être visibles à l'écran, et absentes d'une capture Win+Maj+S.
- L'affichage à 150 % et sur deux écrans : le code travaille en pixels physiques, mais seulement vérifié sur l'écran unique de ce PC (4K à 100 %).
- Le mode montre-moi avec un vrai modèle : seuls le refus des gestes et les consignes sont testés, pas la qualité des explications.
- Conséquence de l'exclusion : les annotations n'apparaissent pas non plus dans un partage d'écran (Teams, OBS). C'est voulu pour le modèle, mais à savoir.

## Lot 5 — voix live (2026-12-16)

Consigne de l'utilisateur pour ce lot : les essais avec sa vraie voix seront faits par lui ; tout ce qui est mesuré ici l'a été avec une voix de synthèse Windows (Hortense, fr-FR) injectée dans la chaîne du micro. **Aucun essai avec un vrai micro ni une vraie voix n'a été fait.**

### Ce qui a changé

- `src/runtime/voice-live.js` (nouveau), côté serveur :
  - **réflexes sans modèle** : « stop », « arrête », « pause », « attends », « continue », « reprends », « vas-y », « annule », « laisse tomber » (et leurs équivalents anglais) sont reconnus par le moteur de commandes de Windows (`System.Speech`, grammaire fermée), dans un processus PowerShell **résident** démarré une fois ;
  - un énoncé de plus de 2,5 s ou un score de confiance sous 0,8 n'est jamais forcé sur un mot de commande : il passe à whisper ;
  - **phrases** : whisper.cpp, avec une fenêtre audio réduite à la longueur de l'énoncé (`-ac`, toujours assez grande pour le couvrir). Un mot de commande seul, transcrit par whisper, reste un réflexe (c'est le chemin de Linux et macOS, sans moteur Windows) ;
  - **réponses lues** par une voix Windows (`System.Speech.Synthesis`), dans un second processus résident ; le WAV est rendu en mémoire.
- `voice-stt.js` : option `fast` (fenêtre audio courte), utilisée par la voix live seulement. La dictée garde exactement le même appel.
- Serveur : `POST /api/voice/warm`, `POST /api/voice/utterance`, `POST /api/tts` (route déjà réservée, jusqu'ici sans implémentation), `GET /api/voice-options` liste les voix Windows ; `POST /api/automation/pause` (« pause » dite à voix haute fait comme la reprise en main). Ces routes ne sont pas ouvertes au navigateur intégré.
- Interface :
  - `interface/script/voice-vad.js` (nouveau) : détection de parole par énergie avec plancher de bruit adaptatif et fenêtre glissante ; seuil plus haut et durée plus longue pendant que l'IA parle ; reconnaissance de l'écho par le texte ; texte lu sans code, liens, tableaux ni mini-rapport, découpé en phrases ;
  - `interface/script/voice-live-ui.js` (nouveau) : bouton « voix live » à côté du micro de dictée, et barre visible tant que le micro est ouvert (point rouge, état : j'écoute / compris / l'IA parle) ;
  - **« appuyer pour parler » par défaut** (bouton « Parler » ou F9 maintenus) ; « micro ouvert » en option, nécessaire quand l'IA travaille dans une autre fenêtre (F9 n'arrive qu'à l'IDE) ;
  - micro demandé avec `echoCancellation`, `noiseSuppression`, `autoGainControl` ;
  - quand quelqu'un commence à parler pendant la lecture, le volume baisse tout de suite (25 %) ; la lecture est coupée dès que l'énoncé est confirmé (réflexe ou phrase qui n'est pas un écho), sinon le volume revient ;
  - « stop » : coupe la voix, arrête le contrôle du PC (`/api/automation/stop`) et le tour en cours ; « annule » fait de même et vide la file d'attente ; « pause » / « continue » mettent en pause et reprennent le contrôle du PC ;
  - une phrase pendant un tour devient une **consigne urgente du lot 2** (`/api/agent-steer`, même chemin que « Envoyer maintenant ») ; sans tour en cours, elle part comme un message ;
  - la réponse finale du chat est lue à voix haute si la voix live est active et « Lecture des réponses » est sur oui ;
  - aucun audio conservé : chaque énoncé est envoyé une fois au serveur local, puis oublié.
- Sécurité : la voix n'ouvre **aucun nouveau chemin d'action**. Les réflexes ne font qu'arrêter ou mettre en pause ; une phrase devient un message de l'utilisateur, traité comme s'il l'avait tapé, avec les mêmes permissions et gardes.
- `docs/third-party/voice-live.md` : aucune dépendance nouvelle ; Piper écarté (espeak-ng GPL).

### Écarts avec le plan

- **Pas de Silero VAD** : un détecteur d'énergie + l'annulation d'écho du micro + le contrôle de texte atteignent le critère dans les mesures, sans ajouter de runtime ONNX. À revoir si de vraies pièces bruyantes donnent de faux départs.
- **Pas de whisper persistant** : le chargement du modèle ne coûte que 188 ms sur 1 471 ms. La fenêtre audio réduite fait gagner bien plus (≈ 1,35 s → 0,6 s par phrase) sans nouveau binaire.
- Le lot 5 couvre le chat principal (la voix live n'est pas branchée sur le panneau Agents).

### Mesures (voix de synthèse injectée dans la chaîne du micro, page réelle, moteurs réels)

| Mesure | Résultat |
|---|---|
| réflexe dans le moteur Windows, moteur chaud | 3 à 23 ms (premier appel à froid : 500 ms ; `warm` l'évite) |
| « stop » dit pendant que l'IA parle → voix coupée + `automation/stop` + tour annulé, depuis la fin du mot | 431, 444, 568, 571, 583 ms (5/5 sous la seconde ; 550 ms de ces temps sont l'attente de fin de parole) |
| voix de l'IA revenant dans le micro à -20 dB (ce que laisse l'annulation d'écho) | aucun déclenchement, la lecture continue |
| voix de l'IA à plein niveau (sans annulation d'écho) | transcrite, reconnue comme écho, ignorée, la lecture continue |
| bruit de pièce, clic | aucun déclenchement |
| phrase → consigne envoyée au tour en cours, depuis la fin de la phrase | 1,19 à 1,46 s (avant la fenêtre réduite : 1,95 à 2,29 s) |
| whisper seul par phrase (fenêtre complète → réduite) | 1 324-1 360 ms → 457-622 ms |
| synthèse d'une phrase (voix Windows, moteur chaud) | 13 à 117 ms |

Constat : whisper comprend mal la voix de synthèse sur un prénom (« Alice » → « à lisse ») ; à revérifier avec une vraie voix.

### Tests

- `test/voice-live.test.js` (9) : mots de commande seuls et pas dans une phrase ; écho ; réflexe par la grammaire sans whisper ; phrase par whisper en fenêtre courte ; énoncé long jamais forcé en commande ; score douteux vérifié par whisper ; silence et bruit sans moteur ; repli sans moteur Windows ; WAV de synthèse ; **essai réel Windows** : 5 mots dits par la voix Windows reconnus en moins d'une seconde, et une phrase de l'IA qui n'est pas prise pour une commande.
- `test/voice-vad.test.js` (7) : un mot court donne un énoncé avec son début ; clic et bruit ignorés ; résidu d'écho ignoré pendant que l'IA parle, vraie voix acceptée ; relâcher « Parler » termine l'énoncé ; monologue découpé ; texte lu nettoyé ; WAV 16 kHz.
- `test/voice-stt.test.js` (+1) : la fenêtre audio couvre toujours l'énoncé ; la dictée garde l'appel d'avant.
- Interface vérifiée dans le serveur de démonstration, qui sert maintenant les vrais moteurs vocaux : scénarios ci-dessus, et affichage de la barre (le panneau de navigateur bloque le micro ; le message « Microphone bloqué » s'affiche bien).
- Suites :
  - `npm test` : 330 tests, 317 réussis, 12 ignorés, 1 échec connu (Opale). Au premier passage, `pentest-http.test.js` a échoué une fois sans message ; il passe seul et au second passage complet ;
  - `cargo test --workspace` : 551 réussis, 0 échec, 8 ignorés (pas de Rust dans ce lot) ;
  - tests de bureau des annotations (minuterie touchée dans `windows-computer.js`) : 2/2.

### « Validé quand »

- « stop » coupe en moins d'une seconde : **oui en simulation**, 431 à 583 ms après la fin du mot, 5/5.
- Sans déclenchement par la voix de l'IA : **oui en simulation**, à -20 dB comme à plein niveau.

### Non vérifié

- Tout avec un **vrai micro et une vraie voix** : niveaux réels, accent, bruit de la pièce, distance au micro.
- L'**annulation d'écho réelle** de WebView2 avec des haut-parleurs (et non un casque) : simulée ici par une atténuation de 20 dB.
- L'autorisation du micro dans l'application installée (la dictée existante l'utilise déjà).
- Micro ouvert pendant qu'une vidéo parle : sa voix serait transcrite comme une consigne. C'est l'une des raisons du réglage par défaut « appuyer pour parler ».
- Une commande dite par l'IA elle-même à plein niveau sans annulation d'écho (par exemple « stop » dans sa réponse) arrêterait la tâche : arrêter est sans danger, mais à savoir.
