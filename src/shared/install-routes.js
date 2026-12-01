'use strict';

// Keep the sheet and installer on the same compatibility policy. A copied
// nvngx DLL alone does not prove that the game has native NGX calls.
(function (root) {
  function nativeDlssPresent(scan) {
    const file = scan.primaryDlss;
    if (!file) return false;
    const rel = file.rel.replace(/\\/g, '/').toLowerCase();
    return !((scan.install && scan.install.added) || []).some(item => item.replace(/\\/g, '/').toLowerCase() === rel);
  }
  function optiReason(target, api = target && target.api) {
    if (!target || target.bitness !== 64 || target.emulator) return 'optiUnsupported';
    if (!['dxgi', 'vulkan'].includes(api) || target.apiLabel === 'DirectX 10') return 'optiUnsupported';
    if (target.hasAgilitySdk) return 'optiAgilityIncompatible';
    if (!target.hasNativeDlss) return 'optiNeedsDlss';
    return null;
  }
  // Frame generation for cards that NVIDIA's own DLSS-G refuses (RTX 20/30;
  // RTX 40 already has 2x natively). OptiScaler catches the game's DLSS-G calls
  // and generates the frame with XeSS FG or FSR FG instead, so only a game that
  // already ships DLSS frame generation can take it - the hook has nothing to
  // catch otherwise. Order matters: the reason a person can act on comes first.
  function frameGenReason(target, api = target && target.api) {
    if (!target || target.bitness !== 64 || target.emulator) return 'fgUnsupported';
    // DLSS-G is a DirectX 12 feature; XeFG and FSR FG are DX12 outputs. A game
    // detected as "DirectX 11/12" (Xbox builds) that ships DLSS-G is running
    // DX12 whenever frame generation is on, so it counts.
    const dx12 = target.apiLabel === 'DirectX 12' || (target.apiLabel === 'DirectX 11/12' && target.hasNativeDlssg);
    if (api !== 'dxgi' || !dx12) return 'fgUnsupported';
    // Anti-cheat is not a reason here: it is warned about, loudly, and the
    // person decides - the same consent every other route asks for.
    // The Agility SDK + dxgi.dll proxy deadlock (DXGI_ERROR_DEVICE_HUNG) that
    // Crash Doctor diagnoses - the same crash-at-launch seen in Forza Horizon 6.
    if (target.hasAgilitySdk) return 'fgAgilityIncompatible';
    if (!target.hasNativeDlssg) return 'fgNeedsDlssg';
    return null;
  }
  function routesFor(target, api = target && target.api) {
    if (!target || ![32, 64].includes(target.bitness)) return [];
    if (api === 'd3d10' || (api === 'dxgi' && target.apiLabel === 'DirectX 10')) return [];
    // DirectDraw and DX8 both reach modern hardware only through dgVoodoo's
    // 32-bit wrapper, so the Feeder route is the only one either can take.
    if (api === 'd3d8' || api === 'ddraw') return target.bitness === 32 ? ['feeder'] : [];
    if (['d3d9', 'opengl', 'vulkan'].includes(api)) {
      const list = !optiReason(target, api) ? ['feeder', 'optiscaler'] : ['feeder'];
      // The DLSS Tool presents on D3D9 itself - "D3D9 and D3D11 use a
      // same-adapter, device-only D3D12 endpoint" - so it does not need
      // dgVoodoo's translation the way the Feeder route does here. OpenGL and
      // Vulkan are not on its list, and the add-on is 64-bit only.
      // An emulator is a 64-bit DirectX program like any other, and PCSX2 was
      // shown running this route when it was set up by hand (#359). It is
      // offered, never recommended: the Feeder stays the suggested route.
      if (api === 'd3d9' && target.bitness === 64) list.push('renodx');
      return list;
    }
    if (api !== 'dxgi') return [];
    // An Agility SDK game takes no proxy route at all: the installer refuses every
    // one of them there (backend-manager), and Frame Generation crashed Forza
    // Horizon 6 with both outputs. Swapping the game's own DLSS file is the only
    // safe change, so a game without DLSS gets nothing rather than routes the
    // installer would then refuse (Hood Warfare 2, Microsoft Jewel).
    if (target.hasAgilitySdk) {
      return target.hasNativeDlss ? ['pure-native'] : [];
    }
    const routes = target.bitness === 32 || target.emulator || target.apiLabel !== 'DirectX 12' ? ['feeder'] : ['native', 'feeder'];
    if (target.hasNativeDlss) routes.unshift('pure-native');
    if (!optiReason(target, api)) routes.push('optiscaler');
    if (!frameGenReason(target, api)) routes.push('framegen');
    // #251. The DLSS Tool hooks Present, and its own description says what that
    // covers: "Present supports D3D9, D3D11, and D3D12 presentation. D3D9 and
    // D3D11 use a same-adapter, device-only D3D12 endpoint." So DX11 is offered
    // too - it is the larger half of the games with no DLSS of their own, and
    // the reason this route exists. D3D9 goes through dgVoodoo here and is a
    // separate question. 32-bit is out: the add-on is 64-bit only.
    if (target.bitness === 64) routes.push('renodx');
    return routes;
  }
  function recommendedRoute(scan, target = scan.chosen) {
    const routes = routesFor(target);
    const nativeDlss = nativeDlssPresent(scan);
    const wanted = scan.install && scan.install.route === 'feeder'
      ? 'feeder' : scan.install && scan.install.route === 'pure-native'
      ? 'pure-native' : nativeDlss ? 'pure-native' : 'feeder';
    return routes.includes(wanted) ? wanted : (routes[0] || null);
  }
  const api = { routesFor, recommendedRoute, nativeDlssPresent, optiReason, frameGenReason };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.installRoutes = api;
})(typeof window !== 'undefined' ? window : globalThis);
