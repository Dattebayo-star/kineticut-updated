import type { TransitionKind } from '../types';

export interface TransitionBuffers {
  blur: HTMLCanvasElement;
  bloom: HTMLCanvasElement;
  rgb: HTMLCanvasElement;
  pixel: HTMLCanvasElement;
}

// ============================================================================
// High-Precision AMV Velocity Graph Curves (After Effects / CapCut Speed Graphs)
// ============================================================================

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Violent S-curve whip velocity: slow start -> blistering peak at 0.5 -> crisp snap settle */
export function easeInOutExpo(t: number): number {
  const x = clamp01(t);
  if (x === 0) return 0;
  if (x === 1) return 1;
  if (x < 0.5) {
    return (Math.pow(2, 16 * x - 8) - Math.pow(2, -8)) / (2 * (1 - Math.pow(2, -8)));
  }
  return 1 - (Math.pow(2, -16 * x + 8) - Math.pow(2, -8)) / (2 * (1 - Math.pow(2, -8)));
}

export function easeInOutQuint(t: number): number {
  const x = clamp01(t);
  return x < 0.5 ? 16 * x * x * x * x * x : 1 - Math.pow(-2 * x + 2, 5) / 2;
}

export function easeInCubic(t: number): number {
  const x = clamp01(t);
  return x * x * x;
}

export function easeOutExpo(t: number): number {
  const x = clamp01(t);
  return x === 1 ? 1 : 1 - Math.pow(2, -10 * x);
}

export function easeOutBack(t: number, overshoot = 1.15): number {
  const x = clamp01(t);
  const c1 = overshoot;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
}

/** Sharp bell peaking at t = 0.5 (peak transition speed) and 0 at endpoints */
export function velocityBell(t: number, power = 1.65): number {
  return Math.pow(Math.sin(clamp01(t) * Math.PI), power);
}

// ============================================================================
// Cached Procedural Optical Maps (Generated ONCE, GPU-upscaled at 0ms blur cost)
// ============================================================================

let cachedLightLeakCanvas: HTMLCanvasElement | null = null;
let cachedFilmBurnCanvas: HTMLCanvasElement | null = null;

function getLightLeakMap(): HTMLCanvasElement {
  if (cachedLightLeakCanvas) return cachedLightLeakCanvas;
  const c = document.createElement('canvas');
  c.width = 320;
  c.height = 180;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, c.width, c.height);

  // Soft multi-lobe anamorphic warm leak (amber + crimson + subtle cyan prism edge)
  const blobs = [
    { x: 64, y: 52, r: 165, stops: [[0, 'rgba(255,244,210,0.92)'], [0.35, 'rgba(255,148,54,0.68)'], [0.7, 'rgba(218,38,52,0.34)'], [1, 'rgba(0,0,0,0)']] },
    { x: 185, y: 120, r: 155, stops: [[0, 'rgba(255,198,118,0.72)'], [0.45, 'rgba(255,86,42,0.44)'], [0.8, 'rgba(175,24,64,0.20)'], [1, 'rgba(0,0,0,0)']] },
    { x: 268, y: 42, r: 120, stops: [[0, 'rgba(130,232,255,0.42)'], [0.5, 'rgba(255,175,92,0.28)'], [1, 'rgba(0,0,0,0)']] },
  ] as const;

  g.globalCompositeOperation = 'screen';
  for (const b of blobs) {
    const grad = g.createRadialGradient(b.x, b.y, 4, b.x, b.y, b.r);
    for (const [off, col] of b.stops) grad.addColorStop(off, col);
    g.fillStyle = grad;
    g.fillRect(0, 0, c.width, c.height);
  }

  // Soft anamorphic optical streak band (blurred naturally via wide low-res gradient, zero hard lines!)
  g.save();
  g.translate(160, 90);
  g.rotate(-0.42);
  const streak = g.createLinearGradient(0, -48, 0, 48);
  streak.addColorStop(0, 'rgba(0,0,0,0)');
  streak.addColorStop(0.32, 'rgba(255,112,48,0.24)');
  streak.addColorStop(0.5, 'rgba(255,248,225,0.68)');
  streak.addColorStop(0.68, 'rgba(64,225,255,0.22)');
  streak.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = streak;
  g.fillRect(-260, -48, 520, 96);
  g.restore();

  cachedLightLeakCanvas = c;
  return c;
}

function getFilmBurnMap(): HTMLCanvasElement {
  if (cachedFilmBurnCanvas) return cachedFilmBurnCanvas;
  const c = document.createElement('canvas');
  c.width = 320;
  c.height = 180;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, c.width, c.height);

  // Organic 35mm chemical film-burn pockets (molten crimson -> fiery orange -> incandescent white)
  const pockets = [
    { x: 152, y: 88, rx: 195, ry: 130, core: 'rgba(255,252,235,0.96)', mid: 'rgba(255,168,42,0.82)', outer: 'rgba(220,42,16,0.52)' },
    { x: 58, y: 132, rx: 135, ry: 98, core: 'rgba(255,235,175,0.85)', mid: 'rgba(255,102,24,0.68)', outer: 'rgba(175,18,12,0.34)' },
    { x: 264, y: 54, rx: 145, ry: 105, core: 'rgba(255,245,205,0.88)', mid: 'rgba(255,134,36,0.72)', outer: 'rgba(195,28,18,0.38)' },
    { x: 120, y: 24, rx: 110, ry: 74, core: 'rgba(255,220,145,0.65)', mid: 'rgba(245,74,20,0.48)', outer: 'rgba(140,12,12,0.18)' },
  ];

  g.globalCompositeOperation = 'lighter';
  for (const p of pockets) {
    g.save();
    g.translate(p.x, p.y);
    g.scale(1, p.ry / p.rx);
    const grad = g.createRadialGradient(0, 0, 4, 0, 0, p.rx);
    grad.addColorStop(0, p.core);
    grad.addColorStop(0.32, p.mid);
    grad.addColorStop(0.68, p.outer);
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad;
    g.fillRect(-p.rx, -p.rx, p.rx * 2, p.rx * 2);
    g.restore();
  }

  cachedFilmBurnCanvas = c;
  return c;
}

