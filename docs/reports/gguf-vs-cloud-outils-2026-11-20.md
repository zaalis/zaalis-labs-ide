# Mini rapport — outils sur modèles locaux : Hermes Agent et séparation du cœur Rust (20/11/2026)

Aucun code modifié : étude seulement.

## Comment fait Hermes Agent (Nous Research)
Sources : README GitHub et docs « providers » (la partie lue en résumé est moins sûre).
- **Appels d'outils natifs partout** : champ `tools` de l'API OpenAI avec `tool_choice: "auto"`. Pas de protocole JSON maison dans le texte, pas de décodage contraint par grammaire.
- **C'est le serveur local qui fait le travail**, avec des réglages obligatoires :
  - llama.cpp : `--jinja -fa -c 64000 -ngl 99`. Sans `--jinja`, « llama-server ignore le paramètre `tools` ».
  - vLLM : `--enable-auto-tool-choice --tool-call-parser hermes`.
  - Ollama : `OLLAMA_CONTEXT_LENGTH=64000`.
- **Contexte d'au moins 64 000 tokens** pour un usage agent ; en dessous, démarrage refusé.
- Un modèle sans support natif passe par un « handler générique », moins efficace.
- Un modèle mal configuré écrit son JSON d'outil en texte brut et Hermes ne l'exécute pas.
- Non trouvé dans leurs docs : réparation d'appels mal formés, limite d'échecs répétés.

Les modèles Hermes sont entraînés au format `<tool_call>{json}</tool_call>`, que le serveur transforme en vrais appels d'outils.

## Où en est Zaalis
- Le moteur Rust gère déjà plusieurs types de modèles : `native_tools` est défini par fournisseur, et peut être remplacé par modèle (`ModelBinding.capabilities`). Ollama (`Local`) est déjà en natif ; **GGUF est forcé en texte** ([openai.rs:129](../../rust/crates/zaalis-providers/src/openai.rs)).
- `llama-server` est lancé **sans `--jinja`** et avec `--ctx-size 16384` ([server.js:3608](../../src/app/server.js)). Selon la version de llama.cpp téléchargée, les appels natifs peuvent ne pas fonctionner sans cette option (à vérifier sur la version embarquée).
- Le contexte réel (16 K) est bien en dessous des 64 K recommandés. Avec un petit contexte, la liste d'outils est réduite.

## Faut-il séparer cloud et GGUF dans le cœur Rust ?
**Non.** La boucle d'agent (sous-agents, permissions, budgets, outils, historique) doit rester commune. La séparer doublerait la maintenance, et chaque correction devrait être faite deux fois. La différence se situe uniquement dans l'adaptateur du fournisseur, qui est déjà séparé et piloté par `native_tools`.

À faire à la place (par ordre d'effet) :
1. Lancer `llama-server` avec `--jinja` et passer le contexte à 32 K–64 K selon la machine et la RAM/VRAM.
2. Faire passer GGUF en `native_tools: true` quand le modèle sait utiliser des outils. On le détecte en interrogeant le serveur au démarrage (endpoint `/props` : le modèle de chat gère-t-il les outils ?). Appels structurés, plusieurs appels par tour, pas de JSON à écrire en texte.
3. Garder le protocole texte actuel comme **solution de repli** pour les modèles sans support, avec les protections ajoutées aujourd'hui.
4. Isoler le repli dans un module `fallback_tools.rs` (aujourd'hui mélangé dans `openai.rs`, 1 800+ lignes) : c'est le seul découpage utile.
5. Laisser la possibilité de forcer le mode dans les réglages du modèle (natif / texte).

## Risques
- Modèles dont le gabarit de chat n'inclut pas les outils : à détecter pour rester en texte.
- Plus de contexte = plus de mémoire : valeur à adapter à la machine.
- Non testé ici : aucun essai avec le modèle GGUF de l'utilisateur.
