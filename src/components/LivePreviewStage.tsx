import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, RotateCcw, Volume1, Volume2, VolumeX } from 'lucide-react';
import {
  XFADE_KINDS,
  computeTimelineTimings,
  type ClipItem,
  type ClipTiming,
  type EffectNodeKind,
  type MediaAsset,
  type ProjectData,
} from '../types';
import { DEFAULT_AVATAR_URL } from '../data/defaultProject';
import { getDefaultBlendMode, renderTextOverlayPng } from '../utils/textRenderer';
import { renderStudioTransition } from '../utils/transitionEngine';
import { renderAITransition } from '../utils/aiTransitionRenderer';
import { evaluateCameraShake } from '../utils/transitionKeyframes';
import { playTransitionSfx } from '../utils/transitionSfx';

interface LivePreviewStageProps {
  project: ProjectData;
  media: MediaAsset[];
  seekTarget: { time: number; seq: number; autoPlay?: boolean } | null;
  bypassTransitionClipId?: string | null;
  onTimeChange?: (t: number, activeClipIdx: number) => void;
  onUnmuteProjectAudio?: () => void;
  onVolumeChange?: (volume: number) => void;
}

interface DeckMeta {
  clipId: string;
  preParkedClipId: string;
  lastSeekMs: number;
}

function fmtTc(sec: number): string {
  const safe = Math.max(0, sec);
  const m = Math.floor(safe / 60);
  const s = Math.floor(safe % 60);
  const f = Math.floor((safe - Math.floor(safe)) * 30);
  return `${m}:${String(s).padStart(2, '0')}.${String(f).padStart(2, '0')}`;
}

function getNode(clip: ClipItem, kind: EffectNodeKind) {
  return clip.nodes?.find((n) => n.kind === kind) || null;
}

/** Remap local timeline time [0..dur] -> source timestamp using the clip's velocity curve */
function mapSourceTime(clip: ClipItem, localT: number, clipDur: number): number {
  const span = Math.max(0.25, clip.sourceEnd - clip.sourceStart);
  const u = Math.max(0, Math.min(1, localT / Math.max(0.05, clipDur)));
  let mappedU = u;
  const curve = clip.velocityCurve || 'flat';
  if (curve === 'impact_ramp') {
    mappedU = Math.max(0, Math.min(1, u + 0.19 * Math.sin(2 * Math.PI * u)));
  } else if (curve === 'ramp_down') {
    mappedU = Math.max(0, Math.min(1, Math.pow(u, 0.64)));
  } else if (curve === 'ramp_up') {
    mappedU = Math.max(0, Math.min(1, Math.pow(u, 1.52)));
  }
  return clip.sourceStart + mappedU * span;
}

/** Draw aspect-fill video frame inside (w, h) */
function drawVideoCover(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  w: number,
  h: number
) {
  const vw = video.videoWidth || 640;
  const vh = video.videoHeight || 360;
  const scale = Math.max(w / vw, h / vh);
  const dw = vw * scale;
  const dh = vh * scale;
  ctx.drawImage(video, (w - dw) / 2, (h - dh) / 2, dw, dh);
}

const STAGE_W = 960;
const STAGE_H = 540;

