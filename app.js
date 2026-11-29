/* =========================================================================
   Living Portrait — a 2D black-and-white box-pixel renderer.
   ========================================================================= */

'use strict';

const BG = '#000000';
const SS = 4;                   // supersample factor when sampling the image
const RAMP = " .'`^\",:;Il!i><~+_-?][}{1)(|\\/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$";
const FONT = '"SF Mono", "Cascadia Mono", "JetBrains Mono", Consolas, monospace';

/* Precomputed B&W CSS color strings (zero per-frame string allocation) */
const BW_COLORS = Array.from({ length: 256 }, (_, i) => `rgb(${i},${i},${i})`);

/* Pre-rendered crisp white circle sprite for GPU-accelerated dot mode */
const dotSprite = document.createElement('canvas');
dotSprite.width = 32;
dotSprite.height = 32;
{
  const dc = dotSprite.getContext('2d');
  dc.fillStyle = '#ffffff';
  dc.beginPath();
  dc.arc(16, 16, 14.5, 0, Math.PI * 2);
  dc.fill();
}

const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ------------------------------------------------------------------ state */

const S = {
  cols: 140,
  smooth: 2,
  mode: 'box',      // 'box' | 'ascii' | 'dot'
  faceOnly: true,
  autoZoom: true,
  color: false,
  rawPhoto: null,   // original uploaded HTMLImageElement or canvas
  photo: null,      // active (face-cropped or full) image/canvas
  video: null,      // active HTMLVideoElement when playing a video
  videoUrl: null,
  built: false,
};

let W = 0, H = 0, DPR = 1;
let gw = 0, gh = 0;             // grid dimensions
let n = 0;

/* Per-cell material & 2D coordinates. Built once per rebuild, read every frame. */
let lumArr, colStr, colColorStr, alphaBase, phase, revealAt;
let px, py;
/* Reusable scratch buffers for zero-allocation frame updates. */
let normLumsBuf, rgbBuf, alphaBuf, rawLumsBuf;
/* Per-cell spring offsets for the mouse. */
let offX, offY;

let cellPx = 12;                // CSS px per square pixel cell
let fitW = 0, fitH = 0;         // fitted photo dimensions in CSS px

const canvas = document.getElementById('stage');
const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
const buf = document.createElement('canvas');
const bctx = buf.getContext('2d', { willReadFrequently: true });

/* pointer & zoom */
let mousePx = -1e5, mousePy = -1e5;
let userZoom = 1, targetUserZoom = 1;
let startTime = performance.now();
let lastVideoFrame = 0;

/* ------------------------------------------------------------------ utils */

const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const lerp = (a, b, t) => a + (b - a) * t;

function setSize() {
  const r = canvas.getBoundingClientRect();
  W = Math.max(1, Math.round(r.width));
  H = Math.max(1, Math.round(r.height));
  DPR = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(W * DPR);
  canvas.height = Math.round(H * DPR);
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
}

/* --------------------------------------------------------- grid sampling */

/**
 * Sample an image into an `gw × gh` grid of averaged RGB.
 * Averages an SS×SS block per cell instead of point-sampling, which keeps
 * bright single pixels from turning into ghost characters.
 */
function sampleRGB(src, ss) {
  const bw = gw * ss;
  const bh = gh * ss;
  if (buf.width !== bw || buf.height !== bh) {
    buf.width = bw;
    buf.height = bh;
  }
  bctx.clearRect(0, 0, bw, bh);
  bctx.drawImage(src, 0, 0, bw, bh);
  const d = bctx.getImageData(0, 0, bw, bh).data;

  const rgb = rgbBuf;
  const alpha = alphaBuf;
  if (ss === 1) {
    for (let i = 0; i < n; i++) {
      const o = i * 4, k = i * 3;
      rgb[k] = d[o]; rgb[k + 1] = d[o + 1]; rgb[k + 2] = d[o + 2];
      alpha[i] = d[o + 3] * (1 / 255);
    }
    return;
  }

  const inv = 1 / (ss * ss);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        let o = ((gy * ss + sy) * bw + gx * ss) * 4;
        for (let sx = 0; sx < ss; sx++, o += 4) {
          r += d[o]; g += d[o + 1]; b += d[o + 2]; a += d[o + 3];
        }
      }
      const idx = gy * gw + gx;
      const k = idx * 3;
      rgb[k] = r * inv; rgb[k + 1] = g * inv; rgb[k + 2] = b * inv;
      alpha[idx] = (a * inv) * (1 / 255);
    }
  }
}

function luminanceInto(rgb, out) {
  for (let i = 0; i < n; i++) {
    const k = i * 3;
    out[i] = (0.2126 * rgb[k] + 0.7152 * rgb[k + 1] + 0.0722 * rgb[k + 2]) * (1 / 255);
  }
}

/**
 * Sobel gradient of the depth field → surface normals → a shading multiplier.
 * This is what puts light and shadow on the "sculpture": the same trick the
 * embossed-photo MVP in the roadmap uses, folded into the material colours so
 * it costs nothing per frame.
 */
function shadeFromDepth(depth) {
  const out = new Float32Array(n);
  const strength = [0, 0.35, 0.6, 0.9, 1.3][S.smooth] ?? 0.6;
  /* light from upper-left, slightly in front */
  const Lx = -0.52, Ly = -0.62, Lz = 0.59;
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      const i = y * gw + x;
      const x0 = depth[y * gw + Math.max(0, x - 1)];
      const x1 = depth[y * gw + Math.min(gw - 1, x + 1)];
      const y0 = depth[Math.max(0, y - 1) * gw + x];
      const y1 = depth[Math.min(gh - 1, y + 1) * gw + x];
      const gx = (x1 - x0) * strength * 1.6;
      const gy = (y1 - y0) * strength * 1.6;
      /* normal = normalize(-gx, -gy, 1) */
      const len = Math.sqrt(gx * gx + gy * gy + 1);
      const nx = -gx / len, ny = -gy / len, nz = 1 / len;
      const lambert = clamp(nx * Lx + ny * Ly + nz * Lz, 0, 1);
      out[i] = 0.80 + 0.42 * lambert;     // subtle: the photo already has light
    }
  }
  return out;
}

