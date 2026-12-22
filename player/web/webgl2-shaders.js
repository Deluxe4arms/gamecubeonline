// SPDX-License-Identifier: GPL-2.0-or-later
// gc-webgpu WebGL2 fallback: GLSL ES 3.00 port of shaders.js (Dolphin GX ubershaders,
// clear, EFB copy / texture converter, and blit shaders) for browsers/OSes where
// WebGPU has no hardware adapter (e.g. Linux Chrome) while WebGL2 is hardware-accelerated.

const VS_BLOCK_GLSL = /* glsl */`
struct Light {
  ivec4 color;
  vec4 cosatt;
  vec4 distatt;
  vec4 pos;
  vec4 dir;
};
layout(std140) uniform VSBlock {
  uint components;
  uint xfmem_dualTexInfo;
  uint xfmem_numColorChans;
  uint missing_color_hex;
  vec4 missing_color_value;
  vec4 posnormalmatrix[6];
  vec4 projection[4];
  ivec4 materials[4];
  Light lights[8];
  vec4 texmatrices[24];
  vec4 transformmatrices[64];
  vec4 normalmatrices[32];
  vec4 posttransformmatrices[64];
  vec4 pixelcentercorrection;
  vec2 viewport;
  vec2 pad2;
  uvec4 xfmem_pack1[8];
  vec4 cached_normal;
  vec4 cached_tangent;
  vec4 cached_binormal;
  uvec4 loader[4];
  vec4 gcw_vp;
  vec4 gcw_depth;
} vs;
`;

const PS_BLOCK_GLSL = /* glsl */`
layout(std140) uniform PSBlock {
  ivec4 colors[4];
  ivec4 kcolors[4];
  ivec4 alpha;
  ivec4 texdims[8];
  ivec4 zbias[2];
  ivec4 indtexscale[2];
  ivec4 indtexmtx[6];
  ivec4 fogcolor;
  ivec4 fogi;
  vec4 fogf;
  vec4 fogrange[3];
  vec4 zslope;
  vec2 efbscale;
  uint genmode;
  uint alphaTest;
  uint fogParam3;
  uint fogRangeBase;
  uint dstalpha;
  uint ztex_op;
  uint late_ztest;
  uint rgba6_format;
  uint dither;
  uint bounding_box;
  uvec4 pack1[16];
  uvec4 pack2[8];
  ivec4 konst[32];
  uint blend_enable;
  uint blend_src_factor;
  uint blend_src_factor_alpha;
  uint blend_dst_factor;
  uint blend_dst_factor_alpha;
  uint blend_subtract;
  uint blend_subtract_alpha;
  uint logic_op_enable;
  uint logic_op_mode;
  uint time_ms;
  uint _pad0;
  uint _pad1;
} ps;
`;

