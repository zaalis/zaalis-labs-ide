// @ts-check
'use strict';

// Everything that can go wrong between this PC and the Mac, in plain words,
// each with what to do about it. `code` is the contract with the interface.

/** @type {Record<string, [string, string]>} */
const MESSAGES = {
  ssh_missing: ['Le programme ssh est introuvable sur ce PC.', 'Windows : Paramètres → Système → Fonctionnalités facultatives → ajoutez « Client OpenSSH ».'],
  unreachable: ['Le Mac ne répond pas.', 'Vérifiez qu’il est allumé et sorti de veille, puis branchez le câble USB-C / Thunderbolt ou mettez-le sur le même réseau que ce PC.'],
  name_unknown: ['Le Mac est introuvable sur ce réseau.', 'Branchez le câble USB-C / Thunderbolt ou Ethernet, ou mettez le Mac et ce PC sur le même Wi-Fi.'],
  login_disabled: ['Le Mac est là, mais « Session à distance » est désactivée.', 'Sur le Mac : Réglages Système → Général → Partage → activez « Session à distance ».'],
  key_refused: ['Le Mac refuse la clé de ce PC.', 'Associez à nouveau le Mac. Vérifiez aussi que votre compte est autorisé dans « Session à distance ».'],
  password_refused: ['Le Mac a refusé ce mot de passe.', 'Vérifiez le nom du compte et le mot de passe de session du Mac.'],
  password_unavailable: ['La saisie du mot de passe est impossible sur ce PC.', 'Utilisez l’assistant Mac pour associer le Mac.'],
  fingerprint_changed: ['L’empreinte du Mac a changé : connexion bloquée.', 'Si vous avez réinstallé macOS, dissociez ce Mac puis associez-le à nouveau. Sinon, un autre appareil se fait peut-être passer pour lui.'],
  connection_lost: ['La liaison avec le Mac a été coupée.', 'Zaalis reprend dès que le Mac répond à nouveau.'],
  not_a_mac: ['Cet appareil n’est pas un Mac.', 'Choisissez un ordinateur sous macOS.'],
  disk_full: ['Le disque du Mac est plein.', 'Libérez de la place sur le Mac, puis relancez.'],
  local_disk_full: ['Le disque de ce PC est plein.', 'Libérez de la place sur ce PC, puis relancez.'],
  xcode_missing: ['Xcode n’est pas installé sur le Mac.', 'Installez Xcode depuis l’App Store du Mac et ouvrez-le une fois.'],
  xcode_license: ['La licence de Xcode n’est pas acceptée.', 'Ouvrez Xcode une fois sur le Mac et acceptez la licence.'],
  tools_missing: ['Les outils en ligne de commande d’Apple manquent sur le Mac.', 'Ouvrez Xcode une fois sur le Mac : il propose de les installer.'],
  node_missing: ['Node.js n’est pas installé sur le Mac.', 'Installez-le depuis nodejs.org (bouton « LTS »), puis relancez.'],
  rust_missing: ['Rust n’est pas installé sur le Mac.', 'Installez-le depuis rustup.rs, puis relancez.'],
  rust_target_missing: ['Une cible Rust manque sur le Mac.', 'Choisissez l’autre architecture, ou ajoutez la cible avec rustup.'],
  flutter_missing: ['Flutter n’est pas installé sur le Mac.', 'Installez-le depuis docs.flutter.dev, puis relancez.'],
  pods_missing: ['CocoaPods n’est pas installé sur le Mac.', 'Installez CocoaPods (cocoapods.org), puis relancez.'],
  ios_sdk_missing: ['Le module iOS de Xcode n’est pas installé sur le Mac.', 'Dans Xcode : Réglages → Composants (ou Platforms) → installez iOS.'],
  keychain_locked: ['Le trousseau du Mac est verrouillé pour les sessions à distance : la signature est impossible.', 'Sur le Mac, ouvrez « Trousseaux d’accès » et autorisez codesign à utiliser votre clé, ou choisissez la version non signée.'],
  no_identity: ['Aucun certificat de signature sur le Mac.', 'Dans Xcode : Réglages → Comptes, ajoutez votre compte Apple. Ou choisissez la version non signée.'],
  no_team: ['Xcode ne sait pas avec quelle équipe signer ce projet.', 'Ouvrez le projet dans Xcode sur le Mac et choisissez une équipe dans « Signing & Capabilities ».'],
  timeout: ['La compilation a dépassé la durée maximale : elle a été arrêtée.', 'Augmentez la durée maximale dans Paramètres → Mac de compilation si le projet est long à compiler.'],
  build_failed: ['La compilation a échoué.', 'Lisez la ligne d’erreur, ou choisissez « Corriger avec l’IA ».'],
  build_lost: ['La compilation s’est arrêtée sans résultat (Mac redémarré ou éteint ?).', 'Relancez la compilation.'],
  no_artifact: ['La compilation a réussi mais n’a produit aucun fichier à récupérer.', 'Indiquez où ils se trouvent avec « artifacts » dans zaalis.build.json.'],
  bad_download: ['Un fichier récupéré est abîmé.', 'Relancez la récupération.'],
  no_project: ['Aucun projet ouvert.', 'Ouvrez d’abord un dossier de projet.'],
  no_recipe: ['Zaalis ne sait pas compiler ce projet pour Mac.', 'Indiquez la commande à lancer, ou ajoutez un fichier zaalis.build.json.'],
  no_mac: ['Aucun Mac associé.', 'Paramètres → Mac de compilation → Associer un Mac.'],
  git_missing: ['Git est introuvable sur ce PC.', 'Installez Git depuis git-scm.com.'],
  bad_config: ['Le fichier zaalis.build.json est invalide.', 'Corrigez-le ou supprimez-le.'],
  project_changed: ['La commande ou un script de compilation a changé depuis votre accord.', 'Vérifiez la commande et donnez à nouveau votre accord.'],
  denied: ['Compilation refusée.', 'Cliquez sur « Compiler » pour recevoir à nouveau la question.'],
  assistant_missing: ['L’assistant Mac n’est pas fourni avec cette version de Zaalis.', 'Associez le Mac avec « Session à distance » et votre mot de passe.'],
  assistant_no_network: ['Ce PC n’est relié à aucun réseau local.', 'Connectez-le au même réseau que le Mac, puis réessayez.'],
  assistant_away: ['L’assistant Mac ne répond pas.', 'Vérifiez que Zaalis Assistant est ouvert sur le Mac, puis réessayez.'],
  assistant_busy: ['L’assistant Mac est occupé, ou vient de refuser une demande.', 'Attendez une demi-minute, puis réessayez.'],
  assistant_closed: ['L’assistant Mac a été fermé, ou la demande a expiré.', 'Ouvrez Zaalis Assistant sur le Mac, puis réessayez.'],
  assistant_failed: ['L’échange avec l’assistant Mac n’est pas valable : rien n’a été associé.', 'Réessayez. Si cela se répète, un autre appareil gêne peut-être l’échange sur ce réseau.'],
  assistant_version: ['L’assistant Mac et ce Zaalis ne sont pas de la même version.', 'Reprenez l’assistant proposé par Zaalis.'],
  assistant_write: ['L’assistant n’a pas pu enregistrer la clé de ce PC sur le Mac.', 'Vérifiez que vous pouvez modifier le dossier .ssh de votre compte.'],
  mac_busy: ['Le Mac compile déjà pour un autre PC.', 'La compilation partira dès qu’il sera libre.'],
};

