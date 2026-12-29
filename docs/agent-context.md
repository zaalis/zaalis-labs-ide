# Contexte de l’agent Zaalis

## Commandes et configuration

Les conversations actives de l’IDE et du terminal passent par la même session Rust. La commande `/compact` demande au moteur de réduire l’historique de travail des agents racines. Elle refuse les sessions en cours de traitement. Si le résumé local n’apporte aucun gain ou si la réduction risque de couper la demande conservée, le moteur garde l’historique. Le journal de conversation reste disponible. Les estimations avant et après portent sur les messages, hors instructions système et catalogue.

Pour les grandes conversations, le moteur essaie un résumé structuré à partir de 75 % du budget d’entrée restant après réservation de la sortie et du catalogue. Il conserve la première demande, la dernière demande et les échanges récents. Le modèle reçoit des extraits de l’historique ancien sans les blocs de raisonnement internes. Une réponse vide, tronquée ou sans les sections attendues est rejetée. Le moteur autorise une deuxième tentative pour un résumé mal formé, dans la limite du budget. Un dépassement de capacité explicite peut déclencher une nouvelle tentative locale avec un historique plus court avant l’exécution des outils.

Le modèle de conversation produit aussi les résumés par défaut. Pour sélectionner un modèle dédié, définir `ZAALIS_COMPACTION_MODEL` dans l’environnement du serveur avant son démarrage. La valeur attendue est `identifiantDuFournisseur::nomDuModèle`. Un modèle d’un autre fournisseur est ignoré. Le réglage demande un modèle réellement disponible sur le compte concerné. Le coût des appels de résumé est comptabilisé. Un résumé ne garantit pas la conservation de chaque détail.

Les catalogues de plus de 24 outils disposant de la découverte chargent d’abord les schémas essentiels et les outils explicitement nommés. Le modèle peut utiliser `tool_search`, `tool_describe` puis le nom natif, ou `tool_call`. Les contrôles d’accès restent ceux de l’outil final. Pour diagnostiquer un modèle qui gère mal la découverte, `ZAALIS_TOOL_CATALOG=full` rétablit le catalogue complet sous réserve de la capacité du modèle.

La consolidation de la mémoire se fait lors de la recherche. Elle rapproche les contenus identiques d’un même périmètre et combine leurs termes de recherche sans supprimer les notes originales. Les versions divergentes sont conservées.

## Cache de contexte (abonnement Claude)

Claude relit à tarif réduit le début d’une requête qu’il a déjà reçu, à condition qu’il soit identique. Trois règles tiennent ce début stable. Toute modification du prompt doit les respecter.

- `src/accounts/claude-code.js` envoie les consignes et les outils comme prompt système, puis un bloc par tour. Un tour envoyé ne change plus. Le repère de cache est posé sur le dernier tour. Sa durée suit celle du programme Claude Code (1 h ou 5 min). En cas de refus, l’autre durée est essayée, puis la requête part sans repère.
- Le catalogue d’outils ne fait que grandir pendant une session. Un outil chargé par `tool_describe` reste dans la conversation et n’est pas ajouté à la liste. Les souvenirs rappelés ne comptent pas comme des mots de l’utilisateur.
- Un souvenir entre une seule fois dans une session. Il peut revenir après un compactage ou dans une nouvelle session.

Une requête correspond à un seul appel au modèle (`--max-turns 1`). Un appel d’outil fait dans la syntaxe native de Claude est transmis au moteur Zaalis. Sans cette limite, le programme répond lui-même et renvoie toute la conversation à chaque essai.

Avant de résumer, le moteur raccourcit les gros résultats d’outils datant d’au moins trois demandes. Si la place gagnée suffit, aucun résumé n’est demandé. Grok Build commence à 50 % du contexte. Zaalis attend 75 %, car chaque raccourcissement oblige à relire la conversation au plein tarif.

La mesure réelle utilise le quota du compte connecté :

```powershell
node scripts/claude-cache-benchmark.cjs
```

## Outils ajoutés après la comparaison avec Grok Build

Comparaison faite avec les sources publiées de Grok Build, révision `559751fd`. Le code est propre à Zaalis.

