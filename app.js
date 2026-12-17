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
      const dbNames = ['lego-star-wars-arcade', 'wasm-dolphin-jit-cache', 'dolphin-jit-cache'];
      if (indexedDB.databases) {
        const list = await indexedDB.databases();
        for (const d of list) {
          if (d?.name && !dbNames.includes(d.name)) dbNames.push(d.name);
        }
      }
      await Promise.all(dbNames.map((name) => new Promise((resolve) => {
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
const videoModeSelect = document.querySelector('#video-mode');

const VIDEO_MODE_PARAMS = {
  wgpu_efb: 'embed=1&video=wgpu&presenter=webgpu&efbdiag=1&wgpupower=high-performance&wgpupump=1&cpu=dual&wasmjit=1',
  wgpu: 'embed=1&video=wgpu&presenter=webgpu&wgpupower=high-performance&wgpupump=1&cpu=dual&wasmjit=1',
  ogl: 'embed=1&video=ogl&oglproxy=worker&cpu=single&wasmjit=0',
  compat: 'embed=1&video=software&cpu=single&fastsw=0&wasmjit=0&presenter=webgl',
  default: 'embed=1&video=software&cpu=dual&fastsw=1&wasmjit=1&presenter=webgl'
};

if (videoModeSelect) {
  videoModeSelect.value = navigator.gpu ? 'wgpu_efb' : 'compat';
}

let emulatorReady = false;
let emulatorWarmed = false;
let emulatorMounted = false;
let pendingFile = null;
let lastSelectedFile = null;
let siteFullscreenActive = false;

function openGameDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('lego-star-wars-arcade', 1);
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
  const mode = videoModeSelect?.value || (navigator.gpu ? 'wgpu_efb' : 'compat');
  const query = VIDEO_MODE_PARAMS[mode] || VIDEO_MODE_PARAMS.wgpu_efb;
  return `player/?${query}`;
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
      playerWarning.textContent = 'Preloading Dolphin GPU emulator for instant launch…';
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

function mountFileInEmbeddedEmulator(file, { forceReload = false } = {}) {
  if (!file) return;
  if (/\.(zip|7z|rar)$/i.test(file.name)) {
    const msg = `Extract ${file.name} first and select the .iso, .gcm, or .rvz disc image inside.`;
    if (fileStatus) fileStatus.textContent = msg;
    if (playerWarning) playerWarning.textContent = msg;
    return;
  }
  lastSelectedFile = file;
  const size = file.size >= 1024 ** 3
    ? `${(file.size / 1024 ** 3).toFixed(2)} GB`
    : `${(file.size / 1024 ** 2).toFixed(1)} MB`;

  if (fileStatus) {
    fileStatus.textContent = `SELECTED: ${file.name} · ${size} · LOCAL FILE ONLY`;
    fileStatus.classList.add('selected');
  }
  if (playerWarning) {
    const modeLabel = videoModeSelect?.selectedOptions?.[0]?.textContent || 'WebGPU Hardware GPU';
    playerWarning.textContent = `Launching ${file.name} (${modeLabel}) in fullscreen…`;
  }

  ensureEmulatorLoaded(forceReload);
  enterSiteFullscreen({ requestNative: true });

  if (emulatorReady && !forceReload) {
    postToEmulator({
      type: 'gamecube:mount-file',
      file,
      autoFullscreen: true
    });
  } else {
    pendingFile = file;
  }
}

if (videoModeSelect) {
  videoModeSelect.addEventListener('change', () => {
    if (lastSelectedFile) {
      mountFileInEmbeddedEmulator(lastSelectedFile, { forceReload: true });
    } else {
      preloadEmulatorInBackground(true);
    }
  });
}

// Pre-warm the emulator iframe + WASM GPU core immediately on page load so
// selecting a GameCube disc boots instantaneously.
preloadEmulatorInBackground(false);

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
        autoFullscreen: true
      });
    }
  } else if (data.type === 'gamecube:warmed') {
    emulatorWarmed = true;
    if (playerWarning && !lastSelectedFile) {
      const modeLabel = videoModeSelect?.selectedOptions?.[0]?.textContent || 'GPU';
      playerWarning.textContent = `Ready (${modeLabel}) — select or drop a GameCube disc for instant fullscreen play.`;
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
    emulatorMounted = true;
    if (playerWarning) {
      playerWarning.textContent = `Playing ${data.title || 'GameCube game'}. Press Esc anytime to exit fullscreen.`;
    }
    if (launchFullscreenBtn) {
      launchFullscreenBtn.innerHTML = 'RESUME FULLSCREEN <b>⛶</b>';
    }
    emulatorFrame?.focus();
  } else if (data.type === 'gamecube:cycle-video-mode') {
    if (videoModeSelect) {
      const order = ['wgpu_efb', 'wgpu', 'ogl', 'compat', 'default'];
      const next = order[(order.indexOf(videoModeSelect.value) + 1) % order.length];
      videoModeSelect.value = next;
      if (lastSelectedFile) {
        mountFileInEmbeddedEmulator(lastSelectedFile, { forceReload: true });
      } else {
        preloadEmulatorInBackground(true);
      }
    }
  } else if (data.type === 'gamecube:error') {
    if (playerWarning) {
      playerWarning.textContent = `Emulator error: ${data.message || 'Could not load disc image.'}`;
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
setCheck('webgpu', navigator.gpu ? 'AVAILABLE' : 'NOT DETECTED', navigator.gpu ? 'ok' : 'warn');
setCheck('gamepad', 'CONNECT A CONTROLLER', 'warn');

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
