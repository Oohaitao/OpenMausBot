import * as THREE from 'three';
import type { AgentRoleId, AgentState } from '../officeState';

const PARTICLE_VERT = /* glsl */ `
  attribute float aSize;
  attribute float aPhase;
  attribute vec3 aColor;
  uniform float uTime;
  uniform float uPixelRatio;
  uniform float uPulse;
  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    vColor = aColor;
    vec3 pos = position;
    // Gentle volumetric shimmer
    pos.y += sin(uTime * 1.8 + aPhase * 6.2831) * 0.018;
    vec4 mvPos = modelViewMatrix * vec4(pos, 1.0);
    float twinkle = 0.68 + 0.32 * sin(uTime * 3.1 + aPhase * 12.566);
    vAlpha = twinkle * (0.85 + uPulse * 0.25);
    gl_PointSize = aSize * uPixelRatio * (18.0 / max(1.0, -mvPos.z)) * (1.0 + uPulse * 0.22);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const PARTICLE_FRAG = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    vec2 uv = gl_PointCoord - 0.5;
    float d = length(uv);
    if (d > 0.5) discard;
    float core = exp(-d * d * 18.0);
    float halo = smoothstep(0.5, 0.0, d) * 0.55;
    float a = (core + halo) * vAlpha;
    gl_FragColor = vec4(vColor * (1.0 + core * 0.7), clamp(a, 0.0, 1.0));
  }
`;

/**
 * Central Holographic Database-Shaped Particle Cloud (GBrain / Shared Quant DB)
 * Three stacked luminous database cylinder platters sculpted from ~2,200 shimmering particles
 * plus subtle translucent holographic structural rings.
 */
export class DatabaseParticleCloud {
  public readonly group = new THREE.Group();
  private readonly tiersGroup = new THREE.Group();
  private readonly outerDustGroup = new THREE.Group();
  private readonly pointsMat: THREE.ShaderMaterial;
  private readonly haloRings: THREE.Mesh[] = [];
  private readonly coreGlowMat: THREE.MeshBasicMaterial;
  private pulseEnergy = 0;
  private disposables: Array<{ dispose: () => void }> = [];

