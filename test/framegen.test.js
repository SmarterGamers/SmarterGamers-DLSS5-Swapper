'use strict';
// Frame generation route (RTX 20/30/40), its anti-cheat warning, and Crash
// Doctor's foreign-proxy check. Run: npm test
//
// The end-to-end install test needs the real, verified OptiScaler 0.8.92 build
// extracted somewhere; point OPTI_ROOT at it. Without it that test is skipped -
// the payload is GPL and is not committed here.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const routes = require('../src/shared/install-routes');
const framegen = require('../src/core/framegen');
const ini = require('../src/core/feeder-config');
const crashDoctor = require('../src/core/crash-doctor');

const DX12 = { bitness: 64, api: 'dxgi', apiLabel: 'DirectX 12', hasNativeDlss: true, hasNativeDlssg: true };

test('frame gen is offered for a 64-bit DX12 game that ships DLSS-G', () => {
  assert.strictEqual(routes.frameGenReason(DX12), null);
  assert.ok(routes.routesFor(DX12).includes('framegen'));
});

test('frame gen refusal reasons, most actionable first', () => {
  assert.strictEqual(routes.frameGenReason({ ...DX12, hasNativeDlssg: false }), 'fgNeedsDlssg');
  assert.strictEqual(routes.frameGenReason({ ...DX12, apiLabel: 'DirectX 11' }), 'fgUnsupported');
  assert.strictEqual(routes.frameGenReason({ ...DX12, bitness: 32 }), 'fgUnsupported');
  assert.strictEqual(routes.frameGenReason({ ...DX12, emulator: { key: 'x' } }), 'fgUnsupported');
  assert.strictEqual(routes.frameGenReason({ ...DX12, api: 'vulkan', apiLabel: 'Vulkan' }), 'fgUnsupported');
  assert.strictEqual(routes.frameGenReason({ ...DX12, hasAgilitySdk: true }), 'fgAgilityIncompatible');
  for (const t of [{ ...DX12, hasAgilitySdk: true }, { ...DX12, hasNativeDlssg: false }]) {
    assert.ok(!routes.routesFor(t).includes('framegen'));
  }
});

test('anti-cheat warns but does not take the option away', () => {
  assert.strictEqual(routes.frameGenReason({ ...DX12, antiCheatWarning: true }), null);
  assert.strictEqual(routes.frameGenReason({ ...DX12, hasAntiCheat: true }), null);
  assert.ok(routes.routesFor({ ...DX12, hasAntiCheat: true }).includes('framegen'));
});

test('frame gen is never the recommended route', () => {
  assert.notStrictEqual(routes.recommendedRoute({ chosen: DX12, primaryDlss: { rel: 'nvngx_dlss.dll' } }), 'framegen');
});

const TEMPLATE = [
  '[FrameGen]', 'Enabled=auto', 'FGInput=auto', 'FGOutput=auto', 'DebugView=auto', '',
  '[XeFG]', 'InterpolationCount=auto', '',
  '[Spoofing]', 'StreamlineSpoofing=auto', 'Dxgi=auto', '',
  '[Upscalers]', 'Dx12Upscaler=auto', '',
  '[DlssNr]', 'Enabled=auto', 'SkinProtection=false', ''
].join('\r\n');

test('configure writes the frame-gen keys and nothing else', () => {
  const exePath = path.join('Games', 'X', 'Game.exe');
  const out = framegen.configure(TEMPLATE, { exePath, output: 'xefg' });
  const want = [['FrameGen', 'Enabled', 'true'], ['FrameGen', 'FGInput', 'dlssg'], ['FrameGen', 'FGOutput', 'xefg'],
    ['XeFG', 'InterpolationCount', '1'], ['Spoofing', 'StreamlineSpoofing', 'true'], ['Spoofing', 'Dxgi', 'false'],
    ['Upscalers', 'Dx12Upscaler', 'dlss'], ['DlssNr', 'Enabled', 'false'], ['ProcessFilter', 'TargetProcessName', 'Game.exe']];
  for (const [section, key, value] of want) assert.strictEqual(ini.getIni(out, section, key), value, `${section}.${key}`);
  assert.strictEqual(ini.getIni(out, 'FrameGen', 'DebugView'), 'auto');
  assert.strictEqual(ini.getIni(out, 'DlssNr', 'SkinProtection'), 'false');
  assert.ok(out.includes('\r\n'), 'keeps the file\'s CRLF line endings');
  assert.strictEqual(framegen.configure(out, { exePath, output: 'xefg' }), out, 'idempotent');
});

