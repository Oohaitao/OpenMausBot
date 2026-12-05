import * as THREE from 'three';
import type { AgentRoleId, AgentState, VisualStatusPreset } from '../officeState';
import { getEffectiveVisualState } from '../officeState';
import {
  createCurvedGlassRig,
  renderAgentWorkstationCanvas,
  type CurvedGlassRig,
} from './curvedScreen';
import type { OfficeSnapshot } from '../officeState';

const SVG_RADIUS = 59;
export const ROBOT_RADIUS = 0.54;
const K = ROBOT_RADIUS / SVG_RADIUS; // world units per SVG unit

// SVG sphere center is (90, 153); foot sole bottom is at y=226.5
const SPHERE_CENTER_Y = (226.5 - 153) * K; // ~0.673

const MATTE_BODY_VERT = /* glsl */ `
  varying vec3 vLocalPos;
  varying vec3 vNormalW;
  varying vec3 vViewDirW;

  void main() {
    vLocalPos = position;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vNormalW = normalize(mat3(modelMatrix) * normal);
    vViewDirW = normalize(cameraPosition - wp.xyz);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const MATTE_BODY_FRAG = /* glsl */ `
  uniform vec3 uTopColor;
  uniform vec3 uBottomColor;
  uniform float uRadius;
  uniform float uOffline;
  uniform float uSelected;
  uniform float uHover;

  varying vec3 vLocalPos;
  varying vec3 vNormalW;
  varying vec3 vViewDirW;

  void main() {
    // Vertical matte gradient faithful to robot-master.svg (top bright -> bottom deeper)
    float gradT = clamp((vLocalPos.y + uRadius) / (2.0 * uRadius), 0.0, 1.0);
    vec3 baseCol = mix(uBottomColor, uTopColor, smoothstep(0.05, 0.92, gradT));

    // Soft velvety hemisphere wrap lighting (zero specular plastic/metal shine)
    vec3 N = normalize(vNormalW);
    vec3 keyDir = normalize(vec3(0.32, 0.82, 0.65));
    vec3 fillDir = normalize(vec3(-0.55, 0.35, 0.45));
    float keyWrap = clamp((dot(N, keyDir) + 0.65) / 1.65, 0.0, 1.0);
    float fillWrap = clamp((dot(N, fillDir) + 0.5) / 1.5, 0.0, 1.0);
    float light = 0.72 + keyWrap * 0.28 + fillWrap * 0.09;

    // Gentle velvety matte edge lift so dark studio silhouette pops softly
    float fresnel = pow(1.0 - clamp(dot(N, normalize(vViewDirW)), 0.0, 1.0), 3.0);
    vec3 col = baseCol * light + baseCol * fresnel * (0.14 + uHover * 0.14 + uSelected * 0.18);

    // Desaturate gently when offline
    if (uOffline > 0.001) {
      float lum = dot(col, vec3(0.299, 0.587, 0.114));
      col = mix(col, vec3(lum * 0.62), uOffline * 0.82);
    }

    gl_FragColor = vec4(col, 1.0);
  }
