import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm';
import type { AssistantState, Mood } from '../shared/ipc';

export type SceneName = 'terrace' | 'garden' | 'room' | 'desk';
type SpriteKey = 'base' | 'talk' | 'blink' | 'happy' | 'shy' | 'step';

const SCENE_URLS: Record<Exclude<SceneName, 'desk'>, string> = {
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
  try {
    const img = new Image();
    // Never set crossOrigin='anonymous' on file:// or same-origin relative URLs — Electron file:// blocks it.
    if (/^https?:\/\//i.test(url) && !url.startsWith(window.location.origin)) {
      img.crossOrigin = 'anonymous';
    }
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
  } catch {
    // Graceful fallback (e.g. file:// tainted canvas) so the scenic stage still renders reliably.
    return url;
  }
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
  vignette: HTMLDivElement;
  fxCanvas: HTMLCanvasElement;
  fxCtx: CanvasRenderingContext2D | null;
  ripple: HTMLDivElement;
  actor: HTMLDivElement;
  shadow: HTMLDivElement;
  spriteBox: HTMLDivElement;
  frames: Partial<Record<SpriteKey, HTMLImageElement>>;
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
  spritesLoaded: boolean;
  ready: boolean;
}

interface HudAnchors {
  aw: number;
  ah: number;
  faceX: number;
  eyeY: number;
  haloY: number;
  leftHandX: number;
  leftHandY: number;
  rightHandX: number;
  rightHandY: number;
  consoleX: number;
  consoleY: number;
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
  private assistantState: AssistantState = 'idle';
  private taskLabel = '';
  private hudIntensity = 0;
  private gestureIntensity = 0;
  private demoTaskUntil = 0;
  private demoBurstFired = false;
  private burst: { ok: boolean; startedAt: number } | null = null;
  private readonly reducedMotion =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, premultipliedAlpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x000000, 0);
    // sRGB output + soft MToon lighting + ACES tone-mapping keep VRM skin/face natural (never blown-out white).
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.78;
    this.camera.position.set(0, 1.2, 2.3);
    this.camera.lookAt(0, 1.2, 0);

    const key = new THREE.DirectionalLight(0xfff5eb, 0.62);
    key.position.set(1, 1.2, 1.5);
    const rim = new THREE.DirectionalLight(0x38bdf8, 0.26);
    rim.position.set(-1.4, 1.1, -1.2);
    this.scene.add(key, rim, new THREE.AmbientLight(0xe2e8f0, 0.26));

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

  setAssistantState(state: AssistantState, label?: string): void {
    this.assistantState = state;
    if (typeof label === 'string') {
      this.taskLabel = label.trim().slice(0, 34);
    } else if (state === 'thinking') {
      this.taskLabel = this.taskLabel || 'Processing...';
    } else if (state === 'transcribing') {
      this.taskLabel = 'Understanding Voice...';
    } else if (state === 'acting') {
      this.taskLabel = this.taskLabel || 'Executing Task...';
    } else if (state === 'idle') {
      if (this.clock.elapsedTime >= this.demoTaskUntil) {
        this.taskLabel = '';
      }
    }
    if (state === 'acting' && this.scenic) {
      this.scenic.nextStroll = Math.max(this.scenic.nextStroll, this.clock.elapsedTime + 7);
    }
  }

  triggerTaskBurst(ok: boolean): void {
    this.burst = { ok, startedAt: this.clock.elapsedTime };
  }

  triggerTaskDemo(label = 'Scanning Screen...'): void {
    const now = this.clock.elapsedTime;
    this.demoTaskUntil = now + 4.4;
    this.demoBurstFired = false;
    this.taskLabel = label.trim().slice(0, 34);
    if (this.scenic) {
      // Gently center Ammu so the goggles, console, and hand arcs are framed cleanly.
      if (Math.abs(this.scenic.posX - 0.5) > 0.14) {
        this.scenic.targetX = 0.5;
        this.scenic.facing = this.scenic.targetX >= this.scenic.posX ? 1 : -1;
      }
      this.scenic.nextStroll = Math.max(this.scenic.nextStroll, now + 8);
    }
  }

  setScene(name: SceneName): void {
    if (this.currentScene === name) return;
    this.currentScene = name;
    document.body.dataset.bg = name === 'desk' ? 'desk' : 'scene';
    this.onSceneChange?.(name);
    const s = this.scenic;
    if (!s) return;

    if (name === 'desk') {
      s.bgImg.hidden = true;
      s.bgFade.hidden = true;
      s.vignette.hidden = true;
      s.bgFade.style.opacity = '0';
      this.initParticles(s, name);
      return;
    }

    const url = SCENE_URLS[name];
    s.bgImg.hidden = false;
    s.bgFade.hidden = false;
    s.vignette.hidden = false;
    s.bgFade.src = url;
    s.bgFade.style.opacity = '0';
    window.requestAnimationFrame(() => {
      s.bgFade.style.opacity = '1';
      window.setTimeout(() => {
        if (this.currentScene === name) {
          s.bgImg.src = url;
        }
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
      await this.ensureScenicAvatar(true);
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
    // Keep the scenic backdrop, particles, and holographic HUD stage mounted behind the 3D VRM avatar.
    await this.ensureScenicAvatar(false);
    if (this.scenic) {
      this.scenic.actor.hidden = true;
      this.scenic.shadow.hidden = true;
      this.scenic.ripple.hidden = true;
    }
    document.body.dataset.bg = this.currentScene === 'desk' ? 'desk' : 'scene';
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

  private async ensureScenicAvatar(loadSprites = true): Promise<void> {
    const decodeSprites = async (rig: ScenicRig): Promise<void> => {
      if (rig.spritesLoaded) return;
      const keys: SpriteKey[] = ['base', 'talk', 'blink', 'happy', 'shy', 'step'];
      await Promise.all(
        keys.map(async (k, idx) => {
          const cleanUrl = await chromaKeyToObjectUrl(SPRITE_URLS[k]);
          if (cleanUrl.startsWith('blob:')) rig.objectUrls.push(cleanUrl);
          const img = document.createElement('img');
          img.src = cleanUrl;
          img.alt = k === 'base' ? 'Ammu' : '';
          img.className = 'mira-sprite';
          img.style.zIndex = String(idx + 1);
          img.style.opacity = k === 'base' ? '1' : '0';
          img.draggable = false;
          rig.spriteBox.appendChild(img);
          rig.frames[k] = img;
        }),
      );
      rig.spritesLoaded = true;
    };

    if (this.scenic) {
      if (loadSprites) {
        await decodeSprites(this.scenic);
        this.scenic.actor.hidden = false;
        this.scenic.shadow.hidden = false;
        this.scenic.ripple.hidden = false;
        this.canvas.style.opacity = '0';
      }
      return;
    }

    const host = this.canvas.parentElement;
    if (!host) return;

    const root = document.createElement('div');
    root.className = 'scenic-stage';

    const bgScene = this.currentScene === 'desk' ? 'terrace' : this.currentScene;
    const isDesk = this.currentScene === 'desk';
    document.body.dataset.bg = isDesk ? 'desk' : 'scene';

    const bgImg = document.createElement('img');
    bgImg.src = SCENE_URLS[bgScene];
    bgImg.alt = 'Scenic background';
    bgImg.className = 'scenic-bg';
    bgImg.draggable = false;
    bgImg.hidden = isDesk;

    const bgFade = document.createElement('img');
    bgFade.alt = '';
    bgFade.className = 'scenic-bg scenic-bg-fade';
    bgFade.draggable = false;
    bgFade.hidden = isDesk;

    const vignette = document.createElement('div');
    vignette.className = 'scenic-vignette';
    vignette.hidden = isDesk;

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

    actor.appendChild(spriteBox);
    if (!loadSprites) {
      actor.hidden = true;
      shadow.hidden = true;
      ripple.hidden = true;
    }
    // Mount the scenic background immediately so the window is never transparent while sprites decode.
    root.append(bgImg, bgFade, vignette, ripple, shadow, actor, fxCanvas);
    host.prepend(root);
    if (loadSprites) {
      this.canvas.style.opacity = '0';
    }

    // Click anywhere on the scenic floor to make Ammu walk there smoothly!
    root.addEventListener('click', (e) => {
      if (this.vrm) return;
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
      vignette,
      fxCanvas,
      fxCtx: fxCanvas.getContext('2d'),
      ripple,
      actor,
      shadow,
      spriteBox,
      frames: {},
      objectUrls: [],
      particles: [],
      posX: 0.5,
      targetX: 0.5,
      facing: 1,
      walkCycle: 0,
      waveUntil: this.clock.elapsedTime + 2.8, // friendly greeting wave when page opens!
      nextStroll: this.clock.elapsedTime + 9.5,
      shyUntil: 0,
      spriteAlpha: { base: 1, talk: 0, blink: 0, happy: 0, shy: 0, step: 0 },
      spritesLoaded: false,
      ready: true,
    };

    if (loadSprites) {
      await decodeSprites(rig);
    }

    this.initParticles(rig, this.currentScene);
    this.resizeFx(rig);
    new ResizeObserver(() => this.resizeFx(rig)).observe(root);
    this.scenic = rig;
  }

  private resizeFx(rig: ScenicRig): void {
    const w = Math.max(1, rig.root.clientWidth);
    const h = Math.max(1, rig.root.clientHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    rig.fxCanvas.width = Math.round(w * dpr);
    rig.fxCanvas.height = Math.round(h * dpr);
    rig.fxCanvas.style.width = `${w}px`;
    rig.fxCanvas.style.height = `${h}px`;
    if (rig.fxCtx) {
      rig.fxCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  private initParticles(rig: ScenicRig, scene: SceneName): void {
    if (scene === 'desk') {
      rig.particles = [];
      return;
    }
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
      if (this.scenic) {
        if (this.currentScene !== 'desk') {
          const bgShiftX = -this.cur.lookX * 26;
          const bgShiftY = -this.cur.lookY * 14;
          this.scenic.bgImg.style.transform = `translate3d(${bgShiftX.toFixed(1)}px, ${bgShiftY.toFixed(1)}px, 0) scale(1.06)`;
          this.scenic.bgFade.style.transform = this.scenic.bgImg.style.transform;
        }
        this.drawParticles(this.scenic, dt, t);
        this.drawHudOverlay(this.scenic, dt, t, this.getVrmHudAnchors(this.vrm, this.scenic));
      }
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

    // Subtle background parallax matching pointer and Ammu's position.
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
      const img = s.frames[k];
      if (!img) return;
      const target = k === primary ? 1 : k === 'base' && primary !== 'step' && primary !== 'shy' && primary !== 'happy' ? 0.95 : 0;
      s.spriteAlpha[k] = lerp(s.spriteAlpha[k], target, fastFade);
      img.style.opacity = (s.spriteAlpha[k] > 0.02 ? s.spriteAlpha[k] : 0).toFixed(3);
    });

    this.drawParticles(s, dt, t);
    this.drawHudOverlay(s, dt, t);
  }

  private drawParticles(s: ScenicRig, dt: number, t: number): void {
    const ctx = s.fxCtx;
    if (!ctx) return;
    const w = Math.max(1, s.root.clientWidth);
    const h = Math.max(1, s.root.clientHeight);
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

  private getVrmHudAnchors(vrm: VRM, s: ScenicRig): HudAnchors {
    const w = Math.max(1, s.root.clientWidth);
    const h = Math.max(1, s.root.clientHeight);
    const projectBone = (
      boneName: 'head' | 'leftEye' | 'rightEye' | 'chest' | 'spine' | 'leftHand' | 'leftLowerArm' | 'rightHand' | 'rightLowerArm',
    ): { x: number; y: number } | null => {
      const node = vrm.humanoid.getNormalizedBoneNode(boneName);
      if (!node) return null;
      const pos = new THREE.Vector3();
      node.getWorldPosition(pos);
      pos.project(this.camera);
      const x = ((pos.x + 1) * 0.5) * w;
      const y = ((1 - pos.y) * 0.5) * h;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      return { x, y };
    };

    const head = projectBone('head');
    const lEye = projectBone('leftEye');
    const rEye = projectBone('rightEye');
    const chest = projectBone('chest') ?? projectBone('spine');
    const lHand = projectBone('leftHand') ?? projectBone('leftLowerArm');
    const rHand = projectBone('rightHand') ?? projectBone('rightLowerArm');

    const aw = clamp(h * 0.62, 240, 480);
    const ah = clamp(h * 0.82, 340, 690);
    const faceX = lEye && rEye ? (lEye.x + rEye.x) * 0.5 : head?.x ?? w * 0.5;
    const eyeY = lEye && rEye ? (lEye.y + rEye.y) * 0.5 : head ? head.y - ah * 0.025 : h * 0.25;
    const consoleX = chest?.x ?? faceX;
    const consoleY = chest ? chest.y + ah * 0.05 : eyeY + ah * 0.27;
    const haloY = (eyeY + consoleY) * 0.5;

    return {
      aw,
      ah,
      faceX,
      eyeY,
      haloY,
      leftHandX: lHand?.x ?? faceX - aw * 0.2,
      leftHandY: lHand?.y ?? consoleY + ah * 0.14,
      rightHandX: rHand?.x ?? faceX + aw * 0.2,
      rightHandY: rHand?.y ?? consoleY + ah * 0.14,
      consoleX,
      consoleY,
    };
  }

  private drawHudOverlay(s: ScenicRig, dt: number, t: number, override?: HudAnchors): void {
    const ctx = s.fxCtx;
    if (!ctx) return;

    const demoActive = t < this.demoTaskUntil;
    if (demoActive && !this.demoBurstFired && this.demoTaskUntil - t < 0.72) {
      this.demoBurstFired = true;
      this.triggerTaskBurst(true);
    }

    const effectiveState: AssistantState = demoActive ? 'acting' : this.assistantState;
    const hudTarget =
      effectiveState === 'acting' || effectiveState === 'thinking' || effectiveState === 'transcribing' ? 1 : 0;
    const gestureTarget = effectiveState === 'acting' ? 1 : effectiveState === 'thinking' ? 0.35 : 0;

    this.hudIntensity = lerp(this.hudIntensity, hudTarget, expSmooth(dt, hudTarget > this.hudIntensity ? 8 : 5));
    this.gestureIntensity = lerp(
      this.gestureIntensity,
      gestureTarget,
      expSmooth(dt, gestureTarget > this.gestureIntensity ? 7.5 : 4.5),
    );

    let aw: number;
    let ah: number;
    let faceX: number;
    let eyeY: number;
    let haloY: number;
    let leftHandX: number;
    let leftHandY: number;
    let rightHandX: number;
    let rightHandY: number;
    let consoleX: number;
    let consoleY: number;

    if (override) {
      ({ aw, ah, faceX, eyeY, haloY, leftHandX, leftHandY, rightHandX, rightHandY, consoleX, consoleY } = override);
    } else {
      const rootRect = s.root.getBoundingClientRect();
      const boxRect = s.spriteBox.getBoundingClientRect();
      if (rootRect.width <= 0 || rootRect.height <= 0 || boxRect.width <= 0 || boxRect.height <= 0) return;

      const ax = boxRect.left - rootRect.left;
      const ay = boxRect.top - rootRect.top;
      aw = boxRect.width;
      ah = boxRect.height;

      faceX = ax + aw * 0.5;
      eyeY = ay + ah * 0.145;
      haloY = ay + ah * 0.33;
      leftHandX = ax + aw * 0.335;
      leftHandY = ay + ah * 0.56;
      rightHandX = ax + aw * 0.665;
      rightHandY = ay + ah * 0.56;
      consoleX = ax + aw * 0.5;
      consoleY = ay + ah * 0.42;
    }

    const anim = this.reducedMotion ? 0 : t;

    // 1. Listening acoustic wave arcs near Ammu's ears
    if (effectiveState === 'listening') {
      ctx.save();
      for (const side of [-1, 1] as const) {
        const earX = faceX + side * aw * 0.135;
        for (let i = 0; i < 3; i++) {
          const phase = this.reducedMotion ? i / 3 : (t * 1.45 + i * 0.33) % 1;
          const r = aw * (0.025 + phase * 0.085);
          const alpha = (1 - phase) * 0.58;
          ctx.strokeStyle = `rgba(52, 211, 153, ${alpha.toFixed(3)})`;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(earX, eyeY + ah * 0.015, r, side === 1 ? -0.58 : Math.PI - 0.58, side === 1 ? 0.58 : Math.PI + 0.58);
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    // 2. Speaking subtle acoustic halo reacting to live lip-sync energy
    const voiceEnergy = clamp(this.cur.aa * 1.4 + this.cur.ih * 0.6 + this.cur.ou * 0.5, 0, 1);
    if ((effectiveState === 'speaking' || !this.mouthTargetZero) && voiceEnergy > 0.03) {
      ctx.save();
      const baseR = aw * 0.17;
      const pulseR = baseR + voiceEnergy * aw * 0.045;
      const grad = ctx.createRadialGradient(consoleX, haloY, baseR * 0.4, consoleX, haloY, pulseR * 1.35);
      grad.addColorStop(0, `rgba(56, 189, 248, ${(0.08 + voiceEnergy * 0.12).toFixed(3)})`);
      grad.addColorStop(1, 'rgba(56, 189, 248, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(consoleX, haloY, pulseR * 1.35, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = `rgba(125, 211, 252, ${(0.22 + voiceEnergy * 0.42).toFixed(3)})`;
      ctx.lineWidth = 1.6;
      const bars = 24;
      for (let i = 0; i < bars; i++) {
        const ang = (i / bars) * Math.PI * 2 + anim * 0.4;
        const amp = (0.3 + 0.7 * Math.abs(Math.sin(i * 1.7 + anim * 7))) * voiceEnergy * aw * 0.042;
        ctx.beginPath();
        ctx.moveTo(consoleX + Math.cos(ang) * baseR, haloY + Math.sin(ang) * (baseR * 0.55));
        ctx.lineTo(
          consoleX + Math.cos(ang) * (baseR + amp),
          haloY + Math.sin(ang) * (baseR * 0.55 + amp * 0.6),
        );
        ctx.stroke();
      }
      ctx.restore();
    }

    // 3. Holographic AR Digital Goggles + Floating Work Console + Hand-Gesture Light Arcs
    if (this.hudIntensity > 0.02) {
      const k = clamp(this.hudIntensity, 0, 1);

      // --- 3A. AR Digital Goggles / Visor ---
      ctx.save();
      ctx.translate(faceX, eyeY);
      const tiltRad = (this.cur.tilt * 0.22);
      ctx.rotate(tiltRad);

      const gw = aw * 0.215 * (0.94 + k * 0.06);
      const gh = ah * 0.046;
      const hw = gw / 2;
      const hh = gh / 2;
      const notch = Math.max(2.5, gh * 0.2);

      const drawVisorPath = (): void => {
        ctx.beginPath();
        ctx.moveTo(-hw + notch, -hh);
        ctx.lineTo(hw - notch, -hh);
        ctx.lineTo(hw, -hh + notch);
        ctx.lineTo(hw, hh - notch * 1.2);
        ctx.lineTo(hw - notch * 1.5, hh);
        ctx.lineTo(gh * 0.26, hh);
        ctx.lineTo(0, hh - notch * 1.25);
        ctx.lineTo(-gh * 0.26, hh);
        ctx.lineTo(-hw + notch * 1.5, hh);
        ctx.lineTo(-hw, hh - notch * 1.2);
        ctx.lineTo(-hw, -hh + notch);
        ctx.closePath();
      };

      // Glass fill with subtle cyan-indigo glow
      const vGrad = ctx.createLinearGradient(-hw, -hh, hw, hh);
      vGrad.addColorStop(0, `rgba(14, 165, 233, ${(0.24 * k).toFixed(3)})`);
      vGrad.addColorStop(0.5, `rgba(56, 189, 248, ${(0.14 * k).toFixed(3)})`);
      vGrad.addColorStop(1, `rgba(129, 140, 248, ${(0.26 * k).toFixed(3)})`);
      drawVisorPath();
      ctx.fillStyle = vGrad;
      ctx.fill();

      // Animated scanline clipped inside the visor lenses
      ctx.save();
      drawVisorPath();
      ctx.clip();
      const scanPos = this.reducedMotion ? 0 : ((t * 1.35) % 1) * (gw + 28) - hw - 14;
      const scanGrad = ctx.createLinearGradient(scanPos - 14, 0, scanPos + 14, 0);
      scanGrad.addColorStop(0, 'rgba(186, 230, 253, 0)');
      scanGrad.addColorStop(0.5, `rgba(186, 230, 253, ${(0.55 * k).toFixed(3)})`);
      scanGrad.addColorStop(1, 'rgba(186, 230, 253, 0)');
      ctx.fillStyle = scanGrad;
      ctx.fillRect(scanPos - 14, -hh - 2, 28, gh + 4);

      // Subtle eye-tracking target rings
      for (const side of [-1, 1] as const) {
        const ex = side * hw * 0.45;
        const ey = 0;
        const er = hh * 0.56;
        ctx.strokeStyle = `rgba(125, 211, 252, ${(0.52 * k).toFixed(3)})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(ex, ey, er, anim * 1.8 * side, anim * 1.8 * side + Math.PI * 1.45);
        ctx.stroke();
      }
      ctx.restore();

      // Outer visor rim
      ctx.shadowColor = `rgba(56, 189, 248, ${(0.72 * k).toFixed(3)})`;
      ctx.shadowBlur = 12;
      drawVisorPath();
      ctx.strokeStyle = `rgba(125, 211, 252, ${(0.88 * k).toFixed(3)})`;
      ctx.lineWidth = 1.8;
      ctx.stroke();

      // Temple side-arms + glowing ear indicators
      ctx.shadowBlur = 0;
      ctx.strokeStyle = `rgba(129, 140, 248, ${(0.62 * k).toFixed(3)})`;
      ctx.lineWidth = 1.2;
      for (const side of [-1, 1] as const) {
        ctx.beginPath();
        ctx.moveTo(side * hw, -hh + notch * 0.9);
        ctx.lineTo(side * (hw + aw * 0.032), -hh + notch * 0.5);
        ctx.stroke();
        ctx.fillStyle = `rgba(56, 189, 248, ${(0.75 * k).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(side * (hw + aw * 0.032), -hh + notch * 0.5, 2, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();

      // --- 3B. Floating Holographic Work Console ---
      const consoleR = Math.max(38, aw * 0.145) * (0.88 + k * 0.12);
      ctx.save();
      ctx.translate(consoleX, consoleY);

      // Soft ambient holo glow
      const hGrad = ctx.createRadialGradient(0, 0, consoleR * 0.1, 0, 0, consoleR * 1.35);
      hGrad.addColorStop(0, `rgba(56, 189, 248, ${(0.18 * k).toFixed(3)})`);
      hGrad.addColorStop(0.65, `rgba(99, 102, 241, ${(0.08 * k).toFixed(3)})`);
      hGrad.addColorStop(1, 'rgba(56, 189, 248, 0)');
      ctx.fillStyle = hGrad;
      ctx.beginPath();
      ctx.arc(0, 0, consoleR * 1.35, 0, Math.PI * 2);
      ctx.fill();

      // Hexagonal inner glass frame
      ctx.strokeStyle = `rgba(125, 211, 252, ${(0.42 * k).toFixed(3)})`;
      ctx.fillStyle = `rgba(8, 22, 42, ${(0.24 * k).toFixed(3)})`;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2 - Math.PI / 2;
        const px = Math.cos(a) * consoleR * 0.72;
        const py = Math.sin(a) * consoleR * 0.44;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // Rotating segmented outer orbital rings
      ctx.save();
      ctx.scale(1, 0.52);
      ctx.rotate(anim * 0.85);
      ctx.strokeStyle = `rgba(56, 189, 248, ${(0.68 * k).toFixed(3)})`;
      ctx.lineWidth = 1.7;
      for (let i = 0; i < 3; i++) {
        const start = (i * Math.PI * 2) / 3;
        ctx.beginPath();
        ctx.arc(0, 0, consoleR * 1.05, start, start + Math.PI * 0.42);
        ctx.stroke();
      }
      ctx.rotate(-anim * 1.6);
      ctx.strokeStyle = `rgba(129, 140, 248, ${(0.55 * k).toFixed(3)})`;
      ctx.lineWidth = 1.3;
      ctx.setLineDash([5, 6]);
      ctx.beginPath();
      ctx.arc(0, 0, consoleR * 0.86, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();

      // Center holographic telemetry bars inside the hex
      const eqCount = 7;
      const eqW = (consoleR * 0.78) / eqCount;
      for (let i = 0; i < eqCount; i++) {
        const hVal = 0.25 + 0.75 * Math.abs(Math.sin(anim * 5.2 + i * 0.9));
        const bh = Math.max(4, hVal * consoleR * 0.34);
        const bx = -consoleR * 0.39 + i * eqW + eqW * 0.18;
        ctx.fillStyle =
          i % 2 === 0
            ? `rgba(56, 189, 248, ${(0.82 * k).toFixed(3)})`
            : `rgba(129, 140, 248, ${(0.76 * k).toFixed(3)})`;
        ctx.fillRect(bx, -bh / 2, eqW * 0.62, bh);
      }

      // Orbiting micro-node pills connected with hairlines
      const nodes = 3;
      for (let i = 0; i < nodes; i++) {
        const ang = anim * 0.75 + (i * Math.PI * 2) / nodes;
        const nx = Math.cos(ang) * consoleR * 1.18;
        const ny = Math.sin(ang) * consoleR * 0.56;
        ctx.strokeStyle = `rgba(56, 189, 248, ${(0.35 * k).toFixed(3)})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.cos(ang) * consoleR * 0.75, Math.sin(ang) * consoleR * 0.36);
        ctx.lineTo(nx, ny);
        ctx.stroke();

        ctx.fillStyle = `rgba(186, 230, 253, ${(0.92 * k).toFixed(3)})`;
        ctx.shadowColor = 'rgba(56, 189, 248, 0.85)';
        ctx.shadowBlur = 8;
        ctx.beginPath();
        ctx.arc(nx, ny, 3.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowBlur = 0;
      }

      // Task label readout pill below console ring
      if (this.taskLabel) {
        const labelText = this.taskLabel.toUpperCase();
        ctx.font = '600 10.5px "JetBrains Mono", "Plus Jakarta Sans", monospace';
        const metrics = ctx.measureText(labelText);
        const pw = metrics.width + 18;
        const ph = 20;
        const py = consoleR * 0.68;

        ctx.fillStyle = `rgba(6, 14, 28, ${(0.82 * k).toFixed(3)})`;
        ctx.strokeStyle = `rgba(56, 189, 248, ${(0.62 * k).toFixed(3)})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(-pw / 2, py - ph / 2, pw, ph, 6);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = `rgba(224, 242, 254, ${(0.96 * k).toFixed(3)})`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(labelText, 0, py + 0.5);
      }

      ctx.restore();

      // --- 3C. Hand-Gesture Light Arcs (sweeping from hands to the floating console) ---
      if (this.gestureIntensity > 0.05) {
        const g = clamp(this.gestureIntensity, 0, 1);
        ctx.save();
        const hands: Array<{ x: number; y: number; side: -1 | 1; phaseOffset: number }> = [
          { x: leftHandX, y: leftHandY, side: -1, phaseOffset: 0 },
          { x: rightHandX, y: rightHandY, side: 1, phaseOffset: Math.PI },
        ];
        for (const hPt of hands) {
          const swipeX = Math.sin(anim * 3.4 + hPt.phaseOffset) * consoleR * 0.52;
          const swipeY = Math.cos(anim * 2.6 + hPt.phaseOffset) * consoleR * 0.2;
          const tx = consoleX + hPt.side * consoleR * 0.34 + swipeX * 0.55;
          const ty = consoleY + swipeY;

          const ctrlX = (hPt.x + tx) / 2 + hPt.side * aw * 0.075;
          const ctrlY = Math.min(hPt.y, ty) - ah * 0.05;

          // Palm gesture halo ring
          const palmR = 8 + Math.abs(Math.sin(anim * 4.2 + hPt.phaseOffset)) * 6;
          ctx.strokeStyle = `rgba(56, 189, 248, ${(0.55 * g).toFixed(3)})`;
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.arc(hPt.x, hPt.y, palmR, 0, Math.PI * 2);
          ctx.stroke();

          // Glowing curved gesture ribbon
          const arcGrad = ctx.createLinearGradient(hPt.x, hPt.y, tx, ty);
          arcGrad.addColorStop(0, `rgba(129, 140, 248, ${(0.12 * g).toFixed(3)})`);
          arcGrad.addColorStop(0.5, `rgba(56, 189, 248, ${(0.62 * g).toFixed(3)})`);
          arcGrad.addColorStop(1, `rgba(186, 230, 253, ${(0.88 * g).toFixed(3)})`);
          ctx.strokeStyle = arcGrad;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(hPt.x, hPt.y);
          ctx.quadraticCurveTo(ctrlX, ctrlY, tx, ty);
          ctx.stroke();

          // Traveling spark moving from hand to holographic node
          if (!this.reducedMotion) {
            const p = (t * 1.6 + (hPt.side === 1 ? 0.5 : 0)) % 1;
            const ip = 1 - p;
            const sx = ip * ip * hPt.x + 2 * ip * p * ctrlX + p * p * tx;
            const sy = ip * ip * hPt.y + 2 * ip * p * ctrlY + p * p * ty;
            ctx.fillStyle = `rgba(224, 242, 254, ${(0.95 * g).toFixed(3)})`;
            ctx.shadowColor = 'rgba(56, 189, 248, 0.9)';
            ctx.shadowBlur = 10;
            ctx.beginPath();
            ctx.arc(sx, sy, 3.2, 0, Math.PI * 2);
            ctx.fill();
            ctx.shadowBlur = 0;
          }
        }
        ctx.restore();
      }
    }

    // 4. Task completion / failure burst ring
    if (this.burst) {
      const age = t - this.burst.startedAt;
      const dur = 0.85;
      if (age >= dur) {
        this.burst = null;
      } else {
        const p = clamp(age / dur, 0, 1);
        const ease = 1 - Math.pow(1 - p, 3);
        const color = this.burst.ok ? '52, 211, 153' : '248, 113, 113';
        const r = Math.max(24, aw * 0.14) + ease * Math.max(54, aw * 0.22);

        ctx.save();
        ctx.translate(consoleX, consoleY);
        ctx.strokeStyle = `rgba(${color}, ${((1 - p) * 0.85).toFixed(3)})`;
        ctx.lineWidth = (1 - p) * 3.2;
        ctx.beginPath();
        ctx.ellipse(0, 0, r, r * 0.56, 0, 0, Math.PI * 2);
        ctx.stroke();

        const sparks = 10;
        for (let i = 0; i < sparks; i++) {
          const ang = (i / sparks) * Math.PI * 2;
          const sr = r * (0.7 + ease * 0.45);
          const sx = Math.cos(ang) * sr;
          const sy = Math.sin(ang) * sr * 0.56;
          ctx.fillStyle = `rgba(${color}, ${((1 - p) * 0.95).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(sx, sy, Math.max(1.2, (1 - p) * 3.6), 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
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