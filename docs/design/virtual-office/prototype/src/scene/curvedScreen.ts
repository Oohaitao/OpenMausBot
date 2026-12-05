import * as THREE from 'three';
import type { AgentState, Candle, OfficeSnapshot } from '../officeState';
import { getEffectiveVisualState } from '../officeState';

export interface CurvedSurfaceOptions {
  radius: number;
  arcAngle: number;
  height: number;
  segmentsX: number;
  concaveTowardFront?: boolean; // true = wraps around hall back wall (mega screen), false = bows forward (agent console)
  flipU?: boolean;
  normalOffset?: number;
}

/**
 * Generates a smooth cylindrical curved patch BufferGeometry.
 * - concaveTowardFront = false (agent workstation): apex at z=0, edges curve toward -Z (around robot). FrontSide faces +Z.
 * - concaveTowardFront = true (panoramic mega-wall): apex at z=-radius, edges wrap forward toward +Z. FrontSide faces +Z (inward).
 */
export function createCurvedSurfaceGeometry(opts: CurvedSurfaceOptions): THREE.BufferGeometry {
  const {
    radius,
    arcAngle,
    height,
    segmentsX,
    concaveTowardFront = false,
    flipU = false,
    normalOffset = 0,
  } = opts;

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const halfH = height / 2;

  for (let i = 0; i <= segmentsX; i++) {
    const t = i / segmentsX;
    const theta = (t - 0.5) * arcAngle;
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);

    let x: number;
    let z: number;
    let nx: number;
    let nz: number;

    if (concaveTowardFront) {
      // Mega-wall curving around the hall; inward normal faces (+Z, toward origin)
      nx = -sinT;
      nz = cosT;
      x = radius * sinT + nx * normalOffset;
      z = -radius * cosT + nz * normalOffset;
    } else {
      // Workstation glass curving gently around robot; outward normal faces +Z (viewer)
      nx = sinT;
      nz = cosT;
      x = radius * sinT + nx * normalOffset;
      z = radius * (cosT - 1) + nz * normalOffset;
    }

    const u = flipU ? 1 - t : t;

    // bottom vertex
    positions.push(x, -halfH, z);
    normals.push(nx, 0, nz);
    uvs.push(u, 0);

    // top vertex
    positions.push(x, halfH, z);
    normals.push(nx, 0, nz);
    uvs.push(u, 1);
  }

  for (let i = 0; i < segmentsX; i++) {
    const bl = i * 2;
    const tl = bl + 1;
    const br = bl + 2;
    const tr = bl + 3;
    indices.push(bl, br, tl);
    indices.push(br, tr, tl);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  return geo;
}

const GLASS_VERT = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vViewDirW;

  void main() {
    vUv = uv;
    vec4 worldPos = modelMatrix * vec4(position, 1.0);
    vNormalW = normalize(mat3(modelMatrix) * normal);
    vViewDirW = normalize(cameraPosition - worldPos.xyz);
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const GLASS_FRAG = /* glsl */ `
  uniform vec3 uTint;
  uniform vec3 uAccent;
  uniform float uOpacity;
  uniform float uCornerRadius;
  uniform float uAspect;
  uniform float uHover;
  uniform float uSelected;
  uniform float uTouchTime;
  uniform vec2 uTouchUv;

  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vViewDirW;

  float roundedBoxSDF(vec2 p, vec2 b, float r) {
    vec2 q = abs(p) - b + vec2(r);
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
  }

  void main() {
    vec2 centered = (vUv - 0.5) * vec2(uAspect, 1.0);
    vec2 halfSize = vec2(uAspect * 0.5, 0.5);
    float d = roundedBoxSDF(centered, halfSize, uCornerRadius);
    if (d > 0.0) discard;

    // Soft feathered outer silhouette
    float edgeMask = 1.0 - smoothstep(-0.012, 0.0, d);
    // Delicate glass edge sheen (no thick frame)
    float rim = smoothstep(-0.022, -0.002, d) * edgeMask;

    // Subtle studio grazing reflection
    vec3 N = gl_FrontFacing ? normalize(vNormalW) : -normalize(vNormalW);
    float fresnel = pow(1.0 - clamp(abs(dot(N, normalize(vViewDirW))), 0.0, 1.0), 2.4);

    // Gentle top-to-bottom atmospheric glass gradient
    float sheen = smoothstep(0.15, 0.95, vUv.y) * 0.08 + smoothstep(0.0, 0.3, 1.0 - abs(vUv.x - 0.35)) * 0.04;

    vec3 col = mix(uTint, uAccent, 0.14 + uSelected * 0.18 + uHover * 0.12);
    col += vec3(0.45, 0.68, 0.95) * (fresnel * 0.28 + sheen);
    col += mix(vec3(0.62, 0.82, 1.0), uAccent, 0.45) * rim * (0.34 + uHover * 0.25 + uSelected * 0.42);

    float alpha = (uOpacity + fresnel * 0.12 + rim * (0.24 + uSelected * 0.25 + uHover * 0.14)) * edgeMask;

    // Touch ripple when robot taps screen
    if (uTouchTime > 0.0 && uTouchTime < 1.0) {
      vec2 diff = (vUv - uTouchUv) * vec2(uAspect, 1.0);
      float dist = length(diff);
      float ringRadius = uTouchTime * 0.36;
      float ring = exp(-pow((dist - ringRadius) * 26.0, 2.0)) * (1.0 - uTouchTime);
      col += mix(vec3(0.85, 0.96, 1.0), uAccent, 0.6) * ring * 0.95;
      alpha += ring * 0.48;
    }

    gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.72));
  }
`;

export interface CurvedGlassRig {
  group: THREE.Group;
  glassMesh: THREE.Mesh;
  frontContentMesh: THREE.Mesh;
  backContentMesh?: THREE.Mesh;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  texture: THREE.CanvasTexture;
  glassMaterial: THREE.ShaderMaterial;
  dispose: () => void;
}

export function createCurvedGlassRig(opts: {
  radius: number;
  arcAngle: number;
  height: number;
  segmentsX: number;
  canvasWidth: number;
  canvasHeight: number;
  concaveTowardFront?: boolean;
  dualSidedReadable?: boolean;
  tintHex?: string;
  accentHex?: string;
  glassOpacity?: number;
  cornerRadius?: number;
  renderOrderBase?: number;
  userData?: Record<string, unknown>;
}): CurvedGlassRig {
  const {
    radius,
    arcAngle,
    height,
    segmentsX,
    canvasWidth,
    canvasHeight,
    concaveTowardFront = false,
    dualSidedReadable = false,
    tintHex = '#102033',
    accentHex = '#60C9FF',
    glassOpacity = 0.16,
    cornerRadius = 0.065,
    renderOrderBase = 10,
    userData = {},
  } = opts;

  const group = new THREE.Group();
  const arcLen = radius * arcAngle;
  const aspect = arcLen / height;

  const canvas = document.createElement('canvas');
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;
  const ctx = canvas.getContext('2d')!;

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;

  const glassGeo = createCurvedSurfaceGeometry({
    radius,
    arcAngle,
    height,
    segmentsX,
    concaveTowardFront,
    flipU: false,
    normalOffset: 0,
  });

  const glassMaterial = new THREE.ShaderMaterial({
    vertexShader: GLASS_VERT,
    fragmentShader: GLASS_FRAG,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uTint: { value: new THREE.Color(tintHex) },
      uAccent: { value: new THREE.Color(accentHex) },
      uOpacity: { value: glassOpacity },
      uCornerRadius: { value: cornerRadius },
      uAspect: { value: aspect },
      uHover: { value: 0 },
      uSelected: { value: 0 },
      uTouchTime: { value: 0 },
      uTouchUv: { value: new THREE.Vector2(0.68, 0.48) },
    },
  });

  const glassMesh = new THREE.Mesh(glassGeo, glassMaterial);
  glassMesh.renderOrder = renderOrderBase;
  Object.assign(glassMesh.userData, userData);
  group.add(glassMesh);

  const frontGeo = createCurvedSurfaceGeometry({
    radius,
    arcAngle,
    height,
    segmentsX,
    concaveTowardFront,
    flipU: false,
    normalOffset: 0.004,
  });
  const frontMat = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    depthWrite: false,
    side: THREE.FrontSide,
    toneMapped: false,
  });
  const frontContentMesh = new THREE.Mesh(frontGeo, frontMat);
  frontContentMesh.renderOrder = renderOrderBase + 1;
  Object.assign(frontContentMesh.userData, userData);
  group.add(frontContentMesh);

  let backContentMesh: THREE.Mesh | undefined;
  let backGeo: THREE.BufferGeometry | undefined;
  let backMat: THREE.MeshBasicMaterial | undefined;

  if (dualSidedReadable) {
    // Flip U for the inward (robot) side so it reads left-to-right from behind too, never overlapping FrontSide
    backGeo = createCurvedSurfaceGeometry({
      radius,
      arcAngle,
      height,
      segmentsX,
      concaveTowardFront,
      flipU: true,
      normalOffset: -0.004,
    });
    backMat = new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      depthWrite: false,
      side: THREE.BackSide,
      toneMapped: false,
      opacity: 0.92,
    });
    backContentMesh = new THREE.Mesh(backGeo, backMat);
    backContentMesh.renderOrder = renderOrderBase + 1;
    Object.assign(backContentMesh.userData, userData);
    group.add(backContentMesh);
  }

  return {
    group,
    glassMesh,
    frontContentMesh,
    backContentMesh,
    canvas,
    ctx,
    texture,
    glassMaterial,
    dispose: () => {
      glassGeo.dispose();
      glassMaterial.dispose();
      frontGeo.dispose();
      frontMat.dispose();
      backGeo?.dispose();
      backMat?.dispose();
      texture.dispose();
    },
  };
}

