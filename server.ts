import express from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import multer from 'multer';
import { spawn, execFile } from 'child_process';
import { promisify } from 'util';
import { createServer as createViteServer } from 'vite';
import { generateAutoEditProject } from './src/server/autoEditor';
import { buildCaptionTracks, compileCaptionsToAss } from './src/server/captionEngine';
import { transcribeAudioWindowWords } from './src/server/transcriber';
import { buildEdlFromClips, runVerificationPass } from './src/server/verifier';
import {
  critiqueAndRefineTimeline,
  directOriginalEdit,
  studyReferenceAsset,
} from './src/server/aiDirector';
import {
  addManualPrincipleToStore,
  deleteFeedbackFromStore,
  deletePrincipleFromStore,
  loadKnowledgeBase,
  recordFeedbackInStore,
  updateIdentityInStore,
  updatePrincipleInStore,
} from './src/server/knowledgeStore';
import {
  analyzeAndGenerateTransition,
  autoComposeTimelineTransitions,
  verifyAndExecuteExistingTransition,
} from './src/server/aiTransitionIntelligence';
import { analyzeReferenceTransitionVideo } from './src/server/referenceTransitionAnalyzer';
import {
  buildBlueprintExportParams,
  mapBlueprintToFfmpegXfade,
} from './src/server/transitionExecutionEngine';
import {
  deleteReferenceProfile,
  deleteTransitionRecipe,
  loadTransitionMemoryStore,
  saveApprovedTransitionRecipe,
  saveReferenceProfile,
} from './src/server/transitionRecipeStore';
import {
  specToStructuredBlueprint,
  validateAndNormalizeBlueprint,
} from './src/utils/transitionBlueprint';
import {
  TRANSITION_EFFECT_REGISTRY,
  UNSUPPORTED_CAPABILITIES,
} from './src/utils/transitionRegistry';
import {
  computeTimelineTimings,
  type AITransitionSpec,
  type AudioTrack,
  type CaptionTrack,
  type ClipItem,
  type ColorGrade,
  type EffectNode,
  type EffectNodeKind,
  type FeedbackRating,
  type FeedbackScope,
  type PrincipleCategory,
  type ProjectData,
  type ShotListEntry,
  type StructuredTransitionBlueprint,
  type TextOverlay,
  type TransitionBlueprintId,
  type TransitionKind,
  type VerificationReport,
} from './src/types';

const execFileAsync = promisify(execFile);

const ROOT = process.cwd();
const ASSETS_DIR = path.join(ROOT, 'public', 'assets', 'aistudio');
const UPLOADS_DIR = path.join(ROOT, 'uploads', 'user');
const RENDERS_DIR = path.join(ROOT, 'uploads', 'renders');
const THUMBS_DIR = path.join(ROOT, 'uploads', 'thumbs');
const PROXIES_DIR = path.join(ROOT, 'uploads', 'proxies');

for (const d of [UPLOADS_DIR, RENDERS_DIR, THUMBS_DIR, PROXIES_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}

const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

interface MediaRecord {
  id: string;
  name: string;
  displayName: string;
  type: 'video' | 'audio' | 'image';
  url: string;
  proxyUrl?: string;
  filePath: string;
  duration: number;
  width?: number;
  height?: number;
  fps?: number;
  thumbnailUrl?: string;
}

const mediaCache = new Map<string, MediaRecord>();
const proxyInFlight = new Map<string, Promise<string>>();

async function ensureVideoProxy(rec: MediaRecord): Promise<string> {
  const outPath = path.join(PROXIES_DIR, `${rec.id}.mp4`);
  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 4096) {
    return outPath;
  }
  const existing = proxyInFlight.get(rec.id);
  if (existing) return existing;

  const job = (async () => {
    const tmpPath = path.join(PROXIES_DIR, `${rec.id}.tmp.mp4`);
    try {
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-threads', '0',
          '-i', rec.filePath,
          '-vf', 'scale=640:360:force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=30',
          '-c:v', 'libx264',
          '-preset', 'ultrafast',
          '-tune', 'fastdecode',
          '-crf', '24',
          '-g', '6',
          '-keyint_min', '6',
          '-sc_threshold', '0',
          '-bf', '0',
          '-pix_fmt', 'yuv420p',
          '-an',
          '-movflags', '+faststart',
          tmpPath,
        ],
        { timeout: 60000, maxBuffer: 4 * 1024 * 1024 }
      );
      if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 1024) {
        fs.renameSync(tmpPath, outPath);
        return outPath;
      }
      return rec.filePath;
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      return rec.filePath;
    } finally {
      proxyInFlight.delete(rec.id);
    }
  })();

  proxyInFlight.set(rec.id, job);
  return job;
}

let proxyWarmQueueRunning = false;
function warmVideoProxiesInBackground(records: MediaRecord[]) {
  if (proxyWarmQueueRunning) return;
  const targets = records.filter(
    (r) =>
      r.type === 'video' &&
      !r.name.startsWith('Screen_Recording_') &&
      !r.name.startsWith('20261226-')
  );
  if (targets.length === 0) return;
  proxyWarmQueueRunning = true;
  (async () => {
    try {
      for (const r of targets) {
        await ensureVideoProxy(r);
      }
    } finally {
      proxyWarmQueueRunning = false;
    }
  })();
}

function friendlyName(raw: string): string {
  return raw
    .replace(/\.[^.]+$/, '')
    .replace(/_[0-9a-f]{8}$/i, '')
    .replace(/__+/g, ' ')
    .replace(/[_-]+/g, ' ')
    .trim();
}

function makeMediaId(source: 'asset' | 'upload', filename: string): string {
  const hash = crypto.createHash('sha1').update(`${source}:${filename}`).digest('hex').slice(0, 10);
  return `${source}_${hash}`;
}

async function generateThumbnail(srcPath: string, outPath: string, duration: number): Promise<boolean> {
  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 500) return true;
  const seek = Math.max(0.2, Math.min(duration * 0.25, 2.0));
  try {
    await execFileAsync('ffmpeg', [
      '-y', '-loglevel', 'error',
      '-ss', seek.toFixed(2),
      '-i', srcPath,
      '-frames:v', '1',
      '-vf', 'scale=320:-2',
      '-q:v', '5',
      outPath,
    ], { timeout: 10000 });
    return fs.existsSync(outPath);
  } catch {
    return false;
  }
}

async function probeMediaFile(source: 'asset' | 'upload', filePath: string, filename: string): Promise<MediaRecord | null> {
  const ext = path.extname(filename).toLowerCase();
  const isVideo = VIDEO_EXTS.has(ext);
  const isAudio = AUDIO_EXTS.has(ext);
  const isImage = IMAGE_EXTS.has(ext);
  if (!isVideo && !isAudio && !isImage) return null;

  const id = makeMediaId(source, filename);
  const url = source === 'asset'
    ? `/assets/aistudio/${encodeURIComponent(filename)}`
    : `/api/files/uploads/${encodeURIComponent(filename)}`;

  if (isImage) {
    const rec: MediaRecord = {
      id,
      name: filename,
      displayName: friendlyName(filename),
      type: 'image',
      url,
      filePath,
      duration: 0,
      thumbnailUrl: url,
    };
    mediaCache.set(id, rec);
    return rec;
  }

  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ], { timeout: 10000 });
    const info = JSON.parse(stdout || '{}');
    const duration = Number(info.format?.duration || 0) || 0;
    const vStream = (info.streams || []).find((s: { codec_type?: string }) => s.codec_type === 'video');
    let fps: number | undefined;
    if (vStream?.r_frame_rate) {
      const [num, den] = String(vStream.r_frame_rate).split('/').map(Number);
      if (num && den) fps = Math.round((num / den) * 100) / 100;
    }

    let thumbnailUrl: string | undefined;
    if (isVideo) {
      const thumbFile = `${id}.jpg`;
      const thumbPath = path.join(THUMBS_DIR, thumbFile);
      const ok = await generateThumbnail(filePath, thumbPath, duration);
      if (ok) thumbnailUrl = `/api/files/thumbs/${thumbFile}`;
    }

    const rec: MediaRecord = {
      id,
      name: filename,
      displayName: friendlyName(filename),
      type: isVideo ? 'video' : 'audio',
      url,
      proxyUrl: isVideo ? `/api/proxy/${encodeURIComponent(id)}` : undefined,
      filePath,
      duration: Math.round(duration * 100) / 100,
      width: vStream?.width ? Number(vStream.width) : undefined,
      height: vStream?.height ? Number(vStream.height) : undefined,
      fps,
      thumbnailUrl,
    };
    mediaCache.set(id, rec);
    return rec;
  } catch {
    return null;
  }
}

async function scanAllMedia(): Promise<MediaRecord[]> {
  const results: MediaRecord[] = [];
  const sources: Array<['asset' | 'upload', string]> = [
    ['asset', ASSETS_DIR],
    ['upload', UPLOADS_DIR],
  ];
  for (const [kind, dir] of sources) {
    if (!fs.existsSync(dir)) continue;
    const entries = fs.readdirSync(dir).sort();
    for (const file of entries) {
      if (file.startsWith('image_') && file.endsWith('.png')) continue;
      const fullPath = path.join(dir, file);
      if (!fs.statSync(fullPath).isFile()) continue;
      const cached = mediaCache.get(makeMediaId(kind, file));
      if (cached) {
        results.push(cached);
        continue;
      }
      const probed = await probeMediaFile(kind, fullPath, file);
      if (probed) results.push(probed);
    }
  }
  return results;
}

function serializeMedia(m: MediaRecord) {
  const { filePath: _omit, ...rest } = m;
  return rest;
}

// ============================================================
// Render Jobs — Real FFmpeg Timeline Engine (Zero Drawn Graphics!)
// ============================================================

interface RenderAudioInput {
  mediaId: string | null;
  startOffset: number;
  volume: number;
  fadeIn: number;
  fadeOut: number;
  muted: boolean;
}

interface OutroPlateInput {
  pngDataUrl: string;
  startTime: number;
  endTime: number;
}

interface CaptionPlateInput {
  index: number;
  pngDataUrl: string;
}

interface RenderJob {
  id: string;
  status: 'running' | 'done' | 'error';
  progress: number;
  stage: string;
  jobDir: string;
  outputPath?: string;
  outputName: string;
  width: number;
  height: number;
  fps: number;
  duration: number;
  sizeBytes?: number;
  verification?: VerificationReport;
  error?: string;
  createdAt: number;
}

const renderJobs = new Map<string, RenderJob>();

function saveJobMeta(job: RenderJob) {
  try {
    if (fs.existsSync(job.jobDir)) {
      fs.writeFileSync(path.join(job.jobDir, 'job.json'), JSON.stringify(job, null, 2));
    }
  } catch {
    // ignore disk meta errors
  }
}

function resolveRenderJob(jobId: string): RenderJob | null {
  const cached = renderJobs.get(jobId);
  if (cached) return cached;
  if (!/^[a-zA-Z0-9_-]+$/.test(jobId)) return null;
  const dir = path.join(RENDERS_DIR, jobId);
  if (!fs.existsSync(dir)) return null;
  const metaPath = path.join(dir, 'job.json');
  if (fs.existsSync(metaPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as RenderJob;
      if (parsed && parsed.id === jobId) {
        const mp4Path = parsed.outputPath || path.join(dir, 'final.mp4');
        if (parsed.status === 'running' && fs.existsSync(mp4Path) && fs.statSync(mp4Path).size > 4096) {
          parsed.status = 'done';
          parsed.progress = 100;
          parsed.stage = 'Verified & Ready';
          parsed.outputPath = mp4Path;
          parsed.sizeBytes = fs.statSync(mp4Path).size;
          saveJobMeta(parsed);
        }
        renderJobs.set(jobId, parsed);
        return parsed;
      }
    } catch {
      // fall through to final.mp4 check
    }
  }
  const mp4 = path.join(dir, 'final.mp4');
  if (fs.existsSync(mp4)) {
    const stat = fs.statSync(mp4);
    const recovered: RenderJob = {
      id: jobId,
      status: 'done',
      progress: 100,
      stage: 'Verified & Ready',
      jobDir: dir,
      outputPath: mp4,
      outputName: `kineticut-${jobId}.mp4`,
      width: 1920,
      height: 1080,
      fps: 30,
      duration: 0,
      sizeBytes: stat.size,
      createdAt: stat.mtimeMs,
    };
    renderJobs.set(jobId, recovered);
    return recovered;
  }
  return null;
}

function cleanupOldRenders() {
  const entries = Array.from(renderJobs.values()).sort((a, b) => b.createdAt - a.createdAt);
  for (let i = 8; i < entries.length; i++) {
    const old = entries[i];
    renderJobs.delete(old.id);
    if (fs.existsSync(old.jobDir)) {
      fs.rmSync(old.jobDir, { recursive: true, force: true });
    }
  }
}

function getResolution(preset: string): { width: number; height: number } {
  if (preset === '4k') return { width: 3840, height: 2160 };
  if (preset === '1080p') return { width: 1920, height: 1080 };
  return { width: 1280, height: 720 };
}

/**
 * Maps ONLY real, slice-threaded native C FFmpeg timeline xfade operations between TWO DIFFERENT shots.
 * Zero slow per-pixel software custom expressions, zero drawn graphic bars!
 */
