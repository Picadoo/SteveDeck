/**
 * 极轻量原生 WebGL1 3D 渲染器（零 Three.js / 零 TWEEN / 零 iframe）：
 *  - 渲染区块不透明层 + 半透明层（水/玻璃）+ 线性天空雾效
 *  - 渲染 MC 风格像素人偶（玩家真实皮肤/默认 Steve、敌对/友好生物、掉落物）+ 60fps 位置平滑插值 + 走路摆臂
 *  - 2D Overlay Canvas 绘制清晰玩家名牌（支持中文，不占 WebGL 纹理）
 *  - 第三人称自由 Orbit（阻尼 + 平滑跟随）与第一人称瞬切（0 流量、0 重载）
 *  - 自动帧率降质保护（帧时间超标自动降 DPR）
 */

export interface ViewerEntity {
  id: number | "self";
  kind: number; // 0=player, 1=hostile, 2=passive, 3=item, 4=other
  x: number;
  y: number;
  z: number;
  yaw: number;
  tx: number;
  ty: number;
  tz: number;
  tyaw: number;
  w: number;
  h: number;
  name: string;
  skinUrl?: string;
  walkPhase: number;
}

export interface PickedEntity {
  id: number;
  kind: number;
  name: string;
  x: number;
  y: number;
  z: number;
  dist: number;
  t: number;
}

export type SelectedTarget =
  | { type: "entity"; id: number }
  | { type: "block"; x: number; y: number; z: number }
  | null;

interface Ray3 {
  ox: number;
  oy: number;
  oz: number;
  dx: number;
  dy: number;
  dz: number;
}

interface GpuSection {
  oVbo: WebGLBuffer | null;
  oIbo: WebGLBuffer | null;
  oCount: number;
  tVbo: WebGLBuffer | null;
  tIbo: WebGLBuffer | null;
  tCount: number;
}

// ===== 轻量 4x4 列主序矩阵工具 =====
function mat4Perspective(out: Float32Array, fovy: number, aspect: number, near: number, far: number): void {
  const f = 1.0 / Math.tan(fovy / 2);
  const nf = 1 / (near - far);
  out.fill(0);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
}

function mat4LookAt(
  out: Float32Array,
  ex: number,
  ey: number,
  ez: number,
  cx: number,
  cy: number,
  cz: number,
): void {
  let zx = ex - cx;
  let zy = ey - cy;
  let zz = ez - cz;
  let len = Math.hypot(zx, zy, zz) || 1;
  zx /= len;
  zy /= len;
  zz /= len;

  // up = (0, 1, 0) => x = cross(up, z) = (zz, 0, -zx)
  let xx = zz;
  let xy = 0;
  let xz = -zx;
  len = Math.hypot(xx, xy, xz);
  if (len < 1e-5) {
    xx = 1;
    xy = 0;
    xz = 0;
  } else {
    xx /= len;
    xz /= len;
  }

  // y = cross(z, x)
  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  out[0] = xx;
  out[1] = yx;
  out[2] = zx;
  out[3] = 0;
  out[4] = xy;
  out[5] = yy;
  out[6] = zy;
  out[7] = 0;
  out[8] = xz;
  out[9] = yz;
  out[10] = zz;
  out[11] = 0;
  out[12] = -(xx * ex + xy * ey + xz * ez);
  out[13] = -(yx * ex + yy * ey + yz * ez);
  out[14] = -(zx * ex + zy * ey + zz * ez);
  out[15] = 1;
}

function mat4Multiply(out: Float32Array, a: Float32Array, b: Float32Array): void {
  for (let c = 0; c < 4; c++) {
    const c4 = c * 4;
    const b0 = b[c4];
    const b1 = b[c4 + 1];
    const b2 = b[c4 + 2];
    const b3 = b[c4 + 3];
    out[c4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[c4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[c4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[c4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
}

function mat4Invert(out: Float32Array, m: Float32Array): boolean {
  const m00 = m[0], m01 = m[1], m02 = m[2], m03 = m[3];
  const m10 = m[4], m11 = m[5], m12 = m[6], m13 = m[7];
  const m20 = m[8], m21 = m[9], m22 = m[10], m23 = m[11];
  const m30 = m[12], m31 = m[13], m32 = m[14], m33 = m[15];

  const b00 = m00 * m11 - m01 * m10;
  const b01 = m00 * m12 - m02 * m10;
  const b02 = m00 * m13 - m03 * m10;
  const b03 = m01 * m12 - m02 * m11;
  const b04 = m01 * m13 - m03 * m11;
  const b05 = m02 * m13 - m03 * m12;
  const b06 = m20 * m31 - m21 * m30;
  const b07 = m20 * m32 - m22 * m30;
  const b08 = m20 * m33 - m23 * m30;
  const b09 = m21 * m32 - m22 * m31;
  const b10 = m21 * m33 - m23 * m31;
  const b11 = m22 * m33 - m23 * m32;

  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det || !Number.isFinite(det)) return false;
  const invDet = 1 / det;

  out[0] = (m11 * b11 - m12 * b10 + m13 * b09) * invDet;
  out[1] = (m02 * b10 - m01 * b11 - m03 * b09) * invDet;
  out[2] = (m31 * b05 - m32 * b04 + m33 * b03) * invDet;
  out[3] = (m22 * b04 - m21 * b05 - m23 * b03) * invDet;
  out[4] = (m12 * b08 - m10 * b11 - m13 * b07) * invDet;
  out[5] = (m00 * b11 - m02 * b08 + m03 * b07) * invDet;
  out[6] = (m32 * b02 - m30 * b05 - m33 * b01) * invDet;
  out[7] = (m20 * b05 - m22 * b02 + m23 * b01) * invDet;
  out[8] = (m10 * b10 - m11 * b08 + m13 * b06) * invDet;
  out[9] = (m01 * b08 - m00 * b10 - m03 * b06) * invDet;
  out[10] = (m30 * b04 - m31 * b02 + m33 * b00) * invDet;
  out[11] = (m21 * b02 - m20 * b04 - m23 * b00) * invDet;
  out[12] = (m11 * b07 - m10 * b09 - m12 * b06) * invDet;
  out[13] = (m00 * b09 - m01 * b07 + m02 * b06) * invDet;
  out[14] = (m31 * b01 - m30 * b03 - m32 * b00) * invDet;
  out[15] = (m20 * b03 - m21 * b01 + m22 * b00) * invDet;
  return true;
}

function rayAabbT(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): number | null {
  const invX = dx !== 0 ? 1 / dx : 1e30;
  const invY = dy !== 0 ? 1 / dy : 1e30;
  const invZ = dz !== 0 ? 1 / dz : 1e30;

  const tx1 = (minX - ox) * invX;
  const tx2 = (maxX - ox) * invX;
  const ty1 = (minY - oy) * invY;
  const ty2 = (maxY - oy) * invY;
  const tz1 = (minZ - oz) * invZ;
  const tz2 = (maxZ - oz) * invZ;

  const tmin = Math.max(Math.min(tx1, tx2), Math.min(ty1, ty2), Math.min(tz1, tz2));
  const tmax = Math.min(Math.max(tx1, tx2), Math.max(ty1, ty2), Math.max(tz1, tz2));
  if (tmax < 0 || tmin > tmax) return null;
  return tmin > 0 ? tmin : 0;
}

function compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type);
  if (!s) throw new Error("createShader failed");
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error(`Shader compile error: ${info}`);
  }
  return s;
}

function createProgram(gl: WebGLRenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error("createProgram failed");
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(`Program link error: ${info}`);
  }
  return prog;
}