// ============================================================================
// Canvas2D Drawing Helpers (Crisp, High-Contrast Transparent Holographic UI)
// ============================================================================

const FONT_UI = '"PingFang SC", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif';
const FONT_NUM = '"JetBrains Mono", "Cascadia Mono", Consolas, ui-monospace, monospace';

function drawRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawRoleBadgeIcon(
  ctx: CanvasRenderingContext2D,
  roleId: AgentState['roleId'],
  cx: number,
  cy: number,
  color: string,
  scale = 1,
) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(scale, scale);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 3.2;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  switch (roleId) {
    case 'market':
      ctx.beginPath();
      ctx.moveTo(-14, 9);
      ctx.lineTo(-4, -3);
      ctx.lineTo(3, 3);
      ctx.lineTo(14, -10);
      ctx.moveTo(6, -10);
      ctx.lineTo(14, -10);
      ctx.lineTo(14, -2);
      ctx.stroke();
      break;
    case 'strategy':
      ctx.beginPath();
      ctx.moveTo(0, -14);
      ctx.quadraticCurveTo(2, -2, 14, 0);
      ctx.quadraticCurveTo(2, 2, 0, 14);
      ctx.quadraticCurveTo(-2, 2, -14, 0);
      ctx.quadraticCurveTo(-2, -2, 0, -14);
      ctx.stroke();
      break;
    case 'data':
      ctx.beginPath();
      ctx.ellipse(0, -9, 12, 4.5, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-12, -9);
      ctx.lineTo(-12, 0);
      ctx.ellipse(0, 0, 12, 4.5, 0, Math.PI, 0, true);
      ctx.lineTo(12, -9);
      ctx.moveTo(-12, 0);
      ctx.lineTo(-12, 9);
      ctx.ellipse(0, 9, 12, 4.5, 0, Math.PI, 0, true);
      ctx.lineTo(12, 0);
      ctx.stroke();
      break;
    case 'risk':
      ctx.beginPath();
      ctx.moveTo(0, -14);
      ctx.lineTo(12, -9);
      ctx.lineTo(12, 2);
      ctx.quadraticCurveTo(12, 10, 0, 15);
      ctx.quadraticCurveTo(-12, 10, -12, 2);
      ctx.lineTo(-12, -9);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, -5);
      ctx.lineTo(0, 3);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 8, 1.8, 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'alpha':
      ctx.beginPath();
      ctx.moveTo(0, -14);
      ctx.lineTo(13, 0);
      ctx.lineTo(0, 14);
      ctx.lineTo(-13, 0);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, -6.5);
      ctx.lineTo(6.5, 0);
      ctx.lineTo(0, 6.5);
      ctx.lineTo(-6.5, 0);
      ctx.closePath();
      ctx.stroke();
      break;
    case 'execution':
      ctx.beginPath();
      ctx.moveTo(3, -15);
      ctx.lineTo(-11, 2);
      ctx.lineTo(0, 2);
      ctx.lineTo(-3, 15);
      ctx.lineTo(11, -2);
      ctx.lineTo(0, -2);
      ctx.closePath();
      ctx.stroke();
      break;
  }
  ctx.restore();
}