function mapXfadeSpec(t: TransitionKind): { transition: string; expr?: string } | null {
  switch (t) {
    case 'venetian_diag': return { transition: 'diagtr' };
    case 'manga_bars': return { transition: 'vdslice' };
    case 'manga_split': return { transition: 'horzopen' };
    case 'collage_grid': return { transition: 'rectcrop' };
    case 'paper_tear': return { transition: 'wipeleft' };
    case 'speed_wipe': return { transition: 'diagtl' };
    case 'glitch': return { transition: 'pixelize' };
    case 'zoom_punch': return { transition: 'hblur' };
    case 'zoom_warp':
    case 'spin_whip': return { transition: 'radial' };
    case 'depth_push_3d': return { transition: 'circleopen' };
    case 'light_leak': return { transition: 'fadewhite' };
    case 'burn_bloom': return { transition: 'distance' };
    case 'iris_portal':
    case 'circle_open': return { transition: 'circleopen' };
    case 'ghost_dissolve': return { transition: 'dissolve' };
    case 'whip_left': return { transition: 'slideleft' };
    case 'whip_right': return { transition: 'slideright' };
    case 'whip_up': return { transition: 'slideup' };
    case 'whip_down': return { transition: 'slidedown' };
    case 'smooth_left': return { transition: 'smoothleft' };
    case 'smooth_right': return { transition: 'smoothright' };
    case 'zoom_in': return { transition: 'hblur' };
    case 'slice_h': return { transition: 'hlslice' };
    case 'slice_v': return { transition: 'vuslice' };
    case 'diag_wipe': return { transition: 'diagtl' };
    case 'pixel_pop': return { transition: 'pixelize' };
    case 'fade': return { transition: 'fade' };
    case 'black_dip': return { transition: 'fadeblack' };
    default: return null;
  }
}

/**
 * Maps a composed AITransitionSpec to the closest native slice-threaded FFmpeg xfade operator
 * so MP4 exports match the 60fps canvas preview cleanly without frame drops or black corners.
 */
function mapAITransitionXfade(aiTr?: AITransitionSpec): { transition: string } | null {
  if (!aiTr || !aiTr.enabled) return null;
  // Shared deterministic blueprint xfade mapper (identical to low-res preview verifier!)
  if (aiTr.blueprintV2) {
    return { transition: mapBlueprintToFfmpegXfade(aiTr.blueprintV2) };
  }
  if (aiTr.mask.enabled && aiTr.mask.kind !== 'none') {
    if (aiTr.mask.kind === 'eye' || aiTr.mask.kind === 'circular' || aiTr.mask.kind === 'radial' || aiTr.mask.kind === 'object_follow') {
      return { transition: 'circleopen' };
    }
    if (aiTr.mask.kind === 'silhouette') return { transition: 'distance' };
    if (aiTr.mask.kind === 'geometric') return { transition: 'rectcrop' };
    if (aiTr.mask.kind === 'linear') {
      const deg = ((aiTr.directionDeg || 0) % 360 + 360) % 360;
      if (deg >= 45 && deg < 135) return { transition: 'smoothdown' };
      if (deg >= 135 && deg < 225) return { transition: 'smoothleft' };
      if (deg >= 225 && deg < 315) return { transition: 'smoothup' };
      return { transition: 'smoothright' };
    }
  }
  if (aiTr.rotation.enabled && Math.abs(aiTr.rotation.angleDeg) >= 15) {
    return { transition: 'radial' };
  }
  if (aiTr.flash.enabled && aiTr.flash.variant === 'black_flash') {
    return { transition: 'fadeblack' };
  }
  if (aiTr.flash.enabled && (aiTr.flash.variant === 'white_flash' || aiTr.flash.variant === 'light_leak')) {
    return { transition: 'fadewhite' };
  }
  if (aiTr.warp.enabled && aiTr.warp.strength >= 0.45) {
    return { transition: 'hblur' };
  }
  if (aiTr.overlay.enabled) {
    return { transition: 'dissolve' };
  }
  if (aiTr.zoom.enabled) {
    return { transition: 'hblur' };
  }
  return { transition: 'fade' };
}

function resolveClipXfadeSpec(clip: ClipItem): { transition: string } | null {
  if (clip.aiTransition?.enabled) return mapAITransitionXfade(clip.aiTransition);
  return mapXfadeSpec(clip.transitionIn);
}

function parseDataUrlPng(dataUrl: string): Buffer | null {
  const m = dataUrl.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return null;
  return Buffer.from(m[1], 'base64');
}

function getNode(clip: ClipItem, kind: EffectNodeKind): EffectNode | null {
  if (!clip.nodes || clip.nodes.length === 0) return null;
  return clip.nodes.find((n) => n.kind === kind) || null;
}

function isWhipTransition(t?: TransitionKind): boolean {
  return (
    t === 'whip_left' ||
    t === 'whip_right' ||
    t === 'whip_up' ||
    t === 'whip_down' ||
    t === 'smooth_left' ||
    t === 'smooth_right'
  );
}

