'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { open, rpc, scienceTeam } = require('../src/hre/session');
const { createEngine } = require('../src/hre/engine');
function options(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hre-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, dataDir: root, user: 'test', signal: new AbortController().signal, port: 3000 };
}
test('HRE team separates criticism and preserves models, roles and permissions', () => {
  for (let count = 2; count <= 12; count++) {
    const input = Array.from({ length: count }, (_, i) => ({ role: { name: i ? 'worker' + i : 'lead' },
      model: { model: String(i) }, permissions: { mode: 'read-only' } }));
    const team = scienceTeam(input);
    assert.equal(team.at(-1).depends_on.length, count - 1);
    assert.match(team.map(a => a.role.instructions).join(' '), /réfuter/);
    if (count > 2) assert.equal(team.at(-2).depends_on.length, count - 2);
    for (const [i, a] of team.entries()) {
      assert.equal(a.model, input.find(b => b.role.name === a.role.name).model);
      assert.equal(a.permissions.mode, 'read-only');
      assert.ok(a.depends_on.every(name => team.slice(0, i).some(b => b.role.name === name)));
    }
  }
});
test('MCP token expires, no arbitrary Python or path through arguments', async t => {
  const s = open(options(t));
  const call = (name, args) => rpc(s.server.token, { method: 'tools/call', params: { name, arguments: args } });
  assert.equal(await rpc('invalid', {}), null);
  for (const [name,args] of [['eval', {}], ['atom', { upper: 101 }], ['read', {id:'../secret'}],
    ['convert', {value: 1, from:'exec()',to:'m'}], ['pdf',{page:1}], ['search', {query:'test',catalog:'http://localhost'}]]) {
    assert.equal((await call(name, args)).result.isError, true);
  }
  s.close();
  assert.equal(await call('atom', {}), null);
});
test('HRE cancellation before launch', async t => {
  const engine = createEngine({ ...options(t), signal: AbortSignal.abort() });
  await assert.rejects(engine.run('atom'), /abort/i);
});
test('QE study assigns distinct cutoffs and rejects incomplete or incompatible results', () => {
  const { comparison } = require('../src/hre/session');
  const team = scienceTeam(['a','lead'].map(name=>({role:{name}})), 'qe compare');
  assert.match(team[0].role.instructions, /"cutoff_ry":50/);
  assert.match(team[1].role.instructions, /"cutoff_ry":60/);
  const runs = require('../docs/hre-evidence/qe/runs.json');
  const receipts = runs.slice(0,2).map(({result:r})=>({qe:{cutoff:r.cutoff_ry,cell:r.cell_bohr,
    distance:r.distance_pm,energy:r.energy_Ry,program:r.program,pseudo:r.pseudo_sha256}}));
  assert.match(comparison(receipts,false,'qe compare'), /0\.00011825/);
  assert.match(comparison(receipts.slice(1),false,'qe compare'), /incomplète/);
  receipts[0].qe.cell = 22;
  assert.match(comparison(receipts,false,'qe compare'), /incomplète/);
});
test('QE actual SCF accepts canonical integer strings only and preserves raw output', {skip:!process.env.HRE_TEST_QE}, async t=>{
  const engine=createEngine(options(t));
  for(const cutoff_ry of ['1000','50.0','50 Ry','-5','0','001','1e2']) {
    await assert.rejects(engine.run('qe',{cutoff_ry}),/invalide/);
  }
  const record=await engine.run('qe',{distance_pm:'74',cutoff_ry:'50',cell_bohr:'20'});
  assert.equal(record.args.cutoff_ry,50);
  assert.match(record.result.stdout,/JOB DONE\./);
  assert.match(record.result.stdout,/convergence has been achieved/);
  assert.ok(Math.abs(record.result.energy_Ry+2.33296373)<1e-6);
});
test('HRE comparison runs both solvers independently before synthesis', () => {
  const team = scienceTeam(['a','b','lead'].map(name => ({role:{name}})), 'Ionisation atom radial');
  assert.deepEqual(team.map(a => a.depends_on), [[], [], ['a','b']]);
  assert.match(team[0].role.instructions, /tool=atom/);
  assert.match(team[1].role.instructions, /tool=radial/);
  assert.match(team[2].role.instructions, /réfuter/);
});
test('HRE scientific validation, actual Python', { skip: !process.env.HRE_TEST_SCIENCE }, async t => {
  const opt = options(t);
  const lab = open(opt);
  const reply = await rpc(lab.server.token, {method:'tools/call', params:{name:'atom',arguments:null}});
  assert.match(reply.result.content[0].text, /HRE success/);
  assert.equal(lab.receipts.length, 1);
  lab.close();
  const events = [];
  const e = createEngine({ ...opt, emit: event => events.push(event) });
  const a = await e.run('atom');
  assert.equal((await e.run('notebook', {id:a.id})).nbformat, 4);
  assert.ok(a.result.checks.ionization.within_tolerance && a.result.checks.Lyman_alpha.within_tolerance);
  assert.equal(a.result.checks.Lyman_alpha.reference, 121.566824);
  const radial = (await e.run('radial')).result;
  const report = require('../src/hre/session').comparison([{name:'atom', checks:a.result.checks}, {name:'radial', checks:radial.checks}], false);
  assert.match(report, /Hydrogène.*¹H/s);
  assert.match(report, /0\.000339940/);
  assert.ok(radial.checks.ionization.within_tolerance);
  assert.ok(Math.abs(radial.integral - 1) < 1e-10);
  const errors = radial.grids_N_E1s_E2s_eV.map(row => Math.abs(row[1] + a.result.ionization_eV));
  assert.ok(errors[0] > errors[1]*3 && errors[1] > errors[2]*3);
  assert.ok(errors[0] / a.result.ionization_eV * 1e6 > 50);
  assert.ok((await e.run('symbolic')).result.verified);
  assert.equal((await e.run('molecule')).result.formula, 'H2');
  const vib = (await e.run('vibration')).result;
  assert.ok(Math.abs(vib.measured_simulation_period_fs - vib.theoretical_period_fs) < 0.1);
  assert.equal((await e.run('convert', {value:1,from:'m',to:'nm'})).result.value.toFixed(0), '1000000000');
  await assert.rejects(e.run('convert', {value:1,from:'s',to:'kg'}), /Dimensionality/);
  await assert.rejects(e.run('atom', { upper: 2, lower: 2 }), /lower/);
  assert.equal((await e.run('repeat', {id:a.id})).repeat.identical, true);
  assert.ok(events.some(event => event.plot?.points.length === 301));
  assert.equal((await createEngine({ ...opt, user: 'other' }).run('history')).length, 0);
  const file = path.join(e.directory, a.id + '.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('13.598433', '13.598434'));
  await assert.rejects(e.run('read', {id:a.id}), /Empreinte/);
});