function drawCheckBadge(ctx: CanvasRenderingContext2D, x: number, y: number, ok: boolean, warn = false) {
  const color = warn ? '#fb923c' : ok ? '#4ade80' : '#fbbf24';
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, 11, 0, Math.PI * 2);
  ctx.fillStyle = `${color}28`;
  ctx.fill();
  ctx.lineWidth = 2.2;
  ctx.strokeStyle = color;
  ctx.stroke();

  ctx.beginPath();
  if (ok && !warn) {
    ctx.moveTo(x - 5, y);
    ctx.lineTo(x - 1.5, y + 4);
    ctx.lineTo(x + 5.5, y - 4);
  } else {
    ctx.moveTo(x, y - 4.5);
    ctx.lineTo(x, y + 1.5);
    ctx.moveTo(x, y + 5);
    ctx.lineTo(x, y + 5.5);
  }
  ctx.stroke();
  ctx.restore();
}

export function renderAgentWorkstationCanvas(
  ctx: CanvasRenderingContext2D,
  agent: AgentState,
  _snapshot: OfficeSnapshot,
) {
  const W = ctx.canvas.width;
  const H = ctx.canvas.height;
  ctx.clearRect(0, 0, W, H);

  const vis = getEffectiveVisualState(agent);
  const pad = 42;

  // Subtle frosted dark obsidian backing inside rounded glass for razor-sharp legibility
  const bgGrad = ctx.createLinearGradient(0, 0, 0, H);
  bgGrad.addColorStop(0, 'rgba(8, 17, 33, 0.62)');
  bgGrad.addColorStop(1, 'rgba(6, 13, 26, 0.50)');
  drawRoundRect(ctx, 14, 14, W - 28, H - 28, 32);
  ctx.fillStyle = bgGrad;
  ctx.fill();

  // Header row: role logo + title + status chip
  drawRoleBadgeIcon(ctx, agent.roleId, pad + 20, 74, agent.color, 1.35);

  ctx.fillStyle = '#f1f7ff';
  ctx.font = `700 44px ${FONT_UI}`;
  ctx.textBaseline = 'middle';
  ctx.fillText(agent.name, pad + 56, 74);

  // Status pill on top-right
  const pillText = vis.label;
  ctx.font = `600 25px ${FONT_UI}`;
  const tw = ctx.measureText(pillText).width;
  const pw = tw + 46;
  const px = W - pad - pw;
  const py = 50;
  drawRoundRect(ctx, px, py, pw, 48, 24);
  ctx.fillStyle = `${vis.ringColor}28`;
  ctx.fill();
  ctx.strokeStyle = `${vis.ringColor}b0`;
  ctx.lineWidth = 2.4;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(px + 22, py + 24, 6.5, 0, Math.PI * 2);
  ctx.fillStyle = vis.ringColor;
  ctx.fill();

  ctx.fillStyle = '#f8fbff';
  ctx.fillText(pillText, px + 36, py + 25);

  // Thin divider
  ctx.strokeStyle = 'rgba(165, 212, 255, 0.22)';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(pad, 118);
  ctx.lineTo(W - pad, 118);
  ctx.stroke();

  // Active task subtitle
  ctx.fillStyle = 'rgba(202, 224, 248, 0.86)';
  ctx.font = `500 25px ${FONT_UI}`;
  ctx.fillText(agent.task.title, pad, 154);

  // Role-specific content body (y: 185 .. 505)
  const m = agent.metrics;
  const bodyTop = 190;
  const bodyH = H - bodyTop - 36;

  if (agent.roleId === 'market') {
    // Left: mini candlestick + trend line; Right: key market indicators
    const chartX = pad;
    const chartW = 510;
    const chartY = bodyTop + 12;
    const chartH = bodyH - 22;

    // Gridlines
    ctx.strokeStyle = 'rgba(148, 197, 255, 0.14)';
    ctx.lineWidth = 1.2;
    for (let g = 0; g <= 3; g++) {
      const gy = chartY + (chartH * g) / 3;
      ctx.beginPath();
      ctx.moveTo(chartX, gy);
      ctx.lineTo(chartX + chartW, gy);
      ctx.stroke();
    }

    const series = m.miniSeries ?? [45, 50, 54, 60, 66, 72];
    const minV = Math.min(...series) - 6;
    const maxV = Math.max(...series) + 6;
    const stepX = chartW / (series.length - 1);

    // Bars + candles
    series.forEach((v, idx) => {
      const x = chartX + idx * stepX;
      const prev = idx > 0 ? series[idx - 1] : v - 2;
      const up = v >= prev;
      const y1 = chartY + chartH * (1 - (prev - minV) / (maxV - minV));
      const y2 = chartY + chartH * (1 - (v - minV) / (maxV - minV));
      ctx.strokeStyle = up ? '#34d399' : '#f87171';
      ctx.fillStyle = up ? '#34d399' : '#f87171';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(x, Math.min(y1, y2) - 14);
      ctx.lineTo(x, Math.max(y1, y2) + 14);
      ctx.stroke();
      ctx.fillRect(x - 7, Math.min(y1, y2), 14, Math.max(8, Math.abs(y2 - y1)));
      // Volume mini bar
      ctx.fillStyle = up ? 'rgba(52,211,153,0.45)' : 'rgba(248,113,113,0.45)';
      const vh = 18 + ((idx * 17) % 34);
      ctx.fillRect(x - 5, chartY + chartH - vh, 10, vh);
    });

    // Smooth trend overlay
    ctx.beginPath();
    series.forEach((v, idx) => {
      const x = chartX + idx * stepX;
      const y = chartY + chartH * (1 - (v - minV) / (maxV - minV)) - 10;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = '#60C9FF';
    ctx.lineWidth = 4;
    ctx.stroke();

    // Right stats
    const rx = chartX + chartW + 44;
    const rows: Array<[string, string, string]> = [
      ['趋势', m.trend ?? '上涨', '#4ade80'],
      ['强度', `${m.strength ?? 72}`, '#60C9FF'],
      ['RSI', m.rsi ?? '64.8', '#e2effd'],
      ['支撑', m.support ?? '95,200', '#cbdcf2'],
      ['阻力', m.resistance ?? '98,500', '#cbdcf2'],
    ];
    rows.forEach(([k, val, col], idx) => {
      const ry = bodyTop + 34 + idx * 58;
      ctx.fillStyle = 'rgba(182, 206, 232, 0.85)';
      ctx.font = `500 28px ${FONT_UI}`;
      ctx.fillText(k, rx, ry);
      ctx.fillStyle = col;
      ctx.font = `700 31px ${FONT_NUM}`;
      ctx.textAlign = 'right';
      ctx.fillText(val, W - pad, ry);
      ctx.textAlign = 'left';
    });
  } else if (agent.roleId === 'strategy') {
    // Dual equity curves + metrics
    const chartX = pad;
    const chartW = 490;
    const chartY = bodyTop + 16;
    const chartH = bodyH - 30;

    const cA = m.curveA ?? [30, 42, 55, 68, 79];
    const cB = m.curveB ?? [28, 34, 41, 47, 53];
    const drawCurve = (arr: number[], stroke: string, fillTop: string) => {
      const step = chartW / (arr.length - 1);
      ctx.beginPath();
      arr.forEach((v, i) => {
        const x = chartX + i * step;
        const y = chartY + chartH * (1 - v / 100);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 4.5;
      ctx.stroke();

      ctx.lineTo(chartX + chartW, chartY + chartH);
      ctx.lineTo(chartX, chartY + chartH);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, chartY, 0, chartY + chartH);
      grad.addColorStop(0, fillTop);
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = grad;
      ctx.fill();
    };

    drawCurve(cB, '#60C9FF', 'rgba(96,201,255,0.22)');
    drawCurve(cA, '#B69AF7', 'rgba(182,154,247,0.34)');

    const rx = chartX + chartW + 42;
    const rows: Array<[string, string, string]> = [
      ['回测收益', m.backtestReturn ?? '+26.4%', '#4ade80'],
      ['夏普比率', m.sharpe ?? '1.92', '#f1f7ff'],
      ['最大回撤', m.maxDrawdown ?? '6.8%', '#fbbf24'],
      ['胜率', m.winRate ?? '68.7%', '#B69AF7'],
    ];
    rows.forEach(([k, val, col], idx) => {
      const ry = bodyTop + 44 + idx * 68;
      ctx.fillStyle = 'rgba(182, 206, 232, 0.85)';
      ctx.font = `500 28px ${FONT_UI}`;
      ctx.fillText(k, rx, ry);
      ctx.fillStyle = col;
      ctx.font = `700 32px ${FONT_NUM}`;
      ctx.textAlign = 'right';
      ctx.fillText(val, W - pad, ry);
      ctx.textAlign = 'left';
    });
  } else if (agent.roleId === 'data') {
    // Left: live throughput bars; Right: sync status list
    const chartX = pad;
    const chartW = 450;
    const chartY = bodyTop + 26;
    const chartH = bodyH - 40;
    const bars = m.throughputBars ?? [50, 70, 62, 85, 76, 92, 68, 80, 74, 86];
    const bw = chartW / bars.length - 10;

    bars.forEach((v, i) => {
      const x = chartX + i * (bw + 10);
      const bh = (v / 100) * chartH;
      const g = ctx.createLinearGradient(0, chartY + chartH - bh, 0, chartY + chartH);
      g.addColorStop(0, '#7dd3fc');
      g.addColorStop(1, 'rgba(56, 189, 248, 0.25)');
      drawRoundRect(ctx, x, chartY + chartH - bh, bw, bh, 6);
      ctx.fillStyle = g;
      ctx.fill();
    });

    ctx.fillStyle = 'rgba(182, 206, 232, 0.78)';
    ctx.font = `500 23px ${FONT_NUM}`;
    ctx.fillText(`WS LATENCY ${m.latencyMs ?? 12}ms`, chartX, bodyTop + 12);

    const rx = chartX + chartW + 46;
    const items = m.syncItems ?? [];
    items.forEach((item, idx) => {
      const ry = bodyTop + 46 + idx * 68;
      ctx.fillStyle = '#e5f0ff';
      ctx.font = `500 29px ${FONT_UI}`;
      ctx.fillText(item.label, rx, ry);
      drawCheckBadge(ctx, W - pad - 135, ry, item.ok);
      ctx.fillStyle = item.ok ? '#4ade80' : '#fbbf24';
      ctx.font = `600 28px ${FONT_UI}`;
      ctx.textAlign = 'right';
      ctx.fillText(item.status, W - pad, ry);
      ctx.textAlign = 'left';
    });
  } else if (agent.roleId === 'risk') {
    // Left: semicircular risk gauge; Right: risk metrics
    const cx = pad + 210;
    const cy = bodyTop + 215;
    const rad = 140;
    const score = Math.max(0, Math.min(100, m.riskScore ?? 26));
    const isDanger = agent.risk === 'danger' || agent.runtime === 'error';
    const isWarn = agent.risk === 'warning' || isDanger;

    // Background arc
    ctx.lineWidth = 30;
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(148, 185, 215, 0.20)';
    ctx.beginPath();
    ctx.arc(cx, cy, rad, Math.PI, Math.PI * 2);
    ctx.stroke();

    // Active arc
    const gaugeGrad = ctx.createLinearGradient(cx - rad, cy, cx + rad, cy);
    gaugeGrad.addColorStop(0, '#4ade80');
    gaugeGrad.addColorStop(0.55, '#fbbf24');
    gaugeGrad.addColorStop(1, '#f87171');
    ctx.strokeStyle = gaugeGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, rad, Math.PI, Math.PI + (Math.PI * score) / 100);
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(202, 224, 248, 0.85)';
    ctx.font = `500 26px ${FONT_UI}`;
    ctx.fillText('风险等级', cx, cy - 42);
    ctx.fillStyle = isDanger ? '#f87171' : isWarn ? '#fb923c' : '#4ade80';
    ctx.font = `800 58px ${FONT_UI}`;
    ctx.fillText(m.riskGrade ?? '低', cx, cy + 16);
    ctx.textAlign = 'left';

    const rx = pad + 440;
    const rows: Array<[string, string, string]> = [
      ['账户风险', m.riskGrade ?? '低', isDanger ? '#f87171' : isWarn ? '#fb923c' : '#4ade80'],
      ['持仓集中度', m.concentration ?? '28.6%', isWarn ? '#fb923c' : '#e8f3ff'],
      ['杠杆水平', m.leverage ?? '1.8x', isWarn ? '#f87171' : '#e8f3ff'],
      ['拦截状态', m.drawdownAlert ?? '未触发', isWarn ? '#f87171' : '#4ade80'],
    ];
    rows.forEach(([k, val, col], idx) => {
      const ry = bodyTop + 44 + idx * 68;
      ctx.fillStyle = 'rgba(182, 206, 232, 0.85)';
      ctx.font = `500 28px ${FONT_UI}`;
      ctx.fillText(k, rx, ry);
      ctx.fillStyle = col;
      ctx.font = `700 30px ${FONT_NUM}`;
      ctx.textAlign = 'right';
      ctx.fillText(val, W - pad, ry);
      ctx.textAlign = 'left';
    });
  } else if (agent.roleId === 'alpha') {
    // Left: 4 coordination checklist items; Right: 100% circular ring gauge
    const items = m.coordItems ?? [];
    items.forEach((item, idx) => {
      const ry = bodyTop + 44 + idx * 68;
      drawCheckBadge(ctx, pad + 18, ry, item.ok);
      ctx.fillStyle = '#eef5ff';
      ctx.font = `600 30px ${FONT_UI}`;
      ctx.fillText(item.label, pad + 46, ry);
      ctx.fillStyle = item.ok ? '#4ade80' : '#fb923c';
      ctx.font = `600 29px ${FONT_UI}`;
      ctx.textAlign = 'right';
      ctx.fillText(item.status, pad + 465, ry);
      ctx.textAlign = 'left';
    });

    const cx = W - pad - 185;
    const cy = bodyTop + 148;
    const rad = 118;
    const pct = m.collabRate ?? 100;

    ctx.lineWidth = 22;
    ctx.strokeStyle = 'rgba(148, 197, 255, 0.18)';
    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.stroke();

    const ringGrad = ctx.createLinearGradient(cx - rad, cy - rad, cx + rad, cy + rad);
    ringGrad.addColorStop(0, '#38bdf8');
    ringGrad.addColorStop(1, '#4ade80');
    ctx.strokeStyle = ringGrad;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(cx, cy, rad, -Math.PI / 2, -Math.PI / 2 + (Math.PI * 2 * pct) / 100);
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.fillStyle = '#f8fbff';
    ctx.font = `800 54px ${FONT_NUM}`;
    ctx.fillText(`${pct}%`, cx, cy - 10);
    ctx.fillStyle = 'rgba(186, 214, 240, 0.88)';
    ctx.font = `500 26px ${FONT_UI}`;
    ctx.fillText('系统协同', cx, cy + 40);
    ctx.textAlign = 'left';
  } else if (agent.roleId === 'execution') {
    // Order routing table
    const cols = [pad, pad + 290, pad + 455, W - pad];
    const headerY = bodyTop + 26;
    ctx.fillStyle = 'rgba(168, 196, 224, 0.78)';
    ctx.font = `600 26px ${FONT_UI}`;
    ctx.fillText('交易对', cols[0], headerY);
    ctx.fillText('方向', cols[1], headerY);
    ctx.fillText('数量', cols[2], headerY);
    ctx.textAlign = 'right';
    ctx.fillText('状态', cols[3], headerY);
    ctx.textAlign = 'left';

    const orders = m.orders ?? [];
    orders.slice(0, 4).forEach((o, idx) => {
      const ry = bodyTop + 90 + idx * 68;
      // Row subtle stripe
      if (idx % 2 === 0) {
        drawRoundRect(ctx, pad - 12, ry - 26, W - pad * 2 + 24, 52, 12);
        ctx.fillStyle = 'rgba(148, 197, 255, 0.08)';
        ctx.fill();
      }
      ctx.fillStyle = '#f0f7ff';
      ctx.font = `700 29px ${FONT_NUM}`;
      ctx.fillText(o.pair, cols[0], ry);

      ctx.fillStyle = o.side === '买入' ? '#4ade80' : '#f87171';
      ctx.font = `700 28px ${FONT_UI}`;
      ctx.fillText(o.side, cols[1], ry);

      ctx.fillStyle = '#dce9f8';
      ctx.font = `600 29px ${FONT_NUM}`;
      ctx.fillText(o.qty, cols[2], ry);

      ctx.textAlign = 'right';
      ctx.fillStyle = o.tone === 'ok' ? '#4ade80' : o.tone === 'warn' ? '#fb923c' : '#60C9FF';
      ctx.font = `700 28px ${FONT_UI}`;
      ctx.fillText(o.status, cols[3], ry);
      ctx.textAlign = 'left';
    });
  }
}

// ============================================================================
// Full-Bleed Continuous Panoramic Market Wall (4096 x 1280)
// Maps primary 5 live zones into the visible central arc (x: 520..3576, y: 355..1120)
// while filling top & wrap-around flanks seamlessly with glowing architectural data grids!
// ============================================================================

export function renderMegaWallCanvas(ctx: CanvasRenderingContext2D, snapshot: OfficeSnapshot) {
  const W = ctx.canvas.width;
  const H = ctx.canvas.height;
  ctx.clearRect(0, 0, W, H);

  // Full-bleed dark sapphire-obsidian glass wall gradient (top to bottom, zero empty margins)
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, 'rgba(6, 16, 32, 0.92)');
  bg.addColorStop(0.28, 'rgba(8, 20, 40, 0.84)');
  bg.addColorStop(0.75, 'rgba(7, 16, 32, 0.78)');
  bg.addColorStop(1, 'rgba(5, 11, 22, 0.90)');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Subtle architectural holographic grid lines across entire wall (extends seamlessly into flanks & upper canopy)
  ctx.strokeStyle = 'rgba(110, 185, 255, 0.065)';
  ctx.lineWidth = 1.5;
  for (let gx = 0; gx < W; gx += 128) {
    ctx.beginPath();
    ctx.moveTo(gx, 0);
    ctx.lineTo(gx, H);
    ctx.stroke();
  }
  for (let gy = 0; gy < H; gy += 110) {
    ctx.beginPath();
    ctx.moveTo(0, gy);
    ctx.lineTo(W, gy);
    ctx.stroke();
  }

  // Soft ambient glow wash behind the active chart center
  const centerWash = ctx.createRadialGradient(W * 0.44, H * 0.56, 80, W * 0.44, H * 0.56, 1300);
  centerWash.addColorStop(0, 'rgba(56, 189, 248, 0.12)');
  centerWash.addColorStop(1, 'rgba(56, 189, 248, 0.0)');
  ctx.fillStyle = centerWash;
  ctx.fillRect(0, 0, W, H);

  // Far-left & far-right wrap-around flank telemetry strips (visible when orbiting left/right!)
  const drawFlankMatrix = (startX: number, label: string) => {
    ctx.fillStyle = 'rgba(125, 211, 252, 0.52)';
    ctx.font = `700 22px ${FONT_NUM}`;
    ctx.fillText(label, startX + 36, 420);
    for (let row = 0; row < 8; row++) {
      const y = 472 + row * 64;
      const pct = 0.25 + 0.65 * Math.abs(Math.sin(snapshot.streamTick * 0.4 + row * 0.9 + startX));
      ctx.fillStyle = 'rgba(148, 197, 255, 0.12)';
      ctx.fillRect(startX + 36, y, 390, 18);
      ctx.fillStyle = row % 2 === 0 ? 'rgba(96, 201, 255, 0.55)' : 'rgba(74, 222, 128, 0.48)';
      ctx.fillRect(startX + 36, y, 390 * pct, 18);
    }
  };
  drawFlankMatrix(28, 'ORDERBOOK DEPTH · L2 STREAM');
  drawFlankMatrix(W - 492, 'CLUSTER TELEMETRY · GBRAIN');

  // Primary visible viewport content band: sits cleanly below top HUD pills and above the circular agent ring!
  const bandL = 540;
  const bandR = 3556;
  const bandTop = 448;
  const streamBarY = 1076;
  const streamBarH = 58;

  // Crisp top & bottom boundary hairlines framing the active dashboard band
  ctx.strokeStyle = 'rgba(125, 211, 252, 0.26)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, bandTop - 16);
  ctx.lineTo(W, bandTop - 16);
  ctx.moveTo(0, streamBarY - 8);
  ctx.lineTo(W, streamBarY - 8);
  ctx.stroke();

  // Hairline vertical zone dividers inside the visible band
  const z1End = 1135;
  const z2End = 2125;
  const z3End = 2615;
  const z4End = 3095;
  ctx.strokeStyle = 'rgba(148, 197, 255, 0.16)';
  ctx.lineWidth = 1.8;
  [bandL, z1End, z2End, z3End, z4End, bandR].forEach((dx) => {
    ctx.beginPath();
    ctx.moveTo(dx, bandTop);
    ctx.lineTo(dx, streamBarY - 20);
    ctx.stroke();
  });

  // ------------------------------------------------------------------
  // ZONE 1: Market Pairs Watchlist (x: 540 .. 1115)
  // ------------------------------------------------------------------
  ctx.textBaseline = 'middle';
  ctx.fillStyle = 'rgba(176, 204, 234, 0.85)';
  ctx.font = `600 22px ${FONT_UI}`;
  ctx.fillText('交易对', 566, bandTop + 34);
  ctx.textAlign = 'right';
  ctx.fillText('最新价', 874, bandTop + 34);
  ctx.fillText('24H', 996, bandTop + 34);
  ctx.fillText('成交额', 1112, bandTop + 34);
  ctx.textAlign = 'left';

  const activeSymPrefix = snapshot.activeFeed.split('-')[0];
  snapshot.pairs.forEach((p, i) => {
    const ry = bandTop + 98 + i * 84;
    const isSel = p.symbol.startsWith(activeSymPrefix);
    if (isSel) {
      drawRoundRect(ctx, 548, ry - 30, 572, 60, 12);
      ctx.fillStyle = 'rgba(96, 201, 255, 0.15)';
      ctx.fill();
    }

    if (p.starred) {
      ctx.fillStyle = '#fbbf24';
      ctx.font = `700 21px ${FONT_UI}`;
      ctx.fillText('★', 546, ry);
    }

    ctx.fillStyle = '#f1f7ff';
    ctx.font = `700 22px ${FONT_NUM}`;
    ctx.fillText(p.symbol, 574, ry);

    ctx.textAlign = 'right';
    ctx.fillStyle = '#ffffff';
    ctx.font = `600 22px ${FONT_NUM}`;
    ctx.fillText(
      p.price.toLocaleString('en-US', {
        minimumFractionDigits: p.decimals,
        maximumFractionDigits: p.decimals,
      }),
      874,
      ry,
    );

    ctx.fillStyle = p.changePct >= 0 ? '#4ade80' : '#f87171';
    ctx.font = `700 21px ${FONT_NUM}`;
    ctx.fillText(`${p.changePct >= 0 ? '+' : ''}${p.changePct.toFixed(2)}%`, 996, ry);

    ctx.fillStyle = 'rgba(186, 210, 236, 0.85)';
    ctx.font = `500 20px ${FONT_UI}`;
    ctx.fillText(p.volumeLabel, 1112, ry);
    ctx.textAlign = 'left';
  });

  // ------------------------------------------------------------------
  // ZONE 2: Primary Candlestick Chart (x: 1160 .. 2100)
  // ------------------------------------------------------------------
  const candles: Candle[] = snapshot.candlesByFeed[snapshot.activeFeed];
  const lastCandle = candles[candles.length - 1];
  const [symBase, tfLabel] = snapshot.activeFeed.split('-');
  const pairMatch = snapshot.pairs.find((p) => p.symbol.startsWith(symBase)) ?? snapshot.pairs[0];

  ctx.fillStyle = '#f3f8ff';
  ctx.font = `700 32px ${FONT_NUM}`;
  ctx.fillText(`${pairMatch.symbol}`, 1164, bandTop + 34);

  ctx.fillStyle = 'rgba(130, 198, 255, 0.88)';
  ctx.font = `600 22px ${FONT_NUM}`;
  ctx.fillText(tfLabel, 1348, bandTop + 36);

  ctx.fillStyle = '#ffffff';
  ctx.font = `700 32px ${FONT_NUM}`;
  ctx.fillText(
    lastCandle.c.toLocaleString('en-US', {
      minimumFractionDigits: pairMatch.decimals,
      maximumFractionDigits: pairMatch.decimals,
    }),
    1414,
    bandTop + 34,
  );

  ctx.fillStyle = pairMatch.changePct >= 0 ? '#4ade80' : '#f87171';
  ctx.font = `700 25px ${FONT_NUM}`;
  ctx.fillText(
    `${pairMatch.changePct >= 0 ? '+' : ''}${pairMatch.changePct.toFixed(2)}%`,
    1610,
    bandTop + 36,
  );

  ctx.fillStyle = 'rgba(182, 206, 232, 0.82)';
  ctx.font = `500 18px ${FONT_NUM}`;
  ctx.textAlign = 'right';
  ctx.fillText(
    `O ${lastCandle.o.toFixed(pairMatch.decimals)}  H ${lastCandle.h.toFixed(pairMatch.decimals)}  L ${lastCandle.l.toFixed(pairMatch.decimals)}`,
    2100,
    bandTop + 36,
  );
  ctx.textAlign = 'left';

  const px0 = 1164;
  const py0 = bandTop + 76;
  const pw = 838;
  const ph = 392;
  const volTop = py0 + ph + 14;
  const volH = 74;

  let minP = Infinity;
  let maxP = -Infinity;
  let maxV = 1;
  for (const c of candles) {
    if (c.l < minP) minP = c.l;
    if (c.h > maxP) maxP = c.h;
    if (c.v > maxV) maxV = c.v;
  }
  const padP = (maxP - minP) * 0.12 || 1;
  minP -= padP;
  maxP += padP;

  ctx.strokeStyle = 'rgba(148, 197, 255, 0.12)';
  ctx.lineWidth = 1.4;
  for (let i = 0; i <= 5; i++) {
    const gy = py0 + (ph * i) / 5;
    ctx.beginPath();
    ctx.moveTo(px0, gy);
    ctx.lineTo(px0 + pw, gy);
    ctx.stroke();

    const priceVal = maxP - ((maxP - minP) * i) / 5;
    ctx.fillStyle = 'rgba(176, 204, 234, 0.82)';
    ctx.font = `500 20px ${FONT_NUM}`;
    ctx.fillText(
      priceVal.toLocaleString('en-US', {
        minimumFractionDigits: pairMatch.decimals > 2 ? 2 : 0,
        maximumFractionDigits: pairMatch.decimals > 2 ? 2 : 0,
      }),
      px0 + pw + 12,
      gy,
    );
  }

  const stepX = pw / candles.length;
  const priceToY = (v: number) => py0 + ph * (1 - (v - minP) / (maxP - minP));

  candles.forEach((c, idx) => {
    const cx = px0 + idx * stepX + stepX * 0.5;
    const up = c.c >= c.o;
    const col = up ? '#34d399' : '#f87171';
    const yH = priceToY(c.h);
    const yL = priceToY(c.l);
    const yO = priceToY(c.o);
    const yC = priceToY(c.c);

    ctx.strokeStyle = col;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(cx, yH);
    ctx.lineTo(cx, yL);
    ctx.stroke();

    ctx.fillStyle = col;
    const bw = Math.max(7, stepX * 0.62);
    ctx.fillRect(cx - bw / 2, Math.min(yO, yC), bw, Math.max(3, Math.abs(yC - yO)));

    const vh = (c.v / maxV) * volH;
    ctx.fillStyle = up ? 'rgba(52, 211, 153, 0.45)' : 'rgba(248, 113, 113, 0.45)';
    ctx.fillRect(cx - bw / 2, volTop + volH - vh, bw, vh);

    if (idx % 8 === 0) {
      ctx.fillStyle = 'rgba(164, 192, 224, 0.72)';
      ctx.font = `500 18px ${FONT_NUM}`;
      ctx.textAlign = 'center';
      ctx.fillText(c.time, cx, volTop + volH + 22);
      ctx.textAlign = 'left';
    }
  });

  const drawMA = (period: number, color: string) => {
    ctx.beginPath();
    candles.forEach((_, idx) => {
      const start = Math.max(0, idx - period + 1);
      let sum = 0;
      for (let j = start; j <= idx; j++) sum += candles[j].c;
      const avg = sum / (idx - start + 1);
      const cx = px0 + idx * stepX + stepX * 0.5;
      const cy = priceToY(avg);
      if (idx === 0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.6;
    ctx.stroke();
  };
  drawMA(7, 'rgba(96, 201, 255, 0.90)');
  drawMA(18, 'rgba(182, 154, 247, 0.84)');

  const lastY = priceToY(lastCandle.c);
  ctx.save();
  ctx.setLineDash([7, 7]);
  ctx.strokeStyle = 'rgba(96, 201, 255, 0.65)';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(px0, lastY);
  ctx.lineTo(px0 + pw, lastY);
  ctx.stroke();
  ctx.restore();

  // ------------------------------------------------------------------
  // ZONE 3: Positions Table (x: 2150 .. 2595)
  // ------------------------------------------------------------------
  ctx.fillStyle = '#eef5ff';
  ctx.font = `700 28px ${FONT_UI}`;
  ctx.fillText('持仓信息 (USDT)', 2152, bandTop + 34);

  ctx.fillStyle = 'rgba(168, 196, 224, 0.78)';
  ctx.font = `600 20px ${FONT_UI}`;
  ctx.fillText('币种', 2152, bandTop + 98);
  ctx.textAlign = 'right';
  ctx.fillText('数量', 2334, bandTop + 98);
  ctx.fillText('价值', 2484, bandTop + 98);
  ctx.fillText('盈亏', 2592, bandTop + 98);
  ctx.textAlign = 'left';

  snapshot.positions.forEach((pos, idx) => {
    const ry = bandTop + 164 + idx * 102;
    ctx.fillStyle = '#f1f7ff';
    ctx.font = `700 24px ${FONT_NUM}`;
    ctx.fillText(pos.coin, 2152, ry);

    ctx.textAlign = 'right';
    ctx.fillStyle = '#d8e8fa';
    ctx.font = `600 22px ${FONT_NUM}`;
    ctx.fillText(pos.qty.toFixed(pos.qty < 5 ? 4 : 2), 2334, ry);

    ctx.fillStyle = '#ffffff';
    ctx.fillText(
      pos.valueUsdt.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 }),
      2484,
      ry,
    );

    ctx.fillStyle = pos.pnlPct >= 0 ? '#4ade80' : '#f87171';
    ctx.font = `700 22px ${FONT_NUM}`;
    ctx.fillText(`${pos.pnlPct >= 0 ? '+' : ''}${pos.pnlPct.toFixed(2)}%`, 2592, ry);
    ctx.textAlign = 'left';
  });

  // ------------------------------------------------------------------
  // ZONE 4: Strategy Execution + Market Scan (x: 2640 .. 3072)
  // ------------------------------------------------------------------
  ctx.fillStyle = '#eef5ff';
  ctx.font = `700 28px ${FONT_UI}`;
  ctx.fillText('策略执行', 2642, bandTop + 34);

  snapshot.strategies.forEach((st, idx) => {
    const ry = bandTop + 94 + idx * 62;
    drawCheckBadge(ctx, 2658, ry, st.ok);
    ctx.fillStyle = '#e5f0ff';
    ctx.font = `600 23px ${FONT_UI}`;
    ctx.fillText(st.name, 2684, ry);

    ctx.textAlign = 'right';
    ctx.fillStyle = st.ok ? '#4ade80' : '#fbbf24';
    ctx.font = `600 22px ${FONT_UI}`;
    ctx.fillText(st.status, 3072, ry);
    ctx.textAlign = 'left';
  });

  ctx.strokeStyle = 'rgba(148, 197, 255, 0.16)';
  ctx.beginPath();
  ctx.moveTo(2642, bandTop + 340);
  ctx.lineTo(3072, bandTop + 340);
  ctx.stroke();

  ctx.fillStyle = '#eef5ff';
  ctx.font = `700 26px ${FONT_UI}`;
  ctx.fillText('市场扫描', 2642, bandTop + 384);

  snapshot.marketScan.forEach((sc, idx) => {
    const ry = bandTop + 444 + idx * 56;
    drawCheckBadge(ctx, 2658, ry, true);
    ctx.fillStyle = '#dceafb';
    ctx.font = `500 22px ${FONT_UI}`;
    ctx.fillText(sc.label, 2684, ry);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#60C9FF';
    ctx.font = `700 23px ${FONT_NUM}`;
    ctx.fillText(sc.value, 3072, ry);
    ctx.textAlign = 'left';
  });

  // ------------------------------------------------------------------
  // ZONE 5: Order Flow & Risk + Sync Status (x: 3120 .. 3552)
  // ------------------------------------------------------------------
  ctx.fillStyle = '#eef5ff';
  ctx.font = `700 28px ${FONT_UI}`;
  ctx.fillText('订单流与风险', 3122, bandTop + 34);

  const flowRows: Array<[string, string, string]> = [
    ['买单量', snapshot.orderFlow.buyLabel, '#e5f0ff'],
    ['卖单量', snapshot.orderFlow.sellLabel, '#e5f0ff'],
    ['净流入', snapshot.orderFlow.netLabel, snapshot.orderFlow.netPositive ? '#4ade80' : '#f87171'],
    [
      '账户风险',
      snapshot.riskOverview.grade,
      snapshot.riskOverview.tone === 'ok'
        ? '#4ade80'
        : snapshot.riskOverview.tone === 'warn'
          ? '#fb923c'
          : '#f87171',
    ],
    ['集中度', snapshot.riskOverview.concentration, '#f1f7ff'],
    ['杠杆', snapshot.riskOverview.leverage, snapshot.riskOverview.tone === 'ok' ? '#f1f7ff' : '#fb923c'],
  ];

  flowRows.forEach(([k, v, col], idx) => {
    const ry = bandTop + 88 + idx * 47;
    ctx.fillStyle = 'rgba(182, 206, 232, 0.84)';
    ctx.font = `500 21px ${FONT_UI}`;
    ctx.fillText(k, 3122, ry);
    ctx.textAlign = 'right';
    ctx.fillStyle = col;
    ctx.font = `700 21px ${FONT_NUM}`;
    ctx.fillText(v, 3538, ry);
    ctx.textAlign = 'left';
  });

  ctx.strokeStyle = 'rgba(148, 197, 255, 0.16)';
  ctx.beginPath();
  ctx.moveTo(3122, bandTop + 368);
  ctx.lineTo(3538, bandTop + 368);
  ctx.stroke();

  ctx.fillStyle = '#eef5ff';
  ctx.font = `700 25px ${FONT_UI}`;
  ctx.fillText('数据同步', 3122, bandTop + 410);

  snapshot.dataSync.forEach((ds, idx) => {
    const ry = bandTop + 464 + idx * 46;
    drawCheckBadge(ctx, 3138, ry, ds.ok);
    ctx.fillStyle = '#dceafb';
    ctx.font = `500 20px ${FONT_UI}`;
    ctx.fillText(ds.label, 3164, ry);
    ctx.textAlign = 'right';
    ctx.fillStyle = ds.ok ? '#4ade80' : '#fbbf24';
    ctx.font = `600 20px ${FONT_UI}`;
    ctx.fillText(ds.status, 3538, ry);
    ctx.textAlign = 'left';
  });

  // ------------------------------------------------------------------
  // FULL-WIDTH LIVE DATA STREAM RIBBON (y: 1044 .. 1106)
  // ------------------------------------------------------------------
  ctx.fillStyle = 'rgba(6, 15, 30, 0.78)';
  ctx.fillRect(0, streamBarY, W, streamBarH);

  const pulseOn = snapshot.streamTick % 2 === 0;
  ctx.beginPath();
  ctx.arc(bandL + 26, streamBarY + streamBarH / 2, 8, 0, Math.PI * 2);
  ctx.fillStyle = pulseOn ? '#4ade80' : '#22c55e88';
  ctx.fill();

  ctx.fillStyle = '#7dd3fc';
  ctx.font = `700 21px ${FONT_NUM}`;
  ctx.fillText(`LIVE STREAM #${String(snapshot.streamTick).padStart(4, '0')}`, bandL + 48, streamBarY + streamBarH / 2);

  const waveX = bandL + 312;
  for (let w = 0; w < 12; w++) {
    const h = 10 + Math.abs(Math.sin(snapshot.streamTick * 0.7 + w * 0.65)) * 24;
    ctx.fillStyle = w % 3 === 0 ? '#60C9FF' : '#34d399';
    ctx.fillRect(waveX + w * 10, streamBarY + streamBarH / 2 - h / 2, 5, h);
  }

  let cursorX = bandL + 462;
  const items = snapshot.liveStream;
  for (let i = 0; i < items.length && cursorX < bandR - 120; i++) {
    const item = items[i];
    const tagCol =
      item.tone === 'up'
        ? '#4ade80'
        : item.tone === 'down'
          ? '#f87171'
          : item.tone === 'warn'
            ? '#fb923c'
            : '#60C9FF';

    drawRoundRect(ctx, cursorX, streamBarY + 13, 114, 36, 9);
    ctx.fillStyle = `${tagCol}24`;
    ctx.fill();
    ctx.strokeStyle = `${tagCol}90`;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = tagCol;
    ctx.font = `700 19px ${FONT_NUM}`;
    ctx.textAlign = 'center';
    ctx.fillText(item.tag, cursorX + 57, streamBarY + streamBarH / 2);
    ctx.textAlign = 'left';

    ctx.fillStyle = '#e8f3ff';
    ctx.font = `500 20px ${FONT_UI}`;
    ctx.fillText(item.text, cursorX + 126, streamBarY + streamBarH / 2);
    const textW = ctx.measureText(item.text).width;
    cursorX += 126 + textW + 38;
  }
}