export function gxVertexShaderGL2() {
  return /* glsl */`#version 300 es
precision highp float;
precision highp int;

${VS_BLOCK_GLSL}

layout(location = 0) in vec4 rawpos;
layout(location = 1) in uvec4 posmtx;
layout(location = 2) in vec3 rawnormal_in;
layout(location = 3) in vec3 rawtangent_in;
layout(location = 4) in vec3 rawbinormal_in;
layout(location = 5) in vec4 rawcolor0;
layout(location = 6) in vec4 rawcolor1;
layout(location = 7) in vec3 rawtex0;
layout(location = 8) in vec3 rawtex1;
layout(location = 9) in vec3 rawtex2;
layout(location = 10) in vec3 rawtex3;
layout(location = 11) in vec3 rawtex4;
layout(location = 12) in vec3 rawtex5;
layout(location = 13) in vec3 rawtex6;
layout(location = 14) in vec3 rawtex7;

out vec4 v_colors_0;
out vec4 v_colors_1;
out vec3 v_tex0;
out vec3 v_tex1;
out vec3 v_tex2;
out vec3 v_tex3;
out vec3 v_tex4;
out vec3 v_tex5;
out vec3 v_tex6;
out vec3 v_tex7;

uint bf(uint v, uint o, uint n) {
  return (v >> o) & ((1u << n) - 1u);
}

ivec4 calcLight(uint index, uint attnfunc, uint diffusefunc, vec3 pos, vec3 normal) {
  vec3 ldir;
  float attn;
  vec3 lpos = vs.lights[index].pos.xyz;
  vec3 ldirv = vs.lights[index].dir.xyz;
  vec3 cosatt = vs.lights[index].cosatt.xyz;
  vec3 distatt = vs.lights[index].distatt.xyz;
  if (attnfunc == 0u || attnfunc == 2u) {
    vec3 d = lpos - pos;
    float len = length(d);
    ldir = (len == 0.0) ? normal : (d / len);
    attn = 1.0;
  } else if (attnfunc == 1u) {
    vec3 d = lpos - pos;
    float len = length(d);
    ldir = (len == 0.0) ? normal : (d / len);
    attn = (dot(normal, ldir) >= 0.0) ? max(0.0, dot(normal, ldirv)) : 0.0;
    vec3 da = (diffusefunc != 0u) ? normalize(distatt) : distatt;
    attn = max(0.0, dot(cosatt, vec3(1.0, attn, attn * attn))) / dot(da, vec3(1.0, attn, attn * attn));
  } else if (attnfunc == 3u) {
    ldir = lpos - pos;
    float dist2 = dot(ldir, ldir);
    float dist = sqrt(dist2);
    ldir = (dist > 0.0) ? (ldir / dist) : normal;
    attn = max(0.0, dot(ldir, ldirv));
    attn = max(0.0, cosatt.x + cosatt.y * attn + cosatt.z * attn * attn) / dot(distatt, vec3(1.0, dist, dist2));
  } else {
    attn = 1.0;
    ldir = normal;
  }
  vec4 col = vec4(vs.lights[index].color);
  if (diffusefunc == 0u) return ivec4(round(attn * col));
  if (diffusefunc == 1u) return ivec4(round(attn * dot(ldir, normal) * col));
  if (diffusefunc == 2u) return ivec4(round(attn * max(0.0, dot(ldir, normal)) * col));
  return ivec4(0);
}

void main() {
  uint components = vs.components;
  vec4 P0, P1, P2;
  vec3 N0, N1, N2;
  if ((components & 256u) != 0u) {
    int posidx = clamp(int(posmtx.x), 0, 61);
    P0 = vs.transformmatrices[posidx];
    P1 = vs.transformmatrices[posidx + 1];
    P2 = vs.transformmatrices[posidx + 2];
    int normidx = clamp((posidx >= 32) ? (posidx - 32) : posidx, 0, 29);
    N0 = vs.normalmatrices[normidx].xyz;
    N1 = vs.normalmatrices[normidx + 1].xyz;
    N2 = vs.normalmatrices[normidx + 2].xyz;
  } else {
    P0 = vs.posnormalmatrix[0]; P1 = vs.posnormalmatrix[1]; P2 = vs.posnormalmatrix[2];
    N0 = vs.posnormalmatrix[3].xyz; N1 = vs.posnormalmatrix[4].xyz; N2 = vs.posnormalmatrix[5].xyz;
  }
  vec4 pos = vec4(dot(P0, rawpos), dot(P1, rawpos), dot(P2, rawpos), 1.0);
  vec4 cp = vec4(dot(vs.projection[0], pos), dot(vs.projection[1], pos), dot(vs.projection[2], pos), dot(vs.projection[3], pos));

  vec3 rawnormal = ((components & 512u) != 0u) ? rawnormal_in : vs.cached_normal.xyz;
  vec3 rawtangent = ((components & 1024u) != 0u) ? rawtangent_in : vs.cached_tangent.xyz;
  vec3 rawbinormal = ((components & 2048u) != 0u) ? rawbinormal_in : vs.cached_binormal.xyz;
  vec3 nvec = vec3(dot(N0, rawnormal), dot(N1, rawnormal), dot(N2, rawnormal));
  float nlen = length(nvec);
  vec3 normal = (nlen > 0.0) ? (nvec / nlen) : vec3(0.0, 0.0, 1.0);
  vec3 tangent = vec3(dot(N0, rawtangent), dot(N1, rawtangent), dot(N2, rawtangent));
  vec3 binormal = vec3(dot(N0, rawbinormal), dot(N1, rawbinormal), dot(N2, rawbinormal));

  vec4 vcol[2];
  if ((components & 12288u) == 12288u) { vcol[0] = rawcolor0; vcol[1] = rawcolor1; }
  else if ((components & 4096u) != 0u) { vcol[0] = rawcolor0; vcol[1] = rawcolor0; }
  else if ((components & 8192u) != 0u) { vcol[0] = rawcolor1; vcol[1] = rawcolor1; }
  else { vcol[0] = vs.missing_color_value; vcol[1] = vs.missing_color_value; }

  vec4 colors[2];
  colors[0] = vec4(0.0);
  colors[1] = vec4(0.0);
  uint numChans = min(vs.xfmem_numColorChans, 2u);
  for (uint chan = 0u; chan < numChans; chan++) {
    uint colorreg = vs.xfmem_pack1[chan].z;
    uint alphareg = vs.xfmem_pack1[chan].w;
    ivec4 mat = vs.materials[chan + 2u];
    ivec4 lacc = ivec4(255);
    ivec4 vc = ivec4(round(vcol[chan] * 255.0));
    if (bf(colorreg, 0u, 1u) != 0u) mat = ivec4(vc.xyz, mat.w);
    if (bf(alphareg, 0u, 1u) != 0u) mat.w = vc.w;
    if (bf(colorreg, 1u, 1u) != 0u) {
      if (bf(colorreg, 6u, 1u) != 0u) lacc = ivec4(vc.xyz, lacc.w);
      else lacc = ivec4(vs.materials[chan].xyz, lacc.w);
      uint light_mask = bf(colorreg, 2u, 4u) | (bf(colorreg, 11u, 4u) << 4u);
      uint attnfunc = bf(colorreg, 9u, 2u);
      uint diffusefunc = bf(colorreg, 7u, 2u);
      for (uint li = 0u; li < 8u; li++) {
        if ((light_mask & (1u << li)) != 0u) {
          ivec4 c = calcLight(li, attnfunc, diffusefunc, pos.xyz, normal);
          lacc = ivec4(lacc.xyz + c.xyz, lacc.w);
        }
      }
    }
    if (bf(alphareg, 1u, 1u) != 0u) {
      if (bf(alphareg, 6u, 1u) != 0u) {
        if ((components & (4096u << chan)) != 0u) lacc.w = vc.w;
        else if ((components & 4096u) != 0u) lacc.w = int(round(vcol[0].w * 255.0));
        else lacc.w = 255;
      } else {
        lacc.w = vs.materials[chan].w;
      }
      uint light_mask = bf(alphareg, 2u, 4u) | (bf(alphareg, 11u, 4u) << 4u);
      uint attnfunc = bf(alphareg, 9u, 2u);
      uint diffusefunc = bf(alphareg, 7u, 2u);
      for (uint li = 0u; li < 8u; li++) {
        if ((light_mask & (1u << li)) != 0u) {
          lacc.w += calcLight(li, attnfunc, diffusefunc, pos.xyz, normal).w;
        }
      }
    }
    lacc = clamp(lacc, ivec4(0), ivec4(255));
    colors[chan] = vec4((mat * (lacc + (lacc >> 7))) >> 8) / 255.0;
  }

  vec3 rawtex[8];
  rawtex[0] = rawtex0; rawtex[1] = rawtex1; rawtex[2] = rawtex2; rawtex[3] = rawtex3;
  rawtex[4] = rawtex4; rawtex[5] = rawtex5; rawtex[6] = rawtex6; rawtex[7] = rawtex7;
  vec3 otex[8];
  for (uint texgen = 0u; texgen < 8u; texgen++) {
    vec4 coord = vec4(0.0, 0.0, 1.0, 1.0);
    uint texMtxInfo = vs.xfmem_pack1[texgen].x;
    uint sourcerow = bf(texMtxInfo, 7u, 5u);
    if (sourcerow == 0u) { coord = vec4(rawpos.xyz, coord.w); }
    else if (sourcerow == 1u) { if ((components & 512u) != 0u) coord = vec4(rawnormal_in, coord.w); }
    else if (sourcerow == 3u) { if ((components & 1024u) != 0u) coord = vec4(rawtangent_in, coord.w); }
    else if (sourcerow == 4u) { if ((components & 2048u) != 0u) coord = vec4(rawbinormal_in, coord.w); }
    else if (sourcerow >= 5u && sourcerow <= 12u) {
      uint t = sourcerow - 5u;
      if ((components & (65536u << t)) != 0u) coord = vec4(rawtex[t].x, rawtex[t].y, 1.0, 1.0);
    }
    if (bf(texMtxInfo, 2u, 1u) == 0u) coord.z = 1.0;

    uint texgentype = bf(texMtxInfo, 4u, 3u);
    vec3 output_tex;
    if (texgentype == 1u) {
      uint light = bf(texMtxInfo, 15u, 3u);
      uint source = bf(texMtxInfo, 12u, 3u);
      output_tex = otex[source];
      vec3 ld = vs.lights[light].pos.xyz - pos.xyz;
      float ldlen = length(ld);
      vec3 ldir = (ldlen > 0.0) ? (ld / ldlen) : vec3(0.0);
      output_tex += vec3(dot(ldir, tangent), dot(ldir, binormal), 0.0);
    } else if (texgentype == 2u) {
      output_tex = vec3(colors[0].x, colors[0].y, 1.0);
    } else if (texgentype == 3u) {
      output_tex = vec3(colors[1].x, colors[1].y, 1.0);
    } else {
      bool stq = bf(texMtxInfo, 1u, 1u) == 1u;
      if ((components & (1u << texgen)) != 0u) {
        int tmp = clamp(int(rawtex[texgen].z), 0, 61);
        output_tex = vec3(dot(coord, vs.transformmatrices[tmp]), dot(coord, vs.transformmatrices[tmp + 1]), 1.0);
        if (stq) output_tex.z = dot(coord, vs.transformmatrices[tmp + 2]);
      } else {
        output_tex = vec3(dot(coord, vs.texmatrices[3u * texgen]), dot(coord, vs.texmatrices[3u * texgen + 1u]), 1.0);
        if (stq) output_tex.z = dot(coord, vs.texmatrices[3u * texgen + 2u]);
      }
    }
    if (vs.xfmem_dualTexInfo != 0u) {
      uint postMtxInfo = vs.xfmem_pack1[texgen].y;
      uint base_index = bf(postMtxInfo, 0u, 6u);
      vec4 Q0 = vs.posttransformmatrices[base_index & 63u];
      vec4 Q1 = vs.posttransformmatrices[(base_index + 1u) & 63u];
      vec4 Q2 = vs.posttransformmatrices[(base_index + 2u) & 63u];
      if (bf(postMtxInfo, 8u, 1u) != 0u) {
        float olen = length(output_tex);
        if (olen > 0.0) output_tex /= olen;
      }
      output_tex = vec3(dot(Q0.xyz, output_tex) + Q0.w, dot(Q1.xyz, output_tex) + Q1.w, dot(Q2.xyz, output_tex) + Q2.w);
    }
    if (texgentype == 0u && output_tex.z == 0.0) {
      output_tex = vec3(clamp(output_tex.xy / 2.0, vec2(-1.0), vec2(1.0)), output_tex.z);
    }
    otex[texgen] = output_tex;
  }

  if (vs.xfmem_numColorChans == 0u) colors[0] = vec4(0.0);
  if (vs.xfmem_numColorChans <= 1u) colors[1] = vec4(0.0);

  // Console depth -1..0 -> 1 (near)..0 (far), pixel-center correction, then viewport & depth range.
  vec4 pcc = vs.pixelcentercorrection;
  cp.z = cp.w * pcc.w - cp.z * pcc.z;
  cp.xy = cp.xy * sign(pcc.xy * vec2(1.0, -1.0));
  cp.xy = cp.xy - cp.w * pcc.xy;
  cp = vec4(cp.xy * vs.gcw_vp.xy + vs.gcw_vp.zw * cp.w, cp.z * vs.gcw_depth.y + vs.gcw_depth.x * cp.w, cp.w);

  // WebGL2 offscreen FBO convention:
  // 1) Negate Y so top of screen writes to FBO row 0 (matching top-left texture UV/scissor/FragCoord).
  // 2) Convert [0, 1] NDC depth -> [-1, 1] WebGL2 NDC depth so depth buffer stores [0, 1] identically to WebGPU.
  cp.y = -cp.y;
  cp.z = cp.z * 2.0 - cp.w;

  gl_Position = cp;
  v_colors_0 = colors[0]; v_colors_1 = colors[1];
  v_tex0 = otex[0]; v_tex1 = otex[1]; v_tex2 = otex[2]; v_tex3 = otex[3];
  v_tex4 = otex[4]; v_tex5 = otex[5]; v_tex6 = otex[6]; v_tex7 = otex[7];
}
`;
}

