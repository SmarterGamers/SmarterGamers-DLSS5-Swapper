'use strict';
// Crash Doctor must never undo the app's own install, and never change a game
// without being told to.
// Reported Dec 14 and Dec 20, 2026 (Swapper 2.4.1): every Native DLSS (RenoDX)
// install was removed again right after it finished, or on the next Install.
// Run: npm test

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const crashDoctor = require('../src/core/crash-doctor');
const core = require('../src/core/apply');
const backends = require('../src/core/backend-manager');
const pe = require('../src/core/pe');

const OVERLAY = 'dlss5-lab-overlay-0123456789abcdef.addon64';
const OURS = ['nvngx_dlssnr.dll', 'renodx-dlss5.addon64', 'dxgi.dll', OVERLAY];
crashDoctor._setDriverTimeoutProbe(() => null);

const made = [];
test.after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

function makeGame(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-cd-'));
  made.push(dir);
  for (const rel of files) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), `bytes of ${rel}`);
  }
  return dir;
}

// Every file outside the backup folder, by hash: the game as the person sees it.
function snapshot(dir, all = false) {
  const out = {};
  (function walk(at) {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      if (entry.name === '_DLSS5_Backup' && !all) continue;
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  })(dir);
  return out;
}

const manifestFile = dir => path.join(dir, '_DLSS5_Backup', 'manifest.json');
const readManifest = dir => JSON.parse(fs.readFileSync(manifestFile(dir), 'utf8'));
function writeManifest(dir, exe, extra = {}) {
  const at = path.dirname(exe);
  const beside = name => (at === '.' ? name : path.join(at, name));
  const manifest = {
    version: 1, backupPrefix: 'originals/aa', date: '2026-12-20T05:08:03.197Z',
    game: { dir, exe, api: 'dxgi', apiLabel: 'DirectX 12' },
    replaced: [], added: OURS.map(beside), addedDirs: [],
    reshade: { installedByUs: true, file: 'dxgi.dll', filesAdded: ['ReShade.ini'] },
    route: 'native',
    labOverlay: { sha256: '0123456789abcdef', rel: beside(OVERLAY), route: 'native', architecture: 64 },
    ...extra
  };
  fs.mkdirSync(path.dirname(manifestFile(dir)), { recursive: true });
  fs.writeFileSync(manifestFile(dir), JSON.stringify(manifest));
  return manifest;
}
const approveAll = (dir, extra = {}) => crashDoctor.optimizeGame(dir, {
  confirmed: true, approved: crashDoctor.diagnoseGame(dir, extra.exePath).proposedActions.map(a => a.id), ...extra
});

const KYLE = path.join('TheInvincible', 'Binaries', 'Win64');
const LAYOUTS = {
  'The Invincible (DLSS in the engine plugin folder)': () => {
    const exe = path.join(KYLE, 'TheInvincible-Win64-Shipping.exe');
    const dir = makeGame([exe, path.join('TheInvincible', 'Plugins', 'Marketplace', 'DLSS', 'Binaries', 'ThirdParty', 'Win64', 'nvngx_dlss.dll'),
      ...OURS.map(f => path.join(KYLE, f)), path.join(KYLE, 'ReShade.ini')]);
    return { dir, exe };
  },
  'GTA V Enhanced (DLSS beside the executable)': () => ({ dir: makeGame(['GTA5_Enhanced.exe', 'nvngx_dlss.dll', ...OURS, 'ReShade.ini']), exe: 'GTA5_Enhanced.exe' }),
  'no DLSS file at all': () => ({ dir: makeGame(['Game.exe', ...OURS]), exe: 'Game.exe' }),
  'an old crash dump in the folder': () => {
    const dir = makeGame(['Game.exe', 'nvngx_dlss.dll', 'old.dmp', ...OURS]);
    fs.utimesSync(path.join(dir, 'old.dmp'), new Date('2025-01-01'), new Date('2025-01-01'));
    return { dir, exe: 'Game.exe' };
  }
};