test('output choice: fsrfg honoured, anything unknown falls back to XeFG', () => {
  const fsr = framegen.configure(TEMPLATE, { exePath: 'g.exe', output: 'fsrfg' });
  assert.strictEqual(ini.getIni(fsr, 'FrameGen', 'FGOutput'), 'fsrfg');
  for (const bad of [undefined, '', 'dlssg', '__proto__', 'constructor', 'xefg;rm']) {
    assert.strictEqual(ini.getIni(framegen.configure(TEMPLATE, { exePath: 'g.exe', output: bad }), 'FrameGen', 'FGOutput'), 'xefg');
  }
});

test('the copy plan never includes the neural model or its forwarder', () => {
  const plan = framegen.copyPlan('/payload', 'dxgi');
  assert.ok(plan.some(i => i.to === 'dxgi.dll'));
  assert.ok(plan.some(i => /libxess_fg\.dll$/.test(i.to)));
  assert.ok(plan.some(i => /amd_fidelityfx_framegeneration_dx12\.dll$/.test(i.to)));
  assert.ok(!plan.some(i => /\.dll$/i.test(i.to) && /dlssnr/i.test(path.basename(i.to))), 'no DLSS-NR binaries');
});

// --- helpers for on-disk tests ---------------------------------------------
function tmpGame(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-game-'));
  for (const [rel, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), data);
  }
  return dir;
}
function snapshot(dir) {
  const out = {};
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  })(dir);
  return out;
}
const withoutBackup = snap => Object.fromEntries(Object.entries(snap).filter(([k]) => !k.startsWith('_DLSS5_Backup')));

test('anti-cheat game: install refused until the warning is accepted, nothing written', async () => {
  const backends = require('../src/core/backend-manager');
  const dir = tmpGame({ 'Game.exe': 'MZ', 'sl.dlss_g.dll': 'x', 'EasyAntiCheat/EasyAntiCheat_x64.dll': 'x' });
  const before = snapshot(dir);
  await assert.rejects(backends.install({
    gameDir: dir, exePath: path.join(dir, 'Game.exe'), api: 'dxgi', apiLabel: 'DirectX 12', bitness: 64,
    route: 'framegen', hasNativeDlssg: true, optiRoot: '/nonexistent'
  }), err => err.code === 'errAntiCheatConsent');
  assert.deepStrictEqual(snapshot(dir), before, 'nothing written');
  // The module asks too, so no caller can skip the question.
  await assert.rejects(framegen.install({ gameDir: dir, exePath: path.join(dir, 'Game.exe'), api: 'dxgi',
    apiLabel: 'DirectX 12', bitness: 64, hasNativeDlssg: true, optiRoot: '/nonexistent' }), err => err.code === 'errAntiCheatConsent');
});

test('anti-cheat game: installs once the warning is accepted, Restore undoes it (real payload)', { skip: !process.env.OPTI_ROOT && 'set OPTI_ROOT' }, async () => {
  const backends = require('../src/core/backend-manager');
  const dir = tmpGame({ 'Game.exe': 'MZ', 'sl.dlss_g.dll': 'x', 'EasyAntiCheat/EasyAntiCheat_x64.dll': 'x' });
  const before = snapshot(dir);
  const manifest = await backends.install({
    gameDir: dir, exePath: path.join(dir, 'Game.exe'), api: 'dxgi', apiLabel: 'DirectX 12', bitness: 64,
    route: 'framegen', antiCheatAcknowledged: true, hasNativeDlssg: true, optiRoot: process.env.OPTI_ROOT
  });
  assert.strictEqual(manifest.route, 'framegen');
  assert.ok(fs.existsSync(path.join(dir, 'dxgi.dll')));
  await backends.restore(dir);
  assert.deepStrictEqual(withoutBackup(snapshot(dir)), before);
});

