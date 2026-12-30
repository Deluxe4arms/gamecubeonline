if (new URLSearchParams(window.location.search).get('resetcache') === '1') {
  (async () => {
    try { localStorage.clear(); } catch {}
    try { sessionStorage.clear(); } catch {}
    try {
      if (window.caches?.keys) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
    } catch {}
    try {
      const protectedDbs = new Set(['gcw-memory-cards', 'gcw-saves', 'gamecube-arcade-blocks']);
      const dbNames = ['lego-star-wars-arcade', 'gamecube-arcade', 'wasm-dolphin-jit-cache', 'dolphin-jit-cache'];
      if (indexedDB.databases) {
        const list = await indexedDB.databases();
        for (const d of list) {
          if (d?.name && !protectedDbs.has(d.name) && !dbNames.includes(d.name)) dbNames.push(d.name);
        }
      }
      await Promise.all(dbNames.filter((n) => !protectedDbs.has(n)).map((name) => new Promise((resolve) => {
        try {
          const req = indexedDB.deleteDatabase(name);
          req.onsuccess = req.onerror = req.onblocked = () => resolve();
        } catch {
          resolve();
        }
      })));
    } catch {}
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('resetcache');
    window.location.replace(cleanUrl.href);
  })();
}

const fileInput = document.querySelector('#game-file');
const fileStatus = document.querySelector('#file-status');
const playerWarning = document.querySelector('#player-warning');
const playerStage = document.querySelector('#player-stage');
const playerPlaceholder = document.querySelector('#player-placeholder');
const emulatorFrame = document.querySelector('#emulator-frame');
const launchFullscreenBtn = document.querySelector('#launch-fullscreen-btn');
const resumeFullscreenBarBtn = document.querySelector('#resume-fullscreen-bar-btn');
const saveSlotSelect = document.querySelector('#save-slot-select');
const saveStateBtn = document.querySelector('#save-state-btn');
const loadStateBtn = document.querySelector('#load-state-btn');
const resetCacheBtn = document.querySelector('#reset-cache-btn');
const tryDemoBtn = document.querySelector('#try-demo-btn');
const stageTitle = document.querySelector('#stage-title');
const stageDot = document.querySelector('#stage-dot');
const sidebarGameTitle = document.querySelector('#sidebar-game-title');
const sidebarGameSubtitle = document.querySelector('#sidebar-game-subtitle');
const videoModeSelect = document.querySelector('#video-mode');
const cpuModeSelect = document.querySelector('#cpu-mode');
const clockModeSelect = document.querySelector('#clock-mode');
const memModeSelect = document.querySelector('#mem-mode');

const IS_IPAD = /iPad/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IS_IPHONE = /iPhone|iPod/i.test(navigator.userAgent);
const IS_IPAD_OR_IOS = IS_IPAD || IS_IPHONE;
const IS_ANDROID = /Android/i.test(navigator.userAgent);
const IS_MOBILE_TOUCH = IS_IPAD_OR_IOS || IS_ANDROID ||
  (typeof matchMedia === 'function' && matchMedia('(pointer:coarse)').matches && navigator.maxTouchPoints > 0);
const IS_LOW_RAM_MOBILE = IS_IPAD_OR_IOS ||
  (IS_ANDROID && ((navigator.deviceMemory && navigator.deviceMemory <= 4) || Math.min(screen.width, screen.height) <= 430));

// On iOS/iPadOS Safari and Android file pickers, custom extensions in accept="..."
// often grey out .iso/.rvz/.gcm/.dol disc images. Removing accept lets mobile users pick any file.
if ((IS_IPAD_OR_IOS || IS_ANDROID) && fileInput) {
  fileInput.removeAttribute('accept');
}

const VIDEO_MODE_PARAMS = {
  webgpu_1x: { renderer: 'webgpu', ir: '1', dual: '1' },
  webgpu_2x: { renderer: 'webgpu', ir: '2', dual: '1' },
  webgpu_3x: { renderer: 'webgpu', ir: '3', dual: '1' },
  webgpu_4x: { renderer: 'webgpu', ir: '4', dual: '1' }
};

if (videoModeSelect) {
  if (IS_IPAD_OR_IOS) {
    // iOS / iPadOS (Zeta-style No-JIT Console Mode): completely remove dynamic WASM JIT on iOS
    // and run Dolphin's Cached Interpreter (cpu=5) directly on Apple Silicon — zero WebKit JIT
    // rejections, zero saber-swing/combat JIT miscompiles, zero executable JIT memory spikes!
    videoModeSelect.value = 'webgpu_1x';
    if (cpuModeSelect) {
      for (const opt of [...cpuModeSelect.options]) {
        if (opt.value.startsWith('6')) opt.remove();
      }
      cpuModeSelect.value = '5_dual';
    }
  } else if (IS_LOW_RAM_MOBILE || IS_ANDROID) {
    videoModeSelect.value = 'webgpu_1x';
    if (cpuModeSelect) cpuModeSelect.value = '6';
  } else {
    videoModeSelect.value = 'webgpu_2x';
  }
}

let emulatorReady = false;
let emulatorWarmed = false;
let emulatorMounted = false;
let pendingFile = null;
let pendingDemoUrl = null;
let lastSelectedFile = null;
let lastSelectedGameId = '';
let lastDemoUrl = null;
let siteFullscreenActive = false;
let currentGameTitle = '';
let webgpuHardwareAvailable = null;
let saveNoticeUntil = 0;
let pendingFlushWaiters = new Map();
let flushReqSeq = 0;
let screenWakeLock = null;
let keepAwakeVideo = null;
let keepAwakeTimer = null;
let keepAwakeReacquireTimer = null;

// Ask browser for persistent storage so in-game memory card saves & save states aren't evicted.
navigator.storage?.persist?.().catch(() => {});

// Universal keep-awake for all visitors & OSes:
// 1) Screen Wake Lock API (modern Chrome/Edge/Safari/Firefox)
// 2) Tiny 1x1 silent looping MediaStream <video> fallback (triggers OS media sleep-blocker on Linux/X11/Wayland/Windows/macOS)
function startKeepAwakeVideo() {
  // iPadOS / iOS Safari natively supports Screen Wake Lock (16.4+) and a hidden
  // <video> element can interfere with Web Audio focus on WebKit.
  if (IS_IPAD_OR_IOS) return;
  if (keepAwakeVideo) {
    keepAwakeVideo.play?.().catch(() => {});
    return;
  }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 16;
    const ctx = canvas.getContext('2d');
    let frame = 0;
    const paint = () => {
      if (!ctx) return;
      ctx.fillStyle = (frame++ & 1) ? '#000001' : '#000000';
      ctx.fillRect(0, 0, 16, 16);
    };
    paint();
    if (typeof canvas.captureStream !== 'function') return;
    const stream = canvas.captureStream(1);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.loop = true;
    video.setAttribute('aria-hidden', 'true');
    video.tabIndex = -1;
    video.style.cssText = 'position:fixed;right:0;bottom:0;width:2px;height:2px;opacity:0.001;pointer-events:none;z-index:-1;';
    video.srcObject = stream;
    document.body.appendChild(video);
    video.play().catch(() => {});
    keepAwakeVideo = video;
    keepAwakeTimer = setInterval(() => {
      if (emulatorMounted && document.visibilityState === 'visible') {
        paint();
        if (video.paused) video.play().catch(() => {});
      }
    }, 5000);
  } catch {}
}

function stopKeepAwakeVideo() {
  if (keepAwakeTimer) {
    clearInterval(keepAwakeTimer);
    keepAwakeTimer = null;
  }
  if (keepAwakeVideo) {
    try {
      const tracks = keepAwakeVideo.srcObject?.getTracks?.() || [];
      tracks.forEach((t) => t.stop());
      keepAwakeVideo.pause();
      keepAwakeVideo.remove();
    } catch {}
    keepAwakeVideo = null;
  }
}

// Keep the display awake while a game is running (works for everyone across Linux, Windows, macOS, mobile).
async function requestScreenWakeLock() {
  if (document.visibilityState !== 'visible') return;
  startKeepAwakeVideo();
  if (!keepAwakeReacquireTimer) {
    keepAwakeReacquireTimer = setInterval(() => {
      if (emulatorMounted && document.visibilityState === 'visible') {
        requestScreenWakeLock();
      }
    }, 25000);
  }
  if (!('wakeLock' in navigator)) return;
  if (screenWakeLock && !screenWakeLock.released) return;
  try {
    screenWakeLock = await navigator.wakeLock.request('screen');
    screenWakeLock.addEventListener('release', () => {
      screenWakeLock = null;
    });
  } catch {}
}

function releaseScreenWakeLock() {
  if (keepAwakeReacquireTimer) {
    clearInterval(keepAwakeReacquireTimer);
    keepAwakeReacquireTimer = null;
  }
  stopKeepAwakeVideo();
  if (!screenWakeLock) return;
  const lock = screenWakeLock;
  screenWakeLock = null;
  lock.release?.().catch(() => {});
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && emulatorMounted) {
    requestScreenWakeLock();
  }
});

window.addEventListener('pagehide', releaseScreenWakeLock);

function openGameDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('gamecube-arcade', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('selected-game')) {
        db.createObjectStore('selected-game');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveSelectedGame(file) {
  const db = await openGameDatabase();
  await new Promise((resolve, reject) => {
    const transaction = db.transaction('selected-game', 'readwrite');
    transaction.objectStore('selected-game').put(file, 'current');
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
  });
  db.close();
}

function getFullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}

async function requestElementFullscreen(element) {
  if (!element) return false;
  if (typeof element.requestFullscreen === 'function') {
    await element.requestFullscreen();
    return true;
  }
  if (typeof element.webkitRequestFullscreen === 'function') {
    element.webkitRequestFullscreen();
    return true;
  }
  return false;
}