for (const [name, build] of Object.entries(LAYOUTS)) {
  test(`a RenoDX install survives scan, refresh and an approved run: ${name}`, async () => {
    const { dir, exe } = build();
    writeManifest(dir, exe);
    const before = snapshot(dir, true);
    for (let i = 0; i < 3; i++) {
      const d = crashDoctor.diagnoseGame(dir);
      assert.strictEqual(d.hasAddonConflict, false);
      assert.strictEqual(d.hasDlssnrConflict, false);
      assert.deepStrictEqual(d.conflictingFiles, []);
      assert.deepStrictEqual(d.proposedActions, []);
      assert.deepStrictEqual(d.rootCauses, []);
      assert.strictEqual(d.canAutoFix, false);
    }
    await approveAll(dir);
    // Even an approval naming our files by hand must not touch them.
    await crashDoctor.optimizeGame(dir, { confirmed: true, approved: OURS.map(f => `move:${path.join(path.dirname(exe), f)}`.toLowerCase()) });
    assert.deepStrictEqual(snapshot(dir, true), before, 'nothing changed, backup folder included');
    assert.strictEqual(readManifest(dir).route, 'native');
  });
}

test('our ReShade in an Agility SDK game is a note, not a conflict', () => {
  const dir = makeGame(['Game.exe', 'D3D12Core.dll', ...OURS]);
  writeManifest(dir, 'Game.exe');
  const real = pe.versionMentions;
  pe.versionMentions = (file, word) => word === 'ReShade' && /dxgi\.dll$/i.test(file);
  try {
    const d = crashDoctor.diagnoseGame(dir);
    assert.strictEqual(d.hasAgilityConflict, false);
    assert.deepStrictEqual(d.proposedActions, []);
    assert.ok(d.notes.some(n => /Agility SDK/.test(n)));
    // The same ReShade without our record is the person's own: proposed, not done.
    fs.unlinkSync(manifestFile(dir));
    const theirs = crashDoctor.diagnoseGame(dir, path.join(dir, 'Game.exe'));
    assert.strictEqual(theirs.hasAgilityConflict, true);
    assert.ok(theirs.proposedActions.some(a => a.rel === 'dxgi.dll'));
    assert.ok(fs.existsSync(path.join(dir, 'dxgi.dll')));
  } finally { pe.versionMentions = real; }
});

test('a record that disagrees with the folder is reported and nothing is removed', async () => {
  const dir = makeGame(['Game.exe', 'nvngx_dlssnr.dll', 'dxgi.dll', OVERLAY]);
  writeManifest(dir, 'Game.exe');
  const before = snapshot(dir, true);
  const d = crashDoctor.diagnoseGame(dir);
  assert.deepStrictEqual(d.missingFiles, ['renodx-dlss5.addon64']);
  assert.ok(d.notes.some(n => /renodx-dlss5\.addon64/.test(n)));
  assert.deepStrictEqual(d.proposedActions, []);
  await approveAll(dir);
  assert.deepStrictEqual(snapshot(dir, true), before);
});

test('an unreadable record: nothing is called foreign and nothing is proposed', () => {
  const dir = makeGame(['Game.exe', 'nvngx_dlss.dll', ...OURS]);
  fs.mkdirSync(path.join(dir, '_DLSS5_Backup'));
  fs.writeFileSync(manifestFile(dir), '{ broken');
  const d = crashDoctor.diagnoseGame(dir, path.join(dir, 'Game.exe'));
  assert.deepStrictEqual(d.proposedActions, []);
  assert.deepStrictEqual(d.conflictingFiles, []);
  assert.ok(d.notes.some(n => /cannot be read/.test(n)));
});

test('another mod\'s add-on is reported; declining leaves everything untouched', async () => {
  const dir = makeGame(['Game.exe', 'someone-else.addon64', ...OURS]);
  writeManifest(dir, 'Game.exe');
  const before = snapshot(dir, true);
  const d = crashDoctor.diagnoseGame(dir);
  assert.strictEqual(d.hasAddonConflict, true);
  assert.deepStrictEqual(d.conflictingFiles, ['someone-else.addon64'], 'only the file that is not ours');
  for (const options of [undefined, {}, { confirmed: false, approved: ['move:someone-else.addon64'] }, { confirmed: true }, { approved: ['move:someone-else.addon64'] }]) {
    const r = await crashDoctor.optimizeGame(dir, options);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'crashDoctorNeedsApproval');
  }
  const none = await crashDoctor.optimizeGame(dir, { confirmed: true, approved: [] });
  assert.deepStrictEqual(none.moved, []);
  assert.deepStrictEqual(snapshot(dir, true), before);
});

