// SPDX-License-Identifier: GPL-2.0-or-later
// gc-webgpu audio: AudioWorklet that plays 16-bit stereo frames from the emulator's ring buffer
// in shared WebAssembly memory (layout: audio/WebAudioStream.cpp).
class GcAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ring = null;
    this.lastL = 0;
    this.lastR = 0;
    this.port.onmessage = (e) => {
      if (!e.data) { this.ring = this.u32 = this.data = null; this.lastL = 0; this.lastR = 0; return; }
      const { buffer, ring } = e.data;
      const u32 = new Uint32Array(buffer, ring, 8);
      this.data = new Int16Array(buffer, u32[0], u32[1] * 2);
      this.frames = u32[1];
      this.u32 = u32;
      this.ring = ring;
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0], L = out[0], R = out[1] || out[0];
    if (!this.ring) return true;
    const w = Atomics.load(this.u32, 3);
    let r = Atomics.load(this.u32, 4);
    let avail = (w - r) >>> 0;
    // Keep console audio tightly synced with video: trim excessive latency drift (>120ms) down to ~42ms.
    if (avail > 5760 && this.frames >= 4096) {
      r = (w - 2048) >>> 0;
      avail = 2048;
    }
    const n = Math.min(avail, L.length), mask = this.frames - 1;
    let l = this.lastL, rr = this.lastR;
    for (let i = 0; i < n; i++, r++) {
      const p = (r & mask) * 2;
      l = this.data[p] / 32768;
      rr = this.data[p + 1] / 32768;
      L[i] = l;
      R[i] = rr;
    }
    // Smooth exponential decay on underrun so brief load dips never pop or crackle on iPad/iPhone speakers.
    for (let i = n; i < L.length; i++) {
      l *= 0.9;
      rr *= 0.9;
      L[i] = l;
      R[i] = rr;
    }
    this.lastL = l;
    this.lastR = rr;
    Atomics.store(this.u32, 4, r >>> 0);
    return true;
  }
}
registerProcessor('gc-audio', GcAudio);
