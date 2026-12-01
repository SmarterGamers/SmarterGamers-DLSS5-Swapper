'use strict';

// Frame generation for RTX 20 / 30 / 40 cards, through OptiScaler.
//
// NVIDIA's DLSS frame generation refuses cards older than RTX 40, and multi
// frame generation refuses anything older than RTX 50. A game that ships DLSS
// frame generation still makes the same Streamline calls whatever the card,
// so OptiScaler can take those calls (FGInput=dlssg) and produce the extra
// frame with Intel's XeSS FG or AMD's FSR FG (FGOutput), which run on any
// DirectX 12 GPU. The game keeps its own DLSS upscaler; nothing about the
// neural-rendering pipeline is installed.
//
// It reuses the OptiScaler payload the app already pins and verifies, so no
// new download, no new trust. Everything written is tracked in the manifest,
// which is what makes Restore originals put the game back exactly as it was.

const fs = require('fs');
const path = require('path');
const ini = require('./feeder-config');
const optiscaler = require('./optiscaler');
const compatibility = require('./compatibility');

// The pre-SR build opens no forwarder and carries the split FG input/output
// settings (FGInput / FGOutput) this route writes. Pinned, never "latest".
const FG_RELEASE_VERSION = '0.8.92-presr';
const OUTPUTS = Object.freeze({
  xefg: Object.freeze({ label: 'XeSS Frame Generation', libraries: ['libxess_fg.dll', 'libxell.dll'] }),
  fsrfg: Object.freeze({ label: 'FSR Frame Generation', libraries: ['amd_fidelityfx_loader_dx12.dll', 'amd_fidelityfx_framegeneration_dx12.dll'] })
});
// XeFG is the default: in the testing reported against FSR 3 FG on an RTX 3080
// (XDA, Nov 2026) FSR FG left visible artifacts. Either can be picked per game.
const DEFAULT_OUTPUT = 'xefg';

function fail(code, message = code) { return Object.assign(new Error(message), { code }); }
function outputFor(value) { return Object.prototype.hasOwnProperty.call(OUTPUTS, value) ? value : DEFAULT_OUTPUT; }

// Pure: the OptiScaler.ini this route writes, from the build's own template or
// a profile the person tuned earlier. Only the keys that make it a
// frame-generation install are set; every other setting is left as it was.
function configure(text, target) {
  const output = outputFor(target.output);
  let out = String(text || '');
  for (const [section, key, value] of [
    // The neural pass stays off. On a 20/30-series card it is the heavy part,
    // and this route exists to buy frames, not spend them.
    ['DlssNr', 'Enabled', 'false'],
    ['FrameGen', 'Enabled', 'true'],
    // Take the game's own DLSS-G calls; produce the frame with XeFG or FSR FG.
    ['FrameGen', 'FGInput', 'dlssg'],
    ['FrameGen', 'FGOutput', output],
    // 2x. Higher multipliers on a 60 Hz monitor only add latency, and 2x is
    // what was actually seen working on Ampere.
    ['XeFG', 'InterpolationCount', '1'],
    // The game hides its DLSS-G toggle on cards that cannot run NVIDIA's
    // version. Streamline-only spoofing shows the toggle without telling the
    // rest of the game it runs on another GPU.
    ['Spoofing', 'StreamlineSpoofing', 'true'],
    ['Spoofing', 'Dxgi', 'false'],
    // Keep the game's own DLSS as the upscaler.
    ['Upscalers', 'Dx12Upscaler', 'dlss'],
    ['Plugins', 'LoadAsiPlugins', 'false'],
    ['Log', 'LogToFile', 'true'], ['Log', 'LogLevel', '2'],
    ['ProcessFilter', 'TargetProcessName', path.basename(target.exePath)]
  ]) out = ini.setIni(out, section, key, value);
  return out;
}

// Everything a frame-generation install needs from the payload: the proxy and
// the FG libraries. The neural model and its forwarder are deliberately absent.
function copyPlan(root, api) {
  return optiscaler.copyPlan(root, api, optiscaler.releaseFor(FG_RELEASE_VERSION))
    .filter(item => !/nvngx\.dll_dlssnr\.dll$/i.test(item.to));
}

// Read-only. Every reason a game cannot take this route, checked against the
// files on disk rather than against what the sheet believed.
function assertEligible(config) {
  // Anti-cheat: allowed, but only after the person accepted the warning for
  // this install. Checked here too, so no caller can skip the question.
  if (compatibility.hasAntiCheat(config.gameDir, config.exePath) && config.antiCheatAcknowledged !== true) {
    throw fail('errAntiCheatConsent');
  }
  const dx12 = config.apiLabel === 'DirectX 12' || (config.apiLabel === 'DirectX 11/12' && config.hasNativeDlssg);
  if (config.api !== 'dxgi' || !dx12 || config.bitness !== 64) throw fail('fgUnsupported');
  if (config.hasAgilitySdk) throw fail('fgAgilityIncompatible');
  if (!config.hasNativeDlssg) throw fail('fgNeedsDlssg');
}

async function install(config, log = () => {}) {
  const { beginManifest, copyTracked, writeTracked, saveActiveManifest } = require('./apply');
  assertEligible(config);
  const { gameDir, exePath, api, optiRoot } = config;
  const release = optiscaler.releaseFor(FG_RELEASE_VERSION);
  optiscaler.validatePayload(optiRoot, release);
  const output = outputFor(config.output);
  const exeDir = path.dirname(exePath);
  const plan = copyPlan(optiRoot, api);
  // The chosen output's libraries must be in what is about to be copied.
  for (const lib of OUTPUTS[output].libraries) {
    if (!plan.some(item => path.basename(item.to).toLowerCase() === lib.toLowerCase())) throw fail('errOptiPayload');
  }
  const manifest = beginManifest(gameDir, exePath, api);
  manifest.route = 'framegen';
  manifest.game.bitness = 64;
  manifest.game.apiLabel = config.apiLabel;
  manifest.optiscaler = { version: release.version, hook: optiscaler.hookFor(api) };
  manifest.frameGen = { output, input: 'dlssg', multiplier: 2 };
  for (const item of plan) {
    const rel = await copyTracked(manifest, gameDir, item.from, path.join(exeDir, item.to), { kind: 'optiscaler' });
    log({ code: 'added', params: { rel } });
  }
  const file = path.join(exeDir, 'OptiScaler.ini');
  const prior = config.profile?.[path.relative(gameDir, file)] ?? ini.readText(file);
  await writeTracked(manifest, gameDir, file,
    configure(prior || ini.readText(path.join(optiRoot, 'OptiScaler.ini')), { ...config, output }), { kind: 'config' });
  await saveActiveManifest(gameDir, manifest);
  log({ code: 'frameGenInstalled', params: { output: OUTPUTS[output].label } });
  return manifest;
}

module.exports = { FG_RELEASE_VERSION, OUTPUTS, DEFAULT_OUTPUT, outputFor, configure, copyPlan, assertEligible, install };