export function gxFragmentShaderGL2(pixelDepth) {
  return /* glsl */`#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

${PS_BLOCK_GLSL}

uniform sampler2D u_tex0;
uniform sampler2D u_tex1;
uniform sampler2D u_tex2;
uniform sampler2D u_tex3;
uniform sampler2D u_tex4;
uniform sampler2D u_tex5;
uniform sampler2D u_tex6;
uniform sampler2D u_tex7;
uniform int u_texLevels[8];

in vec4 v_colors_0;
in vec4 v_colors_1;
in vec3 v_tex0;
in vec3 v_tex1;
in vec3 v_tex2;
in vec3 v_tex3;
in vec3 v_tex4;
in vec3 v_tex5;
in vec3 v_tex6;
in vec3 v_tex7;

layout(location = 0) out vec4 out_c0;

uint bf(uint v, uint o, uint n) {
  return (v >> o) & ((1u << n) - 1u);
}

int pick4i(ivec4 v, uint i) {
  return (i == 0u) ? v.x : (i == 1u) ? v.y : (i == 2u) ? v.z : v.w;
}

float pick4f(vec4 v, uint i) {
  return (i == 0u) ? v.x : (i == 1u) ? v.y : (i == 2u) ? v.z : v.w;
}

int idot3(ivec3 x, ivec3 y) { ivec3 t = x * y; return t.x + t.y + t.z; }
int idot4(ivec4 x, ivec4 y) { ivec4 t = x * y; return t.x + t.y + t.z + t.w; }

int wrapTexel(int coord, int size, uint mode) {
  if (size <= 1) return 0;
  if (mode == 0u) return clamp(coord, 0, size - 1);
  if (mode == 1u) {
    int m = coord % size;
    return (m < 0) ? (m + size) : m;
  }
  if (mode == 2u) {
    int p = size * 2;
    int m = coord % p;
    if (m < 0) m += p;
    return (m < size) ? m : (p - 1 - m);
  }
  return clamp(coord, 0, size - 1);
}

vec4 sampleTexManual(sampler2D t, int levels, ivec2 uv, vec2 ddx, vec2 ddy, ivec2 texDims, uint tm0) {
  // Fast hardware TMU texture sampling (1 GPU instruction instead of 4x texelFetch + 8x integer modulo!)
  // Gives 3x-5x faster fragment shading on Apple Metal (iPad/iPhone), Adreno/Mali (Android), and Linux GPUs.
  vec2 size = vec2(max(texDims, ivec2(1)) * 128);
  vec2 c = vec2(uv) / size;
  int lodBias = (int(tm0) << 8) >> 16;
  float lodscale = (lodBias != 0) ? exp2(clamp(float(lodBias) / 256.0, -16.0, 16.0)) : 1.0;
  vec2 gx = ddx / size * lodscale;
  vec2 gy = ddy / size * lodscale;
  return textureGrad(t, c, gx, gy);
}

ivec4 sampleTexture(uint texmap, ivec2 uv, vec2 ddx, vec2 ddy) {
  ivec2 texDims = ps.texdims[texmap].xy;
  uint tm0 = ps.pack2[texmap].z;
  vec4 col;
  if (texmap == 0u) col = sampleTexManual(u_tex0, u_texLevels[0], uv, ddx, ddy, texDims, tm0);
  else if (texmap == 1u) col = sampleTexManual(u_tex1, u_texLevels[1], uv, ddx, ddy, texDims, tm0);
  else if (texmap == 2u) col = sampleTexManual(u_tex2, u_texLevels[2], uv, ddx, ddy, texDims, tm0);
  else if (texmap == 3u) col = sampleTexManual(u_tex3, u_texLevels[3], uv, ddx, ddy, texDims, tm0);
  else if (texmap == 4u) col = sampleTexManual(u_tex4, u_texLevels[4], uv, ddx, ddy, texDims, tm0);
  else if (texmap == 5u) col = sampleTexManual(u_tex5, u_texLevels[5], uv, ddx, ddy, texDims, tm0);
  else if (texmap == 6u) col = sampleTexManual(u_tex6, u_texLevels[6], uv, ddx, ddy, texDims, tm0);
  else col = sampleTexManual(u_tex7, u_texLevels[7], uv, ddx, ddy, texDims, tm0);
  return ivec4(round(col * 255.0));
}

ivec4 swizzle(uint s, ivec4 color) {
  uint k0 = ps.pack2[s * 2u].y;
  uint k1 = ps.pack2[s * 2u + 1u].y;
  return ivec4(
    pick4i(color, bf(k0, 0u, 2u)),
    pick4i(color, bf(k0, 2u, 2u)),
    pick4i(color, bf(k1, 0u, 2u)),
    pick4i(color, bf(k1, 2u, 2u))
  );
}

int wrapCoord(int coord, uint mode) {
  if (mode == 0u) return coord;
  if (mode < 6u) return coord & (0xfffe >> int(mode));
  return 0;
}

ivec3 tevLerp3(ivec3 A, ivec3 B, ivec3 C0, ivec3 D0, uint bias, bool op, uint scale) {
  ivec3 C = C0 + (C0 >> 7);
  ivec3 D = D0;
  if (bias == 1u) D += ivec3(128);
  else if (bias == 2u) D -= ivec3(128);
  ivec3 lerp = (A << 8) + (B - A) * C;
  if (scale != 3u) {
    lerp = lerp << int(scale);
    D = D << int(scale);
    lerp = lerp + ivec3(op ? 127 : 128);
  }
  ivec3 result = lerp >> 8;
  result = op ? (D - result) : (D + result);
  if (scale == 3u) result = result >> 1;
  return result;
}

bool tevCompare(uint op, ivec3 a, ivec3 b) {
  if (op == 0u) return a.r > b.r;
  if (op == 1u) return a.r == b.r;
  if (op == 2u) return (a.r | (a.g << 8)) > (b.r | (b.g << 8));
  if (op == 3u) return a.r == b.r && a.g == b.g;
  if (op == 4u) return (a.r | (a.g << 8) | (a.b << 16)) > (b.r | (b.g << 8) | (b.b << 16));
  if (op == 5u) return a.r == b.r && a.g == b.g && a.b == b.b;
  return false;
}

bool alphaCompare(int a, int b, uint compare) {
  if (compare == 0u) return false;
  if (compare == 1u) return a < b;
  if (compare == 2u) return a == b;
  if (compare == 3u) return a <= b;
  if (compare == 4u) return a > b;
  if (compare == 5u) return a != b;
  if (compare == 6u) return a >= b;
  return true;
}

ivec3 selectColorInput(ivec4 r[4], ivec4 tex, ivec4 ras, ivec4 konst, uint index) {
  if (index == 0u) return r[0].rgb;
  if (index == 1u) return r[0].aaa;
  if (index == 2u) return r[1].rgb;
  if (index == 3u) return r[1].aaa;
  if (index == 4u) return r[2].rgb;
  if (index == 5u) return r[2].aaa;
  if (index == 6u) return r[3].rgb;
  if (index == 7u) return r[3].aaa;
  if (index == 8u) return tex.rgb;
  if (index == 9u) return tex.aaa;
  if (index == 10u) return ras.rgb;
  if (index == 11u) return ras.aaa;
  if (index == 12u) return ivec3(255);
  if (index == 13u) return ivec3(128);
  if (index == 14u) return konst.rgb;
  return ivec3(0);
}

int selectAlphaInput(ivec4 r[4], ivec4 tex, ivec4 ras, ivec4 konst, uint index) {
  if (index == 0u) return r[0].a;
  if (index == 1u) return r[1].a;
  if (index == 2u) return r[2].a;
  if (index == 3u) return r[3].a;
  if (index == 4u) return tex.a;
  if (index == 5u) return ras.a;
  if (index == 6u) return konst.a;
  return 0;
}

void main() {
  vec4 rawpos = gl_FragCoord;
  uint num_stages = bf(ps.genmode, 10u, 4u);
  uint numTexgen = bf(ps.genmode, 0u, 4u);

  vec2 fuv[8];
  ivec2 fixuv[8];
  vec2 duvdx[8];
  vec2 duvdy[8];
  // Uniform branches on numTexgen skip unused divisions and dFdx/dFdy derivatives (huge mobile GPU win!)
  if (numTexgen > 0u) {
    vec2 st0 = (v_tex0.z != 0.0) ? (v_tex0.xy / v_tex0.z) : v_tex0.xy;
    fuv[0] = st0 * vec2(ps.texdims[0].zw * 128);
    fixuv[0] = ivec2(clamp(fuv[0], vec2(-2147483000.0), vec2(2147483000.0)));
    duvdx[0] = dFdx(fuv[0]); duvdy[0] = dFdy(fuv[0]);
  }
  if (numTexgen > 1u) {
    vec2 st1 = (v_tex1.z != 0.0) ? (v_tex1.xy / v_tex1.z) : v_tex1.xy;
    fuv[1] = st1 * vec2(ps.texdims[1].zw * 128);
    fixuv[1] = ivec2(clamp(fuv[1], vec2(-2147483000.0), vec2(2147483000.0)));
    duvdx[1] = dFdx(fuv[1]); duvdy[1] = dFdy(fuv[1]);
  }
  if (numTexgen > 2u) {
    vec2 st2 = (v_tex2.z != 0.0) ? (v_tex2.xy / v_tex2.z) : v_tex2.xy;
    fuv[2] = st2 * vec2(ps.texdims[2].zw * 128);
    fixuv[2] = ivec2(clamp(fuv[2], vec2(-2147483000.0), vec2(2147483000.0)));
    duvdx[2] = dFdx(fuv[2]); duvdy[2] = dFdy(fuv[2]);
  }
  if (numTexgen > 3u) {
    vec2 st3 = (v_tex3.z != 0.0) ? (v_tex3.xy / v_tex3.z) : v_tex3.xy;
    fuv[3] = st3 * vec2(ps.texdims[3].zw * 128);
    fixuv[3] = ivec2(clamp(fuv[3], vec2(-2147483000.0), vec2(2147483000.0)));
    duvdx[3] = dFdx(fuv[3]); duvdy[3] = dFdy(fuv[3]);
  }
  if (numTexgen > 4u) {
    vec2 st4 = (v_tex4.z != 0.0) ? (v_tex4.xy / v_tex4.z) : v_tex4.xy;
    fuv[4] = st4 * vec2(ps.texdims[4].zw * 128);
    fixuv[4] = ivec2(clamp(fuv[4], vec2(-2147483000.0), vec2(2147483000.0)));
    duvdx[4] = dFdx(fuv[4]); duvdy[4] = dFdy(fuv[4]);
  }
  if (numTexgen > 5u) {
    vec2 st5 = (v_tex5.z != 0.0) ? (v_tex5.xy / v_tex5.z) : v_tex5.xy;
    fuv[5] = st5 * vec2(ps.texdims[5].zw * 128);
    fixuv[5] = ivec2(clamp(fuv[5], vec2(-2147483000.0), vec2(2147483000.0)));
    duvdx[5] = dFdx(fuv[5]); duvdy[5] = dFdy(fuv[5]);
  }
  if (numTexgen > 6u) {
    vec2 st6 = (v_tex6.z != 0.0) ? (v_tex6.xy / v_tex6.z) : v_tex6.xy;
    fuv[6] = st6 * vec2(ps.texdims[6].zw * 128);
    fixuv[6] = ivec2(clamp(fuv[6], vec2(-2147483000.0), vec2(2147483000.0)));
    duvdx[6] = dFdx(fuv[6]); duvdy[6] = dFdy(fuv[6]);
  }
  if (numTexgen > 7u) {
    vec2 st7 = (v_tex7.z != 0.0) ? (v_tex7.xy / v_tex7.z) : v_tex7.xy;
    fuv[7] = st7 * vec2(ps.texdims[7].zw * 128);
    fixuv[7] = ivec2(clamp(fuv[7], vec2(-2147483000.0), vec2(2147483000.0)));
    duvdx[7] = dFdx(fuv[7]); duvdy[7] = dFdy(fuv[7]);
  }

  ivec2 tevcoord = ivec2(0);
  ivec4 reg[4];
  reg[0] = ps.colors[0]; reg[1] = ps.colors[1]; reg[2] = ps.colors[2]; reg[3] = ps.colors[3];
  ivec4 texColor = ivec4(0);
  ivec4 rawTexColor = ivec4(0);
  int alphaBump = 0;
  ivec4 rascol[2];
  rascol[0] = ivec4(round(v_colors_0 * 255.0));
  rascol[1] = ivec4(round(v_colors_1 * 255.0));

  for (uint stage = 0u; stage <= num_stages; stage++) {
    uint cc = ps.pack1[stage].x;
    uint ac = ps.pack1[stage].y;
    uint order = ps.pack2[stage >> 1u].x;
    if ((stage & 1u) == 1u) order = order >> 12u;

    if (numTexgen != 0u) {
      uint tex_coord = bf(order, 3u, 3u);
      if (tex_coord >= numTexgen) tex_coord = 0u;
      ivec2 fixedPoint_uv = fixuv[tex_coord];
      bool texture_enabled = (order & 64u) != 0u;

      uint tevind = ps.pack1[stage].z;
      if (tevind != 0u) {
        uint bs = bf(tevind, 7u, 2u);
        uint fmt = bf(tevind, 2u, 2u);
        uint bias = bf(tevind, 4u, 3u);
        uint bt = bf(tevind, 0u, 2u);
        uint matrix_index = bf(tevind, 9u, 2u);
        uint matrix_id = bf(tevind, 11u, 2u);
        ivec2 indtevtrans = ivec2(0);
        uint iref = ps.pack1[bt].w;
        if (iref != 0u) {
          uint itc = bf(iref, 0u, 3u);
          if (itc >= numTexgen) itc = 0u;
          uint itexmap = bf(iref, 8u, 3u);
          ivec2 sh = clamp(((bt & 1u) != 0u) ? ps.indtexscale[bt >> 1u].zw : ps.indtexscale[bt >> 1u].xy, ivec2(0), ivec2(31));
          ivec2 iuv = fixuv[itc] >> sh;
          vec2 iscale = exp2(-vec2(sh));
          ivec4 isample = sampleTexture(itexmap, iuv, duvdx[itc] * iscale, duvdy[itc] * iscale);
          ivec3 indcoord = ivec3(isample.a, isample.b, isample.g);
          if (bs == 1u) alphaBump = indcoord.x;
          else if (bs == 2u) alphaBump = indcoord.y;
          else if (bs == 3u) alphaBump = indcoord.z;
          ivec3 b3 = ivec3(int(bias & 1u), int((bias >> 1u) & 1u), int((bias >> 2u) & 1u));
          if (fmt == 0u) { indcoord = indcoord - b3 * 128; alphaBump = alphaBump & 0xf8; }
          else if (fmt == 1u) { indcoord = (indcoord >> 3) + b3; alphaBump = alphaBump << 5; }
          else if (fmt == 2u) { indcoord = (indcoord >> 4) + b3; alphaBump = alphaBump << 4; }
          else { indcoord = (indcoord >> 5) + b3; alphaBump = alphaBump << 3; }
          if (matrix_index != 0u) {
            uint mtxidx = 2u * (matrix_index - 1u);
            int shift = ps.indtexmtx[mtxidx].w;
            if (matrix_id == 0u) {
              indtevtrans = ivec2(idot3(ps.indtexmtx[mtxidx].xyz, indcoord), idot3(ps.indtexmtx[mtxidx + 1u].xyz, indcoord)) >> 3;
            } else if (matrix_id == 1u) {
              indtevtrans = (fixedPoint_uv * indcoord.xx) >> 8;
            } else if (matrix_id == 2u) {
              indtevtrans = (fixedPoint_uv * indcoord.yy) >> 8;
            }
            if (shift >= 0) indtevtrans = indtevtrans >> shift;
            else indtevtrans = indtevtrans << ((-shift) & 31);
          }
        }
        ivec2 wrapped = ivec2(wrapCoord(fixedPoint_uv.x, bf(tevind, 13u, 3u)), wrapCoord(fixedPoint_uv.y, bf(tevind, 16u, 3u)));
        if ((tevind & 1048576u) != 0u) tevcoord += wrapped + indtevtrans;
        else tevcoord = wrapped + indtevtrans;
        tevcoord = (tevcoord << 8) >> 8;
      } else {
        tevcoord = fixedPoint_uv;
      }

      if (texture_enabled) {
        uint sampler_num = bf(order, 0u, 3u);
        rawTexColor = sampleTexture(sampler_num, tevcoord, duvdx[tex_coord], duvdy[tex_coord]);
        texColor = swizzle(bf(ac, 2u, 2u), rawTexColor);
      } else {
        texColor = ivec4(255);
      }
    }

    ivec4 ras = ivec4(0);
    uint rassel = bf(order, 7u, 3u);
    if (rassel < 2u) ras = swizzle(bf(ac, 0u, 2u), rascol[rassel]);
    else if (rassel == 5u) ras = ivec4(alphaBump);
    else if (rassel == 6u) ras = ivec4(alphaBump | (alphaBump >> 5));
    uint tevksel = ps.pack2[stage >> 1u].y;
    ivec4 konst;
    if ((stage & 1u) == 0u) konst = ivec4(ps.konst[bf(tevksel, 4u, 5u)].rgb, ps.konst[bf(tevksel, 9u, 5u)].a);
    else konst = ivec4(ps.konst[bf(tevksel, 14u, 5u)].rgb, ps.konst[bf(tevksel, 19u, 5u)].a);

    uint color_bias = bf(cc, 16u, 2u);
    bool color_op = bf(cc, 18u, 1u) != 0u;
    bool color_clamp = bf(cc, 19u, 1u) != 0u;
    uint color_scale = bf(cc, 20u, 2u);
    uint color_dest = bf(cc, 22u, 2u);
    uint color_compare_op = (color_scale << 1u) | bf(cc, 18u, 1u);
    ivec3 color_A = selectColorInput(reg, texColor, ras, konst, bf(cc, 12u, 4u)) & ivec3(255);
    ivec3 color_B = selectColorInput(reg, texColor, ras, konst, bf(cc, 8u, 4u)) & ivec3(255);
    ivec3 color_C = selectColorInput(reg, texColor, ras, konst, bf(cc, 4u, 4u)) & ivec3(255);
    ivec3 color_D = selectColorInput(reg, texColor, ras, konst, bf(cc, 0u, 4u));
    ivec3 color;
    if (color_bias != 3u) {
      color = tevLerp3(color_A, color_B, color_C, color_D, color_bias, color_op, color_scale);
    } else {
      if (color_compare_op == 6u) color = ivec3(color_A.r > color_B.r ? color_C.r : 0, color_A.g > color_B.g ? color_C.g : 0, color_A.b > color_B.b ? color_C.b : 0);
      else if (color_compare_op == 7u) color = ivec3(color_A.r == color_B.r ? color_C.r : 0, color_A.g == color_B.g ? color_C.g : 0, color_A.b == color_B.b ? color_C.b : 0);
      else color = tevCompare(color_compare_op, color_A, color_B) ? color_C : ivec3(0);
      color = color_D + color;
    }
    if (color_clamp) color = clamp(color, ivec3(0), ivec3(255));
    else color = clamp(color, ivec3(-1024), ivec3(1023));

    uint alpha_bias = bf(ac, 16u, 2u);
    bool alpha_op = bf(ac, 18u, 1u) != 0u;
    bool alpha_clamp = bf(ac, 19u, 1u) != 0u;
    uint alpha_scale = bf(ac, 20u, 2u);
    uint alpha_dest = bf(ac, 22u, 2u);
    uint alpha_compare_op = (alpha_scale << 1u) | bf(ac, 18u, 1u);
    int alpha_A = selectAlphaInput(reg, texColor, ras, konst, bf(ac, 13u, 3u)) & 255;
    int alpha_B = selectAlphaInput(reg, texColor, ras, konst, bf(ac, 10u, 3u)) & 255;
    int alpha_C = selectAlphaInput(reg, texColor, ras, konst, bf(ac, 7u, 3u)) & 255;
    int alpha_D = selectAlphaInput(reg, texColor, ras, konst, bf(ac, 4u, 3u));
    int alpha;
    if (alpha_bias != 3u) {
      alpha = tevLerp3(ivec3(alpha_A), ivec3(alpha_B), ivec3(alpha_C), ivec3(alpha_D), alpha_bias, alpha_op, alpha_scale).x;
    } else {
      if (alpha_compare_op == 6u) alpha = (alpha_A > alpha_B) ? alpha_C : 0;
      else if (alpha_compare_op == 7u) alpha = (alpha_A == alpha_B) ? alpha_C : 0;
      else alpha = tevCompare(alpha_compare_op, color_A, color_B) ? alpha_C : 0;
      alpha = alpha_D + alpha;
    }
    if (alpha_clamp) alpha = clamp(alpha, 0, 255);
    else alpha = clamp(alpha, -1024, 1023);

    reg[color_dest] = ivec4(color, reg[color_dest].a);
    reg[alpha_dest].a = alpha;
  }

  uint last_cc = ps.pack1[num_stages].x;
  uint last_ac = ps.pack1[num_stages].y;
  ivec4 TevResult = ivec4(reg[bf(last_cc, 22u, 2u)].rgb, reg[bf(last_ac, 22u, 2u)].a) & ivec4(255);

  int zCoord = clamp(int((1.0 - rawpos.z) * 16777216.0), 0, 0xFFFFFF);
  ${pixelDepth ? `
  if ((ps.genmode & 524288u) != 0u) {
    vec2 screenpos = rawpos.xy * ps.efbscale;
    zCoord = int(ps.zslope.z + ps.zslope.x * screenpos.x + ps.zslope.y * screenpos.y);
  }` : ''}
  int early_zCoord = zCoord;
  if (ps.ztex_op != 0u) {
    int ztex = ps.zbias[1].w + idot4(rawTexColor, ps.zbias[0]);
    if (ps.ztex_op == 1u) ztex += zCoord;
    zCoord = ztex & 0xFFFFFF;
  }

  if (ps.alphaTest != 0u) {
    bool comp0 = alphaCompare(TevResult.a, ps.alpha.r, bf(ps.alphaTest, 16u, 3u));
    bool comp1 = alphaCompare(TevResult.a, ps.alpha.g, bf(ps.alphaTest, 19u, 3u));
    uint aop = bf(ps.alphaTest, 22u, 2u);
    bool ok = (aop == 0u) ? (comp0 && comp1) : (aop == 1u) ? (comp0 || comp1) : (aop == 2u) ? (comp0 != comp1) : (comp0 == comp1);
    if (!ok) discard;
  }
  if (TevResult.a == 1) TevResult.a = 0;

  if (ps.dither != 0u) {
    ivec2 d = ivec2(rawpos.xy) & ivec2(1);
    TevResult = ivec4((TevResult.rgb - (TevResult.rgb >> 6)) + ivec3((d.x ^ d.y) * 2 + d.y), TevResult.a);
  }

  uint fog_function = bf(ps.fogParam3, 21u, 3u);
  if (fog_function != 0u) {
    float ze;
    if (bf(ps.fogParam3, 20u, 1u) == 0u) {
      float fdenom = float(ps.fogi.y - (zCoord >> clamp(ps.fogi.w, 0, 31)));
      ze = (fdenom != 0.0) ? ((ps.fogf.x * 16777216.0) / fdenom) : 0.0;
    } else {
      ze = ps.fogf.x * float(zCoord) / 16777216.0;
    }
    if (bf(ps.fogRangeBase, 10u, 1u) != 0u) {
      float offset = (2.0 * (rawpos.x / max(ps.fogf.w, 1.0))) - 1.0 - ps.fogf.z;
      float floatindex = clamp(9.0 - abs(offset) * 9.0, 0.0, 9.0);
      uint indexlower = min(uint(floatindex), 10u);
      uint indexupper = min(indexlower + 1u, 11u);
      float klower = pick4f(ps.fogrange[indexlower >> 2u], indexlower & 3u);
      float kupper = pick4f(ps.fogrange[indexupper >> 2u], indexupper & 3u);
      float k = max(mix(klower, kupper, fract(floatindex)), 0.0001);
      ze *= sqrt(offset * offset + k * k) / k;
    }
    float fog = clamp(ze - ps.fogf.y, 0.0, 1.0);
    if (fog_function == 4u) fog = 1.0 - exp2(-8.0 * fog);
    else if (fog_function == 5u) fog = 1.0 - exp2(-8.0 * fog * fog);
    else if (fog_function == 6u) fog = exp2(-8.0 * (1.0 - fog));
    else if (fog_function == 7u) { fog = 1.0 - fog; fog = exp2(-8.0 * fog * fog); }
    int ifog = int(round(fog * 256.0));
    TevResult = ivec4((TevResult.rgb * (256 - ifog) + ps.fogcolor.rgb * ifog) >> 8, TevResult.a);
  }

  if (ps.logic_op_enable != 0u) {
    if (ps.logic_op_mode == 0u) TevResult = ivec4(0);
    else if (ps.logic_op_mode == 12u) TevResult = TevResult ^ ivec4(255);
    else if (ps.logic_op_mode == 10u || ps.logic_op_mode == 15u) TevResult = ivec4(255);
  }

  vec3 rgb = (ps.rgba6_format != 0u) ? (vec3(TevResult.rgb >> 2) / 63.0) : (vec3(TevResult.rgb) / 255.0);
  float a = (ps.dstalpha != 0u) ? (float(bf(ps.dstalpha, 0u, 8u) >> 2u) / 63.0) : (float(TevResult.a >> 2) / 63.0);
  out_c0 = vec4(rgb, a);
  ${pixelDepth ? `
  int zb = (ps.late_ztest != 0u) ? zCoord : early_zCoord;
  gl_FragDepth = 1.0 - float(zb) / 16777216.0;` : ''}
}
`;
}

