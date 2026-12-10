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

export interface MeshBatchInput {
  verts: Float32Array;
  indices: Uint16Array;
}

interface GpuBatch {
  vbo: WebGLBuffer;
  ibo: WebGLBuffer;
  count: number;
}

interface GpuSection {
  oBatches: GpuBatch[];
  tBatches: GpuBatch[];
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

const MAX_SKIN_TEXTURES = 64;
const SKIN_FAIL_COOLDOWN_MS = 60_000;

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

// 复用动态顶点/索引缓冲（实体渲染零每帧数组分配）
class DynMeshBuilder {
  verts = new Float32Array(1024 * 8);
  indices = new Uint16Array(1536 * 3);
  vCount = 0;
  iCount = 0;

  reset(): void {
    this.vCount = 0;
    this.iCount = 0;
  }

  ensure(addVerts: number, addIdx: number): void {
    const needV = (this.vCount + addVerts) * 8;
    if (needV > this.verts.length) {
      let nextLen = this.verts.length;
      while (nextLen < needV) nextLen *= 2;
      const next = new Float32Array(nextLen);
      next.set(this.verts.subarray(0, this.vCount * 8));
      this.verts = next;
    }
    const needI = this.iCount + addIdx;
    if (needI > this.indices.length) {
      let nextLen = this.indices.length;
      while (nextLen < needI) nextLen *= 2;
      const next = new Uint16Array(nextLen);
      next.set(this.indices.subarray(0, this.iCount));
      this.indices = next;
    }
  }

  vertsSubarray(): Float32Array {
    return this.verts.subarray(0, this.vCount * 8);
  }

