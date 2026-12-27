import type {
  TransitionEffectRegistryEntry,
  UnsupportedCapabilityNotice,
} from '../types';

/**
 * Central Effect Registry — Single source of truth for EVERY transition effect
 * actually implemented in BOTH the 60fps Canvas 2D preview renderer AND the FFmpeg MP4 exporter.
 * The AI Transition Director MUST query this registry before selecting effects.
 * Any reference to an effect not in this registry is explicitly rejected, never silently ignored.
 */
export const TRANSITION_EFFECT_REGISTRY: readonly TransitionEffectRegistryEntry[] = [
  {
    id: 'zoom_directional',
    name: 'Directional & Focal Zoom',
    category: 'zoom',
    description: 'Continuous or pulsed focal-point zoom with independent scaleX/scaleY ratios and directional push.',
    parameters: [
      {
        key: 'variant',
        label: 'Zoom Variant',
        type: 'enum',
        options: [
          'zoom_in',
          'zoom_out',
          'directional_zoom',
          'focal_zoom',
          'zoom_through',
          'accelerated_zoom',
          'smooth_zoom',
          'rotational_zoom',
        ],
        defaultValue: 'zoom_through',
      },
      { key: 'amount', label: 'Zoom Amount', type: 'number', min: 0.05, max: 1.8, defaultValue: 0.68 },
      { key: 'scaleXRatio', label: 'Scale X Ratio', type: 'number', min: 0.7, max: 1.4, defaultValue: 1.0 },
      { key: 'scaleYRatio', label: 'Scale Y Ratio', type: 'number', min: 0.7, max: 1.4, defaultValue: 1.0 },
      { key: 'continuousAcrossCut', label: 'Continuous Across Cut', type: 'boolean', defaultValue: true },
      { key: 'motionBlur', label: 'Velocity Motion Blur', type: 'number', min: 0, max: 0.85, defaultValue: 0.5 },
    ],
    previewImplementation: 'aiTransitionRenderer.drawFocalTransformedLayer + applyVelocityMotionBlur',
    exportImplementation: 'ffmpeg:zoompan(focal)+avgblur+xfade(hblur)',
    exportCompatibility: 'full',
    performance: { estimatedFrameMs: 0.9, gpuFriendly: true, maxSafeFps: 60 },
  },
  {
    id: 'rotation_controlled',
    name: 'Controlled Rotational Motion',
    category: 'rotation',
    description: 'Intentional angular camera swing with optional opposing incoming snap and mirrored motion-tile padding.',
    parameters: [
      {
        key: 'variant',
        label: 'Rotation Variant',
        type: 'enum',
        options: ['clockwise', 'counterclockwise', 'rotational_zoom', 'opposing', 'short_impact', 'directional_swing'],
        defaultValue: 'clockwise',
      },
      { key: 'angleDeg', label: 'Angle (deg)', type: 'number', min: -68, max: 68, defaultValue: 18 },
      { key: 'opposingIncoming', label: 'Opposing Incoming', type: 'boolean', defaultValue: false },
      { key: 'directionalDrift', label: 'Directional Drift', type: 'number', min: 0, max: 1, defaultValue: 0.25 },
    ],
    previewImplementation: 'aiTransitionRenderer.drawFocalTransformedLayer(rotRad) + drawMirroredFrame',
    exportImplementation: 'ffmpeg:rotate(damped)+xfade(radial)',
    exportCompatibility: 'full',
    performance: { estimatedFrameMs: 0.8, gpuFriendly: true, maxSafeFps: 60 },
  },
  {
    id: 'double_overlay',
    name: 'Double Overlay & Opacity Compositing',
    category: 'overlay',
    description: 'Layered double-exposure / ghosted blend with independent offset, scale delta, tint, and clean ghost decay.',
    parameters: [
      {
        key: 'variant',
        label: 'Overlay Variant',
        type: 'enum',
        options: [
          'double_exposure',
          'cross_opacity',
          'offset_double',
          'ghost_character',
          'delayed_reveal',
          'layered_blend',
          'directional_overlay',
        ],
        defaultValue: 'double_exposure',
      },
      {
        key: 'blendMode',
        label: 'Blend Mode',
        type: 'enum',
        options: ['screen', 'overlay', 'lighten', 'soft-light', 'source-over'],
        defaultValue: 'screen',
      },
      { key: 'peakOpacity', label: 'Peak Opacity', type: 'number', min: 0.1, max: 0.88, defaultValue: 0.48 },
      { key: 'offsetX', label: 'Offset X', type: 'number', min: -0.22, max: 0.22, defaultValue: 0.025 },
      { key: 'offsetY', label: 'Offset Y', type: 'number', min: -0.22, max: 0.22, defaultValue: -0.01 },
      { key: 'scaleDelta', label: 'Scale Delta', type: 'number', min: -0.3, max: 0.5, defaultValue: 0.14 },
      { key: 'rotationDeltaDeg', label: 'Rotation Delta', type: 'number', min: -20, max: 20, defaultValue: 2.5 },
      { key: 'ghostDecay', label: 'Ghost Decay', type: 'number', min: 0.6, max: 1.0, defaultValue: 0.86 },
      { key: 'colorTint', label: 'Color Tint', type: 'color', defaultValue: 'none' },
    ],
    previewImplementation: 'aiTransitionRenderer.doubleOverlayPass',
    exportImplementation: 'ffmpeg:xfade(dissolve)+colorbalance',
    exportCompatibility: 'equivalent',
    performance: { estimatedFrameMs: 0.7, gpuFriendly: true, maxSafeFps: 60 },
  },
  {
    id: 'mask_transition',
    name: 'Animated Mask Reveal',
    category: 'mask',
    description: 'Feathered geometric, radial, linear, eye-shaped, object-following, or torso-silhouette animated reveal mask.',
    parameters: [
      {
        key: 'kind',
        label: 'Mask Shape',
        type: 'enum',
        options: ['linear', 'circular', 'radial', 'eye', 'silhouette', 'object_follow', 'geometric'],
        defaultValue: 'eye',
      },
      { key: 'scaleStart', label: 'Start Scale', type: 'number', min: 0.05, max: 1.5, defaultValue: 0.15 },
      { key: 'scaleEnd', label: 'End Scale', type: 'number', min: 1.2, max: 3.2, defaultValue: 2.4 },
      { key: 'feather', label: 'Feather', type: 'number', min: 0, max: 0.9, defaultValue: 0.22 },
      { key: 'expansion', label: 'Expansion', type: 'number', min: -0.3, max: 0.8, defaultValue: 0.08 },
      { key: 'rotationDeg', label: 'Mask Rotation', type: 'number', min: -180, max: 180, defaultValue: 0 },
      { key: 'invert', label: 'Invert Mask', type: 'boolean', defaultValue: false },
      { key: 'opacity', label: 'Mask Opacity', type: 'number', min: 0.35, max: 1.0, defaultValue: 1.0 },
    ],
    previewImplementation: 'aiTransitionRenderer.buildMaskedIncomingCanvas',
    exportImplementation: 'ffmpeg:xfade(circleopen|distance|rectcrop|smooth*)',
    exportCompatibility: 'equivalent',
    performance: { estimatedFrameMs: 1.0, gpuFriendly: true, maxSafeFps: 60 },
  },
  {
    id: 'edge_outline',
    name: 'Sobel Edge Detection & Glow Outline',
    category: 'edge',
    description: 'Real-time luminance Sobel edge extractor with luminous halo persistence across the cut.',
    parameters: [
      { key: 'threshold', label: 'Edge Threshold', type: 'number', min: 0.12, max: 0.85, defaultValue: 0.36 },
      { key: 'thickness', label: 'Line Thickness', type: 'number', min: 1, max: 3.5, defaultValue: 2 },
      { key: 'intensity', label: 'Edge Intensity', type: 'number', min: 0.1, max: 0.95, defaultValue: 0.68 },
      { key: 'glowRadius', label: 'Glow Radius', type: 'number', min: 0, max: 1.0, defaultValue: 0.58 },
      { key: 'color', label: 'Outline Color', type: 'color', defaultValue: '#22D3EE' },
      { key: 'persistAcrossCut', label: 'Persist Across Cut', type: 'boolean', defaultValue: true },
    ],
    previewImplementation: 'aiTransitionRenderer.renderSobelEdgeOverlay',
    exportImplementation: 'ffmpeg:unsharp+eq(contrast/sat)+edgeHighlight',
    exportCompatibility: 'equivalent',
    performance: { estimatedFrameMs: 1.2, gpuFriendly: true, maxSafeFps: 60 },
  },
  {
    id: 'warp_displacement',
    name: 'Warp & Displacement',
    category: 'warp',
    description: 'Midpoint-peaking turbulent, wave, ripple, directional, or liquid multi-strip warp distortion.',
    parameters: [
      {
        key: 'variant',
        label: 'Warp Variant',
        type: 'enum',
        options: ['turbulent', 'directional', 'horizontal', 'vertical', 'rgb_split', 'wave', 'ripple', 'impact', 'liquid'],
        defaultValue: 'turbulent',
      },
      { key: 'strength', label: 'Warp Strength', type: 'number', min: 0, max: 0.85, defaultValue: 0.45 },
      { key: 'frequency', label: 'Wave Frequency', type: 'number', min: 2, max: 18, defaultValue: 8 },
      { key: 'angleDeg', label: 'Warp Angle', type: 'number', min: 0, max: 360, defaultValue: 0 },
    ],
    previewImplementation: 'aiTransitionRenderer.applyWarpDisplacementPass',
    exportImplementation: 'ffmpeg:lenscorrection+xfade(hblur)',
    exportCompatibility: 'equivalent',
    performance: { estimatedFrameMs: 0.9, gpuFriendly: true, maxSafeFps: 60 },
  },
  {
    id: 'rgb_chromatic',
    name: 'RGB Chromatic Separation',
    category: 'warp',
    description: 'Directional red/cyan prism separation peaking cleanly at cut midpoint.',
    parameters: [
      { key: 'rgbSplit', label: 'RGB Split', type: 'number', min: 0, max: 0.85, defaultValue: 0.38 },
      { key: 'angleDeg', label: 'Split Angle', type: 'number', min: 0, max: 360, defaultValue: 0 },
    ],
    previewImplementation: 'aiTransitionRenderer.applyChromaticSplitPass',
    exportImplementation: 'ffmpeg:rgbashift(rh/bh)',
    exportCompatibility: 'full',
    performance: { estimatedFrameMs: 0.6, gpuFriendly: true, maxSafeFps: 60 },
  },
  {
    id: 'flash_impact',
    name: 'Controlled Flash & Impact Frame',
    category: 'flash',
    description: 'Exposure flash, radial glow burst, light leak, or anime 2-frame impact contrast flash (clamped against blinding).',
    parameters: [
      {
        key: 'variant',
        label: 'Flash Variant',
        type: 'enum',
        options: ['white_flash', 'black_flash', 'exposure_flash', 'radial_flash', 'light_leak', 'glow_burst', 'impact_frame'],
        defaultValue: 'exposure_flash',
      },
      { key: 'intensity', label: 'Flash Intensity', type: 'number', min: 0.08, max: 0.76, defaultValue: 0.45 },
      { key: 'durationRatio', label: 'Window Ratio', type: 'number', min: 0.1, max: 0.36, defaultValue: 0.22 },
      { key: 'peakAt', label: 'Peak Midpoint', type: 'number', min: 0.3, max: 0.7, defaultValue: 0.5 },
      { key: 'color', label: 'Flash Color', type: 'color', defaultValue: '#FFFFFF' },
    ],
    previewImplementation: 'aiTransitionRenderer.applyFlashImpactPass',
    exportImplementation: 'ffmpeg:exposure|negate|colorbalance+xfade(fadewhite|fadeblack)',
    exportCompatibility: 'full',
    performance: { estimatedFrameMs: 0.3, gpuFriendly: true, maxSafeFps: 60 },
  },
  {
    id: 'camera_shake',
    name: 'Deterministic Decaying Camera Shake',
    category: 'shake',
    description: '7-mode deterministic damped harmonic camera shake (position, rotational, zoom, directional, impact, handheld, distortion).',
    parameters: [
      {
        key: 'mode',
        label: 'Shake Mode',
        type: 'enum',
        options: ['position', 'rotational', 'zoom', 'directional', 'impact', 'handheld', 'distortion'],
        defaultValue: 'impact',
      },
      { key: 'intensity', label: 'Shake Intensity', type: 'number', min: 0.05, max: 0.78, defaultValue: 0.45 },
      { key: 'frequency', label: 'Frequency (Hz)', type: 'number', min: 6, max: 44, defaultValue: 24 },
      { key: 'duration', label: 'Duration (s)', type: 'number', min: 0.1, max: 0.52, defaultValue: 0.24 },
      { key: 'decay', label: 'Decay Rate', type: 'number', min: 4, max: 20, defaultValue: 10 },
      { key: 'directionDeg', label: 'Direction (deg)', type: 'number', min: 0, max: 360, defaultValue: 0 },
      { key: 'randomness', label: 'Harmonic Randomness', type: 'number', min: 0, max: 1, defaultValue: 0.4 },
      { key: 'smoothness', label: 'Smoothness', type: 'number', min: 0, max: 1, defaultValue: 0.58 },
    ],
    previewImplementation: 'transitionKeyframes.evaluateCameraShake',
    exportImplementation: 'ffmpeg:crop(damped_sin_cos)+rotate(damped)',
    exportCompatibility: 'full',
    performance: { estimatedFrameMs: 0.2, gpuFriendly: true, maxSafeFps: 60 },
  },
  {
    id: 'sfx_layer',
    name: 'Procedural Transition SFX Layer',
    category: 'audio',
    description: 'Beat-aligned synthesized whoosh, swish, impact, sub-bass hit, riser, or glitch mixed cleanly over music.',
    parameters: [
      {
        key: 'kind',
        label: 'SFX Type',
        type: 'enum',
        options: ['none', 'whoosh', 'impact', 'bass_hit', 'swish', 'riser', 'glitch'],
        defaultValue: 'whoosh',
      },
      { key: 'volume', label: 'SFX Volume', type: 'number', min: 0, max: 0.9, defaultValue: 0.58 },
      { key: 'timingOffsetSec', label: 'Timing Offset (s)', type: 'number', min: -0.25, max: 0.25, defaultValue: -0.04 },
      { key: 'pitch', label: 'Pitch Multiplier', type: 'number', min: 0.6, max: 1.6, defaultValue: 1.0 },
    ],
    previewImplementation: 'transitionSfx.playTransitionSfx (Web Audio API)',
    exportImplementation: 'ffmpeg:lavfi(anoisesrc|sine)+adelay+amix',
    exportCompatibility: 'full',
    performance: { estimatedFrameMs: 0.1, gpuFriendly: true, maxSafeFps: 60 },
  },
] as const;

