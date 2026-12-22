// Run with electron scripts/test-timeline.cjs. No network or provider required.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '../interface', file), 'utf8');
const ai = ['ai', 'ai-chat', 'ai-agents', 'ai-history'].map((name) => read(`script/${name}.js`)).join(''), ui = read('script/layout-controls.js');
function section(source, from, to) {
    const start = source.indexOf(from), end = source.indexOf(to, start);
    if (start < 0 || end < 0) throw new Error(from);
    return source.slice(start, end);
}
const scripts = [
    section(ui, 'const _scrollCtrls', 'function createCustomSelect'),
    section(ai, 'function escapeHTML', 'const sleep ='),
    section(ai, 'function formatAIResponse', 'function isMaxReasoning'),
    section(ai, 'function addMsg(', 'function addTypingMsg'),
    section(ai, 'const HIST =', 'async function loadUserChats'),
    section(ai, 'async function loadConversation', 'const NO_PROJECT_KEY'),
    read('script/timeline.js')
].join('\n');

function setup() {
    Object.assign(window, {
        state: { language: 'fr', conversations: [] },
        $: s => document.querySelector(s), $$: s => document.querySelectorAll(s),
        uiText: s => s, uiTemplate: s => s, isImageGenModel: () => false, isMaxReasoning: () => false,
        chatAbort: null, agentTaskRunning: false, pendingChatQueue: [], pendingAgentQueue: [],
        renderHistory() {}, applyConversationProject() {}, updateTokenMeter() {},
        async fetch(url, request) {
            if (url !== '/api/chats' || request.method !== 'PUT') throw Error('unexpected request');
            window.saved = JSON.parse(request.body).conversations;
        },
        check(ok, message) { if (!ok) throw Error(message); }
    });
    document.body.dataset.workspaceMode = 'chat';
    document.body.innerHTML = '<div id="view-chat" class="ai-view active" style="height:100vh"><div id="chat-messages" class="chat-messages"></div><textarea style="height:72px"></textarea></div><select id="ai-model"></select><select id="ai-submodel"></select>';
}

function exercise() {
    const log = $('#chat-messages');
    addMsg(log, 'user', 'Vous', 'Vérifie le projet');
    const start = Date.now();
    Date.now = () => start;
    const turn = ZaalisTimeline.create(log, { leadId: 'lead', checkpoint: () => saveConversation() });
    const emit = (event, agent_id = 'lead') => turn.onEvent({type:'rust_event', event:{agent_id, ...event}});
    const items = ['Lire les fichiers', 'Corriger les erreurs', 'Tester le résultat'].map((text, i) =>
        ({ id:String(i), text, status:i ? 'pending' : 'in_progress' }));
    let call_id = 0;
    function plan(rows, agent, status = 'ok') {
        call_id++;
        emit({type:'tool_started', call_id, tool:'todo', input:{title:'Vérifier le projet <b>', items:rows}}, agent);
        emit({type:'tool_completed', call_id, outcome:{status,result:rows}}, agent);
    }
    plan(items.slice(0,2));
    plan(items, 'worker');
    plan(items, 'lead', 'denied');
    check(!$('.tl-plan'), 'small, worker or denied plan shown');
    plan(items);
    check($('.tl-plan strong').textContent.endsWith('<b>') && !$('.tl-plan b'), 'unsafe label');
    check($$('.tl-plan-mark i').length === 9 && $('.tl-plan-mark i:nth-child(2)').getAnimations().length, 'grid animation');
    items[0].status = 'completed';
    items[1].status = 'in_progress';
    plan(items);
    check($('.tl-plan li span').textContent === '✓' && $('.tl-plan [aria-current]').textContent === items[1].text, 'transition');
    const top = $('.tl-plan').getBoundingClientRect().top;
    const text = 'Été **vérifié**\n\n' + 'Ligne de test\n\n'.repeat(60);
    emit({type:'text_delta', segment_id:'a', text});
    emit({type:'segment_completed', segment_id:'a'});
    const interrupted = JSON.stringify(state.conversations);
    log.scrollTop = 0;
    check(log.scrollHeight > log.clientHeight && log.getBoundingClientRect().bottom <= top + 1 &&
        $('.tl-plan').getBoundingClientRect().top === top && $('.tl-plan').getBoundingClientRect().bottom <= $('textarea').getBoundingClientRect().top, 'overlap or scroll');
    plan(items.map(item => ({...item,status:'completed'})));
    check(!$('.tl-plan'), 'completed list retained');
    emit({type:'text_delta', segment_id:'b', text:'Résultat **prêt**'});
    Date.now = () => start + 672000;
    turn.finish();
    saveConversation('chat', true);
    const final = JSON.stringify(window.saved);
    check(!final.includes('tl-plan') && !final.includes('Lire les fichiers'), 'plan saved');
    const cancelled = ZaalisTimeline.create(log, {leadId:'lead'});
    for (const event of [{type:'tool_started',call_id:1,tool:'todo',input:{items}},
        {type:'tool_completed',call_id:1,outcome:{status:'ok', result:items}}]) {
        cancelled.onEvent({type:'rust_event',event:{...event,agent_id:'lead'}});
    }
    check($('.tl-plan'), 'cancel setup');
    cancelled.fail('Interrompu');
    check(!$('.tl-plan'), 'cancel left panel');
    return [interrupted, final];
}

async function restore(saved, interrupted) {
    state.conversations = JSON.parse(saved);
    await loadConversation('chat', state.conversations[0].id);
    check(!$('.tl-plan,.tl-running') && $('.md strong').textContent === 'vérifié', 'lost Markdown');
    if (interrupted) check($('.tl-error') && !$('.tl-head'), 'unfinished turn revived');
    else {
        check($('.tl-head-text').textContent === '11 min 12s', 'duration');
        check($$('.tl-text').length === 2 && state.chatHistory.at(-1).content.includes('\n\nRésultat'), 'broken segments');
    }
}

app.whenReady().then(async () => {
    const win = new BrowserWindow({ show:false, width:420, height:610 });
    const run = script => win.webContents.executeJavaScript(script);
    async function open() {
        await win.loadURL('data:text/html;charset=utf-8,<!doctype html><body></body>');
        await win.webContents.insertCSS(['base','app','workspace','timeline','design-system','workspace-polish'].map(x => read(x+'.css')).join('\n'));
        await run('('+setup+')();\n'+scripts);
    }
    for (const width of [420, 1200]) {
        win.setContentSize(width, 610);
        await open();
        const snapshots = await run('('+exercise+')()');
        for (const [index, saved] of snapshots.entries()) {
            await open();
            await run('('+restore+')('+JSON.stringify(saved)+','+(index===0)+')');
        }
    }
    console.log('Timeline OK: filtering, transitions, layout, cleanup, duration, interrupted and final reload');
    app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
