'use strict';
// Where the in-game F8 panel looks for this app.
//
// The panel add-on (resources/overlay/dlss5-lab-overlay.addon64) is a prebuilt
// file. It reads %APPDATA%\dlss5-swapper for the connection token and the
// hotkey, and opens \\.\pipe\dlss5-swapper-overlay-<token>. Those names are
// compiled in. When this app got its own name, its data folder moved and the
// panel kept waiting in the old one: F8 never connected, and a changed hotkey
// never reached the game. So the overlay files stay under the add-on's name,
// whatever the app is called. test/overlay-home.test.js compares it with the
// strings inside the add-on.
const fs = require('fs');
const path = require('path');

const FOLDER = 'dlss5-swapper';
const PREFERENCES = 'overlay-preferences.json';

/** The add-on's folder. Settings saved by 2.3.0 to 2.4.2 are carried over once. */
function overlayHome(appData, userData) {
  const home = path.join(appData, FOLDER);
  try {
    const from = path.join(userData, PREFERENCES), to = path.join(home, PREFERENCES);
    if (path.resolve(userData) !== path.resolve(home) && fs.existsSync(from) && !fs.existsSync(to)) {
      fs.mkdirSync(home, { recursive: true });
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    }
  } catch { /* the defaults still work */ }
  return home;
}

module.exports = { FOLDER, overlayHome };
