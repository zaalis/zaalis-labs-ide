# Hydrogen Research Engine · plan et contrat de validation

Base Windows codex/windows-beta, fa82f8f. Les modifications locales préexistantes restent en place.

1. Activer un tour avec `/hre <question>` dans Chat ou Agents. Utiliser uniquement les modèles choisis. Isoler la session et les outils du tour, conserver les autorisations du cœur Rust. Dans Agents, distribuer recherche, théorie, mathématiques, simulation et critique, puis faire synthétiser par le responsable.
2. Servir les outils par MCP local avec jeton temporaire. Limiter Python à des opérations prédéfinies, borner durée et volume, couper les processus à l’annulation. Interdire tout code arbitraire dans le moteur. Rendre explicites les dépendances manquantes.
3. Enregistrer par utilisateur et projet les entrées, versions, résultats, références et empreintes. Permettre une relecture et un recalcul. Envoyer les aperçus dans le flux de la conversation à mesure que les appels aboutissent.
4. Comparer les prédictions de l’atome H non relativiste à masse réduite aux tables NIST. Fixer avant calcul une tolérance relative de 50 ppm pour l’ionisation et la composante Lyman α dans le vide. Cette marge sert à détecter une erreur de modèle grossière et ne représente pas une incertitude expérimentale. Contrôler aussi le résultat par intégration ou résolution numérique indépendante. Tester un écart volontaire, des unités incompatibles et le refus des entrées dangereuses.
5. Vérifier la connexion MCP, le graphe d’agents, le rendu des courbes et les erreurs. Séparer preuves de calcul, essais logiciels et exécution par des modèles réels. Publier les limites et les commandes de reproduction avec les données brutes.

## Utilisation

Dans Chat, sélectionner /hre puis saisir la question. Dans Agents, cocher au moins deux modèles ou cartes puis saisir la commande dans le champ de tâche. Le mode vaut pour un seul tour. Pour comparer des solveurs avec trois cartes, les deux premières calculent indépendamment et le responsable examine leurs résultats. Avec deux cartes, le responsable assure le second calcul. Avec plus de cartes, les rôles sont distribués parmi les membres disponibles.

- `/hre Compare l’ionisation de l’hydrogène avec atom et radial. Rapporte les écarts au NIST en ppm et les identifiants.`
- `/hre Vérifie symboliquement la normalisation 1s avec symbolic.`
- `/hre Simule H₂ avec vibration et compare la période calculée à la période théorique du modèle harmonique.`
- `/hre Recherche les articles publics sur hydrogen spectroscopy avec search et compare les DOI.`
- `/hre pdf "articles/etude.pdf" Lis la page 1 avec pdf. Identifie les hypothèses à vérifier.`
- `/hre Consulte history, recalcule la dernière expérience atom avec repeat et prépare son notebook Jupyter.`

Le serveur MCP local exige un jeton éphémère. Le modèle sélectionné reçoit les sorties des outils. Pour garder les données sur le PC, utiliser exclusivement des modèles locaux et éviter les recherches réseau. Les requêtes bibliographiques sont transmises au catalogue choisi. Le mode Python isolé (-I), les opérations prédéfinies et les limites de temps ne constituent pas une machine virtuelle. Les autorisations ordinaires de l’IDE restent actives. Les documents PDF texte sont limités à 8 Mo, avec 10 000 caractères par page et repérage heuristique des lignes contenant un signe égal. Pas d’OCR, de GROBID ou de validation automatique des équations extraites.

Les résultats sont enregistrés sous `DATA_DIR/hre/<empreinte utilisateur et projet>`. Les fichiers sont créés sans écrasement. Le contrôle SHA-256 détecte une modification du contenu si l’empreinte reste intacte. Une personne ayant accès en écriture au disque peut modifier les deux. Les identifiants du dossier de preuves proviennent de profils de test et ne figurent pas dans un compte personnel.

## Reproduction sous Windows

Depuis la racine du dépôt, avec Python 3.13 et Node 24, dans PowerShell