test('approving moves it into the backup, keeps our install, and Restore brings it back', async () => {
  const dir = makeGame(['Game.exe', 'someone-else.addon64', ...OURS]);
  writeManifest(dir, 'Game.exe');
  const original = snapshot(dir);
  const r = await approveAll(dir);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.moved, ['someone-else.addon64']);
  assert.ok(!fs.existsSync(path.join(dir, 'someone-else.addon64')));
  for (const f of OURS) assert.ok(fs.existsSync(path.join(dir, f)), f);
  const m = readManifest(dir);
  assert.strictEqual(m.route, 'native');
  assert.deepStrictEqual(m.added, OURS);
  assert.strictEqual(m.reshade.installedByUs, true);
  assert.strictEqual(fs.readFileSync(path.join(dir, '_DLSS5_Backup', 'originals', 'aa', 'someone-else.addon64'), 'utf8'), 'bytes of someone-else.addon64');
  assert.deepStrictEqual(r.diagnosis.conflictingFiles, []);

  await backends.restore(dir);
  const expected = { 'Game.exe': original['Game.exe'], 'someone-else.addon64': original['someone-else.addon64'] };
  assert.deepStrictEqual(snapshot(dir), expected, 'game back byte for byte');
});

test('nothing installed: the person\'s own ReShade files are not deleted, and approved moves restore', async () => {
  const dir = makeGame(['Game.exe', 'renodx-dlss.addon64', 'other.addon64', 'ReShade.ini', 'ReShade.log', 'dlss5-feed.cfg']);
  const exePath = path.join(dir, 'Game.exe');
  const original = snapshot(dir, true);
  crashDoctor.diagnoseGame(dir, exePath);
  assert.deepStrictEqual(snapshot(dir, true), original, 'a scan writes nothing, no backup folder either');

  const r = await approveAll(dir, { exePath });
  assert.deepStrictEqual([...r.moved].sort(), ['other.addon64', 'renodx-dlss.addon64']);
  for (const f of ['ReShade.ini', 'ReShade.log', 'dlss5-feed.cfg']) assert.ok(fs.existsSync(path.join(dir, f)), f);
  assert.strictEqual(readManifest(dir).noInstall, true);
  const scan = await require('../src/core/scan').scanGame(dir);
  assert.strictEqual(scan.install.route, null, 'moving files aside is not shown as an install');
  assert.strictEqual(scan.hasBackup, true, 'Restore originals is available');

  await backends.restore(dir);
  assert.deepStrictEqual(snapshot(dir), original);
});

test('only the approved file moves', async () => {
  const dir = makeGame(['Game.exe', 'a.addon64', 'b.addon64']);
  const exePath = path.join(dir, 'Game.exe');
  const r = await crashDoctor.optimizeGame(dir, { confirmed: true, approved: ['move:a.addon64'], exePath });
  assert.deepStrictEqual(r.moved, ['a.addon64']);
  assert.ok(fs.existsSync(path.join(dir, 'b.addon64')));
});

test('a different file put back under a moved name is not lost', async () => {
  const dir = makeGame(['Game.exe', 'a.addon64', 'b.addon64']);
  const exePath = path.join(dir, 'Game.exe');
  await approveAll(dir, { exePath });
  fs.writeFileSync(path.join(dir, 'a.addon64'), 'newer version');
  fs.writeFileSync(path.join(dir, 'c.addon64'), 'c');
  await approveAll(dir, { exePath });
  const originals = path.join(dir, '_DLSS5_Backup', readManifest(dir).backupPrefix);
  const kept = fs.readdirSync(originals).filter(f => f.startsWith('a.addon64')).map(f => fs.readFileSync(path.join(originals, f), 'utf8')).sort();
  assert.deepStrictEqual(kept, ['bytes of a.addon64', 'newer version']);
  await backends.restore(dir);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a.addon64'), 'utf8'), 'newer version');
});

test('a failure half-way puts every file and the record back', async () => {
  const dir = makeGame(['Game.exe', 'a.addon64', 'b.addon64', ...OURS]);
  writeManifest(dir, 'Game.exe');
  const before = snapshot(dir, true);
  const real = fs.promises.unlink;
  fs.promises.unlink = async (file) => {
    if (path.basename(file) === 'b.addon64' && path.dirname(file) === dir) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return real(file);
  };
  try { await assert.rejects(approveAll(dir), /busy/); }
  finally { fs.promises.unlink = real; }
  const after = snapshot(dir, true);
  for (const [rel, hash] of Object.entries(before)) assert.strictEqual(after[rel], hash, rel);
  assert.ok(!fs.existsSync(path.join(dir, '_DLSS5_Backup', 'pending-switch.json')));
});

