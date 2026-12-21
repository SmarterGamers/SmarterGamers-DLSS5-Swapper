'use strict';

/**
 * DLSS 5 Swapper - Crash Doctor
 *
 * Reads game crash logs (NVIDIA Aftermath .nv-gpudmp dumps, Unreal Engine
 * FGenericCrashContext XML) and looks for known conflicts between injected files.
 *
 * Two rules hold everywhere in this file:
 *  1. diagnoseGame only reads. It never changes a game.
 *  2. optimizeGame changes only what the person approved, and only files this
 *     app did not install. They are moved into _DLSS5_Backup, never deleted, so
 *     Restore originals puts them back.
 */

const fs = require('fs');
const path = require('path');
const pe = require('./pe');
const journal = require('./file-journal');

// Known crash codes
const CRASH_CODES = {
  '0x887A0006': {
    name: 'DXGI_ERROR_DEVICE_HUNG',
    description: 'The GPU device hung due to an invalid command or pipeline deadlock (Timeout Detection and Recovery / TDR).'
  },
  '0x887A0005': {
    name: 'DXGI_ERROR_DEVICE_REMOVED',
    description: 'The GPU device was removed, reset, or encountered an unrecoverable driver crash.'
  },
  '0x887A0001': {
    name: 'DXGI_ERROR_INVALID_CALL',
    description: 'The application provided invalid parameters to the DirectX Graphics Infrastructure.'
  },
  '0x887A002B': {
    name: 'DXGI_ERROR_ACCESS_DENIED',
    description: 'Access denied to DirectX Graphics Infrastructure device or resource.'
  }
};

/**
 * Searches potential LocalAppData directories for Unreal Engine / game logs
 */
function getPotentialLocalAppDataDirs(gameDir, exePath) {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return [];

  const candidates = new Set();
  const dirName = path.basename(gameDir);
  candidates.add(dirName);

  if (exePath) {
    const exeName = path.basename(exePath, path.extname(exePath));
    candidates.add(exeName);
    // Remove common Unreal shipping suffixes
    const stripped = exeName
      .replace(/-Win64-Shipping$/i, '')
      .replace(/Client-Win64-Shipping$/i, '')
      .replace(/-Shipping$/i, '')
      .replace(/Client$/i, '');
    if (stripped) candidates.add(stripped);
  }

  // Also look for game folder sub-names (e.g. Wardogs/Wardogs)
  try {
    const subdirs = fs.readdirSync(gameDir, { withFileTypes: true });
    for (const d of subdirs) {
      if (d.isDirectory()) {
        candidates.add(d.name);
      }
    }
  } catch {}

  const result = [];
  for (const name of candidates) {
    const logDir = path.join(localAppData, name, 'Saved', 'Logs');
    if (fs.existsSync(logDir)) result.push(logDir);
    const crashesDir = path.join(localAppData, name, 'Saved', 'Crashes');
    if (fs.existsSync(crashesDir)) result.push(crashesDir);
  }

  return result;
}

/**
 * Parses binary or text Aftermath crash dumps (.nv-gpudmp / .nvdbg)
 */
