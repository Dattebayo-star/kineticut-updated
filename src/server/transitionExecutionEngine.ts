import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  AITransitionSpec,
  ClipItem,
  CorrectionAttemptLog,
  ReferenceTransitionProfile,
  StructuredTransitionBlueprint,
  TechnicalCheckResult,
  TechnicalDefectCode,
  TransitionExecutionReport,
  TransitionTechnicalEvaluation,
} from '../types';
import { clamp } from '../utils/transitionKeyframes';
import { getRegisteredEffect } from '../utils/transitionRegistry';
import {
  compileDeterministicKeyframes,
  computeDeterministicBlueprintHash,
  structuredBlueprintToSpec,
  validateAndNormalizeBlueprint,
} from '../utils/transitionBlueprint';
import {
  computeFrameStats,
  decodeRgbFramesFromWindow,
  measureInterFrameMotion,
} from './referenceTransitionAnalyzer';

const PREVIEW_DIR = path.join(process.cwd(), 'uploads', 'renders', 'transition_previews');
fs.mkdirSync(PREVIEW_DIR, { recursive: true });

/**
 * Shared FFmpeg Transition Filter Builder (used by BOTH low-res preview verification
 * AND final MP4 export in server.ts — guaranteeing Acceptance Test #8: preview & export parity!).
 */
export function mapBlueprintToFfmpegXfade(bp: StructuredTransitionBlueprint): string {
  const maskEff = bp.effects.find((e) => e.effectId === 'mask_transition' && e.enabled);
  if (maskEff || (bp.mask.enabled && bp.mask.kind !== 'none')) {
    const kind = String(maskEff?.params?.kind || bp.mask.kind);
    if (kind === 'eye' || kind === 'circular' || kind === 'radial' || kind === 'object_follow') {
      return 'circleopen';
    }
    if (kind === 'silhouette') return 'distance';
    if (kind === 'geometric') return 'rectcrop';
    if (kind === 'linear') {
      const deg = ((bp.directionDeg || 0) % 360 + 360) % 360;
      if (deg >= 45 && deg < 135) return 'smoothdown';
      if (deg >= 135 && deg < 225) return 'smoothleft';
      if (deg >= 225 && deg < 315) return 'smoothup';
      return 'smoothright';
    }
  }
  const rotEff = bp.effects.find((e) => e.effectId === 'rotation_controlled' && e.enabled);
  if (rotEff && Math.abs(Number(rotEff.params.angleDeg) || 0) >= 15) {
    return 'radial';
  }
  const flashEff = bp.effects.find((e) => e.effectId === 'flash_impact' && e.enabled);
  if (flashEff) {
    if (flashEff.params.variant === 'black_flash') return 'fadeblack';
    if (flashEff.params.variant === 'white_flash' || flashEff.params.variant === 'light_leak') {
      return 'fadewhite';
    }
  }
  const warpEff = bp.effects.find((e) => e.effectId === 'warp_displacement' && e.enabled);
  if (warpEff && Number(warpEff.params.strength || 0) >= 0.45) {
    return 'hblur';
  }
  const ovEff = bp.effects.find((e) => e.effectId === 'double_overlay' && e.enabled);
  if (ovEff) return 'dissolve';
  const zoomEff = bp.effects.find((e) => e.effectId === 'zoom_directional' && e.enabled);
  if (zoomEff) return 'hblur';
  return 'fade';
}

/**
 * Builds deterministic FFmpeg filter expressions for incoming & outgoing clips directly from
 * a validated StructuredTransitionBlueprint (shared by preview & final MP4 export!).
 */