```powershell
python -m venv "$HOME\.zaalis\hre"
& "$HOME\.zaalis\hre\Scripts\python.exe" -m pip install -r src/hre/requirements-windows.txt
$env:ZAALIS_HRE_PYTHON = "$HOME\.zaalis\hre\Scripts\python.exe"
$env:HRE_TEST_SCIENCE = '1'
node --test test/hre.test.js test/route-inventory.test.js test/slash-extensions.test.js test/rust-agent-bridge.test.js
node scripts/hre-benchmark.js
node_modules/.bin/electron.cmd scripts/hre-preview.cjs
```

Le script de référence régénère calculations.json. Pour ouvrir atom.ipynb, utiliser la racine du dépôt comme dossier de travail et un noyau Python contenant les dépendances HRE. La cellule contrôle l’empreinte du worker avant de relancer le calcul.

Quantum ESPRESSO est optionnel. Définir ZAALIS_QE_PW et ZAALIS_QE_H_UPF vers des fichiers locaux de confiance, exécutables sur l’hôte et compatibles entre eux. La méthode qe est limitée à un calcul SCF de H₂ en supercellule périodique au point Γ. Vérifier la convergence, le pseudopotentiel et la taille de cellule avant toute interprétation. Voir la validation Windows ci-dessous.

Pour les essais avec modèles réels, lancer llama-server sur 127.0.0.1:18479 avec Qwen3-1.7B-Q4_K_M.gguf, --ctx-size 24576 --parallel 1 --jinja --temp 0 --reasoning off. Exécuter `node scripts/hre-team.js` pour le pont Rust à deux agents ou `node scripts/hre-windows.cjs` pour le serveur Windows compilé avec trois cartes. Les tests emploient un profil temporaire en lecture seule et acceptent les demandes MCP hre:atom et hre:radial. Le test Windows autorise également hre:symbolic. Le même modèle sert à tous les rôles. La formulation de sa réponse est variable. Vérifier les traces de calcul même lorsque les appels aboutissent.

## Références et interprétation