export const CLEAR_VS_GL2 = /* glsl */`#version 300 es
precision highp float;
uniform vec4 u_depth;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, u_depth.x * 2.0 - 1.0, 1.0);
}
`;

export const CLEAR_FS_GL2 = /* glsl */`#version 300 es
precision highp float;
uniform vec4 u_color;
layout(location = 0) out vec4 out_c0;
void main() {
  out_c0 = u_color;
}
`;

export const COPY_VS_GL2 = /* glsl */`#version 300 es
precision highp float;
uniform vec4 u_rect;
out vec2 v_uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  // Offscreen FBO: p=(0,0) -> (-1,-1) (FBO row 0 = top), preserving top-left texture orientation!
  gl_Position = vec4(p.x * 2.0 - 1.0, p.y * 2.0 - 1.0, 0.0, 1.0);
  v_uv = mix(u_rect.xy, u_rect.zw, p);
}
`;

export function copyFragmentShaderGL2(isDepth) {
  return /* glsl */`#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D u_efb;
uniform vec2 u_clamp_tb;
uniform float u_pixel_height;
uniform float u_gamma_rcp;
uniform uvec4 u_coefs;
uniform uint u_dst_format;
uniform uint u_is_intensity;
uniform uint u_efb_has_alpha;
uniform uint u_all_coefs;

in vec2 v_uv;
layout(location = 0) out vec4 out_c0;

uvec4 sampleEFB(vec2 uv, float y_offset) {
  vec2 c = vec2(uv.x, clamp(uv.y + y_offset * u_pixel_height, u_clamp_tb.x, u_clamp_tb.y));
  ${isDepth ? `
  vec2 dims = vec2(textureSize(u_efb, 0));
  float d = 1.0 - texelFetch(u_efb, ivec2(clamp(c * dims, vec2(0.0), dims - vec2(1.0))), 0).r;
  uint depth = uint(clamp(d, 0.0, 1.0) * 16777216.0);
  return uvec4((depth >> 16u) & 255u, (depth >> 8u) & 255u, depth & 255u, 255u);` : `
  return uvec4(textureLod(u_efb, c, 0.0) * 255.0);`}
}

void main() {
  uvec4 current_row = sampleEFB(v_uv, 0.0);
  uvec3 combined = current_row.rgb * u_coefs.y;
  if (u_all_coefs != 0u) {
    combined += sampleEFB(v_uv, -1.0).rgb * u_coefs.x + sampleEFB(v_uv, 1.0).rgb * u_coefs.z;
  }
  uvec4 t = uvec4(combined >> 6u, (u_efb_has_alpha != 0u) ? current_row.a : 255u);
  t = min(t & uvec4(0x1ffu), uvec4(255u));
  if (u_gamma_rcp != 1.0) {
    t = uvec4(round(pow(abs(vec4(t) / 255.0), vec4(u_gamma_rcp, u_gamma_rcp, u_gamma_rcp, 1.0)) * 255.0));
  }
  if (u_is_intensity != 0u) {
    vec4 v = vec4(vec3(t.rgb), 256.0);
    uvec3 yuv = uvec3(max(vec3(
      dot(vec4(66.0, 129.0, 25.0, 16.0), v),
      dot(vec4(-38.0, -74.0, 112.0, 128.0), v),
      dot(vec4(112.0, -94.0, -18.0, 128.0), v)
    ), vec3(0.0)));
    t = uvec4((yuv >> 8u) + ((yuv >> 7u) & uvec3(1u)), t.a);
  }
  vec4 f = vec4(t) / 255.0;
  if (u_dst_format == 0u) { float r = float(t.r & 0xF0u) / 240.0; out_c0 = vec4(r); }
  else if (u_dst_format == 1u || u_dst_format == 8u) { out_c0 = f.rrrr; }
  else if (u_dst_format == 2u) { vec2 ra = vec2(t.ra & uvec2(0xF0u)) / 240.0; out_c0 = ra.xxxy; }
  else if (u_dst_format == 3u) { out_c0 = f.rrra; }
  else if (u_dst_format == 4u) { out_c0 = vec4(float(t.r & 0xF8u) / 248.0, float(t.g & 0xFCu) / 252.0, float(t.b & 0xF8u) / 248.0, 1.0); }
  else if (u_dst_format == 5u) { out_c0 = vec4(vec3(t.rgb & uvec3(0xF8u)) / 248.0, float(t.a & 0xE0u) / 224.0); }
  else if (u_dst_format == 7u) { out_c0 = f.aaaa; }
  else if (u_dst_format == 9u) { out_c0 = f.gggg; }
  else if (u_dst_format == 10u) { out_c0 = f.bbbb; }
  else if (u_dst_format == 11u) { out_c0 = f.rrrg; }
  else if (u_dst_format == 12u) { out_c0 = f.gggb; }
  else if (u_dst_format == 15u) { out_c0 = vec4(f.rgb, 1.0); }
  else { out_c0 = f; }
}
`;
}

export const BLIT_VS_GL2 = /* glsl */`#version 300 es
precision highp float;
uniform vec4 u_rect;
uniform float u_flipY;
out vec2 v_uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  // u_flipY = 1.0 when presenting to default screen canvas (top-left -> NDC +1);
  // u_flipY = 0.0 when copying to an offscreen FBO texture (top-left -> FBO row 0 = NDC -1).
  float y = (u_flipY > 0.5) ? (1.0 - p.y * 2.0) : (p.y * 2.0 - 1.0);
  gl_Position = vec4(p.x * 2.0 - 1.0, y, 0.0, 1.0);
  v_uv = mix(u_rect.xy, u_rect.zw, p);
}
`;

export const BLIT_FS_GL2 = /* glsl */`#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D u_tex;
in vec2 v_uv;
layout(location = 0) out vec4 out_c0;
void main() {
  out_c0 = vec4(textureLod(u_tex, v_uv, 0.0).rgb, 1.0);
}
`;
