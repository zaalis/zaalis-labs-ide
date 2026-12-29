/* « Associer un Mac » with the Mac assistant: its address and QR code, what
 * macOS asks the first time, the Macs found, then the six digits to compare. */
(() => {
    'use strict';
    const { node, button, text } = window.ZaalisUI;
    const { api, attempt, way } = window.ZaalisMacBuild;
    const { pages, page, manual, done, field, onLeave } = window.ZaalisMacAssociation;
    // What macOS says to an app that is not signed by a paid Apple account.
    const OPENING = {
        15: [['Double-cliquez sur « Zaalis Assistant ». macOS refuse : cliquez sur « Terminé ».', 'Double-click “Zaalis Assistant”. macOS refuses: click “Done”.'], ['Ouvrez Réglages Système → Confidentialité et sécurité, puis descendez jusqu’à « Sécurité ».', 'Open System Settings → Privacy & Security, then scroll down to “Security”.'], ['Cliquez sur « Ouvrir quand même », puis confirmez avec votre mot de passe. Le bouton reste affiché environ une heure.', 'Click “Open Anyway”, then confirm with your password. The button stays for about an hour.']],
        13: [['Faites un clic droit (ou Control + clic) sur « Zaalis Assistant », puis « Ouvrir ».', 'Right-click (or Control-click) “Zaalis Assistant”, then “Open”.'], ['Dans la fenêtre, cliquez encore sur « Ouvrir ».', 'In the window, click “Open” again.']],
        11: [['Faites un clic droit (ou Control + clic) sur « Zaalis Assistant », puis « Ouvrir ».', 'Right-click (or Control-click) “Zaalis Assistant”, then “Open”.'], ['Cliquez encore sur « Ouvrir ». Sinon : Préférences Système → Sécurité et confidentialité → Général → « Ouvrir quand même ».', 'Click “Open” again. Otherwise: System Preferences → Security & Privacy → General → “Open Anyway”.']]
    };
    let turn = 0;
    const leave = () => { turn++; api('/assistant', 'DELETE').catch(() => { /* it closes by itself after ten minutes */ }); };
    const byHand = () => button(text('Continuer sans l’assistant', 'Continue without the assistant'), manual, 'ui-button mac-link');
    const part = (number, title, ...content) => { const box = node('section', 'mac-part'), heading = node('h3', '', `${number}. ${title}`); box.append(heading, ...content); return box; };

    pages.assistant = async () => {
        const mine = ++turn;
        const start = await api('/assistant').catch(() => ({}));
        if (mine !== turn) return;
        if (!start.assistant) { manual(); return; }
        const address = node('div', 'mac-share'), steps = node('ol', 'mac-steps'), version = node('select', 'mac-select'), found = node('div', 'mac-found');
        for (const [value, label] of [['15', text('macOS 15 (Sequoia) ou plus récent', 'macOS 15 (Sequoia) or later')], ['13', 'macOS 13 (Ventura) – 14 (Sonoma)'], ['11', 'macOS 11 (Big Sur) – 12 (Monterey)']]) { const option = node('option', '', label); option.value = value; version.append(option); }
        const explain = () => steps.replaceChildren(...OPENING[version.value].map(step => node('li', '', text(...step))));
        version.addEventListener('change', explain); explain();
        onLeave(leave);
        page(text('Associer un Mac', 'Add a Mac'),
            part(1, text('Sur le Mac, ouvrez cette adresse dans Safari', 'On the Mac, open this address in Safari'), address),
            part(2, text('Ouvrez l’assistant', 'Open the assistant'), field(text('Version de macOS', 'macOS version'), version, text('Menu Pomme → À propos de ce Mac.', 'Apple menu → About This Mac.')), steps),
            part(3, text('Choisissez votre Mac', 'Pick your Mac'), found), byHand());
        const share = async () => {
            address.replaceChildren(node('p', 'form-hint', text('Préparation du lien…', 'Preparing the link…')));
            try { drawShare((await api('/assistant', 'POST')).share); } catch (error) { address.replaceChildren(node('p', 'mac-problem', `${error.message} ${error.fix || ''}`)); }
        };
        let drawn = '';
        function drawShare(info) {
            const key = JSON.stringify([info?.urls, info?.sent, info?.closed]); if (key === drawn || !info) return; drawn = key;
            if (info.sent || info.closed) {
                address.replaceChildren(node('p', '', info.sent ? text('Assistant téléchargé. Il est dans le dossier Téléchargements du Mac.', 'Assistant downloaded. It is in the Mac’s Downloads folder.') : text('Ce lien a expiré.', 'This link has expired.')), button(text('Créer un nouveau lien', 'Make a new link'), share));
                return;
            }
            const box = node('div'), code = node('img', 'mac-qr'); code.alt = text('Code QR de cette adresse', 'QR code of this address'); code.src = info.qr; code.hidden = !info.qr;
            for (const url of info.urls) { const line = node('div', 'mac-url'); line.append(node('code', '', url), button(text('Copier', 'Copy'), () => attempt(() => navigator.clipboard.writeText(url)))); box.append(line); }
            box.append(node('p', 'form-hint', text('Le lien sert une seule fois et s’arrête au bout de 10 minutes. Si Windows demande l’accès au réseau, acceptez pour « Réseaux privés ».', 'The link works once and stops after 10 minutes. If Windows asks for network access, accept for “Private networks”.')));
            if (info.urls.length > 1) box.append(node('p', 'form-hint', text('Ce PC a plusieurs réseaux : si une adresse ne s’ouvre pas, essayez l’autre.', 'This PC has several networks: if one address does not open, try the other.')));
            address.replaceChildren(box, code);
        }
        share();
        const macs = new Map();
        while (mine === turn) {
            const [scan, view] = await Promise.all([api('/scan').catch(() => ({ machines: [] })), api('/assistant').catch(() => ({}))]);
            if (mine !== turn) return;
            drawShare(view.share);
            for (const item of scan.machines) if (item.assistantPort && item.addresses.length) macs.set(item.host, item);
            const key = [...macs.keys()].join(); if (!found.childElementCount || found.dataset.key !== key) {
                found.dataset.key = key;
                found.replaceChildren(...(macs.size ? [...macs.values()].map(item => button([item.name, way(item.link, item.speed) || item.host].join(' — '), () => pair(item), 'ui-button mac-found-item')) : [node('p', 'form-hint', text('Votre Mac apparaîtra ici dès que l’assistant sera ouvert.', 'Your Mac appears here once the assistant is open.'))]));
            }
            await new Promise(resolve => setTimeout(resolve, 1500));
        }
    };

    async function pair(item) {
        const mine = ++turn, say = node('p'), code = node('p', 'mac-code'), yes = button(text('C’est le même code', 'It is the same code'), confirm, 'ui-button mac-primary'), no = button(text('Le code est différent', 'The code is different'), () => { leave(); page(item.name, node('p', '', text('Rien n’a été associé. Refusez aussi la demande sur le Mac. Un autre appareil gêne peut-être l’échange : réessayez sur un réseau de confiance.', 'Nothing was added. Refuse the request on the Mac too. Another device may be interfering: try again on a trusted network.')), again()); }), line = node('div', 'ui-approval-actions');
        const again = () => button(text('Recommencer', 'Start again'), pages.assistant, 'ui-button mac-primary');
        say.setAttribute('role', 'status'); line.append(no, yes);
        page(item.name, say, code, line);
        let value = '';
        function confirm() { yes.disabled = no.disabled = true; attempt(() => api('/assistant/confirm', 'POST', { code: value })); }
        try { await api('/assistant/pair', 'POST', { address: item.addresses[0], port: item.assistantPort }); } catch (error) { say.textContent = `${error.message} ${error.fix || ''}`; line.replaceChildren(again()); return; }
        while (mine === turn) {
            const { pair: now } = await api('/assistant').catch(() => ({})); if (mine !== turn) return;
            if (now) {
                line.hidden = now.state !== 'code' && now.state !== 'allowed' || now.confirmed; code.hidden = !now.code || !['code', 'allowed'].includes(now.state);
                if (now.code && now.code !== value) { value = now.code; code.textContent = `${value.slice(0, 3)} ${value.slice(3)}`; yes.focus(); }
                const message = {
                    connecting: text('Connexion à l’assistant…', 'Connecting to the assistant…'),
                    login: text('Sur le Mac, activez « Session à distance » : l’assistant vous montre où. La suite est automatique.', 'On the Mac, turn on “Remote Login”: the assistant shows you where. The rest is automatic.'),
                    code: now.confirmed ? text('Cliquez maintenant sur « Autoriser » sur le Mac.', 'Now click “Allow” on the Mac.') : text('Le Mac affiche-t-il exactement ce code ?', 'Does the Mac show exactly this code?'),
                    allowed: text('Le Mac a accepté. Affichait-il exactement ce code ?', 'The Mac accepted. Did it show exactly this code?'),
                    associating: text('Vérification du Mac et de ses outils…', 'Checking the Mac and its tools…'),
                    refused: text('Demande refusée sur le Mac.', 'Request refused on the Mac.'), failed: now.error ? `${now.error.message} ${now.error.fix}` : ''
                }[now.state];
                if (say.textContent !== message) say.textContent = message;
                if (now.state === 'done') { turn++; done(now.mac); return; }
                if (now.state === 'refused' || now.state === 'failed') { line.hidden = false; line.replaceChildren(again()); return; }
            }
            await new Promise(resolve => setTimeout(resolve, 500));
        }
    }
})();