async function exitDocumentFullscreen() {
  if (typeof document.exitFullscreen === 'function') {
    await document.exitFullscreen();
    return true;
  }
  if (typeof document.webkitExitFullscreen === 'function') {
    document.webkitExitFullscreen();
    return true;
  }
  return false;
}

function postToEmulator(message) {
  if (!emulatorFrame || !emulatorFrame.contentWindow) return;
  try {
    emulatorFrame.contentWindow.postMessage(message, window.location.origin);
  } catch {}
}

function syncEmulatorFullscreen() {
  const nativeActive = getFullscreenElement() === playerStage;
  postToEmulator({
    type: 'gamecube:fullscreen-sync',
    active: siteFullscreenActive || nativeActive,
    nativeActive
  });
}

function enterSiteFullscreen({ requestNative = true } = {}) {
  if (!playerStage) return;
  siteFullscreenActive = true;
  playerStage.classList.add('is-fullscreen');
  document.body.classList.add('emulator-fullscreen');

  if (requestNative && getFullscreenElement() !== playerStage) {
    // Fire-and-forget so browsers/webviews that defer or leave requestFullscreen
    // unresolved never block loading the game.
    Promise.resolve()
      .then(() => requestElementFullscreen(playerStage))
      .then(() => syncEmulatorFullscreen())
      .catch(() => {});
  }

  syncEmulatorFullscreen();
  requestScreenWakeLock();
  emulatorFrame?.focus();
}

async function exitSiteFullscreen() {
  siteFullscreenActive = false;
  playerStage?.classList.remove('is-fullscreen');
  document.body.classList.remove('emulator-fullscreen');

  if (getFullscreenElement() === playerStage) {
    try {
      await exitDocumentFullscreen();
    } catch {}
  }

  syncEmulatorFullscreen();
}

function getEmulatorSrc() {
  const defaultMode = IS_LOW_RAM_MOBILE ? 'webgpu_1x' : 'webgpu_2x';
  const mode = videoModeSelect?.value || defaultMode;
  const cfg = VIDEO_MODE_PARAMS[mode] || VIDEO_MODE_PARAMS[defaultMode];
  const fileName = (lastSelectedFile?.name || '').toLowerCase();
  const gameId = (lastSelectedGameId || '').toUpperCase();
  const isLegoStarWars = /^(G5L|GL5|GL7|GLZ)/.test(gameId) ||
    /lego.*star|star[\s._-]*wars|lego[\s._-]*sw|g5l[ejp]|gl7[ejp]|gl5[ejp]|glz[ejp]|lsw/i.test(fileName);
  const needsSingleCoreFifo = isLegoStarWars ||
    /^(GXX|GSW|GM8|GFZ|GTL)/.test(gameId) ||
    /ssx|rogue|metroid|f-zero|true[\s._-]*crime/i.test(fileName);
  const cpuSel = IS_IPAD_OR_IOS
    ? (cpuModeSelect?.value === '5_single' ? '5_single' : '5_dual')
    : (cpuModeSelect?.value || (needsSingleCoreFifo ? '6_single' : '6'));
  const cpu = (IS_IPAD_OR_IOS || cpuSel.startsWith('5')) ? '5' : '6';
  const dual = (cpuSel.endsWith('_single') || cpuSel === '6_compat' || (!IS_IPAD_OR_IOS && needsSingleCoreFifo)) ? '0' : cfg.dual;
  const q = new URLSearchParams({
    embed: '1',
    renderer: cfg.renderer,
    ir: cfg.ir,
    cpu,
    dual
  });
  // On iOS/iPadOS JIT is completely removed (Cached Interpreter cpu=5, Zeta-style No-JIT).
  // Scale emulated GameCube CPU clock safely (default 45% on iOS, >=40% so DSP never crashes)
  // so No-JIT gets ~2.2x real-time boost + Dual-Core parallelism!
  const clockSel = clockModeSelect?.value || 'auto';
  if (clockSel !== 'auto') {
    if (clockSel !== '1.00') q.set('clock', clockSel);
  } else if (IS_IPAD_OR_IOS || cpu === '5') {
    q.set('clock', '0.45');
  }
  if (!IS_IPAD_OR_IOS && cpu === '6') {
    const safeRegionBit = (cpuSel === '6_compat' || isLegoStarWars) ? 32 : 0;
    const safeEabiBit = (cpuSel === '6_compat' || isLegoStarWars) ? 64 : 0;
    const jitoff = 128 | safeRegionBit | safeEabiBit;
    q.set('jitoff', String(jitoff));
  }
  const memSel = memModeSelect?.value || 'auto';
  const isCommercialDisc = Boolean(lastSelectedFile && lastSelectedFile.size > 50 * 1024 * 1024);
  if (memSel !== 'auto') {
    q.set('mem', memSel);
  } else if (IS_IPAD) {
    // dolphin.wasm requires 320 MiB INITIAL_MEMORY; full commercial 3D discs (>50 MB)
    // automatically receive 448 MiB on iPad (+128 MiB C++ heap headroom) so games do not OOM
    // after their intro logos, while tiny homebrew .dol files use 384 MiB.
    q.set('mem', isCommercialDisc ? '448' : '384');
  } else if (IS_IPHONE) {
    q.set('mem', isCommercialDisc ? '384' : '352');
  } else if (IS_ANDROID) {
    q.set('mem', IS_LOW_RAM_MOBILE ? (isCommercialDisc ? '448' : '384') : '448');
  } else if (IS_LOW_RAM_MOBILE) {
    q.set('mem', isCommercialDisc ? '448' : '384');
  }
  return `player/?${q.toString()}`;
}

function preloadEmulatorInBackground(forceReload = false) {
  if (!emulatorFrame) return;
  const targetSrc = getEmulatorSrc();
  if (forceReload || emulatorFrame.getAttribute('src') !== targetSrc) {
    emulatorReady = false;
    emulatorWarmed = false;
    emulatorMounted = false;
    emulatorFrame.hidden = false;
    emulatorFrame.classList.add('preloading');
    emulatorFrame.setAttribute('src', targetSrc);
    if (playerWarning && !lastSelectedFile) {
      playerWarning.textContent = 'Preloading Dolphin emulator for instant fullscreen launch…';
    }
  }
}

function ensureEmulatorLoaded(forceReload = false) {
  if (!emulatorFrame) return;
  playerStage?.classList.add('is-active');
  if (playerPlaceholder) playerPlaceholder.hidden = true;
  emulatorFrame.hidden = false;
  emulatorFrame.classList.remove('preloading');

  const targetSrc = getEmulatorSrc();
  if (forceReload || emulatorFrame.getAttribute('src') !== targetSrc) {
    emulatorReady = false;
    emulatorWarmed = false;
    emulatorMounted = false;
    emulatorFrame.setAttribute('src', targetSrc);
  }
}

function flushEmulatorSaves(timeoutMs = 3000) {
  if (!emulatorMounted || !emulatorReady || !emulatorFrame?.contentWindow) {
    return Promise.resolve();
  }
  const reqId = ++flushReqSeq;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingFlushWaiters.delete(reqId);
      resolve();
    }, timeoutMs);
    pendingFlushWaiters.set(reqId, () => {
      clearTimeout(timer);
      resolve();
    });
    postToEmulator({ type: 'gamecube:flush-saves', reqId });
  });
}

function setGameActiveUi(title, subtitle = '') {
  emulatorMounted = true;
  requestScreenWakeLock();
  if (title) currentGameTitle = title;
  if (resumeFullscreenBarBtn) {
    resumeFullscreenBarBtn.hidden = false;
  }
  if (saveSlotSelect) saveSlotSelect.hidden = false;
  if (saveStateBtn) saveStateBtn.hidden = false;
  if (loadStateBtn) loadStateBtn.hidden = false;
  if (launchFullscreenBtn) {
    launchFullscreenBtn.innerHTML = 'RESUME FULLSCREEN <b>⛶</b>';
  }
  if (stageTitle) {
    stageTitle.textContent = `NOW PLAYING · ${(title || 'GAMECUBE GAME').toUpperCase()}`;
  }
  if (stageDot) {
    stageDot.classList.add('live');
  }
  if (sidebarGameTitle && title) {
    sidebarGameTitle.textContent = title;
  }
  if (sidebarGameSubtitle && subtitle) {
    sidebarGameSubtitle.textContent = subtitle;
  }
}

async function readDiscHeaderInfo(file) {
  let gameId = '';
  let internalTitle = '';
  try {
    if (!file || file.size < 128) return { gameId, internalTitle };
    const buf = await file.slice(0, 128).arrayBuffer();
    const bytes = new Uint8Array(buf);
    const head = String.fromCharCode(...bytes.slice(0, 6));
    if (/^[GDPU][A-Z0-9]{5}$/.test(head)) {
      gameId = head;
      // Standard GameCube ISO/GCM stores its internal ASCII title at offset 0x20..0x60
      let raw = '';
      for (let i = 0x20; i < 0x60 && bytes[i] !== 0; i++) {
        if (bytes[i] >= 32 && bytes[i] <= 126) raw += String.fromCharCode(bytes[i]);
      }
      internalTitle = raw.trim();
    } else if (head.startsWith('RVZ') || head.startsWith('WIA')) {
      const buf2 = await file.slice(0x50, 0xD0).arrayBuffer();
      const b2 = new Uint8Array(buf2);
      const str2 = String.fromCharCode(...b2);
      const m = str2.match(/[GDPU][A-Z0-9]{5}/);
      if (m) gameId = m[0];
    }
  } catch {}
  return { gameId, internalTitle };
}

async function readDiscGameId(file) {
  const info = await readDiscHeaderInfo(file);
  return info.gameId;
}

