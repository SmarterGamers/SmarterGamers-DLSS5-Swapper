'use strict';
// F8 overlay when the Swapper runs as administrator (Kyle Towns, Nov 27, 2026).
// The panel talks to the game over a named pipe. Run: npm test

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const elevation = require('../src/core/elevation');

test('elevation is read from the integrity level, and a failed check means no', async () => {
  const group = sid => async () => `"Mandatory Label\\Level","Label","${sid}",""`;
  assert.strictEqual(await elevation.isElevated(group('S-1-16-12288'), 'win32'), true);
  assert.strictEqual(await elevation.isElevated(group('S-1-16-16384'), 'win32'), true);
  assert.strictEqual(await elevation.isElevated(group('S-1-16-8192'), 'win32'), false);
  assert.strictEqual(await elevation.isElevated(async () => { throw new Error('blocked'); }, 'win32'), false);
  assert.strictEqual(await elevation.isElevated(group('S-1-16-12288'), 'linux'), false);
});

test('the overlay pipe is opened up only when the app is elevated', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'overlay-bridge.js'), 'utf8');
  assert.match(src, /await elevation\.isElevated\(\) \? \{ readableAll: true, writableAll: true \} : \{\}/);
});

// The real thing, on a machine where the tests run as administrator (GitHub's
// Windows runner does): a program without administrator rights must be able to
// write to the pipe with the fix, and cannot without it.
test('a program without administrator rights reaches an elevated pipe', async (t) => {
  if (process.platform !== 'win32' || !await elevation.isElevated()) return t.skip('needs an elevated Windows process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-pipe-'));
  const client = path.join(dir, 'client.js');
  fs.writeFileSync(client, `
    const fs = require('fs');
    let out;
    try { const h = fs.openSync(process.argv[2], 'r+'); fs.closeSync(h); out = 'connected'; } catch (e) { out = e.code; }
    fs.writeFileSync(process.argv[3], out);
  `);
  const attempt = async (access) => {
    const pipe = `\\\\.\\pipe\\sg-test-${crypto.randomBytes(8).toString('hex')}`;
    const answer = path.join(dir, crypto.randomBytes(4).toString('hex') + '.txt');
    const server = net.createServer(s => { s.on('error', () => {}); s.resume(); });
    await new Promise((ok, no) => { server.once('error', no); server.listen({ path: pipe, ...access }, ok); });
    try {
      // Basic User: the same account with its administrator rights removed.
      execFile('runas.exe', ['/trustlevel:0x20000', `"${process.execPath}" "${client}" "${pipe}" "${answer}"`],
        { windowsHide: true, windowsVerbatimArguments: false }, () => {});
      for (let i = 0; i < 100; i++) {
        if (fs.existsSync(answer) && fs.readFileSync(answer, 'utf8')) return fs.readFileSync(answer, 'utf8');
        await new Promise(r => setTimeout(r, 100));
      }
      return 'no answer';
    } finally { server.close(); }
  };
  const before = await attempt({});
  const after = await attempt({ readableAll: true, writableAll: true });
  t.diagnostic(`default pipe: ${before}; opened pipe: ${after}`);
  if (before === 'no answer' && after === 'no answer') return t.skip('could not start a program without administrator rights here');
  assert.strictEqual(after, 'connected');
});