- `lsp` interroge le serveur de langage du projet : définition, références, implémentations, type, plan d’un fichier, symboles du projet, diagnostics. L’agent nomme le symbole, l’outil calcule la position. TypeScript et JavaScript utilisent le paquet `typescript` du projet avec Node.js. Les autres langages utilisent un serveur déjà installé et trouvé dans le `PATH`. Zaalis n’installe rien. Le premier démarrage suit la règle d’une commande, car un serveur peut exécuter du code du projet. Les questions suivantes sont des lectures. L’outil est refusé avec le bac à sable strict ou une politique réseau.
- `process` accepte l’action `wait` : attendre la fin d’une tâche de fond, ou un texte dans sa sortie (`until`), en un seul appel. 120 s par défaut, 600 s au plus, 16 processus.
- `agent_message` transmet une information à un sous-agent qui travaille encore. Il la lit entre deux étapes. Un message est lu ou refusé, jamais perdu.
- `agent_wait` attend plusieurs sous-agents, le premier fini ou tous (`all`), jusqu’à 600 s au lieu de 30 s.
- `image_generate` crée ou transforme une image avec le compte ou la clé xAI de l’utilisateur et l’écrit dans le projet. Il n’apparaît que si un compte ou une clé existe. Un fichier existant n’est jamais remplacé.

Pour ajouter ou remplacer un serveur de langage, créer `lsp.json` dans le dossier `extensions` de l’utilisateur, à côté du `mcp.json` que Zaalis y écrit. Un fichier de même nom dans un projet est ignoré.

```json
{ "servers": { "kotlin": { "command": "kotlin-language-server", "args": [], "extensions": ["kt", "kts"] } } }
```

`lsp` et `image_generate` sont donnés d’emblée si la première demande en parle, sinon chargés à la découverte. Essai réel, sur le quota du compte connecté :

```powershell
node scripts/claude-tools-smoke.cjs sonnet
```

## Éditeurs ACP

Une fois connecté au terminal Zaalis, définir la commande de l’agent dans l’éditeur sur `zaalis` avec l’argument `--acp`. Pour le développement, utiliser `node` avec le chemin absolu de `src/app/cli.js` puis `--acp`. Cette entrée utilise le terminal connecté, le serveur local et son moteur Rust. Le client Rust autonome `zaalis-cli.exe` prend en charge `/compact`. Le point d’entrée ACP est le terminal distribué dans `bin`.

L’adaptateur gère les sessions texte ACP v1, les réponses en flux, les notifications d’outils, les décisions ponctuelles, l’annulation et `/compact`. Les permissions sont supervisées. Les clients doivent être de confiance. Les serveurs MCP se configurent dans Zaalis. L’adaptateur ne prend pas en charge les serveurs MCP fournis par le client, le rechargement d’une session ACP après redémarrage, ni les pièces jointes ACP. Pour une clarification interactive, l’éditeur reçoit la question en texte et le moteur reçoit une réponse vide.

Références du protocole [initialisation](https://agentclientprotocol.com/protocol/v1/initialization), [sessions](https://agentclientprotocol.com/protocol/v1/session-setup), [outils](https://agentclientprotocol.com/protocol/v1/tool-calls) et [annulation](https://agentclientprotocol.com/protocol/v1/prompt-turn).

## Comparaison reproductible

Les commandes suivantes utilisent des données fictives et un fournisseur HTTP sur la boucle locale. Elles ne constituent pas une mesure de facturation. La référence est le binaire conservé avant les modifications P0 à P2. Le test IDE utilise le même serveur HTTP pour les deux versions du moteur.

```powershell
node --test test/agent-context.test.js test/acp-stdio.test.js
node scripts/agent-context-benchmark.cjs .tmp/p0-before/zaalis-agentd.exe
node scripts/ide-context-smoke.cjs .tmp/p0-before/zaalis-agentd.exe
```

Sans chemin de référence, chaque script vérifie le moteur courant. Le premier couvre les lectures répétées, la découverte d’un outil, le rejet d’un mauvais résumé, le compactage explicite et une erreur de capacité. Le second lance le serveur Windows empaqueté avec un compte jetable, vérifie la reprise et compare la liste des schémas disponibles après découverte. Les mesures en octets incluent les enveloppes JSON. La durée des outils peut faire varier ces chiffres de quelques octets.
