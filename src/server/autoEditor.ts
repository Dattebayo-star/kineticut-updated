import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import {
  SLOW_TRANSITION_KINDS,
  computeTimelineTimings,
  type ClipItem,
  type EditPhase,
  type EffectNode,
  type EffectNodeKind,
  type ShotListEntry,
  type ShotType,
  type StylePresetId,
  type TextOverlay,
  type TransitionKind,
  type VelocityCurve,
  type WordTimestamp,
} from '../types';
import { buildCaptionTracks, buildKeyframesForStyle } from './captionEngine';
import { transcribeAudioWindowWords } from './transcriber';
import { buildEdlFromClips, runVerificationPass } from './verifier';

export type NarrativeChapter = 'early' | 'mid' | 'late';

export interface AnalyzedShot {
  shotId: string;
  mediaId: string;
  mediaName: string;
  start: number;
  end: number;
  duration: number;
  yAvg: number; // 0..255 luma brightness
  satAvg: number; // 0..180 saturation
  motionScore: number; // 0..1 scene change / energy proxy
  facePresent: boolean;
  shotType: ShotType;
  chapter: NarrativeChapter;
  actionScore: number; // combined ranking score
  brightnessLift: number; // auto lift for darker scenes
}

export interface AnalyzedAudio {
  mediaId: string;
  duration: number;
  bpm: number;
  beatSec: number;
  dropOffset: number; // best start offset inside song
  dropRelSec: number; // relative seconds from dropOffset to biggest drop hit
  kicksRel: number[]; // relative kick timestamps inside selected window
  beatsRel: number[]; // relative beat timestamps inside selected window
  energyRel: Array<{ t: number; rms: number }>;
}

export interface MediaRecordLike {
  id: string;
  name: string;
  displayName: string;
  type: 'video' | 'audio' | 'image';
  filePath: string;
  duration: number;
  width?: number;
  height?: number;
  fps?: number;
}

const shotCache = new Map<string, { mtimeMs: number; shots: AnalyzedShot[] }>();
const audioCache = new Map<string, { mtimeMs: number; key: string; analysis: AnalyzedAudio }>();

function runFf(args: string[], timeoutMs = 45000): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const outChunks: Buffer[] = [];
    let errText = '';
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);
    proc.stdout.on('data', (d: Buffer) => outChunks.push(d));
    proc.stderr.on('data', (d: Buffer) => {
      errText += d.toString('utf8');
      if (errText.length > 260000) errText = errText.slice(-260000);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: Buffer.concat(outChunks), stderr: errText });
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout: Buffer.alloc(0), stderr: err.message });
    });
  });
}

function getMtime(filePath: string): number {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * INGEST Step 1 — Full-Duration FFmpeg Scene Detection & Narrative Chapter Classification:
 * - Scans across the entire uploaded video (up to 180s per clip, 64 candidate windows)
 * - Detects scene cuts via frame-difference (`select='gt(scene,0.28)'`)
 * - Measures brightness (YAVG), saturation (SATAVG), dynamic range, and narrative chapter (early/mid/late)
 * - Rejects black frames (<36), blown-out white frames (>216), and flat empty frames
 */
export async function analyzeVideoShots(rec: MediaRecordLike): Promise<AnalyzedShot[]> {
  const mtimeMs = getMtime(rec.filePath);
  const cached = shotCache.get(rec.id);
  if (cached && cached.mtimeMs === mtimeMs && cached.shots.length > 0) {
    return cached.shots;
  }

  const dur = Math.max(1, rec.duration || 10);
  const scanDur = Math.min(dur, 180);

  const [metaRes, cutRes] = await Promise.all([
    runFf(
      [
        '-v', 'info',
        '-t', scanDur.toFixed(2),
        '-i', rec.filePath,
        '-vf',
        `fps=4,scale=160:90:flags=fast_bilinear,select='gt(scene,0.18)+eq(mod(n\\,4)\\,0)',signalstats,metadata=print:file=-`,
        '-an', '-f', 'null', '-',
      ],
      35000
    ),
    runFf(
      [
        '-v', 'info',
        '-t', scanDur.toFixed(2),
        '-i', rec.filePath,
        '-vf',
        `scale=160:90:flags=fast_bilinear,select='gt(scene,0.28)',showinfo`,
        '-an', '-f', 'null', '-',
      ],
      30000
    ),
  ]);

  const rawCuts: number[] = [0];
  for (const m of cutRes.stderr.matchAll(/pts_time:\s*([\d.]+)/g)) {
    const t = Number(m[1]);
    if (Number.isFinite(t) && t - rawCuts[rawCuts.length - 1] >= 0.35 && t < scanDur - 0.3) {
      rawCuts.push(t);
    }
  }
  rawCuts.push(scanDur);

  // Subdivide continuous takes >2.4s into evenly spaced selectable shots across the whole video
  const boundaries: number[] = [0];
  for (let i = 1; i < rawCuts.length; i++) {
    const prev = boundaries[boundaries.length - 1];
    const next = rawCuts[i];
    if (next - prev > 2.4) {
      const steps = Math.ceil((next - prev) / 1.45);
      for (let s = 1; s < steps; s++) {
        boundaries.push(prev + ((next - prev) * s) / steps);
      }
    }
    if (next - boundaries[boundaries.length - 1] >= 0.36) {
      boundaries.push(next);
    }
  }

  const samples: Array<{ t: number; y: number; sat: number; yHigh: number; yLow: number }> = [];
  let curT = 0;
  let curY = 108;
  let curYLow = 20;
  let curYHigh = 210;
  for (const line of `${metaRes.stdout.toString('utf8')}\n${metaRes.stderr}`.split('\n')) {
    const tm = line.match(/pts_time:([\d.]+)/);
    if (tm) curT = Number(tm[1]);
    const ym = line.match(/lavfi\.signalstats\.YAVG=([\d.]+)/);
    if (ym) curY = Number(ym[1]);
    const ylm = line.match(/lavfi\.signalstats\.YLOW=([\d.]+)/);
    if (ylm) curYLow = Number(ylm[1]);
    const yhm = line.match(/lavfi\.signalstats\.YHIGH=([\d.]+)/);
    if (yhm) curYHigh = Number(yhm[1]);
    const sm = line.match(/lavfi\.signalstats\.SATAVG=([\d.]+)/);
    if (sm) {
      samples.push({ t: curT, y: curY, sat: Number(sm[1]), yHigh: curYHigh, yLow: curYLow });
    }
  }

  const candidateWindows: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const st = boundaries[i] + 0.04;
    const en = boundaries[i + 1] - 0.04;
    if (en - st >= 0.34) {
      candidateWindows.push({ start: st, end: en });
    }
  }

  const shots: AnalyzedShot[] = [];
  const hasSamples = samples.length > 4;
  const maxWin = Math.min(candidateWindows.length, 64);
  const stepWin = candidateWindows.length > maxWin ? candidateWindows.length / maxWin : 1;
  const shortId = rec.id.slice(-4);

  for (let idx = 0; idx < maxWin; idx++) {
    const win = candidateWindows[Math.floor(idx * stepWin)];
    const mid = (win.start + win.end) / 2;
    let yAvg = 105;
    let satAvg = 22;
    let dynRange = 140;

    if (hasSamples) {
      const near = samples.filter((s) => s.t >= win.start - 0.25 && s.t <= win.end + 0.25);
      if (near.length > 0) {
        yAvg = near.reduce((a, b) => a + b.y, 0) / near.length;
        satAvg = near.reduce((a, b) => a + b.sat, 0) / near.length;
        dynRange = near.reduce((a, b) => a + (b.yHigh - b.yLow), 0) / near.length;
      }
    } else {
      const sp = await runFf(
        ['-v', 'info', '-ss', mid.toFixed(2), '-i', rec.filePath, '-frames:v', '1', '-vf', 'scale=64:36,signalstats,metadata=print:file=-', '-f', 'null', '-'],
        3500
      );
      const txt = sp.stdout.toString('utf8') + '\n' + sp.stderr;
      const ym = txt.match(/YAVG=([\d.]+)/);
      const sm = txt.match(/SATAVG=([\d.]+)/);
      if (ym) yAvg = Number(ym[1]);
      if (sm) satAvg = Number(sm[1]);
    }

    // Reject pure black, blown-out white, and ultra-flat empty frames
    if (yAvg < 36 || yAvg > 216 || dynRange < 22) continue;

    const brightnessLift =
      yAvg < 94 ? Math.min(0.16, Math.round(((98 - yAvg) / 340) * 100) / 100) : 0;

    const span = win.end - win.start;
    const motionScore = Math.min(1, Math.max(0.24, 1.0 - Math.abs(span - 0.9) / 2.1 + (satAvg > 26 ? 0.16 : 0)));
    const brightNorm = Math.min(1, Math.max(0, (yAvg - 38) / 115));
    const satNorm = Math.min(1, satAvg / 52);
    const facePresent = yAvg >= 66 && yAvg <= 170 && satAvg >= 14 && dynRange >= 68;

    const relPos = mid / Math.max(1, scanDur);
    const chapter: NarrativeChapter = relPos < 0.33 ? 'early' : relPos < 0.68 ? 'mid' : 'late';

    const shotType: ShotType =
      motionScore >= 0.76 && satAvg >= 24
        ? 'action'
        : facePresent && span <= 1.25
          ? 'closeup'
          : facePresent && idx % 3 === 1
            ? 'reaction'
            : 'wide';

    const actionScore = brightNorm * 0.28 + satNorm * 0.32 + motionScore * 0.3 + (facePresent ? 0.1 : 0);

    shots.push({
      shotId: `shot_${shortId}_${String(shots.length + 1).padStart(3, '0')}`,
      mediaId: rec.id,
      mediaName: rec.displayName || rec.name,
      start: Math.round(win.start * 100) / 100,
      end: Math.round(Math.min(dur, win.end) * 100) / 100,
      duration: Math.round((Math.min(dur, win.end) - win.start) * 100) / 100,
      yAvg: Math.round(yAvg),
      satAvg: Math.round(satAvg),
      motionScore: Math.round(motionScore * 100) / 100,
      facePresent,
      shotType,
      chapter,
      actionScore: Math.round(actionScore * 100) / 100,
      brightnessLift,
    });
  }

  if (shots.length === 0) {
    const step = Math.max(0.9, Math.min(1.8, dur / 12));
    for (let t = 0.2; t + 0.75 < dur && shots.length < 18; t += step) {
      const types: ShotType[] = ['wide', 'closeup', 'action', 'reaction'];
      const relPos = t / Math.max(1, dur);
      shots.push({
        shotId: `shot_${shortId}_${String(shots.length + 1).padStart(3, '0')}`,
        mediaId: rec.id,
        mediaName: rec.displayName || rec.name,
        start: Math.round(t * 100) / 100,
        end: Math.round(Math.min(dur, t + 1.2) * 100) / 100,
        duration: 1.2,
        yAvg: 100,
        satAvg: 22,
        motionScore: 0.65,
        facePresent: true,
        shotType: types[shots.length % 4],
        chapter: relPos < 0.33 ? 'early' : relPos < 0.68 ? 'mid' : 'late',
        actionScore: 0.65,
        brightnessLift: 0.06,
      });
    }
  }

  shots.sort((a, b) => b.actionScore - a.actionScore);
  shotCache.set(rec.id, { mtimeMs, shots });
  return shots;
}

