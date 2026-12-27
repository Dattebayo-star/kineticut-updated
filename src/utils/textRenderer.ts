import type { TextBlendMode, TextOverlay, TextTone } from '../types';

const imgPromiseCache = new Map<string, Promise<HTMLImageElement | null>>();
let fontsLoadedPromise: Promise<void> | null = null;

/**
 * Explicitly force-load all Google display fonts (including thin 300/400 weights!)
 * BEFORE Canvas 2D draws so browsers never fall back to Times New Roman / Arial.
 * Bounded by a 1.5s timeout so slow/offline fonts never block export!
 */
function ensureEditorialFonts(): Promise<void> {
  if (typeof document === 'undefined' || !document.fonts) return Promise.resolve();
  if (fontsLoadedPromise) return fontsLoadedPromise;

  const specs = [
    '400 72px "Bebas Neue"',
    '300 72px "Barlow Condensed"',
    '400 72px "Barlow Condensed"',
    '600 72px "Barlow Condensed"',
    '700 72px "Barlow Condensed"',
    '800 72px "Barlow Condensed"',
    '300 72px "Oswald"',
    '400 72px "Oswald"',
    '600 72px "Oswald"',
    '700 72px "Oswald"',
    '400 72px "Anton"',
    '700 72px "Cormorant Garamond"',
    'italic 700 72px "Cormorant Garamond"',
    '600 48px "Cormorant Garamond"',
    '700 72px "Playfair Display"',
    'italic 700 72px "Playfair Display"',
    '700 72px "Cinzel"',
    '600 40px "Plus Jakarta Sans"',
    '700 40px "Plus Jakarta Sans"',
    '800 40px "Plus Jakarta Sans"',
    'italic 600 40px "Plus Jakarta Sans"',
    '600 48px "JetBrains Mono"',
  ];

  const loadAll = Promise.all(
    specs.map((f) => document.fonts.load(f).catch(() => undefined))
  )
    .then(() => document.fonts.ready.then(() => undefined))
    .catch(() => undefined);

  const timeout = new Promise<void>((resolve) => setTimeout(resolve, 1500));
  fontsLoadedPromise = Promise.race([loadAll, timeout]).then(() => undefined);
  return fontsLoadedPromise;
}

function loadImage(url: string): Promise<HTMLImageElement | null> {
  if (!url) return Promise.resolve(null);
  const existing = imgPromiseCache.get(url);
  if (existing) return existing;

  const p = new Promise<HTMLImageElement | null>((resolve) => {
    let settled = false;
    const done = (val: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const timer = setTimeout(() => done(null), 2500);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      clearTimeout(timer);
      done(img.naturalWidth > 0 ? img : null);
    };
    img.onerror = () => {
      clearTimeout(timer);
      done(null);
    };
    img.src = url;
  });

  imgPromiseCache.set(url, p);
  return p;
}

