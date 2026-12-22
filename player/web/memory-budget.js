// SPDX-License-Identifier: GPL-2.0-or-later
// Mobile Safari reserves a shared WebAssembly.Memory's full maximum up front.
// dolphin.wasm itself requires 320 MiB INITIAL_MEMORY, so locking iPads to 320 MiB
// leaves zero headroom for 3D commercial games (e.g. LEGO Star Wars after its intro logos).
// Give iPads 384 MiB fixed by default (+64 MiB headroom above INITIAL_MEMORY) while keeping
// smaller iPhones at 352 MiB, and allow ?mem=N overrides (e.g. 448 MiB on iPad Air/Pro).
export function emulatorMemoryBudget({ coarse, userAgent, platform, maxTouchPoints, override }) {
  const iPad = /\biPad\b/.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1);
  const iPhone = /\biPhone|iPod\b/.test(userAgent);
  const defaultMiB = iPad ? 384 : iPhone ? 352 : coarse ? 384 : 640;
  return {
    initialMiB: override ?? defaultMiB,
    fixed: iPad || iPhone || coarse,
  };
}
