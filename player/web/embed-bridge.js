// Same-origin bridge for embedding gamecube-webgpu inside the main arcade site
// with instant game loading and automatic fullscreen gameplay.
import { unlockAudio } from '../audio/audio.js';

const params = new URLSearchParams(location.search);
const isEmbedded = params.get('embed') === '1' && window.parent && window.parent !== window;

function notifyParent(message) {
  if (!isEmbedded) return;
  try {
    window.parent.postMessage(message, window.location.origin);
  } catch {}
}

// Default standalone mode to fullscreen on boot.
const fsopt = document.getElementById('fsopt');
if (fsopt && !isEmbedded) {
  fsopt.checked = true;
}

const IS_IPAD_OR_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IS_ANDROID = /Android/i.test(navigator.userAgent);

if (IS_IPAD_OR_IOS || IS_ANDROID) {
  document.getElementById('file')?.removeAttribute('accept');
  if (!isEmbedded && IS_IPAD_OR_IOS) {
    const irEl = document.getElementById('ir');
    const dualEl = document.getElementById('dual');
    const cpuEl = document.getElementById('cpu');
    if (irEl && !params.has('ir')) irEl.value = '1';
    if (dualEl && !params.has('dual')) dualEl.checked = true;
    if (cpuEl) {
      for (const opt of [...cpuEl.options]) {
        if (opt.value === '6') opt.remove();
      }
      cpuEl.value = '5';
    }
  }
}

// Keep the screen awake during gameplay for all visitors (Wake Lock + silent video fallback in standalone mode).
let iframeWakeLock = null;
let standaloneWakeVideo = null;
const startStandaloneWakeVideo = () => {
  if (isEmbedded || IS_IPAD_OR_IOS || standaloneWakeVideo) {
    standaloneWakeVideo?.play?.().catch(() => {});
    return;
  }
  try {
    const c = document.createElement('canvas');
    c.width = 16; c.height = 16;
    const ctx = c.getContext('2d');
    let f = 0;
    const paint = () => { if (ctx) { ctx.fillStyle = (f++ & 1) ? '#000001' : '#000000'; ctx.fillRect(0, 0, 16, 16); } };
    paint();
    if (typeof c.captureStream !== 'function') return;
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.loop = true; v.tabIndex = -1;
    v.setAttribute('aria-hidden', 'true');
    v.style.cssText = 'position:fixed;right:0;bottom:0;width:2px;height:2px;opacity:0.001;pointer-events:none;z-index:-1;';
    v.srcObject = c.captureStream(1);
    document.body.appendChild(v);
    v.play().catch(() => {});
    standaloneWakeVideo = v;
    setInterval(() => {
      if (document.visibilityState === 'visible' && document.body.classList.contains('playing')) {
        paint();
        if (v.paused) v.play().catch(() => {});
      }
    }, 5000);
  } catch {}
};
const keepScreenAwake = async () => {
  if (document.visibilityState !== 'visible') return;
  if (!isEmbedded) startStandaloneWakeVideo();
  if (!('wakeLock' in navigator)) return;
  if (iframeWakeLock && !iframeWakeLock.released) return;
  try {
    iframeWakeLock = await navigator.wakeLock.request('screen');
    iframeWakeLock.addEventListener('release', () => { iframeWakeLock = null; });
  } catch {}
};
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && document.body.classList.contains('playing')) {
    keepScreenAwake();
  }
});
addEventListener('gcw:physical-input', () => keepScreenAwake());
addEventListener('pointerdown', (e) => {
  if (document.body.classList.contains('playing')) {
    unlockAudio(e);
    keepScreenAwake();
  }
}, { passive: true });
addEventListener('touchstart', (e) => {
  if (document.body.classList.contains('playing')) unlockAudio(e);
}, { passive: true });