  constructor(center: THREE.Vector3) {
    this.group.position.copy(center);
    this.group.add(this.tiersGroup);
    this.group.add(this.outerDustGroup);

    // Build 3 unmistakable stacked Database Cylinder Platters out of glowing particles
    const totalParticles = 2150;
    const positions = new Float32Array(totalParticles * 3);
    const colors = new Float32Array(totalParticles * 3);
    const sizes = new Float32Array(totalParticles);
    const phases = new Float32Array(totalParticles);

    const cCyan = new THREE.Color('#60C9FF');
    const cElectric = new THREE.Color('#38BDF8');
    const cViolet = new THREE.Color('#A78BFA');
    const cMint = new THREE.Color('#5EEAD4');
    const cWhite = new THREE.Color('#E8F7FF');
    const tmpCol = new THREE.Color();

    // Deterministic pseudo-random helper
    let seed = 4219;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    const tiers = [
      { yMin: 0.42, yMax: 0.76, radius: 1.02 },
      { yMin: 0.90, yMax: 1.24, radius: 1.02 },
      { yMin: 1.38, yMax: 1.72, radius: 1.02 },
    ];

    let idx = 0;

    // 1. 3 Database Cylinder Platter Walls + Top/Bottom Elliptical Rims (1,500 particles)
    for (let t = 0; t < tiers.length; t++) {
      const tier = tiers[t];
      const countPerTier = 500;
      for (let i = 0; i < countPerTier; i++) {
        const angle = (i / countPerTier) * Math.PI * 2 + rand() * 0.14;
        const mode = rand();
        let r = tier.radius;
        let y = tier.yMin + rand() * (tier.yMax - tier.yMin);

        if (mode < 0.44) {
          // Dense bright top/bottom cylinder rim rings (classic DB cylinder silhouette!)
          const isTop = rand() > 0.48;
          y = (isTop ? tier.yMax : tier.yMin) + (rand() - 0.5) * 0.032;
          r = tier.radius + (rand() - 0.5) * 0.045;
          tmpCol.lerpColors(cCyan, cWhite, isTop ? 0.42 : 0.18);
          sizes[idx] = 2.6 + rand() * 1.9;
        } else if (mode < 0.78) {
          // Cylinder side wall data grid
          r = tier.radius + (rand() - 0.5) * 0.06;
          tmpCol.lerpColors(cElectric, t === 1 ? cViolet : cMint, rand() * 0.55);
          sizes[idx] = 2.0 + rand() * 1.6;
        } else {
          // Top platter surface concentric data tracks (especially crisp on top tier)
          const radialT = Math.sqrt(rand());
          r = radialT * (tier.radius * 0.96);
          y = tier.yMax + (rand() - 0.5) * 0.025;
          tmpCol.lerpColors(cCyan, cViolet, radialT * 0.65);
          sizes[idx] = 1.8 + rand() * 1.5;
        }

        positions[idx * 3] = Math.cos(angle) * r;
        positions[idx * 3 + 1] = y;
        positions[idx * 3 + 2] = Math.sin(angle) * r;
        colors[idx * 3] = tmpCol.r;
        colors[idx * 3 + 1] = tmpCol.g;
        colors[idx * 3 + 2] = tmpCol.b;
        phases[idx] = rand();
        idx++;
      }
    }

    // 2. Inner Vertical Swirling Core Data Columns (380 particles)
    while (idx < 1880) {
      const h = rand();
      const angle = h * Math.PI * 6 + rand() * Math.PI * 2;
      const r = (0.12 + rand() * 0.52) * (0.85 + 0.15 * Math.sin(h * Math.PI));
      positions[idx * 3] = Math.cos(angle) * r;
      positions[idx * 3 + 1] = 0.34 + h * 1.48;
      positions[idx * 3 + 2] = Math.sin(angle) * r;
      tmpCol.lerpColors(cMint, cWhite, rand() * 0.6);
      colors[idx * 3] = tmpCol.r;
      colors[idx * 3 + 1] = tmpCol.g;
      colors[idx * 3 + 2] = tmpCol.b;
      sizes[idx] = 2.2 + rand() * 2.1;
      phases[idx] = rand();
      idx++;
    }

    // 3. Outer Floating Orbiting Cloud Halo (remaining 270 particles)
    while (idx < totalParticles) {
      const angle = rand() * Math.PI * 2;
      const r = 1.15 + rand() * 0.62;
      const y = 0.35 + rand() * 1.65;
      positions[idx * 3] = Math.cos(angle) * r;
      positions[idx * 3 + 1] = y;
      positions[idx * 3 + 2] = Math.sin(angle) * r;
      tmpCol.lerpColors(cElectric, cViolet, rand());
      colors[idx * 3] = tmpCol.r;
      colors[idx * 3 + 1] = tmpCol.g;
      colors[idx * 3 + 2] = tmpCol.b;
      sizes[idx] = 1.5 + rand() * 1.7;
      phases[idx] = rand();
      idx++;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
    geo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
    geo.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));

