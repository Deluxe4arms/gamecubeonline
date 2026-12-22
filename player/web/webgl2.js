// SPDX-License-Identifier: GPL-2.0-or-later
// gc-webgpu WebGL2 fallback renderer: replays the exact same command ring written by
// src/WebGPUBackend.cpp using hardware-accelerated WebGL2 (GLSL ES 3.00) when WebGPU
// is unavailable or offers no graphics adapter (e.g. stock Linux Chrome).
import * as S from './shared.js';
import {
  gxVertexShaderGL2,
  gxFragmentShaderGL2,
  CLEAR_VS_GL2,
  CLEAR_FS_GL2,
  COPY_VS_GL2,
  copyFragmentShaderGL2,
  BLIT_VS_GL2,
  BLIT_FS_GL2,
} from './webgl2-shaders.js';

const OP = {
  INIT: 1, TEX_CREATE: 2, TEX_LOAD: 3, TEX_DESTROY: 4, TEX_COPY: 5,
  VS_CONST: 6, PS_CONST: 7, DRAW: 8, VIEWPORT: 9, SCISSOR: 10,
  CLEAR: 11, EFB_COPY: 12, PRESENT: 13, WRAP: 0xFFFFFFFF,
};

const VS_SIZE = 4112, VS_BIND = 4144;
const PS_SIZE = 1536;

// Same logic-op approximation table as gpu.js / Dolphin BlendingState
const LOGIC_APPROX = [
  [0, 0, 1, 0], [1, 0, 2, 0], [1, 1, 1, 3], [0, 0, 1, 0],
  [1, 1, 2, 1], [1, 0, 0, 1], [1, 0, 3, 3], [1, 0, 3, 1],
  [1, 0, 3, 3], [1, 0, 3, 0], [1, 0, 3, 0], [1, 0, 1, 7],
  [0, 0, 1, 0], [1, 0, 3, 1], [1, 0, 3, 3], [0, 0, 1, 0],
];

export function initWebGL2(canvas) {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
    powerPreference: 'high-performance',
  });
  if (!gl) throw new Error('WebGL2 context could not be created.');
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const vendor = ext ? String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) || '') : String(gl.getParameter(gl.VENDOR) || '');
  const renderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '') : String(gl.getParameter(gl.RENDERER) || '');
  const isSoftware = /swiftshader|llvmpipe|softpipe|microsoft basic render/i.test(renderer);
  return {
    gl,
    dualSrc: false,
    backendName: 'webgl2',
    info: {
      vendor,
      architecture: 'WebGL2',
      device: renderer,
      description: 'WebGL2 Hardware Fallback',
      isFallbackAdapter: isSoftware,
    },
  };
}