if (isEmbedded) {
  document.body.classList.add('embed-mode', 'playing');
  const intro = document.getElementById('intro');
  if (intro) intro.hidden = true;
  const help = document.getElementById('help');
  if (help) help.hidden = true;
  const helpAuto = document.getElementById('helpauto');
  if (helpAuto) helpAuto.checked = false;

  // Hide the "Games" eject button in embed mode; parent page handles switching discs.
  const eject = document.getElementById('eject');
  if (eject) eject.hidden = true;

  const fsbtn = document.getElementById('fsbtn');
  const exitBtn = document.getElementById('game-only-exit');
  const fsActions = document.getElementById('fullscreen-actions');

  let parentFullscreen = false;

  let hudFadeTimer = null;
  const wakeFullscreenHud = () => {
    if (!fsActions) return;
    fsActions.classList.remove('hud-dim');
    clearTimeout(hudFadeTimer);
    if (parentFullscreen) {
      hudFadeTimer = setTimeout(() => {
        if (parentFullscreen && !fsActions.matches(':focus-within')) fsActions.classList.add('hud-dim');
      }, 3500);
    }
  };
  if (fsActions) {
    fsActions.addEventListener('pointerdown', wakeFullscreenHud, { passive: true });
    addEventListener('mousemove', () => { if (parentFullscreen) wakeFullscreenHud(); }, { passive: true });
  }

  const setImmersiveUi = (active) => {
    parentFullscreen = Boolean(active);
    const hasTouch = navigator.maxTouchPoints > 0 || (typeof matchMedia === 'function' && matchMedia('(any-pointer:coarse)').matches);
    document.body.classList.toggle('immersive', parentFullscreen);
    if (hasTouch) document.body.classList.add('has-touch');
    if (fsActions) fsActions.hidden = !parentFullscreen;
    if (parentFullscreen) wakeFullscreenHud();
    else { clearTimeout(hudFadeTimer); fsActions?.classList.remove('hud-dim'); }
    const fsTouchBtn = document.getElementById('fullscreen-touch');
    if (fsTouchBtn && hasTouch) fsTouchBtn.hidden = false;
    if (fsbtn) fsbtn.setAttribute('aria-pressed', String(parentFullscreen));
    if (parentFullscreen) {
      document.getElementById('stage')?.focus({ preventScroll: true });
    }
  };

  // Intercept fullscreen button & Exit button to coordinate with parent container.
  if (fsbtn) {
    fsbtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      notifyParent({ type: 'gamecube:fullscreen', active: !parentFullscreen, requestNative: !parentFullscreen });
    }, true);
  }

  if (exitBtn) {
    exitBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      captureLiveGameThumbnail();
      notifyParent({ type: 'gamecube:fullscreen', active: false });
    }, true);
  }

  addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && parentFullscreen && !document.fullscreenElement) {
      e.preventDefault();
      notifyParent({ type: 'gamecube:fullscreen', active: false });
    }
  }, true);

  // Request persistent storage so the browser keeps in-game memory card saves and save states.
  navigator.storage?.persist?.().catch(() => {});

  // Subtle floating toast so the player sees instant confirmation whenever an in-game save hits browser storage.
  let gcToastEl = null;
  let gcToastTimer = null;
  let lastGcSaveToastAt = 0;
  function showEmbedSaveToast(message, isError = false) {
    if (!message) return;
    const now = Date.now();
    if (!isError && now - lastGcSaveToastAt < 3000) return;
    lastGcSaveToastAt = now;
    if (!gcToastEl) {
      gcToastEl = document.createElement('div');
      gcToastEl.id = 'gc-save-toast';
      gcToastEl.setAttribute('role', 'status');
      gcToastEl.setAttribute('aria-live', 'polite');
      gcToastEl.style.cssText = 'position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:9999;padding:8px 16px;border-radius:999px;background:rgba(14,18,30,0.92);border:1px solid rgba(255,255,255,0.22);color:#f4f7fc;font:700 13px/1.3 Inter,system-ui,-apple-system,sans-serif;pointer-events:none;opacity:0;transition:opacity 0.25s ease;box-shadow:0 8px 24px rgba(0,0,0,0.45);backdrop-filter:blur(10px);';
      document.body.appendChild(gcToastEl);
    }
    gcToastEl.style.borderColor = isError ? 'rgba(255,107,129,0.6)' : 'rgba(115,209,139,0.55)';
    gcToastEl.style.color = isError ? '#ffd6de' : '#d8fce2';
    gcToastEl.textContent = isError ? `⚠️ ${message}` : `💾 ${message}`;
    gcToastEl.style.opacity = '1';
    clearTimeout(gcToastTimer);
    gcToastTimer = setTimeout(() => { if (gcToastEl) gcToastEl.style.opacity = '0'; }, 3200);
  }

  // Relay save notifications and Dolphin errors/alerts to the parent page.
  window.gcwOnSaveNotice = (message, kind) => {
    showEmbedSaveToast(message, kind === 'error');
    notifyParent({ type: 'gamecube:save-status', message, kind });
  };
  window.gcwOnError = (message) => {
    notifyParent({ type: 'gamecube:error', message });
  };
  window.gcwSyncCpuMode = (cpuMode) => {
    notifyParent({ type: 'gamecube:cpu-synced', cpuMode });
  };

  // Add Save, Load, Slot, and Aspect-Ratio controls to the fullscreen corner bar.
  const mainSlot = document.getElementById('slot');
  let fsSlotSelect = null;
  if (fsActions && exitBtn) {
    fsSlotSelect = document.createElement('select');
    fsSlotSelect.id = 'fullscreen-slot';
    fsSlotSelect.title = 'Save state slot';
    fsSlotSelect.setAttribute('aria-label', 'Save state slot');
    for (const v of ['1', '2', '3']) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = `Slot ${v}`;
      fsSlotSelect.appendChild(opt);
    }
    if (mainSlot) fsSlotSelect.value = mainSlot.value || '1';
    fsSlotSelect.addEventListener('change', () => {
      if (mainSlot) {
        mainSlot.value = fsSlotSelect.value;
        mainSlot.dispatchEvent(new Event('change'));
      }
      notifyParent({ type: 'gamecube:slot-change', slot: fsSlotSelect.value });
      document.getElementById('stage')?.focus({ preventScroll: true });
    });

    const saveBtn = document.createElement('button');
    saveBtn.id = 'fullscreen-save';
    saveBtn.type = 'button';
    saveBtn.textContent = 'Save';
    saveBtn.title = 'Save game state to selected slot (F5)';
    saveBtn.addEventListener('click', () => {
      navigator.storage?.persist?.().catch(() => {});
      window.gcw?.saveState?.();
      document.getElementById('stage')?.focus({ preventScroll: true });
    });

    const loadBtn = document.createElement('button');
    loadBtn.id = 'fullscreen-load';
    loadBtn.type = 'button';
    loadBtn.textContent = 'Load';
    loadBtn.title = 'Load game state from selected slot (F7)';
    loadBtn.addEventListener('click', () => {
      window.gcw?.loadState?.();
      document.getElementById('stage')?.focus({ preventScroll: true });
    });

    const ratioBtn = document.createElement('button');
    ratioBtn.id = 'fullscreen-ratio';
    ratioBtn.type = 'button';
    ratioBtn.textContent = document.body.dataset.displayRatio || '4:3';
    ratioBtn.title = 'Cycle aspect ratio (4:3, 16:9, Fill)';
    ratioBtn.addEventListener('click', () => {
      const order = ['4:3', '16:9', 'fill'];
      const cur = document.body.dataset.displayRatio || '4:3';
      const next = order[(order.indexOf(cur) + 1) % order.length];
      document.body.dataset.displayRatio = next;
      ratioBtn.textContent = next === 'fill' ? 'Fill' : next;
      try { localStorage.setItem('gcw-display-ratio', next); } catch {}
      document.getElementById('stage')?.focus({ preventScroll: true });
    });

    fsActions.insertBefore(fsSlotSelect, exitBtn);
    fsActions.insertBefore(saveBtn, exitBtn);
    fsActions.insertBefore(loadBtn, exitBtn);
    fsActions.insertBefore(ratioBtn, exitBtn);
  }

  if (mainSlot) {
    mainSlot.addEventListener('change', () => {
      if (fsSlotSelect) fsSlotSelect.value = mainSlot.value;
      notifyParent({ type: 'gamecube:slot-change', slot: mainSlot.value });
    });
  }

  // Forward file drops inside the iframe cleanly too.
  addEventListener('drop', (e) => {
    const f = e.dataTransfer?.files?.[0];
    if (f) {
      unlockAudio(e);
      notifyParent({ type: 'gamecube:game-loaded', title: f.name.replace(/\.[^.]+$/, '') });
      notifyParent({ type: 'gamecube:fullscreen', active: true, requestNative: true });
    }
  }, true);

  const bootLoader = document.getElementById('boot-loader');
  const bootLoaderTitle = document.getElementById('boot-loader-title');
  const bootLoaderSub = document.getElementById('boot-loader-sub');
  let bootPollTimer = null;
  const hideBootLoader = () => {
    if (bootLoader) bootLoader.hidden = true;
    if (bootPollTimer) { clearInterval(bootPollTimer); bootPollTimer = null; }
  };
  const showBootLoader = (title, sub) => {
    if (!bootLoader || window.gcwSuppressBootLoader) return;
    if (bootLoaderTitle) bootLoaderTitle.textContent = title || 'Starting GameCube Console…';
    if (bootLoaderSub) bootLoaderSub.textContent = sub || 'Loading Dolphin WebAssembly & warming GPU shaders…';
    bootLoader.hidden = false;
    if (!bootPollTimer) {
      bootPollTimer = setInterval(() => {
        if (!bootLoader || bootLoader.hidden) { hideBootLoader(); return; }
        const anyFrames = window.gcw?.instances?.some((i) => i.shown?.() > 0);
        if (anyFrames) hideBootLoader();
        else {
          const infoText = (document.getElementById('info')?.textContent || '').trim();
          if (infoText && bootLoaderSub) bootLoaderSub.textContent = infoText;
        }
      }, 150);
    }
  };

  window.addEventListener('message', async (event) => {
    if (event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'gamecube:mount-file' && data.file) {
      unlockAudio();
      keepScreenAwake();
      const name = data.name || data.file.name || 'game.iso';
      const cleanTitle = name.replace(/(\.nkit)?\.[^.]+$/i, '');
      activeThumbTitle = cleanTitle;
      showBootLoader(`Booting ${cleanTitle}…`, 'Loading disc & compiling shaders (first boot takes a few seconds)…');
      window.gcw?.load?.(data.file, name);
      scheduleThumbCaptures();
      setImmersiveUi(data.autoFullscreen !== false);
      notifyParent({ type: 'gamecube:game-loaded', title: cleanTitle });
      window.focus();
      document.getElementById('stage')?.focus({ preventScroll: true });
    } else if (data.type === 'gamecube:mount-url' && data.url) {
      unlockAudio();
      keepScreenAwake();
      activeThumbTitle = data.title || 'GameCube Game';
      showBootLoader(`Booting ${data.title || 'GameCube Game'}…`, 'Loading Dolphin engine & compiling GPU shaders…');
      window.gcw?.loadUrl?.(data.url);
      scheduleThumbCaptures();
      setImmersiveUi(data.autoFullscreen !== false);
      notifyParent({ type: 'gamecube:game-loaded', title: data.title || 'GameCube Game' });
      window.focus();
      document.getElementById('stage')?.focus({ preventScroll: true });
    } else if (data.type === 'gamecube:fullscreen-sync') {
      setImmersiveUi(Boolean(data.active));
    } else if (data.type === 'gamecube:set-slot' && data.slot) {
      const slotVal = String(data.slot);
      if (mainSlot && ['1', '2', '3'].includes(slotVal)) {
        mainSlot.value = slotVal;
        mainSlot.dispatchEvent(new Event('change'));
      }
      if (fsSlotSelect && ['1', '2', '3'].includes(slotVal)) {
        fsSlotSelect.value = slotVal;
      }
    } else if (data.type === 'gamecube:save-state') {
      if (data.slot && mainSlot && ['1', '2', '3'].includes(String(data.slot))) {
        mainSlot.value = String(data.slot);
        if (fsSlotSelect) fsSlotSelect.value = mainSlot.value;
      }
      navigator.storage?.persist?.().catch(() => {});
      captureLiveGameThumbnail();
      await window.gcw?.saveState?.();
      document.getElementById('stage')?.focus({ preventScroll: true });
    } else if (data.type === 'gamecube:load-state') {
      if (data.slot && mainSlot && ['1', '2', '3'].includes(String(data.slot))) {
        mainSlot.value = String(data.slot);
        if (fsSlotSelect) fsSlotSelect.value = mainSlot.value;
      }
      await window.gcw?.loadState?.();
      document.getElementById('stage')?.focus({ preventScroll: true });
    } else if (data.type === 'gamecube:flush-saves') {
      let errors = [];
      try {
        errors = (await window.gcw?.flushSaves?.()) || [];
      } catch (err) {
        errors = [err?.message || String(err)];
      }
      notifyParent({ type: 'gamecube:flushed', reqId: data.reqId, errors });
    }
  });

  // Notify parent immediately once the player document and window.gcw are ready.
  const announceReady = () => {
    if (window.gcw?.load) {
      notifyParent({ type: 'gamecube:ready' });
      notifyParent({ type: 'gamecube:warmed' });
    } else {
      setTimeout(announceReady, 30);
    }
  };
  announceReady();

  // Capture a live non-black game frame thumbnail from the running canvas and send it to parent
  // so the Apple TV Games Folder and Played Game Blocks display the real game image!
  let thumbCaptureCount = 0;
  let thumbTimers = [];
  let activeThumbTitle = '';
  function clearThumbTimers() {
    thumbTimers.forEach((t) => clearTimeout(t));
    thumbTimers = [];
  }
  function captureLiveGameThumbnail() {
    try {
      const stage = document.getElementById('stage');
      const src = stage?.querySelector('canvas') || document.querySelector('canvas');
      if (!src || !src.width || !src.height) return false;
      const w = 384;
      const h = 240;
      const tmp = document.createElement('canvas');
      tmp.width = w;
      tmp.height = h;
      const ctx = tmp.getContext('2d', { willReadFrequently: true });
      if (!ctx) return false;
      ctx.drawImage(src, 0, 0, w, h);
      const data = ctx.getImageData(0, 0, w, h).data;
      let lit = 0;
      const step = 16 * 4;
      for (let i = 0; i < data.length; i += step) {
        if (data[i] + data[i + 1] + data[i + 2] > 36) lit++;
      }
      // Skip all-black loading frames
      if (lit < 25) return false;
      const dataUrl = tmp.toDataURL('image/jpeg', 0.82);
      if (dataUrl && dataUrl.length > 1200) {
        notifyParent({ type: 'gamecube:thumbnail', dataUrl, title: activeThumbTitle });
        thumbCaptureCount++;
        return true;
      }
    } catch {}
    return false;
  }
  function scheduleThumbCaptures() {
    clearThumbTimers();
    thumbCaptureCount = 0;
    for (const ms of [4500, 10000, 20000, 35000]) {
      thumbTimers.push(setTimeout(() => {
        if (thumbCaptureCount < 2) captureLiveGameThumbnail();
      }, ms));
    }
  }

  // Periodically relay status to parent (boot loader timer stops automatically once first frame renders).
  let lastStatusKey = '';
  setInterval(() => {
    const renderer = document.getElementById('renderer')?.value || '';
    const gpuInst = window.gcw?.instances?.find((i) => i.gpu);
    const gpuBackend = gpuInst?.activeGpuBackend || (renderer === 'software' ? 'software' : 'webgpu');
    const statsText = (document.getElementById('stats')?.textContent || '').trim();
    const gpuText = (document.getElementById('gpuinfo')?.textContent || '').trim();
    const noticeEl = document.getElementById('notice');
    const noticeText = noticeEl && !noticeEl.classList.contains('gone') ? noticeEl.textContent.trim() : '';
    const key = `${renderer}|${gpuBackend}|${statsText}|${gpuText}|${noticeText}`;
    if (key !== lastStatusKey) {
      lastStatusKey = key;
      notifyParent({
        type: 'gamecube:status',
        renderer,
        gpuBackend,
        stats: statsText,
        gpuInfo: gpuText,
        notice: noticeText
      });
    }
  }, 1000);
}
