import type {
  ClipItem,
  ColorGrade,
  EffectNode,
  EffectNodeKind,
  MediaAsset,
  ProjectData,
  StylePresetId,
  TextOverlay,
  TransitionKind,
} from '../types';

export const DEFAULT_AVATAR_URL = '/assets/aistudio/BingAIGC_87f6cdb9.jpg';

// Exact 112.0 BPM grid from Hot (feat. Gunna) MP3 (beat = 0.5357s, 808 drop at +2.68s)
const AUDIO_DROP_OFFSET = 18.85;

export const GRADE_PRESETS: Record<StylePresetId | 'natural', { label: string; grade: ColorGrade }> = {
  monster_trio: {
    label: 'Shonen Punch',
    grade: {
      brightness: 0.03,
      contrast: 1.18,
      saturation: 1.34,
      gamma: 1.04,
      sharpness: 0.54,
      vignette: 0.16,
      warmth: 0.15,
      halation: 0.36,
      chromatic: 0.82,
    },
  },
  big_three: {
    label: 'Dark Impact',
    grade: {
      brightness: 0.03,
      contrast: 1.22,
      saturation: 1.32,
      gamma: 1.05,
      sharpness: 0.52,
      vignette: 0.18,
      warmth: -0.06,
      halation: 0.4,
      chromatic: 0.88,
    },
  },
  like_him: {
    label: 'Warm Film',
    grade: {
      brightness: 0.04,
      contrast: 1.12,
      saturation: 1.2,
      gamma: 1.08,
      sharpness: 0.36,
      vignette: 0.14,
      warmth: 0.24,
      halation: 0.46,
      chromatic: 0.52,
    },
  },
  edgerunners: {
    label: 'Neon Halation',
    grade: {
      brightness: 0.04,
      contrast: 1.18,
      saturation: 1.38,
      gamma: 1.06,
      sharpness: 0.48,
      vignette: 0.2,
      warmth: -0.22,
      halation: 0.54,
      chromatic: 0.96,
    },
  },
  natural: {
    label: 'Natural',
    grade: {
      brightness: 0.01,
      contrast: 1.02,
      saturation: 1.05,
      gamma: 1.02,
      sharpness: 0.15,
      vignette: 0,
      warmth: 0,
      halation: 0,
      chromatic: 0.4,
    },
  },
};

export const DEFAULT_GRADE: ColorGrade = { ...GRADE_PRESETS.monster_trio.grade };

export const STYLE_PRESETS: Array<{ id: StylePresetId; label: string; summary: string }> = [
  {
    id: 'monster_trio',
    label: 'Monster Trio',
    summary: 'Full 28s beat-locked shonen edit: speedline wipes, 4-panel collages, 3D depth pushes, burn & bloom, paper tears & scene-blended typography',
  },
  {
    id: 'big_three',
    label: 'Big Three',
    summary: 'Full 28s rapid battle volley: manga split reveals, B&W impact frames, paper tears, burn & bloom drops & Dark Impact grade',
  },
  {
    id: 'like_him',
    label: 'Like Him',
    summary: 'Full 28s cinematic contrast edit: warm light leaks, lens flares, burn & bloom, 3D depth pushes, echo serif & Warm Film grade',
  },
  {
    id: 'edgerunners',
    label: 'Edgerunners',
    summary: 'Full 28s cyber-kinetic edit: prismatic light leaks, RGB glitch & pixel pops, 3D depth pushes, thin bokeh glow & tilted scene ink',
  },
];

export function isReferenceAssetName(name: string): boolean {
  return name.startsWith('20261226-') || name.startsWith('Screen_Recording_');
}