async function mountFileInEmbeddedEmulator(file, { forceReload = false } = {}) {
  if (!file) return;
  if (/\.(zip|7z|rar)$/i.test(file.name)) {
    const msg = `Extract ${file.name} first and select the .iso, .gcm, or .rvz disc image inside.`;
    if (fileStatus) fileStatus.textContent = msg;
    if (playerWarning) playerWarning.textContent = msg;
    return;
  }
  lastSelectedFile = file;
  lastDemoUrl = null;
  pendingDemoUrl = null;
  const size = file.size >= 1024 ** 3
    ? `${(file.size / 1024 ** 3).toFixed(2)} GB`
    : `${(file.size / 1024 ** 2).toFixed(1)} MB`;

  if (fileStatus) {
    fileStatus.textContent = `SELECTED: ${file.name} · ${size} · READY TO PLAY`;
    fileStatus.classList.add('selected');
  }
  setGameActiveUi(file.name.replace(/\.[^.]+$/, ''), `${size} · GAMECUBE DISC`);
  enterSiteFullscreen({ requestNative: true });

  const headerInfo = await readDiscHeaderInfo(file);
  lastSelectedGameId = headerInfo.gameId;
  if (lastSelectedFile !== file) return;

  // Automatically save every played GameCube disc as an Apple TV block
  window.__GC_SAVE_PLAYED_BLOCK__?.({
    id: `disc:${file.name}`,
    title: file.name.replace(/(\.nkit)?\.[^.]+$/i, ''),
    internalTitle: headerInfo.internalTitle || '',
    fileName: file.name,
    size: file.size || 0,
    gameId: lastSelectedGameId || '',
    file,
  });

  if (playerWarning) {
    const modeLabel = videoModeSelect?.selectedOptions?.[0]?.textContent || 'GameCube 2× HD (WebGPU Upscaled)';
    if (/\.nkit\.iso$/i.test(file.name)) {
      playerWarning.textContent = `Launching ${file.name} (${modeLabel})… Note: NKit ISOs often fail to boot in Dolphin — convert to standard .iso or .rvz if it hangs.`;
    } else {
      playerWarning.textContent = `Launching ${file.name} (${modeLabel}) in fullscreen…`;
    }
  }

  ensureEmulatorLoaded(forceReload);

  if (emulatorReady && !forceReload) {
    postToEmulator({
      type: 'gamecube:mount-file',
      file,
      name: file.name,
      autoFullscreen: true
    });
  } else {
    pendingFile = file;
  }
}

function launchBuiltInDemo({ url = 'games/blockamok/blockamok.dol', title = 'Blockamok Remix (3D Test)', forceReload = false } = {}) {
  const demoUrl = url;
  const demoTitle = title;
  lastSelectedFile = null;
  lastSelectedGameId = '';
  pendingFile = null;
  lastDemoUrl = { url: demoUrl, title: demoTitle };

  if (fileStatus) {
    fileStatus.textContent = `RUNNING ${demoTitle.toUpperCase()}`;
    fileStatus.classList.add('selected');
  }
  if (playerWarning) {
    playerWarning.textContent = `Launching ${demoTitle} in fullscreen…`;
  }

  ensureEmulatorLoaded(forceReload);
  setGameActiveUi(demoTitle, 'BUILT-IN GAMECUBE GAME');
  window.__GC_SAVE_PLAYED_BLOCK__?.({
    id: `demo:${demoUrl}`,
    title: demoTitle,
    fileName: demoUrl.split('/').pop() || demoTitle,
    size: 0,
    gameId: 'DOL',
    demoUrl,
  });
  enterSiteFullscreen({ requestNative: true });

  if (emulatorReady && !forceReload) {
    postToEmulator({
      type: 'gamecube:mount-url',
      url: demoUrl,
      title: demoTitle,
      autoFullscreen: true
    });
  } else {
    pendingDemoUrl = { url: demoUrl, title: demoTitle };
  }
}

if (tryDemoBtn) {
  tryDemoBtn.addEventListener('click', () => launchBuiltInDemo());
}

document.querySelectorAll('[data-demo-url]').forEach((tile) => {
  tile.addEventListener('click', () => {
    const url = tile.getAttribute('data-demo-url');
    const title = tile.getAttribute('data-demo-title') || 'Built-In GameCube Game';
    if (url) launchBuiltInDemo({ url, title });
  });
});

document.querySelectorAll('[data-pick-disc]').forEach((tile) => {
  tile.addEventListener('click', () => {
    fileInput?.click();
  });
});

async function reloadEmulatorWithCurrentSettings() {
  await flushEmulatorSaves();
  if (lastSelectedFile) {
    mountFileInEmbeddedEmulator(lastSelectedFile, { forceReload: true });
  } else if (lastDemoUrl) {
    launchBuiltInDemo({ url: lastDemoUrl.url, title: lastDemoUrl.title, forceReload: true });
  } else {
    preloadEmulatorInBackground(true);
  }
}

if (videoModeSelect) {
  videoModeSelect.addEventListener('change', reloadEmulatorWithCurrentSettings);
}

if (cpuModeSelect) {
  cpuModeSelect.addEventListener('change', reloadEmulatorWithCurrentSettings);
}

if (clockModeSelect) {
  clockModeSelect.value = 'auto';
  clockModeSelect.addEventListener('change', reloadEmulatorWithCurrentSettings);
}

if (memModeSelect) {
  memModeSelect.value = 'auto';
  memModeSelect.addEventListener('change', reloadEmulatorWithCurrentSettings);
}

// Surface previous unclean crash breadcrumb (e.g., if iPad/Android browser OOM closed the game)
try {
  const prevCrash = JSON.parse(localStorage.getItem('gcw-last') || 'null');
  if (prevCrash && !prevCrash.clean && Date.now() - prevCrash.time < 15 * 60 * 1000 && playerWarning) {
    const usedMem = prevCrash.memMiB ? `${Math.round(prevCrash.memMiB)} MiB` : 'unknown RAM';
    playerWarning.textContent = `Last session (${prevCrash.game || 'game'} at ${usedMem}) stopped unexpectedly — try switching Memory Budget to 448 MiB (Heavy 3D Games) or 384 MiB before relaunching.`;
    prevCrash.clean = true;
    localStorage.setItem('gcw-last', JSON.stringify(prevCrash));
  }
} catch {}

// Pre-warm the emulator iframe on desktop for instant boot; on iOS/iPadOS/Android skip preloading
// so mobile browsers keep idle RAM minimal until the user actually selects a game.
if (!IS_IPAD_OR_IOS && !IS_ANDROID) {
  preloadEmulatorInBackground(false);
} else if (playerWarning && !/stopped unexpectedly/i.test(playerWarning.textContent || '')) {
  playerWarning.textContent = IS_IPAD
    ? 'iPad No-JIT Safe Turbo ready (Dual-Core Cached Interpreter · 45% Safe Clock · 1× Retina GPU · Auto 448 MiB) — tap any game to launch.'
    : IS_ANDROID
      ? `Android Console Mode ready (Dual-Core WASM JIT · 1× GPU · Auto ${IS_LOW_RAM_MOBILE ? '448' : '448–640'} MiB heap) — tap any game to launch.`
      : 'iPhone No-JIT Safe Turbo ready (Dual-Core Cached Interpreter · 45% Safe Clock · 1× Retina GPU · Auto 384 MiB) — tap any game to launch.';
}

if (fileInput) {
  fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (!file) return;
    mountFileInEmbeddedEmulator(file);
  });
}

if (playerStage) {
  for (const eventName of ['dragenter', 'dragover']) {
    playerStage.addEventListener(eventName, (event) => {
      event.preventDefault();
      playerStage.classList.add('dragging');
    });
  }
  for (const eventName of ['dragleave', 'drop']) {
    playerStage.addEventListener(eventName, () => {
      playerStage.classList.remove('dragging');
    });
  }
  playerStage.addEventListener('drop', (event) => {
    event.preventDefault();
    const file = event.dataTransfer?.files && event.dataTransfer.files[0];
    if (file) {
      mountFileInEmbeddedEmulator(file);
    }
  });
}

if (resumeFullscreenBarBtn) {
  resumeFullscreenBarBtn.addEventListener('click', () => {
    enterSiteFullscreen({ requestNative: true });
  });
}

if (saveSlotSelect) {
  saveSlotSelect.addEventListener('change', () => {
    postToEmulator({ type: 'gamecube:set-slot', slot: saveSlotSelect.value });
  });
}

if (saveStateBtn) {
  saveStateBtn.addEventListener('click', () => {
    if (!emulatorMounted) return;
    navigator.storage?.persist?.().catch(() => {});
    postToEmulator({ type: 'gamecube:save-state', slot: saveSlotSelect?.value || '1' });
  });
}

if (loadStateBtn) {
  loadStateBtn.addEventListener('click', () => {
    if (!emulatorMounted) return;
    postToEmulator({ type: 'gamecube:load-state', slot: saveSlotSelect?.value || '1' });
  });
}

if (resetCacheBtn) {
  resetCacheBtn.addEventListener('click', () => {
    const url = new URL(window.location.href);
    url.searchParams.set('resetcache', '1');
    window.location.assign(url.href);
  });
}

if (launchFullscreenBtn) {
  launchFullscreenBtn.addEventListener('click', () => {
    if (emulatorMounted) {
      enterSiteFullscreen({ requestNative: true });
      return;
    }
    if (fileInput) {
      fileInput.click();
    } else {
      ensureEmulatorLoaded();
      enterSiteFullscreen({ requestNative: true });
    }
  });
}