- [NIST, énergie d’ionisation du protium](https://physics.nist.gov/PhysRefData/Handbook/Tables/hydrogentable1.htm) et [composante Lyman α 1215,66824 Å dans le vide](https://physics.nist.gov/PhysRefData/Handbook/Tables/hydrogentable2.htm). Le modèle de Coulomb ne résout pas la structure fine. Le seuil de 50 ppm est un critère de régression interne.
- [NIST Chemistry WebBook, constantes spectroscopiques de H₂](https://webbook.nist.gov/cgi/cbook.cgi?ID=C1333740&Mask=1000). La fréquence et la distance d’équilibre sont imposées au modèle OpenMM. Le contrôle de période vérifie l’intégration numérique.
- Pour le PDF, la première page de [Fujiwara et al.](https://arxiv.org/abs/nucl-ex/0101007) a été extraite sur 11 pages détectées. SHA-256 du PDF 87440260518dfd7793b9a55aabaa1a4a01528f12ae6e066e50a8c8b53af65c24. L’hydrogène muonique de cette étude est distinct du protium électronique utilisé pour les contrôles numériques.


## Bilan initial avant Quantum ESPRESSO

Les 17 tests ciblés sont passés. La trace windows.json du serveur compilé montre trois cartes Qwen3, deux agents ayant effectué ensemble trois calculs et deux requêtes supplémentaires mal formées du responsable refusées par le banc de test. L’interprétation du modèle en déduit à tort une impossibilité de comparer. Un essai antérieur avait confondu hélium et hydrogène dans le commentaire (diagnostic-model.json). Pour les comparaisons atom et radial, le bilan numérique est désormais construit directement à partir des sorties enregistrées. Le texte brut du modèle est séparé et marqué non vérifié. Cette protection ne garantit pas la fiabilité des autres commentaires scientifiques.

| Calcul | Résultat | Écart NIST |
| --- | --- | --- |
| Ionisation ¹H, masse réduite | 13,598287264 eV | 10,72 ppm |
| Ionisation ¹H, grille 4 000 | 13,597947324 eV | 35,72 ppm |
| Lyman α, vide | 121,568445617 nm | 13,34 ppm |

Les trois grilles de 1 000, 2 000 et 4 000 intervalles donnent respectivement 13,5928523, 13,5969277 et 13,5979473 eV. La grille grossière échoue au seuil. L’écart à la solution analytique diminue d’un facteur proche de quatre à chaque doublement. SymPy donne une norme de 1 et un résidu nul. La simulation OpenMM donne une période de 7,55 fs contre 7,5789 fs attendues dans le modèle, avec des observations espacées de 0,1 fs. Ce sont des contrôles numériques, sans mesure de laboratoire.

Preuves dans docs/hre-evidence. Le fichier preview.png est une capture du composant isolé dans Electron alimenté par calculations.json. Les scripts ont exercé les API du serveur Windows et le cœur Rust. La saisie au clavier dans la fenêtre native n’a pas été testée. Les exécutables serveur et agentd de native/dist sont actualisés. Aucune publication Git ni reconstruction de l’installateur.


## Mise à jour Windows · Quantum ESPRESSO 7.5

Dans Agents, sélectionner deux modèles capables d’utiliser MCP, envoyer `/hre qe compare` et autoriser les deux appels hre:qe en mode supervisé. Pour H₂ à 74 pm, le premier calcul utilise une coupure de 50 Ry et le second 60 Ry. La cellule cubique de 20 bohr, le point Γ et le pseudopotentiel restent communs. La coupure de densité vaut huit fois celle des fonctions d’onde. En l’absence de deux résultats compatibles, le bilan avertit que la comparaison est incomplète.

L’installation de Zaalis préserve les composants scientifiques du profil. Sur un autre PC, le script facultatif hre/install-hre-windows.ps1 fourni avec le logiciel prépare Python et télécharge la distribution Windows de Quantum ESPRESSO et le pseudopotentiel H. Prévoir Python 3.13 x64, Internet et plusieurs Go disponibles. Les modèles doivent être configurés séparément. Le programme cherche par défaut ~/.zaalis/qe75/bin/pw.exe et ~/.zaalis/qe75/H.UPF. Les variables de configuration explicites restent prioritaires.

La distribution [QMatSuite](https://github.com/QMatSuite/quantum-espresso-windows-exe/releases/tag/qe-7.5-win-oneapi-msmpi) inclut les DLL Intel et Microsoft MPI. Le pseudopotentiel [H.pbe-rrkjus_psl.1.0.0.UPF](https://pseudopotentials.quantum-espresso.org/legacy_tables/ps-library/h) utilise PBE.

| H–H (pm) | Coupure (Ry) | Cellule (bohr) | Énergie totale (Ry) |
| --- | --- | --- | --- |
| 74 | 50 | 20 | −2,33296373 |
| 74 | 60 | 20 | −2,33308198 |
| 74 | 60 | 22 | −2,33308236 |
| 64 | 60 | 20 | −2,31337127 |
| 84 | 60 | 20 | −2,32473244 |

Résultats de scripts/hre-qe.cjs, archivés sous docs/hre-evidence/qe dans le dépôt. Le point 74 pm a l’énergie la plus basse des trois distances testées. Cela ne détermine pas exactement le minimum ni une énergie de dissociation. Les résultats décrivent une simulation périodique DFT, sans mesure expérimentale. Le contrôle utilise une tolérance de 0,001 Ry sur les variations de coupure et de taille de cellule et de 0,0000001 Ry sur la répétition.

Le test scripts/hre-native.cjs utilise Playwright Core sur la WebView2 de zaalis.exe avec un profil isolé. Il attend deux serveurs llama.cpp locaux, Qwen3-1.7B sur 18479 et Llama-3.2-3B-Instruct sur 18480, et les ports de test 31989 et 19893 libres.
