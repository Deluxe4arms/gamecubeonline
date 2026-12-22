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
      const protectedDbs = new Set(['gcw-memory-cards', 'gcw-saves']);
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
    ? (cpuModeSelect?.value === '5_single' || needsSingleCoreFifo ? '5_single' : '5_dual')
    : (cpuModeSelect?.value || (needsSingleCoreFifo ? '6_single' : '6'));
  const cpu = (IS_IPAD_OR_IOS || cpuSel.startsWith('5')) ? '5' : '6';
  const dual = (cpuSel.endsWith('_single') || cpuSel === '6_compat' || needsSingleCoreFifo) ? '0' : cfg.dual;
  const q = new URLSearchParams({
    embed: '1',
    renderer: cfg.renderer,
    ir: cfg.ir,
    cpu,
    dual
  });
  // On iOS/iPadOS JIT is completely removed (Cached Interpreter cpu=5, Zeta-style No-JIT).
  // Scale emulated GameCube CPU clock (default 28% on iOS) + FastDisc + SkipDupXFB + FPRF/NaN off
  // so No-JIT runs at full real-time console speed instead of slow-motion!
  const clockSel = clockModeSelect?.value || 'auto';
  if (clockSel !== 'auto') {
    if (clockSel !== '1.00') q.set('clock', clockSel);
  } else if (IS_IPAD_OR_IOS || cpu === '5') {
    q.set('clock', IS_IPAD_OR_IOS ? '0.28' : '0.35');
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

async function readDiscGameId(file) {
  try {
    if (!file || file.size < 64) return '';
    const buf = await file.slice(0, 64).arrayBuffer();
    const bytes = new Uint8Array(buf);
    // Standard GameCube ISO/GCM has 6-char ASCII Game ID at offset 0 (e.g. G5LE64, GL7E64)
    const head = String.fromCharCode(...bytes.slice(0, 6));
    if (/^[GDPU][A-Z0-9]{5}$/.test(head)) return head;
    // RVZ / WIA stores the 6-char disc header starting at byte 0x58 (check up to 128 bytes if needed)
    if (head.startsWith('RVZ') || head.startsWith('WIA')) {
      const buf2 = await file.slice(0x50, 0x90).arrayBuffer();
      const str2 = String.fromCharCode(...new Uint8Array(buf2));
      const m = str2.match(/[GDPU][A-Z0-9]{5}/);
      if (m) return m[0];
    }
  } catch {}
  return '';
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

  lastSelectedGameId = await readDiscGameId(file);
  if (lastSelectedFile !== file) return;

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
    ? 'iPad No-JIT Turbo Mode ready (Cached Interpreter · 28% Clock Boost · 1× Retina GPU · Auto 448 MiB) — tap any game to launch.'
    : IS_ANDROID
      ? `Android Console Mode ready (Dual-Core WASM JIT · 1× GPU · Auto ${IS_LOW_RAM_MOBILE ? '448' : '448–640'} MiB heap) — tap any game to launch.`
      : 'iPhone No-JIT Turbo Mode ready (Cached Interpreter · 28% Clock Boost · 1× Retina GPU · Auto 384 MiB) — tap any game to launch.';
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
      playerWarning.textContent = 'WebGPU is off in Safari on this iPad. Enable it in Settings → Safari → Advanced → Feature Flags → WebGPU (or update to iPadOS 26) for full HD speed; software mode still runs automatically.';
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
