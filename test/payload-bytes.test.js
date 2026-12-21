'use strict';
// The app refuses a Feeder payload whose bytes differ from the pinned release.
// Git used to rewrite its line endings, so a build from a clean checkout had a
// Feeder route that always failed. Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { scanSource } = require('../src/core/scan');

test('a checkout carries the exact Feeder files the app accepts', () => {
  const { feeder } = scanSource(path.join(__dirname, '..', 'resources', 'payload'));
  assert.ok(feeder, 'no Feeder payload');
  assert.strictEqual(feeder.releaseVerified, true);
});
