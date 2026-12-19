// SPDX-License-Identifier: GPL-2.0-or-later
// Mobile Safari can reserve a shared heap's full maximum even before it grows.
// Keep iPad/touch devices at the 320 MiB floor (saves 64 MiB vs 384 MiB) so iPadOS
// Jetsam does not kill the tab while loading a game.
export function emulatorMemoryBudget({ coarse, userAgent, platform, maxTouchPoints, override }) {
  const iPad = /\biPad\b/.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1);
  return {
    initialMiB: override ?? (iPad || coarse ? 320 : 640),
    fixed: iPad || coarse,
  };
}
