'use strict';
// Real backend switches with the real files, on throwaway folders (Windows).
// Each backend is installed, switched to Pure Native, and Restore must leave
// every file the player added since alone (#10). Needs the OptiScaler builds the
// app has downloaded. Run: node test/e2e/switch-restore.js [repo]
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const repo = path.resolve(process.argv[2] || path.join(__dirname, '../..')), r = p => require(path.join(repo, p));
const { fakeExe } = r('test/e2e/crash-doctor.js'), bm = r('src/core/backend-manager.js'), { scanSource, scanGame } = r('src/core/scan.js'), opti = r('src/core/optiscaler.js');
const payloadDir = path.join(repo, 'resources/payload'), source = scanSource(payloadDir);
source.payload = source.payload.map(f => f.name.toLowerCase() === 'nvngx_dlss.dll' ? { ...f, version: '999.0.0.0' } : f);
const setupName = fs.readdirSync(payloadDir).find(f => /^ReShade_Setup.*\.exe$/i.test(f));
const comps = path.join(process.env.APPDATA, 'SmarterGamers DLSS 5 Swapper', 'components');
const optiDir = v => { const d = fs.readdirSync(comps).find(n => n.startsWith('OptiScaler-' + v)); return d && path.join(comps, d); };
const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const snap = d => { const o = {}; (function w(x) { for (const e of fs.readdirSync(x, { withFileTypes: true })) { if (e.name === '_DLSS5_Backup') continue; const f = path.join(x, e.name); e.isDirectory() ? w(f) : o[path.relative(d, f)] = sha(f); } })(d); return o; };
const diff = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => a[k] !== b[k]);
let bad = 0; const check = (ok, what, more = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + what + (ok ? '' : '  ' + more)); if (!ok) bad++; };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-switch-'));
(async () => {
  console.log('version', r('package.json').version, 'payload ok', source.ok, 'reshade', setupName);
  for (const route of ['framegen', 'optiscaler', 'native', 'renodx', 'feeder']) {
    const dir = path.join(root, route), bin = path.join(dir, 'Bin'); fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'Game.exe'), fakeExe());
    fs.writeFileSync(path.join(bin, 'nvngx_dlss.dll'), Buffer.concat([fs.readFileSync(path.join(payloadDir, 'streamline/nvngx_dlss.dll')), Buffer.from('game')]));
    fs.writeFileSync(path.join(bin, 'sl.dlss_g.dll'), 'native');
    fs.writeFileSync(path.join(bin, 'ReShade.ini'), '[GENERAL]\r\nPresetPath=.\\ReShadePreset.ini\r\n; player v1\r\n');
    const start = snap(dir), base = { gameDir: dir, exePath: path.join(bin, 'Game.exe'), api: 'dxgi', apiLabel: 'DirectX 12', bitness: 64, source, hasNativeDlssg: true,
      reshadeSetup: path.join(payloadDir, setupName), companions: [], installReShade: true, addMissingDlss: true, upgradeReShade: true, reshadeProxy: 'dxgi' };
    const version = route === 'framegen' ? r('src/core/framegen.js').FG_RELEASE_VERSION : opti.RELEASE.version;
    const cfg = { ...base, route, optiVersion: version, optiRoot: optiDir(version) };
    try { await bm.install(cfg, () => {}); } catch (e) { check(false, route + ' installs', e.stack.split('\n').slice(0, 3).join(' | ')); continue; }
    const ours = diff(start, snap(dir)).filter(k => !(k in start));
    await bm.install({ ...base, route: 'pure-native' }, () => {});
    const left = diff(start, snap(dir)).filter(k => !/nvngx_dlss\.dll$/i.test(k));
    check(left.length === 0, `${route} (${ours.length} files added) -> Pure Native leaves nothing behind`, left.join(', '));
    // The player puts a file of their own at every path the old backend used, and tunes ReShade.ini.
    for (const rel of ours) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), 'player ' + rel); }
    fs.appendFileSync(path.join(bin, 'ReShade.ini'), '; player v2\r\n');
    const mine = snap(dir); mine[path.join('Bin', 'nvngx_dlss.dll')] = start[path.join('Bin', 'nvngx_dlss.dll')];
    await bm.restore(dir, () => {});
    const lost = diff(mine, snap(dir)); check(lost.length === 0, `${route}: after Restore every player file is intact and the game's DLSS is back`, `${lost.length} lost or changed: ${lost.slice(0, 4).join(', ')}`);
    // Again, now switching back to the first backend after a change by the player.
    for (const rel of ours) fs.rmSync(path.join(dir, rel), { force: true });
    await bm.install(cfg, () => {}); await bm.install({ ...base, route: 'pure-native' }, () => {});
    fs.appendFileSync(path.join(bin, 'ReShade.ini'), '; player v3\r\n'); const v3 = sha(path.join(bin, 'ReShade.ini'));
    await bm.install(cfg, () => {}); await bm.restore(dir, () => {});
    check(sha(path.join(bin, 'ReShade.ini')) === v3, `${route}: there and back, the newest ReShade.ini returns`);
    const end = diff(start, snap(dir)).filter(k => !/ReShade\.ini$/i.test(k)); check(end.length === 0, `${route}: everything else is byte-identical to the start`, end.slice(0, 5).join(', '));
  }
})().catch(e => { console.error(e); bad++; }).finally(() => { fs.rmSync(root, { recursive: true, force: true }); console.log(bad ? `${bad} FAILED` : 'ALL PASSED'); process.exitCode = bad ? 1 : 0; });