/**
 * Explicitly catalogued unsupported effects so requests for them fail transparently
 * with clear engineering explanations instead of being silently dropped.
 */
export const UNSUPPORTED_CAPABILITIES: readonly UnsupportedCapabilityNotice[] = [
  {
    id: 'character_segmentation_ai',
    aliases: ['rotoscope', 'ai_rotoscope', 'roto_brush', 'person_segmentation', 'neural_matting', 'background_removal'],
    reason: 'Per-pixel neural character segmentation / rotoscoping is unavailable in the local FFmpeg/Canvas pipeline.',
    suggestedAlternative: 'Use "mask_transition" (silhouette/radial) combined with "edge_outline" for stylized character isolation.',
  },
  {
    id: '3d_camera_projection',
    aliases: ['3d_mesh_warp', '3d_camera_tracker', 'depth_map_parallax', 'nerf_transition', 'blender_3d'],
    reason: 'True 3D depth-map camera projection is unsupported by the 2D compositor and FFmpeg filtergraph.',
    suggestedAlternative: 'Use "zoom_directional" (zoom_through) with "double_overlay" parallax offset.',
  },
  {
    id: 'optical_flow_morph',
    aliases: ['pixel_morph', 'morph_cut', 'twixtor_morph', 'ai_frame_interpolation', 'dense_optical_flow'],
    reason: 'Dense optical-flow pixel morphing between unrelated anime characters is unavailable.',
    suggestedAlternative: 'Use "warp_displacement" (liquid/turbulent) paired with "double_overlay" for organic bridging.',
  },
  {
    id: 'particle_shatter',
    aliases: ['3d_shatter', 'particle_dissolve', 'glass_shatter_3d', 'fluid_simulation'],
    reason: 'Physics-based 3D particle/glass shatter simulation is not implemented in the effect registry.',
    suggestedAlternative: 'Use "warp_displacement" (impact) + "flash_impact" (impact_frame) + "rgb_chromatic".',
  },
];