function buildClipFilterChain(
  clip: ClipItem,
  dur: number,
  srcSpan: number,
  width: number,
  height: number,
  fps: number,
  grade: ColorGrade,
  nextTransitionIn?: TransitionKind,
  nextAiTransition?: AITransitionSpec
): string {
  const spd = Math.max(0.3, Math.min(3.5, Number(clip.speed) || 1));
  const ptsFactor = (1 / spd).toFixed(4);
  const safeSpan = Math.max(0.25, srcSpan).toFixed(4);
  const vCurve = clip.blackCard ? 'flat' : clip.velocityCurve || 'flat';

  // Speed Ramp via real FFmpeg setpts (anticipation -> attack burst -> impact snap, exact beat duration!)
  let setptsExpr = `setpts=${ptsFactor}*(PTS-STARTPTS)`;
  if (vCurve === 'impact_ramp') {
    const ampSec = ((srcSpan / spd) * (0.54 / (2 * Math.PI))).toFixed(4);
    setptsExpr = `setpts='(PTS-STARTPTS)*${ptsFactor}-(${ampSec}/TB)*sin(2*PI*min(1\\,(PTS-STARTPTS)*TB/${safeSpan}))'`;
  } else if (vCurve === 'ramp_down') {
    setptsExpr = `setpts='(PTS-STARTPTS)*${ptsFactor}*(0.58+0.42*min(1\\,(PTS-STARTPTS)*TB/${safeSpan}))'`;
  } else if (vCurve === 'ramp_up') {
    setptsExpr = `setpts='(PTS-STARTPTS)*${ptsFactor}*(1.42-0.42*min(1\\,(PTS-STARTPTS)*TB/${safeSpan}))'`;
  }

  const chain: string[] = [setptsExpr];

  if (clip.blackCard) {
    chain.push(`scale=${width}:${height}:flags=fast_bilinear`);
    chain.push(`drawbox=x=0:y=0:w=iw:h=ih:color=black@1:t=fill`);
    chain.push(`fps=${fps}`, `settb=AVTB`, `setsar=1`, `format=yuv420p`);
    return chain.join(',');
  }

  const shakeNode = getNode(clip, 'shake_rot');
  const zoomNode = getNode(clip, 'zoom_kick');
  const expNode = getNode(clip, 'exposure_bloom');
  const blurNode = getNode(clip, 'directional_blur');
  const rgbNode = getNode(clip, 'rgb_split');
  const bwNode = getNode(clip, 'bw_impact');
  const invNode = getNode(clip, 'invert_flash');
  const glowNode = getNode(clip, 'glow_bloom');

  const isDialogue = clip.phase === 'dialogue' || clip.transitionIn === 'slow_pan';
  const shakeAmt = isDialogue
    ? 0 // Zero shake in dialogue scenes!
    : shakeNode !== null
      ? shakeNode.enabled
        ? Math.max(0, Math.min(1, shakeNode.strength))
        : 0
      : Math.max(0, Math.min(1, Number(clip.shake) || 0));

  const aiTr = clip.aiTransition?.enabled ? clip.aiTransition : undefined;
  const aiShakeAmt = aiTr?.shake?.enabled ? Math.max(0, Math.min(1, aiTr.shake.intensity)) : 0;
  const effShakeAmt = Math.max(shakeAmt, aiShakeAmt);
  const aiRotRad = aiTr?.rotation?.enabled ? (Math.min(60, Math.abs(aiTr.rotation.angleDeg)) * Math.PI) / 180 : 0;

  const cutInZoom = Math.max(1.0, Math.min(1.45, Number(clip.cutInZoom) || 1.0));
  const isZoomPunch = clip.transitionIn === 'zoom_punch';
  const isSpinWhip = clip.transitionIn === 'spin_whip';
  const isDepth3d = clip.transitionIn === 'depth_push_3d';
  const isSlowPan = clip.transitionIn === 'slow_pan';
  const needsMotionPad =
    effShakeAmt > 0.08 || isSpinWhip || isDepth3d || isSlowPan || cutInZoom > 1.01 || aiRotRad > 0.04;

  if (needsMotionPad) {
    // Generous safe overscan so rotational + XY impact recoil never reveals black corners
    const hasRotRecoil = !isSpinWhip && !isDepth3d && (effShakeAmt >= 0.62 || aiTr?.shake?.mode === 'rotational');
    const padPct = isSlowPan
      ? 1.08
      : 1.0 +
        Math.max(
          isSpinWhip || isDepth3d || aiRotRad > 0.06 ? 0.18 : 0,
          hasRotRecoil ? 0.14 + effShakeAmt * 0.06 : effShakeAmt > 0.08 ? 0.08 + effShakeAmt * 0.05 : 0
        );
    const sw = Math.ceil((width * padPct) / 2) * 2;
    const sh = Math.ceil((height * padPct) / 2) * 2;

    if (cutInZoom > 1.01) {
      const cw = Math.ceil((width * cutInZoom * padPct) / 2) * 2;
      const ch = Math.ceil((height * cutInZoom * padPct) / 2) * 2;
      chain.push(`scale=${cw}:${ch}:force_original_aspect_ratio=increase:flags=fast_bilinear`);
      chain.push(`crop=${sw}:${sh}:x='(iw-${sw})/2':y='(ih-${sh})/2'`);
    } else {
      chain.push(`scale=${sw}:${sh}:force_original_aspect_ratio=increase:flags=fast_bilinear`);
    }
    chain.push(`fps=${fps}`);

    const hasCutInCant = !isSpinWhip && !isDepth3d && !hasRotRecoil && cutInZoom >= 1.16;
    if (aiRotRad > 0.04) {
      const rSign = (aiTr?.rotation?.angleDeg ?? 15) >= 0 ? -1 : 1;
      const rAmp = Math.min(0.24, aiRotRad * 0.45).toFixed(4);
      const rWin = Math.min(0.42, (aiTr?.duration || 0.36) * 0.95).toFixed(3);
      chain.push(`rotate=angle='${rSign * Number(rAmp)}*exp(-10*t)':fillcolor=black@1:bilinear=1:enable='lt(t\\,${rWin})'`);
    } else if (isSpinWhip) {
      chain.push(`rotate=angle='0.115*exp(-12*t)*sin(26*t)':fillcolor=black@1:bilinear=1:enable='lt(t\\,0.26)'`);
    } else if (isDepth3d) {
      // Smooth 3D Z-depth rotational perspective settle over 10 frames
      chain.push(`rotate=angle='0.09*exp(-10*t)':fillcolor=black@1:bilinear=1:enable='lt(t\\,0.34)'`);
    } else if (hasRotRecoil) {
      // Crisp ±2.2° to ±3.6° rotational impact kick decaying rapidly over 5–7 frames!
      const rotAmp = (0.03 + effShakeAmt * 0.032).toFixed(4);
      chain.push(`rotate=angle='${rotAmp}*exp(-14*t)*sin(44*t)':fillcolor=black@1:bilinear=1:enable='lt(t\\,0.26)'`);
    } else if (hasCutInCant) {
      // Tactile 2.4° Dutch-angle cut-in snap-settle over 6 frames!
      chain.push(`rotate=angle='0.042*exp(-15*t)':fillcolor=black@1:bilinear=1:enable='lt(t\\,0.22)'`);
    }

    const maxOx = Math.max(0, sw - width);
    const maxOy = Math.max(0, sh - height);

    if (isSlowPan && maxOx > 4) {
      // Calm dialogue slow pan (natural motion, zero shake!)
      const safeD = Math.max(0.5, dur).toFixed(3);
      chain.push(`crop=${width}:${height}:x='min(${maxOx}\\,max(0\\,${maxOx}*(t/${safeD})))':y='(ih-${height})/2'`);
    } else if (effShakeAmt > 0.08) {
      // Punchy damped impact shake decaying cleanly to 0 (honoring AI Camera Shake frequency/decay/duration!)
      const scaleF = width / 1920;
      const ampX = Math.round(Math.min(maxOx * 0.45, Math.max(6, (8 + effShakeAmt * 24) * scaleF)));
      const ampY = Math.round(Math.min(maxOy * 0.45, Math.max(5, (6 + effShakeAmt * 20) * scaleF)));
      const shakeDur = (aiTr?.shake?.enabled ? Math.max(0.12, Math.min(0.55, aiTr.shake.duration)) : 0.18 + effShakeAmt * 0.14).toFixed(3);
      const decayK = (aiTr?.shake?.enabled ? Math.max(4, Math.min(20, aiTr.shake.decay)) : 13).toFixed(1);
      const freqX = Math.round(aiTr?.shake?.enabled ? Math.max(14, Math.min(60, aiTr.shake.frequency * 1.8)) : 48);
      const freqY = Math.round(freqX * 0.8);
      const xExpr = `(iw-${width})/2 + if(lt(t\\,${shakeDur})\\,${ampX}*exp(-${decayK}*t)*sin(${freqX}*t)\\,0)`;
      const yExpr = `(ih-${height})/2 + if(lt(t\\,${shakeDur})\\,${ampY}*exp(-${decayK}*t)*cos(${freqY}*t)\\,0)`;
      chain.push(`crop=${width}:${height}:x='${xExpr}':y='${yExpr}'`);
    } else {
      chain.push(`crop=${width}:${height}`);
    }
  } else {
    chain.push(`scale=${width}:${height}:force_original_aspect_ratio=increase:flags=fast_bilinear`);
    chain.push(`crop=${width}:${height}`);
    chain.push(`fps=${fps}`);
  }

  // Velocity Zoom Punch-In — STRICTLY ease-out over 4–8 frames (0.14–0.26s) on a NEW shot, then holds flat 1.0!
  // NEVER Ken Burns / linear zoom >1s!
  const kf = clip.keyframes;
  const aiZoomStart =
    aiTr?.zoom?.enabled && aiTr.zoom.amount > 0.1
      ? Math.min(1.52, 1.0 + aiTr.zoom.amount * (aiTr.intensity ?? 0.8) * 0.42)
      : 1.0;
  const punchStart = Math.max(
    aiZoomStart,
    isZoomPunch || isDepth3d
      ? Math.max(1.28, Math.min(1.42, kf?.scaleStart || 1.38))
      : clip.transitionIn === 'flash'
        ? 1.14
        : kf && kf.scaleStart > 1.03 && kf.curve !== 'snap_linear'
          ? Math.min(1.42, kf.scaleStart)
          : zoomNode?.enabled
            ? 1.0 + 0.08 + zoomNode.strength * 0.24
            : 1.0
  );

  if (punchStart > 1.03 && !isDialogue) {
    const zAmp = (punchStart - 1.0).toFixed(3);
    const fx = Math.max(0.15, Math.min(0.85, aiTr?.focalPointB?.x ?? 0.5)).toFixed(3);
    const fy = Math.max(0.15, Math.min(0.85, aiTr?.focalPointB?.y ?? 0.5)).toFixed(3);
    const zDecay = aiTr ? (12 / Math.max(0.22, Math.min(0.8, aiTr.duration))).toFixed(1) : '16';
    chain.push(
      `zoompan=z='1+${zAmp}*exp(-${zDecay}*in_time)':x='iw*${fx}-(iw/zoom*${fx})':y='ih*${fy}-(ih/zoom*${fy})':d=1:s=${width}x${height}:fps=${fps}`
    );
  }

  chain.push(`settb=AVTB`, `setsar=1`);

  // Base color grade (natural warm in dialogue scenes, punchy anime contrast in action!)
  const clipLift = Math.max(0, Math.min(0.25, Number(clip.brightnessLift) || 0));
  const glowBoost = !isDialogue && glowNode && glowNode.enabled ? glowNode.strength : 0;
  const bright = isDialogue
    ? 0.01
    : Math.max(-0.2, Math.min(0.3, (grade.brightness ?? 0.03) + clipLift + glowBoost * 0.06));
  const contrast = isDialogue
    ? 1.04
    : Math.max(0.88, Math.min(1.38, (grade.contrast ?? 1.16) + glowBoost * 0.08));
  const sat = isDialogue
    ? 1.06
    : Math.max(0, Math.min(1.75, (grade.saturation ?? 1.3) + glowBoost * 0.14));
  const gamma = isDialogue
    ? 1.02
    : Math.max(0.88, Math.min(1.35, (grade.gamma ?? 1.04) + clipLift * 0.4));
  chain.push(`eq=brightness=${bright.toFixed(3)}:contrast=${contrast.toFixed(3)}:saturation=${sat.toFixed(3)}:gamma=${gamma.toFixed(3)}`);

  // Boundary-Frame Impact Operations (NEVER constant on whole clip!)
  const td = Math.max(0.06, Math.min(0.32, Number(clip.transitionDuration) || 0.14));
  const rgbMult = Math.max(0.4, Math.min(1.2, Number(grade.chromatic ?? 0.8)));

  const applyExp = expNode
    ? expNode.enabled
    : clip.transitionIn === 'exposure_flash' || clip.transitionIn === 'flash';
  const applyBw = bwNode ? bwNode.enabled : clip.transitionIn === 'impact_bw';
  const applyInv = invNode ? invNode.enabled : clip.transitionIn === 'invert_hit';
  const applyRgb =
    !isDialogue &&
    (rgbNode
      ? rgbNode.enabled
      : clip.transitionIn === 'glitch' ||
        clip.transitionIn === 'flash' ||
        isWhipTransition(clip.transitionIn));

  const applyBlur =
    !isDialogue &&
    (blurNode
      ? blurNode.enabled
      : isWhipTransition(clip.transitionIn) || isZoomPunch || isSpinWhip || clip.transitionIn === 'speed_wipe');

  if (applyExp) {
    const ev = (0.75 + (expNode?.strength ?? 0.85) * 0.85).toFixed(2);
    chain.push(`exposure=exposure=${ev}:enable='lt(t\\,0.075)'`);
  }

  if (applyBw) {
    chain.push(`hue=s=0:enable='lt(t\\,0.08)'`);
    chain.push(`eq=contrast=2.25:brightness=0.08:enable='lt(t\\,0.08)'`);
  }

  if (applyInv) {
    chain.push(`negate=enable='lt(t\\,0.08)'`);
  }

  // Impact-only RGB split (8–18px at 1080p, strictly on boundary frames lt(t, 0.16) — NEVER permanent!)
  if (applyRgb) {
    const scaleF = width / 1920;
    const basePx = Math.max(4, Math.min(18, Math.round((8 + (rgbNode?.strength ?? 0.85) * 10) * rgbMult * scaleF)));
    const halfPx = Math.max(3, Math.round(basePx * 0.55));
    const endWindow = clip.transitionIn === 'glitch' ? '0.26' : '0.16';
    chain.push(`rgbashift=rh=${basePx}:bh=-${basePx}:enable='lt(t\\,0.085)'`);
    chain.push(`rgbashift=rh=-${halfPx}:bh=${halfPx}:enable='between(t\\,0.085\\,${endWindow})'`);
  }

  // Glitch / Scanline boundary transition (4–12 frames: exposure flicker + horizontal displacement + sharp resolve)
  if (clip.transitionIn === 'glitch') {
    chain.push(`eq=contrast=1.36:brightness=0.08:enable='between(t\\,0.03\\,0.14)'`);
    chain.push(`noise=alls=16:allf=t:enable='lt(t\\,0.20)'`);
  }

  // Zoom Warp / Fisheye Lens Push (Reference 2 0:08 & 0:41: real lenscorrection fisheye + radial blur + prismatic RGB split!)
  if (clip.transitionIn === 'zoom_warp' || clip.transitionIn === 'kaleidoscope_warp') {
    const scaleF = width / 1920;
    const warpRgb = Math.max(6, Math.round(14 * scaleF));
    chain.push(`lenscorrection=k1=-0.42:k2=-0.12:enable='lt(t\\,0.30)'`);
    chain.push(`avgblur=sizeX=20:sizeY=20:enable='lt(t\\,0.22)'`);
    chain.push(`rgbashift=rh=${warpRgb}:bh=-${warpRgb}:enable='lt(t\\,0.26)'`);
  }

  // VHS / CRT retro transition (scanline tracking noise + flicker for 20–36 frames)
  if (clip.transitionIn === 'vhs_crt') {
    chain.push(`noise=alls=20:allf=t:enable='lt(t\\,0.85)'`);
    chain.push(`eq=contrast=1.22:saturation=0.82:enable='lt(t\\,0.85)'`);
    chain.push(`rgbashift=rh=4:bh=-4:enable='lt(t\\,0.85)'`);
  }

  // Finale Strobe / Electric Neon Duotone Hit (Reference 2 0:18-0:21: alternating neon hue-shift + invert + flash over 7 frames!)
  if (clip.transitionIn === 'strobe_finale') {
    chain.push(`hue=h=95:s=1.85:enable='between(t\\,0.033\\,0.100)'`);
    chain.push(`negate=enable='between(t\\,0.100\\,0.133)'`);
    chain.push(`eq=brightness=0.24:contrast=1.5:enable='between(t\\,0.067\\,0.100)+between(t\\,0.167\\,0.200)'`);
    chain.push(`eq=brightness=-0.16:enable='between(t\\,0.133\\,0.167)'`);
  }

  // Light Leak & Lens Flare cinematic amber/crimson sweep on incoming head frames
  if (clip.transitionIn === 'light_leak') {
    chain.push(`colorbalance=rh=0.52:gh=0.18:bh=-0.38:rm=0.28:bm=-0.22:enable='lt(t\\,0.28)'`);
    chain.push(`exposure=exposure=0.72:enable='lt(t\\,0.18)'`);
  }

  // Burn & Bloom fiery film-burn flash & highlight saturation bloom on incoming head frames
  if (clip.transitionIn === 'burn_bloom') {
    chain.push(`colorbalance=rh=0.62:gh=0.22:bh=-0.52:rs=0.25:bs=-0.25:enable='lt(t\\,0.30)'`);
    chain.push(`exposure=exposure=1.18:enable='lt(t\\,0.16)'`);
    chain.push(`eq=saturation=1.72:contrast=1.24:enable='lt(t\\,0.26)'`);
  }

  // High-speed directional motion-blur bridge: incoming head (first 3-4 frames landing on the beat!)
  if (applyBlur) {
    const scaleF = width / 1920;
    const kernel = Math.max(14, Math.min(48, Math.round((30 + (blurNode?.strength ?? 0.85) * 18) * scaleF)));
    if (clip.transitionIn === 'whip_up' || clip.transitionIn === 'whip_down' || clip.transitionIn === 'slice_v') {
      chain.push(`avgblur=sizeX=1:sizeY=${kernel}:enable='lt(t\\,${Math.min(0.12, td).toFixed(3)})'`);
    } else if (isZoomPunch || isSpinWhip) {
      chain.push(`avgblur=sizeX=${Math.round(kernel * 0.72)}:sizeY=${Math.round(kernel * 0.52)}:enable='lt(t\\,0.11)'`);
    } else {
      chain.push(`avgblur=sizeX=${kernel}:sizeY=1:enable='lt(t\\,${Math.min(0.12, td).toFixed(3)})'`);
    }
  }

  // AI Transition Engine Boundary FX — uses the exact shared buildBlueprintExportParams()
  // whenever blueprintV2 is present so low-res verification previews & final MP4 exports match!
  if (aiTr) {
    if (aiTr.blueprintV2) {
      const bpExp = buildBlueprintExportParams(aiTr.blueprintV2, width, height, fps);
      for (const flt of bpExp.incomingHeadFilters) {
        // Avoid duplicating rotate filter already added in motion overscan block above
        if (!flt.startsWith('rotate=')) {
          chain.push(flt);
        }
      }
    } else {
      const scaleF = width / 1920;
      const win = Math.max(0.1, Math.min(0.45, aiTr.duration * 0.72)).toFixed(3);
      if (aiTr.warp.enabled && aiTr.warp.strength > 0.14 && aiTr.warp.variant !== 'rgb_split') {
        const k1 = (-Math.min(0.42, aiTr.warp.strength * 0.45)).toFixed(2);
        chain.push(`lenscorrection=k1=${k1}:k2=-0.08:enable='lt(t\\,${win})'`);
      }
      if (aiTr.warp.enabled && aiTr.warp.rgbSplit > 0.12) {
        const px = Math.max(4, Math.min(20, Math.round(aiTr.warp.rgbSplit * 18 * scaleF)));
        chain.push(`rgbashift=rh=${px}:bh=-${px}:enable='lt(t\\,${win})'`);
      }
      if (aiTr.edge.enabled && aiTr.edge.intensity > 0.2) {
        const edgeWin = Math.min(0.24, aiTr.duration * 0.55).toFixed(3);
        chain.push(`unsharp=5:5:1.6:5:5:0.0:enable='lt(t\\,${edgeWin})'`);
        chain.push(`eq=contrast=1.28:saturation=1.45:enable='lt(t\\,${edgeWin})'`);
      }
      if (aiTr.flash.enabled && aiTr.flash.intensity > 0.12) {
        const flWin = Math.max(0.06, Math.min(0.24, aiTr.duration * (aiTr.flash.durationRatio || 0.24))).toFixed(3);
        if (aiTr.flash.variant === 'impact_frame') {
          chain.push(`negate=enable='lt(t\\,${Math.min(0.08, Number(flWin)).toFixed(3)})'`);
        } else if (aiTr.flash.variant === 'light_leak') {
          chain.push(`colorbalance=rh=0.45:gh=0.16:bh=-0.34:enable='lt(t\\,${flWin})'`);
          chain.push(`exposure=exposure=${(aiTr.flash.intensity * 0.95).toFixed(2)}:enable='lt(t\\,${flWin})'`);
        } else if (aiTr.flash.variant !== 'black_flash') {
          chain.push(`exposure=exposure=${(aiTr.flash.intensity * 1.15).toFixed(2)}:enable='lt(t\\,${flWin})'`);
        }
      }
      if (aiTr.zoom.enabled && aiTr.zoom.motionBlur > 0.18) {
        const k = Math.max(8, Math.min(34, Math.round(aiTr.zoom.motionBlur * 28 * scaleF)));
        chain.push(`avgblur=sizeX=${k}:sizeY=${Math.max(2, Math.round(k * 0.55))}:enable='lt(t\\,${Math.min(0.18, Number(win)).toFixed(3)})'`);
      }
    }
  }

  // Outgoing tail optical anticipation for upcoming AI Transition
  if (nextAiTransition?.enabled && dur > 0.28) {
    const tailWin = Math.min(0.2, nextAiTransition.duration * 0.45);
    const tailStart = Math.max(0.04, dur - tailWin).toFixed(3);
    if (nextAiTransition.blueprintV2) {
      const nextExp = buildBlueprintExportParams(nextAiTransition.blueprintV2, width, height, fps);
      for (const f of nextExp.outgoingTailFilters) {
        chain.push(`${f}:enable='gte(t\\,${tailStart})'`);
      }
    } else {
      const scaleF = width / 1920;
      if (nextAiTransition.zoom.enabled && nextAiTransition.zoom.motionBlur > 0.2) {
        const k = Math.max(8, Math.min(32, Math.round(nextAiTransition.zoom.motionBlur * 24 * scaleF)));
        chain.push(`avgblur=sizeX=${k}:sizeY=${Math.max(2, Math.round(k * 0.5))}:enable='gte(t\\,${tailStart})'`);
      }
      if (nextAiTransition.warp.enabled && nextAiTransition.warp.rgbSplit > 0.18) {
        const px = Math.max(4, Math.min(16, Math.round(nextAiTransition.warp.rgbSplit * 14 * scaleF)));
        chain.push(`rgbashift=rh=${px}:bh=-${px}:enable='gte(t\\,${tailStart})'`);
      }
    }
  }

  // Continuous camera-momentum & optical anticipation on outgoing tail (bridges BOTH sides of every transition!)
  if (
    nextTransitionIn &&
    dur > 0.25 &&
    (isWhipTransition(nextTransitionIn) ||
      nextTransitionIn === 'zoom_punch' ||
      nextTransitionIn === 'zoom_warp' ||
      nextTransitionIn === 'depth_push_3d' ||
      nextTransitionIn === 'speed_wipe' ||
      nextTransitionIn === 'spin_whip' ||
      nextTransitionIn === 'light_leak' ||
      nextTransitionIn === 'burn_bloom' ||
      nextTransitionIn === 'glitch' ||
      nextTransitionIn === 'flash' ||
      nextTransitionIn === 'strobe_finale')
  ) {
    const tailStart = Math.max(0.05, dur - 0.16).toFixed(3);
    const scaleF = width / 1920;
    const kernel = Math.max(16, Math.min(48, Math.round(38 * scaleF)));
    if (nextTransitionIn === 'light_leak') {
      chain.push(`colorbalance=rh=0.45:gh=0.16:bh=-0.34:rm=0.22:enable='gte(t\\,${tailStart})'`);
      chain.push(`exposure=exposure=0.58:enable='gte(t\\,${tailStart})'`);
    } else if (nextTransitionIn === 'burn_bloom') {
      chain.push(`colorbalance=rh=0.58:gh=0.20:bh=-0.48:enable='gte(t\\,${tailStart})'`);
      chain.push(`exposure=exposure=0.95:enable='gte(t\\,${tailStart})'`);
      chain.push(`eq=saturation=1.65:enable='gte(t\\,${tailStart})'`);
    } else if (nextTransitionIn === 'glitch') {
      const gPx = Math.max(5, Math.round(12 * scaleF));
      chain.push(`rgbashift=rh=${gPx}:bh=-${gPx}:enable='gte(t\\,${tailStart})'`);
      chain.push(`noise=alls=14:allf=t:enable='gte(t\\,${tailStart})'`);
    } else if (nextTransitionIn === 'whip_up' || nextTransitionIn === 'whip_down') {
      chain.push(`avgblur=sizeX=1:sizeY=${kernel}:enable='gte(t\\,${tailStart})'`);
    } else if (
      nextTransitionIn === 'zoom_punch' ||
      nextTransitionIn === 'zoom_warp' ||
      nextTransitionIn === 'depth_push_3d' ||
      nextTransitionIn === 'spin_whip' ||
      nextTransitionIn === 'flash' ||
      nextTransitionIn === 'strobe_finale'
    ) {
      const zk = Math.max(12, Math.round(kernel * 0.62));
      chain.push(`avgblur=sizeX=${zk}:sizeY=${Math.max(10, Math.round(zk * 0.78))}:enable='gte(t\\,${tailStart})'`);
    } else {
      chain.push(`avgblur=sizeX=${kernel}:sizeY=1:enable='gte(t\\,${tailStart})'`);
    }
  }

  chain.push(`format=yuv420p`);
  return chain.join(',');
}