test('install refuses a game without native DLSS-G and an Agility SDK game', async () => {
  const dir = tmpGame({ 'Game.exe': 'MZ' });
  const base = { gameDir: dir, exePath: path.join(dir, 'Game.exe'), api: 'dxgi', apiLabel: 'DirectX 12', bitness: 64, optiRoot: '/x' };
  await assert.rejects(framegen.install({ ...base, hasNativeDlssg: false }), e => e.code === 'fgNeedsDlssg');
  await assert.rejects(framegen.install({ ...base, hasNativeDlssg: true, hasAgilitySdk: true }), e => e.code === 'fgAgilityIncompatible');
  await assert.rejects(framegen.install({ ...base, hasNativeDlssg: true, apiLabel: 'DirectX 11' }), e => e.code === 'fgUnsupported');
});

test('install then Restore leaves the game byte-identical (real OptiScaler payload)', { skip: !process.env.OPTI_ROOT && 'set OPTI_ROOT' }, async () => {
  const backends = require('../src/core/backend-manager');
  const scan = require('../src/core/scan');
  const dir = tmpGame({ 'Bin/Game.exe': 'MZ-game', 'Bin/sl.dlss_g.dll': 'native-sl', 'Bin/nvngx_dlssg.dll': 'native-g',
    'Bin/OptiScaler.ini': '' });
  fs.unlinkSync(path.join(dir, 'Bin/OptiScaler.ini'));
  const before = snapshot(dir);
  const exePath = path.join(dir, 'Bin', 'Game.exe');
  const logs = [];
  const manifest = await backends.install({
    gameDir: dir, exePath, api: 'dxgi', apiLabel: 'DirectX 12', bitness: 64, route: 'framegen',
    hasNativeDlssg: true, optiRoot: process.env.OPTI_ROOT, output: 'fsrfg'
  }, e => logs.push(e));
  assert.strictEqual(manifest.route, 'framegen');
  assert.deepStrictEqual(manifest.frameGen, { output: 'fsrfg', input: 'dlssg', multiplier: 2 });
  const bin = path.join(dir, 'Bin');
  for (const f of ['dxgi.dll', 'OptiScaler.ini', 'OptiScaler/libxess_fg.dll', 'OptiScaler/amd_fidelityfx_framegeneration_dx12.dll']) {
    assert.ok(fs.existsSync(path.join(bin, f)), f);
  }
  assert.ok(!fs.existsSync(path.join(bin, 'nvngx_dlssnr.dll')), 'no neural model');
  assert.ok(!fs.existsSync(path.join(bin, 'nvngx.dll_dlssnr.dll')), 'no forwarder');
  const text = fs.readFileSync(path.join(bin, 'OptiScaler.ini'), 'utf8');
  assert.strictEqual(ini.getIni(text, 'FrameGen', 'FGOutput'), 'fsrfg');
  assert.strictEqual(ini.getIni(text, 'FrameGen', 'FGInput'), 'dlssg');
  assert.strictEqual(ini.getIni(text, 'DlssNr', 'Enabled'), 'false');
  // The game's own DLSS-G files are untouched.
  assert.strictEqual(snapshot(dir)['Bin/sl.dlss_g.dll'], before['Bin/sl.dlss_g.dll']);
  // The scanner reports it as a frame-gen install, and still sees native DLSS-G.
  const s = await scan.scanGame(dir);
  assert.strictEqual(s.install.route, 'framegen');
  assert.strictEqual(s.install.frameGen.output, 'fsrfg');
  assert.ok(logs.some(e => e.code === 'frameGenInstalled'));

  await backends.restore(dir);
  assert.deepStrictEqual(withoutBackup(snapshot(dir)), before, 'Restore puts every byte back');
});

