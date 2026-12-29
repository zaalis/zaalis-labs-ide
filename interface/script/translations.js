// Translations Dictionary
const TRANSLATIONS = {
    fr: {
        'auth-last-name': 'Nom',
        'agent-mode-label': 'Mode Agents',
        'settings-title': 'Configuration',
        'no-project': 'Aucun projet',
        'open-folder': 'Ouvrir un dossier',
        'recent-projects': 'Projets récents',
        'no-recent-projects': 'Aucun projet recent',
        'files-header': 'FICHIERS',
        'conversations-header': 'CONVERSATIONS',
        'profile-header': 'Profil',
        'username': 'Pseudo',
        'photo-url': 'Photo (URL)',
        'remove-photo-btn': 'Supprimer la photo',
        'save-profile-btn': 'Sauvegarder',
        'welcome-sub': 'Ouvrez un projet pour commencer',
        'welcome-tab': 'Bienvenue',
        'incompatible-tooltip': 'Modele incompatible',
        'clear-title': 'Effacer',
        'tab-chat': 'Chat',
        'tab-agents': 'Agents',
        'chat-default-msg': 'Sélectionnez un modèle et posez votre question.',
        'perm-label': 'Mode :',
        'perm-plan': 'Plan',
        'perm-plan-title': 'Préparer un plan, puis demander votre accord',
        'perm-supervised': 'Supervisé',
        'perm-supervised-title': 'Chaque modification demande votre accord',
        'perm-semi': 'Semi-auto',
        'perm-semi-title': 'Code auto, commandes validees',
        'perm-auto': 'Autonome',
        'perm-auto-title': 'Controle total, aucune validation',
        'perm-bypass': 'Ignorer les permissions',
        'perm-bypass-title': 'Acces total, y compris fichiers sensibles',
        'chat-input-placeholder': 'Écrivez votre message...',
        'history-header': 'Historique',
        'history-empty': 'Aucune conversation',
        'new-chat-btn': 'Nouveau',
        'install-models-btn': 'Installer des modèles',
        'install-models-title': 'Installer des modèles locaux',
        'loader-empty': 'Charger un modèle',
        'loader-title': 'Charger un modèle local',
        'loader-eject': 'Décharger le modèle',
        'loader-tab-models': 'Modèles',
        'loader-tab-config': 'Configuration',
        'loader-get-models': 'Télécharger des modèles',
        'loader-context': 'Longueur de contexte',
        'loader-gpu': 'Déchargement GPU',
        'loader-gpu-auto': 'Auto (tout)',
        'loader-gpu-cpu': 'CPU seul',
        'loader-engine': 'Moteur',
        'loader-engine-auto': 'Auto',
        'loader-load': 'Charger le modèle',
        'attach-image': 'Image',
        'attach-file': 'Fichier',
        'agents-desc': 'Configurez et lancez vos agents IA. Minimum 2 actifs pour le mode collaboratif.',
        'agents-log-default': 'Activez le Mode Agents et envoyez une tâche.',
        'agents-input-placeholder': 'Donnez une tâche aux agents… /hre pour l’hydrogène',
        'settings-header': 'Configuration',
        'settings-general-title': 'Général',
        'settings-api-category': 'API',
        'settings-zside-category': 'zaalis IDE',
        'settings-api-keys-title': 'Clés API',
        'settings-hardware-title': 'Matériel',
        'settings-interface-title': 'Interface',
        'settings-language-hint': 'Choisir la langue de zaalis IDE.',
        'settings-language-label': 'Langue',
        'api-keys-section': 'Clés API',
        'api-keys-hint': 'Chaque modèle cloud nécessite sa propre clé API. Ollama fonctionne sans clé.',
        'settings-performance-title': 'Performance',
        'settings-performance-hint': 'Choisissez le moteur local GGUF de zaalis IDE. Auto utilise la meilleure option détectée sur cette machine.',
        'settings-detected-label': 'Détecté',
        'settings-engine-status-label': 'Statut moteur',
        'settings-gguf-engine-label': 'Moteur GGUF',
        'settings-gguf-engine-hint': 'Auto sélectionne CUDA, Vulkan ou CPU selon le poste.',
        'settings-gguf-auto': 'Auto',
        'settings-gguf-ctx-label': 'Contexte GGUF par défaut',
        'settings-gguf-ctx-hint': 'Taille de la fenêtre de contexte du moteur local (tokens). Les consignes de Zaalis en prennent déjà environ 7000 : gardez 16384 ou plus. Plus grand = plus de mémoire utilisée.',
        'settings-gguf-ngl-label': 'Limite VRAM (couches GPU)',
        'settings-gguf-ngl-hint': "Nombre de couches déchargées sur le GPU. « Tout » = vitesse max ; baisser pour économiser la VRAM.",
        'settings-gguf-ngl-all': 'Tout (auto)',
        'settings-gguf-ngl-none': 'Aucune (CPU)',
        'settings-gguf-tools-label': "Appels d'outils GGUF",
        'settings-gguf-tools-hint': "Auto : appels natifs si le modèle chargé les prend en charge, sinon protocole texte. Les modèles cloud ne sont pas concernés.",
        'settings-gguf-tools-auto': 'Auto (recommandé)',
        'settings-gguf-tools-native': 'Natif (forcé)',
        'settings-gguf-tools-text': 'Texte JSON (forcé)',
        'settings-appearance-title': 'Apparence',
        'settings-appearance-hint': 'Personnalisez le thème, la densité et la taille du texte de zaalis IDE.',
        'settings-theme-label': 'Thème',
        'settings-theme-hint': "Mode sombre ou clair de l'interface.",
        'settings-theme-dark': 'Sombre',
        'settings-theme-light': 'Clair',
        'settings-density-label': 'Densité',
        'settings-density-hint': "Compacte réduit les espacements pour afficher plus de contenu.",
        'settings-density-normal': 'Normale',
        'settings-density-compact': 'Compacte',
        'settings-fontsize-label': 'Taille de police',
        'settings-fontfamily-label': 'Police de l’interface',
        'settings-fontfamily-hint': 'Choisissez votre style de lecture. L’éditeur conserve sa police de code.',
        'settings-fontfamily-system': 'Système — Segoe UI',
        'settings-fontfamily-humanist': 'Humaniste — Candara',
        'settings-fontsize-hint': "Taille du texte dans toute l'application.",
        'settings-fontsize-small': 'Petite',
        'settings-fontsize-normal': 'Normale',
        'settings-fontsize-large': 'Grande',
        'settings-models-title': 'Reprise au démarrage',
        'settings-models-hint': "L'IDE reprend à chaque démarrage le dernier modèle utilisé, le dernier mode de travail et le dernier effort de raisonnement.",
        'settings-default-chat-label': 'Modèle chat par défaut',
        'settings-default-chat-hint': 'Modèle sélectionné par défaut dans le chat.',
        'settings-default-agent-label': 'Modèle agents par défaut',
        'settings-default-agent-hint': 'Modèle chef de projet présélectionné en mode Agents.',
        'settings-default-reasoning-label': 'Effort de raisonnement par défaut',
        'settings-default-reasoning-hint': 'Niveau de réflexion appliqué au démarrage (modèles compatibles).',
        'settings-default-permission-label': 'Mode de travail par défaut',
        'settings-default-permission-hint': 'Le dernier mode choisi est repris au prochain démarrage et après reconnexion.',
        'settings-reasoning-min': 'Minimal',
        'settings-reasoning-med': 'Moyen',
        'settings-reasoning-max': 'Maximal',
        'settings-project-title': 'Projet',
        'settings-project-hint': "Comportement par défaut à l'ouverture des projets.",
        'settings-default-folder-label': 'Dossier par défaut',
        'settings-default-folder-hint': 'Dossier proposé en premier dans le sélecteur de projet.',
        'settings-browse-btn': 'Parcourir',
        'settings-reopen-label': 'Reprendre la session au démarrage',
        'settings-reopen-hint': "Rouvre le projet, les fichiers, l'onglet Chat/Agents et la conversation du dernier arrêt.",
        'settings-privacy-title': 'Confidentialité',
        'settings-privacy-hint': 'Effacez vos données stockées localement. Ces actions sont irréversibles.',
        'settings-clear-history-label': "Supprimer l'historique local",
        'settings-clear-history-hint': 'Efface toutes les conversations (chat et agents).',
        'settings-clear-keys-label': 'Supprimer les clés API',
        'settings-clear-keys-hint': 'Retire toutes les clés API enregistrées sur ce compte.',
        'settings-reset-label': 'Réinitialisation complète',
        'settings-reset-hint': "Remet à zéro tous les réglages locaux, l'historique et les préférences.",
        'settings-delete-btn': 'Supprimer',
        'settings-reset-btn': 'Tout réinitialiser',
        'settings-updates-title': 'Mises à jour',
        'settings-updates-hint': 'Gérez la vérification et le canal des mises à jour.',
        'settings-autoupdate-label': 'Vérifier au démarrage',
        'settings-autoupdate-hint': 'Recherche automatiquement une nouvelle version au lancement.',
        'settings-channel-label': 'Canal',
        'settings-channel-hint': 'Stable = versions finales. Bêta = nouveautés en avant-première.',
        'settings-channel-stable': 'Stable',
        'settings-channel-beta': 'Bêta',
        'settings-check-now-label': 'Vérifier maintenant',
        'settings-check-now-hint': 'Lance une recherche de mise à jour immédiate.',
        'settings-check-now-btn': 'Vérifier',
        'settings-backup-title': 'Sauvegarde',
        'settings-backup-hint': 'Exportez ou importez votre configuration. Les clés API ne sont jamais incluses.',
        'settings-export-label': 'Exporter la configuration',
        'settings-export-hint': 'Télécharge un fichier .json de vos réglages (sans les clés API).',
        'settings-export-btn': 'Exporter',
        'settings-import-label': 'Importer la configuration',
        'settings-import-hint': 'Restaure vos réglages depuis un fichier .json exporté.',
        'settings-import-btn': 'Importer',
        'ollama-hint': "Modèles d’IA gratuits tournant en local, sans clé API.",
        'ollama-url-label': 'URL du serveur',
        'ollama-model-label': 'Modele',
        'ollama-models-label': 'Modèles disponibles',
        'ollama-detect-label': 'Détecter',
        'add-btn': 'Ajouter',
        'install-btn': 'Installer',
        'gguf-section-title': 'GGUF (local, sans Ollama)',
        'gguf-hint': 'Telechargez un modèle GGUF depuis Hugging Face et utilisez-le directement via le moteur local integre (llama.cpp). Aucune clé, aucun Ollama, 100% hors-ligne.',
        'gguf-installed-label': 'Modèles installés',
        'gguf-repo-placeholder': 'ex. bartowski/Qwen2.5-Coder-7B-Instruct-GGUF',
        'gguf-file-placeholder': 'fichier.gguf (ou URL complete)',
        'catalog-title': 'Modèles GGUF locaux à installer',
        'catalog-target-gguf': 'GGUF local',
        'catalog-popular': 'Populaires',
        'catalog-installed': 'Modèles installés',
        'hf-trending': 'Populaires',
        'hf-downloads': 'Plus telecharges',
        'cancel-btn': 'Annuler',
        'save-btn': 'Enregistrer',
        'open-project-header': 'Ouvrir un projet',
        'open-project-hint': 'Entrez le chemin absolu vers le dossier de votre projet.',
        'folder-path-label': 'Chemin du dossier',
        'cancel-project-btn': 'Annuler',
        'confirm-project-btn': 'Ouvrir',
        'approval-header': 'Validation requise',
        'approval-hint': "L'IA souhaite effectuer l'action suivante :",
        'deny-btn': 'Refuser',
        'approve-btn': 'Autoriser',
        
        // Roles
        'role-developer': 'Développeur',
        'role-lead': 'Chef de projet',
        'role-architect': 'Architecte',
        'role-reviewer': 'Relecteur',
        'role-optimizer': 'Optimiseur',
        'role-tester': 'Testeur',
        
        // Statuses
        'status-idle': 'Inactif',
        'status-working': 'En cours',
        'status-done': 'Terminé',
        'status-waiting': 'En attente',
        'status-failed': 'Échec',
        'status-cancelled': 'Arrêté',

        // Editor state
        'unsaved-indicator': '(non enregistre)',
        'saved-indicator': 'Enregistre',
        'error-indicator': 'Erreur',

        // Miscellaneous
        'no-project-selected': 'Aucun projet sélectionne.',
        'min-agents-required': 'Minimum 2 agents requis. Cochez au moins 2 agents.',
        'mode-agents-active': 'Mode Agents activé.',
        'mode-agents-inactive': 'Mode Agents desactive.',
        'active-agents': 'agents prêts.',
        'gguf-agent-empty': 'Aucun modèle GGUF installe',
        'terminal-cleared': 'Terminal efface.',
        'history-cleared': 'Historique efface.',
        'team-thinking-title': "Reflexion de l'equipe",
        'lead-thinking-done': "terminee",
        'lead-thinking-progress': "termines",
        'lead-thinking-synthesis': "Le Chef de projet prepare la synthese...",
        'modification-refused': "Modification refusee.",
        'ollama-small-title': "Modele local leger (Ollama)",
        'ollama-small-msg': "Le modèle « {model} » est petit. Il peut halluciner, ignorer des consignes (lecture/ecriture de fichiers) ou bugger. Pour des resultats fiables, preferez un modèle de 14B ou plus.",
        'file-modified': "modifie.",
        'err-conn': "Erreur de connexion au serveur.",
        'err-conn-lead': "Erreur de connexion.",
        'recent-project-empty': "Aucun projet recent",
        'history-no-project': 'Aucun projet',
        'history-new-here': 'Nouveau chat ici',
        'default-username': 'Utilisateur',
        'ws-fork-conversation': 'Nouvelle conversation depuis celle-ci',
        'ws-fork-title-prefix': 'Suite — ',
        'ws-fork-system-message': 'Nouvelle conversation issue de : {title}',
        'ws-fork-disabled-agents': 'Le fork n’est disponible que pour les conversations de chat, pas pour les sessions d’agents.',
        'ws-fork-disabled-none': 'Sélectionnez une conversation à consulter pour pouvoir la dériver.'
    },
    en: {
        'auth-last-name': 'Last name',
        'agent-mode-label': 'Agent Mode',
        'settings-title': 'Settings',
        'no-project': 'No Project',
        'open-folder': 'Open Folder',
        'recent-projects': 'Recent Projects',
        'no-recent-projects': 'No recent projects',
        'files-header': 'FILES',
        'conversations-header': 'CONVERSATIONS',
        'profile-header': 'Profile',
        'username': 'Username',
        'photo-url': 'Photo (URL)',
        'remove-photo-btn': 'Remove photo',
        'save-profile-btn': 'Save',
        'welcome-sub': 'Open a project to begin',
        'welcome-tab': 'Welcome',
        'incompatible-tooltip': 'Incompatible model',
        'clear-title': 'Clear',
        'tab-chat': 'Chat',
        'tab-agents': 'Agents',
        'chat-default-msg': 'Select a model and ask your question.',
        'perm-label': 'Mode:',
        'perm-plan': 'Plan',
        'perm-plan-title': 'Prepare a plan, then request your approval',
        'perm-supervised': 'Supervised',
        'perm-supervised-title': 'Every modification requires your approval',
        'perm-semi': 'Semi-auto',
        'perm-semi-title': 'Auto code, approved commands',
        'perm-auto': 'Autonomous',
        'perm-auto-title': 'Full control, no approval',
        'perm-bypass': 'Ignore permissions',
        'perm-bypass-title': 'Full access, sensitive files included',
        'chat-input-placeholder': 'Type a message...',
        'history-header': 'History',
        'history-empty': 'No conversation',
        'new-chat-btn': 'New',
        'install-models-btn': 'Install models',
        'install-models-title': 'Install local models',
        'loader-empty': 'Load a model',
        'loader-title': 'Load a local model',
        'loader-eject': 'Eject model',
        'loader-tab-models': 'Models',
        'loader-tab-config': 'Configuration',
        'loader-get-models': 'Download models',
        'loader-context': 'Context length',
        'loader-gpu': 'GPU offload',
        'loader-gpu-auto': 'Auto (all)',
        'loader-gpu-cpu': 'CPU only',
        'loader-engine': 'Engine',
        'loader-engine-auto': 'Auto',
        'loader-load': 'Load model',
        'attach-image': 'Image',
        'attach-file': 'File',
        'agents-desc': 'Configure and launch your AI agents. Minimum 2 active for collaborative mode.',
        'agents-log-default': 'Activate Agent Mode and send a task.',
        'agents-input-placeholder': 'Give a task to the agents… /hre for hydrogen',
        'settings-header': 'Settings',
        'settings-general-title': 'General',
        'settings-api-category': 'API',
        'settings-zside-category': 'zaalis IDE',
        'settings-api-keys-title': 'API Keys',
        'settings-hardware-title': 'Hardware',
        'settings-interface-title': 'Interface',
        'settings-language-hint': 'Choose the zaalis IDE language.',
        'settings-language-label': 'Language',
        'api-keys-section': 'API Keys',
        'api-keys-hint': 'Each cloud model requires its own API key. Ollama works without key.',
        'settings-performance-title': 'Performance',
        'settings-performance-hint': 'Choose the zaalis IDE local GGUF engine. Auto uses the best option detected on this machine.',
        'settings-detected-label': 'Detected',
        'settings-engine-status-label': 'Engine status',
        'settings-gguf-engine-label': 'GGUF engine',
        'settings-gguf-engine-hint': 'Auto selects CUDA, Vulkan, or CPU for this machine.',
        'settings-gguf-auto': 'Auto',
        'settings-gguf-ctx-label': 'Default GGUF context',
        'settings-gguf-ctx-hint': 'Local engine context window (tokens). The Zaalis instructions already take about 7000: keep 16384 or more. Larger = more memory used.',
        'settings-gguf-ngl-label': 'VRAM limit (GPU layers)',
        'settings-gguf-ngl-hint': 'Number of layers offloaded to the GPU. "All" = max speed; lower it to save VRAM.',
        'settings-gguf-ngl-all': 'All (auto)',
        'settings-gguf-ngl-none': 'None (CPU)',
        'settings-gguf-tools-label': 'GGUF tool calls',
        'settings-gguf-tools-hint': 'Auto: native calls when the loaded model supports them, text protocol otherwise. Cloud models are not affected.',
        'settings-gguf-tools-auto': 'Auto (recommended)',
        'settings-gguf-tools-native': 'Native (forced)',
        'settings-gguf-tools-text': 'JSON text (forced)',
        'settings-appearance-title': 'Appearance',
        'settings-appearance-hint': 'Customize the theme, density and text size of zaalis IDE.',
        'settings-theme-label': 'Theme',
        'settings-theme-hint': 'Dark or light interface mode.',
        'settings-theme-dark': 'Dark',
        'settings-theme-light': 'Light',
        'settings-density-label': 'Density',
        'settings-density-hint': 'Compact reduces spacing to show more content.',
        'settings-density-normal': 'Normal',
        'settings-density-compact': 'Compact',
        'settings-fontsize-label': 'Font size',
        'settings-fontfamily-label': 'Interface font',
        'settings-fontfamily-hint': 'Choose your reading style. The editor keeps its code font.',
        'settings-fontfamily-system': 'System — Segoe UI',
        'settings-fontfamily-humanist': 'Humanist — Candara',
        'settings-fontsize-hint': 'Text size across the whole app.',
        'settings-fontsize-small': 'Small',
        'settings-fontsize-normal': 'Normal',
        'settings-fontsize-large': 'Large',
        'settings-models-title': 'Resume on startup',
        'settings-models-hint': 'The IDE resumes the last model, working mode and reasoning effort you used each time it starts.',
        'settings-default-chat-label': 'Default chat model',
        'settings-default-chat-hint': 'Model selected by default in chat.',
        'settings-default-agent-label': 'Default agents model',
        'settings-default-agent-hint': 'Lead model preselected in Agents mode.',
        'settings-default-reasoning-label': 'Default reasoning effort',
        'settings-default-reasoning-hint': 'Thinking level applied at startup (compatible models).',
        'settings-default-permission-label': 'Default working mode',
        'settings-default-permission-hint': 'The last selected mode is restored at startup and after signing in.',
        'settings-reasoning-min': 'Minimal',
        'settings-reasoning-med': 'Medium',
        'settings-reasoning-max': 'Maximal',
        'settings-project-title': 'Project',
        'settings-project-hint': 'Default behavior when opening projects.',
        'settings-default-folder-label': 'Default folder',
        'settings-default-folder-hint': 'Folder shown first in the project picker.',
        'settings-browse-btn': 'Browse',
        'settings-reopen-label': 'Resume the session on startup',
        'settings-reopen-hint': 'Reopens the project, files, Chat/Agents tab and conversation from the last time you closed the IDE.',
        'settings-privacy-title': 'Privacy',
        'settings-privacy-hint': 'Erase your locally stored data. These actions are irreversible.',
        'settings-clear-history-label': 'Delete local history',
        'settings-clear-history-hint': 'Erases all conversations (chat and agents).',
        'settings-clear-keys-label': 'Delete API keys',
        'settings-clear-keys-hint': 'Removes all API keys stored on this account.',
        'settings-reset-label': 'Full reset',
        'settings-reset-hint': 'Resets all local settings, history and preferences.',
        'settings-delete-btn': 'Delete',
        'settings-reset-btn': 'Reset everything',
        'settings-updates-title': 'Updates',
        'settings-updates-hint': 'Manage update checking and channel.',
        'settings-autoupdate-label': 'Check at startup',
        'settings-autoupdate-hint': 'Automatically look for a new version at launch.',
        'settings-channel-label': 'Channel',
        'settings-channel-hint': 'Stable = final releases. Beta = early features.',
        'settings-channel-stable': 'Stable',
        'settings-channel-beta': 'Beta',
        'settings-check-now-label': 'Check now',
        'settings-check-now-hint': 'Run an immediate update check.',
        'settings-check-now-btn': 'Check',
        'settings-backup-title': 'Backup',
        'settings-backup-hint': 'Export or import your configuration. API keys are never included.',
        'settings-export-label': 'Export configuration',
        'settings-export-hint': 'Downloads a .json file of your settings (without API keys).',
        'settings-export-btn': 'Export',
        'settings-import-label': 'Import configuration',
        'settings-import-hint': 'Restores your settings from an exported .json file.',
        'settings-import-btn': 'Import',
        'ollama-hint': 'Free local AI models running on your machine, without API keys.',
        'ollama-url-label': 'Server URL',
        'ollama-model-label': 'Model',
        'ollama-models-label': 'Available models',
        'ollama-detect-label': 'Detect',
        'add-btn': 'Add',
        'install-btn': 'Install',
        'gguf-section-title': 'GGUF (local, no Ollama)',
        'gguf-hint': 'Download a GGUF model from Hugging Face and run it directly through the built-in local engine (llama.cpp). No key, no Ollama, 100% offline.',
        'gguf-installed-label': 'Installed models',
        'gguf-repo-placeholder': 'ex. bartowski/Qwen2.5-Coder-7B-Instruct-GGUF',
        'gguf-file-placeholder': 'file.gguf (or full URL)',
        'catalog-title': 'Local GGUF models to install',
        'catalog-target-gguf': 'Local GGUF',
        'catalog-popular': 'Popular',
        'catalog-installed': 'Installed',
        'hf-trending': 'Popular',
        'hf-downloads': 'Most downloaded',
        'cancel-btn': 'Cancel',
        'save-btn': 'Save',
        'open-project-header': 'Open a Project',
        'open-project-hint': 'Enter the absolute path to your project folder.',
        'folder-path-label': 'Folder Path',
        'cancel-project-btn': 'Cancel',
        'confirm-project-btn': 'Open',
        'approval-header': 'Approval Required',
        'approval-hint': 'The AI wants to perform the following action:',
        'deny-btn': 'Deny',
        'approve-btn': 'Approve',
        
        // Roles
        'role-developer': 'Developer',
        'role-lead': 'Project Lead',
        'role-architect': 'Architect',
        'role-reviewer': 'Reviewer',
        'role-optimizer': 'Optimizer',
        'role-tester': 'Tester',
        
        // Statuses
        'status-idle': 'Inactive',
        'status-working': 'Running',
        'status-done': 'Done',
        'status-waiting': 'Waiting',
        'status-failed': 'Failed',
        'status-cancelled': 'Stopped',

        // Editor state
        'unsaved-indicator': '(unsaved)',
        'saved-indicator': 'Saved',
        'error-indicator': 'Error',

        // Miscellaneous
        'no-project-selected': 'No project selected.',
        'min-agents-required': 'Minimum 2 agents required. Check at least 2 agents.',
        'mode-agents-active': 'Agent Mode active.',
        'mode-agents-inactive': 'Agent Mode inactive.',
        'active-agents': 'agents ready.',
        'gguf-agent-empty': 'No GGUF model installed',
        'terminal-cleared': 'Terminal cleared.',
        'history-cleared': 'History cleared.',
        'team-thinking-title': 'Team thinking',
        'lead-thinking-done': 'done',
        'lead-thinking-progress': 'completed',
        'lead-thinking-synthesis': 'The Project Lead is preparing the synthesis...',
        'modification-refused': 'Modification denied.',
        'ollama-small-title': 'Lightweight local model (Ollama)',
        'ollama-small-msg': 'The model "{model}" is small. It may hallucinate, ignore instructions (reading/writing files) or misbehave. For reliable results, prefer a model of 14B or larger.',
        'file-modified': 'modified.',
        'err-conn': 'Error connecting to server.',
        'err-conn-lead': 'Connection error.',
        'recent-project-empty': 'No recent projects',
        'history-no-project': 'No project',
        'history-new-here': 'New chat here',
        'default-username': 'User',
        'ws-fork-conversation': 'New conversation from this one',
        'ws-fork-title-prefix': 'Follow-up — ',
        'ws-fork-system-message': 'New conversation branched from: {title}',
        'ws-fork-disabled-agents': 'Forking is only available for chat conversations, not agent sessions.',
        'ws-fork-disabled-none': 'Select a conversation to read before branching it.'
    }
};

