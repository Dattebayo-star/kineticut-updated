import { GoogleGenAI } from '@google/genai';
import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  SLOW_TRANSITION_KINDS,
  TRANSITION_LABELS,
  computeTimelineTimings,
  getTransitionSettleFrames,
  type AudioTrack,
  type ClipItem,
  type ColorGrade,
  type CritiqueDimension,
  type CritiqueReport,
  type DirectorDecisionLog,
  type EditPhase,
  type EditingKnowledgeBase,
  type EffectNode,
  type PrincipleCategory,
  type ProjectData,
  type ReferenceTelemetry,
  type ShotListEntry,
  type TextOverlay,
  type TextStyle,
  type TextTone,
  type TimelineRefinementPatch,
  type TransitionKind,
  type VelocityCurve,
} from '../types';
import {
  analyzeAudioTrack,
  analyzeVideoShots,
  type AnalyzedAudio,
  type AnalyzedShot,
  type MediaRecordLike,
} from './autoEditor';
import { buildCaptionTracks, buildKeyframesForStyle, mapToCanonicalStyle } from './captionEngine';
import {
  loadKnowledgeBase,
  recordStudiedReference,
  saveDirectorAndCritiqueState,
} from './knowledgeStore';
import { buildEdlFromClips, runVerificationPass } from './verifier';

const MODEL_ID = 'gemini-helium';

