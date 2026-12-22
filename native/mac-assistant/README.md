# Zaalis Assistant (Mac)

La petite application qui associe un Mac à Zaalis, sans mot de passe à saisir sur le PC.

- `Sources/Pairing.swift` : l'échange avec le PC et l'ajout de la clé. Sans fenêtre ni réseau, il se compile aussi sous Linux.
- `Sources/Listener.swift` : l'annonce Bonjour `_zaalis-mac._tcp` et la connexion.
- `Sources/System.swift` : nom du Mac, « Session à distance », clé d'hôte.
- `Sources/App.swift` : la fenêtre.
- `build.sh` : à lancer sur un Mac. Produit une application universelle (Apple Silicon et Intel, macOS 11 ou plus récent) dans `src/mac-build/assistant/zaalis-assistant-mac.zip`. Sans ce fichier, Zaalis propose seulement l'association par mot de passe.

L'application n'est pas signée par un compte Apple payant : macOS demande une confirmation à la première ouverture. Zaalis affiche la marche à suivre selon la version de macOS.

Le côté PC est dans `src/mac-build/pairing.js` ; `test/mac-build-assistant.test.js` fait dialoguer les deux (`ZAALIS_SWIFTC=/chemin/swiftc` si `swiftc` n'est pas dans le PATH).