  indicesSubarray(): Uint16Array {
    return this.indices.subarray(0, this.iCount);
  }
}

// 往动态实体缓冲里追加一个旋转后的彩色方盒（标量写入 TypedArray，零 GC 分配）
function pushBox(
  mesh: DynMeshBuilder,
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
  u0 = 0.01,
  v0 = 0.01,
  u1 = 0.99,
  v1 = 0.99,
): void {
  mesh.ensure(24, 36);
  const sin = Math.sin(yaw);
  const cos = Math.cos(yaw);
  const verts = mesh.verts;
  const indices = mesh.indices;
  let vBase = mesh.vCount;
  let vOff = vBase * 8;
  let iOff = mesh.iCount;

  const pushFace = (
    x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number,
    x2: number, y2: number, z2: number,
    x3: number, y3: number, z3: number,
    sh: number,
  ) => {
    const cr = r * sh;
    const cg = g * sh;
    const cb = b * sh;

    verts[vOff] = cx + x0 * cos + z0 * sin;
    verts[vOff + 1] = cy + y0;
    verts[vOff + 2] = cz - x0 * sin + z0 * cos;
    verts[vOff + 3] = u0;
    verts[vOff + 4] = v1;
    verts[vOff + 5] = cr;
    verts[vOff + 6] = cg;
    verts[vOff + 7] = cb;

    verts[vOff + 8] = cx + x1 * cos + z1 * sin;
    verts[vOff + 9] = cy + y1;
    verts[vOff + 10] = cz - x1 * sin + z1 * cos;
    verts[vOff + 11] = u1;
    verts[vOff + 12] = v1;
    verts[vOff + 13] = cr;
    verts[vOff + 14] = cg;
    verts[vOff + 15] = cb;

    verts[vOff + 16] = cx + x2 * cos + z2 * sin;
    verts[vOff + 17] = cy + y2;
    verts[vOff + 18] = cz - x2 * sin + z2 * cos;
    verts[vOff + 19] = u1;
    verts[vOff + 20] = v0;
    verts[vOff + 21] = cr;
    verts[vOff + 22] = cg;
    verts[vOff + 23] = cb;

    verts[vOff + 24] = cx + x3 * cos + z3 * sin;
    verts[vOff + 25] = cy + y3;
    verts[vOff + 26] = cz - x3 * sin + z3 * cos;
    verts[vOff + 27] = u0;
    verts[vOff + 28] = v0;
    verts[vOff + 29] = cr;
    verts[vOff + 30] = cg;
    verts[vOff + 31] = cb;

    indices[iOff] = vBase;
    indices[iOff + 1] = vBase + 1;
    indices[iOff + 2] = vBase + 2;
    indices[iOff + 3] = vBase;
    indices[iOff + 4] = vBase + 2;
    indices[iOff + 5] = vBase + 3;

    vBase += 4;
    vOff += 32;
    iOff += 6;
  };

  // +Y
  pushFace(lx0, ly1, lz1, lx1, ly1, lz1, lx1, ly1, lz0, lx0, ly1, lz0, 1.0);
  // -Y
  pushFace(lx0, ly0, lz0, lx1, ly0, lz0, lx1, ly0, lz1, lx0, ly0, lz1, 0.55);
  // +Z
  pushFace(lx0, ly0, lz1, lx1, ly0, lz1, lx1, ly1, lz1, lx0, ly1, lz1, 0.85);
  // -Z (MC 实体正面朝 -Z)
  pushFace(lx1, ly0, lz0, lx0, ly0, lz0, lx0, ly1, lz0, lx1, ly1, lz0, 0.92);
  // +X
  pushFace(lx1, ly0, lz1, lx1, ly0, lz0, lx1, ly1, lz0, lx1, ly1, lz1, 0.72);
  // -X
  pushFace(lx0, ly0, lz0, lx0, ly0, lz1, lx0, ly1, lz1, lx0, ly1, lz0, 0.72);

  mesh.vCount = vBase;
  mesh.iCount = iOff;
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

  // 皮肤纹理 LRU 缓存（url -> WebGLTexture）及失败退避记录（P1-14）
  private skinTextures = new Map<string, WebGLTexture>();
  private skinLoading = new Set<string>();
  private skinFailedUntil = new Map<string, number>();
  private worldGen = 0;

  // 区块 GPU 缓冲
  private sections = new Map<string, GpuSection>();

  // 实体动态缓冲与零分配构建器
  private dynVbo: WebGLBuffer;
  private dynIbo: WebGLBuffer;
  private solidMesh = new DynMeshBuilder();
  private skinMesh = new DynMeshBuilder();

  // 实体表
  private entities = new Map<number | "self", ViewerEntity>();

  // 相机与显示开关
  private _firstPerson = false;
  private _viewDistance = 3;
  private _showNameplates = true;
  private labelCssW = 1;
  private labelCssH = 1;
  private labelWidthCache = new Map<string, number>();
  private lastHadLabels = false;
  private selfPos = { x: 0, y: 64, z: 0, yaw: 0, pitch: 0 };
  private followTarget = { x: 0, y: 65.5, z: 0 };
  private hasInitPos = false;

  // 第三人称球坐标 Orbit
  private orbitYaw = 0;
  private orbitPitch = 0.34;
  private orbitDist = 5.5;
  private orbitYawVel = 0;
  private orbitPitchVel = 0;

  // 矩阵与视锥裁剪平面复用（6 面 * [a,b,c,d]）
  private projMat = new Float32Array(16);
  private viewMat = new Float32Array(16);
  private vpMat = new Float32Array(16);
  private invVpMat = new Float32Array(16);
  private frustum = new Float32Array(24);
  private camPosVec: [number, number, number] = [0, 64, 0];

  // 选中态与名牌点击区域（供触屏/鼠标拾取 NPC 与方块）
  private selectedTarget: SelectedTarget = null;
  private nameplateRects: Array<{ id: number; x0: number; y0: number; x1: number; y1: number; dist: number }> = [];

  // 帧循环、自动降质与静止降帧（挂机静止 1.5s 后自动降至 ~4fps，任意操作/实体包瞬回 60fps）
  private rafId = 0;
  private destroyed = false;
  private _paused = false;
  private lastTime = 0;
  private lastActiveAt = performance.now();
  private lastRenderAt = 0;
  private baseDpr = Math.min(window.devicePixelRatio || 1, 1.5);
  private qualityIdx = 0;
  private frameEma = 16;
  private lastAdjustAt = 0;
  private lastDownAt = 0;
  private onCamYaw?: (yaw: number) => void;
  private lastCamYawAt = 0;
  private lastCamYawVal = 999;

  get firstPerson(): boolean {
    return this._firstPerson;
  }
  set firstPerson(v: boolean) {
    if (this._firstPerson !== v) {
      this._firstPerson = v;
      this.markActive();
    }
  }
  get viewDistance(): number {
    return this._viewDistance;
  }
  set viewDistance(v: number) {
    if (this._viewDistance !== v) {
      this._viewDistance = v;
      this.markActive();
    }
  }
  get showNameplates(): boolean {
    return this._showNameplates;
  }
  set showNameplates(v: boolean) {
    if (this._showNameplates !== v) {
      this._showNameplates = v;
      this.markActive();
    }
  }

  private markActive(): void {
    this.lastActiveAt = performance.now();
  }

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
        this.markActive();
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

  private evictSkinsIfNeeded(): void {
    if (this.skinTextures.size < MAX_SKIN_TEXTURES) return;
    const gl = this.gl;
    const inUse = new Set<string>();
    for (const e of this.entities.values()) {
      if (e.skinUrl) inUse.add(e.skinUrl);
    }
    for (const [k, tex] of Array.from(this.skinTextures.entries())) {
      if (this.skinTextures.size < MAX_SKIN_TEXTURES) break;
      if (inUse.has(k)) continue;
      this.skinTextures.delete(k);
      gl.deleteTexture(tex);
    }
    // 极端场景（并发 >128 名不同皮肤玩家同屏）仍强制封顶淘汰最久未用纹理，防止 GPU 内存无限涨
    while (this.skinTextures.size >= MAX_SKIN_TEXTURES * 2) {
      const oldest = this.skinTextures.entries().next().value as [string, WebGLTexture] | undefined;
      if (!oldest) break;
      this.skinTextures.delete(oldest[0]);
      gl.deleteTexture(oldest[1]);
    }
  }

  private ensureSkin(url: string): WebGLTexture | null {
    const hit = this.skinTextures.get(url);
    if (hit) {
      // LRU：命中时刷新到末尾
      this.skinTextures.delete(url);
      this.skinTextures.set(url, hit);
      return hit;
    }
    const failUntil = this.skinFailedUntil.get(url);
    if (failUntil !== undefined) {
      if (Date.now() < failUntil) return null;
      this.skinFailedUntil.delete(url);
    }
    if (this.skinLoading.has(url)) return null;
    this.skinLoading.add(url);
    const gen = this.worldGen;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      this.skinLoading.delete(url);
      if (this.destroyed || gen !== this.worldGen) return;
      this.evictSkinsIfNeeded();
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
      this.markActive();
    };
    img.onerror = () => {
      this.skinLoading.delete(url);
      if (!this.destroyed && gen === this.worldGen) {
        this.skinFailedUntil.set(url, Date.now() + SKIN_FAIL_COOLDOWN_MS);
      }
    };
    img.src = url;
    return null;
  }

