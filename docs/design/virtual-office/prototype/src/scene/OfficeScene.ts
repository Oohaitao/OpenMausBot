import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { AgentRoleId, OfficeSnapshot } from '../officeState';
import { AgentWorkstationUnit } from './agentRobot';
import {
  createCurvedGlassRig,
  renderMegaWallCanvas,
  type CurvedGlassRig,
} from './curvedScreen';
import {
  AgentDatabaseParticleChains,
  CollaborationBeamSystem,
  DatabaseParticleCloud,
} from './dataCoreVfx';

export type CameraPreset = 'overview' | 'side' | 'high';

export interface SceneTelemetry {
  fps: number;
  drawCalls: number;
  triangles: number;
  zoomPct: number;
}

const FLOOR_VERT = /* glsl */ `
  varying vec3 vWorldPos;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const FLOOR_FRAG = /* glsl */ `
  varying vec3 vWorldPos;
  void main() {
    float r = length(vWorldPos.xz);

    // Compact obsidian-slate circular room floor focused strictly around DB Core + 6 Agents + Wall
    vec3 centerCol = vec3(0.085, 0.145, 0.235);
    vec3 midCol = vec3(0.036, 0.060, 0.106);
    vec3 edgeCol = vec3(0.014, 0.022, 0.040);

    vec3 col = mix(centerCol, midCol, smoothstep(0.6, 5.8, r));
    col = mix(col, edgeCol, smoothstep(5.5, 9.6, r));

    // Ring 1 (r = 1.62): Inner halo cradling the Central Database Particle Cloud
    float ring1 = exp(-pow((r - 1.62) * 26.0, 2.0)) * 0.36;
    // Ring 2 (r = 4.35): Main circular ring around which all 6 Agents face inward!
    float ring2 = exp(-pow((r - 4.35) * 24.0, 2.0)) * 0.30;
    // Wall base architectural rim (r = 9.12)
    float ring3 = exp(-pow((r - 9.12) * 18.0, 2.0)) * 0.22;

    col += vec3(0.36, 0.72, 1.0) * ring1;
    col += vec3(0.42, 0.68, 0.96) * (ring2 + ring3);

    gl_FragColor = vec4(col, 1.0);
  }