function parseGpuCrashDump(filePath) {
  try {
    const stat = fs.statSync(filePath);
    // Read up to 2MB to find crash context XML
    const readSize = Math.min(stat.size, 2 * 1024 * 1024);
    const buffer = Buffer.alloc(readSize);
    const fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buffer, 0, readSize, 0);
    fs.closeSync(fd);

    const str = buffer.toString('binary');
    const xmlMatch = str.match(/<FGenericCrashContext>[\s\S]*?<\/FGenericCrashContext>/);
    if (!xmlMatch) return null;

    const xml = xmlMatch[0];
    const extract = (tag) => {
      const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`));
      return m ? m[1].trim() : null;
    };

    return {
      file: path.basename(filePath),
      filePath,
      fileSize: stat.size,
      mtime: stat.mtime,
      crashType: extract('CrashType'),
      errorMessage: extract('ErrorMessage'),
      secondsSinceStart: Number(extract('SecondsSinceStart')) || null,
      gameName: extract('GameName'),
      engineVersion: extract('EngineVersion'),
      gpuBrand: extract('Misc.PrimaryGPUBrand') || extract('RHI.AdapterName'),
      rhiName: extract('RHI.RHIName'),
      deviceRemovedReason: extract('RHI.DeviceRemovedReason'),
      deviceRemovedReasonCode: extract('RHI.DeviceRemovedReasonCode'),
      d3dDeviceRemovedReason: extract('GPUCrash.D3DDeviceRemovedReason'),
      isStuck: extract('Misc.IsStuck') === 'true',
      stuckThreadId: extract('Misc.StuckThreadId'),
      baseDir: extract('BaseDir')
    };
  } catch (err) {
    return null;
  }
}

/**
 * Scans a directory for crash dumps
 */
function findCrashDumps(gameDir, exePath) {
  const searchDirs = [
    ...getPotentialLocalAppDataDirs(gameDir, exePath),
    path.join(gameDir, 'Saved', 'Logs'),
    path.join(gameDir, 'Saved', 'Crashes'),
    path.dirname(exePath || gameDir)
  ];

  const dumps = [];
  const visited = new Set();

  for (const dir of searchDirs) {
    if (!dir || visited.has(path.resolve(dir).toLowerCase())) continue;
    visited.add(path.resolve(dir).toLowerCase());

    if (!fs.existsSync(dir)) continue;

    try {
      const files = fs.readdirSync(dir);
      for (const file of files) {
        if (/\.(nv-gpudmp|nvdbg|dmp)$/i.test(file)) {
          const fullPath = path.join(dir, file);
          const parsed = parseGpuCrashDump(fullPath);
          if (parsed) {
            dumps.push(parsed);
          } else {
            const stat = fs.statSync(fullPath);
            dumps.push({
              file,
              filePath: fullPath,
              fileSize: stat.size,
              mtime: stat.mtime,
              crashType: 'DumpFile',
              errorMessage: 'Binary Crash Dump'
            });
          }
        }
      }
    } catch {}
  }

  // Sort most recent first, prioritizing rich parsed XML dumps over raw companion dumps
  return dumps.sort((a, b) => {
    const timeDiff = b.mtime.getTime() - a.mtime.getTime();
    if (Math.abs(timeDiff) < 15000) {
      const aRich = Boolean(a.deviceRemovedReasonCode || a.engineVersion);
      const bRich = Boolean(b.deviceRemovedReasonCode || b.engineVersion);
      if (bRich && !aRich) return 1;
      if (aRich && !bRich) return -1;
    }
    return timeDiff;
  });
}

/**
 * Checks for D3D12 Agility SDK in or below game directory
 */
function findAgilitySdk(gameDir, exeDir) {
  return require('./agility-sdk').agilitySdkPath(gameDir, exeDir);
}

// The names Windows will load from the game's own folder in place of a system
// DLL - which is what makes them proxy hooks. ReShade, OptiScaler, ASI loaders
// and closed frame-generation unlockers (one sold as "rename it to version.dll
// or dxgi.dll until the game starts") all ride on these.
const PROXY_NAMES = /^(dxgi|version|winmm|dinput8|d3d11|d3d12|dbghelp|wininet|winhttp)\.dll$|\.asi$/i;

// A proxy this app did not put there and that is not ReShade or Microsoft's own
// copy. Such a file belongs to another mod: Crash Doctor names it and never
// deletes it, because there is no backup of it to put back.
function classifyProxy(gameDir, file, manifest) {
  const rel = path.relative(gameDir, file);
  const owned = ownedFiles(manifest).has(relKey(rel));
  let reshade = false;
  let microsoft = false;
  try { reshade = pe.versionMentions(file, 'ReShade'); } catch {}
  try { microsoft = !reshade && pe.versionMentions(file, 'Microsoft'); } catch {}
  return { rel, owned, reshade, microsoft, foreign: !owned && !reshade && !microsoft };
}

// The newest NVIDIA driver timeout Windows logged (nvlddmkm event 153) in the
// last 14 days, or null. Read once per 5 minutes: diagnoseGame runs for every
// game card. Replaceable in tests through _setDriverTimeoutProbe.
let driverTimeoutCache = null;
let driverTimeoutProbe = () => {
  if (process.platform !== 'win32') return null;
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync('wevtutil', ['qe', 'System', '/c:1', '/rd:true', '/f:xml',
      "/q:*[System[Provider[@Name='nvlddmkm'] and (EventID=153) and TimeCreated[timediff(@SystemTime) <= 1209600000]]]"],
      { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const m = /SystemTime=['"]([^'"]+)['"]/.exec(out);
    return m ? new Date(m[1]) : null;
  } catch { return null; }
};
function latestDriverTimeout() {
  const now = Date.now();
  if (!driverTimeoutCache || now - driverTimeoutCache.at > 5 * 60 * 1000) {
    driverTimeoutCache = { at: now, value: driverTimeoutProbe() };
  }
  return driverTimeoutCache.value;
}
function _setDriverTimeoutProbe(fn) { driverTimeoutProbe = fn; driverTimeoutCache = null; }

// DLSS 310.9.0 / 310.9.1 is only a suspect with evidence: the game must load
// Streamline 2.11 (the pairing the timeout reports name) AND Windows must have
// logged a driver timeout since that DLL landed in the folder. On version alone
// this flagged - and auto-reverted - the swapper's own 310.9.1 swap, although
// Cyberpunk 2077 ships 310.9.1 itself and Flight Simulator 2024 ran 310.9.1 +
// Streamline 2.11.1 through a free flight with no timeout (RTX 5060 Ti, driver
// 621.24, 2026-12-01).
function previewDlssSuspect(dllPath, exeDir, hasNativeSlDlssNr) {
  if (hasNativeSlDlssNr || !dllPath || !fs.existsSync(dllPath)) return false;
  let version = null;
  try { version = pe.getFileVersion(dllPath); } catch { return false; }
  if (!version || !/^310\.9\.[01]\./.test(version)) return false;
  let slVersion = null;
  try { slVersion = pe.getFileVersion(path.join(exeDir, 'sl.interposer.dll')); } catch {}
  if (!slVersion || !/^2\.11\./.test(slVersion)) return false;
  const timeout = latestDriverTimeout();
  if (!timeout) return false;
  try { return timeout.getTime() >= fs.statSync(dllPath).mtimeMs; } catch { return false; }
}

/**
 * Checks if game has a native Unreal Engine NVIDIA DLSS plugin directory
 */
function findNativeDlssPlugin(gameDir) {
  const pluginPaths = [
    path.join(gameDir, 'win64', 'nvngx_dlss.dll'),
    path.join(gameDir, 'Wardogs', 'Plugins', 'External', 'Nvidia', 'DLSS', 'Binaries', 'ThirdParty', 'Win64', 'nvngx_dlss.dll'),
    path.join(gameDir, 'Engine', 'Plugins', 'Marketplace', 'DLSS', 'Binaries', 'ThirdParty', 'Win64', 'nvngx_dlss.dll'),
    path.join(gameDir, 'Plugins', 'NVIDIA', 'DLSS', 'Binaries', 'ThirdParty', 'Win64', 'nvngx_dlss.dll'),
    path.join(gameDir, 'Plugins', 'External', 'Nvidia', 'DLSS', 'Binaries', 'ThirdParty', 'Win64', 'nvngx_dlss.dll')
  ];

  for (const p of pluginPaths) {
    if (fs.existsSync(p)) return p;
  }

  // Recursive search in Plugins or subdirectories for nvngx_dlss.dll
  try {
    const skipDirs = new Set([
      '.git', 'node_modules', '_dlss5_backup', '_dlss5_mod_disabled',
      'win-arm64ec', 'arm64', 'win32', 'saved', 'intermediate', 'deriveddatacache'
    ]);
    const findInDir = (dir, depth = 0) => {
      if (depth > 6) return null;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return null;
      }
      for (const e of entries) {
        if (e.isFile() && /^nvngx_dlss\.dll$/i.test(e.name)) {
          return path.join(dir, e.name);
        }
      }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const lower = e.name.toLowerCase();
        if (skipDirs.has(lower)) continue;
        const matchesStructure = depth === 0 ||
          /(plugins|external|nvidia|dlss|streamline|thirdparty|binaries|win64|engine|marketplace)/i.test(e.name) ||
          e.name.toLowerCase() === path.basename(gameDir).toLowerCase();
        if (matchesStructure) {
          const res = findInDir(path.join(dir, e.name), depth + 1);
          if (res) return res;
        }
      }
      return null;
    };
    return findInDir(gameDir);
  } catch {
    return null;
  }
}

/**
 * Optimizes Dagor Engine (War Thunder) config.blk for Native DLSS 5 Neural Rendering
 */
function optimizeDagorConfigBlk(gameDir) {
  const configPath = path.join(gameDir, 'config.blk');
  if (!fs.existsSync(configPath)) return null;
  let content;
  try {
    content = fs.readFileSync(configPath, 'utf8');
  } catch {
    return null;
  }

  const backupPath = path.join(gameDir, 'config.blk.bak');
  try {
    if (!fs.existsSync(backupPath)) {
      fs.writeFileSync(backupPath, content, 'utf8');
    }
  } catch {}

  let updated = content;

  // Helper to update or insert a key inside a named top-level block (e.g. video{ ... } or graphics{ ... })
  const setBlockKey = (src, blockName, keyName, typeTag, valueStr) => {
    const blockRe = new RegExp(`(^|\\r?\\n)(${blockName}\\s*\\{)([\\s\\S]*?)(\\r?\\n\\})`, 'i');
    const match = src.match(blockRe);
    if (!match) return src;
    let body = match[3];
    const keyRe = new RegExp(`(^|\\r?\\n)([ \\t]*)${keyName}:${typeTag}=[^\\r\\n]*`, 'i');
    if (keyRe.test(body)) {
      body = body.replace(keyRe, `$1$2${keyName}:${typeTag}=${valueStr}`);
    } else {
      body = body + `\r\n  ${keyName}:${typeTag}=${valueStr}`;
    }
    return src.replace(blockRe, `$1$2${body}$4`);
  };

  // 1. DirectX 12 is mandatory for Dagor Engine's Streamline 2.14 DLSS 5 Neural Rendering path
  updated = setBlockKey(updated, 'video', 'driver', 't', '"dx12"');
  // 2. Enable Native DLSS 5 Neural Rendering (DataBlock::getBool("neuralRendering", false))
  updated = setBlockKey(updated, 'video', 'neuralRendering', 'b', 'yes');
  // 3. Ensure DLSS Super Resolution Quality + NVIDIA Reflex Low Latency
  updated = setBlockKey(updated, 'video', 'antialiasing_mode', 't', '"dlss"');
  updated = setBlockKey(updated, 'video', 'antialiasing_upscaling', 't', '"quality"');
  updated = setBlockKey(updated, 'video', 'antialiasing_sharpening', 'i', '15');
  updated = setBlockKey(updated, 'video', 'latency', 'i', '1');
  // 4. Enable F9 live toggle for DLSS 5 Neural Rendering comparison in debug block
  updated = setBlockKey(updated, 'debug', 'remapF9toDLSS5', 'b', 'yes');
  // 5. Tune heavy frametime settings in graphics block for locked 60+ FPS on 8GB VRAM @ 1440p
  updated = setBlockKey(updated, 'graphics', 'mirrorQuality', 'i', '5');
  updated = setBlockKey(updated, 'graphics', 'grassRadiusMul', 'r', '1.0');
  updated = setBlockKey(updated, 'graphics', 'rendinstDistMul', 'r', '1.8');

  if (updated !== content) {
    try {
      fs.writeFileSync(configPath, updated, 'utf8');
      return {
        updated: true,
        configPath,
        backupPath
      };
    } catch {
      return { updated: false, configPath };
    }
  }
  return { updated: false, configPath, alreadyOptimized: true };
}

const relKey = rel => String(rel).replace(/\\/g, '/').toLowerCase();

// Every file the install record says this app put in the game. The record is the
// source of truth, not a list of file names: another mod can use the same names.
// Entries under `replaced` are ours too (our version is in the game, the
// original is in the backup), except files Crash Doctor moved aside.
function ownedFiles(manifest) {
  const owned = new Set();
  if (!manifest) return owned;
  const add = rel => { if (typeof rel === 'string' && rel) owned.add(relKey(rel)); };
  const list = value => (Array.isArray(value) ? value : []);
  list(manifest.added).forEach(add);
  for (const item of list(manifest.replaced)) if (item && (item.kind !== 'displaced' || item.occupied)) add(item.rel);
  add(manifest.labOverlay?.rel);
  const exeDir = typeof manifest.game?.exe === 'string' ? path.dirname(manifest.game.exe) : '.';
  const beside = name => { if (typeof name === 'string' && name) add(path.join(exeDir, name)); };
  list(manifest.reshade?.filesAdded).forEach(beside);
  if (manifest.reshade?.installedByUs) beside(manifest.reshade.file);
  return owned;
}

// Files the current ReShade-based install needs and the folder no longer has -
// antivirus, a game update or a file check removed them. Reported, never acted on.
function missingOwnFiles(gameDir, manifest) {
  if (!manifest || !['native', 'feeder'].includes(manifest.route) || !manifest.game?.exe) return [];
  const exeDir = path.dirname(manifest.game.exe);
  const expected = [];
  if (manifest.reshade?.installedByUs && manifest.reshade.file) expected.push(path.join(exeDir, manifest.reshade.file));
  if (manifest.labOverlay?.rel) expected.push(manifest.labOverlay.rel);
  for (const rel of Array.isArray(manifest.added) ? manifest.added : []) {
    if (/(^|[\\/])(renodx-dlss5\.addon64|nvngx_dlssnr\.dll)$/i.test(rel)) expected.push(rel);
  }
  return [...new Set(expected)].filter(rel => !fs.existsSync(path.join(gameDir, rel)));
}

function readManifest(gameDir) {
  const file = path.join(gameDir, '_DLSS5_Backup', 'manifest.json');
  if (fs.existsSync(file)) {
    try { return { manifest: JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')), active: true, unreadable: false }; }
    catch { return { manifest: null, active: true, unreadable: true }; }
  }
  // Our files can outlive their active record (#325). They are still ours.
  let retired = null;
  try { retired = require('./apply').recoverableManifest(gameDir); } catch {}
  return { manifest: retired ? retired.manifest : null, active: false, unreadable: false };
}

/**
 * Comprehensive Game Crash & Conflict Diagnosis
 */
function diagnoseGame(gameDir, exePath) {
  const record = readManifest(gameDir);
  const manifest = record.manifest;
  const owned = ownedFiles(manifest);
  // With an unreadable record nothing can be proven not to be ours.
  const isOurs = file => record.unreadable || owned.has(relKey(path.relative(gameDir, file)));
  if (!exePath) {
    if (manifest?.game?.exe) exePath = path.join(gameDir, manifest.game.exe);
    if (!exePath && fs.existsSync(path.join(gameDir, 'win64', 'aces.exe'))) {
      exePath = path.join(gameDir, 'win64', 'aces.exe');
    }
  }

  const exeDir = exePath ? path.dirname(exePath) : gameDir;
  const dumps = findCrashDumps(gameDir, exePath);
  const latestDump = dumps.find(d => d.deviceRemovedReasonCode || d.engineVersion) || dumps[0] || null;

  const agilitySdkPath = findAgilitySdk(gameDir, exeDir);
  const nativePluginDlss = findNativeDlssPlugin(gameDir);

  // Check files in exeDir
  let hasDxgi = false;
  let isDxgiReShade = false;
  const addons = [];
  let hasDlssnr = false;
  let hasNativeSlDlssNr = false;
  let slDlssNrVersion = null;
  let hasDisabledLegacyModDir = false;
  const foreignProxies = [];

  if (fs.existsSync(exeDir)) {
    try {
      const files = fs.readdirSync(exeDir);
      for (const file of files) {
        const lower = file.toLowerCase();
        if (PROXY_NAMES.test(file)) {
          const proxy = classifyProxy(gameDir, path.join(exeDir, file), manifest);
          if (proxy.foreign) foreignProxies.push(proxy.rel);
        }
        if (lower === 'dxgi.dll') {
          hasDxgi = true;
          try {
            isDxgiReShade = pe.versionMentions(path.join(exeDir, file), 'ReShade');
          } catch {
            isDxgiReShade = true;
          }
          // A dxgi.dll from another mod is reported below as a foreign proxy
          // instead, so it is named but never moved.
        } else if (lower.endsWith('.addon64') || lower.endsWith('.addon')) {
          addons.push(file);
        } else if (lower === 'nvngx_dlssnr.dll') {
          hasDlssnr = true;
        } else if (lower === 'sl.dlss_nr.dll') {
          hasNativeSlDlssNr = true;
          try { slDlssNrVersion = pe.getFileVersion(path.join(exeDir, file)); } catch {}
        } else if (lower === '_dlss5_mod_disabled') {
          hasDisabledLegacyModDir = true;
        }
      }
    } catch {}
  }

  // Check Engine.ini if available
  let hardwareRayTracingDisabled = false;
  const engineIniPaths = [
    path.join(process.env.LOCALAPPDATA || '', path.basename(gameDir), 'Saved', 'Config', 'WindowsClient', 'Engine.ini'),
    path.join(gameDir, 'Saved', 'Config', 'WindowsClient', 'Engine.ini')
  ];
  for (const ep of engineIniPaths) {
    if (fs.existsSync(ep)) {
      try {
        const content = fs.readFileSync(ep, 'utf8');
        if (/r\.Lumen\.HardwareRayTracing\s*=\s*0/i.test(content)) {
          hardwareRayTracingDisabled = true;
          break;
        }
      } catch {}
    }
  }

  // Check Dagor Engine config.blk if present
  let needsDagorDlss5Config = false;
  const dagorConfigPath = path.join(gameDir, 'config.blk');
  if (hasNativeSlDlssNr && fs.existsSync(dagorConfigPath)) {
    try {
      const blk = fs.readFileSync(dagorConfigPath, 'utf8');
      const hasNr = /neuralRendering:b=yes/i.test(blk);
      const hasDx12 = /driver:t="dx12"/i.test(blk);
      if (!hasNr || !hasDx12) {
        needsDagorDlss5Config = true;
      }
    } catch {}
  }

  // Root cause deduction. `rootCauses` are findings worth acting on, `notes`
  // are facts for the report, `proposedActions` is everything the person can
  // approve - and the only things optimizeGame will ever do.
  const rootCauses = [];
  const notes = [];
  const conflictingFiles = [];
  const proposedActions = [];
  const proposeMove = (file, reason) => {
    if (isOurs(file)) return;
    const rel = path.relative(gameDir, file);
    if (conflictingFiles.includes(rel)) return;
    conflictingFiles.push(rel);
    proposedActions.push({ id: `move:${relKey(rel)}`, type: 'move', rel, reason });
  };

  if (record.unreadable) {
    notes.push('The install record (_DLSS5_Backup\\manifest.json) cannot be read, so files this app installed cannot be told apart from others. Nothing is proposed.');
  }
  const missingFiles = missingOwnFiles(gameDir, manifest);
  if (missingFiles.length) {
    notes.push(`The install record lists files that are no longer in the game folder: ${missingFiles.join(', ')}. Antivirus software or a game update may have removed them. Install again to put them back, or use Restore originals.`);
  }

  // Check 1: Agility SDK vs ReShade dxgi.dll hook
  const dxgiPath = path.join(exeDir, 'dxgi.dll');
  const hasAgilityConflict = Boolean(agilitySdkPath && hasDxgi && isDxgiReShade && !isOurs(dxgiPath));
  if (hasAgilityConflict) {
    rootCauses.push(
      'ReShade (dxgi.dll) is loaded into a DirectX 12 Agility SDK game (D3D12Core.dll). That combination is known to hang or crash at launch.'
    );
    proposeMove(dxgiPath, 'ReShade in a DirectX 12 Agility SDK game, not installed by this app');
  } else if (agilitySdkPath && hasDxgi && isOurs(dxgiPath)) {
    notes.push('This install uses a dxgi.dll hook in a DirectX 12 Agility SDK game, a combination known to hang or crash at launch. If the game does not start, use Restore originals or switch to the Pure Native DLSS route.');
  }

  // Check 1b: another mod's proxy DLL in an Agility SDK game. Same deadlock as
  // check 1, from a file we do not own - the crash-at-launch reported with a
  // frame-generation unlocker in Forza Horizon 6, which ships the Agility SDK
  // (Content\d3d12\D3D12Core.dll). Reported only: removing it is the person's
  // call, with that mod's own instructions.
  const hasForeignProxyConflict = Boolean(agilitySdkPath && foreignProxies.length);
  if (hasForeignProxyConflict) {
    rootCauses.push(
      `Another mod's proxy DLL (${foreignProxies.join(', ')}) is loaded into a DirectX 12 Agility SDK game (${path.relative(gameDir, agilitySdkPath)}). Proxy hooks in Agility SDK games are known to deadlock or crash at launch (DXGI_ERROR_DEVICE_HUNG). It was not installed by this app and is not removed automatically: remove or rename it, then start the game.`
    );
  }

  // Check 2: more than one ReShade add-on. Ours never count against each other:
  // the native and feeder routes install RenoDX plus the app's own in-game
  // overlay (F8), and counting those two made Crash Doctor undo every native
  // install (reported Dec 14, 2026, Swapper 2.4.1).
  const otherAddons = addons.filter(name => !isOurs(path.join(exeDir, name)));
  const hasAddonConflict = otherAddons.length > 0 && addons.length > 1;
  if (hasAddonConflict) {
    rootCauses.push(
      `More than one ReShade add-on is loaded, including ${otherAddons.join(', ')}, which this app did not install. Add-ons that hook the same DirectX 12 calls can conflict and crash the game.`
    );
  }
  if (hasAddonConflict) {
    for (const name of otherAddons) proposeMove(path.join(exeDir, name), 'ReShade add-on not installed by this app');
  }

  // Check 3: a neural rendering runtime beside a game that has no use for it.
  // Ours is part of the route the person picked, so it is never a conflict.
  const dlssnrPath = path.join(exeDir, 'nvngx_dlssnr.dll');
  const isGpuAmpereOrTuring = latestDump?.gpuBrand ? /RTX\s*(30|20|16)/i.test(latestDump.gpuBrand) : false;
  const hasDlssnrConflict = Boolean(hasDlssnr && !isOurs(dlssnrPath) && !hasNativeSlDlssNr && (isGpuAmpereOrTuring || hardwareRayTracingDisabled || nativePluginDlss));
  if (hasDlssnrConflict) {
    rootCauses.push(
      'nvngx_dlssnr.dll is beside a game that does not ship Streamline DLSS-NR support (sl.dlss_nr.dll). This app did not install it here.'
    );
    proposeMove(dlssnrPath, 'DLSS-NR runtime not installed by this app');
  }

  // Check 4: Preview / Unstable Neural DLSS DLL (310.9.1.0) on non-DLSS5 Streamline 2.11 games
  let dlssVersion = null;
  let dlssPath = null;
  if (fs.existsSync(path.join(exeDir, 'nvngx_dlss.dll'))) {
    dlssPath = path.join(exeDir, 'nvngx_dlss.dll');
  } else if (nativePluginDlss && fs.existsSync(nativePluginDlss)) {
    dlssPath = nativePluginDlss;
  }
  if (dlssPath) { try { dlssVersion = pe.getFileVersion(dlssPath); } catch {} }

  let hasPreviewDlssIssue = false;
  if (previewDlssSuspect(dlssPath, exeDir, hasNativeSlDlssNr)) {
    hasPreviewDlssIssue = true;
    rootCauses.push(
      `NVIDIA driver timeouts (nvlddmkm Event ID 153) were logged after DLSS ${dlssVersion} was installed in this game, which loads Streamline 2.11. That pairing has been reported to trigger driver timeouts; rolling DLSS back to the game's original version may help.`
    );
    const rel = path.relative(gameDir, dlssPath);
    const original = originalOf(gameDir, manifest, rel);
    if (record.active && original) {
      proposedActions.push({
        id: `rollback:${relKey(rel)}`, type: 'rollback', rel,
        reason: `put back the game's original DLSS${original.version ? ` ${original.version}` : ''}`
      });
    }
  }

  // Check 5: a game with its own DLSS 5 runtime that is not switched on, or
  // that also carries one of our ReShade installs.
  if (needsDagorDlss5Config) {
    rootCauses.push(
      `Game natively ships with NVIDIA DLSS 5 Neural Rendering (${dlssVersion || '310.9.16.0'} + Streamline ${slDlssNrVersion || '2.14.16.0'}), but config.blk does not yet have video { neuralRendering:b=yes; driver:t="dx12" } enabled.`
    );
    proposedActions.push({ id: 'config:config.blk', type: 'config', rel: 'config.blk', reason: 'turn on DirectX 12, neural rendering, DLSS Quality and Reflex, and adjust sharpening, mirror, grass and draw-distance settings' });
  }
  const hasStaleReShadeManifest = Boolean(manifest && !manifest.noInstall && manifest.route !== 'pure-native' && hasNativeSlDlssNr);
  if (hasStaleReShadeManifest) {
    notes.push('This game ships its own DLSS 5 Neural Rendering and also has a ReShade-based install from this app. The Pure Native DLSS route is enough for it; use Restore originals or switch route if you want to change that.');
  }
  if (hasDisabledLegacyModDir) {
    notes.push('A _DLSS5_Mod_Disabled folder from an older setup is beside the game. The game does not load it.');
  }
  if (latestDump && manifest && !manifest.noInstall && manifest.route !== 'pure-native' &&
      Date.parse(manifest.date) < latestDump.mtime.getTime()) {
    notes.push('The latest crash dump is newer than this install. If the crashes started after installing, use Restore originals or switch to the Pure Native DLSS route.');
  }
  // Without a readable record there is nowhere to write down a change.
  if (record.unreadable) proposedActions.length = 0;

  const hasCrash = Boolean(latestDump || rootCauses.length > 0);
  const errorCode = latestDump?.deviceRemovedReasonCode ||
    (latestDump?.deviceRemovedReason ? '0x887A0006' : null) ||
    ((latestDump?.isStuck || latestDump?.crashType === 'GPUCrash') ? '0x887A0006' : null);
  const errorInfo = errorCode ? CRASH_CODES[errorCode] : null;

  return {
    ok: true,
    crashed: hasCrash,
    crashCount: dumps.length,
    latestDump: latestDump ? {
      file: latestDump.file,
      mtime: latestDump.mtime,
      crashType: latestDump.crashType,
      errorMessage: latestDump.errorMessage,
      secondsSinceStart: latestDump.secondsSinceStart,
      engineVersion: latestDump.engineVersion,
      gpuBrand: latestDump.gpuBrand,
      rhiName: latestDump.rhiName,
      deviceRemovedReason: latestDump.deviceRemovedReason,
      deviceRemovedReasonCode: latestDump.deviceRemovedReasonCode,
      isStuck: latestDump.isStuck,
      stuckThreadId: latestDump.stuckThreadId
    } : null,
    errorCode: errorCode ? `${errorCode} (${errorInfo ? errorInfo.name : (latestDump?.deviceRemovedReason || 'DXGI_ERROR_DEVICE_HUNG')})` : null,
    errorDescription: errorInfo?.description || latestDump?.errorMessage || null,
    engine: hasNativeSlDlssNr && fs.existsSync(dagorConfigPath)
      ? 'Dagor Engine 6.5 (Native DLSS 5 Neural Rendering + Streamline 2.14)'
      : (latestDump?.engineVersion ? `Unreal Engine ${latestDump.engineVersion.split('-')[0]}` : (agilitySdkPath ? 'Unreal Engine (D3D12 Agility SDK)' : null)),
    gpu: latestDump?.gpuBrand || null,
    hasAgilityConflict,
    hasForeignProxyConflict,
    foreignProxies,
    hasAddonConflict,
    hasDlssnrConflict,
    hasPreviewDlssIssue,
    hasNativeSlDlssNr,
    slDlssNrVersion,
    needsDagorDlss5Config,
    hasStaleReShadeManifest,
    dlssVersion,
    nativePluginDlss: nativePluginDlss ? path.relative(gameDir, nativePluginDlss) : null,
    rootCauses,
    conflictingFiles,
    notes,
    missingFiles,
    proposedActions,
    canAutoFix: proposedActions.length > 0
  };
}

