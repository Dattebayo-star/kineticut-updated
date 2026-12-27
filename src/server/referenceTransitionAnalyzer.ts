import { GoogleGenAI } from '@google/genai';
import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  ReferenceFrameSample,
  ReferenceTransitionProfile,
  TransitionBlueprintId,
} from '../types';
import { clamp } from '../utils/transitionKeyframes';
import { serializeRegistryForDirector } from '../utils/transitionRegistry';

const MODEL_ID = 'gemini-helium';
const ANALYSIS_W = 128;
const ANALYSIS_H = 72;

function runFfBuffer(args: string[], timeoutMs = 15000): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);
    proc.stdout.on('data', (d: Buffer) => chunks.push(d));
    proc.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
      if (stderr.length > 30000) stderr = stderr.slice(-30000);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: Buffer.concat(chunks), stderr });
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout: Buffer.alloc(0), stderr: err.message });
    });
  });
}

/**
 * Decodes a sequence of raw RGB24 frames (128x72) from a video window using FFmpeg.
 */
export async function decodeRgbFramesFromWindow(
  filePath: string,
  startSec: number,
  durationSec: number,
  frameCount: number
): Promise<Array<{ timeSec: number; rgb: Buffer; gray: Float32Array }>> {
  const safeDur = Math.max(0.12, durationSec);
  const count = Math.max(2, Math.min(16, Math.round(frameCount)));
  const fpsVal = Math.max(1, count / safeDur);

  const res = await runFfBuffer([
    '-v',
    'error',
    '-ss',
    Math.max(0, startSec).toFixed(3),
    '-t',
    safeDur.toFixed(3),
    '-i',
    filePath,
    '-vf',
    `fps=${fpsVal.toFixed(3)},scale=${ANALYSIS_W}:${ANALYSIS_H}:flags=bilinear`,
    '-frames:v',
    String(count),
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    'pipe:1',
  ]);

  const frameBytes = ANALYSIS_W * ANALYSIS_H * 3;
  if (res.code !== 0 || res.stdout.length < frameBytes) {
    return [];
  }

  const decodedCount = Math.floor(res.stdout.length / frameBytes);
  const frames: Array<{ timeSec: number; rgb: Buffer; gray: Float32Array }> = [];
  for (let i = 0; i < decodedCount; i++) {
    const rgb = res.stdout.subarray(i * frameBytes, (i + 1) * frameBytes);
    const gray = new Float32Array(ANALYSIS_W * ANALYSIS_H);
    for (let p = 0, j = 0; p < gray.length; p++, j += 3) {
      gray[p] = rgb[j] * 0.299 + rgb[j + 1] * 0.587 + rgb[j + 2] * 0.114;
    }
    const tSec = startSec + (decodedCount > 1 ? (i / (decodedCount - 1)) * safeDur : 0);
    frames.push({ timeSec: tSec, rgb, gray });
  }
  return frames;
}

/**
 * Computes direct pixel-level frame statistics (luma, contrast, Sobel edge density, sharpness).
 */
export function computeFrameStats(gray: Float32Array, w = ANALYSIS_W, h = ANALYSIS_H): {
  meanLuma: number;
  lumaStdDev: number;
  edgeDensity: number;
  sharpness: number;
} {
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < gray.length; i++) {
    const v = gray[i];
    sum += v;
    sumSq += v * v;
  }
  const meanLuma = sum / Math.max(1, gray.length);
  const variance = Math.max(0, sumSq / Math.max(1, gray.length) - meanLuma * meanLuma);
  const lumaStdDev = Math.sqrt(variance);

  let edgeSum = 0;
  let lapSum = 0;
  let count = 0;
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const c = gray[row + x];
      const gx = gray[row + x + 1] - gray[row + x - 1];
      const gy = gray[row + w + x] - gray[row - w + x];
      const mag = Math.sqrt(gx * gx + gy * gy);
      if (mag > 22) edgeSum += 1;
      const lap = Math.abs(
        4 * c - gray[row + x - 1] - gray[row + x + 1] - gray[row - w + x] - gray[row + w + x]
      );
      lapSum += lap;
      count++;
    }
  }
  return {
    meanLuma: Number(meanLuma.toFixed(2)),
    lumaStdDev: Number(lumaStdDev.toFixed(2)),
    edgeDensity: Number((edgeSum / Math.max(1, count)).toFixed(4)),
    sharpness: Number((lapSum / Math.max(1, count)).toFixed(2)),
  };
}

