import type {
  CaptionKeyframe,
  CaptionTrack,
  ClipTiming,
  TextOverlay,
  TextStyle,
  TextTone,
} from '../types';

export type CanonicalCaptionStyle = CaptionTrack['style'];

export function mapToCanonicalStyle(style: TextStyle): CanonicalCaptionStyle {
  switch (style) {
    case 'lyric_box':
    case 'floating_lyric':
    case 'stacked_dialogue':
    case 'thin_glow':
    case 'scene_ink':
      return 'lyric_box';
    case 'impact':
    case 'echo_serif':
    case 'power_3d':
    case 'chrome_impact':
      return 'impact';
    case 'character_title':
    case 'quote_title':
    case 'hero_title':
      return 'character_title';
    case 'technique':
      return 'technique';
    case 'retro_pixel':
      return 'retro_pixel';
    case 'punch_quote':
      return 'punch_quote';
    case 'bg_giant_name':
      return 'bg_giant_name';
    case 'watermark':
      return 'watermark';
    case 'clean_dialogue':
      return 'clean_dialogue';
    case 'outro_card':
      return 'outro';
    default:
      return 'lyric_box';
  }
}

/**
 * Mandatory keyframe recipes matching the specification strictly:
 * - No flying from edges, no bouncing, no wobbling, no idle breathing (except outro CTA).
 * - Interpolate with ease-out cubic, HOLD constant after last keyframe, hard cut exit (except outro).
 */
export function buildKeyframesForStyle(
  style: CanonicalCaptionStyle,
  fps = 30
): CaptionKeyframe[] {
  const f = (n30: number) => Math.max(0, Math.round((n30 * fps) / 30));

  switch (style) {
    case 'impact':
      // Frame 0: scale=160, opacity=255, blur=12, shake_x=0, rgb_split=6
      // Frame +3: scale=108, opacity=255, blur=0, shake_x=+6, rgb_split=3
      // Frame +6: scale=100, opacity=255, blur=0, shake_x=-4, rgb_split=0
      // Frame +9: scale=100, opacity=255, blur=0, shake_x=0, rgb_split=0
      return [
        { frame_offset: 0, scale: 160, opacity: 255, blur: 12, shake_x: 0, rotation: -1.5, rgb_split: 6 },
        { frame_offset: f(3), scale: 108, opacity: 255, blur: 0, shake_x: 6, rotation: 0, rgb_split: 3 },
        { frame_offset: f(6), scale: 100, opacity: 255, blur: 0, shake_x: -4, rotation: 0, rgb_split: 0 },
        { frame_offset: f(9), scale: 100, opacity: 255, blur: 0, shake_x: 0, rotation: 0, rgb_split: 0 },
      ];

    case 'character_title':
      // Frame 0: scale=115, opacity=0, blur=10, tracking=300
      // Frame +4: scale=100, opacity=255, blur=0, tracking=200 (then static hold)
      return [
        { frame_offset: 0, scale: 115, opacity: 0, blur: 10, tracking: 300 },
        { frame_offset: f(4), scale: 100, opacity: 255, blur: 0, tracking: 200 },
      ];

    case 'technique':
      // Frame 0: scale_x=60, opacity=0, blur=20
      // Frame +4: scale_x=110, opacity=255, blur=2
      // Frame +7: scale_x=100, opacity=255, blur=0
      return [
        { frame_offset: 0, scale: 100, scale_x: 60, opacity: 0, blur: 20 },
        { frame_offset: f(4), scale: 100, scale_x: 110, opacity: 255, blur: 2 },
        { frame_offset: f(7), scale: 100, scale_x: 100, opacity: 255, blur: 0 },
      ];

    case 'retro_pixel':
      // Pop-in 130->105->100 in 5 frames + 2px vertical jitter + brief RGB split
      return [
        { frame_offset: 0, scale: 130, opacity: 255, blur: 4, shake_y: 2, rgb_split: 4 },
        { frame_offset: f(2), scale: 105, opacity: 255, blur: 0, shake_y: -2, rgb_split: 2 },
        { frame_offset: f(5), scale: 100, opacity: 255, blur: 0, shake_y: 0, rgb_split: 0 },
      ];

    case 'punch_quote':
      // Rapid 80 -> 105 -> 100 over 6 frames
      return [
        { frame_offset: 0, scale: 80, opacity: 0, blur: 8 },
        { frame_offset: f(3), scale: 105, opacity: 255, blur: 0 },
        { frame_offset: f(6), scale: 100, opacity: 255, blur: 0 },
      ];

    case 'bg_giant_name':
      // Transparent outline giant letters, slow push-in 100 -> 105
      return [
        { frame_offset: 0, scale: 100, opacity: 210, blur: 0 },
        { frame_offset: f(24), scale: 105, opacity: 210, blur: 0 },
      ];

    case 'watermark':
      // Sharp scale-down 120 -> 100 in 5 frames with tiny RGB shift
      return [
        { frame_offset: 0, scale: 120, opacity: 190, blur: 4, rgb_split: 3 },
        { frame_offset: f(5), scale: 100, opacity: 190, blur: 0, rgb_split: 0 },
      ];

    case 'clean_dialogue':
      return [
        { frame_offset: 0, scale: 100, opacity: 0, blur: 2 },
        { frame_offset: f(6), scale: 100, opacity: 255, blur: 0 },
      ];

    case 'outro':
      return [
        { frame_offset: 0, scale: 96, opacity: 0, blur: 6 },
        { frame_offset: f(12), scale: 100, opacity: 255, blur: 0 },
      ];

    case 'lyric_box':
    default:
      // Frame 0: scale=130, opacity=0, blur=8
      // Frame +2: scale=105, opacity=255, blur=0
      // Frame +5: scale=100, opacity=255, blur=0
      return [
        { frame_offset: 0, scale: 130, opacity: 0, blur: 8 },
        { frame_offset: f(2), scale: 105, opacity: 255, blur: 0 },
        { frame_offset: f(5), scale: 100, opacity: 255, blur: 0 },
      ];
  }
}