window.addEventListener('message', async (event) => {
  if (event.origin !== window.location.origin) return;
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'gamecube:ready') {
    emulatorReady = true;
    syncEmulatorFullscreen();
    if (pendingFile) {
      const fileToMount = pendingFile;
      pendingFile = null;
      postToEmulator({
        type: 'gamecube:mount-file',
        file: fileToMount,
        name: fileToMount.name,
        autoFullscreen: true
      });
    } else if (pendingDemoUrl) {
      const demo = pendingDemoUrl;
      pendingDemoUrl = null;
      postToEmulator({
        type: 'gamecube:mount-url',
        url: demo.url,
        title: demo.title,
        autoFullscreen: true
      });
    }
  } else if (data.type === 'gamecube:warmed') {
    emulatorWarmed = true;
    if (stageDot && !emulatorMounted) stageDot.classList.add('ready');
    if (stageTitle && !emulatorMounted) {
      stageTitle.textContent = 'EMULATOR READY · INSTANT FULLSCREEN';
    }
    if (playerWarning && !lastSelectedFile && !lastDemoUrl) {
      if (webgpuHardwareAvailable === false) {
        playerWarning.textContent = 'No hardware WebGPU or WebGL2 adapter detected — software mode will still run automatically.';
      } else {
        const modeLabel = videoModeSelect?.selectedOptions?.[0]?.textContent || 'GameCube 2× HD (GPU Upscaled)';
        playerWarning.textContent = `Ready (${modeLabel}) — tap any tile above or select a GameCube disc for instant fullscreen play.`;
      }
    }
  } else if (data.type === 'gamecube:fullscreen') {
    if (data.active) {
      await enterSiteFullscreen({ requestNative: data.requestNative !== false });
    } else {
      await exitSiteFullscreen();
    }
  } else if (data.type === 'gamecube:toggle-native-fullscreen') {
    if (getFullscreenElement() === playerStage) {
      try { await exitDocumentFullscreen(); } catch {}
    } else {
      await enterSiteFullscreen({ requestNative: true });
    }
    syncEmulatorFullscreen();
  } else if (data.type === 'gamecube:game-loaded') {
    setGameActiveUi(data.title || 'GameCube Game', data.gameId ? `GAME ID: ${data.gameId}` : 'PLAYING IN BROWSER');
    if (playerWarning) {
      playerWarning.textContent = `Playing ${data.title || 'GameCube game'}. Press Esc anytime to exit fullscreen.`;
    }
    emulatorFrame?.focus();
  } else if (data.type === 'gamecube:cycle-video-mode') {
    if (videoModeSelect) {
      const order = ['webgpu_1x', 'webgpu_2x', 'webgpu_3x', 'webgpu_4x'];
      const next = order[(order.indexOf(videoModeSelect.value) + 1) % order.length];
      videoModeSelect.value = next;
      if (lastSelectedFile) {
        mountFileInEmbeddedEmulator(lastSelectedFile, { forceReload: true });
      } else if (lastDemoUrl) {
        launchBuiltInDemo({ forceReload: true });
      } else {
        preloadEmulatorInBackground(true);
      }
    }
  } else if (data.type === 'gamecube:save-status') {
    if (playerWarning && data.message) {
      saveNoticeUntil = Date.now() + 6000;
      playerWarning.textContent = data.message;
    }
  } else if (data.type === 'gamecube:slot-change' && data.slot) {
    if (saveSlotSelect && ['1', '2', '3'].includes(String(data.slot))) {
      saveSlotSelect.value = String(data.slot);
    }
  } else if (data.type === 'gamecube:flushed') {
    const waiter = pendingFlushWaiters.get(data.reqId);
    if (waiter) {
      pendingFlushWaiters.delete(data.reqId);
      waiter();
    }
  } else if (data.type === 'gamecube:thumbnail' && data.dataUrl) {
    window.__GC_UPDATE_ACTIVE_THUMB__?.(data.dataUrl, data.title || '');
  } else if (data.type === 'gamecube:status') {
    if (stageTitle && emulatorMounted && data.stats && data.stats !== 'loading') {
      const base = (currentGameTitle || 'GAMECUBE GAME').toUpperCase();
      const tag = data.renderer === 'software'
        ? 'SOFTWARE'
        : (data.gpuBackend === 'webgl2' || /webgl2/i.test(data.gpuInfo || '') ? 'WEBGL2 GPU' : 'WEBGPU');
      stageTitle.textContent = `NOW PLAYING · ${base} · ${tag} · ${data.stats}`;
    }
    if (Date.now() < saveNoticeUntil) return;
    if (data.renderer === 'software' && videoModeSelect?.value?.startsWith('webgpu')) {
      setCheck('webgpu', 'FALLBACK (SOFTWARE)', 'warn');
      if (playerWarning) {
        playerWarning.textContent = 'Software Renderer active (no hardware WebGPU or WebGL2 adapter available).';
      }
    } else if (data.gpuInfo && playerWarning && emulatorMounted && !data.notice) {
      playerWarning.textContent = `${data.gpuInfo}${data.stats ? ` · ${data.stats}` : ''}`;
    }
  } else if (data.type === 'gamecube:cpu-synced' && data.cpuMode) {
    if (cpuModeSelect && [...cpuModeSelect.options].some((o) => o.value === data.cpuMode)) {
      cpuModeSelect.value = data.cpuMode;
    }
  } else if (data.type === 'gamecube:error') {
    const msg = data.message || 'Could not load disc image.';
    if (playerWarning) {
      saveNoticeUntil = Date.now() + 12000;
      const tip = /GFX FIFO|Unknown Opcode/i.test(msg)
        ? ' — If the game freezes, switch CPU ENGINE to "WASM Compiler · Accurate FIFO" or "Cached Interpreter · Single Core".'
        : '';
      playerWarning.textContent = `Emulator notice: ${msg}${tip}`;
    }
  }
});

const onSiteFullscreenChange = () => {
  const nativeActive = getFullscreenElement() === playerStage;
  if (!nativeActive && siteFullscreenActive) {
    siteFullscreenActive = false;
    playerStage?.classList.remove('is-fullscreen');
    document.body.classList.remove('emulator-fullscreen');
  }
  syncEmulatorFullscreen();
};
document.addEventListener('fullscreenchange', onSiteFullscreenChange);
document.addEventListener('webkitfullscreenchange', onSiteFullscreenChange);

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && siteFullscreenActive && !getFullscreenElement()) {
    event.preventDefault();
    exitSiteFullscreen();
    return;
  }
  if (emulatorMounted && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
    if (event.code === 'F5') {
      event.preventDefault();
      if (!event.repeat) {
        navigator.storage?.persist?.().catch(() => {});
        postToEmulator({ type: 'gamecube:save-state', slot: saveSlotSelect?.value || '1' });
      }
    } else if (event.code === 'F7') {
      event.preventDefault();
      if (!event.repeat) {
        postToEmulator({ type: 'gamecube:load-state', slot: saveSlotSelect?.value || '1' });
      }
    }
  }
});

function setCheck(name, label, state) {
  const row = document.querySelector(`[data-check="${name}"] strong`);
  if (!row) return;
  row.textContent = label;
  row.classList.remove('ok', 'warn');
  if (state === 'ok') row.classList.add('ok');
  if (state === 'warn') row.classList.add('warn');
}

setCheck('secure', window.isSecureContext ? 'READY' : 'NEEDS HTTPS', window.isSecureContext ? 'ok' : 'warn');
setCheck('isolation', window.crossOriginIsolated ? 'READY' : 'HEADERS NEEDED', window.crossOriginIsolated ? 'ok' : 'warn');
setCheck('webgpu', navigator.gpu ? 'CHECKING GPU…' : 'NOT DETECTED', 'warn');
setCheck('gamepad', 'CONNECT A CONTROLLER', 'warn');

function detectHardwareWebGL2() {
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2', { powerPreference: 'high-performance' });
    if (!gl) return null;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const raw = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '') : String(gl.getParameter(gl.RENDERER) || '');
    const isSoftware = /swiftshader|llvmpipe|softpipe|microsoft basic render/i.test(raw);
    gl.getExtension('WEBGL_lose_context')?.loseContext?.();
    const shortName = raw
      .replace(/^ANGLE\s*\([^,]*,\s*/i, '')
      .replace(/,\s*OpenGL.*$/i, '')
      .replace(/\s*\([^)]*\)\s*/g, ' ')
      .trim();
    return { raw, shortName: shortName || 'HARDWARE GPU', isSoftware };
  } catch {
    return null;
  }
}

(async () => {
  let adapter = null;
  if (navigator.gpu) {
    try {
      adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) adapter = await navigator.gpu.requestAdapter({ powerPreference: 'low-power' });
      if (!adapter) adapter = await navigator.gpu.requestAdapter();
    } catch {}
  }
  if (adapter) {
    const isFallback = Boolean(adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter);
    if (!isFallback) {
      webgpuHardwareAvailable = true;
      const gpuName = [adapter.info?.vendor, adapter.info?.device || adapter.info?.architecture].filter(Boolean).join(' ').toUpperCase();
      setCheck('webgpu', gpuName ? `WEBGPU · ${gpuName}` : 'WEBGPU HARDWARE', 'ok');
      return;
    }
  }
  const gl2 = detectHardwareWebGL2();
  if (gl2 && !gl2.isSoftware) {
    webgpuHardwareAvailable = true;
    setCheck('webgpu', `WEBGL2 GPU · ${gl2.shortName.toUpperCase()}`, 'ok');
    if (playerWarning && !emulatorMounted) {
      playerWarning.textContent = `Hardware WebGL2 GPU ready (${gl2.shortName}) — full-speed HD GameCube rendering enabled automatically.`;
    }
    return;
  }
  webgpuHardwareAvailable = false;
  if (!navigator.gpu && IS_IPAD_OR_IOS) {
    setCheck('webgpu', 'SOFTWARE FALLBACK', 'warn');
    if (playerWarning && !emulatorMounted) {
      playerWarning.textContent = 'WebGPU is off in Safari on this device. Enable it in Settings → Safari → Advanced → Feature Flags → WebGPU (enabled by default on iOS/iPadOS 26 & 27) for full HD speed; software mode still runs automatically.';
    }
  } else {
    setCheck('webgpu', gl2 ? 'WEBGL2 (SOFTWARE)' : 'SOFTWARE FALLBACK', 'warn');
    if (playerWarning && !emulatorMounted) {
      playerWarning.textContent = 'No hardware WebGPU or WebGL2 adapter detected — software mode will be used automatically.';
    }
  }
})();

