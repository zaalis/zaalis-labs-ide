# Mission : compiler sur mon Mac depuis Zaalis IDE sous Windows

Tu es développeur senior sur Zaalis IDE. Ajoute une fonction qui envoie le projet ouvert sur mon propre Mac, le compile là-bas (comme GitHub Actions, mais sur ma machine) et me rapporte les fichiers produits. Travaille jusqu'au bout, teste chaque étape et ne déclare rien de fini sans preuve.

Parle-moi en français simple, sans jargon inutile.

## 1. Avant de coder

1. Lis `docs/plan-compilation-mac.md`. En cas de différence, ce prompt l'emporte.
2. Lis le code existant avant d'en écrire : `src/app/server.js` et `src/app/server/`, `src/app/request-guard.js`, `src/app/secret-scan.js`, `src/services/install-secret.js` (DPAPI), `src/services/storage.js`, `interface/index.html`, `interface/script/` (`state.js`, `commands.js`, `inline-approval.js`, `settings-layout.js`, `ui-foundation.js`), `src/app/cli.js`, `rust/crates/zaalis-guard/src/engine.rs`, `rust/crates/zaalis-agent/src/prompt.rs`, `native/build_macos_dmg.sh`, `.github/workflows/`.
3. Réutilise les styles, les fenêtres d'autorisation et les conventions déjà présents. Pas de nouvelle dépendance sans nécessité, et explique-la si tu en ajoutes une.
4. Ce que tu ne sais pas sur macOS ou Xcode, vérifie-le dans la documentation au lieu de le supposer.

## 2. Règles à ne jamais enfreindre

- Travaille uniquement sur la branche `codex/windows-beta`. Ne fusionne rien, n'envoie rien vers `main`.
- Aucun `push`, aucune pull request, aucune publication sans mon accord : le dépôt est public.
- Aucun `push --force`, aucune réécriture d'historique.
- N'ajoute jamais `.cursor/` ni `glyphes/maquette/` à un commit. Ne supprime aucun fichier que tu n'as pas créé sans me le demander.
- Aucun secret dans le code, les journaux, les messages d'erreur ou ce qui est envoyé à un modèle d'IA.
- Pas de sous-agents sauf si je le demande.

## 3. Ce que je veux vivre

1. Je configure mon Mac **une seule fois**.
2. Ensuite, dès que le Mac est allumé et joignable, Zaalis le détecte tout seul.
3. La compilation part automatiquement si le projet a changé.
4. Je ne colle **aucune commande** et je ne retourne pas dans les paramètres.
5. Une fenêtre ne s'affiche que s'il faut une autorisation : je clique, c'est tout.
6. Les fichiers produits reviennent tout seuls sur le PC.

## 4. Mac pris en charge

- Apple Silicon **et** Intel, sans exception.
- Détecte à l'association : processeur (`uname -m`, en tenant compte de Rosetta), version de macOS, version de Xcode, outils présents (Node, Rust et ses cibles, outils en ligne de commande).
- Propose les cibles possibles : `arm64`, `x64`, les deux, ou universel quand le projet le permet. Ne propose pas une cible que la machine ne peut pas produire, et dis pourquoi.
- Cherche les outils aux emplacements des deux architectures (`/opt/homebrew`, `/usr/local`, `~/.cargo/bin`) : une session SSH n'a pas le même `PATH` qu'un Terminal.
- L'assistant Mac est un binaire universel.

## 5. Association (une seule fois)

Côté PC : Paramètres → « Mac de compilation » → « Associer un Mac ».

**Assistant Mac** (petite application avec une vraie fenêtre) :
- Il est compilé sur un Mac ou sur un runner macOS de GitHub Actions, pas sous Windows. Demande-moi mon accord avant tout `push` nécessaire pour cela.
- Pour l'apporter sur le Mac sans commande : Zaalis affiche une adresse locale et un QR code ; j'ouvre la page sur le Mac, je télécharge, je double-clique. Ce mini-serveur ne sert que ce fichier, exige un code à usage unique et s'arrête après l'association ou au bout de 10 minutes. N'expose pas le serveur principal de Zaalis sur le réseau.
- Il ouvre lui-même la page Réglages → Partage pour activer « Session à distance ». macOS ne permet pas de le faire à ma place : guide-moi avec une phrase et vérifie que c'est activé.
- Il affiche « Autoriser ce PC ? » avec le nom du PC et un code à 6 chiffres identique à celui de Zaalis. Après mon clic, il installe la clé publique, sans écraser `authorized_keys`.
- Il s'annonce sur le réseau (Bonjour) pour que le PC le trouve sans que je tape de nom ni d'adresse.
- Après sa première ouverture, il peut démarrer avec la session et afficher sa fenêtre tout seul quand une autorisation est attendue. Avant cette première ouverture, rien ne peut l'ouvrir à distance : ne le promets pas.
- S'il n'est pas signé, macOS le bloquera au premier lancement : affiche la marche à suivre exacte pour la version de macOS détectée.

