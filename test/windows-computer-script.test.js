'use strict';
// The PowerShell side of the PC control. Anywhere PowerShell exists, the real
// scripts are parsed, their C# is compiled as C# 5 (what Windows PowerShell 5.1
// ships), and the bridge runs with a pretend user32 that notes every gesture.
// ZAALIS_PWSH may name another PowerShell.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFile } = require('node:child_process');
const { BRIDGE_SCRIPT, OVERLAY_SCRIPT } = require('../src/runtime/windows-computer');

const shell = process.env.ZAALIS_PWSH || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh');
const env = { ...process.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1', POWERSHELL_TELEMETRY_OPTOUT: '1' };
const skip = spawnSync(shell, ['-NoProfile', '-Command', 'exit 0'], { env }).status === 0 ? false : 'no PowerShell here';
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-pwsh-'));
test.after(() => fs.rmSync(folder, { recursive: true, force: true }));
const put = (name, text) => { const file = path.join(folder, name); fs.writeFileSync(file, '\uFEFF' + text); return file; };
const pwsh = (file, more = {}) => new Promise((resolve) => execFile(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { env: { ...env, ...more }, timeout: 60000 }, (error, stdout, stderr) => resolve({ error, stdout, stderr })));
const cSharp = (script) => [...script.matchAll(/Add-Type(?: -ReferencedAssemblies System\.Drawing -TypeDefinition)? @'\n([\s\S]*?)\n'@/g)].map((match) => match[1]);

test('both scripts are valid PowerShell and use nothing newer than 5.1', { skip }, async () => {
  for (const [name, script] of [['bridge', BRIDGE_SCRIPT], ['overlay', OVERLAY_SCRIPT]]) {
    const { stdout, stderr } = await pwsh(put('parse.ps1', `$errors = $null; $tokens = $null
[void][Management.Automation.Language.Parser]::ParseFile('${put(`${name}.ps1`, script).replace(/'/g, "''")}', [ref]$tokens, [ref]$errors)
foreach ($e in $errors) { "$($e.Extent.StartLineNumber): $($e.Message)" }
foreach ($t in $tokens) { if (@('QuestionQuestion','QuestionQuestionEquals','QuestionDot','QuestionLBracket','QuestionMark','AndAnd','OrOr') -contains [string]$t.Kind) { "$($t.Extent.StartLineNumber): PowerShell 7 only: $($t.Text)" } }
'parsed'`));
    assert.equal(stdout.trim(), 'parsed', `${name}: ${stdout}${stderr}`);
  }
});

test('only the user\u2019s own Escape stops the work, and the pointer stays out of captures', () => {
  // 0x10 is LLKHF_INJECTED: what the assistant types must reach the application.
  assert.match(OVERLAY_SCRIPT, /== 0x1B && \(Marshal\.ReadInt32\(data, 8\) & 0x10\) == 0/);
  assert.equal(OVERLAY_SCRIPT.match(/::HideFromCapture\(/g).length, 3);
  // Passed on the command line: Windows allows 32 767 characters.
  assert.ok(OVERLAY_SCRIPT.length < 31000);
});

test('the C# of both scripts compiles', { skip }, async () => {
  // System.Drawing exists on Windows only: elsewhere its shape is enough.
  const drawing = process.platform === 'win32' ? '' : `namespace System.Drawing { public struct Color { public byte R, G, B; }
public class Bitmap : System.IDisposable { public Bitmap(int w, int h) {} public Color GetPixel(int x, int y) { return new Color(); } public void Dispose() {} }
public class Graphics : System.IDisposable { public Drawing2D.InterpolationMode InterpolationMode; public static Graphics FromImage(Bitmap b) { return null; } public void DrawImage(Bitmap b, int x, int y, int w, int h) {} public void Dispose() {} } }
namespace System.Drawing.Drawing2D { public enum InterpolationMode { HighQualityBilinear } }`;
  const sources = [...cSharp(BRIDGE_SCRIPT), ...cSharp(OVERLAY_SCRIPT)]; assert.equal(sources.length, 2);
  for (const source of sources) {
    const options = process.platform === 'win32' ? '-ReferencedAssemblies System.Drawing' : "-CompilerOptions '-langversion:5' -IgnoreWarnings -WarningAction SilentlyContinue";
    const { stdout, stderr } = await pwsh(put('compile.ps1', `$ErrorActionPreference = 'Stop'\nAdd-Type ${options} -TypeDefinition @'\n${source}\n${drawing}\n'@\n'compiled'`));
    assert.equal(stdout.trim(), 'compiled', stdout + stderr);
  }
});

// The bridge with a pretend Windows: gestures go to a file, one per line.
const FAKE = `using System; using System.IO; using System.Collections.Generic;
public struct ZaalisRect { public int Left; public int Top; public int Right; public int Bottom; }
public static class ZaalisInput {
  static string E(string n) { return Environment.GetEnvironmentVariable(n) ?? ""; }
  static void Log(string t) { File.AppendAllText(E("FAKE_LOG"), t + "\\n"); }
  public static bool SetCursorPos(int x, int y) { if (E("FAKE_LOCKED") == "1") return false; Log("at " + x + "," + y); return true; }
  public static uint ProcessAt(int x, int y) { return x >= 500 && x <= 600 ? 77u : 5u; }
  public static bool Unreachable(uint pid) { return pid == 5 && E("FAKE_ADMIN") == "1"; }
  public static bool ForegroundUnreachable() { return E("FAKE_ADMIN") == "1"; }
  public static void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e) { Log("mouse " + f); }
  public static void Press(ushort[] m, bool up) { if (m.Length > 0) Log((up ? "up " : "down ") + string.Join("+", m)); }
  public static void Chord(ushort[] m, ushort vk, int n) { if (E("FAKE_LOCKED") == "1") throw new InvalidOperationException("desktop-locked"); Log("key " + string.Join("+", m) + (m.Length > 0 ? "+" : "") + vk + " x" + n); }
  public static void Hold(ushort[] m, ushort vk, int ms) { Log("hold " + vk + " " + ms); }
  public static void Wheel(int n, bool h) { Log("wheel " + n + (h ? " h" : "")); }
  public static int TypeText(string t) { Log("type " + t.Length); return t.Length; }
  public static int ReleaseAll() { Log("release"); return 2; }
  public static bool FocusIsPasswordEdit() { return E("FAKE_PASSWORD") == "1"; }
  public static short VkKeyScanW(char c) { return char.IsLetter(c) ? (short)(char.ToUpper(c) + (char.IsUpper(c) ? 256 : 0)) : (short)-1; }
  public static IntPtr GetForegroundWindow() { return IntPtr.Zero; }
}`;
const pretend = () => {
  const start = BRIDGE_SCRIPT.indexOf('Add-Type -ReferencedAssemblies'), end = BRIDGE_SCRIPT.indexOf("\n'@", start) + 3;
  // Captures need the real System.Drawing: that part is only parsed and compiled above.
  const looking = BRIDGE_SCRIPT.indexOf("if ($a.action -eq 'observe' -or"), after = BRIDGE_SCRIPT.indexOf("Result @{ok=$false;error=('unsupported-action");
  assert.ok(start > 0 && looking > end && after > looking);
  return (BRIDGE_SCRIPT.slice(0, start) + `Add-Type -TypeDefinition @'\n${FAKE}\n'@` + BRIDGE_SCRIPT.slice(end, looking) + BRIDGE_SCRIPT.slice(after)).replace(/^Add-Type -AssemblyName System\.(Drawing|Windows\.Forms)$/gm, '');
};
let count = 0;
async function act(action, more = {}) {
  const log = path.join(folder, `log-${++count}`), file = path.join(folder, 'pretend.ps1');
  if (!fs.existsSync(file)) put('pretend.ps1', pretend());
  const payload = Buffer.from(JSON.stringify(action)).toString('base64'), extra = { FAKE_LOG: log, ZAALIS_OVERLAY_PID: '77', ...more };
  if (payload.length > 30000) fs.writeFileSync(extra.ZAALIS_COMPUTER_ACTION_FILE = `${log}.txt`, payload); else extra.ZAALIS_COMPUTER_ACTION = payload;
  const { stdout, stderr } = await pwsh(file, extra);
  assert.ok(stdout.trim().startsWith('{'), stdout + stderr);
  return { ...JSON.parse(stdout), log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
}

test('the gestures reach Windows in order, and refusals say why', { skip: skip || (process.platform === 'win32' && 'covered by the real bridge') }, async () => {
  await act({ action: 'release' }); // writes the shared script once
  const [click, batch, stopBar, stepOnBar, admin, adminType, locked, lockedKey, long, unknown, password, drag, path_] = await Promise.all([
    act({ action: 'click', x: 10, y: 20, modifiers: ['ctrl'] }),
    act({ action: 'batch', actions: [{ action: 'click', x: 1, y: 2 }, { action: 'type', text: 'été' }, { action: 'wait', seconds: 0.05 }, { action: 'key', key: 'S', modifiers: ['ctrl'] }] }),
    act({ action: 'click', x: 550, y: 9 }),
    act({ action: 'batch', actions: [{ action: 'move', x: 1, y: 2 }, { action: 'click', x: 550, y: 9 }, { action: 'type', text: 'x' }] }),
    act({ action: 'click', x: 10, y: 20 }, { FAKE_ADMIN: '1' }),
    act({ action: 'type', text: 'x' }, { FAKE_ADMIN: '1' }),
    act({ action: 'scroll', x: 10, y: 20, dx: 0, dy: 3 }, { FAKE_LOCKED: '1' }),
    act({ action: 'key', key: 'enter', modifiers: [] }, { FAKE_LOCKED: '1' }),
    act({ action: 'type', text: 'é'.repeat(20000) }),
    act({ action: 'key', key: 'nimporte', modifiers: [] }),
    act({ action: 'batch', actions: [{ action: 'key', key: 'v', modifiers: ['ctrl'] }] }, { FAKE_PASSWORD: '1' }),
    act({ action: 'drag', x: 0, y: 0, to_x: 160, to_y: 32, duration: 0.05 }),
    act({ action: 'activate_app', path: 'C:\\x & echo y.exe' }),
  ]);
  assert.equal(click.error, undefined);
  assert.deepEqual([click.ok, click.log], [true, ['at 10,20', 'down 17', 'mouse 2', 'mouse 4', 'up 17']]);
  assert.deepEqual([batch.ok, batch.steps.length, batch.log], [true, 4, ['at 1,2', 'mouse 2', 'mouse 4', 'type 3', 'key 17+83 x1']]);
  assert.deepEqual([stopBar.error, stopBar.log], ['stop-button', []]);
  assert.deepEqual([stepOnBar.ok, stepOnBar.steps.map((step) => step.error || 'ok'), stepOnBar.log], [false, ['ok', 'stop-button'], ['at 1,2']]);
  for (const refused of [admin, adminType]) assert.deepEqual([refused.error, refused.log], ['elevated-window', []]);
  for (const refused of [locked, lockedKey]) assert.deepEqual([refused.ok, refused.error, refused.log], [false, 'desktop-locked', []]);
  assert.deepEqual([long.ok, long.typed], [true, 20000]);
  assert.match(unknown.error, /^unknown-key/);
  assert.equal(password.steps[0].error, 'password-field');
  assert.deepEqual([drag.log[0], drag.log[1], drag.log.at(-2), drag.log.at(-1), drag.log.length], ['at 0,0', 'mouse 2', 'at 160,32', 'mouse 4', 19]);
  assert.equal(path_.ok, false); assert.equal(path_.log.length, 0);
});
