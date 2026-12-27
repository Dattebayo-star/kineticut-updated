import { GoogleGenAI } from '@google/genai';
import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  computeTimelineTimings,
  type AITransitionSpec,
  type AudioBeatContext,
  type BeatSyncMode,
  type BlueprintValidationResult,
  type CameraShakeMode,
  type ClipItem,
  type ClipPairAnalysis,
  type EasingType,
  type FlashTransitionVariant,
  type OverlayBlendMode,
  type OverlayTransitionVariant,
  type ProjectData,
  type ReferenceTransitionProfile,
  type RotationTransitionVariant,
  type SavedTransitionRecipe,
  type StructuredTransitionBlueprint,
  type TransitionBlueprintId,
  type TransitionExecutionReport,
  type TransitionMaskKind,
  type TransitionSfxKind,
  type WarpTransitionVariant,
  type ZoomTransitionVariant,
} from '../types';
import {
  buildBlueprintTransition,
  clamp,
  runTransitionQualityControl,
} from '../utils/transitionKeyframes';
import {
  computeDeterministicBlueprintHash,
  specToStructuredBlueprint,
  structuredBlueprintToSpec,
  validateAndNormalizeBlueprint,
} from '../utils/transitionBlueprint';
import {
  findUnsupportedCapability,
  getRegisteredEffect,
  serializeRegistryForDirector,
} from '../utils/transitionRegistry';
import { analyzeAudioTrack, type AnalyzedAudio, type MediaRecordLike } from './autoEditor';
import { analyzeClipBoundaryMotion } from './referenceTransitionAnalyzer';

type ClipBoundaryMotion = Awaited<ReturnType<typeof analyzeClipBoundaryMotion>>;
import { executeAndVerifyTransition } from './transitionExecutionEngine';
import {
  findBestApprovedRecipe,
  getRecipeById,
  getReferenceProfileById,
  incrementRecipeUsage,
} from './transitionRecipeStore';

const MODEL_ID = 'gemini-helium';

function getOptionalGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function runFf(args: string[], timeoutMs = 15000): Promise<{ code: number; stderr: string }> {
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
      if (stderr.length > 50000) stderr = stderr.slice(-50000);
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

async function extractFrameBase64(filePath: string, ts: number): Promise<string | null> {
  const tmpFile = path.join(os.tmpdir(), `kc_tr_${crypto.randomBytes(6).toString('hex')}.jpg`);
  try {
    const res = await runFf([
      '-y',
      '-v',
      'error',
      '-ss',
      Math.max(0, ts).toFixed(2),
      '-i',
      filePath,
      '-frames:v',
      '1',
      '-vf',
      'scale=448:252:force_original_aspect_ratio=decrease',
      '-q:v',
      '6',
      tmpFile,
    ]);
    if (res.code === 0 && fs.existsSync(tmpFile)) {
      const buf = fs.readFileSync(tmpFile);
      if (buf.length > 180) return buf.toString('base64');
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

function angularDifferenceDeg(a: number, b: number): number {
  const diff = Math.abs((((a - b) % 360) + 540) % 360 - 180);
  return Number(diff.toFixed(1));
}

function directionLabel(deg: number): string {
  const d = ((deg % 360) + 360) % 360;
  if (d < 22.5 || d >= 337.5) return 'panning right';
  if (d < 67.5) return 'moving down-right';
  if (d < 112.5) return 'tilting down';
  if (d < 157.5) return 'moving down-left';
  if (d < 202.5) return 'panning left';
  if (d < 247.5) return 'moving up-left';
  if (d < 292.5) return 'tilting up';
  return 'moving up-right';
}

function velocityLabel(mag: number): 'static' | 'slow' | 'medium' | 'fast' | 'explosive' {
  if (mag < 0.08) return 'static';
  if (mag < 0.25) return 'slow';
  if (mag < 0.52) return 'medium';
  if (mag < 0.78) return 'fast';
  return 'explosive';
}

function lightingFromLuma(luma: number): 'dark' | 'moody' | 'balanced' | 'bright' | 'high_contrast' {
  if (luma < 45) return 'dark';
  if (luma < 85) return 'moody';
  if (luma < 145) return 'balanced';
  if (luma < 185) return 'high_contrast';
  return 'bright';
}

function buildAudioContextAtCut(
  analyzedAudio: AnalyzedAudio | null,
  cutTimeSec: number,
  _audioStartOffset: number
): AudioBeatContext {
  if (!analyzedAudio || analyzedAudio.beatsRel.length === 0) {
    return {
      bpm: 128,
      cutTimeSec: Number(cutTimeSec.toFixed(2)),
      nearestBeatSec: Number(cutTimeSec.toFixed(2)),
      beatDeltaSec: 0,
      eventType: 'main_beat',
      energy: 0.72,
    };
  }

  const beats = analyzedAudio.beatsRel;
  let nearest = beats[0];
  let bestDelta = Math.abs(cutTimeSec - nearest);
  let nearestIdx = 0;

  for (let i = 0; i < beats.length; i++) {
    const d = Math.abs(cutTimeSec - beats[i]);
    if (d < bestDelta) {
      bestDelta = d;
      nearest = beats[i];
      nearestIdx = i;
    }
  }

  const isKickHit = analyzedAudio.kicksRel.some((k) => Math.abs(cutTimeSec - k) < 0.12);
  const isNearDrop = Math.abs(cutTimeSec - analyzedAudio.dropRelSec) < 0.75;
  const isPreDrop = analyzedAudio.dropRelSec - cutTimeSec > 0.25 && analyzedAudio.dropRelSec - cutTimeSec < 1.8;

  let localRms = 0.7;
  if (analyzedAudio.energyRel.length > 0) {
    let bestE = analyzedAudio.energyRel[0];
    let minEt = Math.abs(cutTimeSec - bestE.t);
    for (const pt of analyzedAudio.energyRel) {
      const dt = Math.abs(cutTimeSec - pt.t);
      if (dt < minEt) {
        minEt = dt;
        bestE = pt;
      }
    }
    localRms = clamp(bestE.rms * 2.4, 0.2, 1.0);
  }

  let eventType: AudioBeatContext['eventType'] = 'main_beat';
  if (isNearDrop) eventType = 'drop';
  else if (isPreDrop) eventType = 'crescendo';
  else if (isKickHit) eventType = 'bass_hit';
  else if (localRms < 0.34) eventType = 'pause';
  else if (nearestIdx % 4 === 2) eventType = 'snare_hit';
  else if (bestDelta < 0.08) eventType = 'strong_beat';
  else if (bestDelta > 0.22) eventType = 'flow';

  const energy = isNearDrop ? 0.96 : isPreDrop ? 0.86 : isKickHit ? 0.88 : localRms;

  return {
    bpm: Math.round(analyzedAudio.bpm || 128),
    cutTimeSec: Number(cutTimeSec.toFixed(2)),
    nearestBeatSec: Number(Math.max(0, nearest).toFixed(2)),
    beatDeltaSec: Number(bestDelta.toFixed(3)),
    eventType,
    energy: Number(energy.toFixed(2)),
  };
}

/**
 * Checks requestedEffects & userGuidance against the Central Effect Registry BEFORE planning.
 * Never silently ignores unsupported capabilities (rotoscoping, 3D camera projection, optical flow morph, etc.).
 */
function detectUnsupportedRequests(
  requestedEffects?: string[],
  userGuidance?: string
): Array<{ code: 'UNSUPPORTED_EFFECT' | 'CHARACTER_SEGMENTATION_UNAVAILABLE'; message: string; suggestion?: string }> {
  const failures: Array<{
    code: 'UNSUPPORTED_EFFECT' | 'CHARACTER_SEGMENTATION_UNAVAILABLE';
    message: string;
    suggestion?: string;
  }> = [];

  if (Array.isArray(requestedEffects)) {
    for (const rawId of requestedEffects) {
      const id = String(rawId || '').trim();
      if (!id) continue;
      if (getRegisteredEffect(id)) continue;
      const unsup = findUnsupportedCapability(id);
      if (unsup) {
        failures.push({
          code: unsup.id === 'character_segmentation_ai' ? 'CHARACTER_SEGMENTATION_UNAVAILABLE' : 'UNSUPPORTED_EFFECT',
          message: `Requested capability "${id}" (${unsup.id}) is not supported: ${unsup.reason}`,
          suggestion: unsup.suggestedAlternative,
        });
      } else {
        failures.push({
          code: 'UNSUPPORTED_EFFECT',
          message: `Effect "${id}" does not exist in the central transition effect registry and cannot be rendered.`,
          suggestion: 'Query GET /api/transitions/registry for the list of supported effect IDs.',
        });
      }
    }
  }

  if (userGuidance && userGuidance.trim()) {
    const normGuidance = userGuidance.toLowerCase().replace(/[^a-z0-9]+/g, '_');
    const direct = findUnsupportedCapability(userGuidance);
    if (direct && !failures.some((f) => f.message.includes(direct.id))) {
      failures.push({
        code: direct.id === 'character_segmentation_ai' ? 'CHARACTER_SEGMENTATION_UNAVAILABLE' : 'UNSUPPORTED_EFFECT',
        message: `Guidance requested "${direct.id}", which is unavailable in the rendering engine: ${direct.reason}`,
        suggestion: direct.suggestedAlternative,
      });
    } else if (!direct) {
      for (const token of ['rotoscope', 'roto_brush', 'neural_matting', 'background_removal', '3d_camera_projection', '3d_mesh_warp', 'optical_flow_morph', 'particle_shatter']) {
        if (normGuidance.includes(token)) {
          const matched = findUnsupportedCapability(token);
          if (matched && !failures.some((f) => f.message.includes(matched.id))) {
            failures.push({
              code: matched.id === 'character_segmentation_ai' ? 'CHARACTER_SEGMENTATION_UNAVAILABLE' : 'UNSUPPORTED_EFFECT',
              message: `Guidance requested "${matched.id}", which is unavailable in the rendering engine: ${matched.reason}`,
              suggestion: matched.suggestedAlternative,
            });
          }
        }
      }
    }
  }

  return failures;
}

/**
 * Deterministic, physics-grounded Transition Director Planner (zero randomness!).
 * Uses real pixel-measured clip boundary motion vectors, optional ReferenceTransitionProfile,
 * and optional Approved Recipe to compose a strict StructuredTransitionBlueprint.
 */
function buildDeterministicDirectorPlan(params: {
  outgoingClip: ClipItem;
  incomingClip: ClipItem;
  outMotion: ClipBoundaryMotion;
  inMotion: ClipBoundaryMotion;
  outDur: number;
  inDur: number;
  audioCtx: AudioBeatContext;
  fps: 30 | 60;
  preferredBlueprint: TransitionBlueprintId | 'auto';
  userGuidance?: string;
  referenceProfile?: ReferenceTransitionProfile | null;
  recipe?: SavedTransitionRecipe | null;
}): {
  blueprint: StructuredTransitionBlueprint;
  analysis: ClipPairAnalysis;
  planningMode: TransitionExecutionReport['planningMode'];
} {
  const {
    outgoingClip,
    incomingClip,
    outMotion,
    inMotion,
    outDur,
    inDur,
    audioCtx,
    fps,
    preferredBlueprint,
    userGuidance = '',
    referenceProfile,
    recipe,
  } = params;

  const angleDiff = angularDifferenceDeg(outMotion.directionDeg, inMotion.directionDeg);
  const bothMoving = outMotion.magnitude >= 0.14 && inMotion.magnitude >= 0.14;
  const oppositeDirections = bothMoving && angleDiff >= 125;
  const alignedDirections = bothMoving && angleDiff <= 50;
  const guidanceLower = userGuidance.toLowerCase();

  // Compute movement alignment score strictly from real measured vectors
  const alignmentScore = bothMoving
    ? Number(clamp(1 - angleDiff / 180, 0.12, 0.98).toFixed(2))
    : 0.72;

  const maxSafeDur = Math.max(0.18, Math.min(outDur * 0.45, inDur * 0.45, 0.76));

  // Choose blueprint type deterministically from real evidence
  let chosenType: TransitionBlueprintId = 'cinematic_zoom_overlay';
  let relationshipType: ClipPairAnalysis['relationshipType'] = 'spatial_flow';
  let relationshipSummary = '';
  let whyThisTransition = '';

  if (preferredBlueprint !== 'auto') {
    chosenType = preferredBlueprint;
    relationshipType = preferredBlueprint === 'eye_match' ? 'eye_to_eye' : preferredBlueprint === 'character_mask_reveal' ? 'silhouette_contrast' : 'spatial_flow';
    relationshipSummary = `Guided "${preferredBlueprint}" adapting measured motion vectors (${outMotion.directionDeg}° → ${inMotion.directionDeg}°).`;
    whyThisTransition = `Applied editor-requested ${preferredBlueprint} calibrated to real measured boundary vectors and ${audioCtx.bpm} BPM audio context.`;
  } else if (recipe) {
    chosenType = recipe.userModifiedBlueprint.transitionType;
    relationshipType = oppositeDirections ? 'energy_explosion' : alignedDirections ? 'directional_match' : 'spatial_flow';
    relationshipSummary = `Adapted approved user recipe "${recipe.name}" to current clips (${outMotion.directionDeg}° → ${inMotion.directionDeg}°).`;
    whyThisTransition = `Retrieved approved Transition Recipe "${recipe.name}" and adapted focal coordinates, direction angle, and duration to fit the current footage.`;
  } else if (referenceProfile) {
    const obs = referenceProfile.observable;
    if (obs.zoomProgression !== 'static') {
      chosenType = 'cinematic_zoom_overlay';
      relationshipType = 'zoom_to_closeup';
    } else if (Math.abs(referenceProfile.estimated.rotationEstimateDeg) >= 12) {
      chosenType = 'rotational_impact';
      relationshipType = 'energy_explosion';
    } else if (obs.opacityCrossfadeScore >= 0.58) {
      chosenType = 'double_exposure_flow';
      relationshipType = 'spatial_flow';
    } else {
      chosenType = referenceProfile.estimated.recommendedBlueprint || 'warp_impact';
      relationshipType = 'directional_match';
    }
    relationshipSummary = `Matched temporal reference "${referenceProfile.mediaName}" (observed ${obs.transitionDurationSec}s, zoom=${obs.zoomProgression}, dir=${obs.dominantDirectionDeg}°).`;
    whyThisTransition = `Derived timing, zoom progression, and blend parameters from directly observed temporal metrics of reference "${referenceProfile.mediaName}".`;
  } else if (guidanceLower.includes('mask') || guidanceLower.includes('wipe') || guidanceLower.includes('iris') || guidanceLower.includes('circle')) {
    chosenType = 'character_mask_reveal';
    relationshipType = 'silhouette_contrast';
    relationshipSummary = `Mask-guided reveal bridging ${outgoingClip.label} into ${incomingClip.label}.`;
    whyThisTransition = `Selected mask-based transition anchored on measured focal centroids (${outMotion.focalPoint.x}, ${outMotion.focalPoint.y}) → (${inMotion.focalPoint.x}, ${inMotion.focalPoint.y}).`;
  } else if (guidanceLower.includes('overlap') || guidanceLower.includes('double') || guidanceLower.includes('ghost') || guidanceLower.includes('exposure')) {
    chosenType = 'double_exposure_flow';
    relationshipType = 'spatial_flow';
    relationshipSummary = `Layered double-exposure overlap connecting ${outgoingClip.label} and ${incomingClip.label}.`;
    whyThisTransition = `Selected layered overlap compositing with smooth cross-opacity envelope to preserve atmospheric continuity.`;
  } else if (oppositeDirections) {
    // Acceptance Test #3: Opposing clip motion vectors -> controlled rotational/zoom-through bridge!
    chosenType = 'rotational_impact';
    relationshipType = 'energy_explosion';
    relationshipSummary = `Detected opposing motion vectors (${outMotion.directionDeg}° vs ${inMotion.directionDeg}°, Δ=${angleDiff}°); bridging via opposing rotational momentum & focal zoom neutralizer.`;
    whyThisTransition = `Outgoing and incoming clips move in opposite directions (Δ${angleDiff}°). Used opposing rotational swing + focal zoom-through neutralizer to convert opposing vectors into continuous kinetic impact instead of a jarring collision.`;
  } else if (alignedDirections) {
    chosenType = audioCtx.eventType === 'drop' || audioCtx.eventType === 'bass_hit' ? 'warp_impact' : 'cinematic_zoom_overlay';
    relationshipType = 'directional_match';
    relationshipSummary = `Aligned motion vectors (${outMotion.directionDeg}° → ${inMotion.directionDeg}°, Δ=${angleDiff}°); extending shared directional flow.`;
    whyThisTransition = `Both clips share matching directional momentum (Δ${angleDiff}°), enabling seamless directional zoom continuity across the cut.`;
  } else if (audioCtx.eventType === 'drop' || audioCtx.eventType === 'bass_hit') {
    chosenType = 'warp_impact';
    relationshipType = 'energy_explosion';
    relationshipSummary = `High-energy ${audioCtx.eventType} cut (${audioCtx.bpm} BPM) with measured luminance ${outMotion.meanLuma} → ${inMotion.meanLuma}.`;
    whyThisTransition = `Timed impact warp & controlled camera recoil directly onto the ${audioCtx.eventType} beat.`;
  } else {
    chosenType = 'cinematic_zoom_overlay';
    relationshipType = 'zoom_to_closeup';
    relationshipSummary = `Focal bridge from (${outMotion.focalPoint.x}, ${outMotion.focalPoint.y}) to (${inMotion.focalPoint.x}, ${inMotion.focalPoint.y}).`;
    whyThisTransition = `Bridged focal centroids with smooth zoom-through and subtle double-overlay blend.`;
  }

  const focalA = { x: outMotion.focalPoint.x, y: outMotion.focalPoint.y, label: outgoingClip.label };
  const focalB = { x: inMotion.focalPoint.x, y: inMotion.focalPoint.y, label: incomingClip.label };

  const analysis: ClipPairAnalysis = {
    outgoing: {
      mainFocalPoint: focalA,
      cameraMovement: directionLabel(outMotion.directionDeg),
      cameraDirectionDeg: outMotion.directionDeg,
      subjectMovement: outMotion.zoomDelta > 0.04 ? 'pushing in' : outMotion.zoomDelta < -0.04 ? 'pulling back' : directionLabel(outMotion.directionDeg),
      subjectVelocity: velocityLabel(outMotion.magnitude),
      composition: outMotion.focalPoint.x < 0.42 ? 'left-weighted subject' : outMotion.focalPoint.x > 0.58 ? 'right-weighted subject' : 'centered focal subject',
      backgroundMovement: outMotion.magnitude > 0.45 ? 'dynamic motion' : 'steady backdrop',
      dominantColors: outMotion.dominantColors.length ? outMotion.dominantColors : ['#1E293B', '#E53935'],
      lighting: lightingFromLuma(outMotion.meanLuma),
      motionIntensity: outMotion.magnitude,
      actionMoment: `${outgoingClip.phase || 'action'} tail`,
      negativeSpaceZone: outMotion.focalPoint.x < 0.5 ? 'right frame' : 'left frame',
    },
    incoming: {
      mainFocalPoint: focalB,
      cameraMovement: directionLabel(inMotion.directionDeg),
      cameraDirectionDeg: inMotion.directionDeg,
      subjectMovement: inMotion.zoomDelta > 0.04 ? 'pushing in' : inMotion.zoomDelta < -0.04 ? 'pulling back' : directionLabel(inMotion.directionDeg),
      subjectVelocity: velocityLabel(inMotion.magnitude),
      composition: inMotion.focalPoint.x < 0.42 ? 'left-weighted subject' : inMotion.focalPoint.x > 0.58 ? 'right-weighted subject' : 'centered focal subject',
      backgroundMovement: inMotion.magnitude > 0.45 ? 'dynamic motion' : 'steady backdrop',
      dominantColors: inMotion.dominantColors.length ? inMotion.dominantColors : ['#1E293B', '#8B5CF6'],
      lighting: lightingFromLuma(inMotion.meanLuma),
      motionIntensity: inMotion.magnitude,
      actionMoment: `${incomingClip.phase || 'action'} head`,
      negativeSpaceZone: inMotion.focalPoint.x < 0.5 ? 'right frame' : 'left frame',
    },
    relationshipType,
    relationshipSummary,
    movementAlignmentScore: alignmentScore,
    recommendedBlueprint: chosenType,
    whyThisTransition,
    audioContext: audioCtx,
    analyzedAt: new Date().toISOString(),
  };

  // Case 1: Adapt an Approved User Recipe without modifying stored recipe
  if (recipe) {
    const adapted: StructuredTransitionBlueprint = JSON.parse(JSON.stringify(recipe.userModifiedBlueprint));
    adapted.durationSec = Number(clamp(adapted.durationSec, 0.16, maxSafeDur).toFixed(3));
    adapted.fps = fps;
    adapted.totalFrames = Math.max(4, Math.round(adapted.durationSec * fps));
    adapted.outgoingAnimation.focalPoint = { x: focalA.x, y: focalA.y };
    adapted.incomingAnimation.focalPoint = { x: focalB.x, y: focalB.y };
    adapted.directionDeg = inMotion.magnitude >= 0.12 ? inMotion.directionDeg : adapted.directionDeg;
    adapted.mask.x = focalA.x;
    adapted.mask.y = focalA.y;
    adapted.mask.endX = focalB.x;
    adapted.mask.endY = focalB.y;
    adapted.audioSync.targetBeatSec = audioCtx.nearestBeatSec;
    const { id: _oldId, blueprintHash: _oldH, ...core } = adapted;
    adapted.blueprintHash = computeDeterministicBlueprintHash(core);
    adapted.id = `bp_${adapted.blueprintHash}`;
    return { blueprint: adapted, analysis, planningMode: 'recipe_adapted' };
  }

  // Case 2: Construct deterministic spec from measured clip motion + optional ReferenceTransitionProfile
  const desiredDuration = referenceProfile
    ? clamp(referenceProfile.observable.transitionDurationSec, 0.18, maxSafeDur)
    : clamp(oppositeDirections ? 0.36 : 0.42, 0.2, maxSafeDur);

  const directionDeg = referenceProfile
    ? referenceProfile.observable.dominantDirectionDeg
    : oppositeDirections
      ? Number((((outMotion.directionDeg + 90) % 360 + 360) % 360).toFixed(1))
      : inMotion.magnitude >= outMotion.magnitude
        ? inMotion.directionDeg
        : outMotion.directionDeg;

  const baseSpec = buildBlueprintTransition(chosenType, {
    name: referenceProfile
      ? `Ref: ${referenceProfile.mediaName.slice(0, 24)}`
      : oppositeDirections
        ? 'Opposing-Vector Rotational Bridge'
        : undefined,
    duration: Number(desiredDuration.toFixed(3)),
    intensity: referenceProfile ? clamp(0.55 + referenceProfile.observable.movementMagnitude * 0.4, 0.45, 0.92) : 0.78,
    directionDeg,
    focalPointA: focalA,
    focalPointB: focalB,
    beatSyncMode: audioCtx.eventType === 'drop' || audioCtx.eventType === 'bass_hit' ? 'on_beat' : 'through_beat',
    easing: oppositeDirections ? 'overshoot_settle' : 'velocity_curve',
    aiReasoning: whyThisTransition,
    analysis,
  });

  // Apply reference profile's directly observable parameters faithfully
  if (referenceProfile) {
    const obs = referenceProfile.observable;
    if (obs.zoomProgression !== 'static') {
      baseSpec.zoom.enabled = true;
      baseSpec.zoom.variant =
        obs.zoomProgression === 'zoom_out'
          ? 'zoom_out'
          : obs.zoomProgression === 'zoom_in'
            ? 'zoom_in'
            : 'zoom_through';
      baseSpec.zoom.amount = Number(clamp(0.42 + obs.zoomMagnitude * 0.72, 0.35, 1.2).toFixed(2));
      baseSpec.zoom.continuousAcrossCut = true;
    }
    if (obs.opacityCrossfadeScore >= 0.58) {
      baseSpec.overlay.enabled = true;
      baseSpec.overlay.peakOpacity = Number(clamp(0.35 + obs.movementMagnitude * 0.25, 0.3, 0.65).toFixed(2));
    }
    if (obs.flashPeakNorm !== null) {
      baseSpec.flash.enabled = true;
      baseSpec.flash.variant = 'exposure_flash';
      baseSpec.flash.intensity = 0.42;
    }
    if (Math.abs(referenceProfile.estimated.rotationEstimateDeg) >= 10) {
      baseSpec.rotation.enabled = true;
      baseSpec.rotation.angleDeg = clamp(referenceProfile.estimated.rotationEstimateDeg, -36, 36);
    }
  }

  // Opposite-direction safeguard: opposing rotation + centered focal zoom neutralizer
  if (oppositeDirections) {
    baseSpec.rotation.enabled = true;
    baseSpec.rotation.variant = 'opposing';
    baseSpec.rotation.opposingIncoming = true;
    baseSpec.rotation.angleDeg = outMotion.directionDeg < 180 ? 28 : -28;
    baseSpec.zoom.enabled = true;
    baseSpec.zoom.variant = 'zoom_through';
    baseSpec.zoom.amount = 0.68;
    baseSpec.zoom.motionBlur = 0.44;
    baseSpec.shake.enabled = true;
    baseSpec.shake.intensity = 0.44;
    baseSpec.shake.frequency = 26;
  }

  // Explicit guidance modifiers for mask / overlap
  if (guidanceLower.includes('mask') || guidanceLower.includes('wipe') || guidanceLower.includes('circle') || guidanceLower.includes('iris')) {
    baseSpec.mask.enabled = true;
    baseSpec.mask.kind = guidanceLower.includes('linear') || guidanceLower.includes('wipe') ? 'linear' : 'circular';
    baseSpec.mask.scaleStart = 0.14;
    baseSpec.mask.scaleEnd = 2.4;
    baseSpec.mask.feather = 0.22;
    baseSpec.mask.opacity = 1;
  }
  if (guidanceLower.includes('overlap') || guidanceLower.includes('double')) {
    baseSpec.overlay.enabled = true;
    baseSpec.overlay.variant = 'double_exposure';
    baseSpec.overlay.peakOpacity = 0.56;
    baseSpec.overlay.ghostDecay = 0.88;
  }

  const { spec: qcSpec } = runTransitionQualityControl(baseSpec, outDur, inDur, analysis);
  const bp = specToStructuredBlueprint(qcSpec, fps);
  bp.audioSync.targetBeatSec = audioCtx.nearestBeatSec;

  return { blueprint: bp, analysis, planningMode: 'deterministic_cv' };
}

const VALID_BLUEPRINTS = new Set<TransitionBlueprintId>([
  'cinematic_zoom_overlay',
  'rotational_impact',
  'character_mask_reveal',
  'eye_match',
  'double_exposure_flow',
  'warp_impact',
  'custom',
]);
const VALID_EASINGS = new Set<EasingType>([
  'linear',
  'ease_in',
  'ease_out',
  'ease_in_out',
  'cubic_bezier',
  'velocity_curve',
  'overshoot_settle',
]);
const VALID_ZOOM = new Set<ZoomTransitionVariant>([
  'zoom_in',
  'zoom_out',
  'directional_zoom',
  'focal_zoom',
  'zoom_through',
  'accelerated_zoom',
  'smooth_zoom',
  'rotational_zoom',
]);
const VALID_ROT = new Set<RotationTransitionVariant>([
  'clockwise',
  'counterclockwise',
  'rotational_zoom',
  'opposing',
  'short_impact',
  'directional_swing',
]);
const VALID_OV_VAR = new Set<OverlayTransitionVariant>([
  'double_exposure',
  'cross_opacity',
  'offset_double',
  'ghost_character',
  'delayed_reveal',
  'layered_blend',
  'directional_overlay',
]);
const VALID_BLEND = new Set<OverlayBlendMode>(['screen', 'overlay', 'lighten', 'soft-light', 'source-over']);
const VALID_MASK = new Set<TransitionMaskKind>([
  'none',
  'linear',
  'circular',
  'radial',
  'eye',
  'silhouette',
  'object_follow',
  'geometric',
]);
const VALID_WARP = new Set<WarpTransitionVariant>([
  'turbulent',
  'directional',
  'horizontal',
  'vertical',
  'rgb_split',
  'wave',
  'ripple',
  'impact',
  'liquid',
]);
const VALID_FLASH = new Set<FlashTransitionVariant>([
  'white_flash',
  'black_flash',
  'exposure_flash',
  'radial_flash',
  'light_leak',
  'glow_burst',
  'impact_frame',
]);
const VALID_SHAKE = new Set<CameraShakeMode>([
  'position',
  'rotational',
  'zoom',
  'directional',
  'impact',
  'handheld',
  'distortion',
]);
const VALID_SFX = new Set<TransitionSfxKind>(['none', 'whoosh', 'impact', 'bass_hit', 'swish', 'riser', 'glitch']);
const VALID_BEAT_SYNC = new Set<BeatSyncMode>(['pre_beat', 'on_beat', 'through_beat']);

const DIRECTOR_SCHEMA = {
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
    relationshipType: {
      type: 'string',
      enum: [
        'directional_match',
        'eye_to_eye',
        'zoom_to_closeup',
        'energy_explosion',
        'silhouette_contrast',
        'spatial_flow',
        'thematic_bridge',
      ],
    },
    relationshipSummary: { type: 'string' },
    whyThisTransition: { type: 'string' },
    outgoingFocalX: { type: 'number' },
    outgoingFocalY: { type: 'number' },
    outgoingFocalLabel: { type: 'string' },
    incomingFocalX: { type: 'number' },
    incomingFocalY: { type: 'number' },
    incomingFocalLabel: { type: 'string' },
    spec: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        duration: { type: 'number' },
        intensity: { type: 'number' },
        directionDeg: { type: 'number' },
        beatSyncMode: { type: 'string', enum: ['pre_beat', 'on_beat', 'through_beat'] },
        easing: {
          type: 'string',
          enum: ['linear', 'ease_in', 'ease_out', 'ease_in_out', 'cubic_bezier', 'velocity_curve', 'overshoot_settle'],
        },
        zoomEnabled: { type: 'boolean' },
        zoomVariant: { type: 'string' },
        zoomAmount: { type: 'number' },
        motionBlur: { type: 'number' },
        rotationEnabled: { type: 'boolean' },
        rotationVariant: { type: 'string' },
        rotationAngleDeg: { type: 'number' },
        rotationOpposing: { type: 'boolean' },
        overlayEnabled: { type: 'boolean' },
        overlayVariant: { type: 'string' },
        overlayBlendMode: { type: 'string' },
        overlayPeakOpacity: { type: 'number' },
        maskEnabled: { type: 'boolean' },
        maskKind: { type: 'string' },
        maskFeather: { type: 'number' },
        edgeEnabled: { type: 'boolean' },
        edgeIntensity: { type: 'number' },
        edgeColor: { type: 'string' },
        warpEnabled: { type: 'boolean' },
        warpVariant: { type: 'string' },
        warpStrength: { type: 'number' },
        rgbSplit: { type: 'number' },
        flashEnabled: { type: 'boolean' },
        flashVariant: { type: 'string' },
        flashIntensity: { type: 'number' },
        shakeEnabled: { type: 'boolean' },
        shakeMode: { type: 'string' },
        shakeIntensity: { type: 'number' },
        shakeFrequency: { type: 'number' },
        sfxKind: { type: 'string' },
      },
      required: ['name', 'duration', 'intensity', 'directionDeg', 'beatSyncMode', 'easing'],
    },
  },
  required: [
    'recommendedBlueprint',
    'relationshipType',
    'relationshipSummary',
    'whyThisTransition',
    'outgoingFocalX',
    'outgoingFocalY',
    'outgoingFocalLabel',
    'incomingFocalX',
    'incomingFocalY',
    'incomingFocalLabel',
    'spec',
  ],
};

/**
 * PART 1A + 1B — Separated Reliable AI Transition Pipeline:
 * 1. Rejects unsupported effect requests explicitly before doing anything.
 * 2. Runs real pixel-level boundary motion analysis on BOTH clips (handles opposite directions!).
 * 3. Runs AI Transition Director (queries Central Effect Registry, Reference Profile, Approved Recipes,
 *    and calls Gemini when available — with transparent deterministic CV fallback if quota/key unavailable).
 * 4. Passes candidate StructuredTransitionBlueprint into Transition Execution Engine:
 *    strict validation -> low-res FFmpeg preview render -> objective pixel & keyframe evaluation ->
 *    up to 3 targeted auto-corrections -> verified AITransitionSpec + ExecutionReport.
 */
export async function analyzeAndGenerateTransition(params: {
  outgoingClip: ClipItem;
  incomingClip: ClipItem;
  outgoingMedia: MediaRecordLike | null;
  incomingMedia: MediaRecordLike | null;
  audioMedia: MediaRecordLike | null;
  audioStartOffset: number;
  cutTimeSec: number;
  userGuidance?: string;
  preferredBlueprint?: TransitionBlueprintId | 'auto';
  referenceProfileId?: string | null;
  referenceProfile?: ReferenceTransitionProfile | null;
  recipeId?: string | null;
  requestedEffects?: string[];
  fps?: 30 | 60;
  deterministicOnly?: boolean;
  cachedAudioAnalysis?: AnalyzedAudio | null;
}): Promise<{
  transition: AITransitionSpec;
  analysis: ClipPairAnalysis;
  blueprint: StructuredTransitionBlueprint;
  originalBlueprint: StructuredTransitionBlueprint;
  executionReport: TransitionExecutionReport;
  validation: BlueprintValidationResult;
  planningNote?: string;
}> {
  const {
    outgoingClip,
    incomingClip,
    outgoingMedia,
    incomingMedia,
    audioMedia,
    audioStartOffset,
    cutTimeSec,
    userGuidance = '',
    preferredBlueprint = 'auto',
    referenceProfileId,
    referenceProfile: directRefProfile,
    recipeId,
    requestedEffects,
    fps = 30,
    deterministicOnly = false,
    cachedAudioAnalysis,
  } = params;

  const outSpan = Math.max(0.2, outgoingClip.sourceEnd - outgoingClip.sourceStart);
  const inSpan = Math.max(0.2, incomingClip.sourceEnd - incomingClip.sourceStart);
  const outDur = outSpan / Math.max(0.3, outgoingClip.speed || 1);
  const inDur = inSpan / Math.max(0.3, incomingClip.speed || 1);

  const referenceProfile = directRefProfile ?? (referenceProfileId ? getReferenceProfileById(referenceProfileId) : null);
  const recipe = recipeId
    ? getRecipeById(recipeId)
    : !referenceProfile && preferredBlueprint === 'auto' && userGuidance
      ? findBestApprovedRecipe({ preferredType: preferredBlueprint, guidance: userGuidance })
      : null;

  // Step 1: Real deterministic boundary motion vector extraction on BOTH clips
  const [outMotion, inMotion, analyzedAudio] = await Promise.all([
    outgoingMedia?.filePath && !outgoingClip.blackCard
      ? analyzeClipBoundaryMotion(outgoingMedia.filePath, outgoingClip.sourceStart, outgoingClip.sourceEnd, 'tail')
      : Promise.resolve<ClipBoundaryMotion>({
          directionDeg: 0,
          magnitude: 0.25,
          zoomDelta: 0,
          meanLuma: 90,
          lumaStdDev: 28,
          dominantColors: ['#1E293B', '#E53935'],
          focalPoint: { x: 0.5, y: 0.46 },
        }),
    incomingMedia?.filePath && !incomingClip.blackCard
      ? analyzeClipBoundaryMotion(incomingMedia.filePath, incomingClip.sourceStart, incomingClip.sourceEnd, 'head')
      : Promise.resolve<ClipBoundaryMotion>({
          directionDeg: 0,
          magnitude: 0.25,
          zoomDelta: 0,
          meanLuma: 90,
          lumaStdDev: 28,
          dominantColors: ['#1E293B', '#8B5CF6'],
          focalPoint: { x: 0.5, y: 0.46 },
        }),
    (async () => {
      if (cachedAudioAnalysis) return cachedAudioAnalysis;
      if (!audioMedia?.filePath) return null;
      try {
        return await analyzeAudioTrack(audioMedia);
      } catch {
        return null;
      }
    })(),
  ]);

  const audioCtx = buildAudioContextAtCut(analyzedAudio, cutTimeSec, audioStartOffset);

  // Step 2: Check for unsupported effects / capabilities FIRST (Acceptance Test #10!)
  const unsupportedFailures = detectUnsupportedRequests(requestedEffects, userGuidance);
  if (unsupportedFailures.length > 0) {
    const basePlan = buildDeterministicDirectorPlan({
      outgoingClip,
      incomingClip,
      outMotion,
      inMotion,
      outDur,
      inDur,
      audioCtx,
      fps,
      preferredBlueprint,
      referenceProfile,
      recipe: null,
    });
    const failedReport: TransitionExecutionReport = {
      status: 'failed',
      planningMode: 'deterministic_cv',
      attemptsCount: 0,
      maxAttempts: 3,
      revertedToOriginal: false,
      finalEvaluation: {
        passed: false,
        overallScore: 0,
        defects: [],
        checks: [],
        frameMetrics: [],
      },
      attempts: [],
      failureReasons: unsupportedFailures,
      renderedAt: new Date().toISOString(),
    };
    const validation: BlueprintValidationResult = {
      valid: false,
      blueprint: null,
      errors: unsupportedFailures.map((f) => ({
        code: f.code,
        field: 'effects',
        message: f.message,
        severity: 'error',
      })),
      warnings: [],
      clampedParameters: [],
      unsupportedEffects: unsupportedFailures.map((f) => ({
        effectId: f.code === 'CHARACTER_SEGMENTATION_UNAVAILABLE' ? 'character_segmentation_ai' : (requestedEffects?.[0] || 'unsupported'),
        reason: f.message,
        alternative: f.suggestion,
      })),
    };
    const failedSpec = structuredBlueprintToSpec(basePlan.blueprint, {
      enabled: false,
      aiReasoning: unsupportedFailures.map((f) => f.message).join(' '),
      analysis: basePlan.analysis,
      originalBlueprintV2: basePlan.blueprint,
      executionReport: failedReport,
    });
    return {
      transition: failedSpec,
      analysis: basePlan.analysis,
      blueprint: basePlan.blueprint,
      originalBlueprint: basePlan.blueprint,
      executionReport: failedReport,
      validation,
      planningNote: unsupportedFailures[0].message,
    };
  }

  // Step 3: Build deterministic Director plan (always grounded in real measured clip vectors!)
  const deterministicPlan = buildDeterministicDirectorPlan({
    outgoingClip,
    incomingClip,
    outMotion,
    inMotion,
    outDur,
    inDur,
    audioCtx,
    fps,
    preferredBlueprint,
    userGuidance,
    referenceProfile,
    recipe,
  });

  let candidateBlueprint = deterministicPlan.blueprint;
  let analysis = deterministicPlan.analysis;
  let planningMode: TransitionExecutionReport['planningMode'] = deterministicPlan.planningMode;
  let planningNote: string | undefined;

  // Step 4: Optionally augment with Gemini AI Transition Director (constrained to Central Registry!)
  const ai = !deterministicOnly && !recipe ? getOptionalGeminiClient() : null;
  if (ai && outgoingMedia?.filePath && incomingMedia?.filePath && !outgoingClip.blackCard && !incomingClip.blackCard) {
    try {
      const tA1 = Math.max(outgoingClip.sourceStart, outgoingClip.sourceEnd - Math.min(0.45, outSpan * 0.45));
      const tA2 = Math.max(outgoingClip.sourceStart, outgoingClip.sourceEnd - 0.06);
      const tB1 = incomingClip.sourceStart + 0.04;
      const tB2 = Math.min(incomingClip.sourceEnd, incomingClip.sourceStart + Math.min(0.42, inSpan * 0.45));
      const [a1, a2, b1, b2] = await Promise.all([
        extractFrameBase64(outgoingMedia.filePath, tA1),
        extractFrameBase64(outgoingMedia.filePath, tA2),
        extractFrameBase64(incomingMedia.filePath, tB1),
        extractFrameBase64(incomingMedia.filePath, tB2),
      ]);

      const angleDiff = angularDifferenceDeg(outMotion.directionDeg, inMotion.directionDeg);
      const registrySummary = serializeRegistryForDirector();

      const promptText = `You are the AI Transition Director for KinetiCut. You ONLY plan structured transition blueprints using effects that exist in the Central Effect Registry. A separate Transition Rendering Engine will strictly validate, render, and evaluate your plan.

CENTRAL EFFECT REGISTRY (use ONLY these supported effects and parameter limits):
${registrySummary}

MEASURED CLIP BOUNDARY PIXEL TELEMETRY:
- Outgoing clip "${outgoingClip.label}" (${outDur.toFixed(2)}s): measured direction=${outMotion.directionDeg}°, motionIntensity=${outMotion.magnitude}, zoomDelta=${outMotion.zoomDelta}, focal=(${outMotion.focalPoint.x}, ${outMotion.focalPoint.y}), luma=${outMotion.meanLuma}
- Incoming clip "${incomingClip.label}" (${inDur.toFixed(2)}s): measured direction=${inMotion.directionDeg}°, motionIntensity=${inMotion.magnitude}, zoomDelta=${inMotion.zoomDelta}, focal=(${inMotion.focalPoint.x}, ${inMotion.focalPoint.y}), luma=${inMotion.meanLuma}
- Angular difference between clip vectors: ${angleDiff}° ${angleDiff >= 125 ? '(OPPOSITE DIRECTIONS — use opposing rotational momentum or zoom-through neutralizer!)' : ''}
- Audio beat context: ${audioCtx.bpm} BPM, event=${audioCtx.eventType}, energy=${audioCtx.energy}
${referenceProfile ? `- REFERENCE TRANSITION PROFILE ("${referenceProfile.mediaName}"): observable duration=${referenceProfile.observable.transitionDurationSec}s, zoom=${referenceProfile.observable.zoomProgression} (mag=${referenceProfile.observable.zoomMagnitude}), direction=${referenceProfile.observable.dominantDirectionDeg}°, rotationEst=${referenceProfile.estimated.rotationEstimateDeg}°, crossfadeScore=${referenceProfile.observable.opacityCrossfadeScore}, flashPeakNorm=${referenceProfile.observable.flashPeakNorm}. Match these observable properties closely!` : ''}
${preferredBlueprint !== 'auto' ? `- Editor requested blueprint family: ${preferredBlueprint}` : ''}
${userGuidance ? `- Editor guidance: "${userGuidance}"` : ''}

RULES:
- Never use camera shake intensity > 0.68 or frequency > 40 Hz.
- Never use black_flash unless explicitly requested (avoid black frames).
- Keep duration strictly between 0.18s and ${Math.min(0.75, outDur * 0.45, inDur * 0.45).toFixed(2)}s.
Return ONLY JSON matching the schema.`;

      const inputParts: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mime_type: string }> = [
        { type: 'text', text: promptText },
      ];
      for (const frame of [a1, a2, b1, b2]) {
        if (frame) inputParts.push({ type: 'image', data: frame, mime_type: 'image/jpeg' });
      }

      const interaction = await ai.interactions.create({
        model: MODEL_ID,
        input: inputParts,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: DIRECTOR_SCHEMA,
        },
        store: false,
      });

      const rawText = (interaction.output_text || '').trim();
      if (rawText) {
        const parsed = JSON.parse(rawText) as {
          recommendedBlueprint: TransitionBlueprintId;
          relationshipType: ClipPairAnalysis['relationshipType'];
          relationshipSummary: string;
          whyThisTransition: string;
          outgoingFocalX: number;
          outgoingFocalY: number;
          outgoingFocalLabel: string;
          incomingFocalX: number;
          incomingFocalY: number;
          incomingFocalLabel: string;
          spec: Record<string, unknown>;
        };

        const bpType: TransitionBlueprintId =
          preferredBlueprint !== 'auto' && VALID_BLUEPRINTS.has(preferredBlueprint)
            ? preferredBlueprint
            : VALID_BLUEPRINTS.has(parsed.recommendedBlueprint)
              ? parsed.recommendedBlueprint
              : candidateBlueprint.transitionType;

        const focalA = {
          x: clamp(Number(parsed.outgoingFocalX) || outMotion.focalPoint.x, 0.14, 0.86),
          y: clamp(Number(parsed.outgoingFocalY) || outMotion.focalPoint.y, 0.14, 0.86),
          label: parsed.outgoingFocalLabel || outgoingClip.label,
        };
        const focalB = {
          x: clamp(Number(parsed.incomingFocalX) || inMotion.focalPoint.x, 0.14, 0.86),
          y: clamp(Number(parsed.incomingFocalY) || inMotion.focalPoint.y, 0.14, 0.86),
          label: parsed.incomingFocalLabel || incomingClip.label,
        };

        analysis = {
          ...analysis,
          outgoing: { ...analysis.outgoing, mainFocalPoint: focalA },
          incoming: { ...analysis.incoming, mainFocalPoint: focalB },
          relationshipType: parsed.relationshipType || analysis.relationshipType,
          relationshipSummary: parsed.relationshipSummary || analysis.relationshipSummary,
          recommendedBlueprint: bpType,
          whyThisTransition: parsed.whyThisTransition || analysis.whyThisTransition,
        };

        const s = parsed.spec || {};
        const aiSpec = buildBlueprintTransition(bpType, {
          name: typeof s.name === 'string' && s.name.trim() ? s.name.trim() : undefined,
          duration: clamp(Number(s.duration) || candidateBlueprint.durationSec, 0.16, Math.min(0.78, outDur * 0.45, inDur * 0.45)),
          intensity: clamp(Number(s.intensity) || 0.78, 0.2, 1.0),
          directionDeg: Number.isFinite(Number(s.directionDeg))
            ? ((Number(s.directionDeg) % 360) + 360) % 360
            : candidateBlueprint.directionDeg,
          focalPointA: focalA,
          focalPointB: focalB,
          beatSyncMode: VALID_BEAT_SYNC.has(s.beatSyncMode as BeatSyncMode) ? (s.beatSyncMode as BeatSyncMode) : 'on_beat',
          easing: VALID_EASINGS.has(s.easing as EasingType) ? (s.easing as EasingType) : 'velocity_curve',
          aiReasoning: parsed.whyThisTransition,
          analysis,
        });

        if (typeof s.zoomEnabled === 'boolean') aiSpec.zoom.enabled = s.zoomEnabled;
        if (VALID_ZOOM.has(s.zoomVariant as ZoomTransitionVariant)) aiSpec.zoom.variant = s.zoomVariant as ZoomTransitionVariant;
        if (typeof s.zoomAmount === 'number') aiSpec.zoom.amount = clamp(s.zoomAmount, 0.1, 1.5);
        if (typeof s.motionBlur === 'number') aiSpec.zoom.motionBlur = clamp(s.motionBlur, 0, 0.78);
        if (typeof s.rotationEnabled === 'boolean') aiSpec.rotation.enabled = s.rotationEnabled;
        if (VALID_ROT.has(s.rotationVariant as RotationTransitionVariant)) aiSpec.rotation.variant = s.rotationVariant as RotationTransitionVariant;
        if (typeof s.rotationAngleDeg === 'number') aiSpec.rotation.angleDeg = clamp(s.rotationAngleDeg, -60, 60);
        if (typeof s.rotationOpposing === 'boolean') aiSpec.rotation.opposingIncoming = s.rotationOpposing;
        if (typeof s.overlayEnabled === 'boolean') aiSpec.overlay.enabled = s.overlayEnabled;
        if (VALID_OV_VAR.has(s.overlayVariant as OverlayTransitionVariant)) aiSpec.overlay.variant = s.overlayVariant as OverlayTransitionVariant;
        if (VALID_BLEND.has(s.overlayBlendMode as OverlayBlendMode)) aiSpec.overlay.blendMode = s.overlayBlendMode as OverlayBlendMode;
        if (typeof s.overlayPeakOpacity === 'number') aiSpec.overlay.peakOpacity = clamp(s.overlayPeakOpacity, 0.15, 0.78);
        if (typeof s.maskEnabled === 'boolean') aiSpec.mask.enabled = s.maskEnabled;
        if (VALID_MASK.has(s.maskKind as TransitionMaskKind)) aiSpec.mask.kind = s.maskKind as TransitionMaskKind;
        if (typeof s.maskFeather === 'number') aiSpec.mask.feather = clamp(s.maskFeather, 0.06, 0.75);
        if (typeof s.edgeEnabled === 'boolean') aiSpec.edge.enabled = s.edgeEnabled;
        if (typeof s.edgeIntensity === 'number') aiSpec.edge.intensity = clamp(s.edgeIntensity, 0.15, 0.85);
        if (typeof s.edgeColor === 'string' && /^#[0-9a-fA-F]{3,6}$/.test(s.edgeColor.trim())) aiSpec.edge.color = s.edgeColor.trim();
        if (typeof s.warpEnabled === 'boolean') aiSpec.warp.enabled = s.warpEnabled;
        if (VALID_WARP.has(s.warpVariant as WarpTransitionVariant)) aiSpec.warp.variant = s.warpVariant as WarpTransitionVariant;
        if (typeof s.warpStrength === 'number') aiSpec.warp.strength = clamp(s.warpStrength, 0.05, 0.78);
        if (typeof s.rgbSplit === 'number') aiSpec.warp.rgbSplit = clamp(s.rgbSplit, 0, 0.78);
        if (typeof s.flashEnabled === 'boolean') aiSpec.flash.enabled = s.flashEnabled;
        if (VALID_FLASH.has(s.flashVariant as FlashTransitionVariant)) aiSpec.flash.variant = s.flashVariant as FlashTransitionVariant;
        if (typeof s.flashIntensity === 'number') aiSpec.flash.intensity = clamp(s.flashIntensity, 0.1, 0.65);
        if (typeof s.shakeEnabled === 'boolean') aiSpec.shake.enabled = s.shakeEnabled;
        if (VALID_SHAKE.has(s.shakeMode as CameraShakeMode)) aiSpec.shake.mode = s.shakeMode as CameraShakeMode;
        if (typeof s.shakeIntensity === 'number') aiSpec.shake.intensity = clamp(s.shakeIntensity, 0.1, 0.7);
        if (typeof s.shakeFrequency === 'number') aiSpec.shake.frequency = clamp(s.shakeFrequency, 8, 40);
        if (VALID_SFX.has(s.sfxKind as TransitionSfxKind)) aiSpec.sfx.kind = s.sfxKind as TransitionSfxKind;

        const { spec: qcAiSpec } = runTransitionQualityControl(aiSpec, outDur, inDur, analysis);
        candidateBlueprint = specToStructuredBlueprint(qcAiSpec, fps);
        candidateBlueprint.audioSync.targetBeatSec = audioCtx.nearestBeatSec;
        planningMode = 'ai_multimodal';
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Gemini unavailable';
      planningNote = `Gemini planner unavailable (${msg.slice(0, 120)}); planned deterministically from measured clip pixel vectors instead.`;
    }
  } else if (!deterministicOnly && !recipe) {
    planningNote = 'GEMINI_API_KEY not configured; planned deterministically from measured clip pixel vectors.';
  }

  if (recipe) {
    incrementRecipeUsage(recipe.id);
  }

  // Step 5: Strict Validation before execution
  const validation = validateAndNormalizeBlueprint(candidateBlueprint, {
    prevClipDur: outDur,
    nextClipDur: inDur,
  });

  // Step 6: Execute in Transition Rendering & Verification Engine (low-res preview + real pixel eval + up to 3 targeted auto-corrections!)
  const executed = await executeAndVerifyTransition({
    initialBlueprint: candidateBlueprint,
    outgoingClip,
    incomingClip,
    outgoingFilePath: outgoingMedia?.filePath || null,
    incomingFilePath: incomingMedia?.filePath || null,
    referenceProfile,
    planningMode,
    existingSpec: {
      aiReasoning: analysis.whyThisTransition,
      analysis,
      sourceReferenceId: referenceProfile?.id,
      sourceRecipeId: recipe?.id,
    },
    maxAttempts: 3,
  });

  // Refresh legacy 10-point QC scorecard on the verified spec so existing UI badges stay in sync
  const { spec: finalWithQc } = runTransitionQualityControl(executed.spec, outDur, inDur, analysis);
  finalWithQc.blueprintV2 = executed.blueprint;
  finalWithQc.originalBlueprintV2 = executed.originalBlueprint;
  finalWithQc.executionReport = executed.report;
  finalWithQc.analysis = analysis;
  finalWithQc.sourceReferenceId = referenceProfile?.id;
  finalWithQc.sourceRecipeId = recipe?.id;

  return {
    transition: finalWithQc,
    analysis,
    blueprint: executed.blueprint,
    originalBlueprint: executed.originalBlueprint,
    executionReport: executed.report,
    validation,
    planningNote,
  };
}

/**
 * Re-validates, renders a low-res preview, evaluates real frames, and optionally auto-corrects
 * an existing (e.g., user-edited) AITransitionSpec or StructuredTransitionBlueprint.
 */
export async function verifyAndExecuteExistingTransition(params: {
  outgoingClip: ClipItem;
  incomingClip: ClipItem;
  outgoingMedia: MediaRecordLike | null;
  incomingMedia: MediaRecordLike | null;
  spec?: AITransitionSpec;
  blueprint?: StructuredTransitionBlueprint;
  referenceProfileId?: string | null;
  fps?: 30 | 60;
  maxAttempts?: number;
}): Promise<{
  transition: AITransitionSpec;
  blueprint: StructuredTransitionBlueprint;
  originalBlueprint: StructuredTransitionBlueprint;
  executionReport: TransitionExecutionReport;
  validation: BlueprintValidationResult;
}> {
  const {
    outgoingClip,
    incomingClip,
    outgoingMedia,
    incomingMedia,
    spec,
    blueprint,
    referenceProfileId,
    fps = 30,
    maxAttempts = 3,
  } = params;

  const outDur = Math.max(0.2, (outgoingClip.sourceEnd - outgoingClip.sourceStart) / Math.max(0.3, outgoingClip.speed || 1));
  const inDur = Math.max(0.2, (incomingClip.sourceEnd - incomingClip.sourceStart) / Math.max(0.3, incomingClip.speed || 1));

  const targetBlueprint =
    blueprint ??
    (spec?.blueprintV2 ? spec.blueprintV2 : spec ? specToStructuredBlueprint(spec, fps) : null);

  if (!targetBlueprint) {
    throw new Error('Provide either a transition spec or a structured blueprint to verify.');
  }

  const referenceProfile = referenceProfileId ? getReferenceProfileById(referenceProfileId) : null;
  const validation = validateAndNormalizeBlueprint(targetBlueprint, {
    prevClipDur: outDur,
    nextClipDur: inDur,
  });

  const executed = await executeAndVerifyTransition({
    initialBlueprint: targetBlueprint,
    outgoingClip,
    incomingClip,
    outgoingFilePath: outgoingMedia?.filePath || null,
    incomingFilePath: incomingMedia?.filePath || null,
    referenceProfile,
    planningMode: 'deterministic_cv',
    existingSpec: spec,
    maxAttempts,
  });

  return {
    transition: executed.spec,
    blueprint: executed.blueprint,
    originalBlueprint: executed.originalBlueprint,
    executionReport: executed.report,
    validation,
  };
}

/**
 * Selectively auto-composes high-craft verified AI transitions across key musical & visual junctions
 * of the timeline (prioritizing quality over quantity — preserving crisp hard cuts elsewhere!).
 */
export async function autoComposeTimelineTransitions(params: {
  project: ProjectData;
  mediaById: Map<string, MediaRecordLike>;
  maxTransitions?: number;
  userGuidance?: string;
  referenceProfileId?: string | null;
}): Promise<{
  updatedClips: Array<{ clipIndex: number; transition: AITransitionSpec }>;
  totalEvaluated: number;
}> {
  const { project, mediaById, maxTransitions = 4, userGuidance, referenceProfileId } = params;
  const { items } = computeTimelineTimings(project.clips, 30);
  if (items.length < 2) {
    return { updatedClips: [], totalEvaluated: 0 };
  }

  const audioRec = project.audio.mediaId ? mediaById.get(project.audio.mediaId) || null : null;
  let analyzedAudio: AnalyzedAudio | null = null;
  if (audioRec?.filePath) {
    try {
      analyzedAudio = await analyzeAudioTrack(audioRec);
    } catch {
      analyzedAudio = null;
    }
  }

  const candidates: Array<{ idx: number; score: number; cutTimeSec: number }> = [];
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1];
    const cur = items[i];
    if (prev.clip.blackCard || cur.clip.blackCard) continue;
    if (prev.duration < 0.5 || cur.duration < 0.5) continue;

    let score = 0;
    if (prev.clip.phase !== cur.clip.phase) score += 2.5;
    if (cur.clip.phase === 'drop' || cur.clip.phase === 'hero' || cur.clip.phase === 'climax') score += 2.0;
    if (prev.clip.mediaId !== cur.clip.mediaId) score += 1.2;
    const beatCtx = buildAudioContextAtCut(analyzedAudio, cur.start, project.audio.startOffset || 0);
    if (beatCtx.eventType === 'drop' || beatCtx.eventType === 'bass_hit' || beatCtx.eventType === 'crescendo') {
      score += 2.2;
    }
    score += Math.min(1.5, (prev.duration + cur.duration) * 0.35);
    candidates.push({ idx: i, score, cutTimeSec: cur.start });
  }

  candidates.sort((a, b) => b.score - a.score);
  const chosen: typeof candidates = [];
  for (const c of candidates) {
    if (chosen.length >= Math.min(6, Math.max(1, maxTransitions))) break;
    if (chosen.some((x) => Math.abs(x.idx - c.idx) <= 1)) continue;
    chosen.push(c);
  }
  chosen.sort((a, b) => a.idx - b.idx);

  const updatedClips: Array<{ clipIndex: number; transition: AITransitionSpec }> = [];
  for (const ch of chosen) {
    const prevClip = project.clips[ch.idx - 1];
    const curClip = project.clips[ch.idx];
    const { transition } = await analyzeAndGenerateTransition({
      outgoingClip: prevClip,
      incomingClip: curClip,
      outgoingMedia: mediaById.get(prevClip.mediaId) || null,
      incomingMedia: mediaById.get(curClip.mediaId) || null,
      audioMedia: audioRec,
      audioStartOffset: project.audio.startOffset || 0,
      cutTimeSec: ch.cutTimeSec,
      userGuidance,
      preferredBlueprint: 'auto',
      referenceProfileId,
      cachedAudioAnalysis: analyzedAudio,
    });
    updatedClips.push({ clipIndex: ch.idx, transition });
  }

  return { updatedClips, totalEvaluated: candidates.length };
}