function setTracking(ctx: CanvasRenderingContext2D, px: number) {
  if ('letterSpacing' in ctx) {
    (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${px.toFixed(1)}px`;
  }
}

/** Smart default blend mode per typography style so text organically blends into scene lighting! */
export function getDefaultBlendMode(overlay: TextOverlay): TextBlendMode {
  if (overlay.blendMode) return overlay.blendMode;
  switch (overlay.style) {
    case 'thin_glow':
    case 'lyric_box':
    case 'floating_lyric':
      return 'screen';
    case 'bg_giant_name':
      return overlay.tone === 'white' ? 'soft-light' : 'screen';
    case 'scene_ink':
      return 'multiply';
    case 'echo_serif':
      return 'screen';
    default:
      return 'normal';
  }
}

function getToneColors(tone: TextTone) {
  switch (tone) {
    case 'crimson':
      return {
        spec: '#FFF5F6',
        top: '#FCA5A5',
        mid: '#DC2626',
        bottom: '#7F1D1D',
        glow: 'rgba(239, 68, 68, 0.78)',
        accent: '#EF4444',
      };
    case 'cyan':
      return {
        spec: '#F0F9FF',
        top: '#BAE6FD',
        mid: '#38BDF8',
        bottom: '#075985',
        glow: 'rgba(56, 189, 248, 0.82)',
        accent: '#38BDF8',
      };
    case 'gold':
      return {
        spec: '#FFFBEB',
        top: '#FDE68A',
        mid: '#F59E0B',
        bottom: '#78350F',
        glow: 'rgba(245, 158, 11, 0.8)',
        accent: '#FACC15',
      };
    case 'white':
    default:
      return {
        spec: '#FFFFFF',
        top: '#F8FAFC',
        mid: '#CBD5E1',
        bottom: '#475569',
        glow: 'rgba(255, 255, 255, 0.78)',
        accent: '#FACC15',
      };
  }
}

/**
 * Lens-matched prismatic chromatic aberration fringe around letters (Cyan-left, Orange-Red-right)
 * matching Screenshots 2 & 3 so typography looks shot through the exact same anamorphic lens!
 */
function drawChromaticFringes(
  ctx: CanvasRenderingContext2D,
  drawFn: () => void,
  shiftPx: number,
  alpha = 0.72
) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.shadowColor = 'rgba(0, 232, 255, 0.75)';
  ctx.shadowBlur = Math.max(2, shiftPx * 1.1);
  ctx.fillStyle = '#00E8FF';
  ctx.translate(-shiftPx, -shiftPx * 0.15);
  drawFn();
  ctx.restore();

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.shadowColor = 'rgba(255, 68, 24, 0.78)';
  ctx.shadowBlur = Math.max(2, shiftPx * 1.1);
  ctx.fillStyle = '#FF3D1A';
  ctx.translate(shiftPx, shiftPx * 0.15);
  drawFn();
  ctx.restore();
}

function drawAccentedLine(
  ctx: CanvasRenderingContext2D,
  line: string,
  accentWord: string | undefined,
  accentColor: string,
  accentGlow: string,
  fill: string | CanvasGradient,
  scale = 1
) {
  const accent = (accentWord || '').trim().toUpperCase();
  if (!accent || !line.toUpperCase().includes(accent)) {
    ctx.fillStyle = fill;
    ctx.fillText(line, 0, 0);
    return;
  }

  const idx = line.toUpperCase().indexOf(accent);
  const before = line.slice(0, idx);
  const match = line.slice(idx, idx + accent.length);
  const after = line.slice(idx + accent.length);

  const wB = before ? ctx.measureText(before).width : 0;
  const wM = ctx.measureText(match).width;
  const wA = after ? ctx.measureText(after).width : 0;
  let x = -(wB + wM + wA) / 2;

  ctx.textAlign = 'left';
  const drawSeg = (seg: string, color: string | CanvasGradient, isAccent: boolean) => {
    if (!seg) return;
    ctx.save();
    if (isAccent) {
      ctx.shadowColor = accentGlow;
      ctx.shadowBlur = 22 * scale;
      ctx.fillStyle = color;
      ctx.fillText(seg, x, 0);
      ctx.shadowBlur = 8 * scale;
      ctx.globalAlpha = 0.25;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(seg, x, 0);
    } else {
      ctx.fillStyle = color;
      ctx.fillText(seg, x, 0);
    }
    ctx.restore();
    x += ctx.measureText(seg).width;
  };

  drawSeg(before, fill, false);
  drawSeg(match, accentColor, true);
  drawSeg(after, fill, false);
  ctx.textAlign = 'center';
}

/**
 * Scene-Blended Editorial Typography Renderer (Canvas -> Crisp Transparent PNG Plate).
 * Modeled directly on the user's 3 reference screenshots:
 * 1. `bg_giant_name` ("SAVE ME"): Towering atmospheric crimson block recessed into smoky shadows
 * 2. `scene_ink` ("WAS / FOR YOU TO"): Tilted staggered jet-black ink with vivid cyan/red lens aberration in negative space
 * 3. `thin_glow` & `lyric_box` ("I WISH"): Ultra-thin tall condensed luminous white with cyan/orange lens edges & optical bloom
 */
export async function renderTextOverlayPng(
  overlay: TextOverlay,
  width = 1280,
  height = 720,
  fallbackAvatar?: string
): Promise<string> {
  await ensureEditorialFonts();

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, width, height);

  const s = width / 1280;
  const palette = getToneColors(overlay.tone);
  const raw = (overlay.text || '').trim();

  // 1. OUTRO CREDITS CARD
  if (overlay.style === 'outro_card') {
    const cx = width / 2;
    const avY = height * 0.44;
    const avR = 76 * s;

    ctx.save();
    ctx.font = `600 ${Math.round(17 * s)}px "Plus Jakarta Sans", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    setTracking(ctx, 14 * s);
    ctx.fillStyle = 'rgba(255,255,255,0.62)';
    ctx.fillText('EDITED BY', cx, avY - avR - 42 * s);
    ctx.restore();

    const avUrl = overlay.avatarUrl || fallbackAvatar || '';
    const avImg = avUrl ? await loadImage(avUrl) : null;
    ctx.save();
    ctx.shadowColor = 'rgba(255,255,255,0.45)';
    ctx.shadowBlur = 32 * s;
    ctx.fillStyle = '#09090D';
    ctx.beginPath();
    ctx.arc(cx, avY, avR, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;

    if (avImg) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, avY, avR - 2 * s, 0, Math.PI * 2);
      ctx.clip();
      const sc = Math.max((avR * 2) / avImg.naturalWidth, (avR * 2) / avImg.naturalHeight);
      const dw = avImg.naturalWidth * sc;
      const dh = avImg.naturalHeight * sc;
      ctx.drawImage(avImg, cx - dw / 2, avY - dh / 2, dw, dh);
      ctx.restore();
    } else {
      ctx.font = `700 ${Math.round(42 * s)}px "Cinzel", serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText((raw || 'XD').slice(0, 2).toUpperCase(), cx, avY);
    }

    ctx.strokeStyle = 'rgba(255,255,255,0.92)';
    ctx.lineWidth = Math.max(2, 2.6 * s);
    ctx.shadowColor = 'rgba(255,255,255,0.75)';
    ctx.shadowBlur = 16 * s;
    ctx.beginPath();
    ctx.arc(cx, avY, avR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.font = `700 ${Math.round(42 * s)}px "Cinzel", serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    setTracking(ctx, 14 * s);
    ctx.shadowColor = 'rgba(255,255,255,0.55)';
    ctx.shadowBlur = 18 * s;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText((raw || 'XADER').toUpperCase(), cx, avY + avR + 48 * s);
    ctx.restore();

    const handles = (overlay.subtext || '@tiktok · @instagram · @youtube')
      .split(/[·|,\n]+/)
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 3);
    if (handles.length > 0) {
      ctx.save();
      ctx.font = `500 ${Math.round(17 * s)}px "Plus Jakarta Sans", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      setTracking(ctx, 3 * s);
      ctx.fillStyle = 'rgba(226,232,240,0.74)';
      ctx.fillText(handles.join('    ·    '), cx, avY + avR + 94 * s);
      ctx.restore();
    }

    return canvas.toDataURL('image/png');
  }

  if (!raw) return canvas.toDataURL('image/png');

  const posX = Math.max(0.14, Math.min(0.86, overlay.positionX ?? 0.5));
  const posY = Math.max(0.14, Math.min(0.88, overlay.positionY || 0.5));
  const cx = width * posX;
  const cy = height * posY;
  const tiltRad = ((overlay.tiltDeg ?? 0) * Math.PI) / 180;
  const useChromatic = overlay.chromatic !== false;

  // 2. SCENE_INK — Reference Screenshot 2 ("WAS / FOR YOU TO"):
  //    Asymmetric staggered kinetic ink lockup tilted with architectural perspective + vivid cyan/red lens aberration!
  if (overlay.style === 'scene_ink') {
    const words = raw.toUpperCase().split(/\s+/).filter(Boolean);
    const angle = ((overlay.tiltDeg ?? -5) * Math.PI) / 180;
    const drawX = overlay.positionX !== undefined ? cx : width * 0.27;
    const drawY = cy;

    // Build kinetic staggered layout:
    // 1 word -> single tall giant stretched word
    // 2 words -> word1 medium above, word2 HUGE stretched below
    // 3+ words -> word1 medium top-left, word2 HUGE tall bottom-left, rest tighter mid-right!
    const topLine = words.length >= 2 ? words[0] : '';
    const heroWord = words.length >= 2 ? words[1] : words[0] || '';
    const tailText = words.length >= 3 ? words.slice(2).join(' ') : '';

    const drawStaggered = () => {
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';

      // Top kicker word ("WAS")
      if (topLine) {
        ctx.save();
        ctx.font = `400 ${Math.round(76 * s)}px "Bebas Neue", "Barlow Condensed", sans-serif`;
        setTracking(ctx, 5 * s);
        ctx.scale(0.88, 1.15);
        ctx.fillText(topLine, -140 * s, -48 * s);
        ctx.restore();
      }

      // Towering stretched hero word ("FOR")
      ctx.save();
      ctx.font = `400 ${Math.round(112 * s)}px "Bebas Neue", "Barlow Condensed", sans-serif`;
      setTracking(ctx, 2 * s);
      ctx.scale(0.66, 1.56);
      ctx.fillText(heroWord, -210 * s, 56 * s);
      ctx.restore();

      // Trailing kinetic phrase beside hero word ("YOU TO")
      if (tailText) {
        ctx.save();
        ctx.font = `400 ${Math.round(74 * s)}px "Bebas Neue", "Barlow Condensed", sans-serif`;
        setTracking(ctx, 3 * s);
        ctx.scale(0.84, 1.18);
        ctx.fillText(tailText, -28 * s, 10 * s);
        ctx.restore();
      }
    };

    ctx.save();
    ctx.translate(drawX, drawY);
    ctx.rotate(angle);

    // Prismatic cyan-left / red-orange-right lens aberration fringes around jet-black ink!
    drawChromaticFringes(ctx, drawStaggered, 5.5 * s, 0.85);

    // Crisp deep ink core (blends into bright highlights via multiply or pops with subtle glow)
    ctx.fillStyle = overlay.tone === 'crimson' ? '#7F0909' : '#08080B';
    drawStaggered();
    ctx.restore();

    return canvas.toDataURL('image/png');
  }

  // 3. THIN_GLOW — Reference Screenshot 3 ("I WISH"):
  //    Ultra-thin tall condensed luminous white text nestled in bokeh negative space + cyan/orange chromatic lens edges!
  if (overlay.style === 'thin_glow') {
    const lines = raw.toUpperCase().split('\n').map((l) => l.trim()).filter(Boolean);
    const px = Math.round(112 * s);
    const tracking = Math.round(14 * s);
    const fontDecl = `300 ${px}px "Barlow Condensed", "Oswald", sans-serif`;
    ctx.font = fontDecl;
    setTracking(ctx, tracking);
    const widest = Math.max(...lines.map((l) => ctx.measureText(l).width), 1);
    const ratio = widest > width * 0.68 ? (width * 0.68) / widest : 1;

    const lineStep = px * 1.04;
    const firstY = -((lines.length - 1) * lineStep) / 2;
    const drawLines = () => {
      lines.forEach((l, i) => ctx.fillText(l, 0, firstY + i * lineStep));
    };

    ctx.save();
    ctx.translate(cx, cy);
    if (tiltRad !== 0) ctx.rotate(tiltRad);
    ctx.scale(ratio * 0.86, ratio * 1.18);
    ctx.font = fontDecl;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    setTracking(ctx, tracking);

    // Subtle soft atmospheric bokeh halo behind the glowing letters
    ctx.save();
    ctx.shadowColor = overlay.tone === 'white' ? 'rgba(255,255,255,0.88)' : palette.glow;
    ctx.shadowBlur = 32 * s;
    ctx.globalAlpha = 0.52;
    ctx.fillStyle = overlay.tone === 'white' ? '#FFFFFF' : palette.top;
    drawLines();
    ctx.restore();

    // Lens-matched cyan-left / warm-orange-right chromatic aberration edges!
    if (useChromatic) {
      drawChromaticFringes(ctx, drawLines, 3.8 * s, 0.72);
    }

    // Crisp luminous thin white core
    ctx.save();
    ctx.shadowColor = 'rgba(255,255,255,0.92)';
    ctx.shadowBlur = 10 * s;
    ctx.fillStyle = '#FFFFFF';
    drawLines();
    ctx.restore();

    ctx.restore();
    return canvas.toDataURL('image/png');
  }

  // 4. BG GIANT NAME — Reference Screenshot 1 ("SAVE ME"):
  //    Massive towering ultra-condensed crimson/tinted block blended deeply into smoky scene background!
  if (overlay.style === 'bg_giant_name') {
    const word = raw.toUpperCase();
    let px = Math.round(height * 0.62);
    ctx.font = `400 ${px}px "Anton", "Bebas Neue", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    setTracking(ctx, Math.round(px * 0.02));
    const mw = ctx.measureText(word).width;
    if (mw > width * 0.92 && mw > 0) {
      px = Math.max(Math.round(height * 0.24), Math.floor(px * ((width * 0.92) / mw)));
      ctx.font = `400 ${px}px "Anton", "Bebas Neue", sans-serif`;
      setTracking(ctx, Math.round(px * 0.02));
    }

    ctx.save();
    ctx.translate(cx, cy);
    if (tiltRad !== 0) ctx.rotate(tiltRad);
    ctx.scale(0.96, 1.32);

    const g = ctx.createLinearGradient(0, -px * 0.45, 0, px * 0.48);
    if (overlay.tone === 'crimson') {
      g.addColorStop(0, 'rgba(185, 22, 22, 0.72)');
      g.addColorStop(0.55, 'rgba(148, 16, 18, 0.54)');
      g.addColorStop(1, 'rgba(90, 10, 14, 0.26)');
    } else if (overlay.tone === 'cyan') {
      g.addColorStop(0, 'rgba(14, 165, 233, 0.62)');
      g.addColorStop(1, 'rgba(12, 74, 110, 0.22)');
    } else if (overlay.tone === 'gold') {
      g.addColorStop(0, 'rgba(217, 119, 6, 0.64)');
      g.addColorStop(1, 'rgba(120, 53, 15, 0.22)');
    } else {
      g.addColorStop(0, 'rgba(248, 250, 252, 0.44)');
      g.addColorStop(1, 'rgba(148, 163, 184, 0.14)');
    }

    // Soft depth-of-field atmospheric bleed so it sits INSIDE the background smoke
    ctx.shadowColor = overlay.tone === 'crimson' ? 'rgba(220, 38, 38, 0.48)' : palette.glow;
    ctx.shadowBlur = 34 * s;
    ctx.fillStyle = g;
    ctx.fillText(word, 0, 0);
    ctx.restore();

    return canvas.toDataURL('image/png');
  }

  // 5. CHARACTER TITLE CARD — Minimalist luxury anime-film intertitle on pitch black
  if (overlay.style === 'character_title') {
    const lines = raw.toUpperCase().split('\n').map((l) => l.trim()).filter(Boolean);
    const px = Math.round(62 * s);
    const tracking = Math.round(22 * s);
    ctx.font = `700 ${px}px "Cinzel", "Cormorant Garamond", serif`;
    setTracking(ctx, tracking);
    const widest = Math.max(...lines.map((l) => ctx.measureText(l).width), 1);
    const clamp = widest > width * 0.8 ? (width * 0.8) / widest : 1;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(clamp, clamp);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const step = px * 1.2;
    const firstY = -((lines.length - 1) * step) / 2;

    if (overlay.subtext) {
      ctx.save();
      ctx.font = `600 ${Math.round(14 * s)}px "Plus Jakarta Sans", sans-serif`;
      setTracking(ctx, 12 * s);
      ctx.fillStyle = 'rgba(255,255,255,0.52)';
      ctx.fillText(overlay.subtext.toUpperCase(), 0, firstY - px * 0.85);
      ctx.restore();
    }

    ctx.font = `700 ${px}px "Cinzel", "Cormorant Garamond", serif`;
    setTracking(ctx, tracking);

    ctx.save();
    ctx.shadowColor = overlay.tone === 'white' ? 'rgba(255,255,255,0.68)' : palette.glow;
    ctx.shadowBlur = 26 * s;
    ctx.fillStyle = overlay.tone === 'white' ? '#FFFFFF' : palette.top;
    ctx.globalAlpha = 0.58;
    lines.forEach((line, i) => ctx.fillText(line, 0, firstY + i * step));
    ctx.restore();

    ctx.fillStyle = '#FFFFFF';
    lines.forEach((line, i) => ctx.fillText(line, 0, firstY + i * step));
    ctx.restore();

    return canvas.toDataURL('image/png');
  }

  // 6. ECHO SERIF — Reference 2 "Like Him" (1:51–2:02) dual-scale editorial serif
  if (overlay.style === 'echo_serif') {
    const word = raw.toUpperCase();
    const maxW = width * 0.86;
    let echoPx = Math.round(height * 0.58);
    ctx.font = `700 ${echoPx}px "Cormorant Garamond", "Playfair Display", serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    setTracking(ctx, Math.round(echoPx * 0.015));
    const mw = ctx.measureText(word).width;
    if (mw > maxW && mw > 0) {
      echoPx = Math.max(Math.round(height * 0.2), Math.floor(echoPx * (maxW / mw)));
      ctx.font = `700 ${echoPx}px "Cormorant Garamond", "Playfair Display", serif`;
    }

    ctx.save();
    ctx.translate(cx, height * 0.5);
    ctx.scale(0.94, 1.32);
    const bgGrad = ctx.createLinearGradient(0, -echoPx * 0.45, 0, echoPx * 0.45);
    if (overlay.tone === 'white') {
      bgGrad.addColorStop(0, 'rgba(255,255,255,0.34)');
      bgGrad.addColorStop(0.55, 'rgba(226,232,240,0.20)');
      bgGrad.addColorStop(1, 'rgba(148,163,184,0.08)');
    } else {
      bgGrad.addColorStop(0, `${palette.top}55`);
      bgGrad.addColorStop(0.55, `${palette.mid}33`);
      bgGrad.addColorStop(1, `${palette.bottom}18`);
    }
    ctx.fillStyle = bgGrad;
    ctx.fillText(word, 0, 0);
    ctx.restore();

    ctx.save();
    ctx.translate(cx, height * 0.5);
    const smallPx = Math.round(height * 0.108);
    ctx.font = `700 ${smallPx}px "Cormorant Garamond", "Playfair Display", serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    setTracking(ctx, Math.round(7 * s));

    if (useChromatic) {
      drawChromaticFringes(ctx, () => ctx.fillText(word, 0, 0), 2.2 * s, 0.42);
    }

    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.68)';
    ctx.shadowBlur = 14 * s;
    ctx.shadowOffsetY = 2 * s;
    drawAccentedLine(ctx, word, overlay.accentWord, '#EF4444', 'rgba(239,68,68,0.88)', '#FFFFFF', s);
    ctx.restore();

    ctx.save();
    ctx.shadowColor = 'rgba(255,255,255,0.88)';
    ctx.shadowBlur = 22 * s;
    ctx.globalAlpha = 0.55;
    drawAccentedLine(ctx, word, overlay.accentWord, '#F87171', 'rgba(239,68,68,0.88)', '#FFFFFF', s);
    ctx.restore();
    ctx.restore();

    return canvas.toDataURL('image/png');
  }

  // 7. CHROME_IMPACT / IMPACT / TECHNIQUE / POWER_3D
  if (
    overlay.style === 'impact' ||
    overlay.style === 'technique' ||
    overlay.style === 'power_3d' ||
    overlay.style === 'chrome_impact'
  ) {
    const isTechnique = overlay.style === 'technique';
    const isChrome = overlay.style === 'chrome_impact';
    const lines = raw.toUpperCase().split('\n').map((l) => l.trim()).filter(Boolean);

    const px = Math.round((isTechnique ? 76 : isChrome ? 92 : 102) * s);
    const tracking = Math.round((isTechnique ? 12 : isChrome ? 10 : 5) * s);
    const fontFamily = isTechnique
      ? '"Cormorant Garamond", "Cinzel", serif'
      : isChrome
        ? '"Cinzel", "Oswald", serif'
        : '"Bebas Neue", "Barlow Condensed", sans-serif';
    const fontStyle = isTechnique ? 'italic ' : '';
    const weight = isTechnique || isChrome ? 700 : 400;

    ctx.font = `${fontStyle}${weight} ${px}px ${fontFamily}`;
    setTracking(ctx, tracking);
    const widest = Math.max(...lines.map((l) => ctx.measureText(l).width), 1);
    const scaleClamp = widest > width * 0.82 ? (width * 0.82) / widest : 1;

    ctx.save();
    ctx.translate(cx, cy);
    if (tiltRad !== 0) ctx.rotate(tiltRad);
    ctx.scale(scaleClamp, scaleClamp);
    ctx.font = `${fontStyle}${weight} ${px}px ${fontFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    setTracking(ctx, tracking);

    const lineStep = px * 1.08;
    const firstY = -((lines.length - 1) * lineStep) / 2;

    if (useChromatic) {
      drawChromaticFringes(
        ctx,
        () => lines.forEach((line, i) => ctx.fillText(line, 0, firstY + i * lineStep)),
        3.2 * s,
        0.5
      );
    }

    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.82)';
    ctx.shadowBlur = 20 * s;
    ctx.shadowOffsetY = 4 * s;
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    lines.forEach((line, i) => ctx.fillText(line, 0, firstY + i * lineStep));
    ctx.restore();

    ctx.save();
    ctx.shadowColor = palette.glow;
    ctx.shadowBlur = 32 * s;
    ctx.globalAlpha = 0.52;
    ctx.fillStyle = palette.mid;
    lines.forEach((line, i) => ctx.fillText(line, 0, firstY + i * lineStep));
    ctx.restore();

    const g = ctx.createLinearGradient(0, -px * 0.44, 0, px * 0.44);
    if (isChrome || isTechnique) {
      g.addColorStop(0, '#FFFFFF');
      g.addColorStop(0.38, palette.spec);
      g.addColorStop(0.54, palette.top);
      g.addColorStop(0.76, palette.mid);
      g.addColorStop(1, palette.top);
    } else {
      g.addColorStop(0, '#FFFFFF');
      g.addColorStop(0.55, palette.spec);
      g.addColorStop(1, palette.top);
    }

    ctx.save();
    ctx.fillStyle = g;
    lines.forEach((line, i) => ctx.fillText(line, 0, firstY + i * lineStep));
    ctx.lineWidth = Math.max(0.8, 1.0 * s);
    ctx.strokeStyle = 'rgba(255,255,255,0.34)';
    lines.forEach((line, i) => ctx.strokeText(line, 0, firstY + i * lineStep));
    ctx.restore();

    if (overlay.subtext) {
      ctx.save();
      ctx.font = `600 ${Math.round(16 * s)}px "Plus Jakarta Sans", sans-serif`;
      setTracking(ctx, 10 * s);
      ctx.fillStyle = 'rgba(255,255,255,0.78)';
      ctx.shadowColor = 'rgba(0,0,0,0.85)';
      ctx.shadowBlur = 8 * s;
      ctx.fillText(overlay.subtext.toUpperCase(), 0, firstY + lines.length * lineStep - 4 * s);
      ctx.restore();
    }

    ctx.restore();
    return canvas.toDataURL('image/png');
  }

  // 8. RETRO PIXEL / CYBER GLITCH TAG
  if (overlay.style === 'retro_pixel') {
    const lines = raw.toUpperCase().split('\n').map((l) => l.trim()).filter(Boolean);
    const px = Math.round(52 * s);
    const tracking = Math.round(8 * s);
    ctx.font = `600 ${px}px "JetBrains Mono", monospace`;
    setTracking(ctx, tracking);
    const widest = Math.max(...lines.map((l) => ctx.measureText(l).width), 1);
    const ratio = widest > width * 0.8 ? (width * 0.8) / widest : 1;

    ctx.save();
    ctx.translate(cx, cy);
    if (tiltRad !== 0) ctx.rotate(tiltRad);
    ctx.scale(ratio, ratio);
    ctx.font = `600 ${px}px "JetBrains Mono", monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    setTracking(ctx, tracking);

    const step = px * 1.15;
    const firstY = -((lines.length - 1) * step) / 2;

    drawChromaticFringes(
      ctx,
      () => lines.forEach((l, i) => ctx.fillText(l, 0, firstY + i * step)),
      3.4 * s,
      0.78
    );

    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.85)';
    ctx.shadowBlur = 12 * s;
    ctx.fillStyle = '#FFFFFF';
    lines.forEach((l, i) => ctx.fillText(l, 0, firstY + i * step));
    ctx.restore();

    ctx.restore();
    return canvas.toDataURL('image/png');
  }

  // 9. WATERMARK
  if (overlay.style === 'watermark') {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.font = `600 ${Math.round(20 * s)}px "Plus Jakarta Sans", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    setTracking(ctx, 7 * s);
    ctx.globalAlpha = 0.42;
    ctx.shadowColor = 'rgba(0,0,0,0.8)';
    ctx.shadowBlur = 6 * s;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(raw.toUpperCase(), 0, 0);
    ctx.restore();
    return canvas.toDataURL('image/png');
  }

  // 10. LYRIC_BOX — Tall luminous condensed with chromatic lens aberration (blends via screen!)
  if (overlay.style === 'lyric_box') {
    const lines = raw.toUpperCase().split('\n').map((l) => l.trim()).filter(Boolean);
    const px = Math.round(98 * s);
    const tracking = Math.round(7 * s);
    const fontDecl = `400 ${px}px "Barlow Condensed", "Bebas Neue", sans-serif`;
    ctx.font = fontDecl;
    setTracking(ctx, tracking);
    const widest = Math.max(...lines.map((l) => ctx.measureText(l).width), 1);
    const ratio = widest > width * 0.78 ? (width * 0.78) / widest : 1;

    ctx.save();
    ctx.translate(cx, cy);
    if (tiltRad !== 0) ctx.rotate(tiltRad);
    ctx.scale(ratio * 0.9, ratio * 1.14);
    ctx.font = fontDecl;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    setTracking(ctx, tracking);

    const lineStep = px * 1.02;
    const firstY = -((lines.length - 1) * lineStep) / 2;

    if (useChromatic) {
      drawChromaticFringes(
        ctx,
        () => lines.forEach((l, i) => ctx.fillText(l, 0, firstY + i * lineStep)),
        3.5 * s,
        0.68
      );
    }

    ctx.save();
    ctx.shadowColor = overlay.tone === 'white' ? 'rgba(255,255,255,0.92)' : palette.glow;
    ctx.shadowBlur = 28 * s;
    ctx.globalAlpha = 0.6;
    lines.forEach((line, i) => {
      ctx.save();
      ctx.translate(0, firstY + i * lineStep);
      drawAccentedLine(
        ctx,
        line,
        overlay.accentWord,
        palette.accent,
        palette.glow,
        overlay.tone === 'white' ? '#FFFFFF' : palette.top,
        s
      );
      ctx.restore();
    });
    ctx.restore();

    ctx.save();
    ctx.shadowColor = 'rgba(255,255,255,0.85)';
    ctx.shadowBlur = 10 * s;
    lines.forEach((line, i) => {
      ctx.save();
      ctx.translate(0, firstY + i * lineStep);
      drawAccentedLine(ctx, line, overlay.accentWord, palette.accent, palette.glow, '#FFFFFF', s);
      ctx.restore();
    });
    ctx.restore();

    ctx.restore();
    return canvas.toDataURL('image/png');
  }

  // 11. PUNCH_QUOTE, STACKED_DIALOGUE, CLEAN_DIALOGUE, HERO_TITLE, FLOATING_LYRIC, QUOTE_TITLE
  const text =
    overlay.style === 'quote_title' || overlay.style === 'punch_quote'
      ? `“${raw.replace(/^[“”"]+|[“”"]+$/g, '')}”`
      : overlay.style === 'clean_dialogue'
        ? raw
        : raw.toUpperCase();
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

  let fontFamily = '"Bebas Neue", "Barlow Condensed", sans-serif';
  let fontStyle = '';
  let weight = 400;
  let px = 74 * s;
  let tracking = 4 * s;

  if (overlay.style === 'punch_quote') {
    fontFamily = '"Cormorant Garamond", "Playfair Display", serif';
    fontStyle = 'italic';
    weight = 700;
    px = 68 * s;
    tracking = 2 * s;
  } else if (overlay.style === 'clean_dialogue') {
    fontFamily = '"Plus Jakarta Sans", sans-serif';
    fontStyle = 'italic';
    weight = 600;
    px = 34 * s;
    tracking = 1.2 * s;
  } else if (overlay.style === 'hero_title') {
    fontFamily = '"Bebas Neue", "Barlow Condensed", sans-serif';
    weight = 400;
    px = 104 * s;
    tracking = 12 * s;
  } else if (overlay.style === 'floating_lyric') {
    fontFamily = '"Cormorant Garamond", "Playfair Display", serif';
    fontStyle = 'italic';
    weight = 700;
    px = 58 * s;
    tracking = 3 * s;
  } else if (overlay.style === 'stacked_dialogue') {
    fontFamily = '"Barlow Condensed", "Oswald", sans-serif';
    weight = 700;
    px = 46 * s;
    tracking = 3.5 * s;
  } else if (overlay.style === 'quote_title') {
    fontFamily = '"Cormorant Garamond", "Playfair Display", serif';
    fontStyle = 'italic';
    weight = 700;
    px = 54 * s;
    tracking = 2 * s;
  }

  const fontDecl = `${fontStyle ? fontStyle + ' ' : ''}${weight} ${Math.round(px)}px ${fontFamily}`;
  ctx.font = fontDecl;
  setTracking(ctx, tracking);
  const widest = Math.max(...lines.map((l) => ctx.measureText(l).width), 1);
  const ratio = widest > width * 0.82 ? (width * 0.82) / widest : 1;

  ctx.save();
  ctx.translate(cx, cy);
  if (tiltRad !== 0) ctx.rotate(tiltRad);
  ctx.scale(ratio, ratio);
  ctx.font = fontDecl;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  setTracking(ctx, tracking);

  const lineStep = px * (overlay.style === 'stacked_dialogue' ? 1.16 : 1.12);
  const firstY = -((lines.length - 1) * lineStep) / 2;

  if (useChromatic && overlay.style !== 'clean_dialogue') {
    drawChromaticFringes(
      ctx,
      () => lines.forEach((line, i) => ctx.fillText(line, 0, firstY + i * lineStep)),
      2.4 * s,
      0.45
    );
  }

  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.78)';
  ctx.shadowBlur = 14 * s;
  ctx.shadowOffsetY = 2 * s;
  lines.forEach((line, i) => {
    ctx.save();
    ctx.translate(0, firstY + i * lineStep);
    drawAccentedLine(ctx, line, overlay.accentWord, palette.accent, palette.glow, '#FFFFFF', s);
    ctx.restore();
  });
  ctx.restore();

  ctx.save();
  ctx.shadowColor = overlay.tone === 'white' ? 'rgba(255,255,255,0.78)' : palette.glow;
  ctx.shadowBlur = (overlay.style === 'clean_dialogue' ? 14 : 22) * s;
  ctx.globalAlpha = overlay.style === 'clean_dialogue' ? 0.44 : 0.5;
  lines.forEach((line, i) => {
    ctx.save();
    ctx.translate(0, firstY + i * lineStep);
    drawAccentedLine(
      ctx,
      line,
      overlay.accentWord,
      palette.accent,
      palette.glow,
      overlay.tone === 'white' ? '#FFFFFF' : palette.top,
      s
    );
    ctx.restore();
  });
  ctx.restore();

  if (overlay.subtext) {
    ctx.save();
    ctx.font = `600 ${Math.round(16 * s)}px "Plus Jakarta Sans", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    setTracking(ctx, 8 * s);
    ctx.fillStyle = 'rgba(255,255,255,0.74)';
    ctx.shadowColor = 'rgba(0,0,0,0.8)';
    ctx.shadowBlur = 8 * s;
    ctx.fillText(overlay.subtext.toUpperCase(), 0, firstY + lines.length * lineStep + 4 * s);
    ctx.restore();
  }

  ctx.restore();
  return canvas.toDataURL('image/png');
}