  setFlatColorMode(v: boolean): void {
    this.flatColorMode = v;
    this.markActive();
  }

  resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    // 切换标签页隐藏时容器宽高为 0，不能把画布压成 1x1 破坏现有帧缓冲
    if (rect.width < 2 || rect.height < 2) return;
    const cssW = Math.floor(rect.width);
    const cssH = Math.floor(rect.height);
    const dpr = this.baseDpr * QUALITY_STEPS[this.qualityIdx];
    const w = Math.max(1, Math.floor(cssW * dpr));
    const h = Math.max(1, Math.floor(cssH * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.gl.viewport(0, 0, w, h);
    }
    this.labelCssW = cssW;
    this.labelCssH = cssH;
    if (this.labelCanvas) {
      const labelDpr = Math.min(window.devicePixelRatio || 1, 2);
      const lw = Math.max(1, Math.floor(cssW * labelDpr));
      const lh = Math.max(1, Math.floor(cssH * labelDpr));
      if (this.labelCanvas.width !== lw || this.labelCanvas.height !== lh) {
        this.labelCanvas.width = lw;
        this.labelCanvas.height = lh;
      }
    }
    this.markActive();
  }

  // ===== 轨道相机控制接口 =====
  orbitBy(dx: number, dy: number): void {
    // 抓住世界拖：往左拖 dx<0 → 画面跟着往左转
    this.orbitYawVel = dx * 0.0075;
    this.orbitPitchVel = dy * 0.006;
    this.orbitYaw += this.orbitYawVel;
    this.orbitPitch = Math.max(-1.35, Math.min(1.42, this.orbitPitch + this.orbitPitchVel));
    this.markActive();
  }

  zoomBy(delta: number): void {
    this.orbitDist = Math.max(2.0, Math.min(48.0, this.orbitDist * Math.exp(delta * 0.0015)));
    this.markActive();
  }

  resetOrbit(): void {
    this.orbitYaw = this.selfPos.yaw;
    this.orbitPitch = 0.34;
    this.orbitDist = 5.5;
    this.orbitYawVel = 0;
    this.orbitPitchVel = 0;
    this.markActive();
  }