/* --------------------------------------------------------------- building */

function updateFrameData(src, isVideo) {
  /* Use GPU-accelerated 1x sampling for video frames (16x faster than SS=4) */
  sampleRGB(src, isVideo ? 1 : SS);
  const rgb = rgbBuf;
  const alpha = alphaBuf;
  const rawLums = rawLumsBuf;
  luminanceInto(rgb, rawLums);
  const normals = isVideo ? null : shadeFromDepth(rawLums);

  /* Auto-exposure over foreground pixels (sampled every 6th cell for video speed) */
  const fgLums = [];
  const step = isVideo ? 6 : 1;
  for (let i = 0; i < n; i += step) {
    if (alpha[i] > 0.2) fgLums.push(rawLums[i]);
  }
  fgLums.sort((a, b) => a - b);
  const lo = fgLums.length ? fgLums[Math.floor(fgLums.length * 0.04)] : 0;
  const hi = fgLums.length ? fgLums[Math.min(fgLums.length - 1, Math.floor(fgLums.length * 0.98))] : 1;
  const span = Math.max(1e-4, hi - lo);
  const invSpan = 1 / span;

  const normLums = normLumsBuf;
  for (let i = 0; i < n; i++) {
    normLums[i] = Math.pow(clamp((rawLums[i] - lo) * invSpan, 0, 1), 1.08);
  }

  for (let y = 0; y < gh; y++) {
    const yU = Math.max(0, y - 1) * gw;
    const yD = Math.min(gh - 1, y + 1) * gw;
    const yRow = y * gw;
    for (let x = 0; x < gw; x++) {
      const i = yRow + x;
      const maskA = alpha[i];
      if (maskA < 0.03) {
        alphaBase[i] = 0;
        continue;
      }

      const lC = normLums[i];
      const idxL = yRow + Math.max(0, x - 1);
      const idxR = yRow + Math.min(gw - 1, x + 1);
      const idxU = yU + x;
      const idxD = yD + x;
      const lL = alpha[idxL] > 0.2 ? normLums[idxL] : lC;
      const lR = alpha[idxR] > 0.2 ? normLums[idxR] : lC;
      const lU = alpha[idxU] > 0.2 ? normLums[idxU] : lC;
      const lD = alpha[idxD] > 0.2 ? normLums[idxD] : lC;
      const lAvg = (lL + lR + lU + lD) * 0.25;
      const edge = clamp(Math.hypot(lR - lL, lD - lU) * 1.6, 0, 1);
      const sharp = clamp(lC + 0.45 * (lC - lAvg), 0, 1);
      const lum = clamp(sharp * 0.90 + edge * 0.25, 0, 1);

      if (lum < 0.05) {
        alphaBase[i] = 0;
        continue;
      }

      const nm = normals ? normals[i] : 1;
      const sh = 0.88 + 0.18 * nm;
      const v = clamp(210 + lum * 45 * nm, 200, 255) & ~3;
      colStr[i] = BW_COLORS[v];

      if (S.color || !isVideo) {
        const gain = (lum / Math.max(0.08, rawLums[i])) * sh;
        const cr = clamp(rgb[i * 3] * gain, 0, 255) | 0;
        const cg = clamp(rgb[i * 3 + 1] * gain, 0, 255) | 0;
        const cb = clamp(rgb[i * 3 + 2] * gain, 0, 255) | 0;
        colColorStr[i] = `rgb(${cr},${cg},${cb})`;
      }

      lumArr[i] = lum;
      alphaBase[i] = clamp(0.18 + lum * 0.82, 0, 1) * maskA;
    }
  }
}

function build() {
  const src = S.video || S.photo;
  if (!src) {
    clearStage();
    return;
  }
  setSize();

  const iw = S.video ? (S.video.videoWidth || 1) : (S.photo.naturalWidth || S.photo.width || 1);
  const ih = S.video ? (S.video.videoHeight || 1) : (S.photo.naturalHeight || S.photo.height || 1);
  const scale = Math.min(W / iw, H / ih) * 0.82;
  fitW = iw * scale;
  fitH = ih * scale;

  gw = Math.max(60, S.cols);
  gh = Math.max(60, Math.round(gw * (ih / iw)));
  n = gw * gh;

  cellPx = Math.min(fitW / gw, fitH / gh);

  lumArr = new Float32Array(n);
  colStr = new Array(n);
  colColorStr = new Array(n);
  alphaBase = new Float32Array(n);
  phase = new Float32Array(n);
  revealAt = new Float32Array(n);
  px = new Float32Array(n);
  py = new Float32Array(n);
  offX = new Float32Array(n);
  offY = new Float32Array(n);
  normLumsBuf = new Float32Array(n);
  rgbBuf = new Float32Array(n * 3);
  alphaBuf = new Float32Array(n);
  rawLumsBuf = new Float32Array(n);

  const startX = (W - gw * cellPx) * 0.5;
  const startY = (H - gh * cellPx) * 0.5;

  for (let y = 0; y < gh; y++) {
    const cy = startY + (y + 0.5) * cellPx;
    const ny = y / Math.max(1, gh - 1);
    for (let x = 0; x < gw; x++) {
      const i = y * gw + x;
      const nx = x / Math.max(1, gw - 1) - 0.5;
      phase[i] = ((x * 12.9898 + y * 78.233) % 6.28318);
      const jitter = Math.abs(Math.sin(x * 19.3 + y * 43.7)) * 0.28;
      revealAt[i] = ny * 2.0 + Math.abs(nx) * 0.20 + jitter;
      px[i] = startX + (x + 0.5) * cellPx;
      py[i] = cy;
    }
  }

  updateFrameData(src, !!S.video);

  S.built = true;
  document.body.classList.add('has-photo');
  el('save').disabled = false;
  el('clear').disabled = false;
  startTime = performance.now();
}

function luminance(rgb) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = (0.2126 * rgb[i * 3] + 0.7152 * rgb[i * 3 + 1] + 0.0722 * rgb[i * 3 + 2]) / 255;
  }
  return out;
}

