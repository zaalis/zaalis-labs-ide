// ==========================================================
//  INTEGRATED TERMINAL
// ==========================================================
// A real shell (PTY) docked at the bottom of the IDE. The session lives on the
// server and survives panel closes, so output is never lost mid-command.
let terminalSessionId = null;
let terminalStream = null;
let terminalSessionOrigin = null;

function cleanTerminalOutput(value) {
    // A preformatted DOM node does not interpret terminal control codes; strip
    // SGR, bracketed-paste and title sequences so prompts stay readable.
    return String(value || '')
        .replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, '')
        .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/\r(?!\n)/g, '');
}

function appendTerminalOutput(value) {
    const output = $('#terminal-output');
    if (!output) return;
    output.textContent = (output.textContent + cleanTerminalOutput(value)).slice(-512 * 1024);
    output.scrollTop = output.scrollHeight;
}

async function attachIntegratedTerminal(id) {
    if (!id) return;
    terminalSessionId = id;
    const panel = $('#integrated-terminal');
    panel.classList.remove('hidden');
    if (terminalStream) terminalStream.close();
    const snap = await fetch(`/api/terminal/sessions/${encodeURIComponent(id)}`).then(r => r.json());
    terminalSessionOrigin = snap.origin || 'agent';
    $('#terminal-cwd').textContent = snap.cwd || '';
    $('#terminal-output').textContent = cleanTerminalOutput(snap.output);
    terminalStream = new EventSource(`/api/terminal/sessions/${encodeURIComponent(id)}/stream`);
    terminalStream.addEventListener('snapshot', (e) => {
        try { const data = JSON.parse(e.data); $('#terminal-cwd').textContent = data.cwd || ''; $('#terminal-output').textContent = cleanTerminalOutput(data.output); } catch { /* not valid JSON: the fallback applies */ }
    });
    terminalStream.addEventListener('data', (e) => { try { appendTerminalOutput(JSON.parse(e.data)); } catch { appendTerminalOutput(e.data); } });
    terminalStream.addEventListener('exit', () => appendTerminalOutput(uiText('\n[terminal fermé]\n')));
    $('#terminal-input').focus();
}

async function openIntegratedTerminal() {
    const created = await fetch('/api/terminal/sessions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: state.projectRoot })
    }).then(r => r.json());
    if (!created || created.error) throw new Error((created && created.error) || 'Terminal indisponible');
    await attachIntegratedTerminal(created.id);
}

const openTerminalBtn = $('#open-integrated-terminal');
if (openTerminalBtn) openTerminalBtn.addEventListener('click', () => {
    // Already open: the button just puts the cursor back in it.
    if (terminalSessionId) { $('#integrated-terminal').classList.remove('hidden'); $('#terminal-input').focus(); return; }
    openIntegratedTerminal().catch((err) => toast(err.message || 'Terminal indisponible'));
});

const terminalInput = $('#terminal-input');
if (terminalInput) terminalInput.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    e.preventDefault();
    if (!terminalSessionId) {
        try { await openIntegratedTerminal(); } catch (err) { toast(err.message || 'Terminal indisponible'); return; }
    }
    const value = terminalInput.value;
    terminalInput.value = '';
    await fetch(`/api/terminal/sessions/${encodeURIComponent(terminalSessionId)}/input`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: value + '\r' })
    });
});

const terminalCloseBtn = $('#terminal-close-btn');
if (terminalCloseBtn) terminalCloseBtn.addEventListener('click', async () => {
    if (terminalStream) { terminalStream.close(); terminalStream = null; }
    if (terminalSessionId) { try { await fetch(`/api/terminal/sessions/${encodeURIComponent(terminalSessionId)}`, { method: 'DELETE' }); } catch { /* already gone: nothing left to undo */ } }
    terminalSessionId = null; terminalSessionOrigin = null;
    $('#integrated-terminal').classList.add('hidden');
});

// Switching the shell in Settings restarts a terminal the user opened himself
// (an agent-owned session keeps running so its command is not interrupted).
document.addEventListener('terminal-profile-changed', async () => {
    if (terminalSessionOrigin !== 'user' || !terminalSessionId) return;
    const oldId = terminalSessionId;
    if (terminalStream) { terminalStream.close(); terminalStream = null; }
    terminalSessionId = null; terminalSessionOrigin = null;
    try { await fetch(`/api/terminal/sessions/${encodeURIComponent(oldId)}`, { method: 'DELETE' }); } catch { /* already gone: nothing left to undo */ }
    try { await openIntegratedTerminal(); } catch (err) { toast(err.message || 'Terminal indisponible'); }
});