// ===== 着色器：世界方块 + 实体共用 =====
const VERT_SRC = `
attribute vec3 aPos;
attribute vec2 aUv;
attribute vec3 aCol;

uniform mat4 uVp;
uniform vec3 uCamPos;

varying vec2 vUv;
varying vec3 vCol;
varying float vDist;

void main() {
  vUv = aUv;
  vCol = aCol;
  vec3 d = aPos - uCamPos;
  vDist = length(d);
  gl_Position = uVp * vec4(aPos, 1.0);
}
`;

const FRAG_SRC = `
precision mediump float;

uniform sampler2D uTex;
uniform vec3 uFogColor;
uniform vec2 uFogRange;
uniform float uAlphaTest;
uniform float uGlobalAlpha;

varying vec2 vUv;
varying vec3 vCol;
varying float vDist;

void main() {
  vec4 tex = texture2D(uTex, vUv);
  if (tex.a < uAlphaTest) discard;
  vec3 col = tex.rgb * vCol;
  float fog = clamp((vDist - uFogRange.x) / max(1.0, uFogRange.y - uFogRange.x), 0.0, 1.0);
  col = mix(col, uFogColor, fog);
  gl_FragColor = vec4(col, tex.a * uGlobalAlpha);
}
`;

// 往动态实体缓冲里追加一个旋转后的彩色方盒（支持本地偏移 + Y 轴旋转）
function pushBox(
  verts: number[],
  indices: number[],
  cx: number,
  cy: number,
  cz: number,
  yaw: number,
  lx0: number,
  ly0: number,
  lz0: number,
  lx1: number,
  ly1: number,
  lz1: number,
  r: number,
  g: number,
  b: number,
  uvBox?: [number, number, number, number], // [u0, v0, u1, v1]
): void {
  const sin = Math.sin(yaw);
  const cos = Math.cos(yaw);
  const xf = (x: number, y: number, z: number): [number, number, number] => [
    cx + x * cos + z * sin,
    cy + y,
    cz - x * sin + z * cos,
  ];
  const u0 = uvBox ? uvBox[0] : 0.01;
  const v0 = uvBox ? uvBox[1] : 0.01;
  const u1 = uvBox ? uvBox[2] : 0.99;
  const v1 = uvBox ? uvBox[3] : 0.99;

  const faces: Array<[Array<[number, number, number]>, number]> = [
    // +Y
    [
      [
        [lx0, ly1, lz1],
        [lx1, ly1, lz1],
        [lx1, ly1, lz0],
        [lx0, ly1, lz0],
      ],
      1.0,
    ],
    // -Y
    [
      [
        [lx0, ly0, lz0],
        [lx1, ly0, lz0],
        [lx1, ly0, lz1],
        [lx0, ly0, lz1],
      ],
      0.55,
    ],
    // +Z
    [
      [
        [lx0, ly0, lz1],
        [lx1, ly0, lz1],
        [lx1, ly1, lz1],
        [lx0, ly1, lz1],
      ],
      0.85,
    ],
    // -Z (MC 实体正面朝 -Z)
    [
      [
        [lx1, ly0, lz0],
        [lx0, ly0, lz0],
        [lx0, ly1, lz0],
        [lx1, ly1, lz0],
      ],
      0.92,
    ],
    // +X
    [
      [
        [lx1, ly0, lz1],
        [lx1, ly0, lz0],
        [lx1, ly1, lz0],
        [lx1, ly1, lz1],
      ],
      0.72,
    ],
    // -X
    [
      [
        [lx0, ly0, lz0],
        [lx0, ly0, lz1],
        [lx0, ly1, lz1],
        [lx0, ly1, lz0],
      ],
      0.72,
    ],
  ];

  for (const [pts, sh] of faces) {
    const base = verts.length >> 3;
    const p0 = xf(pts[0][0], pts[0][1], pts[0][2]);
    const p1 = xf(pts[1][0], pts[1][1], pts[1][2]);
    const p2 = xf(pts[2][0], pts[2][1], pts[2][2]);
    const p3 = xf(pts[3][0], pts[3][1], pts[3][2]);
    const cr = r * sh;
    const cg = g * sh;
    const cb = b * sh;
    verts.push(
      p0[0], p0[1], p0[2], u0, v1, cr, cg, cb,
      p1[0], p1[1], p1[2], u1, v1, cr, cg, cb,
      p2[0], p2[1], p2[2], u1, v0, cr, cg, cb,
      p3[0], p3[1], p3[2], u0, v0, cr, cg, cb,
    );
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
}

const SKY_RGB: [number, number, number] = [0.58, 0.78, 0.96];
const QUALITY_STEPS = [1.0, 0.85, 0.7, 0.55];

export class LightWebGLRenderer {
  private canvas: HTMLCanvasElement;
  private labelCanvas: HTMLCanvasElement | null;
  private labelCtx: CanvasRenderingContext2D | null;
  private gl: WebGLRenderingContext;
  private prog: WebGLProgram;

  private aPos: number;
  private aUv: number;
  private aCol: number;
  private uVp: WebGLUniformLocation | null;
  private uCamPos: WebGLUniformLocation | null;
  private uTex: WebGLUniformLocation | null;
  private uFogColor: WebGLUniformLocation | null;
  private uFogRange: WebGLUniformLocation | null;
  private uAlphaTest: WebGLUniformLocation | null;
  private uGlobalAlpha: WebGLUniformLocation | null;

  private whiteTex: WebGLTexture;
  private atlasTex: WebGLTexture | null = null;
  private atlasLoaded = false;
  private flatColorMode = false;

  // 皮肤纹理缓存（url -> WebGLTexture）
  private skinTextures = new Map<string, WebGLTexture>();
  private skinLoading = new Set<string>();

  // 区块 GPU 缓冲
  private sections = new Map<string, GpuSection>();

  // 实体动态缓冲
  private dynVbo: WebGLBuffer;
  private dynIbo: WebGLBuffer;

  // 实体表
  private entities = new Map<number | "self", ViewerEntity>();

  // 相机状态
  firstPerson = false;
  viewDistance = 3;
  private selfPos = { x: 0, y: 64, z: 0, yaw: 0, pitch: 0 };
  private followTarget = { x: 0, y: 65.5, z: 0 };
  private hasInitPos = false;

  // 第三人称球坐标 Orbit
  private orbitYaw = 0;
  private orbitPitch = 0.34;
  private orbitDist = 5.5;
  private orbitYawVel = 0;
  private orbitPitchVel = 0;

  // 矩阵复用
  private projMat = new Float32Array(16);
  private viewMat = new Float32Array(16);
  private vpMat = new Float32Array(16);
  private invVpMat = new Float32Array(16);
  private camPosVec: [number, number, number] = [0, 64, 0];

  // 选中态与名牌点击区域（供触屏/鼠标拾取 NPC 与方块）
  private selectedTarget: SelectedTarget = null;
  private nameplateRects: Array<{ id: number; x0: number; y0: number; x1: number; y1: number; dist: number }> = [];

  // 帧循环与自动降质
  private rafId = 0;
  private destroyed = false;
  private lastTime = 0;
  private baseDpr = Math.min(window.devicePixelRatio || 1, 1.5);
  private qualityIdx = 0;
  private frameEma = 16;
  private lastAdjustAt = 0;
  private lastDownAt = 0;
  private onCamYaw?: (yaw: number) => void;
  private lastCamYawAt = 0;
  private lastCamYawVal = 999;

  constructor(canvas: HTMLCanvasElement, labelCanvas: HTMLCanvasElement | null, onCamYaw?: (yaw: number) => void) {
    this.canvas = canvas;
    this.labelCanvas = labelCanvas;
    this.labelCtx = labelCanvas ? labelCanvas.getContext("2d") : null;
    this.onCamYaw = onCamYaw;

    const gl =
      (canvas.getContext("webgl", {
        alpha: false,
        antialias: false,
        powerPreference: "high-performance",
      }) as WebGLRenderingContext | null) ||
      (canvas.getContext("experimental-webgl") as WebGLRenderingContext | null);
    if (!gl) throw new Error("浏览器不支持 WebGL");
    this.gl = gl;

    this.prog = createProgram(gl, VERT_SRC, FRAG_SRC);
    // biome-ignore lint/correctness/useHookAtTopLevel: WebGL API gl.useProgram，非 React Hook
    gl.useProgram(this.prog);

    this.aPos = gl.getAttribLocation(this.prog, "aPos");
    this.aUv = gl.getAttribLocation(this.prog, "aUv");
    this.aCol = gl.getAttribLocation(this.prog, "aCol");
    this.uVp = gl.getUniformLocation(this.prog, "uVp");
    this.uCamPos = gl.getUniformLocation(this.prog, "uCamPos");
    this.uTex = gl.getUniformLocation(this.prog, "uTex");
    this.uFogColor = gl.getUniformLocation(this.prog, "uFogColor");
    this.uFogRange = gl.getUniformLocation(this.prog, "uFogRange");
    this.uAlphaTest = gl.getUniformLocation(this.prog, "uAlphaTest");
    this.uGlobalAlpha = gl.getUniformLocation(this.prog, "uGlobalAlpha");

    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.clearColor(SKY_RGB[0], SKY_RGB[1], SKY_RGB[2], 1.0);

    // 1x1 白色兜底纹理（纯色模式 & 实体几何体共用）
    this.whiteTex = this.createTextureFromRgba(new Uint8Array([255, 255, 255, 255]), 1, 1);

    const dynVbo = gl.createBuffer();
    const dynIbo = gl.createBuffer();
    if (!dynVbo || !dynIbo) throw new Error("createBuffer failed");
    this.dynVbo = dynVbo;
    this.dynIbo = dynIbo;

    this.resize();
    this.lastTime = performance.now();
    this.loop(this.lastTime);
  }

  private createTextureFromRgba(rgba: Uint8Array, w: number, h: number): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  loadAtlas(url: string, fallbackUrl?: string): void {
    const loadImg = (src: string, canFallback: boolean) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        if (this.destroyed) return;
        const gl = this.gl;
        const tex = this.atlasTex || gl.createTexture()!;
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        this.atlasTex = tex;
        this.atlasLoaded = true;
      };
      img.onerror = () => {
        if (!this.destroyed && canFallback && fallbackUrl && fallbackUrl !== src) {
          loadImg(fallbackUrl, false);
        }
      };
      img.src = src;
    };
    loadImg(url, true);
  }

  private ensureSkin(url: string): WebGLTexture | null {
    const hit = this.skinTextures.get(url);
    if (hit) return hit;
    if (this.skinLoading.has(url)) return null;
    this.skinLoading.add(url);
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (this.destroyed) return;
      const gl = this.gl;
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.skinTextures.set(url, tex);
      this.skinLoading.delete(url);
    };
    img.onerror = () => {
      this.skinLoading.delete(url);
    };
    img.src = url;
    return null;
  }

  setFlatColorMode(v: boolean): void {
    this.flatColorMode = v;
  }

  resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const cssW = Math.max(1, Math.floor(rect.width));
    const cssH = Math.max(1, Math.floor(rect.height));
    const dpr = this.baseDpr * QUALITY_STEPS[this.qualityIdx];
    const w = Math.max(1, Math.floor(cssW * dpr));
    const h = Math.max(1, Math.floor(cssH * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.gl.viewport(0, 0, w, h);
    }
    if (this.labelCanvas && (this.labelCanvas.width !== cssW || this.labelCanvas.height !== cssH)) {
      this.labelCanvas.width = cssW;
      this.labelCanvas.height = cssH;
    }
  }

  // ===== 轨道相机控制接口 =====
  orbitBy(dx: number, dy: number): void {
    // 抓住世界拖：往左拖 dx<0 → 画面跟着往左转
    this.orbitYawVel = dx * 0.0075;
    this.orbitPitchVel = dy * 0.006;
    this.orbitYaw += this.orbitYawVel;
    this.orbitPitch = Math.max(-1.35, Math.min(1.42, this.orbitPitch + this.orbitPitchVel));
  }

  zoomBy(delta: number): void {
    this.orbitDist = Math.max(2.0, Math.min(48.0, this.orbitDist * Math.exp(delta * 0.0015)));
  }

  resetOrbit(): void {
    this.orbitYaw = this.selfPos.yaw;
    this.orbitPitch = 0.34;
    this.orbitDist = 5.5;
    this.orbitYawVel = 0;
    this.orbitPitchVel = 0;
  }

  // ===== 区块网格上传 =====
  uploadSection(
    key: string,
    opaqueVerts: Float32Array,
    opaqueIndices: Uint16Array,
    transVerts: Float32Array,
    transIndices: Uint16Array,
  ): void {
    if (this.destroyed) return;
    this.removeSection(key);
    const gl = this.gl;
    const rec: GpuSection = {
      oVbo: null,
      oIbo: null,
      oCount: opaqueIndices.length,
      tVbo: null,
      tIbo: null,
      tCount: transIndices.length,
    };
    if (opaqueIndices.length > 0) {
      rec.oVbo = gl.createBuffer();
      rec.oIbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, rec.oVbo);
      gl.bufferData(gl.ARRAY_BUFFER, opaqueVerts, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, rec.oIbo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, opaqueIndices, gl.STATIC_DRAW);
    }
    if (transIndices.length > 0) {
      rec.tVbo = gl.createBuffer();
      rec.tIbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, rec.tVbo);
      gl.bufferData(gl.ARRAY_BUFFER, transVerts, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, rec.tIbo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, transIndices, gl.STATIC_DRAW);
    }
    this.sections.set(key, rec);
  }

  removeSection(key: string): void {
    const old = this.sections.get(key);
    if (!old) return;
    const gl = this.gl;
    if (old.oVbo) gl.deleteBuffer(old.oVbo);
    if (old.oIbo) gl.deleteBuffer(old.oIbo);
    if (old.tVbo) gl.deleteBuffer(old.tVbo);
    if (old.tIbo) gl.deleteBuffer(old.tIbo);
    this.sections.delete(key);
  }

  getLoadedSectionKeys(): string[] {
    return Array.from(this.sections.keys());
  }

  clearWorld(): void {
    for (const k of Array.from(this.sections.keys())) this.removeSection(k);
    this.entities.clear();
    this.nameplateRects = [];
    this.hasInitPos = false;
  }

  setSelectedTarget(target: SelectedTarget): void {
    this.selectedTarget = target;
  }

  private rayFromNdc(ndcX: number, ndcY: number): Ray3 | null {
    if (!mat4Invert(this.invVpMat, this.vpMat)) return null;
    const m = this.invVpMat;
    // 反投影 far 平面点 (ndcX, ndcY, 1) 并与相机中心作差得到精确世界空间射线
    const w = m[3] * ndcX + m[7] * ndcY + m[11] + m[15];
    if (Math.abs(w) < 1e-6) return null;
    const fx = (m[0] * ndcX + m[4] * ndcY + m[8] + m[12]) / w;
    const fy = (m[1] * ndcX + m[5] * ndcY + m[9] + m[13]) / w;
    const fz = (m[2] * ndcX + m[6] * ndcY + m[10] + m[14]) / w;
    const [ox, oy, oz] = this.camPosVec;
    const dx = fx - ox;
    const dy = fy - oy;
    const dz = fz - oz;
    const len = Math.hypot(dx, dy, dz);
    if (!len || !Number.isFinite(len)) return null;
    return { ox, oy, oz, dx: dx / len, dy: dy / len, dz: dz / len };
  }

  screenToRay(clientX: number, clientY: number): Ray3 | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = 1 - ((clientY - rect.top) / rect.height) * 2;
    return this.rayFromNdc(ndcX, ndcY);
  }

  centerRay(): Ray3 | null {
    return this.rayFromNdc(0, 0);
  }

  getSelfPos(): { x: number; y: number; z: number } {
    const s = this.entities.get("self");
    return s ? { x: s.x, y: s.y, z: s.z } : { x: this.selfPos.x, y: this.selfPos.y, z: this.selfPos.z };
  }

  private entityDistFromSelf(e: ViewerEntity): number {
    const s = this.entities.get("self");
    const sx = s ? s.x : this.selfPos.x;
    const sy = s ? s.y : this.selfPos.y;
    const sz = s ? s.z : this.selfPos.z;
    return Math.round(Math.hypot(e.x - sx, e.y - sy, e.z - sz) * 10) / 10;
  }

  private pickEntityByRay(ray: Ray3, maxPickDist = 24): PickedEntity | null {
    let best: PickedEntity | null = null;
    for (const e of this.entities.values()) {
      if (e.id === "self" || typeof e.id !== "number") continue;
      const dist = this.entityDistFromSelf(e);
      if (e.kind === 3 && dist > 5) continue;
      // 触屏友好命中盒膨胀：随距离微扩，避免远距离点不中 NPC
      const pad = e.kind === 3 ? 0.08 : Math.max(0.22, dist * 0.02);
      const hw = Math.max(0.3, e.w * 0.5) + pad;
      const hh = Math.max(1.0, e.h) + pad * 0.6;
      const t = rayAabbT(
        ray.ox,
        ray.oy,
        ray.oz,
        ray.dx,
        ray.dy,
        ray.dz,
        e.x - hw,
        e.y - 0.1,
        e.z - hw,
        e.x + hw,
        e.y + hh,
        e.z + hw,
      );
      if (t !== null && t <= maxPickDist && (!best || t < best.t)) {
        best = { id: e.id, kind: e.kind, name: e.name, x: e.x, y: e.y, z: e.z, dist, t };
      }
    }
    return best;
  }

  pickEntityAt(clientX: number, clientY: number, maxPickDist = 24): PickedEntity | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const px = clientX - rect.left;
      const py = clientY - rect.top;
      // 优先命中名牌气泡（玩家直观点击头顶文字直接选中 NPC）
      let bestPlate: { id: number; dist: number } | null = null;
      for (const r of this.nameplateRects) {
        if (px >= r.x0 && px <= r.x1 && py >= r.y0 && py <= r.y1) {
          if (!bestPlate || r.dist < bestPlate.dist) bestPlate = r;
        }
      }
      if (bestPlate) {
        const e = this.entities.get(bestPlate.id);
        if (e && typeof e.id === "number") {
          const dist = this.entityDistFromSelf(e);
          if (dist <= maxPickDist) {
            return {
              id: e.id,
              kind: e.kind,
              name: e.name,
              x: e.x,
              y: e.y,
              z: e.z,
              dist,
              t: Math.max(0.1, dist - 0.5),
            };
          }
        }
      }
    }
    const ray = this.screenToRay(clientX, clientY);
    return ray ? this.pickEntityByRay(ray, maxPickDist) : null;
  }

  pickEntityCenter(maxPickDist = 24): PickedEntity | null {
    const ray = this.centerRay();
    return ray ? this.pickEntityByRay(ray, maxPickDist) : null;
  }

  // ===== 位姿 & 实体更新 =====
  updateSelf(x: number, y: number, z: number, yaw: number, pitch: number, username?: string, skinUrl?: string): void {
    this.selfPos.x = x;
    this.selfPos.y = y;
    this.selfPos.z = z;
    this.selfPos.yaw = yaw;
    this.selfPos.pitch = pitch;

    if (!this.hasInitPos) {
      this.hasInitPos = true;
      this.followTarget.x = x;
      this.followTarget.y = y + 1.5;
      this.followTarget.z = z;
      this.orbitYaw = yaw;
      this.orbitPitch = 0.34;
    }

    let selfEnt = this.entities.get("self");
    if (!selfEnt) {
      selfEnt = {
        id: "self",
        kind: 0,
        x,
        y,
        z,
        yaw,
        tx: x,
        ty: y,
        tz: z,
        tyaw: yaw,
        w: 0.6,
        h: 1.8,
        name: username || "",
        skinUrl,
        walkPhase: 0,
      };
      this.entities.set("self", selfEnt);
    } else {
      selfEnt.tx = x;
      selfEnt.ty = y;
      selfEnt.tz = z;
      selfEnt.tyaw = yaw;
      if (username) selfEnt.name = username;
      if (skinUrl) selfEnt.skinUrl = skinUrl;
    }
  }

  upsertEntity(
    id: number,
    kind: number,
    x: number,
    y: number,
    z: number,
    yaw: number,
    w: number,
    h: number,
    name: string,
    skinUrl?: string,
  ): void {
    const existing = this.entities.get(id);
    if (existing) {
      existing.tx = x;
      existing.ty = y;
      existing.tz = z;
      existing.tyaw = yaw;
      if (name) existing.name = name;
      if (skinUrl) existing.skinUrl = skinUrl;
      return;
    }
    this.entities.set(id, {
      id,
      kind,
      x,
      y,
      z,
      yaw,
      tx: x,
      ty: y,
      tz: z,
      tyaw: yaw,
      w,
      h,
      name,
      skinUrl,
      walkPhase: 0,
    });
  }

  moveEntity(id: number, x: number, y: number, z: number, yaw: number): void {
    const e = this.entities.get(id);
    if (!e) return;
    e.tx = x;
    e.ty = y;
    e.tz = z;
    e.tyaw = yaw;
  }

  removeEntity(id: number): void {
    this.entities.delete(id);
  }

  // ===== 主渲染循环 =====
  private loop = (now: number): void => {
    if (this.destroyed) return;
    this.rafId = requestAnimationFrame(this.loop);

    if (document.hidden) {
      this.lastTime = now;
      return;
    }

    const frameMs = now - this.lastTime;
    const dt = Math.min(Math.max(frameMs / 1000, 0.001), 0.2);
    this.lastTime = now;

    // 自动降质保护
    if (frameMs < 500) this.frameEma = this.frameEma * 0.94 + frameMs * 0.06;
    if (now - this.lastAdjustAt > 3000) {
      if (this.frameEma > 32 && this.qualityIdx < QUALITY_STEPS.length - 1) {
        this.qualityIdx++;
        this.lastAdjustAt = now;
        this.lastDownAt = now;
        this.resize();
      } else if (this.frameEma < 18 && this.qualityIdx > 0 && now - this.lastDownAt > 10000) {
        this.qualityIdx--;
        this.lastAdjustAt = now;
        this.resize();
      }
    }

    this.stepSimulation(dt, now);
    this.render();
  };

  private stepSimulation(dt: number, now: number): void {
    const smooth = 1 - Math.exp(-dt * 12);

    // 第三人称阻尼惯性
    if (!this.firstPerson) {
      const damp = Math.exp(-dt * 10);
      this.orbitYawVel *= damp;
      this.orbitPitchVel *= damp;
      if (Math.abs(this.orbitYawVel) > 1e-4) this.orbitYaw += this.orbitYawVel * dt * 25;
      if (Math.abs(this.orbitPitchVel) > 1e-4) {
        this.orbitPitch = Math.max(-1.35, Math.min(1.42, this.orbitPitch + this.orbitPitchVel * dt * 25));
      }
    }

    // 实体 60fps 平滑插值 + 行走摆腿相位
    for (const e of this.entities.values()) {
      const dx = e.tx - e.x;
      const dy = e.ty - e.y;
      const dz = e.tz - e.z;
      const dist = Math.hypot(dx, dy, dz);
      if (dist > 12) {
        // 传送瞬移不插值
        e.x = e.tx;
        e.y = e.ty;
        e.z = e.tz;
      } else {
        e.x += dx * smooth;
        e.y += dy * smooth;
        e.z += dz * smooth;
      }
      const horiz = Math.hypot(dx, dz);
      if (horiz > 0.015) {
        e.walkPhase += dt * 10;
      } else {
        e.walkPhase *= Math.exp(-dt * 8);
      }
      // 角度最短路径插值
      let da = (e.tyaw - e.yaw) % (Math.PI * 2);
      if (da > Math.PI) da -= Math.PI * 2;
      if (da < -Math.PI) da += Math.PI * 2;
      e.yaw += da * smooth;
    }

    // 相机跟随自身
    const selfEnt = this.entities.get("self");
    const targetX = selfEnt ? selfEnt.x : this.selfPos.x;
    const targetY = (selfEnt ? selfEnt.y : this.selfPos.y) + 1.5;
    const targetZ = selfEnt ? selfEnt.z : this.selfPos.z;
    const followAlpha = 1 - Math.exp(-dt * 9);
    this.followTarget.x += (targetX - this.followTarget.x) * followAlpha;
    this.followTarget.y += (targetY - this.followTarget.y) * followAlpha;
    this.followTarget.z += (targetZ - this.followTarget.z) * followAlpha;

    // 节流上报第三人称相机水平朝向（供桌面端 WASD 相对镜头操控）
    if (this.onCamYaw && !this.firstPerson) {
      const camYaw = Math.atan2(-Math.sin(this.orbitYaw), -Math.cos(this.orbitYaw));
      // orbitYaw 指向相机相对于目标的方向，镜头看目标即反方向，换算回 MC yaw = orbitYaw
      const mcYaw = Math.atan2(Math.sin(this.orbitYaw), Math.cos(this.orbitYaw));
      void camYaw;
      const changed = Math.abs(mcYaw - this.lastCamYawVal) >= 0.015;
      const elapsed = now - this.lastCamYawAt;
      if (changed ? elapsed >= 80 : elapsed >= 500) {
        this.lastCamYawAt = now;
        this.lastCamYawVal = mcYaw;
        this.onCamYaw(mcYaw);
      }
    }
  }

  private render(): void {
    const gl = this.gl;
    const w = this.canvas.width;
    const h = this.canvas.height;
    if (w <= 0 || h <= 0) return;

    // 计算相机位置与朝向
    let camX: number;
    let camY: number;
    let camZ: number;
    let lookX: number;
    let lookY: number;
    let lookZ: number;

    const selfEnt = this.entities.get("self");
    const sx = selfEnt ? selfEnt.x : this.selfPos.x;
    const sy = selfEnt ? selfEnt.y : this.selfPos.y;
    const sz = selfEnt ? selfEnt.z : this.selfPos.z;

    if (this.firstPerson) {
      camX = sx;
      camY = sy + 1.62;
      camZ = sz;
      const yaw = this.selfPos.yaw;
      const pitch = this.selfPos.pitch;
      const cp = Math.cos(pitch);
      lookX = camX - Math.sin(yaw) * cp;
      lookY = camY + Math.sin(pitch);
      lookZ = camZ - Math.cos(yaw) * cp;
    } else {
      lookX = this.followTarget.x;
      lookY = this.followTarget.y;
      lookZ = this.followTarget.z;
      const cp = Math.cos(this.orbitPitch);
      camX = lookX + Math.sin(this.orbitYaw) * cp * this.orbitDist;
      camY = lookY + Math.sin(this.orbitPitch) * this.orbitDist;
      camZ = lookZ + Math.cos(this.orbitYaw) * cp * this.orbitDist;
    }

    this.camPosVec[0] = camX;
    this.camPosVec[1] = camY;
    this.camPosVec[2] = camZ;

    const far = Math.max(64, this.viewDistance * 22 + 32);
    mat4Perspective(this.projMat, (72 * Math.PI) / 180, w / h, 0.1, far);
    mat4LookAt(this.viewMat, camX, camY, camZ, lookX, lookY, lookZ);
    mat4Multiply(this.vpMat, this.projMat, this.viewMat);

    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    // biome-ignore lint/correctness/useHookAtTopLevel: WebGL API gl.useProgram，非 React Hook
    gl.useProgram(this.prog);
    gl.uniformMatrix4fv(this.uVp, false, this.vpMat);
    gl.uniform3f(this.uCamPos, camX, camY, camZ);
    gl.uniform3f(this.uFogColor, SKY_RGB[0], SKY_RGB[1], SKY_RGB[2]);
    const fogEnd = Math.max(24, this.viewDistance * 16 + 4);
    gl.uniform2f(this.uFogRange, fogEnd * 0.62, fogEnd * 1.05);
    gl.uniform1i(this.uTex, 0);

    gl.activeTexture(gl.TEXTURE0);
    const blockTex = !this.flatColorMode && this.atlasLoaded && this.atlasTex ? this.atlasTex : this.whiteTex;
    gl.bindTexture(gl.TEXTURE_2D, blockTex);

    const bindAttribs = () => {
      gl.enableVertexAttribArray(this.aPos);
      gl.vertexAttribPointer(this.aPos, 3, gl.FLOAT, false, 32, 0);
      gl.enableVertexAttribArray(this.aUv);
      gl.vertexAttribPointer(this.aUv, 2, gl.FLOAT, false, 32, 12);
      gl.enableVertexAttribArray(this.aCol);
      gl.vertexAttribPointer(this.aCol, 3, gl.FLOAT, false, 32, 20);
    };

    // 1. 不透明 + 镂空方块 Pass
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.uniform1f(this.uAlphaTest, 0.25);
    gl.uniform1f(this.uGlobalAlpha, 1.0);

    for (const sec of this.sections.values()) {
      if (sec.oCount <= 0 || !sec.oVbo || !sec.oIbo) continue;
      gl.bindBuffer(gl.ARRAY_BUFFER, sec.oVbo);
      bindAttribs();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, sec.oIbo);
      gl.drawElements(gl.TRIANGLES, sec.oCount, gl.UNSIGNED_SHORT, 0);
    }

    // 2. 实体 Pass（像素人偶 + 真实玩家皮肤）
    this.renderEntities(bindAttribs);

    // 2.5 选中目标 3D 线框高亮（NPC / 实体 / 方块）
    this.renderSelectionBox(bindAttribs);

    // 3. 半透明方块 Pass（水、玻璃、冰）
    gl.bindTexture(gl.TEXTURE_2D, blockTex);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.uniform1f(this.uAlphaTest, 0.02);
    gl.uniform1f(this.uGlobalAlpha, 0.78);

    for (const sec of this.sections.values()) {
      if (sec.tCount <= 0 || !sec.tVbo || !sec.tIbo) continue;
      gl.bindBuffer(gl.ARRAY_BUFFER, sec.tVbo);
      bindAttribs();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, sec.tIbo);
      gl.drawElements(gl.TRIANGLES, sec.tCount, gl.UNSIGNED_SHORT, 0);
    }
    gl.depthMask(true);
    gl.disable(gl.BLEND);

    // 4. 2D 名牌浮层
    this.renderNameplates();
  }

  private renderEntities(bindAttribs: () => void): void {
    const gl = this.gl;
    const solidVerts: number[] = [];
    const solidIdx: number[] = [];
    const skinnedDraws: Array<{ tex: WebGLTexture; verts: number[]; idx: number[] }> = [];

    for (const e of this.entities.values()) {
      // 第一人称下不画自己，避免挡镜头
      if (e.id === "self" && this.firstPerson) continue;

      if (e.kind === 0) {
        // 玩家 / 机器人：经典 6 部件像素人偶 + 行走摆臂
        const swing = Math.sin(e.walkPhase) * 0.14;
        const skinTex = e.skinUrl ? this.ensureSkin(e.skinUrl) : null;
        if (skinTex) {
          const sv: number[] = [];
          const si: number[] = [];
          // 头 (8x8 at 8,8 / 64)
          pushBox(sv, si, e.x, e.y, e.z, e.yaw, -0.24, 1.32, -0.24, 0.24, 1.8, 0.24, 1, 1, 1, [0.125, 0.125, 0.25, 0.25]);
          // 身体 (20,20..28,32)
          pushBox(sv, si, e.x, e.y, e.z, e.yaw, -0.24, 0.68, -0.12, 0.24, 1.32, 0.12, 1, 1, 1, [0.3125, 0.3125, 0.4375, 0.5]);
          // 左/右臂 (44,20..48,32)
          pushBox(sv, si, e.x, e.y, e.z, e.yaw, -0.42, 0.7, -0.11 + swing, -0.24, 1.32, 0.11 + swing, 1, 1, 1, [0.6875, 0.3125, 0.75, 0.5]);
          pushBox(sv, si, e.x, e.y, e.z, e.yaw, 0.24, 0.7, -0.11 - swing, 0.42, 1.32, 0.11 - swing, 1, 1, 1, [0.6875, 0.3125, 0.75, 0.5]);
          // 左/右腿 (4,20..8,32)
          pushBox(sv, si, e.x, e.y, e.z, e.yaw, -0.22, 0.0, -0.11 - swing, -0.02, 0.68, 0.11 - swing, 1, 1, 1, [0.0625, 0.3125, 0.125, 0.5]);
          pushBox(sv, si, e.x, e.y, e.z, e.yaw, 0.02, 0.0, -0.11 + swing, 0.22, 0.68, 0.11 + swing, 1, 1, 1, [0.0625, 0.3125, 0.125, 0.5]);
          skinnedDraws.push({ tex: skinTex, verts: sv, idx: si });
        } else {
          // WebGL1 Uint16 索引安全上限：主城实体爆棚时不越界崩溃
          if ((solidVerts.length >> 3) + 144 >= 65000) continue;
          // 默认经典 Steve 配色（头肉色 + 蓝绿衣 + 靛蓝裤）
          const isSelf = e.id === "self";
          const shirtR = isSelf ? 0.16 : 0.22;
          const shirtG = isSelf ? 0.68 : 0.55;
          const shirtB = isSelf ? 0.74 : 0.85;
          pushBox(solidVerts, solidIdx, e.x, e.y, e.z, e.yaw, -0.24, 1.32, -0.24, 0.24, 1.8, 0.24, 0.84, 0.67, 0.54);
          pushBox(solidVerts, solidIdx, e.x, e.y, e.z, e.yaw, -0.24, 0.68, -0.12, 0.24, 1.32, 0.12, shirtR, shirtG, shirtB);
          pushBox(solidVerts, solidIdx, e.x, e.y, e.z, e.yaw, -0.42, 0.7, -0.11 + swing, -0.24, 1.32, 0.11 + swing, shirtR * 0.9, shirtG * 0.9, shirtB * 0.9);
          pushBox(solidVerts, solidIdx, e.x, e.y, e.z, e.yaw, 0.24, 0.7, -0.11 - swing, 0.42, 1.32, 0.11 - swing, shirtR * 0.9, shirtG * 0.9, shirtB * 0.9);
          pushBox(solidVerts, solidIdx, e.x, e.y, e.z, e.yaw, -0.22, 0.0, -0.11 - swing, -0.02, 0.68, 0.11 - swing, 0.24, 0.27, 0.56);
          pushBox(solidVerts, solidIdx, e.x, e.y, e.z, e.yaw, 0.02, 0.0, -0.11 + swing, 0.22, 0.68, 0.11 + swing, 0.24, 0.27, 0.56);
        }
      } else if (e.kind === 3) {
        if ((solidVerts.length >> 3) + 144 >= 65000) continue;
        // 掉落物：金色小立方体
        pushBox(solidVerts, solidIdx, e.x, e.y + 0.12, e.z, e.yaw, -0.14, 0, -0.14, 0.14, 0.28, 0.14, 0.98, 0.84, 0.28);
      } else {
        if ((solidVerts.length >> 3) + 144 >= 65000) continue;
        // 生物 / 其他实体按类别着色
        const hw = Math.max(0.2, Math.min(1.5, e.w * 0.5));
        const hh = Math.max(0.3, Math.min(3.5, e.h));
        let r = 0.75;
        let g = 0.75;
        let b = 0.8;
        if (e.kind === 1) {
          // 敌对生物：暗绿红警示色
          r = 0.42;
          g = 0.72;
          b = 0.36;
        } else if (e.kind === 2) {
          // 友好生物：暖白/米棕
          r = 0.92;
          g = 0.82;
          b = 0.74;
        }
        pushBox(solidVerts, solidIdx, e.x, e.y, e.z, e.yaw, -hw, 0, -hw, hw, hh, hw, r, g, b);
      }
    }

    if (solidIdx.length > 0) {
      gl.bindTexture(gl.TEXTURE_2D, this.whiteTex);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dynVbo);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(solidVerts), gl.DYNAMIC_DRAW);
      bindAttribs();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.dynIbo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(solidIdx), gl.DYNAMIC_DRAW);
      gl.drawElements(gl.TRIANGLES, solidIdx.length, gl.UNSIGNED_SHORT, 0);
    }

    for (const d of skinnedDraws) {
      gl.bindTexture(gl.TEXTURE_2D, d.tex);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dynVbo);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(d.verts), gl.DYNAMIC_DRAW);
      bindAttribs();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.dynIbo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(d.idx), gl.DYNAMIC_DRAW);
      gl.drawElements(gl.TRIANGLES, d.idx.length, gl.UNSIGNED_SHORT, 0);
    }
  }

  private renderSelectionBox(bindAttribs: () => void): void {
    const sel = this.selectedTarget;
    if (!sel) return;

    let x0 = 0, y0 = 0, z0 = 0, x1 = 0, y1 = 0, z1 = 0;
    if (sel.type === "block") {
      x0 = sel.x - 0.015;
      y0 = sel.y - 0.015;
      z0 = sel.z - 0.015;
      x1 = sel.x + 1.015;
      y1 = sel.y + 1.015;
      z1 = sel.z + 1.015;
    } else {
      const e = this.entities.get(sel.id);
      if (!e) return;
      const hw = Math.max(0.32, e.w * 0.5) + 0.06;
      const hh = Math.max(0.4, e.h) + 0.06;
      x0 = e.x - hw;
      y0 = e.y - 0.02;
      z0 = e.z - hw;
      x1 = e.x + hw;
      y1 = e.y + hh;
      z1 = e.z + hw;
    }

    const cr = 0.2, cg = 0.95, cb = 0.65;
    const pts: Array<[number, number, number]> = [
      // 底面 4 边
      [x0, y0, z0], [x1, y0, z0],
      [x1, y0, z0], [x1, y0, z1],
      [x1, y0, z1], [x0, y0, z1],
      [x0, y0, z1], [x0, y0, z0],
      // 顶面 4 边
      [x0, y1, z0], [x1, y1, z0],
      [x1, y1, z0], [x1, y1, z1],
      [x1, y1, z1], [x0, y1, z1],
      [x0, y1, z1], [x0, y1, z0],
      // 竖直 4 棱
      [x0, y0, z0], [x0, y1, z0],
      [x1, y0, z0], [x1, y1, z0],
      [x1, y0, z1], [x1, y1, z1],
      [x0, y0, z1], [x0, y1, z1],
    ];
    const verts = new Float32Array(pts.length * 8);
    for (let i = 0; i < pts.length; i++) {
      const off = i * 8;
      verts[off] = pts[i][0];
      verts[off + 1] = pts[i][1];
      verts[off + 2] = pts[i][2];
      verts[off + 3] = 0.5;
      verts[off + 4] = 0.5;
      verts[off + 5] = cr;
      verts[off + 6] = cg;
      verts[off + 7] = cb;
    }

    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.whiteTex);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynVbo);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW);
    bindAttribs();
    gl.drawArrays(gl.LINES, 0, pts.length);
  }

  private renderNameplates(): void {
    const ctx = this.labelCtx;
    const lc = this.labelCanvas;
    this.nameplateRects = [];
    if (!ctx || !lc) return;
    ctx.clearRect(0, 0, lc.width, lc.height);
    ctx.font = "600 11px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    const m = this.vpMat;
    for (const e of this.entities.values()) {
      if (!e.name || (e.id === "self" && this.firstPerson)) continue;
      const wx = e.x;
      const wy = e.y + e.h + 0.42;
      const wz = e.z;
      const cw = m[3] * wx + m[7] * wy + m[11] * wz + m[15];
      if (cw <= 0.1) continue;
      const cx = (m[0] * wx + m[4] * wy + m[8] * wz + m[12]) / cw;
      const cy = (m[1] * wx + m[5] * wy + m[9] * wz + m[13]) / cw;
      if (cx < -1.1 || cx > 1.1 || cy < -1.1 || cy > 1.1) continue;

      const sx = (cx * 0.5 + 0.5) * lc.width;
      const sy = (1 - (cy * 0.5 + 0.5)) * lc.height;
      const tw = ctx.measureText(e.name).width;
      const bw = tw + 12;
      const bh = 20;
      const x0 = sx - bw / 2;
      const y0 = sy - bh / 2;
      const isSelected = this.selectedTarget?.type === "entity" && e.id === this.selectedTarget.id;

      if (typeof e.id === "number") {
        this.nameplateRects.push({
          id: e.id,
          x0: x0 - 4,
          y0: y0 - 4,
          x1: x0 + bw + 4,
          y1: y0 + bh + 4,
          dist: cw,
        });
      }

      ctx.fillStyle = isSelected ? "rgba(6, 78, 59, 0.85)" : "rgba(0, 0, 0, 0.58)";
      ctx.fillRect(x0, y0, bw, bh);
      if (isSelected) {
        ctx.strokeStyle = "#34d399";
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x0, y0, bw, bh);
      }
      ctx.fillStyle = isSelected || e.id === "self" ? "#6ee7b7" : "#ffffff";
      ctx.fillText(e.name, sx, sy);
    }
  }

  dispose(): void {
    this.destroyed = true;
    cancelAnimationFrame(this.rafId);
    this.clearWorld();
    const gl = this.gl;
    gl.deleteBuffer(this.dynVbo);
    gl.deleteBuffer(this.dynIbo);
    gl.deleteTexture(this.whiteTex);
    if (this.atlasTex) gl.deleteTexture(this.atlasTex);
    for (const tex of this.skinTextures.values()) gl.deleteTexture(tex);
    this.skinTextures.clear();
    gl.deleteProgram(this.prog);
  }
}
