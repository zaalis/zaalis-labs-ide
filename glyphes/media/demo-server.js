#!/usr/bin/env node
'use strict';
// Démo locale du VRAI serveur et de la VRAIE app Glyphes, pour filmer la publicité.
// Comme glyphes/server/dev/dev.js : modèle scripté et Google simulé (aucun compte
// réel n'est touché), mais avec des conversations de démonstration réalistes.
//   node glyphes/media/demo-server.js   -> http://localhost:8788/dev-login
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const DATA = path.join(os.tmpdir(), 'glyphes-pub-demo');
fs.rmSync(DATA, { recursive: true, force: true });
process.env.GLYPHES_DATA = DATA;
process.env.PORT = process.env.PORT || '8788';
process.env.PUBLIC_URL = `http://localhost:${process.env.PORT}`;
const MODEL_PORT = 8798;
const LATENCY = Number(process.env.DEMO_LATENCY || 1300);

// ------------------------------------------------------------------ modèle scripté
const tc = (name, args) => ({ tool_calls: [{ id: 'c' + Math.random().toString(36).slice(2, 10), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
function nextThursday(h, m) {
    const d = new Date(); d.setHours(h, m, 0, 0);
    d.setDate(d.getDate() + ((4 - d.getDay() + 7) % 7 || 7));
    return d;
}
const iso = d => { const z = -d.getTimezoneOffset(), s = z >= 0 ? '+' : '-', p = n => String(Math.abs(n)).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':00' + s + p(Math.floor(Math.abs(z) / 60)) + ':' + p(Math.abs(z) % 60); };
function reply(messages) {
    const last = [...messages].reverse().find(m => m.role === 'user' || m.role === 'tool');
    const text = typeof last.content === 'string' ? last.content : JSON.stringify(last.content);
    if (last.role === 'tool') {
        if (/awaiting_confirmation/.test(text)) return { content: '' };
        if (/"demo":"inbox"/.test(text)) return { content: 'Vous avez **12 mails non lus**. L’essentiel :\n\n- **Claire Martin** vous propose un point jeudi pour valider le devis.\n- **Votre banque** : le relevé de novembre est disponible.\n- **SNCF** : votre billet Paris → Lyon de samedi est confirmé.\n\nLe reste, ce sont 9 newsletters. Je réponds à Claire ?' };
        if (/"shown":true/.test(text)) return { content: 'Voici votre trajet : **24 min** en métro, ligne 1 direct. Partez vers 9 h 05 pour être à l’heure.' };
        if (/"scheduled":true/.test(text)) return { content: 'C’est programmé ✅ Chaque lundi à 8 h, je fais la veille et vous envoie le résumé, même si votre ordinateur est éteint.' };
        return { content: 'C’est fait.' };
    }
    if (/Note système/.test(text)) {
        if (/refus/i.test(text)) return { content: 'Très bien, je n’envoie rien.' };
        const lastTool = [...messages].reverse().find(m => m.role === 'assistant' && m.tool_calls && m.tool_calls.length);
        const toolName = lastTool ? lastTool.tool_calls[0].function.name : '';
        if (/e-mail/.test(text) || toolName === 'gmail_send') return { content: 'C’est envoyé ✅ Souhaitez-vous que j’ajoute le rendez-vous à votre agenda ?' };
        if (/événement/.test(text) || toolName === 'calendar_create') return { content: 'C’est dans votre agenda ✅ Je vous le rappelle 15 min avant.' };
        return { content: 'Parfait, c’est fait ✅' };
    }
    if (/agenda/i.test(text)) return tc('calendar_create', { title: 'Point devis avec Claire', start: iso(nextThursday(14, 0)), end: iso(nextThursday(14, 30)), location: 'Visio', reminderMinutes: 15 });
    if (/répond/i.test(text)) return tc('gmail_send', { to: 'claire.martin@atelier-nord.fr', subject: 'Re: Point sur le devis', body: 'Bonjour Claire,\n\nJeudi 14 h me convient parfaitement. Je vous envoie l’invitation.\n\nBien cordialement,\nAlex' });
    if (/mails?/i.test(text)) return tc('gmail_search', { query: 'is:unread', max: 20 });
    if (/aller|trajet|chemin/i.test(text)) return tc('maps_route', { origin: 'Place de la Bastille, Paris', destination: 'La Défense, Puteaux', mode: 'transit' });
    if (/lundi|veille/i.test(text)) return tc('schedule_task', { at: iso((() => { const d = new Date(); d.setHours(8, 0, 0, 0); d.setDate(d.getDate() + ((1 - d.getDay() + 7) % 7 || 7)); return d; })()), instruction: 'Veille sur nos concurrents : nouveautés, prix, recrutements. Envoyer un résumé.', repeat: 'weekly' });
    return { content: 'Je peux trier vos mails, organiser votre agenda, créer des tâches et des notes, chercher sur le web ou préparer un trajet. **Que souhaitez-vous faire ?**' };
}
// DEMO_HOLD=1 : les réponses attendent que l'enregistreur les libère (GET /release),
// pour que le temps de réflexion soit identique d'un enregistrement à l'autre.
const HOLD = process.env.DEMO_HOLD === '1';
const held = [];
http.createServer((req, res) => {
    if (req.url === '/pending') { res.end(String(held.length)); return; }
    if (req.url === '/release') { const go = held.shift(); if (go) go(); res.end(String(held.length)); return; }
    let body = ''; req.on('data', c => body += c);
    req.on('end', () => {
        const answer = () => {
            const r = reply(JSON.parse(body).messages);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: r.content || '', tool_calls: r.tool_calls } }], usage: { prompt_tokens: 900, completion_tokens: 60 } }));
        };
        if (HOLD) held.push(answer); else setTimeout(answer, LATENCY);
    });
}).listen(MODEL_PORT, '127.0.0.1');
const realFetch = global.fetch;
global.fetch = (url, opts) => realFetch(String(url).replace('https://fake.model', `http://127.0.0.1:${MODEL_PORT}`), opts);

