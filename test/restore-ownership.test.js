'use strict';
// Restore originals may only touch what the active install owns (#10), and each
// executable gets its own Agility SDK answer (#11). Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fakeExe } = require('./e2e/crash-doctor');
const backends = require('../src/core/backend-manager');
const { scanGame, scanSource } = require('../src/core/scan');
const routes = require('../src/shared/install-routes');

// A real 64-bit DLL, small enough to copy freely. Its version is what the test says it is.
const DLL = path.join(__dirname, '..', 'resources', 'payload', 'streamline', 'sl.pcl.dll');
// The game's own copy: the same library with a few bytes of its own, so it is told apart.
const GAME_DLSS = Buffer.concat([fs.readFileSync(DLL), Buffer.from('the game\'s own')]);
const ORIGINAL = 'originals/00000000-0000-0000-0000-000000000000';
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
const put = (dir, rel, data) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
const record = dir => JSON.parse(read(dir, '_DLSS5_Backup/manifest.json'));

function game(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-own-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  put(dir, 'Bin/Game.exe', fakeExe());
  put(dir, 'Bin/nvngx_dlss.dll', GAME_DLSS);
  return dir;
}
// An install as the app records it: files it added, files it replaced (ours in
// the game, the original in the backup), and files Crash Doctor moved aside.
function installed(dir, route, { added = {}, replaced = {}, displaced = {}, extra = {} }) {
  for (const [rel, data] of Object.entries(added)) put(dir, rel, data);
  for (const [rel, [ours, original]] of Object.entries(replaced)) { put(dir, rel, ours); put(dir, `_DLSS5_Backup/${ORIGINAL}/${rel}`, original); }
  for (const [rel, original] of Object.entries(displaced)) put(dir, `_DLSS5_Backup/${ORIGINAL}/${rel}`, original);
  put(dir, '_DLSS5_Backup/manifest.json', JSON.stringify({
    version: 1, backupPrefix: ORIGINAL, date: new Date().toISOString(), route,
    game: { dir, exe: 'Bin/Game.exe', api: 'dxgi' }, addedDirs: [], added: Object.keys(added),
    replaced: [...Object.keys(replaced).map(rel => ({ rel })), ...Object.keys(displaced).map(rel => ({ rel, kind: 'displaced' }))],
    reshade: { installedByUs: false, file: null, filesAdded: [] }, ...extra
  }));
}
const pureNative = dir => backends.install({
  gameDir: dir, exePath: path.join(dir, 'Bin', 'Game.exe'), api: 'dxgi', apiLabel: 'DirectX 12', bitness: 64,
  route: 'pure-native', source: { payload: [{ name: 'nvngx_dlss.dll', path: DLL, version: '999.0.0.0' }] }
});

for (const [route, name] of [['framegen', 'OptiScaler.ini'], ['optiscaler', 'dxgi.dll'], ['native', 'dxgi.dll'], ['renodx', 'renodx-dlss.addon64'], ['feeder', 'dlss5-feed.cfg']]) {
  test(`${route} to Pure Native: a file the player adds later survives Restore`, async (t) => {
    const dir = game(t);
    installed(dir, route, { added: { [`Bin/${name}`]: 'ours' } });
    await pureNative(dir);
    assert.ok(!fs.existsSync(path.join(dir, 'Bin', name)), 'the retired backend is gone');
    put(dir, `Bin/${name}`, 'the player\'s own');
    await backends.restore(dir);
    assert.strictEqual(read(dir, `Bin/${name}`), 'the player\'s own');
  });
}

test('a ReShade the retired backend installed is not claimed afterwards', async (t) => {
  const dir = game(t);
  installed(dir, 'native', { extra: { reshade: { installedByUs: true, file: 'dxgi.dll', filesAdded: ['ReShade.log'] }, labOverlay: { rel: 'Bin/x.addon64' } } });
  put(dir, 'Bin/dxgi.dll', 'our ReShade'); put(dir, 'Bin/ReShade.log', 'log');
  await pureNative(dir);
  assert.ok(!fs.existsSync(path.join(dir, 'Bin/dxgi.dll')));
  assert.strictEqual(record(dir).labOverlay, undefined);
  put(dir, 'Bin/dxgi.dll', 'the player\'s ReShade');
  await backends.restore(dir);
  assert.strictEqual(read(dir, 'Bin/dxgi.dll'), 'the player\'s ReShade');
});

test('a file put back by the switch and changed since is not rolled back by Restore', async (t) => {
  const dir = game(t);
  installed(dir, 'native', { replaced: { 'Bin/ReShade.ini': ['ours', 'v1'] } });
  await pureNative(dir);
  assert.strictEqual(read(dir, 'Bin/ReShade.ini'), 'v1', 'the switch puts the original back');
  put(dir, 'Bin/ReShade.ini', 'v2, tuned by the player');
  await backends.restore(dir);
  assert.strictEqual(read(dir, 'Bin/ReShade.ini'), 'v2, tuned by the player');
});

test('the next backend backs up the file as it is then, not the old copy', async (t) => {
  const core = require('../src/core/apply');
  const dir = game(t);
  installed(dir, 'native', { replaced: { 'Bin/ReShade.ini': ['ours', 'v1'] } });
  await pureNative(dir);
  put(dir, 'Bin/ReShade.ini', 'v2');
  const manifest = core.beginManifest(dir, path.join(dir, 'Bin/Game.exe'), 'dxgi');
  manifest.route = 'native';
  for (const text of ['ours again', 'ours, second write']) await core.writeTracked(manifest, dir, path.join(dir, 'Bin/ReShade.ini'), text);
  await backends.restore(dir);
  assert.strictEqual(read(dir, 'Bin/ReShade.ini'), 'v2');
});