/* ---------------------------------------------------------------- render */

function render(now) {
  requestAnimationFrame(render);
  if (!S.built) return;

  if (S.video && S.video.readyState >= 2 && !S.video.paused) {
    if (now - lastVideoFrame >= 33) {
      lastVideoFrame = now;
      updateFrameData(S.video, true);
    }
  }

  const t = (now - startTime) * 0.001;

  /* ---- clear --------------------------------------------------------- */
  ctx.fillStyle = BG;
  ctx.fillRect(0, 0, W, H);

  /* ---- auto zoom-in reveal + gentle breathing + manual wheel zoom ---- */
  userZoom += (targetUserZoom - userZoom) * 0.12;
  let autoZ = 1.0;
  if (S.autoZoom && !REDUCED) {
    const intro = clamp(t / 3.8, 0, 1);
    const ease = 1 - Math.pow(1 - intro, 3);
    const baseZ = 0.88 + 0.16 * ease;
    const breath = intro >= 1 ? 0.04 * Math.sin((t - 3.8) * 0.6) : 0;
    autoZ = baseZ + breath;
  }
  const zoom = userZoom * autoZ;
  const halfW = W * 0.5, halfH = H * 0.5;

  /* ---- mouse repulsion ----------------------------------------------- */
  const R = 130, R2 = R * R;
  const hasMouse = mousePx > -1e4;
  const pulseAmp = REDUCED ? 0 : 0.10;
  const boxMax = Math.max(1.5, cellPx * 0.68 * zoom);
  const isAscii = S.mode === 'ascii';
  const isDot = S.mode === 'dot';
  if (isAscii) {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `${Math.max(4, cellPx * 1.15 * zoom).toFixed(1)}px ${FONT}`;
  }

  let lastFill = '';
  let lastAlpha = -1;

  /* ---- draw 2D pixels ------------------------------------------------ */
  for (let i = 0; i < n; i++) {
    const ab = alphaBase[i];
    if (ab <= 0.02) continue;

    /* Progressive reveal from top-center */
    const rev = REDUCED ? 1 : clamp((t - revealAt[i]) / 0.55, 0, 1);
    if (rev <= 0) continue;

    let ax = halfW + (px[i] - halfW) * zoom;
    let ay = halfH + (py[i] - halfH) * zoom;

    /* spring physics: scatter from the cursor, then drift home */
    if (hasMouse) {
      const dx = ax - mousePx, dy = ay - mousePy;
      const d2 = dx * dx + dy * dy;
      if (d2 < R2) {
        const d = Math.sqrt(d2) || 1;
        const f = (1 - d / R) ** 2 * 46;
        const tx = (dx / d) * f, ty = (dy / d) * f;
        offX[i] += (tx - offX[i]) * 0.14;
        offY[i] += (ty - offY[i]) * 0.14;
      } else if (offX[i] !== 0 || offY[i] !== 0) {
        offX[i] *= 0.9;
        offY[i] *= 0.9;
        if (Math.abs(offX[i]) < 0.05) offX[i] = 0;
        if (Math.abs(offY[i]) < 0.05) offY[i] = 0;
      }
    } else if (offX[i] !== 0 || offY[i] !== 0) {
      offX[i] *= 0.9;
      offY[i] *= 0.9;
      if (Math.abs(offX[i]) < 0.05) offX[i] = 0;
      if (Math.abs(offY[i]) < 0.05) offY[i] = 0;
    }
    ax += offX[i];
    ay += offY[i];

    /* slow luminance breathing — batch alpha & fillStyle changes to cut state overhead */
    const pulse = pulseAmp * Math.sin(t * 1.8 + phase[i]);
    const a = ((ab * rev * (1 - pulse * 0.35) * 20) | 0) * 0.05;
    if (a <= 0) continue;
    if (a !== lastAlpha) {
      ctx.globalAlpha = a;
      lastAlpha = a;
    }

    if (isDot && !S.color) {
      /* GPU-accelerated dot sprite: ~8x faster than beginPath + arc + fill */
      const d = Math.max(1.2, boxMax * (0.12 + 0.88 * lumArr[i]) * (0.4 + 0.6 * rev));
      const r = d * 0.5;
      ctx.drawImage(dotSprite, ax - r, ay - r, d, d);
    } else {
      const fill = S.color ? colColorStr[i] : colStr[i];
      if (fill !== lastFill) {
        ctx.fillStyle = fill;
        lastFill = fill;
      }
      if (isAscii) {
        const ci = clamp(Math.floor(lumArr[i] * RAMP.length), 1, RAMP.length - 1);
        ctx.fillText(RAMP[ci], ax, ay);
      } else if (isDot) {
        const r = Math.max(0.6, boxMax * 0.52 * (0.12 + 0.88 * lumArr[i]) * (0.4 + 0.6 * rev));
        ctx.beginPath();
        ctx.arc(ax, ay, r, 0, Math.PI * 2);
        ctx.fill();
      } else {
        const size = Math.max(1, Math.round(boxMax * (0.12 + 0.88 * lumArr[i]) * (0.4 + 0.6 * rev)));
        const half = size * 0.5;
        ctx.fillRect(Math.round(ax - half), Math.round(ay - half), size, size);
      }
    }
  }
  ctx.globalAlpha = 1;
}

/* ------------------------------------------------------------- sculpture */

/**
 * The built-in portrait. Two canvases — a painterly face and its depth map —
 * so the app demonstrates the whole pipeline before you load anything.
 * Depth is authored as a scalar field, which is exactly what a MiDaS pass
 * would hand you for a real photo.
 */
