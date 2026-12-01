'use strict';

// Where a game keeps its own DirectX 12 Agility SDK (D3D12Core.dll). The folder
// is whatever the game's D3D12SDKPath export names, so it varies by engine:
//   D3D12\ and D3D12\x64\  - Unreal and most Steam builds
//   d3d12\                 - Xbox (GDK) builds, e.g. Forza Horizon 6
//   x64\                   - Battlefield 6 (and its SP\x64\)
// The lower-case spellings only matter on a case-sensitive file system
// (Steam Play / Proton). One list, used by the scanner, the installer guard
// and Crash Doctor, so the three can never disagree about a game again.

const fs = require('fs');
const path = require('path');

const SUBFOLDERS = [[], ['D3D12'], ['D3D12', 'x64'], ['d3d12'], ['d3d12', 'x64'], ['x64']];

function agilitySdkPath(gameDir, exeDir) {
  const roots = [...new Set([exeDir, gameDir].filter(Boolean))];
  for (const root of roots) {
    for (const sub of SUBFOLDERS) {
      const file = path.join(root, ...sub, 'D3D12Core.dll');
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

module.exports = { agilitySdkPath };