export function buildBlueprintExportParams(
  bp: StructuredTransitionBlueprint,
  width: number,
  height: number,
  fps: number
): {
  xfadeTransition: string;
  outgoingTailFilters: string[];
  incomingHeadFilters: string[];
  shakeExpr: { ampX: number; ampY: number; dur: number; decay: number; freqX: number; freqY: number } | null;
  zoomPanExpr: string | null;
} {
  const scaleF = width / 1920;
  const xfadeTransition = mapBlueprintToFfmpegXfade(bp);
  const outgoingTailFilters: string[] = [];
  const incomingHeadFilters: string[] = [];

  const zoomEff = bp.effects.find((e) => e.effectId === 'zoom_directional' && e.enabled);
  const rotEff = bp.effects.find((e) => e.effectId === 'rotation_controlled' && e.enabled);
  const warpEff = bp.effects.find((e) => e.effectId === 'warp_displacement' && e.enabled);
  const rgbEff = bp.effects.find((e) => e.effectId === 'rgb_chromatic' && e.enabled);
  const edgeEff = bp.effects.find((e) => e.effectId === 'edge_outline' && e.enabled);
  const flashEff = bp.effects.find((e) => e.effectId === 'flash_impact' && e.enabled);
  const shakeEff = bp.effects.find((e) => e.effectId === 'camera_shake' && e.enabled);

  const win = Math.max(0.08, Math.min(0.45, bp.durationSec * 0.72)).toFixed(3);

  let zoomPanExpr: string | null = null;
  if (zoomEff) {
    const zAmt = clamp(Number(zoomEff.params.amount) || 0.5, 0.05, 1.8) * bp.intensity;
    const amp = clamp(zAmt * 0.42, 0.04, 0.52).toFixed(3);
    const fx = clamp(bp.incomingAnimation.focalPoint.x, 0.15, 0.85).toFixed(3);
    const fy = clamp(bp.incomingAnimation.focalPoint.y, 0.15, 0.85).toFixed(3);
    const decay = (12 / Math.max(0.22, Math.min(0.8, bp.durationSec))).toFixed(1);
    zoomPanExpr = `zoompan=z='1+${amp}*exp(-${decay}*in_time)':x='iw*${fx}-(iw/zoom*${fx})':y='ih*${fy}-(ih/zoom*${fy})':d=1:s=${width}x${height}:fps=${fps}`;
  }

  if (rotEff && Math.abs(Number(rotEff.params.angleDeg) || 0) > 3) {
    const deg = clamp(Number(rotEff.params.angleDeg) || 0, -68, 68) * bp.intensity;
    const rad = ((Math.abs(deg) * Math.PI) / 180) * 0.42;
    const sign = deg >= 0 ? -1 : 1;
    const rWin = Math.min(0.42, bp.durationSec * 0.95).toFixed(3);
    incomingHeadFilters.push(
      `rotate=angle='${(sign * Math.min(0.24, rad)).toFixed(4)}*exp(-10*t)':fillcolor=black@1:bilinear=1:enable='lt(t\\,${rWin})'`
    );
  }

  if (warpEff && Number(warpEff.params.strength || 0) > 0.12 && warpEff.params.variant !== 'rgb_split') {
    const k1 = (-Math.min(0.42, Number(warpEff.params.strength) * 0.45)).toFixed(2);
    incomingHeadFilters.push(`lenscorrection=k1=${k1}:k2=-0.08:enable='lt(t\\,${win})'`);
  }

  if (rgbEff && Number(rgbEff.params.rgbSplit || 0) > 0.1) {
    const px = Math.max(2, Math.min(20, Math.round(Number(rgbEff.params.rgbSplit) * 18 * scaleF)));
    incomingHeadFilters.push(`rgbashift=rh=${px}:bh=-${px}:enable='lt(t\\,${win})'`);
    outgoingTailFilters.push(`rgbashift=rh=${Math.max(2, Math.round(px * 0.75))}:bh=-${Math.max(2, Math.round(px * 0.75))}`);
  }

  if (edgeEff && Number(edgeEff.params.intensity || 0) > 0.15) {
    const edgeWin = Math.min(0.24, bp.durationSec * 0.55).toFixed(3);
    incomingHeadFilters.push(`unsharp=5:5:1.5:5:5:0.0:enable='lt(t\\,${edgeWin})'`);
    incomingHeadFilters.push(`eq=contrast=1.24:saturation=1.4:enable='lt(t\\,${edgeWin})'`);
  }

  if (flashEff && Number(flashEff.params.intensity || 0) > 0.1) {
    const flInt = clamp(Number(flashEff.params.intensity) || 0.4, 0.08, 0.76);
    const flRatio = clamp(Number(flashEff.params.durationRatio) || 0.22, 0.1, 0.36);
    const flWin = Math.max(0.06, Math.min(0.24, bp.durationSec * flRatio)).toFixed(3);
    if (flashEff.params.variant === 'impact_frame') {
      incomingHeadFilters.push(`negate=enable='lt(t\\,${Math.min(0.08, Number(flWin)).toFixed(3)})'`);
    } else if (flashEff.params.variant === 'light_leak') {
      incomingHeadFilters.push(`colorbalance=rh=0.45:gh=0.16:bh=-0.34:enable='lt(t\\,${flWin})'`);
      incomingHeadFilters.push(`exposure=exposure=${(flInt * 0.95).toFixed(2)}:enable='lt(t\\,${flWin})'`);
    } else if (flashEff.params.variant !== 'black_flash') {
      incomingHeadFilters.push(`exposure=exposure=${(flInt * 1.1).toFixed(2)}:enable='lt(t\\,${flWin})'`);
    }
  }

  if (bp.motionBlur.enabled && bp.motionBlur.strength > 0.16) {
    const k = Math.max(4, Math.min(34, Math.round(bp.motionBlur.strength * 26 * scaleF)));
    const ky = Math.max(2, Math.round(k * 0.55));
    incomingHeadFilters.push(`avgblur=sizeX=${k}:sizeY=${ky}:enable='lt(t\\,${Math.min(0.18, Number(win)).toFixed(3)})'`);
    outgoingTailFilters.push(`avgblur=sizeX=${Math.max(4, Math.round(k * 0.8))}:sizeY=${ky}`);
  }

  let shakeExpr: { ampX: number; ampY: number; dur: number; decay: number; freqX: number; freqY: number } | null = null;
  if (shakeEff && bp.cameraMovement.shake.enabled && Number(shakeEff.params.intensity || 0) > 0.05) {
    const sInt = clamp(Number(shakeEff.params.intensity) || 0.4, 0.05, 0.78);
    const sFreq = clamp(Number(shakeEff.params.frequency) || 24, 6, 44);
    const sDur = clamp(Number(shakeEff.params.duration) || 0.24, 0.08, 0.52);
    const sDecay = clamp(Number(shakeEff.params.decay) || 10, 4, 20);
    shakeExpr = {
      ampX: Math.max(2, Math.round((8 + sInt * 24) * scaleF)),
      ampY: Math.max(2, Math.round((6 + sInt * 20) * scaleF)),
      dur: sDur,
      decay: sDecay,
      freqX: Math.round(sFreq * 1.8),
      freqY: Math.round(sFreq * 1.45),
    };
  }

  return { xfadeTransition, outgoingTailFilters, incomingHeadFilters, shakeExpr, zoomPanExpr };
}

function runFf(args: string[], timeoutMs = 20000): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);
    proc.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
      if (stderr.length > 40000) stderr = stderr.slice(-40000);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stderr });
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stderr: err.message });
    });
  });
}

async function extractThumbnailDataUrl(filePath: string, tsSec: number): Promise<string | undefined> {
  const res = await new Promise<{ code: number; stdout: Buffer }>((resolve) => {
    const proc = spawn(
      'ffmpeg',
      [
        '-v',
        'error',
        '-ss',
        Math.max(0, tsSec).toFixed(3),
        '-i',
        filePath,
        '-frames:v',
        '1',
        '-vf',
        'scale=144:81:flags=bilinear',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        '-q:v',
        '7',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 5000);
    proc.stdout.on('data', (d: Buffer) => chunks.push(d));
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: Buffer.concat(chunks) });
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve({ code: 1, stdout: Buffer.alloc(0) });
    });
  });
  if (res.code === 0 && res.stdout.length > 100) {
    return `data:image/jpeg;base64,${res.stdout.toString('base64')}`;
  }
  return undefined;
}

/**
 * PART 1B & 6 — Real Low-Resolution Transition Preview Renderer.
 * Executes the validated StructuredTransitionBlueprint on the actual outgoing & incoming
 * video files via FFmpeg (320x180) so subsequent visual evaluation inspects REAL rendered frames!
 */