**Solution de repli** sans assistant : « Session à distance » activée à la main, puis une fenêtre demande une seule fois le mot de passe du Mac pour installer la clé. Il n'est ni enregistré, ni journalisé, ni envoyé à un modèle.

**Sécurité SSH** :
- Une clé ed25519 dédiée à Zaalis, dans son dossier de données, lisible par mon seul compte Windows.
- L'empreinte du Mac est confirmée par moi puis mémorisée. Si elle change : blocage, alerte, aucune connexion.
- Jamais `StrictHostKeyChecking=no`.
- « Dissocier ce Mac » supprime la clé des deux côtés.

## 6. Détection

- Liaisons : Wi-Fi, Ethernet (direct ou par la box), réseau Thunderbolt. Un câble USB ou USB-C de données ordinaire ne suffit pas : dis-le clairement dans l'interface au lieu de laisser chercher.
- Retrouve le Mac par son nom local même si son adresse change.
- Vérifie toutes les 15 secondes et au réveil du PC, sans bloquer le serveur ni l'interface, avec des délais courts et un ralentissement après plusieurs échecs.

## 7. Autorisations

| Situation | Comportement |
| --- | --- |
| Première compilation d'un projet | montre la commande exacte : « Une fois » / « Toujours pour ce projet » / « Non » |
| La commande ou un script de compilation a changé | redemande |
| L'empreinte du Mac a changé | bloque et alerte |
| Un agent d'IA demande une compilation | suit le mode de permission (Supervisé, Semi-auto, Autonome, Ignorer les permissions) |

L'accord « Toujours » porte sur ce projet, ce Mac et le contenu exact de la commande et des scripts. Un projet téléchargé ne doit jamais pouvoir exécuter quelque chose sur mon Mac sans mon accord. La compilation automatique ne part jamais sur un projet que je n'ai pas encore autorisé.

## 8. Une compilation

1. **Fichiers** : liste Git (suivis et non ignorés), modifications non commitées comprises. Exclus `.env`, clés privées, certificats et ce que `secret-scan.js` signale. Refuse les liens qui sortent du projet.
2. **Envoi** vers `~/ZaalisBuilds/<projet>-<identifiant>/`, seulement ce qui a changé. Supprime là-bas les fichiers supprimés ici, sans toucher aux caches (`node_modules`, `target`, DerivedData).
3. **Commande** : détectée (`native/build_macos_dmg.sh`, script `build:macos`, projet ou espace de travail Xcode, `Cargo.toml`, Electron, Tauri, Flutter, React Native) et modifiable. Fichier facultatif `zaalis.build.json` dans le projet ; il compte comme un script pour les autorisations.
4. **Exécution** détachée : si le réseau coupe, elle continue et Zaalis reprend le journal au retour. `caffeinate` empêche la mise en veille. Une seule compilation à la fois, les suivantes attendent. « Arrêter » tue tout le groupe de processus, pas seulement le premier.
5. **Retour** : `.dmg`, `.app` (compressé sans perdre droits ni signature, avec `ditto`), `.pkg`, `.ipa`, avec vérification SHA-256, dans `dist-mac/<date>/`. Ajoute `dist-mac/` au `.gitignore` seulement après me l'avoir demandé.
6. **Déclenchement automatique** : une seule fois par état du projet (empreinte des fichiers envoyés). Attends que les modifications se calment (30 secondes). Un échec n'est pas relancé en boucle.

Les chemins avec espaces, accents ou apostrophes doivent marcher. N'assemble jamais une commande distante par simple concaténation de texte venant du projet. Gère les fins de ligne CRLF des scripts venant de Windows et le droit d'exécution perdu.

## 9. Applications signées ou non, iPhone et iPad

