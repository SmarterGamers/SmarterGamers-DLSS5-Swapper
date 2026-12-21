'use strict';
// F8 panel stuck on "Waiting for the shared panel design" in every game, and a
// changed hotkey that did nothing (Kyle Towns, Staffan Ernstsson). Reproduced in
// Way of the Hunter on Dec 21, 2026. Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { FOLDER, overlayHome } = require('../src/core/overlay-home');
const preferences = require('../src/overlay-preferences');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sg-home-'));

test('the app uses the folder and pipe name compiled into the add-on', () => {
  const addon = fs.readFileSync(path.join(root, 'resources', 'overlay', 'dlss5-lab-overlay.addon64'));
  const has = text => addon.includes(Buffer.from(text + '\0', 'utf16le'));
  assert.ok(has(`\\${FOLDER}`), 'folder under %APPDATA%');
  assert.ok(has(`\\\\.\\pipe\\${FOLDER}-overlay-`), 'pipe name');
  assert.ok(has('\\overlay-bridge.endpoint') && has('\\overlay-preferences.json'), 'file names');
});

test('the home does not depend on what the app is called', () => {
  const appData = temp();
  assert.strictEqual(overlayHome(appData, path.join(appData, 'SmarterGamers DLSS 5 Swapper')), path.join(appData, 'dlss5-swapper'));
});

test('the panel, the Overlay page and the installer all use it', () => {
  const main = read('main.js'), ipc = read('src/overlay-ipc.js'), bridge = read('src/overlay-bridge.js');
  assert.match(main, /overlay-bridge'\)\(\{ BrowserWindow, userData: overlayFolder\(\) \}\)/);
  assert.match(main, /overlay-preferences'\)\.read\(overlayFolder\(\)\)/);
  assert.match(ipc, /overlay-preferences'\)\.read\(overlayFolder\(\)\)/);
  assert.match(ipc, /overlay-preferences'\)\.save\(overlayFolder\(\),patch\)/);
  assert.match(bridge, /const profile = path\.basename\(userData\)/);
  assert.match(bridge, /\$\{profile\}-overlay-\$\{token\}/);
});

test('a hotkey saved by an older version is carried over once, and never overwrites a newer one', () => {
  const appData = temp(), userData = path.join(appData, 'SmarterGamers DLSS 5 Swapper');
  preferences.save(userData, { hotkey: { key: 121, mods: 0 } });
  const home = overlayHome(appData, userData);
  assert.strictEqual(preferences.read(home).hotkey.key, 121);
  preferences.save(home, { hotkey: { key: 122, mods: 0 } });
  overlayHome(appData, userData);
  assert.strictEqual(preferences.read(home).hotkey.key, 122);
  assert.strictEqual(preferences.read(userData).hotkey.key, 121, 'the old file is left alone');
});