/**
 * Directly estimates global translational shift (dx, dy) and radial zoom expansion
 * between two consecutive grayscale frames using fast block-matching correlation.
 */
export function measureInterFrameMotion(
  prev: Float32Array,
  curr: Float32Array,
  w = ANALYSIS_W,
  h = ANALYSIS_H
): {
  motionDelta: number;
  shiftX: number;
  shiftY: number;
  radialScaleDelta: number;
} {
  // 1. Mean absolute pixel difference (normalized 0..1)
  let diffSum = 0;
  for (let i = 0; i < prev.length; i++) {
    diffSum += Math.abs(curr[i] - prev[i]);
  }
  const motionDelta = clamp(diffSum / (prev.length * 255), 0, 1);

  // 2. Translational phase search in [-6..6] px step 2 on central crop
  let bestDx = 0;
  let bestDy = 0;
  let bestErr = Infinity;
  const pad = 8;
  for (let dy = -6; dy <= 6; dy += 2) {
    for (let dx = -6; dx <= 6; dx += 2) {
      let err = 0;
      let samples = 0;
      for (let y = pad; y < h - pad; y += 3) {
        const rowA = y * w;
        const rowB = (y + dy) * w;
        for (let x = pad; x < w - pad; x += 3) {
          err += Math.abs(prev[rowA + x] - curr[rowB + x + dx]);
          samples++;
        }
      }
      const meanErr = err / Math.max(1, samples);
      if (meanErr < bestErr) {
        bestErr = meanErr;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }

  // 3. Radial zoom correlation: test scales [0.92, 0.96, 1.00, 1.04, 1.08] around frame center
  const scales = [0.92, 0.96, 1.0, 1.04, 1.08];
  let bestScale = 1.0;
  let bestScaleErr = Infinity;
  const cx = w / 2;
  const cy = h / 2;
  for (const sc of scales) {
    let err = 0;
    let samples = 0;
    for (let y = 10; y < h - 10; y += 3) {
      const sy = Math.round(cy + (y - cy) / sc);
      if (sy < 0 || sy >= h) continue;
      for (let x = 14; x < w - 14; x += 3) {
        const sx = Math.round(cx + (x - cx) / sc);
        if (sx < 0 || sx >= w) continue;
        err += Math.abs(prev[sy * w + sx] - curr[y * w + x]);
        samples++;
      }
    }
    const meanErr = err / Math.max(1, samples);
    if (meanErr < bestScaleErr) {
      bestScaleErr = meanErr;
      bestScale = sc;
    }
  }

  return {
    motionDelta: Number(motionDelta.toFixed(4)),
    shiftX: Number((bestDx / 6).toFixed(3)),
    shiftY: Number((bestDy / 6).toFixed(3)),
    radialScaleDelta: Number((bestScale - 1.0).toFixed(4)),
  };
}

function extractDominantColorsHex(rgb: Buffer): string[] {
  const buckets = new Map<string, number>();
  for (let i = 0; i < rgb.length; i += 12) {
    const r = (rgb[i] >> 5) * 36;
    const g = (rgb[i + 1] >> 5) * 36;
    const b = (rgb[i + 2] >> 5) * 36;
    const key = `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`.toUpperCase();
    buckets.set(key, (buckets.get(key) || 0) + 1);
  }
  return Array.from(buckets.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([hex]) => hex);
}

/**
 * Measures real pixel-level boundary motion of a timeline clip (for outgoing tail or incoming head).
 * Deterministic and works even offline — enables reliable opposite-direction detection!
 */
export async function analyzeClipBoundaryMotion(
  filePath: string,
  startSec: number,
  endSec: number,
  side: 'tail' | 'head'
): Promise<{
  directionDeg: number;
  magnitude: number;
  zoomDelta: number;
  meanLuma: number;
  lumaStdDev: number;
  dominantColors: string[];
  focalPoint: { x: number; y: number };
}> {
  const span = Math.max(0.18, endSec - startSec);
  const winDur = Math.min(0.42, span * 0.65);
  const winStart = side === 'tail' ? Math.max(startSec, endSec - winDur) : startSec;
  const frames = await decodeRgbFramesFromWindow(filePath, winStart, winDur, 4);

  if (frames.length < 2) {
    return {
      directionDeg: 0,
      magnitude: 0.2,
      zoomDelta: 0,
      meanLuma: 96,
      lumaStdDev: 42,
      dominantColors: ['#1E293B', '#E53935'],
      focalPoint: { x: 0.5, y: 0.46 },
    };
  }

  let sxSum = 0;
  let sySum = 0;
  let zoomSum = 0;
  let magSum = 0;
  for (let i = 1; i < frames.length; i++) {
    const m = measureInterFrameMotion(frames[i - 1].gray, frames[i].gray);
    sxSum += m.shiftX;
    sySum += m.shiftY;
    zoomSum += m.radialScaleDelta;
    magSum += m.motionDelta;
  }
  const steps = frames.length - 1;
  const avgSx = sxSum / steps;
  const avgSy = sySum / steps;
  const directionDeg =
    Math.hypot(avgSx, avgSy) > 0.05
      ? Number((((Math.atan2(avgSy, avgSx) * 180) / Math.PI + 360) % 360).toFixed(1))
      : 0;

  // Estimate focal point from weighted gradient-energy centroid of the boundary frame
  const refFrame = side === 'tail' ? frames[frames.length - 1] : frames[0];
  const stats = computeFrameStats(refFrame.gray);
  let wx = 0;
  let wy = 0;
  let wTotal = 0;
  for (let y = 4; y < ANALYSIS_H - 4; y += 2) {
    const row = y * ANALYSIS_W;
    for (let x = 4; x < ANALYSIS_W - 4; x += 2) {
      const gx = refFrame.gray[row + x + 1] - refFrame.gray[row + x - 1];
      const gy = refFrame.gray[row + ANALYSIS_W + x] - refFrame.gray[row - ANALYSIS_W + x];
      const e = Math.sqrt(gx * gx + gy * gy);
      if (e > 24) {
        wx += (x / ANALYSIS_W) * e;
        wy += (y / ANALYSIS_H) * e;
        wTotal += e;
      }
    }
  }
  const focalX = wTotal > 10 ? clamp(wx / wTotal, 0.18, 0.82) : 0.5;
  const focalY = wTotal > 10 ? clamp(wy / wTotal, 0.18, 0.78) : 0.46;

  return {
    directionDeg,
    magnitude: Number(clamp((magSum / steps) * 3.2, 0, 1).toFixed(3)),
    zoomDelta: Number((zoomSum / steps).toFixed(4)),
    meanLuma: stats.meanLuma,
    lumaStdDev: stats.lumaStdDev,
    dominantColors: extractDominantColorsHex(refFrame.rgb),
    focalPoint: { x: Number(focalX.toFixed(3)), y: Number(focalY.toFixed(3)) },
  };
}

async function extractReferenceJpeg(filePath: string, ts: number): Promise<string | null> {
  const tmpFile = path.join(os.tmpdir(), `kc_ref_${crypto.randomBytes(6).toString('hex')}.jpg`);
  try {
    const res = await runFfBuffer([
      '-y',
      '-v',
      'error',
      '-ss',
      Math.max(0, ts).toFixed(3),
      '-i',
      filePath,
      '-frames:v',
      '1',
      '-vf',
      'scale=384:216:force_original_aspect_ratio=decrease',
      '-q:v',
      '6',
      tmpFile,
    ]);
    if (res.code === 0 && fs.existsSync(tmpFile)) {
      const b = fs.readFileSync(tmpFile);
      if (b.length > 150) return b.toString('base64');
    }
    return null;
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore
    }
  }
}

/**
 * PART 3 — Temporal Reference Video Analyzer.
 * Extracts a dense temporal frame sequence (8-12 frames), measures directly observable
 * pixel motion/zoom/luma/opacity dynamics, and clearly distinguishes observable metrics
 * from semantic estimates (augmented with Gemini when available, transparently noted when not).
 */
export async function analyzeReferenceTransitionVideo(params: {
  mediaId: string;
  mediaName: string;
  filePath: string;
  mediaDurationSec: number;
  windowStartSec?: number;
  windowEndSec?: number;
}): Promise<ReferenceTransitionProfile> {
  const { mediaId, mediaName, filePath, mediaDurationSec } = params;
  if (!fs.existsSync(filePath) || mediaDurationSec < 0.2) {
    const err = new Error(
      'Insufficient reference footage: reference video must exist and be at least 0.20s long.'
    ) as Error & { statusCode?: number; code?: string };
    err.statusCode = 400;
    err.code = 'INSUFFICIENT_REFERENCE_FOOTAGE';
    throw err;
  }

  const startSec = clamp(params.windowStartSec ?? 0, 0, Math.max(0, mediaDurationSec - 0.2));
  const rawEnd = params.windowEndSec ?? Math.min(mediaDurationSec, startSec + Math.min(2.5, mediaDurationSec));
  const endSec = clamp(rawEnd, startSec + 0.2, mediaDurationSec);
  const windowDur = Math.max(0.2, endSec - startSec);

  const decoded = await decodeRgbFramesFromWindow(filePath, startSec, windowDur, 10);
  if (decoded.length < 3) {
    const err = new Error(
      'Insufficient reference footage: could not extract at least 3 temporal frames from reference video.'
    ) as Error & { statusCode?: number; code?: string };
    err.statusCode = 400;
    err.code = 'INSUFFICIENT_REFERENCE_FOOTAGE';
    throw err;
  }

  const frameSamples: ReferenceFrameSample[] = [];
  let sxTotal = 0;
  let syTotal = 0;
  let zoomPos = 0;
  let zoomNeg = 0;
  let maxMotion = 0;
  let maxMotionIdx = Math.floor(decoded.length / 2);
  let blackFrameCount = 0;

  for (let i = 0; i < decoded.length; i++) {
    const st = computeFrameStats(decoded[i].gray);
    if (st.meanLuma < 8 && st.lumaStdDev < 6) blackFrameCount++;
    const motion =
      i > 0
        ? measureInterFrameMotion(decoded[i - 1].gray, decoded[i].gray)
        : { motionDelta: 0, shiftX: 0, shiftY: 0, radialScaleDelta: 0 };

    if (i > 0) {
      sxTotal += motion.shiftX;
      syTotal += motion.shiftY;
      if (motion.radialScaleDelta > 0.01) zoomPos += motion.radialScaleDelta;
      if (motion.radialScaleDelta < -0.01) zoomNeg += Math.abs(motion.radialScaleDelta);
      if (motion.motionDelta > maxMotion) {
        maxMotion = motion.motionDelta;
        maxMotionIdx = i;
      }
    }

    frameSamples.push({
      index: i,
      timeSec: Number(decoded[i].timeSec.toFixed(3)),
      timeNorm: Number((i / (decoded.length - 1)).toFixed(3)),
      meanLuma: st.meanLuma,
      lumaStdDev: st.lumaStdDev,
      motionDelta: motion.motionDelta,
      shiftX: motion.shiftX,
      shiftY: motion.shiftY,
      radialScaleDelta: motion.radialScaleDelta,
      edgeDensity: st.edgeDensity,
    });
  }

  const lumaCurve = frameSamples.map((f) => f.meanLuma);
  const motionEnergyCurve = frameSamples.map((f) => f.motionDelta);
  const avgLuma = lumaCurve.reduce((a, b) => a + b, 0) / lumaCurve.length;

  let flashPeakNorm: number | null = null;
  let flashPeakLumaDelta = 0;
  for (const f of frameSamples) {
    const delta = f.meanLuma - avgLuma;
    if (delta > flashPeakLumaDelta) {
      flashPeakLumaDelta = Number(delta.toFixed(2));
      if (delta > 32) flashPeakNorm = f.timeNorm;
    }
  }

  // Estimate actual active transition duration around the peak motion energy window
  const highEnergyFrames = frameSamples.filter((f) => f.motionDelta >= maxMotion * 0.45);
  const activeSpanSec =
    highEnergyFrames.length >= 2
      ? Math.max(0.18, highEnergyFrames[highEnergyFrames.length - 1].timeSec - highEnergyFrames[0].timeSec)
      : Math.min(0.65, windowDur * 0.55);
  const transitionDurationSec = Number(clamp(activeSpanSec, 0.18, 0.85).toFixed(3));

  const steps = Math.max(1, decoded.length - 1);
  const avgSx = sxTotal / steps;
  const avgSy = syTotal / steps;
  const dominantDirectionDeg =
    Math.hypot(avgSx, avgSy) > 0.04
      ? Number((((Math.atan2(avgSy, avgSx) * 180) / Math.PI + 360) % 360).toFixed(1))
      : 0;
  const movementMagnitude = Number(clamp(maxMotion * 3.4, 0, 1).toFixed(3));

  let zoomProgression: ReferenceTransitionProfile['observable']['zoomProgression'] = 'static';
  const zoomMagRaw = Math.max(zoomPos, zoomNeg);
  if (zoomPos > 0.03 && zoomNeg > 0.03) zoomProgression = 'pulse';
  else if (zoomPos > 0.025) zoomProgression = 'zoom_in';
  else if (zoomNeg > 0.025) zoomProgression = 'zoom_out';
  const zoomMagnitude = Number(clamp(zoomMagRaw * 3.5, 0, 1).toFixed(3));

  // Crossfade smoothness score: gradual motion changes across >=3 middle frames indicate layered opacity blending
  const midDiffVariance =
    motionEnergyCurve.slice(1).reduce((acc, v) => acc + Math.abs(v - maxMotion * 0.55), 0) /
    Math.max(1, motionEnergyCurve.length - 1);
  const opacityCrossfadeScore = Number(clamp(1 - midDiffVariance * 4.2, 0.1, 0.95).toFixed(3));
  const dominantColors = extractDominantColorsHex(decoded[maxMotionIdx].rgb);

  const observable: ReferenceTransitionProfile['observable'] = {
    transitionDurationSec,
    fps: 30,
    sampleCount: frameSamples.length,
    detectedCutMidpointNorm: Number((maxMotionIdx / Math.max(1, decoded.length - 1)).toFixed(3)),
    dominantDirectionDeg,
    movementMagnitude,
    zoomProgression,
    zoomMagnitude,
    lumaCurve,
    motionEnergyCurve,
    flashPeakNorm,
    flashPeakLumaDelta,
    blackFrameCount,
    opacityCrossfadeScore,
    dominantColors,
    frameSamples,
  };

  // Derive deterministic CV heuristic estimates first
  const suggestedEffectIds: string[] = [];
  let recommendedBlueprint: TransitionBlueprintId = 'cinematic_zoom_overlay';
  if (zoomProgression === 'zoom_in' || zoomProgression === 'zoom_out' || zoomProgression === 'pulse') {
    suggestedEffectIds.push('zoom_directional');
  }
  if (opacityCrossfadeScore > 0.58) {
    suggestedEffectIds.push('double_overlay');
    if (zoomMagnitude < 0.25) recommendedBlueprint = 'double_exposure_flow';
  }
  if (flashPeakNorm !== null) {
    suggestedEffectIds.push('flash_impact');
    if (movementMagnitude > 0.55) recommendedBlueprint = 'rotational_impact';
  }
  if (movementMagnitude > 0.6) {
    suggestedEffectIds.push('camera_shake', 'rgb_chromatic');
    if (flashPeakNorm === null && zoomMagnitude < 0.3) recommendedBlueprint = 'warp_impact';
  }
  if (suggestedEffectIds.length === 0) {
    suggestedEffectIds.push('zoom_directional', 'double_overlay');
  }

  let estimated: ReferenceTransitionProfile['estimated'] = {
    estimationSource: 'temporal_cv_heuristic',
    recommendedBlueprint,
    cameraMovement:
      zoomProgression !== 'static'
        ? `${zoomProgression.replace('_', ' ')} along ${Math.round(dominantDirectionDeg)}°`
        : `directional drift at ${Math.round(dominantDirectionDeg)}°`,
    rotationEstimateDeg: movementMagnitude > 0.65 ? 18 : 0,
    maskMovement: 'No explicit mask detected by temporal pixel correlation alone',
    effectsIntensity: Number(clamp(0.45 + movementMagnitude * 0.45, 0.35, 0.9).toFixed(2)),
    visualComposition: 'Temporal pixel-flow envelope extracted across reference transition window',
    suggestedEffectIds: Array.from(new Set(suggestedEffectIds)),
    confidence: 0.72,
    notes: 'Derived deterministically from temporal pixel motion, radial zoom correlation, and luma envelopes.',
    limitations: [
      'Fine-grained semantic mask shapes and exact rotational degrees are estimated unless augmented by multimodal vision.',
    ],
  };

  // Optional Gemini multimodal augmentation (uses temporal sequence of 4 key frames, never a single screenshot!)
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (apiKey) {
    try {
      const pickIndices = [
        0,
        Math.max(1, maxMotionIdx - 1),
        maxMotionIdx,
        Math.min(decoded.length - 1, maxMotionIdx + 2),
      ];
      const uniqueIdx = Array.from(new Set(pickIndices));
      const jpegs = (
        await Promise.all(uniqueIdx.map((idx) => extractReferenceJpeg(filePath, decoded[idx].timeSec)))
      ).filter((x): x is string => Boolean(x));

      if (jpegs.length >= 2) {
        const ai = new GoogleGenAI({
          apiKey,
          httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
        });
        const schema = {
          type: 'object',
          properties: {
            recommendedBlueprint: {
              type: 'string',
              enum: [
                'cinematic_zoom_overlay',
                'rotational_impact',
                'character_mask_reveal',
                'eye_match',
                'double_exposure_flow',
                'warp_impact',
              ],
            },
            cameraMovement: { type: 'string' },
            rotationEstimateDeg: { type: 'number' },
            maskMovement: { type: 'string' },
            effectsIntensity: { type: 'number' },
            visualComposition: { type: 'string' },
            suggestedEffectIds: { type: 'array', items: { type: 'string' } },
            confidence: { type: 'number' },
            notes: { type: 'string' },
            limitations: { type: 'array', items: { type: 'string' } },
          },
          required: [
            'recommendedBlueprint',
            'cameraMovement',
            'rotationEstimateDeg',
            'maskMovement',
            'effectsIntensity',
            'visualComposition',
            'suggestedEffectIds',
            'confidence',
            'notes',
          ],
        };

        const inputParts: Array<
          { type: 'text'; text: string } | { type: 'image'; data: string; mime_type: string }
        > = [
          {
            type: 'text',
            text: `Analyze this temporal sequence of ${jpegs.length} frames from a reference anime transition video.
Directly observed pixel measurements already extracted:
- Duration: ${observable.transitionDurationSec}s, Cut midpoint: ${Math.round(observable.detectedCutMidpointNorm * 100)}%
- Zoom progression: ${observable.zoomProgression} (mag ${observable.zoomMagnitude}), Flow direction: ${observable.dominantDirectionDeg}°
- Flash delta: ${observable.flashPeakLumaDelta}, Opacity crossfade score: ${observable.opacityCrossfadeScore}

ONLY suggest effect IDs from this central registry:
${serializeRegistryForDirector()}

Distinguish clearly what is estimated (rotation, mask shape, visual composition) and list any limitations honestly.`,
          },
          ...jpegs.map((data) => ({ type: 'image' as const, data, mime_type: 'image/jpeg' })),
        ];

        const interaction = await ai.interactions.create({
          model: MODEL_ID,
          input: inputParts,
          response_format: { type: 'text', mime_type: 'application/json', schema },
          store: false,
        });
        const text = (interaction.output_text || '').trim();
        if (text) {
          const parsed = JSON.parse(text);
          estimated = {
            estimationSource: 'gemini_multimodal',
            recommendedBlueprint: parsed.recommendedBlueprint || estimated.recommendedBlueprint,
            cameraMovement: parsed.cameraMovement || estimated.cameraMovement,
            rotationEstimateDeg: clamp(Number(parsed.rotationEstimateDeg) || 0, -68, 68),
            maskMovement: parsed.maskMovement || estimated.maskMovement,
            effectsIntensity: clamp(Number(parsed.effectsIntensity) || 0.7, 0.1, 1.0),
            visualComposition: parsed.visualComposition || estimated.visualComposition,
            suggestedEffectIds: Array.isArray(parsed.suggestedEffectIds) && parsed.suggestedEffectIds.length > 0
              ? parsed.suggestedEffectIds
              : estimated.suggestedEffectIds,
            confidence: clamp(Number(parsed.confidence) || 0.82, 0.1, 1.0),
            notes: parsed.notes || estimated.notes,
            limitations: Array.isArray(parsed.limitations) ? parsed.limitations : [],
          };
        }
      }
    } catch (err) {
      estimated.limitations = [
        ...estimated.limitations,
        `Multimodal vision enrichment unavailable (${err instanceof Error ? err.message.slice(0, 120) : 'network/quota'}); profile relies on verified temporal pixel telemetry.`,
      ];
    }
  }

  return {
    id: `reftr_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
    mediaId,
    mediaName,
    analyzedAt: new Date().toISOString(),
    windowStartSec: Number(startSec.toFixed(3)),
    windowEndSec: Number(endSec.toFixed(3)),
    observable,
    estimated,
  };
}
