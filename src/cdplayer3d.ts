// Real-time 3D portable CD player (three.js). Loaded only when the CD player view
// is on. The app keeps the hidden HTML controls as the source of truth; this
// module draws the player, turns taps on its keys into presses, and reads the
// LCD/toggle state from the app every frame.
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { sfxCdSlide, sfxKey, sfxLidClose, sfxLidOpen } from './sfx';

export type Action = 'prev' | 'next' | 'play' | 'shuffle' | 'repeat' | 'like';
export type Phase = 'down' | 'up' | 'cancel';

export interface LcdState {
  status: string;
  text: string;
  time: string;
  shuffle: boolean;
  repeat: 'off' | 'all' | 'one';
  like: boolean;
}

export interface CdPlayerOptions {
  container: HTMLElement;
  onPress: (action: Action, phase: Phase) => void;
  read: () => LcdState;
}

// ---------- small helpers ----------
const V2 = (x: number, y: number) => new THREE.Vector2(x, y);
const lathe = (pts: [number, number][], seg = 128) => new THREE.LatheGeometry(pts.map(([r, y]) => V2(r, y)), seg);
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);
const easeIn = (t: number) => t * t * t;

function canvas(w: number, h = w) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');
  return { c, ctx };
}

function canvasTexture(c: HTMLCanvasElement, srgb = true) {
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

// Lid layout, as fractions of the lid's diameter from its top-left (matches the
// early-2000s round players: big keys down the left, MODE keys on the arc).
const LID_R = 6.15;
const LID_TOP = 0.62;
const at = (fx: number, fz: number) => new THREE.Vector3((fx - 0.5) * 2 * LID_R, LID_TOP, (fz - 0.5) * 2 * LID_R);

interface Key {
  action: Action;
  cap: THREE.Object3D;
  baseY: number;
  travel: number;
  glow?: THREE.Mesh;
  down: boolean;
}

interface Tween {
  start: number;
  dur: number;
  fn: (t: number) => void;
  done: () => void;
}

export class CdPlayer3D {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(26, 1, 1, 200);
  private ro: ResizeObserver;
  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2();
  private keys: Key[] = [];
  private pickables: THREE.Object3D[] = [];
  private pressed: Key | null = null;
  private tweens: Tween[] = [];
  private running = false;

  private lidPivot = new THREE.Group();
  private cdGroup = new THREE.Group();
  private cdMat: THREE.MeshPhysicalMaterial;
  private cdTex: THREE.CanvasTexture;
  private cdCanvas = canvas(1024);
  private lidDecal = canvas(1024);
  private lidDecalTex: THREE.CanvasTexture;
  private remoteDecal = canvas(1024, 256);
  private remoteDecalTex: THREE.CanvasTexture;
  private lcd = canvas(640, 160);
  private lcdTex: THREE.CanvasTexture;
  private lcdLastDraw = 0;
  private artUrl = '';

  constructor(private opts: CdPlayerOptions) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.domElement.style.touchAction = 'none';
    opts.container.appendChild(this.renderer.domElement);

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.85;

    this.lidDecalTex = canvasTexture(this.lidDecal.c);
    this.remoteDecalTex = canvasTexture(this.remoteDecal.c);
    this.lcdTex = canvasTexture(this.lcd.c);
    this.cdTex = canvasTexture(this.cdCanvas.c);
    this.cdMat = new THREE.MeshPhysicalMaterial({
      map: this.cdTex,
      transparent: true,
      roughness: 0.22,
      metalness: 0.35,
      clearcoat: 1,
      clearcoatRoughness: 0.06,
      iridescence: 0.7,
      iridescenceIOR: 1.35,
      iridescenceThicknessRange: [200, 700],
    });

    this.build();
    this.drawPrint();
    this.drawCd(null);
    void document.fonts?.ready.then(() => this.drawPrint());

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(opts.container);
    this.resize();
    this.bindPointer();
  }

  // ---------- public API ----------
  start() {
    if (this.running) return;
    this.running = true;
    this.renderer.setAnimationLoop((t) => this.frame(t));
    if (this.pendingArtUrl) {
      const u = this.pendingArtUrl;
      this.pendingArtUrl = '';
      void this.setArt(u);
    }
  }

  stop() {
    this.running = false;
    this.renderer.setAnimationLoop(null);
  }

  dispose() {
    this.stop();
    this.ro.disconnect();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  /** Jump every running animation to its end (used when the page is hidden). */
  finishTweens() {
    const pending = this.tweens.splice(0);
    for (const tw of pending) {
      tw.fn(1);
      tw.done();
    }
  }

  /** Spin angle of the CD in radians (driven by the app so both views match). */
  setAngle(rad: number) {
    this.cdGroup.rotation.y = -rad;
  }

  private pendingArtUrl = '';

  async setArt(url: string) {
    if (url === this.artUrl) return;
    if (!this.running) {
      this.pendingArtUrl = url; // applied when the view is shown
      return;
    }
    this.artUrl = url;
    const img = await loadImage(url).catch(() => null);
    if (this.artUrl === url) this.drawCd(img);
  }

  /** Lid opens, old CD out, `midpoint` swaps the art, new CD in, lid closes. */
  async swapDisc(midpoint: () => void) {
    const lidOpen = -1.2;
    sfxLidOpen();
    await this.tween(420, (t) => (this.lidPivot.rotation.x = lidOpen * easeOut(t)));
    const g = this.cdGroup;
    sfxCdSlide('out');
    await this.tween(340, (t) => {
      const e = easeIn(t);
      g.position.set(10 * e, 2.0 + 2.2 * Math.sin(e * Math.PI * 0.5), -1.5 * e);
      this.cdMat.opacity = 1 - e;
    });
    midpoint();
    await new Promise((r) => setTimeout(r, 60));
    sfxCdSlide('in');
    await this.tween(420, (t) => {
      const e = 1 - easeOut(t);
      g.position.set(-10 * e, 2.0 + 2.2 * Math.sin(e * Math.PI * 0.5), -1.5 * e);
      this.cdMat.opacity = 1 - e;
    });
    g.position.set(0, 2.0, 0);
    this.cdMat.opacity = 1;
    await this.tween(340, (t) => (this.lidPivot.rotation.x = lidOpen * (1 - easeInOut(t))));
    this.lidPivot.rotation.x = 0;
    sfxLidClose();
  }

  // ---------- scene ----------
  private build() {
    const s = this.scene;

    // Materials
    const champagne = new THREE.MeshPhysicalMaterial({
      color: 0xcfc3a8,
      metalness: 0.72,
      roughness: 0.3,
      clearcoat: 0.7,
      clearcoatRoughness: 0.14,
    });
    const teal = new THREE.MeshPhysicalMaterial({
      color: 0x04505c,
      roughness: 0.16,
      metalness: 0.0,
      clearcoat: 1,
      clearcoatRoughness: 0.05,
      envMapIntensity: 0.45,
      emissive: new THREE.Color(0x01262c),
      emissiveIntensity: 0.35,
    });
    const chrome = new THREE.MeshStandardMaterial({ color: 0xe4e6ea, metalness: 1, roughness: 0.18 });
    const rubber = new THREE.MeshStandardMaterial({ color: 0x151517, roughness: 0.55, metalness: 0.1 });
    const inside = new THREE.MeshStandardMaterial({ color: 0x1b1c20, roughness: 0.85, metalness: 0.2 });

    // Ground that only catches the shadow
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(80, 80), new THREE.ShadowMaterial({ opacity: 0.38 }));
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    s.add(ground);

    // Lights
    s.add(new THREE.HemisphereLight(0xffffff, 0x404048, 0.35));
    const key = new THREE.DirectionalLight(0xffffff, 2.4);
    key.position.set(-7, 16, 7);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.camera.left = -16;
    key.shadow.camera.right = 16;
    key.shadow.camera.top = 16;
    key.shadow.camera.bottom = -16;
    key.shadow.radius = 6;
    key.shadow.bias = -0.0005;
    s.add(key);
    const rim = new THREE.DirectionalLight(0xbfe8ff, 0.7);
    rim.position.set(9, 6, -10);
    s.add(rim);

    // Teal shell, offset so it shows as a crescent at the bottom right
    const shell = new THREE.Mesh(
      lathe([
        [0, 0],
        [6.2, 0],
        [6.58, 0.12],
        [6.76, 0.45],
        [6.82, 0.92],
        [6.76, 1.36],
        [6.58, 1.68],
        [6.3, 1.84],
        [6.05, 1.86],
        [0, 1.86],
      ]),
      teal,
    );
    shell.position.set(0.38, 0, 0.38);
    shell.castShadow = true;
    shell.receiveShadow = true;
    s.add(shell);

    // Inside (seen when the lid opens): floor, laser sled, spindle, CD
    const floor = new THREE.Mesh(new THREE.CylinderGeometry(6.05, 6.05, 0.05, 96), inside);
    floor.position.y = 1.85;
    floor.receiveShadow = true;
    s.add(floor);
    const sled = new THREE.Mesh(new THREE.BoxGeometry(3.4, 0.06, 1.1), new THREE.MeshStandardMaterial({ color: 0x3a3c42, roughness: 0.5, metalness: 0.6 }));
    sled.position.set(-1.9, 1.895, 1.3);
    sled.rotation.y = 0.6;
    s.add(sled);
    const spindle = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.55, 0.3, 48), chrome);
    spindle.position.y = 1.98;
    s.add(spindle);

    const cd = new THREE.Mesh(new THREE.CircleGeometry(5.9, 160), this.cdMat);
    cd.rotation.x = -Math.PI / 2;
    this.cdGroup.add(cd);
    this.cdGroup.position.set(0, 2.0, 0);
    s.add(this.cdGroup);

    // Lid, hinged at the back
    this.lidPivot.position.set(0, 1.86, -LID_R);
    s.add(this.lidPivot);
    const lid = new THREE.Group();
    lid.position.set(0, 0, LID_R);
    this.lidPivot.add(lid);
    const lidBody = new THREE.Mesh(
      lathe([
        [0, 0],
        [6.0, 0],
        [6.12, 0.06],
        [6.16, 0.25],
        [6.1, 0.45],
        [5.94, 0.58],
        [5.76, LID_TOP],
        [0, LID_TOP],
      ]),
      champagne,
    );
    lidBody.castShadow = true;
    lidBody.receiveShadow = true;
    lid.add(lidBody);

    // Printing on the lid
    const decal = new THREE.Mesh(
      new THREE.CircleGeometry(5.76, 128),
      new THREE.MeshStandardMaterial({ map: this.lidDecalTex, transparent: true, roughness: 0.5, metalness: 0.1, polygonOffset: true, polygonOffsetFactor: -2 }),
    );
    decal.rotation.x = -Math.PI / 2;
    decal.position.y = LID_TOP + 0.002;
    lid.add(decal);

    // Keys
    const bezelBase = new THREE.MeshPhysicalMaterial({ color: 0xc9c0ab, metalness: 0.5, roughness: 0.35, clearcoat: 0.6 });
    const bigKey = (action: Action, pos: THREE.Vector3, face: 'prev' | 'next' | 'play') => {
      const g = new THREE.Group();
      g.position.copy(pos);
      lid.add(g);
      const base = new THREE.Mesh(new THREE.CylinderGeometry(1.14, 1.16, 0.06, 72), bezelBase);
      base.position.y = 0.03;
      base.receiveShadow = true;
      g.add(base);
      const ring = new THREE.Mesh(new THREE.TorusGeometry(1.0, 0.075, 20, 96), chrome);
      ring.rotation.x = Math.PI / 2;
      ring.position.y = 0.09;
      ring.castShadow = true;
      g.add(ring);
      const faceTex = canvasTexture(drawKeyFace(face));
      const side = new THREE.MeshPhysicalMaterial({ color: face === 'play' ? 0x2a8f9b : 0x59626a, metalness: 0.3, roughness: 0.25, clearcoat: 1 });
      const top = new THREE.MeshPhysicalMaterial({ map: faceTex, metalness: 0.15, roughness: 0.16, clearcoat: 1, clearcoatRoughness: 0.04 });
      const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.86, 0.9, 0.32, 72), [side, top, side]);
      const baseY = 0.2;
      cap.position.y = baseY;
      cap.castShadow = true;
      g.add(cap);
      cap.userData.action = action;
      this.pickables.push(cap);
      this.keys.push({ action, cap, baseY, travel: 0.13, down: false });
    };
    bigKey('prev', at(0.23, 0.45), 'prev');
    bigKey('next', at(0.27, 0.635), 'next');
    bigKey('play', at(0.39, 0.79), 'play');

    const domeMat = new THREE.MeshPhysicalMaterial({ color: 0xf3eee3, metalness: 0.2, roughness: 0.22, clearcoat: 1, clearcoatRoughness: 0.05 });
    const glowMat = new THREE.MeshBasicMaterial({ color: 0xff8a3a });
    const hitMat = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false });
    const tinyKey = (action: Action, pos: THREE.Vector3) => {
      const g = new THREE.Group();
      g.position.copy(pos);
      lid.add(g);
      const dome = new THREE.Mesh(new THREE.SphereGeometry(0.38, 40, 20, 0, Math.PI * 2, 0, Math.PI / 2), domeMat);
      dome.scale.y = 0.55;
      dome.castShadow = true;
      g.add(dome);
      const glow = new THREE.Mesh(new THREE.TorusGeometry(0.47, 0.045, 12, 48), glowMat);
      glow.rotation.x = Math.PI / 2;
      glow.position.y = 0.02;
      glow.visible = false;
      g.add(glow);
      // Bigger invisible target so it is easy to hit with a finger
      const hit = new THREE.Mesh(new THREE.CylinderGeometry(0.75, 0.75, 0.5, 24), hitMat);
      hit.position.y = 0.2;
      hit.userData.action = action;
      g.add(hit);
      this.pickables.push(hit);
      this.keys.push({ action, cap: dome, baseY: 0, travel: 0.06, glow, down: false });
    };
    tinyKey('shuffle', at(0.21, 0.31));
    tinyKey('repeat', at(0.27, 0.22));
    tinyKey('like', at(0.355, 0.15));

    // Headphone plug + cable to the remote
    const jackDir = new THREE.Vector3(1, 0, -1).normalize();
    const jackBase = new THREE.Vector3(0.38, 1.05, 0.38).addScaledVector(jackDir, 6.7);
    const plug = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 1.2, 24), rubber);
    plug.position.copy(jackBase).addScaledVector(jackDir, 0.55);
    plug.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), jackDir);
    plug.castShadow = true;
    s.add(plug);
    const plugEnd = jackBase.clone().addScaledVector(jackDir, 1.15);
    const curve = new THREE.CatmullRomCurve3([
      plugEnd,
      plugEnd.clone().addScaledVector(jackDir, 0.7).setY(0.8),
      new THREE.Vector3(7.9, 0.3, -2.8),
      new THREE.Vector3(8.0, 0.2, 3.5),
      new THREE.Vector3(6.6, 0.25, 8.6),
      new THREE.Vector3(5.2, 0.45, 10.4),
    ]);
    const cable = new THREE.Mesh(new THREE.TubeGeometry(curve, 220, 0.11, 12), rubber);
    cable.castShadow = true;
    s.add(cable);

    // Inline remote with the LCD
    const remote = new THREE.Group();
    remote.position.set(0.6, 0, 10.6);
    s.add(remote);
    const stadium = new THREE.Shape();
    const rw = 4.3;
    const rr = 0.9;
    stadium.absarc(rw, 0, rr, -Math.PI / 2, Math.PI / 2, false);
    stadium.absarc(-rw, 0, rr, Math.PI / 2, (Math.PI * 3) / 2, false);
    const body = new THREE.Mesh(
      new THREE.ExtrudeGeometry(stadium, { depth: 0.5, bevelEnabled: true, bevelThickness: 0.25, bevelSize: 0.22, bevelSegments: 6, curveSegments: 40 }),
      champagne,
    );
    body.rotation.x = -Math.PI / 2;
    body.position.y = 0.25;
    body.castShadow = true;
    body.receiveShadow = true;
    remote.add(body);
    const remoteTop = 1.0;
    const bezel = new THREE.Mesh(new THREE.PlaneGeometry(5.5, 1.5), new THREE.MeshStandardMaterial({ color: 0x4f5961, roughness: 0.4, metalness: 0.4 }));
    bezel.rotation.x = -Math.PI / 2;
    bezel.position.set(-1.35, remoteTop + 0.003, 0);
    remote.add(bezel);
    const lcd = new THREE.Mesh(
      new THREE.PlaneGeometry(5.2, 1.3),
      new THREE.MeshStandardMaterial({ map: this.lcdTex, emissive: 0xffffff, emissiveMap: this.lcdTex, emissiveIntensity: 0.28, roughness: 0.35, metalness: 0 }),
    );
    lcd.rotation.x = -Math.PI / 2;
    lcd.position.set(-1.35, remoteTop + 0.006, 0);
    remote.add(lcd);
    const rDecal = new THREE.Mesh(
      new THREE.PlaneGeometry(2 * (rw + rr), (2 * (rw + rr)) / 4),
      new THREE.MeshStandardMaterial({ map: this.remoteDecalTex, transparent: true, roughness: 0.5, polygonOffset: true, polygonOffsetFactor: -2 }),
    );
    rDecal.rotation.x = -Math.PI / 2;
    rDecal.position.y = remoteTop + 0.004;
    remote.add(rDecal);
    const rocker = new THREE.Mesh(new THREE.CapsuleGeometry(0.22, 0.9, 6, 16), domeMat);
    rocker.rotation.z = Math.PI / 2;
    rocker.scale.set(1, 1, 0.6);
    rocker.position.set(4.05, remoteTop + 0.04, 0.25);
    rocker.castShadow = true;
    remote.add(rocker);
  }

  private drawPrint() {
    // Lid printing
    const { c, ctx } = this.lidDecal;
    const S = c.width;
    const R = 5.76;
    const px = (u: number) => (u / (2 * R)) * S;
    const toPx = (v: THREE.Vector3) => [S / 2 + px(v.x), S / 2 + px(v.z)] as const;
    ctx.clearRect(0, 0, S, S);
    ctx.fillStyle = '#4a4436';
    ctx.textBaseline = 'alphabetic';

    let [x, y] = toPx(at(0.56, 0.4));
    ctx.font = `700 ${px(0.78)}px "Space Grotesk", Inter, sans-serif`;
    ctx.fillText('Disc Player', x, y);
    [x, y] = toPx(at(0.68, 0.45));
    ctx.font = `600 ${px(0.3)}px Inter, sans-serif`;
    ctx.fillText('D P - 4 2 0', x, y);
    [x, y] = toPx(at(0.68, 0.51));
    ctx.font = `italic 700 ${px(0.6)}px "Space Grotesk", Inter, sans-serif`;
    ctx.lineWidth = px(0.035);
    ctx.strokeStyle = '#4a4436';
    ctx.strokeText('CD', x, y);

    [x, y] = toPx(at(0.6, 0.83));
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(-0.66);
    ctx.font = `700 ${px(0.3)}px Inter, sans-serif`;
    ctx.fillText('A N T I - S K I P   S Y S T E M', 0, 0);
    ctx.restore();

    [x, y] = toPx(at(0.465, 0.055));
    ctx.font = `700 ${px(0.22)}px Inter, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText('M O D E', x, y);
    ctx.textAlign = 'start';
    ctx.fillStyle = '#7d7564';
    for (const [fx, fz] of [
      [0.44, 0.1],
      [0.49, 0.087],
    ]) {
      [x, y] = toPx(at(fx, fz));
      ctx.beginPath();
      ctx.arc(x, y, px(0.1), 0, Math.PI * 2);
      ctx.fill();
    }
    // Small printed labels next to the MODE keys
    ctx.fillStyle = '#5b5446';
    ctx.font = `700 ${px(0.2)}px Inter, sans-serif`;
    const label = (t: string, fx: number, fz: number) => {
      [x, y] = toPx(at(fx, fz));
      ctx.fillText(t, x, y);
    };
    label('SHUF', 0.12, 0.31);
    label('REP', 0.2, 0.2);
    label('♥', 0.31, 0.115);
    this.lidDecalTex.needsUpdate = true;

    // Remote printing
    const r = this.remoteDecal;
    r.ctx.clearRect(0, 0, r.c.width, r.c.height);
    r.ctx.fillStyle = '#4a4436';
    r.ctx.font = `700 ${r.c.height * 0.12}px "Space Grotesk", Inter, sans-serif`;
    r.ctx.fillText('Disc Player', r.c.width * 0.645, r.c.height * 0.55);
    r.ctx.font = `700 ${r.c.height * 0.08}px Inter, sans-serif`;
    r.ctx.fillText('VOL', r.c.width * 0.885, r.c.height * 0.3);
    this.remoteDecalTex.needsUpdate = true;
  }

  private drawCd(img: HTMLImageElement | null) {
    const { c, ctx } = this.cdCanvas;
    const S = c.width;
    const R = S / 2;
    ctx.clearRect(0, 0, S, S);
    ctx.save();
    // Printed area: from the clear hub (27.6% of the radius) to just before the rim
    ctx.beginPath();
    ctx.arc(R, R, R * 0.984, 0, Math.PI * 2);
    ctx.arc(R, R, R * 0.276, 0, Math.PI * 2, true);
    ctx.clip('evenodd');
    if (img) {
      const scale = Math.max(S / img.width, S / img.height);
      const w = img.width * scale;
      const h = img.height * scale;
      ctx.drawImage(img, (S - w) / 2, (S - h) / 2, w, h);
    } else {
      const g = ctx.createLinearGradient(0, 0, S, S);
      g.addColorStop(0, '#ff8a4c');
      g.addColorStop(0.5, '#d6336c');
      g.addColorStop(1, '#3b1e6e');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, S, S);
    }
    ctx.restore();
    // Translucent silver band
    ctx.save();
    ctx.globalAlpha = 0.34;
    ctx.fillStyle = '#d9dde3';
    ctx.beginPath();
    ctx.arc(R, R, R * 0.38, 0, Math.PI * 2);
    ctx.arc(R, R, R * 0.276, 0, Math.PI * 2, true);
    ctx.fill('evenodd');
    ctx.restore();
    // Clear hub with the stacking ring; the hole stays transparent
    ctx.fillStyle = 'rgba(235,240,245,0.22)';
    ctx.beginPath();
    ctx.arc(R, R, R * 0.276, 0, Math.PI * 2);
    ctx.arc(R, R, R * 0.125, 0, Math.PI * 2, true);
    ctx.fill('evenodd');
    ctx.strokeStyle = 'rgba(255,255,255,0.5)';
    ctx.lineWidth = 2;
    for (const f of [0.125, 0.19, 0.276, 0.984]) {
      ctx.beginPath();
      ctx.arc(R, R, R * f, 0, Math.PI * 2);
      ctx.stroke();
    }
    try {
      this.cdTex.needsUpdate = true;
    } catch {
      /* cross-origin cover: keep the previous texture */
    }
  }

  private drawLcd(now: number) {
    const st = this.opts.read();
    const { c, ctx } = this.lcd;
    const W = c.width;
    const H = c.height;
    const bg = ctx.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, '#b9c7ad');
    bg.addColorStop(1, '#97a78c');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    // faint unlit segments
    ctx.fillStyle = 'rgba(30,45,25,0.06)';
    ctx.font = `${H * 0.5}px VT323, monospace`;
    ctx.fillText('8888888888888888888', 12, H * 0.9);

    const ink = '#1b2618';
    ctx.fillStyle = ink;
    ctx.font = `${H * 0.34}px VT323, monospace`;
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(st.status, 14, H * 0.36);
    const flags: [string, boolean][] = [
      ['SHUF', st.shuffle],
      [st.repeat === 'one' ? 'REP1' : 'REP', st.repeat !== 'off'],
      ['♥', st.like],
    ];
    let fx = W - 14;
    ctx.textAlign = 'right';
    for (const [label, on] of [...flags].reverse()) {
      ctx.globalAlpha = on ? 1 : 0.1;
      ctx.fillText(label, fx, H * 0.36);
      fx -= ctx.measureText(label).width + 14;
    }
    ctx.globalAlpha = 1;

    // Time on the right, scrolling text on the left
    ctx.font = `${H * 0.5}px VT323, monospace`;
    ctx.fillText(st.time, W - 14, H * 0.86);
    const timeW = ctx.measureText('00:00').width + 30;
    ctx.textAlign = 'left';
    const boxW = W - timeW - 14;
    ctx.save();
    ctx.beginPath();
    ctx.rect(14, H * 0.4, boxW, H * 0.6);
    ctx.clip();
    const text = st.text.toUpperCase();
    const tw = ctx.measureText(text).width;
    const speed = 70; // px per second
    const span = tw + boxW;
    const off = tw <= boxW ? 0 : ((now / 1000) * speed) % span;
    ctx.fillText(text, 14 + (tw <= boxW ? 0 : boxW - off), H * 0.86);
    ctx.restore();
    this.lcdTex.needsUpdate = true;
  }

  // ---------- loop ----------
  private frame(now: number) {
    // Tweens
    for (const tw of [...this.tweens]) {
      const t = Math.min(1, (now - tw.start) / tw.dur);
      tw.fn(t);
      if (t >= 1) {
        this.tweens.splice(this.tweens.indexOf(tw), 1);
        tw.done();
      }
    }
    // Keys sink while held, glow when their mode is on
    const st = this.opts.read();
    for (const k of this.keys) {
      const target = k.baseY - (k.down ? k.travel : 0);
      k.cap.position.y += (target - k.cap.position.y) * 0.55;
      if (k.glow) {
        k.glow.visible = k.action === 'shuffle' ? st.shuffle : k.action === 'repeat' ? st.repeat !== 'off' : st.like;
      }
    }
    if (now - this.lcdLastDraw > 33) {
      this.lcdLastDraw = now;
      this.drawLcd(now);
    }
    this.renderer.render(this.scene, this.camera);
  }

  private tween(dur: number, fn: (t: number) => void) {
    return new Promise<void>((done) => {
      if (!this.running || document.visibilityState !== 'visible') {
        fn(1);
        return done();
      }
      this.tweens.push({ start: performance.now(), dur, fn, done });
    });
  }

  private resize() {
    const { clientWidth: w, clientHeight: h } = this.opts.container;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = `${w}px`;
    this.renderer.domElement.style.height = `${h}px`;
    this.camera.aspect = w / h;
    // Frame the player + remote: three-quarter top view, fitted to the box.
    const target = new THREE.Vector3(0.9, 0.6, 2.4);
    const dir = new THREE.Vector3(0, Math.sin(1.08), Math.cos(1.08));
    const needW = 15.4;
    const needH = 18.8 * Math.sin(1.08) + 2.2;
    const vfov = THREE.MathUtils.degToRad(this.camera.fov);
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * this.camera.aspect);
    const dist = Math.max(needH / 2 / Math.tan(vfov / 2), needW / 2 / Math.tan(hfov / 2)) * 1.01;
    this.camera.position.copy(target).addScaledVector(dir, dist);
    this.camera.lookAt(target);
    this.camera.updateProjectionMatrix();
  }

  // ---------- input ----------
  private bindPointer() {
    const el = this.renderer.domElement;
    const pick = (e: PointerEvent): Key | null => {
      const r = el.getBoundingClientRect();
      this.pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      this.raycaster.setFromCamera(this.pointer, this.camera);
      const hit = this.raycaster.intersectObjects(this.pickables, false)[0];
      const action = hit?.object.userData.action as Action | undefined;
      return action ? (this.keys.find((k) => k.action === action) ?? null) : null;
    };
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || this.lidPivot.rotation.x !== 0) return;
      const k = pick(e);
      if (!k) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      this.pressed = k;
      k.down = true;
      sfxKey();
      this.opts.onPress(k.action, 'down');
    });
    const release = (phase: Phase) => {
      const k = this.pressed;
      if (!k) return;
      this.pressed = null;
      k.down = false;
      this.opts.onPress(k.action, phase);
    };
    el.addEventListener('pointerup', () => release('up'));
    el.addEventListener('pointercancel', () => release('cancel'));
    el.addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'mouse' || this.pressed) return;
      el.style.cursor = pick(e) ? 'pointer' : 'default';
    });
  }
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

/** Glossy key face with its printed symbol. */
function drawKeyFace(face: 'prev' | 'next' | 'play'): HTMLCanvasElement {
  const { c, ctx } = canvas(256);
  // A cylinder's top-cap UVs are turned 90° relative to the scene, so draw rotated.
  ctx.translate(128, 128);
  ctx.rotate(-Math.PI / 2);
  ctx.translate(-128, -128);
  const g = ctx.createRadialGradient(100, 80, 10, 128, 128, 140);
  if (face === 'play') {
    g.addColorStop(0, '#d2f6f8');
    g.addColorStop(0.35, '#6fcfd7');
    g.addColorStop(0.75, '#2a8f9b');
    g.addColorStop(1, '#1b6570');
  } else {
    g.addColorStop(0, '#c4ccd0');
    g.addColorStop(0.35, '#7f8a90');
    g.addColorStop(0.75, '#535c62');
    g.addColorStop(1, '#3d454a');
  }
  ctx.fillStyle = g;
  ctx.fillRect(-64, -64, 384, 384);
  ctx.fillStyle = 'rgba(245,250,252,0.92)';
  ctx.shadowColor = 'rgba(0,0,0,0.35)';
  ctx.shadowOffsetY = 2;
  ctx.shadowBlur = 2;
  const tri = (x: number, dir: 1 | -1, w = 34, h = 40) => {
    ctx.beginPath();
    ctx.moveTo(x, 128 - h / 2);
    ctx.lineTo(x + dir * w, 128);
    ctx.lineTo(x, 128 + h / 2);
    ctx.closePath();
    ctx.fill();
  };
  if (face === 'prev') {
    tri(132, -1);
    tri(166, -1);
  } else if (face === 'next') {
    tri(90, 1);
    tri(124, 1);
  } else {
    tri(84, 1, 40, 46);
    ctx.fillRect(140, 105, 11, 46);
    ctx.fillRect(158, 105, 11, 46);
  }
  return c;
}
