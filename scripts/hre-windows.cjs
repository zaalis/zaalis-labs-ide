'use strict';
// Live packaged run with a disposable local account. Requires llama-server on port 18479.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const base = path.resolve(__dirname, '..');
const exe = path.join(base, 'native/dist/zaalis-server.exe');
const url = 'http://127.0.0.1:31987';
async function main() {
  fs.mkdirSync(path.join(base, '.tmp'), { recursive:true });
  const dir = fs.mkdtempSync(path.join(base, '.tmp/hre-packaged-'));
  const root = path.join(dir,'project');
  fs.mkdirSync(root);
  const child = spawn(exe, [], { cwd:path.dirname(exe), windowsHide:true, stdio:['ignore','ignore','pipe'],
    env:{ ...process.env, ZAALIS_DATA_DIR:dir, ZAALIS_PORT:'31987', ZAALIS_RUST_CORE:'on' } });
  child.stderr.on('data', data => process.stderr.write(data));
  try {
    let cookie = '';
    for (let i=0; i<100; i++) {
      if (child.exitCode !== null) throw Error('Server exited');
      try { if ((await fetch(url)).ok) break; } catch {}
      await new Promise(resolve => setTimeout(resolve,100));
    }
    const post = async (endpoint, data, method='POST') => {
      const response = await fetch(url+'/api/'+endpoint,{method,headers:{cookie,'content-type':'application/json'},
        body:JSON.stringify(data),signal:AbortSignal.timeout(90000)});
      if (!response.ok) throw Error(endpoint+' '+response.status+' '+await response.text());
      return response;
    };
    cookie = (await post('auth/register',{email:'hre@example.invalid',password:crypto.randomUUID()})).headers.get('set-cookie').split(';')[0];
    await post('compat/keys',{baseUrls:{lmstudio:'http://127.0.0.1:18479/v1'}},'PUT');
    assert.match(await (await fetch(url+'/script/commands.js')).text(), /SLASH_HANDLERS.hre/);
    const team = ['worker_0_local','worker_1_local','lead'].map(name=>({role:{name,label:name,instructions:'',mutating:false},
      permissions:{mode:'read-only'},model:{provider:'compat:lmstudio',model:'qwen3'}}));
    const message = '/hre Compare hydrogen ionization by atom and radial. Each worker uses only its assigned MCP method once. Lead: use the two numeric receipts directly, no additional tools. Return energy in eV, error in ppm and experiment id per calculation. /no_think';
    const response = await post('rust-agent-team',{root,team,message,permissionMode:'read-only',language:'en',stream:true,conversationId:crypto.randomUUID()});
    const frames = [];
    let buffer = '';
    const decoder = new TextDecoder();
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk,{stream:true});
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines.filter(l=>l.trim())) {
        const e = JSON.parse(line);
        if (e.type === 'error') throw Error(e.error);
        if (e.type === 'permission_required') {
          const allow = /^hre:(atom|radial|symbolic)$/.test(e.target);
          await post('rust-core/decision',{sessionId:e.sessionId,requestId:e.requestId,kind:'permission',allow,scope:'once'});
        }
        if (e.type === 'hre_preview') console.log(e.phase,e.name,e.error || e.id);
        if (e.type === 'tool_started') console.log(e.tool,e.input?.tool);
        if (e.type === 'rust_event' && e.event.type === 'agent_failed') console.log(e.event.error);
        if (['hre_preview','done','tool_done'].includes(e.type)) frames.push(e);
      }
    }
    const result = frames.at(-1)?.result;
    console.log(dir,result?.error || result?.response?.slice(-540));
    fs.writeFileSync(path.join(dir,'frames.json'), JSON.stringify({message,frames},null,2));
    assert.ok(result?.hre?.some(e=>e.name==='atom') && result.hre.some(e=>e.name==='radial'));
    assert.ok(new Set(frames.filter(e=>e.type==='tool_done' && e.tool==='mcp' && !e.error && !e.blocked).map(e=>e.agentId)).size >= 2);
    for(const entry of result.hre) assert.ok(result.response.includes(entry.id));
  } finally { child.kill(); }
}
main().catch(e=>{ console.error(e); process.exitCode=1; });
