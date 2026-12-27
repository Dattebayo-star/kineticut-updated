import type {
  AITransitionSpec,
  BeatSyncMode,
  BlueprintEffectInstance,
  BlueprintValidationIssue,
  BlueprintValidationResult,
  CameraShakeMode,
  ClipAnimationTrack,
  ClipTransformKeyframe,
  CompiledFrameState,
  CubicBezierPoints,
  EasingType,
  FlashTransitionVariant,
  OverlayBlendMode,
  OverlayTransitionVariant,
  RotationTransitionVariant,
  StructuredTransitionBlueprint,
  TransitionBlueprintId,
  TransitionMaskKind,
  TransitionSfxKind,
  WarpTransitionVariant,
  ZoomTransitionVariant,
} from '../types';
import {
  buildBlueprintTransition,
  clamp,
  evaluateCameraShake,
  evaluateEasing,
  lerp,
} from './transitionKeyframes';
import {
  findUnsupportedCapability,
  getRegisteredEffect,
} from './transitionRegistry';

const VALID_BLUEPRINT_TYPES = new Set<TransitionBlueprintId>([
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

const VALID_BEAT_SYNC = new Set<BeatSyncMode>(['pre_beat', 'on_beat', 'through_beat']);

/**
 * Deterministic 32-bit FNV-1a hex hash over canonical JSON so identical
 * (blueprint params + fps + duration) ALWAYS produce the exact same hash.
 */
export function computeDeterministicBlueprintHash(
  bp: Omit<StructuredTransitionBlueprint, 'id' | 'blueprintHash'>
): string {
  const canonical = JSON.stringify(bp, (_k, v) => {
    if (typeof v === 'number' && Number.isFinite(v)) {
      return Number(v.toFixed(4));
    }
    return v;
  });
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < canonical.length; i++) {
    const c = canonical.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 255);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `bp_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Converts an existing AITransitionSpec into a strict StructuredTransitionBlueprint (schemaVersion 2)
 * with independent outgoingAnimation & incomingAnimation frame-accurate keyframe tracks and
 * explicit effect registry instances. Pure and deterministic (zero randomness/timestamps).
 */
export function specToStructuredBlueprint(
  spec: AITransitionSpec,
  fps = 30
): StructuredTransitionBlueprint {
  const safeFps = fps === 60 ? 60 : 30;
  const durationSec = Number(clamp(spec.duration || 0.36, 0.14, 0.85).toFixed(3));
  const totalFrames = Math.max(4, Math.round(durationSec * safeFps));
  const intensity = Number(clamp(spec.intensity ?? 0.78, 0.1, 1.0).toFixed(3));
  const directionDeg = Number((((spec.directionDeg || 0) % 360) + 360) % 360);
  const dirRad = (directionDeg * Math.PI) / 180;
  const dirX = Math.cos(dirRad);
  const dirY = Math.sin(dirRad);

  const zAmt = spec.zoom.enabled ? clamp(spec.zoom.amount, 0.05, 1.8) * intensity : 0;
  const isZoomOut = spec.zoom.variant === 'zoom_out';
  const sxR = clamp(spec.zoom.scaleXRatio || 1, 0.7, 1.4);
  const syR = clamp(spec.zoom.scaleYRatio || 1, 0.7, 1.4);
  const rotSign = spec.rotation.variant === 'counterclockwise' ? -1 : 1;
  const rotPeak = spec.rotation.enabled
    ? clamp(spec.rotation.angleDeg, -68, 68) * intensity * rotSign
    : 0;
  const pushAmp =
    spec.zoom.enabled && (spec.zoom.variant === 'directional_zoom' || spec.zoom.variant === 'accelerated_zoom')
      ? zAmt * 0.16
      : spec.rotation.enabled
        ? (spec.rotation.directionalDrift || 0) * intensity * 0.14
        : 0;

  const midFrame = Math.max(1, Math.round(totalFrames * 0.5));
  const settleFrame = Math.max(midFrame + 1, Math.round(totalFrames * 0.78));
  const endFrame = totalFrames - 1;

  const outScaleMidX = spec.zoom.enabled
    ? Number((isZoomOut ? Math.max(0.65, 1 - zAmt * 0.3) : 1 + zAmt * 0.78 * sxR).toFixed(4))
    : 1;
  const outScaleMidY = spec.zoom.enabled
    ? Number((isZoomOut ? Math.max(0.65, 1 - zAmt * 0.3) : 1 + zAmt * 0.78 * syR).toFixed(4))
    : 1;
  const inScaleStartX = spec.zoom.enabled
    ? Number((isZoomOut ? 1 + zAmt * 0.65 * sxR : spec.zoom.continuousAcrossCut ? 1 + zAmt * 0.48 * sxR : 1 + zAmt * 0.35 * sxR).toFixed(4))
    : 1;
  const inScaleStartY = spec.zoom.enabled
    ? Number((isZoomOut ? 1 + zAmt * 0.65 * syR : spec.zoom.continuousAcrossCut ? 1 + zAmt * 0.48 * syR : 1 + zAmt * 0.35 * syR).toFixed(4))
    : 1;

  const inRotStart = spec.rotation.enabled
    ? Number((spec.rotation.opposingIncoming ? -rotPeak * 0.65 : -rotPeak * 0.8).toFixed(2))
    : 0;

  const outgoingAnimation: ClipAnimationTrack = {
    focalPoint: {
      x: Number(clamp(spec.focalPointA.x, 0.1, 0.9).toFixed(3)),
      y: Number(clamp(spec.focalPointA.y, 0.1, 0.9).toFixed(3)),
      label: spec.focalPointA.label || 'Outgoing Focus',
    },
    easing: spec.zoom.outgoingCurve || 'ease_in',
    bezier: spec.bezier,
    keyframes: [
      {
        frame: 0,
        timeNorm: 0,
        posX: 0,
        posY: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        motionBlur: 0,
        easing: spec.zoom.outgoingCurve || 'ease_in',
        bezier: spec.bezier,
      },
      {
        frame: midFrame,
        timeNorm: Number((midFrame / endFrame).toFixed(4)),
        posX: Number((-dirX * pushAmp).toFixed(4)),
        posY: Number((-dirY * pushAmp).toFixed(4)),
        scaleX: outScaleMidX,
        scaleY: outScaleMidY,
        rotationDeg: Number(rotPeak.toFixed(2)),
        opacity: spec.overlay.enabled ? 0.55 : 0.48,
        motionBlur: Number(clamp(spec.zoom.enabled ? spec.zoom.motionBlur * intensity : 0, 0, 0.85).toFixed(3)),
        easing: spec.easing || 'velocity_curve',
        bezier: spec.bezier,
      },
      {
        frame: endFrame,
        timeNorm: 1,
        posX: Number((-dirX * pushAmp * 1.15).toFixed(4)),
        posY: Number((-dirY * pushAmp * 1.15).toFixed(4)),
        scaleX: outScaleMidX,
        scaleY: outScaleMidY,
        rotationDeg: Number((rotPeak * 1.05).toFixed(2)),
        opacity: 0,
        motionBlur: 0,
        easing: 'ease_out',
      },
    ],
  };

  const incomingAnimation: ClipAnimationTrack = {
    focalPoint: {
      x: Number(clamp(spec.focalPointB.x, 0.1, 0.9).toFixed(3)),
      y: Number(clamp(spec.focalPointB.y, 0.1, 0.9).toFixed(3)),
      label: spec.focalPointB.label || 'Incoming Focus',
    },
    easing: spec.zoom.incomingCurve || 'ease_out',
    bezier: spec.bezier,
    keyframes: [
      {
        frame: 0,
        timeNorm: 0,
        posX: Number((dirX * pushAmp).toFixed(4)),
        posY: Number((dirY * pushAmp).toFixed(4)),
        scaleX: inScaleStartX,
        scaleY: inScaleStartY,
        rotationDeg: inRotStart,
        opacity: 0,
        motionBlur: 0,
        easing: spec.easing || 'velocity_curve',
        bezier: spec.bezier,
      },
      {
        frame: midFrame,
        timeNorm: Number((midFrame / endFrame).toFixed(4)),
        posX: Number((dirX * pushAmp * 0.55).toFixed(4)),
        posY: Number((dirY * pushAmp * 0.55).toFixed(4)),
        scaleX: Number(lerp(inScaleStartX, 1, 0.42).toFixed(4)),
        scaleY: Number(lerp(inScaleStartY, 1, 0.42).toFixed(4)),
        rotationDeg: Number((inRotStart * 0.5).toFixed(2)),
        opacity: 0.56,
        motionBlur: Number(clamp(spec.zoom.enabled ? spec.zoom.motionBlur * intensity * 0.85 : 0, 0, 0.85).toFixed(3)),
        easing: spec.zoom.incomingCurve || 'ease_out',
        bezier: spec.bezier,
      },
      {
        frame: settleFrame,
        timeNorm: Number((settleFrame / endFrame).toFixed(4)),
        posX: Number((dirX * pushAmp * 0.12).toFixed(4)),
        posY: Number((dirY * pushAmp * 0.12).toFixed(4)),
        scaleX: Number(lerp(inScaleStartX, 1, 0.86).toFixed(4)),
        scaleY: Number(lerp(inScaleStartY, 1, 0.86).toFixed(4)),
        rotationDeg: Number((inRotStart * 0.12).toFixed(2)),
        opacity: 0.92,
        motionBlur: Number(clamp(spec.zoom.enabled ? spec.zoom.motionBlur * 0.2 : 0, 0, 0.85).toFixed(3)),
        easing: 'ease_out',
      },
      {
        frame: endFrame,
        timeNorm: 1,
        posX: 0,
        posY: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        motionBlur: 0,
        easing: 'ease_out',
      },
    ],
  };

  const effects: BlueprintEffectInstance[] = [];
  if (spec.zoom.enabled) {
    effects.push({
      effectId: 'zoom_directional',
      enabled: true,
      params: {
        variant: spec.zoom.variant,
        amount: Number(spec.zoom.amount.toFixed(3)),
        scaleXRatio: Number(spec.zoom.scaleXRatio.toFixed(3)),
        scaleYRatio: Number(spec.zoom.scaleYRatio.toFixed(3)),
        continuousAcrossCut: Boolean(spec.zoom.continuousAcrossCut),
        motionBlur: Number(spec.zoom.motionBlur.toFixed(3)),
      },
    });
  }
  if (spec.rotation.enabled) {
    effects.push({
      effectId: 'rotation_controlled',
      enabled: true,
      params: {
        variant: spec.rotation.variant,
        angleDeg: Number(spec.rotation.angleDeg.toFixed(2)),
        opposingIncoming: Boolean(spec.rotation.opposingIncoming),
        directionalDrift: Number(spec.rotation.directionalDrift.toFixed(3)),
      },
    });
  }
  if (spec.overlay.enabled) {
    effects.push({
      effectId: 'double_overlay',
      enabled: true,
      params: {
        variant: spec.overlay.variant,
        blendMode: spec.overlay.blendMode,
        peakOpacity: Number(spec.overlay.peakOpacity.toFixed(3)),
        offsetX: Number(spec.overlay.offsetX.toFixed(3)),
        offsetY: Number(spec.overlay.offsetY.toFixed(3)),
        scaleDelta: Number(spec.overlay.scaleDelta.toFixed(3)),
        rotationDeltaDeg: Number(spec.overlay.rotationDeltaDeg.toFixed(2)),
        ghostDecay: Number(spec.overlay.ghostDecay.toFixed(3)),
        colorTint: spec.overlay.colorTint || 'none',
      },
    });
  }
  if (spec.mask.enabled && spec.mask.kind !== 'none') {
    effects.push({
      effectId: 'mask_transition',
      enabled: true,
      params: {
        kind: spec.mask.kind,
        scaleStart: Number(spec.mask.scaleStart.toFixed(3)),
        scaleEnd: Number(spec.mask.scaleEnd.toFixed(3)),
        feather: Number(spec.mask.feather.toFixed(3)),
        expansion: Number(spec.mask.expansion.toFixed(3)),
        rotationDeg: Number(spec.mask.rotationDeg.toFixed(2)),
        invert: Boolean(spec.mask.invert),
        opacity: Number(spec.mask.opacity.toFixed(3)),
      },
    });
  }
  if (spec.edge.enabled) {
    effects.push({
      effectId: 'edge_outline',
      enabled: true,
      params: {
        threshold: Number(spec.edge.threshold.toFixed(3)),
        thickness: Number(spec.edge.thickness.toFixed(2)),
        intensity: Number(spec.edge.intensity.toFixed(3)),
        glowRadius: Number(spec.edge.glowRadius.toFixed(3)),
        color: spec.edge.color || '#22D3EE',
        persistAcrossCut: Boolean(spec.edge.persistAcrossCut),
      },
    });
  }
  if (spec.warp.enabled && spec.warp.strength > 0.02) {
    effects.push({
      effectId: 'warp_displacement',
      enabled: true,
      params: {
        variant: spec.warp.variant,
        strength: Number(spec.warp.strength.toFixed(3)),
        frequency: Number(spec.warp.frequency.toFixed(2)),
        angleDeg: Number(spec.warp.angleDeg.toFixed(1)),
      },
    });
  }
  if (spec.warp.enabled && spec.warp.rgbSplit > 0.02) {
    effects.push({
      effectId: 'rgb_chromatic',
      enabled: true,
      params: {
        rgbSplit: Number(spec.warp.rgbSplit.toFixed(3)),
        angleDeg: Number(spec.warp.angleDeg.toFixed(1)),
      },
    });
  }
  if (spec.flash.enabled) {
    effects.push({
      effectId: 'flash_impact',
      enabled: true,
      params: {
        variant: spec.flash.variant,
        intensity: Number(spec.flash.intensity.toFixed(3)),
        durationRatio: Number(spec.flash.durationRatio.toFixed(3)),
        peakAt: Number(spec.flash.peakAt.toFixed(3)),
        color: spec.flash.color || '#FFFFFF',
      },
    });
  }
  if (spec.shake.enabled) {
    effects.push({
      effectId: 'camera_shake',
      enabled: true,
      params: {
        mode: spec.shake.mode,
        intensity: Number(spec.shake.intensity.toFixed(3)),
        frequency: Number(spec.shake.frequency.toFixed(1)),
        duration: Number(spec.shake.duration.toFixed(3)),
        decay: Number(spec.shake.decay.toFixed(2)),
        directionDeg: Number(spec.shake.directionDeg.toFixed(1)),
        randomness: Number(spec.shake.randomness.toFixed(3)),
        smoothness: Number(spec.shake.smoothness.toFixed(3)),
      },
    });
  }
  if (spec.sfx && spec.sfx.kind !== 'none') {
    effects.push({
      effectId: 'sfx_layer',
      enabled: true,
      params: {
        kind: spec.sfx.kind,
        volume: Number(spec.sfx.volume.toFixed(3)),
        timingOffsetSec: Number(spec.sfx.timingOffsetSec.toFixed(3)),
        pitch: Number(spec.sfx.pitch.toFixed(3)),
      },
    });
  }

  const core: Omit<StructuredTransitionBlueprint, 'id' | 'blueprintHash'> = {
    schemaVersion: 2,
    name: spec.name,
    transitionType: spec.blueprint,
    durationSec,
    fps: safeFps,
    totalFrames,
    intensity,
    directionDeg,
    outgoingAnimation,
    incomingAnimation,
    mask: { ...spec.mask },
    easing: spec.easing,
    bezier: spec.bezier ? { ...spec.bezier } : undefined,
    motionBlur: {
      enabled: spec.zoom.enabled && spec.zoom.motionBlur > 0.03,
      strength: Number(clamp(spec.zoom.motionBlur, 0, 0.85).toFixed(3)),
      radial:
        spec.zoom.variant === 'zoom_in' ||
        spec.zoom.variant === 'zoom_out' ||
        spec.zoom.variant === 'focal_zoom' ||
        spec.zoom.variant === 'zoom_through' ||
        spec.zoom.variant === 'rotational_zoom',
      angleDeg: directionDeg,
    },
    cameraMovement: {
      driftX: Number((dirX * pushAmp).toFixed(4)),
      driftY: Number((dirY * pushAmp).toFixed(4)),
      continuousZoomAcrossCut: Boolean(spec.zoom.continuousAcrossCut),
      shake: { ...spec.shake },
    },
    effects,
    audioSync: {
      beatSyncMode: spec.beatSyncMode,
      targetBeatSec: spec.analysis?.audioContext?.nearestBeatSec,
      sfx: { ...spec.sfx },
    },
    sourceReferenceId: spec.sourceReferenceId,
    sourceRecipeId: spec.sourceRecipeId,
  };

  const blueprintHash = computeDeterministicBlueprintHash(core);
  return {
    id: spec.blueprintV2?.id || blueprintHash,
    blueprintHash,
    ...core,
  };
}

/**
 * Converts a validated StructuredTransitionBlueprint back into an executable AITransitionSpec
 * so the existing Canvas 2D renderer and FFmpeg export execute the exact blueprint parameters.
 */
export function structuredBlueprintToSpec(
  bp: StructuredTransitionBlueprint,
  existing?: Partial<AITransitionSpec>
): AITransitionSpec {
  const base = buildBlueprintTransition(bp.transitionType, {
    id: existing?.id || bp.id,
    name: bp.name,
    duration: bp.durationSec,
    intensity: bp.intensity,
    directionDeg: bp.directionDeg,
    focalPointA: bp.outgoingAnimation.focalPoint,
    focalPointB: bp.incomingAnimation.focalPoint,
    beatSyncMode: bp.audioSync.beatSyncMode,
    easing: bp.easing,
    bezier: bp.bezier,
    sourceReferenceId: bp.sourceReferenceId,
    sourceRecipeId: bp.sourceRecipeId,
  });

  // Reset all module enable flags cleanly, then hydrate strictly from validated bp.effects
  base.zoom.enabled = false;
  base.rotation.enabled = false;
  base.overlay.enabled = false;
  base.mask = { ...bp.mask, enabled: false };
  base.edge.enabled = false;
  base.warp.enabled = false;
  base.warp.strength = 0;
  base.warp.rgbSplit = 0;
  base.flash.enabled = false;
  base.shake = { ...bp.cameraMovement.shake, enabled: false };
  base.sfx = { ...bp.audioSync.sfx, kind: 'none' };

  base.zoom.outgoingCurve = bp.outgoingAnimation.easing;
  base.zoom.incomingCurve = bp.incomingAnimation.easing;
  base.zoom.continuousAcrossCut = bp.cameraMovement.continuousZoomAcrossCut;
  base.zoom.motionBlur = bp.motionBlur.enabled ? bp.motionBlur.strength : 0;

  for (const eff of bp.effects) {
    if (!eff.enabled) continue;
    const p = eff.params;
    if (eff.effectId === 'zoom_directional') {
      base.zoom.enabled = true;
      if (typeof p.variant === 'string') base.zoom.variant = p.variant as ZoomTransitionVariant;
      if (typeof p.amount === 'number') base.zoom.amount = p.amount;
      if (typeof p.scaleXRatio === 'number') base.zoom.scaleXRatio = p.scaleXRatio;
      if (typeof p.scaleYRatio === 'number') base.zoom.scaleYRatio = p.scaleYRatio;
      if (typeof p.continuousAcrossCut === 'boolean') base.zoom.continuousAcrossCut = p.continuousAcrossCut;
      if (typeof p.motionBlur === 'number') base.zoom.motionBlur = p.motionBlur;
    } else if (eff.effectId === 'rotation_controlled') {
      base.rotation.enabled = true;
      if (typeof p.variant === 'string') base.rotation.variant = p.variant as RotationTransitionVariant;
      if (typeof p.angleDeg === 'number') base.rotation.angleDeg = p.angleDeg;
      if (typeof p.opposingIncoming === 'boolean') base.rotation.opposingIncoming = p.opposingIncoming;
      if (typeof p.directionalDrift === 'number') base.rotation.directionalDrift = p.directionalDrift;
    } else if (eff.effectId === 'double_overlay') {
      base.overlay.enabled = true;
      if (typeof p.variant === 'string') base.overlay.variant = p.variant as OverlayTransitionVariant;
      if (typeof p.blendMode === 'string') base.overlay.blendMode = p.blendMode as OverlayBlendMode;
      if (typeof p.peakOpacity === 'number') base.overlay.peakOpacity = p.peakOpacity;
      if (typeof p.offsetX === 'number') base.overlay.offsetX = p.offsetX;
      if (typeof p.offsetY === 'number') base.overlay.offsetY = p.offsetY;
      if (typeof p.scaleDelta === 'number') base.overlay.scaleDelta = p.scaleDelta;
      if (typeof p.rotationDeltaDeg === 'number') base.overlay.rotationDeltaDeg = p.rotationDeltaDeg;
      if (typeof p.ghostDecay === 'number') base.overlay.ghostDecay = p.ghostDecay;
      if (typeof p.colorTint === 'string') base.overlay.colorTint = p.colorTint;
    } else if (eff.effectId === 'mask_transition') {
      base.mask.enabled = true;
      if (typeof p.kind === 'string') base.mask.kind = p.kind as TransitionMaskKind;
      if (typeof p.scaleStart === 'number') base.mask.scaleStart = p.scaleStart;
      if (typeof p.scaleEnd === 'number') base.mask.scaleEnd = p.scaleEnd;
      if (typeof p.feather === 'number') base.mask.feather = p.feather;
      if (typeof p.expansion === 'number') base.mask.expansion = p.expansion;
      if (typeof p.rotationDeg === 'number') base.mask.rotationDeg = p.rotationDeg;
      if (typeof p.invert === 'boolean') base.mask.invert = p.invert;
      if (typeof p.opacity === 'number') base.mask.opacity = p.opacity;
    } else if (eff.effectId === 'edge_outline') {
      base.edge.enabled = true;
      if (typeof p.threshold === 'number') base.edge.threshold = p.threshold;
      if (typeof p.thickness === 'number') base.edge.thickness = p.thickness;
      if (typeof p.intensity === 'number') base.edge.intensity = p.intensity;
      if (typeof p.glowRadius === 'number') base.edge.glowRadius = p.glowRadius;
      if (typeof p.color === 'string') base.edge.color = p.color;
      if (typeof p.persistAcrossCut === 'boolean') base.edge.persistAcrossCut = p.persistAcrossCut;
    } else if (eff.effectId === 'warp_displacement') {
      base.warp.enabled = true;
      if (typeof p.variant === 'string') base.warp.variant = p.variant as WarpTransitionVariant;
      if (typeof p.strength === 'number') base.warp.strength = p.strength;
      if (typeof p.frequency === 'number') base.warp.frequency = p.frequency;
      if (typeof p.angleDeg === 'number') base.warp.angleDeg = p.angleDeg;
    } else if (eff.effectId === 'rgb_chromatic') {
      base.warp.enabled = true;
      if (typeof p.rgbSplit === 'number') base.warp.rgbSplit = p.rgbSplit;
      if (typeof p.angleDeg === 'number') base.warp.angleDeg = p.angleDeg;
    } else if (eff.effectId === 'flash_impact') {
      base.flash.enabled = true;
      if (typeof p.variant === 'string') base.flash.variant = p.variant as FlashTransitionVariant;
      if (typeof p.intensity === 'number') base.flash.intensity = p.intensity;
      if (typeof p.durationRatio === 'number') base.flash.durationRatio = p.durationRatio;
      if (typeof p.peakAt === 'number') base.flash.peakAt = p.peakAt;
      if (typeof p.color === 'string') base.flash.color = p.color;
    } else if (eff.effectId === 'camera_shake') {
      base.shake.enabled = true;
      if (typeof p.mode === 'string') base.shake.mode = p.mode as CameraShakeMode;
      if (typeof p.intensity === 'number') base.shake.intensity = p.intensity;
      if (typeof p.frequency === 'number') base.shake.frequency = p.frequency;
      if (typeof p.duration === 'number') base.shake.duration = p.duration;
      if (typeof p.decay === 'number') base.shake.decay = p.decay;
      if (typeof p.directionDeg === 'number') base.shake.directionDeg = p.directionDeg;
      if (typeof p.randomness === 'number') base.shake.randomness = p.randomness;
      if (typeof p.smoothness === 'number') base.shake.smoothness = p.smoothness;
    } else if (eff.effectId === 'sfx_layer') {
      if (typeof p.kind === 'string') base.sfx.kind = p.kind as TransitionSfxKind;
      if (typeof p.volume === 'number') base.sfx.volume = p.volume;
      if (typeof p.timingOffsetSec === 'number') base.sfx.timingOffsetSec = p.timingOffsetSec;
      if (typeof p.pitch === 'number') base.sfx.pitch = p.pitch;
    }
  }

  // Synchronize summary keyframes from incomingAnimation so the legacy KF UI mirrors blueprintV2 cleanly
  base.keyframes = bp.incomingAnimation.keyframes.map((k, idx) => ({
    id: `kf_${idx}`,
    time: k.timeNorm,
    easing: k.easing,
    bezier: k.bezier,
    posX: k.posX,
    posY: k.posY,
    scaleX: k.scaleX,
    scaleY: k.scaleY,
    rotation: k.rotationDeg,
    opacity: k.opacity,
    blur: k.motionBlur,
  }));

  base.blueprintV2 = bp;
  if (existing?.analysis) base.analysis = existing.analysis;
  if (existing?.qc) base.qc = existing.qc;
  if (existing?.aiReasoning) base.aiReasoning = existing.aiReasoning;
  if (existing?.originalBlueprintV2) base.originalBlueprintV2 = existing.originalBlueprintV2;
  if (existing?.executionReport) base.executionReport = existing.executionReport;

  return base;
}

/**
 * Strict Blueprint Validator & Normalizer (Requirement #2, #5, #9 & Acceptance Test #10).
 * - Rejects malformed blueprints (missing required fields/tracks)
 * - Rejects ANY unsupported effect explicitly (NEVER silently ignores!)
 * - Clamps numeric values to registry limits and logs every clamped parameter
 * - Enforces clip duration boundaries
 */
export function validateAndNormalizeBlueprint(
  raw: unknown,
  constraints?: { prevClipDur?: number; nextClipDur?: number }
): BlueprintValidationResult {
  const errors: BlueprintValidationIssue[] = [];
  const warnings: BlueprintValidationIssue[] = [];
  const unsupportedEffects: BlueprintValidationResult['unsupportedEffects'] = [];
  const clampedParameters: BlueprintValidationResult['clampedParameters'] = [];

  if (!raw || typeof raw !== 'object') {
    errors.push({
      code: 'MALFORMED_BLUEPRINT',
      field: 'root',
      message: 'Blueprint must be a structured JSON object.',
      severity: 'error',
    });
    return { valid: false, blueprint: null, errors, warnings, unsupportedEffects, clampedParameters };
  }

  const input = raw as Partial<StructuredTransitionBlueprint>;

  if (!input.transitionType || !VALID_BLUEPRINT_TYPES.has(input.transitionType)) {
    errors.push({
      code: 'MALFORMED_BLUEPRINT',
      field: 'transitionType',
      message: `Unsupported or missing transitionType "${String(input.transitionType)}".`,
      severity: 'error',
    });
  }

  if (typeof input.durationSec !== 'number' || !Number.isFinite(input.durationSec) || input.durationSec <= 0) {
    errors.push({
      code: 'INVALID_ANIMATION_PARAMS',
      field: 'durationSec',
      message: 'durationSec must be a positive finite number.',
      severity: 'error',
    });
  }

  if (typeof input.fps !== 'number' || !Number.isFinite(input.fps) || (input.fps !== 24 && input.fps !== 30 && input.fps !== 60)) {
    errors.push({
      code: 'INVALID_ANIMATION_PARAMS',
      field: 'fps',
      message: `Unsupported frame rate "${String(input.fps)}". Supported frame rates: 24, 30, 60.`,
      severity: 'error',
    });
  }

  if (!input.outgoingAnimation || !Array.isArray(input.outgoingAnimation.keyframes) || input.outgoingAnimation.keyframes.length < 2) {
    errors.push({
      code: 'MALFORMED_BLUEPRINT',
      field: 'outgoingAnimation',
      message: 'outgoingAnimation must include at least 2 keyframes.',
      severity: 'error',
    });
  }

  if (!input.incomingAnimation || !Array.isArray(input.incomingAnimation.keyframes) || input.incomingAnimation.keyframes.length < 2) {
    errors.push({
      code: 'MALFORMED_BLUEPRINT',
      field: 'incomingAnimation',
      message: 'incomingAnimation must include at least 2 keyframes.',
      severity: 'error',
    });
  }

  if (!Array.isArray(input.effects)) {
    errors.push({
      code: 'MALFORMED_BLUEPRINT',
      field: 'effects',
      message: 'effects must be an array of registered effect instances.',
      severity: 'error',
    });
  }

  if (!input.audioSync || !VALID_BEAT_SYNC.has(input.audioSync.beatSyncMode)) {
    errors.push({
      code: 'MALFORMED_BLUEPRINT',
      field: 'audioSync.beatSyncMode',
      message: 'audioSync.beatSyncMode must be one of pre_beat, on_beat, through_beat.',
      severity: 'error',
    });
  }

  // Strictly validate EVERY effect against TRANSITION_EFFECT_REGISTRY (never silently drop!)
  const normalizedEffects: BlueprintEffectInstance[] = [];
  if (Array.isArray(input.effects)) {
    for (let i = 0; i < input.effects.length; i++) {
      const eff = input.effects[i];
      if (!eff || typeof eff.effectId !== 'string' || !eff.effectId.trim()) {
        errors.push({
          code: 'MALFORMED_BLUEPRINT',
          field: `effects[${i}].effectId`,
          message: 'Effect entry is missing a valid string effectId.',
          severity: 'error',
        });
        continue;
      }

      const reg = getRegisteredEffect(eff.effectId);
      if (!reg) {
        const knownUnsupported = findUnsupportedCapability(eff.effectId);
        const reason = knownUnsupported
          ? knownUnsupported.reason
          : `Effect "${eff.effectId}" does not exist in the central effect registry.`;
        const alt = knownUnsupported?.suggestedAlternative;
        const code =
          knownUnsupported?.id === 'character_segmentation_ai'
            ? 'CHARACTER_SEGMENTATION_UNAVAILABLE'
            : 'UNSUPPORTED_EFFECT';
        unsupportedEffects.push({ effectId: eff.effectId, reason, alternative: alt });
        errors.push({
          code,
          field: `effects[${i}]`,
          message: alt ? `${reason} Alternative: ${alt}` : reason,
          severity: 'error',
        });
        continue;
      }

      // Validate and clamp every parameter against registry limits
      const normParams: Record<string, number | boolean | string> = {};
      const srcParams = eff.params && typeof eff.params === 'object' ? eff.params : {};
      for (const spec of reg.parameters) {
        const rawVal = srcParams[spec.key];
        if (rawVal === undefined) {
          normParams[spec.key] = spec.defaultValue;
          continue;
        }
        if (spec.type === 'number') {
          const num = Number(rawVal);
          if (!Number.isFinite(num)) {
            errors.push({
              code: 'INVALID_ANIMATION_PARAMS',
              field: `effects.${eff.effectId}.${spec.key}`,
              message: `Parameter "${spec.key}" on "${eff.effectId}" must be a finite number.`,
              severity: 'error',
            });
            continue;
          }
          const lo = spec.min ?? -Infinity;
          const hi = spec.max ?? Infinity;
          const clamped = clamp(num, lo, hi);
          if (Math.abs(clamped - num) > 1e-5) {
            clampedParameters.push({
              field: `effects.${eff.effectId}.${spec.key}`,
              original: num,
              clamped: Number(clamped.toFixed(4)),
            });
            warnings.push({
              code: 'INVALID_ANIMATION_PARAMS',
              field: `effects.${eff.effectId}.${spec.key}`,
              message: `Clamped ${eff.effectId}.${spec.key} from ${num} to [${lo}..${hi}] -> ${clamped}.`,
              severity: 'warning',
            });
          }
          normParams[spec.key] = Number(clamped.toFixed(4));
        } else if (spec.type === 'boolean') {
          normParams[spec.key] = Boolean(rawVal);
        } else if (spec.type === 'enum') {
          const str = String(rawVal);
          if (spec.options && !spec.options.includes(str)) {
            errors.push({
              code: 'INVALID_ANIMATION_PARAMS',
              field: `effects.${eff.effectId}.${spec.key}`,
              message: `Unsupported enum value "${str}" for ${eff.effectId}.${spec.key}. Allowed: ${spec.options.join(', ')}.`,
              severity: 'error',
            });
          } else {
            normParams[spec.key] = str;
          }
        } else {
          normParams[spec.key] = String(rawVal);
        }
      }

      normalizedEffects.push({
        effectId: eff.effectId,
        enabled: eff.enabled !== false,
        params: normParams,
      });
    }
  }

  if (errors.length > 0) {
    return { valid: false, blueprint: null, errors, warnings, unsupportedEffects, clampedParameters };
  }

  // Clamp duration safely to clip boundaries and global limits
  const maxClipOverlap =
    constraints?.prevClipDur && constraints?.nextClipDur
      ? Math.min(constraints.prevClipDur * 0.48, constraints.nextClipDur * 0.48, 0.85)
      : 0.85;
  if (maxClipOverlap < 0.1) {
    errors.push({
      code: 'INSUFFICIENT_CLIP_DURATION',
      field: 'durationSec',
      message: 'Adjacent clips are too short (<0.21s) to host an overlapping transition.',
      severity: 'error',
    });
    return { valid: false, blueprint: null, errors, warnings, unsupportedEffects, clampedParameters };
  }

  const rawDur = input.durationSec as number;
  const durationSec = Number(clamp(rawDur, 0.12, maxClipOverlap).toFixed(3));
  if (Math.abs(durationSec - rawDur) > 0.005) {
    clampedParameters.push({ field: 'durationSec', original: rawDur, clamped: durationSec });
    warnings.push({
      code: 'INVALID_ANIMATION_PARAMS',
      field: 'durationSec',
      message: `Clamped durationSec from ${rawDur.toFixed(2)}s to ${durationSec.toFixed(2)}s to fit clip limits.`,
      severity: 'warning',
    });
  }

  const fps = input.fps as number;
  const totalFrames = Math.max(4, Math.round(durationSec * fps));

  const clampNumField = (field: string, val: number, lo: number, hi: number): number => {
    const c = clamp(val, lo, hi);
    if (Math.abs(c - val) > 1e-4) {
      clampedParameters.push({ field, original: val, clamped: Number(c.toFixed(4)) });
    }
    return Number(c.toFixed(4));
  };

  const normalizeTrack = (track: ClipAnimationTrack, prefix: string): ClipAnimationTrack => {
    const sorted = [...track.keyframes].sort((a, b) => a.timeNorm - b.timeNorm);
    const kfs: ClipTransformKeyframe[] = sorted.map((k, idx) => ({
      frame: Math.round(clamp(k.timeNorm, 0, 1) * (totalFrames - 1)),
      timeNorm: Number(clamp(k.timeNorm, 0, 1).toFixed(4)),
      posX: clampNumField(`${prefix}.kf[${idx}].posX`, Number(k.posX) || 0, -0.6, 0.6),
      posY: clampNumField(`${prefix}.kf[${idx}].posY`, Number(k.posY) || 0, -0.6, 0.6),
      scaleX: clampNumField(`${prefix}.kf[${idx}].scaleX`, Number(k.scaleX) || 1, 0.45, 2.8),
      scaleY: clampNumField(`${prefix}.kf[${idx}].scaleY`, Number(k.scaleY) || 1, 0.45, 2.8),
      rotationDeg: clampNumField(`${prefix}.kf[${idx}].rotationDeg`, Number(k.rotationDeg) || 0, -68, 68),
      opacity: clampNumField(`${prefix}.kf[${idx}].opacity`, Number(k.opacity ?? 1), 0, 1),
      motionBlur: clampNumField(`${prefix}.kf[${idx}].motionBlur`, Number(k.motionBlur) || 0, 0, 0.85),
      easing: VALID_EASINGS.has(k.easing) ? k.easing : 'velocity_curve',
      bezier: k.bezier,
    }));
    return {
      focalPoint: {
        x: clampNumField(`${prefix}.focalPoint.x`, Number(track.focalPoint?.x ?? 0.5), 0.1, 0.9),
        y: clampNumField(`${prefix}.focalPoint.y`, Number(track.focalPoint?.y ?? 0.5), 0.1, 0.9),
        label: track.focalPoint?.label || 'Focus',
      },
      easing: VALID_EASINGS.has(track.easing) ? track.easing : 'velocity_curve',
      bezier: track.bezier,
      keyframes: kfs,
    };
  };

  const core: Omit<StructuredTransitionBlueprint, 'id' | 'blueprintHash'> = {
    schemaVersion: 2,
    name: String(input.name || 'Structured Transition').trim().slice(0, 64),
    transitionType: input.transitionType as TransitionBlueprintId,
    durationSec,
    fps,
    totalFrames,
    intensity: clampNumField('intensity', Number(input.intensity ?? 0.78), 0.1, 1.0),
    directionDeg: Number((((Number(input.directionDeg) || 0) % 360) + 360) % 360),
    outgoingAnimation: normalizeTrack(input.outgoingAnimation as ClipAnimationTrack, 'outgoingAnimation'),
    incomingAnimation: normalizeTrack(input.incomingAnimation as ClipAnimationTrack, 'incomingAnimation'),
    mask: {
      enabled: Boolean(input.mask?.enabled),
      kind: input.mask?.kind || 'none',
      x: clamp(Number(input.mask?.x ?? 0.5), 0.05, 0.95),
      y: clamp(Number(input.mask?.y ?? 0.5), 0.05, 0.95),
      endX: clamp(Number(input.mask?.endX ?? 0.5), 0.05, 0.95),
      endY: clamp(Number(input.mask?.endY ?? 0.5), 0.05, 0.95),
      scaleStart: clamp(Number(input.mask?.scaleStart ?? 0.15), 0.05, 1.5),
      scaleEnd: clamp(Number(input.mask?.scaleEnd ?? 2.4), 1.0, 3.2),
      rotationDeg: clamp(Number(input.mask?.rotationDeg ?? 0), -180, 180),
      feather: clamp(Number(input.mask?.feather ?? 0.22), 0, 0.9),
      expansion: clamp(Number(input.mask?.expansion ?? 0.08), -0.3, 0.8),
      invert: Boolean(input.mask?.invert),
      opacity: clamp(Number(input.mask?.opacity ?? 1), 0.35, 1),
      sides: input.mask?.sides,
    },
    easing: VALID_EASINGS.has(input.easing as EasingType) ? (input.easing as EasingType) : 'velocity_curve',
    bezier: input.bezier,
    motionBlur: {
      enabled: Boolean(input.motionBlur?.enabled),
      strength: clampNumField('motionBlur.strength', Number(input.motionBlur?.strength ?? 0), 0, 0.85),
      radial: Boolean(input.motionBlur?.radial),
      angleDeg: Number((((Number(input.motionBlur?.angleDeg) || 0) % 360) + 360) % 360),
    },
    cameraMovement: {
      driftX: clampNumField('cameraMovement.driftX', Number(input.cameraMovement?.driftX ?? 0), -0.5, 0.5),
      driftY: clampNumField('cameraMovement.driftY', Number(input.cameraMovement?.driftY ?? 0), -0.5, 0.5),
      continuousZoomAcrossCut: Boolean(input.cameraMovement?.continuousZoomAcrossCut),
      shake: {
        enabled: Boolean(input.cameraMovement?.shake?.enabled),
        mode: (input.cameraMovement?.shake?.mode || 'impact') as CameraShakeMode,
        intensity: clampNumField('cameraMovement.shake.intensity', Number(input.cameraMovement?.shake?.intensity ?? 0), 0, 0.78),
        frequency: clampNumField('cameraMovement.shake.frequency', Number(input.cameraMovement?.shake?.frequency ?? 24), 6, 44),
        duration: clampNumField('cameraMovement.shake.duration', Number(input.cameraMovement?.shake?.duration ?? 0.24), 0.08, 0.52),
        decay: clampNumField('cameraMovement.shake.decay', Number(input.cameraMovement?.shake?.decay ?? 10), 4, 20),
        directionDeg: Number((((Number(input.cameraMovement?.shake?.directionDeg) || 0) % 360) + 360) % 360),
        randomness: clamp(Number(input.cameraMovement?.shake?.randomness ?? 0.4), 0, 1),
        smoothness: clamp(Number(input.cameraMovement?.shake?.smoothness ?? 0.58), 0, 1),
      },
    },
    effects: normalizedEffects,
    audioSync: {
      beatSyncMode: input.audioSync!.beatSyncMode,
      targetBeatSec: input.audioSync?.targetBeatSec,
      sfx: {
        kind: (input.audioSync?.sfx?.kind || 'none') as TransitionSfxKind,
        volume: clamp(Number(input.audioSync?.sfx?.volume ?? 0.55), 0, 0.9),
        timingOffsetSec: clamp(Number(input.audioSync?.sfx?.timingOffsetSec ?? 0), -0.25, 0.25),
        pitch: clamp(Number(input.audioSync?.sfx?.pitch ?? 1), 0.6, 1.6),
      },
    },
    sourceReferenceId: input.sourceReferenceId,
    sourceRecipeId: input.sourceRecipeId,
  };

  const blueprintHash = computeDeterministicBlueprintHash(core);
  return {
    valid: true,
    blueprint: {
      id: input.id || blueprintHash,
      blueprintHash,
      ...core,
    },
    errors,
    warnings,
    unsupportedEffects,
    clampedParameters,
  };
}

function sampleClipTrackAt(
  track: ClipAnimationTrack,
  timeNorm: number,
  fallbackEasing: EasingType,
  fallbackBezier?: CubicBezierPoints
) {
  const kfs = track.keyframes;
  const u = clamp(timeNorm, 0, 1);
  if (kfs.length === 0) {
    return {
      posX: 0,
      posY: 0,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      motionBlur: 0,
      focalX: track.focalPoint.x,
      focalY: track.focalPoint.y,
    };
  }
  let prev = kfs[0];
  let next = kfs[kfs.length - 1];
  for (let i = 0; i < kfs.length; i++) {
    if (kfs[i].timeNorm <= u) {
      prev = kfs[i];
    } else {
      next = kfs[i];
      break;
    }
  }
  if (prev === next || next.timeNorm <= prev.timeNorm) {
    return {
      posX: prev.posX,
      posY: prev.posY,
      scaleX: prev.scaleX,
      scaleY: prev.scaleY,
      rotationDeg: prev.rotationDeg,
      opacity: prev.opacity,
      motionBlur: prev.motionBlur,
      focalX: track.focalPoint.x,
      focalY: track.focalPoint.y,
    };
  }

  const localT = clamp((u - prev.timeNorm) / (next.timeNorm - prev.timeNorm), 0, 1);
  const eased = evaluateEasing(
    localT,
    next.easing || prev.easing || track.easing || fallbackEasing,
    next.bezier || prev.bezier || track.bezier || fallbackBezier
  );

  return {
    posX: Number(lerp(prev.posX, next.posX, eased).toFixed(5)),
    posY: Number(lerp(prev.posY, next.posY, eased).toFixed(5)),
    scaleX: Number(lerp(prev.scaleX, next.scaleX, eased).toFixed(5)),
    scaleY: Number(lerp(prev.scaleY, next.scaleY, eased).toFixed(5)),
    rotationDeg: Number(lerp(prev.rotationDeg, next.rotationDeg, eased).toFixed(4)),
    opacity: Number(clamp(lerp(prev.opacity, next.opacity, eased), 0, 1).toFixed(5)),
    motionBlur: Number(clamp(lerp(prev.motionBlur, next.motionBlur, eased), 0, 0.85).toFixed(5)),
    focalX: track.focalPoint.x,
    focalY: track.focalPoint.y,
  };
}

/**
 * Deterministic Frame-Accurate Keyframe Compiler (Requirement #4 & Acceptance Test #1).
 * Given identical (blueprint, seed), ALWAYS emits byte-for-byte identical CompiledFrameState[].
 */
export function compileDeterministicKeyframes(
  blueprint: StructuredTransitionBlueprint,
  seed = 1
): CompiledFrameState[] {
  const frames: CompiledFrameState[] = [];
  const total = Math.max(2, blueprint.totalFrames);
  const denom = total - 1;

  for (let f = 0; f < total; f++) {
    const timeNorm = Number((f / denom).toFixed(6));
    const timeSec = Number((timeNorm * blueprint.durationSec).toFixed(6));
    const outgoing = sampleClipTrackAt(
      blueprint.outgoingAnimation,
      timeNorm,
      blueprint.easing,
      blueprint.bezier
    );
    const incoming = sampleClipTrackAt(
      blueprint.incomingAnimation,
      timeNorm,
      blueprint.easing,
      blueprint.bezier
    );
    const shakeLocalT = timeSec - blueprint.durationSec * 0.42;
    const sh = evaluateCameraShake(blueprint.cameraMovement.shake, shakeLocalT, seed);

    frames.push({
      frame: f,
      timeNorm,
      timeSec,
      outgoing,
      incoming,
      cameraShake: {
        offsetX: Number(sh.offsetX.toFixed(6)),
        offsetY: Number(sh.offsetY.toFixed(6)),
        rotationRad: Number(sh.rotationRad.toFixed(6)),
        zoomDelta: Number(sh.zoomDelta.toFixed(6)),
        distortionAmt: Number(sh.distortionAmt.toFixed(6)),
      },
    });
  }
  return frames;
}
