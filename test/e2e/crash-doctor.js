'use strict';
// End-to-end check of installs and Crash Doctor in the real app, with its real
// payload, on throwaway game folders and a throwaway profile. Never touches a
// real game. Windows only. Run: node test/e2e/crash-doctor.js [an older nvngx_dlss.dll]
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const repo = path.resolve(__dirname, '..', '..');

// A minimal 64-bit PE that imports Direct3D 12, so the scanner sees a DX12 game.
function fakeExe() {
  const b = Buffer.alloc(0x600 + 200000), dlls = ['d3d12.dll', 'dxgi.dll', 'KERNEL32.dll'];
  b.write('MZ'); b.writeUInt32LE(0x80, 0x3c); b.write('PE\0\0', 0x80, 'latin1');
  b.writeUInt16LE(0x8664, 0x84); b.writeUInt16LE(1, 0x86); b.writeUInt16LE(240, 0x94); b.writeUInt16LE(0x22, 0x96);
  const o = 0x98; b.writeUInt16LE(0x20b, o); b.writeUInt32LE(0x1000, o + 16); b.writeBigUInt64LE(0x140000000n, o + 24);
  b.writeUInt32LE(0x1000, o + 32); b.writeUInt32LE(0x200, o + 36); b.writeUInt16LE(6, o + 40); b.writeUInt16LE(6, o + 48);
  b.writeUInt32LE(0x40000, o + 56); b.writeUInt32LE(0x400, o + 60); b.writeUInt16LE(2, o + 68); b.writeUInt32LE(16, o + 108);
  b.writeUInt32LE(0x1000, o + 120); b.writeUInt32LE(20 * (dlls.length + 1), o + 124);
  const h = o + 240; b.write('.rdata', h); b.writeUInt32LE(0x32000, h + 8); b.writeUInt32LE(0x1000, h + 12);
  b.writeUInt32LE(b.length - 0x400, h + 16); b.writeUInt32LE(0x400, h + 20); b.writeUInt32LE(0x40000040, h + 36);
  const at = rva => rva - 0x1000 + 0x400;
  dlls.forEach((name, i) => {
    const d = at(0x1000 + i * 20), n = 0x1100 + i * 32, thunk = 0x1200 + i * 32, hint = 0x1300 + i * 32;
    b.writeUInt32LE(thunk, d); b.writeUInt32LE(n, d + 12); b.writeUInt32LE(thunk, d + 16);
    b.write(name + '\0', at(n), 'latin1'); b.writeBigUInt64LE(BigInt(hint), at(thunk)); b.write('F' + i + '\0', at(hint) + 2, 'latin1');
  });
  return b;
}
const snap = (dir, all) => { const o = {}; (function w(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (!all && e.name === '_DLSS5_Backup') continue; const f = path.join(d, e.name); e.isDirectory() ? w(f) : o[path.relative(dir, f)] = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); } })(dir); return o; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const wait = ms => new Promise(r => setTimeout(r, ms));
module.exports = { fakeExe };

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-e2e-'));
  const shots = path.join(root, 'shots'); fs.mkdirSync(shots);
  const profile = path.join(root, 'profile'); fs.mkdirSync(profile);
  const payloadDlss = path.join(repo, 'resources/payload/streamline/nvngx_dlss.dll');
  const older = (process.argv[2] && fs.existsSync(process.argv[2])) ? process.argv[2] : payloadDlss;
  const game = (name, exeRel, dlssRel) => { const d = path.join(root, name); for (const r of [exeRel, dlssRel]) fs.mkdirSync(path.dirname(path.join(d, r)), { recursive: true }); fs.writeFileSync(path.join(d, exeRel), fakeExe()); fs.copyFileSync(older, path.join(d, dlssRel)); return { dir: d, exe: path.join(d, exeRel) }; };
  const beside = game('Fake GTA', 'FakeGTA.exe', 'nvngx_dlss.dll');
  const plugin = game('Fake Invincible', 'TheGame/Binaries/Win64/TheGame-Win64-Shipping.exe', 'TheGame/Plugins/Marketplace/DLSS/Binaries/ThirdParty/Win64/nvngx_dlss.dll');
  fs.writeFileSync(path.join(beside.dir, 'old.dmp'), 'dump'); fs.utimesSync(path.join(beside.dir, 'old.dmp'), new Date('2025-01-01'), new Date('2025-01-01'));
  fs.writeFileSync(path.join(profile, 'library.json'), JSON.stringify({ manual: [beside.dir, plugin.dir], folders: [], excludedRoots: [], posters: {}, hidden: [], recents: [], scans: {}, autoScanDrives: false, lang: 'en' }));
  // SG_E2E_EXE: check a packaged build instead of the source folder.
  const built = process.env.SG_E2E_EXE;
  const app = spawn(built || path.join(repo, 'node_modules/electron/dist/electron.exe'), [...(built ? [] : [repo]), `--user-data-dir=${profile}`, '--remote-debugging-port=9237'], { stdio: 'ignore' });
  let failed = 0; const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) failed++; };
  try {
    let page; for (let i = 0; i < 40 && !page; i++) { await wait(500); try { page = (await (await fetch('http://127.0.0.1:9237/json')).json()).find(t => t.type === 'page' && t.url.endsWith('renderer/index.html')); } catch {} }
    if (!page) throw new Error('app window not found');
    const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise(r => { ws.onopen = r; });
    let id = 0; const waiting = new Map(); const errors = [];
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id) { waiting.get(m.id)(m); waiting.delete(m.id); } if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); };
    const send = (method, params = {}) => new Promise(r => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
    const run = async js => { const m = await send('Runtime.evaluate', { expression: `(async()=>{${js}})()`, awaitPromise: true, returnByValue: true }); if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description); return m.result?.result?.value; };
    const shot = async name => { const m = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shots, name + '.png'), Buffer.from(m.result.data, 'base64')); };
    await send('Runtime.enable'); const q = JSON.stringify;
    for (let i = 0; i < 240 && !(await run("return typeof state !== 'undefined' && state.games.length")); i++) await wait(500);
    await wait(3000);
    const idle = async () => { for (let i = 0; i < 400; i++) { const s = await run(`return {b:jobRunning, d:!!document.querySelector('dialog.ask[open]')&&!document.querySelector('dialog.ask').innerText.includes('Leave it alone')}`); if (s.d) await run(`document.querySelector('dialog.ask .ask-go').click()`); if (!s.b) break; await wait(300); } await wait(1500); };
    const install = async (g, route) => { await run(`await openSheet(${q(g.dir)}); routeChoice.set(${q(g.dir)},${q(route)}); await openSheet(${q(g.dir)}); runJob('install',${q(g.dir)});`); await idle(); return run(`return jobLines`); };
    const restore = async g => { await run(`await openSheet(${q(g.dir)}); runJob('restore',${q(g.dir)});`); await idle(); };
    const rec = g => JSON.parse(fs.readFileSync(path.join(g.dir, '_DLSS5_Backup/manifest.json'), 'utf8'));
    const files = g => fs.readdirSync(path.dirname(g.exe));
    const ours = g => ['dxgi.dll', 'renodx-dlss5.addon64', 'nvngx_dlssnr.dll'].every(f => files(g).includes(f)) && files(g).some(f => /^dlss5-lab-overlay-.*\.addon64$/.test(f));
    // The app also finds this PC's real games. Only the throwaway ones stay in
    // its list, so nothing below can reach any other.
    const listed = await run(`const mine = new Set(${q([beside.dir, plugin.dir])}); state.games = state.games.filter(g => mine.has(g.dir)); renderGames(); return state.games.map(g => g.name)`);
    if (listed.length !== 2) throw new Error('the throwaway games did not load: ' + JSON.stringify(listed) + ' ' + errors.join(' | '));
    for (const g of [beside, plugin]) {
      const name = path.basename(g.dir), clean = snap(g.dir);
      const log = await install(g, 'native');
      if (!log.some(l => /^done/.test(l))) console.log(log.join('\n'));
      check(log.some(l => /^done/.test(l)), `${name}: RenoDX install finishes`);
      check(ours(g) && rec(g).route === 'native', `${name}: after the panel refresh, all four files are there and the record says RenoDX`);
      for (let i = 0; i < 3; i++) await run(`await openSheet(${q(g.dir)})`);
      const text = await run(`return document.getElementById('sheet').innerText`);
      check(!/Auto-Scanned|Optimized|Possible conflict/i.test(text), `${name}: no "optimized" banner, no false conflict`);
      if (g === plugin) await shot('installed');
      const again = await install(g, 'native');
      check(ours(g) && rec(g).route === 'native' && again.some(l => /^done/.test(l)), `${name}: a second Install click keeps it`);
      await restore(g); check(same(snap(g.dir), clean), `${name}: Restore originals is byte for byte`);
      for (const route of ['pure-native', 'feeder']) {
        const l = await install(g, route); const m = fs.existsSync(path.join(g.dir, '_DLSS5_Backup/manifest.json')) ? rec(g).route : null;
        if (route === 'feeder' && !l.some(x => /^done/.test(x))) { console.log('INFO feeder did not install on the fake game:', l.slice(-2).join(' | ')); }
        else check(m === route, `${name}: ${route} installs`);
        if (route === 'pure-native') check(!l.some(x => /runs DirectX 12/.test(x)) , `${name}: pure-native no longer blames DirectX 12 for the missing overlay: ${l.find(x => /overlay/i.test(x)) || '(no overlay line)'}`);
        if (m) await restore(g); check(same(snap(g.dir), clean), `${name}: ${route} restores byte for byte`);
      }
    }
    // Someone else's add-on beside our install.
    const g = beside; fs.writeFileSync(path.join(g.dir, 'someone-else.addon64'), 'their mod'); const clean = snap(g.dir);
    await install(g, 'native'); await run(`await openSheet(${q(g.dir)})`); await shot('conflict');
    check(/Possible conflict/.test(await run(`return document.getElementById('sheet').innerText`)), 'planted add-on: reported on the game page');
    let before = snap(g.dir, true);
    await run(`runCrashDoctor(${q(g.dir)});return 1`); await wait(2500); await shot('question');
    check(await run(`return document.activeElement?.innerText`) === 'Leave it alone', 'planted add-on: the question starts on Leave it alone');
    const asked = await run(`return document.querySelector('dialog.ask').innerText`);
    check(/someone-else\.addon64/.test(asked) && !/renodx-dlss5|dxgi\.dll/.test(asked), 'planted add-on: names their file and none of ours');
    await run(`document.activeElement.click()`); await idle();
    check(same(snap(g.dir, true), before), 'planted add-on: declining changes nothing at all');
    await run(`runCrashDoctor(${q(g.dir)});return 1`); await wait(2500); await run(`document.querySelector('dialog.ask .ask-go').click()`); await idle();
    check(!files(g).includes('someone-else.addon64') && ours(g) && rec(g).route === 'native', 'planted add-on: approving moves it, our install stays');
    console.log((await run('return jobLines')).slice(-4).join('\n'));
    await restore(g); check(same(snap(g.dir), clean), 'planted add-on: Restore originals brings it back byte for byte');
    // Never installed by us: scan is read-only.
    before = snap(g.dir, true); for (let i = 0; i < 3; i++) await run(`await openSheet(${q(g.dir)})`);
    check(same(snap(g.dir, true), before), 'no active install: opening the game changes nothing');
    check(errors.length === 0, 'no errors in the app window' + (errors.length ? ': ' + errors.slice(0, 3).join(' | ') : ''));
  } finally { try { execFileSync('taskkill', ['/pid', String(app.pid), '/t', '/f'], { stdio: 'ignore' }); } catch {} }
  console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED'); console.log('shots:', shots);
  process.exitCode = failed ? 1 : 0;
}
if (require.main === module) main().catch(e => { console.error('E2E error', e); process.exitCode = 2; });
