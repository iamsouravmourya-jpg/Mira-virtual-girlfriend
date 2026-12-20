import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm';
import type { Mood } from '../shared/ipc';

export type SceneName = 'terrace' | 'garden' | 'room';
type SpriteKey = 'base' | 'talk' | 'blink' | 'happy' | 'shy' | 'step';

const SCENE_URLS: Record<SceneName, string> = {
  terrace: './scene_terrace.jpg',
  garden: './scene_garden.jpg',
  room: './scene_room.jpg',
};

const SPRITE_URLS: Record<SpriteKey, string> = {
  base: './mira_full_base.jpg',
  talk: './mira_full_talk.jpg',
  blink: './mira_full_blink.jpg',
  happy: './mira_full_happy.jpg',
  shy: './mira_full_shy.jpg',
  step: './mira_full_step.jpg',
};

const ARM_DOWN = -1.24;

interface MoodPreset {
  happy: number;
  relaxed: number;
  tilt: number;
  nod: number;
  gazeX: number;
  gazeY: number;
}

const MOOD_TARGETS: Record<Mood, MoodPreset> = {
  calm: { happy: 0.1, relaxed: 0.25, tilt: 0, nod: 0, gazeX: 0, gazeY: 0 },
  happy: { happy: 0.88, relaxed: 0.08, tilt: 0.04, nod: 0.02, gazeX: 0, gazeY: 0.02 },
  shy: { happy: 0.42, relaxed: 0.35, tilt: -0.14, nod: 0.06, gazeX: 0.09, gazeY: -0.06 },
  thinking: { happy: 0, relaxed: 0.38, tilt: 0.13, nod: -0.05, gazeX: -0.08, gazeY: 0.08 },
};

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));
const expSmooth = (dt: number, speed: number): number => 1 - Math.exp(-Math.max(0, dt) * speed);
const randomBlinkDelay = (): number => 2.5 + Math.random() * 3.0;

/**
 * Removes pure #00FF00 chroma-key green background from a sprite image once at load time,
 * applying smooth edge feathering and green spill suppression so hair/edges have zero halo.
 */
async function chromaKeyToObjectUrl(url: string): Promise<string> {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error(`Failed to load ${url}`));
    img.src = url;
  });

  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return url;

  ctx.drawImage(img, 0, 0);
  const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = frame.data;

  for (let i = 0; i < d.length; i += 4) {
    const r = d[i] ?? 0;
    const g = d[i + 1] ?? 0;
    const b = d[i + 2] ?? 0;
    const maxRb = Math.max(r, b);
    const excess = g - maxRb;

    if (excess > 72 && g > 105) {
      d[i + 3] = 0;
    } else if (excess > 18 && g > 68) {
      const t = clamp((excess - 18) / (72 - 18), 0, 1);
      d[i + 3] = Math.round((1 - t * t) * 255);
      // Despill residual green tint on anti-aliased edge pixels.
      d[i + 1] = Math.min(g, Math.round(maxRb * 1.03 + 6));
    } else if (excess > 6 && g > 90 && r < 140 && b < 140) {
      d[i + 1] = Math.round(maxRb + 4);
    }
  }

  ctx.putImageData(frame, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  return blob ? URL.createObjectURL(blob) : url;
}

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  phase: number;
  alpha: number;
}

interface ScenicRig {
  root: HTMLDivElement;
  bgImg: HTMLImageElement;
  bgFade: HTMLImageElement;
  fxCanvas: HTMLCanvasElement;
  fxCtx: CanvasRenderingContext2D | null;
  ripple: HTMLDivElement;
  actor: HTMLDivElement;
  shadow: HTMLDivElement;
  spriteBox: HTMLDivElement;
  frames: Record<SpriteKey, HTMLImageElement>;
  objectUrls: string[];
  particles: Particle[];
  posX: number; // normalized 0.18..0.82 across floor width
  targetX: number;
  facing: 1 | -1;
  walkCycle: number;
  waveUntil: number;
  nextStroll: number;
  shyUntil: number;
  spriteAlpha: Record<SpriteKey, number>;
  ready: boolean;
}