/**
 * Generates formal captions.json tracks from project TextOverlays, strictly enforcing:
 * 1) Every caption has an explicit keyframe track
 * 2) start_frame >= clip.settledFrame (NEVER starts on transition blur/flash frames!)
 */
export function buildCaptionTracks(
  overlays: TextOverlay[],
  timings: ClipTiming[],
  totalDuration: number,
  fps = 30
): CaptionTrack[] {
  const totalFrames = Math.max(1, Math.round(totalDuration * fps));
  const tracks: CaptionTrack[] = [];

  overlays.forEach((ov, idx) => {
    const style = mapToCanonicalStyle(ov.style);
    const clipTiming = timings[Math.min(timings.length - 1, Math.max(0, ov.clipIndex))];
    if (!clipTiming) return;

    // Determine exact start frame (either whisper timestamp or clip-anchored), ALWAYS >= settledFrame!
    const rawStartFrame =
      typeof ov.startFrame === 'number' && Number.isFinite(ov.startFrame)
        ? Math.round(ov.startFrame)
        : Math.round((clipTiming.start + Math.max(0, ov.delayIn || 0)) * fps);

    // Find which clip owns rawStartFrame so we enforce its settledFrame
    const ownerClip =
      timings.find((t) => rawStartFrame >= t.startFrame && rawStartFrame < t.endFrame) || clipTiming;

    const minSafeFrame = ownerClip.settledFrame;
    const startFrame = Math.max(minSafeFrame, Math.min(totalFrames - 6, rawStartFrame));

    const rawEndFrame =
      typeof ov.endFrame === 'number' && Number.isFinite(ov.endFrame)
        ? Math.round(ov.endFrame)
        : Math.round((clipTiming.end - Math.max(0, ov.tailPad || 0)) * fps);

    const endFrame = Math.max(startFrame + Math.max(6, Math.round(0.22 * fps)), Math.min(totalFrames, rawEndFrame));

    const keyframes =
      Array.isArray(ov.keyframes) && ov.keyframes.length >= 2
        ? ov.keyframes
        : buildKeyframesForStyle(style, fps);

    tracks.push({
      caption_id: idx + 1,
      text: ov.text,
      subtext: ov.subtext,
      start_frame: startFrame,
      end_frame: endFrame,
      whisper_start_frame:
        typeof ov.whisperStartFrame === 'number' ? ov.whisperStartFrame : startFrame,
      clip_index: ownerClip.index,
      style,
      tone: ov.tone || 'white',
      position_y: Number((ov.positionY ?? 0.5).toFixed(3)),
      keyframes,
    });
  });

  return tracks;
}

