# Mini rapport — navigateur compact, mémoire de l'IA, Automatisations (20/11/2026)

## 1. Navigateur intégré : petites largeurs
- **Cause :** la barre de zaalis Browser (`chrome.html`) est faite pour une fenêtre entière et n'a aucune règle pour les petites largeurs. Dans le panneau de l'IDE (environ 420 px), le champ d'adresse gardait sa largeur naturelle et poussait les boutons hors de l'écran : **164 px de débordement**, Chat IA et Paramètres invisibles.
- **Correction :** nouvelle feuille `zaalis-browser/ide-chrome-style.js`, injectée par `electron-shim.js` au chargement de `chrome.html`. La page copiée de zaalis Browser n'est pas modifiée, donc `npm run sync:browser` ne l'écrase pas.
  - Le champ d'adresse rétrécit et tronque le texte (`min-width: 0`).
  - ≤ 760 px : boutons et marges resserrés ; Accueil et Média masqués.
  - ≤ 520 px : Suivant et Favoris masqués ; Téléchargements masqué sauf s'il y en a en cours ; onglets plus étroits ; fermeture visible sur l'onglet actif seulement.
  - ≤ 360 px : l'essentiel uniquement.
  - Les hauteurs ne changent pas, car les menus déroulants sont placés en pixels fixes.
- **Vérifié** dans un navigateur à 300, 420 et 700 px : 0 px de débordement, Précédent, Recharger, adresse, Chat IA et Paramètres toujours visibles. Pas vérifié dans la fenêtre native WebView2.

## 2. « Personnaliser » retiré
Le raccourci du bas de la barre latérale ouvrait seulement les Paramètres. Il ne reste qu'Automatisations et Historique.

## 3. Paramètres › Général › Mémoire de l'IA (nouveau)
- **Exporter la mémoire de Zaalis** (copier ou télécharger en `.md`) : un document complet qui commence par 7 consignes pour l'assistant qui le reçoit (tout lire, distinguer général et projet, la plus récente l'emporte en cas de contradiction, ne rien inventer, garder mes mots, faire un bilan de ce qui a été retenu), puis toute la mémoire générale et par projet, avec dates et étiquettes. Les entrées qui ressemblent à un secret sont écartées, et le document le signale.
- **Importer depuis un autre assistant** : un prompt d'extraction complet (8 catégories, format strict `## Catégorie` / `- [date] fait`, ne rien résumer ni inventer, pas de secrets, dire si la liste est complète), à copier dans ChatGPT, Claude ou Gemini. On colle la réponse, le nombre de souvenirs détectés s'affiche, puis l'import crée un souvenir par fait (étiquettes `import`, `source:…`, catégorie, date d'origine), sans doublons. Les mots de passe, clés, numéros de carte et IBAN sont ignorés.
- Utilise l'API existante `/api/knowledge` ; aucun appel à un modèle.

## 4. Fenêtre Automatisations
- **Défauts corrigés :**
  - les rangées Répéter, Jour, Moment et Fin s'affichaient en colonne centrée (une règle `.collab-dialog label` les écrasait) ;
  - un libellé « Fin le » orphelin traînait sous l'instruction ;
  - le titre faisait 28 px sans contour ;
  - en modification, les menus affichaient une ancienne valeur (« L'après-midi » au lieu de « Le soir »).
- **Ajouts :**
  - fenêtre plus large ;
  - 4 modèles prêts à l'emploi (veille quotidienne, bilan de la semaine, dépendances, tests), qui remplissent seulement le formulaire ;
  - mode Modifier avec titre et bouton Annuler ;
  - liste avec compteur et état vide ;
  - cartes avec pastille d'état colorée, rythme en clair (« Chaque vendredi, le soir » au lieu de `0 19 * * 5`), prochaine exécution, projet, instruction sur 3 lignes, dernier résultat repliable ;
  - « Exécuter » mis en avant, « Supprimer » en rouge, « Arrêter » affiché seulement pendant une exécution ;
  - mise en page adaptée sous 560 px.

## Vérification
- Testé dans l'IDE de développement (compte et données jetables) : création d'une automatisation depuis un modèle, modification et annulation, import de 4 souvenirs depuis une réponse type (secret écarté, doublon reconnu), export sans la clé de test, affichage à 420 px.
- `node --test test/*.test.js` : 270 réussis, 2 ignorés, 1 échec **déjà existant** (`conversation-runtime.test.js`, qui échoue aussi avec le binaire d'avant ces modifications). Nouveau : `test/memory-transfer.test.js` (4 tests).
- Serveur empaqueté recompilé (11:59), test de fumée OK. Installeur recompilé : `native/installer/zaalis-setup.exe` (12:01, SHA-256 mis à jour). Rust non modifié, donc non recompilé.

## Limites
- Je n'ai pas compris la demande « compatible à 10 % » : j'ai traité les fenêtres réduites et les petites largeurs. Si « 10 % » désigne un niveau de zoom ou la mise à l'échelle de Windows (110 %, 125 %…), ce n'est pas testé.
- Les numéros de version des scripts modifiés ont été changés dans `index.html` pour éviter un cache périmé.
- L'application installée n'a pas ces changements tant que le nouvel installeur n'est pas lancé.