class MacError extends Error {
  /** @param {string} code @param {{ detail?: string, status?: number, message?: string }} [options] */
  constructor(code, { detail = '', status = 400, message = '' } = {}) {
    const known = MESSAGES[code] || ['La liaison avec le Mac a échoué.', 'Réessayez.'];
    super(message || known[0]);
    this.name = 'MacError';
    this.code = code;
    this.fix = known[1];
    this.detail = detail;
    this.status = status;
  }
}

const describe = (error) => ({
  code: String(error?.code || 'failed'),
  message: error?.message || String(error),
  fix: error?.fix || '',
  ...(error?.detail ? { detail: error.detail } : {}),
});

// What ssh itself printed when it could not open a session (exit code 255).
function fromSsh(stderr) {
  const text = String(stderr || '');
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|host key for .* has changed/i.test(text)) return 'fingerprint_changed';
  if (/Could not resolve hostname|Name or service not known|No such host/i.test(text)) return 'name_unknown';
  if (/Permission denied|Too many authentication failures|No more authentication methods/i.test(text)) return 'key_refused';
  if (/Connection refused/i.test(text)) return 'login_disabled';
  if (/No route to host|Network is unreachable|timed out|Host is down|Connection timed out/i.test(text)) return 'unreachable';
  return 'connection_lost';
}

module.exports = { MacError, MESSAGES, describe, fromSsh };
