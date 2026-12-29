# Zaalis Windows — comparaison du moteur de contexte

Mesures du 29 décembre 2026, sur la branche locale `codex/windows-beta`. Le moteur de référence inclut déjà la première optimisation des lectures de fichiers. Ces gains ne doivent donc pas être additionnés aux résultats de la précédente comparaison Claude.

## Abonnement Claude, mesures réelles

Claude Haiku 5.5 par Claude Code 2.1.358, chiffres renvoyés par Claude. « Plein tarif » désigne les tokens d’entrée non relus en cache.

Application complète (serveur et moteur empaquetés), deux demandes : corriger un bug puis ajouter une fonction. Un essai réussi par version. Un second essai de la version installée le 27 décembre s’est arrêté avant la fin et n’est pas compté.

| Mesure | Version installée | Nouvelle version | Écart |
|---|---:|---:|---:|
| Appels au modèle | 8 | 7 | |
| Tokens d’entrée | 174 978 | 99 416 | −43 % |
| Relus en cache | 0 | 80 417 | |
| Plein tarif | 174 978 | 18 999 | −89 % |
| Plein tarif par appel | 21 872 | 2 714 | −88 % |

Moteur et adaptateur seuls, projet plus petit, trois essais par version, neuf réussites sur neuf. Moyenne par appel à partir du deuxième.

| Mesure par appel | Version installée | Avant le travail sur le cache | Maintenant |
|---|---:|---:|---:|
| Tokens d’entrée | 19 427 | 12 762 | 14 200 |
| Plein tarif | 19 427 | 12 762 | 1 481 |

Ces essais utilisent un petit projet et un seul modèle. La façon dont Anthropic décompte le cache dans le quota d’un abonnement n’est pas publiée. L’écriture et la lecture du cache ont des tarifs différents.

Le pic isolé de 49 447 tokens n’a pas été reproduit avec le vrai service. Avec un faux service local, un appel d’outil natif faisait partir six appels pour une seule demande. La limite à un appel supprime ce cas.

## Outils ajoutés après Grok Build, essai réel

Script `scripts/claude-tools-smoke.cjs`, effort faible, abonnement Claude. Deux demandes : renommer une méthode dont le nom existe dans trois classes (15 fichiers TypeScript), puis lancer un script de 6 s en tâche de fond et lire son résultat. Le résultat est vérifié par le script et par `tsc`. Les cinq essais sont justes.

| Essai | Appels (renommage + attente) | Tokens d’entrée | Plein tarif | Sortie | Durée |
|---|---:|---:|---:|---:|---:|
| Sonnet, moteur précédent | 7 + 5 | 152 841 | 20 827 | 1 847 | 41 s |
| Sonnet, nouveau moteur, essai 1 | 6 + 3 | 93 590 | 23 819 | 1 533 | 34 s |
| Sonnet, nouveau moteur, essai 2 | 5 + 3 | 91 730 | 10 539 | 2 201 | 36 s |
| Sonnet, nouveau moteur, essai 3 | 8 + 3 | 130 572 | 20 471 | 1 955 | 41 s |
| Opus, nouveau moteur | 4 + 3 | 87 314 | 17 650 | 1 177 | 30 s |

L’attente d’une tâche de fond passe de 5 à 3 appels à chaque essai. Pour le renommage, le nombre d’appels varie trop d’un essai à l’autre pour conclure avec une seule référence. L’ancien moteur donnait aussi un résultat juste. Entre les essais 2 et 3, `lsp` a été retiré de la liste des outils à charger quand il est déjà fourni.

Les deux nouveaux noms d’outils ajoutent 627 octets à la première requête de l’application (61 921 à 62 548, soit 1 %).

Non essayés en réel : un serveur autre que celui de TypeScript (le protocole LSP est testé avec un faux serveur) et la génération d’images xAI (testée avec un faux service).

## Résultat dans l’IDE