test('Restore after a switch still puts back the game\'s DLSS and the files moved aside', async (t) => {
  const dir = game(t);
  installed(dir, 'framegen', { added: { 'Bin/OptiScaler.ini': 'ours' }, displaced: { 'Bin/winmm.dll': 'another mod' } });
  await pureNative(dir);
  const dlss = () => fs.readFileSync(path.join(dir, 'Bin/nvngx_dlss.dll'));
  assert.ok(dlss().equals(fs.readFileSync(DLL)), 'Pure Native replaced it');
  assert.ok(!fs.existsSync(path.join(dir, 'Bin/winmm.dll')), 'a switch does not bring a moved file back');
  await backends.restore(dir);
  assert.ok(dlss().equals(GAME_DLSS));
  assert.strictEqual(read(dir, 'Bin/winmm.dll'), 'another mod');
});

test('a switch that fails leaves the old install and its record as they were', async (t) => {
  const dir = game(t);
  installed(dir, 'native', { added: { 'Bin/dxgi.dll': 'ours' }, replaced: { 'Bin/ReShade.ini': ['ours', 'v1'] } });
  const before = record(dir);
  await assert.rejects(backends.install({ gameDir: dir, exePath: path.join(dir, 'Bin/Game.exe'), api: 'dxgi', apiLabel: 'DirectX 12',
    bitness: 64, route: 'framegen', hasNativeDlssg: true, optiRoot: path.join(dir, 'missing') }));
  assert.deepStrictEqual(record(dir), before);
  assert.strictEqual(read(dir, 'Bin/dxgi.dll'), 'ours');
  assert.strictEqual(read(dir, 'Bin/ReShade.ini'), 'ours');
});

test('a Pure Native record written by 2.4.3 or earlier no longer deletes the player\'s files', async (t) => {
  const dir = game(t);
  installed(dir, 'pure-native', { added: { 'Bin/dxgi.dll': 'the player\'s own', 'config.blk.bak': 'ours' },
    replaced: { 'Bin/nvngx_dlss.dll': ['ours', 'the game\'s own DLSS'], 'Bin/ReShade.ini': ['tuned since', 'v1'], 'config.blk': ['ours', 'engine'] } });
  await backends.restore(dir);
  assert.strictEqual(read(dir, 'Bin/dxgi.dll'), 'the player\'s own');
  assert.strictEqual(read(dir, 'Bin/ReShade.ini'), 'tuned since');
  assert.strictEqual(read(dir, 'Bin/nvngx_dlss.dll'), 'the game\'s own DLSS');
  assert.strictEqual(read(dir, 'config.blk'), 'engine', 'Crash Doctor\'s change is still undone');
  assert.ok(!fs.existsSync(path.join(dir, 'config.blk.bak')));
});

// The switch writes the backend's saved settings first and installs after, on
// the same record. Uses a stand-in for the neural runtime, which is too big to
// need here.
for (const route of ['native', 'feeder']) {
  test(`${route}, Pure Native and back: Restore returns the newest settings and removes ours`, async (t) => {
    const payload = path.join(__dirname, '..', 'resources', 'payload');
    const source = scanSource(payload);
    source.payload = source.payload.map(f => f.name === 'nvngx_dlssnr.dll' ? { ...f, path: DLL, version: '1.0.0.0' } : f);
    source.hasNeuralRendering = true;
    const dir = game(t);
    put(dir, 'Bin/ReShade.ini', '[GENERAL]\r\n; v1\r\n');
    const names = () => fs.readdirSync(path.join(dir, 'Bin'), { recursive: true }).map(String).sort();
    const start = names();
    const install = () => backends.install({
      gameDir: dir, exePath: path.join(dir, 'Bin', 'Game.exe'), api: 'dxgi', apiLabel: 'DirectX 12', bitness: 64, route, source,
      reshadeSetup: null, companions: [], installReShade: true, addMissingDlss: true, upgradeReShade: true, reshadeProxy: 'dxgi'
    });
    await install();
    assert.ok(names().length > start.length);
    await pureNative(dir);
    assert.deepStrictEqual(names(), start);
    put(dir, 'Bin/ReShade.ini', '[GENERAL]\r\n; v2\r\n');
    await install();
    assert.notStrictEqual(read(dir, 'Bin/ReShade.ini'), '[GENERAL]\r\n; v2\r\n');
    await backends.restore(dir);
    assert.strictEqual(read(dir, 'Bin/ReShade.ini'), '[GENERAL]\r\n; v2\r\n');
    assert.deepStrictEqual(names(), start);
  });
}

for (const withSdk of ['A', 'B']) {
  test(`Agility SDK beside ${withSdk}'s executable only counts for that one`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-agility-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    put(dir, 'A/One.exe', fakeExe()); put(dir, 'B/Two.exe', fakeExe());
    put(dir, `${withSdk}/D3D12/D3D12Core.dll`, 'x');
    const scan = await scanGame(dir);
    assert.strictEqual(scan.exeCandidates.length, 2);
    for (const exe of scan.exeCandidates) {
      const own = path.relative(dir, exe.path).startsWith(withSdk);
      assert.strictEqual(exe.hasAgilitySdk, own, exe.path);
      assert.strictEqual(routes.routesFor(exe).includes('native'), !own, exe.path);
    }
    assert.strictEqual(scan.hasAgilitySdk, scan.chosen.hasAgilitySdk);
  });
}

test('an Agility SDK in the game\'s root counts for every executable', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-agility-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  put(dir, 'A/One.exe', fakeExe()); put(dir, 'B/Two.exe', fakeExe()); put(dir, 'D3D12/D3D12Core.dll', 'x');
  assert.ok((await scanGame(dir)).exeCandidates.every(exe => exe.hasAgilitySdk));
});
