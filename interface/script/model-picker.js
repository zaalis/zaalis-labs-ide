(() => {
    'use strict';
    // Composer footer: a model pill (provider chips, model list, reasoning) and
    // a context ring whose card also shows the plan usage limits when known.
    // The legacy selects stay in the DOM (parked hidden) as the source of truth.
    const {node,text}=window.ZaalisUI;
    const bar=document.querySelector('#view-chat .model-selector-bar');
    const right=document.querySelector('#view-chat .chat-input-bottom-right');
    const original=document.getElementById('token-meter');
    const providerSelect=document.getElementById('ai-model'),modelSelect=document.getElementById('ai-submodel');
    const park=node('div','ui-legacy-source');park.hidden=true;

    const names={default:text('Par défaut','Default'),persistent:text('Persistant','Persistent'),off:text('Désactivé','Off'),none:text('Désactivé','Off'),minimal:text('Minimal','Minimal'),low:text('Faible','Low'),medium:text('Moyen','Medium'),high:text('Élevé','High'),xhigh:text('Très élevé','Very high'),max:text('Maximum','Maximum'),ultra:'Ultra'};
    const svg=(size,path,width=2.4)=>`<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
    const ICON_CHECK=svg(15,'<polyline points="20 6 9 17 4 12"/>',2.6);
    const ICON_NEXT=svg(13,'<path d="m9 6 6 6-6 6"/>');
    // How many models stay in the first menu; the others go to "More models".
    const primaryModels=()=>window.innerHeight>=860?6:4;

    // ---- Model pill + menu -------------------------------------------------
    // One menu: the models, then rows whose submenu opens on hover (effort,
    // provider, more models), so choosing takes a single click.
    const picker=node('details','ui-model-picker'),summary=node('summary','ui-mp-summary'),menu=node('div','ui-menu ui-mp-menu');
    summary.setAttribute('aria-label',text('Fournisseur, modèle et effort','Provider, model and effort'));
    const sumModel=node('span','ui-mp-model'),sumEffort=node('span','ui-mp-effort'),sumCaret=node('span','ui-mp-caret');
    sumCaret.innerHTML=svg(11,'<path d="m6 9 6 6 6-6"/>',2.6);
    summary.append(sumModel,sumEffort,sumCaret);

    const modelTitle=node('p','ui-mp-title',text('Modèle','Model')),modelList=node('div','ui-mp-list');
    modelList.setAttribute('role','group');
    modelList.setAttribute('aria-label',text('Modèle','Model'));
    function subRow(label){
        const row=node('button','ui-mp-item ui-mp-sub');row.type='button';row.setAttribute('role','menuitem');
        row.setAttribute('aria-haspopup','menu');row.setAttribute('aria-expanded','false');
        const value=node('span','ui-mp-value'),next=node('span','ui-mp-next');next.innerHTML=ICON_NEXT;
        row.append(node('span','ui-mp-item-name',label),value,next);row.value_=value;return row;
    }
    const effortRow=subRow(text('Effort','Effort')),providerRow=subRow(text('Fournisseur','Provider')),moreRow=subRow(text('Plus de modèles','More models'));
    const install=node('button','ui-mp-item ui-mp-install',text('Installer un modèle GGUF','Install a GGUF model'));
    install.type='button';install.setAttribute('role','menuitem');
    install.addEventListener('click',()=>{document.getElementById('gguf-install-shortcut')?.click();picker.open=false;});
    const moreSep=node('div','ui-mp-sep');
    menu.setAttribute('role','menu');
    menu.append(modelTitle,modelList,node('div','ui-mp-sep'),effortRow,providerRow,moreSep,moreRow,install);
    // Top layer: the submenu is never clipped by the narrow editor panel.
    const flyout=node('div','ui-mp-flyout');flyout.setAttribute('role','menu');flyout.popover='manual';
    picker.append(summary,menu,flyout);

    const setValue=(select,value)=>{select.value=value;select.dispatchEvent(new Event('change',{bubbles:true}));};
    const clean=label=>String(label||'').replace(/\s*\([^)]*\)\s*$/,'').trim()||label;
    const levelName=level=>window.ZaalisUI.translate(names[level.id])||level.label||level.id;

    // One selectable line: name, optional badge, then a check or its shortcut.
    function choice(label,selected,onPick,{badge='',hint='',className=''}={}){
        const item=node('button','ui-mp-item'+(selected?' is-on':'')+(className?' '+className:''));item.type='button';
        item.setAttribute('role','menuitemradio');item.setAttribute('aria-checked',String(selected));
        const name=node('span','ui-mp-item-name',label);item.title=label;item.append(name);
        if(badge)item.append(node('span','ui-mp-badge',badge));
        const mark=node('span','ui-mp-check',selected?'':hint);if(selected)mark.innerHTML=ICON_CHECK;item.append(mark);
        item.addEventListener('click',onPick);return item;
    }

    // ---- Submenus ------------------------------------------------------------
    let data={levels:[],providers:[],extras:[],effort:''};
    let openRow=null,hoverTimer=0,lastPoint=null,move={x:0,y:0};
    const submenus=new Map([
        [effortRow,()=>{
            flyout.append(node('p','ui-mp-note',text('Plus l’effort est élevé, plus la réponse est approfondie, mais elle prend plus de temps et consomme vos limites plus vite.','Higher effort gives deeper answers, but takes longer and uses your limits faster.')));
            for(const level of data.levels)flyout.append(choice(levelName(level),Number(level.value)===Number(state.reasoningLevel),()=>pickLevel(level),
                {badge:level.id==='medium'?text('Recommandé','Recommended'):''}));
        }],
        [providerRow,()=>{
            let group=null;
            for(const p of data.providers){
                if(p.group!==group){group=p.group;if(p.group)flyout.append(node('p','ui-mp-title',p.group));}
                const selected=!p.action&&p.value===providerSelect.value;
                flyout.append(choice(p.action?'+ '+p.label.replace(/…$/,''):p.label,selected,()=>{
                    closeSub();
                    if(p.action){picker.open=false;providerSelect.dispatchEvent(new CustomEvent('custom-select-action',{detail:p.action}));return;}
                    if(p.value===providerSelect.value)return;
                    // The menu stays open on the new provider's models.
                    setValue(providerSelect,p.value);last='';refresh();providerRow.focus();
                },{className:p.action?'is-action':''}));
            }
        }],
        [moreRow,()=>{for(const m of data.extras)flyout.append(choice(m.label,m.value===modelSelect.value,()=>pickModel(m.value)));}],
    ]);
    function pickModel(value){setValue(modelSelect,value);picker.open=false;summary.focus();}
    async function pickLevel(level){
        const model=modelSelect.value;
        await window.ZaalisWorkspace.refreshCapabilities();
        if(model!==modelSelect.value)return;
        state.reasoningLevel=Number(level.value);
        window.ZaalisWorkspace.syncReasoning();last='';refresh();picker.open=false;summary.focus();
    }
    function closeSub(){
        clearTimeout(hoverTimer);
        if(flyout.matches(':popover-open'))flyout.hidePopover();
        openRow?.setAttribute('aria-expanded','false');openRow?.classList.remove('is-open');openRow=null;
    }
    function openSub(row,focus=false){
        clearTimeout(hoverTimer);
        if(openRow!==row){
            closeSub();
            flyout.replaceChildren();submenus.get(row)();
            openRow=row;row.setAttribute('aria-expanded','true');row.classList.add('is-open');
            flyout.showPopover();placeSub(row);
        }
        if(focus)(flyout.querySelector('[aria-checked=true]')||flyout.querySelector('button'))?.focus();
    }
    function placeSub(row){
        Object.assign(flyout.style,{left:'0px',top:'0px',maxHeight:(window.innerHeight-16)+'px'});
        const box=menu.getBoundingClientRect(),line=row.getBoundingClientRect(),size=flyout.getBoundingClientRect();
        const right=window.innerWidth-box.right-8,left=box.left-8;
        const toRight=right>=size.width+6||right>left;
        const x=toRight?Math.min(box.right+6,window.innerWidth-size.width-8):Math.max(8,box.left-size.width-6);
        const y=Math.max(8,Math.min(line.top-7,window.innerHeight-size.height-8));
        Object.assign(flyout.style,{left:x+'px',top:y+'px'});
        flyout.dataset.side=toRight?'right':'left';
    }
    // Moving diagonally towards an open submenu crosses other rows: give the
    // pointer time to get there before switching.
    const heading=()=>openRow&&Math.abs(move.x)>Math.abs(move.y)*0.6&&(flyout.dataset.side==='right'?move.x>0:move.x<0);
    function hover(row){
        clearTimeout(hoverTimer);
        if(row===openRow)return;
        hoverTimer=setTimeout(()=>{move={x:0,y:0};if(submenus.has(row))openSub(row);else closeSub();},heading()?320:openRow?90:40);
    }
    menu.addEventListener('pointermove',event=>{
        if(lastPoint)move={x:event.clientX-lastPoint.x,y:event.clientY-lastPoint.y};
        lastPoint={x:event.clientX,y:event.clientY};
    });
    menu.addEventListener('pointerover',event=>{
        const row=event.target.closest('.ui-mp-item');
        if(row&&!row.contains(event.relatedTarget))hover(row);
    });
    flyout.addEventListener('pointerenter',()=>clearTimeout(hoverTimer));
    for(const row of submenus.keys())row.addEventListener('click',()=>openSub(row));

    // Arrows move, Right opens, Left and Escape come back, 1–9 pick a model.
    picker.addEventListener('keydown',event=>{
        if(!picker.open)return;
        const inSub=flyout.contains(event.target);
        const items=[...(inSub?flyout:menu).querySelectorAll('button')].filter(item=>!item.hidden&&item.offsetParent!==null);
        const at=items.indexOf(event.target);
        if(event.key==='ArrowDown'||event.key==='ArrowUp'){
            event.preventDefault();
            const step=event.key==='ArrowDown'?1:-1;
            items[(at<0?(step>0?0:items.length-1):(at+step+items.length)%items.length)]?.focus();
        }else if(event.key==='ArrowRight'&&submenus.has(event.target)){event.preventDefault();openSub(event.target,true);}
        else if((event.key==='ArrowLeft'||event.key==='Escape')&&openRow){
            event.preventDefault();event.stopPropagation();const row=openRow;closeSub();row.focus();
        }else if(/^[1-9]$/.test(event.key)&&!event.ctrlKey&&!event.altKey&&!event.metaKey){
            const item=modelList.children[Number(event.key)-1];
            if(item?.matches('button')){event.preventDefault();item.click();}
        }
    });

    // ---- Context ring + usage card ----------------------------------------
    const usage=node('div','ui-usage');
    const ring=node('button','ui-ring');ring.type='button';ring.setAttribute('aria-haspopup','true');
    ring.setAttribute('aria-label',text('Contexte et limites d’utilisation','Context and usage limits'));
    const R=9,C=2*Math.PI*R;
    ring.innerHTML=`<svg width="22" height="22" viewBox="0 0 22 22"><circle class="ui-ring-track" cx="11" cy="11" r="${R}"/><circle class="ui-ring-fill" cx="11" cy="11" r="${R}" stroke-dasharray="${C.toFixed(2)}" stroke-dashoffset="${C.toFixed(2)}" transform="rotate(-90 11 11)"/></svg>`;
    const fillCircle=ring.querySelector('.ui-ring-fill');
    const card=node('div','ui-usage-card');card.hidden=true;
    usage.append(ring,card);

    let limits=null,limitsAt=0,limitsBusy=false;
    function fmtReset(ms){
        if(!ms)return '';
        const d=new Date(ms),now=new Date(),lang=state.language==='en'?'en-GB':'fr-FR';
        const time=d.toLocaleTimeString(lang,{hour:'2-digit',minute:'2-digit'});
        if(d.toDateString()===now.toDateString())return text('Réinitialisation à ','Resets at ')+time;
        const day=d.toLocaleDateString(lang,{weekday:'short'});
        return text('Réinitialisation le ','Resets ')+day+' '+time;
    }
    function windowLabel(w){
        const m=w.windowMinutes;
        if(!m)return text('Limite','Limit');
        if(m>=60*24*6)return text('Hebdomadaire','Weekly');
        if(m>=60)return text('Limite de ','')+Math.round(m/60)+text(' heures',' hour limit');
        return text('Limite de ','')+m+' min';
    }
    function row(label,detail,percent){
        const wrap=node('div','ui-usage-row'),head=node('div','ui-usage-head');
        head.append(node('span','ui-usage-label',label),node('span','ui-usage-detail',detail));
        const track=node('div','ui-usage-track'),fill=node('div','ui-usage-fill');
        fill.style.width=Math.max(0,Math.min(100,percent))+'%';
        fill.classList.toggle('warn',percent>=70&&percent<90);fill.classList.toggle('full',percent>=90);
        track.append(fill);wrap.append(head,track);return wrap;
    }
    function renderCard(){
        const fill=document.getElementById('token-fill'),txt=document.getElementById('token-text');
        const measured=original.dataset.measured==='true';
        const pct=parseFloat(fill?.style.width)||0;
        card.replaceChildren();
        card.append(node('p','ui-usage-title',text('Contexte utilisé','Context used')));
        card.append(row(text('Fenêtre de contexte','Context window'),measured?(txt?.textContent||''):text('Pas encore mesuré','Not measured yet'),measured?pct:0));
        card.append(node('div','ui-usage-sep'));
        const fmtNum=n=>Number(n).toLocaleString(state.language==='en'?'en-GB':'fr-FR');
        // Never show another provider's answer, even for the instant before the refetch.
        if(limitsFor&&limitsFor!==String(state.config.aiModel||'')){limits=null;limitsAt=0;}
        if(limits&&limits.available&&limits.kind==='rate'&&limits.windows?.length){
            // xAI: rate limits from the last response, not the plan's quota.
            card.append(node('p','ui-usage-title',text('Limites de débit · xAI','Rate limits · xAI')));
            for(const w of limits.windows)card.append(row(w.kind==='tokens'?'Tokens':text('Requêtes','Requests'),
                fmtNum(w.remaining)+' / '+fmtNum(w.limit)+text(' restants',' left'),w.usedPercent));
            card.append(node('p','ui-usage-unknown',text('Mesurées à la dernière réponse. Le quota du forfait SuperGrok n’est pas communiqué par xAI.','Measured on the last reply. xAI does not report the SuperGrok plan quota.')));
        }else if(limits&&limits.available&&limits.windows?.length){
            card.append(node('p','ui-usage-title',text('Limites d’utilisation du forfait','Plan usage limits')+(limits.plan?' · '+limits.plan.charAt(0).toUpperCase()+limits.plan.slice(1):'')));
            for(const w of limits.windows)card.append(row(windowLabel(w),(fmtReset(w.resetsAt)+'  '+w.usedPercent+' %').trim(),w.usedPercent));
        }else{
            card.append(node('p','ui-usage-title',text('Limites d’utilisation du forfait','Plan usage limits')));
            card.append(node('p','ui-usage-unknown',limitsBusy||!limits?text('Chargement…','Loading…')
                :limits&&limits.pending?text('Envoyez un message à Grok pour mesurer les limites.','Send a message to Grok to measure the limits.')
                :text('Inconnues — non communiquées par ce fournisseur.','Unknown — not reported by this provider.')));
        }
    }
    let limitsFor='';
    async function loadLimits(){
        // Limits belong to the selected provider: switching provider refetches.
        const provider=String(state.config.aiModel||'');
        // Grok's limits move with every reply (and may still be awaited): short cache.
        const ttl=limits&&(limits.kind==='rate'||limits.pending)?5000:60000;
        if(limitsBusy||(provider===limitsFor&&Date.now()-limitsAt<ttl))return;
        if(provider!==limitsFor)limits=null;
        limitsBusy=true;renderCard();
        let answer;
        try{const r=await fetch('/api/plan-limits?provider='+encodeURIComponent(provider));answer=r.ok?await r.json():{available:false};}catch{answer={available:false};}
        limitsBusy=false;
        // The provider changed during the request: that answer is for the old one.
        if(String(state.config.aiModel||'')!==provider){limits=null;limitsFor='';loadLimits();return;}
        limits=answer;limitsAt=Date.now();limitsFor=provider;if(!card.hidden)renderCard();
    }
    function updateRing(){
        const fill=document.getElementById('token-fill');
        const pct=original.dataset.measured==='true'?(parseFloat(fill?.style.width)||0):0;
        fillCircle.style.strokeDashoffset=(C*(1-pct/100)).toFixed(2);
        ring.classList.toggle('warn',pct>=70&&pct<90);ring.classList.toggle('full',pct>=90);
        ring.title=text('Contexte : ','Context: ')+(original.dataset.measured==='true'?Math.round(pct)+' %':text('non mesuré','not measured'));
        if(!card.hidden)renderCard();
    }
    function toggleCard(open){
        card.hidden=!open;ring.setAttribute('aria-expanded',String(open));
        if(open){renderCard();loadLimits();picker.open=false;if(controls.contains(usage))placeMenu(usage,card);}
    }
    ring.addEventListener('click',()=>toggleCard(card.hidden));

    // ---- Placement ---------------------------------------------------------
    const controls=node('div','ui-model-controls');
    controls.setAttribute('aria-label',text('Modèle et contexte','Model and context'));
    // Same row as the microphone: brand · model · context ring · mic · send,
    // in Chat IDE and in the editor's AI panel alike.
    // The usage ring sits at the bottom of the left sidebar, beside the
    // profile (as in Codex); the composer keeps only the model pill.
    const usageHome=()=>document.getElementById('ws-sidebar-footer')||controls;
    controls.append(picker);right.prepend(controls);usageHome().append(usage);
    park.append(bar,original);picker.append(park);

    let last='';
    function refresh(){
        // The workspace can move the legacy controls while switching layouts.
        if(bar.parentElement!==park)park.append(bar);
        if(original.parentElement!==park)park.append(original);
        if(controls.parentElement!==right)right.prepend(controls);
        if(usage.parentElement!==usageHome())usageHome().append(usage);
        if(!controls.contains(picker))controls.prepend(picker);
        const levels=reasoningLevels();
        const providers=[...providerSelect.options].map(o=>({value:o.value,label:clean(o.textContent),action:o.dataset.action||'',group:o.parentElement.label||''}));
        const models=[...modelSelect.options].filter(o=>o.value).map(o=>({value:o.value,label:o.textContent.trim()}));
        const key=JSON.stringify([providerSelect.value,modelSelect.value,state.reasoningLevel,levels,providers,models,state.language,document.getElementById('gguf-install-shortcut')?.hidden,primaryModels()]);
        if(key===last)return;last=key;
        closeSub();

        const current=levels.find(l=>Number(l.value)===Number(state.reasoningLevel));
        const effort=current?levelName(current):'';
        const limit=primaryModels(),short=models.length>limit+1?models.slice(0,limit):models;
        const chosen=models.find(m=>m.value===modelSelect.value);
        const primary=chosen&&!short.includes(chosen)?[...short,chosen]:short;
        data={levels,providers,extras:models.filter(m=>!primary.includes(m)),effort};

        modelList.replaceChildren(...primary.map((m,index)=>choice(m.label,m.value===modelSelect.value,()=>pickModel(m.value),{hint:index<9?String(index+1):''})));
        if(!models.length)modelList.append(node('p','ui-mp-empty',text('Aucun modèle disponible pour ce fournisseur.','No model available for this provider.')));
        effortRow.hidden=!levels.length;effortRow.value_.textContent=effort;
        const provider=clean(providerSelect.selectedOptions[0]?.textContent)||text('Choisir','Choose');
        providerRow.value_.textContent=provider;
        moreRow.hidden=!data.extras.length;moreRow.value_.textContent=data.extras.length?String(data.extras.length):'';
        install.hidden=providerSelect.value!=='gguf'||!document.getElementById('gguf-install-shortcut');
        moreSep.hidden=moreRow.hidden&&install.hidden;

        const model=modelSelect.selectedOptions[0]?.textContent.trim()||providerSelect.selectedOptions[0]?.textContent.trim()||text('Choisir un modèle','Choose model');
        sumModel.textContent=model;sumEffort.textContent=effort;sumEffort.hidden=!effort;
        summary.title=provider+' · '+model+(effort?' · '+text('Effort : ','Effort: ')+effort:'');
        updateRing();
    }
    // Menus open upward from the send row; when the composer sits high (the
    // centred welcome screen) there is not enough room, so open downward.
    function placeMenu(host,panel){
        host.classList.remove('opens-down');panel.style.maxHeight='';
        // The Chat/Agents header is drawn above the conversation: a menu
        // reaching under it would lose its first rows.
        const header=host.closest('#ai-panel')?.querySelector('.ai-panel-header');
        const ceiling=header&&header.offsetParent?header.getBoundingClientRect().bottom:0;
        const box=host.getBoundingClientRect(),room=box.top-ceiling-16,below=window.innerHeight-box.bottom-16;
        const down=panel.scrollHeight>room&&below>room;
        host.classList.toggle('opens-down',down);
        if(panel.scrollHeight>(down?below:room))panel.style.maxHeight=Math.max(160,down?below:room)+'px';
        fitHorizontally(host,panel);
    }
    // The editor's AI panel is narrow and clips its overflow: keep the whole
    // menu inside it (or inside the window) instead of cutting its left side.
    function fitHorizontally(host,panel){
        Object.assign(panel.style,{left:'',right:'',width:''});
        const bounds=(host.closest('#ai-panel')||document.documentElement).getBoundingClientRect();
        const minL=Math.max(8,bounds.left+8),maxR=Math.min(window.innerWidth-8,bounds.right-8);
        const r=panel.getBoundingClientRect();
        if(r.left>=minL&&r.right<=maxR)return;
        const width=Math.max(200,Math.min(r.width,maxR-minL));
        const left=Math.max(minL,Math.min(r.left,maxR-width));
        Object.assign(panel.style,{width:width+'px',left:'auto',right:(host.getBoundingClientRect().right-(left+width))+'px'});
    }
    // The pills toggle their menu explicitly: a click on an open pill always
    // closes it, whatever was chosen inside before.
    summary.addEventListener('click',event=>{event.preventDefault();picker.open=!picker.open;});
    picker.addEventListener('toggle',()=>{closeSub();if(picker.open){toggleCard(false);last='';refresh();placeMenu(picker,menu);}});
    new MutationObserver(refresh).observe(document.getElementById('reasoning-slider-bar'),{attributes:true,childList:true,subtree:true});
    new MutationObserver(refresh).observe(modelSelect,{childList:true,subtree:true,attributes:true});
    new MutationObserver(refresh).observe(providerSelect,{childList:true,subtree:true});
    // An open card follows the provider instead of keeping the previous one's limits.
    providerSelect.addEventListener('change',()=>{if(!card.hidden){renderCard();loadLimits();}});
    const tokenText=document.getElementById('token-text');
    if(tokenText)new MutationObserver(updateRing).observe(original,{attributes:true,childList:true,subtree:true,characterData:true});
    for(const select of [providerSelect,modelSelect])select.addEventListener('change',refresh);
    // Outside presses close the menus. Pointer-down + composed path: a choice
    // re-renders the list, so by the time a click bubbles its target may be
    // detached and would wrongly look "outside".
    document.addEventListener('pointerdown',event=>{
        const path=event.composedPath();
        const inside=el=>path.includes(el);
        // (The provider pill dismisses an auto-opened model list on its click.)
        if(!inside(picker)&&!path.some(n=>n.classList?.contains('custom-select-options')))picker.open=false;
        if(!inside(usage))toggleCard(false);
    },true);
    document.addEventListener('keydown',event=>{if(event.key==='Escape'){picker.open=false;toggleCard(false);}});
    document.addEventListener('zaalis-language-changed',()=>{last='';refresh();});
    window.addEventListener('resize',()=>{refresh();closeSub();});window.ZaalisModelPicker={refresh};refresh();
})();