const VALID_CATEGORIES = new Set<PrincipleCategory>([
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

const VALID_TRANSITIONS = new Set<TransitionKind>(Object.keys(TRANSITION_LABELS) as TransitionKind[]);

const VALID_VELOCITY = new Set<VelocityCurve>(['flat', 'impact_ramp', 'ramp_down', 'ramp_up']);

const VALID_PHASES = new Set<EditPhase>([
  'opening',
  'character',
  'breather',
  'drop',
  'volley',
  'hero',
  'climax',
  'dialogue',
  'outro',
]);

const VALID_TEXT_STYLES = new Set<TextStyle>([
  'thin_glow',
  'scene_ink',
  'bg_giant_name',
  'lyric_box',
  'impact',
  'character_title',
  'technique',
  'retro_pixel',
  'punch_quote',
  'clean_dialogue',
  'echo_serif',
  'hero_title',
  'floating_lyric',
  'stacked_dialogue',
  'quote_title',
  'power_3d',
  'chrome_impact',
  'outro_card',
]);

const VALID_TONES = new Set<TextTone>(['white', 'crimson', 'cyan', 'gold']);

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    const err = new Error(
      'GEMINI_API_KEY is not configured on the server. Set GEMINI_API_KEY in the environment to use AI study, direction, and critique.'
    ) as Error & { statusCode?: number };
    err.statusCode = 503;
    throw err;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function runFf(args: string[], timeoutMs = 35000): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const outChunks: Buffer[] = [];
    let errText = '';
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);
    proc.stdout.on('data', (d: Buffer) => outChunks.push(d));
    proc.stderr.on('data', (d: Buffer) => {
      errText += d.toString('utf8');
      if (errText.length > 200000) errText = errText.slice(-200000);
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

async function extractSingleJpegBase64(
  filePath: string,
  timestampSec: number,
  width = 480,
  height = 270
): Promise<string | null> {
  const tmpFile = path.join(os.tmpdir(), `kc_frame_${crypto.randomBytes(6).toString('hex')}.jpg`);
  try {
    const res = await runFf(
      [
        '-y',
        '-v',
        'error',
        '-ss',
        Math.max(0, timestampSec).toFixed(2),
        '-i',
        filePath,
        '-frames:v',
        '1',
        '-vf',
        `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
        '-q:v',
        '6',
        tmpFile,
      ],
      10000
    );
    if (res.code === 0 && fs.existsSync(tmpFile)) {
      const buf = fs.readFileSync(tmpFile);
      if (buf.length > 200) return buf.toString('base64');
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

async function loadResizedImageBase64(filePath: string): Promise<{ data: string; mimeType: string }> {
  const tmpFile = path.join(os.tmpdir(), `kc_img_${crypto.randomBytes(6).toString('hex')}.jpg`);
  try {
    const res = await runFf(
      [
        '-y',
        '-v',
        'error',
        '-i',
        filePath,
        '-frames:v',
        '1',
        '-vf',
        `scale='min(512,iw)':-2`,
        '-q:v',
        '6',
        tmpFile,
      ],
      10000
    );
    if (res.code === 0 && fs.existsSync(tmpFile)) {
      const buf = fs.readFileSync(tmpFile);
      if (buf.length > 200) return { data: buf.toString('base64'), mimeType: 'image/jpeg' };
    }
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore
    }
  }
  const raw = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  return { data: raw.toString('base64'), mimeType };
}

function extractInteractionJsonText(interaction: unknown): string {
  const obj = interaction as {
    output_text?: string;
    outputs?: Array<{ type?: string; text?: string }>;
  };
  if (typeof obj?.output_text === 'string' && obj.output_text.trim()) {
    return obj.output_text.trim();
  }
  if (Array.isArray(obj?.outputs)) {
    for (let i = obj.outputs.length - 1; i >= 0; i--) {
      const out = obj.outputs[i];
      if (out?.type === 'text' && typeof out.text === 'string' && out.text.trim()) {
        return out.text.trim();
      }
    }
  }
  throw new Error('Gemini returned an empty response with no structured JSON output.');
}

function parseJsonStrict<T>(rawText: string): T {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(cleaned) as T;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function summarizeKnowledgeForPrompt(kb: EditingKnowledgeBase, maxPrinciples = 22): string {
  const sortedPrinciples = [...kb.principles]
    .sort((a, b) => b.weight * b.confidence - a.weight * a.confidence)
    .slice(0, maxPrinciples);

  const principleLines =
    sortedPrinciples.length > 0
      ? sortedPrinciples
          .map(
            (p) =>
              `- [${p.category}] "${p.title}" (weight ${p.weight.toFixed(2)}, conf ${p.confidence.toFixed(2)}, refs: ${p.sourceRefNames.join(', ') || 'manual'})\n` +
              `  Rule: ${p.principle}\n` +
              `  Why: ${p.whyItWorks}\n` +
              `  Use when: ${p.whenToUse} | Avoid when: ${p.whenToAvoid}`
          )
          .join('\n')
      : '- (No references studied yet — rely on foundational cinema/AMV craft while noting uncertainties.)';

  const feedbackLines =
    kb.feedback.length > 0
      ? kb.feedback
          .slice(0, 14)
          .map(
            (f) =>
              `- [${f.rating.toUpperCase()} · ${f.scope}${f.clipLabel ? ` · ${f.clipLabel}` : ''}] ${f.summary} => Lesson: ${f.lesson}`
          )
          .join('\n')
      : '- (No user feedback recorded yet.)';

  return [
    `CREATIVE IDENTITY (${kb.identity.maturityLevel}, ${kb.references.length} references studied):`,
    `Manifesto: ${kb.identity.manifesto}`,
    kb.identity.signatureStrengths.length
      ? `Signature Strengths: ${kb.identity.signatureStrengths.join(' | ')}`
      : '',
    kb.identity.preferredCombos.length
      ? `Cross-Reference Combos: ${kb.identity.preferredCombos.join(' | ')}`
      : '',
    kb.identity.guardrails.length
      ? `Learned Guardrails (STRICTLY RESPECT): ${kb.identity.guardrails.join(' | ')}`
      : '',
    '',
    'ACCUMULATED EDITING PRINCIPLES:',
    principleLines,
    '',
    'USER FEEDBACK MEMORY (Honor approvals & avoid rejected mistakes):',
    feedbackLines,
  ]
    .filter(Boolean)
    .join('\n');
}

// ============================================================
// 1. REFERENCE-BASED DEEP LEARNING
// ============================================================

async function measureReferenceVideoTelemetry(media: MediaRecordLike): Promise<{
  telemetry: ReferenceTelemetry;
  sampleTimes: number[];
}> {
  const dur = Math.max(1, media.duration || 15);
  const scanDur = Math.min(dur, 90);

  const [cutRes, statRes, audioInfo] = await Promise.all([
    runFf(
      [
        '-v',
        'info',
        '-t',
        scanDur.toFixed(2),
        '-i',
        media.filePath,
        '-vf',
        `scale=160:90:flags=fast_bilinear,select='gt(scene,0.26)',showinfo`,
        '-an',
        '-f',
        'null',
        '-',
      ],
      28000
    ),
    runFf(
      [
        '-v',
        'info',
        '-t',
        scanDur.toFixed(2),
        '-i',
        media.filePath,
        '-vf',
        `fps=2,scale=120:68:flags=fast_bilinear,signalstats,metadata=print:file=-`,
        '-an',
        '-f',
        'null',
        '-',
      ],
      25000
    ),
    analyzeAudioTrack(media, Math.min(45, scanDur)).catch(() => null),
  ]);

  const cuts: number[] = [0];
  for (const m of cutRes.stderr.matchAll(/pts_time:\s*([\d.]+)/g)) {
    const t = Number(m[1]);
    if (Number.isFinite(t) && t - cuts[cuts.length - 1] >= 0.16 && t < scanDur - 0.15) {
      cuts.push(t);
    }
  }
  cuts.push(scanDur);

  const shotDurs: number[] = [];
  for (let i = 1; i < cuts.length; i++) {
    shotDurs.push(cuts[i] - cuts[i - 1]);
  }
  const avgShotSec =
    shotDurs.length > 0 ? shotDurs.reduce((a, b) => a + b, 0) / shotDurs.length : scanDur;
  const minShotSec = shotDurs.length > 0 ? Math.min(...shotDurs) : scanDur;
  const maxShotSec = shotDurs.length > 0 ? Math.max(...shotDurs) : scanDur;
  const fastCuts = shotDurs.filter((d) => d <= 0.7).length;
  const fastCutRatio = shotDurs.length > 0 ? fastCuts / shotDurs.length : 0;

  const statTxt = `${statRes.stdout.toString('utf8')}\n${statRes.stderr}`;
  const yVals = Array.from(statTxt.matchAll(/YAVG=([\d.]+)/g)).map((m) => Number(m[1]));
  const sVals = Array.from(statTxt.matchAll(/SATAVG=([\d.]+)/g)).map((m) => Number(m[1]));
  const avgLuma = yVals.length ? Math.round(yVals.reduce((a, b) => a + b, 0) / yVals.length) : 108;
  const avgSat = sVals.length ? Math.round(sVals.reduce((a, b) => a + b, 0) / sVals.length) : 28;

  // Pick 4 representative timestamps spanning opening, build, fast cuts, and late climax
  const sampleCount = Math.min(4, Math.max(3, Math.ceil(scanDur / 4)));
  const sampleTimes: number[] = [];
  for (let i = 0; i < sampleCount; i++) {
    const frac = (i + 0.5) / sampleCount;
    sampleTimes.push(Number((frac * scanDur).toFixed(2)));
  }

  return {
    telemetry: {
      duration: Number(dur.toFixed(2)),
      detectedCuts: Math.max(0, cuts.length - 2),
      avgShotSec: Number(avgShotSec.toFixed(2)),
      minShotSec: Number(minShotSec.toFixed(2)),
      maxShotSec: Number(maxShotSec.toFixed(2)),
      fastCutRatio: Number(fastCutRatio.toFixed(2)),
      avgLuma,
      avgSat,
      bpm: audioInfo && audioInfo.bpm >= 60 ? Math.round(audioInfo.bpm) : undefined,
    },
    sampleTimes,
  };
}

interface GeminiStudyResponse {
  summary: string;
  creativeIntent: string;
  emotionalArc: string;
  uncertainties: string[];
  principles: Array<{
    category: PrincipleCategory;
    title: string;
    principle: string;
    whyItWorks: string;
    whenToUse: string;
    whenToAvoid: string;
    confidence: number;
  }>;
  identityUpdate?: {
    manifesto?: string;
    signatureStrengths?: string[];
    preferredCombos?: string[];
  };
}

const STUDY_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    creativeIntent: { type: 'string' },
    emotionalArc: { type: 'string' },
    uncertainties: { type: 'array', items: { type: 'string' } },
    principles: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: [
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
            ],
          },
          title: { type: 'string' },
          principle: { type: 'string' },
          whyItWorks: { type: 'string' },
          whenToUse: { type: 'string' },
          whenToAvoid: { type: 'string' },
          confidence: { type: 'number' },
        },
        required: ['category', 'title', 'principle', 'whyItWorks', 'whenToUse', 'whenToAvoid', 'confidence'],
      },
    },
    identityUpdate: {
      type: 'object',
      properties: {
        manifesto: { type: 'string' },
        signatureStrengths: { type: 'array', items: { type: 'string' } },
        preferredCombos: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  required: ['summary', 'creativeIntent', 'emotionalArc', 'uncertainties', 'principles'],
};

export async function studyReferenceAsset(opts: {
  media: MediaRecordLike;
  userNotes?: string;
}): Promise<{
  kb: EditingKnowledgeBase;
  reference: EditingKnowledgeBase['references'][number];
  addedCount: number;
  reinforcedCount: number;
}> {
  const ai = getGeminiClient();
  const currentKb = loadKnowledgeBase();

  const contentParts: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; mime_type: string; data: string }
  > = [];

  let telemetry: ReferenceTelemetry | undefined;

  if (opts.media.type === 'video') {
    const measured = await measureReferenceVideoTelemetry(opts.media);
    telemetry = measured.telemetry;
    const frameResults = await Promise.all(
      measured.sampleTimes.map(async (t) => ({
        t,
        b64: await extractSingleJpegBase64(opts.media.filePath, t, 320, 180),
      }))
    );

    const frameManifest = frameResults
      .filter((f) => Boolean(f.b64))
      .map((f, i) => `Frame ${i + 1} @ ${f.t.toFixed(2)}s`)
      .join(', ');

    contentParts.push({
      type: 'text',
      text: [
        'You are a master film & high-craft edit apprentice studying a reference video to understand the UNDERLYING PRINCIPLES of editing — NOT to save a static preset or copy a timeline.',
        'Analyze WHY every visible decision works (rhythm, sequencing, motion flow, transitions, speed/timing, beat sync, color/mood, typography integration, optical VFX, storytelling).',
        'CRITICAL HONESTY RULE: Because you are inspecting sampled storyboard frames + FFmpeg cut/audio telemetry rather than raw project files, explicitly list anything you CANNOT verify with certainty in `uncertainties` (e.g., exact easing curves, sub-frame audio risers, masking layers) instead of inventing details!',
        '',
        `REFERENCE VIDEO: "${opts.media.displayName}"`,
        `MEASURED FFmpeg TELEMETRY: duration=${telemetry.duration}s, detectedSceneCuts=${telemetry.detectedCuts}, avgShot=${telemetry.avgShotSec}s, minShot=${telemetry.minShotSec}s, maxShot=${telemetry.maxShotSec}s, fastCutRatio(<=0.7s)=${Math.round(telemetry.fastCutRatio * 100)}%, avgLuma=${telemetry.avgLuma}/255, avgSaturation=${telemetry.avgSat}${telemetry.bpm ? `, estimatedAudioBPM=${telemetry.bpm}` : ', audioBPM=unavailable'}`,
        `SAMPLED FRAMES ATTACHED: ${frameManifest}`,
        opts.userNotes?.trim() ? `USER NOTES ON THIS REFERENCE: ${opts.userNotes.trim()}` : '',
        '',
        'EXISTING KNOWLEDGE BASE (Build on this, cross-pollinate, and evolve the creative identity — do not treat this reference in isolation):',
        summarizeKnowledgeForPrompt(currentKb, 16),
        '',
        'Extract 4 to 5 deeply transferable, reusable editing principles (each explaining the principle, WHY it works psychologically/visually, WHEN to use it on completely different footage, WHEN to avoid it, and honest confidence 0.35..0.95). Keep every text field crisp and concise (1-2 sentences max, <=30 words per field). Also refine `identityUpdate` briefly to reflect how your original editing voice evolves.',
      ]
        .filter(Boolean)
        .join('\n'),
    });

    for (const f of frameResults) {
      if (f.b64) {
        contentParts.push({ type: 'image', mime_type: 'image/jpeg', data: f.b64 });
      }
    }
  } else {
    const img = await loadResizedImageBase64(opts.media.filePath);
    contentParts.push({
      type: 'text',
      text: [
        'You are a master film & high-craft edit apprentice studying a reference STILL FRAME / SCREENSHOT to extract reusable visual editing principles — typography scene-blending, optical effects (halation, lens flare, chromatic aberration), framing, negative space, color grading, contrast, and emotional composition.',
        'Analyze WHY each visual decision works so it can be applied creatively to completely different footage.',
        'CRITICAL HONESTY RULE: Because this is a still image rather than a full video, explicitly note temporal/audio/motion things you cannot infer from a single frame in `uncertainties` rather than fabricating them!',
        '',
        `REFERENCE IMAGE: "${opts.media.displayName}"`,
        opts.userNotes?.trim() ? `USER NOTES ON THIS REFERENCE: ${opts.userNotes.trim()}` : '',
        '',
        'EXISTING KNOWLEDGE BASE (Connect new visual craft lessons to prior knowledge):',
        summarizeKnowledgeForPrompt(currentKb, 16),
        '',
        'Extract 4 to 5 deeply transferable editing principles (typography, color, vfx_compositing, storytelling, sequencing/framing) with honest confidence scores (0.4..0.95) and update `identityUpdate`. Keep every text field crisp and concise (1-2 sentences max, <=30 words per field).',
      ]
        .filter(Boolean)
        .join('\n'),
    });
    contentParts.push({ type: 'image', mime_type: img.mimeType, data: img.data });
  }

  const interaction = await ai.interactions.create({
    model: MODEL_ID,
    store: false,
    input: contentParts as never,
    generation_config: { thinking_level: 'minimal' },
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: STUDY_RESPONSE_SCHEMA,
    } as never,
  });

  const parsed = parseJsonStrict<GeminiStudyResponse>(extractInteractionJsonText(interaction));
  const cleanPrinciples = (Array.isArray(parsed.principles) ? parsed.principles : [])
    .slice(0, 8)
    .map((p) => ({
      category: VALID_CATEGORIES.has(p.category) ? p.category : ('storytelling' as PrincipleCategory),
      title: String(p.title || 'Editing Principle').slice(0, 100),
      principle: String(p.principle || '').slice(0, 420),
      whyItWorks: String(p.whyItWorks || '').slice(0, 420),
      whenToUse: String(p.whenToUse || '').slice(0, 300),
      whenToAvoid: String(p.whenToAvoid || '').slice(0, 300),
      confidence: clamp(Number(p.confidence) || 0.72, 0.25, 0.98),
    }))
    .filter((p) => p.principle.length > 8);

  return recordStudiedReference(
    {
      mediaId: opts.media.id,
      name: opts.media.displayName || opts.media.name,
      mediaType: opts.media.type === 'video' ? 'video' : 'image',
      studiedAt: new Date().toISOString(),
      userNotes: opts.userNotes?.trim() || undefined,
      telemetry,
      summary: String(parsed.summary || 'Reference analyzed.').slice(0, 600),
      creativeIntent: String(parsed.creativeIntent || '').slice(0, 400),
      emotionalArc: String(parsed.emotionalArc || '').slice(0, 400),
      uncertainties: Array.isArray(parsed.uncertainties)
        ? parsed.uncertainties.map((u) => String(u).slice(0, 260)).slice(0, 6)
        : [],
    },
    cleanPrinciples,
    parsed.identityUpdate
  );
}

// ============================================================
// 2. SELF-CRITIQUE & EXECUTABLE REFINEMENT ENGINE
// ============================================================

const CRITIQUE_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    overallScore: { type: 'number' },
    summary: { type: 'string' },
    strengths: { type: 'array', items: { type: 'string' } },
    weaknesses: { type: 'array', items: { type: 'string' } },
    dimensions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            enum: [
              'flow',
              'cut_intentionality',
              'music_pacing',
              'transitions',
              'color_consistency',
              'sound_design',
              'storytelling',
              'overall_polish',
            ],
          },
          label: { type: 'string' },
          score: { type: 'number' },
          assessment: { type: 'string' },
        },
        required: ['key', 'label', 'score', 'assessment'],
      },
    },
    refinements: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          clipIndex: { type: 'integer' },
          reason: { type: 'string' },
          transitionIn: { type: 'string' },
          transitionDuration: { type: 'number' },
          speed: { type: 'number' },
          velocityCurve: { type: 'string' },
          shake: { type: 'number' },
          cutInZoom: { type: 'number' },
          brightnessLift: { type: 'number' },
          durationScale: { type: 'number' },
          gradeContrast: { type: 'number' },
          gradeSaturation: { type: 'number' },
          gradeWarmth: { type: 'number' },
          gradeHalation: { type: 'number' },
          gradeVignette: { type: 'number' },
        },
        required: ['reason'],
      },
    },
  },
  required: ['overallScore', 'summary', 'strengths', 'weaknesses', 'dimensions', 'refinements'],
};

interface GeminiCritiqueRaw {
  overallScore: number;
  summary: string;
  strengths: string[];
  weaknesses: string[];
  dimensions: CritiqueDimension[];
  refinements: Array<{
    clipIndex?: number;
    reason: string;
    transitionIn?: string;
    transitionDuration?: number;
    speed?: number;
    velocityCurve?: string;
    shake?: number;
    cutInZoom?: number;
    brightnessLift?: number;
    durationScale?: number;
    gradeContrast?: number;
    gradeSaturation?: number;
    gradeWarmth?: number;
    gradeHalation?: number;
    gradeVignette?: number;
  }>;
}

export function applyRefinementsToProject(
  clips: ClipItem[],
  grade: ColorGrade,
  refinements: TimelineRefinementPatch[]
): { clips: ClipItem[]; grade: ColorGrade; appliedCount: number } {
  const nextClips = clips.map((c) => ({ ...c, nodes: c.nodes ? c.nodes.map((n) => ({ ...n })) : undefined }));
  const nextGrade: ColorGrade = { ...grade };
  let appliedCount = 0;

  for (const ref of refinements) {
    if (ref.gradePatch) {
      if (typeof ref.gradePatch.contrast === 'number') {
        nextGrade.contrast = Number(clamp(ref.gradePatch.contrast, 0.88, 1.32).toFixed(2));
      }
      if (typeof ref.gradePatch.saturation === 'number') {
        nextGrade.saturation = Number(clamp(ref.gradePatch.saturation, 0.5, 1.55).toFixed(2));
      }
      if (typeof ref.gradePatch.warmth === 'number') {
        nextGrade.warmth = Number(clamp(ref.gradePatch.warmth, -0.3, 0.3).toFixed(2));
      }
      if (typeof ref.gradePatch.halation === 'number') {
        nextGrade.halation = Number(clamp(ref.gradePatch.halation, 0, 0.85).toFixed(2));
      }
      if (typeof ref.gradePatch.vignette === 'number') {
        nextGrade.vignette = Number(clamp(ref.gradePatch.vignette, 0, 0.45).toFixed(2));
      }
      appliedCount++;
    }

    if (typeof ref.clipIndex === 'number' && ref.clipPatch) {
      const idx = ref.clipIndex;
      if (idx < 0 || idx >= nextClips.length) continue;
      const c = nextClips[idx];
      if (c.blackCard) continue;
      const patch = ref.clipPatch;

      if (patch.transitionIn && VALID_TRANSITIONS.has(patch.transitionIn) && idx > 0) {
        const isFast = c.phase === 'drop' || c.phase === 'volley' || c.phase === 'climax';
        const isDissolve = patch.transitionIn === 'fade' || patch.transitionIn === 'ghost_dissolve';
        const prevSlow = SLOW_TRANSITION_KINDS.has(nextClips[idx - 1].transitionIn);
        const curSlow = SLOW_TRANSITION_KINDS.has(patch.transitionIn);
        if (!(isFast && isDissolve) && !(prevSlow && curSlow)) {
          c.transitionIn = patch.transitionIn;
        }
      }
      if (typeof patch.transitionDuration === 'number') {
        c.transitionDuration = Number(clamp(patch.transitionDuration, 0.08, 0.48).toFixed(2));
      }
      if (typeof patch.speed === 'number') {
        c.speed = Number(clamp(patch.speed, 0.45, 2.2).toFixed(2));
      }
      if (patch.velocityCurve && VALID_VELOCITY.has(patch.velocityCurve)) {
        c.velocityCurve = patch.velocityCurve;
      }
      if (typeof patch.shake === 'number') {
        c.shake = Number(clamp(patch.shake, 0, 1.35).toFixed(2));
      }
      if (typeof patch.cutInZoom === 'number') {
        c.cutInZoom = Number(clamp(patch.cutInZoom, 1.0, 1.48).toFixed(2));
      }
      if (typeof patch.brightnessLift === 'number') {
        c.brightnessLift = Number(clamp(patch.brightnessLift, 0, 0.16).toFixed(2));
      }
      if (typeof patch.durationScale === 'number') {
        const scale = clamp(patch.durationScale, 0.6, 1.4);
        const curSpan = Math.max(0.24, c.sourceEnd - c.sourceStart);
        const nextSpan = clamp(curSpan * scale, 0.26, 3.2);
        c.sourceEnd = Number((c.sourceStart + nextSpan).toFixed(3));
      }
      appliedCount++;
    }
  }

  return { clips: nextClips, grade: nextGrade, appliedCount };
}

export async function critiqueAndRefineTimeline(opts: {
  clips: ClipItem[];
  texts: TextOverlay[];
  grade: ColorGrade;
  audio?: AudioTrack;
  bpm?: number;
  creativeBrief?: string;
  autoApply?: boolean;
}): Promise<{
  critique: CritiqueReport;
  refinedClips: ClipItem[];
  refinedGrade: ColorGrade;
  verification: ReturnType<typeof runVerificationPass>;
  kb: EditingKnowledgeBase;
}> {
  const ai = getGeminiClient();
  const kb = loadKnowledgeBase();
  const fps = 30;
  const { items: timings, totalDuration } = computeTimelineTimings(opts.clips, fps);
  const captions = buildCaptionTracks(opts.texts, timings, fps);
  const preVerify = runVerificationPass({
    clips: opts.clips,
    timings,
    captions,
    bpm: opts.bpm,
    fps,
    drawnOverlaysCount: 0,
  });

  const timelineDigest = timings
    .map((t) => {
      const c = t.clip;
      const capText = opts.texts
        .filter((tx) => tx.clipIndex === t.index)
        .map((tx) => `"${tx.text}" (${tx.style})`)
        .join(', ');
      return `#${t.index} [${c.phase || 'volley'}|${c.shotType || 'action'}] "${c.label}" ${t.start.toFixed(2)}s-${t.end.toFixed(2)}s (dur=${t.duration.toFixed(2)}s, src=${c.sourceStart.toFixed(2)}-${c.sourceEnd.toFixed(2)}s, spd=${c.speed.toFixed(2)}x, curve=${c.velocityCurve || 'flat'}, trans=${c.transitionIn}(${c.transitionDuration.toFixed(2)}s), cutIn=${(c.cutInZoom || 1).toFixed(2)}x, shake=${(c.shake || 0).toFixed(2)}${c.blackCard ? ', BLACK_CARD' : ''}${capText ? `, text=[${capText}]` : ''})`;
    })
    .join('\n');

  const prompt = [
    'You are a ruthless senior film & high-craft edit supervisor reviewing an assembled timeline.',
    'Critically evaluate the timeline across all 8 required craft dimensions (1..10) using both professional editing standards AND our accumulated Knowledge Base + User Feedback Guardrails.',
    'Be honest and specific: identify real pacing bottlenecks, repetitive transitions, overly static sections, mismatched color mood, or over-busy cuts.',
    'Then emit 2 to 4 concrete, surgical, executable `refinements` (targeting specific `clipIndex` values or global grade adjustments) that genuinely elevate flow, intentionality, and polish without breaking beat discipline. Keep every assessment, strength, weakness, and reason punchy (<=18 words each).',
    '',
    opts.creativeBrief ? `CREATIVE BRIEF: ${opts.creativeBrief}` : '',
    `TIMELINE METRICS: totalDuration=${totalDuration.toFixed(2)}s, clips=${opts.clips.length}, bpm=${opts.bpm || 'unknown'}, hardCutRatio=${Math.round(preVerify.hardCutRatio * 100)}%, audioAttached=${Boolean(opts.audio?.mediaId && !opts.audio?.muted)}`,
    `COLOR GRADE: brightness=${opts.grade.brightness}, contrast=${opts.grade.contrast}, saturation=${opts.grade.saturation}, gamma=${opts.grade.gamma}, warmth=${opts.grade.warmth ?? 0}, halation=${opts.grade.halation ?? 0}, vignette=${opts.grade.vignette}`,
    `VERIFICATION CHECKS: ${preVerify.checks.map((c) => `${c.id}:${c.passed ? 'PASS' : 'FAIL'}`).join(', ')}`,
    '',
    'CLIP-BY-CLIP TIMELINE:',
    timelineDigest,
    '',
    `ALLOWED transitionIn values: ${Array.from(VALID_TRANSITIONS).join(', ')}`,
    'ALLOWED velocityCurve values: flat, impact_ramp, ramp_down, ramp_up',
    '',
    summarizeKnowledgeForPrompt(kb, 14),
  ]
    .filter(Boolean)
    .join('\n');

  const interaction = await ai.interactions.create({
    model: MODEL_ID,
    store: false,
    input: prompt,
    generation_config: { thinking_level: 'minimal' },
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: CRITIQUE_RESPONSE_SCHEMA,
    } as never,
  });

  const raw = parseJsonStrict<GeminiCritiqueRaw>(extractInteractionJsonText(interaction));

  const refinements: TimelineRefinementPatch[] = (Array.isArray(raw.refinements) ? raw.refinements : [])
    .slice(0, 7)
    .map((r) => {
      const patch: TimelineRefinementPatch = {
        reason: String(r.reason || 'Refine flow').slice(0, 220),
      };
      if (typeof r.clipIndex === 'number' && Number.isInteger(r.clipIndex)) {
        patch.clipIndex = r.clipIndex;
        const cp: NonNullable<TimelineRefinementPatch['clipPatch']> = {};
        if (r.transitionIn && VALID_TRANSITIONS.has(r.transitionIn as TransitionKind)) {
          cp.transitionIn = r.transitionIn as TransitionKind;
        }
        if (typeof r.transitionDuration === 'number') cp.transitionDuration = r.transitionDuration;
        if (typeof r.speed === 'number') cp.speed = r.speed;
        if (r.velocityCurve && VALID_VELOCITY.has(r.velocityCurve as VelocityCurve)) {
          cp.velocityCurve = r.velocityCurve as VelocityCurve;
        }
        if (typeof r.shake === 'number') cp.shake = r.shake;
        if (typeof r.cutInZoom === 'number') cp.cutInZoom = r.cutInZoom;
        if (typeof r.brightnessLift === 'number') cp.brightnessLift = r.brightnessLift;
        if (typeof r.durationScale === 'number') cp.durationScale = r.durationScale;
        if (Object.keys(cp).length > 0) patch.clipPatch = cp;
      }
      const gp: Partial<ColorGrade> = {};
      if (typeof r.gradeContrast === 'number') gp.contrast = r.gradeContrast;
      if (typeof r.gradeSaturation === 'number') gp.saturation = r.gradeSaturation;
      if (typeof r.gradeWarmth === 'number') gp.warmth = r.gradeWarmth;
      if (typeof r.gradeHalation === 'number') gp.halation = r.gradeHalation;
      if (typeof r.gradeVignette === 'number') gp.vignette = r.gradeVignette;
      if (Object.keys(gp).length > 0) patch.gradePatch = gp;
      return patch;
    })
    .filter((r) => Boolean(r.clipPatch || r.gradePatch));

  const applied = opts.autoApply
    ? applyRefinementsToProject(opts.clips, opts.grade, refinements)
    : { clips: opts.clips, grade: opts.grade, appliedCount: 0 };

  const postTimings = computeTimelineTimings(applied.clips, fps);
  const postCaptions = buildCaptionTracks(opts.texts, postTimings.items, fps);
  const postVerify = runVerificationPass({
    clips: applied.clips,
    timings: postTimings.items,
    captions: postCaptions,
    bpm: opts.bpm,
    fps,
    drawnOverlaysCount: 0,
  });

  const dims: CritiqueDimension[] = (Array.isArray(raw.dimensions) ? raw.dimensions : []).map((d) => ({
    key: d.key,
    label: String(d.label || d.key).slice(0, 48),
    score: Number(clamp(Number(d.score) || 7, 1, 10).toFixed(1)),
    assessment: String(d.assessment || '').slice(0, 240),
  }));

  const critique: CritiqueReport = {
    id: `crit_${crypto.randomBytes(4).toString('hex')}`,
    createdAt: new Date().toISOString(),
    overallScore: Number(clamp(Number(raw.overallScore) || 7.5, 1, 10).toFixed(1)),
    summary: String(raw.summary || 'Critique complete.').slice(0, 500),
    strengths: (Array.isArray(raw.strengths) ? raw.strengths : []).map((s) => String(s).slice(0, 220)).slice(0, 6),
    weaknesses: (Array.isArray(raw.weaknesses) ? raw.weaknesses : []).map((w) => String(w).slice(0, 220)).slice(0, 6),
    dimensions: dims,
    refinements,
    appliedCount: applied.appliedCount,
  };

  const nextKb = saveDirectorAndCritiqueState(undefined, critique);
  return {
    critique,
    refinedClips: applied.clips,
    refinedGrade: applied.grade,
    verification: postVerify,
    kb: nextKb,
  };
}

// ============================================================
// 3. INDEPENDENT ORIGINAL CREATIVE DIRECTOR
// ============================================================

const DIRECT_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    projectName: { type: 'string' },
    creativeVision: { type: 'string' },
    emotionalArc: { type: 'string' },
    originalIdentityNote: { type: 'string' },
    pacingRationale: { type: 'string' },
    colorRationale: { type: 'string' },
    uncertainties: { type: 'array', items: { type: 'string' } },
    principlesApplied: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          category: { type: 'string' },
          sourceRefs: { type: 'array', items: { type: 'string' } },
          howApplied: { type: 'string' },
        },
        required: ['title', 'category', 'sourceRefs', 'howApplied'],
      },
    },
    grade: {
      type: 'object',
      properties: {
        brightness: { type: 'number' },
        contrast: { type: 'number' },
        saturation: { type: 'number' },
        gamma: { type: 'number' },
        sharpness: { type: 'number' },
        vignette: { type: 'number' },
        warmth: { type: 'number' },
        halation: { type: 'number' },
        chromatic: { type: 'number' },
      },
      required: ['brightness', 'contrast', 'saturation', 'gamma', 'sharpness', 'vignette'],
    },
    sequence: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          shotId: { type: 'string' },
          blackCard: { type: 'boolean' },
          label: { type: 'string' },
          phase: { type: 'string' },
          durationSec: { type: 'number' },
          speed: { type: 'number' },
          velocityCurve: { type: 'string' },
          transitionIn: { type: 'string' },
          transitionDuration: { type: 'number' },
          cutInZoom: { type: 'number' },
          shake: { type: 'number' },
          captionText: { type: 'string' },
          captionSubtext: { type: 'string' },
          captionStyle: { type: 'string' },
          captionTone: { type: 'string' },
          captionX: { type: 'number' },
          captionY: { type: 'number' },
        },
        required: ['label', 'phase', 'durationSec', 'transitionIn'],
      },
    },
  },
  required: [
    'projectName',
    'creativeVision',
    'emotionalArc',
    'originalIdentityNote',
    'pacingRationale',
    'colorRationale',
    'principlesApplied',
    'grade',
    'sequence',
  ],
};