    this.pointsMat = new THREE.ShaderMaterial({
      vertexShader: PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 1.5) },
        uPulse: { value: 0 },
      },
    });

    const points = new THREE.Points(geo, this.pointsMat);
    points.renderOrder = 8;
    this.tiersGroup.add(points);
    this.disposables.push(geo, this.pointsMat);

    // Subtle crisp holographic DB tier wireframe rings so the "Database" icon shape is unmistakable at every zoom!
    const ringYs = [0.42, 0.76, 0.90, 1.24, 1.38, 1.72];
    ringYs.forEach((ry, i) => {
      const rGeo = new THREE.TorusGeometry(1.03, 0.006, 8, 64);
      const rMat = new THREE.MeshBasicMaterial({
        color: i % 2 === 1 ? '#7dd3fc' : '#38bdf8',
        transparent: true,
        opacity: i === 5 ? 0.55 : 0.30,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const rMesh = new THREE.Mesh(rGeo, rMat);
      rMesh.rotation.x = Math.PI / 2;
      rMesh.position.y = ry;
      this.tiersGroup.add(rMesh);
      this.haloRings.push(rMesh);
      this.disposables.push(rGeo, rMat);
    });

    // Subtle translucent volumetric cylinder core glow
    const coreGeo = new THREE.CylinderGeometry(0.92, 0.92, 1.26, 36, 1, true);
    this.coreGlowMat = new THREE.MeshBasicMaterial({
      color: '#1e6aa8',
      transparent: true,
      opacity: 0.11,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const coreMesh = new THREE.Mesh(coreGeo, this.coreGlowMat);
    coreMesh.position.y = 1.07;
    this.tiersGroup.add(coreMesh);
    this.disposables.push(coreGeo, this.coreGlowMat);

    // Base holographic energy pool directly under the Database Cloud (inner 1st ring)
    const poolCanvas = document.createElement('canvas');
    poolCanvas.width = 256;
    poolCanvas.height = 256;
    const pctx = poolCanvas.getContext('2d')!;
    const grad = pctx.createRadialGradient(128, 128, 8, 128, 128, 122);
    grad.addColorStop(0, 'rgba(96, 201, 255, 0.42)');
    grad.addColorStop(0.55, 'rgba(56, 189, 248, 0.16)');
    grad.addColorStop(0.82, 'rgba(139, 92, 246, 0.08)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    pctx.fillStyle = grad;
    pctx.fillRect(0, 0, 256, 256);

    const poolTex = new THREE.CanvasTexture(poolCanvas);
    poolTex.colorSpace = THREE.SRGBColorSpace;
    const poolGeo = new THREE.PlaneGeometry(3.5, 3.5);
    const poolMat = new THREE.MeshBasicMaterial({
      map: poolTex,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const poolMesh = new THREE.Mesh(poolGeo, poolMat);
    poolMesh.rotation.x = -Math.PI / 2;
    poolMesh.position.y = 0.01;
    this.group.add(poolMesh);
    this.disposables.push(poolTex, poolGeo, poolMat);
  }

  public triggerPulse(strength = 1.0) {
    this.pulseEnergy = Math.min(1.4, Math.max(this.pulseEnergy, strength));
  }

  public update(dt: number, elapsed: number, reducedMotion: boolean) {
    this.pulseEnergy = Math.max(0, this.pulseEnergy - dt * 1.15);
    this.pointsMat.uniforms.uTime.value = elapsed;
    this.pointsMat.uniforms.uPulse.value = this.pulseEnergy;

    if (!reducedMotion) {
      this.tiersGroup.rotation.y = elapsed * 0.22;
      this.tiersGroup.position.y = Math.sin(elapsed * 1.35) * 0.045;
      this.coreGlowMat.opacity = 0.09 + 0.04 * Math.sin(elapsed * 2.1) + this.pulseEnergy * 0.08;
    }
  }

  public dispose() {
    this.disposables.forEach((d) => d.dispose());
  }
}

// ============================================================================
// Bidirectional Particle Data Chains: Each Agent <-> Central Database Cloud
// ============================================================================

interface ChainLinkData {
  agentId: AgentRoleId;
  curve: THREE.QuadraticBezierCurve3;
  color: THREE.Color;
  surgeUntil: number;
  uploadBias: boolean; // true = primarily feeding DB, false = bidirectional / querying DB
  guideMat: THREE.LineBasicMaterial;
}

export class AgentDatabaseParticleChains {
  public readonly group = new THREE.Group();
  private readonly links: ChainLinkData[] = [];
  private readonly particlesPerLink = 36;
  private readonly positions: Float32Array;
  private readonly colors: Float32Array;
  private readonly sizes: Float32Array;
  private readonly phases: Float32Array;
  private readonly particleOffsets: Float32Array;
  private readonly particleDirs: Int8Array; // +1 toward DB, -1 from DB
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private disposables: Array<{ dispose: () => void }> = [];

  constructor(agents: AgentState[], dbCenter: THREE.Vector3) {
    const dbTargetsY = [0.68, 1.08, 1.48, 0.92, 1.32, 1.12];

    agents.forEach((agent, idx) => {
      // Anchor right from the agent's elevated mid-air floating curved screen toward the central DB Cloud!
      const [ax, , az] = agent.position;
      const toCenter = new THREE.Vector3(dbCenter.x - ax, 0, dbCenter.z - az).normalize();
      const start = new THREE.Vector3(ax + toCenter.x * 1.24, 1.44, az + toCenter.z * 1.24);
      const end = new THREE.Vector3(
        dbCenter.x - toCenter.x * 0.96,
        dbTargetsY[idx % dbTargetsY.length],
        dbCenter.z - toCenter.z * 0.96,
      );
      const mid = start.clone().lerp(end, 0.5);
      mid.y += 0.28 + (idx % 2) * 0.14;

      const curve = new THREE.QuadraticBezierCurve3(start, mid, end);
      const col = new THREE.Color(agent.color);

      // Subtle holographic data link filament
      const linePts = curve.getPoints(32);
      const lineGeo = new THREE.BufferGeometry().setFromPoints(linePts);
      const guideMat = new THREE.LineBasicMaterial({
        color: col,
        transparent: true,
        opacity: 0.22,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const line = new THREE.Line(lineGeo, guideMat);
      this.group.add(line);
      this.disposables.push(lineGeo, guideMat);

      this.links.push({
        agentId: agent.agentId,
        curve,
        color: col,
        surgeUntil: 0,
        uploadBias: agent.roleId === 'data' || agent.roleId === 'execution',
        guideMat,
      });
    });

    const total = this.links.length * this.particlesPerLink;
    this.positions = new Float32Array(total * 3);
    this.colors = new Float32Array(total * 3);
    this.sizes = new Float32Array(total);
    this.phases = new Float32Array(total);
    this.particleOffsets = new Float32Array(total);
    this.particleDirs = new Int8Array(total);

    for (let l = 0; l < this.links.length; l++) {
      const link = this.links[l];
      for (let i = 0; i < this.particlesPerLink; i++) {
        const idx = l * this.particlesPerLink + i;
        this.particleOffsets[idx] = i / this.particlesPerLink;
        // Mix bidirectional upload & download packets so data visibly flows BOTH ways!
        const dir = link.uploadBias ? (i % 4 === 0 ? -1 : 1) : (i % 2 === 0 ? 1 : -1);
        this.particleDirs[idx] = dir;
        this.phases[idx] = (i * 0.17 + l * 0.31) % 1;
        this.sizes[idx] = 2.6 + (i % 3) * 0.8;
      }
    }

    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
    this.geo.setAttribute('aColor', new THREE.BufferAttribute(this.colors, 3));
    this.geo.setAttribute('aSize', new THREE.BufferAttribute(this.sizes, 1));
    this.geo.setAttribute('aPhase', new THREE.BufferAttribute(this.phases, 1));

    this.mat = new THREE.ShaderMaterial({
      vertexShader: PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 1.5) },
        uPulse: { value: 0.15 },
      },
    });

    const pts = new THREE.Points(this.geo, this.mat);
    pts.renderOrder = 11;
    this.group.add(pts);
    this.disposables.push(this.geo, this.mat);
  }

  public surgeAgent(agentId: AgentRoleId, durationMs = 2400) {
    const link = this.links.find((l) => l.agentId === agentId);
    if (link) {
      link.surgeUntil = Math.max(link.surgeUntil, Date.now() + durationMs);
    }
  }

  public update(dt: number, elapsed: number, reducedMotion: boolean) {
    this.mat.uniforms.uTime.value = elapsed;
    const now = Date.now();
    const tmpPos = new THREE.Vector3();
    const tmpCol = new THREE.Color();
    const dbCoreCol = new THREE.Color('#7dd3fc');

    for (let l = 0; l < this.links.length; l++) {
      const link = this.links[l];
      const surging = now < link.surgeUntil;
      const targetOpacity = surging ? 0.58 : 0.22;
      link.guideMat.opacity += (targetOpacity - link.guideMat.opacity) * Math.min(1, dt * 8);
      const speed = reducedMotion ? 0.05 : surging ? 0.62 : 0.25;

      for (let i = 0; i < this.particlesPerLink; i++) {
        const idx = l * this.particlesPerLink + i;
        const dir = this.particleDirs[idx];
        let u = this.particleOffsets[idx] + dir * speed * dt;
        if (u > 1) u -= 1;
        if (u < 0) u += 1;
        this.particleOffsets[idx] = u;

        link.curve.getPoint(u, tmpPos);
        // Subtle organic spiral flutter around the curve
        const flutter = Math.sin(u * Math.PI) * 0.045;
        const angle = elapsed * 2.8 + i * 1.1;
        this.positions[idx * 3] = tmpPos.x + Math.cos(angle) * flutter;
        this.positions[idx * 3 + 1] = tmpPos.y + Math.sin(angle) * flutter;
        this.positions[idx * 3 + 2] = tmpPos.z;

        // Blend from agent identity hue -> bright cyan near the Database Cloud
        tmpCol.lerpColors(link.color, dbCoreCol, u * 0.68);
        if (surging) tmpCol.lerp(new THREE.Color('#ffffff'), 0.28);
        this.colors[idx * 3] = tmpCol.r;
        this.colors[idx * 3 + 1] = tmpCol.g;
        this.colors[idx * 3 + 2] = tmpCol.b;

        // Taper smoothly at endpoints
        const env = Math.sin(u * Math.PI);
        this.sizes[idx] = (surging ? 4.4 : 2.7) * (0.45 + 0.75 * env);
      }
    }

    (this.geo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.geo.attributes.aColor as THREE.BufferAttribute).needsUpdate = true;
    (this.geo.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
  }

  public dispose() {
    this.disposables.forEach((d) => d.dispose());
  }
}

// ============================================================================
// Directed Collaboration Energy Beams Between Peer Agents
// ============================================================================

const BEAM_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const BEAM_FRAG = /* glsl */ `
  uniform vec3 uColorA;
  uniform vec3 uColorB;
  uniform float uTime;
  uniform float uProgress;
  uniform float uOpacity;
  varying vec2 vUv;

  void main() {
    // High-speed flowing data pulses along beam length (vUv.x: 0 -> 1)
    float flow1 = smoothstep(0.35, 0.95, sin((vUv.x * 16.0 - uTime * 11.0)) * 0.5 + 0.5);
    float flow2 = exp(-pow((vUv.x - uProgress) * 9.0, 2.0));
    float endFade = smoothstep(0.0, 0.08, vUv.x) * smoothstep(1.0, 0.92, vUv.x);
    float core = 1.0 - abs(vUv.y - 0.5) * 2.0;

    vec3 col = mix(uColorA, uColorB, vUv.x);
    col += vec3(0.85, 0.96, 1.0) * (flow2 * 0.9 + flow1 * 0.28);

    float alpha = (0.28 + flow1 * 0.34 + flow2 * 0.72) * endFade * uOpacity * (0.55 + core * 0.45);
    gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.96));
  }
`;

interface ActiveBeam {
  mesh: THREE.Mesh;
  orb: THREE.Mesh;
  orbHalo: THREE.Mesh;
  curve: THREE.QuadraticBezierCurve3;
  mat: THREE.ShaderMaterial;
  orbMat: THREE.MeshBasicMaterial;
  haloMat: THREE.MeshBasicMaterial;
  age: number;
  duration: number;
  toAgentId: AgentRoleId;
  impactFired: boolean;
  disposables: Array<{ dispose: () => void }>;
}

export class CollaborationBeamSystem {
  public readonly group = new THREE.Group();
  private activeBeams: ActiveBeam[] = [];
  private readonly agentAnchors = new Map<AgentRoleId, { pos: THREE.Vector3; color: THREE.Color }>();
  private readonly onBeamImpact?: (targetId: AgentRoleId) => void;

  constructor(agents: AgentState[], onBeamImpact?: (targetId: AgentRoleId) => void) {
    this.onBeamImpact = onBeamImpact;
    agents.forEach((a) => {
      const len = Math.hypot(a.position[0], a.position[2]) || 1;
      const nx = -a.position[0] / len;
      const nz = -a.position[2] / len;
      this.agentAnchors.set(a.agentId, {
        pos: new THREE.Vector3(a.position[0] + nx * 1.15, 1.56, a.position[2] + nz * 1.15),
        color: new THREE.Color(a.color),
      });
    });
  }

  public emitBeam(
    fromId: AgentRoleId,
    toId: AgentRoleId,
    opts?: { duration?: number; colorOverride?: string },
  ) {
    const src = this.agentAnchors.get(fromId);
    const dst = this.agentAnchors.get(toId);
    if (!src || !dst) return;

    const duration = opts?.duration ?? 1.65;
    const mid = src.pos.clone().lerp(dst.pos, 0.5);
    // Arch cleanly above the central DB cloud so beams look grand and architectural!
    mid.y = Math.max(src.pos.y, dst.pos.y) + 1.35;

    const curve = new THREE.QuadraticBezierCurve3(src.pos.clone(), mid, dst.pos.clone());
    const tubeGeo = new THREE.TubeGeometry(curve, 44, 0.032, 10, false);

    const colA = opts?.colorOverride ? new THREE.Color(opts.colorOverride) : src.color.clone();
    const colB = opts?.colorOverride ? new THREE.Color(opts.colorOverride) : dst.color.clone();

    const mat = new THREE.ShaderMaterial({
      vertexShader: BEAM_VERT,
      fragmentShader: BEAM_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uColorA: { value: colA },
        uColorB: { value: colB },
        uTime: { value: 0 },
        uProgress: { value: 0 },
        uOpacity: { value: 1 },
      },
    });
    const mesh = new THREE.Mesh(tubeGeo, mat);
    mesh.renderOrder = 22;

    const orbGeo = new THREE.SphereGeometry(0.085, 14, 12);
    const orbMat = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const orb = new THREE.Mesh(orbGeo, orbMat);
    orb.renderOrder = 23;

    const haloGeo = new THREE.SphereGeometry(0.18, 14, 12);
    const haloMat = new THREE.MeshBasicMaterial({
      color: colA,
      transparent: true,
      opacity: 0.45,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const orbHalo = new THREE.Mesh(haloGeo, haloMat);
    orbHalo.renderOrder = 22;

    this.group.add(mesh, orb, orbHalo);
    this.activeBeams.push({
      mesh,
      orb,
      orbHalo,
      curve,
      mat,
      orbMat,
      haloMat,
      age: 0,
      duration,
      toAgentId: toId,
      impactFired: false,
      disposables: [tubeGeo, mat, orbGeo, orbMat, haloGeo, haloMat],
    });
  }

  public clearAll() {
    for (const b of this.activeBeams) {
      this.group.remove(b.mesh, b.orb, b.orbHalo);
      b.disposables.forEach((d) => d.dispose());
    }
    this.activeBeams = [];
  }

  public update(dt: number, elapsed: number) {
    for (let i = this.activeBeams.length - 1; i >= 0; i--) {
      const b = this.activeBeams[i];
      b.age += dt;
      const t = Math.min(1, b.age / b.duration);

      // Comet travels across in first 68% of duration, beam fades smoothly afterward
      const travelT = Math.min(1, t / 0.68);
      const easeTravel = 1 - Math.pow(1 - travelT, 2);

      if (!b.impactFired && travelT >= 0.94) {
        b.impactFired = true;
        this.onBeamImpact?.(b.toAgentId);
      }

      const opacity = t < 0.14 ? t / 0.14 : t > 0.72 ? (1 - t) / 0.28 : 1;
      b.mat.uniforms.uTime.value = elapsed;
      b.mat.uniforms.uProgress.value = easeTravel;
      b.mat.uniforms.uOpacity.value = Math.max(0, opacity);

      const p = b.curve.getPoint(easeTravel);
      b.orb.position.copy(p);
      b.orbHalo.position.copy(p);
      const orbAlpha = travelT < 1 ? Math.sin(travelT * Math.PI) * 1.2 : 0;
      b.orbMat.opacity = Math.min(1, orbAlpha);
      b.haloMat.opacity = Math.min(0.55, orbAlpha * 0.55);

      if (b.age >= b.duration) {
        this.group.remove(b.mesh, b.orb, b.orbHalo);
        b.disposables.forEach((d) => d.dispose());
        this.activeBeams.splice(i, 1);
      }
    }
  }

  public dispose() {
    this.clearAll();
  }
}