// ------------------------------------------------------------------ Google simulé
const google = require('../server/google');
const ok = (extra = {}) => async () => ({ ok: true, id: 'demo' + Date.now(), ...extra });
Object.assign(google, {
    gmailSearch: async () => ({ demo: 'inbox', messages: [{ from: 'Claire Martin', subject: 'Point sur le devis' }, { from: 'Banque', subject: 'Relevé de novembre' }, { from: 'SNCF', subject: 'Billet confirmé' }] }),
    gmailListIds: async () => [], gmailRead: async () => ({ demo: 'mail' }), gmailLabels: async () => [],
    gmailSend: ok(), gmailDraft: ok(), gmailModify: ok(), gmailTrash: ok(), gmailCreateLabel: ok(),
    calendarList: async () => ({ events: [] }), calendarCreate: ok(), calendarUpdate: ok(), calendarDelete: ok(),
    taskLists: async () => [], tasksList: async () => ({ tasks: [] }), tasksCreate: ok(), tasksComplete: ok(), tasksDelete: ok(),
    notesList: async () => [], notesRead: async () => ({}), notesCreate: ok(), notesUpdate: ok(), notesTrash: ok(),
});

// ------------------------------------------------------------------ serveur officiel + données de démo
const { server, createSession, upsertUser, createGlyph } = require('../server/index.js');
const db = require('../server/db');
const secrets = require('../server/secrets');
const { user } = upsertUser({ id: 'gdemo', email: 'alex@example.com', name: 'Alex', picture: '' });
db.run(`INSERT OR REPLACE INTO model_creds (user_id, provider, label, data_enc, models, updated_at) VALUES (?, 'demo', 'Modèle de démonstration', ?, '["demo-1"]', 0)`,
    user.id, secrets.seal(JSON.stringify({ baseUrl: 'https://fake.model', key: 'k' }), `model:${user.id}:demo`));
db.run('DELETE FROM glyphs WHERE user_id = ?', user.id);
const SCOPES = Object.values(google.PLUGINS).flatMap(p => p.scopes).join(' ');
db.run('INSERT OR REPLACE INTO google_tokens (user_id, scopes) VALUES (?, ?)', user.id, SCOPES);

const now = Date.now(), min = 60000, hour = 60 * min;
function seed(name, variant, history, extra = {}) {
    const g = createGlyph(user.id, { name, variant, mode: 'supervised' });
    for (const [ago, role, content] of history) {
        db.run('INSERT INTO messages (id, glyph_id, user_id, role, content, data, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)', db.newId('m'), g.id, user.id, role, content, now - ago);
    }
    const last = history.length ? now - history[history.length - 1][0] : now;
    db.run('UPDATE glyphs SET updated_at = ?, status = ?, task_label = ?, unread = ? WHERE id = ?', last, extra.status || 'idle', extra.task || '', extra.unread || 0, g.id);
    return g;
}
seed('Iris', 'iris', [[30 * hour, 'user', 'Rangez mes notes de réunion par projet.'], [30 * hour - 2 * min, 'assistant', 'C’est rangé : 3 projets, 14 notes classées.']]);
seed('Corail', 'corail', [[20 * hour, 'user', 'Rappelez-moi les anniversaires de la semaine.'], [20 * hour - min, 'assistant', 'Samedi : Léa 🎂 Dimanche : votre père. Je vous préviens la veille.']], { unread: 2 });
seed('Azur', 'azur', [[5 * hour, 'user', 'Trouvez-moi des vols pour Lisbonne en mars.'], [5 * hour - min, 'assistant', 'Je compare les prix chaque matin et vous préviens dès qu’ils baissent.']], { task: 'Surveille les vols pour Lisbonne' });
seed('Ambre', 'ambre', [[3 * hour, 'user', 'Gérez mes factures de novembre.'], [3 * hour - min, 'assistant', 'Deux factures payées, une attend votre validation.']], { unread: 1 });
seed('Jade', 'jade', [[2 * hour, 'user', 'Faites une veille sur nos concurrents.'], [2 * hour - min, 'assistant', 'Première veille prête : 4 nouveautés cette semaine.']], { task: 'Veille concurrents' });
const nova = seed('Nova', 'nova', [[50 * min, 'user', 'Rappelez-moi d’appeler le garage demain à 10 h.'], [50 * min - 0.4 * min, 'assistant', 'C’est noté ⏰ Je vous préviens demain à 9 h 50.']]);
fs.writeFileSync(path.join(DATA, 'demo.json'), JSON.stringify({ nova: nova.id }));

const token = createSession(user.id, 'web', 'demo');
server.prependListener('request', (req, res) => {
    if (req.url === '/dev-login') { res.writeHead(302, { Location: '/?g=' + nova.id, 'Set-Cookie': `glyphes=${token}; Path=/; HttpOnly; SameSite=Lax` }); res.end(); res.end = () => res; res.write = () => true; res.writeHead = () => res; res.setHeader = () => res; }
});
server.listen(Number(process.env.PORT), '127.0.0.1', () => console.log(`[glyphes demo] http://localhost:${process.env.PORT}/dev-login`));
require('../server/scheduler').start();