test('Crash Doctor names another mod\'s proxy in an Agility SDK game and never deletes it', async () => {
  // Shaped like Forza Horizon 6 (Xbox): exe and Agility SDK under Content\.
  const dir = tmpGame({
    'Content/forzahorizon6.exe': 'MZ', 'Content/d3d12/D3D12Core.dll': 'agility',
    'Content/sl.dlss_g.dll': 'x', 'Content/version.dll': 'some-unlocker'
  });
  const exe = path.join(dir, 'Content', 'forzahorizon6.exe');
  const diag = crashDoctor.diagnoseGame(dir, exe);
  assert.strictEqual(diag.hasForeignProxyConflict, true);
  assert.deepStrictEqual(diag.foreignProxies, [path.join('Content', 'version.dll')]);
  assert.ok(diag.rootCauses.some(c => /version\.dll/.test(c) && /Agility SDK/.test(c)));
  assert.ok(!diag.conflictingFiles.includes(path.join('Content', 'version.dll')), 'not queued for deletion');

  // A foreign dxgi.dll where the optimizer looks (no manifest => game root) survives too.
  const dir2 = tmpGame({ 'Game.exe': 'MZ', 'D3D12Core.dll': 'agility', 'dxgi.dll': 'other-mod' });
  const d2 = crashDoctor.diagnoseGame(dir2, path.join(dir2, 'Game.exe'));
  assert.strictEqual(d2.hasForeignProxyConflict, true);
  assert.strictEqual(d2.hasAgilityConflict, false, 'not mistaken for our ReShade');
  await crashDoctor.optimizeGame(dir2);
  assert.strictEqual(fs.readFileSync(path.join(dir2, 'dxgi.dll'), 'utf8'), 'other-mod');
});

test('Crash Doctor: no Agility SDK, no foreign-proxy conflict; our own files are not foreign', () => {
  const dir = tmpGame({ 'Game.exe': 'MZ', 'version.dll': 'mod',
    '_DLSS5_Backup/manifest.json': JSON.stringify({ version: 1, added: ['dxgi.dll'], game: { exe: 'Game.exe' } }), 'dxgi.dll': 'ours' });
  const diag = crashDoctor.diagnoseGame(dir, path.join(dir, 'Game.exe'));
  assert.strictEqual(diag.hasForeignProxyConflict, false);
  assert.deepStrictEqual(diag.foreignProxies, ['version.dll']);
  assert.strictEqual(crashDoctor.classifyProxy(dir, path.join(dir, 'dxgi.dll'), { added: ['dxgi.dll'] }).foreign, false);
});

test('Agility SDK found in every layout real games use (incl. Battlefield 6 x64\\)', () => {
  const { agilitySdkPath } = require('../src/core/agility-sdk');
  for (const rel of ['D3D12Core.dll', 'D3D12/D3D12Core.dll', 'D3D12/x64/D3D12Core.dll', 'd3d12/D3D12Core.dll', 'x64/D3D12Core.dll']) {
    const dir = tmpGame({ 'Bin/Game.exe': 'MZ', ['Bin/' + rel]: 'agility' });
    assert.ok(agilitySdkPath(dir, path.join(dir, 'Bin')), rel + ' beside the exe');
  }
  const bf6 = tmpGame({ 'bf6.exe': 'MZ', 'x64/D3D12Core.dll': 'agility' });
  assert.ok(agilitySdkPath(bf6, bf6), 'BF6 layout');
  assert.strictEqual(agilitySdkPath(tmpGame({ 'Game.exe': 'MZ' }), null), null);
});