interface GeminiDirectRaw {
  projectName: string;
  creativeVision: string;
  emotionalArc: string;
  originalIdentityNote: string;
  pacingRationale: string;
  colorRationale: string;
  uncertainties?: string[];
  principlesApplied: Array<{
    title: string;
    category: PrincipleCategory;
    sourceRefs: string[];
    howApplied: string;
  }>;
  grade: ColorGrade;
  sequence: Array<{
    shotId?: string;
    blackCard?: boolean;
    label: string;
    phase: EditPhase;
    durationSec: number;
    speed?: number;
    velocityCurve?: VelocityCurve;
    transitionIn: TransitionKind;
    transitionDuration?: number;
    cutInZoom?: number;
    shake?: number;
    captionText?: string;
    captionSubtext?: string;
    captionStyle?: TextStyle;
    captionTone?: TextTone;
    captionX?: number;
    captionY?: number;
  }>;
}

function buildNodesForClip(c: {
  transitionIn: TransitionKind;
  shake: number;
  cutInZoom: number;
  phase: EditPhase;
  idx: number;
}): EffectNode[] {
  const nodes: EffectNode[] = [];
  const mkId = (k: string) => `ai_n_${c.idx}_${k}`;
  if (c.shake >= 0.25) {
    nodes.push({ id: mkId('shake'), kind: 'shake_rot', enabled: true, strength: Number(clamp(c.shake, 0.25, 1.3).toFixed(2)) });
  }
  if (c.cutInZoom >= 1.12 || c.transitionIn === 'zoom_punch' || c.transitionIn === 'depth_push_3d') {
    nodes.push({ id: mkId('zoom'), kind: 'zoom_kick', enabled: true, strength: c.cutInZoom >= 1.24 ? 0.78 : 0.56 });
  }
  if (c.transitionIn === 'flash' || c.transitionIn === 'exposure_flash' || c.transitionIn === 'burn_bloom' || c.transitionIn === 'light_leak') {
    nodes.push({ id: mkId('exp'), kind: 'exposure_bloom', enabled: true, strength: 0.72 });
  }
  if (
    c.transitionIn === 'whip_left' ||
    c.transitionIn === 'whip_right' ||
    c.transitionIn === 'whip_up' ||
    c.transitionIn === 'whip_down' ||
    c.transitionIn === 'spin_whip' ||
    c.transitionIn === 'speed_wipe'
  ) {
    nodes.push({ id: mkId('blur'), kind: 'directional_blur', enabled: true, strength: 0.75 });
  }
  if (c.transitionIn === 'glitch' || c.transitionIn === 'pixel_pop' || c.transitionIn === 'vhs_crt') {
    nodes.push({ id: mkId('rgb'), kind: 'rgb_split', enabled: true, strength: 0.7 });
  }
  if (c.transitionIn === 'impact_bw') {
    nodes.push({ id: mkId('bw'), kind: 'bw_impact', enabled: true, strength: 0.9 });
  }
  if (c.transitionIn === 'invert_hit' || c.transitionIn === 'strobe_finale') {
    nodes.push({ id: mkId('inv'), kind: 'invert_flash', enabled: true, strength: 0.85 });
  }
  if (c.phase === 'hero' || c.phase === 'climax') {
    nodes.push({ id: mkId('glow'), kind: 'glow_bloom', enabled: true, strength: 0.52 });
  }
  return nodes;
}