Le serveur Windows et le terminal sont les exécutables empaquetés. Le test démarre un compte temporaire par variante et un fournisseur HTTP local simulé. Il conserve le même dossier de travail et les mêmes vingt messages initiaux. Seul le binaire Rust change pour la comparaison initiale. La deuxième mesure compare le parcours précédent à l’utilisation de la nouvelle commande de compactage Rust. Le serveur historique complet n’a pas été réinstallé.

| Mesure | Avant | Après | Écart |
|---|---:|---:|---:|
| Première requête, en octets JSON | 77 888 | 62 105 | −20,3 % |
| Requête suivante, avec compactage manuel dans la nouvelle version | 77 977 | 40 745 | −47,7 % |
| Schémas transmis au premier appel | 46 | 21 | −54,3 % |
| Outils retrouvés après chargement | 46 | 46 | 0 |

Les 25 appels de description des outils différés ont réussi. Les noms des 46 outils après chargement correspondent exactement à ceux de la référence Zaalis pour ce profil. Le test n’a pas exécuté les 46 opérations, dont certaines changent des fichiers ou nécessitent des comptes tiers. Les outils activés dépendent des intégrations disponibles.

Le moteur estime que le compactage manuel réduit l’historique de travail de 11 710 à 4 518 tokens, soit 61,4 %. Cette estimation ne couvre ni les consignes système ni les outils. Aucune mesure de facturation NVIDIA n’a été effectuée.

## Résultat du moteur Rust isolé

Le profil minimal du banc d’essai comprend 42 outils. Il transmet 19 schémas initiaux. Les octets cumulés comptent toutes les requêtes du scénario, y compris les appels techniques.

| Scénario | Avant | Après | Écart |
|---|---:|---:|---:|
| Deux lectures identiques et reprise, quatre requêtes | 118 126 | 75 846 | −35,8 % |
| Outil tree, deux requêtes avant et trois après | 54 018 | 51 439 | −4,8 % |
| Cinq tours, avec rejet et seconde tentative de résumé dans la nouvelle version | 220 690 | 170 560 | −22,7 % |

Pour l’outil différé, le volume baisse mais le tour supplémentaire peut augmenter la latence. Sur une conversation interrompue juste après le résumé, le coût de ce dernier peut dépasser les économies. Les mesures ne démontrent ni une accélération générale ni une qualité de raisonnement identique. Un refus simulé pour dépassement de capacité a également déclenché une seule reprise, avec conservation des demandes initiale et récente.

## Validation et limites

- 617 tests Rust et 462 tests Node réussis. 9 tests Rust et 51 tests Node ignorés, car ils demandent Blender, Quantum ESPRESSO ou un autre programme absent des essais.
- Sur une équipe de deux agents simulés, le compactage local ramène l’estimation de 11 859 à 4 100 tokens. La reprise conserve l’identifiant de session et la première demande. Le test de l’interface utilise les fonctions JavaScript de Chat et d’Agents dans un environnement isolé. Le rendu visuel n’a pas été vérifié.
- Le serveur empaqueté a passé le test d’intégration de l’application. Le parcours ACP a ensuite utilisé le vrai terminal, le serveur, le moteur Rust et une réponse de modèle simulée.
- Le compactage automatique accepte un modèle dédié chez le même fournisseur. Le test utilise `bench::economy` sur la boucle locale. Le modèle principal reste le choix par défaut.
- La consolidation de mémoire rapproche les notes identiques à la lecture. Elle ne fusionne pas automatiquement les contradictions ou les paraphrases.
- L’adaptateur ACP v1 couvre le texte, les outils, les permissions et l’annulation. Le chargement de sessions ACP persistantes, les pièces jointes et les serveurs MCP transmis par l’éditeur ne sont pas pris en charge.
- La comparaison porte sur les versions de Zaalis. Le code de Grok Build a servi de référence de conception. La génération vidéo, les workflows et les objectifs persistants de Grok Build ne sont pas repris.
- Le compte NVIDIA configuré utilise un service hébergé. Les serveurs locaux identifiés proposent Qwen et Llama. Aucun de ces modèles n’a été utilisé à la place de Nemotron Ultra.

Voir [configuration et reproduction](agent-context.md).