function updateLanguage() {
    const lang = state.language || 'fr';
    document.documentElement.lang = lang;
    if (typeof applyControlLocale === 'function') applyControlLocale();
    if (typeof applyStaticLocale === 'function') applyStaticLocale();
    
    // Translate text elements
    $$('[data-i18n]').forEach(el => {
        const key = el.dataset.i18n;
        if (TRANSLATIONS[lang] && TRANSLATIONS[lang][key]) {
            el.textContent = TRANSLATIONS[lang][key];
        }
    });

    // Translate placeholders
    $$('[data-i18n-placeholder]').forEach(el => {
        const key = el.dataset.i18nPlaceholder;
        if (TRANSLATIONS[lang] && TRANSLATIONS[lang][key]) {
            el.placeholder = TRANSLATIONS[lang][key];
        }
    });

    // Translate titles
    $$('[data-i18n-title]').forEach(el => {
        const key = el.dataset.i18nTitle;
        if (TRANSLATIONS[lang] && TRANSLATIONS[lang][key]) {
            el.title = TRANSLATIONS[lang][key];
        }
    });

    // Translate agent roles dropdown options
    $$('.agent-role-select option').forEach(opt => {
        const key = 'role-' + opt.value;
        if (TRANSLATIONS[lang] && TRANSLATIONS[lang][key]) {
            opt.textContent = TRANSLATIONS[lang][key];
        }
    });

    // Update default project name if no project open
    if (!state.projectRoot) {
        const nameEl = $('#project-name');
        if (nameEl) nameEl.textContent = TRANSLATIONS[lang]['no-project'];
    }

    // Update default profile name if default Utilisateur/User pseudo
    const pseudoInput = $('#profile-pseudo');
    if (pseudoInput && (pseudoInput.value === 'Utilisateur' || pseudoInput.value === 'User')) {
        pseudoInput.value = TRANSLATIONS[lang]['default-username'];
        state.profile.pseudo = TRANSLATIONS[lang]['default-username'];
        updateProfileUI();
    }
}

