'use strict';

// /build-mac and /mac in the terminal: the same Mac, agreements and builds as
// in the IDE, through the same routes. Associating a Mac stays in the IDE.

const SPECS = [
  { name: 'build-mac', category: 'project', desc: 'compiler le projet sur votre Mac', usage: '[cible|stop]', args: true },
  { name: 'mac', category: 'project', desc: 'Mac de compilation : état, cibles, journal', usage: '[journal]', args: true },
];
const STATES = {
  approval: 'autorisation attendue', queued: 'en attente', preparing: 'préparation', sending: 'envoi', starting: 'démarrage', waiting: 'le Mac est occupé', building: 'compilation', fetching: 'récupération',
  done: 'réussi', failed: 'échec', stopped: 'arrêté', denied: 'refusé', ready: 'connecté', absent: 'absent', blocked: 'bloqué', unknown: 'recherche…',
};
const OVER = ['done', 'failed', 'stopped', 'denied'];

function createMacCommands({ get, post, projectRoot, question, out, color, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const { bold, dim, green, brand, yellow } = color;
  const view = () => get('/api/mac-build?root=' + encodeURIComponent(projectRoot()));
  const chosen = (state) => {
    const mac = state.macs.find((item) => item.selected);
    if (!mac) throw new Error('Aucun Mac associé. Ouvrez Zaalis IDE : Paramètres → Mac de compilation → Associer un Mac.');
    return mac;
  };

  async function status(arg) {
    const state = await view(), mac = chosen(state), run = state.runs[0];
    if (/^(journal|log)/i.test(arg)) {
      if (!run) throw new Error('Aucune compilation pour l’instant.');
      out((await get(`/api/mac-build/builds/${run.id}/log`)).text || dim('Journal vide.')); return;
    }
    out('\n' + bold([mac.name, mac.chip, { cable: 'Câble', ethernet: 'Ethernet', wifi: 'Wi-Fi' }[mac.via]].filter(Boolean).join(' · ')) + '  ' + (mac.presence.status === 'ready' ? green : mac.presence.status === 'blocked' ? brand : dim)(STATES[mac.presence.status]));
    if (mac.presence.message) out(`  ${mac.presence.message} ${mac.presence.fix || ''}`);
    out(dim(`  macOS ${mac.macos || '?'} · Xcode ${mac.xcode || 'absent'} · Node ${mac.node || 'absent'} · Rust ${mac.rust || 'absent'}`));
    for (const choice of state.project?.choices || []) out(`  ${choice.id === state.project.choice ? green('›') : ' '} ${choice.id.padEnd(22)} ${choice.label}${choice.available ? '' : dim(` — impossible : ${choice.reason} ${choice.fix}`)}`);
    if (state.project?.problem) out('  ' + yellow(state.project.problem.message));
    if (run) out(`  Dernière compilation : ${run.name} — ${STATES[run.state] || run.state}${run.output ? dim('  ' + run.output) : ''}`);
    out(dim('\n/build-mac [cible] compile · /build-mac stop arrête · /mac journal affiche le journal\n'));
  }

  async function agree(run) {
    const asked = (await view()).questions.find((item) => item.run === run.id);
    if (!asked) return;
    out('\n' + yellow('? ') + bold(asked.changes ? 'La commande ou un script a changé. Compiler quand même ?' : 'Compiler sur votre Mac ?'));
    out(`  ${asked.project} → ${asked.mac} · ${asked.label}\n`);
    for (const line of asked.command.split('\n')) out('    ' + line);
    if (asked.changes?.length) out('\n  Changé depuis votre accord : ' + asked.changes.join(', '));
    if (asked.scripts.length) out(dim('\n  Scripts du projet lancés par cette commande : ' + asked.scripts.join(', ')));
    const reply = String(await question('\n[u] une fois   [t] toujours pour ce projet   [N] non : ')).trim().toLowerCase();
    await post('/api/mac-build/questions/' + asked.id, { answer: /^(t|a)/.test(reply) ? 'always' : /^(u|o|y)/.test(reply) ? 'once' : 'no', digest: asked.digest });
  }

  // Shows the log as it comes, until the build ends.
  async function follow(id) {
    let shown = '', stage = '';
    for (;;) {
      const run = (await view()).runs.find((item) => item.id === id);
      if (!run) throw new Error('Cette compilation n’existe plus.');
      if (run.state !== stage) { stage = run.state; if (!OVER.includes(stage)) out(dim(`… ${STATES[stage] || stage}`)); if (stage === 'approval') { await agree(run); continue; } }
      const log = (await get(`/api/mac-build/builds/${id}/log`)).text || '';
      // Whole lines only, so a line is never printed in two halves.
      const end = OVER.includes(run.state) ? log.length : log.lastIndexOf('\n') + 1;
      const fresh = log.startsWith(shown) ? log.slice(shown.length, end) : log.slice(0, end);
      if (fresh) { out(fresh.replace(/\n$/, '')); shown = log.slice(0, end); }
      if (OVER.includes(run.state)) return result(run);
      await pause(1000);
    }
  }
  function result(run) {
    if (run.state === 'done') { out(green('✓ ') + run.files.map((file) => file.name).join(', ')); out(dim('  ' + run.output)); return; }
    if (run.state === 'failed') throw new Error([run.message, run.error, run.fix].filter(Boolean).join('\n  '));
    out(yellow(`Compilation : ${STATES[run.state]}.`));
  }

  async function build(arg, wait) {
    const state = await view(); chosen(state);
    if (/^(stop|arr[eê]t)/i.test(arg)) {
      const running = state.runs.filter((item) => !OVER.includes(item.state)).pop();
      if (!running) { out(dim('Aucune compilation en cours.')); return; }
      await post(`/api/mac-build/builds/${running.id}/stop`, {}); out(green('✓ ') + 'Arrêt demandé.'); return;
    }
    if (arg && !(state.project?.choices || []).some((item) => item.id === arg)) throw new Error(`Cible inconnue : ${arg}. /mac affiche les cibles possibles.`);
    const run = await post('/api/mac-build/builds', { root: projectRoot(), choice: arg });
    if (wait) return follow(run.id);
    // The request appears once the project has been read on this PC.
    for (let turn = 0; turn < 40; turn++) {
      const now = (await view()).runs.find((item) => item.id === run.id);
      if (now?.state === 'approval') { await agree(now); break; }
      if (!now || !['queued', 'preparing'].includes(now.state)) break;
      await pause(250);
    }
    out(dim('La compilation continue sur le Mac. /mac montre où elle en est, /mac journal affiche le journal.'));
  }

  return { run: (name, arg, { follow: wait } = {}) => (name === 'mac' ? status(String(arg || '').trim()) : build(String(arg || '').trim(), !!wait)) };
}

module.exports = { createMacCommands, SPECS };