export class WebGL2Renderer {
  constructor(glCtx, canvas, heap, shared, log) {
    this.gl = glCtx.gl;
    this.canvas = canvas;
    this.log = log || (() => {});
    this.u32 = new Uint32Array(heap);
    this.i32 = new Int32Array(heap);
    this.f32 = new Float32Array(heap);
    this.u8 = new Uint8Array(heap);
    this.shared = shared;
    this.stats = { draws: 0, frames: 0, pipelines: 0, textures: 0, errors: 0, drawsLast: 0 };

    const gl = this.gl;
    this.SRC_FACTOR = [gl.ZERO, gl.ONE, gl.DST_COLOR, gl.ONE_MINUS_DST_COLOR, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.DST_ALPHA, gl.ONE_MINUS_DST_ALPHA];
    this.DST_FACTOR = [gl.ZERO, gl.ONE, gl.SRC_COLOR, gl.ONE_MINUS_SRC_COLOR, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.DST_ALPHA, gl.ONE_MINUS_DST_ALPHA];
    this.DEPTH_FUNC = [gl.NEVER, gl.GREATER, gl.EQUAL, gl.GEQUAL, gl.LESS, gl.NOTEQUAL, gl.LEQUAL, gl.ALWAYS];
    this.TOPOLOGY = [gl.POINTS, gl.LINES, gl.TRIANGLES, gl.TRIANGLE_STRIP];

    this.textures = new Map();
    this.samplers = new Map();
    this.gxPrograms = new Map();
    this.vsData = new Uint8Array(VS_BIND);
    this.vsF32 = new Float32Array(this.vsData.buffer);
    this.psData = new Uint8Array(PS_SIZE);
    this.vsDirty = this.psDirty = true;
    this.viewport = [0, 0, 640, 528, 0, 1];
    this.scissor = [0, 0, 640, 528];
    this.efbW = 0; this.efbH = 0; this.scale = 1;
    this.efbFbo = null; this.efbColor = null; this.efbDepth = null; this.efbFresh = true;
    this.copyFbo = gl.createFramebuffer();

    // Ring-buffered UBOs, VBO, and IBO (3-frame round-robin on iOS/iPad/mobile to prevent
    // WebKit Metal ANGLE from churning dozens of transient MTLBuffers per frame!)
    const isLowRamTouch = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ||
      (typeof matchMedia === 'function' && matchMedia('(pointer:coarse)').matches);
    this.isLowRamTouch = isLowRamTouch;
    const uboAlign = gl.getParameter(gl.UNIFORM_BUFFER_OFFSET_ALIGNMENT) || 256;
    const uboSlots = isLowRamTouch ? 128 : 512;
    this.vsStride = Math.ceil(VS_BIND / uboAlign) * uboAlign;
    this.psStride = Math.ceil(PS_SIZE / uboAlign) * uboAlign;
    this.vsUboCap = this.vsStride * uboSlots;
    this.psUboCap = this.psStride * uboSlots;
    this.vsUboOff = 0;
    this.psUboOff = 0;
    this.ringIdx = 0;
    const ringCount = isLowRamTouch ? 3 : 1;
    this.vsUbos = [];
    this.psUbos = [];
    this.vbos = [];
    this.ibos = [];
    this.vboCap = isLowRamTouch ? 1024 * 1024 : 4 * 1024 * 1024;
    this.iboCap = isLowRamTouch ? 256 * 1024 : 1024 * 1024;
    for (let r = 0; r < ringCount; r++) {
      const vu = gl.createBuffer();
      gl.bindBuffer(gl.UNIFORM_BUFFER, vu);
      gl.bufferData(gl.UNIFORM_BUFFER, this.vsUboCap, gl.STREAM_DRAW);
      this.vsUbos.push(vu);

      const pu = gl.createBuffer();
      gl.bindBuffer(gl.UNIFORM_BUFFER, pu);
      gl.bufferData(gl.UNIFORM_BUFFER, this.psUboCap, gl.STREAM_DRAW);
      this.psUbos.push(pu);

      const vb = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, vb);
      gl.bufferData(gl.ARRAY_BUFFER, this.vboCap, gl.STREAM_DRAW);
      this.vbos.push(vb);

      const ib = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.iboCap, gl.STREAM_DRAW);
      this.ibos.push(ib);
    }
    this.vsUbo = this.vsUbos[0];
    this.psUbo = this.psUbos[0];
    this.vbo = this.vbos[0];
    this.ibo = this.ibos[0];
    gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, this.vsUbo, 0, VS_BIND);
    gl.bindBufferRange(gl.UNIFORM_BUFFER, 1, this.psUbo, 0, PS_SIZE);

    // Persistent dynamic ring vertex/index buffers + VAOs
    this.gxVao = gl.createVertexArray();
    this.emptyVao = gl.createVertexArray();
    this.vboOff = 0;
    this.iboOff = 0;

    // Initialize default vertex attribute values once on gxVao
    gl.bindVertexArray(this.gxVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    for (let i = 0; i < 15; i++) {
      if (i === 1) gl.vertexAttribI4ui(1, 0, 0, 0, 0);
      else gl.vertexAttrib4f(i, 0, 0, 0, 0);
    }
    this.enabledAttrs = 0;
    this.boundProg = null;
    this.boundTex = new Array(8).fill(null);
    this.boundSam = new Array(8).fill(null);
    this.lastLevelsKey = '';
    this.onEfb = false;
    this.lastSc0 = -1; this.lastSc1 = -1; this.lastSc2 = -1; this.lastSc3 = -1;
    this.lastCullKey = -1; this.lastDs = -1; this.lastBs = -1;
    this.lastVao = this.gxVao; this.boundVbo = this.vbo; this.gxVaoIbo = this.ibo;
    this.lastTexMask = -1; this._spinCount = 0; this._draining = false; this._waitPending = false;
    this.contextLost = false;
    this._onContextLost = (e) => { e.preventDefault(); this.contextLost = true; this.stats.errors++; this.log('WebGL2 context lost (GPU reset)'); this.onDeviceLost?.('WebGL2 GPU context reset'); };
    this.canvas.addEventListener('webglcontextlost', this._onContextLost, false);

    // 1x1 white fallback texture + linear/nearest samplers
    this.dummyTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.dummyTex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    this.linearSampler = gl.createSampler();
    gl.samplerParameteri(this.linearSampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.samplerParameteri(this.linearSampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(this.linearSampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(this.linearSampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.nearestSampler = gl.createSampler();
    gl.samplerParameteri(this.nearestSampler, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.samplerParameteri(this.nearestSampler, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.samplerParameteri(this.nearestSampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(this.nearestSampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    this.clearProg = null;
    this.copyProgs = new Map();
    this.blitProg = null;
    this.texLevelsArr = new Int32Array(8);
    this.copyBuf = new Uint8Array(256 * 1024);
    this.onPresent = null;
    this.running = true;

    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    this.armWait();
  }

  copyIntoBuf(ptr, copyBytes, outBytes = copyBytes) {
    const total = Math.max(copyBytes, outBytes);
    if (total > this.copyBuf.byteLength) {
      let next = this.copyBuf.byteLength || 65536;
      while (next < total) next *= 2;
      this.copyBuf = new Uint8Array(next);
    }
    const safeEnd = Math.min(this.u8.byteLength, ptr + copyBytes);
    const actual = Math.max(0, safeEnd - ptr);
    if (actual > 0) this.copyBuf.set(this.u8.subarray(ptr, ptr + actual), 0);
    if (total > actual) this.copyBuf.fill(0, actual, total);
    return total;
  }

  copySlice(ptr, copyBytes, outBytes = copyBytes) {
    const total = this.copyIntoBuf(ptr, copyBytes, outBytes);
    return new Uint8Array(this.copyBuf.buffer, 0, total);
  }

  compile(type, src, label) {
    const gl = this.gl;
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const msg = gl.getShaderInfoLog(sh) || 'unknown compile error';
      gl.deleteShader(sh);
      this.stats.errors++;
      this.log(`WebGL2 ${label} shader error: ${msg.slice(0, 600)}`);
      throw new Error(`WebGL2 ${label} shader compile failed: ${msg}`);
    }
    return sh;
  }

  link(vsSrc, fsSrc, label) {
    const gl = this.gl;
    const vs = this.compile(gl.VERTEX_SHADER, vsSrc, label + ' VS');
    const fs = this.compile(gl.FRAGMENT_SHADER, fsSrc, label + ' FS');
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const msg = gl.getProgramInfoLog(prog) || 'unknown link error';
      gl.deleteProgram(prog);
      this.stats.errors++;
      this.log(`WebGL2 ${label} link error: ${msg.slice(0, 600)}`);
      throw new Error(`WebGL2 ${label} link failed: ${msg}`);
    }
    return prog;
  }

  gxProgram(pixelDepth) {
    const key = pixelDepth ? 1 : 0;
    let p = this.gxPrograms.get(key);
    if (!p) {
      const gl = this.gl;
      const prog = this.link(gxVertexShaderGL2(), gxFragmentShaderGL2(pixelDepth), pixelDepth ? 'GX-depth' : 'GX');
      const vsIdx = gl.getUniformBlockIndex(prog, 'VSBlock');
      const psIdx = gl.getUniformBlockIndex(prog, 'PSBlock');
      if (vsIdx !== gl.INVALID_INDEX) gl.uniformBlockBinding(prog, vsIdx, 0);
      if (psIdx !== gl.INVALID_INDEX) gl.uniformBlockBinding(prog, psIdx, 1);
      gl.useProgram(prog);
      this.boundProg = prog;
      for (let i = 0; i < 8; i++) {
        const loc = gl.getUniformLocation(prog, 'u_tex' + i);
        if (loc) gl.uniform1i(loc, i);
      }
      p = { prog, uTexLevels: gl.getUniformLocation(prog, 'u_texLevels') };
      this.gxPrograms.set(key, p);
      this.stats.pipelines++;
    }
    return p;
  }

  destroy() {
    this.running = false;
    const gl = this.gl;
    try {
      if (this.efbFbo) gl.deleteFramebuffer(this.efbFbo);
      if (this.efbColor) gl.deleteTexture(this.efbColor);
      if (this.efbDepth) gl.deleteTexture(this.efbDepth);
      if (this.copyFbo) gl.deleteFramebuffer(this.copyFbo);
      if (this.dummyTex) gl.deleteTexture(this.dummyTex);
      if (this.linearSampler) gl.deleteSampler(this.linearSampler);
      if (this.nearestSampler) gl.deleteSampler(this.nearestSampler);
      for (const s of this.samplers.values()) gl.deleteSampler(s);
      for (const t of this.textures.values()) if (t.gl) gl.deleteTexture(t.gl);
      if (this._onContextLost) this.canvas.removeEventListener('webglcontextlost', this._onContextLost, false);
      for (const b of this.vsUbos || []) gl.deleteBuffer(b);
      for (const b of this.psUbos || []) gl.deleteBuffer(b);
      for (const b of this.vbos || []) gl.deleteBuffer(b);
      for (const b of this.ibos || []) gl.deleteBuffer(b);
      if (this.gxVao) gl.deleteVertexArray(this.gxVao);
      if (this.emptyVao) gl.deleteVertexArray(this.emptyVao);
    } catch (_) {}
    this.textures.clear();
    this.samplers.clear();
  }

  armWait() {
    if (!this.running || this._waitPending || !Atomics.waitAsync) return;
    const wIdx = (this.shared + S.CMD_W) >> 2;
    const rIdx = (this.shared + S.CMD_R) >> 2;
    const onWake = () => {
      this._waitPending = false;
      if (!this.running) return;
      const more = this.drain(14);
      if (more) {
        this._spinCount = 0;
        this._waitPending = true;
        setTimeout(() => { this._waitPending = false; this.armWait(); }, 0);
      } else {
        this.armWait();
      }
    };
    const curW = Atomics.load(this.i32, wIdx);
    if ((curW >>> 0) !== Atomics.load(this.u32, rIdx)) {
      this._spinCount = 0;
      this._waitPending = true;
      setTimeout(onWake, 0);
      return;
    }
    const res = Atomics.waitAsync(this.i32, wIdx, curW, 250);
    if (res.async) {
      this._spinCount = 0;
      this._waitPending = true;
      res.value.then(onWake);
    } else if (this._spinCount < 3) {
      this._spinCount++;
      onWake();
    } else {
      this._spinCount = 0;
      this._waitPending = true;
      setTimeout(onWake, 0);
    }
  }
  frame() { this.drain(14); }
  drain(budgetMs) {
    if (this._draining || this.contextLost) return false;
    const u32 = this.u32, sh = this.shared >> 2;
    const base = u32[sh + (S.CMD_PTR >> 2)] >> 2;
    if (!base) return false;
    this._draining = true;
    let more = false;
    try {
      const t0 = performance.now();
      let r = Atomics.load(u32, sh + (S.CMD_R >> 2)), n = 0;
      for (;;) {
        const w = Atomics.load(u32, sh + (S.CMD_W >> 2));
        if (r === w) break;
        const op = u32[base + r];
        if (op === OP.WRAP) { r = 0; Atomics.store(u32, sh + (S.CMD_R >> 2), r); continue; }
        const len = u32[base + r + 1];
        try { this.exec(op, base + r + 2); } catch (e) { this.stats.errors++; if (this.stats.errors <= 12) this.log('WebGL2 error in op ' + op + ': ' + (e.stack || e)); }
        r += len;
        Atomics.store(u32, sh + (S.CMD_R >> 2), r);
        if (op === OP.PRESENT) {
          more = (r !== Atomics.load(u32, sh + (S.CMD_W >> 2)));
          break;
        }
        if ((++n & 31) === 0) {
          Atomics.notify(this.i32, sh + (S.CMD_R >> 2));
          if (performance.now() - t0 > budgetMs) {
            more = (r !== Atomics.load(u32, sh + (S.CMD_W >> 2)));
            break;
          }
        }
      }
      Atomics.notify(this.i32, sh + (S.CMD_R >> 2));
    } finally {
      this._draining = false;
    }
    return more;
  }

  ensureEfb() {
    if (this.efbColor) return;
    const gl = this.gl;
    this.efbW = this.efbW || 640;
    this.efbH = this.efbH || 528;
    this.efbColor = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.efbColor);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, this.efbW, this.efbH);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    this.efbDepth = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.efbDepth);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT32F, this.efbW, this.efbH);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.NONE);
    this.boundTex[0] = this.efbDepth;

    this.efbFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.efbFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.efbColor, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.efbDepth, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.onEfb = false;
    this.efbFresh = true;
  }

  bindEfb() {
    this.ensureEfb();
    const gl = this.gl;
    if (!this.onEfb) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.efbFbo);
      gl.viewport(0, 0, this.efbW, this.efbH);
      this.onEfb = true;
    }
    if (this.efbFresh) {
      this.efbFresh = false;
      gl.disable(gl.SCISSOR_TEST);
      gl.colorMask(true, true, true, true);
      gl.depthMask(true);
      gl.clearColor(0, 0, 0, 0);
      gl.clearDepth(0.0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      this.lastSc0 = -1; this.lastCullKey = -1; this.lastDs = -1; this.lastBs = -1;
    }
  }

  tex(id) {
    const t = this.textures.get(id);
    if (!t) return null;
    if (!t.gl) {
      if (t.format !== 0) return null;
      const gl = this.gl;
      t.gl = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, t.gl);
      this.boundTex[0] = t.gl;
      gl.texStorage2D(gl.TEXTURE_2D, t.levels, gl.RGBA8, t.w, t.h);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, t.levels - 1);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      t.gen = ++this.stats.textures;
    }
    return t;
  }

  sampler(tm0, tm1) {
    const key = (tm0 & 0x7f) + ':' + (tm1 & 0xffff);
    let s = this.samplers.get(key);
    if (!s) {
      const gl = this.gl;
      const wrap = [gl.CLAMP_TO_EDGE, gl.REPEAT, gl.MIRRORED_REPEAT, gl.CLAMP_TO_EDGE];
      const minLin = (tm0 & 1) !== 0;
      const magLin = (tm0 & 2) !== 0;
      const mipLin = (tm0 & 4) !== 0;
      const minFilter = minLin
        ? (mipLin ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR_MIPMAP_NEAREST)
        : (mipLin ? gl.NEAREST_MIPMAP_LINEAR : gl.NEAREST_MIPMAP_NEAREST);
      s = gl.createSampler();
      gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, minFilter);
      gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, magLin ? gl.LINEAR : gl.NEAREST);
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, wrap[(tm0 >> 3) & 3]);
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, wrap[(tm0 >> 5) & 3]);
      const minLod = (tm1 & 0xff) / 16;
      const maxLod = Math.max(minLod, ((tm1 >> 8) & 0xff) / 16);
      gl.samplerParameterf(s, gl.TEXTURE_MIN_LOD, minLod);
      gl.samplerParameterf(s, gl.TEXTURE_MAX_LOD, maxLod);
      this.samplers.set(key, s);
    }
    return s;
  }

  clippedScissor(l, t, r, b) {
    l = Math.max(0, Math.min(this.efbW, l)); r = Math.max(0, Math.min(this.efbW, r));
    t = Math.max(0, Math.min(this.efbH, t)); b = Math.max(0, Math.min(this.efbH, b));
    return r > l && b > t ? [l, t, r - l, b - t] : null;
  }

  exec(op, p) {
    if (this.contextLost) return;
    const gl = this.gl, u32 = this.u32, i32 = this.i32, f32 = this.f32;
    switch (op) {
      case OP.INIT: {
        this.efbW = u32[p]; this.efbH = u32[p + 1]; this.scale = u32[p + 2] || 1;
        if (this.efbFbo) { gl.deleteFramebuffer(this.efbFbo); this.efbFbo = null; }
        if (this.efbColor) { gl.deleteTexture(this.efbColor); this.efbColor = null; }
        if (this.efbDepth) { gl.deleteTexture(this.efbDepth); this.efbDepth = null; }
        this.ensureEfb();
        // Pre-compile primary GX, Clear, and Blit shaders during OP.INIT so the first frame doesn't stall
        try {
          this.gxProgram(false);
          if (!this.clearProg) {
            const prog = this.link(CLEAR_VS_GL2, CLEAR_FS_GL2, 'Clear');
            this.clearProg = { prog, uColor: gl.getUniformLocation(prog, 'u_color'), uDepth: gl.getUniformLocation(prog, 'u_depth') };
          }
          if (!this.blitProg) {
            const prog = this.link(BLIT_VS_GL2, BLIT_FS_GL2, 'Blit');
            gl.useProgram(prog);
            this.boundProg = prog;
            gl.uniform1i(gl.getUniformLocation(prog, 'u_tex'), 0);
            this.blitProg = { prog, uRect: gl.getUniformLocation(prog, 'u_rect'), uFlipY: gl.getUniformLocation(prog, 'u_flipY') };
          }
          setTimeout(() => { if (this.running && !this.contextLost) try { this.gxProgram(true); } catch {} }, 1500);
        } catch (_) {}
        this.log(`WebGL2 hardware renderer started: internal picture ${this.efbW}x${this.efbH} (${this.scale}x)`);
        break;
      }
      case OP.TEX_CREATE:
        this.textures.set(u32[p], { w: u32[p + 1], h: u32[p + 2], levels: u32[p + 3], format: u32[p + 4], flags: u32[p + 5], gl: null });
        break;
      case OP.TEX_DESTROY: {
        const t = this.textures.get(u32[p]);
        if (t) {
          if (t.gl) {
            for (let i = 0; i < 8; i++) if (this.boundTex[i] === t.gl) this.boundTex[i] = null;
            gl.deleteTexture(t.gl);
          }
          this.textures.delete(u32[p]);
        }
        break;
      }
      case OP.TEX_LOAD: {
        const t = this.tex(u32[p]); if (!t) break;
        const level = u32[p + 1], w = u32[p + 2], rows = u32[p + 3], rowLen = u32[p + 4], y = u32[p + 5], size = u32[p + 6];
        if (!w || !rows || level >= t.levels || w > Math.max(1, t.w >> level) || y + rows > Math.max(1, t.h >> level)) break;
        const stridePx = rowLen || w;
        const need = ((rows - 1) * stridePx + w) * 4;
        const slice = this.copySlice((p + 7) * 4, size, need);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, t.gl);
        this.boundTex[0] = t.gl;
        this.lastTexMask = -1;
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, rowLen === w ? 0 : rowLen);
        gl.texSubImage2D(gl.TEXTURE_2D, level, 0, y, w, rows, gl.RGBA, gl.UNSIGNED_BYTE, slice);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        break;
      }
      case OP.TEX_COPY: {
        const dst = this.tex(u32[p]), src = this.tex(u32[p + 1]); if (!dst || !src || dst === src) break;
        const sx = i32[p + 2], sy = i32[p + 3], sw = i32[p + 4], sh = i32[p + 5], sl = u32[p + 6];
        const dx = i32[p + 7], dy = i32[p + 8], dw = i32[p + 9], dh = i32[p + 10], dl = u32[p + 11];
        const swMip = Math.max(1, src.w >> sl), shMip = Math.max(1, src.h >> sl);
        if (sl > 0) {
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, src.gl);
          this.boundTex[0] = src.gl;
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, sl);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, sl);
        }
        this.blitToTexture(src.gl, [sx / swMip, sy / shMip, (sx + sw) / swMip, (sy + sh) / shMip], dst.gl, dl, [dx, dy, dw, dh], sw !== dw || sh !== dh, false);
        if (sl > 0) {
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, src.gl);
          this.boundTex[0] = src.gl;
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, src.levels - 1);
        }
        break;
      }
      case OP.VS_CONST: this.vsData.set(this.u8.subarray((p + 1) * 4, (p + 1) * 4 + Math.min(u32[p], VS_SIZE))); this.vsDirty = true; break;
      case OP.PS_CONST: this.psData.set(this.u8.subarray((p + 1) * 4, (p + 1) * 4 + Math.min(u32[p], PS_SIZE))); this.psDirty = true; break;
      case OP.VIEWPORT: for (let i = 0; i < 6; i++) this.viewport[i] = f32[p + i]; this.vsDirty = true; break;
      case OP.SCISSOR: for (let i = 0; i < 4; i++) this.scissor[i] = i32[p + i]; break;
      case OP.DRAW: this.draw(p); break;
      case OP.CLEAR: this.clear(p); break;
      case OP.EFB_COPY: this.efbCopy(p); break;
      case OP.PRESENT: this.present(p); break;
      default: this.log('unknown renderer command ' + op);
    }
  }

  draw(p) {
    const gl = this.gl, u32 = this.u32;
    const prim = u32[p], rs = u32[p + 1], ds = u32[p + 2], bs = u32[p + 3], pixelDepth = u32[p + 4] !== 0;
    const stride = u32[p + 5], nverts = u32[p + 6], nidx = u32[p + 7];
    const attrs = p + 9, texIds = p + 24, tm0 = p + 32, tm1 = p + 40;
    const vptr = (p + 48) * 4, vbytes = nverts * stride, iptr = vptr + ((vbytes + 3) & ~3);
    const cull = rs & 3;
    const sc = this.clippedScissor(this.scissor[0], this.scissor[1], this.scissor[2], this.scissor[3]);
    if (cull === 3 || !sc || !stride || !nidx) return;

    this.bindEfb();

    // Upload dirty UBOs into ring slots (no pipeline stall)
    if (this.vsDirty) {
      const [x, y, w, h, near, far] = this.viewport, W = this.efbW, H = this.efbH, f = this.vsF32, o = VS_SIZE >> 2;
      f[o] = w / W; f[o + 1] = h / H; f[o + 2] = (2 * x + w) / W - 1; f[o + 3] = 1 - (2 * y + h) / H;
      f[o + 4] = near; f[o + 5] = far - near;
      if (this.vsUboOff + this.vsStride > this.vsUboCap) {
        gl.bindBuffer(gl.UNIFORM_BUFFER, this.vsUbo);
        gl.bufferData(gl.UNIFORM_BUFFER, this.vsUboCap, gl.STREAM_DRAW);
        this.vsUboOff = 0;
      } else {
        gl.bindBuffer(gl.UNIFORM_BUFFER, this.vsUbo);
      }
      gl.bufferSubData(gl.UNIFORM_BUFFER, this.vsUboOff, this.vsData);
      gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, this.vsUbo, this.vsUboOff, VS_BIND);
      this.vsUboOff += this.vsStride;
      this.vsDirty = false;
    }
    if (this.psDirty) {
      if (this.psUboOff + this.psStride > this.psUboCap) {
        gl.bindBuffer(gl.UNIFORM_BUFFER, this.psUbo);
        gl.bufferData(gl.UNIFORM_BUFFER, this.psUboCap, gl.STREAM_DRAW);
        this.psUboOff = 0;
      } else {
        gl.bindBuffer(gl.UNIFORM_BUFFER, this.psUbo);
      }
      gl.bufferSubData(gl.UNIFORM_BUFFER, this.psUboOff, this.psData);
      gl.bindBufferRange(gl.UNIFORM_BUFFER, 1, this.psUbo, this.psUboOff, PS_SIZE);
      this.psUboOff += this.psStride;
      this.psDirty = false;
    }

    const gp = this.gxProgram(pixelDepth);
    const progChanged = this.boundProg !== gp.prog;
    if (progChanged) {
      gl.useProgram(gp.prog);
      this.boundProg = gp.prog;
    }

    // Bind textures & samplers on units 0..7 (only when changed; fast-skip untextured draws)
    const texMask = u32[p + 8];
    if (texMask !== 0 || this.lastTexMask !== 0 || progChanged) {
      let levelsChanged = progChanged;
      for (let i = 0; i < 8; i++) {
        const t = ((texMask >> i) & 1) ? this.tex(u32[texIds + i]) : null;
        const texObj = t ? t.gl : this.dummyTex;
        const samObj = t ? this.sampler(u32[tm0 + i], u32[tm1 + i]) : this.nearestSampler;
        const lv = t ? t.levels : 1;
        if (this.boundTex[i] !== texObj) {
          gl.activeTexture(gl.TEXTURE0 + i);
          gl.bindTexture(gl.TEXTURE_2D, texObj);
          this.boundTex[i] = texObj;
        }
        if (this.boundSam[i] !== samObj) {
          gl.bindSampler(i, samObj);
          this.boundSam[i] = samObj;
        }
        if (this.texLevelsArr[i] !== lv) {
          this.texLevelsArr[i] = lv;
          levelsChanged = true;
        }
      }
      if (levelsChanged && gp.uTexLevels) gl.uniform1iv(gp.uTexLevels, this.texLevelsArr);
      this.lastTexMask = texMask;
    }

    // Scissor (row 0 = top of FBO, cached to cut redundant WebGL2 IPC calls)
    if (this.lastSc0 !== sc[0] || this.lastSc1 !== sc[1] || this.lastSc2 !== sc[2] || this.lastSc3 !== sc[3]) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(sc[0], sc[1], sc[2], sc[3]);
      this.lastSc0 = sc[0]; this.lastSc1 = sc[1]; this.lastSc2 = sc[2]; this.lastSc3 = sc[3];
    }

    // Culling (cp.y was negated in VS -> CW becomes CCW!, cached)
    const cullKey = (prim >= 2 && (cull === 1 || cull === 2)) ? cull : 0;
    if (this.lastCullKey !== cullKey) {
      gl.frontFace(gl.CCW);
      if (cullKey === 1 || cullKey === 2) {
        gl.enable(gl.CULL_FACE);
        gl.cullFace(cullKey === 1 ? gl.BACK : gl.FRONT);
      } else {
        gl.disable(gl.CULL_FACE);
      }
      this.lastCullKey = cullKey;
    }

    // Depth state (cached)
    if (this.lastDs !== ds) {
      const testEnable = (ds & 1) !== 0, zUpdate = ((ds >> 1) & 1) !== 0, func = (ds >> 2) & 7;
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(testEnable ? this.DEPTH_FUNC[func] : gl.ALWAYS);
      gl.depthMask(testEnable && zUpdate);
      this.lastDs = ds;
    }

    // Blend & color write mask (cached)
    if (this.lastBs !== bs) {
      let blendEnable = bs & 1, logic = (bs >> 1) & 1, colorUpdate = (bs >> 3) & 1, alphaUpdate = (bs >> 4) & 1;
      let subtract = (bs >> 5) & 1, subtractA = (bs >> 6) & 1;
      let dstF = (bs >> 8) & 7, srcF = (bs >> 11) & 7, dstFA = (bs >> 14) & 7, srcFA = (bs >> 17) & 7;
      if (logic) {
        const ap = LOGIC_APPROX[(bs >> 20) & 15];
        if (ap[0]) { blendEnable = 1; subtract = subtractA = ap[1]; srcF = srcFA = ap[2]; dstF = dstFA = ap[3]; }
      }
      gl.colorMask(!!colorUpdate, !!colorUpdate, !!colorUpdate, !!alphaUpdate);
      if (blendEnable) {
        gl.enable(gl.BLEND);
        gl.blendEquationSeparate(subtract ? gl.FUNC_REVERSE_SUBTRACT : gl.FUNC_ADD, subtractA ? gl.FUNC_REVERSE_SUBTRACT : gl.FUNC_ADD);
        gl.blendFuncSeparate(this.SRC_FACTOR[srcF], this.DST_FACTOR[dstF], this.SRC_FACTOR[srcFA], this.DST_FACTOR[dstFA]);
      } else {
        gl.disable(gl.BLEND);
      }
      this.lastBs = bs;
    }

    // Upload vertices & indices into ring buffers (zero typed-array allocation per draw!)
    if (this.lastVao !== this.gxVao) {
      gl.bindVertexArray(this.gxVao);
      this.lastVao = this.gxVao;
    }
    if (this.boundVbo !== this.vbo) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
      this.boundVbo = this.vbo;
    }
    const vboBase = (this.vboOff + 15) & ~15;
    if (vboBase + vbytes > this.vboCap) {
      if (vbytes > this.vboCap) { while (this.vboCap < vbytes) this.vboCap *= 2; }
      gl.bufferData(gl.ARRAY_BUFFER, this.vboCap, gl.STREAM_DRAW);
      this.vboOff = 0;
    } else {
      this.vboOff = vboBase;
    }
    const drawVboOff = this.vboOff;
    const vLen = this.copyIntoBuf(vptr, vbytes);
    gl.bufferSubData(gl.ARRAY_BUFFER, drawVboOff, this.copyBuf, 0, vLen);
    this.vboOff += vbytes;

    const ibytes = nidx * 2;
    if (this.gxVaoIbo !== this.ibo) {
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
      this.gxVaoIbo = this.ibo;
    }
    const iboBase = (this.iboOff + 3) & ~3;
    if (iboBase + ibytes > this.iboCap) {
      if (ibytes > this.iboCap) { while (this.iboCap < ibytes) this.iboCap *= 2; }
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.iboCap, gl.STREAM_DRAW);
      this.iboOff = 0;
    } else {
      this.iboOff = iboBase;
    }
    const drawIboOff = this.iboOff;
    const iLen = this.copyIntoBuf(iptr, ibytes);
    gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, drawIboOff, this.copyBuf, 0, iLen);
    this.iboOff += ibytes;

    let newEnabled = 0;
    for (let i = 0; i < 15; i++) {
      const a = u32[attrs + i], enable = a & 1, integer = a & 2, type = (a >> 4) & 15, comps = (a >> 8) & 15, offset = a >>> 16;
      const isInt = i === 1;
      if (enable) {
        if (isInt && type === 0 && comps === 4 && integer) {
          if (!(this.enabledAttrs & (1 << i))) gl.enableVertexAttribArray(1);
          gl.vertexAttribIPointer(1, 4, gl.UNSIGNED_BYTE, stride, drawVboOff + offset);
          newEnabled |= (1 << i);
          continue;
        }
        if (!isInt && type >= 4 && comps >= 1 && comps <= 4) {
          if (!(this.enabledAttrs & (1 << i))) gl.enableVertexAttribArray(i);
          gl.vertexAttribPointer(i, comps, gl.FLOAT, false, stride, drawVboOff + offset);
          newEnabled |= (1 << i);
          continue;
        }
        if (!isInt && type === 0 && comps === 4 && !integer) {
          if (!(this.enabledAttrs & (1 << i))) gl.enableVertexAttribArray(i);
          gl.vertexAttribPointer(i, 4, gl.UNSIGNED_BYTE, true, stride, drawVboOff + offset);
          newEnabled |= (1 << i);
          continue;
        }
      }
      if (this.enabledAttrs & (1 << i)) gl.disableVertexAttribArray(i);
    }
    this.enabledAttrs = newEnabled;

    gl.drawElements(this.TOPOLOGY[prim] || gl.TRIANGLES, nidx, gl.UNSIGNED_SHORT, drawIboOff);
    this.stats.draws++;
  }

  clear(p) {
    const gl = this.gl, u32 = this.u32, i32 = this.i32;
    const sc = this.clippedScissor(i32[p], i32[p + 1], i32[p + 2], i32[p + 3]); if (!sc) return;
    const colorEn = u32[p + 4], alphaEn = u32[p + 5], zEn = u32[p + 6], color = u32[p + 7], z = u32[p + 8];
    if (!colorEn && !alphaEn && !zEn) return;

    this.bindEfb();
    if (!this.clearProg) {
      const prog = this.link(CLEAR_VS_GL2, CLEAR_FS_GL2, 'Clear');
      this.clearProg = { prog, uColor: gl.getUniformLocation(prog, 'u_color'), uDepth: gl.getUniformLocation(prog, 'u_depth') };
    }
    gl.useProgram(this.clearProg.prog);
    this.boundProg = this.clearProg.prog;
    gl.uniform4f(this.clearProg.uColor, ((color >> 16) & 255) / 255, ((color >> 8) & 255) / 255, (color & 255) / 255, (color >>> 24) / 255);
    gl.uniform4f(this.clearProg.uDepth, 1 - z / 16777216, 0, 0, 0);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(sc[0], sc[1], sc[2], sc[3]);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.colorMask(!!colorEn, !!colorEn, !!colorEn, !!alphaEn);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.ALWAYS);
    gl.depthMask(!!zEn);
    this.lastSc0 = -1; this.lastCullKey = -1; this.lastDs = -1; this.lastBs = -1; this.lastVao = this.emptyVao;
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  efbCopy(p) {
    const gl = this.gl, u32 = this.u32, i32 = this.i32, f32 = this.f32;
    const dst = this.tex(u32[p]); if (!dst) return;
    const isDepth = u32[p + 1] !== 0, l = i32[p + 2], t = i32[p + 3], r = i32[p + 4], b = i32[p + 5], half = u32[p + 6], linear = u32[p + 7];
    const dstFormat = u32[p + 8], isIntensity = u32[p + 9], gamma = f32[p + 10], clampBits = u32[p + 11], c0 = u32[p + 12], c1 = u32[p + 13], c2 = u32[p + 14], hasAlpha = u32[p + 15];
    this.ensureEfb();

    let cp = this.copyProgs.get(isDepth ? 1 : 0);
    if (!cp) {
      const prog = this.link(COPY_VS_GL2, copyFragmentShaderGL2(isDepth), isDepth ? 'CopyDepth' : 'CopyColor');
      gl.useProgram(prog);
      gl.uniform1i(gl.getUniformLocation(prog, 'u_efb'), 0);
      cp = {
        prog,
        uRect: gl.getUniformLocation(prog, 'u_rect'),
        uClampTb: gl.getUniformLocation(prog, 'u_clamp_tb'),
        uPixelH: gl.getUniformLocation(prog, 'u_pixel_height'),
        uGammaRcp: gl.getUniformLocation(prog, 'u_gamma_rcp'),
        uCoefs: gl.getUniformLocation(prog, 'u_coefs'),
        uDstFormat: gl.getUniformLocation(prog, 'u_dst_format'),
        uIsIntensity: gl.getUniformLocation(prog, 'u_is_intensity'),
        uEfbHasAlpha: gl.getUniformLocation(prog, 'u_efb_has_alpha'),
        uAllCoefs: gl.getUniformLocation(prog, 'u_all_coefs'),
      };
      this.copyProgs.set(isDepth ? 1 : 0, cp);
    }

    const NW = this.efbW / this.scale, NH = this.efbH / this.scale;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.copyFbo);
    this.onEfb = false;
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dst.gl, 0);
    gl.viewport(0, 0, dst.w, dst.h);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.colorMask(true, true, true, true);
    this.lastSc0 = -1; this.lastCullKey = -1; this.lastDs = -1; this.lastBs = -1; this.lastVao = this.emptyVao;

    gl.useProgram(cp.prog);
    this.boundProg = cp.prog;
    gl.uniform4f(cp.uRect, l / NW, t / NH, r / NW, b / NH);
    gl.uniform2f(cp.uClampTb, (clampBits & 1) ? (t / NH) : 0, (clampBits & 2) ? (b / NH) : 1);
    gl.uniform1f(cp.uPixelH, 1 / NH);
    gl.uniform1f(cp.uGammaRcp, gamma > 0 ? 1 / gamma : 1);
    gl.uniform4ui(cp.uCoefs, c0, c1, c2, 0);
    gl.uniform1ui(cp.uDstFormat, dstFormat);
    gl.uniform1ui(cp.uIsIntensity, isIntensity);
    gl.uniform1ui(cp.uEfbHasAlpha, hasAlpha);
    gl.uniform1ui(cp.uAllCoefs, (c0 || c2) ? 1 : 0);

    const srcEfb = isDepth ? this.efbDepth : this.efbColor;
    const copySam = (!isDepth && (linear || half)) ? this.linearSampler : this.nearestSampler;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcEfb);
    gl.bindSampler(0, copySam);
    this.boundTex[0] = srcEfb;
    this.boundSam[0] = copySam;
    this.lastTexMask = -1;

    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
  }

  blitToTexture(srcGl, uvRect, dstGl, dstLevel, vp, linear, toScreen) {
    const gl = this.gl;
    if (!this.blitProg) {
      const prog = this.link(BLIT_VS_GL2, BLIT_FS_GL2, 'Blit');
      gl.useProgram(prog);
      gl.uniform1i(gl.getUniformLocation(prog, 'u_tex'), 0);
      this.blitProg = { prog, uRect: gl.getUniformLocation(prog, 'u_rect'), uFlipY: gl.getUniformLocation(prog, 'u_flipY') };
    }
    this.onEfb = false;
    if (toScreen) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.copyFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dstGl, dstLevel);
      gl.viewport(vp[0], vp[1], vp[2], vp[3]);
    }
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.colorMask(true, true, true, true);
    this.lastSc0 = -1; this.lastCullKey = -1; this.lastDs = -1; this.lastBs = -1; this.lastVao = this.emptyVao;

    gl.useProgram(this.blitProg.prog);
    this.boundProg = this.blitProg.prog;
    gl.uniform4f(this.blitProg.uRect, uvRect[0], uvRect[1], uvRect[2], uvRect[3]);
    gl.uniform1f(this.blitProg.uFlipY, toScreen ? 1.0 : 0.0);

    const blitSam = linear ? this.linearSampler : this.nearestSampler;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcGl);
    gl.bindSampler(0, blitSam);
    this.boundTex[0] = srcGl;
    this.boundSam[0] = blitSam;
    this.lastTexMask = -1;
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (!toScreen) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    }
  }

  present(p) {
    const u32 = this.u32, i32 = this.i32;
    const t = this.tex(u32[p]);
    const l = i32[p + 1], top = i32[p + 2], r = i32[p + 3], b = i32[p + 4];
    const w = Math.max(1, r - l), h = Math.max(1, b - top);
    if (t && t.gl) {
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
      this.blitToTexture(t.gl, [l / t.w, top / t.h, r / t.w, b / t.h], null, 0, null, true, true);
    }
    // Rotate frame ring buffers on iPad/iOS/mobile so Metal never orphans buffers mid-frame
    if (this.isLowRamTouch) {
      if (this.vsUbos.length > 1) {
        this.ringIdx = (this.ringIdx + 1) % this.vsUbos.length;
        this.vsUbo = this.vsUbos[this.ringIdx];
        this.psUbo = this.psUbos[this.ringIdx];
        this.vbo = this.vbos[this.ringIdx];
        this.ibo = this.ibos[this.ringIdx];
        this.vsUboOff = 0;
        this.psUboOff = 0;
        this.vboOff = 0;
        this.iboOff = 0;
        this.vsDirty = true;
        this.psDirty = true;
        this.boundVbo = null;
        this.gxVaoIbo = null;
      }
      if (this.copyBuf.byteLength > 512 * 1024) {
        this.copyBuf = new Uint8Array(256 * 1024);
      }
    }
    this.stats.frames++;
    this.stats.drawsLast = this.stats.draws;
    this.stats.draws = 0;
    if (this.onPresent) this.onPresent(this);
    else this.ack();
  }

  ack() {
    const sh = this.shared >> 2;
    Atomics.add(this.u32, sh + (S.FRAMES_DONE >> 2), 1);
    Atomics.notify(this.i32, sh + (S.FRAMES_DONE >> 2));
  }
}