// ============================================================================
// Core GPU-Friendly Optical Helpers (Motion Tile, Motion Blur, Optical Bloom)
// ============================================================================

/**
 * After Effects "Motion Tile (Mirror Edges: ON)" renderer!
 * Draws a 3x3 mirrored tile around the center frame so zooming out (<1.0x),
 * spinning, or elastic overshoot NEVER exposes ugly black corners!
 */
export function drawMotionTile(
  ctx: CanvasRenderingContext2D,
  src: HTMLCanvasElement,
  w: number,
  h: number,
  scale: number,
  rotRad = 0,
  tx = 0,
  ty = 0,
  alpha = 1
) {
  ctx.save();
  ctx.globalAlpha *= clamp01(alpha);
  ctx.translate(w / 2 + tx, h / 2 + ty);
  if (rotRad !== 0) ctx.rotate(rotRad);
  ctx.scale(scale, scale);

  const needsTiles = scale < 1.01 || Math.abs(rotRad) > 0.008 || Math.abs(tx) > 2 || Math.abs(ty) > 2;
  if (!needsTiles) {
    ctx.drawImage(src, -w / 2, -h / 2, w, h);
    ctx.restore();
    return;
  }

  // Draw 3x3 mirrored neighbors so every edge reflects seamlessly
  for (let gx = -1; gx <= 1; gx++) {
    for (let gy = -1; gy <= 1; gy++) {
      const flipX = gx !== 0 ? -1 : 1;
      const flipY = gy !== 0 ? -1 : 1;
      ctx.save();
      ctx.translate(gx * w, gy * h);
      ctx.scale(flipX, flipY);
      ctx.drawImage(src, -w / 2, -h / 2, w, h);
      ctx.restore();
    }
  }
  ctx.restore();
}

/**
 * Multi-tap GPU directional motion smear (7 weighted taps on fast 480x270 buffer).
 * Creates genuine After Effects S_BlurMoCurves directional blur at 60fps!
 */
export function applyDirectionalMotionBlur(
  ctx: CanvasRenderingContext2D,
  blurBuf: HTMLCanvasElement,
  w: number,
  h: number,
  dxPx: number,
  dyPx: number,
  strength: number
) {
  const mag = Math.hypot(dxPx, dyPx);
  if (mag < 3 || strength <= 0.04) return;
  const bw = blurBuf.width;
  const bh = blurBuf.height;
  const bctx = blurBuf.getContext('2d')!;
  bctx.clearRect(0, 0, bw, bh);
  bctx.drawImage(ctx.canvas, 0, 0, w, h, 0, 0, bw, bh);

  const taps = [-0.9, -0.58, -0.28, 0.28, 0.58, 0.9];
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'low';
  for (let i = 0; i < taps.length; i++) {
    const f = taps[i];
    const weight = (1 - Math.abs(f) * 0.52) * 0.22 * strength;
    ctx.globalAlpha = weight;
    ctx.drawImage(blurBuf, 0, 0, bw, bh, f * dxPx, f * dyPx, w, h);
  }
  ctx.restore();
}

/**
 * Multi-tap GPU radial zoom motion blur (genuine camera zoom-through streak!).
 */
export function applyRadialZoomBlur(
  ctx: CanvasRenderingContext2D,
  blurBuf: HTMLCanvasElement,
  w: number,
  h: number,
  zoomSpread: number,
  strength: number
) {
  if (zoomSpread < 0.015 || strength <= 0.04) return;
  const bw = blurBuf.width;
  const bh = blurBuf.height;
  const bctx = blurBuf.getContext('2d')!;
  bctx.clearRect(0, 0, bw, bh);
  bctx.drawImage(ctx.canvas, 0, 0, w, h, 0, 0, bw, bh);

  const scales = [1 + zoomSpread * 0.35, 1 + zoomSpread * 0.72, 1 + zoomSpread * 1.15, 1 + zoomSpread * 1.65];
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'low';
  for (let i = 0; i < scales.length; i++) {
    const s = scales[i];
    const dw = w * s;
    const dh = h * s;
    ctx.globalAlpha = (0.24 - i * 0.04) * strength;
    ctx.drawImage(blurBuf, 0, 0, bw, bh, (w - dw) / 2, (h - dh) / 2, dw, dh);
  }
  ctx.restore();
}

/**
 * Real Footage-Driven Optical Self-Bloom:
 * Extracts luminance glow from the ACTUAL video pixels on the canvas (not painted shapes!).
 */
