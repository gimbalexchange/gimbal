// Landing scene: one cloud of dots that morphs through the story as the page scrolls.
// Shapes: gimbal, coin on its launch curve, absorption, distribution, burn, graduated pool, fleet.
import * as THREE from '/vendor/three/three.module.js';

const io = new IntersectionObserver((entries) => entries.forEach((e) => { if (e.isIntersecting) e.target.classList.add('in'); }), { threshold: 0.2 });
document.querySelectorAll('.reveal').forEach((el) => io.observe(el));

const canvas = document.getElementById('gl');
let renderer = null;
try { renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: true }); } catch { renderer = null; }
if (renderer) start(renderer);

function start(renderer) {
  const isMobile = Math.min(innerWidth, innerHeight) < 700;
  const COUNT = isMobile ? 18000 : 52000;
  renderer.setPixelRatio(Math.min(devicePixelRatio, isMobile ? 1.6 : 1.75));
  renderer.setSize(innerWidth, innerHeight);
  renderer.setClearColor(0, 0);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(32, innerWidth / innerHeight, 0.1, 100);
  // Camera orbit per shape: radius, yaw, pitch.
  const CAMS = [
    { r: 11.6, th: 0.6, ph: 0.06 }, { r: 7.6, th: 0.5, ph: 0.08 }, { r: 8.6, th: -0.28, ph: -0.02 }, { r: 8.6, th: 0.32, ph: 0.04 },
    { r: 9.6, th: -0.15, ph: 0.18 }, { r: 10.5, th: 0.25, ph: 0.5 }, { r: 12.5, th: -0.2, ph: 0.28 },
  ];
  const cam = { r: 9.5, th: 0, ph: 0 };
  const SHAPES = { gimbal: 0, coin: 1, catch: 2, release: 3, burn: 4, pool: 5, fleet: 6 };
  const TAU = Math.PI * 2;
  let seed = 11;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };

  const P = [...Array(7)].map(() => new Float32Array(COUNT * 3));
  const N = new Float32Array(COUNT * 3);
  const N2 = new Float32Array(COUNT * 3);
  const F = new Float32Array(COUNT * 4); // x: gimbal part, y: catch role, z: release peel, w: burn flame
  const Cc = new Float32Array(COUNT * 2); // candle colour for catch and release
  const R4 = new Float32Array(COUNT * 4);
  for (let i = 0; i < COUNT * 4; i++) R4[i] = rnd();
  const set = (arr, i, x, y, z) => { arr[i * 3] = x; arr[i * 3 + 1] = y; arr[i * 3 + 2] = z; };

  const torusPt = (R, r, u, v) => {
    const rr = rnd() < 0.82 ? r : r * Math.sqrt(rnd());
    return [(R + rr * Math.cos(v)) * Math.cos(u), (R + rr * Math.cos(v)) * Math.sin(u), rr * Math.sin(v), Math.cos(v) * Math.cos(u), Math.cos(v) * Math.sin(u), Math.sin(v)];
  };

  // Gimbal part ids: 1 outer ring, 2 middle, 3 inner, 4 price line, 0 static.
  function gimbalPoint(i, sc, ox, oy, oz, out, nrm, withIds) {
    const q = rnd();
    let p;
    let id = 0;
    if (q < 0.22) { p = torusPt(1.55, 0.07, rnd() * TAU, rnd() * TAU); id = 1; }
    else if (q < 0.39) { const t = torusPt(1.22, 0.065, rnd() * TAU, rnd() * TAU); p = [t[2], t[1], -t[0], t[5], t[4], -t[3]]; id = 2; }
    else if (q < 0.52) { p = torusPt(0.92, 0.06, rnd() * TAU, rnd() * TAU); id = 3; }
    else if (q < 0.62) { const u = rnd() * 2 - 1; const th = rnd() * TAU; const s = Math.sqrt(1 - u * u); p = [s * Math.cos(th) * 0.6, u * 0.6, s * Math.sin(th) * 0.6, s * Math.cos(th), u, s * Math.sin(th)]; }
    else if (q < 0.68) { p = [(rnd() - 0.5), 0, (rnd() - 0.5) * 0.02, 0, 0, 1]; id = 4; }
    else if (q < 0.75) { p = torusPt(1.78, 0.045, Math.PI + rnd() * Math.PI, rnd() * TAU); }
    else if (q < 0.82) { const a = rnd() * TAU; p = [Math.cos(a) * 0.07, -1.78 - rnd() * 0.62, Math.sin(a) * 0.07, Math.cos(a), 0, Math.sin(a)]; }
    else {
      const a = rnd() * TAU; const top = rnd() < 0.6;
      const r = top ? Math.sqrt(rnd()) * 1.05 : 1.05 + rnd() * 0.12;
      const y = top ? -2.4 : -2.4 - rnd() * 0.18;
      p = [Math.cos(a) * r, y, Math.sin(a) * r, top ? 0 : Math.cos(a), top ? 1 : 0, top ? 0 : Math.sin(a)];
    }
    set(out, i, p[0] * sc + ox, p[1] * sc + oy, p[2] * sc + oz);
    if (nrm) set(nrm, i, p[3], p[4], p[5]);
    if (withIds) F[i * 4] = id;
  }
  for (let i = 0; i < COUNT; i++) gimbalPoint(i, 1, 0, 0.35, 0, P[0], N, true);

  // Coin standing on its own launch curve.
  for (let i = 0; i < COUNT; i++) {
    const q = rnd();
    let x; let y; let z; let n = [0, 0, 1];
    const CR = 1.15; const CT = 0.16;
    if (q < 0.42) {
      const a = rnd() * TAU; const r = Math.sqrt(rnd()) * CR; const face = rnd() < 0.5 ? 1 : -1;
      x = Math.cos(a) * r; y = Math.sin(a) * r; z = face * CT; n = [0, 0, face];
      if (r > 0.78 && r < 0.86) z += face * 0.04;
    } else if (q < 0.6) {
      const a = rnd() * TAU;
      x = Math.cos(a) * CR; y = Math.sin(a) * CR; z = (rnd() - 0.5) * 2 * CT; n = [Math.cos(a), Math.sin(a), 0];
    } else if (q < 0.68) {
      x = (rnd() - 0.5) * 0.8; y = (rnd() < 0.5 ? 1 : -1) * Math.sqrt(Math.max(0, 0.16 - x * x)) * 1.2; z = CT + 0.04;
    } else {
      const t = rnd();
      x = -2.4 + t * 4.6; y = -1.9 + Math.pow(t, 2.4) * 2.0 + (rnd() - 0.5) * 0.03; z = (rnd() - 0.5) * 0.5; n = [0, 1, 0];
      if (rnd() < 0.35) y = -1.95 + rnd() * 0.02;
    }
    const yaw = -0.35; const cyw = Math.cos(yaw); const syw = Math.sin(yaw);
    const onCoin = q < 0.68;
    const X = onCoin ? x + 0.25 : x; const Y = onCoin ? y + 0.55 : y;
    set(P[1], i, X * cyw + z * syw, Y, -X * syw + z * cyw);
    set(N2, i, n[0] * cyw + n[2] * syw, n[1], -n[0] * syw + n[2] * cyw);
  }

  const candle = (arr, i, cx, y0, y1, w, wick0, wick1) => {
    if (rnd() < 0.12) { set(arr, i, cx + (rnd() - 0.5) * 0.02, wick0 + rnd() * (wick1 - wick0), (rnd() - 0.5) * 0.02); return; }
    const f = Math.floor(rnd() * 6); const a = rnd() - 0.5; const b = rnd() - 0.5; const h = y1 - y0;
    let x; let y; let z;
    if (f < 2) { x = (f ? 0.5 : -0.5) * w; y = y0 + (a + 0.5) * h; z = b * w; }
    else if (f < 4) { x = a * w; y = y0 + (b + 0.5) * h; z = (f === 2 ? 0.5 : -0.5) * w; }
    else { x = a * w; y = f === 4 ? y1 : y0; z = b * w; }
    set(arr, i, cx + x, y, z);
  };

  // Absorption: red dump candles fall into a green catch below.
  {
    const C = [[1.0, 1.35, 0], [1.25, 1.6, 0], [1.5, 1.2, 1], [1.2, 0.6, 1], [0.6, -0.2, 1], [-0.2, -0.75, 1]];
    const x0 = -2.1;
    for (let i = 0; i < COUNT; i++) {
      const q = rnd();
      if (q < 0.62) {
        const k = Math.floor(rnd() * C.length); const c = C[k];
        candle(P[2], i, x0 + k * 0.62, Math.min(c[0], c[1]), Math.max(c[0], c[1]), 0.36, Math.min(c[0], c[1]) - 0.15, Math.max(c[0], c[1]) + 0.12);
        Cc[i * 2] = c[2] ? 1 : 2;
        if (k >= 4) F[i * 4 + 1] = 1;
      } else if (q < 0.86) {
        candle(P[2], i, x0 + 6 * 0.62, -0.75, -0.05, 0.36, -0.85, 0);
        Cc[i * 2] = 2; F[i * 4 + 1] = 2;
      } else {
        const t = rnd() * Math.PI;
        set(P[2], i, x0 + 4.5 * 0.62 + Math.cos(t) * 0.95 + (rnd() - 0.5) * 0.03, -0.95 - Math.sin(t) * 0.42 + (rnd() - 0.5) * 0.03, (rnd() - 0.5) * 0.5);
        Cc[i * 2] = 2; F[i * 4 + 1] = 3;
      }
    }
  }
  // Distribution: green run up, the spike's top peels off.
  {
    const C = [[-1.3, -1.0], [-1.0, -0.75], [-0.8, -0.35], [-0.4, -0.1], [-0.15, 0.35], [0.3, 1.55]];
    const x0 = -1.6;
    for (let i = 0; i < COUNT; i++) {
      if (rnd() < 0.72) {
        const k = Math.floor(rnd() * C.length); const c = C[k];
        candle(P[3], i, x0 + k * 0.62, c[0], c[1], 0.36, c[0] - 0.12, c[1] + 0.1);
        Cc[i * 2 + 1] = 2;
      } else {
        candle(P[3], i, x0 + 5 * 0.62, 1.6, 2.05, 0.36, 1.6, 2.05);
        F[i * 4 + 2] = 1;
      }
    }
  }
  // Burn: a stack of coins with a flame rising off the top.
  for (let i = 0; i < COUNT; i++) {
    if (rnd() < 0.5) {
      const k = Math.floor(rnd() * 4); const a = rnd() * TAU; const top = rnd() < 0.45;
      const r = top ? Math.sqrt(rnd()) : 1.0;
      set(P[4], i, Math.cos(a) * r + (k % 2) * 0.05, -1.6 + k * 0.24 + (top ? 0.1 : (rnd() - 0.5) * 0.2), Math.sin(a) * r);
    } else {
      const a = rnd() * TAU; const r = Math.pow(rnd(), 0.7) * 0.9;
      set(P[4], i, Math.cos(a) * r, -0.65, Math.sin(a) * r * 0.7);
      F[i * 4 + 3] = 1;
    }
  }
  // Graduated pool: a wide rippling pool with a small gimbal standing in it.
  const poolFlag = new Float32Array(COUNT);
  for (let i = 0; i < COUNT; i++) {
    if (rnd() < 0.6) {
      const a = rnd() * TAU; const r = Math.sqrt(rnd()) * 3.4;
      set(P[5], i, Math.cos(a) * r, -1.55, Math.sin(a) * r * 0.9);
      poolFlag[i] = 1;
    } else gimbalPoint(i, 0.5, 0, -0.15, 0, P[5], null, false);
  }
  // Fleet: every coin is its own small gimbal, orbiting.
  const J = new Float32Array(COUNT);
  {
    const NG = isMobile ? 14 : 24;
    for (let i = 0; i < COUNT; i++) {
      const j = Math.floor(rnd() * NG); J[i] = j;
      const a = (j / NG) * TAU; const rad = j % 2 ? 2.5 : 1.7; const yy = ((j % 3) - 1) * 0.75;
      gimbalPoint(i, 0.26 + (j % 4) * 0.03, Math.cos(a) * rad, yy + 0.2, Math.sin(a) * rad, P[6], null, false);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(P[0], 3));
  ['aCoin', 'aCatch', 'aRel', 'aBurn', 'aPool', 'aFleet'].forEach((n, k) => geo.setAttribute(n, new THREE.BufferAttribute(P[k + 1], 3)));
  geo.setAttribute('aN', new THREE.BufferAttribute(N, 3));
  geo.setAttribute('aN2', new THREE.BufferAttribute(N2, 3));
  geo.setAttribute('aF', new THREE.BufferAttribute(F, 4));
  geo.setAttribute('aC', new THREE.BufferAttribute(Cc, 2));
  geo.setAttribute('aJ', new THREE.BufferAttribute(J, 1));
  geo.setAttribute('aR', new THREE.BufferAttribute(R4, 4));
  geo.setAttribute('aPF', new THREE.BufferAttribute(poolFlag, 1));
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 20);

  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 }, uT: { value: 0 }, uArc: { value: 0 },
      uA: { value: [1, 0, 0, 0, 0, 0, 0] }, uB: { value: [1, 0, 0, 0, 0, 0, 0] },
      uFocus: { value: 9.5 }, uRot: { value: new THREE.Vector3() }, uPrice: { value: 0 },
      uPx: { value: renderer.getPixelRatio() }, uSize: { value: isMobile ? 2.7 : 2.25 },
      uLight: { value: new THREE.Vector3(-0.5, 0.6, 0.65).normalize() },
    },
    vertexShader: `
attribute vec3 aCoin, aCatch, aRel, aBurn, aPool, aFleet, aN, aN2;
attribute float aJ, aPF;
attribute vec4 aF, aR;
attribute vec2 aC;
uniform float uTime, uT, uArc, uPx, uSize, uPrice, uFocus;
uniform float uA[7];
uniform float uB[7];
uniform vec3 uRot, uLight;
varying float vShade, vAlpha, vTintAmt;
varying vec3 vTint;
mat3 rx(float a) { float c = cos(a), s = sin(a); return mat3(1., 0., 0., 0., c, s, 0., -s, c); }
mat3 rz(float a) { float c = cos(a), s = sin(a); return mat3(c, s, 0., -s, c, 0., 0., 0., 1.); }
void main() {
  float id = aF.x;
  vec3 g = position - vec3(0., .35, 0.);
  vec3 gn = aN;
  if (id > 3.5) g.y = sin(g.x * 7. + uTime * 1.6) * .07 + sin(g.x * 2.6 + uTime * .7) * .09 + g.x * uPrice;
  mat3 M = mat3(1.);
  if (id > 2.5 && id < 3.5) M = rx(uRot.x) * rz(uRot.y) * rx(uRot.z);
  else if (id > 1.5 && id < 2.5) M = rx(uRot.x) * rz(uRot.y);
  else if (id > .5 && id < 1.5) M = rx(uRot.x);
  g = M * g + vec3(0., .35, 0.);
  gn = M * gn;

  vec3 c = aCatch; float bob = sin(uTime * 2.2);
  if (aF.y > .5 && aF.y < 1.5) c.y += -.18 - .12 * bob;
  if (aF.y > 1.5) c.y += .12 + .1 * bob;
  vec3 r = aRel; float fr = fract(uTime * .28 + aR.x * .06);
  if (aF.z > .5) { r.y += fr * 1.3; r.x += fr * .9; }
  vec3 b = aBurn; float fb = fract(uTime * .32 + aR.y);
  if (aF.w > .5) { b.y += fb * 2.3; b.xz *= 1. - fb * .85; b.x += sin(uTime * 3. + aR.z * 6.) * .05 * fb; }
  vec3 pl = aPool;
  if (aPF > .5) { float d = length(pl.xz); pl.y += sin(d * 3.2 - uTime * 2.) * .06 * smoothstep(.3, 1.2, d); }
  float orb = uTime * .06, ca = cos(orb), sa = sin(orb);
  vec3 fl = vec3(aFleet.x * ca - aFleet.z * sa, aFleet.y + sin(uTime * 1.3 + aJ * 1.7) * .12, aFleet.x * sa + aFleet.z * ca);

  vec3 A = g * uA[0] + aCoin * uA[1] + c * uA[2] + r * uA[3] + b * uA[4] + pl * uA[5] + fl * uA[6];
  vec3 B = g * uB[0] + aCoin * uB[1] + c * uB[2] + r * uB[3] + b * uB[4] + pl * uB[5] + fl * uB[6];
  float st = clamp((uT - aR.x * .35) / .65, 0., 1.);
  st = st * st * (3. - 2. * st);
  vec3 bend = vec3(aR.y - .5, aR.w - .5, aR.z - .5) * vec3(1.6, 1.2, 2.6);
  float t = uTime * .35 + aR.y * 6.2831;
  vec3 drift = vec3(sin(t), cos(t * 1.3), sin(t * .7)) * .012;
  vec3 p = mix(A, B, st) + bend * sin(st * 3.14159) * uArc + drift;
  vec4 mv = modelViewMatrix * vec4(p, 1.);
  gl_Position = projectionMatrix * mv;

  float wg = mix(uA[0], uB[0], st), wc = mix(uA[1], uB[1], st), wk = mix(uA[2], uB[2], st), wr = mix(uA[3], uB[3], st);
  float wb = mix(uA[4], uB[4], st), wp = mix(uA[5], uB[5], st), wf = mix(uA[6], uB[6], st);
  vec3 nn = normalize(normalMatrix * (gn * wg + aN2 * wc + vec3(0., 0., 1.) * (wk + wr + wb + wp + wf) + vec3(1e-4)));
  float lam = clamp(dot(nn, uLight) * .5 + .5, 0., 1.);
  float rim = pow(1. - clamp(nn.z * .5 + .5, 0., 1.), 2.);
  float lit = clamp(wg + wc, 0., 1.);
  vShade = mix(.22 + aR.w * .3, lam * .85 + rim * .25, lit);
  vAlpha = mix(.8, .55 + aR.w * .35, lit);
  if (aF.w > .5) vAlpha *= mix(1., 1. - fb, wb);
  if (aF.z > .5) vAlpha *= mix(1., 1. - fr * .9, wr);

  vec3 red = vec3(.86, .29, .24), grn = vec3(.13, .6, .42), org = vec3(.86, .5, .17);
  vec3 tc = vec3(0.); float ta = 0.;
  if (id > 3.5) { tc += (uPrice < -.02 ? red : grn) * wg; ta += wg; }
  if (aC.x > .5) { tc += (aC.x < 1.5 ? red : grn) * wk; ta += wk; }
  if (aC.y > .5) { tc += grn * wr; ta += wr; }
  if (aF.w > .5) { tc += org * wb; ta += wb; }
  vTint = ta > 0. ? tc / ta : vec3(0.);
  vTintAmt = clamp(ta, 0., 1.) * .85;

  float fo = abs(-mv.z - uFocus);
  vAlpha *= 1. / (1. + fo * .38);
  float sz = uSize * (.7 + aR.z * .7) * mix(1., 1.2, lit) * (1. + fo * .45);
  gl_PointSize = sz * uPx * (9.5 / -mv.z);
}`,
    fragmentShader: `
varying float vShade, vAlpha, vTintAmt;
varying vec3 vTint;
void main() {
  float d = length(gl_PointCoord - .5);
  if (d > .5) discard;
  float a = smoothstep(.5, .18, d) * vAlpha;
  vec3 col = mix(vec3(.075, .085, .10), vec3(.47, .50, .55), vShade);
  col = mix(col, vTint * (.75 + vShade * .5), vTintAmt);
  gl_FragColor = vec4(col, a);
}`,
  });
  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  if (isMobile) points.scale.setScalar(0.82);
  scene.add(points);

  // Scroll keyframes, one per story section.
  let keys = [];
  function buildKeys() {
    const h = innerHeight;
    const max = Math.max(0, document.documentElement.scrollHeight - h);
    let last = -Infinity;
    keys = [...document.querySelectorAll('.story')].map((sec) => {
      const center = sec.classList.contains('center');
      const y = Math.max(Math.min(max, Math.max(0, sec.offsetTop + sec.offsetHeight / 2 - h / 2)), last + 1);
      last = y;
      return { y, s: SHAPES[sec.dataset.shape] ?? 0, side: center ? 0 : sec.classList.contains('right') ? -1 : 1, oy: center ? 1 : 0 };
    });
    // pages without story sections (the launch page) keep the gimbal in one place
    if (!keys.length) keys = [{ y: 0, s: 0, side: 0, oy: 0 }];
  }
  buildKeys();
  addEventListener('load', buildKeys);
  if (document.fonts) document.fonts.ready.then(buildKeys);

  const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  const onehot = (arr, s) => { for (let i = 0; i < 7; i++) arr[i] = i === s ? 1 : 0; };
  function stateAt(y) {
    if (y <= keys[0].y) return { a: keys[0], b: keys[0], t: 0, u: 0 };
    for (let i = 0; i < keys.length - 1; i++) {
      const a = keys[i]; const b = keys[i + 1];
      if (y < b.y) { const u = (y - a.y) / (b.y - a.y); return { a, b, t: smooth(0.1, 0.9, u), u: smooth(0, 1, u) }; }
    }
    const l = keys[keys.length - 1];
    return { a: l, b: l, t: 0, u: 0 };
  }

  // Gimbal swing: damped springs kicked by market shocks and by dragging.
  const sw = { a: 0, b: 0, c: 0, va: 0, vb: 0, vc: 0 };
  const kick = (a, b, c) => { sw.va += a; sw.vb += b; sw.vc += c; };
  let nextKick = 2;
  let priceTilt = 0;
  let tmx = 0; let tmy = 0; let mx = 0; let my = 0; let drag = null;
  addEventListener('pointermove', (e) => {
    tmx = e.clientX / innerWidth - 0.5; tmy = e.clientY / innerHeight - 0.5;
    if (!drag) return;
    const dx = e.clientX - drag.x; const dy = e.clientY - drag.y;
    drag = { x: e.clientX, y: e.clientY };
    sw.va += dy * 0.06; sw.vb += dx * 0.06; sw.vc += (dx - dy) * 0.03;
    priceTilt = Math.max(-0.3, Math.min(0.3, priceTilt + dy * 0.004));
  }, { passive: true });
  canvas.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY }; canvas.style.cursor = 'grabbing'; });
  addEventListener('pointerup', () => { drag = null; canvas.style.cursor = 'grab'; });
  canvas.style.cursor = 'grab';

  const sx = Number(document.body.dataset.sceneX);
  let offX = Number.isFinite(sx) ? sx : 0.17; let offY = 0;
  function applyOffset() {
    const w = innerWidth; const h = innerHeight; const mob = w < 760;
    camera.fov = mob ? 46 : 32;
    camera.aspect = w / h;
    camera.setViewOffset(w, h, mob ? 0 : -w * offX, (mob ? h * 0.2 : 0) + h * offY, w, h);
  }
  addEventListener('resize', () => { renderer.setSize(innerWidth, innerHeight); applyOffset(); buildKeys(); });

  const uA = mat.uniforms.uA.value; const uB = mat.uniforms.uB.value;
  const damp = { side: 1, oy: 0 };
  let sy = scrollY;
  let prev = performance.now();
  let elapsed = 0;
  function frame(now) {
    const dt = Math.min((now - prev) / 1000, 0.05);
    prev = now; elapsed += dt;
    const t = elapsed;
    sy += (scrollY - sy) * (1 - Math.exp(-dt * 3.6));
    if (Math.abs(scrollY - sy) < 0.3) sy = scrollY;
    mx += (tmx - mx) * (1 - Math.exp(-dt * 2.5));
    my += (tmy - my) * (1 - Math.exp(-dt * 2.5));

    const s = stateAt(sy);
    onehot(uA, s.a.s); onehot(uB, s.b.s);
    mat.uniforms.uT.value = s.t;
    mat.uniforms.uArc.value = s.a.s === s.b.s ? 0 : 1;
    damp.side += (s.a.side + (s.b.side - s.a.side) * s.u - damp.side) * (1 - Math.exp(-dt * 5));
    damp.oy += (s.a.oy + (s.b.oy - s.a.oy) * s.u - damp.oy) * (1 - Math.exp(-dt * 5));
    if (Number.isFinite(sx)) { offY = 0; offX = sx; } else { offY = 0.15 * damp.oy; offX = 0.18 * damp.side; }
    applyOffset();

    // Shocks hit the rings every few seconds; the orb and its price line stay level.
    if (t > nextKick) {
      const dir = rnd() < 0.5 ? -1 : 1;
      kick(dir * (1.6 + rnd() * 1.4), -dir * (1.2 + rnd()), dir * (0.8 + rnd() * 0.8));
      priceTilt = dir * 0.16;
      nextKick = t + 2.4 + rnd() * 2;
    }
    for (const ax of ['a', 'b', 'c']) { const v = `v${ax}`; sw[v] += (-16 * sw[ax] - 2.6 * sw[v]) * dt; sw[ax] += sw[v] * dt; }
    priceTilt *= Math.exp(-dt * 1.2);
    mat.uniforms.uRot.value.set(sw.a * 0.8 + Math.sin(t * 0.6) * 0.08, sw.b * 0.8 + Math.sin(t * 0.45 + 1) * 0.1, sw.c + Math.sin(t * 0.8 + 2) * 0.07);
    mat.uniforms.uPrice.value = priceTilt;

    const ca = CAMS[s.a.s]; const cb = CAMS[s.b.s]; const k = 1 - Math.exp(-dt * 3);
    for (const q of ['r', 'th', 'ph']) cam[q] += (ca[q] + (cb[q] - ca[q]) * s.t - cam[q]) * k;
    const theta = cam.th + mx * 0.14 + Math.sin(t * 0.11) * 0.12; const ph = cam.ph - my * 0.08;
    mat.uniforms.uFocus.value = cam.r;
    camera.position.set(Math.sin(theta) * cam.r * Math.cos(ph), 0.15 + Math.sin(ph) * cam.r, Math.cos(theta) * cam.r * Math.cos(ph));
    camera.lookAt(0, 0.15, 0);
    camera.updateProjectionMatrix();
    mat.uniforms.uTime.value = t;
    renderer.render(scene, camera);
    requestAnimationFrame(frame);
  }
  applyOffset();
  requestAnimationFrame(frame);
}