/**
 * INGEST Step 2 — Master Audio Beat Grid, Tempo & Drop Detection via FFmpeg PCM Onset Strength.
 * Produces exact beat & transient timestamps so cuts align within ±1 frame (±0.033s).
 */
export async function analyzeAudioTrack(rec: MediaRecordLike, targetLen = 30): Promise<AnalyzedAudio> {
  const mtimeMs = getMtime(rec.filePath);
  const cacheKey = `${rec.id}:${Math.round(targetLen)}`;
  const cached = audioCache.get(cacheKey);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached.analysis;
  }

  const sr = 8000;
  const maxScanSec = Math.min(rec.duration || 90, Math.max(75, targetLen + 45));

  const [fullRes, lowRes] = await Promise.all([
    runFf(['-v', 'error', '-t', maxScanSec.toFixed(1), '-i', rec.filePath, '-ac', '1', '-ar', String(sr), '-f', 's16le', '-'], 22000),
    runFf(['-v', 'error', '-t', maxScanSec.toFixed(1), '-i', rec.filePath, '-af', 'lowpass=f=165', '-ac', '1', '-ar', String(sr), '-f', 's16le', '-'], 22000),
  ]);

  const toRms = (buf: Buffer, hop = 80, win = 240): number[] => {
    const count = Math.floor(buf.length / 2);
    const envs: number[] = [];
    for (let i = 0; i + win <= count; i += hop) {
      let sum = 0;
      for (let j = 0; j < win; j++) {
        const val = buf.readInt16LE((i + j) * 2);
        sum += val * val;
      }
      envs.push(Math.sqrt(sum / win));
    }
    return envs;
  };

  const hopSec = 0.01;
  const fullEnv = toRms(fullRes.stdout);
  const lowEnv = toRms(lowRes.stdout);

  if (fullEnv.length < 150) {
    const beatSec = 60 / 120;
    const count = Math.ceil((targetLen + 5) / beatSec);
    return {
      mediaId: rec.id,
      duration: rec.duration || targetLen,
      bpm: 120,
      beatSec,
      dropOffset: 0,
      dropRelSec: Number((beatSec * 6).toFixed(3)),
      kicksRel: Array.from({ length: count }, (_, i) => Number((i * beatSec).toFixed(3))),
      beatsRel: Array.from({ length: count }, (_, i) => Number((i * beatSec).toFixed(3))),
      energyRel: [],
    };
  }

  const lowFlux = lowEnv.map((v, i) => Math.max(0, v - (i >= 2 ? lowEnv[i - 2] : 0)));
  const maxFlux = Math.max(...lowFlux, 1);

  let bestBpm = 120;
  let bestCorr = -1;
  const maxLen = Math.min(lowFlux.length, 5500);
  for (let bpm = 78; bpm <= 168; bpm += 0.5) {
    const lag = Math.round((60 / bpm) / hopSec);
    let corr = 0;
    for (let i = lag; i < maxLen; i += 2) {
      corr += lowFlux[i] * lowFlux[i - lag];
    }
    const tempoPrior = bpm >= 94 && bpm <= 142 ? 1.08 : 0.96;
    if (corr * tempoPrior > bestCorr) {
      bestCorr = corr * tempoPrior;
      bestBpm = bpm;
    }
  }
  const beatSec = 60 / bestBpm;

  const kickThresh = maxFlux * 0.27;
  const allKicks: number[] = [];
  for (let i = 4; i < lowFlux.length - 4; i++) {
    if (lowFlux[i] > kickThresh) {
      let isPeak = true;
      for (let k = -4; k <= 4; k++) {
        if (lowFlux[i + k] > lowFlux[i]) { isPeak = false; break; }
      }
      if (isPeak) {
        const t = i * hopSec;
        if (allKicks.length === 0 || t - allKicks[allKicks.length - 1] > 0.22) {
          allKicks.push(t);
        }
      }
    }
  }

  const maxFull = Math.max(...fullEnv, 1);
  let bestDropTime = allKicks[0] ?? 0;
  let bestDropScore = -1;
  const maxSearchT = Math.max(4, Math.min(maxScanSec - Math.max(8, targetLen * 0.72), 48));

  for (const kt of allKicks) {
    if (kt < 2.4 || kt > maxSearchT) continue;
    const ki = Math.floor(kt / hopSec);
    const beforeSlice = fullEnv.slice(Math.max(0, ki - 120), Math.max(1, ki - 10));
    const afterSlice = fullEnv.slice(ki, Math.min(fullEnv.length, ki + 180));
    if (beforeSlice.length === 0 || afterSlice.length === 0) continue;
    const beforeAvg = beforeSlice.reduce((a, b) => a + b, 0) / beforeSlice.length;
    const afterAvg = afterSlice.reduce((a, b) => a + b, 0) / afterSlice.length;
    const jump = (afterAvg - beforeAvg * 0.72) / maxFull;
    const loudness = afterAvg / maxFull;
    const score = jump * 0.65 + loudness * 0.35;
    if (score > bestDropScore) {
      bestDropScore = score;
      bestDropTime = kt;
    }
  }

  const leadBeats = Math.max(4, Math.round((targetLen >= 22 ? 4.2 : 2.6) / beatSec));
  const rawStart = Math.max(0, bestDropTime - leadBeats * beatSec);
  const nearKick = allKicks.find((k) => k >= rawStart - 0.5 && k <= rawStart + 0.5);
  const dropOffset = Number(Math.max(0, nearKick ?? rawStart).toFixed(2));
  const dropRelSec = Number(Math.max(beatSec * 3, bestDropTime - dropOffset).toFixed(3));

  const kicksRel = allKicks
    .filter((k) => k >= dropOffset && k <= dropOffset + targetLen + 5)
    .map((k) => Number((k - dropOffset).toFixed(3)));

  const beatsRel: number[] = [];
  for (let t = dropRelSec; t >= 0; t -= beatSec) {
    beatsRel.unshift(Number(t.toFixed(3)));
  }
  for (let t = dropRelSec + beatSec; t <= targetLen + 6; t += beatSec) {
    beatsRel.push(Number(t.toFixed(3)));
  }

  const energyRel: Array<{ t: number; rms: number }> = [];
  const startIdx = Math.floor(dropOffset / hopSec);
  for (let dt = 0; dt <= targetLen + 3; dt += 0.25) {
    const idx = startIdx + Math.floor(dt / hopSec);
    const slice = fullEnv.slice(idx, Math.min(fullEnv.length, idx + 25));
    const avg = slice.length > 0 ? slice.reduce((a, b) => a + b, 0) / slice.length : 0;
    energyRel.push({ t: Number(dt.toFixed(2)), rms: Number((avg / maxFull).toFixed(3)) });
  }

  const analysis: AnalyzedAudio = {
    mediaId: rec.id,
    duration: rec.duration || maxScanSec,
    bpm: Math.round(bestBpm * 10) / 10,
    beatSec: Number(beatSec.toFixed(4)),
    dropOffset,
    dropRelSec,
    kicksRel,
    beatsRel,
    energyRel,
  };

  audioCache.set(cacheKey, { mtimeMs, key: cacheKey, analysis });
  return analysis;
}

function snapToFrame(sec: number, fps = 30): number {
  return Math.round(sec * fps) / fps;
}