test('"DirectX 11/12" (Xbox builds) counts as DX12 only when the game ships DLSS-G', () => {
  assert.strictEqual(routes.frameGenReason({ ...DX12, apiLabel: 'DirectX 11/12' }), null);
  assert.strictEqual(routes.frameGenReason({ ...DX12, apiLabel: 'DirectX 11/12', hasAgilitySdk: true }), 'fgAgilityIncompatible');
  assert.strictEqual(routes.frameGenReason({ ...DX12, apiLabel: 'DirectX 11/12', hasNativeDlssg: false }), 'fgUnsupported');
});

test('Agility SDK game without DLSS: no routes at all (the installer would refuse every one)', () => {
  const t = { bitness: 64, api: 'dxgi', apiLabel: 'DirectX 12', hasAgilitySdk: true, hasNativeDlss: false };
  assert.deepStrictEqual(routes.routesFor(t), []);
  assert.deepStrictEqual(routes.routesFor({ ...t, hasNativeDlss: true }), ['pure-native']);
  assert.deepStrictEqual(routes.routesFor({ ...t, hasNativeDlss: true, hasNativeDlssg: true }), ['pure-native']);
  // Non-Agility DX12 games are unchanged.
  assert.ok(routes.routesFor({ ...t, hasAgilitySdk: false }).includes('native'));
});

test('Crash Doctor flags DLSS 310.9.1 only with evidence: Streamline 2.11 AND a driver timeout after the DLL landed', () => {
  const pe = require('../src/core/pe');
  const realGetVersion = pe.getFileVersion;
  const versions = {};
  pe.getFileVersion = file => { const v = versions[path.basename(file).toLowerCase()]; if (!v) throw new Error('no version'); return v; };
  try {
    const dir = tmpGame({ 'Game.exe': 'MZ', 'nvngx_dlss.dll': 'x', 'sl.interposer.dll': 'x' });
    const dll = path.join(dir, 'nvngx_dlss.dll');
    const installed = fs.statSync(dll).mtimeMs;
    versions['nvngx_dlss.dll'] = '310.9.1.0';
    versions['sl.interposer.dll'] = '2.11.1.0';
    // Version alone, no timeout logged: not a suspect (this used to flag and auto-revert the swap).
    crashDoctor._setDriverTimeoutProbe(() => null);
    assert.strictEqual(crashDoctor.previewDlssSuspect(dll, dir, false), false);
    assert.ok(!crashDoctor.diagnoseGame(dir, path.join(dir, 'Game.exe')).rootCauses.some(c => /310\.9/.test(c)));
    // A timeout from before the DLL was installed does not count.
    crashDoctor._setDriverTimeoutProbe(() => new Date(installed - 60000));
    assert.strictEqual(crashDoctor.previewDlssSuspect(dll, dir, false), false);
    // A timeout after it, with Streamline 2.11: suspect, and reported.
    crashDoctor._setDriverTimeoutProbe(() => new Date(installed + 60000));
    assert.strictEqual(crashDoctor.previewDlssSuspect(dll, dir, false), true);
    assert.ok(crashDoctor.diagnoseGame(dir, path.join(dir, 'Game.exe')).rootCauses.some(c => /310\.9\.1/.test(c)));
    // Same timeout, but Streamline 2.14 (or none): not the reported pairing.
    versions['sl.interposer.dll'] = '2.14.1.0';
    assert.strictEqual(crashDoctor.previewDlssSuspect(dll, dir, false), false);
    delete versions['sl.interposer.dll'];
    assert.strictEqual(crashDoctor.previewDlssSuspect(dll, dir, false), false);
    // Other DLSS versions and native DLSS 5 games are never suspects.
    versions['sl.interposer.dll'] = '2.11.1.0';
    versions['nvngx_dlss.dll'] = '310.6.0.0';
    assert.strictEqual(crashDoctor.previewDlssSuspect(dll, dir, false), false);
    versions['nvngx_dlss.dll'] = '310.9.1.0';
    assert.strictEqual(crashDoctor.previewDlssSuspect(dll, dir, true), false);
  } finally {
    pe.getFileVersion = realGetVersion;
    crashDoctor._setDriverTimeoutProbe(() => null);
  }
});