`;

const DOME_VERT = /* glsl */ `
  varying vec3 vLocalPos;
  void main() {
    vLocalPos = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const DOME_FRAG = /* glsl */ `
  varying vec3 vLocalPos;
  void main() {
    vec3 d = normalize(vLocalPos);
    float y = clamp(d.y * 0.5 + 0.5, 0.0, 1.0);
    vec3 bottom = vec3(0.016, 0.026, 0.048);
    vec3 horizon = vec3(0.052, 0.102, 0.184);
    vec3 zenith = vec3(0.020, 0.036, 0.068);

    vec3 col = mix(bottom, horizon, smoothstep(0.35, 0.54, y));
    col = mix(col, zenith, smoothstep(0.54, 0.92, y));

    float backGlow = pow(max(0.0, -d.z), 2.2) * exp(-pow((d.y - 0.14) * 3.8, 2.0));
    col += vec3(0.08, 0.18, 0.34) * backGlow;

    gl_FragColor = vec4(col, 1.0);
  }
`;

export class OfficeSceneController {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointer = new THREE.Vector2();

  private readonly megaWall: CurvedGlassRig;
  private readonly dbCloud: DatabaseParticleCloud;
  private readonly dbChains: AgentDatabaseParticleChains;
  private readonly collabBeams: CollaborationBeamSystem;
  private readonly stations = new Map<AgentRoleId, AgentWorkstationUnit>();
  private readonly pickTargets: THREE.Object3D[] = [];

  private snapshot: OfficeSnapshot;
  private selectedAgentId: AgentRoleId | null = null;
  private hoveredAgentId: AgentRoleId | null = null;
  private reducedMotion = false;

  private rafId = 0;
  private clock = new THREE.Clock();
  private elapsed = 0;
  private fpsFrames = 0;
  private fpsAccum = 0;
  private currentFps = 60;
  private paused = false;

  private camTween: {
    active: boolean;
    t: number;
    duration: number;
    fromPos: THREE.Vector3;
    toPos: THREE.Vector3;
    fromTarget: THREE.Vector3;
    toTarget: THREE.Vector3;
  } | null = null;

  private pointerDownPos = { x: 0, y: 0 };
  // Tight, immersive circular command room framing: full-bleed wall + all 6 agents & feet cleanly framed above dock!
  private readonly defaultCamPos = new THREE.Vector3(0, 4.75, 10.25);
  private readonly defaultTarget = new THREE.Vector3(0, 1.75, -0.25);
  private readonly dbCenter = new THREE.Vector3(0, 0, 0);

  private readonly onSelectAgent: (id: AgentRoleId | null) => void;
  private readonly onTelemetry?: (t: SceneTelemetry) => void;
  private resizeObserver: ResizeObserver;
  private extraDisposables: Array<{ dispose: () => void }> = [];

  constructor(opts: {
    container: HTMLElement;
    snapshot: OfficeSnapshot;
    onSelectAgent: (id: AgentRoleId | null) => void;
    onTelemetry?: (t: SceneTelemetry) => void;
  }) {
    this.container = opts.container;
    this.snapshot = opts.snapshot;
    this.onSelectAgent = opts.onSelectAgent;
    this.onTelemetry = opts.onTelemetry;

    this.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.renderer.setSize(w, h);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2('#070d19', 0.015);

    this.camera = new THREE.PerspectiveCamera(44, w / h, 0.1, 80);
    this.camera.position.copy(this.defaultCamPos);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.copy(this.defaultTarget);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.minDistance = 2.6;
    this.controls.maxDistance = 12.2;
    this.controls.minPolarAngle = 0.34;
    this.controls.maxPolarAngle = Math.PI * 0.475;
    this.controls.minAzimuthAngle = -Math.PI;
    this.controls.maxAzimuthAngle = Math.PI;
    this.controls.panSpeed = 0.65;
    this.controls.rotateSpeed = 0.65;
    this.controls.zoomSpeed = 0.85;
    this.controls.update();

    this.controls.addEventListener('start', () => {
      this.camTween = null;
    });

    // 1. Minimal deep obsidian backdrop (no distracting outer void)
    const domeGeo = new THREE.SphereGeometry(28, 28, 16);
    const domeMat = new THREE.ShaderMaterial({
      vertexShader: DOME_VERT,
      fragmentShader: DOME_FRAG,
      side: THREE.BackSide,
      depthWrite: false,
    });
    this.scene.add(new THREE.Mesh(domeGeo, domeMat));
    this.extraDisposables.push(domeGeo, domeMat);

    // 2. Compact circular room floor co-axial with the giant curved wall (r = 9.4)
    const floorGeo = new THREE.CircleGeometry(10.2, 72);
    const floorMat = new THREE.ShaderMaterial({
      vertexShader: FLOOR_VERT,
      fragmentShader: FLOOR_FRAG,
    });
    const floorMesh = new THREE.Mesh(floorGeo, floorMat);
    floorMesh.rotation.x = -Math.PI / 2;
    this.scene.add(floorMesh);
    this.extraDisposables.push(floorGeo, floorMat);

    // 3. Full-Viewport Floor-to-Ceiling Panoramic Curved Wall Screen (200° co-axial room wall!)
    // Top edge at y = 9.10 completely eliminates the upper ceiling void; side wings sweep past viewport edges!
    this.megaWall = createCurvedGlassRig({
      radius: 9.2,
      arcAngle: 3.52, // ~202 deg seamless wrap enclosing the entire hall!
      height: 8.3,
      segmentsX: 120,
      canvasWidth: 4096,
      canvasHeight: 1280,
      concaveTowardFront: true,
      dualSidedReadable: false,
      tintHex: '#091a31',
      accentHex: '#60C9FF',
      glassOpacity: 0.30,
      cornerRadius: 0.0,
      renderOrderBase: 2,
    });
    // Co-axial with (0, 0, 0): bottom edge at y = 0.75, top edge at y = 9.05 -> 100% full-bleed wall!
    this.megaWall.group.position.set(0, 4.90, 0);
    this.scene.add(this.megaWall.group);
    renderMegaWallCanvas(this.megaWall.ctx, this.snapshot);
    this.megaWall.texture.needsUpdate = true;

    // 4. Central Holographic Database-Shaped Particle Cloud (inside Ring 1)
    this.dbCloud = new DatabaseParticleCloud(this.dbCenter);
    this.scene.add(this.dbCloud.group);

    // 5. Six Agent Workstations arranged cleanly around Ring 2
    for (const agent of this.snapshot.agents) {
      const unit = new AgentWorkstationUnit(agent, this.snapshot);
      this.stations.set(agent.agentId, unit);
      this.scene.add(unit.stationGroup);
      this.pickTargets.push(unit.stationGroup);
    }

    // 6. Bidirectional Particle Data Chains (All 6 Agents <-> Central Database Particle Cloud)
    this.dbChains = new AgentDatabaseParticleChains(this.snapshot.agents, this.dbCenter);
    this.scene.add(this.dbChains.group);

    // 7. Directed Peer-to-Peer Collaboration Energy Beams
    this.collabBeams = new CollaborationBeamSystem(this.snapshot.agents, (targetId) => {
      this.stations.get(targetId)?.triggerReceivePulse();
      this.dbChains.surgeAgent(targetId, 1600);
      this.dbCloud.triggerPulse(0.75);
    });
    this.scene.add(this.collabBeams.group);

    // Event listeners
    this.renderer.domElement.addEventListener('pointermove', this.handlePointerMove);
    this.renderer.domElement.addEventListener('pointerdown', this.handlePointerDown);
    this.renderer.domElement.addEventListener('pointerup', this.handlePointerUp);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(this.container);

    this.clock.start();
    this.animate();
  }

  public syncSnapshot(next: OfficeSnapshot) {
    this.snapshot = next;
    renderMegaWallCanvas(this.megaWall.ctx, next);
    this.megaWall.texture.needsUpdate = true;

    for (const agent of next.agents) {
      const unit = this.stations.get(agent.agentId);
      if (unit) {
        unit.refreshScreen(agent, next);
      }
    }
  }

  public emitCollaborationBeam(
    fromId: AgentRoleId,
    toId: AgentRoleId,
    opts?: { duration?: number; colorOverride?: string },
  ) {
    this.collabBeams.emitBeam(fromId, toId, opts);
    this.dbChains.surgeAgent(fromId, 2000);
    this.dbCloud.triggerPulse(0.9);
  }

  public surgeDatabaseLink(agentId: AgentRoleId, durationMs = 2200) {
    this.dbChains.surgeAgent(agentId, durationMs);
    this.dbCloud.triggerPulse(0.85);
  }

  public clearBeams() {
    this.collabBeams.clearAll();
  }

  public setSelectedAgent(id: AgentRoleId | null) {
    this.selectedAgentId = id;
    this.updateInteractionHighlights();
  }

  public triggerAgentAction(id: AgentRoleId, action: 'touch' | 'turn' | 'walk') {
    const unit = this.stations.get(id);
    if (!unit) return;
    if (action === 'touch') {
      unit.triggerTouchGesture();
      this.dbChains.surgeAgent(id, 1600);
    } else if (action === 'turn') {
      unit.triggerTurnDemo();
    } else if (action === 'walk') {
      unit.triggerWalkDemo();
    }
  }

  public resetAllMotions() {
    this.collabBeams.clearAll();
    this.stations.forEach((u) => u.resetMotion());
  }

  public zoomBy(factor: number) {
    this.camTween = null;
    const offset = this.camera.position.clone().sub(this.controls.target);
    const len = THREE.MathUtils.clamp(offset.length() * factor, this.controls.minDistance, this.controls.maxDistance);
    offset.setLength(len);
    this.camera.position.copy(this.controls.target).add(offset);
    this.controls.update();
  }

  public setCameraPreset(preset: CameraPreset) {
    if (preset === 'overview') {
      this.tweenCameraTo(this.defaultCamPos, this.defaultTarget, 0.72);
    } else if (preset === 'side') {
      this.tweenCameraTo(new THREE.Vector3(8.1, 3.4, 5.6), new THREE.Vector3(-0.2, 1.35, 0.25), 0.8);
    } else if (preset === 'high') {
      this.tweenCameraTo(new THREE.Vector3(0, 9.6, 7.6), new THREE.Vector3(0, 0.9, 0.2), 0.8);
    }
  }

  public focusAgent(id: AgentRoleId) {
    const agent = this.snapshot.agents.find((a) => a.agentId === id);
    if (!agent) return;
    const [ax, , az] = agent.position;
    const yaw = agent.defaultYaw;
    const sideOffset = ax < 0 ? 1.15 : ax > 0 ? -1.15 : 1.05;
    const forwardDist = 3.4;
    const sinY = Math.sin(yaw);
    const cosY = Math.cos(yaw);

    const camX = ax + sinY * forwardDist + cosY * sideOffset;
    const camZ = az + cosY * forwardDist - sinY * sideOffset;
    const target = new THREE.Vector3(ax + sinY * 0.45, 1.05, az + cosY * 0.45);
    const pos = new THREE.Vector3(camX, 2.05, camZ);
    this.tweenCameraTo(pos, target, 0.78);
  }

  public resetCamera() {
    this.tweenCameraTo(this.defaultCamPos, this.defaultTarget, 0.65);
  }

  private tweenCameraTo(toPos: THREE.Vector3, toTarget: THREE.Vector3, duration: number) {
    this.camTween = {
      active: true,
      t: 0,
      duration,
      fromPos: this.camera.position.clone(),
      toPos: toPos.clone(),
      fromTarget: this.controls.target.clone(),
      toTarget: toTarget.clone(),
    };
  }

  private updateInteractionHighlights() {
    this.stations.forEach((unit, id) => {
      unit.setInteractionState(this.hoveredAgentId === id, this.selectedAgentId === id);
    });
  }

  private pickAgentAt(clientX: number, clientY: number): AgentRoleId | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObjects(this.pickTargets, true);
    for (const h of hits) {
      const id = h.object.userData?.agentId as AgentRoleId | undefined;
      if (id) return id;
    }
    return null;
  }

  private handlePointerMove = (e: PointerEvent) => {
    const hit = this.pickAgentAt(e.clientX, e.clientY);
    if (hit !== this.hoveredAgentId) {
      this.hoveredAgentId = hit;
      this.renderer.domElement.style.cursor = hit ? 'pointer' : 'grab';
      this.updateInteractionHighlights();
    }
  };

  private handlePointerDown = (e: PointerEvent) => {
    this.pointerDownPos = { x: e.clientX, y: e.clientY };
  };

  private handlePointerUp = (e: PointerEvent) => {
    const dist = Math.hypot(e.clientX - this.pointerDownPos.x, e.clientY - this.pointerDownPos.y);
    if (dist > 6) return;
    const hit = this.pickAgentAt(e.clientX, e.clientY);
    this.onSelectAgent(hit);
  };

  private handleVisibilityChange = () => {
    this.paused = document.hidden;
    if (!this.paused) {
      this.clock.getDelta();
    }
  };

  private handleResize() {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  private animate = () => {
    this.rafId = requestAnimationFrame(this.animate);
    if (this.paused) return;

    const dt = Math.min(this.clock.getDelta(), 0.05);
    this.elapsed += dt;

    if (this.camTween && this.camTween.active) {
      this.camTween.t += dt / this.camTween.duration;
      const p = Math.min(1, this.camTween.t);
      const ease = 1 - Math.pow(1 - p, 3);
      this.camera.position.lerpVectors(this.camTween.fromPos, this.camTween.toPos, ease);
      this.controls.target.lerpVectors(this.camTween.fromTarget, this.camTween.toTarget, ease);
      if (p >= 1) this.camTween = null;
    }

    this.controls.update();

    this.controls.target.x = THREE.MathUtils.clamp(this.controls.target.x, -6.5, 6.5);
    this.controls.target.y = THREE.MathUtils.clamp(this.controls.target.y, 0.5, 4.5);
    this.controls.target.z = THREE.MathUtils.clamp(this.controls.target.z, -5.0, 4.5);

    // Update Central Database Particle Cloud + Bidirectional Data Chains + Collaboration Beams
    this.dbCloud.update(dt, this.elapsed, this.reducedMotion);
    this.dbChains.update(dt, this.elapsed, this.reducedMotion);
    this.collabBeams.update(dt, this.elapsed);

    for (const agent of this.snapshot.agents) {
      const unit = this.stations.get(agent.agentId);
      if (unit) {
        unit.update(dt, this.elapsed, agent, this.reducedMotion);
      }
    }

    this.renderer.render(this.scene, this.camera);

    this.fpsFrames++;
    this.fpsAccum += dt;
    if (this.fpsAccum >= 0.5) {
      this.currentFps = Math.round(this.fpsFrames / this.fpsAccum);
      this.fpsFrames = 0;
      this.fpsAccum = 0;
      const dist = this.camera.position.distanceTo(this.controls.target);
      const baseDist = this.defaultCamPos.distanceTo(this.defaultTarget);
      const zoomPct = Math.round((baseDist / Math.max(1, dist)) * 100);
      this.onTelemetry?.({
        fps: this.currentFps,
        drawCalls: this.renderer.info.render.calls,
        triangles: this.renderer.info.render.triangles,
        zoomPct,
      });
    }
  };

  public dispose() {
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    this.renderer.domElement.removeEventListener('pointermove', this.handlePointerMove);
    this.renderer.domElement.removeEventListener('pointerdown', this.handlePointerDown);
    this.renderer.domElement.removeEventListener('pointerup', this.handlePointerUp);
    this.controls.dispose();
    this.megaWall.dispose();
    this.dbCloud.dispose();
    this.dbChains.dispose();
    this.collabBeams.dispose();
    this.stations.forEach((u) => u.dispose());
    this.extraDisposables.forEach((d) => d.dispose());
    this.renderer.dispose();
    if (this.renderer.domElement.parentNode === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}