function fmtAssTime(sec: number): string {
  const safe = Math.max(0, sec);
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const cs = Math.min(99, Math.round((s - Math.floor(s)) * 100));
  const wholeS = Math.floor(s);
  return `${h}:${String(m).padStart(2, '0')}:${String(wholeS).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, '\\N');
}

function toneToAssBgr(tone?: TextTone): string {
  switch (tone) {
    case 'crimson':
      return '&H003B3BFF&'; // vivid anime red (BBGGRR)
    case 'cyan':
      return '&H00FCE038&'; // electric cyan
    case 'gold':
      return '&H0048C8FF&'; // warm shonen gold
    default:
      return '&H00FFFFFF&';
  }
}

/**
 * Compiles captions.json keyframe tracks into a real Advanced SubStation Alpha (ASS) subtitle file
 * for FFmpeg's libass engine (`ass=...`).
 * Note: 'outro' cards are rendered via the circular-avatar outro plate on the final black segment.
 */
export function compileCaptionsToAss(
  tracks: CaptionTrack[],
  width: number,
  height: number,
  fps = 30
): string {
  // Always ensure main caption height >= 5% of frame height (e.g. >= 54px at 1080p!)
  const minFont = Math.max(38, Math.round(height * 0.056));
  const impactFont = Math.round(height * 0.115);
  const titleFont = Math.round(height * 0.082);
  const techFont = Math.round(height * 0.092);
  const bgGiantFont = Math.round(height * 0.24);
  const cleanFont = Math.round(height * 0.054);
  const bordMain = Math.max(3, Math.round(height * 0.0065)); // ~7px at 1080p

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
ScaledBorderAndShadow: yes
WrapStyle: 2

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: LyricBox,DejaVu Sans,${Math.round(minFont * 1.18)},&H00FFFFFF,&H00FFFFFF,&H00000000,&H90000000,-1,0,0,0,100,100,2,0,1,${bordMain},3,5,40,40,40,1
Style: Impact,DejaVu Sans,${impactFont},&H00FFFFFF,&H00FFFFFF,&H00000000,&H70000000,-1,0,0,0,100,100,3,0,1,${Math.round(bordMain * 1.2)},4,5,40,40,40,1
Style: CharacterTitle,DejaVu Serif,${titleFont},&H00FFFFFF,&H00FFFFFF,&H00000000,&H55000000,-1,0,0,0,100,100,14,0,1,2,3,5,40,40,40,1
Style: Technique,DejaVu Serif,${techFont},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,-1,0,0,100,100,4,0,1,${Math.round(bordMain * 1.1)},3,5,40,40,40,1
Style: RetroPixel,DejaVu Sans Mono,${Math.round(minFont * 1.1)},&H00FFFFFF,&H00FFFFFF,&H00000000,&H88000000,-1,0,0,0,100,100,2,0,1,${Math.round(bordMain * 0.85)},3,5,40,40,40,1
Style: PunchQuote,DejaVu Sans,${Math.round(minFont * 1.25)},&H00FFFFFF,&H00FFFFFF,&H00000000,&H65000000,-1,-1,0,0,110,100,4,0,1,${bordMain},3,5,40,40,40,1
Style: BgGiant,DejaVu Sans,${bgGiantFont},&HFF000000,&HFF000000,&H38FFFFFF,&HFF000000,-1,0,0,0,105,105,8,0,1,${Math.max(4, Math.round(height * 0.005))},0,5,10,10,10,1
Style: Watermark,DejaVu Sans,${Math.round(height * 0.042)},&H45FFFFFF,&H45FFFFFF,&H45000000,&HFF000000,-1,0,0,0,100,100,3,0,1,3,0,5,24,24,24,1
Style: CleanDialogue,DejaVu Sans,${cleanFont},&H00FFFFFF,&H00FFFFFF,&H60000000,&H60000000,0,0,0,0,100,100,1,0,1,2,2,5,40,40,40,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const events: string[] = [];

  for (const tr of tracks) {
    if (tr.style === 'outro') continue; // Outro card rendered cleanly on black ending card with circular avatar
    const startSec = tr.start_frame / fps;
    const endSec = tr.end_frame / fps;
    if (endSec - startSec < 0.06) continue;

    const cx = Math.round(width / 2);
    const cy = Math.round(height * Math.max(0.14, Math.min(0.88, tr.position_y || 0.5)));
    const escapedText = escapeAssText(
      tr.style === 'clean_dialogue'
        ? tr.text
        : tr.style === 'punch_quote' && !tr.text.startsWith('"')
          ? `"${tr.text.toUpperCase()}"`
          : tr.text.toUpperCase()
    );

    const styleNameMap: Record<Exclude<CanonicalCaptionStyle, 'outro'>, string> = {
      lyric_box: 'LyricBox',
      impact: 'Impact',
      character_title: 'CharacterTitle',
      technique: 'Technique',
      retro_pixel: 'RetroPixel',
      punch_quote: 'PunchQuote',
      bg_giant_name: 'BgGiant',
      watermark: 'Watermark',
      clean_dialogue: 'CleanDialogue',
    };
    const assStyle = styleNameMap[tr.style];
    const layer = tr.style === 'bg_giant_name' ? 0 : tr.style === 'watermark' ? 1 : 2;
    const kfs = tr.keyframes && tr.keyframes.length > 0 ? tr.keyframes : buildKeyframesForStyle(tr.style, fps);
    const k0 = kfs[0];

    const primaryColor =
      tr.style === 'bg_giant_name'
        ? ''
        : tr.tone && tr.tone !== 'white'
          ? `\\1c${toneToAssBgr(tr.tone)}`
          : '';

    // Check if keyframes include discrete shake/RGB split steps (impact / retro_pixel / watermark)
    const hasShakeOrRgb = kfs.some((k) => (k.shake_x || 0) !== 0 || (k.shake_y || 0) !== 0 || (k.rgb_split || 0) !== 0);

    if (hasShakeOrRgb && kfs.length >= 2) {
      // Emit exact frame-stepped ASS slices for the burst phase (0..lastKf), then clean static hold until end_frame!
      for (let i = 0; i < kfs.length; i++) {
        const cur = kfs[i];
        const next = kfs[i + 1];
        const segStart = startSec + cur.frame_offset / fps;
        const segEnd = next ? Math.min(endSec, startSec + next.frame_offset / fps) : endSec;
        if (segEnd <= segStart) continue;

        const durMs = Math.max(16, Math.round((segEnd - segStart) * 1000));
        const sx0 = Math.round(cur.scale_x ?? cur.scale ?? 100);
        const sy0 = Math.round(cur.scale ?? 100);
        const sx1 = next ? Math.round(next.scale_x ?? next.scale ?? sx0) : sx0;
        const sy1 = next ? Math.round(next.scale ?? sy0) : sy0;
        const blur0 = Math.round((cur.blur || 0) * (height / 1080));
        const blur1 = next ? Math.round((next.blur || 0) * (height / 1080)) : blur0;
        const alpha0 = Math.max(0, Math.min(255, 255 - (cur.opacity ?? 255)));
        const alpha1 = next ? Math.max(0, Math.min(255, 255 - (next.opacity ?? 255))) : alpha0;
        const dx = Math.round((cur.shake_x || 0) * (width / 1920));
        const dy = Math.round((cur.shake_y || 0) * (height / 1080));
        const rot = cur.rotation ? `\\frz${(-cur.rotation).toFixed(1)}` : '';

        const transformTag =
          next && (sx0 !== sx1 || sy0 !== sy1 || blur0 !== blur1 || alpha0 !== alpha1)
            ? `\\t(0,${durMs},0.45,\\fscx${sx1}\\fscy${sy1}\\blur${blur1}\\alpha&H${alpha1.toString(16).padStart(2, '0').toUpperCase()}&)`
            : '';

        const rgb = Math.round((cur.rgb_split || 0) * (width / 1920));
        if (rgb > 0) {
          // Red & Cyan split channels ONLY during impact frames (decays to 0!)
          const redTags = `{\\an5\\pos(${cx + dx + rgb},${cy + dy})\\1c&H002222FF&\\3c&H00000000&\\alpha&H66&\\fscx${sx0}\\fscy${sy0}\\blur${Math.max(1, blur0)}${rot}}`;
          const cyanTags = `{\\an5\\pos(${cx + dx - rgb},${cy + dy})\\1c&H00FFEE22&\\3c&H00000000&\\alpha&H66&\\fscx${sx0}\\fscy${sy0}\\blur${Math.max(1, blur0)}${rot}}`;
          events.push(`Dialogue: ${layer},${fmtAssTime(segStart)},${fmtAssTime(segEnd)},${assStyle},,0,0,0,,${redTags}${escapedText}`);
          events.push(`Dialogue: ${layer},${fmtAssTime(segStart)},${fmtAssTime(segEnd)},${assStyle},,0,0,0,,${cyanTags}${escapedText}`);
        }

        const baseTags = `{\\an5\\pos(${cx + dx},${cy + dy})${primaryColor}\\alpha&H${alpha0.toString(16).padStart(2, '0').toUpperCase()}&\\fscx${sx0}\\fscy${sy0}\\blur${blur0}${rot}${transformTag}}`;
        events.push(`Dialogue: ${layer + 1},${fmtAssTime(segStart)},${fmtAssTime(segEnd)},${assStyle},,0,0,0,,${baseTags}${escapedText}`);
      }
    } else {
      // Single dialogue event with chained \t() ease-out transforms, holding static until hard-cut end_frame!
      const sx0 = Math.round(k0.scale_x ?? k0.scale ?? 100);
      const sy0 = Math.round(k0.scale ?? 100);
      const blur0 = Math.round((k0.blur || 0) * (height / 1080));
      const alpha0 = Math.max(0, Math.min(255, 255 - (k0.opacity ?? 255)));
      const fsp0 = typeof k0.tracking === 'number' ? `\\fsp${Math.round((k0.tracking / 14) * (height / 1080))}` : '';

      const tBlocks: string[] = [];
      for (let i = 1; i < kfs.length; i++) {
        const prev = kfs[i - 1];
        const cur = kfs[i];
        const t1 = Math.round((prev.frame_offset / fps) * 1000);
        const t2 = Math.max(t1 + 16, Math.round((cur.frame_offset / fps) * 1000));
        const sx = Math.round(cur.scale_x ?? cur.scale ?? 100);
        const sy = Math.round(cur.scale ?? 100);
        const blur = Math.round((cur.blur || 0) * (height / 1080));
        const alpha = Math.max(0, Math.min(255, 255 - (cur.opacity ?? 255)));
        const fsp = typeof cur.tracking === 'number' ? `\\fsp${Math.round((cur.tracking / 14) * (height / 1080))}` : '';
        // accel=0.45 gives cubic ease-out!
        tBlocks.push(
          `\\t(${t1},${t2},0.45,\\fscx${sx}\\fscy${sy}\\blur${blur}\\alpha&H${alpha.toString(16).padStart(2, '0').toUpperCase()}&${fsp})`
        );
      }

      const tags = `{\\an5\\pos(${cx},${cy})${primaryColor}\\alpha&H${alpha0.toString(16).padStart(2, '0').toUpperCase()}&\\fscx${sx0}\\fscy${sy0}\\blur${blur0}${fsp0}${tBlocks.join('')}}`;
      events.push(`Dialogue: ${layer},${fmtAssTime(startSec)},${fmtAssTime(endSec)},${assStyle},,0,0,0,,${tags}${escapedText}`);
    }
  }

  return header + events.join('\n') + '\n';
}