function makeNodesForClip(
  transitionIn: TransitionKind,
  shake: number,
  scaleStart: number,
  isDrop: boolean,
  isClimax: boolean
): EffectNode[] {
  const mk = (kind: EffectNodeKind, strength: number, enabled = true): EffectNode => ({
    id: `n_${crypto.randomBytes(2).toString('hex')}`,
    kind,
    enabled,
    strength: Number(Math.max(0.1, Math.min(1, strength)).toFixed(2)),
  });

  const nodes: EffectNode[] = [];
  if (shake >= 0.32) {
    nodes.push(mk('shake_rot', Math.max(0.38, shake)));
  }
  if (transitionIn === 'zoom_punch' || scaleStart >= 1.1 || isDrop || isClimax) {
    nodes.push(mk('zoom_kick', isDrop || isClimax ? 0.94 : transitionIn === 'zoom_punch' ? 0.88 : 0.62));
  }
  if (transitionIn === 'exposure_flash' || transitionIn === 'flash' || isDrop) {
    nodes.push(mk('exposure_bloom', isDrop ? 0.94 : 0.78));
  }
  if (
    transitionIn === 'whip_left' ||
    transitionIn === 'whip_right' ||
    transitionIn === 'whip_up' ||
    transitionIn === 'whip_down' ||
    transitionIn === 'zoom_punch' ||
    transitionIn === 'speed_wipe' ||
    transitionIn === 'spin_whip'
  ) {
    nodes.push(mk('directional_blur', 0.88));
  }
  if (
    transitionIn === 'glitch' ||
    transitionIn === 'pixel_pop' ||
    transitionIn === 'flash' ||
    transitionIn === 'zoom_warp' ||
    isDrop ||
    isClimax
  ) {
    nodes.push(mk('rgb_split', isClimax ? 0.92 : 0.78));
  }
  if (transitionIn === 'impact_bw') {
    nodes.push(mk('bw_impact', 0.94));
  }
  if (transitionIn === 'invert_hit' || transitionIn === 'strobe_finale') {
    nodes.push(mk('invert_flash', 0.94));
  }
  if (
    isDrop ||
    isClimax ||
    transitionIn === 'manga_split' ||
    transitionIn === 'collage_grid' ||
    transitionIn === 'light_leak' ||
    transitionIn === 'burn_bloom' ||
    transitionIn === 'iris_portal'
  ) {
    nodes.push(mk('glow_bloom', isClimax || transitionIn === 'burn_bloom' ? 0.58 : 0.44));
  }
  return nodes;
}

/** Extract clean, contextual character / subject titles from uploaded video filenames */
function extractCharacterTitles(videos: MediaRecordLike[], userTheme: string): string[] {
  const titles: string[] = [];
  const seen = new Set<string>();

  const clean = (raw: string): string => {
    const cleaned = raw
      .replace(/\.[^.]+$/, '')
      .replace(/_[0-9a-f]{8}$/i, '')
      .replace(/\(\d+\)/g, '')
      .replace(/[-_]+/g, ' ')
      .replace(/\b(naruto shippuden|shippuden|naruto|one piece|bleach|cyberpunk|edgerunners|jjk|jujutsu kaisen|amv|edit|4k|1080p|60fps|twixtor|clips|raw|episode|ep|fight|scene|full|hd|vs)\b/gi, '')
      .replace(/\b\d+\b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned || cleaned.length < 2) return '';
    return cleaned.split(' ').slice(0, 2).join(' ').toUpperCase();
  };

  for (const v of videos) {
    const t = clean(v.displayName || v.name);
    if (t && !seen.has(t)) {
      seen.add(t);
      titles.push(t);
    }
  }

  const trimmedTheme = (userTheme || '').trim().toUpperCase();
  if (trimmedTheme && !seen.has(trimmedTheme)) {
    titles.unshift(trimmedTheme.slice(0, 18));
  }

  if (titles.length === 0) return ['OVERDRIVE', 'AWAKENED'];
  if (titles.length === 1) return [titles[0], `${titles[0]} · ACT II`];
  return titles;
}

const FILLER_ADLIBS = new Set([
  'uh', 'um', 'ah', 'oh', 'ooh', 'yeah', 'yea', 'yah', 'aye', 'ayy', 'woah', 'whoa',
  'ha', 'hah', 'huh', 'mm', 'hmm', 'skrrt', 'brr', 'yo', 'hey', 'la', 'na', 'da',
]);

interface GroupedLyricPhrase {
  text: string;
  startFrame: number;
  endFrame: number;
  whisperStartFrame: number;
  isImpact: boolean;
}

/**
 * Groups rapid transcribed single-word timestamps into clean, punchy 1–3 word rhythmic phrases
 * so captions groove with the beat instead of flashing unreadable 0.2s filler fragments!
 */