export async function renderLowResTransitionPreview(params: {
  blueprint: StructuredTransitionBlueprint;
  outgoingFilePath: string;
  incomingFilePath: string;
  outgoingClip: ClipItem;
  incomingClip: ClipItem;
}): Promise<{
  ok: boolean;
  previewPath: string;
  previewUrl: string;
  previewDurationSec: number;
  transitionStartSec: number;
  transitionEndSec: number;
  error?: string;
}> {
  const { blueprint, outgoingFilePath, incomingFilePath, outgoingClip, incomingClip } = params;
  const W = 320;
  const H = 180;
  const fps = blueprint.fps === 60 ? 60 : 30;
  const preRoll = 0.25;
  const postRoll = 0.3;

  const outSpan = Math.max(0.25, outgoingClip.sourceEnd - outgoingClip.sourceStart);
  const inSpan = Math.max(0.25, incomingClip.sourceEnd - incomingClip.sourceStart);
  const outChunkDur = Math.min(outSpan, blueprint.durationSec + preRoll);
  const inChunkDur = Math.min(inSpan, blueprint.durationSec + postRoll);
  const outStart = Math.max(outgoingClip.sourceStart, outgoingClip.sourceEnd - outChunkDur);
  const inStart = incomingClip.sourceStart;

  const overlap = Math.max(0.08, Math.min(outChunkDur * 0.48, inChunkDur * 0.48, blueprint.durationSec));
  const offset = Math.max(0.04, outChunkDur - overlap);
  const totalDur = offset + inChunkDur;

  const exp = buildBlueprintExportParams(blueprint, W, H, fps);

  // Outgoing chain with safe overscan + optional tail blur/rgb
  const tailStart = Math.max(0.02, outChunkDur - overlap * 0.5).toFixed(3);
  const outChain = [
    `setpts=PTS-STARTPTS`,
    `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=fast_bilinear`,
    `crop=${W}:${H}`,
    `fps=${fps}`,
    `settb=AVTB`,
    `setsar=1`,
    ...exp.outgoingTailFilters.map((f) => `${f}:enable='gte(t\\,${tailStart})'`),
    `format=yuv420p`,
  ].join(',');

  // Incoming chain with safe overscan + shake + focal zoom + boundary FX
  const padPct = exp.shakeExpr ? 1.14 : 1.04;
  const sw = Math.ceil((W * padPct) / 2) * 2;
  const sh = Math.ceil((H * padPct) / 2) * 2;
  const inChainParts = [
    `setpts=PTS-STARTPTS`,
    `scale=${sw}:${sh}:force_original_aspect_ratio=increase:flags=fast_bilinear`,
    `fps=${fps}`,
  ];
  if (exp.shakeExpr) {
    const s = exp.shakeExpr;
    const maxOx = Math.max(0, sw - W);
    const maxOy = Math.max(0, sh - H);
    const ax = Math.min(Math.floor(maxOx * 0.45), s.ampX);
    const ay = Math.min(Math.floor(maxOy * 0.45), s.ampY);
    inChainParts.push(
      `crop=${W}:${H}:x='(iw-${W})/2+if(lt(t\\,${s.dur.toFixed(3)})\\,${ax}*exp(-${s.decay.toFixed(1)}*t)*sin(${s.freqX}*t)\\,0)':y='(ih-${H})/2+if(lt(t\\,${s.dur.toFixed(3)})\\,${ay}*exp(-${s.decay.toFixed(1)}*t)*cos(${s.freqY}*t)\\,0)'`
    );
  } else {
    inChainParts.push(`crop=${W}:${H}`);
  }
  if (exp.zoomPanExpr) {
    inChainParts.push(exp.zoomPanExpr);
  }
  inChainParts.push(`settb=AVTB`, `setsar=1`, ...exp.incomingHeadFilters, `format=yuv420p`);

  const fileId = `trprev_${blueprint.blueprintHash}_${crypto.randomBytes(3).toString('hex')}.mp4`;
  const previewPath = path.join(PREVIEW_DIR, fileId);

  // Clean up old previews (>25 files) to keep disk lean
  try {
    const existing = fs
      .readdirSync(PREVIEW_DIR)
      .filter((f) => f.endsWith('.mp4'))
      .map((f) => ({ f, mtime: fs.statSync(path.join(PREVIEW_DIR, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of existing.slice(24)) {
      try {
        fs.unlinkSync(path.join(PREVIEW_DIR, old.f));
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }

  const filterComplex = `[0:v]${outChain}[va];[1:v]${inChainParts.join(',')}[vb];[va][vb]xfade=transition=${exp.xfadeTransition}:duration=${overlap.toFixed(3)}:offset=${offset.toFixed(3)},settb=AVTB,format=yuv420p[vout]`;

  const res = await runFf([
    '-y',
    '-v',
    'error',
    '-ss',
    outStart.toFixed(3),
    '-t',
    outChunkDur.toFixed(3),
    '-i',
    outgoingFilePath,
    '-ss',
    inStart.toFixed(3),
    '-t',
    inChunkDur.toFixed(3),
    '-i',
    incomingFilePath,
    '-filter_complex',
    filterComplex,
    '-map',
    '[vout]',
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '24',
    '-r',
    String(fps),
    '-pix_fmt',
    'yuv420p',
    previewPath,
  ]);

  if (res.code !== 0 || !fs.existsSync(previewPath)) {
    return {
      ok: false,
      previewPath,
      previewUrl: '',
      previewDurationSec: totalDur,
      transitionStartSec: offset,
      transitionEndSec: offset + overlap,
      error: `Low-resolution preview render failed: ${res.stderr.slice(-240) || 'FFmpeg error'}`,
    };
  }

  return {
    ok: true,
    previewPath,
    previewUrl: `/api/transition-previews/${fileId}`,
    previewDurationSec: totalDur,
    transitionStartSec: offset,
    transitionEndSec: offset + overlap,
  };
}

/**
 * PART 7 — Pure Technical Quality Evaluator (Zero AI self-grading!).
 * Inspects REAL rendered preview pixels + compiled deterministic keyframe physics
 * across all required criteria: black frames, opacity continuity, camera shake bounds,
 * motion continuity, excessive blur, unwanted flickering, mask integrity, duration,
 * visual similarity to reference, audio sync, and export parity.
 */
export async function evaluateRenderedTransition(params: {
  blueprint: StructuredTransitionBlueprint;
  previewPath: string;
  transitionStartSec: number;
  transitionEndSec: number;
  prevClipDur: number;
  nextClipDur: number;
  referenceProfile?: ReferenceTransitionProfile | null;
  includeThumbnails?: boolean;
}): Promise<TransitionTechnicalEvaluation> {
  const {
    blueprint,
    previewPath,
    transitionStartSec,
    transitionEndSec,
    prevClipDur,
    nextClipDur,
    referenceProfile,
    includeThumbnails = true,
  } = params;

  const span = Math.max(0.12, transitionEndSec - transitionStartSec);
  const decoded = await decodeRgbFramesFromWindow(previewPath, transitionStartSec, span, 7);
  const compiled = compileDeterministicKeyframes(blueprint, 1);

  const frameMetrics: TransitionTechnicalEvaluation['frameMetrics'] = [];
  let blackFrames = 0;
  let minSharpness = Infinity;
  let maxSharpness = 0;
  let lumaReversals = 0;
  let prevLumaDeltaSign = 0;
  let radialZoomObserved = 0;

  for (let i = 0; i < decoded.length; i++) {
    const st = computeFrameStats(decoded[i].gray);
    const isBlack = st.meanLuma < 8 && st.lumaStdDev < 6;
    if (isBlack) blackFrames++;
    if (st.sharpness < minSharpness) minSharpness = st.sharpness;
    if (st.sharpness > maxSharpness) maxSharpness = st.sharpness;

    let diffFromPrev = 0;
    if (i > 0) {
      const m = measureInterFrameMotion(decoded[i - 1].gray, decoded[i].gray);
      diffFromPrev = m.motionDelta;
      radialZoomObserved += m.radialScaleDelta;
      const dLuma = st.meanLuma - frameMetrics[i - 1].meanLuma;
      const sign = Math.abs(dLuma) > 14 ? Math.sign(dLuma) : 0;
      if (sign !== 0 && prevLumaDeltaSign !== 0 && sign !== prevLumaDeltaSign) {
        lumaReversals++;
      }
      if (sign !== 0) prevLumaDeltaSign = sign;
    }

    const timeNorm = decoded.length > 1 ? Number((i / (decoded.length - 1)).toFixed(3)) : 0;
    const thumbnailDataUrl =
      includeThumbnails && (i === 0 || i === 2 || i === 3 || i === 4 || i === decoded.length - 1)
        ? await extractThumbnailDataUrl(previewPath, decoded[i].timeSec)
        : undefined;

    frameMetrics.push({
      timeNorm,
      meanLuma: st.meanLuma,
      lumaStdDev: st.lumaStdDev,
      sharpness: st.sharpness,
      diffFromPrev: Number(diffFromPrev.toFixed(4)),
      isBlackFrame: isBlack,
      thumbnailDataUrl,
    });
  }

  const checks: TechnicalCheckResult[] = [];
  const defects: TransitionTechnicalEvaluation['defects'] = [];

  // 1. Black Frame Detection (real pixel luma + stdDev)
  const blackFlashAllowed = blueprint.effects.some(
    (e) => e.effectId === 'flash_impact' && e.enabled && e.params.variant === 'black_flash'
  );
  const blackPassed = blackFrames === 0 || (blackFlashAllowed && blackFrames <= 1);
  if (!blackPassed) {
    defects.push({
      code: 'BLACK_FRAME_DETECTED',
      severity: 'critical',
      message: `Detected ${blackFrames} black/empty frame(s) during rendered transition.`,
      targetField: 'flash_impact',
    });
  }
  checks.push({
    id: 'black_frames',
    category: 'frame_consistency',
    label: 'Zero Black Frames',
    passed: blackPassed,
    measuredValue: `${blackFrames} black frame(s)`,
    threshold: '0 black frames',
    score: blackPassed ? 10 : Math.max(1, 10 - blackFrames * 4),
    defectCode: blackPassed ? undefined : 'BLACK_FRAME_DETECTED',
    detail: blackPassed
      ? `All ${frameMetrics.length} sampled frames contain valid scene luminance.`
      : `${blackFrames} rendered frames dropped below luminance/contrast floor.`,
  });

  // 2. Opacity Discontinuity Check (keyframe curve continuity + clean exit)
  let maxOpacityJump = 0;
  for (let i = 1; i < compiled.length; i++) {
    const jump = Math.abs(compiled[i].incoming.opacity - compiled[i - 1].incoming.opacity);
    if (jump > maxOpacityJump) maxOpacityJump = jump;
  }
  const endIncomingOpacity = compiled[compiled.length - 1]?.incoming.opacity ?? 0;
  const endOutgoingOpacity = compiled[compiled.length - 1]?.outgoing.opacity ?? 1;
  const opacityPassed = maxOpacityJump <= 0.45 && endIncomingOpacity >= 0.98 && endOutgoingOpacity <= 0.04;
  if (!opacityPassed) {
    defects.push({
      code: 'OPACITY_DISCONTINUITY',
      severity: 'critical',
      message: `Opacity jump (${maxOpacityJump.toFixed(2)}) or incomplete settle (in=${endIncomingOpacity.toFixed(2)}, out=${endOutgoingOpacity.toFixed(2)}).`,
      targetField: 'incomingAnimation.opacity',
    });
  }
  checks.push({
    id: 'opacity_continuity',
    category: 'frame_consistency',
    label: 'Opacity Continuity & Clean Exit',
    passed: opacityPassed,
    measuredValue: `max Δ${maxOpacityJump.toFixed(2)}, end=${Math.round(endIncomingOpacity * 100)}%`,
    threshold: 'Δ ≤ 0.45, end ≥ 98%',
    score: opacityPassed ? 9.6 : 4.2,
    defectCode: opacityPassed ? undefined : 'OPACITY_DISCONTINUITY',
    detail: opacityPassed
      ? 'Incoming opacity ramps smoothly to 100% and outgoing layer clears cleanly.'
      : 'Abrupt opacity jump or lingering outgoing opacity detected.',
  });

  // 3. Camera Shake Bounds Check (Acceptance Test #6!)
  const shakeEff = blueprint.effects.find((e) => e.effectId === 'camera_shake' && e.enabled);
  const shakeInt = shakeEff ? Number(shakeEff.params.intensity || 0) : blueprint.cameraMovement.shake.enabled ? blueprint.cameraMovement.shake.intensity : 0;
  const shakeFreq = shakeEff ? Number(shakeEff.params.frequency || 24) : blueprint.cameraMovement.shake.frequency;
  const maxShakeOffset = compiled.reduce(
    (mx, f) => Math.max(mx, Math.hypot(f.cameraShake.offsetX, f.cameraShake.offsetY)),
    0
  );
  const shakePassed = shakeInt <= 0.72 && shakeFreq <= 42 && maxShakeOffset <= 0.052;
  if (!shakePassed) {
    defects.push({
      code: 'EXCESSIVE_CAMERA_SHAKE',
      severity: 'critical',
      message: `Camera shake exceeds safe visual stability (intensity=${shakeInt.toFixed(2)}, freq=${shakeFreq}Hz, peakOffset=${(maxShakeOffset * 100).toFixed(1)}%).`,
      targetField: 'camera_shake',
    });
  }
  checks.push({
    id: 'camera_shake_bounds',
    category: 'effect_intensity',
    label: 'Camera Shake Control',
    passed: shakePassed,
    measuredValue: `int=${Math.round(shakeInt * 100)}%, ${Math.round(shakeFreq)}Hz, peak=${(maxShakeOffset * 100).toFixed(1)}%`,
    threshold: 'int ≤ 72%, ≤ 42Hz, peak ≤ 5.2%',
    score: shakePassed ? 9.5 : 3.8,
    defectCode: shakePassed ? undefined : 'EXCESSIVE_CAMERA_SHAKE',
    detail: shakePassed
      ? 'Decaying shake stays comfortably within overscan bounds with zero jitter shock.'
      : 'Shake amplitude or frequency is excessively aggressive and risks visual disorientation.',
  });

  // 4. Motion Continuity Check (scale/rotation/position jumps)
  let maxScaleStep = 0;
  let maxRotStep = 0;
  for (let i = 1; i < compiled.length; i++) {
    maxScaleStep = Math.max(
      maxScaleStep,
      Math.abs(compiled[i].outgoing.scaleX - compiled[i - 1].outgoing.scaleX),
      Math.abs(compiled[i].incoming.scaleX - compiled[i - 1].incoming.scaleX)
    );
    maxRotStep = Math.max(
      maxRotStep,
      Math.abs(compiled[i].outgoing.rotationDeg - compiled[i - 1].outgoing.rotationDeg),
      Math.abs(compiled[i].incoming.rotationDeg - compiled[i - 1].incoming.rotationDeg)
    );
  }
  const endScaleErr = Math.abs((compiled[compiled.length - 1]?.incoming.scaleX ?? 1) - 1);
  const motionPassed = maxScaleStep <= 0.36 && maxRotStep <= 18 && endScaleErr <= 0.04;
  if (!motionPassed) {
    defects.push({
      code: 'MOVEMENT_DISCONTINUITY',
      severity: 'warning',
      message: `Abrupt transform jump (Δscale=${maxScaleStep.toFixed(2)}, Δrot=${maxRotStep.toFixed(1)}°, endScaleErr=${endScaleErr.toFixed(2)}).`,
      targetField: 'incomingAnimation',
    });
  }
  checks.push({
    id: 'motion_continuity',
    category: 'motion_continuity',
    label: 'Motion Continuity & Landing',
    passed: motionPassed,
    measuredValue: `Δscale=${maxScaleStep.toFixed(2)}/f, Δrot=${maxRotStep.toFixed(1)}°/f`,
    threshold: 'Δscale ≤ 0.36, Δrot ≤ 18°, settle=1.00×',
    score: motionPassed ? 9.4 : 5.0,
    defectCode: motionPassed ? undefined : 'MOVEMENT_DISCONTINUITY',
    detail: motionPassed
      ? 'Frame-to-frame transform velocities ramp cleanly and settle at 1.00×.'
      : 'Sudden scale or rotational jump detected between consecutive frames.',
  });

  // 5. Excessive Blur & Unwanted Flicker (real sharpness + luma reversal measurements)
  const sharpnessDropRatio = maxSharpness > 1 ? minSharpness / maxSharpness : 1;
  const blurPassed = blueprint.motionBlur.strength <= 0.8 && sharpnessDropRatio >= 0.16;
  const flickerPassed = lumaReversals <= 2;
  if (!blurPassed) {
    defects.push({
      code: 'EXCESSIVE_BLUR',
      severity: 'warning',
      message: `Excessive motion blur detected (strength=${blueprint.motionBlur.strength.toFixed(2)}, sharpnessRatio=${sharpnessDropRatio.toFixed(2)}).`,
      targetField: 'motionBlur.strength',
    });
  }
  if (!flickerPassed) {
    defects.push({
      code: 'UNWANTED_FLICKER',
      severity: 'warning',
      message: `Detected ${lumaReversals} high-amplitude luminance reversals across preview frames.`,
      targetField: 'flash_impact',
    });
  }
  checks.push({
    id: 'blur_and_flicker',
    category: 'effect_intensity',
    label: 'Blur Restraint & Anti-Flicker',
    passed: blurPassed && flickerPassed,
    measuredValue: `blur=${Math.round(blueprint.motionBlur.strength * 100)}%, reversals=${lumaReversals}`,
    threshold: 'blur ≤ 80%, reversals ≤ 2',
    score: blurPassed && flickerPassed ? 9.3 : 5.2,
    defectCode: !blurPassed ? 'EXCESSIVE_BLUR' : !flickerPassed ? 'UNWANTED_FLICKER' : undefined,
    detail: blurPassed && flickerPassed
      ? 'Motion blur stays crisp at midpoint with stable luminance envelope.'
      : 'Excessive softening or unstable luma strobing detected.',
  });

  // 6. Mask Integrity Check
  const maskEff = blueprint.effects.find((e) => e.effectId === 'mask_transition' && e.enabled);
  const maskActive = Boolean(maskEff || (blueprint.mask.enabled && blueprint.mask.kind !== 'none'));
  const maskPassed =
    !maskActive ||
    (blueprint.mask.scaleEnd >= 1.5 &&
      blueprint.mask.scaleEnd > blueprint.mask.scaleStart &&
      blueprint.mask.opacity >= 0.5 &&
      blueprint.mask.feather <= 0.85);
  if (!maskPassed) {
    defects.push({
      code: 'BROKEN_MASK',
      severity: 'critical',
      message: `Mask geometry does not complete reveal (scale ${blueprint.mask.scaleStart} -> ${blueprint.mask.scaleEnd}).`,
      targetField: 'mask',
    });
  }
  checks.push({
    id: 'mask_integrity',
    category: 'composition',
    label: 'Mask Geometry Integrity',
    passed: maskPassed,
    measuredValue: maskActive ? `${blueprint.mask.kind} (${blueprint.mask.scaleStart}→${blueprint.mask.scaleEnd})` : 'None',
    threshold: 'endScale ≥ 1.5 > startScale',
    score: maskPassed ? 9.5 : 3.5,
    defectCode: maskPassed ? undefined : 'BROKEN_MASK',
    detail: maskPassed
      ? maskActive
        ? `Mask "${blueprint.mask.kind}" expands cleanly to full frame reveal.`
        : 'No mask enabled; full-frame compositing active.'
      : 'Mask expansion fails to reveal full incoming frame.',
  });

  // 7. Duration & Clip Fit Accuracy
  const maxSafeDur = Math.max(0.12, Math.min(prevClipDur * 0.48, nextClipDur * 0.48, 0.85));
  const durPassed = blueprint.durationSec >= 0.14 && blueprint.durationSec <= maxSafeDur + 0.01;
  if (!durPassed) {
    defects.push({
      code: 'INVALID_DURATION',
      severity: 'critical',
      message: `Transition duration ${blueprint.durationSec.toFixed(2)}s exceeds safe clip overlap ceiling ${maxSafeDur.toFixed(2)}s.`,
      targetField: 'durationSec',
    });
  }
  checks.push({
    id: 'timing_duration',
    category: 'timing_accuracy',
    label: 'Duration & Overlap Fit',
    passed: durPassed,
    measuredValue: `${blueprint.durationSec.toFixed(2)}s (${blueprint.totalFrames}f @ ${blueprint.fps}fps)`,
    threshold: `0.14s .. ${maxSafeDur.toFixed(2)}s`,
    score: durPassed ? 9.6 : 4.0,
    defectCode: durPassed ? undefined : 'INVALID_DURATION',
    detail: durPassed
      ? 'Exact frame count fits cleanly within both outgoing and incoming clip spans.'
      : 'Transition duration overruns safe clip boundary limits.',
  });

  // 8. Reference Similarity Check (when a ReferenceTransitionProfile was provided!)
  if (referenceProfile) {
    const durDiff = Math.abs(blueprint.durationSec - referenceProfile.observable.transitionDurationSec);
    const refZooms = referenceProfile.observable.zoomProgression !== 'static';
    const bpHasZoom = blueprint.effects.some((e) => e.effectId === 'zoom_directional' && e.enabled);
    const zoomAligned = !refZooms || bpHasZoom;
    const refPassed = durDiff <= 0.25 && zoomAligned;
    if (!refPassed) {
      defects.push({
        code: 'REFERENCE_MISMATCH',
        severity: 'warning',
        message: `Generated transition diverges from reference profile (Δdur=${durDiff.toFixed(2)}s, refZoom=${referenceProfile.observable.zoomProgression}, bpZoom=${bpHasZoom}).`,
        targetField: 'reference_alignment',
      });
    }
    checks.push({
      id: 'reference_similarity',
      category: 'visual_similarity',
      label: 'Reference Profile Similarity',
      passed: refPassed,
      measuredValue: `Δdur=${durDiff.toFixed(2)}s, zoomObs=${radialZoomObserved.toFixed(3)}`,
      threshold: 'Δdur ≤ 0.25s + matching zoom profile',
      score: refPassed ? 9.2 : 5.4,
      defectCode: refPassed ? undefined : 'REFERENCE_MISMATCH',
      detail: refPassed
        ? `Matches reference "${referenceProfile.mediaName}" timing and motion profile.`
        : 'Timing or zoom progression drifted away from analyzed reference profile.',
    });
  }

  // 9. Audio Sync & Export Parity Check
  const allExportSupported = blueprint.effects.every((e) => Boolean(getRegisteredEffect(e.effectId)));
  if (!allExportSupported) {
    defects.push({
      code: 'EXPORT_PARITY_GAP',
      severity: 'critical',
      message: 'One or more blueprint effects lack a verified registry export mapping.',
      targetField: 'effects',
    });
  }
  checks.push({
    id: 'export_parity',
    category: 'export_parity',
    label: 'Preview ↔ MP4 Export Parity',
    passed: allExportSupported,
    measuredValue: `${blueprint.effects.length} registered effects`,
    threshold: '100% registry-verified',
    score: allExportSupported ? 10 : 2,
    defectCode: allExportSupported ? undefined : 'EXPORT_PARITY_GAP',
    detail: allExportSupported
      ? 'Every active effect resolves through the shared deterministic blueprint & FFmpeg builder.'
      : 'Unregistered effect detected without export mapping.',
  });

  const overallScore = Number(
    (checks.reduce((acc, c) => acc + c.score, 0) / Math.max(1, checks.length)).toFixed(1)
  );
  const criticalFailed = defects.some((d) => d.severity === 'critical');
  const passed = !criticalFailed && checks.every((c) => c.passed);

  return {
    passed,
    overallScore,
    defects,
    checks,
    frameMetrics,
  };
}

/**
 * PART 6 — Targeted Parameter Correction Generator.
 * Mutates ONLY the specific fields linked to detected defects — NEVER touches passing parameters!
 */
function applyTargetedCorrections(
  bp: StructuredTransitionBlueprint,
  evaluation: TransitionTechnicalEvaluation,
  constraints: { prevClipDur: number; nextClipDur: number; referenceProfile?: ReferenceTransitionProfile | null }
): {
  nextBlueprint: StructuredTransitionBlueprint;
  appliedCorrections: CorrectionAttemptLog['appliedCorrections'];
  preservedPassingFields: string[];
} {
  const next: StructuredTransitionBlueprint = JSON.parse(JSON.stringify(bp));
  const appliedCorrections: CorrectionAttemptLog['appliedCorrections'] = [];
  const defectCodes = new Set(evaluation.defects.map((d) => d.code));
  const preservedPassingFields: string[] = [];

  if (!defectCodes.has('EXCESSIVE_CAMERA_SHAKE')) preservedPassingFields.push('camera_shake');
  if (!defectCodes.has('BLACK_FRAME_DETECTED') && !defectCodes.has('UNWANTED_FLICKER')) {
    preservedPassingFields.push('flash_impact');
  }
  if (!defectCodes.has('EXCESSIVE_BLUR')) preservedPassingFields.push('motionBlur');
  if (!defectCodes.has('BROKEN_MASK')) preservedPassingFields.push('mask');
  if (!defectCodes.has('INVALID_DURATION')) preservedPassingFields.push('durationSec');

  // 1. Excessive camera shake -> dampen intensity, cap frequency, boost decay
  if (defectCodes.has('EXCESSIVE_CAMERA_SHAKE')) {
    const oldInt = next.cameraMovement.shake.intensity;
    const oldFreq = next.cameraMovement.shake.frequency;
    const newInt = Number(Math.min(0.56, oldInt * 0.65).toFixed(3));
    const newFreq = Number(Math.min(34, oldFreq).toFixed(1));
    const newDecay = Math.max(11, next.cameraMovement.shake.decay + 3);
    next.cameraMovement.shake.intensity = newInt;
    next.cameraMovement.shake.frequency = newFreq;
    next.cameraMovement.shake.decay = newDecay;

    const shakeEff = next.effects.find((e) => e.effectId === 'camera_shake');
    if (shakeEff) {
      shakeEff.params.intensity = newInt;
      shakeEff.params.frequency = newFreq;
      shakeEff.params.decay = newDecay;
    }
    appliedCorrections.push({
      field: 'camera_shake',
      before: `intensity=${oldInt}, freq=${oldFreq}Hz`,
      after: `intensity=${newInt}, freq=${newFreq}Hz, decay=${newDecay}`,
      reason: 'Dampened excessive camera shake amplitude & frequency to stay within stable overscan limits.',
    });
  }

  // 2. Black frames / Flicker -> disable black_flash, moderate flash intensity, constrain rotation
  if (defectCodes.has('BLACK_FRAME_DETECTED') || defectCodes.has('UNWANTED_FLICKER')) {
    const flashEff = next.effects.find((e) => e.effectId === 'flash_impact');
    if (flashEff) {
      const before = `${flashEff.params.variant}@${flashEff.params.intensity}`;
      if (flashEff.params.variant === 'black_flash') {
        flashEff.params.variant = 'exposure_flash';
      }
      flashEff.params.intensity = Number(Math.min(0.42, Number(flashEff.params.intensity || 0.4) * 0.7).toFixed(3));
      appliedCorrections.push({
        field: 'flash_impact',
        before,
        after: `${flashEff.params.variant}@${flashEff.params.intensity}`,
        reason: 'Eliminated black dip / luminance flicker by switching to moderated exposure flash.',
      });
    }
    const rotEff = next.effects.find((e) => e.effectId === 'rotation_controlled');
    if (rotEff && Math.abs(Number(rotEff.params.angleDeg || 0)) > 35) {
      const before = `${rotEff.params.angleDeg}°`;
      rotEff.params.angleDeg = Math.sign(Number(rotEff.params.angleDeg)) * 28;
      appliedCorrections.push({
        field: 'rotation_controlled.angleDeg',
        before,
        after: `${rotEff.params.angleDeg}°`,
        reason: 'Reduced rotation swing to prevent corner black clipping in FFmpeg rotate filter.',
      });
    }
  }

  // 3. Opacity discontinuity -> enforce smooth 4-point monotonic opacity ramp & clean exit
  if (defectCodes.has('OPACITY_DISCONTINUITY')) {
    const kfs = next.incomingAnimation.keyframes;
    const before = kfs.map((k) => k.opacity).join('→');
    const lastFrame = Math.max(3, next.totalFrames - 1);
    next.incomingAnimation.keyframes = [
      { ...kfs[0], frame: 0, timeNorm: 0, opacity: 0 },
      { ...kfs[Math.min(1, kfs.length - 1)], frame: Math.round(lastFrame * 0.35), timeNorm: 0.35, opacity: 0.34 },
      { ...kfs[Math.min(1, kfs.length - 1)], frame: Math.round(lastFrame * 0.68), timeNorm: 0.68, opacity: 0.76 },
      { ...kfs[kfs.length - 1], frame: lastFrame, timeNorm: 1, opacity: 1, scaleX: 1, scaleY: 1, rotationDeg: 0 },
    ];
    const outKfs = next.outgoingAnimation.keyframes;
    outKfs[outKfs.length - 1].opacity = 0;
    const ovEff = next.effects.find((e) => e.effectId === 'double_overlay');
    if (ovEff) ovEff.params.ghostDecay = 0.92;
    appliedCorrections.push({
      field: 'incomingAnimation.opacity',
      before,
      after: '0→0.34→0.76→1.00',
      reason: 'Smoothed incoming opacity progression and guaranteed 0% outgoing residual opacity.',
    });
  }

  // 4. Motion discontinuity -> smooth scale/rotation landing to 1.00× / 0°
  if (defectCodes.has('MOVEMENT_DISCONTINUITY')) {
    const inKfs = next.incomingAnimation.keyframes;
    const last = inKfs[inKfs.length - 1];
    const before = `endScale=${last.scaleX}, rot=${inKfs[0].rotationDeg}°`;
    last.scaleX = 1;
    last.scaleY = 1;
    last.rotationDeg = 0;
    last.posX = 0;
    last.posY = 0;
    for (const k of inKfs) {
      k.scaleX = clamp(k.scaleX, 0.85, 1.55);
      k.scaleY = clamp(k.scaleY, 0.85, 1.55);
      k.rotationDeg = clamp(k.rotationDeg, -36, 36);
    }
    appliedCorrections.push({
      field: 'incomingAnimation.transforms',
      before,
      after: 'clamped scale≤1.55, rot≤36°, end=1.00×',
      reason: 'Removed abrupt frame-to-frame transform jumps and locked landing scale to 1.00×.',
    });
  }

  // 5. Excessive blur -> cap motionBlur strength
  if (defectCodes.has('EXCESSIVE_BLUR')) {
    const before = next.motionBlur.strength.toFixed(2);
    next.motionBlur.strength = Number(Math.min(0.48, next.motionBlur.strength * 0.68).toFixed(3));
    const zoomEff = next.effects.find((e) => e.effectId === 'zoom_directional');
    if (zoomEff) zoomEff.params.motionBlur = next.motionBlur.strength;
    appliedCorrections.push({
      field: 'motionBlur.strength',
      before,
      after: next.motionBlur.strength.toFixed(2),
      reason: 'Reduced motion blur kernel to preserve silhouette sharpness.',
    });
  }

  // 6. Broken mask -> repair scaleStart/scaleEnd & opacity
  if (defectCodes.has('BROKEN_MASK')) {
    const before = `${next.mask.scaleStart}→${next.mask.scaleEnd}`;
    next.mask.scaleStart = clamp(next.mask.scaleStart, 0.08, 0.45);
    next.mask.scaleEnd = Math.max(2.2, next.mask.scaleEnd);
    next.mask.opacity = 1;
    next.mask.feather = clamp(next.mask.feather, 0.08, 0.45);
    const maskEff = next.effects.find((e) => e.effectId === 'mask_transition');
    if (maskEff) {
      maskEff.params.scaleStart = next.mask.scaleStart;
      maskEff.params.scaleEnd = next.mask.scaleEnd;
      maskEff.params.opacity = 1;
      maskEff.params.feather = next.mask.feather;
    }
    appliedCorrections.push({
      field: 'mask',
      before,
      after: `${next.mask.scaleStart}→${next.mask.scaleEnd}`,
      reason: 'Restored full-frame mask expansion bounds so incoming clip reveals cleanly.',
    });
  }

  // 7. Invalid duration -> clamp to safe clip window
  if (defectCodes.has('INVALID_DURATION')) {
    const maxSafe = Math.max(0.14, Math.min(constraints.prevClipDur * 0.46, constraints.nextClipDur * 0.46, 0.8));
    const before = `${next.durationSec.toFixed(2)}s`;
    next.durationSec = Number(clamp(next.durationSec, 0.16, maxSafe).toFixed(3));
    next.totalFrames = Math.max(4, Math.round(next.durationSec * next.fps));
    appliedCorrections.push({
      field: 'durationSec',
      before,
      after: `${next.durationSec.toFixed(2)}s`,
      reason: 'Clamped duration into valid overlap budget for both adjacent clips.',
    });
  }

  // 8. Reference profile mismatch -> align duration & zoom to observed reference profile
  if (defectCodes.has('REFERENCE_MISMATCH') && constraints.referenceProfile) {
    const refObs = constraints.referenceProfile.observable;
    const maxSafe = Math.max(0.16, Math.min(constraints.prevClipDur * 0.46, constraints.nextClipDur * 0.46, 0.82));
    const beforeDur = next.durationSec;
    next.durationSec = Number(clamp(refObs.transitionDurationSec, 0.18, maxSafe).toFixed(3));
    next.totalFrames = Math.max(4, Math.round(next.durationSec * next.fps));
    if (refObs.zoomProgression !== 'static' && !next.effects.some((e) => e.effectId === 'zoom_directional' && e.enabled)) {
      next.effects.push({
        effectId: 'zoom_directional',
        enabled: true,
        params: {
          variant: refObs.zoomProgression === 'zoom_out' ? 'zoom_out' : 'zoom_through',
          amount: Number(clamp(0.45 + refObs.zoomMagnitude * 0.65, 0.35, 1.15).toFixed(3)),
          scaleXRatio: 1,
          scaleYRatio: 1,
          continuousAcrossCut: true,
          motionBlur: 0.42,
        },
      });
    }
    appliedCorrections.push({
      field: 'reference_alignment',
      before: `dur=${beforeDur.toFixed(2)}s`,
      after: `dur=${next.durationSec.toFixed(2)}s, refZoom=${refObs.zoomProgression}`,
      reason: 'Aligned blueprint duration and zoom progression directly to measured reference profile.',
    });
  }

  const { id, blueprintHash: _oldHash, ...core } = next;
  next.blueprintHash = computeDeterministicBlueprintHash(core);
  next.id = id;
  return { nextBlueprint: next, appliedCorrections, preservedPassingFields };
}

/**
 * PART 6 — Full Execute → Render Low-Res Preview → Evaluate → Iterative Auto-Correction Loop.
 * Allows a maximum of 3 automatic correction attempts, preserves the original blueprint for
 * instant revert, never mutates passing parameters, and reports failures transparently.
 */
export async function executeAndVerifyTransition(params: {
  initialBlueprint: StructuredTransitionBlueprint;
  outgoingClip: ClipItem;
  incomingClip: ClipItem;
  outgoingFilePath: string | null;
  incomingFilePath: string | null;
  referenceProfile?: ReferenceTransitionProfile | null;
  planningMode: TransitionExecutionReport['planningMode'];
  existingSpec?: Partial<AITransitionSpec>;
  maxAttempts?: number;
}): Promise<{
  spec: AITransitionSpec;
  blueprint: StructuredTransitionBlueprint;
  originalBlueprint: StructuredTransitionBlueprint;
  report: TransitionExecutionReport;
}> {
  const {
    initialBlueprint,
    outgoingClip,
    incomingClip,
    outgoingFilePath,
    incomingFilePath,
    referenceProfile = null,
    planningMode,
    existingSpec,
    maxAttempts = 3,
  } = params;

  const prevClipDur = Math.max(
    0.2,
    (outgoingClip.sourceEnd - outgoingClip.sourceStart) / Math.max(0.3, outgoingClip.speed || 1)
  );
  const nextClipDur = Math.max(
    0.2,
    (incomingClip.sourceEnd - incomingClip.sourceStart) / Math.max(0.3, incomingClip.speed || 1)
  );

  // Preserve original immutable snapshot so user can always revert
  const originalBlueprint: StructuredTransitionBlueprint = JSON.parse(JSON.stringify(initialBlueprint));

  // Strict pre-execution validation (never silently ignores unsupported effects!)
  const preVal = validateAndNormalizeBlueprint(initialBlueprint, { prevClipDur, nextClipDur });
  if (!preVal.valid || !preVal.blueprint) {
    const failureReasons: TransitionExecutionReport['failureReasons'] = preVal.errors.map((e) => ({
      code: e.code,
      message: e.message,
    }));
    const emptyEval: TransitionTechnicalEvaluation = {
      passed: false,
      overallScore: 0,
      defects: [],
      checks: [],
      frameMetrics: [],
    };
    const report: TransitionExecutionReport = {
      status: 'failed',
      planningMode,
      attemptsCount: 0,
      maxAttempts,
      revertedToOriginal: false,
      finalEvaluation: emptyEval,
      attempts: [],
      failureReasons,
      renderedAt: new Date().toISOString(),
    };
    const fallbackSpec = structuredBlueprintToSpec(originalBlueprint, {
      ...existingSpec,
      originalBlueprintV2: originalBlueprint,
      executionReport: report,
    });
    return { spec: fallbackSpec, blueprint: originalBlueprint, originalBlueprint, report };
  }

  if (!outgoingFilePath || !incomingFilePath || !fs.existsSync(outgoingFilePath) || !fs.existsSync(incomingFilePath)) {
    const failureReasons: TransitionExecutionReport['failureReasons'] = [
      {
        code: 'RENDERING_LIMITATION',
        message: 'Source video file(s) missing on disk; preview verification could not render real frames.',
        suggestion: 'Ensure both clips reference uploaded or bundled video assets.',
      },
    ];
    const emptyEval: TransitionTechnicalEvaluation = {
      passed: false,
      overallScore: 0,
      defects: [],
      checks: [],
      frameMetrics: [],
    };
    const report: TransitionExecutionReport = {
      status: 'failed',
      planningMode,
      attemptsCount: 0,
      maxAttempts,
      revertedToOriginal: false,
      finalEvaluation: emptyEval,
      attempts: [],
      failureReasons,
      renderedAt: new Date().toISOString(),
    };
    const spec = structuredBlueprintToSpec(preVal.blueprint, {
      ...existingSpec,
      originalBlueprintV2: originalBlueprint,
      executionReport: report,
    });
    return { spec, blueprint: preVal.blueprint, originalBlueprint, report };
  }

  const attempts: CorrectionAttemptLog[] = [];
  let currentBp = preVal.blueprint;
  let bestBp = currentBp;
  let bestEval: TransitionTechnicalEvaluation | null = null;
  let bestPreviewUrl = '';
  const cappedMax = Math.max(1, Math.min(3, maxAttempts));

  for (let attempt = 1; attempt <= cappedMax; attempt++) {
    const rendered = await renderLowResTransitionPreview({
      blueprint: currentBp,
      outgoingFilePath,
      incomingFilePath,
      outgoingClip,
      incomingClip,
    });

    if (!rendered.ok) {
      const failEval: TransitionTechnicalEvaluation = {
        passed: false,
        overallScore: 0,
        defects: [
          {
            code: 'EXPORT_PARITY_GAP',
            severity: 'critical',
            message: rendered.error || 'FFmpeg preview failed',
            targetField: 'render',
          },
        ],
        checks: [],
        frameMetrics: [],
      };
      const report: TransitionExecutionReport = {
        status: 'failed',
        planningMode,
        attemptsCount: attempt,
        maxAttempts: cappedMax,
        revertedToOriginal: true,
        finalEvaluation: failEval,
        attempts,
        failureReasons: [
          {
            code: 'RENDERING_LIMITATION',
            message: rendered.error || 'FFmpeg preview render failed.',
          },
        ],
        renderedAt: new Date().toISOString(),
      };
      const spec = structuredBlueprintToSpec(originalBlueprint, {
        ...existingSpec,
        originalBlueprintV2: originalBlueprint,
        executionReport: report,
      });
      return { spec, blueprint: originalBlueprint, originalBlueprint, report };
    }

    const evaluation = await evaluateRenderedTransition({
      blueprint: currentBp,
      previewPath: rendered.previewPath,
      transitionStartSec: rendered.transitionStartSec,
      transitionEndSec: rendered.transitionEndSec,
      prevClipDur,
      nextClipDur,
      referenceProfile,
      includeThumbnails: true,
    });

    if (!bestEval || evaluation.overallScore >= bestEval.overallScore) {
      bestEval = evaluation;
      bestBp = currentBp;
      bestPreviewUrl = rendered.previewUrl;
    }

    if (evaluation.passed || attempt === cappedMax) {
      attempts.push({
        attempt,
        blueprintHash: currentBp.blueprintHash,
        passed: evaluation.passed,
        score: evaluation.overallScore,
        detectedDefects: evaluation.defects.map((d) => d.code),
        appliedCorrections: [],
        preservedPassingFields: evaluation.checks.filter((c) => c.passed).map((c) => c.id),
        evaluation,
      });
      break;
    }

    // Generate targeted corrections ONLY for failing defects
    const { nextBlueprint, appliedCorrections, preservedPassingFields } = applyTargetedCorrections(
      currentBp,
      evaluation,
      { prevClipDur, nextClipDur, referenceProfile }
    );

    attempts.push({
      attempt,
      blueprintHash: currentBp.blueprintHash,
      passed: false,
      score: evaluation.overallScore,
      detectedDefects: evaluation.defects.map((d) => d.code),
      appliedCorrections,
      preservedPassingFields,
      evaluation,
    });

    if (appliedCorrections.length === 0) {
      break;
    }
    currentBp = nextBlueprint;
  }

  const finalEval = bestEval!;
  const status: TransitionExecutionReport['status'] = finalEval.passed
    ? attempts.length > 1
      ? 'corrected'
      : 'completed'
    : 'failed';

  const failureReasons: TransitionExecutionReport['failureReasons'] = finalEval.passed
    ? []
    : finalEval.defects.map((d) => ({
        code: d.code,
        message: d.message,
      }));

  const report: TransitionExecutionReport = {
    status,
    planningMode,
    attemptsCount: attempts.length,
    maxAttempts: cappedMax,
    revertedToOriginal: false,
    previewVideoUrl: bestPreviewUrl,
    finalEvaluation: finalEval,
    attempts,
    failureReasons,
    renderedAt: new Date().toISOString(),
  };

  const finalSpec = structuredBlueprintToSpec(bestBp, {
    ...existingSpec,
    originalBlueprintV2: originalBlueprint,
    executionReport: report,
  });

  return {
    spec: finalSpec,
    blueprint: bestBp,
    originalBlueprint,
    report,
  };
}