// The game's own copy of a file we replaced, when it is still in the backup.
function originalOf(gameDir, manifest, rel) {
  const item = (Array.isArray(manifest?.replaced) ? manifest.replaced : []).find(row => row && relKey(row.rel) === relKey(rel));
  if (!item || item.kind === 'displaced') return null;
  try {
    const file = require('./apply').originalPath(gameDir, manifest, item.rel);
    return fs.existsSync(file) ? { file, version: item.oldVersion || null } : null;
  } catch { return null; }
}

/**
 * Carries out the proposed actions the person approved, and nothing else.
 *
 * Without { confirmed: true, approved: [ids] } it changes nothing and returns
 * the proposal. The game is diagnosed again first, so an approval only counts
 * for something that is still true. The install record keeps its route and its
 * list of installed files: this never undoes an install.
 */
async function optimizeGame(gameDir, options = {}) {
  const diagnosis = diagnoseGame(gameDir, options.exePath);
  const nothing = { moved: [], rolledBack: [], engineConfigOptimization: null, diagnosis };
  if (options.confirmed !== true || !Array.isArray(options.approved)) {
    return { ok: false, code: 'crashDoctorNeedsApproval', ...nothing };
  }
  const approved = new Set(options.approved);
  const todo = diagnosis.proposedActions.filter(action => approved.has(action.id));
  if (!todo.length) return { ok: true, ...nothing };

  const core = require('./apply');
  const { manifest: current, active } = readManifest(gameDir);
  // Our files are here under a retired record. A new record would hide it and
  // with it the only way to restore them.
  if (current && !active) return { ok: false, code: 'crashDoctorRestoreFirst', ...nothing };
  const exePath = current?.game?.exe ? path.join(gameDir, current.game.exe) : options.exePath;
  if (!exePath) return { ok: false, code: 'crashDoctorNoExe', ...nothing };

  const moved = [];
  const rolledBack = [];
  let engineConfigOptimization = null;
  await journal.transaction(gameDir, async () => {
    const manifest = core.beginManifest(gameDir, exePath, current?.game?.api || options.api || 'dxgi');
    if (current) { manifest.game = current.game; manifest.date = current.date; }
    if (!current || current.noInstall) manifest.noInstall = true;
    for (const action of todo) {
      const target = journal.safePath(gameDir, action.rel);
      if (action.type === 'move') {
        moved.push(await core.displaceFile(manifest, gameDir, target));
      } else if (action.type === 'rollback') {
        const original = originalOf(gameDir, manifest, action.rel);
        if (!original) throw Object.assign(new Error('errBackupInvalid'), { code: 'errBackupInvalid' });
        await journal.capture(gameDir, target);
        await fs.promises.chmod(target, 0o666).catch(() => {});
        await fs.promises.copyFile(original.file, target);
        rolledBack.push({ rel: action.rel, version: original.version });
      } else if (action.type === 'config') {
        await core.trackBeforeWrite(manifest, gameDir, target, { kind: 'config', oldVersion: null });
        const copy = `${target}.bak`;
        if (!fs.existsSync(copy)) await core.trackBeforeWrite(manifest, gameDir, copy, { kind: 'config' });
        engineConfigOptimization = optimizeDagorConfigBlk(gameDir);
      }
    }
    await core.saveActiveManifest(gameDir, manifest);
  });
  return { ok: true, moved, rolledBack, engineConfigOptimization, diagnosis: diagnoseGame(gameDir, options.exePath) };
}

module.exports = {
  previewDlssSuspect,
  _setDriverTimeoutProbe,
  classifyProxy,
  PROXY_NAMES,
  diagnoseGame,
  optimizeGame,
  ownedFiles,
  optimizeDagorConfigBlk,
  findCrashDumps,
  parseGpuCrashDump,
  CRASH_CODES
};
