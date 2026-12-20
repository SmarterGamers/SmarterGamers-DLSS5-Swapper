'use strict';
// Crash Doctor must not undo the app's own Native DLSS (RenoDX) install.
// Reported Dec 14, 2026 (Swapper 2.4.1): the native route installs RenoDX plus
// the app's own DLSS 5 Overlay (F8) add-on; Crash Doctor counted the two as a
// "multiple add-on" conflict, and the game sheet then ran optimizeGame on its
// own, deleting the install and resetting the manifest to pure-native.
// Run: npm test

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const crashDoctor = require('../src/core/crash-doctor');

const OVERLAY = 'dlss5-lab-overlay-0123456789abcdef.addon64';

function makeGame(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-cd-overlay-'));
  fs.writeFileSync(path.join(dir, 'FakeGame.exe'), 'MZ');
  for (const name of files) fs.writeFileSync(path.join(dir, name), 'x');
  return dir;
}

function writeManifest(dir, manifest) {
  fs.mkdirSync(path.join(dir, '_DLSS5_Backup'), { recursive: true });
  fs.writeFileSync(path.join(dir, '_DLSS5_Backup', 'manifest.json'), JSON.stringify(manifest));
}

function nativeManifest(dir) {
  return {
    version: 1,
    backupPrefix: 'originals/test',
    game: { dir, exe: 'FakeGame.exe', api: 'dxgi', apiLabel: 'DirectX 12' },
    replaced: [],
    added: ['renodx-dlss5.addon64', OVERLAY],
    addedDirs: [],
    reshade: { installedByUs: true, file: 'dxgi.dll', filesAdded: [] },
    route: 'native',
    labOverlay: { sha256: '0123456789abcdef', rel: OVERLAY, route: 'native', architecture: 64 }
  };
}

test('a normal native install (RenoDX + our own overlay) is not an add-on conflict', () => {
  const dir = makeGame(['renodx-dlss5.addon64', OVERLAY]);
  try {
    writeManifest(dir, nativeManifest(dir));
    const d = crashDoctor.diagnoseGame(dir);
    assert.strictEqual(d.hasAddonConflict, false);
    assert.deepStrictEqual(d.conflictingFiles, []);
    assert.strictEqual(d.canAutoFix, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('two add-ons that are not our tracked overlay are still flagged', () => {
  const dir = makeGame(['renodx-dlss5.addon64', 'someone-else.addon64']);
  try {
    const d = crashDoctor.diagnoseGame(dir, path.join(dir, 'FakeGame.exe'));
    assert.strictEqual(d.hasAddonConflict, true);
    assert.strictEqual(d.conflictingFiles.length, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an overlay file the manifest does not track still counts as an add-on', () => {
  const dir = makeGame(['renodx-dlss5.addon64', OVERLAY]);
  try {
    const m = nativeManifest(dir);
    delete m.labOverlay;
    m.added = ['renodx-dlss5.addon64'];
    writeManifest(dir, m);
    const d = crashDoctor.diagnoseGame(dir);
    assert.strictEqual(d.hasAddonConflict, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('opening a game sheet never runs the optimizer on its own', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'renderer.js'), 'utf8');
  const start = src.indexOf('async function openSheet(');
  assert.ok(start >= 0, 'openSheet not found');
  const next = src.indexOf('\nasync function ', start + 1);
  const body = src.slice(start, next > 0 ? next : undefined);
  assert.ok(!body.includes('optimizeGameProfile'), 'openSheet must not call optimizeGameProfile');
});
