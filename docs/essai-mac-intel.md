# À tester sur un vrai Mac Intel

La fonction « Mac de compilation » a été testée avec un faux Mac seulement.
Elle n'a jamais été essayée sur un vrai Mac. Le Mac disponible pour l'essai est un **Intel**.
Apple Silicon reste aussi à essayer.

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
`zaalis-assistant-mac-macos-15-intel`). Il n'est pas signé : macOS demandera une confirmation à la première ouverture.
Sa fenêtre et son association restent à essayer.