function makeArtwork() {
  /* Landscape-oriented canvas so it fills wide screens without cropping. */
  const w = 1600, h = 900;
  const photo = document.createElement('canvas');
  photo.width = w; photo.height = h;
  const p = photo.getContext('2d');

  const depth = document.createElement('canvas');
  depth.width = w; depth.height = h;
  const d = depth.getContext('2d');

  /* ---------------- background ---------------- */
  const bgGrad = p.createLinearGradient(0, 0, w * 0.3, h);
  bgGrad.addColorStop(0, '#0b1018');
  bgGrad.addColorStop(0.55, '#080a10');
  bgGrad.addColorStop(1, '#04050a');
  p.fillStyle = bgGrad;
  p.fillRect(0, 0, w, h);

  const glow = p.createRadialGradient(w * 0.5, h * 0.33, 0, w * 0.5, h * 0.33, w * 0.62);
  glow.addColorStop(0, 'rgba(58,40,66,0.85)');
  glow.addColorStop(0.5, 'rgba(24,22,40,0.35)');
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  p.fillStyle = glow;
  p.fillRect(0, 0, w, h);

  /* out-of-focus bokeh: cheap parallax interest in the far field */
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 24; i++) {
    const bx = (0.1 + rnd() * 0.8) * w;
    const by = (0.1 + rnd() * 0.85) * h;
    const r = 30 + rnd() * 110;
    const warm = rnd() > 0.55;
    const g2 = p.createRadialGradient(bx, by, 0, bx, by, r);
    const tint = warm ? '255,168,110' : '110,200,235';
    g2.addColorStop(0, `rgba(${tint},${0.05 + rnd() * 0.07})`);
    g2.addColorStop(0.7, `rgba(${tint},${0.02 + rnd() * 0.04})`);
    g2.addColorStop(1, `rgba(${tint},0)`);
    p.fillStyle = g2;
    p.beginPath(); p.arc(bx, by, r, 0, Math.PI * 2); p.fill();
  }

  /* far field for the depth map */
  d.fillStyle = '#1a1a1a';
  d.fillRect(0, 0, w, h);
  const dGlow = d.createRadialGradient(w * 0.5, h * 0.5, 0, w * 0.5, h * 0.5, w * 0.75);
  dGlow.addColorStop(0, 'rgba(70,70,70,0.7)');
  dGlow.addColorStop(1, 'rgba(0,0,0,0)');
  d.fillStyle = dGlow;
  d.fillRect(0, 0, w, h);

  /* centre of interest vertically */
  const focusY = h * 0.58;

  /* ---------------- shoulders ---------------- */
  const shPath = (c) => {
    c.beginPath();
    c.ellipse(w * 0.5, h * 1.06, w * 0.60, h * 0.36, 0, 0, Math.PI * 2);
  };
  const shGrad = p.createLinearGradient(0, h * 0.68, 0, h);
  shGrad.addColorStop(0, '#1b1b26');
  shGrad.addColorStop(0.45, '#12131b');
  shGrad.addColorStop(1, '#08090e');
  p.fillStyle = shGrad;
  shPath(p); p.fill();
  /* rim light along the shoulder line */
  p.strokeStyle = 'rgba(140,205,225,0.35)';
  p.lineWidth = 3;
  p.beginPath();
  p.ellipse(w * 0.5, h * 1.06, w * 0.60, h * 0.36, 0, Math.PI * 1.18, Math.PI * 1.82);
  p.stroke();

  d.fillStyle = '#8a8a8a';
  shPath(d); d.fill();

  /* ---------------- neck ---------------- */
  const neckPath = (c) => {
    c.beginPath();
    c.moveTo(w * 0.405, h * 0.52);
    c.bezierCurveTo(w * 0.40, h * 0.66, w * 0.395, h * 0.76, w * 0.37, h * 0.83);
    c.lineTo(w * 0.63, h * 0.83);
    c.bezierCurveTo(w * 0.605, h * 0.76, w * 0.60, h * 0.66, w * 0.595, h * 0.52);
    c.closePath();
  };
  const neckGrad = p.createLinearGradient(0, h * 0.5, 0, h * 0.85);
  neckGrad.addColorStop(0, '#4a3428');
  neckGrad.addColorStop(0.35, '#6b4b39');
  neckGrad.addColorStop(1, '#2a1d18');
  p.fillStyle = neckGrad;
  neckPath(p); p.fill();

  d.fillStyle = '#9a9a9a';
  neckPath(d); d.fill();

  /* ---------------- hair (behind the face) ---------------- */
  const hairPath = (c) => {
    c.beginPath();
    c.ellipse(w * 0.5, h * 0.335, w * 0.215, h * 0.20, 0, 0, Math.PI * 2);
    c.fill();
    /* side masses falling past the jaw */
    c.beginPath();
    c.ellipse(w * 0.325, h * 0.44, w * 0.075, h * 0.135, -0.12, 0, Math.PI * 2);
    c.ellipse(w * 0.675, h * 0.44, w * 0.075, h * 0.135, 0.12, 0, Math.PI * 2);
    c.fill();
  };
  const hairGrad = p.createLinearGradient(w * 0.3, h * 0.15, w * 0.72, h * 0.6);
  hairGrad.addColorStop(0, '#241c26');
  hairGrad.addColorStop(0.5, '#14111a');
  hairGrad.addColorStop(1, '#0a0910');
  p.fillStyle = hairGrad;
  hairPath(p);

  d.fillStyle = '#b4b4b4';
  hairPath(d);

  /* ---------------- face ---------------- */
  const facePath = (c) => {
    c.beginPath();
    c.ellipse(w * 0.5, h * 0.385, w * 0.163, h * 0.175, 0, 0, Math.PI * 2);
  };
  const faceGrad = p.createRadialGradient(
    w * 0.45, h * 0.33, w * 0.02,
    w * 0.5, h * 0.40, w * 0.24
  );
  faceGrad.addColorStop(0, '#e3bd9d');
  faceGrad.addColorStop(0.45, '#c29474');
  faceGrad.addColorStop(0.82, '#8a5f47');
  faceGrad.addColorStop(1, '#4a3128');
  p.fillStyle = faceGrad;
  facePath(p); p.fill();

  /* depth: face is the nearest thing in frame, falling off to the edges */
  const dFace = d.createRadialGradient(w * 0.5, h * 0.385, 0, w * 0.5, h * 0.385, w * 0.16);
  dFace.addColorStop(0, '#f2f2f2');
  dFace.addColorStop(0.75, '#d6d6d6');
  dFace.addColorStop(1, '#a8a8a8');
  d.fillStyle = dFace;
  facePath(d); d.fill();

  /* ---------------- features ---------------- */
  const eye = (cx, flip) => {
    /* socket shadow */
    const socket = p.createRadialGradient(cx, h * 0.365, 0, cx, h * 0.365, w * 0.055);
    socket.addColorStop(0, 'rgba(52,30,24,0.55)');
    socket.addColorStop(1, 'rgba(52,30,24,0)');
    p.fillStyle = socket;
    p.beginPath(); p.ellipse(cx, h * 0.365, w * 0.058, h * 0.028, 0, 0, Math.PI * 2); p.fill();

    /* white */
    p.fillStyle = '#d8d0c6';
    p.beginPath();
    p.ellipse(cx, h * 0.366, w * 0.0295, h * 0.0125, 0, 0, Math.PI * 2);
    p.fill();

    /* iris */
    p.fillStyle = '#2b1d16';
    p.beginPath();
    p.arc(cx + flip * w * 0.002, h * 0.3665, w * 0.0122, 0, Math.PI * 2);
    p.fill();

    /* catchlight — the single most important pixel for "alive" */
    p.fillStyle = 'rgba(255,246,232,0.95)';
    p.beginPath();
    p.arc(cx - w * 0.0045, h * 0.3635, w * 0.0034, 0, Math.PI * 2);
    p.fill();

    /* upper lash line */
    p.strokeStyle = 'rgba(28,18,14,0.9)';
    p.lineWidth = w * 0.004;
    p.beginPath();
    p.ellipse(cx, h * 0.366, w * 0.0305, h * 0.0128, 0, Math.PI * 1.02, Math.PI * 1.98);
    p.stroke();

    /* brow */
    p.strokeStyle = 'rgba(40,26,20,0.85)';
    p.lineWidth = w * 0.0075;
    p.lineCap = 'round';
    p.beginPath();
    p.moveTo(cx - w * 0.038, h * 0.336);
    p.quadraticCurveTo(cx, h * 0.323, cx + w * 0.036, h * 0.337);
    p.stroke();
  };
  eye(w * 0.438, 1);
  eye(w * 0.562, -1);

  /* nose: a soft shadow on one side plus the tip highlight */
  p.strokeStyle = 'rgba(70,42,32,0.5)';
  p.lineWidth = w * 0.006;
  p.lineCap = 'round';
  p.beginPath();
  p.moveTo(w * 0.487, h * 0.385);
  p.quadraticCurveTo(w * 0.474, h * 0.437, w * 0.492, h * 0.443);
  p.stroke();
  p.fillStyle = 'rgba(255,225,200,0.22)';
  p.beginPath();
  p.ellipse(w * 0.503, h * 0.428, w * 0.011, h * 0.011, 0, 0, Math.PI * 2);
  p.fill();

  /* lips */
  const lips = p.createLinearGradient(0, h * 0.472, 0, h * 0.495);
  lips.addColorStop(0, '#8d4d47');
  lips.addColorStop(0.55, '#a85f58');
  lips.addColorStop(1, '#6d3835');
  p.fillStyle = lips;
  p.beginPath();
  p.moveTo(w * 0.468, h * 0.4775);
  p.quadraticCurveTo(w * 0.5, h * 0.4705, w * 0.532, h * 0.4775);
  p.quadraticCurveTo(w * 0.5, h * 0.4955, w * 0.468, h * 0.4775);
  p.fill();
  p.strokeStyle = 'rgba(46,24,22,0.65)';
  p.lineWidth = w * 0.0028;
  p.beginPath();
  p.moveTo(w * 0.470, h * 0.4785);
  p.quadraticCurveTo(w * 0.5, h * 0.4862, w * 0.530, h * 0.4787);
  p.stroke();

  /* ---------------- rim light ---------------- */
  p.save();
  facePath(p); p.clip();
  const rimL = p.createLinearGradient(w * 0.33, 0, w * 0.41, 0);
  rimL.addColorStop(0, 'rgba(150,222,240,0.55)');
  rimL.addColorStop(1, 'rgba(150,222,240,0)');
  p.fillStyle = rimL;
  p.fillRect(w * 0.30, 0, w * 0.14, h);
  const rimR = p.createLinearGradient(w * 0.67, 0, w * 0.585, 0);
  rimR.addColorStop(0, 'rgba(255,150,100,0.45)');
  rimR.addColorStop(1, 'rgba(255,150,100,0)');
  p.fillStyle = rimR;
  p.fillRect(w * 0.56, 0, w * 0.14, h);
  p.restore();

  /* hair rim highlight */
  p.strokeStyle = 'rgba(150,215,235,0.28)';
  p.lineWidth = w * 0.006;
  p.beginPath();
  p.ellipse(w * 0.5, h * 0.335, w * 0.215, h * 0.20, 0, Math.PI * 1.05, Math.PI * 1.55);
  p.stroke();
  p.strokeStyle = 'rgba(255,175,120,0.22)';
  p.beginPath();
  p.ellipse(w * 0.5, h * 0.335, w * 0.215, h * 0.20, 0, Math.PI * 1.62, Math.PI * 1.98);
  p.stroke();

  /* ---------------- vignette ---------------- */
  const vig = p.createRadialGradient(w * 0.5, h * 0.42, w * 0.22, w * 0.5, h * 0.5, w * 0.82);
  vig.addColorStop(0, 'rgba(0,0,0,0)');
  vig.addColorStop(1, 'rgba(0,0,0,0.72)');
  p.fillStyle = vig;
  p.fillRect(0, 0, w, h);

  return { photo, depth };
}