const REGISTRY_BY_ID = new Map<string, TransitionEffectRegistryEntry>(
  TRANSITION_EFFECT_REGISTRY.map((e) => [e.id, e])
);

export function getRegisteredEffect(effectId: string): TransitionEffectRegistryEntry | null {
  return REGISTRY_BY_ID.get(effectId) || null;
}

export function getAllSupportedEffectIds(): string[] {
  return TRANSITION_EFFECT_REGISTRY.map((e) => e.id);
}

export function findUnsupportedCapability(effectId: string): UnsupportedCapabilityNotice | null {
  const norm = effectId.toLowerCase().trim().replace(/[\s-]+/g, '_');
  for (const cap of UNSUPPORTED_CAPABILITIES) {
    if (cap.id === norm || cap.aliases.includes(norm)) return cap;
  }
  return null;
}

/**
 * Formats a concise machine-readable catalog for the AI Transition Director prompt
 * so the director explicitly queries supported IDs and limits before planning.
 */
export function serializeRegistryForDirector(): string {
  return TRANSITION_EFFECT_REGISTRY.map((e) => {
    const paramSummary = e.parameters
      .map((p) =>
        p.type === 'number'
          ? `${p.key}[${p.min}..${p.max}]`
          : p.type === 'enum'
            ? `${p.key}(${(p.options || []).join('|')})`
            : `${p.key}:${p.type}`
      )
      .join(', ');
    return `- ${e.id} (${e.category}, export:${e.exportCompatibility}): ${paramSummary}`;
  }).join('\n');
}
