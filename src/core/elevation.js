'use strict';
// Whether this process runs as administrator. Windows lists the integrity level
// among the token's groups; high (12288) or system (16384) means elevated.
const path = require('path');
const { execFile } = require('child_process');

function run() {
  const whoami = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
  return new Promise((resolve, reject) => {
    execFile(whoami, ['/groups', '/fo', 'csv', '/nh'], { timeout: 5000, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

async function isElevated(runner = run, platform = process.platform) {
  if (platform !== 'win32') return false;
  try { return /S-1-16-(?:12288|16384)\b/.test(await runner()); }
  catch { return false; }
}

module.exports = { isElevated };