function groupWordsIntoPhrases(words: WordTimestamp[], fps: number, maxEndFrame: number): GroupedLyricPhrase[] {
  const usable = words
    .filter((w) => {
      const clean = w.word.replace(/[^a-zA-Z0-9'!?-]/g, '').trim();
      if (clean.length === 0) return false;
      if (w.start_frame >= maxEndFrame - 6) return false;
      if (FILLER_ADLIBS.has(clean.toLowerCase()) && !w.is_impact) return false;
      return true;
    })
    .sort((a, b) => a.start_frame - b.start_frame);

  if (usable.length === 0) return [];

  const phrases: GroupedLyricPhrase[] = [];
  let i = 0;
  while (i < usable.length) {
    const first = usable[i];
    const bucket: WordTimestamp[] = [first];
    let j = i + 1;
    // Merge up to 3 closely spaced words (gap <= 0.28s) into a crisp punchy phrase (< 18 chars)
    while (j < usable.length && bucket.length < 3) {
      const prev = bucket[bucket.length - 1];
      const next = usable[j];
      const gapSec = (next.start_frame - prev.end_frame) / fps;
      const joinedLen = bucket.map((x) => x.word).join(' ').length + 1 + next.word.length;
      if (gapSec <= 0.28 && joinedLen <= 17 && !first.is_impact) {
        bucket.push(next);
        j++;
      } else {
        break;
      }
    }

    const text = bucket
      .map((x) => x.word.replace(/^[,.;:]+|[,.;:]+$/g, '').trim())
      .filter(Boolean)
      .join(' ')
      .toUpperCase();

    if (text.length >= 2) {
      const startFrame = first.start_frame;
      const rawEnd = bucket[bucket.length - 1].end_frame;
      const minHoldFrames = Math.round(0.5 * fps);
      const maxHoldFrames = Math.round(1.05 * fps);
      const nextPhraseStart = usable[j]?.start_frame ?? maxEndFrame;
      const endFrame = Math.min(
        maxEndFrame - 2,
        Math.min(nextPhraseStart - 1, Math.max(startFrame + minHoldFrames, Math.min(startFrame + maxHoldFrames, rawEnd + Math.round(0.22 * fps))))
      );

      if (endFrame - startFrame >= Math.round(0.36 * fps)) {
        phrases.push({
          text,
          startFrame,
          endFrame,
          whisperStartFrame: first.start_frame,
          isImpact: bucket.some((x) => Boolean(x.is_impact)),
        });
      }
    }
    i = j;
  }

  // Thin out overly dense consecutive phrases so there is clean visual breathing room (max ~10 phrases per 30s)
  const spaced: GroupedLyricPhrase[] = [];
  const minGapFrames = Math.round(0.42 * fps);
  for (const p of phrases) {
    const prev = spaced[spaced.length - 1];
    if (!prev || p.startFrame >= prev.endFrame + minGapFrames || p.isImpact) {
      if (prev && p.startFrame <= prev.endFrame) {
        prev.endFrame = Math.max(prev.startFrame + Math.round(0.34 * fps), p.startFrame - 2);
      }
      spaced.push(p);
    }
    if (spaced.length >= 11) break;
  }

  return spaced;
}

/**
 * Full Mandatory Editing Pipeline:
 * INGEST (full-video scenes + beats + word-level transcription) ->
 * SELECT (balanced across ALL uploaded videos + early/mid/late narrative flow) ->
 * ASSEMBLE ON BEATS (exact target length compensating xfade overlaps, ~60% punchy hard cuts + ~40% signature FFmpeg transitions) ->
 * CONTEXTUAL KEYFRAME CAPTIONS (captions.json) ->
 * 6-POINT VERIFICATION PASS
 */
export async function generateAutoEditProject(opts: {
  videos: MediaRecordLike[];
  audio: MediaRecordLike | null;
  style: StylePresetId;
  targetDuration?: number;
  theme?: string;
  customLyrics?: string;
  creatorName?: string;
  socialHandles?: string;
  avatarUrl?: string;
  fps?: number;
}) {
  const fps = opts.fps === 60 ? 60 : 30;
  const style = opts.style || 'monster_trio';
  const targetDur = Math.max(15, Math.min(60, Number(opts.targetDuration) || 28));
  const creatorName = (opts.creatorName || 'XADER').trim() || 'XADER';
  const socialHandles = (opts.socialHandles || '@tiktok · @instagram · @youtube').trim();
  const avatarUrl = opts.avatarUrl || '/assets/aistudio/BingAIGC_87f6cdb9.jpg';

  // 1. INGEST: Analyze ALL selected videos & master audio in parallel
  const [shotArrays, audioAnalysis] = await Promise.all([
    Promise.all(opts.videos.map((v) => analyzeVideoShots(v))),
    opts.audio ? analyzeAudioTrack(opts.audio, targetDur + 3) : Promise.resolve(null),
  ]);

  // Transcribe audio window for word-level timestamps
  const transcription = opts.audio
    ? await transcribeAudioWindowWords({
        filePath: opts.audio.filePath,
        startOffsetSec: audioAnalysis?.dropOffset ?? 0,
        durationSec: targetDur,
        fps,
      })
    : { words: [] as WordTimestamp[], source: 'instrumental' as const };

  const allShots = shotArrays.flat();
  const shotList: ShotListEntry[] = allShots.map((s) => ({
    shot_id: s.shotId,
    source_clip: s.mediaName,
    media_id: s.mediaId,
    start_time: s.start,
    end_time: s.end,
    duration: s.duration,
    motion_score: s.motionScore,
    face_present: s.facePresent,
    brightness: s.yAvg,
    saturation: s.satAvg,
    shot_type: s.shotType,
  }));

  const byVideo = shotArrays.filter((arr) => arr.length > 0);
  const pool: AnalyzedShot[] = [];
  const maxLen = Math.max(...byVideo.map((a) => a.length), 0);
  for (let i = 0; i < maxLen; i++) {
    for (const arr of byVideo) {
      if (arr[i]) pool.push(arr[i]);
    }
  }
  if (pool.length === 0) {
    throw new Error('No usable shots found in the selected videos.');
  }

  const avgBrightness = Math.round(allShots.reduce((s, x) => s + x.yAvg, 0) / Math.max(1, allShots.length));
  const beat = audioAnalysis ? audioAnalysis.beatSec : 0.5357;
  const dropAt = audioAnalysis ? audioAnalysis.dropRelSec : beat * 6;
  const beats =
    audioAnalysis?.beatsRel ||
    Array.from({ length: Math.ceil((targetDur + 6) / beat) }, (_, i) => Number((i * beat).toFixed(3)));

  // 2. ASSEMBLE ON BEATS — Exact Target Duration (Compensating Xfade Overlaps!)
  interface SlotPlan {
    startBeat: number;
    endBeat: number;
    dur: number;
    phase: EditPhase;
    chapter: NarrativeChapter;
  }

  const slots: SlotPlan[] = [];
  const outroDur = 3.0;
  // Compensate ~2.2s for xfade overlaps + 0.65s outro fade so final rendered MP4 hits targetDur accurately!
  const bodyEnd = Math.max(12, targetDur - outroDur + 2.4);

  const snapBeat = (t: number) => {
    let best = t;
    let bestDiff = 999;
    for (const b of beats) {
      const diff = Math.abs(b - t);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = b;
      }
    }
    return snapToFrame(best, fps);
  };

  // Half-beat grid for crisp double-time cut-in flurries & accelerando builds!
  const halfBeats: number[] = [];
  for (let i = 0; i < beats.length; i++) {
    halfBeats.push(beats[i]);
    if (i + 1 < beats.length) {
      halfBeats.push(Number(((beats[i] + beats[i + 1]) / 2).toFixed(3)));
    }
  }
  const snapHalfBeat = (t: number) => {
    let best = t;
    let bestDiff = 999;
    for (const b of halfBeats) {
      const diff = Math.abs(b - t);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = b;
      }
    }
    return snapToFrame(best, fps);
  };

  // Sample normalized RMS audio energy at timeline time t (0..1)
  const getEnergyAt = (t: number): number => {
    const pts = audioAnalysis?.energyRel;
    if (!pts || pts.length === 0) return 0.65;
    let best = pts[0];
    let minD = Math.abs(pts[0].t - t);
    for (const p of pts) {
      const d = Math.abs(p.t - t);
      if (d < minD) {
        minD = d;
        best = p;
      }
    }
    return best.rms;
  };

  type CutInRole = 'none' | 'micro' | 'escalate_1' | 'escalate_2' | 'escalate_3' | 'arc_opener' | 'impact_release';
  interface RichSlotPlan extends SlotPlan {
    cutInRole: CutInRole;
    startsNewArc: boolean;
    preferredShot?: ShotType;
  }

  const richSlots: RichSlotPlan[] = [];
  let curT = 0;
  const pushSlot = (
    rawDur: number,
    phase: EditPhase,
    chapter: NarrativeChapter,
    optsSlot?: {
      halfGrid?: boolean;
      cutInRole?: CutInRole;
      startsNewArc?: boolean;
      preferredShot?: ShotType;
    }
  ) => {
    const useHalf = Boolean(optsSlot?.halfGrid);
    const targetEnd =
      phase === 'outro'
        ? curT + rawDur
        : useHalf
          ? snapHalfBeat(curT + rawDur)
          : snapBeat(curT + rawDur);
    const minD = phase === 'breather' ? 0.68 : phase === 'outro' ? 2.8 : useHalf ? 0.24 : 0.34;
    const maxD = phase === 'outro' ? 3.2 : phase === 'dialogue' ? 2.1 : 1.75;
    const finalEnd = snapToFrame(Math.max(curT + minD, Math.min(curT + maxD, targetEnd)), fps);
    richSlots.push({
      startBeat: curT,
      endBeat: finalEnd,
      dur: Number((finalEnd - curT).toFixed(3)),
      phase,
      chapter,
      cutInRole: optsSlot?.cutInRole || 'none',
      startsNewArc: Boolean(optsSlot?.startsNewArc),
      preferredShot: optsSlot?.preferredShot,
    });
    curT = finalEnd;
  };

  // ACT 1 — Cinematic Opener -> Accelerando Countdown into Pre-Drop Blackout!
  const breatherDuration = Math.max(0.72, Math.min(0.95, beat * 1.45));
  const preDropTarget = Math.max(beat * 3.2, dropAt - breatherDuration);

  if (style === 'like_him' && preDropTarget >= 1.8) {
    pushSlot(Math.min(1.55, beat * 2.4), 'dialogue', 'early', {
      startsNewArc: true,
      preferredShot: 'wide',
    });
  } else if (preDropTarget >= 1.5) {
    // Establish hero silhouette/wide first so the subsequent cuts feel explosive!
    pushSlot(Math.max(0.75, Math.min(1.18, beat * 1.85)), 'opening', 'early', {
      startsNewArc: true,
      cutInRole: 'arc_opener',
      preferredShot: 'wide',
    });
  }

  // Accelerando 3-hit tension ramp: beat -> 0.65*beat -> 0.5*beat escalating cut-in right into the blackout!
  const remOpening = preDropTarget - curT;
  if (remOpening > beat * 1.4) {
    pushSlot(Math.max(0.42, beat * 0.98), 'opening', 'early', {
      preferredShot: 'medium',
    });
  }
  if (preDropTarget - curT > beat * 0.85) {
    pushSlot(Math.max(0.3, beat * 0.58), 'opening', 'early', {
      halfGrid: true,
      cutInRole: 'escalate_1',
      preferredShot: 'closeup',
    });
  }
  if (preDropTarget - curT > 0.24) {
    pushSlot(Math.max(0.26, Math.min(0.36, preDropTarget - curT)), 'opening', 'early', {
      halfGrid: true,
      cutInRole: 'escalate_2',
      preferredShot: 'closeup',
    });
  }

  // ACT 2 — Character 1 Pure-Black Intertitle Breath right before the 808 Drop!
  if (dropAt - curT >= 0.42) {
    pushSlot(Math.max(0.7, Math.min(0.98, dropAt - curT)), 'breather', 'early', {
      startsNewArc: true,
    });
  }

  // ACT 3 — 808 BEAT DROP (Heavy Impact Hold with Velocity Ramp!)
  pushSlot(Math.max(0.82, Math.min(1.22, beat * 1.85)), 'drop', 'mid', {
    startsNewArc: true,
    cutInRole: 'impact_release',
    preferredShot: 'action',
  });

  // ACT 3B & 4 — Musical Phrase Choreography (Flow Mini-Arcs + Half-Beat Double-Time Cut-In Flurries + Hero Releases!)
  const climaxReserve = Math.max(beat * 3.4, 2.25);
  const fastBodyLimit = Math.max(curT + beat * 8, bodyEnd - climaxReserve);
  const midFlipPoint = curT + (fastBodyLimit - curT) * 0.5;
  let insertedMidBreather = false;
  let insertedContrastBreath = false;
  let phraseIdx = 0;

  while (curT + beat * 0.75 < fastBodyLimit && richSlots.length < 64) {
    const progress = curT / Math.max(1, fastBodyLimit);
    const chapter: NarrativeChapter = progress < 0.32 ? 'early' : progress < 0.72 ? 'mid' : 'late';
    const energy = getEnergyAt(curT);

    // ACT 4 — Mid-Edit Character 2 Black Intertitle Flip (scales naturally on 20s–60s edits!)
    if (!insertedMidBreather && targetDur >= 20 && curT >= midFlipPoint && fastBodyLimit - curT > 4.2) {
      insertedMidBreather = true;
      pushSlot(Math.max(0.7, Math.min(0.92, beat * 1.45)), 'breather', chapter, { startsNewArc: true });
      pushSlot(Math.max(0.8, Math.min(1.18, beat * 1.75)), 'character', chapter, {
        startsNewArc: true,
        cutInRole: 'impact_release',
        preferredShot: 'wide',
      });
      continue;
    }

    // Dynamic Breathing Contrast on lower-energy bar or long 34s+ edits
    if (
      !insertedContrastBreath &&
      targetDur >= 32 &&
      progress > 0.62 &&
      energy < 0.55 &&
      fastBodyLimit - curT > 4.2
    ) {
      insertedContrastBreath = true;
      pushSlot(Math.max(1.05, Math.min(1.55, beat * 2.2)), 'dialogue', chapter, {
        startsNewArc: true,
        preferredShot: 'reaction',
      });
      continue;
    }

    const phraseMod = phraseIdx % 3;
    phraseIdx++;

    if (phraseMod === 0) {
      // PHRASE A — Kinetic Mini-Arc Flow: Wide/Action Establish -> Forward Beat Cut -> Crisp Eye/Weapon Micro Cut-In -> Hero Impact Release
      if (fastBodyLimit - curT < beat * 2.5) {
        pushSlot(beat, 'volley', chapter, { startsNewArc: true, preferredShot: 'action' });
        continue;
      }
      pushSlot(Math.max(0.46, Math.min(0.76, beat * 1.05)), 'volley', chapter, {
        startsNewArc: true,
        cutInRole: 'arc_opener',
        preferredShot: 'wide',
      });
      if (curT + beat < fastBodyLimit) {
        pushSlot(Math.max(0.42, Math.min(0.7, beat * 0.96)), 'volley', chapter, {
          preferredShot: 'action',
        });
      }
      if (curT + beat * 0.55 < fastBodyLimit) {
        pushSlot(Math.max(0.25, Math.min(0.36, beat * 0.5)), 'volley', chapter, {
          halfGrid: true,
          cutInRole: 'micro',
          preferredShot: 'closeup',
        });
      }
      if (curT + beat * 1.1 < fastBodyLimit) {
        pushSlot(Math.max(0.78, Math.min(1.18, beat * 1.6)), 'hero', chapter, {
          cutInRole: 'impact_release',
          preferredShot: 'action',
        });
      }
    } else if (phraseMod === 1) {
      // PHRASE B — Double-Time 3-Hit Cut-In Stutter Barrage (0.26s -> 0.26s -> 0.28s) -> Heavy Impact Release!
      if (fastBodyLimit - curT < beat * 2.2) {
        pushSlot(beat, 'volley', chapter, { startsNewArc: true, preferredShot: 'action' });
        continue;
      }
      const stutterDur = Math.max(0.25, Math.min(0.34, beat * 0.5));
      pushSlot(stutterDur, 'volley', chapter, {
        halfGrid: true,
        startsNewArc: true,
        cutInRole: 'escalate_1',
        preferredShot: 'medium',
      });
      if (curT + stutterDur < fastBodyLimit) {
        pushSlot(stutterDur, 'volley', chapter, {
          halfGrid: true,
          cutInRole: 'escalate_2',
          preferredShot: 'closeup',
        });
      }
      if (curT + stutterDur < fastBodyLimit) {
        pushSlot(stutterDur, 'volley', chapter, {
          halfGrid: true,
          cutInRole: 'escalate_3',
          preferredShot: 'closeup',
        });
      }
      if (curT + beat < fastBodyLimit) {
        pushSlot(Math.max(0.84, Math.min(1.24, beat * 1.75)), 'hero', chapter, {
          startsNewArc: true,
          cutInRole: 'impact_release',
          preferredShot: 'action',
        });
      }
    } else {
      // PHRASE C — Syncopated Groove (Hold -> Beat -> Micro Cut-In -> Whip Hero)
      const grooveLead = energy > 0.72 ? beat * 0.95 : beat * 1.25;
      pushSlot(Math.max(0.46, Math.min(0.86, grooveLead)), 'volley', chapter, {
        startsNewArc: true,
        cutInRole: 'arc_opener',
        preferredShot: 'medium',
      });
      if (curT + beat * 0.55 < fastBodyLimit) {
        pushSlot(Math.max(0.25, Math.min(0.35, beat * 0.5)), 'volley', chapter, {
          halfGrid: true,
          cutInRole: 'micro',
          preferredShot: 'closeup',
        });
      }
      if (curT + beat < fastBodyLimit) {
        pushSlot(Math.max(0.44, Math.min(0.72, beat)), 'volley', chapter, {
          preferredShot: 'action',
        });
      }
      if (curT + beat * 1.1 < fastBodyLimit) {
        pushSlot(Math.max(0.72, Math.min(1.12, beat * 1.48)), 'hero', chapter, {
          cutInRole: 'impact_release',
          preferredShot: 'reaction',
        });
      }
    }
  }

  // ACT 5 — 2-Hit Escalating Punch-In Cut-Ins -> Climax Strobe Hold -> Fade-to-Black EDITED BY Outro!
  const climaxStutter = Math.max(0.26, Math.min(0.34, beat * 0.5));
  pushSlot(climaxStutter, 'volley', 'late', {
    halfGrid: true,
    startsNewArc: true,
    cutInRole: 'escalate_2',
    preferredShot: 'closeup',
  });
  pushSlot(climaxStutter, 'hero', 'late', {
    halfGrid: true,
    cutInRole: 'escalate_3',
    preferredShot: 'closeup',
  });
  pushSlot(Math.max(0.96, Math.min(1.36, beat * 2.0)), 'climax', 'late', {
    startsNewArc: true,
    cutInRole: 'impact_release',
    preferredShot: 'action',
  });
  pushSlot(outroDur, 'outro', 'late', { startsNewArc: true });

  // 3. SELECT DISTINCT SHOTS WITH CHARACTER MINI-ARC FLOW (2–4 Chronologically Forward Cuts per Scene!)
  const framingCycle: ShotType[] = ['wide', 'medium', 'closeup', 'action'];
  const usedCounts = new Map<string, number>();
  const videoUseCounts = new Map<string, number>();
  const usedTimestampsByVideo = new Map<string, number[]>();
  let lastShotKey = '';
  let lastMediaId = '';
  let lastShotStart = -1;
  let lastShotEnd = -1;
  let currentArcMediaId = '';

  const pickNextArcVideo = (): string => {
    if (opts.videos.length <= 1) return opts.videos[0]?.id || '';
    const candidates = opts.videos
      .filter((v) => v.id !== currentArcMediaId)
      .sort((a, b) => (videoUseCounts.get(a.id) || 0) - (videoUseCounts.get(b.id) || 0));
    return candidates[0]?.id || opts.videos[0].id;
  };

  const pickShot = (
    desiredType: ShotType,
    desiredChapter: NarrativeChapter,
    preferHighAction: boolean,
    startsNewArc: boolean,
    isCutIn: boolean
  ): AnalyzedShot => {
    if (startsNewArc || !currentArcMediaId) {
      currentArcMediaId = pickNextArcVideo();
    }

    const minVideoUses =
      byVideo.length > 1
        ? Math.min(...opts.videos.map((v) => videoUseCounts.get(v.id) || 0))
        : 0;

    const ranked = pool
      .map((s) => {
        const key = `${s.mediaId}:${s.start}`;
        const used = usedCounts.get(key) || 0;
        const vidUses = videoUseCounts.get(s.mediaId) || 0;
        const prevTs = usedTimestampsByVideo.get(s.mediaId) || [];
        const tooCloseToUsed = prevTs.some((pt) => Math.abs(pt - s.start) < 0.75);
        const sameAsImmediatePrev =
          s.mediaId === lastMediaId && Math.abs(s.start - lastShotStart) < 0.55;

        let sc = s.actionScore - used * 0.95;
        if (tooCloseToUsed) sc -= 0.48;
        if (key === lastShotKey || sameAsImmediatePrev) sc -= 5.0; // Strictly guarantee distinct consecutive frames!

        // MINI-ARC FLOW: Stay inside the current character/video for forward-moving continuity!
        if (byVideo.length > 1) {
          if (startsNewArc) {
            if (s.mediaId === currentArcMediaId) sc += 0.72;
            else if (s.mediaId === lastMediaId) sc -= 0.65;
            sc -= (vidUses - minVideoUses) * 0.34;
          } else {
            if (s.mediaId === currentArcMediaId) {
              sc += 0.62;
              // Strongly reward forward chronological progression inside the mini-arc (t1 < t2 < t3)!
              const dt = s.start - Math.max(lastShotStart + 0.55, lastShotEnd - 0.15);
              if (dt >= 0 && dt <= 6.5) {
                sc += 0.52 - dt * 0.04;
              } else if (s.start > lastShotStart + 0.55) {
                sc += 0.18;
              }
            } else {
              sc -= 0.25;
            }
          }
        } else if (!startsNewArc && s.start > lastShotStart + 0.55 && s.start - lastShotStart < 6.5) {
          // Single-video chronological flow!
          sc += 0.42;
        }

        // Story flow & cut-in framing bias (prefer faces & sharp high-motion closeups for cut-ins!)
        if (s.chapter === desiredChapter) sc += 0.24;
        if (s.shotType === desiredType) sc += 0.38;
        if (isCutIn && (s.facePresent || s.shotType === 'closeup')) sc += 0.36;
        if (preferHighAction) sc += s.motionScore * 0.3 + (s.facePresent ? 0.14 : 0);

        return { s, sc, key };
      })
      .sort((a, b) => b.sc - a.sc);

    const chosen = ranked[0];
    usedCounts.set(chosen.key, (usedCounts.get(chosen.key) || 0) + 1);
    videoUseCounts.set(chosen.s.mediaId, (videoUseCounts.get(chosen.s.mediaId) || 0) + 1);
    const list = usedTimestampsByVideo.get(chosen.s.mediaId) || [];
    list.push(chosen.s.start);
    usedTimestampsByVideo.set(chosen.s.mediaId, list);
    lastShotKey = chosen.key;
    lastMediaId = chosen.s.mediaId;
    lastShotStart = chosen.s.start;
    lastShotEnd = chosen.s.end;
    currentArcMediaId = chosen.s.mediaId;
    return chosen.s;
  };

  // Directional & optical transitions strictly placed at mini-arc boundaries & hero releases (~32-38% accents; ~62-68% crisp hard cuts & cut-ins!)
  const styleArcTransitionPool: Record<StylePresetId, TransitionKind[]> = {
    monster_trio: ['whip_left', 'speed_wipe', 'whip_right', 'zoom_punch', 'depth_push_3d', 'collage_grid', 'burn_bloom', 'paper_tear', 'light_leak'],
    big_three: ['whip_left', 'manga_split', 'whip_right', 'zoom_punch', 'collage_grid', 'depth_push_3d', 'paper_tear', 'burn_bloom', 'light_leak'],
    like_him: ['light_leak', 'whip_left', 'burn_bloom', 'whip_right', 'depth_push_3d', 'paper_tear', 'zoom_punch', 'speed_wipe', 'collage_grid'],
    edgerunners: ['depth_push_3d', 'glitch', 'whip_left', 'light_leak', 'speed_wipe', 'pixel_pop', 'whip_right', 'burn_bloom', 'collage_grid'],
  };
  const accentPool = styleArcTransitionPool[style];
  let accentIdx = 0;

  const getFeatureDur = (t: TransitionKind): number =>
    t === 'manga_split' || t === 'manga_bars' || t === 'collage_grid' || t === 'paper_tear' || t === 'light_leak' || t === 'burn_bloom'
      ? 0.34
      : t === 'ghost_dissolve'
        ? 0.38
        : t === 'iris_portal' || t === 'venetian_diag' || t === 'depth_push_3d' || t === 'pixel_pop'
          ? 0.3
          : t === 'speed_wipe' || t === 'zoom_warp' || t === 'zoom_punch' || t === 'glitch' || t === 'spin_whip'
            ? 0.24
            : t.startsWith('whip_')
              ? 0.22
              : 0.14;

  const pickSafeAccent = (prevTrans: TransitionKind): TransitionKind => {
    for (let tries = 0; tries < accentPool.length; tries++) {
      const cand = accentPool[accentIdx++ % accentPool.length];
      if (!(SLOW_TRANSITION_KINDS.has(prevTrans) && SLOW_TRANSITION_KINDS.has(cand))) {
        return cand;
      }
    }
    return 'whip_left';
  };

  const clips: ClipItem[] = [];
  let nonCardIdx = 0;
  let prevTransitionIn: TransitionKind = 'cut';

  const videoDurMap = new Map(opts.videos.map((v) => [v.id, Math.max(4, v.duration || 12)]));

  for (let i = 0; i < richSlots.length; i++) {
    const slot = richSlots[i];
    const isCard = slot.phase === 'breather' || slot.phase === 'outro';
    const isCutIn =
      slot.cutInRole === 'micro' ||
      slot.cutInRole === 'escalate_1' ||
      slot.cutInRole === 'escalate_2' ||
      slot.cutInRole === 'escalate_3';
    const desiredType = slot.preferredShot || framingCycle[nonCardIdx % framingCycle.length];

    const shot = isCard
      ? pool[0]
      : pickShot(
          desiredType,
          slot.chapter,
          slot.phase === 'drop' || slot.phase === 'climax' || slot.phase === 'hero' || slot.phase === 'volley',
          slot.startsNewArc,
          isCutIn
        );
    if (!isCard) nonCardIdx++;

    const vidMaxDur = videoDurMap.get(shot.mediaId) || 12;
    const avail = Math.max(0.32, shot.end - shot.start);
    const desiredSpeed =
      slot.phase === 'dialogue'
        ? 0.9
        : slot.phase === 'drop' || slot.phase === 'climax'
          ? 0.94
          : isCutIn
            ? 1.16
            : slot.phase === 'volley'
              ? 1.05
              : 1.0;

    const reuseCount = isCard ? 0 : Math.max(0, (usedCounts.get(`${shot.mediaId}:${shot.start}`) || 1) - 1);
    const extraShift =
      reuseCount > 0 && avail > 0.8
        ? Math.min(avail - 0.35, (reuseCount * 0.42) % Math.max(0.35, avail - 0.35))
        : 0;

    const sourceStart = isCard ? 0 : Number((shot.start + extraShift).toFixed(3));
    const minSrcSpan = isCutIn ? 0.24 : 0.34;
    const neededSrc = Math.max(minSrcSpan, slot.dur * desiredSpeed);
    const sourceEnd = isCard
      ? Number(Math.min(vidMaxDur, slot.dur).toFixed(3))
      : Number(Math.min(vidMaxDur, Math.max(sourceStart + minSrcSpan, sourceStart + neededSrc)).toFixed(3));
    const actualSpeed = isCard
      ? 1.0
      : Number(Math.max(0.55, Math.min(2.2, Math.max(0.24, sourceEnd - sourceStart) / slot.dur)).toFixed(2));

    // Cohesive Transitions + Punchy Cut-Ins (Hard Cuts & Stutter Cut-Ins inside arcs; Directional/Optical Transitions between arcs!)
    let transitionIn: TransitionKind = 'cut';
    let transitionDuration = 0.14;
    let shake = 0;
    let cutInZoom = 1.0;

    if (i === 0) {
      transitionIn = 'cut';
      shake = 0.28;
    } else if (slot.phase === 'outro') {
      transitionIn = 'fade';
      transitionDuration = 0.65;
      shake = 0;
    } else if (slot.phase === 'breather') {
      transitionIn = 'cut';
      shake = 0;
    } else if (slot.phase === 'dialogue') {
      transitionIn = 'slow_pan';
      transitionDuration = 0;
      shake = 0;
    } else if (slot.phase === 'drop') {
      transitionIn = 'flash';
      transitionDuration = 0.1;
      shake = 0.96;
      cutInZoom = 1.14;
    } else if (slot.phase === 'climax') {
      transitionIn = 'strobe_finale';
      transitionDuration = 0.22;
      shake = 0.98;
      cutInZoom = 1.18;
    } else if (slot.phase === 'character') {
      const cand: TransitionKind =
        style === 'edgerunners'
          ? 'iris_portal'
          : style === 'like_him'
            ? 'light_leak'
            : style === 'monster_trio'
              ? 'manga_bars'
              : 'manga_split';
      transitionIn = SLOW_TRANSITION_KINDS.has(prevTransitionIn) && SLOW_TRANSITION_KINDS.has(cand) ? 'whip_left' : cand;
      transitionDuration = getFeatureDur(transitionIn);
      shake = style === 'like_him' ? 0.45 : 0.82;
      cutInZoom = 1.08;
    } else if (slot.cutInRole === 'micro') {
      // Razor-sharp micro eye/weapon cut-in: hard cut or B&W impact pop + unmistakable 1.32x tight framing!
      transitionIn = nonCardIdx % 4 === 0 ? 'impact_bw' : 'cut';
      transitionDuration = 0.09;
      shake = 0.78;
      cutInZoom = 1.32;
    } else if (slot.cutInRole === 'escalate_1') {
      transitionIn = 'cut';
      transitionDuration = 0.08;
      shake = 0.66;
      cutInZoom = 1.18;
    } else if (slot.cutInRole === 'escalate_2') {
      transitionIn = 'cut';
      transitionDuration = 0.08;
      shake = 0.78;
      cutInZoom = 1.28;
    } else if (slot.cutInRole === 'escalate_3') {
      transitionIn = nonCardIdx % 2 === 0 ? 'impact_bw' : 'exposure_flash';
      transitionDuration = 0.09;
      shake = 0.88;
      cutInZoom = 1.38;
    } else if (slot.phase === 'hero' || slot.cutInRole === 'impact_release') {
      // Hero Impact Release bridges into a dramatic optical transition!
      transitionIn = pickSafeAccent(prevTransitionIn);
      transitionDuration = getFeatureDur(transitionIn);
      shake = 0.86;
      cutInZoom = 1.08;
    } else if (slot.startsNewArc && slot.dur >= 0.44 && nonCardIdx > 2 && nonCardIdx % 2 === 0) {
      // Arc boundary bridge: cohesive directional whip or depth push into next character's mini-arc!
      transitionIn = pickSafeAccent(prevTransitionIn);
      transitionDuration = getFeatureDur(transitionIn);
      shake = 0.74;
    } else {
      // Clean beat-locked hard cut inside mini-arc
      transitionIn = 'cut';
      shake = nonCardIdx % 2 === 0 ? 0.54 : 0.42;
    }

    prevTransitionIn = transitionIn;

    const velocityCurve: VelocityCurve =
      isCard || slot.phase === 'dialogue'
        ? 'flat'
        : slot.phase === 'drop' || slot.phase === 'climax' || slot.cutInRole === 'impact_release'
          ? 'impact_ramp'
          : slot.cutInRole === 'arc_opener'
            ? 'ramp_down'
            : slot.cutInRole === 'escalate_1' || slot.cutInRole === 'micro'
              ? 'ramp_up'
              : 'flat';

    // Ease-out exponential zoom punch-in (extra tight snap on cut-ins, drops, heroes, and climax!)
    const scaleStart =
      isCard || slot.phase === 'dialogue'
        ? 1.0
        : transitionIn === 'zoom_punch'
          ? 1.42
          : isCutIn
            ? 1.32
            : slot.phase === 'drop' || slot.phase === 'climax'
              ? 1.34
              : slot.phase === 'hero' || slot.phase === 'character'
                ? 1.24
                : 1.0;

    const keyframes = { scaleStart, scaleEnd: 1.0, curve: 'ease_out_exp' as const };

    const labelMap: Record<EditPhase, string> = {
      opening: 'Intro Beat',
      character: 'Act Reveal',
      breather: 'Black Title Card',
      drop: 'Beat Drop Hit',
      volley: 'Beat Cut',
      hero: 'Hero Impact',
      climax: 'Climax Power-Up',
      dialogue: 'Calm Contrast',
      outro: 'EDITED BY Outro',
    };

    const clipLabel =
      slot.cutInRole === 'micro'
        ? 'Eye Cut-In'
        : slot.cutInRole === 'escalate_1'
          ? 'Cut-In Punch 1'
          : slot.cutInRole === 'escalate_2'
            ? 'Cut-In Punch 2'
            : slot.cutInRole === 'escalate_3'
              ? 'Cut-In Peak 3'
              : slot.cutInRole === 'arc_opener'
                ? 'Arc Opener'
                : labelMap[slot.phase];

    const nodes =
      isCard || slot.phase === 'dialogue'
        ? []
        : makeNodesForClip(
            transitionIn,
            shake,
            scaleStart,
            slot.phase === 'drop',
            slot.phase === 'climax' || slot.cutInRole === 'escalate_3'
          );

    clips.push({
      id: `auto_${style}_${i}_${crypto.randomBytes(2).toString('hex')}`,
      mediaId: shot.mediaId,
      shotId: shot.shotId,
      shotType: shot.shotType,
      phase: slot.phase,
      beatTime: slot.startBeat,
      label: clipLabel,
      sourceStart,
      sourceEnd,
      speed: actualSpeed,
      velocityCurve,
      transitionIn,
      transitionDuration,
      shake,
      cutInZoom,
      cutoutMode: 'none',
      keyframes,
      nodes,
      brightnessLift: isCard ? 0 : shot.brightnessLift,
      blackCard: isCard,
      muted: true,
      volume: 0,
    });
  }

  // Compute exact timeline timings & settled frames for every clip!
  const { items: timings, totalDuration } = computeTimelineTimings(clips, fps);

  // 4. CONTEXTUAL, FLOW-MATCHED KEYFRAME CAPTIONS (Zero garbled 0.2s fragments, strictly on settled frames!)
  const charTitles = extractCharacterTitles(opts.videos, opts.theme || '');
  const heroWord = charTitles[0] || 'OVERDRIVE';

  const customPhrases = (opts.customLyrics || '')
    .split(/[\n,|/]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const texts: TextOverlay[] = [];
  const outroClipStart = timings[timings.length - 1]?.startFrame ?? Math.round((totalDuration - 3) * fps);

  // (a) Pure-Black Character Title Cards (Act 2 & Act 4!)
  const breatherTimings = timings.filter((t) => t.clip.phase === 'breather');
  breatherTimings.forEach((bt, idx) => {
    const titleText =
      customPhrases[idx] && customPhrases.length <= 3
        ? customPhrases[idx].toUpperCase()
        : charTitles[idx % charTitles.length] || heroWord;
    texts.push({
      id: `cap_title_${idx}_${crypto.randomBytes(2).toString('hex')}`,
      clipIndex: bt.index,
      text: titleText,
      subtext: idx === 0 ? 'ACT I' : 'ACT II',
      style: 'character_title',
      anim: 'pop',
      tone: 'white',
      positionY: 0.5,
      delayIn: 0.04,
      tailPad: 0.02,
      startFrame: bt.settledFrame,
      endFrame: Math.max(bt.settledFrame + 8, bt.endFrame - 1),
      keyframes: buildKeyframesForStyle('character_title', fps),
    });
  });

  // (b) Optional Opening Calm Dialogue or Intro Display Hook
  const dialogueT = timings.find((t) => t.clip.phase === 'dialogue');
  if (dialogueT) {
    texts.push({
      id: `cap_dlg_${crypto.randomBytes(2).toString('hex')}`,
      clipIndex: dialogueT.index,
      text: customPhrases[0] || `${heroWord.charAt(0)}${heroWord.slice(1).toLowerCase()}...`,
      style: 'clean_dialogue',
      anim: 'fade',
      tone: 'white',
      positionY: 0.24,
      delayIn: 0.1,
      tailPad: 0.06,
      startFrame: dialogueT.settledFrame + 2,
      endFrame: Math.max(dialogueT.settledFrame + 12, dialogueT.endFrame - 2),
      keyframes: buildKeyframesForStyle('clean_dialogue', fps),
    });
  }

  // (c) Smart Grouped Transcribed Lyric Phrases OR Custom Lyrics OR Cohesive Narrative Flow!
  let transcriptionSource: 'gemini' | 'custom' | 'instrumental' = transcription.source;
  const groupedPhrases =
    transcription.words.length > 0 ? groupWordsIntoPhrases(transcription.words, fps, outroClipStart) : [];

  const primaryTone = style === 'edgerunners' ? 'cyan' : style === 'like_him' ? 'gold' : 'crimson';

  if (customPhrases.length > 0) {
    transcriptionSource = 'custom';
    const eligible = timings.filter(
      (t) =>
        !t.clip.blackCard &&
        t.clip.phase !== 'dialogue' &&
        (t.clip.phase === 'drop' || t.clip.phase === 'hero' || t.clip.phase === 'character' || t.clip.phase === 'climax')
    );
    customPhrases.slice(0, eligible.length).forEach((phrase, idx) => {
      const t = eligible[idx];
      const isDrop = t.clip.phase === 'drop';
      const isClimax = t.clip.phase === 'climax';
      const capStyle = isDrop
        ? style === 'like_him'
          ? 'echo_serif'
          : 'impact'
        : isClimax
          ? 'technique'
          : idx % 2 === 0
            ? 'lyric_box'
            : 'punch_quote';
      texts.push({
        id: `cap_c_${idx}_${crypto.randomBytes(2).toString('hex')}`,
        clipIndex: t.index,
        text: phrase.toUpperCase(),
        style: capStyle,
        anim: 'pop',
        tone: isDrop || isClimax ? primaryTone : 'white',
        positionY: isClimax ? 0.8 : 0.5,
        delayIn: Number(((t.settledFrame - t.startFrame) / fps).toFixed(3)),
        tailPad: 0.02,
        startFrame: t.settledFrame,
        endFrame: Math.max(t.settledFrame + 10, t.endFrame - 1),
        keyframes: buildKeyframesForStyle(capStyle === 'echo_serif' ? 'impact' : capStyle, fps),
      });
    });
  } else if (groupedPhrases.length >= 2) {
    // Anchor grouped vocal phrases cleanly to settled beats!
    let lastEndFrame = -1;
    let placedCount = 0;
    for (const p of groupedPhrases) {
      const owner = timings.find((t) => p.startFrame >= t.startFrame && p.startFrame < t.endFrame);
      if (!owner || owner.clip.blackCard || owner.clip.phase === 'dialogue') continue;

      const safeStart = Math.max(owner.settledFrame, p.startFrame, lastEndFrame + 3);
      if (safeStart >= owner.endFrame - 7) continue;

      const safeEnd = Math.min(owner.endFrame - 1, Math.max(safeStart + Math.round(0.42 * fps), p.endFrame));
      if (safeEnd - safeStart < Math.round(0.32 * fps)) continue;

      const isDrop = owner.clip.phase === 'drop';
      const isClimax = owner.clip.phase === 'climax';
      const isImpact = p.isImpact || isDrop || isClimax;
      const capStyle = isDrop
        ? style === 'like_him'
          ? 'echo_serif'
          : 'impact'
        : isClimax
          ? 'technique'
          : isImpact
            ? 'impact'
            : style === 'edgerunners' && placedCount % 3 === 1
              ? 'retro_pixel'
              : placedCount % 3 === 2
                ? 'punch_quote'
                : 'lyric_box';

      texts.push({
        id: `cap_p_${placedCount}_${crypto.randomBytes(2).toString('hex')}`,
        clipIndex: owner.index,
        text: p.text,
        style: capStyle,
        anim: 'pop',
        tone: isImpact ? primaryTone : 'white',
        positionY: isClimax ? 0.8 : capStyle === 'retro_pixel' ? 0.78 : 0.5,
        delayIn: Number(((safeStart - owner.startFrame) / fps).toFixed(3)),
        tailPad: Number((Math.max(0, owner.endFrame - safeEnd) / fps).toFixed(3)),
        startFrame: safeStart,
        endFrame: safeEnd,
        whisperStartFrame: p.whisperStartFrame,
        keyframes: buildKeyframesForStyle(capStyle === 'echo_serif' ? 'impact' : capStyle, fps),
      });
      lastEndFrame = safeEnd;
      placedCount++;
    }
  }

  // Ensure the Drop, Chorus Accents, Mid-Act Hero Showcase, and Climax ALWAYS have crisp, cohesive narrative captions!
  const hasCaptionOnClip = (clipIdx: number) => texts.some((tx) => tx.clipIndex === clipIdx);

  const dropT = timings.find((t) => t.clip.phase === 'drop');
  if (dropT && !hasCaptionOnClip(dropT.index)) {
    // Signature consecutive 4-beat typography chain right on the drop for Like Him & Edgerunners!
    if (style === 'like_him') {
      const chainWords: Array<{ word: string; accentWord?: string; tone: TextOverlay['tone'] }> = [
        { word: 'SO', tone: 'white' },
        { word: 'LOOK', tone: 'white' },
        { word: 'LIKE', accentWord: 'L', tone: 'crimson' },
        { word: 'HIM.', tone: 'gold' },
      ];
      chainWords.forEach((cw, ci) => {
        const ct = timings[dropT.index + ci];
        if (!ct || ct.clip.blackCard || hasCaptionOnClip(ct.index)) return;
        texts.push({
          id: `cap_drop_chain_${ci}_${crypto.randomBytes(2).toString('hex')}`,
          clipIndex: ct.index,
          text: cw.word,
          accentWord: cw.accentWord,
          style: 'echo_serif',
          anim: 'pop',
          tone: cw.tone,
          positionY: 0.5,
          delayIn: Number(((ct.settledFrame - ct.startFrame) / fps).toFixed(3)),
          tailPad: 0.02,
          startFrame: ct.settledFrame,
          endFrame: Math.max(ct.settledFrame + 8, ct.endFrame - 1),
          keyframes: buildKeyframesForStyle('impact', fps),
        });
      });
    } else if (style === 'edgerunners') {
      const chainSpecs: Array<{
        word: string;
        style: TextOverlay['style'];
        tone: TextOverlay['tone'];
        blendMode: TextOverlay['blendMode'];
        positionX: number;
        positionY: number;
        tiltDeg?: number;
      }> = [
        { word: 'I WISH', style: 'thin_glow', tone: 'white', blendMode: 'screen', positionX: 0.72, positionY: 0.74 },
        { word: 'WAS\nFOR YOU TO', style: 'scene_ink', tone: 'white', blendMode: 'multiply', positionX: 0.27, positionY: 0.36, tiltDeg: -5 },
        { word: 'WILL MISS', style: 'thin_glow', tone: 'white', blendMode: 'screen', positionX: 0.68, positionY: 0.72 },
        { word: 'THE WAY', style: 'thin_glow', tone: 'cyan', blendMode: 'screen', positionX: 0.28, positionY: 0.74 },
      ];
      chainSpecs.forEach((spec, ci) => {
        const ct = timings[dropT.index + ci];
        if (!ct || ct.clip.blackCard || hasCaptionOnClip(ct.index)) return;
        texts.push({
          id: `cap_edge_chain_${ci}_${crypto.randomBytes(2).toString('hex')}`,
          clipIndex: ct.index,
          text: spec.word,
          style: spec.style,
          anim: 'pop',
          tone: spec.tone,
          blendMode: spec.blendMode,
          chromatic: true,
          tiltDeg: spec.tiltDeg,
          positionX: spec.positionX,
          positionY: spec.positionY,
          delayIn: Number(((ct.settledFrame - ct.startFrame) / fps).toFixed(3)),
          tailPad: 0.02,
          startFrame: ct.settledFrame,
          endFrame: Math.max(ct.settledFrame + 8, ct.endFrame - 1),
          keyframes: buildKeyframesForStyle('lyric_box', fps),
        });
      });
    } else {
      const dropStyle = style === 'big_three' ? 'chrome_impact' : 'thin_glow';
      texts.push({
        id: `cap_drop_${crypto.randomBytes(2).toString('hex')}`,
        clipIndex: dropT.index,
        text: style === 'big_three' ? 'IMPACT' : 'UNLEASHED',
        style: dropStyle,
        anim: 'pop',
        tone: style === 'big_three' ? 'gold' : 'white',
        blendMode: style === 'big_three' ? 'normal' : 'screen',
        chromatic: true,
        positionX: style === 'big_three' ? 0.5 : 0.72,
        positionY: style === 'big_three' ? 0.5 : 0.74,
        delayIn: Number(((dropT.settledFrame - dropT.startFrame) / fps).toFixed(3)),
        tailPad: 0.02,
        startFrame: dropT.settledFrame,
        endFrame: Math.max(dropT.settledFrame + 10, dropT.endFrame - 1),
        keyframes: buildKeyframesForStyle(style === 'big_three' ? 'impact' : 'lyric_box', fps),
      });
    }
  }

  // Cohesive hero punch quotes in Act 3 & Act 4 when track has sparse vocals
  const heroTimings = timings.filter((t) => t.clip.phase === 'hero' && !hasCaptionOnClip(t.index));
  const styleQuotes: Record<StylePresetId, string[]> = {
    monster_trio: ['TOO\nSLOW', 'NO MERCY'],
    big_three: ['BREAK LIMITS', 'ALL OUT'],
    like_him: ['LOOK LIKE HIM', 'NEVER FOLD'],
    edgerunners: ['RUN IT', 'ZERO FEAR'],
  };
  if (
    heroTimings.length >= 1 &&
    texts.filter((tx) => tx.style === 'lyric_box' || tx.style === 'thin_glow' || tx.style === 'scene_ink' || tx.style === 'punch_quote' || tx.style === 'retro_pixel').length < 2
  ) {
    const q1 = heroTimings[0];
    const qStyle1: TextOverlay['style'] = style === 'big_three' ? 'punch_quote' : 'scene_ink';
    texts.push({
      id: `cap_q1_${crypto.randomBytes(2).toString('hex')}`,
      clipIndex: q1.index,
      text: styleQuotes[style][0],
      style: qStyle1,
      anim: 'pop',
      tone: 'white',
      blendMode: qStyle1 === 'scene_ink' ? 'multiply' : 'normal',
      chromatic: true,
      tiltDeg: qStyle1 === 'scene_ink' ? -5 : 0,
      positionX: qStyle1 === 'scene_ink' ? 0.27 : 0.5,
      positionY: qStyle1 === 'scene_ink' ? 0.36 : 0.5,
      delayIn: Number(((q1.settledFrame - q1.startFrame) / fps).toFixed(3)),
      tailPad: 0.02,
      startFrame: q1.settledFrame,
      endFrame: Math.max(q1.settledFrame + 10, q1.endFrame - 1),
      keyframes: buildKeyframesForStyle(qStyle1 === 'scene_ink' ? 'lyric_box' : 'punch_quote', fps),
    });
    if (heroTimings.length >= 3) {
      const q2 = heroTimings[heroTimings.length - 2];
      texts.push({
        id: `cap_q2_${crypto.randomBytes(2).toString('hex')}`,
        clipIndex: q2.index,
        text: styleQuotes[style][1],
        style: 'thin_glow',
        anim: 'pop',
        tone: 'white',
        blendMode: 'screen',
        chromatic: true,
        positionX: 0.72,
        positionY: 0.74,
        delayIn: Number(((q2.settledFrame - q2.startFrame) / fps).toFixed(3)),
        tailPad: 0.02,
        startFrame: q2.settledFrame,
        endFrame: Math.max(q2.settledFrame + 10, q2.endFrame - 1),
        keyframes: buildKeyframesForStyle('lyric_box', fps),
      });
    }
  }

  // Atmospheric towering bg_giant_name on the Act 4 character reveal (crimson recessed blend like Screenshot 1 SAVE ME!)
  const charT = timings.find((t) => t.clip.phase === 'character');
  if (charT && !hasCaptionOnClip(charT.index)) {
    texts.push({
      id: `cap_bg_${crypto.randomBytes(2).toString('hex')}`,
      clipIndex: charT.index,
      text: (charTitles[1] || heroWord).split(' ')[0],
      style: 'bg_giant_name',
      anim: 'pop',
      tone: style === 'like_him' ? 'white' : 'crimson',
      blendMode: 'screen',
      positionY: 0.5,
      delayIn: Number(((charT.settledFrame - charT.startFrame) / fps).toFixed(3)),
      tailPad: 0.02,
      startFrame: charT.settledFrame,
      endFrame: Math.max(charT.settledFrame + 10, charT.endFrame - 1),
      keyframes: buildKeyframesForStyle('bg_giant_name', fps),
    });
  }

  const climaxT = timings.find((t) => t.clip.phase === 'climax');
  if (climaxT && !hasCaptionOnClip(climaxT.index)) {
    const climaxWord =
      style === 'edgerunners'
        ? 'CYBERPSYCHOSIS'
        : style === 'big_three'
          ? 'BLACK FLASH'
          : style === 'like_him'
            ? 'AWAKENING'
            : 'LIMIT BREAK';
    const climaxStyle = style === 'big_three' ? 'chrome_impact' : 'technique';
    texts.push({
      id: `cap_climax_${crypto.randomBytes(2).toString('hex')}`,
      clipIndex: climaxT.index,
      text: climaxWord,
      style: climaxStyle,
      anim: 'pop',
      tone: style === 'edgerunners' ? 'cyan' : 'gold',
      positionY: 0.78,
      delayIn: Number(((climaxT.settledFrame - climaxT.startFrame) / fps).toFixed(3)),
      tailPad: 0.02,
      startFrame: climaxT.settledFrame,
      endFrame: Math.max(climaxT.settledFrame + 10, climaxT.endFrame - 1),
      keyframes: buildKeyframesForStyle(climaxStyle === 'chrome_impact' ? 'impact' : 'technique', fps),
    });
  }

  // (d) Clean EDITED BY Outro Card strictly on the final black segment!
  const outroT = timings[timings.length - 1];
  if (outroT) {
    texts.push({
      id: `cap_outro_${crypto.randomBytes(2).toString('hex')}`,
      clipIndex: outroT.index,
      text: creatorName,
      subtext: socialHandles,
      style: 'outro_card',
      anim: 'fade',
      tone: 'white',
      avatarUrl,
      positionY: 0.5,
      delayIn: 0.14,
      tailPad: 0,
      startFrame: outroT.settledFrame + 3,
      endFrame: outroT.endFrame,
      keyframes: buildKeyframesForStyle('outro', fps),
    });
  }

  // Sort texts chronologically by startFrame
  texts.sort((a, b) => (a.startFrame ?? 0) - (b.startFrame ?? 0));

  // 5. Build formal deliverables & run mandatory Verification Pass!
  const mediaNameMap = new Map(opts.videos.map((v) => [v.id, v.displayName || v.name]));
  const captions = buildCaptionTracks(texts, timings, totalDuration, fps);
  const edl = buildEdlFromClips(clips, timings, mediaNameMap, fps);
  const verification = runVerificationPass({
    clips,
    timings,
    captions,
    bpm: audioAnalysis?.bpm ?? 120,
    fps,
    drawnOverlaysCount: 0,
  });

  const gradeMap = {
    monster_trio: {
      brightness: 0.03, contrast: 1.18, saturation: 1.34, gamma: 1.04, sharpness: 0.54, vignette: 0.16,
      warmth: 0.15, halation: 0.36, chromatic: 0.82,
    },
    big_three: {
      brightness: 0.03, contrast: 1.22, saturation: 1.32, gamma: 1.05, sharpness: 0.52, vignette: 0.18,
      warmth: -0.06, halation: 0.4, chromatic: 0.88,
    },
    like_him: {
      brightness: 0.04, contrast: 1.12, saturation: 1.2, gamma: 1.08, sharpness: 0.36, vignette: 0.14,
      warmth: 0.24, halation: 0.46, chromatic: 0.52,
    },
    edgerunners: {
      brightness: 0.04, contrast: 1.18, saturation: 1.38, gamma: 1.06, sharpness: 0.48, vignette: 0.2,
      warmth: -0.22, halation: 0.54, chromatic: 0.96,
    },
  };

  return {
    project: {
      name: `Auto Edit — ${style === 'monster_trio' ? 'Monster Trio' : style === 'big_three' ? 'Big Three' : style === 'like_him' ? 'Like Him' : 'Edgerunners'}`,
      theme: heroWord,
      desiredLength: targetDur,
      clips,
      texts,
      audio: {
        mediaId: opts.audio?.id || null,
        startOffset: audioAnalysis?.dropOffset ?? 0,
        volume: 1.0,
        fadeIn: 0.05,
        fadeOut: 0.9,
        muted: false,
      },
      grade: gradeMap[style],
      creatorName,
      socialHandles,
      avatarUrl,
      shotList,
      edl,
      captions,
      verification,
      analysis: {
        videosAnalyzed: opts.videos.length,
        shotsDetected: allShots.length,
        clipsPicked: clips.length,
        bpm: audioAnalysis?.bpm ?? 120,
        dropOffset: audioAnalysis?.dropOffset ?? 0,
        dropAtSec: Number(dropAt.toFixed(2)),
        beatCount: audioAnalysis?.beatsRel.length ?? 0,
        avgBrightness,
        wordsTranscribed: transcription.words.length,
        transcriptionSource,
        hardCutRatio: verification.hardCutRatio,
      },
    },
  };
}