export async function directOriginalEdit(opts: {
  videos: MediaRecordLike[];
  audio: MediaRecordLike | null;
  creativeBrief: string;
  targetDuration?: number;
  fps?: number;
  creatorName?: string;
  socialHandles?: string;
  avatarUrl?: string;
  customLyrics?: string;
  runSelfCritique?: boolean;
}): Promise<{
  project: ProjectData;
  directorLog: DirectorDecisionLog;
  critique?: CritiqueReport;
  kb: EditingKnowledgeBase;
}> {
  const ai = getGeminiClient();
  const kb = loadKnowledgeBase();
  const fps = opts.fps === 60 ? 60 : 30;
  const targetDuration = clamp(Number(opts.targetDuration) || 26, 10, 60);

  // 1) Ingest raw footage & audio telemetry
  const [shotArrays, audioAnalysis] = await Promise.all([
    Promise.all(opts.videos.map((v) => analyzeVideoShots(v))),
    opts.audio ? analyzeAudioTrack(opts.audio, targetDuration) : Promise.resolve(null as AnalyzedAudio | null),
  ]);

  const allShots: AnalyzedShot[] = [];
  for (const arr of shotArrays) {
    allShots.push(...arr);
  }
  if (allShots.length === 0) {
    throw new Error('Could not detect usable shots in the selected footage.');
  }

  // Optional custom lyrics (skip extra unrequested ASR roundtrip to keep AI Direction fast)
  let lyricLines: string[] = [];
  if (opts.customLyrics?.trim()) {
    lyricLines = opts.customLyrics
      .split(/\n+/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 12);
  }

  // 2) Pick up to 36 diverse candidate shots across videos & chapters, and visually inspect 4 keyframes
  const byVideo = new Map<string, AnalyzedShot[]>();
  for (const s of allShots) {
    const list = byVideo.get(s.mediaId) || [];
    list.push(s);
    byVideo.set(s.mediaId, list);
  }
  const candidateShots: AnalyzedShot[] = [];
  const perVideoCap = Math.max(8, Math.ceil(36 / Math.max(1, byVideo.size)));
  for (const [, list] of byVideo) {
    const sorted = [...list].sort((a, b) => b.actionScore - a.actionScore).slice(0, perVideoCap);
    candidateShots.push(...sorted);
  }
  const topPool = candidateShots.slice(0, 38);
  const shotById = new Map<string, AnalyzedShot>(allShots.map((s) => [s.shotId, s]));
  const videoById = new Map<string, MediaRecordLike>(opts.videos.map((v) => [v.id, v]));

  // Extract 4 visual contact frames from top diverse shots so Gemini sees the actual footage!
  const visualInspectShots: AnalyzedShot[] = [];
  const chapters: Array<'early' | 'mid' | 'late'> = ['early', 'mid', 'late'];
  for (const ch of chapters) {
    for (const v of opts.videos) {
      const match = topPool.find(
        (s) => s.mediaId === v.id && s.chapter === ch && !visualInspectShots.some((x) => x.shotId === s.shotId)
      );
      if (match && visualInspectShots.length < 4) visualInspectShots.push(match);
    }
  }
  for (const s of topPool) {
    if (visualInspectShots.length >= 4) break;
    if (!visualInspectShots.some((x) => x.shotId === s.shotId)) visualInspectShots.push(s);
  }

  const inspectedFrames = await Promise.all(
    visualInspectShots.map(async (s) => {
      const vRec = videoById.get(s.mediaId);
      if (!vRec) return { shotId: s.shotId, b64: null };
      const mid = (s.start + s.end) / 2;
      return {
        shotId: s.shotId,
        b64: await extractSingleJpegBase64(vRec.filePath, mid, 320, 180),
      };
    })
  );

  const bpm = audioAnalysis?.bpm ? Math.round(audioAnalysis.bpm) : 122;
  const beatSec = 60 / bpm;
  const dropAtSec = audioAnalysis?.dropRelSec ?? Number((beatSec * 6).toFixed(2));
  const targetClipCount = clamp(Math.round(targetDuration / Math.max(0.55, beatSec * 1.45)), 12, 28);

  const shotCatalogText = topPool
    .map(
      (s) =>
        `${s.shotId} | vid="${s.mediaName}" | ${s.start.toFixed(2)}s-${s.end.toFixed(2)}s (avail=${s.duration.toFixed(2)}s) | ch=${s.chapter} | type=${s.shotType} | motion=${s.motionScore} | luma=${s.yAvg} | sat=${s.satAvg}`
    )
    .join('\n');

  const visualNotes = inspectedFrames
    .filter((f) => Boolean(f.b64))
    .map((f, idx) => `Image ${idx + 1} = ${f.shotId}`)
    .join(', ');

  const promptParts: Array<{ type: 'text'; text: string } | { type: 'image'; mime_type: string; data: string }> = [
    {
      type: 'text',
      text: [
        'You are an original, world-class creative video editor & director (at the craft level of elite editors like Molob).',
        'Your job: synthesize a COMPLETELY ORIGINAL, non-template, beat-locked executable timeline for the raw footage below by intelligently combining principles from our persistent Knowledge Base (cross-pollinating pacing, transitions, color mood, typography, and emotional arc from DIFFERENT studied references when available) while honoring all User Feedback Guardrails.',
        '',
        `USER CREATIVE BRIEF: ${opts.creativeBrief.trim() || 'Create a high-craft cinematic edit with strong emotional pacing, intentional cut-ins, beat-locked rhythm, and cohesive optical color grading.'}`,
        `TARGET LENGTH: ~${targetDuration}s (plan ~${targetClipCount} clips including 1-2 short black intertitle breathers if appropriate; an outro card will be appended automatically).`,
        `AUDIO TELEMETRY: ${audioAnalysis ? `${Math.round(audioAnalysis.bpm)} BPM (beat=${beatSec.toFixed(3)}s), drop hits around ${dropAtSec.toFixed(2)}s, song start offset=${audioAnalysis.dropOffset.toFixed(2)}s` : 'No audio attached — pace organically at ~122 BPM cinematic rhythm.'}`,
        lyricLines.length ? `DETECTED LYRICS / VOCAL PHRASES: ${lyricLines.join(' / ')}` : '',
        '',
        summarizeKnowledgeForPrompt(kb, 20),
        '',
        `RAW FOOTAGE CANDIDATE SHOTS (ONLY pick valid shotId values from this list! Never reuse the exact same shotId back-to-back!):`,
        shotCatalogText,
        '',
        `ATTACHED VISUAL FRAMES FROM THIS RAW FOOTAGE: ${visualNotes}`,
        '',
        'EXECUTABLE CRAFT RULES:',
        '1. Majority (~55-75%) of cuts in fast phases (`drop`, `volley`, `climax`) should be sharp `cut` (hard beat-locked cuts) punctuated by intentional kinetic transitions (`whip_left`, `whip_right`, `zoom_punch`, `depth_push_3d`, `light_leak`, `burn_bloom`, `speed_wipe`, `glitch`, `manga_split`, `collage_grid`, `paper_tear`, `impact_bw`, `exposure_flash`).',
        '2. NEVER use `fade` or `ghost_dissolve` during `drop`, `volley`, or `climax`. NEVER put two slow transitions (`fade`, `ghost_dissolve`, `black_dip`, `slow_pan`, `vhs_crt`) back-to-back.',
        '3. Use crisp `cutInZoom` (1.18..1.38) on short 0.28-0.55s reaction/closeup `volley` or `drop` cut-ins for impact, and 1.0 on calm/wide shots.',
        '4. Vary shot duration dynamically (breathe 1.0-1.9s on opening/dialogue/hero, tighten 0.32-0.75s on drop/volley/climax, align with beats).',
        '5. Add selective, scene-blended captions (`thin_glow`, `scene_ink`, `bg_giant_name`, `lyric_box`, `character_title`, `punch_quote`) ONLY on key emotional/lyric moments — never spam text on every clip. Place `captionX` in negative space (0.24..0.76).',
        '6. Tailor `grade` (`brightness`, `contrast`, `saturation`, `gamma`, `sharpness`, `vignette`, `warmth`, `halation`, `chromatic`) to the ACTUAL visual footage frames you see and the creative brief.',
        '7. In `principlesApplied`, cite 3-5 learned principles (and their `sourceRefs`) that guided your choices. In `uncertainties`, honestly note 1-3 unknowns about the raw footage or music. Keep every rationale and prose field crisp and concise (1-2 sentences max).',
      ]
        .filter(Boolean)
        .join('\n'),
    },
  ];

  for (const f of inspectedFrames) {
    if (f.b64) {
      promptParts.push({ type: 'image', mime_type: 'image/jpeg', data: f.b64 });
    }
  }

  const interaction = await ai.interactions.create({
    model: MODEL_ID,
    store: false,
    input: promptParts as never,
    generation_config: { thinking_level: 'minimal' },
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: DIRECT_RESPONSE_SCHEMA,
    } as never,
  });

  const raw = parseJsonStrict<GeminiDirectRaw>(extractInteractionJsonText(interaction));

  // 3) Translate AI sequence decisions into executable, bounds-checked ClipItem[] + TextOverlay[]
  const clips: ClipItem[] = [];
  const texts: TextOverlay[] = [];
  const fallbackMedia = opts.videos[0];
  let fallbackCursor = 0;

  const rawSeq = Array.isArray(raw.sequence) && raw.sequence.length >= 4 ? raw.sequence : [];
  if (rawSeq.length === 0) {
    throw new Error('AI Director returned an empty sequence plan.');
  }

  let runningTime = 0;
  for (let i = 0; i < rawSeq.length && clips.length < 34; i++) {
    const step = rawSeq[i];
    const phase: EditPhase = VALID_PHASES.has(step.phase) ? step.phase : 'volley';
    const isCard = Boolean(step.blackCard) || phase === 'breather';

    let chosenShot = step.shotId ? shotById.get(step.shotId) : undefined;
    if (!chosenShot && !isCard) {
      chosenShot = topPool[fallbackCursor % topPool.length];
      fallbackCursor++;
    }

    // Prevent consecutive duplicate source frames (mandatory craft rule #2)
    const prevClip = clips[clips.length - 1];
    if (
      !isCard &&
      chosenShot &&
      prevClip &&
      !prevClip.blackCard &&
      prevClip.mediaId === chosenShot.mediaId &&
      Math.abs(prevClip.sourceStart - chosenShot.start) < 0.25
    ) {
      const alt = topPool.find(
        (s) => s.mediaId !== prevClip.mediaId || Math.abs(s.start - prevClip.sourceStart) >= 0.8
      );
      if (alt) chosenShot = alt;
    }

    const speed = isCard ? 1 : Number(clamp(Number(step.speed) || 1, 0.5, 2.0).toFixed(2));
    const rawDur = clamp(Number(step.durationSec) || beatSec * 1.5, isCard ? 0.45 : 0.28, isCard ? 1.4 : 2.6);
    // Snap duration softly toward nearest half-beat for tight rhythmic lock
    const halfBeat = Math.max(0.2, beatSec / 2);
    const snappedDur = isCard
      ? Number(rawDur.toFixed(2))
      : Number(clamp(Math.round(rawDur / halfBeat) * halfBeat, 0.28, 2.6).toFixed(3));

    // Enforce transition discipline
    let trans: TransitionKind =
      i === 0
        ? 'cut'
        : VALID_TRANSITIONS.has(step.transitionIn)
          ? step.transitionIn
          : 'cut';
    const isFastPhase = phase === 'drop' || phase === 'volley' || phase === 'climax';
    if (isFastPhase && (trans === 'fade' || trans === 'ghost_dissolve')) {
      trans = 'whip_right';
    }
    if (prevClip && SLOW_TRANSITION_KINDS.has(prevClip.transitionIn) && SLOW_TRANSITION_KINDS.has(trans)) {
      trans = 'cut';
    }

    const transDur = Number(
      clamp(Number(step.transitionDuration) || (trans === 'cut' ? 0.1 : 0.18), 0.08, 0.44).toFixed(2)
    );
    const velCurve: VelocityCurve =
      !isCard && step.velocityCurve && VALID_VELOCITY.has(step.velocityCurve) ? step.velocityCurve : 'flat';
    const cutInZoom = isCard ? 1 : Number(clamp(Number(step.cutInZoom) || 1, 1.0, 1.42).toFixed(2));
    const shake = isCard ? 0 : Number(clamp(Number(step.shake) || 0, 0, 1.2).toFixed(2));

    const srcMedia = chosenShot ? videoById.get(chosenShot.mediaId) || fallbackMedia : fallbackMedia;
    const maxMediaDur = Math.max(1.2, srcMedia.duration || 15);
    const neededSrcSpan = snappedDur * speed;
    let srcStart = isCard ? 0 : chosenShot ? chosenShot.start : 0;
    let srcEnd = isCard ? snappedDur : srcStart + neededSrcSpan;
    if (!isCard && srcEnd > maxMediaDur) {
      srcEnd = maxMediaDur;
      srcStart = Math.max(0, maxMediaDur - neededSrcSpan);
    }
    if (!isCard && srcEnd - srcStart < 0.24) {
      srcStart = Math.max(0, maxMediaDur - 0.6);
      srcEnd = Math.min(maxMediaDur, srcStart + 0.55);
    }

    const clipIndex = clips.length;
    const clipItem: ClipItem = {
      id: `ai_clip_${clipIndex + 1}_${crypto.randomBytes(2).toString('hex')}`,
      mediaId: srcMedia.id,
      shotId: isCard ? `card_${clipIndex + 1}` : chosenShot?.shotId || `ai_shot_${clipIndex + 1}`,
      label: String(step.label || (isCard ? 'Intertitle' : `Shot ${clipIndex + 1}`)).slice(0, 42),
      phase,
      shotType: chosenShot?.shotType || (cutInZoom >= 1.18 ? 'closeup' : 'action'),
      beatTime: Number(runningTime.toFixed(3)),
      sourceStart: Number(srcStart.toFixed(3)),
      sourceEnd: Number(srcEnd.toFixed(3)),
      speed,
      velocityCurve: velCurve,
      transitionIn: trans,
      transitionDuration: transDur,
      shake,
      cutInZoom,
      cutoutMode: 'none',
      keyframes:
        !isCard && (cutInZoom >= 1.14 || trans === 'zoom_punch')
          ? { scaleStart: Math.max(1.16, cutInZoom), scaleEnd: 1.0, curve: 'ease_out_exp' }
          : undefined,
      nodes: isCard ? [] : buildNodesForClip({ transitionIn: trans, shake, cutInZoom, phase, idx: clipIndex }),
      brightnessLift: isCard ? 0 : chosenShot?.brightnessLift ?? 0,
      blackCard: isCard,
      muted: true,
      volume: 0,
    };
    clips.push(clipItem);

    // Optional scene-blended caption strictly placed after transition settle frames!
    if (step.captionText?.trim()) {
      const capStyle: TextStyle =
        step.captionStyle && VALID_TEXT_STYLES.has(step.captionStyle)
          ? step.captionStyle
          : isCard
            ? 'character_title'
            : 'thin_glow';
      const capTone: TextTone =
        step.captionTone && VALID_TONES.has(step.captionTone) ? step.captionTone : 'white';
      const settleFrames = isCard ? 1 : getTransitionSettleFrames(trans, transDur, fps);
      const safeDelayIn = Number(Math.max(0.05, settleFrames / fps + 0.02).toFixed(2));
      const posX = isCard ? 0.5 : Number(clamp(Number(step.captionX) || 0.5, 0.22, 0.78).toFixed(2));
      const posY = isCard ? 0.5 : Number(clamp(Number(step.captionY) || 0.56, 0.22, 0.82).toFixed(2));

      texts.push({
        id: `ai_txt_${clipIndex + 1}_${crypto.randomBytes(2).toString('hex')}`,
        clipIndex,
        text: step.captionText.trim().slice(0, 48),
        subtext: step.captionSubtext?.trim().slice(0, 44) || undefined,
        style: capStyle,
        anim: capStyle === 'bg_giant_name' ? 'fade' : 'pop',
        tone: capTone,
        blendMode: isCard ? 'normal' : capStyle === 'scene_ink' ? 'multiply' : 'screen',
        chromatic: !isCard,
        tiltDeg: capStyle === 'scene_ink' ? -3 : 0,
        positionX: posX,
        positionY: posY,
        delayIn: safeDelayIn,
        tailPad: 0.03,
      });
    }

    runningTime += snappedDur;
  }

  // Append clean Outro Card
  const outroIdx = clips.length;
  clips.push({
    id: `ai_outro_${crypto.randomBytes(2).toString('hex')}`,
    mediaId: fallbackMedia.id,
    shotId: 'outro_card',
    label: 'Outro Card',
    phase: 'outro',
    shotType: 'wide',
    beatTime: Number(runningTime.toFixed(3)),
    sourceStart: 0,
    sourceEnd: 2.2,
    speed: 1,
    velocityCurve: 'flat',
    transitionIn: clips[clips.length - 1] && SLOW_TRANSITION_KINDS.has(clips[clips.length - 1].transitionIn) ? 'cut' : 'fade',
    transitionDuration: 0.35,
    shake: 0,
    cutInZoom: 1,
    brightnessLift: 0,
    blackCard: true,
    muted: true,
    volume: 0,
  });
  texts.push({
    id: `ai_txt_outro_${crypto.randomBytes(2).toString('hex')}`,
    clipIndex: outroIdx,
    text: opts.creatorName || 'XADER',
    subtext: opts.socialHandles || '@tiktok · @instagram · @youtube',
    style: 'outro_card',
    anim: 'fade',
    tone: 'white',
    avatarUrl: opts.avatarUrl,
    positionX: 0.5,
    positionY: 0.5,
    delayIn: 0.16,
    tailPad: 0.05,
  });

  // Sanitize custom color grade
  let grade: ColorGrade = {
    brightness: Number(clamp(Number(raw.grade?.brightness) || 0.02, -0.14, 0.16).toFixed(2)),
    contrast: Number(clamp(Number(raw.grade?.contrast) || 1.12, 0.9, 1.32).toFixed(2)),
    saturation: Number(clamp(Number(raw.grade?.saturation) || 1.15, 0.55, 1.55).toFixed(2)),
    gamma: Number(clamp(Number(raw.grade?.gamma) || 1.0, 0.88, 1.22).toFixed(2)),
    sharpness: Number(clamp(Number(raw.grade?.sharpness) || 0.42, 0, 0.95).toFixed(2)),
    vignette: Number(clamp(Number(raw.grade?.vignette) || 0.22, 0, 0.45).toFixed(2)),
    warmth: Number(clamp(Number(raw.grade?.warmth) || 0, -0.32, 0.32).toFixed(2)),
    halation: Number(clamp(Number(raw.grade?.halation) || 0.35, 0, 0.85).toFixed(2)),
    chromatic: Number(clamp(Number(raw.grade?.chromatic) || 0.45, 0, 0.9).toFixed(2)),
  };

  const audioTrack: AudioTrack = {
    mediaId: opts.audio?.id || null,
    startOffset: audioAnalysis?.dropOffset ?? 0,
    volume: 1.0,
    fadeIn: 0.08,
    fadeOut: 1.1,
    muted: false,
  };

  const directorLog: DirectorDecisionLog = {
    creativeVision: String(raw.creativeVision || '').slice(0, 500),
    emotionalArc: String(raw.emotionalArc || '').slice(0, 420),
    originalIdentityNote: String(raw.originalIdentityNote || '').slice(0, 420),
    pacingRationale: String(raw.pacingRationale || '').slice(0, 420),
    colorRationale: String(raw.colorRationale || '').slice(0, 420),
    principlesApplied: (Array.isArray(raw.principlesApplied) ? raw.principlesApplied : [])
      .slice(0, 10)
      .map((p) => ({
        title: String(p.title || 'Principle').slice(0, 90),
        category: VALID_CATEGORIES.has(p.category) ? p.category : 'storytelling',
        sourceRefs: Array.isArray(p.sourceRefs) ? p.sourceRefs.map((r) => String(r).slice(0, 60)).slice(0, 4) : [],
        howApplied: String(p.howApplied || '').slice(0, 220),
      })),
    uncertainties: (Array.isArray(raw.uncertainties) ? raw.uncertainties : [])
      .map((u) => String(u).slice(0, 220))
      .slice(0, 6),
  };

  // 4) Automatic Self-Critique & Refinement pass BEFORE presenting the result!
  let finalClips = clips;
  let critiqueReport: CritiqueReport | undefined;
  let updatedKb = saveDirectorAndCritiqueState(directorLog, undefined);

  if (opts.runSelfCritique !== false) {
    const crit = await critiqueAndRefineTimeline({
      clips: finalClips,
      texts,
      grade,
      audio: audioTrack,
      bpm,
      creativeBrief: opts.creativeBrief,
      autoApply: true,
    });
    finalClips = crit.refinedClips;
    grade = crit.refinedGrade;
    critiqueReport = crit.critique;
    updatedKb = crit.kb;
  }

  // 5) Compute final timings, settled-frame caption keyframes, EDL, shot list & verification report
  const { items: timings } = computeTimelineTimings(finalClips, fps);

  const enrichedTexts: TextOverlay[] = texts.map((ov) => {
    const owner = timings[ov.clipIndex];
    if (!owner) return ov;
    const settleSec = Math.max(0.04, (owner.settledFrame - owner.startFrame) / fps + 0.01);
    const delayIn = Math.max(ov.delayIn, Number(settleSec.toFixed(2)));
    const startFrame = Math.max(owner.settledFrame, Math.round((owner.start + delayIn) * fps));
    const endFrame = Math.max(startFrame + 6, Math.round((owner.end - (ov.tailPad || 0.03)) * fps));
    return {
      ...ov,
      delayIn,
      startFrame,
      endFrame,
      keyframes: buildKeyframesForStyle(mapToCanonicalStyle(ov.style), fps),
    };
  });

  const captions = buildCaptionTracks(enrichedTexts, timings, fps);
  const mediaNameMap = new Map<string, string>(opts.videos.map((v) => [v.id, v.displayName || v.name]));
  const edl = buildEdlFromClips(finalClips, timings, mediaNameMap, fps);
  const verification = runVerificationPass({
    clips: finalClips,
    timings,
    captions,
    bpm,
    fps,
    drawnOverlaysCount: 0,
  });

  const shotList: ShotListEntry[] = topPool.map((s) => ({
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

  const avgY = Math.round(topPool.reduce((a, b) => a + b.yAvg, 0) / Math.max(1, topPool.length));
  const project: ProjectData = {
    name: String(raw.projectName || 'AI Original Cut').slice(0, 48),
    theme: opts.creativeBrief.trim().slice(0, 180),
    desiredLength: targetDuration,
    clips: finalClips,
    texts: enrichedTexts,
    audio: audioTrack,
    grade,
    creatorName: opts.creatorName || 'XADER',
    socialHandles: opts.socialHandles || '@tiktok · @instagram · @youtube',
    avatarUrl: opts.avatarUrl || '/assets/aistudio/BingAIGC_87f6cdb9.jpg',
    analysis: {
      videosAnalyzed: opts.videos.length,
      shotsDetected: allShots.length,
      clipsPicked: finalClips.filter((c) => !c.blackCard).length,
      bpm,
      dropOffset: audioAnalysis?.dropOffset ?? 0,
      dropAtSec,
      beatCount: audioAnalysis?.beatsRel.length ?? Math.round(targetDuration / beatSec),
      avgBrightness: avgY,
      hardCutRatio: verification.hardCutRatio,
    },
    shotList,
    edl,
    captions,
    verification,
  };

  return {
    project,
    directorLog,
    critique: critiqueReport,
    kb: updatedKb,
  };
}