  // ===== 区块网格上传 =====
  uploadSection(
    key: string,
    opaqueVerts: Float32Array,
    opaqueIndices: Uint16Array,
    transVerts: Float32Array,
    transIndices: Uint16Array,
    extraOpaqueBatches?: MeshBatchInput[],
    extraTransBatches?: MeshBatchInput[],
  ): void {
    if (this.destroyed) return;
    this.removeSection(key);
    const gl = this.gl;
    const parts = key.split(",");
    const cx = Number(parts[0]);
    const sy = Number(parts[1]);
    const cz = Number(parts[2]);
    const hasBounds = Number.isFinite(cx) && Number.isFinite(sy) && Number.isFinite(cz);
    const minX = hasBounds ? cx * 16 : -1e6;
    const minY = hasBounds ? sy : -1e6;
    const minZ = hasBounds ? cz * 16 : -1e6;
    const pushBatch = (target: GpuBatch[], verts: Float32Array, indices: Uint16Array) => {
      if (indices.length <= 0 || verts.length <= 0) return;
      const vbo = gl.createBuffer();
      const ibo = gl.createBuffer();
      if (!vbo || !ibo) return;
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
      target.push({ vbo, ibo, count: indices.length });
    };
    const rec: GpuSection = {
      oBatches: [],
      tBatches: [],
      minX,
      minY,
      minZ,
      maxX: hasBounds ? minX + 16 : 1e6,
      maxY: hasBounds ? minY + 16 : 1e6,
      maxZ: hasBounds ? minZ + 16 : 1e6,
    };
    pushBatch(rec.oBatches, opaqueVerts, opaqueIndices);
    if (extraOpaqueBatches) {
      for (const b of extraOpaqueBatches) pushBatch(rec.oBatches, b.verts, b.indices);
    }
    pushBatch(rec.tBatches, transVerts, transIndices);
    if (extraTransBatches) {
      for (const b of extraTransBatches) pushBatch(rec.tBatches, b.verts, b.indices);
    }
    this.sections.set(key, rec);
    this.markActive();
  }

  removeSection(key: string): void {
    const old = this.sections.get(key);
    if (!old) return;
    const gl = this.gl;
    for (const b of old.oBatches) {
      gl.deleteBuffer(b.vbo);
      gl.deleteBuffer(b.ibo);
    }
    for (const b of old.tBatches) {
      gl.deleteBuffer(b.vbo);
      gl.deleteBuffer(b.ibo);
    }
    this.sections.delete(key);
    this.markActive();
  }

  getLoadedSectionKeys(): string[] {
    return Array.from(this.sections.keys());
  }

  clearWorld(): void {
    this.worldGen += 1;
    for (const k of Array.from(this.sections.keys())) this.removeSection(k);
    this.entities.clear();
    const gl = this.gl;
    for (const tex of this.skinTextures.values()) gl.deleteTexture(tex);
    this.skinTextures.clear();
    this.skinLoading.clear();
    this.skinFailedUntil.clear();
    this.nameplateRects = [];
    this.hasInitPos = false;
    this.markActive();
  }

  setSelectedTarget(target: SelectedTarget): void {
    this.selectedTarget = target;
    this.markActive();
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
    this.markActive();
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
      existing.w = w;
      existing.h = h;
      if (existing.kind !== kind) {
        existing.kind = kind;
        existing.name = name;
        existing.skinUrl = skinUrl;
      } else {
        if (name) existing.name = name;
        if (skinUrl) existing.skinUrl = skinUrl;
      }
      this.markActive();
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
    this.markActive();
  }

  moveEntity(id: number, x: number, y: number, z: number, yaw: number): void {
    const e = this.entities.get(id);
    if (!e) return;
    e.tx = x;
    e.ty = y;
    e.tz = z;
    e.tyaw = yaw;
    this.markActive();
  }

  getEntitySnapshot(id: number): {
    id: number;
    kind: number;
    name: string;
    x: number;
    y: number;
    z: number;
    dist: number;
  } | null {
    const e = this.entities.get(id);
    if (!e || typeof e.id !== "number") return null;
    const sp = this.getSelfPos();
    const x = e.tx;
    const y = e.ty;
    const z = e.tz;
    const dist = Math.round(Math.hypot(x - sp.x, y - sp.y, z - sp.z) * 10) / 10;
    return { id, kind: e.kind, name: e.name, x, y, z, dist };
  }

  removeEntity(id: number): void {
    if (this.entities.delete(id)) {
      this.markActive();
    }
  }