/* ----------------------------------------------------------------- wiring */

const el = (id) => document.getElementById(id);

function rebuildSoon() {
  clearTimeout(rebuildSoon._t);
  rebuildSoon._t = setTimeout(build, 60);
}

function fileToImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = reject;
    img.src = url;
  });
}

function fileToVideo(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const vid = document.createElement('video');
    vid.muted = true;
    vid.loop = true;
    vid.playsInline = true;
    vid.preload = 'auto';
    vid.onloadeddata = () => resolve({ vid, url });
    vid.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Failed to load video')); };
    vid.src = url;
  });
}

function stopVideo() {
  if (S.video) {
    S.video.pause();
    S.video.removeAttribute('src');
    S.video.load();
    S.video = null;
  }
  if (S.videoUrl) {
    URL.revokeObjectURL(S.videoUrl);
    S.videoUrl = null;
  }
}

async function applyVideo(file) {
  stopVideo();
  S.rawPhoto = null;
  S.photo = null;
  setStatus('loading video...');
  document.body.classList.add('has-photo');

  const { vid, url } = await fileToVideo(file);
  S.video = vid;
  S.videoUrl = url;
  await vid.play().catch(() => {});
  setStatus('playing video');
  el('panel').classList.add('is-collapsed');
  el('collapse').textContent = '+';
  build();
}
function setStatus(msg) {
  const s = el('status');
  if (!msg) {
    s.hidden = true;
    s.textContent = '';
  } else {
    s.hidden = false;
    s.textContent = msg;
  }
}