function initAgentModelDropdowns() {
    $$('.agent-model-select').forEach(sel => {
        const agent = sel.dataset.agent;
        // Rebuilding the options must not drop the model a member was set to.
        const previous = sel.value;
        const subs = agent === 'local'
            ? (state.config.ollamaModels && state.config.ollamaModels.length ? state.config.ollamaModels : SUBMODELS.local)
            : agent === 'gguf'
                ? (state.config.ggufModels || [])
                : (SUBMODELS[agent] || []);
        sel.innerHTML = '';
        if (agent === 'gguf' && !subs.length) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = (TRANSLATIONS[state.language || 'fr'] && TRANSLATIONS[state.language || 'fr']['gguf-agent-empty']) || 'Aucun modèle GGUF installe';
            opt.disabled = true;
            opt.selected = true;
            sel.appendChild(opt);
            return;
        }
        subs.forEach(s => {
            const opt = document.createElement('option');
            opt.value = s;
            opt.textContent = agent === 'local'
                ? (/^hf\.co\//i.test(s) ? prettyModelLabel(s) : s)
                : agent === 'gguf'
                    ? s.replace(/\.gguf$/i, '')
                    : modelLabel(s);
            opt.title = s;
            sel.appendChild(opt);
        });
        if (previous && subs.includes(previous)) sel.value = previous;
    });
}