function buildNodes(
  idPrefix: string,
  transitionIn: TransitionKind,
  shake: number,
  scaleStart: number,
  isDrop: boolean,
  isClimax: boolean
): EffectNode[] {
  const mk = (kind: EffectNodeKind, strength: number): EffectNode => ({
    id: `${idPrefix}_${kind}`,
    kind,
    enabled: true,
    strength: Number(Math.max(0.15, Math.min(1, strength)).toFixed(2)),
  });
  const list: EffectNode[] = [];
  if (shake >= 0.35) list.push(mk('shake_rot', shake));
  if (transitionIn === 'zoom_punch' || scaleStart >= 1.12 || isDrop || isClimax) {
    list.push(mk('zoom_kick', isDrop || isClimax ? 0.94 : transitionIn === 'zoom_punch' ? 0.88 : 0.65));
  }
  if (transitionIn === 'flash' || transitionIn === 'exposure_flash' || isDrop) {
    list.push(mk('exposure_bloom', isDrop ? 0.92 : 0.78));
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
    list.push(mk('directional_blur', 0.86));
  }
  if (
    transitionIn === 'glitch' ||
    transitionIn === 'pixel_pop' ||
    transitionIn === 'flash' ||
    transitionIn === 'zoom_warp' ||
    isDrop ||
    isClimax
  ) {
    list.push(mk('rgb_split', isClimax ? 0.92 : 0.76));
  }
  if (transitionIn === 'impact_bw') list.push(mk('bw_impact', 0.94));
  if (transitionIn === 'invert_hit' || transitionIn === 'strobe_finale') list.push(mk('invert_flash', 0.94));
  if (
    isDrop ||
    isClimax ||
    transitionIn === 'manga_split' ||
    transitionIn === 'collage_grid' ||
    transitionIn === 'light_leak' ||
    transitionIn === 'burn_bloom' ||
    transitionIn === 'iris_portal'
  ) {
    list.push(mk('glow_bloom', isClimax || transitionIn === 'burn_bloom' ? 0.58 : 0.44));
  }
  return list;
}