  setPaused(paused: boolean): void {
    if (this._paused === paused) return;
    this._paused = paused;
    if (paused) {
      if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = 0;
      }
      return;
    }
    this.resize();
    this.markActive();
    this.lastTime = performance.now();
    if (!this.destroyed && !this.rafId) {
      this.rafId = requestAnimationFrame(this.loop);
    }
  }

  // ===== 主渲染循环 =====
  private loop = (now: number): void => {
    if (this.destroyed || this._paused) {
      this.rafId = 0;
      return;
    }
    this.rafId = requestAnimationFrame(this.loop);

    if (document.hidden) {
      this.lastTime = now;
      return;
    }

    // 静止降帧：场景完全静止 1.5s 后主动降频至 ~4fps 省 GPU/电量；有交互或实体移动立即回 60fps
    const isIdle = now - this.lastActiveAt >= 1500;
    if (isIdle && now - this.lastRenderAt < 250) {
      this.lastTime = now;
      return;
    }
    this.lastRenderAt = now;

    const frameMs = now - this.lastTime;
    const dt = Math.min(Math.max(frameMs / 1000, 0.001), 0.2);
    this.lastTime = now;

    // 自动降质保护（仅在活跃帧统计帧耗时，避免空闲节流误触发降分辨率）
    if (!isIdle && frameMs < 500) this.frameEma = this.frameEma * 0.94 + frameMs * 0.06;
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
    let moved = false;

    // 第三人称阻尼惯性
    if (!this.firstPerson) {
      const damp = Math.exp(-dt * 10);
      this.orbitYawVel *= damp;
      this.orbitPitchVel *= damp;
      if (Math.abs(this.orbitYawVel) > 1e-4) {
        this.orbitYaw += this.orbitYawVel * dt * 25;
        moved = true;
      }
      if (Math.abs(this.orbitPitchVel) > 1e-4) {
        this.orbitPitch = Math.max(-1.35, Math.min(1.42, this.orbitPitch + this.orbitPitchVel * dt * 25));
        moved = true;
      }
    }

    // 实体 60fps 平滑插值 + 行走摆腿相位
    for (const e of this.entities.values()) {
      const dx = e.tx - e.x;
      const dy = e.ty - e.y;
      const dz = e.tz - e.z;
      const dist = Math.hypot(dx, dy, dz);
      if (dist > 0.002) moved = true;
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
        moved = true;
      } else {
        if (e.walkPhase > 0.01) moved = true;
        e.walkPhase *= Math.exp(-dt * 8);
      }
      // 角度最短路径插值
      let da = (e.tyaw - e.yaw) % (Math.PI * 2);
      if (da > Math.PI) da -= Math.PI * 2;
      if (da < -Math.PI) da += Math.PI * 2;
      if (Math.abs(da) > 0.002) moved = true;
      e.yaw += da * smooth;
    }

    // 相机跟随自身
    const selfEnt = this.entities.get("self");
    const targetX = selfEnt ? selfEnt.x : this.selfPos.x;
    const targetY = (selfEnt ? selfEnt.y : this.selfPos.y) + 1.5;
    const targetZ = selfEnt ? selfEnt.z : this.selfPos.z;
    const followAlpha = 1 - Math.exp(-dt * 9);
    const fx = targetX - this.followTarget.x;
    const fy = targetY - this.followTarget.y;
    const fz = targetZ - this.followTarget.z;
    if (Math.abs(fx) > 0.002 || Math.abs(fy) > 0.002 || Math.abs(fz) > 0.002) moved = true;
    this.followTarget.x += fx * followAlpha;
    this.followTarget.y += fy * followAlpha;
    this.followTarget.z += fz * followAlpha;

    if (moved) this.markActive();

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

  private extractFrustumPlanes(): void {
    const m = this.vpMat;
    const f = this.frustum;
    // Left: row3 + row0
    f[0] = m[3] + m[0];
    f[1] = m[7] + m[4];
    f[2] = m[11] + m[8];
    f[3] = m[15] + m[12];
    // Right: row3 - row0
    f[4] = m[3] - m[0];
    f[5] = m[7] - m[4];
    f[6] = m[11] - m[8];
    f[7] = m[15] - m[12];
    // Bottom: row3 + row1
    f[8] = m[3] + m[1];
    f[9] = m[7] + m[5];
    f[10] = m[11] + m[9];
    f[11] = m[15] + m[13];
    // Top: row3 - row1
    f[12] = m[3] - m[1];
    f[13] = m[7] - m[5];
    f[14] = m[11] - m[9];
    f[15] = m[15] - m[13];
    // Near: row3 + row2
    f[16] = m[3] + m[2];
    f[17] = m[7] + m[6];
    f[18] = m[11] + m[10];
    f[19] = m[15] + m[14];
    // Far: row3 - row2
    f[20] = m[3] - m[2];
    f[21] = m[7] - m[6];
    f[22] = m[11] - m[10];
    f[23] = m[15] - m[14];
  }

  private isSectionVisible(
    sec: GpuSection,
    camX: number,
    camY: number,
    camZ: number,
    maxRangeSq: number,
  ): boolean {
    const dx = (sec.minX + sec.maxX) * 0.5 - camX;
    const dy = (sec.minY + sec.maxY) * 0.5 - camY;
    const dz = (sec.minZ + sec.maxZ) * 0.5 - camZ;
    if (dx * dx + dy * dy + dz * dz > maxRangeSq) return false;

    const f = this.frustum;
    for (let i = 0; i < 24; i += 4) {
      const a = f[i];
      const b = f[i + 1];
      const c = f[i + 2];
      const px = a >= 0 ? sec.maxX : sec.minX;
      const py = b >= 0 ? sec.maxY : sec.minY;
      const pz = c >= 0 ? sec.maxZ : sec.minZ;
      if (a * px + b * py + c * pz + f[i + 3] < 0) return false;
    }
    return true;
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
    this.extractFrustumPlanes();

    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    // biome-ignore lint/correctness/useHookAtTopLevel: WebGL API gl.useProgram，非 React Hook
    gl.useProgram(this.prog);
    gl.uniformMatrix4fv(this.uVp, false, this.vpMat);
    gl.uniform3f(this.uCamPos, camX, camY, camZ);
    gl.uniform3f(this.uFogColor, SKY_RGB[0], SKY_RGB[1], SKY_RGB[2]);
    const fogEnd = Math.max(24, this.viewDistance * 16 + 4);
    const maxRangeSq = (fogEnd * 1.05 + 15) ** 2;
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

    // 1. 不透明 + 镂空方块 Pass（带视锥与雾距裁剪）
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.uniform1f(this.uAlphaTest, 0.25);
    gl.uniform1f(this.uGlobalAlpha, 1.0);

    for (const sec of this.sections.values()) {
      if (sec.oBatches.length === 0) continue;
      if (!this.isSectionVisible(sec, camX, camY, camZ, maxRangeSq)) continue;
      for (const b of sec.oBatches) {
        gl.bindBuffer(gl.ARRAY_BUFFER, b.vbo);
        bindAttribs();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b.ibo);
        gl.drawElements(gl.TRIANGLES, b.count, gl.UNSIGNED_SHORT, 0);
      }
    }

    // 2. 实体 Pass（像素人偶 + 真实玩家皮肤）
    this.renderEntities(bindAttribs);

    // 2.5 选中目标 3D 线框高亮（NPC / 实体 / 方块）
    this.renderSelectionBox(bindAttribs);

    // 3. 半透明方块 Pass（水、玻璃、冰，同样走视锥与雾距裁剪）
    gl.bindTexture(gl.TEXTURE_2D, blockTex);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.uniform1f(this.uAlphaTest, 0.02);
    gl.uniform1f(this.uGlobalAlpha, 0.78);

    for (const sec of this.sections.values()) {
      if (sec.tBatches.length === 0) continue;
      if (!this.isSectionVisible(sec, camX, camY, camZ, maxRangeSq)) continue;
      for (const b of sec.tBatches) {
        gl.bindBuffer(gl.ARRAY_BUFFER, b.vbo);
        bindAttribs();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b.ibo);
        gl.drawElements(gl.TRIANGLES, b.count, gl.UNSIGNED_SHORT, 0);
      }
    }
    gl.depthMask(true);
    gl.disable(gl.BLEND);

    // 4. 2D 名牌浮层
    this.renderNameplates();
  }

  private renderEntities(bindAttribs: () => void): void {
    const gl = this.gl;
    const solidMesh = this.solidMesh;
    const skinMesh = this.skinMesh;
    solidMesh.reset();

    for (const e of this.entities.values()) {
      // 第一人称下不画自己，避免挡镜头
      if (e.id === "self" && this.firstPerson) continue;

      if (e.kind === 0) {
        // 玩家 / 机器人：经典 6 部件像素人偶 + 行走摆臂
        const swing = Math.sin(e.walkPhase) * 0.14;
        const skinTex = e.skinUrl ? this.ensureSkin(e.skinUrl) : null;
        if (skinTex) {
          skinMesh.reset();
          // 头 (8x8 at 8,8 / 64)
          pushBox(skinMesh, e.x, e.y, e.z, e.yaw, -0.24, 1.32, -0.24, 0.24, 1.8, 0.24, 1, 1, 1, 0.125, 0.125, 0.25, 0.25);
          // 身体 (20,20..28,32)
          pushBox(skinMesh, e.x, e.y, e.z, e.yaw, -0.24, 0.68, -0.12, 0.24, 1.32, 0.12, 1, 1, 1, 0.3125, 0.3125, 0.4375, 0.5);
          // 左/右臂 (44,20..48,32)
          pushBox(skinMesh, e.x, e.y, e.z, e.yaw, -0.42, 0.7, -0.11 + swing, -0.24, 1.32, 0.11 + swing, 1, 1, 1, 0.6875, 0.3125, 0.75, 0.5);
          pushBox(skinMesh, e.x, e.y, e.z, e.yaw, 0.24, 0.7, -0.11 - swing, 0.42, 1.32, 0.11 - swing, 1, 1, 1, 0.6875, 0.3125, 0.75, 0.5);
          // 左/右腿 (4,20..8,32)
          pushBox(skinMesh, e.x, e.y, e.z, e.yaw, -0.22, 0.0, -0.11 - swing, -0.02, 0.68, 0.11 - swing, 1, 1, 1, 0.0625, 0.3125, 0.125, 0.5);
          pushBox(skinMesh, e.x, e.y, e.z, e.yaw, 0.02, 0.0, -0.11 + swing, 0.22, 0.68, 0.11 + swing, 1, 1, 1, 0.0625, 0.3125, 0.125, 0.5);

          gl.bindTexture(gl.TEXTURE_2D, skinTex);
          gl.bindBuffer(gl.ARRAY_BUFFER, this.dynVbo);
          gl.bufferData(gl.ARRAY_BUFFER, skinMesh.vertsSubarray(), gl.DYNAMIC_DRAW);
          bindAttribs();
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.dynIbo);
          gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, skinMesh.indicesSubarray(), gl.DYNAMIC_DRAW);
          gl.drawElements(gl.TRIANGLES, skinMesh.iCount, gl.UNSIGNED_SHORT, 0);
        } else {
          // WebGL1 Uint16 索引安全上限：主城实体爆棚时不越界崩溃
          if (solidMesh.vCount + 144 >= 65000) continue;
          // 默认经典 Steve 配色（头肉色 + 蓝绿衣 + 靛蓝裤）
          const isSelf = e.id === "self";
          const shirtR = isSelf ? 0.16 : 0.22;
          const shirtG = isSelf ? 0.68 : 0.55;
          const shirtB = isSelf ? 0.74 : 0.85;
          pushBox(solidMesh, e.x, e.y, e.z, e.yaw, -0.24, 1.32, -0.24, 0.24, 1.8, 0.24, 0.84, 0.67, 0.54);
          pushBox(solidMesh, e.x, e.y, e.z, e.yaw, -0.24, 0.68, -0.12, 0.24, 1.32, 0.12, shirtR, shirtG, shirtB);
          pushBox(solidMesh, e.x, e.y, e.z, e.yaw, -0.42, 0.7, -0.11 + swing, -0.24, 1.32, 0.11 + swing, shirtR * 0.9, shirtG * 0.9, shirtB * 0.9);
          pushBox(solidMesh, e.x, e.y, e.z, e.yaw, 0.24, 0.7, -0.11 - swing, 0.42, 1.32, 0.11 - swing, shirtR * 0.9, shirtG * 0.9, shirtB * 0.9);
          pushBox(solidMesh, e.x, e.y, e.z, e.yaw, -0.22, 0.0, -0.11 - swing, -0.02, 0.68, 0.11 - swing, 0.24, 0.27, 0.56);
          pushBox(solidMesh, e.x, e.y, e.z, e.yaw, 0.02, 0.0, -0.11 + swing, 0.22, 0.68, 0.11 + swing, 0.24, 0.27, 0.56);
        }
      } else if (e.kind === 3) {
        if (solidMesh.vCount + 144 >= 65000) continue;
        // 掉落物：金色小立方体
        pushBox(solidMesh, e.x, e.y + 0.12, e.z, e.yaw, -0.14, 0, -0.14, 0.14, 0.28, 0.14, 0.98, 0.84, 0.28);
      } else {
        if (solidMesh.vCount + 144 >= 65000) continue;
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
        pushBox(solidMesh, e.x, e.y, e.z, e.yaw, -hw, 0, -hw, hw, hh, hw, r, g, b);
      }
    }

    if (solidMesh.iCount > 0) {
      gl.bindTexture(gl.TEXTURE_2D, this.whiteTex);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dynVbo);
      gl.bufferData(gl.ARRAY_BUFFER, solidMesh.vertsSubarray(), gl.DYNAMIC_DRAW);
      bindAttribs();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.dynIbo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, solidMesh.indicesSubarray(), gl.DYNAMIC_DRAW);
      gl.drawElements(gl.TRIANGLES, solidMesh.iCount, gl.UNSIGNED_SHORT, 0);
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
    if (
      lc.clientWidth > 0 &&
      lc.clientHeight > 0 &&
      (Math.floor(lc.clientWidth) !== this.labelCssW || Math.floor(lc.clientHeight) !== this.labelCssH)
    ) {
      this.resize();
    }
    const cssW = this.labelCssW;
    const cssH = this.labelCssH;
    const labelDpr = cssW > 0 ? lc.width / cssW : 1;

    const m = this.vpMat;
    const items: Array<{
      id: number | "self";
      kind: number;
      text: string;
      sx: number;
      sy: number;
      cw: number;
      isSelected: boolean;
    }> = [];

    for (const e of this.entities.values()) {
      if (!e.name || (e.id === "self" && this.firstPerson)) continue;
      const isSelected = this.selectedTarget?.type === "entity" && e.id === this.selectedTarget.id;
      if (!this.showNameplates && !isSelected) continue;

      const wx = e.x;
      const wy = e.y + e.h + 0.42;
      const wz = e.z;
      const cw = m[3] * wx + m[7] * wy + m[11] * wz + m[15];
      if (cw <= 0.1) continue;
      const cx = (m[0] * wx + m[4] * wy + m[8] * wz + m[12]) / cw;
      const cy = (m[1] * wx + m[5] * wy + m[9] * wz + m[13]) / cw;
      if (cx < -1.1 || cx > 1.1 || cy < -1.1 || cy > 1.1) continue;

      const sx = (cx * 0.5 + 0.5) * cssW;
      const sy = (1 - (cy * 0.5 + 0.5)) * cssH;
      const text = isSelected ? `${e.name} · ${this.entityDistFromSelf(e)}m` : e.name;
      items.push({ id: e.id, kind: e.kind, text, sx, sy, cw, isSelected });
    }

    ctx.setTransform(labelDpr, 0, 0, labelDpr, 0, 0);
    if (items.length === 0) {
      if (this.lastHadLabels) {
        ctx.clearRect(0, 0, cssW, cssH);
        this.lastHadLabels = false;
      }
      return;
    }
    this.lastHadLabels = true;
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.font = "600 11px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    // 由远到近绘制：近处名牌与选中目标自动压在远处之上
    items.sort((a, b) => b.cw - a.cw);

    for (const item of items) {
      let tw = this.labelWidthCache.get(item.text);
      if (tw === undefined) {
        tw = ctx.measureText(item.text).width;
        if (this.labelWidthCache.size >= 256) {
          const oldest = this.labelWidthCache.keys().next().value;
          if (oldest !== undefined) this.labelWidthCache.delete(oldest);
        }
        this.labelWidthCache.set(item.text, tw);
      }
      const bw = tw + 12;
      const bh = 20;
      const x0 = item.sx - bw / 2;
      const y0 = item.sy - bh / 2;

      if (typeof item.id === "number") {
        this.nameplateRects.push({
          id: item.id,
          x0: x0 - 4,
          y0: y0 - 4,
          x1: x0 + bw + 4,
          y1: y0 + bh + 4,
          dist: item.cw,
        });
      }

      const alpha = item.isSelected ? 1 : Math.max(0.76, Math.min(1, 1.12 - item.cw / 95));
      ctx.globalAlpha = alpha;
      ctx.fillStyle = item.isSelected ? "rgba(6, 78, 59, 0.88)" : "rgba(0, 0, 0, 0.62)";
      ctx.fillRect(x0, y0, bw, bh);
      if (item.isSelected) {
        ctx.strokeStyle = "#34d399";
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x0, y0, bw, bh);
      }
      ctx.fillStyle =
        item.isSelected || item.id === "self"
          ? "#6ee7b7"
          : item.kind === 1
            ? "#fca5a5"
            : item.kind === 2
              ? "#fde68a"
              : "#ffffff";
      ctx.fillText(item.text, item.sx, item.sy);
    }
    ctx.globalAlpha = 1;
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