export class AvatarStage {
  onFrame: (() => void) | null = null;
  onSceneChange: ((s: SceneName) => void) | null = null;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(26, 360 / 520, 0.1, 20);
  private readonly clock = new THREE.Clock();
  private vrm: VRM | null = null;
  private scenic: ScenicRig | null = null;
  private currentScene: SceneName = 'terrace';
  private analyser: AnalyserNode | null = null;
  private readonly td = new Float32Array(1024);
  private readonly fd = new Uint8Array(512);
  private mood: Mood = 'calm';
  private mouthTargetZero = true;

  private cur = {
    happy: 0.1,
    relaxed: 0.25,
    tilt: 0,
    nod: 0,
    aa: 0,
    ih: 0,
    ou: 0,
    lookX: 0,
    lookY: 0,
  };

  private pointer = { x: 0, y: 0, lastMove: 0 };
  private nextBlink = randomBlinkDelay();
  private blinkT = -1;
  private microTarget = { x: 0, y: 0 };
  private nextMicro = 2.8;
  private hipsBaseY = 0;
  private hasOuExpression = true;
  private vrmFrame: { centerY: number; height: number; width: number } | null = null;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, premultipliedAlpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x000000, 0);
    this.camera.position.set(0, 1.2, 2.3);
    this.camera.lookAt(0, 1.2, 0);

    const key = new THREE.DirectionalLight(0xffffff, Math.PI);
    key.position.set(1, 1.2, 1.5);
    const rim = new THREE.DirectionalLight(0x38bdf8, 0.85);
    rim.position.set(-1.4, 1.1, -1.2);
    this.scene.add(key, rim, new THREE.AmbientLight(0xffffff, 0.72));

    window.addEventListener(
      'pointermove',
      (e) => {
        const w = Math.max(1, window.innerWidth);
        const h = Math.max(1, window.innerHeight);
        this.pointer.x = ((e.clientX / w) * 2 - 1) * 0.24;
        this.pointer.y = (-(e.clientY / h) * 2 + 1) * 0.14;
        this.pointer.lastMove = this.clock.elapsedTime;
      },
      { passive: true },
    );

    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
    this.renderer.setAnimationLoop(() => this.frame());
  }

  attachAnalyser(a: AnalyserNode): void {
    this.analyser = a;
  }

  setMood(m: Mood): void {
    this.mood = m;
    if (this.scenic) {
      if (m === 'happy') this.scenic.waveUntil = Math.max(this.scenic.waveUntil, this.clock.elapsedTime + 3.2);
      if (m === 'shy') this.scenic.shyUntil = Math.max(this.scenic.shyUntil, this.clock.elapsedTime + 4.2);
    }
  }

  setSpeaking(active: boolean): void {
    if (active) this.mouthTargetZero = false;
  }

  resetMouth(): void {
    this.mouthTargetZero = true;
  }

  setScene(name: SceneName): void {
    if (this.currentScene === name) return;
    this.currentScene = name;
    this.onSceneChange?.(name);
    const s = this.scenic;
    if (!s) return;

    s.bgFade.src = SCENE_URLS[name];
    s.bgFade.style.opacity = '0';
    window.requestAnimationFrame(() => {
      s.bgFade.style.opacity = '1';
      window.setTimeout(() => {
        s.bgImg.src = SCENE_URLS[name];
        s.bgFade.style.opacity = '0';
      }, 650);
    });
    this.initParticles(s, name);
  }

  getScene(): SceneName {
    return this.currentScene;
  }

  triggerWave(): void {
    if (!this.scenic) return;
    this.scenic.waveUntil = this.clock.elapsedTime + 3.4;
    this.mood = 'happy';
  }

  triggerShy(): void {
    if (!this.scenic) return;
    this.scenic.shyUntil = this.clock.elapsedTime + 4.2;
    this.mood = 'shy';
  }

  walkTo(normalizedX?: number): void {
    const s = this.scenic;
    if (!s) return;
    const x =
      typeof normalizedX === 'number'
        ? clamp(normalizedX, 0.2, 0.8)
        : clamp(s.posX < 0.5 ? 0.62 + Math.random() * 0.16 : 0.22 + Math.random() * 0.16, 0.2, 0.8);
    s.targetX = x;
    s.facing = x >= s.posX ? 1 : -1;
    s.nextStroll = this.clock.elapsedTime + 11 + Math.random() * 6;
    this.showRipple(s, x);
  }

  private showRipple(s: ScenicRig, normX: number): void {
    s.ripple.style.left = `${(normX * 100).toFixed(1)}%`;
    s.ripple.classList.remove('active');
    void s.ripple.offsetWidth;
    s.ripple.classList.add('active');
  }

  async load(url: string): Promise<'vrm' | 'scenic'> {
    try {
      await this.loadVrm(url);
      return 'vrm';
    } catch {
      await this.ensureScenicAvatar();
      return 'scenic';
    }
  }

  async loadFile(file: File): Promise<void> {
    const objectUrl = URL.createObjectURL(file);
    try {
      await this.loadVrm(objectUrl);
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  private async loadVrm(url: string): Promise<void> {
    const res = await fetch(url, { method: 'GET' });
    if (!res.ok) throw new Error(`VRM fetch failed (${res.status})`);
    const contentType = res.headers.get('content-type') ?? '';
    if (contentType.includes('text/html')) throw new Error('avatar.vrm not found');
    const buf = await res.arrayBuffer();

    const loader = new GLTFLoader();
    loader.register((p) => new VRMLoaderPlugin(p));
    const gltf = await loader.parseAsync(buf, '');
    const vrm = gltf.userData.vrm as VRM | undefined;
    if (!vrm) throw new Error('Invalid VRM asset');

    if (this.vrm) {
      this.scene.remove(this.vrm.scene);
      VRMUtils.deepDispose(this.vrm.scene);
    }
    if (this.scenic) {
      this.scenic.actor.hidden = true;
      this.scenic.shadow.hidden = true;
    }
    this.canvas.style.opacity = '1';

    VRMUtils.removeUnnecessaryVertices(gltf.scene);
    VRMUtils.combineSkeletons(gltf.scene);
    VRMUtils.rotateVRM0(vrm);
    vrm.scene.traverse((o) => {
      o.frustumCulled = false;
    });
    this.scene.add(vrm.scene);
    this.vrm = vrm;
    this.hasOuExpression = Boolean(vrm.expressionManager?.getExpression('ou'));

    const l = vrm.humanoid.getNormalizedBoneNode('leftUpperArm');
    const r = vrm.humanoid.getNormalizedBoneNode('rightUpperArm');
    if (l) {
      l.rotation.z = -ARM_DOWN;
      l.rotation.x = 0.08;
    }
    if (r) {
      r.rotation.z = ARM_DOWN;
      r.rotation.x = 0.08;
    }
    const lf = vrm.humanoid.getNormalizedBoneNode('leftLowerArm');
    const rf = vrm.humanoid.getNormalizedBoneNode('rightLowerArm');
    if (lf) lf.rotation.z = 0.14;
    if (rf) rf.rotation.z = -0.14;

    const hips = vrm.humanoid.getNormalizedBoneNode('hips');
    if (hips) this.hipsBaseY = hips.position.y;

    // Bounding-box + bone framing: head-to-torso portrait with safe top/bottom headroom,
    // recomputed on every resize so the avatar is never cropped at any window size.
    vrm.scene.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(vrm.scene);
    const size = box.getSize(new THREE.Vector3());
    const headPos = new THREE.Vector3();
    const hipsPos = new THREE.Vector3();
    const headNode = vrm.humanoid.getNormalizedBoneNode('head');
    const hipsNode = vrm.humanoid.getNormalizedBoneNode('hips');
    headNode?.getWorldPosition(headPos);
    hipsNode?.getWorldPosition(hipsPos);
    const headTop = headNode ? Math.max(box.max.y, headPos.y + 0.12) : box.max.y;
    const top = headTop + 0.08; // breathing room above the head
    const bottom = hipsNode ? hipsPos.y - 0.42 : Math.max(box.min.y, box.min.y + size.y * 0.3);
    const height = Math.max(0.4, top - bottom);
    this.vrmFrame = {
      centerY: (top + bottom) / 2,
      height,
      width: Math.max(0.3, size.x),
    };
    this.frameAvatar();
    this.resize();
  }

  private async ensureScenicAvatar(): Promise<void> {
    if (this.scenic) return;
    const host = this.canvas.parentElement;
    if (!host) return;

    const root = document.createElement('div');
    root.className = 'scenic-stage';

    const bgImg = document.createElement('img');
    bgImg.src = SCENE_URLS[this.currentScene];
    bgImg.alt = 'Scenic background';
    bgImg.className = 'scenic-bg';
    bgImg.draggable = false;

    const bgFade = document.createElement('img');
    bgFade.alt = '';
    bgFade.className = 'scenic-bg scenic-bg-fade';
    bgFade.draggable = false;

    const vignette = document.createElement('div');
    vignette.className = 'scenic-vignette';

    const fxCanvas = document.createElement('canvas');
    fxCanvas.className = 'scenic-fx';

    const ripple = document.createElement('div');
    ripple.className = 'ground-ripple';

    const shadow = document.createElement('div');
    shadow.className = 'ground-shadow';

    const actor = document.createElement('div');
    actor.className = 'mira-actor';

    const spriteBox = document.createElement('div');
    spriteBox.className = 'mira-sprite-box';

    const keys: SpriteKey[] = ['base', 'talk', 'blink', 'happy', 'shy', 'step'];
    const objectUrls: string[] = [];
    const frames = {} as Record<SpriteKey, HTMLImageElement>;

    await Promise.all(
      keys.map(async (k, idx) => {
        const cleanUrl = await chromaKeyToObjectUrl(SPRITE_URLS[k]);
        objectUrls.push(cleanUrl);
        const img = document.createElement('img');
        img.src = cleanUrl;
        img.alt = k === 'base' ? 'Mira' : '';
        img.className = 'mira-sprite';
        img.style.zIndex = String(idx + 1);
        img.style.opacity = k === 'base' ? '1' : '0';
        img.draggable = false;
        spriteBox.appendChild(img);
        frames[k] = img;
      }),
    );

    actor.appendChild(spriteBox);
    root.append(bgImg, bgFade, vignette, ripple, shadow, actor, fxCanvas);
    host.prepend(root);
    this.canvas.style.opacity = '0';

    // Click anywhere on the scenic floor to make Mira walk there smoothly!
    root.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, input, form, .stage-toolbar')) return;
      const rect = root.getBoundingClientRect();
      if (rect.width <= 0) return;
      const normX = (e.clientX - rect.left) / rect.width;
      this.walkTo(normX);
    });

    const rig: ScenicRig = {
      root,
      bgImg,
      bgFade,
      fxCanvas,
      fxCtx: fxCanvas.getContext('2d'),
      ripple,
      actor,
      shadow,
      spriteBox,
      frames,
      objectUrls,
      particles: [],
      posX: 0.5,
      targetX: 0.5,
      facing: 1,
      walkCycle: 0,
      waveUntil: this.clock.elapsedTime + 2.8, // friendly greeting wave when page opens!
      nextStroll: this.clock.elapsedTime + 9.5,
      shyUntil: 0,
      spriteAlpha: { base: 1, talk: 0, blink: 0, happy: 0, shy: 0, step: 0 },
      ready: true,
    };

    this.initParticles(rig, this.currentScene);
    this.resizeFx(rig);
    new ResizeObserver(() => this.resizeFx(rig)).observe(root);
    this.scenic = rig;
  }

  private resizeFx(rig: ScenicRig): void {
    const w = Math.max(1, rig.root.clientWidth);
    const h = Math.max(1, rig.root.clientHeight);
    rig.fxCanvas.width = w;
    rig.fxCanvas.height = h;
  }

  private initParticles(rig: ScenicRig, scene: SceneName): void {
    const count = scene === 'garden' ? 28 : scene === 'terrace' ? 22 : 14;
    rig.particles = Array.from({ length: count }, () => ({
      x: Math.random(),
      y: Math.random(),
      vx: scene === 'garden' ? 0.015 + Math.random() * 0.025 : (Math.random() - 0.5) * 0.008,
      vy: scene === 'garden' ? 0.022 + Math.random() * 0.028 : -0.005 - Math.random() * 0.01,
      size: scene === 'garden' ? 3.5 + Math.random() * 4.5 : 1.8 + Math.random() * 2.6,
      phase: Math.random() * Math.PI * 2,
      alpha: 0.35 + Math.random() * 0.5,
    }));
  }

  private resize(): void {
    const w = this.canvas.clientWidth || this.canvas.parentElement?.clientWidth || 360;
    const h = this.canvas.clientHeight || this.canvas.parentElement?.clientHeight || 520;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    if (this.vrm) this.frameAvatar();
    this.camera.updateProjectionMatrix();
  }

  /** Full-portrait framing computed from the loaded VRM's bounding box and head/hips bones. */
  private frameAvatar(): void {
    const f = this.vrmFrame;
    if (!f) return;
    const fovRad = (this.camera.fov * Math.PI) / 180;
    const fitV = (f.height * 1.22) / 2 / Math.tan(fovRad / 2); // comfortable head + torso headroom
    const hFov = 2 * Math.atan(Math.tan(fovRad / 2) * Math.max(0.2, this.camera.aspect));
    const fitH = (f.width * 1.18) / 2 / Math.tan(hFov / 2);
    const dist = Math.max(0.5, Math.min(12, Math.max(fitV, fitH)));
    this.camera.near = Math.max(0.05, dist / 60);
    this.camera.far = dist * 40;
    this.camera.position.set(0, f.centerY, dist);
    this.camera.lookAt(0, f.centerY, 0);
    this.camera.updateProjectionMatrix();
  }

  private updateLipSync(dt: number): void {
    let tgtAa = 0;
    let tgtIh = 0;
    let tgtOu = 0;

    if (this.analyser && !this.mouthTargetZero) {
      this.analyser.getFloatTimeDomainData(this.td);
      this.analyser.getByteFrequencyData(this.fd);

      let sumSq = 0;
      for (const v of this.td) sumSq += v * v;
      const rms = Math.sqrt(sumSq / this.td.length);
      const level = Math.min(1, Math.max(0, (rms - 0.012) * 11.5));

      const bandAvg = (a: number, b: number): number => {
        let total = 0;
        for (let i = a; i < b; i++) total += this.fd[i] ?? 0;
        return total / Math.max(1, b - a);
      };

      const low = bandAvg(2, 12);
      const mid = bandAvg(12, 42);
      const high = bandAvg(42, 100);
      const sum = low + mid + high + 1e-6;

      tgtAa = level * (0.45 + 0.55 * (mid / sum));
      tgtIh = level * 0.42 * (high / sum);
      tgtOu = level * 0.48 * (low / sum);
    }

    const aaAlpha = expSmooth(dt, tgtAa > this.cur.aa ? 22 : 12);
    const vowelAlpha = expSmooth(dt, this.mouthTargetZero ? 12 : 16);

    this.cur.aa = lerp(this.cur.aa, tgtAa, aaAlpha);
    this.cur.ih = lerp(this.cur.ih, tgtIh, vowelAlpha);
    this.cur.ou = lerp(this.cur.ou, tgtOu, vowelAlpha);

    if (this.cur.aa < 0.002 && this.mouthTargetZero) this.cur.aa = 0;
    if (this.cur.ih < 0.002 && this.mouthTargetZero) this.cur.ih = 0;
    if (this.cur.ou < 0.002 && this.mouthTargetZero) this.cur.ou = 0;
  }

  private updateBlink(t: number, dt: number): number {
    if (this.blinkT < 0 && t > this.nextBlink) this.blinkT = 0;
    if (this.blinkT < 0) return 0;
    this.blinkT += dt;
    const p = this.blinkT / 0.16;
    if (p >= 1) {
      this.blinkT = -1;
      this.nextBlink = t + randomBlinkDelay();
      return 0;
    }
    return Math.sin(p * Math.PI);
  }

  private frame(): void {
    const dt = Math.min(0.05, this.clock.getDelta());
    const t = this.clock.elapsedTime;
    this.onFrame?.();
    this.updateLipSync(dt);

    if (t > this.nextMicro) {
      this.nextMicro = t + 2.4 + Math.random() * 2.8;
      this.microTarget = {
        x: (Math.random() - 0.5) * 0.09,
        y: (Math.random() - 0.5) * 0.05,
      };
    }

    const pointerIdle = t - this.pointer.lastMove > 4.0;
    const preset = MOOD_TARGETS[this.mood];
    const desiredLookX = (pointerIdle ? this.microTarget.x : this.pointer.x * 0.8 + this.microTarget.x * 0.25) + preset.gazeX;
    const desiredLookY = (pointerIdle ? this.microTarget.y : this.pointer.y * 0.7 + this.microTarget.y * 0.2) + preset.gazeY;

    const moodAlpha = expSmooth(dt, 4.2);
    const lookAlpha = expSmooth(dt, 3.8);

    this.cur.happy = lerp(this.cur.happy, preset.happy, moodAlpha);
    this.cur.relaxed = lerp(this.cur.relaxed, preset.relaxed, moodAlpha);
    this.cur.tilt = lerp(this.cur.tilt, preset.tilt, moodAlpha);
    this.cur.nod = lerp(this.cur.nod, preset.nod, moodAlpha);
    this.cur.lookX = lerp(this.cur.lookX, desiredLookX, lookAlpha);
    this.cur.lookY = lerp(this.cur.lookY, desiredLookY, lookAlpha);

    const blink = this.updateBlink(t, dt);

    if (this.vrm) {
      this.animateVrm(this.vrm, t, dt, blink);
      this.renderer.render(this.scene, this.camera);
    } else if (this.scenic) {
      this.animateScenic(this.scenic, t, dt, blink);
    }
  }

  private animateScenic(s: ScenicRig, t: number, dt: number, blink: number): void {
    // Autonomous relaxed strolling across the deck when idle (not talking).
    const isSpeaking = !this.mouthTargetZero || this.cur.aa > 0.05;
    if (!isSpeaking && t > s.nextStroll) {
      s.nextStroll = t + 10 + Math.random() * 8;
      s.targetX = clamp(0.28 + Math.random() * 0.44, 0.24, 0.76);
      s.facing = s.targetX >= s.posX ? 1 : -1;
    }

    const dx = s.targetX - s.posX;
    const moving = Math.abs(dx) > 0.008;
    if (moving) {
      const speed = 0.14;
      const step = Math.sign(dx) * Math.min(Math.abs(dx), speed * dt);
      s.posX += step;
      s.walkCycle += dt * 7.5;
    } else {
      s.walkCycle = 0;
    }

    // Subtle background parallax matching pointer and Mira's position.
    const bgShiftX = (0.5 - s.posX) * 18 - this.cur.lookX * 26;
    const bgShiftY = -this.cur.lookY * 14;
    s.bgImg.style.transform = `translate3d(${bgShiftX.toFixed(1)}px, ${bgShiftY.toFixed(1)}px, 0) scale(1.06)`;
    s.bgFade.style.transform = s.bgImg.style.transform;

    // Position actor & grounded shadow directly on the wooden deck plane.
    const breath = Math.sin(t * 1.65);
    const sway = Math.sin(t * 0.55);
    const walkBob = moving ? Math.abs(Math.sin(s.walkCycle)) * 11 : 0;
    const talkLean = isSpeaking ? 1.035 + this.cur.aa * 0.015 : 1.0;

    const leftPct = (s.posX * 100).toFixed(3);
    s.actor.style.left = `${leftPct}%`;
    s.shadow.style.left = `${leftPct}%`;

    const flipX = moving ? s.facing : 1;
    const tiltDeg = moving
      ? Math.sin(s.walkCycle) * 1.8 * s.facing
      : t < s.waveUntil
        ? Math.sin(t * 5.2) * 1.8
        : this.cur.tilt * 10 + sway * 0.65;

    const scaleX = talkLean * (1 + breath * 0.004) * flipX;
    const scaleY = talkLean * (1 + breath * 0.009) - (moving ? Math.abs(Math.sin(s.walkCycle)) * 0.012 : 0);
    const shiftY = -walkBob - breath * 2.5 - (isSpeaking ? this.cur.aa * 3.5 : 0);
    s.spriteBox.style.transform = `translate3d(${(this.cur.lookX * 10).toFixed(2)}px, ${shiftY.toFixed(2)}px, 0) rotate(${tiltDeg.toFixed(2)}deg) scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)})`;

    // Shadow reacts realistically to step height & movement.
    const shadowScale = (1 - walkBob / 55) * (moving ? 0.92 : 1) * talkLean;
    s.shadow.style.transform = `translateX(-50%) scale(${shadowScale.toFixed(3)}, 1)`;
    s.shadow.style.opacity = (0.58 - walkBob * 0.016).toFixed(3);

    // Choose active expression/pose sprite smoothly.
    const talkAmt = isSpeaking ? Math.min(1, Math.pow(this.cur.aa * 1.6 + this.cur.ou * 0.4, 0.8)) : 0;
    let primary: SpriteKey = 'base';
    if (moving) primary = 'step';
    else if (t < s.waveUntil && talkAmt < 0.25) primary = 'happy';
    else if ((this.mood === 'shy' || t < s.shyUntil) && talkAmt < 0.25) primary = 'shy';
    else if (talkAmt > 0.14) primary = 'talk';
    else if (blink > 0.35) primary = 'blink';

    const fastFade = expSmooth(dt, primary === 'talk' || primary === 'blink' ? 28 : 11);
    (['base', 'talk', 'blink', 'happy', 'shy', 'step'] as const).forEach((k) => {
      const target = k === primary ? 1 : k === 'base' && primary !== 'step' && primary !== 'shy' && primary !== 'happy' ? 0.95 : 0;
      s.spriteAlpha[k] = lerp(s.spriteAlpha[k], target, fastFade);
      s.frames[k].style.opacity = (s.spriteAlpha[k] > 0.02 ? s.spriteAlpha[k] : 0).toFixed(3);
    });

    this.drawParticles(s, dt, t);
  }

  private drawParticles(s: ScenicRig, dt: number, t: number): void {
    const ctx = s.fxCtx;
    if (!ctx) return;
    const w = s.fxCanvas.width;
    const h = s.fxCanvas.height;
    ctx.clearRect(0, 0, w, h);

    const isGarden = this.currentScene === 'garden';
    const isTerrace = this.currentScene === 'terrace';

    for (const p of s.particles) {
      p.x += (p.vx + Math.sin(t * 0.9 + p.phase) * (isGarden ? 0.012 : 0.004)) * dt;
      p.y += p.vy * dt;

      if (p.y > 1.05) {
        p.y = -0.05;
        p.x = Math.random();
      } else if (p.y < -0.05) {
        p.y = 1.05;
        p.x = Math.random();
      }
      if (p.x > 1.05) p.x = -0.05;
      else if (p.x < -0.05) p.x = 1.05;

      const px = p.x * w;
      const py = p.y * h;
      const twinkle = 0.65 + Math.sin(t * 2.2 + p.phase) * 0.35;

      ctx.save();
      if (isGarden) {
        ctx.translate(px, py);
        ctx.rotate(t * 1.4 + p.phase);
        ctx.fillStyle = `rgba(255, 198, 218, ${(p.alpha * twinkle).toFixed(3)})`;
        ctx.beginPath();
        ctx.ellipse(0, 0, p.size, p.size * 0.56, 0, 0, Math.PI * 2);
        ctx.fill();
      } else if (isTerrace) {
        ctx.fillStyle = `rgba(253, 224, 145, ${(p.alpha * twinkle * 0.85).toFixed(3)})`;
        ctx.shadowColor = 'rgba(251, 191, 36, 0.8)';
        ctx.shadowBlur = 10;
        ctx.beginPath();
        ctx.arc(px, py, p.size, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = `rgba(186, 230, 253, ${(p.alpha * twinkle * 0.5).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(px, py, p.size * 0.85, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  private animateVrm(vrm: VRM, t: number, dt: number, blink: number): void {
    const bone = (
      n:
        | 'hips'
        | 'spine'
        | 'chest'
        | 'neck'
        | 'head'
        | 'leftUpperArm'
        | 'rightUpperArm'
        | 'leftLowerArm'
        | 'rightLowerArm',
    ) => vrm.humanoid.getNormalizedBoneNode(n);

    const hips = bone('hips');
    const spine = bone('spine');
    const chest = bone('chest');
    const neck = bone('neck');
    const head = bone('head');
    const lArm = bone('leftUpperArm');
    const rArm = bone('rightUpperArm');
    const lFore = bone('leftLowerArm');
    const rFore = bone('rightLowerArm');

    const breath = Math.sin(t * 1.65);
    const sway = Math.sin(t * 0.48);

    if (hips) {
      hips.rotation.y = sway * 0.032;
      hips.position.y = this.hipsBaseY + breath * 0.004;
    }
    if (spine) {
      spine.rotation.x = breath * 0.015;
      spine.rotation.z = sway * 0.015;
    }
    if (chest) chest.rotation.x = Math.sin(t * 1.65 + 0.35) * 0.02;
    if (neck) {
      neck.rotation.y = this.cur.lookX * 0.45 + Math.sin(t * 0.55) * 0.025;
      neck.rotation.x = -this.cur.lookY * 0.35;
    }
    if (head) {
      head.rotation.y = this.cur.lookX * 0.55 + Math.sin(t * 0.62 + 0.7) * 0.03;
      head.rotation.z = Math.sin(t * 0.41) * 0.022 + this.cur.tilt;
      head.rotation.x = -this.cur.lookY * 0.5 + this.cur.nod + Math.sin(t * 0.52) * 0.015 + this.cur.aa * 0.035;
    }
    if (lArm) {
      lArm.rotation.z = -ARM_DOWN + Math.sin(t * 1.25) * 0.028;
      lArm.rotation.x = 0.08 + Math.sin(t * 0.8) * 0.03;
    }
    if (lFore) lFore.rotation.z = 0.14 + Math.sin(t * 1.25 + 0.3) * 0.03;
    if (rArm) {
      rArm.rotation.z = ARM_DOWN - Math.sin(t * 1.25 + 0.7) * 0.028;
      rArm.rotation.x = 0.08 - Math.sin(t * 0.8 + 0.4) * 0.03;
    }
    if (rFore) rFore.rotation.z = -0.14 - Math.sin(t * 1.25 + 0.9) * 0.03;

    const em = vrm.expressionManager;
    if (em) {
      em.setValue('blink', blink);
      em.setValue('happy', Math.min(1, this.cur.happy));
      em.setValue('relaxed', Math.min(1, this.cur.relaxed));
      em.setValue('aa', Math.min(1, this.cur.aa));
      em.setValue('ih', Math.min(1, this.cur.ih));
      em.setValue(this.hasOuExpression ? 'ou' : 'oh', Math.min(1, this.cur.ou));
    }

    vrm.update(dt);
  }
}