export function applyFootageBloom(
  ctx: CanvasRenderingContext2D,
  bloomBuf: HTMLCanvasElement,
  w: number,
  h: number,
  intensity: number,
  warmTint = false
) {
  if (intensity <= 0.03) return;
  const bw = bloomBuf.width;
  const bh = bloomBuf.height;
  const bctx = bloomBuf.getContext('2d')!;

  bctx.save();
  bctx.globalCompositeOperation = 'source-over';
  bctx.clearRect(0, 0, bw, bh);
  bctx.drawImage(ctx.canvas, 0, 0, w, h, 0, 0, bw, bh);
  // Multiply by self once to isolate bright highlights (quadratic highlight curve!)
  bctx.globalCompositeOperation = 'multiply';
  bctx.drawImage(bloomBuf, 0, 0);
  if (warmTint) {
    bctx.fillStyle = '#FFB46E';
    bctx.fillRect(0, 0, bw, bh);
  }
  bctx.restore();

  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'low';
  ctx.globalCompositeOperation = 'screen';
  ctx.globalAlpha = clamp01(intensity * 0.85);
  ctx.drawImage(bloomBuf, 0, 0, bw, bh, 0, 0, w, h);
  if (intensity > 0.55) {
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = clamp01((intensity - 0.5) * 0.55);
    ctx.drawImage(bloomBuf, 0, 0, bw, bh, -w * 0.02, -h * 0.02, w * 1.04, h * 1.04);
  }
  ctx.restore();
}

/** Fast chromatic lens aberration on current stage frame */
export function applyStageChromatic(
  ctx: CanvasRenderingContext2D,
  rgbBuf: HTMLCanvasElement,
  w: number,
  h: number,
  shiftPx: number,
  alpha: number
) {
  if (shiftPx < 2 || alpha <= 0.03) return;
  const rw = rgbBuf.width;
  const rh = rgbBuf.height;
  const rctx = rgbBuf.getContext('2d')!;

  // Red channel shifted right
  rctx.save();
  rctx.globalCompositeOperation = 'source-over';
  rctx.clearRect(0, 0, rw, rh);
  rctx.drawImage(ctx.canvas, 0, 0, w, h, 0, 0, rw, rh);
  rctx.globalCompositeOperation = 'multiply';
  rctx.fillStyle = '#FF2644';
  rctx.fillRect(0, 0, rw, rh);
  rctx.restore();

  ctx.save();
  ctx.globalCompositeOperation = 'screen';
  ctx.globalAlpha = clamp01(alpha);
  ctx.drawImage(rgbBuf, 0, 0, rw, rh, shiftPx, 0, w, h);

  // Cyan channel shifted left
  rctx.save();
  rctx.globalCompositeOperation = 'source-over';
  rctx.clearRect(0, 0, rw, rh);
  rctx.drawImage(ctx.canvas, 0, 0, w, h, 0, 0, rw, rh);
  rctx.globalCompositeOperation = 'multiply';
  rctx.fillStyle = '#00E8FF';
  rctx.fillRect(0, 0, rw, rh);
  rctx.restore();

  ctx.drawImage(rgbBuf, 0, 0, rw, rh, -shiftPx, 0, w, h);
  ctx.restore();
}

// ============================================================================
// Master 8-Family Studio Transition Compositor (60fps GPU-friendly!)
// ============================================================================