export function buildProjectForStyle(media: MediaAsset[], style: StylePresetId = 'monster_trio'): ProjectData {
  const videos = media.filter((m) => m.type === 'video' && !isReferenceAssetName(m.name));
  const audio = media.find((m) => m.type === 'audio') || null;

  // Utilize ALL 3 bundled source videos (including the 70s .mov fight clip!) plus any extra user uploads!
  const itachi = videos.find((v) => v.name.toLowerCase().includes('itachi')) || videos[0];
  const bee =
    videos.find((v) => v.name.toLowerCase().includes('95b3ff5f') || v.name.toLowerCase().endsWith('.mov')) ||
    videos[1] ||
    videos[0];
  const sasuke =
    videos.find((v) => v.name.toLowerCase().includes('255372e6') || (v.name.toLowerCase().includes('sasuke') && v.id !== bee?.id)) ||
    videos[2] ||
    videos[1] ||
    videos[0];

  // If user uploaded additional videos, mix them smoothly into rotation!
  const extras = videos.filter((v) => v.id !== itachi?.id && v.id !== bee?.id && v.id !== sasuke?.id);
  const pickExtraOr = (fallback: MediaAsset | undefined, idx: number) =>
    extras.length > 0 ? extras[idx % extras.length] : fallback;

  let seqCounter = 0;
  const makeClip = (
    m: MediaAsset | undefined,
    label: string,
    s: number,
    e: number,
    opts: Partial<ClipItem> = {}
  ): ClipItem | null => {
    if (!m) return null;
    seqCounter++;
    const maxD = Math.max(1, m.duration || 12);
    // If asset is shorter than preset timestamp (e.g. short user upload), wrap safely inside its real duration
    const rawSpan = Math.max(0.32, e - s);
    const wrappedStart = s >= maxD - 0.45 ? (s % Math.max(0.6, maxD - rawSpan - 0.2)) : s;
    const sourceStart = Math.max(0, Math.min(maxD - 0.35, wrappedStart));
    const sourceEnd = Math.max(sourceStart + 0.3, Math.min(maxD, sourceStart + rawSpan));
    const transitionIn = opts.transitionIn ?? 'cut';
    const shake = opts.shake ?? 0;
    const isCard = Boolean(opts.blackCard);
    const isDialogue = opts.phase === 'dialogue' || transitionIn === 'slow_pan';
    const kf = opts.keyframes ?? { scaleStart: 1.0, scaleEnd: 1.0, curve: 'ease_out_exp' as const };
    const id = `clip_${style}_${seqCounter}_${label.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
    const nodes =
      isCard || isDialogue
        ? []
        : opts.nodes ??
          buildNodes(
            id,
            transitionIn,
            shake,
            kf.scaleStart,
            opts.phase === 'drop',
            opts.phase === 'climax'
          );

    return {
      id,
      mediaId: m.id,
      shotType: opts.shotType ?? 'action',
      phase: opts.phase ?? 'volley',
      label,
      sourceStart: Math.round(sourceStart * 100) / 100,
      sourceEnd: Math.round(sourceEnd * 100) / 100,
      speed: opts.speed ?? 1,
      velocityCurve: opts.velocityCurve ?? 'flat',
      transitionIn,
      transitionDuration: opts.transitionDuration ?? 0.14,
      shake,
      cutInZoom: opts.cutInZoom ?? 1.0,
      cutoutMode: 'none',
      keyframes: kf,
      nodes,
      brightnessLift: opts.brightnessLift ?? 0,
      blackCard: isCard,
      muted: true,
      volume: 0,
    };
  };

  // Full 27-second beat-locked 5-Act cut sheet utilizing ALL 3 source videos (bee, itachi, sasuke) + any user uploads!
  // Beat = 0.5357s @ 112 BPM -> 4 intro beats (0..2.14s) + Black Title Card (2.14..2.94s) -> 808 Drop -> Full Chorus -> Act II Card -> Escalation -> Climax -> Outro!
  type StyleProfile = {
    name: string;
    theme: string;
    act1Title: string;
    act2Title: string;
    dropWord: string;
    dropStyle: TextOverlay['style'];
    quote1: string;
    quote2: string;
    bgWord: string;
    climaxWord: string;
    tone: TextOverlay['tone'];
    accentTrans: TransitionKind[];
    openCalm: boolean;
  };

  const profiles: Record<StylePresetId, StyleProfile> = {
    monster_trio: {
      name: 'Uchiha — Monster Trio',
      theme: 'UCHIHA',
      act1Title: 'UCHIHA ITACHI',
      act2Title: 'UCHIHA SASUKE',
      dropWord: 'UNLEASHED',
      dropStyle: 'impact',
      quote1: 'TOO SLOW',
      quote2: 'NO MERCY',
      bgWord: 'SHARINGAN',
      climaxWord: 'AMATERASU',
      tone: 'crimson',
      accentTrans: ['speed_wipe', 'whip_left', 'zoom_punch', 'collage_grid', 'depth_push_3d', 'paper_tear', 'burn_bloom', 'light_leak'],
      openCalm: false,
    },
    big_three: {
      name: 'Uchiha — Big Three Pro',
      theme: 'UCHIHA',
      act1Title: 'UCHIHA ITACHI',
      act2Title: 'UCHIHA SASUKE',
      dropWord: 'IMPACT',
      dropStyle: 'chrome_impact',
      quote1: 'BREAK LIMITS',
      quote2: 'ALL OUT',
      bgWord: 'UCHIHA',
      climaxWord: 'BLACK FLASH',
      tone: 'gold',
      accentTrans: ['manga_split', 'whip_left', 'zoom_punch', 'collage_grid', 'impact_bw', 'paper_tear', 'burn_bloom', 'depth_push_3d'],
      openCalm: false,
    },
    like_him: {
      name: 'Uchiha — Like Him Flow',
      theme: 'LIKE HIM',
      act1Title: 'LIKE HIM',
      act2Title: 'UCHIHA BLOOD',
      dropWord: 'SO',
      dropStyle: 'echo_serif',
      quote1: 'LOOK',
      quote2: 'HIM.',
      bgWord: 'LEGACY',
      climaxWord: 'CHIDORI',
      tone: 'gold',
      accentTrans: ['light_leak', 'whip_left', 'zoom_punch', 'burn_bloom', 'paper_tear', 'depth_push_3d', 'light_leak', 'speed_wipe'],
      openCalm: true,
    },
    edgerunners: {
      name: 'Uchiha — Edgerunners',
      theme: 'EDGERUNNER',
      act1Title: 'EDGERUNNER',
      act2Title: 'OVERCLOCKED',
      dropWord: 'I WISH',
      dropStyle: 'thin_glow',
      quote1: 'WAS\nFOR YOU TO',
      quote2: 'THE WAY',
      bgWord: 'SAVE ME',
      climaxWord: 'CYBERPSYCHOSIS',
      tone: 'cyan',
      accentTrans: ['light_leak', 'depth_push_3d', 'glitch', 'speed_wipe', 'pixel_pop', 'collage_grid', 'burn_bloom', 'paper_tear'],
      openCalm: false,
    },
  };

  const p = profiles[style];
  const at = p.accentTrans;

  const featureDur = (t: TransitionKind): number =>
    t === 'manga_split' || t === 'manga_bars' || t === 'collage_grid' || t === 'paper_tear' || t === 'light_leak' || t === 'burn_bloom'
      ? 0.36
      : t === 'ghost_dissolve'
        ? 0.42
        : t === 'iris_portal' || t === 'venetian_diag' || t === 'depth_push_3d' || t === 'pixel_pop'
          ? 0.32
          : t === 'speed_wipe' || t === 'zoom_warp' || t === 'zoom_punch' || t === 'glitch' || t === 'spin_whip'
            ? 0.24
            : t.startsWith('whip_')
              ? 0.22
              : 0.16;

  const clips: ClipItem[] = [
    // === ACT 1: CINEMATIC OPENER -> ACCELERANDO CUT-IN COUNTDOWN (0.0s -> 2.15s) ===
    p.openCalm
      ? makeClip(bee, 'Calm Film Opening', 2.4, 3.65, { phase: 'dialogue', shotType: 'wide', transitionIn: 'slow_pan', shake: 0 })
      : makeClip(bee, 'Intro Wide Stance', 2.4, 3.36, { phase: 'opening', shotType: 'wide', velocityCurve: 'ramp_down', transitionIn: 'cut', shake: 0.36, keyframes: { scaleStart: 1.16, scaleEnd: 1.0, curve: 'ease_out_exp' } }),
    makeClip(itachi, 'Intro Eyes Build', 14.4, 15.02, {
      phase: 'opening',
      shotType: 'closeup',
      transitionIn: style === 'like_him' ? 'light_leak' : style === 'big_three' ? 'manga_split' : 'cut',
      transitionDuration: style === 'like_him' ? 0.32 : style === 'big_three' ? 0.34 : 0.14,
      shake: style === 'like_him' ? 0.22 : 0.62,
      brightnessLift: 0.08,
    }),
    makeClip(itachi, 'Cut-In Punch 1', 16.2, 16.56, { phase: 'opening', shotType: 'closeup', velocityCurve: 'ramp_up', transitionIn: 'cut', shake: 0.72, cutInZoom: 1.22, brightnessLift: 0.08, keyframes: { scaleStart: 1.28, scaleEnd: 1.0, curve: 'ease_out_exp' } }),
    makeClip(sasuke, 'Pre-Drop Eye Cut-In', 5.8, 6.1, { phase: 'opening', shotType: 'closeup', velocityCurve: 'ramp_up', transitionIn: 'impact_bw', transitionDuration: 0.09, shake: 0.84, cutInZoom: 1.36, keyframes: { scaleStart: 1.36, scaleEnd: 1.0, curve: 'ease_out_exp' } }),

    // === ACT 2: CHARACTER 1 PURE-BLACK INTERTITLE BREATH (idx 4) ===
    makeClip(itachi, 'Act I Title Card', 29.8, 30.58, { phase: 'breather', shotType: 'wide', transitionIn: 'cut', blackCard: true, shake: 0 }),

    // === ACT 3: 808 BEAT DROP + MINI-ARC 1 (SASUKE FORWARD PROGRESSION, idx 5–7) ===
    makeClip(sasuke, '808 Drop White Flash', 17.5, 18.62, { phase: 'drop', shotType: 'action', velocityCurve: 'impact_ramp', transitionIn: 'flash', transitionDuration: 0.1, shake: 0.96, cutInZoom: 1.14, keyframes: { scaleStart: 1.34, scaleEnd: 1.0, curve: 'ease_out_exp' } }),
    makeClip(sasuke, 'Sasuke Forward Rush', 19.2, 19.76, { phase: 'volley', shotType: 'action', transitionIn: 'cut', shake: 0.64, keyframes: { scaleStart: 1.18, scaleEnd: 1.0, curve: 'ease_out_exp' } }),
    makeClip(sasuke, 'Sasuke Eye Cut-In', 21.1, 21.4, { phase: 'volley', shotType: 'closeup', velocityCurve: 'ramp_up', transitionIn: 'cut', shake: 0.82, cutInZoom: 1.34, keyframes: { scaleStart: 1.34, scaleEnd: 1.0, curve: 'ease_out_exp' } }),

    // === MINI-ARC 2 (ITACHI PROGRESSION, bridged by directional transition, idx 8–10) ===
    makeClip(itachi, 'Itachi Whip Reveal', 21.0, 21.58, { phase: 'volley', shotType: 'medium', velocityCurve: 'ramp_down', transitionIn: at[1], transitionDuration: featureDur(at[1]), shake: 0.78, brightnessLift: 0.09 }),
    makeClip(itachi, 'Itachi Hero Impact', 38.5, 39.58, { phase: 'hero', shotType: 'closeup', velocityCurve: 'impact_ramp', transitionIn: at[2], transitionDuration: featureDur(at[2]), shake: 0.9, cutInZoom: 1.12, brightnessLift: 0.1, keyframes: { scaleStart: 1.4, scaleEnd: 1.0, curve: 'ease_out_exp' } }),
    makeClip(itachi, 'Sharingan Micro Cut-In', 41.2, 41.48, { phase: 'volley', shotType: 'closeup', transitionIn: 'impact_bw', transitionDuration: 0.09, shake: 0.84, cutInZoom: 1.36, brightnessLift: 0.1, keyframes: { scaleStart: 1.34, scaleEnd: 1.0, curve: 'ease_out_exp' } }),

    // === DOUBLE-TIME 3-HIT STUTTER CUT-IN BARRAGE (idx 11–13) -> HERO IMPACT RELEASE (idx 14) ===
    makeClip(pickExtraOr(bee, 0), 'Stutter Cut-In 1', 15.6, 15.88, { phase: 'volley', shotType: 'medium', velocityCurve: 'ramp_up', transitionIn: 'cut', shake: 0.68, cutInZoom: 1.18, keyframes: { scaleStart: 1.24, scaleEnd: 1.0, curve: 'ease_out_exp' } }),
    makeClip(bee, 'Stutter Cut-In 2', 22.8, 23.08, { phase: 'volley', shotType: 'action', transitionIn: 'cut', shake: 0.78, cutInZoom: 1.28, keyframes: { scaleStart: 1.3, scaleEnd: 1.0, curve: 'ease_out_exp' } }),
    makeClip(sasuke, 'Stutter Peak 3', 9.1, 9.4, { phase: 'volley', shotType: 'closeup', transitionIn: 'exposure_flash', transitionDuration: 0.09, shake: 0.88, cutInZoom: 1.38, keyframes: { scaleStart: 1.36, scaleEnd: 1.0, curve: 'ease_out_exp' } }),
    makeClip(itachi, 'Signature Split Release', 6.1, 7.18, { phase: 'hero', shotType: 'closeup', velocityCurve: 'impact_ramp', transitionIn: at[3], transitionDuration: featureDur(at[3]), shake: 0.88, cutInZoom: 1.1, brightnessLift: 0.09, keyframes: { scaleStart: 1.3, scaleEnd: 1.0, curve: 'ease_out_exp' } }),

    // === MINI-ARC 3 (PRE-FLIP DRIVE, idx 15–16) ===
    makeClip(bee, 'Whip Sweep Charge', 28.4, 29.02, { phase: 'volley', shotType: 'action', transitionIn: at[4], transitionDuration: featureDur(at[4]), shake: 0.82 }),
    makeClip(bee, 'Blade Micro Cut-In', 34.2, 34.52, { phase: 'volley', shotType: 'closeup', velocityCurve: 'ramp_up', transitionIn: 'cut', shake: 0.8, cutInZoom: 1.32, keyframes: { scaleStart: 1.32, scaleEnd: 1.0, curve: 'ease_out_exp' } }),

    // === ACT 4: CHARACTER 2 PURE-BLACK INTERTITLE FLIP (idx 17) ===
    makeClip(itachi, 'Act II Title Card', 29.8, 30.56, { phase: 'breather', shotType: 'wide', transitionIn: 'cut', blackCard: true, shake: 0 }),

    // === ACT 4B: ESCALATED SECOND HALF MINI-ARCS (idx 18–26) ===
    makeClip(bee, 'Act II Signature Reveal', 40.5, 41.62, { phase: 'character', shotType: 'wide', velocityCurve: 'impact_ramp', transitionIn: at[5], transitionDuration: featureDur(at[5]), shake: 0.86, cutInZoom: 1.1, keyframes: { scaleStart: 1.28, scaleEnd: 1.0, curve: 'ease_out_exp' } }),
    makeClip(sasuke, 'Sasuke Rush Arc 1', 12.1, 12.66, { phase: 'volley', shotType: 'action', transitionIn: 'cut', shake: 0.64 }),
    makeClip(sasuke, 'Sasuke Eye Cut-In 2', 14.8, 15.1, { phase: 'volley', shotType: 'closeup', transitionIn: 'cut', shake: 0.82, cutInZoom: 1.34, keyframes: { scaleStart: 1.34, scaleEnd: 1.0, curve: 'ease_out_exp' } }),
    makeClip(pickExtraOr(bee, 1), 'Flash Clash Hero', 46.8, 47.82, { phase: 'hero', shotType: 'action', velocityCurve: 'impact_ramp', transitionIn: at[6], transitionDuration: featureDur(at[6]), shake: 0.9, cutInZoom: 1.12, keyframes: { scaleStart: 1.3, scaleEnd: 1.0, curve: 'ease_out_exp' } }),
    makeClip(itachi, 'Itachi Counter Arc', 26.1, 26.64, { phase: 'volley', shotType: 'reaction', transitionIn: 'cut', shake: 0.62, brightnessLift: 0.09 }),
    makeClip(itachi, 'Pre-Climax Cut-In 1', 42.1, 42.38, { phase: 'volley', shotType: 'closeup', velocityCurve: 'ramp_up', transitionIn: 'cut', shake: 0.74, cutInZoom: 1.22, brightnessLift: 0.1, keyframes: { scaleStart: 1.26, scaleEnd: 1.0, curve: 'ease_out_exp' } }),
    makeClip(bee, 'Whip Burst Escalate', 52.4, 52.94, { phase: 'volley', shotType: 'action', transitionIn: at[7], transitionDuration: featureDur(at[7]), shake: 0.86, keyframes: { scaleStart: 1.24, scaleEnd: 1.0, curve: 'ease_out_exp' } }),
    makeClip(sasuke, 'Pre-Climax Cut-In 2', 11.0, 11.28, { phase: 'volley', shotType: 'closeup', velocityCurve: 'ramp_up', transitionIn: 'impact_bw', transitionDuration: 0.09, shake: 0.88, cutInZoom: 1.38, keyframes: { scaleStart: 1.36, scaleEnd: 1.0, curve: 'ease_out_exp' } }),
    makeClip(bee, 'Climax Charge Ramp', 58.2, 59.02, { phase: 'hero', shotType: 'wide', velocityCurve: 'impact_ramp', transitionIn: 'zoom_punch', transitionDuration: 0.22, shake: 0.92, cutInZoom: 1.12, keyframes: { scaleStart: 1.4, scaleEnd: 1.0, curve: 'ease_out_exp' } }),

    // === ACT 5: CLIMAX POWER-UP & CLEAN FADE-TO-BLACK OUTRO ===
    makeClip(itachi, 'Climax Power-Up', 33.4, 34.62, { phase: 'climax', shotType: 'action', velocityCurve: 'impact_ramp', transitionIn: 'strobe_finale', transitionDuration: 0.24, shake: 0.98, cutInZoom: 1.18, brightnessLift: 0.1, keyframes: { scaleStart: 1.34, scaleEnd: 1.0, curve: 'ease_out_exp' } }),
    ...(style === 'big_three'
      ? [
          makeClip(itachi, 'Whispered Farewell', 14.4, 15.55, {
            phase: 'dialogue',
            shotType: 'closeup',
            transitionIn: 'ghost_dissolve',
            transitionDuration: 0.36,
            shake: 0,
            brightnessLift: 0.08,
          }),
        ]
      : []),
    makeClip(itachi, 'EDITED BY Outro', 29.8, 32.8, { phase: 'outro', shotType: 'wide', transitionIn: 'fade', transitionDuration: 0.65, blackCard: true, shake: 0 }),
  ].filter((c): c is ClipItem => Boolean(c));

  // Style-authentic consecutive beat-locked typography chains matching each reference video!
  const climaxIdx = style === 'big_three' ? clips.length - 3 : clips.length - 2;
  const outroIdx = clips.length - 1;

  const texts: TextOverlay[] = [
    ...(style === 'like_him'
      ? [
          {
            id: `${style}_t0`,
            clipIndex: 0,
            text: 'FORGIVE ME SASUKE\nYOU FINALLY SEE IT',
            accentWord: 'FINALLY',
            style: 'stacked_dialogue' as const,
            anim: 'fade' as const,
            tone: 'gold' as const,
            positionY: 0.52,
            delayIn: 0.1,
            tailPad: 0.06,
          },
        ]
      : [
          // Screenshot 1 style: giant atmospheric recessed crimson text blended into the smoky opening scene!
          {
            id: `${style}_t0`,
            clipIndex: 0,
            text: style === 'edgerunners' ? 'SAVE ME' : p.bgWord,
            style: 'bg_giant_name' as const,
            anim: 'pop' as const,
            tone: 'crimson' as const,
            blendMode: 'screen' as const,
            positionY: 0.52,
            delayIn: 0.06,
            tailPad: 0.04,
          },
        ]),
    {
      id: `${style}_t1`,
      clipIndex: 4,
      text: p.act1Title,
      subtext: 'ACT I',
      style: 'character_title',
      anim: 'pop',
      tone: 'white',
      positionY: 0.5,
      delayIn: 0.04,
      tailPad: 0.02,
    },
    // === SIGNATURE 4-BEAT CONSECUTIVE DROP CHAIN ===
    ...(style === 'like_him'
      ? [
          {
            id: `${style}_chain_1`,
            clipIndex: 5,
            text: 'SO',
            style: 'echo_serif' as const,
            anim: 'pop' as const,
            tone: 'white' as const,
            blendMode: 'screen' as const,
            positionY: 0.5,
            delayIn: 0.14,
            tailPad: 0.03,
          },
          {
            id: `${style}_chain_2`,
            clipIndex: 6,
            text: 'LOOK',
            style: 'echo_serif' as const,
            anim: 'pop' as const,
            tone: 'white' as const,
            blendMode: 'screen' as const,
            positionY: 0.5,
            delayIn: 0.16,
            tailPad: 0.03,
          },
          {
            id: `${style}_chain_3`,
            clipIndex: 7,
            text: 'LIKE',
            accentWord: 'L',
            style: 'echo_serif' as const,
            anim: 'pop' as const,
            tone: 'crimson' as const,
            blendMode: 'screen' as const,
            positionY: 0.5,
            delayIn: 0.16,
            tailPad: 0.03,
          },
          {
            id: `${style}_chain_4`,
            clipIndex: 8,
            text: 'HIM.',
            style: 'thin_glow' as const,
            anim: 'pop' as const,
            tone: 'gold' as const,
            blendMode: 'screen' as const,
            chromatic: true,
            positionX: 0.72,
            positionY: 0.74,
            delayIn: 0.12,
            tailPad: 0.03,
          },
        ]
      : style === 'edgerunners'
        ? [
            // Exact 3-Screenshot Scene-Blended Kinetic Chain!
            {
              id: `${style}_chain_1`,
              clipIndex: 5,
              text: 'I WISH',
              style: 'thin_glow' as const,
              anim: 'pop' as const,
              tone: 'white' as const,
              blendMode: 'screen' as const,
              chromatic: true,
              positionX: 0.72,
              positionY: 0.74,
              delayIn: 0.14,
              tailPad: 0.03,
            },
            {
              id: `${style}_chain_2`,
              clipIndex: 6,
              text: 'WAS\nFOR YOU TO',
              style: 'scene_ink' as const,
              anim: 'pop' as const,
              tone: 'white' as const,
              blendMode: 'multiply' as const,
              chromatic: true,
              tiltDeg: -5,
              positionX: 0.27,
              positionY: 0.36,
              delayIn: 0.16,
              tailPad: 0.03,
            },
            {
              id: `${style}_chain_3`,
              clipIndex: 7,
              text: 'WILL MISS',
              style: 'thin_glow' as const,
              anim: 'pop' as const,
              tone: 'white' as const,
              blendMode: 'screen' as const,
              chromatic: true,
              positionX: 0.68,
              positionY: 0.72,
              delayIn: 0.14,
              tailPad: 0.03,
            },
            {
              id: `${style}_chain_4`,
              clipIndex: 8,
              text: 'THE WAY',
              style: 'thin_glow' as const,
              anim: 'pop' as const,
              tone: 'cyan' as const,
              blendMode: 'screen' as const,
              chromatic: true,
              positionX: 0.28,
              positionY: 0.74,
              delayIn: 0.12,
              tailPad: 0.03,
            },
          ]
        : [
            {
              id: `${style}_t2`,
              clipIndex: 5,
              text: p.dropWord,
              style: (style === 'big_three' ? 'chrome_impact' : 'thin_glow') as TextOverlay['style'],
              anim: 'pop' as const,
              tone: (style === 'big_three' ? 'gold' : 'white') as TextOverlay['tone'],
              blendMode: (style === 'big_three' ? 'normal' : 'screen') as TextOverlay['blendMode'],
              chromatic: true,
              positionX: style === 'big_three' ? 0.5 : 0.72,
              positionY: style === 'big_three' ? 0.5 : 0.74,
              delayIn: 0.14,
              tailPad: 0.04,
            },
            {
              id: `${style}_t3`,
              clipIndex: 9,
              text: style === 'monster_trio' ? 'TOO\nSLOW' : p.quote1,
              style: (style === 'big_three' ? 'chrome_impact' : 'scene_ink') as TextOverlay['style'],
              anim: 'pop' as const,
              tone: (style === 'big_three' ? 'gold' : 'white') as TextOverlay['tone'],
              blendMode: (style === 'big_three' ? 'normal' : 'multiply') as TextOverlay['blendMode'],
              chromatic: true,
              tiltDeg: style === 'big_three' ? 0 : -5,
              positionX: style === 'big_three' ? 0.5 : 0.27,
              positionY: style === 'big_three' ? 0.5 : 0.36,
              delayIn: 0.22,
              tailPad: 0.04,
            },
          ]),
    {
      id: `${style}_t4`,
      clipIndex: 17,
      text: p.act2Title,
      subtext: 'ACT II',
      style: 'character_title',
      anim: 'pop',
      tone: 'white',
      positionY: 0.5,
      delayIn: 0.04,
      tailPad: 0.02,
    },
    {
      id: `${style}_t5`,
      clipIndex: 18,
      text: p.bgWord,
      style: 'bg_giant_name',
      anim: 'pop',
      tone: style === 'like_him' ? 'white' : 'crimson',
      blendMode: 'screen',
      positionY: 0.5,
      delayIn: 0.24,
      tailPad: 0.04,
    },
    {
      id: `${style}_t6`,
      clipIndex: 21,
      text: p.quote2,
      style: style === 'like_him' ? 'echo_serif' : style === 'big_three' ? 'chrome_impact' : 'thin_glow',
      anim: 'pop',
      tone: style === 'big_three' ? 'gold' : 'white',
      blendMode: style === 'big_three' ? 'normal' : 'screen',
      chromatic: true,
      positionX: style === 'big_three' ? 0.5 : 0.72,
      positionY: style === 'big_three' ? 0.5 : 0.74,
      delayIn: 0.18,
      tailPad: 0.04,
    },
    {
      id: `${style}_t7`,
      clipIndex: climaxIdx,
      text: p.climaxWord,
      style: style === 'big_three' ? 'chrome_impact' : 'technique',
      anim: 'pop',
      tone: style === 'edgerunners' ? 'cyan' : 'gold',
      positionY: 0.78,
      delayIn: 0.28,
      tailPad: 0.04,
    },
    ...(style === 'big_three'
      ? [
          // Reference 2 (1:06 "Sorry Grimmjow.."): calm whispered glowing italic line right before the outro!
          {
            id: `${style}_whisper`,
            clipIndex: outroIdx - 1,
            text: 'Forgive me, Sasuke...',
            style: 'clean_dialogue' as const,
            anim: 'fade' as const,
            tone: 'white' as const,
            positionY: 0.54,
            delayIn: 0.22,
            tailPad: 0.06,
          },
        ]
      : []),
    {
      id: `${style}_outro`,
      clipIndex: outroIdx,
      text: 'XADER',
      subtext: '@tiktok · @instagram · @youtube',
      style: 'outro_card',
      anim: 'fade',
      tone: 'white',
      avatarUrl: DEFAULT_AVATAR_URL,
      positionY: 0.5,
      delayIn: 0.16,
      tailPad: 0,
    },
  ];

  return {
    name: p.name,
    theme: p.theme,
    desiredLength: 28,
    clips,
    texts,
    audio: {
      mediaId: audio ? audio.id : null,
      startOffset: AUDIO_DROP_OFFSET,
      volume: 1.0,
      fadeIn: 0.05,
      fadeOut: 0.9,
      muted: false,
    },
    grade: { ...GRADE_PRESETS[style].grade },
    creatorName: 'XADER',
    socialHandles: '@tiktok · @instagram · @youtube',
    avatarUrl: DEFAULT_AVATAR_URL,
  };
}

export function buildDefaultProject(media: MediaAsset[]): ProjectData {
  return buildProjectForStyle(media, 'monster_trio');
}
