import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm';
import type { Mood } from '../shared/ipc';

const ARM_DOWN = -1.24; // brings VRM arms down naturally to her sides
type IdleAction = 'none' | 'wave' | 'tilt_smile' | 'stretch';
const TARGETS: Record<Mood, { happy: number; relaxed: number; tilt: number; nod: number }> = {
  neutral: { happy: 0, relaxed: 0, tilt: 0, nod: 0 },
  happy: { happy: 0.85, relaxed: 0, tilt: 0.03, nod: 0.02 },
  thinking: { happy: 0, relaxed: 0.3, tilt: 0.14, nod: -0.06 },
  teasing: { happy: 0.5, relaxed: 0.15, tilt: -0.11, nod: 0.03 },
};

export class AvatarStage {
  onFrame: (() => void) | null = null;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(26, 360 / 520, 0.1, 20);
  private readonly clock = new THREE.Clock();
  private vrm: VRM | null = null;
  private analyser: AnalyserNode | null = null;
  private readonly td = new Float32Array(1024);
  private readonly fd = new Uint8Array(512);
  private mood: Mood = 'neutral';
  private winkUntil = 0;
  private cur = { happy: 0, relaxed: 0, tilt: 0, nod: 0, aa: 0, oh: 0, ih: 0, lookY: 0, lookX: 0 };
  private nextBlink = 2;
  private blinkT = -1;
  private lookTarget = { y: 0, x: 0 };
  private nextLook = 2.5;
  private idleAction: IdleAction = 'none';
  private idleActionUntil = 0;
  private nextIdleAction = 5;
  private hipsBaseY = 0;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, premultipliedAlpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x000000, 0);
    this.camera.position.set(0, 1.2, 2.4);
    this.camera.lookAt(0, 1.2, 0);
    const key = new THREE.DirectionalLight(0xffffff, Math.PI);
    key.position.set(1, 1.2, 1.5);
    this.scene.add(key, new THREE.AmbientLight(0xffffff, 0.8));
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
    this.renderer.setAnimationLoop(() => this.frame());
  }

  attachAnalyser(a: AnalyserNode): void {
    this.analyser = a;
  }

  setMood(m: Mood): void {
    this.mood = m;
    if (m === 'teasing') this.winkUntil = this.clock.elapsedTime + 0.7;
  }

  resetMouth(): void {
    this.cur.aa = 0;
    this.cur.oh = 0;
    this.cur.ih = 0;
    const em = this.vrm?.expressionManager;
    if (em) {
      em.setValue('aa', 0);
      em.setValue('oh', 0);
      em.setValue('ih', 0);
    }
  }

  async load(url: string): Promise<void> {
    const loader = new GLTFLoader();
    loader.register((p) => new VRMLoaderPlugin(p));
    const gltf = await loader.loadAsync(url);
    const vrm = gltf.userData.vrm as VRM | undefined;
    if (!vrm) throw new Error('avatar.vrm is not a VRM file');
    VRMUtils.removeUnnecessaryVertices(gltf.scene);
    VRMUtils.combineSkeletons(gltf.scene);
    VRMUtils.rotateVRM0(vrm); // no-op for VRM 1.0
    vrm.scene.traverse((o) => {
      o.frustumCulled = false;
    });
    this.scene.add(vrm.scene);
    this.vrm = vrm;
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

    const head = vrm.humanoid.getNormalizedBoneNode('head');
    if (head) {
      vrm.scene.updateMatrixWorld(true);
      const headPos = new THREE.Vector3();
      head.getWorldPosition(headPos);
      const targetY = headPos.y - 0.18;
      this.camera.position.set(0, targetY + 0.04, 1.55);
      this.camera.lookAt(0, targetY, 0);
    }
  }

  private resize(): void {
    const w = this.canvas.clientWidth || 360;
    const h = this.canvas.clientHeight || 520;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  private lipSync(dt: number): void {
    let level = 0;
    let low = 0;
    let mid = 0;
    let high = 0;
    if (this.analyser) {
      this.analyser.getFloatTimeDomainData(this.td);
      this.analyser.getByteFrequencyData(this.fd);
      let s = 0;
      for (const v of this.td) s += v * v;
      level = Math.min(1, Math.max(0, (Math.sqrt(s / this.td.length) - 0.015) * 9)); // noise gate + gain
      const avg = (a: number, b: number): number => {
        let t = 0;
        for (let i = a; i < b; i++) t += this.fd[i] ?? 0;
        return t / (b - a);
      };
      low = avg(2, 12);
      mid = avg(12, 40);
      high = avg(40, 100);
    }
    const sum = low + mid + high + 1e-6;
    const tgt = {
      aa: level * (0.35 + 0.65 * (mid / sum)),
      oh: level * 0.8 * (low / sum),
      ih: level * 0.8 * (high / sum),
    };
    for (const k of ['aa', 'oh', 'ih'] as const) {
      const rate = tgt[k] > this.cur[k] ? 24 : 12; // fast attack, slower release
      this.cur[k] += (tgt[k] - this.cur[k]) * (1 - Math.exp(-dt * rate));
    }
  }

  private frame(): void {
    const dt = this.clock.getDelta();
    const t = this.clock.elapsedTime;
    this.onFrame?.();
    this.lipSync(dt);
    const vrm = this.vrm;
    if (vrm) {
      // Smooth randomized looking around
      if (t > this.nextLook) {
        this.nextLook = t + 2.2 + Math.random() * 3.0;
        if (Math.random() < 0.35) {
          this.lookTarget = { y: 0, x: 0 }; // look back at user
        } else {
          this.lookTarget = {
            y: (Math.random() - 0.5) * 0.28,
            x: (Math.random() - 0.5) * 0.14,
          };
        }
      }
      // Occasional autonomous idle activities when neutral
      if (this.mood === 'neutral' && t > this.nextIdleAction) {
        const actions: IdleAction[] = ['wave', 'tilt_smile', 'stretch'];
        this.idleAction = actions[Math.floor(Math.random() * actions.length)] ?? 'tilt_smile';
        this.idleActionUntil = t + 2.6 + Math.random() * 1.2;
        this.nextIdleAction = this.idleActionUntil + 5 + Math.random() * 6;
      } else if (t > this.idleActionUntil || this.mood !== 'neutral') {
        this.idleAction = 'none';
      }

      const tg = { ...TARGETS[this.mood] };
      if (this.idleAction === 'tilt_smile') {
        tg.happy = 0.45;
        tg.tilt = 0.12;
      } else if (this.idleAction === 'stretch') {
        tg.relaxed = 0.45;
        tg.nod = -0.04;
      } else if (this.idleAction === 'wave') {
        tg.happy = 0.65;
      }

      const k = 1 - Math.exp(-dt * 5);
      this.cur.happy += (tg.happy - this.cur.happy) * k;
      this.cur.relaxed += (tg.relaxed - this.cur.relaxed) * k;
      this.cur.tilt += (tg.tilt - this.cur.tilt) * k;
      this.cur.nod += (tg.nod - this.cur.nod) * k;
      this.cur.lookY += (this.lookTarget.y - this.cur.lookY) * (1 - Math.exp(-dt * 3.5));
      this.cur.lookX += (this.lookTarget.x - this.cur.lookX) * (1 - Math.exp(-dt * 3.5));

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

      if (hips) {
        hips.rotation.y = Math.sin(t * 0.45) * 0.045;
        hips.position.y = this.hipsBaseY + Math.sin(t * 1.6) * 0.004;
      }
      if (spine) {
        spine.rotation.x = Math.sin(t * 1.6) * 0.015; // breathing
        spine.rotation.z = Math.sin(t * 0.45 + 0.5) * 0.018;
      }
      if (chest) chest.rotation.x = Math.sin(t * 1.6 + 0.4) * 0.022;
      if (neck) {
        neck.rotation.y = Math.sin(t * 0.5) * 0.05 + this.cur.lookY * 0.45;
        neck.rotation.x = this.cur.lookX * 0.35;
      }
      if (head) {
        head.rotation.y = Math.sin(t * 0.5 + 0.8) * 0.06 + this.cur.lookY * 0.55;
        head.rotation.z = Math.sin(t * 0.37) * 0.03 + this.cur.tilt;
        head.rotation.x = Math.sin(t * 0.43) * 0.025 + this.cur.nod + this.cur.lookX * 0.55 + this.cur.aa * 0.03;
      }
      if (lArm) {
        lArm.rotation.z = -ARM_DOWN + Math.sin(t * 1.2) * 0.035;
        lArm.rotation.x = 0.08 + Math.sin(t * 0.8) * 0.04;
      }
      if (lFore) {
        lFore.rotation.z = 0.14 + Math.sin(t * 1.2 + 0.4) * 0.04;
      }
      if (rArm) {
        if (this.idleAction === 'wave') {
          rArm.rotation.z = ARM_DOWN * 0.35;
          rArm.rotation.x = -0.35;
        } else {
          rArm.rotation.z = ARM_DOWN - Math.sin(t * 1.2 + 0.7) * 0.035;
          rArm.rotation.x = 0.08 - Math.sin(t * 0.8 + 0.5) * 0.04;
        }
      }
      if (rFore) {
        if (this.idleAction === 'wave') {
          rFore.rotation.z = -0.85 + Math.sin(t * 7.5) * 0.25;
        } else {
          rFore.rotation.z = -0.14 - Math.sin(t * 1.2 + 1.0) * 0.04;
        }
      }
      let blink = 0; // randomized blinks
      if (this.blinkT < 0 && t > this.nextBlink) this.blinkT = 0;
      if (this.blinkT >= 0) {
        this.blinkT += dt;
        const p = this.blinkT / 0.16;
        blink = p < 1 ? Math.sin(p * Math.PI) : 0;
        if (p >= 1) {
          this.blinkT = -1;
          this.nextBlink = t + (Math.random() < 0.15 ? 0.25 : 2 + Math.random() * 4);
        }
      }
      const em = vrm.expressionManager;
      if (em) {
        em.setValue('blink', blink);
        em.setValue('blinkLeft', t < this.winkUntil ? 1 : 0);
        em.setValue('happy', this.cur.happy);
        em.setValue('relaxed', this.cur.relaxed);
        em.setValue('aa', Math.min(1, this.cur.aa));
        em.setValue('oh', Math.min(1, this.cur.oh));
        em.setValue('ih', Math.min(1, this.cur.ih));
      }
      vrm.update(dt);
    }
    this.renderer.render(this.scene, this.camera);
  }
}