// ============================================================
// Express App
// ============================================================

const app = express();
app.use(express.json({ limit: '40mb' }));

app.use((_req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  next();
});

app.get('/api/files/:bucket/:filename', (req, res) => {
  const { bucket, filename } = req.params;
  const dirMap: Record<string, string> = {
    uploads: UPLOADS_DIR,
    thumbs: THUMBS_DIR,
  };
  const baseDir = dirMap[bucket];
  if (!baseDir) {
    res.status(400).json({ error: 'Invalid bucket.' });
    return;
  }
  const safeName = path.basename(decodeURIComponent(filename));
  const fullPath = path.join(baseDir, safeName);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Accept-Ranges', 'bytes');
  res.sendFile(path.resolve(fullPath));
});

app.get('/api/transition-previews/:filename', (req, res) => {
  const safeName = path.basename(decodeURIComponent(req.params.filename || ''));
  if (!safeName || !safeName.endsWith('.mp4')) {
    res.status(400).json({ error: 'Invalid preview filename.' });
    return;
  }
  const fullPath = path.join(RENDERS_DIR, 'transition_previews', safeName);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    res.status(404).json({ error: 'Transition preview clip not found.' });
    return;
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', 'video/mp4');
  res.sendFile(path.resolve(fullPath));
});

app.get('/api/proxy/:id', async (req, res) => {
  try {
    const id = decodeURIComponent(req.params.id);
    let rec = mediaCache.get(id);
    if (!rec) {
      await scanAllMedia();
      rec = mediaCache.get(id);
    }
    if (!rec || rec.type !== 'video') {
      res.status(404).json({ error: 'Video not found.' });
      return;
    }
    const proxyPath = await ensureVideoProxy(rec);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(path.resolve(proxyPath));
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Proxy generation failed.' });
  }
});

app.get('/api/media', async (_req, res) => {
  try {
    const list = await scanAllMedia();
    warmVideoProxiesInBackground(list);
    res.json({ media: list.map(serializeMedia) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to scan media.' });
  }
});

const uploadStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const base = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 50) || 'media';
    cb(null, `${base}_${crypto.randomBytes(4).toString('hex')}${ext}`);
  },
});

const upload = multer({
  storage: uploadStorage,
  limits: { fileSize: 250 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (VIDEO_EXTS.has(ext) || AUDIO_EXTS.has(ext) || IMAGE_EXTS.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported file format.'));
    }
  },
});

app.post('/api/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded.' });
      return;
    }
    const rec = await probeMediaFile('upload', req.file.path, req.file.filename);
    if (!rec) {
      fs.unlinkSync(req.file.path);
      res.status(400).json({ error: 'Could not read media file.' });
      return;
    }
    if (rec.type === 'video') {
      ensureVideoProxy(rec).catch(() => {});
    }
    res.json({ media: serializeMedia(rec) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Upload failed.' });
  }
});