test('switching route keeps a moved file aside; Restore still returns it over ours', async () => {
  const dir = makeGame(['Game.exe', 'dxgi.dll', 'a.addon64', 'b.addon64']);
  const exePath = path.join(dir, 'Game.exe');
  const original = snapshot(dir);
  await approveAll(dir, { exePath });
  // Stand-in for an install that writes one of the moved names.
  const m = core.beginManifest(dir, exePath, 'dxgi');
  assert.strictEqual(m.noInstall, undefined, 'an install clears the flag');
  m.route = 'native';
  await core.writeTracked(m, dir, path.join(dir, 'a.addon64'), 'ours', { kind: 'addon' });
  await core.saveActiveManifest(dir, m);
  assert.ok(!m.added.includes('a.addon64'));
  assert.ok(!crashDoctor.diagnoseGame(dir).conflictingFiles.includes('a.addon64'), 'ours while the install is active');

  await core.restoreFiles(dir, m, () => {}, { keepDisplaced: true });
  await core.saveActiveManifest(dir, m);
  assert.ok(!fs.existsSync(path.join(dir, 'a.addon64')), 'ours removed, theirs still in the backup');
  assert.ok(!fs.existsSync(path.join(dir, 'b.addon64')));

  await backends.restore(dir);
  assert.deepStrictEqual(snapshot(dir), original);
});

test('an approved config.blk change is undone by Restore, .bak included', async () => {
  const dir = makeGame(['win64/aces.exe', 'win64/sl.dlss_nr.dll', 'win64/nvngx_dlssnr.dll']);
  fs.writeFileSync(path.join(dir, 'config.blk'), 'video{\r\n  driver:t="dx11"\r\n}\r\n');
  const exePath = path.join(dir, 'win64', 'aces.exe');
  const original = snapshot(dir);
  const d = crashDoctor.diagnoseGame(dir, exePath);
  assert.deepStrictEqual(d.proposedActions.map(a => a.type), ['config']);
  assert.deepStrictEqual(snapshot(dir), original);
  const r = await approveAll(dir, { exePath });
  assert.strictEqual(r.engineConfigOptimization.updated, true);
  assert.match(fs.readFileSync(path.join(dir, 'config.blk'), 'utf8'), /neuralRendering:b=yes/);
  await backends.restore(dir);
  assert.deepStrictEqual(snapshot(dir), original);
});

// The two places that used to run it unasked, and the wording around it.
const source = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');
const between = (text, from, to) => { const a = text.indexOf(from); assert.ok(a >= 0, from); return text.slice(a, text.indexOf(to, a + 1)); };

test('nothing runs Crash Doctor\'s changes except the approved path', () => {
  const renderer = source('src', 'renderer', 'renderer.js');
  assert.ok(!between(renderer, 'async function openSheet(', '\nasync function ').includes('optimizeGameProfile'));
  assert.ok(!between(renderer, 'async function runJob(', '\nfunction closeSheet').includes('optimizeGameProfile'));
  assert.strictEqual(renderer.split('optimizeGameProfile').length - 1, 1, 'one caller');
  const doctor = between(renderer, 'async function runCrashDoctor(', '\nasync function runJob');
  assert.ok(doctor.indexOf('await ask(') < doctor.indexOf('optimizeGameProfile'), 'asks first');
  assert.ok(doctor.includes('safeDefault: true'));
  const main = source('main.js');
  assert.strictEqual(main.split('crashDoctor.optimizeGame(').length - 1, 1, 'one caller');
  assert.ok(!between(main, "ipcMain.handle('install',", "\nipcMain.handle('restore'").includes('crashDoctor.'));
});

test('no screen claims a game was optimized or is crash-free', () => {
  for (const file of ['renderer.js', 'theme2.js', 'i18n.js']) {
    assert.doesNotMatch(source('src', 'renderer', file), /Auto-Scanned|100% crash-free|zero crash risk|automatically purged/i, file);
  }
});
