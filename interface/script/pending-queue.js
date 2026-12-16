/* Drafts stay in memory: attachments may contain private files and are never
 * placed in localStorage. Each conversation owns its pending messages. */
(() => {
    'use strict';
    class PendingQueue {
        constructor(inputId) { this.inputId = inputId; this.items = []; this.owner = null; this.live = null; this.sent = new Map(); }
        // « Envoyer maintenant » : while a turn runs (`live` is its session),
        // a pending message can join it as an instruction (onSteer). One the
        // agent never read comes back to the queue when the turn ends.
        attach(sessionId) { if (this.live === sessionId) return; this.live = sessionId; this.render(); }
        applied(id) { const draft = this.sent.get(id); this.sent.delete(id); return draft; }
        detach() {
            this.live = null;
            if (this.sent.size) this.items.unshift(...this.sent.values());
            this.sent.clear(); this.render();
        }
        steer(index) {
            const draft = this.items[index];
            if (!draft || !this.live || !this.onSteer || !String(draft.message || '').trim()) return;
            this.items.splice(index, 1);
            const id = 'steer-' + Math.random().toString(36).slice(2, 12);
            this.sent.set(id, draft); this.render();
            Promise.resolve().then(() => this.onSteer(draft, id, this.live)).catch((error) => {
                if (!this.sent.delete(id)) return;
                this.items.unshift(draft); this.render();
                const en = typeof state !== 'undefined' && state.language === 'en';
                window.showToast?.(en ? 'Not sent' : 'Non envoyé', error.message || String(error), { icon: '!' });
            });
        }
        get length() { return this.items.length; }
        push(draft, owner) {
            if (this.items.length && this.owner !== owner) throw new Error('Finish or remove the queued messages before switching conversation.');
            this.owner = owner;
            this.items.push(draft); this.render();
        }
        take() { const draft = this.items.shift(); this.render(); return draft; }
        clear() { this.items.length = 0; this.render(); }
        move(index, offset) {
            const target = index + offset;
            if (target < 0 || target >= this.items.length) return;
            [this.items[index], this.items[target]] = [this.items[target], this.items[index]]; this.render();
        }
        render() {
            const input = document.getElementById(this.inputId);
            if (!input) return;
            const en = state.language === 'en';
            if (!this.drawer) {
                this.drawer = document.createElement('section');
                this.drawer.className = 'chat-pending-drawer draft-queue';
                input.before(this.drawer);
            }
            this.drawer.setAttribute('aria-label', en ? 'Pending messages' : 'Messages en attente');
            this.drawer.replaceChildren();
            this.drawer.classList.toggle('show', this.items.length > 0);
            input.closest('.chat-input-area')?.classList.toggle('has-pending-chat', this.items.length > 0);
            const title = document.createElement('strong');
            const pendingLabel = en ? (this.items.length === 1 ? "pending message" : "pending messages")
                : (this.items.length === 1 ? "message en attente" : "messages en attente");
            title.textContent = `${this.items.length} ${pendingLabel}`;
            this.drawer.append(title);
            const resume = document.createElement('button'); resume.type = 'button'; resume.textContent = en ? 'Send next' : 'Envoyer le prochain';
            resume.addEventListener('click', () => this.onSend?.()); this.drawer.append(resume);
            this.items.forEach((draft, index) => {
                const row = document.createElement('div'); row.className = 'draft-queue-row';
                const field = document.createElement('textarea'); field.value = draft.message;
                field.setAttribute('aria-label', (en ? 'Pending message ' : 'Message en attente ') + (index + 1));
                field.addEventListener('input', () => { draft.message = field.value; });
                row.append(field);
                if (this.live && this.onSteer) {
                    // Text only: an attachment waits for the next turn.
                    const now = document.createElement('button'); now.type = 'button'; now.className = 'draft-queue-now';
                    now.textContent = en ? 'Send now' : 'Envoyer maintenant';
                    now.disabled = !!draft.attachments?.length;
                    now.title = draft.attachments?.length ? (en ? 'Messages with attachments wait for the end of the task.' : 'Un message avec pièce jointe attend la fin de la tâche.')
                        : (en ? 'The agent reads it now, without restarting the task.' : 'L’agent la lit tout de suite, sans relancer la tâche.');
                    now.addEventListener('click', () => this.steer(index)); row.append(now);
                }
                for (const [label, action, disabled] of [
                    ['↑', () => this.move(index, -1), index === 0],
                    ['↓', () => this.move(index, 1), index === this.items.length - 1],
                    [en ? 'Remove' : 'Retirer', () => { this.items.splice(index, 1); this.render(); }, false],
                ]) {
                    const button = document.createElement('button'); button.type = 'button';
                    button.textContent = label; button.disabled = disabled;
                    const actionLabel = label === '↑' ? (en ? 'Move message up' : 'Avancer le message')
                        : label === '↓' ? (en ? 'Move message down' : 'Reculer le message')
                        : (en ? 'Remove message' : 'Retirer le message');
                    button.setAttribute('aria-label', actionLabel);
                    button.addEventListener('click', action); row.append(button);
                }
                if (draft.attachments?.length) {
                    const count = document.createElement('small');
                    const total = draft.attachments.length;
                    const label = en ? (total === 1 ? 'attachment' : 'attachments')
                        : (total === 1 ? 'pièce jointe' : 'pièces jointes');
                    count.textContent = `${total} ${label}`;
                    row.append(count);
                }
                this.drawer.append(row);
            });
        }
    }
    window.ZaalisPendingQueue = PendingQueue;
})();
