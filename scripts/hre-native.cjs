'use strict';
// Live Windows WebView2 integration test. Isolated app profile and two real local llama-server instances.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {chromium} = require(require.resolve('playwright-core',{paths:[path.resolve('.tmp/hre-ui'),process.cwd()]}));
const root = path.resolve(__dirname,'..');
const base = 'http://localhost:31989';
const cdp = 'http://127.0.0.1:19893';
const sleep = n=>new Promise(r=>setTimeout(r,n));
async function run(){
 const dir=fs.mkdtempSync(path.join(root,'.tmp/hre-native-'));
 console.log(dir);
 const dist=path.join(root,'native/dist');
 for(const url of [base,cdp+'/json/version']){
   if(await fetch(url).catch(()=>null)) throw Error('Test port in use');
 }
 const app=spawn(path.join(dist,'zaalis.exe'),[],{cwd:dist,windowsHide:true,env:{...process.env,
   ZAALIS_PORT:'31989', ZAALIS_DATA_DIR:path.join(dir,'data'),ZAALIS_WEBVIEW_DATA_ROOT:dir,
   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port=19893 --remote-debugging-address=127.0.0.1'}});
 let browser,page;
 try{
  for(let i=0;i<100;i++){
   if(app.exitCode!==null) throw Error('Zaalis exited '+app.exitCode);
   if(await fetch(cdp+'/json/version').catch(()=>null)) break;
   await sleep(350);
  }
  browser=await chromium.connectOverCDP(cdp);
  const ctx=browser.contexts()[0];
  for(let i=0;i<80;i++){
   page=ctx.pages().find(p=>p.url().includes('31989'));
   if(page)break;
   await sleep(300);
  }
  if(!page) throw Error('No IDE page: '+ctx.pages().map(p=>p.url()));
  page.setDefaultTimeout(11000);
  page.on('pageerror',err=>console.log('Page error',err.message.slice(0,200)));
  page.on('console',msg=>{ if(msg.type()==='error') console.log('UI error',msg.text().slice(0,150)); });
  const credentials={email:'test-hre@example.invalid',password:crypto.randomUUID()};
  const register=await ctx.request.post(base+'/api/auth/register',{data:credentials});
  assert.equal(register.status(),200);
  const config=await ctx.request.put(base+'/api/compat/keys',{data:{baseUrls:{lmstudio:'http://127.0.0.1:18479/v1',custom:'http://127.0.0.1:18480/v1'}}});
  assert.equal(config.status(),200);
  const members=['codex','claude','gemini','grok','mistral','local','gguf','kimi'].map(agent=>({agent,removed:true,enabled:false}));
  members.push({agent:'compat:lmstudio',enabled:true,model:'Qwen3-1.7B',role:'developer'},{agent:'compat:custom',enabled:true,model:'Llama-3.2-3B-Instruct',role:'lead'});
  await page.evaluate(m=>localStorage.setItem('zaalis-agent-team',JSON.stringify({v:1,members:m})),members);
  await page.reload();
  await sleep(2200);
  console.log('url',page.url(),await page.locator('#ai-model option').evaluateAll(o=>o.map(x=>x.value)));
  if(await page.locator('#login-email').isVisible()){
   await page.locator('#login-email').fill(credentials.email);
   await page.locator('#login-password').fill(credentials.password);
   await page.locator('#login-password').press('Enter');
   await sleep(2000);
  }
  await page.locator('.ai-tab[data-tab="agents"]').click({timeout:20000});
  if(process.argv.includes('--slash')){
   await sleep(2200);
   const input=page.locator('#agents-input'),menu=page.locator('#agents-slash-menu');
   await input.click();
   await input.press('/');
   await menu.waitFor();
   const count=await menu.locator('.slash-item').count();
   assert.ok(count>=9);
   assert.ok(await menu.evaluate(m=>m.scrollHeight>m.clientHeight));
   const shot=async n=>page.screenshot({path:path.join(dir,n+'.png'),scale:'css'});
   await shot('slash');
   await menu.hover();
   await page.mouse.wheel(0,600);
   await page.waitForFunction(()=>document.querySelector('#agents-slash-menu').scrollTop>0);
   await sleep(350);
   await shot('scroll');
   await input.press('ArrowUp');
   assert.equal(await menu.locator('.active').getAttribute('id'),'agents-slash-menu-'+(count-1));
   await input.press('ArrowDown');
   await input.press('Tab');
   assert.equal(await input.inputValue(),'/hre ');
   await input.press('q');
   assert.equal(await menu.locator('.slash-name').innerText(),'/hre qe compare');
   await input.press('Enter');
   assert.equal(await input.inputValue(),'/hre qe compare ');
   await input.fill('/hre qe compare');
   assert.ok(!await menu.isVisible());
   await input.fill('/sk');
   await menu.locator('.slash-item').click();
   assert.equal(await input.inputValue(),'/skill ');
   await input.fill('/');
   await input.press('Escape');
   assert.ok(!await menu.isVisible());
   assert.equal(await input.inputValue(),'/');
   console.log('PASS',count,'Agent suggestions, wheel, arrows, Tab, Enter, filter, click, Escape');
   return;
  }
  await sleep(2200);
  await page.locator('.wb-team-trigger').click();
  await sleep(400);
  console.log('catalog',await page.locator('.agent-card').evaluateAll(cards=>cards.filter(c=>c.dataset.agent.startsWith('compat:')).map(c=>[c.dataset.agent,c.dataset.removed,c.querySelector('.agent-model-select').value])));
  const selected=await page.locator('.agent-card:has(.agent-check:checked)').evaluateAll(cards=>cards.filter(c=>c.dataset.removed!=='1').map(c=>[c.dataset.agent,c.querySelector('.agent-model-select').value]));
  console.log('Selected',selected);
  const shot=async n=>page.screenshot({path:path.join(dir,n+'.png'),scale:'css'});
  await shot('team');
  assert.equal(selected.length,2);
  assert.ok(selected.every(([provider,model])=>model && provider.startsWith('compat:')));
  await page.keyboard.press('Escape');
  const input=page.locator('#agents-input');
  await input.fill('/hre qe compare');
  await shot('command');
  const response=page.waitForResponse(r=>r.url().endsWith('/api/rust-agent-team'),{timeout:100000});
  await page.locator('#agents-send-btn').click();
  let finished=false;
  const stream=response.then(r=>r.text()).catch(err=>{console.log('Stream',err.message.slice(0,100));return '';}).finally(()=>finished=true);
  stream.catch(()=>{});
  const approvals=[];
  let active=false;
  for(let i=0;i<290 && !finished;i++){
   const panel=page.locator('#approval-modal');
   if(await panel.isVisible()){
    const text=await page.locator('#approval-content').innerText();
    if(text){
     const allow=/^hre:qe\b/.test(text) && approvals.length < 4;
     await shot('approval');
     console.log('Approval',allow,text.slice(0,120));
     approvals.push({text,allow});
     await panel.locator(allow?'#approve-action':'#deny-action').click();
    }
   }
   if(!active && await page.locator('#agents-log .hre-preview').count()){
    await shot('running'); active=true;
   }
   await sleep(350);
  }
  if(!finished)throw Error('Timeout');
  const raw=await stream;
  const folder=path.join(dir,'data','conversation-events');
  const frames=raw?raw.split('\n').filter(l=>l.trim()).map(l=>JSON.parse(l)):
    fs.readdirSync(folder,{recursive:true}).map(f=>path.join(folder,f)).filter(f=>fs.statSync(f).isFile())
      .flatMap(f=>fs.readFileSync(f,'utf8').trim().split('\n').map(l=>JSON.parse(l).event));
  const models=frames.filter(f=>f.event?.type==='agent_spawned').map(({event:{agent:a}})=>({id:a.id,role:a.role.label,model:a.model.model}));
  const calls=frames.filter(f=>f.type==='tool_done').map(f=>({agent:f.agentId,tool:f.tool,input:f.input,summary:f.summary,error:f.error,blocked:f.blocked}));
  const events=frames.filter(f=>f.type==='hre_preview');
  const result=frames.find(f=>f.type==='done')?.result;
  console.log(models,calls.map(c=>[c.agent,c.summary]).slice(0,12),result?.response?.slice(0,650),frames.find(f=>f.type==='error')?.error);
  fs.writeFileSync(path.join(dir,'trace.json'),JSON.stringify({selected,models,calls,events,approvals,summary:result?.response,interpretation:result?.hreInterpretation},null,2));
  await sleep(1300);
  await shot('result');
  await page.locator('.wb-team-trigger').click();
  await sleep(500);
  await shot('models');
  await page.keyboard.press('Escape');
  const log=page.locator('#agents-log');
  await log.locator('.hre-preview').first().scrollIntoViewIfNeeded({timeout:3000});
  await sleep(400);
  await shot('curves');
  const outputs=events.filter(e=>e.phase==='done' && e.qe);
  assert.ok(outputs.some(e=>e.qe.cutoff===50)&&outputs.some(e=>e.qe.cutoff===60));
  assert.ok(new Set(calls.filter(c=>c.summary==='MCP hre.qe'&&!c.error&&!c.blocked).map(c=>c.agent)).size>=2);
  assert.ok((await log.innerText()).includes('ΔE'));
  assert.ok((await log.innerText()).includes('0.00011825'));
  assert.equal(calls.filter(c=>c.error||c.blocked).length,0);
  assert.ok(await log.locator('.hre-preview svg').count()>=2);
  console.log('PASS');
 }catch(e){
  if(page)await page.screenshot({path:path.join(dir,'failed.png'),scale:'css'}).catch(()=>{});
  throw e;
 }finally{if(browser)await browser.close();app.kill();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