`;

function drawRoleLogoToCanvas(ctx: CanvasRenderingContext2D, roleId: AgentRoleId, color: string) {
  const W = ctx.canvas.width;
  const H = ctx.canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.save();
  ctx.translate(W / 2, H / 2);
  ctx.scale(W / 64, H / 64);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 4.4;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  switch (roleId) {
    case 'market':
      ctx.beginPath();
      ctx.moveTo(-18, 11);
      ctx.lineTo(-5, -4);
      ctx.lineTo(4, 4);
      ctx.lineTo(18, -13);
      ctx.moveTo(7, -13);
      ctx.lineTo(18, -13);
      ctx.lineTo(18, -2);
      ctx.stroke();
      break;
    case 'strategy':
      ctx.beginPath();
      ctx.moveTo(0, -19);
      ctx.quadraticCurveTo(3, -3, 19, 0);
      ctx.quadraticCurveTo(3, 3, 0, 19);
      ctx.quadraticCurveTo(-3, 3, -19, 0);
      ctx.quadraticCurveTo(-3, -3, 0, -19);
      ctx.stroke();
      ctx.lineWidth = 3.2;
      ctx.beginPath();
      ctx.moveTo(15, -18);
      ctx.lineTo(15, -11);
      ctx.moveTo(11.5, -14.5);
      ctx.lineTo(18.5, -14.5);
      ctx.stroke();
      break;
    case 'data':
      ctx.beginPath();
      ctx.ellipse(0, -12, 16, 6, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-16, -12);
      ctx.lineTo(-16, 0);
      ctx.ellipse(0, 0, 16, 6, 0, Math.PI, 0, true);
      ctx.lineTo(16, -12);
      ctx.moveTo(-16, 0);
      ctx.lineTo(-16, 12);
      ctx.ellipse(0, 12, 16, 6, 0, Math.PI, 0, true);
      ctx.lineTo(16, 0);
      ctx.stroke();
      break;
    case 'risk':
      ctx.beginPath();
      ctx.moveTo(0, -19);
      ctx.lineTo(16, -12);
      ctx.lineTo(16, 2);
      ctx.quadraticCurveTo(16, 13, 0, 20);
      ctx.quadraticCurveTo(-16, 13, -16, 2);
      ctx.lineTo(-16, -12);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, -7);
      ctx.lineTo(0, 4);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 11, 2.4, 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'alpha':
      ctx.beginPath();
      ctx.moveTo(0, -19);
      ctx.lineTo(18, 0);
      ctx.lineTo(0, 19);
      ctx.lineTo(-18, 0);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, -9);
      ctx.lineTo(9, 0);
      ctx.lineTo(0, 9);
      ctx.lineTo(-9, 0);
      ctx.closePath();
      ctx.stroke();
      break;
    case 'execution':
      ctx.beginPath();
      ctx.moveTo(4, -20);
      ctx.lineTo(-15, 2);
      ctx.lineTo(0, 2);
      ctx.lineTo(-4, 20);
      ctx.lineTo(15, -2);
      ctx.lineTo(0, -2);
      ctx.closePath();
      ctx.stroke();
      break;
  }
  ctx.restore();
}

function drawFaceCanvas(
  ctx: CanvasRenderingContext2D,
  preset: VisualStatusPreset,
  blinkAmt: number, // 0 open .. 1 closed
  gazeX: number, // -1 .. +1
  gazeY: number, // -1 .. +1
) {
  const W = ctx.canvas.width;
  const H = ctx.canvas.height;
  ctx.clearRect(0, 0, W, H);

  // Face patch covers front upper hemisphere:
  // Map SVG face coordinates (cx=90, cy=128) cleanly into canvas (W/2, H/2)
  const leftEyeX = W * 0.34;
  const rightEyeX = W * 0.66;
  const eyeY = H * 0.37;
  const cheekLeftX = W * 0.22;
  const cheekRightX = W * 0.78;
  const cheekY = H * 0.56;
  const mouthY = H * 0.59;

  // Soft white blush cheeks (exact robot-master.svg style)
  ctx.fillStyle = 'rgba(255, 255, 255, 0.24)';
  ctx.beginPath();
  ctx.ellipse(cheekLeftX, cheekY, W * 0.058, H * 0.030, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.ellipse(cheekRightX, cheekY, W * 0.058, H * 0.030, 0, 0, Math.PI * 2);
  ctx.fill();

  const isClosed = preset === 'sleeping' || preset === 'offline' || blinkAmt > 0.85;
  const isHappyArc = preset === 'profit';
  const isWarn = preset === 'warning' || preset === 'error';
  const isExec = preset === 'executing';
  const isThink = preset === 'thinking';
  const isLoss = preset === 'loss';

  // Eyes
  if (isClosed) {
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 8;
    ctx.lineCap = 'round';
    [leftEyeX, rightEyeX].forEach((ex) => {
      ctx.beginPath();
      ctx.moveTo(ex - 20, eyeY);
      ctx.quadraticCurveTo(ex, eyeY + 12, ex + 20, eyeY);
      ctx.stroke();
    });
  } else if (isHappyArc) {
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 8.5;
    ctx.lineCap = 'round';
    [leftEyeX, rightEyeX].forEach((ex) => {
      ctx.beginPath();
      ctx.moveTo(ex - 19, eyeY + 6);
      ctx.quadraticCurveTo(ex, eyeY - 14, ex + 19, eyeY + 6);
      ctx.stroke();
    });
  } else {
    const eyeScaleY = Math.max(0.12, 1 - blinkAmt);
    const scleraR = isWarn ? 22 : 19.5;
    const pupilR = isWarn ? 7.5 : 8.8;
    const pxOff = (isThink ? 5.5 : gazeX * 5.2);
    const pyOff = (isThink ? -2.5 : gazeY * 4.2) + 1.5;

    [leftEyeX, rightEyeX].forEach((ex) => {
      ctx.save();
      ctx.translate(ex, eyeY);
      ctx.scale(1, eyeScaleY);

      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(0, 0, scleraR, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#171719';
      ctx.beginPath();
      ctx.arc(pxOff, pyOff, pupilR, 0, Math.PI * 2);
      ctx.fill();

      // Tiny crisp eye catchlight
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.beginPath();
      ctx.arc(pxOff - 2.6, pyOff - 2.8, 2.3, 0, Math.PI * 2);
      ctx.fill();

      // Droopy eyelid for loss
      if (isLoss) {
        ctx.fillStyle = 'rgba(255,255,255,0.35)';
        ctx.fillRect(-scleraR - 2, -scleraR - 2, scleraR * 2 + 4, scleraR * 0.72);
      }
      ctx.restore();
    });

    // Focused angled brows for executing or warning
    if (isExec || isWarn) {
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 6.5;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(leftEyeX - 18, eyeY - 28);
      ctx.lineTo(leftEyeX + 14, eyeY - 20);
      ctx.moveTo(rightEyeX + 18, eyeY - 28);
      ctx.lineTo(rightEyeX - 14, eyeY - 20);
      ctx.stroke();
    }
  }

  // Mouth (exact white crisp curve from robot-master.svg)
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 8.2;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (isExec) {
    ctx.beginPath();
    ctx.arc(W * 0.5, mouthY + 8, 12, 0, Math.PI * 2);
    ctx.stroke();
  } else if (isThink) {
    ctx.beginPath();
    ctx.moveTo(W * 0.42, mouthY + 8);
    ctx.lineTo(W * 0.58, mouthY + 4);
    ctx.stroke();
  } else if (isLoss) {
    ctx.beginPath();
    ctx.moveTo(W * 0.40, mouthY + 18);
    ctx.quadraticCurveTo(W * 0.50, mouthY - 4, W * 0.60, mouthY + 18);
    ctx.stroke();
  } else if (isWarn) {
    ctx.beginPath();
    ctx.moveTo(W * 0.39, mouthY + 10);
    ctx.quadraticCurveTo(W * 0.445, mouthY + 1, W * 0.50, mouthY + 10);
    ctx.quadraticCurveTo(W * 0.555, mouthY + 19, W * 0.61, mouthY + 10);
    ctx.stroke();
  } else if (preset === 'sleeping') {
    ctx.beginPath();
    ctx.moveTo(W * 0.44, mouthY + 8);
    ctx.quadraticCurveTo(W * 0.50, mouthY + 16, W * 0.56, mouthY + 8);
    ctx.stroke();
  } else {
    // Classic signature white smile M77 137 Q90 151 103 137
    ctx.beginPath();
    ctx.moveTo(W * 0.38, mouthY);
    ctx.quadraticCurveTo(W * 0.50, mouthY + 34, W * 0.62, mouthY);
    ctx.stroke();
  }
}

function createContactShadowTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  const grad = ctx.createRadialGradient(64, 64, 4, 64, 64, 60);
  grad.addColorStop(0, 'rgba(0, 0, 0, 0.58)');
  grad.addColorStop(0.5, 'rgba(0, 0, 0, 0.28)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

let sharedShadowTexture: THREE.CanvasTexture | null = null;

export class AgentWorkstationUnit {
  public readonly roleId: AgentRoleId;
  public readonly stationGroup: THREE.Group; // Fixed at workstation floor position & yaw
  public readonly robotRoot: THREE.Group; // Moves/rotates during walk/turn demos
  public readonly screenRig: CurvedGlassRig;

  private readonly bodyPivot: THREE.Group;
  private readonly leftArmPivot: THREE.Group;
  private readonly rightArmPivot: THREE.Group;
  private readonly leftLegPivot: THREE.Group;
  private readonly rightLegPivot: THREE.Group;
  private readonly orbitGroup: THREE.Group;
  private readonly trackMat: THREE.MeshBasicMaterial;
  private readonly activeArcMat: THREE.MeshBasicMaterial;
  private readonly orbitDotMat: THREE.MeshBasicMaterial;
  private readonly bodyMat: THREE.ShaderMaterial;
  private readonly limbMat: THREE.ShaderMaterial;

  private readonly faceCanvas: HTMLCanvasElement;
  private readonly faceCtx: CanvasRenderingContext2D;
  private readonly faceTex: THREE.CanvasTexture;
  private lastFaceKey = '';

  private readonly badgeCanvas: HTMLCanvasElement;
  private readonly badgeCtx: CanvasRenderingContext2D;
  private readonly badgeTex: THREE.CanvasTexture;
  private readonly badgeSprite: THREE.Sprite;
  private lastBadgeKey = '';

  private ringAngle = 0;
  private blinkTimer = 3.2;
  private blinkProgress = 0; // > 0 when blinking
  private rightTouchProgress = -1; // 0..1 active right arm reach to floating screen
  private leftTouchProgress = -1; // 0..1 active left arm swipe/tap
  private touchRipple = -1;
  private receiveNodProgress = -1; // 0..1 nod when receiving a collaboration beam
  private turnTimer = -1; // 0..2.2s turn demo
  private walkTimer = -1; // 0..3.2s short walk demo
  private liveInteractCooldown = 1.2;
  private nextHandLeft = false;
  private readonly screenBaseY = 1.48;
  private readonly floatPhase: number;
  private hovered = false;
  private selected = false;
  private disposables: Array<{ dispose: () => void }> = [];

  constructor(agent: AgentState, snapshot: OfficeSnapshot) {
    this.roleId = agent.roleId;
    this.floatPhase = agent.position[0] * 0.65 + agent.position[2] * 0.85;
    this.blinkTimer = 1.8 + Math.abs(this.floatPhase % 2.4);
    this.liveInteractCooldown = 0.8 + Math.abs((agent.position[0] * 0.7 + agent.position[2] * 0.3) % 2.4);

    this.stationGroup = new THREE.Group();
    this.stationGroup.position.set(agent.position[0], agent.position[1], agent.position[2]);
    this.stationGroup.rotation.y = agent.defaultYaw;

    // Robot root sits at local (0, 0, 0) facing +Z directly toward its curved screen!
    this.robotRoot = new THREE.Group();
    this.stationGroup.add(this.robotRoot);

    const userData = { agentId: agent.agentId };

    // Shared matte shader material for body sphere & limbs
    this.bodyMat = new THREE.ShaderMaterial({
      vertexShader: MATTE_BODY_VERT,
      fragmentShader: MATTE_BODY_FRAG,
      uniforms: {
        uTopColor: { value: new THREE.Color(agent.color) },
        uBottomColor: { value: new THREE.Color(agent.darkColor) },
        uRadius: { value: ROBOT_RADIUS },
        uOffline: { value: 0 },
        uSelected: { value: 0 },
        uHover: { value: 0 },
      },
    });
    this.limbMat = this.bodyMat.clone();
    this.limbMat.uniforms.uRadius.value = ROBOT_RADIUS * 0.55;
    this.disposables.push(this.bodyMat, this.limbMat);

    // BodyPivot (breathes vertically; feet remain planted!)
    this.bodyPivot = new THREE.Group();
    this.bodyPivot.position.set(0, SPHERE_CENTER_Y, 0);
    this.robotRoot.add(this.bodyPivot);

    // 1. Complete Matte Sphere
    const sphereGeo = new THREE.SphereGeometry(ROBOT_RADIUS, 32, 24);
    const sphereMesh = new THREE.Mesh(sphereGeo, this.bodyMat);
    sphereMesh.userData = userData;
    this.bodyPivot.add(sphereMesh);
    this.disposables.push(sphereGeo);

    // 2. Crisp Curved Face Patch (upper front hemisphere matching robot-master.svg)
    this.faceCanvas = document.createElement('canvas');
    this.faceCanvas.width = 256;
    this.faceCanvas.height = 224;
    this.faceCtx = this.faceCanvas.getContext('2d')!;
    this.faceTex = new THREE.CanvasTexture(this.faceCanvas);
    this.faceTex.colorSpace = THREE.SRGBColorSpace;
    this.faceTex.anisotropy = 4;

    const faceGeo = new THREE.SphereGeometry(
      ROBOT_RADIUS * 1.009,
      20,
      14,
      Math.PI / 2 - 0.80,
      1.60,
      Math.PI / 2 - 0.86,
      1.04,
    );
    const faceMat = new THREE.MeshBasicMaterial({
      map: this.faceTex,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    });
    const faceMesh = new THREE.Mesh(faceGeo, faceMat);
    faceMesh.renderOrder = 4;
    faceMesh.userData = userData;
    this.bodyPivot.add(faceMesh);
    this.disposables.push(faceGeo, faceMat, this.faceTex);

    // 3. Short Curved Arms + Round Hands (faithful to robot-master.svg)
    this.leftArmPivot = this.buildArm(-1, userData);
    this.rightArmPivot = this.buildArm(1, userData);
    this.bodyPivot.add(this.leftArmPivot, this.rightArmPivot);

    // 4. Overhead Thin Status Ring + Orbiting Dot + Fixed Center Role Logo
    const ringCenterY = (153 - 76) * K; // +0.705 above sphere center
    const ringRadius = 53 * K; // ~0.485
    const statusRingGroup = new THREE.Group();
    statusRingGroup.position.set(0, ringCenterY, -0.05);
    this.bodyPivot.add(statusRingGroup);

    const trackGeo = new THREE.TorusGeometry(ringRadius, 0.0085, 8, 48);
    this.trackMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(agent.color),
      transparent: true,
      opacity: 0.24,
      toneMapped: false,
    });
    const trackMesh = new THREE.Mesh(trackGeo, this.trackMat);
    trackMesh.userData = userData;
    statusRingGroup.add(trackMesh);
    this.disposables.push(trackGeo, this.trackMat);

    // Rotating active arc + dot
    this.orbitGroup = new THREE.Group();
    statusRingGroup.add(this.orbitGroup);

    const arcGeo = new THREE.TorusGeometry(ringRadius, 0.014, 8, 38, Math.PI * 1.38);
    this.activeArcMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(agent.color),
      transparent: true,
      opacity: 0.95,
      toneMapped: false,
    });
    const arcMesh = new THREE.Mesh(arcGeo, this.activeArcMat);
    arcMesh.rotation.z = Math.PI * 0.5 - Math.PI * 1.38; // Ends cleanly at 12 o'clock dot
    arcMesh.userData = userData;
    this.orbitGroup.add(arcMesh);

    const dotGeo = new THREE.SphereGeometry(0.028, 16, 14);
    this.orbitDotMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(agent.color),
      toneMapped: false,
    });
    const dotMesh = new THREE.Mesh(dotGeo, this.orbitDotMat);
    dotMesh.position.set(0, ringRadius, 0);
    dotMesh.userData = userData;
    this.orbitGroup.add(dotMesh);
    this.disposables.push(arcGeo, this.activeArcMat, dotGeo, this.orbitDotMat);

    // Fixed Center Role Logo (SVG (90, 62) -> +14*K above ring center (90,76))
    const logoCanvas = document.createElement('canvas');
    logoCanvas.width = 160;
    logoCanvas.height = 160;
    const logoCtx = logoCanvas.getContext('2d')!;
    drawRoleLogoToCanvas(logoCtx, agent.roleId, agent.color);
    const logoTex = new THREE.CanvasTexture(logoCanvas);
    logoTex.colorSpace = THREE.SRGBColorSpace;
    logoTex.anisotropy = 4;

    const logoGeo = new THREE.PlaneGeometry(0.32, 0.32);
    const logoMat = new THREE.MeshBasicMaterial({
      map: logoTex,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    const logoMesh = new THREE.Mesh(logoGeo, logoMat);
    logoMesh.position.set(0, 14 * K, 0.01);
    logoMesh.renderOrder = 6;
    logoMesh.userData = userData;
    statusRingGroup.add(logoMesh);
    this.disposables.push(logoGeo, logoMat, logoTex);

    // Compact live state pill floating cleanly above the status ring (always readable from 360°)
    this.badgeCanvas = document.createElement('canvas');
    this.badgeCanvas.width = 256;
    this.badgeCanvas.height = 64;
    this.badgeCtx = this.badgeCanvas.getContext('2d')!;
    this.badgeTex = new THREE.CanvasTexture(this.badgeCanvas);
    this.badgeTex.colorSpace = THREE.SRGBColorSpace;
    const badgeMat = new THREE.SpriteMaterial({
      map: this.badgeTex,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    });
    this.badgeSprite = new THREE.Sprite(badgeMat);
    this.badgeSprite.scale.set(0.66, 0.165, 1);
    this.badgeSprite.position.set(0, ringCenterY + ringRadius + 0.12, 0);
    this.badgeSprite.renderOrder = 25;
    this.badgeSprite.userData = userData;
    this.bodyPivot.add(this.badgeSprite);
    this.disposables.push(badgeMat, this.badgeTex);

    // 5. Short Legs + Oval Feet (planted cleanly at Y=0!)
    this.leftLegPivot = this.buildLeg(-1, userData);
    this.rightLegPivot = this.buildLeg(1, userData);
    this.robotRoot.add(this.leftLegPivot, this.rightLegPivot);

    // 6. Soft Ground Contact Shadow (NO neon rings, NO pedestals!)
    if (!sharedShadowTexture) {
      sharedShadowTexture = createContactShadowTexture();
    }
    const shadowGeo = new THREE.PlaneGeometry(1.38, 1.15);
    const shadowMat = new THREE.MeshBasicMaterial({
      map: sharedShadowTexture,
      transparent: true,
      depthWrite: false,
      opacity: 0.72,
    });
    const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
    shadowMesh.rotation.x = -Math.PI / 2;
    shadowMesh.position.set(0, 0.004, 0.06);
    this.robotRoot.add(shadowMesh);
    this.disposables.push(shadowGeo, shadowMat);

    // 7. Single Frameless Mid-Air Floating Curved Transparent Glass Screen!
    // Clearly levitates high in mid-air (y = 1.48 -> bottom edge floats cleanly at y ≈ 1.12 above ground!)
    // Placed radially forward between the robot and the central Database Particle Cloud!
    this.screenRig = createCurvedGlassRig({
      radius: 1.92,
      arcAngle: 0.74,
      height: 0.72,
      segmentsX: 28,
      canvasWidth: 1024,
      canvasHeight: 560,
      concaveTowardFront: false,
      dualSidedReadable: true,
      tintHex: '#0d223c',
      accentHex: agent.color,
      glassOpacity: 0.22,
      cornerRadius: 0.08,
      renderOrderBase: 14,
      userData,
    });
    this.screenRig.group.position.set(0, this.screenBaseY, 1.26);
    this.screenRig.group.rotation.x = 0.08; // Slight ergonomic tilt down toward robot's eyes
    this.stationGroup.add(this.screenRig.group);

    // Glowing holographic mid-air levitation arc beneath the floating screen
    const hoverBarGeo = new THREE.TorusGeometry(1.92, 0.009, 8, 28, 0.66);
    const hoverBarMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(agent.color),
      transparent: true,
      opacity: 0.65,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const hoverBar = new THREE.Mesh(hoverBarGeo, hoverBarMat);
    hoverBar.rotation.x = Math.PI / 2;
    hoverBar.rotation.z = Math.PI / 2 - 0.33;
    hoverBar.position.set(0, -0.39, -1.92);
    this.screenRig.group.add(hoverBar);
    this.disposables.push(hoverBarGeo, hoverBarMat);

    this.refreshScreen(agent, snapshot);
    this.redrawFace(getEffectiveVisualState(agent).key, 0, 0, 0);
    this.redrawBadge(agent);
  }

  private buildArm(side: -1 | 1, userData: Record<string, unknown>): THREE.Group {
    const pivot = new THREE.Group();
    // Shoulder at SVG (37, 145) / (143, 145) relative to sphere center (90, 153)
    const sx = side * 51 * K;
    const sy = 6 * K;
    const sz = 10 * K;
    pivot.position.set(sx, sy, sz);

    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(side * 9 * K, -8 * K, 14 * K),
      new THREE.Vector3(side * 10 * K, -21 * K, 26 * K),
    ]);
    const tubeGeo = new THREE.TubeGeometry(curve, 14, 3.0 * K, 12, false);
    const tubeMesh = new THREE.Mesh(tubeGeo, this.limbMat);
    tubeMesh.userData = userData;
    pivot.add(tubeMesh);

    const handGeo = new THREE.SphereGeometry(5.2 * K, 16, 14);
    const handMesh = new THREE.Mesh(handGeo, this.limbMat);
    handMesh.position.set(side * 10 * K, -22 * K, 27 * K);
    handMesh.userData = userData;
    pivot.add(handMesh);

    this.disposables.push(tubeGeo, handGeo);
    return pivot;
  }

  private buildLeg(side: -1 | 1, userData: Record<string, unknown>): THREE.Group {
    const pivot = new THREE.Group();
    // Hip at SVG (72, 199) / (108, 199) -> world y = (226.5 - 199) * K
    const hipY = (226.5 - 199) * K; // ~0.252
    const hipX = side * 18 * K;
    pivot.position.set(hipX, hipY, 0);

    const legLen = (221 - 199) * K;
    const legGeo = new THREE.CylinderGeometry(2.9 * K, 3.1 * K, legLen, 14);
    const legMesh = new THREE.Mesh(legGeo, this.limbMat);
    legMesh.position.set(side * 1.5 * K, -legLen / 2, 0);
    legMesh.rotation.z = side * 0.08;
    legMesh.userData = userData;
    pivot.add(legMesh);

    // Cute oval foot touching Y = 0
    const footGeo = new THREE.SphereGeometry(1, 16, 12);
    const footMesh = new THREE.Mesh(footGeo, this.limbMat);
    footMesh.scale.set(7.6 * K, 4.5 * K, 9.6 * K);
    footMesh.position.set(side * 3.5 * K, -hipY + 4.5 * K, 2.5 * K);
    footMesh.userData = userData;
    pivot.add(footMesh);

    this.disposables.push(legGeo, footGeo);
    return pivot;
  }

  public refreshScreen(agent: AgentState, snapshot: OfficeSnapshot) {
    renderAgentWorkstationCanvas(this.screenRig.ctx, agent, snapshot);
    this.screenRig.texture.needsUpdate = true;
    this.redrawBadge(agent);
  }

  private redrawBadge(agent: AgentState) {
    const vis = getEffectiveVisualState(agent);
    const key = `${agent.name}|${vis.key}|${vis.label}|${vis.ringColor}`;
    if (key === this.lastBadgeKey) return;
    this.lastBadgeKey = key;

    const ctx = this.badgeCtx;
    const W = ctx.canvas.width;
    const H = ctx.canvas.height;
    ctx.clearRect(0, 0, W, H);

    // Crisp translucent pill: RoleName · State
    const text = `${agent.name} · ${vis.label}`;
    ctx.font = '600 22px "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif';
    const tw = ctx.measureText(text).width;
    const pw = Math.min(W - 8, tw + 46);
    const px = (W - pw) / 2;
    const py = 10;
    const ph = 44;
    const r = 22;

    ctx.beginPath();
    ctx.moveTo(px + r, py);
    ctx.arcTo(px + pw, py, px + pw, py + ph, r);
    ctx.arcTo(px + pw, py + ph, px, py + ph, r);
    ctx.arcTo(px, py + ph, px, py, r);
    ctx.arcTo(px, py, px + pw, py, r);
    ctx.closePath();

    ctx.fillStyle = 'rgba(7, 13, 24, 0.80)';
    ctx.fill();
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = `${vis.ringColor}cc`;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(px + 20, py + ph / 2, 6, 0, Math.PI * 2);
    ctx.fillStyle = vis.ringColor;
    ctx.fill();

    ctx.fillStyle = '#f2f7ff';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, px + 34, py + ph / 2 + 1);
    this.badgeTex.needsUpdate = true;
  }

  public setInteractionState(hovered: boolean, selected: boolean) {
    this.hovered = hovered;
    this.selected = selected;
  }

  public triggerTouchGesture(useLeft = false) {
    if (useLeft) {
      this.leftTouchProgress = 0;
    } else {
      this.rightTouchProgress = 0;
    }
  }

  public triggerReceivePulse() {
    this.receiveNodProgress = 0;
    this.touchRipple = 0.01;
    this.screenRig.glassMaterial.uniforms.uTouchUv.value.set(0.5, 0.52);
    if (this.rightTouchProgress < 0) {
      this.rightTouchProgress = 0;
    }
  }

  public triggerTurnDemo() {
    this.walkTimer = -1;
    this.turnTimer = 0;
  }

  public triggerWalkDemo() {
    this.turnTimer = -1;
    this.walkTimer = 0;
  }

  public resetMotion() {
    this.rightTouchProgress = -1;
    this.leftTouchProgress = -1;
    this.receiveNodProgress = -1;
    this.touchRipple = -1;
    this.turnTimer = -1;
    this.walkTimer = -1;
    this.robotRoot.position.set(0, 0, 0);
    this.robotRoot.rotation.set(0, 0, 0);
    this.bodyPivot.rotation.set(0, 0, 0);
    this.leftLegPivot.rotation.set(0, 0, 0);
    this.rightLegPivot.rotation.set(0, 0, 0);
    this.leftArmPivot.rotation.set(0, 0, 0);
    this.rightArmPivot.rotation.set(0, 0, 0);
    this.screenRig.glassMaterial.uniforms.uTouchTime.value = 0;
  }

  private redrawFace(preset: VisualStatusPreset, blinkAmt: number, gx: number, gy: number) {
    const qBlink = Math.round(blinkAmt * 5);
    const qx = Math.round(gx * 4);
    const qy = Math.round(gy * 4);
    const key = `${preset}|${qBlink}|${qx}|${qy}`;
    if (key === this.lastFaceKey) return;
    this.lastFaceKey = key;
    drawFaceCanvas(this.faceCtx, preset, blinkAmt, gx, gy);
    this.faceTex.needsUpdate = true;
  }

  public update(dt: number, elapsed: number, agent: AgentState, reducedMotion: boolean) {
    const vis = getEffectiveVisualState(agent);
    const isOffline = !agent.online;
    const isSleep = vis.key === 'sleeping';

    // Update hover/selection/offline uniforms smoothly
    const targetOffline = isOffline ? 1 : 0;
    const targetHover = this.hovered ? 1 : 0;
    const targetSelected = this.selected ? 1 : 0;

    this.bodyMat.uniforms.uOffline.value += (targetOffline - this.bodyMat.uniforms.uOffline.value) * Math.min(1, dt * 8);
    this.bodyMat.uniforms.uHover.value += (targetHover - this.bodyMat.uniforms.uHover.value) * Math.min(1, dt * 10);
    this.bodyMat.uniforms.uSelected.value += (targetSelected - this.bodyMat.uniforms.uSelected.value) * Math.min(1, dt * 10);

    this.limbMat.uniforms.uOffline.value = this.bodyMat.uniforms.uOffline.value;
    this.limbMat.uniforms.uHover.value = this.bodyMat.uniforms.uHover.value;
    this.limbMat.uniforms.uSelected.value = this.bodyMat.uniforms.uSelected.value;

    const highlighted = Date.now() < agent.highlightUntil ? 0.65 : 0;
    this.screenRig.glassMaterial.uniforms.uHover.value = Math.max(this.hovered ? 1 : 0, highlighted);
    this.screenRig.glassMaterial.uniforms.uSelected.value = this.selected ? 1 : 0;

    // Update ring color & orbiting speed
    this.activeArcMat.color.set(vis.ringColor);
    this.orbitDotMat.color.set(vis.ringColor);
    this.trackMat.color.set(vis.ringColor);

    if (vis.pulse && !reducedMotion) {
      const pulse = 0.55 + 0.45 * Math.sin(elapsed * 3.0);
      this.activeArcMat.opacity = pulse;
      this.trackMat.opacity = 0.18 + 0.18 * pulse;
    } else {
      this.activeArcMat.opacity = isOffline ? 0.32 : 0.94;
      this.trackMat.opacity = isOffline ? 0.12 : 0.24;
    }

    if (!reducedMotion && vis.ringSpeed > 0) {
      this.ringAngle -= vis.ringSpeed * dt;
      this.orbitGroup.rotation.z = this.ringAngle;
    }

    // Gentle floating levitation for the mid-air holographic curved screen!
    if (!reducedMotion) {
      const floatBob = Math.sin(elapsed * 1.6 + this.floatPhase) * 0.068;
      const floatTilt = Math.cos(elapsed * 1.15 + this.floatPhase) * 0.022;
      this.screenRig.group.position.y = this.screenBaseY + floatBob;
      this.screenRig.group.rotation.x = 0.08 + floatTilt;
    } else {
      this.screenRig.group.position.y = this.screenBaseY;
      this.screenRig.group.rotation.x = 0.08;
    }

    // Gentle breathing + subtle live interaction micro-lean (feet stay anchored on floor)
    if (!reducedMotion && !isOffline) {
      const breathPeriod = isSleep ? 5.6 : 3.6;
      const breathAmp = isSleep ? 0.008 : 0.018;
      this.bodyPivot.position.y =
        SPHERE_CENTER_Y + Math.sin((elapsed * Math.PI * 2) / breathPeriod + this.floatPhase) * breathAmp;

      // Subtle living attention sway while scanning floating hologram
      const liveSwayZ = isSleep ? 0 : Math.sin(elapsed * 0.9 + this.floatPhase) * 0.04;
      let nodX = isSleep ? 0.08 : Math.sin(elapsed * 0.65 + this.floatPhase) * 0.03;
      if (this.receiveNodProgress >= 0) {
        this.receiveNodProgress += dt / 0.55;
        if (this.receiveNodProgress >= 1) {
          this.receiveNodProgress = -1;
        } else {
          nodX += Math.sin(this.receiveNodProgress * Math.PI) * 0.14;
        }
      }
      this.bodyPivot.rotation.z = liveSwayZ;
      this.bodyPivot.rotation.x = nodX;
    } else {
      this.bodyPivot.position.y = SPHERE_CENTER_Y;
      this.bodyPivot.rotation.set(0, 0, 0);
    }

    // Continuous live workstation gestures: robots actively swipe/tap their floating curved screens!
    if (!reducedMotion && !isOffline && !isSleep && this.walkTimer < 0 && this.turnTimer < 0) {
      this.liveInteractCooldown -= dt;
      if (this.liveInteractCooldown <= 0) {
        if (this.nextHandLeft && this.leftTouchProgress < 0) {
          this.leftTouchProgress = 0;
        } else if (this.rightTouchProgress < 0) {
          this.rightTouchProgress = 0;
        }
        this.nextHandLeft = !this.nextHandLeft;
        const fastMode = vis.key === 'executing' || vis.key === 'thinking' || vis.key === 'syncing';
        this.liveInteractCooldown = fastMode
          ? 1.15 + Math.abs(Math.sin(elapsed * 2.3 + this.floatPhase)) * 1.0
          : 2.2 + Math.abs(Math.cos(elapsed * 1.7 + this.floatPhase)) * 1.8;
      }
    }

    // Blinking & lively pupil gaze tracking across the floating curved screen
    let blinkAmt = 0;
    if (!reducedMotion && !isOffline && !isSleep) {
      if (this.blinkProgress > 0) {
        this.blinkProgress += dt / 0.16;
        if (this.blinkProgress >= 1) {
          this.blinkProgress = 0;
          this.blinkTimer = 3.4 + ((Math.sin(elapsed * 13.7 + agent.position[0]) * 0.5 + 0.5) * 2.4);
        } else {
          blinkAmt = Math.sin(this.blinkProgress * Math.PI);
        }
      } else {
        this.blinkTimer -= dt;
        if (this.blinkTimer <= 0) {
          this.blinkProgress = 0.01;
        }
      }
    }

    const gazeX = reducedMotion || isOffline ? 0 : Math.sin(elapsed * 1.15 + this.floatPhase) * 0.72;
    const gazeY = reducedMotion || isOffline ? 0 : 0.12 + Math.cos(elapsed * 0.8 + this.floatPhase) * 0.25;
    this.redrawFace(vis.key, blinkAmt, gazeX, gazeY);

    // Independent right & left arm reach-up gestures toward the mid-air floating screen
    let rightArmPitch = -0.52; // raised toward floating mid-air console
    let leftArmPitch = -0.46;
    let rightArmYaw = 0;
    let leftArmYaw = 0;

    if (this.rightTouchProgress >= 0) {
      const prev = this.rightTouchProgress;
      this.rightTouchProgress += dt / 0.74;
      if (prev < 0.45 && this.rightTouchProgress >= 0.45) {
        this.touchRipple = 0.01;
        this.screenRig.glassMaterial.uniforms.uTouchUv.value.set(0.66 + Math.sin(elapsed * 2.1) * 0.12, 0.48);
      }
      if (this.rightTouchProgress >= 1) {
        this.rightTouchProgress = -1;
      } else {
        const reach = Math.sin(this.rightTouchProgress * Math.PI);
        rightArmPitch = -0.52 - reach * 1.15;
        rightArmYaw = -reach * 0.28;
      }
    }

    if (this.leftTouchProgress >= 0) {
      const prev = this.leftTouchProgress;
      this.leftTouchProgress += dt / 0.78;
      if (prev < 0.45 && this.leftTouchProgress >= 0.45) {
        this.touchRipple = 0.01;
        this.screenRig.glassMaterial.uniforms.uTouchUv.value.set(0.32 + Math.cos(elapsed * 1.9) * 0.12, 0.46);
      }
      if (this.leftTouchProgress >= 1) {
        this.leftTouchProgress = -1;
      } else {
        const reach = Math.sin(this.leftTouchProgress * Math.PI);
        leftArmPitch = -0.46 - reach * 1.10;
        leftArmYaw = reach * 0.28;
      }
    }

    // Screen touch ripple update
    if (this.touchRipple > 0) {
      this.touchRipple += dt / 0.72;
      if (this.touchRipple >= 1) {
        this.touchRipple = -1;
        this.screenRig.glassMaterial.uniforms.uTouchTime.value = 0;
      } else {
        this.screenRig.glassMaterial.uniforms.uTouchTime.value = this.touchRipple;
      }
    }

    // Turn demo (smooth quaternion yaw 180° turn -> pause -> return to face screen)
    if (this.turnTimer >= 0) {
      this.turnTimer += dt;
      const total = 2.4;
      if (this.turnTimer >= total) {
        this.turnTimer = -1;
        this.robotRoot.quaternion.identity();
      } else {
        let angle = 0;
        if (this.turnTimer < 0.55) {
          const t = this.turnTimer / 0.55;
          angle = Math.PI * (t * t * (3 - 2 * t));
        } else if (this.turnTimer < 1.85) {
          angle = Math.PI;
        } else {
          const t = (this.turnTimer - 1.85) / 0.55;
          angle = Math.PI * (1 - t * t * (3 - 2 * t));
        }
        const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), angle);
        this.robotRoot.quaternion.copy(q);
      }
    }

    // Short Walk demo (steps out to side, walks short arc, turns back and returns to screen)
    if (this.walkTimer >= 0) {
      this.walkTimer += dt;
      const dur = 3.4;
      if (this.walkTimer >= dur) {
        this.walkTimer = -1;
        this.robotRoot.position.set(0, 0, 0);
        this.robotRoot.rotation.set(0, 0, 0);
        this.leftLegPivot.rotation.x = 0;
        this.rightLegPivot.rotation.x = 0;
      } else {
        const u = this.walkTimer / dur; // 0..1
        const theta = u * Math.PI * 2;
        const rx = 0.62;
        const rz = 0.42;
        // Loop behind & to side so robot never clips into its own curved screen!
        const px = Math.sin(theta) * rx;
        const pz = (Math.cos(theta) - 1) * rz;
        const vx = Math.cos(theta) * rx;
        const vz = -Math.sin(theta) * rz;

        this.robotRoot.position.set(px, 0, pz);
        // Smoothly face movement direction, then settle back toward +Z (screen) at end
        const moveYaw = Math.atan2(vx, vz);
        const blendBack = u > 0.86 ? (u - 0.86) / 0.14 : 0;
        const targetQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), moveYaw);
        const homeQ = new THREE.Quaternion();
        targetQ.slerp(homeQ, blendBack);
        this.robotRoot.quaternion.slerp(targetQ, Math.min(1, dt * 12));

        // Cute anti-phase leg & arm swing with feet brushing floor
        const stride = Math.sin(this.walkTimer * 10.5) * (1 - blendBack);
        this.leftLegPivot.rotation.x = stride * 0.45;
        this.rightLegPivot.rotation.x = -stride * 0.45;
        leftArmPitch = -0.15 - stride * 0.42;
        rightArmPitch = -0.18 + stride * 0.42;
        this.bodyPivot.position.y = SPHERE_CENTER_Y + Math.abs(stride) * 0.025;
      }
    } else {
      this.leftLegPivot.rotation.x *= Math.max(0, 1 - dt * 10);
      this.rightLegPivot.rotation.x *= Math.max(0, 1 - dt * 10);
    }

    this.leftArmPivot.rotation.x = leftArmPitch;
    this.rightArmPivot.rotation.x = rightArmPitch;
    this.leftArmPivot.rotation.y = leftArmYaw;
    this.rightArmPivot.rotation.y = rightArmYaw;
  }

  public dispose() {
    this.screenRig.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}
