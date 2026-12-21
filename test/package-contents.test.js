'use strict';
// The packager includes the whole folder unless told what the app consists of.
// 2.4.1 shipped the developer's private scratch folder that way.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const { build } = require('../package.json');

test('the package lists exactly what the app consists of', () => {
  assert.ok(Array.isArray(build.files) && build.files.length, 'build.files must be an allow list');
  for (const pattern of build.files) {
    assert.doesNotMatch(pattern, /^(\*|!|\.)/, `${pattern}: name what ships, do not subtract from everything`);
    assert.doesNotMatch(pattern, /^(scratch|test|dist|node_modules)\b/, pattern);
    assert.ok(fs.existsSync(path.join(root, pattern.replace(/\/\*\*.*$/, ''))), `${pattern} does not exist`);
  }
  for (const needed of ['main.js', 'preload.js', 'overlay-preload.js', 'src/**/*', 'assets/**/*']) assert.ok(build.files.includes(needed), needed);
});