export function renderStudioTransition(
  ctx: CanvasRenderingContext2D,
  trans: TransitionKind,
  offA: HTMLCanvasElement,
  offB: HTMLCanvasElement,
  rawP: number,
  w: number,
  h: number,
  bufs: TransitionBuffers
) {
  const t = clamp01(rawP);
  const bell = velocityBell(t, 1.55);
  const sExpo = easeInOutExpo(t);
  const sQuint = easeInOutQuint(t);

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);

  // -------------------------------------------------------------------------
  // 1. ZOOM & PAN TRANSITIONS (S-Curve Whip Pans, Velocity Zoom-Through, Spin Whip)
  // -------------------------------------------------------------------------
  if (
    trans === 'whip_left' ||
    trans === 'whip_right' ||
    trans === 'whip_up' ||
    trans === 'whip_down' ||
    trans === 'smooth_left' ||
    trans === 'smooth_right'
  ) {
    const isSmooth = trans === 'smooth_left' || trans === 'smooth_right';
    const curve = isSmooth ? sQuint : sExpo;
    const isHoriz = trans !== 'whip_up' && trans !== 'whip_down';
    const dir = trans === 'whip_left' || trans === 'smooth_left' || trans === 'whip_up' ? -1 : 1;

    // Slight dynamic camera zoom-in during whip peak + subtle elastic rebound at end
    const whipZoom = 1 + bell * (isSmooth ? 0.08 : 0.14);
    const snapBounce = t > 0.7 ? Math.sin(((t - 0.7) / 0.3) * Math.PI) * 0.018 * dir : 0;

    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.scale(whipZoom, whipZoom);
    ctx.translate(-w / 2, -h / 2);

    if (isHoriz) {
      const shift = (curve + snapBounce) * w * dir;
      ctx.drawImage(offA, shift, 0);
      ctx.drawImage(offB, shift - dir * w, 0);
    } else {
      const shift = (curve + snapBounce) * h * dir;
      ctx.drawImage(offA, 0, shift);
      ctx.drawImage(offB, 0, shift - dir * h);
    }
    ctx.restore();

    // Multi-tap directional motion blur peaking right across the whip cut!
    const blurSpan = (isSmooth ? 42 : 68) * bell;
    applyDirectionalMotionBlur(
      ctx,
      bufs.blur,
      w,
      h,
      isHoriz ? blurSpan * dir : 0,
      isHoriz ? 0 : blurSpan * dir,
      0.95
    );
    if (bell > 0.18) {
      applyStageChromatic(ctx, bufs.rgb, w, h, Math.round(11 * bell), 0.32 * bell);
      applyFootageBloom(ctx, bufs.bloom, w, h, 0.28 * bell, false);
    }
    ctx.restore();
    return;
  }

  if (trans === 'zoom_punch' || trans === 'zoom_warp' || trans === 'zoom_in') {
    const isWarp = trans === 'zoom_warp';
    if (t < 0.5) {
      // Phase 1: Camera violently rockets INTO Clip A
      const u = easeInCubic(t * 2);
      const scaleA = 1 + u * (isWarp ? 1.45 : 1.05);
      const rotA = isWarp ? u * 0.14 : u * 0.035;
      drawMotionTile(ctx, offA, w, h, scaleA, rotA, 0, 0, 1);
      applyRadialZoomBlur(ctx, bufs.blur, w, h, (isWarp ? 0.18 : 0.13) * u, 0.95);
      if (u > 0.3) {
        applyStageChromatic(ctx, bufs.rgb, w, h, Math.round(14 * u), 0.34 * u);
        applyFootageBloom(ctx, bufs.bloom, w, h, 0.35 * u, false);
      }
    } else {
      // Phase 2: Clip B snaps in from mirrored depth (zoom-through continuity!) with crisp elastic settle
      const u = easeOutExpo((t - 0.5) * 2);
      const scaleB = isWarp
        ? 0.54 + u * 0.46
        : 1.68 - u * 0.68;
      const rotB = isWarp ? -(1 - u) * 0.12 : -(1 - u) * 0.03;
      drawMotionTile(ctx, offB, w, h, scaleB, rotB, 0, 0, 1);
      const decay = 1 - u;
      applyRadialZoomBlur(ctx, bufs.blur, w, h, (isWarp ? 0.16 : 0.12) * decay, 0.9);
      if (decay > 0.15) {
        applyStageChromatic(ctx, bufs.rgb, w, h, Math.round(12 * decay), 0.3 * decay);
        applyFootageBloom(ctx, bufs.bloom, w, h, 0.38 * decay, false);
      }
    }
    ctx.restore();
    return;
  }

  if (trans === 'spin_whip') {
    // True After Effects Mirrored Motion-Tile Spin Whip (ZERO black corners!)
    if (t < 0.5) {
      const u = easeInCubic(t * 2);
      const rot = u * 0.72; // +41 deg whip acceleration
      const sc = 1 + u * 0.24;
      drawMotionTile(ctx, offA, w, h, sc, rot, 0, 0, 1);
      applyRadialZoomBlur(ctx, bufs.blur, w, h, 0.11 * u, 0.9);
      applyDirectionalMotionBlur(ctx, bufs.blur, w, h, 36 * u, -24 * u, 0.75);
    } else {
      const u = easeOutExpo((t - 0.5) * 2);
      const rot = -(1 - u) * 0.68;
      const sc = 1.24 - u * 0.24;
      drawMotionTile(ctx, offB, w, h, sc, rot, 0, 0, 1);
      const decay = 1 - u;
      applyRadialZoomBlur(ctx, bufs.blur, w, h, 0.1 * decay, 0.85);
      applyDirectionalMotionBlur(ctx, bufs.blur, w, h, 34 * decay, -20 * decay, 0.7);
    }
    if (bell > 0.2) {
      applyStageChromatic(ctx, bufs.rgb, w, h, Math.round(12 * bell), 0.34 * bell);
    }
    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 2. 3D & DEPTH TRANSITIONS (True Z-Depth Camera Fly-Through — ZERO Black Bars!)
  // -------------------------------------------------------------------------
  if (trans === 'depth_push_3d') {
    if (t < 0.5) {
      // Shot A rockets past the camera lens into Z-depth with perspective bank tilt & radial smear
      const u = easeInCubic(t * 2);
      const scA = 1 + u * 1.55;
      const rotA = u * 0.11;
      const txA = -u * w * 0.08;
      drawMotionTile(ctx, offA, w, h, scA, rotA, txA, 0, 1);
      applyRadialZoomBlur(ctx, bufs.blur, w, h, 0.2 * u, 0.95);
      applyStageChromatic(ctx, bufs.rgb, w, h, Math.round(16 * u), 0.38 * u);
      applyFootageBloom(ctx, bufs.bloom, w, h, 0.42 * u, false);
    } else {
      // Shot B bursts forward from Z-space (mirrored motion tile -> elastic settle at 1.0x!)
      const rawU = (t - 0.5) * 2;
      const u = easeOutBack(rawU, 0.72);
      const decay = 1 - clamp01(rawU);
      const scB = Math.max(0.56, 0.56 + u * 0.44);
      const rotB = -decay * 0.1;
      const txB = decay * w * 0.06;
      drawMotionTile(ctx, offB, w, h, scB, rotB, txB, 0, 1);
      applyRadialZoomBlur(ctx, bufs.blur, w, h, 0.16 * decay, 0.92);
      applyStageChromatic(ctx, bufs.rgb, w, h, Math.round(14 * decay), 0.34 * decay);
      applyFootageBloom(ctx, bufs.bloom, w, h, 0.36 * decay, false);
    }
    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 3. GLITCH & PIXELATE TRANSITIONS (Cross-Clip A/B Tearing & Mosaic Corruption)
  // -------------------------------------------------------------------------
  if (trans === 'glitch') {
    // True Cyberpunk Cross-Clip Glitch: alternating horizontal macro-bands of Shot A & Shot B!
    const baseImg = t < 0.5 ? offA : offB;
    ctx.drawImage(baseImg, 0, 0);

    const stepTick = Math.floor(t * 24);
    const sliceCount = 14;
    let yCursor = 0;

    for (let i = 0; i < sliceCount && yCursor < h; i++) {
      const hRand = Math.abs(Math.sin((stepTick + 1) * 13.7 + i * 29.3));
      const bandH = i === sliceCount - 1 ? h - yCursor : Math.max(18, Math.floor(hRand * (h / 5.5)));
      const mixRand = Math.sin(stepTick * 7.1 + i * 19.9) * 0.5 + 0.5;
      const useB = mixRand < t * 1.15;
      const shiftAmt = (Math.sin(stepTick * 17.3 + i * 41.1) > 0 ? 1 : -1) * Math.round((14 + hRand * 78) * bell);

      ctx.save();
      ctx.beginPath();
      ctx.rect(0, yCursor, w, bandH);
      ctx.clip();
      const src = useB ? offB : offA;
      // Draw wrapped horizontally so displaced bands never expose black edge gaps
      ctx.drawImage(src, shiftAmt, 0);
      if (shiftAmt > 0) ctx.drawImage(src, shiftAmt - w, 0);
      else if (shiftAmt < 0) ctx.drawImage(src, shiftAmt + w, 0);

      // Brief neon/invert slice corruption on 2 bands right at peak
      if (bell > 0.65 && i % 5 === (stepTick % 5)) {
        ctx.globalCompositeOperation = 'difference';
        ctx.fillStyle = 'rgba(255,255,255,0.75)';
        ctx.fillRect(0, yCursor, w, bandH);
      }
      ctx.restore();
      yCursor += bandH;
    }

    // Crisp chromatic lens tear peaking at cut midpoint
    applyStageChromatic(ctx, bufs.rgb, w, h, Math.round(18 * bell), 0.52 * bell);
    ctx.restore();
    return;
  }

  if (trans === 'pixel_pop') {
    // Progressive Pixelation Mosaic + micro-block RGB glitch + snap-zoom lock
    const pctx = bufs.pixel.getContext('2d')!;
    const gridCols = Math.max(14, Math.round(108 * (1 - bell * 0.86)));
    const gridRows = Math.max(8, Math.round((gridCols * h) / w));
    const src = t < 0.5 ? offA : offB;

    pctx.clearRect(0, 0, bufs.pixel.width, bufs.pixel.height);
    pctx.imageSmoothingEnabled = false;
    pctx.drawImage(src, 0, 0, w, h, 0, 0, gridCols, gridRows);

    const sc = t < 0.5 ? 1 + easeInCubic(t * 2) * 0.14 : 1.14 - easeOutExpo((t - 0.5) * 2) * 0.14;
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.translate(w / 2, h / 2);
    ctx.scale(sc, sc);
    ctx.drawImage(bufs.pixel, 0, 0, gridCols, gridRows, -w / 2, -h / 2, w, h);
    ctx.restore();

    if (bell > 0.22) {
      applyStageChromatic(ctx, bufs.rgb, w, h, Math.round(14 * bell), 0.42 * bell);
    }
    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 4. LIGHT LEAKS & LENS FLARES (Organic Procedural Optical Leak + Footage Bloom)
  // -------------------------------------------------------------------------
  if (trans === 'light_leak') {
    const leakMap = getLightLeakMap();
    // Smooth exposure-lifted filmic dissolve between Shot A & Shot B
    const swapT = clamp01((t - 0.18) / 0.64);
    const scA = 1 + t * 0.06;
    const scB = 1.07 - swapT * 0.07;

    drawMotionTile(ctx, offA, w, h, scA, 0, 0, 0, 1);
    if (swapT > 0) {
      drawMotionTile(ctx, offB, w, h, scB, 0, 0, 0, easeInOutQuint(swapT));
    }

    // 1. Real optical highlight bloom from the footage itself
    applyFootageBloom(ctx, bufs.bloom, w, h, 0.78 * bell, true);

    // 2. Sweep the cached soft optical anamorphic light-leak map across the frame (zero hard strokes!)
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.globalCompositeOperation = 'screen';
    ctx.globalAlpha = clamp01(bell * 0.96);
    const panX = (t - 0.5) * w * 0.52;
    const panY = Math.sin(t * Math.PI) * -h * 0.06;
    ctx.drawImage(leakMap, panX - w * 0.18, panY - h * 0.12, w * 1.36, h * 1.24);

    // Secondary counter-drifting optical haze with color-dodge warmth at peak
    if (bell > 0.3) {
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = clamp01((bell - 0.25) * 0.48);
      ctx.drawImage(leakMap, -panX * 0.65 - w * 0.1, -h * 0.08, w * 1.2, h * 1.16);
    }
    ctx.restore();

    if (bell > 0.35) {
      applyStageChromatic(ctx, bufs.rgb, w, h, Math.round(7 * bell), 0.24 * bell);
    }
    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 5. BURN & BLOOM EFFECTS (Real 35mm Film Burn + Incandescent Footage Bloom)
  // -------------------------------------------------------------------------
  if (trans === 'burn_bloom') {
    const burnMap = getFilmBurnMap();
    const swapT = clamp01((t - 0.3) / 0.4);

    // Subtle heat push on Shot A -> Shot B
    drawMotionTile(ctx, offA, w, h, 1 + t * 0.1, 0, 0, 0, 1);
    if (swapT > 0) {
      drawMotionTile(ctx, offB, w, h, 1.12 - easeOutExpo(swapT) * 0.12, 0, 0, 0, easeInOutQuint(swapT));
    }

    // 1. Intense footage-driven self-bloom so scene highlights erupt organically first!
    applyFootageBloom(ctx, bufs.bloom, w, h, Math.min(1, bell * 1.25), true);

    // 2. Rotating/expanding organic 35mm chemical film burn emulsion overlay
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.globalCompositeOperation = 'screen';
    ctx.globalAlpha = clamp01(bell * 0.98);
    ctx.translate(w / 2 + (t - 0.5) * w * 0.18, h / 2);
    ctx.rotate((t - 0.5) * 0.32);
    const bScale = 1.05 + bell * 0.45;
    ctx.scale(bScale, bScale);
    ctx.drawImage(burnMap, -w / 2, -h / 2, w, h);

    // Incandescent core flash at midpoint (0.42..0.58)
    if (bell > 0.65) {
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = clamp01((bell - 0.62) * 1.15);
      ctx.drawImage(burnMap, -w * 0.6, -h * 0.6, w * 1.2, h * 1.2);
    }
    ctx.restore();

    applyRadialZoomBlur(ctx, bufs.blur, w, h, 0.08 * bell, 0.65);
    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 6. SPLIT-SCREEN & COLLAGE REVEALS (Elastic Panel Slams + Internal Zoom Punch)
  // -------------------------------------------------------------------------
  if (trans === 'collage_grid') {
    ctx.drawImage(offA, 0, 0);
    const halfW = Math.ceil(w / 2);
    const halfH = Math.ceil(h / 2);
    const panels = [
      { x: 0, y: 0, sx: -1, sy: 0, lag: 0.0 },
      { x: halfW, y: 0, sx: 0, sy: -1, lag: 0.11 },
      { x: 0, y: halfH, sx: 0, sy: 1, lag: 0.2 },
      { x: halfW, y: halfH, sx: 1, sy: 0, lag: 0.28 },
    ];
    for (const pn of panels) {
      const lp = clamp01((t - pn.lag) / Math.max(0.18, 0.92 - pn.lag));
      if (lp <= 0.005) continue;
      const ep = easeOutExpo(lp);
      const ox = (1 - ep) * halfW * pn.sx;
      const oy = (1 - ep) * halfH * pn.sy;
      const panelZoom = 1 + (1 - ep) * 0.18;

      ctx.save();
      ctx.beginPath();
      ctx.rect(pn.x, pn.y, halfW, halfH);
      ctx.clip();
      const cx = pn.x + halfW / 2;
      const cy = pn.y + halfH / 2;
      ctx.translate(cx + ox, cy + oy);
      ctx.scale(panelZoom, panelZoom);
      ctx.drawImage(offB, -cx, -cy);
      ctx.restore();
    }
    // Smoothly fading cinematic manga gutter that dissolves cleanly into full frame
    const gutterAlpha = t < 0.78 ? 0.92 : clamp01((0.96 - t) / 0.18) * 0.92;
    if (gutterAlpha > 0.02) {
      ctx.save();
      ctx.globalAlpha = gutterAlpha;
      ctx.fillStyle = '#08080B';
      ctx.fillRect(halfW - 3, 0, 6, h);
      ctx.fillRect(0, halfH - 3, w, 6);
      ctx.fillStyle = 'rgba(255,255,255,0.78)';
      ctx.fillRect(halfW - 0.75, 0, 1.5, h);
      ctx.fillRect(0, halfH - 0.75, w, 1.5);
      ctx.restore();
    }
    if (t > 0.72 && t < 0.95) {
      const lockBell = Math.sin(((t - 0.72) / 0.23) * Math.PI);
      applyFootageBloom(ctx, bufs.bloom, w, h, 0.3 * lockBell, false);
    }
    ctx.restore();
    return;
  }

  if (trans === 'manga_split') {
    ctx.drawImage(offA, 0, 0);
    const stripH = Math.ceil(h / 3);
    for (let row = 0; row < 3; row++) {
      const lag = row * 0.08;
      const lp = clamp01((t - lag) / (0.94 - lag));
      const ep = easeInOutExpo(lp);
      const y0 = row * stripH;
      const dir = row === 1 ? -1 : 1;
      const slideX = (1 - ep) * w * dir;
      const rowZoom = 1 + (1 - ep) * 0.12;
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, y0, w, stripH);
      ctx.clip();
      ctx.translate(w / 2 + slideX, y0 + stripH / 2);
      ctx.scale(rowZoom, rowZoom);
      ctx.drawImage(offB, -w / 2, -(y0 + stripH / 2));
      ctx.restore();
    }
    const gutterA = t < 0.76 ? 0.9 : clamp01((0.95 - t) / 0.19) * 0.9;
    if (gutterA > 0.02) {
      ctx.save();
      ctx.globalAlpha = gutterA;
      for (let row = 1; row < 3; row++) {
        ctx.fillStyle = '#08080B';
        ctx.fillRect(0, row * stripH - 2.5, w, 5);
        ctx.fillStyle = 'rgba(255,255,255,0.75)';
        ctx.fillRect(0, row * stripH - 0.75, w, 1.5);
      }
      ctx.restore();
    }
    applyDirectionalMotionBlur(ctx, bufs.blur, w, h, 38 * bell, 0, 0.72);
    ctx.restore();
    return;
  }

  if (trans === 'manga_bars') {
    ctx.drawImage(offA, 0, 0);
    const colW = Math.ceil(w / 3);
    for (let col = 0; col < 3; col++) {
      const lag = col * 0.08;
      const lp = clamp01((t - lag) / (0.94 - lag));
      const ep = easeInOutExpo(lp);
      const x0 = col * colW;
      const dir = col % 2 === 1 ? -1 : 1;
      const slideY = (1 - ep) * h * dir;
      const colZoom = 1 + (1 - ep) * 0.12;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0, 0, colW, h);
      ctx.clip();
      ctx.translate(x0 + colW / 2, h / 2 + slideY);
      ctx.scale(colZoom, colZoom);
      ctx.drawImage(offB, -(x0 + colW / 2), -h / 2);
      ctx.restore();
    }
    const gutterA = t < 0.76 ? 0.9 : clamp01((0.95 - t) / 0.19) * 0.9;
    if (gutterA > 0.02) {
      ctx.save();
      ctx.globalAlpha = gutterA;
      for (let col = 1; col < 3; col++) {
        ctx.fillStyle = '#08080B';
        ctx.fillRect(col * colW - 2.5, 0, 5, h);
        ctx.fillStyle = 'rgba(255,255,255,0.75)';
        ctx.fillRect(col * colW - 0.75, 0, 1.5, h);
      }
      ctx.restore();
    }
    applyDirectionalMotionBlur(ctx, bufs.blur, w, h, 0, 34 * bell, 0.72);
    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 7. PAPER TEAR / OBJECT REVEAL (Physical Peel-Away Rip + Depth Shadow + Punch-In)
  // -------------------------------------------------------------------------
  if (trans === 'paper_tear') {
    const ripP = easeInOutQuint(t);

    // Shot B underneath punches in cleanly with crisp focus as the top layer rips away!
    const scB = 1.12 - easeOutExpo(t) * 0.12;
    drawMotionTile(ctx, offB, w, h, scB, 0, 0, 0, 1);

    // Deterministic high-detail jagged paper fiber contour
    const seamX = (1 - ripP) * (w + 130) - 65;
    const steps = 44;
    const pts: Array<[number, number]> = [];
    for (let i = 0; i <= steps; i++) {
      const y = (i / steps) * h;
      const jag =
        Math.sin(i * 1.45 + 0.4) * 16 +
        Math.cos(i * 3.8 + 1.1) * 9 +
        Math.sin(i * 7.9) * 4.5 +
        Math.cos(i * 15.2) * 2;
      pts.push([seamX + jag, y]);
    }

    // Soft layered depth drop-shadow cast by the peeling sheet onto Shot B
    if (t > 0.02 && t < 0.96) {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(pts[0][0] + 14, -10);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0] + 14, pts[i][1]);
      ctx.lineWidth = 28;
      ctx.strokeStyle = 'rgba(0,0,0,0.42)';
      ctx.stroke();
      ctx.lineWidth = 10;
      ctx.strokeStyle = 'rgba(0,0,0,0.58)';
      ctx.stroke();
      ctx.restore();
    }

    // Remaining Shot A physically pulls slightly left & tilts as it tears away!
    const pullX = -ripP * 32;
    const pullRot = -ripP * 0.032;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(-60, -20);
    for (const [px, py] of pts) ctx.lineTo(px, py);
    ctx.lineTo(-60, h + 20);
    ctx.closePath();
    ctx.clip();
    ctx.translate(w / 2 + pullX, h / 2);
    ctx.rotate(pullRot);
    ctx.drawImage(offA, -w / 2, -h / 2);
    ctx.restore();

    // Multi-layer organic fibrous deckle paper edge (inner warm fiber + crisp torn white pulp)
    if (t > 0.02 && t < 0.96) {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.lineJoin = 'bevel';
      ctx.strokeStyle = 'rgba(232,223,208,0.92)';
      ctx.lineWidth = 11;
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(pts[0][0] - 2, pts[0][1]);
      for (let i = 1; i < pts.length; i++) {
        ctx.lineTo(pts[i][0] - 2 + Math.sin(i * 11.3) * 2.5, pts[i][1]);
      }
      ctx.strokeStyle = 'rgba(255,252,245,0.95)';
      ctx.lineWidth = 4;
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
    return;
  }

  // -------------------------------------------------------------------------
  // 8. WIPES & SLIDES (Speedline Directional Wipe, Venetian, Slices, Iris)
  // -------------------------------------------------------------------------
  if (trans === 'speed_wipe' || trans === 'diag_wipe') {
    const slant = h * 0.42;
    const cutX = sExpo * (w + slant) - slant;
    // Outgoing Shot A nudges slightly away
    drawMotionTile(ctx, offA, w, h, 1 + sExpo * 0.06, 0, -sExpo * 36, 0, 1);

    // Incoming Shot B sweeps in with velocity momentum
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(-20, 0);
    ctx.lineTo(cutX + slant, 0);
    ctx.lineTo(cutX, h);
    ctx.lineTo(-20, h);
    ctx.closePath();
    ctx.clip();
    const leadX = (1 - sExpo) * -75;
    drawMotionTile(ctx, offB, w, h, 1 + (1 - sExpo) * 0.1, 0, leadX, 0, 1);
    ctx.restore();

    // Real directional velocity smear along the wipe angle (NO fake hard line!)
    if (trans === 'speed_wipe') {
      applyDirectionalMotionBlur(ctx, bufs.blur, w, h, 52 * bell, -18 * bell, 0.92);
      if (bell > 0.18) {
        applyFootageBloom(ctx, bufs.bloom, w, h, 0.42 * bell, false);
        applyStageChromatic(ctx, bufs.rgb, w, h, Math.round(10 * bell), 0.3 * bell);
      }
    }
    ctx.restore();
    return;
  }

  if (trans === 'venetian_diag') {
    ctx.drawImage(offA, 0, 0);
    const bands = 5;
    const step = (w + h * 0.65) / bands;
    ctx.save();
    ctx.beginPath();
    for (let b = 0; b < bands; b++) {
      const lag = b * 0.05;
      const lp = easeInOutExpo(clamp01((t - lag) / (0.96 - lag)));
      const xStart = b * step - h * 0.35;
      const bw = step * lp;
      ctx.moveTo(xStart, 0);
      ctx.lineTo(xStart + bw, 0);
      ctx.lineTo(xStart + bw + h * 0.55, h);
      ctx.lineTo(xStart + h * 0.55, h);
      ctx.closePath();
    }
    ctx.clip();
    drawMotionTile(ctx, offB, w, h, 1 + (1 - sExpo) * 0.1, 0, (1 - sExpo) * -45, 0, 1);
    ctx.restore();
    applyDirectionalMotionBlur(ctx, bufs.blur, w, h, 28 * bell, 0, 0.65);
    ctx.restore();
    return;
  }

  if (trans === 'slice_h') {
    ctx.drawImage(offA, 0, 0);
    const bands = 6;
    const bh = Math.ceil(h / bands);
    for (let b = 0; b < bands; b++) {
      const lag = (b % 3) * 0.06;
      const ep = easeInOutExpo(clamp01((t - lag) / (0.95 - lag)));
      const dir = b % 2 === 0 ? 1 : -1;
      const slideX = (1 - ep) * w * dir;
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, b * bh, w, bh);
      ctx.clip();
      ctx.drawImage(offB, slideX, 0);
      ctx.restore();
    }
    applyDirectionalMotionBlur(ctx, bufs.blur, w, h, 40 * bell, 0, 0.78);
    ctx.restore();
    return;
  }

  if (trans === 'slice_v') {
    ctx.drawImage(offA, 0, 0);
    const bands = 6;
    const bw = Math.ceil(w / bands);
    for (let b = 0; b < bands; b++) {
      const lag = (b % 3) * 0.06;
      const ep = easeInOutExpo(clamp01((t - lag) / (0.95 - lag)));
      const dir = b % 2 === 0 ? 1 : -1;
      const slideY = (1 - ep) * h * dir;
      ctx.save();
      ctx.beginPath();
      ctx.rect(b * bw, 0, bw, h);
      ctx.clip();
      ctx.drawImage(offB, 0, slideY);
      ctx.restore();
    }
    applyDirectionalMotionBlur(ctx, bufs.blur, w, h, 0, 36 * bell, 0.78);
    ctx.restore();
    return;
  }

  if (trans === 'iris_portal' || trans === 'circle_open') {
    drawMotionTile(ctx, offA, w, h, 1 + sExpo * 0.14, 0, 0, 0, 1);
    const maxR = Math.hypot(w / 2, h / 2) * 1.06;
    const r = Math.max(1, maxR * sExpo);
    ctx.save();
    ctx.beginPath();
    ctx.arc(w / 2, h / 2, r, 0, Math.PI * 2);
    ctx.clip();
    drawMotionTile(ctx, offB, w, h, 1.24 - sExpo * 0.24, 0, 0, 0, 1);
    ctx.restore();
    applyRadialZoomBlur(ctx, bufs.blur, w, h, 0.08 * bell, 0.72);
    ctx.restore();
    return;
  }

  if (trans === 'ghost_dissolve') {
    drawMotionTile(ctx, offA, w, h, 1 + t * 0.06, 0, 0, 0, 1);
    ctx.save();
    ctx.globalCompositeOperation = 'screen';
    ctx.globalAlpha = bell * 0.55;
    drawMotionTile(ctx, offB, w, h, 1.08 - t * 0.08, 0, 0, 0, 1);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = easeInOutQuint(t);
    ctx.drawImage(offB, 0, 0);
    ctx.restore();
    applyFootageBloom(ctx, bufs.bloom, w, h, 0.35 * bell, false);
    ctx.restore();
    return;
  }

  if (trans === 'black_dip') {
    if (t < 0.5) {
      ctx.drawImage(offA, 0, 0);
      ctx.fillStyle = `rgba(0,0,0,${(easeInCubic(t * 2)).toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
    } else {
      ctx.drawImage(offB, 0, 0);
      ctx.fillStyle = `rgba(0,0,0,${(1 - easeOutExpo((t - 0.5) * 2)).toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
    }
    ctx.restore();
    return;
  }

  // Clean cinematic fade dissolve (outro)
  ctx.drawImage(offA, 0, 0);
  ctx.globalAlpha = easeInOutQuint(t);
  ctx.drawImage(offB, 0, 0);
  ctx.restore();
}