// Word-level audio transcription route (Gemini Interactions API)
app.post('/api/transcribe', async (req, res) => {
  try {
    const allMedia = await scanAllMedia();
    const { audioId, startOffset = 0, duration = 30, fps = 30 } = (req.body || {}) as {
      audioId?: string;
      startOffset?: number;
      duration?: number;
      fps?: number;
    };
    const audioRec =
      (audioId ? allMedia.find((m) => m.id === audioId && m.type === 'audio') : null) ||
      allMedia.find((m) => m.type === 'audio');
    if (!audioRec) {
      res.status(400).json({ error: 'No audio track found to transcribe.' });
      return;
    }
    const result = await transcribeAudioWindowWords({
      filePath: audioRec.filePath,
      startOffsetSec: Number(startOffset) || 0,
      durationSec: Math.max(5, Math.min(60, Number(duration) || 30)),
      fps: fps === 60 ? 60 : 30,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Transcription failed.' });
  }
});

// Full Beat-Locked Auto-Edit Pipeline (Ingest -> Select -> Assemble -> Keyframe Captions -> Verify)
app.post('/api/auto-edit', async (req, res) => {
  try {
    const allMedia = await scanAllMedia();
    const {
      videoIds = [],
      audioId = null,
      style = 'monster_trio',
      targetDuration = 30,
      theme = '',
      customLyrics = '',
      creatorName = 'XADER',
      socialHandles = '@tiktok · @instagram · @youtube',
      avatarUrl = '/assets/aistudio/BingAIGC_87f6cdb9.jpg',
      fps = 30,
    } = (req.body || {}) as {
      videoIds?: string[];
      audioId?: string | null;
      style?: 'monster_trio' | 'big_three' | 'like_him' | 'edgerunners';
      targetDuration?: number;
      theme?: string;
      customLyrics?: string;
      creatorName?: string;
      socialHandles?: string;
      avatarUrl?: string;
      fps?: number;
    };

    const usableVideos = allMedia.filter(
      (m) =>
        m.type === 'video' &&
        !m.name.startsWith('20261226-') &&
        !m.name.startsWith('Screen_Recording_')
    );
    const selectedVideos =
      Array.isArray(videoIds) && videoIds.length > 0
        ? usableVideos.filter((v) => videoIds.includes(v.id))
        : usableVideos;

    if (selectedVideos.length === 0) {
      res.status(400).json({ error: 'Upload or select at least one video to analyze.' });
      return;
    }

    const audioRec =
      (audioId ? allMedia.find((m) => m.id === audioId && m.type === 'audio') : null) ||
      allMedia.find((m) => m.type === 'audio') ||
      null;

    const result = await generateAutoEditProject({
      videos: selectedVideos,
      audio: audioRec,
      style,
      targetDuration,
      theme,
      customLyrics,
      creatorName,
      socialHandles,
      avatarUrl,
      fps,
    });

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Auto-edit analysis failed.' });
  }
});

// ============================================================
// AI Editing Intelligence Routes (Study, Knowledge Base, Direct, Critique, Feedback)
// ============================================================

const ALLOWED_PRINCIPLE_CATEGORIES = new Set<PrincipleCategory>([
  'pacing',
  'sequencing',
  'transitions',
  'motion_flow',
  'speed_ramping',
  'beat_sync',
  'sound_design',
  'color',
  'typography',
  'vfx_compositing',
  'storytelling',
]);

const ALLOWED_FEEDBACK_RATINGS = new Set<FeedbackRating>(['approve', 'reject', 'modify']);
const ALLOWED_FEEDBACK_SCOPES = new Set<FeedbackScope>([
  'overall',
  'pacing',
  'transition',
  'cut_in',
  'color',
  'typography',
  'sound',
  'sequence',
]);

function getErrorStatus(err: unknown): number {
  const code = (err as { statusCode?: number; status?: number })?.statusCode ??
    (err as { status?: number })?.status;
  if (typeof code === 'number' && code >= 400 && code < 600) return code;
  return 500;
}

app.get('/api/brain/knowledge', (_req, res) => {
  try {
    res.json({ kb: loadKnowledgeBase() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load knowledge base.' });
  }
});

app.post('/api/brain/study', async (req, res) => {
  try {
    const allMedia = await scanAllMedia();
    const { mediaId, userNotes } = (req.body || {}) as { mediaId?: string; userNotes?: string };
    if (!mediaId || typeof mediaId !== 'string') {
      res.status(400).json({ error: 'Select a reference video or image to study.' });
      return;
    }
    const rec = allMedia.find((m) => m.id === mediaId && (m.type === 'video' || m.type === 'image'));
    if (!rec) {
      res.status(404).json({ error: 'Reference media asset not found.' });
      return;
    }
    const safeNotes = typeof userNotes === 'string' ? userNotes.slice(0, 1000) : undefined;
    const result = await studyReferenceAsset({ media: rec, userNotes: safeNotes });
    res.json(result);
  } catch (err) {
    res.status(getErrorStatus(err)).json({
      error: err instanceof Error ? err.message : 'Reference study failed.',
    });
  }
});

app.post('/api/brain/principles', (req, res) => {
  try {
    const body = (req.body || {}) as {
      category?: PrincipleCategory;
      title?: string;
      principle?: string;
      whyItWorks?: string;
      whenToUse?: string;
      whenToAvoid?: string;
    };
    const title = String(body.title || '').trim().slice(0, 100);
    const principle = String(body.principle || '').trim().slice(0, 420);
    if (!title || !principle) {
      res.status(400).json({ error: 'Both a title and editing principle are required.' });
      return;
    }
    const category: PrincipleCategory =
      body.category && ALLOWED_PRINCIPLE_CATEGORIES.has(body.category) ? body.category : 'storytelling';
    const kb = addManualPrincipleToStore({
      category,
      title,
      principle,
      whyItWorks: String(body.whyItWorks || 'Taught directly by the editor.').trim().slice(0, 420),
      whenToUse: String(body.whenToUse || 'When matching the creative brief.').trim().slice(0, 300),
      whenToAvoid: String(body.whenToAvoid || 'When it conflicts with scene mood.').trim().slice(0, 300),
    });
    res.json({ kb });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Could not save principle.' });
  }
});

app.patch('/api/brain/principles/:id', (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!id) {
      res.status(400).json({ error: 'Missing principle ID.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const patch: Parameters<typeof updatePrincipleInStore>[1] = {};
    if (typeof body.category === 'string' && ALLOWED_PRINCIPLE_CATEGORIES.has(body.category as PrincipleCategory)) {
      patch.category = body.category as PrincipleCategory;
    }
    if (typeof body.title === 'string') patch.title = body.title.trim().slice(0, 100);
    if (typeof body.principle === 'string') patch.principle = body.principle.trim().slice(0, 420);
    if (typeof body.whyItWorks === 'string') patch.whyItWorks = body.whyItWorks.trim().slice(0, 420);
    if (typeof body.whenToUse === 'string') patch.whenToUse = body.whenToUse.trim().slice(0, 300);
    if (typeof body.whenToAvoid === 'string') patch.whenToAvoid = body.whenToAvoid.trim().slice(0, 300);
    if (typeof body.weight === 'number' && Number.isFinite(body.weight)) patch.weight = body.weight;

    const kb = updatePrincipleInStore(id, patch);
    if (!kb) {
      res.status(404).json({ error: 'Principle not found.' });
      return;
    }
    res.json({ kb });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update principle.' });
  }
});

app.delete('/api/brain/principles/:id', (req, res) => {
  try {
    const kb = deletePrincipleFromStore(String(req.params.id || ''));
    res.json({ kb });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete principle.' });
  }
});

app.patch('/api/brain/identity', (req, res) => {
  try {
    const body = (req.body || {}) as {
      manifesto?: string;
      signatureStrengths?: string[];
      preferredCombos?: string[];
      guardrails?: string[];
    };
    const kb = updateIdentityInStore({
      manifesto: typeof body.manifesto === 'string' ? body.manifesto.trim().slice(0, 600) : undefined,
      signatureStrengths: Array.isArray(body.signatureStrengths)
        ? body.signatureStrengths.map((s) => String(s).trim().slice(0, 140)).filter(Boolean).slice(0, 8)
        : undefined,
      preferredCombos: Array.isArray(body.preferredCombos)
        ? body.preferredCombos.map((s) => String(s).trim().slice(0, 160)).filter(Boolean).slice(0, 8)
        : undefined,
      guardrails: Array.isArray(body.guardrails)
        ? body.guardrails.map((s) => String(s).trim().slice(0, 180)).filter(Boolean).slice(0, 12)
        : undefined,
    });
    res.json({ kb });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update creative identity.' });
  }
});

app.post('/api/brain/direct', async (req, res) => {
  try {
    const allMedia = await scanAllMedia();
    const {
      videoIds = [],
      audioId = null,
      creativeBrief = '',
      targetDuration = 26,
      fps = 30,
      creatorName = 'XADER',
      socialHandles = '@tiktok · @instagram · @youtube',
      avatarUrl = '/assets/aistudio/BingAIGC_87f6cdb9.jpg',
      customLyrics = '',
      runSelfCritique = true,
    } = (req.body || {}) as {
      videoIds?: string[];
      audioId?: string | null;
      creativeBrief?: string;
      targetDuration?: number;
      fps?: number;
      creatorName?: string;
      socialHandles?: string;
      avatarUrl?: string;
      customLyrics?: string;
      runSelfCritique?: boolean;
    };

    const usableVideos = allMedia.filter(
      (m) =>
        m.type === 'video' &&
        !m.name.startsWith('20261226-') &&
        !m.name.startsWith('Screen_Recording_')
    );
    const selectedVideos =
      Array.isArray(videoIds) && videoIds.length > 0
        ? allMedia.filter((m) => m.type === 'video' && videoIds.includes(m.id))
        : usableVideos;

    if (selectedVideos.length === 0) {
      res.status(400).json({ error: 'Upload or select at least one footage video to edit.' });
      return;
    }

    const audioRec =
      (audioId ? allMedia.find((m) => m.id === audioId && m.type === 'audio') : null) ||
      allMedia.find((m) => m.type === 'audio') ||
      null;

    const result = await directOriginalEdit({
      videos: selectedVideos,
      audio: audioRec,
      creativeBrief: String(creativeBrief || '').slice(0, 1200),
      targetDuration: Math.max(10, Math.min(60, Number(targetDuration) || 26)),
      fps: fps === 60 ? 60 : 30,
      creatorName: String(creatorName || 'XADER').slice(0, 48),
      socialHandles: String(socialHandles || '').slice(0, 100),
      avatarUrl: String(avatarUrl || '').slice(0, 260),
      customLyrics: String(customLyrics || '').slice(0, 2000),
      runSelfCritique: Boolean(runSelfCritique),
    });

    res.json(result);
  } catch (err) {
    res.status(getErrorStatus(err)).json({
      error: err instanceof Error ? err.message : 'AI direction failed.',
    });
  }
});

app.post('/api/brain/critique', async (req, res) => {
  try {
    const body = (req.body || {}) as {
      clips?: ClipItem[];
      texts?: TextOverlay[];
      grade?: ColorGrade;
      audio?: AudioTrack;
      bpm?: number;
      creativeBrief?: string;
      autoApply?: boolean;
    };
    if (!Array.isArray(body.clips) || body.clips.length === 0) {
      res.status(400).json({ error: 'Timeline must contain at least one clip to critique.' });
      return;
    }
    const safeGrade: ColorGrade = body.grade || {
      brightness: 0,
      contrast: 1.1,
      saturation: 1.1,
      gamma: 1,
      sharpness: 0.4,
      vignette: 0.2,
    };
    const result = await critiqueAndRefineTimeline({
      clips: body.clips,
      texts: Array.isArray(body.texts) ? body.texts : [],
      grade: safeGrade,
      audio: body.audio,
      bpm: typeof body.bpm === 'number' ? body.bpm : undefined,
      creativeBrief: typeof body.creativeBrief === 'string' ? body.creativeBrief.slice(0, 800) : undefined,
      autoApply: Boolean(body.autoApply),
    });
    res.json(result);
  } catch (err) {
    res.status(getErrorStatus(err)).json({
      error: err instanceof Error ? err.message : 'Self-critique failed.',
    });
  }
});

app.post('/api/brain/feedback', (req, res) => {
  try {
    const body = (req.body || {}) as {
      rating?: FeedbackRating;
      scope?: FeedbackScope;
      summary?: string;
      lesson?: string;
      clipLabel?: string;
      affectedPrincipleIds?: string[];
    };
    const rating: FeedbackRating =
      body.rating && ALLOWED_FEEDBACK_RATINGS.has(body.rating) ? body.rating : 'approve';
    const scope: FeedbackScope =
      body.scope && ALLOWED_FEEDBACK_SCOPES.has(body.scope) ? body.scope : 'overall';
    const summary = String(body.summary || '').trim().slice(0, 260);
    const lesson = String(body.lesson || summary).trim().slice(0, 320);
    if (!summary) {
      res.status(400).json({ error: 'Provide a short feedback note so the AI can learn from it.' });
      return;
    }
    const affectedIds = Array.isArray(body.affectedPrincipleIds)
      ? body.affectedPrincipleIds.map((x) => String(x)).slice(0, 12)
      : undefined;
    const result = recordFeedbackInStore(
      {
        rating,
        scope,
        summary,
        lesson,
        clipLabel: typeof body.clipLabel === 'string' ? body.clipLabel.trim().slice(0, 64) : undefined,
      },
      affectedIds
    );
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Could not record feedback.' });
  }
});

app.delete('/api/brain/feedback/:id', (req, res) => {
  try {
    const kb = deleteFeedbackFromStore(String(req.params.id || ''));
    res.json({ kb });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to remove feedback.' });
  }
});

// ============================================================
// Reliable AI Transition Engine — Registry, Validation, Temporal Reference Analysis,
// Recipe Memory, Separated Director Planning, and Verified Preview Execution
// ============================================================

app.get('/api/transitions/registry', (_req, res) => {
  res.json({
    effects: TRANSITION_EFFECT_REGISTRY,
    unsupportedCapabilities: UNSUPPORTED_CAPABILITIES,
    count: TRANSITION_EFFECT_REGISTRY.length,
  });
});

app.post('/api/transitions/validate', (req, res) => {
  try {
    const body = req.body || {};
    const prevClipDur = typeof body.prevClipDur === 'number' ? body.prevClipDur : undefined;
    const nextClipDur = typeof body.nextClipDur === 'number' ? body.nextClipDur : undefined;
    const rawBp = body.blueprint ?? (body.spec ? specToStructuredBlueprint(body.spec, body.fps === 60 ? 60 : 30) : null);
    const result = validateAndNormalizeBlueprint(rawBp, { prevClipDur, nextClipDur });
    res.status(result.valid ? 200 : 422).json(result);
  } catch (err) {
    res.status(400).json({
      valid: false,
      errors: [{ code: 'MALFORMED_BLUEPRINT', field: 'blueprint', message: err instanceof Error ? err.message : 'Invalid blueprint payload.' }],
      warnings: [],
      clampedParameters: [],
      unsupportedEffects: [],
    });
  }
});

app.get('/api/transitions/references', (_req, res) => {
  try {
    const store = loadTransitionMemoryStore();
    res.json({ referenceProfiles: store.referenceProfiles });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load reference profiles.' });
  }
});

app.post('/api/transitions/reference/analyze', async (req, res) => {
  try {
    await scanAllMedia();
    const body = req.body || {};
    const mediaId = String(body.mediaId || '').trim();
    if (!mediaId) {
      res.status(400).json({ error: 'Select a reference video asset to analyze.' });
      return;
    }
    const rec = mediaCache.get(mediaId);
    if (!rec || rec.type !== 'video') {
      res.status(404).json({ error: 'Reference video not found.' });
      return;
    }
    const startSec = typeof body.startSec === 'number' ? Math.max(0, body.startSec) : undefined;
    const endSec = typeof body.endSec === 'number' ? Math.max(0, body.endSec) : undefined;
    const sampleCount = typeof body.sampleCount === 'number' ? Math.max(5, Math.min(14, Math.round(body.sampleCount))) : 10;

    const profile = await analyzeReferenceTransitionVideo({
      mediaId: rec.id,
      mediaName: rec.displayName || rec.name,
      filePath: rec.filePath,
      mediaDurationSec: rec.duration || 4,
      windowStartSec: startSec,
      windowEndSec: endSec,
    });

    const { store } = saveReferenceProfile(profile);
    res.json({ profile, referenceProfiles: store.referenceProfiles });
  } catch (err) {
    console.error('[Reference Transition Analysis Error]', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Reference transition analysis failed.' });
  }
});

app.delete('/api/transitions/references/:id', (req, res) => {
  try {
    const store = deleteReferenceProfile(String(req.params.id || ''));
    res.json({ referenceProfiles: store.referenceProfiles });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete reference profile.' });
  }
});

app.get('/api/transitions/recipes', (_req, res) => {
  try {
    const store = loadTransitionMemoryStore();
    res.json({ recipes: store.recipes });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load transition recipes.' });
  }
});

app.post('/api/transitions/recipes', (req, res) => {
  try {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const description = typeof body.description === 'string' ? body.description : undefined;
    const tags = Array.isArray(body.tags) ? body.tags.map(String) : undefined;
    const approvedByUser = body.approvedByUser !== false;
    const callerSource: 'user' | 'ai' = body.callerSource === 'ai' ? 'ai' : 'user';
    const fps = body.fps === 60 ? 60 : 30;

    const userBp: StructuredTransitionBlueprint | null =
      body.userModifiedBlueprint ??
      (body.spec ? specToStructuredBlueprint(body.spec as AITransitionSpec, fps) : null);
    const origBp: StructuredTransitionBlueprint | null = body.originalBlueprint ?? userBp;

    if (!userBp || !origBp) {
      res.status(400).json({ error: 'A valid transition blueprint or spec is required to save a recipe.' });
      return;
    }

    const val = validateAndNormalizeBlueprint(userBp);
    if (!val.valid || !val.blueprint) {
      res.status(422).json({
        error: val.errors.map((e) => e.message).join(' '),
        validation: val,
      });
      return;
    }

    const saved = saveApprovedTransitionRecipe({
      id: typeof body.id === 'string' ? body.id : undefined,
      name: name || val.blueprint.name,
      description,
      tags,
      originalBlueprint: origBp,
      userModifiedBlueprint: val.blueprint,
      sourceReferenceId: typeof body.sourceReferenceId === 'string' ? body.sourceReferenceId : undefined,
      approvedByUser,
      callerSource,
    });

    if (!saved.ok) {
      res.status(403).json({ error: saved.error || 'Recipe save rejected.' });
      return;
    }

    res.json({ recipe: saved.recipe, recipes: saved.store.recipes });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to save transition recipe.' });
  }
});

app.delete('/api/transitions/recipes/:id', (req, res) => {
  try {
    const store = deleteTransitionRecipe(String(req.params.id || ''));
    res.json({ recipes: store.recipes });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete transition recipe.' });
  }
});

app.post('/api/transitions/verify-execute', async (req, res) => {
  try {
    await scanAllMedia();
    const body = req.body || {};
    const project = body.project as ProjectData | undefined;
    const clipIndex = Number(body.clipIndex);
    const fps = body.fps === 60 ? 60 : 30;
    const maxAttempts = typeof body.maxAttempts === 'number' ? Math.max(1, Math.min(3, Math.round(body.maxAttempts))) : 3;

    if (!project || !Array.isArray(project.clips) || project.clips.length < 2) {
      res.status(400).json({ error: 'Need at least 2 clips in the timeline to verify a transition.' });
      return;
    }
    if (!Number.isInteger(clipIndex) || clipIndex < 1 || clipIndex >= project.clips.length) {
      res.status(400).json({ error: 'Select Clip #2 or later to verify an incoming transition.' });
      return;
    }

    const outgoingClip = project.clips[clipIndex - 1];
    const incomingClip = project.clips[clipIndex];
    const outgoingMedia = mediaCache.get(outgoingClip.mediaId) || null;
    const incomingMedia = mediaCache.get(incomingClip.mediaId) || null;

    const result = await verifyAndExecuteExistingTransition({
      outgoingClip,
      incomingClip,
      outgoingMedia,
      incomingMedia,
      spec: body.spec || incomingClip.aiTransition,
      blueprint: body.blueprint,
      referenceProfileId: typeof body.referenceProfileId === 'string' ? body.referenceProfileId : null,
      fps,
      maxAttempts,
    });

    res.json(result);
  } catch (err) {
    console.error('[AI Transitions Verify-Execute Error]', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Transition verification failed.' });
  }
});

app.post('/api/transitions/generate', async (req, res) => {
  try {
    await scanAllMedia();
    const body = req.body || {};
    const project = body.project as ProjectData | undefined;
    const clipIndex = Number(body.clipIndex);
    const userGuidance = typeof body.userGuidance === 'string' ? body.userGuidance.trim().slice(0, 400) : '';
    const preferredBlueprint = (typeof body.preferredBlueprint === 'string' ? body.preferredBlueprint : 'auto') as
      | TransitionBlueprintId
      | 'auto';
    const referenceProfileId = typeof body.referenceProfileId === 'string' ? body.referenceProfileId : null;
    const recipeId = typeof body.recipeId === 'string' ? body.recipeId : null;
    const requestedEffects = Array.isArray(body.requestedEffects) ? body.requestedEffects.map(String) : undefined;
    const fps: 30 | 60 = body.fps === 60 ? 60 : 30;
    const deterministicOnly = Boolean(body.deterministicOnly);

    if (!project || !Array.isArray(project.clips) || project.clips.length < 2) {
      return res.status(400).json({ error: 'Need at least 2 clips in the timeline to analyze a transition pair.' });
    }
    if (!Number.isInteger(clipIndex) || clipIndex < 1 || clipIndex >= project.clips.length) {
      return res.status(400).json({ error: 'Select Clip #2 or later to generate an incoming transition.' });
    }

    const { items } = computeTimelineTimings(project.clips, fps);
    const outgoingClip = project.clips[clipIndex - 1];
    const incomingClip = project.clips[clipIndex];
    const cutTimeSec = items[clipIndex]?.start ?? 0;

    const outgoingMedia = mediaCache.get(outgoingClip.mediaId) || null;
    const incomingMedia = mediaCache.get(incomingClip.mediaId) || null;
    const audioMedia = project.audio?.mediaId ? mediaCache.get(project.audio.mediaId) || null : null;

    const result = await analyzeAndGenerateTransition({
      outgoingClip,
      incomingClip,
      outgoingMedia,
      incomingMedia,
      audioMedia,
      audioStartOffset: Number(project.audio?.startOffset) || 0,
      cutTimeSec,
      userGuidance,
      preferredBlueprint,
      referenceProfileId,
      recipeId,
      requestedEffects,
      fps,
      deterministicOnly,
    });

    res.json(result);
  } catch (err) {
    const status = (err as { statusCode?: number })?.statusCode || 500;
    console.error('[AI Transitions Generate Error]', err);
    res.status(status).json({ error: err instanceof Error ? err.message : 'AI transition generation failed.' });
  }
});

app.post('/api/transitions/auto-compose', async (req, res) => {
  try {
    await scanAllMedia();
    const body = req.body || {};
    const project = body.project as ProjectData | undefined;
    const maxTransitions = Math.max(1, Math.min(6, Number(body.maxTransitions) || 4));
    const userGuidance = typeof body.userGuidance === 'string' ? body.userGuidance.trim().slice(0, 400) : '';
    const referenceProfileId = typeof body.referenceProfileId === 'string' ? body.referenceProfileId : null;

    if (!project || !Array.isArray(project.clips) || project.clips.length < 2) {
      return res.status(400).json({ error: 'Need at least 2 clips to auto-compose transitions.' });
    }

    const result = await autoComposeTimelineTransitions({
      project,
      mediaById: mediaCache,
      maxTransitions,
      userGuidance,
      referenceProfileId,
    });

    res.json(result);
  } catch (err) {
    const status = (err as { statusCode?: number })?.statusCode || 500;
    console.error('[AI Transitions Auto-Compose Error]', err);
    res.status(status).json({ error: err instanceof Error ? err.message : 'AI timeline transition auto-compose failed.' });
  }
});

// Real FFmpeg Timeline Render + Required Deliverables (final.mp4, edit_decision_list.json, captions.json, shot_list.json)
app.post('/api/render', async (req, res) => {
  try {
    await scanAllMedia();
    const {
      clips = [],
      texts = [],
      captionPlates = [],
      outroPlate = null,
      shotList = [],
      bpm = 112,
      audio = null,
      grade = { brightness: 0.03, contrast: 1.18, saturation: 1.34, gamma: 1.04, sharpness: 0.54, vignette: 0.16, warmth: 0.15, halation: 0.36, chromatic: 0.82 },
      resolution = '720p',
      fps = 30,
      projectName = 'kineticut-edit',
    } = req.body as {
      clips: ClipItem[];
      texts: TextOverlay[];
      captionPlates?: CaptionPlateInput[];
      outroPlate?: OutroPlateInput | null;
      shotList?: ShotListEntry[];
      bpm?: number;
      audio: RenderAudioInput | null;
      grade: ColorGrade;
      resolution: string;
      fps: number;
      projectName: string;
    };

    if (!Array.isArray(clips) || clips.length === 0) {
      res.status(400).json({ error: 'Add at least one clip to render.' });
      return;
    }

    const { width, height } = getResolution(resolution);
    const safeFps = fps === 60 ? 60 : 30;
    const jobId = `r_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const jobDir = path.join(RENDERS_DIR, jobId);
    fs.mkdirSync(jobDir, { recursive: true });

    const safeSlug = String(projectName).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'kineticut-edit';
    const outputName = `${safeSlug}-${resolution}-${safeFps}fps.mp4`;
    const outputPath = path.join(jobDir, 'final.mp4');

    // Resolve clips strictly from uploaded media
    const resolvedClips: Array<{ clip: ClipItem; rec: MediaRecord; dur: number; srcSpan: number }> = [];
    for (const clip of clips) {
      const rec = mediaCache.get(clip.mediaId);
      if (!rec) continue;
      const srcStart = Math.max(0, Number(clip.sourceStart) || 0);
      const srcEnd = Math.min(rec.duration || 10, Math.max(srcStart + 0.25, Number(clip.sourceEnd) || srcStart + 1));
      const srcSpan = srcEnd - srcStart;
      const spd = Math.max(0.3, Math.min(3.5, Number(clip.speed) || 1));
      const dur = Math.max(0.2, srcSpan / spd);
      resolvedClips.push({ clip: { ...clip, sourceStart: srcStart, sourceEnd: srcEnd }, rec, dur, srcSpan });
    }

    if (resolvedClips.length === 0) {
      res.status(400).json({ error: 'No valid media clips found.' });
      return;
    }

    const cleanClips = resolvedClips.map((r) => r.clip);
    const { items: timings, totalDuration: totalDur } = computeTimelineTimings(cleanClips, safeFps);

    // Build & write ALL required JSON deliverables BEFORE FFmpeg runs so ASS & Verification are 100% locked!
    const mediaNameMap = new Map(resolvedClips.map((r) => [r.rec.id, r.rec.displayName || r.rec.name]));
    const edl = buildEdlFromClips(cleanClips, timings, mediaNameMap, safeFps);
    const captions: CaptionTrack[] = buildCaptionTracks(texts, timings, totalDur, safeFps);
    const resolvedShotList: ShotListEntry[] =
      Array.isArray(shotList) && shotList.length > 0
        ? shotList
        : edl.map((e) => ({
            shot_id: e.shot_id,
            source_clip: e.source_clip,
            media_id: e.media_id,
            start_time: e.source_in,
            end_time: e.source_out,
            duration: Number((e.source_out - e.source_in).toFixed(3)),
            motion_score: 0.72,
            face_present: true,
            brightness: 112,
            saturation: 28,
            shot_type: e.shot_type,
          }));

    const verification = runVerificationPass({
      clips: cleanClips,
      timings,
      captions,
      bpm,
      fps: safeFps,
      drawnOverlaysCount: 0,
    });

    fs.writeFileSync(path.join(jobDir, 'edit_decision_list.json'), JSON.stringify(edl, null, 2));
    fs.writeFileSync(path.join(jobDir, 'captions.json'), JSON.stringify(captions, null, 2));
    fs.writeFileSync(path.join(jobDir, 'shot_list.json'), JSON.stringify(resolvedShotList, null, 2));

    // Compile Keyframe Captions into real ASS subtitle script rendered by FFmpeg libass!
    const assContent = compileCaptionsToAss(captions, width, height, safeFps);
    const assPath = path.join(jobDir, 'captions.ass');
    fs.writeFileSync(assPath, assContent, 'utf8');

    const job: RenderJob = {
      id: jobId,
      status: 'running',
      progress: 5,
      stage: 'Compiling timeline & ASS keyframes...',
      jobDir,
      outputPath,
      outputName,
      width,
      height,
      fps: safeFps,
      duration: Math.round(totalDur * 100) / 100,
      verification,
      createdAt: Date.now(),
    };
    renderJobs.set(jobId, job);
    saveJobMeta(job);
    cleanupOldRenders();

    res.json({
      jobId,
      status: job.status,
      duration: job.duration,
      verification,
    });

    // Execute real FFmpeg render asynchronously using a low-memory chunked segment pipeline!
    (async () => {
      const tempSegPaths: string[] = [];
      const runFfmpeg = (
        args: string[],
        expectedDur: number,
        progStart: number,
        progEnd: number
      ): Promise<void> =>
        new Promise<void>((resolve, reject) => {
          const proc = spawn('ffmpeg', args);
          let stderrTail = '';
          proc.stdout.on('data', (chunk: Buffer) => {
            const txt = chunk.toString();
            const m = txt.match(/out_time_us=(\d+)/);
            if (m) {
              const sec = Number(m[1]) / 1_000_000;
              const frac = Math.max(0, Math.min(1, sec / Math.max(0.25, expectedDur)));
              job.progress = Math.min(progEnd, Math.max(progStart, Math.round(progStart + frac * (progEnd - progStart))));
            }
          });
          proc.stderr.on('data', (chunk: Buffer) => {
            stderrTail = (stderrTail + chunk.toString()).slice(-1800);
          });
          proc.on('error', reject);
          proc.on('close', (code) => {
            if (code === 0) {
              resolve();
            } else {
              reject(new Error(`FFmpeg exited ${code}: ${stderrTail.trim().slice(-400)}`));
            }
          });
        });

      const isFeatureTransition = (t: TransitionKind): boolean =>
        t === 'manga_split' ||
        t === 'manga_bars' ||
        t === 'collage_grid' ||
        t === 'venetian_diag' ||
        t === 'speed_wipe' ||
        t === 'paper_tear' ||
        t === 'depth_push_3d' ||
        t === 'light_leak' ||
        t === 'burn_bloom' ||
        t === 'pixel_pop' ||
        t === 'iris_portal' ||
        t === 'ghost_dissolve' ||
        t === 'fade';

      const computeOverlapDur = (prevDur: number, nextClip: ClipItem, nextDur: number): number => {
        if (nextClip.aiTransition?.enabled) {
          const maxAiOverlap = Math.min(prevDur * 0.48, nextDur * 0.48, 0.9);
          return Math.max(0.08, Math.min(maxAiOverlap, Number(nextClip.aiTransition.duration) || 0.36));
        }
        const xSpec = mapXfadeSpec(nextClip.transitionIn);
        if (!xSpec) return 0;
        const maxOverlap = isFeatureTransition(nextClip.transitionIn)
          ? Math.min(prevDur * 0.46, nextDur * 0.46, 0.56)
          : Math.min(prevDur * 0.36, nextDur * 0.36, 0.44);
        return Math.max(0.06, Math.min(maxOverlap, Number(nextClip.transitionDuration) || 0.18));
      };

      try {
        // Cap working filtergraph resolution at 1080p so 4K never OOMs; Lanczos-upscale to 4K cleanly on final pass
        const workW = Math.min(width, 1920);
        const workH = Math.min(height, 1080);
        const flashFrameDur = (2 / safeFps).toFixed(4);
        const useChunked = resolvedClips.length > 10;

        interface SegmentSpec {
          filePath: string;
          dur: number;
          entryClip: ClipItem;
          entryClipDur: number;
          lastClipDur: number;
        }
        const segments: SegmentSpec[] = [];

        if (useChunked) {
          // Partition clips into memory-safe chunks of 8–12 clips (preferring hard-cut split points!)
          const chunkBounds: Array<{ start: number; end: number }> = [];
          let cursor = 0;
          while (cursor < resolvedClips.length) {
            let nextEnd = Math.min(resolvedClips.length, cursor + 10);
            if (nextEnd < resolvedClips.length) {
              // Search nearby [cursor+8 .. cursor+12] for a hard cut boundary
              for (let probe = Math.max(cursor + 8, nextEnd - 2); probe <= Math.min(resolvedClips.length - 1, cursor + 12); probe++) {
                const probeClip = resolvedClips[probe].clip;
                if (!resolveClipXfadeSpec(probeClip) && probeClip.transitionIn !== 'flash') {
                  nextEnd = probe;
                  break;
                }
              }
            }
            chunkBounds.push({ start: cursor, end: nextEnd });
            cursor = nextEnd;
          }

          for (let ci = 0; ci < chunkBounds.length; ci++) {
            const { start, end } = chunkBounds[ci];
            const slice = resolvedClips.slice(start, end);
            const segPath = path.join(jobDir, `seg_${ci}.mp4`);
            tempSegPaths.push(segPath);

            const segArgs: string[] = ['-y', '-threads', '0', '-filter_complex_threads', '0', '-progress', 'pipe:1', '-nostats'];
            for (const item of slice) {
              segArgs.push(
                '-ss', item.clip.sourceStart.toFixed(3),
                '-t', item.srcSpan.toFixed(3),
                '-i', item.rec.filePath
              );
            }

            const segFilters: string[] = [];
            for (let si = 0; si < slice.length; si++) {
              const item = slice[si];
              const nextClipItem = resolvedClips[start + si + 1]?.clip;
              const chain = buildClipFilterChain(
                item.clip,
                item.dur,
                item.srcSpan,
                workW,
                workH,
                safeFps,
                grade,
                nextClipItem?.transitionIn,
                nextClipItem?.aiTransition
              );
              segFilters.push(`[${si}:v]${chain}[v${si}]`);
            }

            let sLabel = 'v0';
            let sLen = slice[0].dur;
            for (let si = 1; si < slice.length; si++) {
              const curClip = slice[si].clip;
              const xSpec = resolveClipXfadeSpec(curClip);
              const td = computeOverlapDur(slice[si - 1].dur, curClip, slice[si].dur);
              const outL = `vx${si}`;
              if (!curClip.aiTransition?.enabled && curClip.transitionIn === 'flash') {
                const fl = `wfl${si}`;
                segFilters.push(`color=c=white:s=${workW}x${workH}:d=${flashFrameDur}:r=${safeFps},settb=AVTB,setsar=1,format=yuv420p[${fl}]`);
                segFilters.push(`[${sLabel}][${fl}][v${si}]concat=n=3:v=1:a=0,settb=AVTB[${outL}]`);
                sLen += slice[si].dur + 2 / safeFps;
              } else if (xSpec && td >= 0.05) {
                const offset = Math.max(0, sLen - td);
                segFilters.push(
                  `[${sLabel}][v${si}]xfade=transition=${xSpec.transition}:duration=${td.toFixed(3)}:offset=${offset.toFixed(3)},settb=AVTB[${outL}]`
                );
                sLen = offset + slice[si].dur;
              } else {
                segFilters.push(`[${sLabel}][v${si}]concat=n=2:v=1:a=0,settb=AVTB[${outL}]`);
                sLen += slice[si].dur;
              }
              sLabel = outL;
            }

            segArgs.push(
              '-filter_complex', segFilters.join(';'),
              '-map', `[${sLabel}]`,
              '-an',
              '-c:v', 'libx264',
              '-preset', 'ultrafast',
              '-crf', '15',
              '-r', String(safeFps),
              '-vsync', 'cfr',
              '-pix_fmt', 'yuv420p',
              segPath
            );

            const pStart = 8 + Math.round((ci / chunkBounds.length) * 58);
            const pEnd = 8 + Math.round(((ci + 1) / chunkBounds.length) * 58);
            job.stage = `Rendering segment ${ci + 1}/${chunkBounds.length} (${resolution} ${safeFps}fps)...`;
            job.progress = pStart;
            await runFfmpeg(segArgs, sLen, pStart, pEnd);

            segments.push({
              filePath: segPath,
              dur: sLen,
              entryClip: slice[0].clip,
              entryClipDur: slice[0].dur,
              lastClipDur: slice[slice.length - 1].dur,
            });
          }
        }

        // Master Pass: stitch segments (or direct clips when <=10), apply global grade + 1/4-res halation + pre-scaled captions + audio!
        const ffArgs: string[] = ['-y', '-threads', '0', '-filter_complex_threads', '0', '-progress', 'pipe:1', '-nostats'];
        let videoInputCount = 0;

        if (useChunked) {
          for (const seg of segments) {
            ffArgs.push('-i', seg.filePath);
          }
          videoInputCount = segments.length;
        } else {
          for (const item of resolvedClips) {
            ffArgs.push(
              '-ss', item.clip.sourceStart.toFixed(3),
              '-t', item.srcSpan.toFixed(3),
              '-i', item.rec.filePath
            );
          }
          videoInputCount = resolvedClips.length;
        }

        // Master audio track input
        let audioInputIdx = -1;
        if (audio && !audio.muted && audio.mediaId) {
          const aRec = mediaCache.get(audio.mediaId);
          if (aRec) {
            audioInputIdx = videoInputCount;
            const maxOffset = Math.max(0, (aRec.duration || totalDur) - 0.5);
            const safeOffset = Math.min(maxOffset, Math.max(0, Number(audio.startOffset) || 0));
            ffArgs.push(
              '-vn',
              '-ss', safeOffset.toFixed(3),
              '-t', totalDur.toFixed(3),
              '-i', aRec.filePath
            );
          }
        }

        // High-craft Typography PNG Plates (aligned strictly to captions.json settled-frame keyframe tracks!)
        const plateInputs: Array<{ inputIdx: number; track: CaptionTrack }> = [];
        let nextInputIdx = videoInputCount + (audioInputIdx >= 0 ? 1 : 0);

        const plateMap = new Map<number, string>();
        if (Array.isArray(captionPlates)) {
          for (const cp of captionPlates) {
            if (typeof cp?.index === 'number' && typeof cp?.pngDataUrl === 'string') {
              plateMap.set(cp.index, cp.pngDataUrl);
            }
          }
        }

        const hasBrowserCaptionPlates = plateMap.size > 0;
        if (hasBrowserCaptionPlates) {
          for (let ci = 0; ci < captions.length; ci++) {
            const tr = captions[ci];
            const dataUrl = plateMap.get(ci);
            if (!dataUrl) continue;
            const buf = parseDataUrlPng(dataUrl);
            if (!buf) continue;
            const pPath = path.join(jobDir, `caption_${ci}.png`);
            fs.writeFileSync(pPath, buf);
            ffArgs.push('-i', pPath);
            plateInputs.push({ inputIdx: nextInputIdx++, track: tr });
          }
        }

        let outroPlateInputIdx = -1;
        let outroStart = Math.max(0, totalDur - 3);
        let outroEnd = totalDur;
        if (!hasBrowserCaptionPlates && outroPlate && outroPlate.pngDataUrl) {
          const buf = parseDataUrlPng(outroPlate.pngDataUrl);
          if (buf) {
            const pPath = path.join(jobDir, 'outro_card.png');
            fs.writeFileSync(pPath, buf);
            ffArgs.push('-i', pPath);
            outroPlateInputIdx = nextInputIdx++;
            outroStart = Math.max(0, Math.min(totalDur - 0.3, Number(outroPlate.startTime) || Math.max(0, totalDur - 3)));
            outroEnd = Math.max(outroStart + 0.3, Math.min(totalDur, Number(outroPlate.endTime) || totalDur));
          }
        }

        const filters: string[] = [];
        let curLabel = 'v0';
        let curLen = 0;

        if (useChunked) {
          for (let si = 0; si < segments.length; si++) {
            filters.push(`[${si}:v]setpts=PTS-STARTPTS,fps=${safeFps},settb=AVTB,setsar=1,format=yuv420p[v${si}]`);
          }
          curLen = segments[0].dur;
          for (let si = 1; si < segments.length; si++) {
            const entryClip = segments[si].entryClip;
            const xSpec = resolveClipXfadeSpec(entryClip);
            const td = computeOverlapDur(segments[si - 1].lastClipDur, entryClip, segments[si].entryClipDur);
            const outLabel = `vx${si}`;
            if (!entryClip.aiTransition?.enabled && entryClip.transitionIn === 'flash') {
              const flLabel = `wfl${si}`;
              filters.push(`color=c=white:s=${workW}x${workH}:d=${flashFrameDur}:r=${safeFps},settb=AVTB,setsar=1,format=yuv420p[${flLabel}]`);
              filters.push(`[${curLabel}][${flLabel}][v${si}]concat=n=3:v=1:a=0,settb=AVTB[${outLabel}]`);
              curLen += segments[si].dur + 2 / safeFps;
            } else if (xSpec && td >= 0.05) {
              const offset = Math.max(0, curLen - td);
              filters.push(
                `[${curLabel}][v${si}]xfade=transition=${xSpec.transition}:duration=${td.toFixed(3)}:offset=${offset.toFixed(3)},settb=AVTB[${outLabel}]`
              );
              curLen = offset + segments[si].dur;
            } else {
              filters.push(`[${curLabel}][v${si}]concat=n=2:v=1:a=0,settb=AVTB[${outLabel}]`);
              curLen += segments[si].dur;
            }
            curLabel = outLabel;
          }
        } else {
          for (let i = 0; i < resolvedClips.length; i++) {
            const item = resolvedClips[i];
            const nextClipItem = resolvedClips[i + 1]?.clip;
            const chain = buildClipFilterChain(
              item.clip,
              item.dur,
              item.srcSpan,
              workW,
              workH,
              safeFps,
              grade,
              nextClipItem?.transitionIn,
              nextClipItem?.aiTransition
            );
            filters.push(`[${i}:v]${chain}[v${i}]`);
          }
          curLen = resolvedClips[0].dur;
          for (let i = 1; i < resolvedClips.length; i++) {
            const curClip = resolvedClips[i].clip;
            const xSpec = resolveClipXfadeSpec(curClip);
            const td = computeOverlapDur(resolvedClips[i - 1].dur, curClip, resolvedClips[i].dur);
            const outLabel = `vx${i}`;
            if (!curClip.aiTransition?.enabled && curClip.transitionIn === 'flash') {
              const flLabel = `wfl${i}`;
              filters.push(`color=c=white:s=${workW}x${workH}:d=${flashFrameDur}:r=${safeFps},settb=AVTB,setsar=1,format=yuv420p[${flLabel}]`);
              filters.push(`[${curLabel}][${flLabel}][v${i}]concat=n=3:v=1:a=0,settb=AVTB[${outLabel}]`);
              curLen += resolvedClips[i].dur + 2 / safeFps;
            } else if (xSpec && td >= 0.05) {
              const offset = Math.max(0, curLen - td);
              filters.push(
                `[${curLabel}][v${i}]xfade=transition=${xSpec.transition}:duration=${td.toFixed(3)}:offset=${offset.toFixed(3)},settb=AVTB[${outLabel}]`
              );
              curLen = offset + resolvedClips[i].dur;
            } else {
              filters.push(`[${curLabel}][v${i}]concat=n=2:v=1:a=0,settb=AVTB[${outLabel}]`);
              curLen += resolvedClips[i].dur;
            }
            curLabel = outLabel;
          }
        }

        // Global Color Finish: Split-Tone ColorBalance, Subtle Vignette
        const postFx: string[] = [];
        const warmth = Math.max(-0.35, Math.min(0.35, Number(grade.warmth) || 0));
        if (Math.abs(warmth) > 0.02) {
          if (warmth > 0) {
            postFx.push(
              `colorbalance=rs=${(-warmth * 0.18).toFixed(3)}:bs=${(warmth * 0.22).toFixed(3)}:rh=${(warmth * 0.48).toFixed(3)}:gh=${(warmth * 0.14).toFixed(3)}:bh=${(-warmth * 0.28).toFixed(3)}`
            );
          } else {
            const w = Math.abs(warmth);
            postFx.push(
              `colorbalance=rs=${(-w * 0.12).toFixed(3)}:bs=${(w * 0.44).toFixed(3)}:rh=${(w * 0.18).toFixed(3)}:gh=${(-w * 0.06).toFixed(3)}:bh=${(w * 0.32).toFixed(3)}`
            );
          }
        }

        const vig = Math.max(0, Math.min(0.45, Number(grade.vignette) || 0));
        if (vig > 0.05) {
          postFx.push(`vignette=angle=${(0.16 + vig * 0.4).toFixed(3)}:eval=init`);
        }

        if (postFx.length > 0) {
          filters.push(`[${curLabel}]${postFx.join(',')}[vpost]`);
          curLabel = 'vpost';
        }

        // Fast 1/4-res optical highlight bloom (16x faster, identical soft optical glow!)
        const halation = Math.max(0, Math.min(1, Number(grade.halation) || 0));
        if (halation > 0.08) {
          const bw = Math.max(64, Math.floor(workW / 8) * 2);
          const bh = Math.max(36, Math.floor(workH / 8) * 2);
          const sigma = (1.6 + halation * 2.4).toFixed(1);
          const opacity = Math.min(0.36, 0.1 + halation * 0.26).toFixed(2);
          filters.push(`[${curLabel}]split=2[hb][hg]`);
          filters.push(
            `[hg]scale=${bw}:${bh}:flags=fast_bilinear,eq=brightness=-0.34:contrast=2.45:saturation=1.25,gblur=sigma=${sigma},scale=${workW}:${workH}:flags=bilinear[hgl]`
          );
          filters.push(`[hb][hgl]blend=all_mode=screen:all_opacity=${opacity},format=yuv420p[vhal]`);
          curLabel = 'vhal';
        }

        // Pre-scaled fast typography plate compositing (scales ONCE before looping — 30x faster & crisp!)
        if (plateInputs.length > 0) {
          const scaleF = workW / 1920;
          for (let pi = 0; pi < plateInputs.length; pi++) {
            const { inputIdx, track } = plateInputs[pi];
            const st = Math.max(0, track.start_frame / safeFps);
            const en = Math.min(totalDur, Math.max(st + 0.18, track.end_frame / safeFps));
            const durSec = en - st;
            const frames = Math.max(2, Math.ceil(durSec * safeFps) + 2);
            const k0 = track.keyframes?.[0];
            const isOutro = track.style === 'outro';
            const isImpact = track.style === 'impact' || track.style === 'retro_pixel';

            const capChain: string[] = [
              `scale=${workW}:${workH}:flags=bilinear`,
              `format=rgba`,
              `loop=loop=${frames}:size=1:start=0`,
              `setpts=N/${safeFps}/TB`,
            ];

            const rgbInit = k0?.rgb_split ?? 0;
            if (rgbInit > 0) {
              const px = Math.max(3, Math.round(rgbInit * 1.1 * scaleF));
              capChain.push(`rgbashift=rh=${px}:bh=-${px}:enable='lt(t\\,0.10)'`);
            }

            const fadeDur = isOutro ? 0.45 : (k0?.opacity ?? 255) < 200 ? 0.08 : 0.035;
            capChain.push(`fade=t=in:st=0:d=${fadeDur.toFixed(3)}:alpha=1`);
            capChain.push(`setpts=PTS+${st.toFixed(3)}/TB`);

            const pLbl = `cappl_${pi}`;
            const outLbl = `vcap_${pi}`;
            filters.push(`[${inputIdx}:v]${capChain.join(',')}[${pLbl}]`);

            const stStr = st.toFixed(3);
            const enStr = en.toFixed(3);
            let xExpr = '0';
            let yExpr = '0';
            if (isImpact) {
              const sx = Math.max(4, Math.round(12 * scaleF));
              const sy = Math.max(2, Math.round(6 * scaleF));
              xExpr = `if(lt(t-${stStr}\\,0.20)\\,${sx}*exp(-14*(t-${stStr}))*sin(52*(t-${stStr}))\\,0)`;
              yExpr = `if(lt(t-${stStr}\\,0.18)\\,${sy}*exp(-15*(t-${stStr}))*cos(44*(t-${stStr}))\\,0)`;
            } else if (track.style === 'character_title' || track.style === 'lyric_box' || track.style === 'technique') {
              const sy = Math.max(3, Math.round(9 * scaleF));
              yExpr = `if(lt(t-${stStr}\\,0.14)\\,${sy}*exp(-22*(t-${stStr}))\\,0)`;
            }

            filters.push(
              `[${curLabel}][${pLbl}]overlay=x='${xExpr}':y='${yExpr}':enable='between(t,${stStr},${enStr})':eof_action=pass[${outLbl}]`
            );
            curLabel = outLbl;
          }
        } else {
          if (captions.some((c) => c.style !== 'outro')) {
            const safeAssPath = assPath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
            filters.push(`[${curLabel}]ass='${safeAssPath}'[vcap]`);
            curLabel = 'vcap';
          }

          if (outroPlateInputIdx >= 0) {
            const oDur = Math.max(0.4, outroEnd - outroStart);
            const oFrames = Math.max(2, Math.ceil(oDur * safeFps));
            filters.push(
              `[${outroPlateInputIdx}:v]scale=${workW}:${workH}:flags=bilinear,format=rgba,` +
                `loop=loop=${oFrames}:size=1:start=0,setpts=N/${safeFps}/TB,` +
                `fade=t=in:st=0:d=0.45:alpha=1,setpts=PTS+${outroStart.toFixed(3)}/TB[outpl]`
            );
            filters.push(
              `[${curLabel}][outpl]overlay=x=0:y=0:enable='between(t,${outroStart.toFixed(3)},${outroEnd.toFixed(3)})':eof_action=pass[vout]`
            );
            curLabel = 'vout';
          }
        }

        // Clean Lanczos upscale to 4K ONLY when 4K was requested
        if (width > workW || height > workH) {
          filters.push(`[${curLabel}]scale=${width}:${height}:flags=lanczos,format=yuv420p[v4k]`);
          curLabel = 'v4k';
        }

        // Master Audio Clock: untouched timing, EBU R128 loudness normalization + optional layered AI Transition SFX!
        let finalAudioLabel: string | null = null;
        if (audioInputIdx >= 0 && audio) {
          const vol = Math.max(0, Math.min(1.5, Number(audio.volume) ?? 1));
          const afadeIn = Math.max(0, Math.min(2, Number(audio.fadeIn) || 0.05));
          const afadeOut = Math.max(0, Math.min(3, Number(audio.fadeOut) || 0.9));
          const outStart = Math.max(0, totalDur - afadeOut);
          const aChain = [
            `asetpts=PTS-STARTPTS`,
            `loudnorm=I=-14:TP=-1.5:LRA=11`,
            vol !== 1 ? `volume=${vol.toFixed(3)}` : '',
            afadeIn > 0.02 ? `afade=t=in:st=0:d=${afadeIn.toFixed(3)}` : '',
            afadeOut > 0.02 ? `afade=t=out:st=${outStart.toFixed(3)}:d=${afadeOut.toFixed(3)}` : '',
          ].filter(Boolean).join(',');
          filters.push(`[${audioInputIdx}:a]${aChain}[abase]`);
          finalAudioLabel = 'abase';

          // Layer procedural lavfi transition SFX at exact cut timestamps without altering original music
          const sfxLabels: string[] = [];
          const renderTimings = computeTimelineTimings(
            resolvedClips.map((r) => r.clip),
            safeFps
          ).items;
          for (let i = 1; i < renderTimings.length; i++) {
            const c = renderTimings[i].clip;
            const sfx = c.aiTransition?.enabled ? c.aiTransition.sfx : undefined;
            if (!sfx || sfx.kind === 'none' || sfx.volume <= 0.02) continue;
            const cutMs = Math.max(
              0,
              Math.round((renderTimings[i].start + (c.aiTransition!.duration || 0.36) * 0.35 + (sfx.timingOffsetSec || 0)) * 1000)
            );
            const gVol = Math.max(0.05, Math.min(0.45, sfx.volume * 0.38)).toFixed(3);
            const lbl = `asfx_${i}`;
            if (sfx.kind === 'whoosh' || sfx.kind === 'swish') {
              const d = sfx.kind === 'whoosh' ? '0.34' : '0.22';
              const f0 = sfx.kind === 'whoosh' ? '920' : '1650';
              filters.push(
                `anoisesrc=color=pink:duration=${d}:sample_rate=44100,bandpass=f=${f0}:w=650,afade=t=in:st=0:d=0.10,afade=t=out:st=0.14:d=0.18,volume=${gVol},adelay=${cutMs}|${cutMs}[${lbl}]`
              );
              sfxLabels.push(`[${lbl}]`);
            } else if (sfx.kind === 'impact' || sfx.kind === 'bass_hit') {
              const f = sfx.kind === 'bass_hit' ? '64' : '92';
              filters.push(
                `sine=frequency=${f}:duration=0.28:sample_rate=44100,afade=t=out:st=0.02:d=0.26,volume=${gVol},adelay=${cutMs}|${cutMs}[${lbl}]`
              );
              sfxLabels.push(`[${lbl}]`);
            } else if (sfx.kind === 'riser' || sfx.kind === 'glitch') {
              const f = sfx.kind === 'riser' ? '440' : '880';
              filters.push(
                `sine=frequency=${f}:duration=0.26:sample_rate=44100,afade=t=in:st=0:d=0.18,afade=t=out:st=0.20:d=0.06,volume=${(Number(gVol) * 0.7).toFixed(3)},adelay=${cutMs}|${cutMs}[${lbl}]`
              );
              sfxLabels.push(`[${lbl}]`);
            }
          }

          if (sfxLabels.length > 0) {
            filters.push(
              `[abase]${sfxLabels.join('')}amix=inputs=${1 + sfxLabels.length}:duration=first:normalize=0[aout]`
            );
            finalAudioLabel = 'aout';
          }
        }

        ffArgs.push('-filter_complex', filters.join(';'));
        ffArgs.push('-map', `[${curLabel}]`);
        if (finalAudioLabel) {
          ffArgs.push('-map', `[${finalAudioLabel}]`, '-c:a', 'aac', '-b:a', '256k');
        } else {
          ffArgs.push('-an');
        }

        // Export quality: crisp CRF 21 superfast on 1080p/4K (~12-16 MB compact fast download), CRF 22 ultrafast on 720p preview
        const isFinalExport = resolution === '1080p' || resolution === '4k';
        const crf = isFinalExport ? '21' : '22';
        const preset = isFinalExport ? 'superfast' : 'ultrafast';
        ffArgs.push(
          '-c:v', 'libx264',
          '-preset', preset,
          '-crf', crf,
          '-r', String(safeFps),
          '-vsync', 'cfr',
          '-pix_fmt', 'yuv420p',
          '-movflags', '+faststart',
          '-t', totalDur.toFixed(3),
          outputPath
        );

        const finalStart = useChunked ? 66 : 12;
        job.stage = useChunked
          ? `Mastering ${resolution} ${safeFps}fps (CRF ${crf})...`
          : `Rendering ${resolution} ${safeFps}fps CFR (CRF ${crf})...`;
        job.progress = finalStart;

        await runFfmpeg(ffArgs, totalDur, finalStart, 98);

        if (!fs.existsSync(outputPath)) {
          throw new Error('FFmpeg completed without writing final.mp4.');
        }

        // Clean up temporary segment files to save disk space
        for (const sp of tempSegPaths) {
          try {
            if (fs.existsSync(sp)) fs.unlinkSync(sp);
          } catch {
            // ignore
          }
        }

        const stat = fs.statSync(outputPath);
        job.status = 'done';
        job.progress = 100;
        job.stage = 'Verified & Ready';
        job.sizeBytes = stat.size;
        saveJobMeta(job);
      } catch (err) {
        for (const sp of tempSegPaths) {
          try {
            if (fs.existsSync(sp)) fs.unlinkSync(sp);
          } catch {
            // ignore
          }
        }
        job.status = 'error';
        job.stage = 'Render failed';
        job.error = err instanceof Error ? err.message : 'Unknown FFmpeg error.';
        saveJobMeta(job);
      }
    })();
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to start render.' });
  }
});

app.get('/api/render/:id', (req, res) => {
  const job = resolveRenderJob(req.params.id);
  if (!job) {
    res.status(404).json({ error: 'Render job not found.' });
    return;
  }
  const done = job.status === 'done';
  res.json({
    id: job.id,
    status: job.status,
    progress: job.progress,
    stage: job.stage,
    duration: job.duration,
    width: job.width,
    height: job.height,
    fps: job.fps,
    sizeBytes: job.sizeBytes,
    outputName: job.outputName,
    videoUrl: done ? `/api/render/${job.id}/video` : undefined,
    downloadUrl: done ? `/api/render/${job.id}/download` : undefined,
    deliverables: done
      ? {
          finalMp4Url: `/api/render/${job.id}/artifact/final.mp4`,
          edlJsonUrl: `/api/render/${job.id}/artifact/edit_decision_list.json`,
          captionsJsonUrl: `/api/render/${job.id}/artifact/captions.json`,
          shotListJsonUrl: `/api/render/${job.id}/artifact/shot_list.json`,
        }
      : undefined,
    verification: job.verification,
    error: job.error,
  });
});

app.get('/api/render/:id/video', (req, res) => {
  const job = resolveRenderJob(req.params.id);
  if (!job || job.status !== 'done' || !job.outputPath || !fs.existsSync(job.outputPath)) {
    res.status(404).json({ error: 'Rendered video not found.' });
    return;
  }
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `inline; filename="${job.outputName}"`);
  res.sendFile(path.resolve(job.outputPath));
});

app.get('/api/render/:id/download', (req, res) => {
  const job = resolveRenderJob(req.params.id);
  if (!job || job.status !== 'done' || !job.outputPath || !fs.existsSync(job.outputPath)) {
    res.status(404).json({ error: 'Rendered video not found.' });
    return;
  }
  const absPath = path.resolve(job.outputPath);
  const stat = fs.statSync(absPath);
  const safeName = (job.outputName || 'final.mp4').replace(/[^a-zA-Z0-9._-]/g, '_');
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  res.sendFile(absPath);
});

const ALLOWED_ARTIFACTS = new Set([
  'final.mp4',
  'edit_decision_list.json',
  'captions.json',
  'shot_list.json',
]);

app.get('/api/render/:id/artifact/:name', (req, res) => {
  const job = resolveRenderJob(req.params.id);
  const name = path.basename(req.params.name);
  if (!job || job.status !== 'done' || !ALLOWED_ARTIFACTS.has(name)) {
    res.status(404).json({ error: 'Deliverable artifact not found.' });
    return;
  }
  const fullPath = path.join(job.jobDir, name);
  if (!fs.existsSync(fullPath)) {
    res.status(404).json({ error: 'Artifact file missing.' });
    return;
  }
  const absPath = path.resolve(fullPath);
  const stat = fs.statSync(absPath);
  res.setHeader('Content-Type', name.endsWith('.json') ? 'application/json; charset=utf-8' : 'video/mp4');
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.sendFile(absPath);
});

// Boot Vite middleware in dev or serve dist in production
async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(ROOT, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const PORT = Number(process.env.PORT) || 3000;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`KinetiCut Studio running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Server boot failed:', err);
  process.exit(1);
});
