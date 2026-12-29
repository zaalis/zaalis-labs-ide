'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const out = path.join(root, 'docs/hre-evidence/qe');
const engine = require('../src/hre/engine').createEngine({root,dataDir:path.join(root,'.tmp'),user:'qe-benchmark'});
async function main(){
  fs.mkdirSync(out,{recursive:true});
  const runs=[];
  for(const [distance_pm,cutoff_ry,cell_bohr] of [[74,50,20],[74,60,20],[74,60,22],[64,60,20],[84,60,20]]){
    const r=await engine.run('qe',{distance_pm,cutoff_ry,cell_bohr});
    console.log(r.result.program, r.args,r.result.energy_Ry, r.result.plot.points.length);
    assert.ok(r.result.plot.points.length>1);
    fs.writeFileSync(path.join(out,[distance_pm,cutoff_ry,cell_bohr].join('-')+'.out'),r.result.stdout);
    runs.push(r);
  }
  const repeat=await engine.run('repeat',{id:runs[0].id});
  console.log(repeat.repeat);
  fs.writeFileSync(path.join(out,'runs.json'),JSON.stringify([...runs,repeat],null,2));
  const energies=runs.map(r=>r.result.energy_Ry);
  assert.ok(Math.abs(energies[0]-energies[1])<0.001 && Math.abs(energies[1]-energies[2])<0.001);
  assert.ok(energies[1]<energies[3] && energies[1]<energies[4]);
  assert.ok(Math.abs(energies[0]-repeat.result.energy_Ry)<1e-7);
}
main().catch(e=>{console.error(e);process.exitCode=1;});
