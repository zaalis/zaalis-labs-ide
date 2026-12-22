# Plan : compiler sur son Mac depuis Zaalis sous Windows

Établi le 2026-12-22. Rien n'est codé. Tout se fera sur `codex/windows-beta`.

## Ce que ça fera

1. Une seule configuration : on associe le Mac dans les paramètres.
2. Ensuite, dès que le Mac est joignable, Zaalis le détecte et affiche « Mac connecté ».
3. Si le projet a changé, la compilation part toute seule. Le journal s'affiche en direct.
4. Les fichiers produits reviennent dans `dist-mac/` du projet.
5. Une fenêtre ne s'ouvre que si une autorisation est nécessaire.

## Mac Apple Silicon et Intel

Les deux sont pris en charge. Zaalis lit l'architecture et les versions de macOS et de Xcode à l'association, puis propose les cibles possibles : `arm64`, `x64` ou les deux. L'assistant Mac est universel. À terme, les Mac Intel ne recevront plus les nouvelles versions de macOS et de Xcode, ce qui limitera les cibles récentes.

## Branchement

La détection passe par le réseau (SSH).

| Liaison | Détectée |
| --- | --- |
| Wi-Fi, même réseau | oui |
| Câble Ethernet, direct ou par la box | oui |
| Câble Thunderbolt | seulement si les deux machines gèrent le réseau Thunderbolt |
| Câble USB ordinaire | non |

Le Mac est retrouvé par son nom (`MonMac.local`), même si son adresse change. Zaalis essaie de le joindre toutes les 15 secondes, et au réveil du PC.

## La configuration, une fois

Paramètres → « Mac de compilation » → « Associer un Mac ».

1. Sur le Mac, lancer une fois le petit assistant Zaalis (un double-clic). Il ouvre tout seul la page de partage : vous activez « Session à distance », puis vous cliquez « Autoriser ce PC ». macOS peut demander une confirmation pour ouvrir un assistant non signé.
2. Zaalis trouve le Mac et affiche son empreinte. Vous la confirmez, et elle est mémorisée.
3. Après votre clic, l'assistant installe la clé SSH du PC, sans commande ni mot de passe saisi dans Zaalis. Sans assistant, une fenêtre demande une fois le mot de passe du Mac, qui n'est pas enregistré.
4. Zaalis vérifie les outils (Xcode, Node, Rust) et dit ce qui manque, avec la commande pour l'installer.
5. Choix du déclenchement : « automatique » (par défaut), « me demander » ou « seulement sur commande ».

La clé privée reste dans le dossier de données de Zaalis, lisible par votre seul compte Windows.

## Les autorisations qui s'affichent

| Moment | Question |
| --- | --- |
| Première compilation d'un projet | « Lancer `sh native/build_macos_dmg.sh` sur MonMac ? » Une fois / Toujours pour ce projet / Non |
| La commande ou le script de compilation a changé | la même, à nouveau |
| L'empreinte du Mac a changé | blocage et alerte |
| Un agent demande une compilation | selon le mode de permission en cours |

Sans ces deux premières questions, un projet téléchargé pourrait exécuter n'importe quoi sur le Mac.

## Déroulement d'une compilation

1. Liste des fichiers par Git (suivis et non ignorés), donc avec les modifications non commitées. `.env` et les clés privées sont exclus.
2. Envoi vers `~/ZaalisBuilds/<projet>/` sur le Mac. Seuls les fichiers modifiés sont renvoyés. `node_modules` et `target` restent en cache sur le Mac.
3. Commande de compilation détectée (`build_macos_dmg.sh`, script `build:macos`, `xcodebuild`, `cargo`), modifiable.
4. Exécution détachée : si la liaison coupe, la compilation continue et Zaalis reprend le journal au retour.
5. Récupération des `.dmg`, `.app` (compressés), `.pkg` et `.ipa`, avec contrôle de leur empreinte.

Une seule compilation à la fois. Un bouton l'arrête. Le Mac est empêché de s'endormir pendant qu'elle tourne (`caffeinate`).

## iPhone et iPad (`.ipa`)

Tout le calcul se fait sur le Mac ; le PC envoie les sources et reçoit le résultat.

| Produit | Ce qu'il faut |
| --- | --- |
| `.ipa` non signé | Xcode. Il ne s'installe pas tel quel sur un iPhone |
| `.ipa` signé pour ses propres appareils | un identifiant Apple gratuit, à renouveler tous les 7 jours |
| `.ipa` pour TestFlight, l'App Store ou une diffusion plus large | le programme développeur Apple, payant chaque année |
| `.app`, `.dmg` macOS notarisés | le même programme développeur |

La connexion du compte Apple dans Xcode se fait sur le Mac, une fois.

## Ce qui sera dans l'interface

- Une pastille « Mac » : absent, connecté, compilation en cours.
- Un panneau avec le journal, l'arrêt, et l'ouverture du dossier des résultats.
- Les commandes `/build-mac` et `/mac` (état), dans l'IDE et le terminal.
- Une notification à la fin, réussie ou non.

## Étapes

Chaque étape fait un commit et se termine par les tests.

| Ordre | Étape | Fini quand |
| --- | --- | --- |
| 1 | Liaison : clé, empreinte, association, vérification des outils | un faux serveur SSH passe les tests, puis un essai sur votre Mac |
| 2 | Envoi, compilation, journal, récupération | un projet d'essai produit un fichier qui revient sur le PC |
| 3 | Détection et déclenchement automatique, autorisations | brancher le Mac lance la compilation, une seule fois par changement |
| 4 | Interface et commandes | parcours complet dans l'IDE |
| 5 | Outil pour les agents et signature des applications | un `.dmg` de Zaalis compilé et ouvert sur le Mac |

## Limites et risques

- La signature et la notarisation Apple demandent un compte développeur. L'accès au trousseau par SSH doit être réglé sur le Mac. Sans cela, l'application sera produite non signée.
- Un Mac éteint ou en veille profonde n'est pas détecté.
- Les vrais essais demandent votre Mac. Les tests automatiques n'utiliseront qu'un faux Mac.

## À me préciser

1. Quelle interface : bouton en haut, pastille avec panneau, ou page « Compilation » ?
2. Faut-il signer les applications dès la première version ?