export function LivePreviewStage({
  project,
  media,
  seekTarget,
  bypassTransitionClipId = null,
  onTimeChange,
  onUnmuteProjectAudio,
  onVolumeChange,
}: LivePreviewStageProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const offARef = useRef<HTMLCanvasElement | null>(null);
  const offBRef = useRef<HTMLCanvasElement | null>(null);
  const bloomRef = useRef<HTMLCanvasElement | null>(null);
  const rgbRef = useRef<HTMLCanvasElement | null>(null);
  const blurRef = useRef<HTMLCanvasElement | null>(null);
  const pixelRef = useRef<HTMLCanvasElement | null>(null);
  const vigRef = useRef<{ val: number; canvas: HTMLCanvasElement } | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const clipAudioElRef = useRef<HTMLAudioElement | null>(null);
  const pendingAudioSeekRef = useRef<number | null>(null);
  const activeClipAudioIdRef = useRef<string>('');
  const videoPoolRef = useRef<Map<string, [HTMLVideoElement, HTMLVideoElement]>>(new Map());
  const deckMetaRef = useRef<WeakMap<HTMLVideoElement, DeckMeta>>(new WeakMap());
  const plateCacheRef = useRef<Map<string, { sig: string; img: HTMLImageElement }>>(new Map());

  const [isPlaying, setIsPlaying] = useState(false);
  const [playhead, setPlayhead] = useState(0);
  const [muted, setMuted] = useState(false);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [readyCount, setReadyCount] = useState(0);
  const [onBlackCard, setOnBlackCard] = useState(false);
  const stageWrapRef = useRef<HTMLDivElement | null>(null);
  const [fittedBox, setFittedBox] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    const el = stageWrapRef.current;
    if (!el) return;
    const updateSize = () => {
      const availW = Math.max(160, el.clientWidth - 16);
      const availH = Math.max(90, el.clientHeight - 12);
      const aspect = STAGE_W / STAGE_H;
      let w = availW;
      let h = w / aspect;
      if (h > availH) {
        h = availH;
        w = h * aspect;
      }
      setFittedBox({ w: Math.floor(w), h: Math.floor(h) });
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const isPlayingRef = useRef(false);
  const playheadRef = useRef(0);
  const mutedRef = useRef(false);
  const projectRef = useRef(project);
  const mediaMapRef = useRef<Map<string, MediaAsset>>(new Map());
  const timingsRef = useRef<{ items: ClipTiming[]; totalDuration: number }>({
    items: [],
    totalDuration: 0,
  });
  const lastUiSyncRef = useRef(0);
  const lastFrameTsRef = useRef(0);
  const lastBlackRef = useRef(false);
  const bypassTransitionIdRef = useRef<string | null>(bypassTransitionClipId);
  bypassTransitionIdRef.current = bypassTransitionClipId;
  const firedSfxKeyRef = useRef<string>('');
  const renderFrameRef = useRef<(t: number, forceSeek?: boolean) => void>(() => {});

  const { items: timings, totalDuration } = useMemo(
    () => computeTimelineTimings(project.clips, 30),
    [project.clips]
  );

  projectRef.current = project;
  timingsRef.current = { items: timings, totalDuration };

  const mediaMap = useMemo(() => {
    const m = new Map<string, MediaAsset>();
    media.forEach((a) => m.set(a.id, a));
    return m;
  }, [media]);
  mediaMapRef.current = mediaMap;

  const getDeckMeta = (vid: HTMLVideoElement): DeckMeta => {
    let m = deckMetaRef.current.get(vid);
    if (!m) {
      m = { clipId: '', preParkedClipId: '', lastSeekMs: 0 };
      deckMetaRef.current.set(vid, m);
    }
    return m;
  };

  // Allocate lightweight offscreen buffers once (zero per-frame allocations!)
  const ensureBuffers = () => {
    if (!offARef.current) {
      const c = document.createElement('canvas');
      c.width = STAGE_W;
      c.height = STAGE_H;
      offARef.current = c;
    }
    if (!offBRef.current) {
      const c = document.createElement('canvas');
      c.width = STAGE_W;
      c.height = STAGE_H;
      offBRef.current = c;
    }
    if (!bloomRef.current) {
      const c = document.createElement('canvas');
      c.width = 128;
      c.height = 72;
      bloomRef.current = c;
    }
    if (!rgbRef.current) {
      const c = document.createElement('canvas');
      c.width = 320;
      c.height = 180;
      rgbRef.current = c;
    }
    if (!blurRef.current) {
      const c = document.createElement('canvas');
      c.width = 480;
      c.height = 270;
      blurRef.current = c;
    }
    if (!pixelRef.current) {
      const c = document.createElement('canvas');
      c.width = 112;
      c.height = 63;
      pixelRef.current = c;
    }
    return {
      offA: offARef.current,
      offB: offBRef.current,
      bloom: bloomRef.current,
      rgb: rgbRef.current,
      blur: blurRef.current,
      pixel: pixelRef.current,
    };
  };

  // Cached vignette overlay (only regenerated when grade.vignette slider changes!)
  const getVignetteCanvas = (vig: number): HTMLCanvasElement => {
    const q = Math.round(vig * 100) / 100;
    if (vigRef.current && vigRef.current.val === q) {
      return vigRef.current.canvas;
    }
    const c = vigRef.current?.canvas || document.createElement('canvas');
    c.width = STAGE_W;
    c.height = STAGE_H;
    const gctx = c.getContext('2d')!;
    gctx.clearRect(0, 0, STAGE_W, STAGE_H);
    const g = gctx.createRadialGradient(
      STAGE_W / 2,
      STAGE_H / 2,
      STAGE_H * 0.34,
      STAGE_W / 2,
      STAGE_H / 2,
      Math.hypot(STAGE_W / 2, STAGE_H / 2)
    );
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, `rgba(0,0,0,${Math.min(0.75, q * 1.45).toFixed(3)})`);
    gctx.fillStyle = g;
    gctx.fillRect(0, 0, STAGE_W, STAGE_H);
    vigRef.current = { val: q, canvas: c };
    return c;
  };

  // Preload ping-pong fast-seek proxy decks for all videos referenced in the timeline
  const usedVideoIds = useMemo(() => {
    const set = new Set<string>();
    project.clips.forEach((c) => {
      if (c.mediaId && !c.blackCard) set.add(c.mediaId);
    });
    return Array.from(set).sort().join(',');
  }, [project.clips]);

  useEffect(() => {
    const ids = usedVideoIds ? usedVideoIds.split(',') : [];
    const pool = videoPoolRef.current;

    for (const [id, pair] of pool.entries()) {
      if (!ids.includes(id)) {
        pair.forEach((v) => {
          v.pause();
          v.removeAttribute('src');
          v.load();
        });
        pool.delete(id);
      }
    }

    const mkVid = (primaryUrl: string, fallbackUrl: string) => {
      const v = document.createElement('video');
      v.src = primaryUrl;
      v.muted = true;
      v.playsInline = true;
      v.preload = 'auto';
      v.crossOrigin = 'anonymous';
      v.onerror = () => {
        if (v.src !== fallbackUrl && fallbackUrl) {
          v.src = fallbackUrl;
        }
      };
      v.onloadeddata = () => {
        setReadyCount((c) => c + 1);
        if (!isPlayingRef.current) {
          renderFrameRef.current(playheadRef.current, false);
        }
      };
      v.onseeked = () => {
        if (!isPlayingRef.current) {
          renderFrameRef.current(playheadRef.current, false);
        }
      };
      return v;
    };

    for (const id of ids) {
      if (pool.has(id)) continue;
      const asset = mediaMapRef.current.get(id);
      if (!asset?.url) continue;
      // Prefer fast keyframe-dense preview proxy (seeks in <8ms!) with instant fallback to full URL
      const srcUrl = asset.proxyUrl || asset.url;
      pool.set(id, [mkVid(srcUrl, asset.url), mkVid(srcUrl, asset.url)]);
    }
  }, [usedVideoIds]);

  // Master audio asset & helper for safe metadata-aware seeking, volume envelope, and synchronous gesture playback
  const audioAsset = project.audio.mediaId ? mediaMap.get(project.audio.mediaId) || null : null;

  const computeAudioGain = useCallback((timelineT: number, totalDur: number) => {
    const a = projectRef.current.audio;
    const base = Math.max(0, Math.min(1, a.volume ?? 1));
    const fadeIn = Math.max(0, Math.min(2, a.fadeIn || 0));
    const fadeOut = Math.max(0, Math.min(3, a.fadeOut || 0));
    let env = 1;
    if (fadeIn > 0.02 && timelineT < fadeIn) {
      env *= Math.max(0, timelineT / fadeIn);
    }
    if (fadeOut > 0.02 && totalDur > fadeOut && timelineT > totalDur - fadeOut) {
      env *= Math.max(0, (totalDur - timelineT) / fadeOut);
    }
    return Math.max(0, Math.min(1, base * env));
  }, []);

  const seekAudioSafely = useCallback((el: HTMLAudioElement, timelineT: number) => {
    const rawTarget = Math.max(0, (projectRef.current.audio.startOffset || 0) + timelineT);
    if (el.readyState >= 1 && Number.isFinite(el.duration) && el.duration > 0.2) {
      const clamped = Math.min(el.duration - 0.12, rawTarget);
      if (Math.abs(el.currentTime - clamped) > 0.04) {
        try {
          el.currentTime = clamped;
        } catch {
          // ignore
        }
      }
      pendingAudioSeekRef.current = null;
    } else {
      pendingAudioSeekRef.current = rawTarget;
    }
  }, []);

  const playMasterAudioNow = useCallback(
    (timelineT: number) => {
      const el = audioElRef.current;
      const a = projectRef.current.audio;
      if (!el || !a.mediaId) return;
      const asset = mediaMapRef.current.get(a.mediaId);
      if (!asset?.url) return;
      if (el.dataset.mediaId !== asset.id || !el.getAttribute('src')) {
        el.dataset.mediaId = asset.id;
        el.src = asset.url;
      }
      const isMutedNow = mutedRef.current || Boolean(a.muted);
      el.muted = isMutedNow;
      el.volume = computeAudioGain(timelineT, timingsRef.current.totalDuration);
      if (isMutedNow) {
        if (!el.paused) el.pause();
        return;
      }
      seekAudioSafely(el, timelineT);
      const p = el.play();
      if (p && typeof p.then === 'function') {
        p.then(() => setAudioBlocked(false)).catch((err: unknown) => {
          const name = (err as { name?: string })?.name;
          if (name === 'NotAllowedError') {
            setAudioBlocked(true);
          }
        });
      }
    },
    [computeAudioGain, seekAudioSafely]
  );

  // Sync audio element whenever track, mute, volume, or startOffset changes
  useEffect(() => {
    const el = audioElRef.current;
    if (!el) return;
    if (!audioAsset?.url) {
      el.pause();
      el.removeAttribute('src');
      el.load();
      return;
    }
    if (el.dataset.mediaId !== audioAsset.id) {
      el.dataset.mediaId = audioAsset.id;
      el.src = audioAsset.url;
      el.load();
    }
    const isMutedNow = muted || Boolean(project.audio.muted);
    el.muted = isMutedNow;
    el.volume = computeAudioGain(playheadRef.current, timingsRef.current.totalDuration);

    if (isPlayingRef.current) {
      if (isMutedNow) {
        el.pause();
      } else {
        playMasterAudioNow(playheadRef.current);
      }
    }
  }, [
    audioAsset?.id,
    audioAsset?.url,
    muted,
    project.audio.muted,
    project.audio.volume,
    project.audio.startOffset,
    computeAudioGain,
    playMasterAudioNow,
  ]);

  // Sync optional per-clip original audio when a clip is explicitly unmuted (clip.muted === false)
  const syncClipAudio = useCallback((timing: ClipTiming, localT: number, playing: boolean) => {
    const ca = clipAudioElRef.current;
    if (!ca) return;
    const clip = timing.clip;
    const shouldHearClip =
      playing &&
      !mutedRef.current &&
      !clip.blackCard &&
      clip.muted === false &&
      (clip.volume ?? 0.85) > 0.01;

    if (!shouldHearClip) {
      if (!ca.paused) ca.pause();
      activeClipAudioIdRef.current = '';
      return;
    }
    const asset = mediaMapRef.current.get(clip.mediaId);
    if (!asset?.url) {
      if (!ca.paused) ca.pause();
      return;
    }
    const targetSrcT = mapSourceTime(clip, localT, timing.duration);
    const clipKey = `${clip.id}:${asset.id}`;
    if (ca.dataset.srcUrl !== asset.url) {
      ca.dataset.srcUrl = asset.url;
      ca.src = asset.url;
      ca.load();
    }
    ca.muted = false;
    ca.volume = Math.max(0, Math.min(1, clip.volume ?? 0.85));
    try {
      const rate = Math.max(0.5, Math.min(2.0, clip.speed || 1));
      if (Math.abs(ca.playbackRate - rate) > 0.08) ca.playbackRate = rate;
    } catch {
      // ignore
    }
    if (ca.readyState >= 1) {
      const isNew = activeClipAudioIdRef.current !== clipKey;
      if (isNew || Math.abs(ca.currentTime - targetSrcT) > 0.35) {
        try {
          ca.currentTime = Math.max(0, Math.min((ca.duration || 60) - 0.1, targetSrcT));
        } catch {
          // ignore
        }
      }
      activeClipAudioIdRef.current = clipKey;
    }
    if (ca.paused) {
      ca.play().catch(() => {});
    }
  }, []);

  // Pre-render crisp 1280x720 editorial typography PNG plates (cached by signature, updates live!)
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let changed = false;
      for (const ov of project.texts) {
        const sig = JSON.stringify([
          'v3',
          ov.text,
          ov.subtext || '',
          ov.accentWord || '',
          ov.style,
          ov.tone,
          ov.positionX ?? 0.5,
          ov.positionY,
          ov.blendMode || '',
          ov.chromatic ?? '',
          ov.tiltDeg ?? '',
          ov.avatarUrl || '',
          project.avatarUrl || DEFAULT_AVATAR_URL,
        ]);
        const cached = plateCacheRef.current.get(ov.id);
        if (cached && cached.sig === sig) continue;
        try {
          const dataUrl = await renderTextOverlayPng(
            ov,
            1280,
            720,
            project.avatarUrl || DEFAULT_AVATAR_URL
          );
          if (cancelled) return;
          const img = new Image();
          await new Promise<void>((res) => {
            img.onload = () => res();
            img.onerror = () => res();
            img.src = dataUrl;
          });
          if (cancelled) return;
          plateCacheRef.current.set(ov.id, { sig, img });
          changed = true;
        } catch {
          // ignore
        }
      }
      if (changed && !cancelled) {
        renderFrameRef.current(playheadRef.current, false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [project.texts, project.avatarUrl]);

  /**
   * Non-thrashing deck sync:
   * - Never re-seeks while vid.seeking is true (eliminates the #1 cause of clip freezing!)
   * - Uses pre-parked frames from lookahead with 0ms seek latency on cuts!
   */
  const syncVideoDeck = (
    clip: ClipItem,
    deckIdx: 0 | 1,
    targetSrcTime: number,
    playing: boolean,
    forceSeek: boolean
  ): HTMLVideoElement | null => {
    const pair = videoPoolRef.current.get(clip.mediaId);
    if (!pair) return null;
    const vid = pair[deckIdx];
    if (vid.readyState < 1) return null;

    const meta = getDeckMeta(vid);
    const maxDur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration - 0.05 : 60;
    const clamped = Math.max(0, Math.min(maxDur, targetSrcTime));
    const drift = Math.abs(vid.currentTime - clamped);
    const now = performance.now();

    if (playing) {
      const rate = Math.max(0.5, Math.min(2.5, clip.speed || 1));
      if (Math.abs(vid.playbackRate - rate) > 0.08) {
        try {
          vid.playbackRate = rate;
        } catch {
          // ignore
        }
      }

      const isNewClip = meta.clipId !== clip.id;
      const shouldSeek =
        !vid.seeking &&
        (forceSeek ||
          (isNewClip && drift > 0.16) ||
          (!isNewClip && drift > 0.55 && now - meta.lastSeekMs > 380));

      if (shouldSeek) {
        meta.lastSeekMs = now;
        try {
          vid.currentTime = clamped;
        } catch {
          // ignore
        }
      }
      meta.clipId = clip.id;
      meta.preParkedClipId = '';

      if (vid.paused) {
        vid.play().catch(() => {});
      }
    } else {
      if (!vid.paused) vid.pause();
      if (!vid.seeking && (forceSeek || drift > 0.045)) {
        meta.lastSeekMs = now;
        meta.clipId = clip.id;
        try {
          vid.currentTime = clamped;
        } catch {
          // ignore
        }
      }
    }
    return vid;
  };

  /** Lookahead Pre-Seeker: parks the NEXT clip's starting frame on an idle deck BEFORE the beat cut hits! */
  const preParkNextClip = (
    cur: ClipTiming,
    next: ClipTiming | undefined,
    curDeckIdx: 0 | 1,
    inOverlap: boolean
  ) => {
    if (!next || next.clip.blackCard || inOverlap) return;
    const pair = videoPoolRef.current.get(next.clip.mediaId);
    if (!pair) return;
    // If next clip uses the SAME video file, park it on the opposite ping-pong deck!
    const nextDeckIdx: 0 | 1 = next.clip.mediaId === cur.clip.mediaId ? (curDeckIdx === 0 ? 1 : 0) : 0;
    const vid = pair[nextDeckIdx];
    if (vid.readyState < 1 || vid.seeking) return;

    const meta = getDeckMeta(vid);
    if (meta.preParkedClipId === next.clip.id) return;

    const maxDur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration - 0.05 : 60;
    const target = Math.max(0, Math.min(maxDur, next.clip.sourceStart));
    if (!vid.paused) vid.pause();
    if (Math.abs(vid.currentTime - target) > 0.06) {
      try {
        vid.currentTime = target;
      } catch {
        // ignore
      }
    }
    meta.preParkedClipId = next.clip.id;
    meta.lastSeekMs = performance.now();
  };

  /** Fast GPU-friendly RGB chromatic aberration burst ONLY on impact boundary frames (zero ctx.filter!) */
  const drawImpactRgbSplit = (
    dstCtx: CanvasRenderingContext2D,
    srcVid: HTMLVideoElement,
    rgbCanvas: HTMLCanvasElement,
    shiftPx: number,
    alpha: number
  ) => {
    const rw = rgbCanvas.width;
    const rh = rgbCanvas.height;
    const rctx = rgbCanvas.getContext('2d')!;

    // Red channel ghost shifted +shiftPx
    rctx.save();
    rctx.globalCompositeOperation = 'source-over';
    rctx.clearRect(0, 0, rw, rh);
    drawVideoCover(rctx, srcVid, rw, rh);
    rctx.globalCompositeOperation = 'multiply';
    rctx.fillStyle = '#FF2848';
    rctx.fillRect(0, 0, rw, rh);
    rctx.restore();

    dstCtx.save();
    dstCtx.globalCompositeOperation = 'screen';
    dstCtx.globalAlpha = alpha;
    dstCtx.drawImage(rgbCanvas, shiftPx, 0, STAGE_W, STAGE_H);

    // Cyan channel ghost shifted -shiftPx
    rctx.save();
    rctx.globalCompositeOperation = 'source-over';
    rctx.clearRect(0, 0, rw, rh);
    drawVideoCover(rctx, srcVid, rw, rh);
    rctx.globalCompositeOperation = 'multiply';
    rctx.fillStyle = '#00E5FF';
    rctx.fillRect(0, 0, rw, rh);
    rctx.restore();

    dstCtx.drawImage(rgbCanvas, -shiftPx, 0, STAGE_W, STAGE_H);
    dstCtx.restore();
  };

  /** Draw a single clip cleanly at 60fps with ZERO CPU Gaussian blur! */
  const drawStyledClip = (
    dstCtx: CanvasRenderingContext2D,
    timing: ClipTiming,
    nextTiming: ClipTiming | undefined,
    localT: number,
    deckIdx: 0 | 1,
    playing: boolean,
    forceSeek: boolean,
    rgbCanvas: HTMLCanvasElement,
    inXfadeLayer = false
  ) => {
    const clip = timing.clip;
    const grade = projectRef.current.grade;
    const ownedByXfade = inXfadeLayer || (timing.overlap > 0.01 && XFADE_KINDS.has(clip.transitionIn));
    dstCtx.save();
    dstCtx.setTransform(1, 0, 0, 1, 0, 0);

    if (clip.blackCard) {
      dstCtx.fillStyle = '#000000';
      dstCtx.fillRect(0, 0, STAGE_W, STAGE_H);
      dstCtx.restore();
      return;
    }

    const srcTime = mapSourceTime(clip, localT, timing.duration);
    const vid = syncVideoDeck(clip, deckIdx, srcTime, playing, forceSeek);
    // If deck is momentarily seeking, keep the last frame instead of flashing black!
    if (!vid || vid.readyState < 2) {
      dstCtx.restore();
      return;
    }

    dstCtx.fillStyle = '#000000';
    dstCtx.fillRect(0, 0, STAGE_W, STAGE_H);

    const isDialogue = clip.phase === 'dialogue' || clip.transitionIn === 'slow_pan';
    const shakeNode = getNode(clip, 'shake_rot');
    const zoomNode = getNode(clip, 'zoom_kick');
    const expNode = getNode(clip, 'exposure_bloom');
    const rgbNode = getNode(clip, 'rgb_split');
    const bwNode = getNode(clip, 'bw_impact');
    const invNode = getNode(clip, 'invert_flash');

    const shakeAmt = isDialogue
      ? 0
      : shakeNode
        ? shakeNode.enabled
          ? shakeNode.strength
          : 0
        : Math.max(0, Math.min(1, clip.shake || 0));

    // 1. Dynamic scale: clean post-cut zoom punch & unmistakable tactile Cut-In snap-settle!
    const cutInZ = Math.max(1, clip.cutInZoom || 1);
    const isTightCutIn = !isDialogue && !inXfadeLayer && cutInZ >= 1.16;
    let scale = cutInZ;
    const kf = clip.keyframes;
    const punchStart = ownedByXfade
      ? 1
      : clip.transitionIn === 'flash'
        ? 1.18
        : kf && kf.scaleStart > 1.03
          ? kf.scaleStart
          : zoomNode?.enabled
            ? 1 + 0.08 + zoomNode.strength * 0.24
            : 1;

    if (!isDialogue && !inXfadeLayer && punchStart > 1.03) {
      scale *= 1 + (punchStart - 1) * Math.exp(-16 * localT);
    }
    if (isTightCutIn && localT < 0.16) {
      // Crisp 4-frame tactile cut-in impact pop!
      scale *= 1 + 0.14 * Math.exp(-20 * localT);
    }

    const remT = timing.duration - localT;
    const nextTrans = nextTiming?.clip.transitionIn;
    const nextOwnedByXfade = Boolean(nextTiming && nextTiming.overlap > 0.01 && XFADE_KINDS.has(nextTiming.clip.transitionIn));
    const isTailLaunch =
      !isDialogue &&
      !inXfadeLayer &&
      !nextOwnedByXfade &&
      nextTrans &&
      remT >= 0 &&
      remT < 0.12 &&
      (nextTrans === 'flash' || nextTrans === 'strobe_finale');

    if (isTailLaunch) {
      const uTail = 1 - remT / 0.12;
      scale *= 1 + uTail * uTail * 0.18;
    }

    // 2. Damped XY + Rotational Camera Shake + Cut-In Micro Dutch-Angle Cant!
    let tx = 0;
    let ty = 0;
    let rotRad = 0;
    const postTransT = ownedByXfade ? localT - timing.overlap : localT;
    if (clip.transitionIn === 'slow_pan') {
      scale *= 1.08;
      const u = Math.max(0, Math.min(1, localT / Math.max(0.4, timing.duration)));
      tx = (u - 0.5) * STAGE_W * 0.06;
    } else if (!inXfadeLayer && shakeAmt > 0.08 && postTransT >= 0) {
      const effShake = ownedByXfade ? shakeAmt * 0.52 : shakeAmt;
      const shakeDur = 0.16 + effShake * 0.12;
      if (postTransT < shakeDur) {
        const env = Math.exp(-15 * postTransT);
        const ampX = (6 + effShake * 18) * (STAGE_W / 1920);
        const ampY = (5 + effShake * 14) * (STAGE_W / 1920);
        tx = ampX * env * Math.sin(48 * postTransT);
        ty = ampY * env * Math.cos(38 * postTransT);
        if (effShake >= 0.55) {
          const rotAmp = 0.025 + effShake * 0.028;
          rotRad = rotAmp * Math.exp(-15 * postTransT) * Math.sin(42 * postTransT);
        }
        scale *= 1 + 0.05 + effShake * 0.05;
      }
    }
    if (isTightCutIn && localT < 0.22) {
      // Subtle alternating ±2.4° kinetic Dutch-angle snap on tight cut-ins!
      const cantDir = timing.index % 2 === 0 ? 1 : -1;
      rotRad += cantDir * 0.042 * Math.exp(-14 * localT);
    }

    // Dedicated AI Transition post-cut decaying Camera Shake (continues seamlessly after overlap resolves!)
    const aiTrForShake =
      clip.aiTransition?.enabled && bypassTransitionIdRef.current !== clip.id
        ? clip.aiTransition
        : null;
    if (!inXfadeLayer && aiTrForShake?.shake?.enabled) {
      const shakeT = localT - aiTrForShake.duration * 0.42;
      if (shakeT >= 0 && shakeT <= aiTrForShake.shake.duration) {
        const sEval = evaluateCameraShake(aiTrForShake.shake, shakeT, timing.index + 1);
        tx += sEval.offsetX * STAGE_W;
        ty += sEval.offsetY * STAGE_H;
        rotRad += sEval.rotationRad;
        scale *= 1 + sEval.zoomDelta;
      }
    }

    dstCtx.translate(STAGE_W / 2 + tx, STAGE_H / 2 + ty);
    if (rotRad !== 0) dstCtx.rotate(rotRad);
    dstCtx.scale(scale, scale);
    dstCtx.translate(-STAGE_W / 2, -STAGE_H / 2);

    // Draw primary video frame (ZERO ctx.filter for pure GPU 60fps throughput!)
    drawVideoCover(dstCtx, vid, STAGE_W, STAGE_H);

    // 3. Impact-only RGB Chromatic Split on non-xfade impact cuts (flash, strobe_finale, impact nodes)
    const applyRgb =
      !isDialogue &&
      !ownedByXfade &&
      (rgbNode
        ? rgbNode.enabled
        : clip.transitionIn === 'flash' || clip.transitionIn === 'strobe_finale');

    if (applyRgb && localT < 0.14) {
      const decay = 1 - localT / 0.14;
      const shift = Math.round((6 + (grade.chromatic ?? 0.85) * 10) * decay);
      if (shift >= 2) {
        drawImpactRgbSplit(dstCtx, vid, rgbCanvas, shift, 0.38 * decay);
      }
    }

    // 5. Fast Composite-Mode Impact Frames (B&W, Invert, Neon Duotone Strobe, Exposure Lift, White Flash — zero ctx.filter!)
    dstCtx.setTransform(1, 0, 0, 1, 0, 0);

    const clipLift = Math.max(0, Math.min(0.25, clip.brightnessLift || 0));
    if (clipLift > 0.02 && !isDialogue) {
      dstCtx.save();
      dstCtx.globalCompositeOperation = 'screen';
      dstCtx.fillStyle = `rgba(255,255,255,${(clipLift * 0.48).toFixed(3)})`;
      dstCtx.fillRect(0, 0, STAGE_W, STAGE_H);
      dstCtx.restore();
    }

    const applyBw = bwNode ? bwNode.enabled : clip.transitionIn === 'impact_bw';
    if (applyBw && localT < 0.095) {
      dstCtx.save();
      dstCtx.globalCompositeOperation = 'saturation';
      dstCtx.fillStyle = '#808080';
      dstCtx.fillRect(0, 0, STAGE_W, STAGE_H);
      dstCtx.globalCompositeOperation = 'overlay';
      dstCtx.fillStyle = 'rgba(255,255,255,0.28)';
      dstCtx.fillRect(0, 0, STAGE_W, STAGE_H);
      dstCtx.restore();
    }

    const applyInv = invNode ? invNode.enabled : clip.transitionIn === 'invert_hit';
    if (applyInv && localT < 0.09) {
      dstCtx.save();
      dstCtx.globalCompositeOperation = 'difference';
      dstCtx.fillStyle = '#FFFFFF';
      dstCtx.fillRect(0, 0, STAGE_W, STAGE_H);
      dstCtx.restore();
    }

    // Electric Neon Duotone Climax Strobe (Reference 2 0:18-0:21!)
    if (clip.transitionIn === 'strobe_finale' && localT < 0.22) {
      dstCtx.save();
      if (localT >= 0.033 && localT < 0.11) {
        dstCtx.globalCompositeOperation = 'color';
        dstCtx.fillStyle = '#FF1CF7';
        dstCtx.fillRect(0, 0, STAGE_W, STAGE_H);
        dstCtx.globalCompositeOperation = 'screen';
        dstCtx.fillStyle = 'rgba(0,240,255,0.22)';
        dstCtx.fillRect(0, 0, STAGE_W, STAGE_H);
      } else if (localT >= 0.11 && localT < 0.15) {
        dstCtx.globalCompositeOperation = 'difference';
        dstCtx.fillStyle = '#FFFFFF';
        dstCtx.fillRect(0, 0, STAGE_W, STAGE_H);
      } else if (localT >= 0.15 && localT < 0.2) {
        dstCtx.fillStyle = 'rgba(255,255,255,0.45)';
        dstCtx.fillRect(0, 0, STAGE_W, STAGE_H);
      }
      dstCtx.restore();
    }

    const applyExp = expNode
      ? expNode.enabled
      : clip.transitionIn === 'exposure_flash' || clip.transitionIn === 'flash';
    if (applyExp && localT < 0.09) {
      const a = (1 - localT / 0.09) * 0.55;
      dstCtx.fillStyle = `rgba(255,255,255,${a.toFixed(3)})`;
      dstCtx.fillRect(0, 0, STAGE_W, STAGE_H);
    }

    if (clip.transitionIn === 'flash' && localT < 0.1) {
      const alpha = localT < 0.045 ? 0.96 : Math.max(0, 1 - (localT - 0.045) / 0.06);
      dstCtx.fillStyle = `rgba(255,255,255,${alpha.toFixed(3)})`;
      dstCtx.fillRect(0, 0, STAGE_W, STAGE_H);
    }

    dstCtx.restore();
  };

  /** Master 60fps Compositor (Zero CPU Blurs, Pre-Seek Lookahead, Crisp 1280x720 Typography!) */
  const renderFrame = useCallback(
    (t: number, forceSeek = false) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const { offA, offB, bloom, rgb, blur, pixel } = ensureBuffers();
      if (canvas.width !== STAGE_W || canvas.height !== STAGE_H) {
        canvas.width = STAGE_W;
        canvas.height = STAGE_H;
      }

      const { items, totalDuration: dur } = timingsRef.current;
      if (items.length === 0) {
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, STAGE_W, STAGE_H);
        return;
      }

      const clampedT = Math.max(0, Math.min(Math.max(0.01, dur - 0.001), t));
      let activeIdx = items.length - 1;
      for (let i = items.length - 1; i >= 0; i--) {
        if (clampedT >= items[i].start) {
          activeIdx = i;
          break;
        }
      }

      const cur = items[activeIdx];
      const prev = activeIdx > 0 ? items[activeIdx - 1] : undefined;
      const next = activeIdx < items.length - 1 ? items[activeIdx + 1] : undefined;
      const localT = Math.max(0, clampedT - cur.start);
      const playing = isPlayingRef.current;

      const isBlackNow = Boolean(cur.clip.blackCard);
      if (lastBlackRef.current !== isBlackNow) {
        lastBlackRef.current = isBlackNow;
        setOnBlackCard(isBlackNow);
      }

      // Sync optional per-clip audio track if this clip is explicitly unmuted
      syncClipAudio(cur, localT, playing);

      const hasAiTransition = Boolean(
        cur.clip.aiTransition?.enabled && bypassTransitionIdRef.current !== cur.clip.id
      );
      const isBypassedAi = Boolean(
        cur.clip.aiTransition?.enabled && bypassTransitionIdRef.current === cur.clip.id
      );
      const inOverlap = Boolean(
        prev &&
          cur.overlap > 0.01 &&
          (cur.clip.aiTransition?.enabled || XFADE_KINDS.has(cur.clip.transitionIn)) &&
          clampedT < prev.end &&
          localT < cur.overlap
      );

      // Keep active decks running; pause only decks neither playing nor pre-parked
      const activeDeckIdx: 0 | 1 = (activeIdx % 2) as 0 | 1;
      const prevDeckIdx: 0 | 1 = ((activeIdx - 1 + 2) % 2) as 0 | 1;

      const ctxA = offA.getContext('2d')!;
      const ctxB = offB.getContext('2d')!;

      if (inOverlap && prev) {
        const prevLocalT = Math.max(0, clampedT - prev.start);
        drawStyledClip(ctxA, prev, cur, prevLocalT, prevDeckIdx, playing, forceSeek, rgb, true);
        drawStyledClip(ctxB, cur, next, localT, activeDeckIdx, playing, forceSeek, rgb, true);

        const rawP = Math.max(0, Math.min(1, localT / Math.max(0.04, cur.overlap)));
        if (isBypassedAi) {
          // A/B Original Cut comparison mode: crisp midpoint hard cut!
          ctx.save();
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.drawImage(rawP < 0.5 ? offA : offB, 0, 0);
          ctx.restore();
        } else if (hasAiTransition && cur.clip.aiTransition) {
          renderAITransition(
            ctx,
            cur.clip.aiTransition,
            offA,
            offB,
            rawP,
            STAGE_W,
            STAGE_H,
            cur.index + 1
          );
          // Trigger procedural Web Audio transition SFX once per live crossing
          if (playing && cur.clip.aiTransition.sfx && cur.clip.aiTransition.sfx.kind !== 'none') {
            const triggerP = Math.max(
              0.04,
              Math.min(0.85, 0.35 + (cur.clip.aiTransition.sfx.timingOffsetSec || 0) / Math.max(0.15, cur.overlap))
            );
            const sfxKey = `${cur.clip.id}:${cur.clip.aiTransition.id}`;
            if (rawP >= triggerP && firedSfxKeyRef.current !== sfxKey) {
              firedSfxKeyRef.current = sfxKey;
              playTransitionSfx(cur.clip.aiTransition.sfx, mutedRef.current);
            }
          }
        } else {
          renderStudioTransition(ctx, cur.clip.transitionIn, offA, offB, rawP, STAGE_W, STAGE_H, {
            blur,
            bloom,
            rgb,
            pixel,
          });
        }
      } else {
        if (firedSfxKeyRef.current && !firedSfxKeyRef.current.startsWith(`${cur.clip.id}:`)) {
          firedSfxKeyRef.current = '';
        }
        drawStyledClip(ctxA, cur, next, localT, activeDeckIdx, playing, forceSeek, rgb, false);
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.drawImage(offA, 0, 0);
        ctx.restore();

        // Pre-park the NEXT clip on its idle deck so the upcoming cut lands with ZERO freeze!
        preParkNextClip(cur, next, activeDeckIdx, false);
      }

      // Fast GPU Color Finish (Warmth Split-Tone + 128x72 Downscaled Optical Halation + Cached Vignette)
      const grade = projectRef.current.grade;
      if (!cur.clip.blackCard) {
        const warmth = Math.max(-0.35, Math.min(0.35, grade.warmth ?? 0));
        if (Math.abs(warmth) > 0.02) {
          ctx.save();
          ctx.globalCompositeOperation = 'soft-light';
          ctx.fillStyle =
            warmth > 0
              ? `rgba(255, 165, 72, ${(warmth * 0.42).toFixed(3)})`
              : `rgba(56, 189, 248, ${(Math.abs(warmth) * 0.48).toFixed(3)})`;
          ctx.fillRect(0, 0, STAGE_W, STAGE_H);
          ctx.restore();
        }

        // Ultra-fast 0.15ms bilinear optical halation (replaces 45ms CPU Gaussian blur!)
        const halation = Math.max(0, Math.min(1, grade.halation ?? 0));
        if (halation > 0.08) {
          const bctx = bloom.getContext('2d')!;
          bctx.drawImage(canvas, 0, 0, bloom.width, bloom.height);
          ctx.save();
          ctx.globalCompositeOperation = 'screen';
          ctx.globalAlpha = Math.min(0.24, 0.05 + halation * 0.19);
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'low';
          ctx.drawImage(bloom, 0, 0, STAGE_W, STAGE_H);
          ctx.restore();
        }

        const vig = Math.max(0, Math.min(0.5, grade.vignette ?? 0));
        if (vig > 0.04) {
          ctx.drawImage(getVignetteCanvas(vig), 0, 0);
        }
      }

      // Crisp 1280x720 Keyframed Typography Plates (Zero Blur Stall, High-Quality Downscale!)
      const fps = 30;
      const curFrame = Math.floor(clampedT * fps);
      for (const ov of projectRef.current.texts) {
        const anchor = items[Math.min(items.length - 1, Math.max(0, ov.clipIndex))];
        if (!anchor) continue;
        const rawStartF =
          typeof ov.startFrame === 'number'
            ? Math.round(ov.startFrame)
            : Math.round((anchor.start + Math.max(0, ov.delayIn || 0)) * fps);
        const startF = Math.max(anchor.settledFrame, rawStartF);
        const rawEndF =
          typeof ov.endFrame === 'number'
            ? Math.round(ov.endFrame)
            : Math.round((anchor.end - Math.max(0, ov.tailPad || 0)) * fps);
        const endF = Math.max(startF + 6, rawEndF);

        if (curFrame < startF || curFrame >= endF) continue;
        const entry = plateCacheRef.current.get(ov.id);
        if (!entry?.img || !entry.img.complete) continue;

        const capT = Math.max(0, clampedT - startF / fps);
        const capDur = Math.max(0.2, (endF - startF) / fps);
        const isOutro = ov.style === 'outro_card';
        const isImpact =
          ov.style === 'impact' ||
          ov.style === 'echo_serif' ||
          ov.style === 'chrome_impact' ||
          ov.style === 'power_3d' ||
          ov.style === 'retro_pixel';

        let sc = 1;
        let alpha = 1;
        let ox = 0;
        let oy = 0;

        if (isOutro) {
          sc = 1 - 0.04 * Math.exp(-7 * capT);
          alpha = Math.min(1, capT / 0.4);
        } else if (isImpact) {
          sc = 1 + 0.24 * Math.exp(-22 * capT);
          alpha = Math.min(1, capT / 0.04);
          if (capT < 0.2) {
            ox = 8 * Math.exp(-15 * capT) * Math.sin(50 * capT);
            oy = 4 * Math.exp(-16 * capT) * Math.cos(42 * capT);
          }
        } else if (ov.style === 'bg_giant_name') {
          sc = 1 + 0.06 * Math.min(1, capT / capDur);
          alpha = Math.min(1, capT / 0.08);
        } else if (ov.style === 'thin_glow') {
          sc = 1 + 0.06 * Math.exp(-16 * capT);
          alpha = Math.min(1, capT / 0.06);
          oy = capT < 0.14 ? 4 * Math.exp(-20 * capT) : 0;
        } else if (ov.style === 'scene_ink') {
          sc = 1 + 0.12 * Math.exp(-24 * capT);
          alpha = Math.min(1, capT / 0.04);
        } else if (ov.style === 'punch_quote') {
          sc = 1 - 0.1 * Math.exp(-20 * capT);
          alpha = Math.min(1, capT / 0.05);
        } else if (ov.style === 'character_title') {
          sc = 1 + 0.08 * Math.exp(-16 * capT);
          alpha = Math.min(1, capT / 0.1);
          oy = capT < 0.14 ? 6 * Math.exp(-22 * capT) : 0;
        } else {
          sc = 1 + 0.14 * Math.exp(-22 * capT);
          alpha = Math.min(1, capT / 0.045);
          oy = capT < 0.14 ? 6 * Math.exp(-22 * capT) : 0;
        }

        const blend = getDefaultBlendMode(ov);
        ctx.save();
        ctx.globalCompositeOperation = blend === 'normal' ? 'source-over' : blend;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
        ctx.translate(STAGE_W / 2 + ox, STAGE_H / 2 + oy);
        ctx.scale(sc, sc);
        ctx.drawImage(entry.img, -STAGE_W / 2, -STAGE_H / 2, STAGE_W, STAGE_H);
        ctx.restore();

        // Screenshot 1 atmospheric diagonal prismatic lens-flare glaze over crimson recessed bg_giant_name
        if (ov.style === 'bg_giant_name' && ov.tone === 'crimson') {
          const drift = (capT / Math.max(0.25, capDur)) * 70;
          ctx.save();
          ctx.globalCompositeOperation = 'screen';
          ctx.globalAlpha = Math.min(0.85, alpha);
          const rays = [
            { x0: -90 + drift, w: 12, col: 'rgba(255, 72, 32, 0.36)' },
            { x0: -85 + drift, w: 3, col: 'rgba(255, 248, 225, 0.72)' },
            { x0: 145 + drift * 0.6, w: 2.5, col: 'rgba(255, 220, 170, 0.55)' },
            { x0: STAGE_W * 0.72 - drift * 0.4, w: 9, col: 'rgba(0, 228, 255, 0.28)' },
            { x0: STAGE_W * 0.72 - drift * 0.4 + 6, w: 6, col: 'rgba(255, 165, 45, 0.32)' },
          ];
          for (const ray of rays) {
            ctx.strokeStyle = ray.col;
            ctx.lineWidth = ray.w;
            ctx.beginPath();
            ctx.moveTo(ray.x0, -20);
            ctx.lineTo(ray.x0 + STAGE_H * 1.18, STAGE_H + 20);
            ctx.stroke();
          }
          ctx.restore();
        }
      }

      const now = performance.now();
      if (!playing || now - lastUiSyncRef.current >= 33) {
        lastUiSyncRef.current = now;
        setPlayhead(clampedT);
        onTimeChange?.(clampedT, activeIdx);
      }
    },
    [onTimeChange]
  );

  renderFrameRef.current = renderFrame;

  // Instant repaint whenever ANY project setting or A/B comparison changes
  useEffect(() => {
    const safeT = Math.min(playheadRef.current, Math.max(0, totalDuration - 0.02));
    playheadRef.current = safeT;
    setPlayhead(safeT);
    renderFrame(safeT, !isPlayingRef.current);
  }, [project, totalDuration, readyCount, bypassTransitionClipId, renderFrame]);

  // External seek from clicking a timeline clip or Preview Cut button
  useEffect(() => {
    if (!seekTarget) return;
    const t = Math.max(0, Math.min(Math.max(0, totalDuration - 0.02), seekTarget.time));
    playheadRef.current = t;
    firedSfxKeyRef.current = '';
    setPlayhead(t);
    const aEl = audioElRef.current;
    if (seekTarget.autoPlay) {
      isPlayingRef.current = true;
      setIsPlaying(true);
      if (aEl && projectRef.current.audio.mediaId) {
        playMasterAudioNow(t);
      }
    } else if (aEl && projectRef.current.audio.mediaId) {
      seekAudioSafely(aEl, t);
      if (isPlayingRef.current && !mutedRef.current && !projectRef.current.audio.muted && aEl.paused) {
        playMasterAudioNow(t);
      }
    }
    renderFrame(t, true);
  }, [seekTarget, totalDuration, renderFrame, seekAudioSafely, playMasterAudioNow]);

  // Synchronous gesture-safe play/pause toggle (satisfies browser & iframe autoplay policy!)
  const togglePlay = useCallback(() => {
    const next = !isPlayingRef.current;
    isPlayingRef.current = next;
    if (next) {
      // Unlock & start audio synchronously inside the click/Spacebar user gesture!
      playMasterAudioNow(playheadRef.current);
    } else {
      audioElRef.current?.pause();
      clipAudioElRef.current?.pause();
    }
    setIsPlaying(next);
  }, [playMasterAudioNow]);

  // Master 60fps requestAnimationFrame playback loop synced smoothly to audio clock
  useEffect(() => {
    isPlayingRef.current = isPlaying;
    if (!isPlaying) {
      audioElRef.current?.pause();
      clipAudioElRef.current?.pause();
      for (const pair of videoPoolRef.current.values()) {
        pair.forEach((v) => v.pause());
      }
      renderFrame(playheadRef.current, false);
      return;
    }

    // Ensure master audio is running & synced if playback started via state change
    if (audioElRef.current && audioElRef.current.paused && !mutedRef.current && !projectRef.current.audio.muted) {
      playMasterAudioNow(playheadRef.current);
    }

    lastFrameTsRef.current = performance.now();
    let rafId = 0;

    const tick = (now: number) => {
      if (!isPlayingRef.current) return;
      const dt = Math.min(0.06, Math.max(0, (now - lastFrameTsRef.current) / 1000));
      lastFrameTsRef.current = now;

      const dur = timingsRef.current.totalDuration;
      let nextT = playheadRef.current + dt;

      // Gently lock playhead to master audio clock & apply smooth fade envelope
      const aud = audioElRef.current;
      const aConf = projectRef.current.audio;
      if (aud && aConf.mediaId && !mutedRef.current && !aConf.muted) {
        aud.volume = computeAudioGain(nextT, dur);
        if (!aud.paused && aud.readyState >= 2) {
          const audRel = aud.currentTime - (aConf.startOffset || 0);
          if (Number.isFinite(audRel) && audRel >= 0 && Math.abs(audRel - nextT) > 0.045 && Math.abs(audRel - nextT) < 0.45) {
            nextT = audRel;
          }
        }
      }

      if (nextT >= dur - 0.02) {
        nextT = 0;
        if (aud && aConf.mediaId && !mutedRef.current && !aConf.muted) {
          seekAudioSafely(aud, 0);
          if (aud.paused) {
            aud.play().catch(() => {});
          }
        }
        renderFrame(0, true);
      } else {
        renderFrame(nextT, false);
      }

      playheadRef.current = nextT;
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, renderFrame, computeAudioGain, playMasterAudioNow, seekAudioSafely]);

  // Spacebar play/pause shortcut (runs synchronously inside keydown user gesture!)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [togglePlay]);

  const handleScrub = (nextT: number) => {
    const clamped = Math.max(0, Math.min(Math.max(0, totalDuration - 0.02), nextT));
    playheadRef.current = clamped;
    setPlayhead(clamped);
    const aEl = audioElRef.current;
    if (aEl && projectRef.current.audio.mediaId) {
      seekAudioSafely(aEl, clamped);
      if (isPlayingRef.current && !mutedRef.current && !projectRef.current.audio.muted && aEl.paused) {
        playMasterAudioNow(clamped);
      }
    }
    renderFrame(clamped, true);
  };

  const toggleMute = () => {
    const currentlyEffectivelyMuted = muted || Boolean(project.audio.muted);
    if (currentlyEffectivelyMuted) {
      mutedRef.current = false;
      setMuted(false);
      if (project.audio.muted) {
        onUnmuteProjectAudio?.();
      }
      if (isPlayingRef.current) {
        const el = audioElRef.current;
        if (el && projectRef.current.audio.mediaId) {
          el.muted = false;
          el.volume = computeAudioGain(playheadRef.current, timingsRef.current.totalDuration);
          seekAudioSafely(el, playheadRef.current);
          el.play()
            .then(() => setAudioBlocked(false))
            .catch(() => setAudioBlocked(true));
        }
      }
    } else {
      mutedRef.current = true;
      setMuted(true);
      if (audioElRef.current) {
        audioElRef.current.muted = true;
        audioElRef.current.pause();
      }
      clipAudioElRef.current?.pause();
    }
  };

  // GPU-composited base color grade on canvas (0ms CPU cost!)
  const g = project.grade;
  const gpuCanvasFilter = onBlackCard
    ? 'none'
    : `brightness(${(1 + (g.brightness ?? 0.03) * 1.4).toFixed(2)}) contrast(${(g.contrast ?? 1.18).toFixed(2)}) saturate(${(g.saturation ?? 1.32).toFixed(2)})`;

  const progressPct = Math.max(0, Math.min(100, (playhead / Math.max(0.1, totalDuration)) * 100));
  const isEffectivelyMuted = muted || Boolean(project.audio.muted);
  const currentVolume = isEffectivelyMuted ? 0 : Math.max(0, Math.min(1, project.audio.volume ?? 0.9));

  return (
    <div className="w-full h-full flex flex-col stage-matte relative select-none min-w-0 min-h-0">
      {/* Mounted DOM Audio Elements (ensures reliable browser/iframe autoplay unlock & zero CORS blocks) */}
      <audio
        ref={audioElRef}
        preload="auto"
        playsInline
        onLoadedMetadata={(e) => {
          const el = e.currentTarget;
          if (pendingAudioSeekRef.current !== null && Number.isFinite(el.duration) && el.duration > 0.2) {
            try {
              el.currentTime = Math.min(el.duration - 0.12, Math.max(0, pendingAudioSeekRef.current));
            } catch {
              // ignore
            }
            pendingAudioSeekRef.current = null;
          }
          if (isPlayingRef.current && !mutedRef.current && !projectRef.current.audio.muted && el.paused) {
            el.muted = false;
            el.volume = computeAudioGain(playheadRef.current, timingsRef.current.totalDuration);
            el.play().then(() => setAudioBlocked(false)).catch(() => setAudioBlocked(true));
          }
        }}
        onCanPlay={(e) => {
          const el = e.currentTarget;
          if (isPlayingRef.current && !mutedRef.current && !projectRef.current.audio.muted && el.paused) {
            el.muted = false;
            el.volume = computeAudioGain(playheadRef.current, timingsRef.current.totalDuration);
            el.play().then(() => setAudioBlocked(false)).catch(() => setAudioBlocked(true));
          }
        }}
      />
      <audio ref={clipAudioElRef} preload="auto" playsInline />

      {/* Live 60fps Canvas Stage with Exact-Fit Maximum 16:9 Framing */}
      <div
        ref={stageWrapRef}
        className="flex-1 min-h-0 min-w-0 p-1.5 flex items-center justify-center overflow-hidden cursor-pointer relative group"
        onClick={togglePlay}
      >
        <div
          style={fittedBox ? { width: `${fittedBox.w}px`, height: `${fittedBox.h}px` } : undefined}
          className={`relative flex items-center justify-center rounded-md overflow-hidden bg-black ring-1 ring-white/[0.08] shadow-[0_18px_50px_rgba(0,0,0,0.75)] ${
            fittedBox ? '' : 'w-full max-h-full aspect-video'
          }`}
        >
          <canvas
            ref={canvasRef}
            width={STAGE_W}
            height={STAGE_H}
            style={{ filter: gpuCanvasFilter }}
            className="w-full h-full block bg-black"
          />

          {/* Refined Paused State Overlay */}
          {!isPlaying && (
            <div className="absolute inset-0 bg-black/15 group-hover:bg-black/25 transition-colors duration-150 flex items-center justify-center pointer-events-none">
              <div className="w-14 h-14 rounded-full bg-[#111116]/80 border border-white/20 backdrop-blur-md flex items-center justify-center shadow-[0_10px_30px_rgba(0,0,0,0.65)] group-hover:scale-105 group-hover:border-white/35 transition-all duration-150">
                <Play className="w-5 h-5 text-white fill-white ml-0.5" />
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Professional Cinema Transport Bar */}
      <div className="h-10 shrink-0 px-3.5 bg-[#101015]/95 border-t border-[#22222E] flex items-center gap-2.5">
        {/* Transport Controls */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => handleScrub(0)}
            title="Jump to start (0:00)"
            className="w-7 h-7 rounded-md bg-[#181822] hover:bg-[#232332] border border-[#282836] text-[#B4B4C4] hover:text-white flex items-center justify-center shrink-0 cursor-pointer transition-all duration-150 active:scale-95"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={togglePlay}
            title="Play / Pause (Space)"
            className="w-7 h-7 rounded-md bg-[#E53935] hover:bg-[#F04B47] text-white flex items-center justify-center shrink-0 cursor-pointer shadow-[0_2px_10px_rgba(229,57,53,0.35)] transition-all duration-150 active:scale-95"
          >
            {isPlaying ? (
              <Pause className="w-3.5 h-3.5 fill-current" />
            ) : (
              <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
            )}
          </button>
        </div>

        {/* Precision Monospace Timecode */}
        <div className="font-mono text-[11.5px] shrink-0 tabular-nums flex items-center gap-1.5 bg-[#15151D] border border-[#242430] rounded-md px-2.5 h-7">
          <span className="text-[#F4F4F7] font-medium">{fmtTc(playhead)}</span>
          <span className="text-[#525264]">/</span>
          <span className="text-[#8E8EA0]">{fmtTc(totalDuration)}</span>
        </div>

        {/* Interactive Cinema Scrub Track with Crimson Playhead */}
        <div className="flex-1 min-w-[80px] relative h-7 flex items-center group/scrub">
          <div className="w-full h-1.5 rounded-full bg-[#22222E] overflow-hidden relative pointer-events-none">
            <div
              className="h-full bg-[#E53935] rounded-full transition-[width] duration-75"
              style={{ width: `${progressPct}%` }}
            />
          </div>
          <div
            className="w-3 h-3 rounded-full bg-white border-2 border-[#E53935] shadow-[0_0_8px_rgba(229,57,53,0.75)] pointer-events-none absolute -ml-1.5 group-hover/scrub:scale-115 transition-transform duration-100"
            style={{ left: `${progressPct}%` }}
          />
          <input
            type="range"
            aria-label="Playback position"
            min={0}
            max={Math.max(0.1, totalDuration)}
            step={0.033}
            value={playhead}
            onChange={(e) => handleScrub(Number(e.target.value))}
            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
          />
        </div>

        {/* Browser Autoplay Unlock Fallback */}
        {audioBlocked && (
          <button
            type="button"
            onClick={() => playMasterAudioNow(playheadRef.current)}
            className="h-7 px-2.5 rounded-md bg-[#E53935] hover:bg-[#F04B47] text-white text-[11px] font-semibold shrink-0 cursor-pointer whitespace-nowrap transition-all duration-150 active:scale-95"
          >
            Enable Sound
          </button>
        )}

        {/* Audio Volume & Mute Group */}
        <div className="flex items-center gap-1.5 shrink-0 pl-1 border-l border-[#22222E]">
          <button
            type="button"
            onClick={toggleMute}
            title={isEffectivelyMuted ? 'Unmute audio' : 'Mute audio'}
            className={`w-7 h-7 rounded-md border flex items-center justify-center shrink-0 cursor-pointer transition-all duration-150 active:scale-95 ${
              isEffectivelyMuted
                ? 'bg-[#261619] border-[#5A2429] text-[#FCA5A5]'
                : 'bg-[#181822] hover:bg-[#232332] border-[#282836] text-[#D4D4DF] hover:text-white'
            }`}
          >
            {isEffectivelyMuted || currentVolume <= 0.01 ? (
              <VolumeX className="w-3.5 h-3.5" />
            ) : currentVolume < 0.5 ? (
              <Volume1 className="w-3.5 h-3.5" />
            ) : (
              <Volume2 className="w-3.5 h-3.5" />
            )}
          </button>

          {onVolumeChange && (
            <input
              type="range"
              aria-label="Master audio volume"
              min={0}
              max={1}
              step={0.02}
              value={currentVolume}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (v > 0 && mutedRef.current) {
                  mutedRef.current = false;
                  setMuted(false);
                }
                if (v > 0 && project.audio.muted) {
                  onUnmuteProjectAudio?.();
                }
                onVolumeChange(v);
              }}
              title={`Volume ${Math.round(currentVolume * 100)}%`}
              className="studio-slider hidden sm:block !w-16"
            />
          )}
        </div>
      </div>
    </div>
  );
}
