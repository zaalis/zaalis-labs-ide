# À tester sur un vrai Mac Intel

Les tests de « Mac de compilation » passent sur les Mac de GitHub, Intel et Apple Silicon
(macOS 15) : association par clé, détection, puis un `.dmg` et un `.ipa` avec Xcode.
Le Mac s'y connecte à lui-même : **aucun essai n'a relié un PC Windows à un Mac par le réseau**.
Le Mac disponible pour cet essai est un **Intel**.

## Avant de commencer

- Installer sur le PC Windows la version de Zaalis construite depuis la branche `codex/windows-beta`.
- Mettre le Mac et le PC sur le même réseau (Wi-Fi ou câble Ethernet).
- Sur le Mac, installer Xcode (ou au moins les outils en ligne de commande), puis Node ou Rust selon le projet.

## À faire

1. Sur le Mac : Réglages Système → Général → Partage → activer « Session à distance ».
2. Sur le PC : Paramètres → Mac de compilation → « Associer un Mac », puis choisir le Mac.
3. Comparer l'empreinte affichée, puis cliquer « C'est bien mon Mac ».
4. Saisir une fois le nom et le mot de passe du compte Mac.
5. Ouvrir un petit projet, cliquer « Compiler », puis « Une fois ».

## À vérifier

- [ ] Le Mac est détecté comme Intel, et les cibles proposées sont correctes.
- [ ] La compilation réussit et les fichiers reviennent dans `dist-mac/`.
- [ ] Le fichier produit s'ouvre sur le Mac.
- [ ] « Arrêter » arrête bien la compilation.
- [ ] Mac éteint puis rallumé : la pastille suit.
- [ ] Coupure du réseau pendant une compilation : le journal reprend au retour.
- [ ] « Dissocier ce Mac » retire la clé sur le Mac.

## Assistant Mac

L'assistant est compilé par GitHub (workflow « Mac de compilation », artefact
`zaalis-assistant-mac-macos-15-intel`).
Pour l'inclure dans Zaalis, le placer en `src/mac-build/assistant/zaalis-assistant-mac.zip`
avant de construire la version Windows.
Il n'est pas signé : macOS demandera une confirmation à la première ouverture.
Sa fenêtre et son association restent à essayer.