function checkGamepads() {
  const pads = navigator.getGamepads ? [...navigator.getGamepads()].filter(Boolean) : [];
  const status = document.querySelector('#controller-status');
  const row = document.querySelector('[data-check="gamepad"] strong');
  if (pads.length) {
    const pad = pads[0];
    if (status) {
      status.classList.add('connected');
      status.innerHTML = `<span class="controller-dot"></span> CONTROLLER DETECTED: ${pad.id.replace(/[<>]/g, '')}`;
    }
    if (row) { row.textContent = 'CONNECTED'; row.className = 'ok'; }
  }
}
window.addEventListener('gamepadconnected', checkGamepads);
window.addEventListener('gamepaddisconnected', () => {
  const status = document.querySelector('#controller-status');
  if (status) { status.classList.remove('connected'); status.textContent = 'CONTROLLER CHECK: WAITING FOR INPUT'; }
  setCheck('gamepad', 'CONNECT A CONTROLLER', 'warn');
});
checkGamepads();

const menuButton = document.querySelector('.menu-toggle');
const nav = document.querySelector('.main-nav');
if (menuButton && nav) {
  menuButton.addEventListener('click', () => {
    const open = nav.classList.toggle('open');
    menuButton.setAttribute('aria-expanded', String(open));
  });
  nav.querySelectorAll('a').forEach(link => link.addEventListener('click', () => {
    nav.classList.remove('open');
    menuButton.setAttribute('aria-expanded', 'false');
  }));
}

/* ============================================================================
   APPLE TV (tvOS) INTERACTIONS: 3D PARALLAX TILT, TOP SHELF PREVIEW, CLOCK,
   DARK/LIGHT THEME, SETTINGS DRAWER & ARROW-KEY / D-PAD BOX NAVIGATION
   ============================================================================ */
