// Live picture of what the agent is working on (Blender, Maya, Houdini or the
// integrated browser), pinned under the conversation while it works. The
// pictures come from the Windows shell (native/live); elsewhere none arrive and
// nothing is shown.
(() => {
    'use strict';
    const APPS = new Set(['blender', 'maya', 'houdini']);
    let nextId = 0;

    // What a tool call puts on screen, or '' when there is nothing to watch.
    function targetOf(tool, input = {}) {
        const name = String(tool || '').toLowerCase();
        // A web search runs in the background: no page to look at.
        if (name === 'browser') return ['search', 'open_external'].includes(String(input?.action || '').toLowerCase()) ? '' : 'browser';
        const server = name === 'mcp' ? String(input?.server || input?.server_name || '').toLowerCase()
            : name.startsWith('mcp__') ? name.split('__')[1] : '';
        return APPS.has(server) ? server : '';
    }

    const chevron = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';

    function create(container) {
        const shell = window.chrome?.webview;
        let panel = null, image = null, target = '', id = 0, folded = false, listening = false;
        const post = action => shell.postMessage({ type: 'liveView', action, target, id });
        const label = () => {
            const button = panel.querySelector('button');
            const en = typeof state !== 'undefined' && state.language === 'en';
            const text = folded ? (en ? 'Show the view' : 'Afficher la vue') : (en ? 'Hide the view' : 'Masquer la vue');
            button.title = text;
            button.setAttribute('aria-label', text);
            button.setAttribute('aria-expanded', String(!folded));
        };
        function build() {
            panel = document.createElement('section');
            panel.className = 'tl-live';
            panel.innerHTML = `<button type="button">${chevron}</button><img alt="">`;
            image = panel.querySelector('img');
            panel.querySelector('button').addEventListener('click', () => {
                folded = !folded;
                panel.classList.toggle('folded', folded);
                label();
                // Folded away, nothing is filmed.
                post(folded ? 'stop' : 'start');
            });
            label();
        }
        function onFrame(event) {
            const frame = event.data;
            if (!frame || frame.type !== 'liveFrame' || frame.id !== id || folded) return;
            if (!panel) build();
            image.src = 'data:image/jpeg;base64,' + frame.data;
            if (!panel.isConnected) {
                // Below the work plan when there is one: always the lowest block.
                let after = container.closest('.scroll-pin-wrap') || container;
                while (after.nextElementSibling?.classList.contains('tl-plan')) after = after.nextElementSibling;
                after.after(panel);
            }
        }
        return {
            see(tool, input) {
                const next = targetOf(tool, input);
                if (!shell || !next || next === target) return;
                if (!listening) { shell.addEventListener('message', onFrame); listening = true; }
                target = next;
                id = ++nextId;
                if (!folded) post('start');
            },
            end() {
                if (!target) return;
                post('stop');
                shell.removeEventListener('message', onFrame);
                listening = false;
                target = '';
                panel?.remove();
            },
        };
    }
    window.ZaalisLiveView = { create, targetOf };
})();