let faceModelPromise = null;
function getFaceModel() {
  if (!faceModelPromise) {
    if (!window.blazeface) return Promise.reject(new Error('blazeface not loaded'));
    faceModelPromise = window.blazeface.load();
  }
  return faceModelPromise;
}

let segInstance = null;
let segResolver = null;
function segmentPerson(src) {
  return new Promise((resolve, reject) => {
    if (!window.SelfieSegmentation) return reject(new Error('SelfieSegmentation not loaded'));
    if (!segInstance) {
      segInstance = new window.SelfieSegmentation({
        locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/selfie_segmentation@0.1/${file}`,
      });
      segInstance.setOptions({ modelSelection: 1 });
      segInstance.onResults((res) => {
        if (segResolver) {
          const r = segResolver;
          segResolver = null;
          r(res.segmentationMask);
        }
      });
    }
    segResolver = resolve;
    segInstance.send({ image: src }).catch((err) => {
      segResolver = null;
      reject(err);
    });
  });
}

/**
 * Remove background using the segmentation mask, crop to the detected
 * face + hair, and fade out below the chin so the body is excluded.
 */
function extractFace(src, pred, segMask) {
  const iw = src.naturalWidth || src.width;
  const ih = src.naturalHeight || src.height;

  let fg = src;
  if (segMask) {
    const tmp = document.createElement('canvas');
    tmp.width = iw;
    tmp.height = ih;
    const tc = tmp.getContext('2d');
    tc.drawImage(src, 0, 0, iw, ih);
    tc.globalCompositeOperation = 'destination-in';
    tc.drawImage(segMask, 0, 0, iw, ih);
    fg = tmp;
  }

  if (!pred) {
    /* Fallback if BlazeFace misses: scan the segmented mask row-by-row to find
       the head & chin (stopping where shoulders widen, never cutting the face). */
    const sw = 64, sh = 64;
    const scan = document.createElement('canvas');
    scan.width = sw; scan.height = sh;
    const sc = scan.getContext('2d');
    sc.drawImage(fg, 0, 0, sw, sh);
    const sd = sc.getImageData(0, 0, sw, sh).data;

    let minX = sw, maxX = -1, minY = sh, maxY = -1;
    const rowMinX = new Int16Array(sh).fill(sw);
    const rowMaxX = new Int16Array(sh).fill(-1);
    const rowW = new Int16Array(sh);

    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        if (sd[(y * sw + x) * 4 + 3] > 32) {
          if (x < rowMinX[y]) rowMinX[y] = x;
          if (x > rowMaxX[y]) rowMaxX[y] = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
      if (rowMaxX[y] >= rowMinX[y]) {
        rowW[y] = rowMaxX[y] - rowMinX[y] + 1;
      }
    }

    if (maxY < minY) return fg;

    const personRows = maxY - minY + 1;
    /* Measure head width in the upper 20%..40% of the person, then find where
       the silhouette widens for the shoulders (>1.42x head width). */
    let headMaxW = 0;
    const hStart = minY + Math.floor(personRows * 0.15);
    const hEnd = minY + Math.floor(personRows * 0.38);
    for (let y = hStart; y <= hEnd; y++) {
      if (rowW[y] > headMaxW) headMaxW = rowW[y];
    }

    let cutY = minY + Math.round(personRows * 0.58);
    if (headMaxW > 0) {
      for (let y = hEnd + 1; y <= maxY; y++) {
        if (rowW[y] > headMaxW * 1.42) {
          cutY = y;
          break;
        }
      }
    }
    /* Ensure at least ~52% of person height is kept so mouth & chin are never cut */
    cutY = Math.max(cutY, minY + Math.round(personRows * 0.54));
    cutY = Math.min(sh - 1, cutY);

    for (let y = minY; y <= cutY; y++) {
      if (rowMaxX[y] >= rowMinX[y]) {
        if (rowMinX[y] < minX) minX = rowMinX[y];
        if (rowMaxX[y] > maxX) maxX = rowMaxX[y];
      }
    }

    const sx = maxX >= minX ? Math.max(0, Math.floor((minX / sw) * iw)) : 0;
    const sy = Math.max(0, Math.floor((minY / sh) * ih));
    const cw = maxX >= minX ? Math.max(1, Math.round(((maxX - minX + 1) / sw) * iw)) : iw;
    const ch = Math.max(1, Math.min(ih - sy, Math.round(((cutY - minY + 1) / sh) * ih)));

    const out = document.createElement('canvas');
    out.width = cw;
    out.height = ch;
    const oc = out.getContext('2d');
    oc.drawImage(fg, sx, sy, cw, ch, 0, 0, cw, ch);

    /* Soft fade at the bottom neck/shoulder boundary */
    const fadeStart = Math.round(ch * 0.84);
    oc.save();
    oc.globalCompositeOperation = 'destination-in';
    const g = oc.createLinearGradient(0, fadeStart, 0, ch);
    g.addColorStop(0, 'rgba(0,0,0,1)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    oc.fillStyle = g;
    oc.fillRect(0, 0, cw, ch);
    oc.restore();

    return out;
  }

  const [x1, y1] = pred.topLeft;
  const [x2, y2] = pred.bottomRight;
  const bw = Math.max(1, x2 - x1);
  const bh = Math.max(1, y2 - y1);

  const sx = Math.max(0, x1 - bw * 0.34);
  const sy = Math.max(0, y1 - bh * 0.43);
  const ex = Math.min(iw, x2 + bw * 0.34);
  const ey = Math.min(ih, y2 + bh * 0.06);
  const cw = Math.max(1, Math.round(ex - sx));
  const ch = Math.max(1, Math.round(ey - sy));

  const out = document.createElement('canvas');
  out.width = cw;
  out.height = ch;
  const c = out.getContext('2d');
  c.drawImage(fg, sx, sy, cw, ch, 0, 0, cw, ch);

  /* Soft fade right at the chin/jawline so neck & shirt are excluded */
  const fadeStart = Math.max(0, (y2 - sy) - bh * 0.04);
  if (ch > fadeStart) {
    c.save();
    c.globalCompositeOperation = 'destination-in';
    const g = c.createLinearGradient(0, fadeStart, 0, ch);
    g.addColorStop(0, 'rgba(0,0,0,1)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = g;
    c.fillRect(0, 0, cw, ch);
    c.restore();
  }

  return out;
}

/**
 * Run BlazeFace on a padded 512×512 canvas so close-up / passport faces
 * (which otherwise exceed BlazeFace's short-range anchors) are detected reliably.
 */
async function detectFacePadded(model, raw) {
  const iw = raw.naturalWidth || raw.width;
  const ih = raw.naturalHeight || raw.height;
  const size = 512;
  const s = Math.min(size / iw, size / ih) * 0.72;
  const dw = iw * s;
  const dh = ih * s;
  const ox = (size - dw) * 0.5;
  const oy = (size - dh) * 0.5;

  const det = document.createElement('canvas');
  det.width = size;
  det.height = size;
  const dc = det.getContext('2d');
  dc.fillStyle = '#808080';
  dc.fillRect(0, 0, size, size);
  dc.drawImage(raw, ox, oy, dw, dh);

  const preds = await model.estimateFaces(det, false);
  if (!preds || preds.length === 0) return null;

  const best = preds.reduce((a, b) => {
    const areaA = (a.bottomRight[0] - a.topLeft[0]) * (a.bottomRight[1] - a.topLeft[1]);
    const areaB = (b.bottomRight[0] - b.topLeft[0]) * (b.bottomRight[1] - b.topLeft[1]);
    return areaB > areaA ? b : a;
  });

  return {
    topLeft: [(best.topLeft[0] - ox) / s, (best.topLeft[1] - oy) / s],
    bottomRight: [(best.bottomRight[0] - ox) / s, (best.bottomRight[1] - oy) / s],
  };
}

async function applyPhoto(raw) {
  stopVideo();
  S.rawPhoto = raw;
  if (!S.faceOnly) {
    setStatus('');
    S.photo = raw;
    build();
    return;
  }

  setStatus('isolating face...');
  document.body.classList.add('has-photo');

  try {
    const [best, segMask] = await Promise.all([
      getFaceModel().then((m) => detectFacePadded(m, raw)).catch(() => null),
      segmentPerson(raw).catch(() => null),
    ]);
    if (S.rawPhoto !== raw || !S.faceOnly) return;

    if (best || segMask) {
      S.photo = extractFace(raw, best, segMask);
      setStatus(best ? 'face isolated' : 'head isolated');
      el('panel').classList.add('is-collapsed');
      el('collapse').textContent = '+';
      build();
    } else {
      S.photo = raw;
      setStatus('no face found — showing full photo');
      build();
    }
  } catch (err) {
    console.warn('Face isolation unavailable:', err);
    if (S.rawPhoto === raw) {
      S.photo = raw;
      setStatus('face model offline — showing full photo');
      build();
    }
  }
}

/* controls */
const colsIn = el('cols'), smoothIn = el('smooth'), zoomIn = el('zoom');

function syncLabels() {
  colsIn.value = S.cols;
  smoothIn.value = S.smooth;
  zoomIn.value = targetUserZoom;
  el('colsOut').value = S.cols;
  el('smoothOut').value = S.smooth;
  el('zoomOut').value = `${targetUserZoom.toFixed(2)}×`;
}

colsIn.addEventListener('input', () => { S.cols = +colsIn.value; syncLabels(); rebuildSoon(); });
smoothIn.addEventListener('input', () => { S.smooth = +smoothIn.value; syncLabels(); rebuildSoon(); });
zoomIn.addEventListener('input', () => { targetUserZoom = +zoomIn.value; syncLabels(); });

el('faceOnly').addEventListener('change', (e) => {
  S.faceOnly = e.target.checked;
  if (S.rawPhoto) applyPhoto(S.rawPhoto);
});

el('autoZoom').addEventListener('change', (e) => {
  S.autoZoom = e.target.checked;
});

el('color').addEventListener('change', (e) => {
  S.color = e.target.checked;
});

document.querySelectorAll('.seg__btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    S.mode = btn.dataset.mode;
    document.querySelectorAll('.seg__btn').forEach((b) => b.classList.toggle('is-active', b === btn));
  });
});

el('photoInput').addEventListener('change', async (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    if (f.type.startsWith('video/')) {
      await applyVideo(f);
    } else {
      const img = await fileToImage(f);
      await applyPhoto(img);
    }
  } catch (err) {
    console.error('Failed to load media:', err);
  }
});

el('reset').addEventListener('click', () => {
  S.cols = 140; S.smooth = 2; S.faceOnly = true; S.autoZoom = true; S.color = false;
  userZoom = 1; targetUserZoom = 1;
  el('faceOnly').checked = true;
  el('autoZoom').checked = true;
  el('color').checked = false;
  syncLabels();
  if (S.video) build();
  else if (S.rawPhoto) applyPhoto(S.rawPhoto);
});

el('clear').addEventListener('click', () => {
  stopVideo();
  S.rawPhoto = null;
  S.photo = null;
  S.built = false;
  userZoom = 1; targetUserZoom = 1;
  setStatus('');
  document.body.classList.remove('has-photo');
  clearStage();
});

el('sample').addEventListener('click', () => {
  const art = makeArtwork();
  applyPhoto(art.photo);
});

el('collapse').addEventListener('click', () => {
  const p = el('panel');
  p.classList.toggle('is-collapsed');
  el('collapse').textContent = p.classList.contains('is-collapsed') ? '+' : '–';
});

el('save').addEventListener('click', () => {
  /* bake the CRT dressing into the exported frame */
  const out = document.createElement('canvas');
  out.width = canvas.width; out.height = canvas.height;
  const o = out.getContext('2d');
  o.drawImage(canvas, 0, 0);

  const line = document.createElement('canvas');
  line.width = 1; line.height = Math.max(3, Math.round(3 * DPR));
  const lc = line.getContext('2d');
  lc.fillStyle = 'rgba(0,0,0,0.26)';
  lc.fillRect(0, line.height - Math.max(1, DPR), 1, Math.max(1, DPR));
  const pat = o.createPattern(line, 'repeat');
  o.globalAlpha = 0.55;
  o.fillStyle = pat;
  o.fillRect(0, 0, out.width, out.height);
  o.globalAlpha = 1;

  const vig = o.createRadialGradient(
    out.width * 0.5, out.height * 0.45, out.width * 0.24,
    out.width * 0.5, out.height * 0.45, Math.hypot(out.width, out.height) * 0.55
  );
  vig.addColorStop(0, 'rgba(0,0,0,0)');
  vig.addColorStop(1, 'rgba(0,0,0,0.55)');
  o.fillStyle = vig;
  o.fillRect(0, 0, out.width, out.height);

  const a = document.createElement('a');
  a.download = `living-portrait-${Date.now()}.png`;
  a.href = out.toDataURL('image/png');
  a.click();
});

/* pointer */
canvas.addEventListener('pointermove', (e) => {
  const r = canvas.getBoundingClientRect();
  mousePx = e.clientX - r.left;
  mousePy = e.clientY - r.top;
});

canvas.addEventListener('pointerleave', () => {
  mousePx = -1e5; mousePy = -1e5;
});

canvas.addEventListener('wheel', (e) => {
  if (!S.built) return;
  e.preventDefault();
  targetUserZoom = clamp(targetUserZoom * (1 - e.deltaY * 0.001), 0.30, 2.00);
  syncLabels();
}, { passive: false });

canvas.addEventListener('click', (e) => {
  if (!S.built || REDUCED) return;
  const r = canvas.getBoundingClientRect();
  const cx = e.clientX - r.left;
  const cy = e.clientY - r.top;
  const R = 240, R2 = R * R;
  for (let i = 0; i < n; i++) {
    const dx = px[i] - cx, dy = py[i] - cy;
    const d2 = dx * dx + dy * dy;
    if (d2 < R2) {
      const d = Math.sqrt(d2) || 1;
      const f = (1 - d / R) * 65;
      offX[i] += (dx / d) * f;
      offY[i] += (dy / d) * f;
    }
  }
});

/* drag & drop a photo anywhere */
let dragDepth = 0;
addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  document.body.classList.add('is-dragover');
});
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('dragleave', () => {
  if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('is-dragover'); }
});
function urlToImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Image blocked by CORS or failed to load'));
    img.src = url;
  });
}

function extractDropUrl(dt) {
  const uri = dt.getData('text/uri-list');
  if (uri) {
    const first = uri.split(/\r?\n/).find((l) => l && !l.startsWith('#'));
    if (first && /^https?:|^data:image\//i.test(first)) return first;
  }
  const html = dt.getData('text/html');
  if (html) {
    const m = html.match(/<img[^>]+src=["']([^"']+)["']/i);
    if (m && m[1]) return m[1];
  }
  return null;
}

addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('is-dragover');
  const f = [...(e.dataTransfer.files || [])].find((x) => x.type.startsWith('image/') || x.type.startsWith('video/'));
  if (f) {
    try {
      if (f.type.startsWith('video/')) {
        await applyVideo(f);
      } else {
        const img = await fileToImage(f);
        await applyPhoto(img);
      }
    } catch (err) {
      console.error('Failed to load dropped media:', err);
    }
    return;
  }
  const url = extractDropUrl(e.dataTransfer);
  if (url) {
    try {
      setStatus('loading web image...');
      document.body.classList.add('has-photo');
      const img = await urlToImage(url);
      await applyPhoto(img);
    } catch (err) {
      console.warn(err.message);
      setStatus('site blocks direct load — save & drop file');
    }
  }
});

addEventListener('paste', async (e) => {
  const items = [...(e.clipboardData?.items || [])];
  const imgItem = items.find((it) => it.type.startsWith('image/'));
  if (imgItem) {
    const f = imgItem.getAsFile();
    if (f) {
      try {
        const img = await fileToImage(f);
        await applyPhoto(img);
      } catch (err) {
        console.error('Failed to load pasted image:', err);
      }
    }
    return;
  }
  const text = e.clipboardData?.getData('text/plain')?.trim();
  if (text && /^https?:\/\/.+/i.test(text)) {
    try {
      setStatus('loading web image...');
      document.body.classList.add('has-photo');
      const img = await urlToImage(text);
      await applyPhoto(img);
    } catch (err) {
      console.warn(err.message);
      setStatus('site blocks direct load — save & drop file');
    }
  }
});

addEventListener('resize', rebuildSoon);

/* ---------------------------------------------------------------- startup */

function clearStage() {
  setSize();
  ctx.fillStyle = BG;
  ctx.fillRect(0, 0, W, H);
  el('save').disabled = true;
  el('clear').disabled = true;
}

syncLabels();
clearStage();
if (document.fonts && document.fonts.ready) {
  document.fonts.ready.then(() => { if (S.photo) build(); });
}
requestAnimationFrame(render);
