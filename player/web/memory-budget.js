// SPDX-License-Identifier: GPL-2.0-or-later
// Mobile browsers have different WebAssembly.Memory limits:
// - iOS/iPadOS Safari eagerly reserves `maximum` up front, so keep fixed caps (iPad 384 MiB, iPhone 352 MiB).
// - Android Chrome (especially 32-bit/budget devices) can fail if `maximum` asks for 1024 MiB, yet heavy
//   3D commercial games (like LEGO Star Wars after intro logos) OOM if hard-capped at 320 MiB.
//   Give Android a safe initial/max pair (448->640 MiB on 6+ GB devices; 384->480 MiB on <=4 GB devices).
export function emulatorMemoryBudget({ coarse, userAgent, platform, maxTouchPoints, deviceMemory, override }) {
  const iPad = /\biPad\b/.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1);
  const iPhone = /\biPhone|iPod\b/.test(userAgent);
  const android = /Android/i.test(userAgent);
  if (iPad || iPhone) {
    const initialMiB = override ?? (iPad ? 384 : 352);
    return { initialMiB, maxMiB: initialMiB, fixed: true };
  }
  if (android) {
    const lowRam = deviceMemory ? deviceMemory <= 4 : false;
    const initialMiB = override ?? (lowRam ? 384 : 448);
    const maxMiB = override ? Math.max(override, lowRam ? 480 : 640) : (lowRam ? 480 : 640);
    return { initialMiB, maxMiB, fixed: false };
  }
  const initialMiB = override ?? (coarse ? 384 : 640);
  return { initialMiB, maxMiB: coarse ? Math.max(initialMiB, 512) : 1024, fixed: false };
}