(() => {
  const drawerBtn = document.querySelector('#tv-settings-drawer-btn');
  const drawer = document.querySelector('#tv-settings-drawer');
  const toggleDrawer = (forceOpen) => {
    if (!drawer) return;
    const shouldOpen = typeof forceOpen === 'boolean' ? forceOpen : drawer.hidden;
    drawer.hidden = !shouldOpen;
    if (drawerBtn) drawerBtn.setAttribute('aria-expanded', String(shouldOpen));
    if (shouldOpen) drawer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };
  if (drawerBtn && drawer) {
    drawerBtn.addEventListener('click', () => toggleDrawer());
  }
  document.querySelectorAll('[data-open-drawer]').forEach((btn) => {
    btn.addEventListener('click', () => toggleDrawer(true));
  });
  const tvResetBox = document.querySelector('#tv-reset-box');
  if (tvResetBox && resetCacheBtn) {
    tvResetBox.addEventListener('click', () => resetCacheBtn.click());
  }

  // Dark / Light Apple TV Appearance Toggle (syncs localStorage)
  const themeBtn = document.querySelector('#tv-theme-toggle');
  const applyTheme = (theme) => {
    const t = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-tv-theme', t);
    try { localStorage.setItem('gc_arcade_tv_theme', t); } catch {}
    if (themeBtn) {
      themeBtn.textContent = t === 'dark' ? '☀️' : '🌙';
      themeBtn.title = t === 'dark' ? 'Switch to Apple TV Light' : 'Switch to Apple TV Dark';
    }
  };
  try { applyTheme(localStorage.getItem('gc_arcade_tv_theme') || 'dark'); } catch { applyTheme('dark'); }
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-tv-theme');
      applyTheme(cur === 'dark' ? 'light' : 'dark');
    });
  }

  // Live Apple TV Clock
  const clockEl = document.querySelector('#tv-clock');
  const tickClock = () => {
    if (!clockEl) return;
    clockEl.textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  };
  tickClock();
  setInterval(tickClock, 15000);

  // Live Top Shelf Preview + 3D Parallax Tilt + Specular Glare on every Apple TV Box
  const shelfBg = document.querySelector('#tv-shelf-backdrop');
  const shelfBadge = document.querySelector('#tv-shelf-badge');
  const shelfExts = document.querySelector('#tv-shelf-exts');
  const shelfTitle = document.querySelector('#tv-shelf-title');
  const shelfDesc = document.querySelector('#tv-shelf-desc');
  const shelfEmblem = document.querySelector('#tv-shelf-emblem');

  const bindTvBox = (btn) => {
    const tile = btn.querySelector('.tvos-tile');
    if (!tile || btn.dataset.tvBound) return;
    btn.dataset.tvBound = '1';

    const preview = () => {
      if (emulatorMounted) return;
      const t = btn.dataset.tvTitle;
      if (t && shelfTitle) shelfTitle.textContent = t;
      if (btn.dataset.tvBadge && shelfBadge) shelfBadge.textContent = btn.dataset.tvBadge;
      if (btn.dataset.tvDesc && shelfDesc) shelfDesc.textContent = btn.dataset.tvDesc;
      if (btn.dataset.tvExts && shelfExts) shelfExts.textContent = btn.dataset.tvExts;
      if (btn.dataset.tvBg && shelfBg) shelfBg.style.background = btn.dataset.tvBg;
      if (btn.dataset.tvGlowA) document.documentElement.style.setProperty('--tv-glow-a', btn.dataset.tvGlowA);
      if (btn.dataset.tvGlowB) document.documentElement.style.setProperty('--tv-glow-b', btn.dataset.tvGlowB);
      if (shelfEmblem) {
        const coverSrc = btn.dataset.tvCover || '';
        const consoleImg = btn.dataset.tvConsoleImg || '';
        if (coverSrc) {
          const isRemote = /^https?:\/\//i.test(coverSrc);
          shelfEmblem.innerHTML = `<img class="tv-shelf-emblem-img" src="${coverSrc}"${isRemote ? ' crossorigin="anonymous"' : ''} alt="">`;
        } else if (consoleImg) {
          const isStudio = btn.dataset.tvConsoleStudio === '1';
          shelfEmblem.innerHTML = `<img class="tv-shelf-emblem-console${isStudio ? ' studio-jpg' : ''}" src="${consoleImg}" alt="">`;
        } else {
          const svg = tile.querySelector('.tile-art-svg');
          const icon = tile.querySelector('.tile-art-icon');
          const word = tile.querySelector('.tile-art-main');
          shelfEmblem.innerHTML = `${svg ? svg.innerHTML : (icon ? `<span style="font-size:44px;">${icon.textContent}</span>` : '')}<span>${word ? word.textContent : ''}</span>`;
        }
      }
    };

    btn.addEventListener('pointerenter', preview);
    btn.addEventListener('focus', preview);

    btn.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') return;
      const r = tile.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const nx = (e.clientX - r.left) / r.width;
      const ny = (e.clientY - r.top) / r.height;
      tile.style.setProperty('--rx', `${((0.5 - ny) * 14).toFixed(2)}deg`);
      tile.style.setProperty('--ry', `${((nx - 0.5) * 16).toFixed(2)}deg`);
      tile.style.setProperty('--px', `${((nx - 0.5) * 10).toFixed(2)}px`);
      tile.style.setProperty('--py', `${((ny - 0.5) * 8).toFixed(2)}px`);
      tile.style.setProperty('--gx', `${(nx * 100).toFixed(1)}%`);
      tile.style.setProperty('--gy', `${(ny * 100).toFixed(1)}%`);
    });

    const reset = () => {
      tile.style.setProperty('--rx', '0deg');
      tile.style.setProperty('--ry', '0deg');
      tile.style.setProperty('--px', '0px');
      tile.style.setProperty('--py', '0px');
      tile.style.setProperty('--gx', '50%');
      tile.style.setProperty('--gy', '20%');
    };
    btn.addEventListener('pointerleave', reset);
    btn.addEventListener('blur', reset);
  };

  document.querySelectorAll('.tvos-tile-wrap').forEach(bindTvBox);

  /* ============================================================================
     PLAYED GAMES AS APPLE TV BLOCKS (IndexedDB: gamecube-arcade-blocks)
     ============================================================================ */
  const BLOCKS_DB = 'gamecube-arcade-blocks';
  const BLOCKS_STORE = 'games';
  const playedSection = document.querySelector('#tv-played-section');
  const playedGrid = document.querySelector('#tv-played-grid');
  const clearBlocksBtn = document.querySelector('#tv-clear-blocks-btn');

  function openBlocksDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(BLOCKS_DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(BLOCKS_STORE)) {
          req.result.createObjectStore(BLOCKS_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function blocksGetAll() {
    const db = await openBlocksDb();
    return new Promise((resolve, reject) => {
      const req = db.transaction(BLOCKS_STORE, 'readonly').objectStore(BLOCKS_STORE).getAll();
      req.onsuccess = () => { db.close(); resolve(req.result || []); };
      req.onerror = () => { db.close(); reject(req.error); };
    });
  }

  async function blocksPut(record) {
    const db = await openBlocksDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(BLOCKS_STORE, 'readwrite');
      tx.objectStore(BLOCKS_STORE).put(record);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }

  async function blocksDelete(id) {
    const db = await openBlocksDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(BLOCKS_STORE, 'readwrite');
      tx.objectStore(BLOCKS_STORE).delete(id);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }

  async function blocksClear() {
    const db = await openBlocksDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(BLOCKS_STORE, 'readwrite');
      tx.objectStore(BLOCKS_STORE).clear();
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }

  function gcBlockPalette(title) {
    const list = [
      { bg: 'linear-gradient(145deg, #6366f1 0%, #4338ca 52%, #1e1b4b 100%)', a: 'rgba(99, 102, 241, 0.54)', b: 'rgba(139, 92, 246, 0.32)' },
      { bg: 'linear-gradient(145deg, #2563eb 0%, #1d4ed8 50%, #0f172a 100%)', a: 'rgba(37, 99, 235, 0.54)', b: 'rgba(56, 189, 248, 0.3)' },
      { bg: 'linear-gradient(145deg, #10b981 0%, #059669 52%, #064e3b 100%)', a: 'rgba(16, 185, 129, 0.52)', b: 'rgba(52, 211, 153, 0.28)' },
      { bg: 'linear-gradient(145deg, #f97316 0%, #ea580c 52%, #7c2d12 100%)', a: 'rgba(249, 115, 22, 0.52)', b: 'rgba(251, 191, 36, 0.28)' },
      { bg: 'linear-gradient(145deg, #ec4899 0%, #be185d 52%, #500724 100%)', a: 'rgba(236, 72, 153, 0.5)', b: 'rgba(168, 85, 247, 0.28)' },
      { bg: 'linear-gradient(145deg, #0ea5e9 0%, #0284c7 52%, #0c4a6e 100%)', a: 'rgba(14, 165, 233, 0.52)', b: 'rgba(56, 189, 248, 0.3)' },
    ];
    let h = 0;
    for (let i = 0; i < (title || '').length; i++) h = ((h << 5) - h + title.charCodeAt(i)) | 0;
    return list[Math.abs(h) % list.length];
  }

  function formatGcSize(bytes) {
    if (!bytes) return 'Built-In';
    return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  }

  const folderBox = document.querySelector('#tv-games-folder-box');
  const folderMiniGrid = document.querySelector('#tv-folder-mini-grid');
  const folderCountBadge = document.querySelector('#tv-folder-count');
  const folderOverlay = document.querySelector('#tv-folder-overlay');
  const folderTitleEl = document.querySelector('#tv-folder-title');
  const folderGridEl = document.querySelector('#tv-folder-grid');
  const folderCloseBtn = document.querySelector('#tv-folder-close-btn');
  const folderAddBtn = document.querySelector('#tv-folder-add-btn');
  let cachedGcBlocks = [];
  let activeGcBlockId = '';

  function builtInCoverForUrl(demoUrl) {
    if (!demoUrl) return '';
    if (demoUrl.includes('blockamok')) return 'player/web/img/covers/blockamok.jpg';
    if (demoUrl.includes('crafti')) return 'player/web/img/covers/crafti.jpg';
    if (demoUrl.includes('methane')) return 'player/web/img/covers/methane.jpg';
    return '';
  }

  function sanitizeLibretroName(raw) {
    return String(raw || '')
      .replace(/(\.nkit)?\.[^.]+$/i, '')
      .replace(/[&*/:`<>?\\|"]/g, '_')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Try official GameCube box art from jsDelivr (sends CORP: cross-origin, COEP-safe!)
  function probeImageCors(url) {
    return new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => resolve(url);
      img.onerror = () => resolve('');
      img.src = url;
    });
  }

  const COVER_MATCH_VERSION = 2;
  const GC_ROM_EXT_RE = /(\.nkit)?\.(iso|gcm|rvz|gcz|ciso|wia|wbfs|dol|elf|zip|7z|rar)$/i;
  const GC_STOPWORDS = new Set(['the', 'of', 'and', 'a', 'an', 'in', 'on', 'to', 'for', 'with', 'at', 'by', 'from', 'no', 'de', 'la', 'le']);
  const GC_PUBLISHER_PREFIXES = new Set(['ea', 'sports', 'disney', 'disneys', 'dreamworks', 'tom', 'clancys', 'sid', 'meiers', 'nintendo', 'sega', 'sony', 'namco', 'capcom', 'konami', 'atari', 'activision']);
  const GC_ROMAN_NUMS = new Set(['ii', 'iii', 'iv', 'vi', 'vii', 'viii', 'ix', 'x']);
  // Verified GameCube 3-char Game ID prefix -> exact official libretro-thumbnails filename
  const GC_GAME_ID_COVERS = {
    GXB: 'SSX 3 (USA)',
    GST: 'SSX Tricky (USA)',
    GXO: 'SSX on Tour (USA)',
    GAL: 'Super Smash Bros. Melee (USA) (En,Ja)',
    GL5: 'Lego Star Wars - The Video Game (USA)',
    GL7: 'Lego Star Wars II - The Original Trilogy (USA)',
    GM4: 'Mario Kart - Double Dash!! (USA)',
    GMS: 'Super Mario Sunshine (USA, Canada)',
    GLM: "Luigi's Mansion (USA, Canada)",
    GZL: 'Legend of Zelda, The - The Wind Waker (USA, Canada)',
    GZ2: 'Legend of Zelda, The - Twilight Princess (USA, Canada)',
    GM8: 'Metroid Prime (USA)',
    G2M: 'Metroid Prime 2 - Echoes (USA, Canada)',
    GFZ: 'F-Zero GX (USA)',
    G8M: 'Paper Mario - The Thousand-Year Door (USA)',
    GAF: 'Animal Crossing (USA, Canada)',
    GSN: 'Sonic Adventure 2 - Battle (USA) (En,Ja,Fr,De,Es)',
    GXS: "Sonic Adventure DX - Director's Cut (USA) (En,Ja,Fr,De,Es)",
    GPI: 'Pikmin (USA)',
    GPV: 'Pikmin 2 (USA)',
    G4B: 'Resident Evil 4 (USA)',
    GKY: 'Kirby Air Ride (USA)',
    GMP: 'Mario Party 4 (USA)',
    GP5: 'Mario Party 5 (USA)',
    GP6: 'Mario Party 6 (USA)',
    GP7: 'Mario Party 7 (USA) (Rev 1)',
    GC6: 'Pokemon Colosseum (USA)',
    GXX: 'Pokemon XD - Gale of Darkness (USA)',
    GSA: 'Star Fox Adventures (USA)',
    GF7: 'Star Fox - Assault (USA)',
    GMB: 'Super Monkey Ball (USA)',
    GM2: 'Super Monkey Ball 2 (USA)',
    GT3: "Tony Hawk's Pro Skater 3 (USA)",
    GT4: "Tony Hawk's Pro Skater 4 (USA)",
    GTD: "Tony Hawk's Underground (USA)",
    G2T: "Tony Hawk's Underground 2 (USA)",
    GWA: "Tony Hawk's American Wasteland (USA)",
  };

  function isGcNumTok(t) {
    return /^\d+$/.test(t) || GC_ROMAN_NUMS.has(t);
  }

  function gcTokMatch(tok, et) {
    if (tok === et) return 1.0;
    if (tok.length >= 4 && et.length >= 4 && (et.startsWith(tok) || tok.startsWith(et))) {
      const ratio = Math.min(tok.length, et.length) / Math.max(tok.length, et.length);
      if (ratio >= 0.72) return 0.85;
    }
    return 0;
  }

  function gcVariantBonus(raw, qRawLower) {
    const r = String(raw || '').toLowerCase();
    let b = 0;
    if (r.includes('(usa') || r.includes('(world')) b += 0.04;
    else if (r.includes('(europe')) b += 0.015;
    else if (r.includes('(japan') || r.includes('(asia') || r.includes('(korea')) b -= 0.02;
    for (const bad of ['bonus disc', 'demo', 'proto', 'beta', 'sample', 'promo', 'action replay', 'gameshark', '(unl)']) {
      if (r.includes(bad) && !qRawLower.includes(bad)) b -= 0.22;
    }
    return b;
  }

  let gcCoverIndexPromise = null;

  function normalizeGcQuery(str) {
    return String(str || '')
      .replace(GC_ROM_EXT_RE, '')
      .replace(/\s*\([^)]*\)/g, ' ')
      .replace(/\s*\[[^\]]*\]/g, ' ')
      .replace(/['’]/g, '')
      .replace(/\b(usa|eur|europe|jpn|japan|world|canada|uk|australia|korea|asia|unl|en|fr|de|es|it|ja|rev\s*\d+|v\d+(\.\d+)?|nkit|disc\s*\d+)\b/gi, ' ')
      .replace(/\bssx3\b/gi, 'ssx 3')
      .replace(/\bssbm\b/gi, 'super smash bros melee')
      .replace(/\bmkdd\b/gi, 'mario kart double dash')
      .replace(/\blsw\b/gi, 'lego star wars')
      .replace(/\blsw2\b/gi, 'lego star wars ii')
      .replace(/\bthps3\b/gi, 'tony hawks pro skater 3')
      .replace(/\bthps4\b/gi, 'tony hawks pro skater 4')
      .replace(/[^a-z0-9]+/gi, ' ')
      .toLowerCase()
      .trim();
  }

  function loadGcCoverIndex() {
    if (!gcCoverIndexPromise) {
      gcCoverIndexPromise = fetch('./assets/gc-covers.json')
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d && d.titles ? {
          repo: d.repo || 'Nintendo_-_GameCube',
          entries: d.titles.map((t) => ({ raw: t, norm: normalizeGcQuery(t) })),
        } : null)
        .catch(() => null);
    }
    return gcCoverIndexPromise;
  }

  function matchGcCoverTitle(query, entries) {
    const q = normalizeGcQuery(query);
    if (!q || !entries?.length) return '';
    const qRawLower = String(query || '').toLowerCase();
    const qCompact = q.replace(/\s+/g, '');
    const qTokens = q.split(' ').filter(Boolean);
    const qNums = qTokens.filter(isGcNumTok);
    const qAlphaAll = qTokens.filter((t) => /[a-z]/.test(t) && !GC_STOPWORDS.has(t) && !isGcNumTok(t));
    const qAlphaFiltered = qAlphaAll.filter((t) => !GC_PUBLISHER_PREFIXES.has(t));
    const qAlpha = qAlphaFiltered.length ? qAlphaFiltered : qAlphaAll;

    let best = '';
    let bestScore = 0;

    for (const e of entries) {
      if (!e.norm) continue;
      const vb = gcVariantBonus(e.raw, qRawLower);
      if (e.norm === q || e.norm.replace(/\s+/g, '') === qCompact) {
        const sc = 2.0 + vb;
        if (sc > bestScore) { bestScore = sc; best = e.raw; }
        continue;
      }
      if (!qAlpha.length) continue;

      const eTokens = e.norm.split(' ').filter(Boolean);
      if (!eTokens.length) continue;
      const eNums = eTokens.filter(isGcNumTok);

      // First significant alphabetic word MUST match (prevents SSX 3 ever matching Tony Hawk's Pro Skater 3)
      const firstAlpha = qAlpha[0];
      let firstHit = 0;
      for (const et of eTokens) {
        const m = gcTokMatch(firstAlpha, et);
        if (m > firstHit) firstHit = m;
      }
      if (firstHit === 0) continue;

      let alphaHits = 0;
      for (const tok of qAlpha) {
        let mBest = 0;
        for (const et of eTokens) {
          const m = gcTokMatch(tok, et);
          if (m > mBest) mBest = m;
        }
        alphaHits += mBest;
      }
      const alphaRecall = alphaHits / qAlpha.length;
      if (qAlpha.length <= 2 && alphaRecall < 0.92) continue;
      if (alphaRecall < 0.75) continue;

      let hits = 0;
      for (const tok of qTokens) {
        let mBest = 0;
        for (const et of eTokens) {
          const m = gcTokMatch(tok, et);
          if (m > mBest) mBest = m;
        }
        hits += mBest;
      }
      const recall = hits / qTokens.length;
      const precision = hits / eTokens.length;
      let score = (recall * 0.68) + (precision * 0.32) + vb;
      if (e.norm.startsWith(q) || q.startsWith(e.norm)) score += 0.14;

      if (qNums.length) {
        const matchedNums = qNums.filter((n) => eNums.includes(n)).length;
        if (matchedNums === 0) score -= 0.45;
        else if (matchedNums < qNums.length) score -= 0.22;
      } else if (eNums.length) {
        score -= 0.12;
      }

      if (score > bestScore) { bestScore = score; best = e.raw; }
    }
    return bestScore >= 0.68 ? best : '';
  }

  async function resolveOfficialGcCover(title, internalTitle = '', gameId = '') {
    const base = 'https://cdn.jsdelivr.net/gh/libretro-thumbnails/Nintendo_-_GameCube@master';
    // 1. Exact GameCube Disc ID match first (100% accurate regardless of filename!)
    const idPrefix = String(gameId || '').toUpperCase().slice(0, 3);
    if (idPrefix && GC_GAME_ID_COVERS[idPrefix]) {
      const exactUrl = `${base}/Named_Boxarts/${encodeURIComponent(GC_GAME_ID_COVERS[idPrefix])}.png`;
      const ok = await probeImageCors(exactUrl);
      if (ok) return ok;
    }

    // 2. Strict local index match against all 916 official GameCube box arts
    const idx = await loadGcCoverIndex();
    if (idx?.entries?.length) {
      for (const candidate of [title, internalTitle].filter(Boolean)) {
        const matched = matchGcCoverTitle(candidate, idx.entries);
        if (matched) {
          const url = `https://cdn.jsdelivr.net/gh/libretro-thumbnails/${idx.repo}@master/Named_Boxarts/${encodeURIComponent(matched)}.png`;
          const found = await probeImageCors(url);
          if (found) return found;
        }
      }
    }

    const clean = sanitizeLibretroName(title || internalTitle);
    if (!clean) return '';
    const noTags = clean.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
    const names = Array.from(new Set([
      clean,
      clean.replace(/\s*\(Rev\s*\d+\)/gi, '').trim(),
      noTags ? `${noTags} (USA)` : '',
      noTags ? `${noTags} (USA, Canada)` : '',
      noTags ? `${noTags} (USA) (En,Ja)` : '',
      noTags ? `${noTags} (Europe)` : '',
    ].filter(Boolean)));
    for (const folder of ['Named_Boxarts', 'Named_Titles']) {
      for (const n of names) {
        const found = await probeImageCors(`${base}/${folder}/${encodeURIComponent(n)}.png`);
        if (found) return found;
      }
    }
    return '';
  }

  let gcBackfilled = false;
  async function backfillMissingGcCovers(items) {
    if (gcBackfilled || !items?.length) return;
    gcBackfilled = true;
    let updated = false;
    for (const it of items) {
      if (it.demoUrl) continue;
      if (it.coverVersion === COVER_MATCH_VERSION && it.coverUrl && /^https?:\/\//i.test(it.coverUrl)) continue;
      const official = await resolveOfficialGcCover(it.title || it.fileName, it.internalTitle || '', it.gameId || '');
      if (official) {
        try {
          await blocksPut({ ...it, coverUrl: official, coverVersion: COVER_MATCH_VERSION });
          updated = true;
        } catch {}
      } else if (it.coverVersion !== COVER_MATCH_VERSION) {
        // Clear stale v1 remote cover URLs that may have been false matches; preserve live data: screenshots
        const keepUrl = (it.coverUrl && /^data:/i.test(it.coverUrl)) ? it.coverUrl : '';
        try {
          await blocksPut({ ...it, coverUrl: keepUrl, coverVersion: COVER_MATCH_VERSION });
          if (keepUrl !== it.coverUrl) updated = true;
        } catch {}
      }
    }
    if (updated) renderPlayedBlocks();
  }

  function buildGcBlockElement(item, closeFolderOnLaunch = false) {
    const cubeSvg = '<svg viewBox="0 0 48 48" fill="none"><polygon points="24,6 40,15 40,33 24,42 8,33 8,15" stroke="currentColor" stroke-width="3.2" fill="currentColor" fill-opacity="0.16"/><polyline points="8,15 24,24 40,15" stroke="currentColor" stroke-width="3"/><line x1="24" y1="24" x2="24" y2="42" stroke="currentColor" stroke-width="3"/></svg>';
    const pal = gcBlockPalette(item.title);
    const ready = Boolean(item.file || item.demoUrl);
    const coverSrc = item.coverUrl || builtInCoverForUrl(item.demoUrl) || '';
    const btn = document.createElement('div');
    btn.className = 'tvos-tile-wrap';
    btn.tabIndex = 0;
    btn.setAttribute('role', 'button');
    btn.dataset.tvFocusable = '1';
    btn.dataset.tvTitle = item.title;
    btn.dataset.tvBadge = item.gameId ? `GAMECUBE · ${item.gameId}` : 'PLAYED GAMECUBE BLOCK';
    btn.dataset.tvDesc = ready
      ? `Saved in your browser (${formatGcSize(item.size)}). Tap this Apple TV block to launch straight back into fullscreen.`
      : `Recently played GameCube disc (${formatGcSize(item.size)}). Tap to re-select ${item.fileName} and play in fullscreen.`;
    btn.dataset.tvExts = `${formatGcSize(item.size).toUpperCase()} · ${ready ? '1-CLICK PLAY' : 'SELECT DISC'}`;
    btn.dataset.tvBg = pal.bg;
    btn.dataset.tvGlowA = pal.a;
    btn.dataset.tvGlowB = pal.b;
    if (coverSrc) btn.dataset.tvCover = coverSrc;

    const shortTitle = item.title.length > 22 ? item.title.slice(0, 21) + '…' : item.title;
    const isRemoteCover = /^https?:\/\//i.test(coverSrc);
    btn.innerHTML = `
      <button type="button" class="tv-lib-del" title="Remove Game Block" aria-label="Remove ${item.title}">✕</button>
      <span class="tvos-tile${coverSrc ? ' tvos-tile-has-cover tvos-tile-pure-art' : ''}" style="background:${pal.bg}">
        ${coverSrc ? `<img class="tvos-tile-cover-img" src="${coverSrc}"${isRemoteCover ? ' crossorigin="anonymous"' : ''} alt="${item.title}">` : ''}
        <span class="tvos-tile-glare"></span>
        ${coverSrc
          ? `<span class="tvos-cover-corner-pill">${item.gameId || 'GAMECUBE'}</span>`
          : `<span class="tvos-tile-inner">
              <span class="tile-art-badge">${item.gameId || 'GAMECUBE'}</span>
              <span class="tile-art-svg">${cubeSvg}</span>
              <span class="tile-art-main">${shortTitle}</span>
              <span class="tile-art-sub">${ready ? 'Tap to Play' : 'Select Disc'} · ${formatGcSize(item.size)}</span>
            </span>`}
      </span>
      <span class="tvos-caption">${item.title}</span>
    `;

    const launch = () => {
      if (closeFolderOnLaunch && folderOverlay) folderOverlay.hidden = true;
      if (item.demoUrl) {
        launchBuiltInDemo({ url: item.demoUrl, title: item.title });
      } else if (item.file) {
        mountFileInEmbeddedEmulator(item.file);
      } else {
        if (fileStatus) {
          fileStatus.textContent = `SELECT "${item.fileName}" TO RESUME ${item.title.toUpperCase()}`;
        }
        fileInput?.click();
      }
    };
    btn.addEventListener('click', (e) => {
      if (e.target.closest('.tv-lib-del')) return;
      launch();
    });
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); launch(); }
    });
    btn.querySelector('.tv-lib-del')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      await blocksDelete(item.id);
      renderPlayedBlocks();
    });
    bindTvBox(btn);
    return btn;
  }

  function renderGcFolderModal() {
    if (!folderGridEl) return;
    folderGridEl.innerHTML = '';
    if (folderTitleEl) {
      folderTitleEl.textContent = cachedGcBlocks.length
        ? `GameCube Games (${cachedGcBlocks.length})`
        : 'GameCube Games';
    }
    if (!cachedGcBlocks.length) {
      folderGridEl.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:36px 16px;color:var(--ink-soft);">Every GameCube disc or 3D game you play automatically saves right here in your Apple TV Games Folder!</div>';
      return;
    }
    for (const item of cachedGcBlocks) {
      folderGridEl.appendChild(buildGcBlockElement(item, true));
    }
  }

  if (folderBox && folderOverlay) {
    folderBox.addEventListener('click', () => {
      renderGcFolderModal();
      folderOverlay.hidden = false;
    });
  }
  if (folderCloseBtn && folderOverlay) {
    folderCloseBtn.addEventListener('click', () => { folderOverlay.hidden = true; });
  }
  if (folderAddBtn && folderOverlay) {
    folderAddBtn.addEventListener('click', () => {
      folderOverlay.hidden = true;
      fileInput?.click();
    });
  }
  if (folderOverlay) {
    folderOverlay.addEventListener('click', (e) => {
      if (e.target === folderOverlay) folderOverlay.hidden = true;
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !folderOverlay.hidden) folderOverlay.hidden = true;
    });
  }

  async function renderPlayedBlocks() {
    if (!playedSection || !playedGrid) return;
    try {
      const items = await blocksGetAll();
      items.sort((a, b) => (b.lastPlayedAt || 0) - (a.lastPlayedAt || 0));
      cachedGcBlocks = items;
      backfillMissingGcCovers(items);

      // Update live 3×2 mini preview inside the Apple TV Games Folder box (with real game images!)
      if (folderCountBadge) {
        folderCountBadge.textContent = String(items.length);
        folderCountBadge.hidden = items.length === 0;
      }
      if (folderMiniGrid) {
        folderMiniGrid.innerHTML = '';
        for (let i = 0; i < 6; i++) {
          const it = items[i];
          const cell = document.createElement('span');
          if (it) {
            const pal = gcBlockPalette(it.title);
            const coverSrc = it.coverUrl || builtInCoverForUrl(it.demoUrl) || '';
            cell.className = 'tv-folder-mini-cell';
            cell.style.background = pal.bg;
            if (coverSrc) {
              const img = document.createElement('img');
              img.className = 'tv-folder-mini-img';
              if (/^https?:\/\//i.test(coverSrc)) img.crossOrigin = 'anonymous';
              img.src = coverSrc;
              img.alt = it.title;
              cell.appendChild(img);
            } else {
              cell.textContent = (it.gameId || it.title.slice(0, 3)).slice(0, 4);
            }
          } else {
            cell.className = 'tv-folder-mini-cell empty';
          }
          folderMiniGrid.appendChild(cell);
        }
      }
      if (folderOverlay && !folderOverlay.hidden) renderGcFolderModal();

      playedGrid.innerHTML = '';
      if (!items.length) {
        playedSection.hidden = true;
        return;
      }
      playedSection.hidden = false;
      for (const item of items.slice(0, 12)) {
        playedGrid.appendChild(buildGcBlockElement(item, false));
      }
    } catch {}
  }

  window.__GC_UPDATE_ACTIVE_THUMB__ = async (dataUrl, thumbTitle = '') => {
    if (!activeGcBlockId || !dataUrl) return;
    try {
      const items = await blocksGetAll();
      const existing = items.find((x) => x.id === activeGcBlockId);
      if (!existing) return;
      // Ignore late canvas screenshots from a previously loaded game
      if (thumbTitle) {
        const expectedNorm = normalizeGcQuery(existing.title || existing.fileName || '');
        const incomingNorm = normalizeGcQuery(thumbTitle);
        if (expectedNorm && incomingNorm && expectedNorm !== incomingNorm) return;
      }
      // Keep verified v2 official box art if already found; otherwise save the live gameplay screenshot!
      if (existing.coverVersion === COVER_MATCH_VERSION && existing.coverUrl && /^https?:\/\//i.test(existing.coverUrl)) return;
      await blocksPut({ ...existing, coverUrl: dataUrl });
      renderPlayedBlocks();
    } catch {}
  };

  window.__GC_SAVE_PLAYED_BLOCK__ = async (entry) => {
    if (!entry || !entry.id || !entry.title) return;
    activeGcBlockId = entry.id;
    let existingCover = builtInCoverForUrl(entry.demoUrl) || '';
    let hasVerifiedV2Cover = Boolean(entry.demoUrl);
    try {
      const all = await blocksGetAll();
      const prev = all.find((x) => x.id === entry.id);
      if (prev?.coverUrl) {
        if (prev.coverVersion === COVER_MATCH_VERSION && /^https?:\/\//i.test(prev.coverUrl)) {
          existingCover = prev.coverUrl;
          hasVerifiedV2Cover = true;
        } else if (/^data:/i.test(prev.coverUrl)) {
          existingCover = prev.coverUrl;
        }
      }
    } catch {}

    const base = {
      id: entry.id,
      title: entry.title,
      fileName: entry.fileName || entry.title,
      internalTitle: entry.internalTitle || '',
      size: entry.size || 0,
      gameId: entry.gameId || '',
      demoUrl: entry.demoUrl || '',
      coverUrl: existingCover,
      coverVersion: hasVerifiedV2Cover ? COVER_MATCH_VERSION : 0,
      lastPlayedAt: Date.now(),
    };
    const canStoreBlob = Boolean(entry.file && entry.file.size <= 120 * 1024 * 1024);
    try {
      await blocksPut({ ...base, file: canStoreBlob ? entry.file : null });
    } catch {
      try { await blocksPut({ ...base, file: null }); } catch {}
    }
    renderPlayedBlocks();

    // Fetch official GameCube box art in the background if we don't have a verified v2 cover yet
    if (!hasVerifiedV2Cover && !entry.demoUrl) {
      const official = await resolveOfficialGcCover(entry.title, entry.internalTitle || '', entry.gameId || '');
      try {
        const all = await blocksGetAll();
        const cur = all.find((x) => x.id === entry.id);
        if (cur) {
          await blocksPut({
            ...cur,
            coverUrl: official || (/^data:/i.test(cur.coverUrl || '') ? cur.coverUrl : ''),
            coverVersion: COVER_MATCH_VERSION,
          });
          renderPlayedBlocks();
        }
      } catch {}
    }
  };

  if (clearBlocksBtn) {
    clearBlocksBtn.addEventListener('click', async () => {
      await blocksClear();
      renderPlayedBlocks();
    });
  }

  renderPlayedBlocks();

  // Spatial Arrow-Key + Gamepad D-Pad Navigation across Apple TV boxes
  function moveFocus(dir) {
    const boxes = Array.from(document.querySelectorAll('[data-tv-focusable="1"]'))
      .filter((n) => n.offsetParent !== null);
    if (!boxes.length) return;
    const cur = document.activeElement;
    if (!boxes.includes(cur)) {
      boxes[0].focus();
      boxes[0].scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }
    const cr = cur.getBoundingClientRect();
    const cx = cr.left + cr.width / 2;
    const cy = cr.top + cr.height / 2;
    let best = null;
    let bestScore = Infinity;
    for (const b of boxes) {
      if (b === cur) continue;
      const br = b.getBoundingClientRect();
      const dx = (br.left + br.width / 2) - cx;
      const dy = (br.top + br.height / 2) - cy;
      if (dir === 'right' && dx <= 12) continue;
      if (dir === 'left' && dx >= -12) continue;
      if (dir === 'down' && dy <= 12) continue;
      if (dir === 'up' && dy >= -12) continue;
      const primary = (dir === 'left' || dir === 'right') ? Math.abs(dx) : Math.abs(dy);
      const secondary = (dir === 'left' || dir === 'right') ? Math.abs(dy) : Math.abs(dx);
      const score = primary + secondary * 2.6;
      if (score < bestScore) { bestScore = score; best = b; }
    }
    if (best) {
      best.focus();
      best.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  window.addEventListener('keydown', (e) => {
    if (emulatorMounted) return;
    if (document.activeElement && ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
    const map = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
    if (map[e.key]) {
      e.preventDefault();
      moveFocus(map[e.key]);
    }
  });

  let lastPadNav = 0;
  let lastPadA = false;
  function pollTvGamepad() {
    if (!emulatorMounted && navigator.getGamepads) {
      const pad = [...navigator.getGamepads()].find((p) => p && p.connected && p.buttons?.length >= 8);
      if (pad) {
        const now = performance.now();
        const lx = pad.axes?.[0] || 0;
        const ly = pad.axes?.[1] || 0;
        const up = pad.buttons[12]?.pressed || ly < -0.55;
        const down = pad.buttons[13]?.pressed || ly > 0.55;
        const left = pad.buttons[14]?.pressed || lx < -0.55;
        const right = pad.buttons[15]?.pressed || lx > 0.55;
        const confirm = Boolean(pad.buttons[0]?.pressed);
        if (now - lastPadNav > 190) {
          if (left) { moveFocus('left'); lastPadNav = now; }
          else if (right) { moveFocus('right'); lastPadNav = now; }
          else if (up) { moveFocus('up'); lastPadNav = now; }
          else if (down) { moveFocus('down'); lastPadNav = now; }
        }
        if (confirm && !lastPadA && document.activeElement?.dataset?.tvFocusable === '1') {
          document.activeElement.click();
        }
        lastPadA = confirm;
      } else {
        lastPadA = false;
      }
    }
    requestAnimationFrame(pollTvGamepad);
  }
  pollTvGamepad();
})();