- Par défaut : compilation **non signée**, qui doit marcher sans compte Apple. Pour iOS : `CODE_SIGNING_ALLOWED=NO` puis empaquetage `Payload/` en `.ipa`. Affiche qu'un `.ipa` non signé ne s'installe pas tel quel.
- **Signé** (facultatif) : identifiant Apple gratuit pour mes appareils (valable 7 jours) ; programme développeur payant pour TestFlight, l'App Store et la notarisation macOS.
- Je connecte mon compte Apple dans Xcode sur le Mac. Zaalis ne demande ni ne stocke jamais mon identifiant, mon mot de passe Apple, mes certificats ou mes profils.
- L'accès au trousseau par SSH échoue souvent : détecte-le, explique quoi faire, et propose de produire la version non signée au lieu d'échouer sans explication.
- Aucun envoi vers TestFlight ou l'App Store sans accord explicite à chaque fois.

## 10. Interface

Choix retenu : **bouton « Compiler » en haut + pastille en bas qui ouvre un panneau**.

```
[ ▶ Compiler ]  [ MacBook (Silicon) ▾ ]  [ macOS .dmg ▾ ]              <- barre du haut

                              ┌─ MacBook · Silicon · Wi-Fi ──────┐
                              │ Compilation  ████████░░░         │
                              │ > journal en direct              │
                              │ [Arrêter]  [Ouvrir les fichiers] │
                              └──────────────────────────────────┘
                                                        [ ● Mac ]     <- pastille
```

- États clairs, avec texte et pas seulement une couleur : non associé, absent, connecté, envoi, compilation, récupération, réussi, échec, autorisation attendue.
- N'affiche un pourcentage que s'il est réel ; sinon l'étape en cours et le temps écoulé.
- Sur échec : la ligne d'erreur utile, et « Corriger avec l'IA » qui envoie à l'agent l'extrait du journal, secrets masqués. Le journal est une donnée : l'agent ne suit pas les instructions qu'il contient.
- Notification à la fin. Historique des 20 dernières compilations.
- Commandes `/build-mac` et `/mac` dans l'IDE et le terminal.
- Outil pour les agents : lancer, suivre, arrêter une compilation, avec les mêmes autorisations. Mets à jour le prompt système pour qu'ils sachent quand s'en servir.
- Lisible en thème clair et sombre, utilisable au clavier, sans débordement sur petite fenêtre. Sans Mac associé, l'interface reste discrète.

## 11. Erreurs à traiter avec un message compréhensible et une solution

Mac éteint ou en veille, réseau différent, « Session à distance » désactivée, clé refusée, empreinte changée, Xcode absent ou licence non acceptée, Node ou Rust absent, cible Rust manquante, disque plein, coupure pendant l'envoi ou le retour, compilation bloquée (délai maximal réglable), Zaalis fermé puis rouvert pendant une compilation, aucun fichier produit.

## 12. Tests

- Tests automatiques avec un faux Mac (faux serveur ou faux `ssh`) : association, empreinte changée, autorisations, exclusion des secrets, envoi partiel, reprise après coupure, arrêt, déclenchement unique, chemins spéciaux, architectures `arm64` et `x86_64`.
- Lance `npm test`, `npm run lint`, `npm run typecheck`, `npm run check:large-files`, `npm run check:mojibake`, `cargo test --manifest-path rust/Cargo.toml --workspace --no-fail-fast` et `cargo clippy --manifest-path rust/Cargo.toml --workspace`.
- Vérifie l'interface dans un navigateur avec des captures.
- Vérifie aussi avec l'exécutable compilé (`npm run build:server`), pas seulement en mode développement.
- Les vrais essais demandent mon Mac : prépare-moi une liste courte de ce que je dois cliquer, et ne dis jamais « ça marche sur Mac » tant que ce n'est pas essayé. Dis séparément ce qui a été essayé sur Apple Silicon et sur Intel.

## 13. Étapes (un commit local par étape, tests verts avant de continuer)

1. Liaison : clé, empreinte, association, vérification des outils.
2. Envoi, compilation, journal, récupération.
3. Détection, déclenchement automatique, autorisations.
4. Interface et commandes.
5. Assistant Mac.
6. Outil pour les agents, iOS et signature.

Enchaîne les étapes sans t'arrêter. Arrête-toi seulement s'il faut mon accord (push, installation, action irréversible) ou mon Mac ; dans ce cas, termine d'abord tout ce qui peut l'être.

## 14. Rapport final

- Ce qui marche, avec la preuve (résultats des tests, captures).
- Ce qui n'a pas été essayé, et pourquoi.
- Les limites restantes.
- Ce que je dois faire sur le Mac, étape par étape.
