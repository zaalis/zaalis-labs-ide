'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createEngine } = require('../src/hre/engine');
async function benchmark() {
  const root = path.resolve(__dirname, '..');
  const output = path.join(root, 'docs', 'hre-evidence');
  fs.mkdirSync(output, { recursive: true });
  const engine = createEngine({ root, dataDir: path.join(root, '.tmp'), user: 'benchmark' });
  const results = [];
  for (const name of ['atom', 'radial', 'symbolic', 'molecule', 'vibration', 'status']) {
    const record = await engine.run(name);
    results.push(record);
    console.log(name, record.id, record.result.checks || '');
  }
  const [atom, radial, symbolic, molecule, vibration] = results.map(r => r.result);
  assert.ok(atom.checks.ionization.within_tolerance && atom.checks.Lyman_alpha.within_tolerance);
  assert.ok(radial.checks.ionization.within_tolerance && symbolic.verified);
  assert.equal(molecule.formula, 'H2');
  assert.ok(Math.abs(vibration.measured_simulation_period_fs - vibration.theoretical_period_fs) < 0.1);
  const repeat = await engine.run('repeat', {id:results[0].id});
  assert.ok(repeat.repeat.identical);
  fs.writeFileSync(path.join(output, 'calculations.json'), JSON.stringify([...results, repeat], null, 2));
}
benchmark().catch(error => { console.error(error); process.exitCode = 1; });
