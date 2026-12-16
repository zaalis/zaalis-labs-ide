# Mini rapport — appels d'outils natifs pour GGUF (20/11/2026)

## Objectif
Rapprocher les modèles GGUF des modèles cloud pour l'usage des outils, sans rien changer pour le cloud.

## Ce qui a changé
| Où | Changement |
|---|---|
| `src/app/server.js` | `llama-server` est lancé avec `--jinja`. Une fois le moteur prêt, Zaalis lit `/props` et retient si le gabarit du modèle chargé gère les outils (`chat_template_caps.supports_tools`). |
| `src/accounts/gguf-tools.js` (nouveau) | Décision par modèle : `auto` (natif si le moteur le confirme), `native` ou `text` (forcés). |
| `src/accounts/model-capabilities.js` | GGUF passe en `native_tools: true` seulement quand ce fait est confirmé. Aucun autre fournisseur n'est touché. |
| Paramètres › GGUF | Nouveau choix « Appels d'outils GGUF » : Auto (recommandé), Natif, Texte JSON. Enregistré dans la configuration partagée (`ggufToolMode`). |
| `zaalis-providers/src/openai.rs` | Pour **GGUF uniquement** : en natif, `tools` est envoyé à llama.cpp. Dans les deux modes, un appel que le modèle écrit en texte est récupéré au lieu d'être affiché en JSON. Formes reconnues : `{"name","arguments"}` en clair ou dans un bloc de code, balises `<tool_call>`, `<function_calls>`, `<tools>` ou une balise inventée (`<xml>`, `<response>`), forme XML `<outil attr="…"/>`, accolade fermante manquante en fin de réponse. Seulement pour un outil proposé à ce tour. Jamais si la réponse a été coupée par la limite de tokens. En natif, l'appel récupéré est rejoué comme un vrai appel natif, et aucune demande de « corriger le JSON » n'est envoyée. |

Cloud et Ollama : même chemin qu'avant (`with_fallback_tools`). Le test `cloud_providers_do_not_read_calls_out_of_text` vérifie que le même texte reste du texte pour Codex, Mistral, Grok, Kimi et Ollama ; `cloud providers keep native tools…` vérifie les capacités côté JS.

## Mesures réelles (llama.cpp b9690, CUDA, tâche « lance un sous-agent… »)
| Modèle | Natif avant | Natif après | Texte avant | Texte après |
|---|---|---|---|---|
| `q4_k_m.gguf` (Qwen, ton modèle) | 0/4 (JSON en texte) | **10/10** | 2/6 | **10/10** |
| `Qwen3.5-9B-Q4_K_M.gguf` | 4/4 | **6/6** | – | **6/6** |

Les deux modèles annoncent `supports_tools: true`, donc le mode Auto les passe en natif. Le test en direct est `live_gguf_spawn_agent_call_in_both_modes` (ignoré par défaut ; il faut `ZAALIS_LIVE_GGUF_URL`).

## Vérification
- `cargo test --workspace` : 526 réussis, 0 échec ; dont 9 nouveaux tests fournisseur.
- `node --test test/*.test.js` : 266 réussis, 2 ignorés, **1 échec déjà existant** : `conversation-runtime.test.js` (« continuation keeps runtime identity »). Il échoue aussi avec le binaire d'avant toutes ces modifications (`.bak-20261120`), donc il ne vient pas de ce travail.
- Test de fumée du serveur empaqueté : OK. Le nouvel exécutable contient le sélecteur, le module et `--jinja`.
- Recompilés : `native/dist/zaalis-agentd.exe`, `zaalis-server.exe` (11:34), `native/installer/zaalis-setup.exe` (11:37, SHA-256 mis à jour).

## Limites
- L'application installée n'a pas encore ces changements : il faut lancer le nouvel installeur.
- Une balise inventée en début de réponse sans bloc de code (`<xml>`) peut s'afficher brièvement avant d'être reconnue.
- Le modèle reste le facteur limitant pour planifier une longue tâche ; le contexte par défaut reste à 16 K (64 K recommandés par Hermes Agent si la mémoire le permet).
- Non testé de bout en bout dans l'application (conversation complète avec sous-agents) ; testé au niveau de l'adaptateur Rust contre le vrai serveur.
