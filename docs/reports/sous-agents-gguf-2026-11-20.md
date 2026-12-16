# Mini rapport — sous-agents en échec sur modèle GGUF (20/11/2026)

## Incident
Tâche « émulateur Xbox » sur un modèle local GGUF q4_k_m, avec demande de sous-agents :
50 appels (`spawn_agents` ×1 avec 7 tâches, puis `spawn_agent` ×49), 50 échecs, aucun sous-agent
créé, boucle arrêtée à la main après 1 min 56 s.

## Cause
1. Le modèle envoyait `role: {label, instructions}` sans `name`. `RoleSpec.name` était
   obligatoire, donc la désérialisation échouait avant toute exécution : `missing field \`name\``.
2. Le message ne disait ni quel outil, ni quel champ imbriqué ; le modèle renvoyait le même appel.
3. Aucune limite sur les échecs identiques répétés (seul le JSON illisible était borné).
4. Tous les appels GGUF portaient le même id (`gguf_spawn_agent`).

## Corrections
| Fichier | Changement |
|---|---|
| `zaalis-core/src/agent.rs` | `RoleSpec` tolérant : `name` déduit de `label` (« Reverse Engineer » → `reverse-engineer`), rôle en simple texte accepté, rôle vide → `subagent`. |
| `zaalis-agent/src/spawn.rs` | Un sous-agent tourne **toujours** sur le fournisseur, le modèle et le niveau de raisonnement du parent (local ou cloud) ; le champ `model` envoyé par un modèle est ignoré et retiré du schéma. `objective` accepte les alias `prompt` et `task` ; les clés inconnues sont ignorées ; un `permissions`/`budget` malformé revient à la valeur du parent (toujours restreinte par le parent). Schéma : `role` n'exige plus que `label`. |
| `zaalis-tools/src/runtime.rs` | Pour **tous les outils** : une erreur de décodage des arguments nomme l'outil, l'erreur et renvoie le schéma attendu (max. 1 500 caractères). |
| `zaalis-agent/src/runner.rs` | Dès le 2e échec identique (même outil, même erreur), le modèle est averti ; au 3e, le tour s'arrête avec un message clair. Avec un petit contexte, `web_search` et `web_fetch` restent dans les outils essentiels ; tous les autres restent accessibles via `tool_search`/`tool_call`. |
| `zaalis-providers/src/openai.rs` | Id unique pour chaque appel GGUF (`gguf_<outil>_<ms>_<n>`). |

Les sous-agents reçoivent le même registre d'outils que le parent (`session.tools`), y compris les
outils MCP, le contrôle du PC et le web.

## Vérification
- `cargo test --workspace` : tout passe (dont 3 nouveaux tests : rôle sans `name`, lot au format
  GGUF exécuté sur le modèle du parent, arrêt après 3 échecs identiques sans sous-agent fantôme).
- `npm run build:rust` : binaires release recompilés et copiés dans `native/dist`.

## Reste à faire
- L'application installée (`%LOCALAPPDATA%\Programs\zaalis`) utilise encore son ancien
  `zaalis-agentd.exe` : il faut réinstaller ou remplacer le binaire pour profiter du correctif.
- Pas encore retesté en conditions réelles avec le modèle GGUF.
