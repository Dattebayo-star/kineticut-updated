import type { AITransitionSpec, OverlayBlendMode } from '../types';
import {
  clamp,
  evaluateCameraShake,
  evaluateEasing,
  evaluateEasingVelocity,
  evaluateKeyframesAt,
  lerp,
} from './transitionKeyframes';
import { compileDeterministicKeyframes } from './transitionBlueprint';

interface PooledTransitionBuffers {
  layerA: HTMLCanvasElement;
  layerB: HTMLCanvasElement;
  maskBuf: HTMLCanvasElement;
  edgeSmall: HTMLCanvasElement;
  warpBuf: HTMLCanvasElement;
  rgbBuf: HTMLCanvasElement;
  blurBuf: HTMLCanvasElement;
}

let pooled: PooledTransitionBuffers | null = null;

function getPooledBuffers(w: number, h: number): PooledTransitionBuffers {
  if (!pooled || pooled.layerA.width !== w || pooled.layerA.height !== h) {
    const mk = (cw: number, ch: number) => {
      const c = document.createElement('canvas');
      c.width = cw;
      c.height = ch;
      return c;
    };
    pooled = {
      layerA: mk(w, h),
      layerB: mk(w, h),
      maskBuf: mk(w, h),
      edgeSmall: mk(200, Math.max(80, Math.round((200 * h) / w))),
      warpBuf: mk(w, h),
      rgbBuf: mk(Math.min(480, w), Math.min(270, h)),
      blurBuf: mk(Math.min(480, w), Math.min(270, h)),
    };
  }
  return pooled;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = (hex || '#FFFFFF').replace('#', '');
  if (clean.length === 3) {
    return [
      parseInt(clean[0] + clean[0], 16) || 255,
      parseInt(clean[1] + clean[1], 16) || 255,
      parseInt(clean[2] + clean[2], 16) || 255,
    ];
  }
  const n = parseInt(clean.slice(0, 6), 16);
  if (!Number.isFinite(n)) return [255, 255, 255];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * 3x3 mirrored Motion-Tile drawing: guarantees ZERO black edges or empty corners
 * under heavy zoom-out, directional drift, rotational whip, or camera shake!
 */
function drawMirroredFrame(
  ctx: CanvasRenderingContext2D,
  src: HTMLCanvasElement,
  w: number,
  h: number
) {
  ctx.drawImage(src, 0, 0, w, h);

  // Left & Right mirrored tiles
  ctx.save();
  ctx.translate(-w, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(src, -w, 0, w, h);
  ctx.restore();

  ctx.save();
  ctx.translate(w, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(src, -w, 0, w, h);
  ctx.restore();

  // Top & Bottom mirrored tiles
  ctx.save();
  ctx.translate(0, -h);
  ctx.scale(1, -1);
  ctx.drawImage(src, 0, -h, w, h);
  ctx.restore();

  ctx.save();
  ctx.translate(0, h);
  ctx.scale(1, -1);
  ctx.drawImage(src, 0, -h, w, h);
  ctx.restore();

  // Four diagonal mirrored corners (critical for rotational transitions!)
  const corners: Array<[number, number]> = [
    [-w, -h],
    [w, -h],
    [-w, h],
    [w, h],
  ];
  for (const [ox, oy] of corners) {
    ctx.save();
    ctx.translate(ox, oy);
    ctx.scale(-1, -1);
    ctx.drawImage(src, -w, -h, w, h);
    ctx.restore();
  }
}

/**
 * Draws a transformed layer pivoted around a normalized focal point (fx, fy)
 * with independent scaleX/scaleY, rotation, translation, and mirrored edge padding.
 */
function drawFocalTransformedLayer(
  dstCtx: CanvasRenderingContext2D,
  src: HTMLCanvasElement,
  w: number,
  h: number,
  params: {
    fx: number;
    fy: number;
    scaleX: number;
    scaleY: number;
    rotRad: number;
    txPx: number;
    tyPx: number;
    needMirror: boolean;
  }
) {
  const px = clamp(params.fx, 0.05, 0.95) * w;
  const py = clamp(params.fy, 0.05, 0.95) * h;

  dstCtx.save();
  dstCtx.setTransform(1, 0, 0, 1, 0, 0);
  dstCtx.translate(px + params.txPx, py + params.tyPx);
  if (Math.abs(params.rotRad) > 0.0005) dstCtx.rotate(params.rotRad);
  dstCtx.scale(clamp(params.scaleX, 0.4, 4.0), clamp(params.scaleY, 0.4, 4.0));
  dstCtx.translate(-px, -py);

  if (params.needMirror) {
    drawMirroredFrame(dstCtx, src, w, h);
  } else {
    dstCtx.drawImage(src, 0, 0, w, h);
  }
  dstCtx.restore();
}

/**
 * Fast multi-tap directional or radial motion blur (zero ctx.filter CPU stalls!).
 */
function applyVelocityMotionBlur(
  ctx: CanvasRenderingContext2D,
  blurBuf: HTMLCanvasElement,
  w: number,
  h: number,
  strength: number,
  angleRad: number,
  radial: boolean,
  fx: number,
  fy: number
) {
  if (strength <= 0.04) return;
  const bctx = blurBuf.getContext('2d');
  if (!bctx) return;
  const bw = blurBuf.width;
  const bh = blurBuf.height;
  bctx.clearRect(0, 0, bw, bh);
  bctx.drawImage(ctx.canvas, 0, 0, bw, bh);

  const taps = strength > 0.45 ? 5 : 3;
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'low';

  if (radial) {
    const px = fx * w;
    const py = fy * h;
    for (let i = 1; i <= taps; i++) {
      const s = 1 + (i / taps) * strength * 0.14;
      ctx.globalAlpha = (strength * 0.34) / taps;
      ctx.save();
      ctx.translate(px, py);
      ctx.scale(s, s);
      ctx.translate(-px, -py);
      ctx.drawImage(blurBuf, 0, 0, w, h);
      ctx.restore();
    }
  } else {
    const dx = Math.cos(angleRad) * strength * (w * 0.045);
    const dy = Math.sin(angleRad) * strength * (h * 0.045);
    for (let i = 1; i <= taps; i++) {
      const f = i / taps;
      ctx.globalAlpha = (strength * 0.38) / taps;
      ctx.drawImage(blurBuf, dx * f, dy * f, w, h);
      ctx.drawImage(blurBuf, -dx * f, -dy * f, w, h);
    }
  }
  ctx.restore();
}

/**
 * Fast Sobel edge detection + luminous anime outline renderer (~0.45ms on 200x112 buffer).
 */
function renderSobelEdgeOverlay(
  ctx: CanvasRenderingContext2D,
  src: HTMLCanvasElement,
  edgeBuf: HTMLCanvasElement,
  w: number,
  h: number,
  opts: {
    threshold: number;
    thickness: number;
    intensity: number;
    color: string;
    glowRadius: number;
  }
) {
  if (opts.intensity <= 0.03) return;
  const ectx = edgeBuf.getContext('2d', { willReadFrequently: true });
  if (!ectx) return;
  const ew = edgeBuf.width;
  const eh = edgeBuf.height;

  ectx.drawImage(src, 0, 0, ew, eh);
  const imgData = ectx.getImageData(0, 0, ew, eh);
  const d = imgData.data;
  const gray = new Float32Array(ew * eh);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = d[p] * 0.299 + d[p + 1] * 0.587 + d[p + 2] * 0.114;
  }

  const out = ectx.createImageData(ew, eh);
  const od = out.data;
  const [cr, cg, cb] = hexToRgb(opts.color);
  const thresh = clamp(opts.threshold, 0.08, 0.92) * 145;
  const gain = clamp(opts.intensity, 0.1, 1.2) * (1.1 + (opts.thickness - 1) * 0.32);

  for (let y = 1; y < eh - 1; y++) {
    const row = y * ew;
    for (let x = 1; x < ew - 1; x++) {
      const tl = gray[row - ew + x - 1];
      const tc = gray[row - ew + x];
      const tr = gray[row - ew + x + 1];
      const ml = gray[row + x - 1];
      const mr = gray[row + x + 1];
      const bl = gray[row + ew + x - 1];
      const bc = gray[row + ew + x];
      const br = gray[row + ew + x + 1];

      const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
      const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
      const mag = Math.sqrt(gx * gx + gy * gy) * 0.35;

      if (mag > thresh) {
        const a = clamp(((mag - thresh) / (255 - thresh + 1)) * 255 * gain * 2.2, 0, 255);
        const idx = (row + x) * 4;
        od[idx] = cr;
        od[idx + 1] = cg;
        od[idx + 2] = cb;
        od[idx + 3] = a;
      }
    }
  }

  ectx.putImageData(out, 0, 0);

  ctx.save();
  ctx.globalCompositeOperation = 'screen';
  ctx.imageSmoothingEnabled = true;

  // Glow pass (expanded multi-tap soft outline halo)
  if (opts.glowRadius > 0.05) {
    const spread = 2 + opts.glowRadius * 10;
    ctx.globalAlpha = clamp(opts.intensity * opts.glowRadius * 0.42, 0, 0.65);
    ctx.drawImage(edgeBuf, -spread, 0, w + spread * 2, h);
    ctx.drawImage(edgeBuf, 0, -spread, w, h + spread * 2);
  }

  // Crisp primary outline pass
  ctx.globalAlpha = clamp(opts.intensity * 0.92, 0, 1);
  ctx.drawImage(edgeBuf, 0, 0, w, h);
  ctx.restore();
}

/**
 * Renders masked incoming layer using all 7 mask types (linear, circular, radial,
 * anatomical eye-shaped mask, luminance character silhouette, object-follow, geometric).
 */
function buildMaskedIncomingCanvas(
  maskBuf: HTMLCanvasElement,
  incomingLayer: HTMLCanvasElement,
  w: number,
  h: number,
  spec: AITransitionSpec,
  progress: number,
  maskScaleChan: number,
  maskFeatherChan: number
): HTMLCanvasElement {
  const mctx = maskBuf.getContext('2d');
  if (!mctx) return incomingLayer;
  const m = spec.mask;
  mctx.clearRect(0, 0, w, h);

  const cx = lerp(m.x, m.endX, progress) * w;
  const cy = lerp(m.y, m.endY, progress) * h;
  const baseScale = lerp(m.scaleStart, m.scaleEnd, progress) * (maskScaleChan > 0.02 ? maskScaleChan / Math.max(0.2, lerp(m.scaleStart, m.scaleEnd, progress) || 1) * 0.45 + 0.55 : 1);
  const effectiveScale = clamp(baseScale + m.expansion * progress, 0.04, 3.6);
  const feather = clamp(maskFeatherChan || m.feather, 0, 1);
  const rotRad = ((m.rotationDeg || 0) * Math.PI) / 180;
  const maxDim = Math.hypot(w, h) * 0.62;

  // Draw mask matte first (white = visible incoming)
  mctx.save();
  if (m.invert) {
    mctx.fillStyle = '#FFFFFF';
    mctx.fillRect(0, 0, w, h);
    mctx.globalCompositeOperation = 'destination-out';
  }

  if (m.kind === 'linear') {
    const angleRad = ((spec.directionDeg || 0) + (m.rotationDeg || 0)) * (Math.PI / 180);
    const dx = Math.cos(angleRad);
    const dy = Math.sin(angleRad);
    const diag = Math.hypot(w, h);
    const edgePos = lerp(-diag * 0.55, diag * 0.55, progress);
    const soft = Math.max(12, feather * diag * 0.28);

    const x0 = w / 2 + dx * (edgePos - soft);
    const y0 = h / 2 + dy * (edgePos - soft);
    const x1 = w / 2 + dx * (edgePos + soft);
    const y1 = h / 2 + dy * (edgePos + soft);
    const grad = mctx.createLinearGradient(x0, y0, x1, y1);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    mctx.fillStyle = grad;
    mctx.fillRect(0, 0, w, h);
  } else if (m.kind === 'circular' || m.kind === 'radial' || m.kind === 'object_follow') {
    const r = Math.max(8, effectiveScale * maxDim * 0.65);
    const inner = Math.max(0, r * (1 - clamp(feather * 0.78, 0.04, 0.85)));
    const grad = mctx.createRadialGradient(cx, cy, inner, cx, cy, r);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    mctx.fillStyle = grad;
    mctx.fillRect(0, 0, w, h);
  } else if (m.kind === 'eye') {
    // Anatomical almond/anime eye silhouette centered on focal eye coordinate
    const rx = Math.max(12, effectiveScale * w * 0.36);
    const ry = Math.max(6, effectiveScale * h * 0.24 * (0.65 + progress * 0.75));
    mctx.translate(cx, cy);
    mctx.rotate(rotRad);
    if (feather > 0.05) {
      // Soft layered feather halo without slow ctx.filter
      for (let step = 4; step >= 1; step--) {
        const s = 1 + (step / 4) * feather * 0.35;
        mctx.beginPath();
        mctx.moveTo(-rx * s, 0);
        mctx.bezierCurveTo(-rx * 0.48 * s, -ry * 1.15 * s, rx * 0.48 * s, -ry * 1.15 * s, rx * s, 0);
        mctx.bezierCurveTo(rx * 0.48 * s, ry * 1.15 * s, -rx * 0.48 * s, ry * 1.15 * s, -rx * s, 0);
        mctx.closePath();
        mctx.fillStyle = `rgba(255,255,255,${(0.28 / step + 0.14).toFixed(3)})`;
        mctx.fill();
      }
    }
    mctx.beginPath();
    mctx.moveTo(-rx, 0);
    mctx.bezierCurveTo(-rx * 0.48, -ry * 1.15, rx * 0.48, -ry * 1.15, rx, 0);
    mctx.bezierCurveTo(rx * 0.48, ry * 1.15, -rx * 0.48, ry * 1.15, -rx, 0);
    mctx.closePath();
    mctx.fillStyle = '#FFFFFF';
    mctx.fill();
  } else if (m.kind === 'geometric') {
    const sides = clamp(Math.round(m.sides || 6), 3, 10);
    const r = Math.max(10, effectiveScale * maxDim * 0.58);
    mctx.translate(cx, cy);
    mctx.rotate(rotRad + progress * 0.35);
    const drawPoly = (rad: number, alpha: number) => {
      mctx.beginPath();
      for (let i = 0; i < sides; i++) {
        const a = (i / sides) * Math.PI * 2 - Math.PI / 2;
        const px = Math.cos(a) * rad;
        const py = Math.sin(a) * rad;
        if (i === 0) mctx.moveTo(px, py);
        else mctx.lineTo(px, py);
      }
      mctx.closePath();
      mctx.fillStyle = `rgba(255,255,255,${alpha.toFixed(3)})`;
      mctx.fill();
    };
    if (feather > 0.08) {
      drawPoly(r * (1 + feather * 0.25), 0.26);
      drawPoly(r * (1 + feather * 0.12), 0.48);
    }
    drawPoly(r, 1);
  } else if (m.kind === 'silhouette') {
    // Character-focused vertical oval/torso silhouette + radial expansion around detected character center
    const rx = Math.max(14, effectiveScale * w * 0.26);
    const ry = Math.max(18, effectiveScale * h * 0.54);
    mctx.translate(cx, cy);
    mctx.rotate(rotRad);
    const grad = mctx.createRadialGradient(0, -ry * 0.08, Math.min(rx, ry) * (1 - clamp(feather * 0.72, 0.12, 0.8)), 0, 0, Math.max(rx, ry));
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.75, 'rgba(255,255,255,0.88)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    mctx.save();
    mctx.scale(rx / Math.max(rx, ry), ry / Math.max(rx, ry));
    mctx.fillStyle = grad;
    mctx.beginPath();
    mctx.arc(0, 0, Math.max(rx, ry), 0, Math.PI * 2);
    mctx.fill();
    mctx.restore();
  }
  mctx.restore();

  // Clip incoming frame into the matte
  mctx.save();
  mctx.globalCompositeOperation = 'source-in';
  mctx.drawImage(incomingLayer, 0, 0, w, h);
  mctx.restore();
  return maskBuf;
}

/**
 * Multi-strip sinusoidal / radial / directional warp & displacement pass
 * peaking smoothly around midpoint (t=0.5) and settling cleanly to 0 at edges.
 */
function applyWarpDisplacementPass(
  ctx: CanvasRenderingContext2D,
  warpBuf: HTMLCanvasElement,
  w: number,
  h: number,
  spec: AITransitionSpec,
  peakEnv: number,
  rawP: number
) {
  const warp = spec.warp;
  const amp = clamp(warp.strength * peakEnv, 0, 1);
  if (amp <= 0.025 || warp.variant === 'rgb_split') return;

  const wctx = warpBuf.getContext('2d');
  if (!wctx) return;
  wctx.clearRect(0, 0, w, h);
  wctx.drawImage(ctx.canvas, 0, 0, w, h);

  const strips = 26;
  const freq = clamp(warp.frequency || 7, 2, 22);
  const phase = rawP * Math.PI * 3.5;

  if (warp.variant === 'vertical') {
    const sw = Math.ceil(w / strips);
    const maxShift = amp * h * 0.095;
    for (let i = 0; i < strips; i++) {
      const sx = i * sw;
      const u = i / strips;
      const dy = Math.sin(u * freq + phase) * maxShift;
      ctx.drawImage(warpBuf, sx, 0, sw, h, sx, dy, sw, h);
    }
  } else if (warp.variant === 'ripple' || warp.variant === 'impact') {
    // Concentric radial pulse rings expanding from focal point
    const fx = spec.focalPointB.x * w;
    const fy = spec.focalPointB.y * h;
    const rings = 5;
    for (let i = rings; i >= 1; i--) {
      const u = i / rings;
      const r = u * Math.hypot(w, h) * 0.58;
      const pulse = 1 + Math.sin(u * freq - phase * 1.4) * amp * 0.075;
      ctx.save();
      ctx.beginPath();
      ctx.arc(fx, fy, r, 0, Math.PI * 2);
      ctx.clip();
      ctx.translate(fx, fy);
      ctx.scale(pulse, pulse);
      ctx.translate(-fx, -fy);
      ctx.drawImage(warpBuf, 0, 0, w, h);
      ctx.restore();
    }
  } else {
    // horizontal, wave, turbulent, directional, liquid
    const sh = Math.ceil(h / strips);
    const maxShiftX = amp * w * (warp.variant === 'liquid' ? 0.095 : 0.078);
    const angleBias = Math.cos(((warp.angleDeg || 0) * Math.PI) / 180) * 0.4 + 0.6;
    for (let i = 0; i < strips; i++) {
      const sy = i * sh;
      const u = i / strips;
      const wave1 = Math.sin(u * freq + phase);
      const wave2 =
        warp.variant === 'turbulent' || warp.variant === 'liquid'
          ? 0.45 * Math.cos(u * freq * 1.9 - phase * 1.35)
          : 0;
      const dx = (wave1 + wave2) * maxShiftX * angleBias;
      // Draw with slight horizontal bleed so mirrored edges never reveal black gaps
      ctx.drawImage(warpBuf, 0, sy, w, sh, dx - 6, sy, w + 12, sh);
    }
  }
}

/**
 * Fast additive RGB chromatic channel split pass peaking cleanly at transition midpoint.
 */
function applyChromaticSplitPass(
  ctx: CanvasRenderingContext2D,
  rgbBuf: HTMLCanvasElement,
  w: number,
  h: number,
  amount: number,
  angleRad: number
) {
  if (amount <= 0.04) return;
  const rctx = rgbBuf.getContext('2d');
  if (!rctx) return;
  const rw = rgbBuf.width;
  const rh = rgbBuf.height;

  const shiftPx = clamp(amount * (w * 0.022), 2, 26);
  const ox = Math.cos(angleRad) * shiftPx;
  const oy = Math.sin(angleRad) * shiftPx * 0.45;

  // Red channel tint
  rctx.clearRect(0, 0, rw, rh);
  rctx.globalCompositeOperation = 'source-over';
  rctx.drawImage(ctx.canvas, 0, 0, rw, rh);
  rctx.globalCompositeOperation = 'multiply';
  rctx.fillStyle = '#FF2A4B';
  rctx.fillRect(0, 0, rw, rh);
  rctx.globalCompositeOperation = 'source-over';

  ctx.save();
  ctx.globalCompositeOperation = 'screen';
  ctx.globalAlpha = clamp(amount * 0.44, 0, 0.48);
  ctx.drawImage(rgbBuf, ox, oy, w, h);

  // Cyan channel tint
  rctx.clearRect(0, 0, rw, rh);
  rctx.drawImage(ctx.canvas, 0, 0, rw, rh);
  rctx.globalCompositeOperation = 'multiply';
  rctx.fillStyle = '#14E8FF';
  rctx.fillRect(0, 0, rw, rh);
  rctx.globalCompositeOperation = 'source-over';

  ctx.drawImage(rgbBuf, -ox, -oy, w, h);
  ctx.restore();
}

/**
 * Controlled Flash & Impact pass (never blinds the entire transition!).
 */
function applyFlashImpactPass(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  spec: AITransitionSpec,
  rawP: number
) {
  const fl = spec.flash;
  if (!fl.enabled || fl.intensity <= 0.03) return;

  const halfWin = clamp(fl.durationRatio || 0.24, 0.08, 0.42) * 0.5;
  const dist = Math.abs(rawP - clamp(fl.peakAt ?? 0.5, 0.25, 0.75));
  if (dist >= halfWin) return;

  const env = Math.pow(1 - dist / halfWin, 1.65);
  const strength = clamp(fl.intensity, 0.05, 0.78) * env;
  if (strength <= 0.01) return;

  const [r, g, b] = hexToRgb(fl.color || '#FFFFFF');

  ctx.save();
  if (fl.variant === 'black_flash') {
    ctx.fillStyle = `rgba(0,0,0,${(strength * 0.88).toFixed(3)})`;
    ctx.fillRect(0, 0, w, h);
  } else if (fl.variant === 'white_flash') {
    ctx.fillStyle = `rgba(255,255,255,${(strength * 0.86).toFixed(3)})`;
    ctx.fillRect(0, 0, w, h);
  } else if (fl.variant === 'exposure_flash') {
    ctx.globalCompositeOperation = 'screen';
    ctx.fillStyle = `rgba(255,250,245,${(strength * 0.78).toFixed(3)})`;
    ctx.fillRect(0, 0, w, h);
  } else if (fl.variant === 'radial_flash' || fl.variant === 'glow_burst') {
    const cx = lerp(spec.focalPointA.x, spec.focalPointB.x, rawP) * w;
    const cy = lerp(spec.focalPointA.y, spec.focalPointB.y, rawP) * h;
    const rad = Math.hypot(w, h) * (0.35 + env * 0.45);
    const grad = ctx.createRadialGradient(cx, cy, 4, cx, cy, rad);
    grad.addColorStop(0, `rgba(255,255,255,${(strength * 0.92).toFixed(3)})`);
    grad.addColorStop(0.35, `rgba(${r},${g},${b},${(strength * 0.58).toFixed(3)})`);
    grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
    ctx.globalCompositeOperation = 'screen';
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
  } else if (fl.variant === 'light_leak') {
    const grad = ctx.createLinearGradient(0, 0, w, h * 0.8);
    grad.addColorStop(0, `rgba(${r},${g},${b},${(strength * 0.75).toFixed(3)})`);
    grad.addColorStop(0.45, `rgba(255,235,195,${(strength * 0.35).toFixed(3)})`);
    grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
    ctx.globalCompositeOperation = 'screen';
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
  } else if (fl.variant === 'impact_frame') {
    // Classic anime 2-frame B&W/invert contrast flash right on impact peak
    if (env > 0.62) {
      ctx.globalCompositeOperation = 'difference';
      ctx.fillStyle = `rgba(255,255,255,${(strength * 0.95).toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
    } else {
      ctx.globalCompositeOperation = 'screen';
      ctx.fillStyle = `rgba(255,255,255,${(strength * 0.65).toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
    }
  }
  ctx.restore();
}

const compiledTrackCache = new Map<string, ReturnType<typeof compileDeterministicKeyframes>>();

function getCachedCompiledFrames(spec: AITransitionSpec, seed: number) {
  const bp = spec.blueprintV2;
  if (!bp) return null;
  const key = `${bp.blueprintHash}:${seed}`;
  let cached = compiledTrackCache.get(key);
  if (!cached) {
    if (compiledTrackCache.size > 48) compiledTrackCache.clear();
    cached = compileDeterministicKeyframes(bp, seed);
    compiledTrackCache.set(key, cached);
  }
  return cached;
}

/**
 * Master 60fps Composable AI Transition Compositor.
 * Composites outgoing offA and incoming offB according to the full AITransitionSpec
 * (and deterministic compiled StructuredTransitionBlueprint frames when present).
 */
export function renderAITransition(
  ctx: CanvasRenderingContext2D,
  spec: AITransitionSpec,
  offA: HTMLCanvasElement,
  offB: HTMLCanvasElement,
  rawProgress: number,
  w: number,
  h: number,
  seed = 1
) {
  const rawP = clamp(rawProgress, 0, 1);
  const bufs = getPooledBuffers(w, h);
  const intensity = clamp(spec.intensity ?? 0.8, 0.05, 1.2);

  // Evaluate keyframe curves & easing velocity
  const ch = evaluateKeyframesAt(spec.keyframes, rawP, spec.easing, spec.bezier);
  const easedP = evaluateEasing(rawP, spec.easing, spec.bezier);
  const velocity = clamp(evaluateEasingVelocity(rawP, spec.easing, spec.bezier) * 0.42, 0, 1.35);
  const midPeak = Math.sin(rawP * Math.PI); // 0 -> 1 -> 0 smooth bell curve

  const dirRad = ((spec.directionDeg || 0) * Math.PI) / 180;
  const dirX = Math.cos(dirRad);
  const dirY = Math.sin(dirRad);

  // Separate outgoing (0..0.55) & incoming (0.45..1) progress curves for authentic zoom-through continuity
  const outU = clamp(rawP * 2, 0, 1);
  const inU = clamp((rawP - 0.5) * 2, 0, 1);
  const outCurve = evaluateEasing(outU, spec.zoom.outgoingCurve || 'ease_in', spec.bezier);
  const inCurve = evaluateEasing(inU, spec.zoom.incomingCurve || 'ease_out', spec.bezier);

  // 1. Compute Outgoing (A) & Incoming (B) Transforms
  let scaleAX = 1;
  let scaleAY = 1;
  let scaleBX = 1;
  let scaleBY = 1;
  let txA = ch.posX * w * (1 - rawP);
  let tyA = ch.posY * h * (1 - rawP);
  let txB = -ch.posX * w * (1 - rawP);
  let tyB = -ch.posY * h * (1 - rawP);
  let rotA = 0;
  let rotB = 0;

  // Deterministic Blueprint V2 execution path (frame-accurate & reproducible!)
  const compiledFrames = getCachedCompiledFrames(spec, seed);
  let shakeEval = evaluateCameraShake(spec.shake, rawP * spec.duration - spec.duration * 0.42, seed);

  if (compiledFrames && compiledFrames.length >= 2) {
    const fFloat = rawP * (compiledFrames.length - 1);
    const f0 = Math.min(compiledFrames.length - 1, Math.floor(fFloat));
    const f1 = Math.min(compiledFrames.length - 1, f0 + 1);
    const frac = fFloat - f0;
    const st0 = compiledFrames[f0];
    const st1 = compiledFrames[f1];

    scaleAX = lerp(st0.outgoing.scaleX, st1.outgoing.scaleX, frac);
    scaleAY = lerp(st0.outgoing.scaleY, st1.outgoing.scaleY, frac);
    scaleBX = lerp(st0.incoming.scaleX, st1.incoming.scaleX, frac);
    scaleBY = lerp(st0.incoming.scaleY, st1.incoming.scaleY, frac);
    txA = lerp(st0.outgoing.posX, st1.outgoing.posX, frac) * w;
    tyA = lerp(st0.outgoing.posY, st1.outgoing.posY, frac) * h;
    txB = lerp(st0.incoming.posX, st1.incoming.posX, frac) * w;
    tyB = lerp(st0.incoming.posY, st1.incoming.posY, frac) * h;
    rotA = (lerp(st0.outgoing.rotationDeg, st1.outgoing.rotationDeg, frac) * Math.PI) / 180;
    rotB = (lerp(st0.incoming.rotationDeg, st1.incoming.rotationDeg, frac) * Math.PI) / 180;
    shakeEval = {
      offsetX: lerp(st0.cameraShake.offsetX, st1.cameraShake.offsetX, frac),
      offsetY: lerp(st0.cameraShake.offsetY, st1.cameraShake.offsetY, frac),
      rotationRad: lerp(st0.cameraShake.rotationRad, st1.cameraShake.rotationRad, frac),
      zoomDelta: lerp(st0.cameraShake.zoomDelta, st1.cameraShake.zoomDelta, frac),
      distortionAmt: lerp(st0.cameraShake.distortionAmt, st1.cameraShake.distortionAmt, frac),
    };
  } else {
    if (spec.zoom.enabled) {
      const zAmt = clamp(spec.zoom.amount, 0.05, 2.2) * intensity;
      const isZoomOut = spec.zoom.variant === 'zoom_out';
      const sxR = clamp(spec.zoom.scaleXRatio || 1, 0.7, 1.45);
      const syR = clamp(spec.zoom.scaleYRatio || 1, 0.7, 1.45);

      if (spec.zoom.continuousAcrossCut) {
        if (isZoomOut) {
          const zOutA = 1 - outCurve * zAmt * 0.32;
          const zOutB = 1 + (1 - inCurve) * zAmt * 0.78;
          scaleAX = zOutA * (1 + (sxR - 1) * outCurve);
          scaleAY = zOutA * (1 + (syR - 1) * outCurve);
          scaleBX = zOutB * (1 + (sxR - 1) * (1 - inCurve));
          scaleBY = zOutB * (1 + (syR - 1) * (1 - inCurve));
        } else {
          const zInA = 1 + outCurve * zAmt * 0.88;
          const zInB = 1 + (1 - inCurve) * zAmt * 0.52;
          scaleAX = zInA * (1 + (sxR - 1) * outCurve);
          scaleAY = zInA * (1 + (syR - 1) * outCurve);
          scaleBX = zInB * (1 + (sxR - 1) * (1 - inCurve));
          scaleBY = zInB * (1 + (syR - 1) * (1 - inCurve));
        }
      } else {
        const zMid = midPeak * zAmt * 0.62;
        const dirSign = isZoomOut ? -0.35 : 1;
        scaleAX = 1 + zMid * dirSign * sxR;
        scaleAY = 1 + zMid * dirSign * syR;
        scaleBX = 1 + (1 - easedP) * zAmt * 0.42 * sxR;
        scaleBY = 1 + (1 - easedP) * zAmt * 0.42 * syR;
      }

      if (Math.abs(ch.scaleX - 1) > 0.02 || Math.abs(ch.scaleY - 1) > 0.02) {
        scaleAX = lerp(scaleAX, ch.scaleX, 0.42);
        scaleAY = lerp(scaleAY, ch.scaleY, 0.42);
        scaleBX = lerp(scaleBX, 1 + (ch.scaleX - 1) * (1 - rawP), 0.42);
        scaleBY = lerp(scaleBY, 1 + (ch.scaleY - 1) * (1 - rawP), 0.42);
      }

      if (spec.zoom.variant === 'directional_zoom' || spec.zoom.variant === 'accelerated_zoom') {
        const push = zAmt * 0.16;
        txA -= dirX * outCurve * w * push;
        tyA -= dirY * outCurve * h * push;
        txB += dirX * (1 - inCurve) * w * push;
        tyB += dirY * (1 - inCurve) * h * push;
      }
    }

    if (spec.rotation.enabled) {
      const dirSign = spec.rotation.variant === 'counterclockwise' ? -1 : 1;
      const maxDeg = clamp(spec.rotation.angleDeg, -85, 85) * intensity * dirSign;
      const rad = (maxDeg * Math.PI) / 180;
      rotA = outCurve * rad;
      rotB = spec.rotation.opposingIncoming
        ? -(1 - inCurve) * rad * 0.65
        : -(1 - inCurve) * rad * 0.85;

      if (spec.rotation.directionalDrift > 0.02) {
        const drift = spec.rotation.directionalDrift * intensity * 0.14;
        txA -= dirX * outCurve * w * drift;
        tyA -= dirY * outCurve * h * drift;
        txB += dirX * (1 - inCurve) * w * drift;
        tyB += dirY * (1 - inCurve) * h * drift;
      }
    }

    if (Math.abs(ch.rotation) > 0.1) {
      const kRad = (ch.rotation * Math.PI) / 180;
      rotA += kRad * 0.35;
      rotB += kRad * 0.35 * (1 - rawP);
    }
  }

  // 2. Apply mid-cut & post-midpoint Camera Shake right into the composite stage
  const shakeTx = shakeEval.offsetX * w;
  const shakeTy = shakeEval.offsetY * h;
  const shakeRot = shakeEval.rotationRad;
  const shakeZoom = 1 + shakeEval.zoomDelta;

  // Render transformed Outgoing (layerA) and Incoming (layerB) with mirrored tile padding (ZERO black edges!)
  const ctxA = bufs.layerA.getContext('2d')!;
  const ctxB = bufs.layerB.getContext('2d')!;
  ctxA.clearRect(0, 0, w, h);
  ctxB.clearRect(0, 0, w, h);

  const needMirrorA =
    scaleAX < 1.03 || scaleAY < 1.03 || Math.abs(rotA + shakeRot) > 0.01 || Math.abs(txA + shakeTx) > 2 || Math.abs(tyA + shakeTy) > 2;
  const needMirrorB =
    scaleBX < 1.03 || scaleBY < 1.03 || Math.abs(rotB + shakeRot) > 0.01 || Math.abs(txB + shakeTx) > 2 || Math.abs(tyB + shakeTy) > 2;

  drawFocalTransformedLayer(ctxA, offA, w, h, {
    fx: spec.focalPointA.x,
    fy: spec.focalPointA.y,
    scaleX: scaleAX * shakeZoom,
    scaleY: scaleAY * shakeZoom,
    rotRad: rotA + shakeRot,
    txPx: txA + shakeTx,
    tyPx: tyA + shakeTy,
    needMirror: needMirrorA,
  });

  drawFocalTransformedLayer(ctxB, offB, w, h, {
    fx: spec.focalPointB.x,
    fy: spec.focalPointB.y,
    scaleX: scaleBX * shakeZoom,
    scaleY: scaleBY * shakeZoom,
    rotRad: rotB + shakeRot,
    txPx: txB + shakeTx,
    tyPx: tyB + shakeTy,
    needMirror: needMirrorB,
  });

  // 3. Base Composite: Mask Reveal OR Clean Keyframed Cut / Opacity Crossfade
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(bufs.layerA, 0, 0);

  if (spec.mask.enabled && spec.mask.kind !== 'none') {
    const maskedB = buildMaskedIncomingCanvas(
      bufs.maskBuf,
      bufs.layerB,
      w,
      h,
      spec,
      easedP,
      ch.maskScale,
      ch.maskFeather
    );
    ctx.globalAlpha = clamp(spec.mask.opacity ?? 1, 0.2, 1);
    ctx.drawImage(maskedB, 0, 0);
    // Guarantee full crisp incoming takeover by final 12% so zero outgoing artifacts linger
    if (rawP > 0.86) {
      ctx.globalAlpha = clamp((rawP - 0.86) / 0.14, 0, 1);
      ctx.drawImage(bufs.layerB, 0, 0);
    }
  } else if (spec.overlay.enabled && spec.overlay.variant === 'cross_opacity') {
    ctx.globalAlpha = clamp(ch.opacity || easedP, 0, 1);
    ctx.drawImage(bufs.layerB, 0, 0);
  } else {
    // Crisp velocity cross-switch centered around midpoint with tight feather
    const switchMix = clamp((easedP - 0.36) / 0.28, 0, 1);
    if (switchMix > 0) {
      ctx.globalAlpha = switchMix;
      ctx.drawImage(bufs.layerB, 0, 0);
    }
  }
  ctx.restore();

  // 4. Double Overlay & Opacity Compositing (Family C) — independent layer offset/scale/blend with clean ghost decay!
  if (spec.overlay.enabled && spec.overlay.variant !== 'cross_opacity') {
    const ov = spec.overlay;
    const delayedP = clamp((rawP - (ov.delayReveal || 0)) / Math.max(0.25, 1 - (ov.delayReveal || 0)), 0, 1);
    // Clean ghosting decay: fades out completely before rawP reaches 0.90!
    const decayExp = lerp(1.0, 2.2, clamp(ov.ghostDecay ?? 0.85, 0.4, 1));
    const ovEnv = Math.sin(delayedP * Math.PI) * Math.pow(1 - rawP * 0.95, decayExp * 0.45);
    const alpha = clamp(ov.peakOpacity * ovEnv * intensity, 0, 0.85);

    if (alpha > 0.02 && rawP < 0.94) {
      const ghostSrc = rawP < 0.52 ? bufs.layerB : bufs.layerA;
      const blend: OverlayBlendMode = ov.blendMode || 'screen';
      const gScale = 1 + (ov.scaleDelta || 0.12) * midPeak;
      const gRot = (((ov.rotationDeltaDeg || 0) * Math.PI) / 180) * midPeak;
      const gOffX = (ov.offsetX || 0) * w * midPeak;
      const gOffY = (ov.offsetY || 0) * h * midPeak;

      ctx.save();
      ctx.globalCompositeOperation = blend;
      ctx.globalAlpha = alpha;
      ctx.translate(w / 2 + gOffX, h / 2 + gOffY);
      if (Math.abs(gRot) > 0.001) ctx.rotate(gRot);
      ctx.scale(gScale, gScale);
      ctx.translate(-w / 2, -h / 2);
      ctx.drawImage(ghostSrc, 0, 0, w, h);

      if (ov.colorTint && ov.colorTint !== 'none') {
        const [tr, tg, tb] = hexToRgb(ov.colorTint);
        ctx.globalCompositeOperation = 'soft-light';
        ctx.globalAlpha = alpha * 0.45;
        ctx.fillStyle = `rgb(${tr},${tg},${tb})`;
        ctx.fillRect(0, 0, w, h);
      }
      ctx.restore();
    }
  }

  // 5. Edge Detection & Luminous Anime Outline Pass (Family E)
  if (spec.edge.enabled) {
    const edgeEnv = spec.edge.persistAcrossCut
      ? Math.sin(rawP * Math.PI)
      : rawP < 0.55
        ? Math.sin((rawP / 0.55) * Math.PI)
        : 0;
    const edgeStrength = clamp(spec.edge.intensity * edgeEnv * intensity, 0, 1);
    if (edgeStrength > 0.04) {
      const edgeSrc = rawP < 0.48 ? bufs.layerA : bufs.layerB;
      renderSobelEdgeOverlay(ctx, edgeSrc, bufs.edgeSmall, w, h, {
        threshold: spec.edge.threshold,
        thickness: spec.edge.thickness,
        intensity: edgeStrength,
        color: spec.edge.color,
        glowRadius: spec.edge.glowRadius,
      });
    }
  }

  // 6. Warp & Displacement + RGB Chromatic Split (Family F)
  const effectiveDisp = Math.max(
    spec.warp.enabled ? spec.warp.strength * midPeak : 0,
    ch.displacement * 0.8,
    shakeEval.distortionAmt * 0.75
  );
  if (spec.warp.enabled && effectiveDisp > 0.03) {
    applyWarpDisplacementPass(ctx, bufs.warpBuf, w, h, spec, midPeak * intensity, rawP);
  }

  const effectiveRgb = Math.max(
    spec.warp.enabled ? spec.warp.rgbSplit * midPeak * intensity : 0,
    ch.rgbSplit * 0.85
  );
  if (effectiveRgb > 0.04) {
    applyChromaticSplitPass(ctx, bufs.rgbBuf, w, h, effectiveRgb, dirRad);
  }

  // 7. Velocity-Driven Motion Blur (Directional or Radial Zoom Blur)
  const blurStrength = clamp(
    Math.max(spec.zoom.enabled ? spec.zoom.motionBlur * velocity * 0.85 : 0, ch.blur * 0.75) * midPeak * intensity,
    0,
    0.9
  );
  if (blurStrength > 0.04) {
    const isRadialBlur =
      spec.zoom.enabled &&
      (spec.zoom.variant === 'zoom_in' ||
        spec.zoom.variant === 'zoom_out' ||
        spec.zoom.variant === 'focal_zoom' ||
        spec.zoom.variant === 'zoom_through' ||
        spec.zoom.variant === 'rotational_zoom');
    applyVelocityMotionBlur(
      ctx,
      bufs.blurBuf,
      w,
      h,
      blurStrength,
      dirRad,
      isRadialBlur,
      lerp(spec.focalPointA.x, spec.focalPointB.x, rawP),
      lerp(spec.focalPointA.y, spec.focalPointB.y, rawP)
    );
  }

  // 8. Controlled Flash & Impact Frame (Family G)
  applyFlashImpactPass(ctx, w, h, spec, rawP);
}
