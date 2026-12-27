import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Brain,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  FileJson,
  Film,
  GitBranch,
  Loader2,
  Mic,
  Minus,
  Music,
  Play,
  Plus,
  Redo2,
  RotateCcw,
  Scissors,
  Shuffle,
  SlidersHorizontal,
  Sparkles,
  Square,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  Type,
  Undo2,
  Upload,
  Volume2,
  VolumeX,
  Wand2,
  X,
  Zap,
} from 'lucide-react';
import {
  CURVE_LABELS,
  NODE_LABELS,
  TEXT_STYLE_LABELS,
  TRANSITION_LABELS,
  VELOCITY_CURVE_LABELS,
  computeTimelineTimings,
  type ClipItem,
  type CutoutMode,
  type EditPhase,
  type EffectNode,
  type EffectNodeKind,
  type KeyframeCurve,
  type MediaAsset,
  type ProjectData,
  type RenderStatus,
  type ShotType,
  type StylePresetId,
  type TextAnim,
  type TextBlendMode,
  type TextOverlay,
  type TextStyle,
  type TextTone,
  type AITransitionSpec,
  type TransitionKind,
  type VelocityCurve,
} from './types';
import {
  DEFAULT_AVATAR_URL,
  DEFAULT_GRADE,
  GRADE_PRESETS,
  STYLE_PRESETS,
  buildDefaultProject,
  buildProjectForStyle,
  isReferenceAssetName,
} from './data/defaultProject';
import { renderTextOverlayPng } from './utils/textRenderer';
import { LivePreviewStage } from './components/LivePreviewStage';
import { AIBrainPanel } from './components/AIBrainPanel';
import { TransitionEnginePanel } from './components/TransitionEnginePanel';

const STORAGE_KEY = 'kineticut_v13_project';

const PHASE_LABELS: Record<EditPhase, string> = {
  opening: 'Opening',
  character: 'Act Reveal',
  breather: 'Black Intertitle',
  drop: 'Beat Drop',
  volley: 'Fast Beat Cut',
  hero: 'Hero Impact',
  climax: 'Climax',
  dialogue: 'Calm / Dialogue',
  outro: 'Outro',
};

const SHOT_TYPE_LABELS: Record<ShotType, string> = {
  wide: 'Wide Shot',
  medium: 'Medium Shot',
  closeup: 'Close-Up / Cut-In',
  action: 'Action Strike',
  reaction: 'Reaction',
};

type InspectorTab = 'ai' | 'clips' | 'transitions' | 'nodes' | 'text' | 'audio' | 'grade' | 'media';

function fmtSec(s: number): string {
  const safe = Math.max(0, s);
  const mins = Math.floor(safe / 60);
  const secs = (safe % 60).toFixed(1).padStart(4, '0');
  return `${mins}:${secs}`;
}

function fmtBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function triggerDirectDownload(url: string, filename: string) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 1000);
}

async function fetchToTypedBlobUrl(
  url: string,
  expectedMime: string,
  onProgress?: (pct: number, loaded: number, total: number) => void
): Promise<string> {
  const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Download failed (${res.status})`);
  }
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html')) {
    throw new Error('Server returned HTML instead of media file — please re-render and try again.');
  }
  const total = Number(res.headers.get('content-length') || '0') || 0;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const copy = new Uint8Array(value.byteLength);
        copy.set(value);
        chunks.push(copy);
        loaded += value.byteLength;
        if (onProgress) {
          const pct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 50;
          onProgress(pct, loaded, total);
        }
      }
    }
    const blob = new Blob(chunks, { type: expectedMime });
    if (onProgress) onProgress(100, blob.size, blob.size);
    return URL.createObjectURL(blob);
  }
  const buf = await res.arrayBuffer();
  const blob = new Blob([buf], { type: expectedMime });
  if (onProgress) onProgress(100, blob.size, blob.size);
  return URL.createObjectURL(blob);
}

export default function App() {
  const [media, setMedia] = useState<MediaAsset[]>([]);
  const [project, setProject] = useState<ProjectData | null>(null);
  const [booting, setBooting] = useState(true);
  const [tab, setTab] = useState<InspectorTab>('ai');
  const [kbVersion, setKbVersion] = useState(0);
  const [selectedClipIdx, setSelectedClipIdx] = useState(0);
  const [selectedTextId, setSelectedTextId] = useState<string | null>(null);
  const [activeStyle, setActiveStyle] = useState<StylePresetId>('monster_trio');
  const [refModalOpen, setRefModalOpen] = useState(false);

  const [renderState, setRenderState] = useState<RenderStatus | null>(null);
  const [isRendering, setIsRendering] = useState(false);
  const [previewMode, setPreviewMode] = useState<'live' | 'mp4'>('live');
  const [seekTarget, setSeekTarget] = useState<{ time: number; seq: number; autoPlay?: boolean } | null>(null);
  const [bypassTransitionClipId, setBypassTransitionClipId] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [playingClipIdx, setPlayingClipIdx] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportRes, setExportRes] = useState<'720p' | '1080p' | '4k'>('1080p');
  const [exportFps, setExportFps] = useState<30 | 60>(30);
  const [isExporting, setIsExporting] = useState(false);
  const [exportJob, setExportJob] = useState<RenderStatus | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadProg, setDownloadProg] = useState<{ pct: number; loaded: number; total: number } | null>(null);
  const [readyMp4Blob, setReadyMp4Blob] = useState<{ jobId: string; blobUrl: string; filename: string } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [selectedVideoIds, setSelectedVideoIds] = useState<string[]>([]);
  const [customLyrics, setCustomLyrics] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [timelineZoom, setTimelineZoom] = useState(96);
  const [inspectorWidth, setInspectorWidth] = useState(336);
  const [timelineHeight, setTimelineHeight] = useState(202);
  const [resizingPanel, setResizingPanel] = useState<'inspector' | 'timeline' | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [dragClipIdx, setDragClipIdx] = useState<number | null>(null);
  const [dragOverClipIdx, setDragOverClipIdx] = useState<number | null>(null);
  const [dragTextId, setDragTextId] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const refVideo1Ref = useRef<HTMLVideoElement | null>(null);
  const refVideo2Ref = useRef<HTMLVideoElement | null>(null);
  const pollRef = useRef<number | null>(null);
  const timelineScrollRef = useRef<HTMLDivElement | null>(null);
  const timelineTracksRef = useRef<HTMLDivElement | null>(null);
  const isScrubbingTimelineRef = useRef(false);
  const resizeDragRef = useRef<{ kind: 'inspector' | 'timeline'; startPos: number; origSize: number } | null>(null);
  const mp4BlobUrlRef = useRef<string | null>(null);
  const undoStackRef = useRef<ProjectData[]>([]);
  const redoStackRef = useRef<ProjectData[]>([]);
  const lastHistoryPushMsRef = useRef(0);
  const trimStateRef = useRef<{
    clipIdx: number;
    startX: number;
    origSourceEnd: number;
    sourceStart: number;
    speed: number;
    maxMediaDur: number;
  } | null>(null);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice((cur) => (cur === msg ? null : cur)), 3800);
  }, []);

  const { items: timings, totalDuration } = useMemo(
    () => (project ? computeTimelineTimings(project.clips) : { items: [], totalDuration: 0 }),
    [project]
  );

  // Deterministic stylized audio waveform bars seeded from the active audio track & offset
  const audioWaveformBars = useMemo(() => {
    const seedStr = `${project?.audio.mediaId || 'none'}:${Math.round((project?.audio.startOffset || 0) * 10)}`;
    let h = 2166136261;
    for (let i = 0; i < seedStr.length; i++) {
      h ^= seedStr.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const bars: number[] = [];
    const count = 110;
    for (let i = 0; i < count; i++) {
      h ^= i * 374761393;
      h = Math.imul(h ^ (h >>> 13), 1274126177);
      const r = ((h >>> 0) % 1000) / 1000;
      const beatPulse = i % 8 === 0 || i % 8 === 4 ? 0.24 : i % 4 === 2 ? 0.1 : 0;
      const env = Math.sin((i / count) * Math.PI) * 0.22 + 0.78;
      bars.push(Math.max(16, Math.min(96, Math.round((0.24 + r * 0.56 + beatPulse) * env * 100))));
    }
    return bars;
  }, [project?.audio.mediaId, project?.audio.startOffset]);

  // Auto-buffer completed export MP4 into a local Blob URL so clicking Download is 0ms synchronous (never blocked by iframe/proxy!)
  useEffect(() => {
    const jobId = exportJob?.status === 'done' ? exportJob.id : null;
    const dlUrl = exportJob?.status === 'done' ? exportJob.downloadUrl || exportJob.deliverables?.finalMp4Url : null;
    const fname = exportJob?.outputName || 'final.mp4';
    if (!exportOpen || !jobId || !dlUrl) return;
    if (readyMp4Blob?.jobId === jobId) return;

    let cancelled = false;
    setDownloading(true);
    setDownloadProg({ pct: 0, loaded: 0, total: exportJob?.sizeBytes || 0 });
    fetchToTypedBlobUrl(dlUrl, 'video/mp4', (pct, loaded, total) => {
      if (!cancelled) setDownloadProg({ pct, loaded, total });
    })
      .then((blobUrl) => {
        if (cancelled) {
          URL.revokeObjectURL(blobUrl);
          return;
        }
        if (mp4BlobUrlRef.current) {
          URL.revokeObjectURL(mp4BlobUrlRef.current);
        }
        mp4BlobUrlRef.current = blobUrl;
        setReadyMp4Blob({ jobId, blobUrl, filename: fname });
      })
      .catch(() => {
        // Fallback: user can still click Download MP4 to retry or use direct link
      })
      .finally(() => {
        if (!cancelled) {
          setDownloading(false);
          setDownloadProg(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [exportOpen, exportJob?.id, exportJob?.status, exportJob?.downloadUrl, exportJob?.deliverables?.finalMp4Url, exportJob?.outputName, exportJob?.sizeBytes, readyMp4Blob?.jobId]);

  useEffect(() => {
    return () => {
      if (mp4BlobUrlRef.current) URL.revokeObjectURL(mp4BlobUrlRef.current);
    };
  }, []);

  // Auto-scroll timeline container smoothly to follow the moving playhead
  useEffect(() => {
    if (isScrubbingTimelineRef.current) return;
    const scroller = timelineScrollRef.current;
    const tracks = timelineTracksRef.current;
    if (!scroller || !tracks || totalDuration <= 0.1) return;
    const trackW = tracks.scrollWidth || tracks.clientWidth;
    const playheadX = (currentTime / totalDuration) * trackW;
    const viewL = scroller.scrollLeft;
    const viewW = scroller.clientWidth;
    if (playheadX < viewL + 36) {
      scroller.scrollLeft = Math.max(0, playheadX - 80);
    } else if (playheadX > viewL + viewW - 110) {
      scroller.scrollLeft = Math.max(0, playheadX - viewW * 0.35);
    }
  }, [currentTime, totalDuration]);

  // Persist project
  useEffect(() => {
    if (!project) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(project));
    } catch {
      // ignore storage quota errors
    }
  }, [project]);

  // Load media & restore or create fresh default project
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/media');
        if (!res.ok) throw new Error('Failed to load media library');
        const data = (await res.json()) as { media: MediaAsset[] };
        if (cancelled) return;
        setMedia(data.media);

        const validIds = new Set(data.media.map((m) => m.id));
        let restored: ProjectData | null = null;
        try {
          const raw = localStorage.getItem(STORAGE_KEY);
          if (raw) {
            const parsed = JSON.parse(raw) as ProjectData;
            const validClips = (parsed.clips || []).filter((c) => validIds.has(c.mediaId));
            if (validClips.length > 0) {
              restored = {
                ...parsed,
                clips: validClips,
                grade: { ...DEFAULT_GRADE, ...(parsed.grade || {}) },
                avatarUrl: parsed.avatarUrl || DEFAULT_AVATAR_URL,
                audio: {
                  ...parsed.audio,
                  mediaId:
                    parsed.audio?.mediaId && validIds.has(parsed.audio.mediaId)
                      ? parsed.audio.mediaId
                      : data.media.find((m) => m.type === 'audio')?.id || null,
                },
              };
            }
          }
        } catch {
          restored = null;
        }

        const initial = restored || buildDefaultProject(data.media);
        setProject(initial);
        if (initial.texts[0]) setSelectedTextId(initial.texts[0].id);
      } catch (err) {
        showNotice(err instanceof Error ? err.message : 'Failed to load studio');
      } finally {
        if (!cancelled) setBooting(false);
      }
    })();
    return () => {
      cancelled = true;
      if (pollRef.current) window.clearTimeout(pollRef.current);
    };
  }, [showNotice]);

  // Core FFmpeg real render helper (shared by Preview Render and Final Export)
  const startRender = useCallback(
    async (
      proj: ProjectData,
      resolution: '720p' | '1080p' | '4k',
      fps: 30 | 60,
      onProgress: (st: RenderStatus) => void
    ): Promise<RenderStatus> => {
      // Render typography PNG plates at 1280x720 (crisp, fast, low payload; scaled cleanly on server)
      const dims = { w: 1280, h: 720 };

      const { items: tItems, totalDuration: dur } = computeTimelineTimings(proj.clips, fps);

      const captionPlates = await Promise.all(
        proj.texts.map(async (ov, index) => ({
          index,
          pngDataUrl: await renderTextOverlayPng(ov, dims.w, dims.h, proj.avatarUrl || DEFAULT_AVATAR_URL),
        }))
      );

      let outroPlate: { pngDataUrl: string; startTime: number; endTime: number } | null = null;
      const outroIdx = proj.texts.findIndex((ov) => ov.style === 'outro_card');
      if (outroIdx >= 0) {
        const outroOv = proj.texts[outroIdx];
        const anchor = tItems[Math.min(tItems.length - 1, Math.max(0, outroOv.clipIndex))];
        if (anchor && captionPlates[outroIdx]) {
          const startTime = Math.max(0, anchor.start + (outroOv.delayIn || 0.14));
          const endTime = Math.min(dur, Math.max(startTime + 0.4, anchor.end));
          outroPlate = { pngDataUrl: captionPlates[outroIdx].pngDataUrl, startTime, endTime };
        }
      }

      const res = await fetch('/api/render', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clips: proj.clips,
          texts: proj.texts,
          captionPlates,
          outroPlate,
          shotList: proj.shotList || [],
          bpm: proj.analysis?.bpm || 112,
          audio: proj.audio,
          grade: proj.grade,
          resolution,
          fps,
          projectName: proj.name,
        }),
      });
      const rawText = await res.text();
      let started: { jobId?: string; error?: string } = {};
      try {
        started = JSON.parse(rawText);
      } catch {
        throw new Error(`Render request failed (${res.status})`);
      }
      if (!res.ok || !started.jobId) {
        throw new Error(started.error || `Failed to start render (${res.status})`);
      }

      const jobId = started.jobId;
      return new Promise<RenderStatus>((resolve, reject) => {
        let consecutiveErrors = 0;
        const poll = async () => {
          try {
            const sr = await fetch(`/api/render/${jobId}`, { cache: 'no-store' });
            if (!sr.ok) {
              consecutiveErrors++;
              if (sr.status === 404 && consecutiveErrors >= 3) {
                reject(new Error('Render session expired — please click Retry Export.'));
                return;
              }
              if (consecutiveErrors >= 6) {
                reject(new Error(`Server unavailable during render (${sr.status})`));
                return;
              }
              pollRef.current = window.setTimeout(poll, 1000);
              return;
            }
            const st = (await sr.json()) as RenderStatus;
            consecutiveErrors = 0;
            if (st && st.status) {
              onProgress(st);
            }
            if (st.status === 'done') {
              resolve(st);
            } else if (st.status === 'error') {
              reject(new Error(st.error || 'Render failed'));
            } else {
              pollRef.current = window.setTimeout(poll, 500);
            }
          } catch (e) {
            consecutiveErrors++;
            if (consecutiveErrors >= 6) {
              reject(e instanceof Error ? e : new Error('Lost connection to render server'));
              return;
            }
            pollRef.current = window.setTimeout(poll, 1000);
          }
        };
        poll();
      });
    },
    []
  );

  const handleRenderPreview = useCallback(
    async (projOverride?: ProjectData) => {
      const target = projOverride || project;
      if (!target || target.clips.length === 0 || isRendering) return;
      setIsRendering(true);
      setDirty(false);
      setRenderState({
        id: 'pending',
        status: 'running',
        progress: 2,
        stage: 'Preparing text plates...',
        duration: totalDuration,
        width: 1280,
        height: 720,
        fps: 30,
      });
      try {
        const done = await startRender(target, '720p', 30, (st) => setRenderState(st));
        setRenderState(done);
        setPreviewMode('mp4');
        showNotice('FFmpeg MP4 rendered — switched to Rendered MP4 view');
      } catch (err) {
        setRenderState(null);
        showNotice(err instanceof Error ? err.message : 'Render failed');
      } finally {
        setIsRendering(false);
      }
    },
    [project, isRendering, startRender, totalDuration, showNotice]
  );

  const handleExport = async () => {
    if (!project || isExporting) return;
    if (project.clips.length === 0) {
      showNotice('Add at least one clip before exporting');
      return;
    }
    const w = exportRes === '4k' ? 3840 : exportRes === '1080p' ? 1920 : 1280;
    const h = exportRes === '4k' ? 2160 : exportRes === '1080p' ? 1080 : 720;
    setReadyMp4Blob(null);
    setIsExporting(true);
    setExportJob({
      id: 'exp',
      status: 'running',
      progress: 2,
      stage: `Preparing ${exportRes} ${exportFps}fps export...`,
      duration: totalDuration,
      width: w,
      height: h,
      fps: exportFps,
    });
    try {
      const done = await startRender(project, exportRes, exportFps, (st) => setExportJob(st));
      setExportJob(done);
      setRenderState(done);
      setDirty(false);
      showNotice(`Export ready (${exportRes} ${exportFps}fps)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Export failed';
      setExportJob({
        id: 'exp_err',
        status: 'error',
        progress: 0,
        stage: 'Export failed',
        duration: totalDuration,
        width: w,
        height: h,
        fps: exportFps,
        error: msg,
      });
      showNotice(msg);
    } finally {
      setIsExporting(false);
    }
  };

  const handleDownload = async (url?: string, filename?: string, mime = 'video/mp4') => {
    if (!url || !filename) return;
    // Fast synchronous path if already buffered into a local Blob URL!
    if (mime === 'video/mp4' && readyMp4Blob && readyMp4Blob.jobId === exportJob?.id) {
      triggerDirectDownload(readyMp4Blob.blobUrl, filename);
      showNotice(`Saved ${filename}`);
      return;
    }
    setDownloading(true);
    setDownloadProg({ pct: 0, loaded: 0, total: 0 });
    try {
      const blobUrl = await fetchToTypedBlobUrl(url, mime, (pct, loaded, total) => {
        setDownloadProg({ pct, loaded, total });
      });
      if (mime === 'video/mp4' && exportJob?.id) {
        if (mp4BlobUrlRef.current) URL.revokeObjectURL(mp4BlobUrlRef.current);
        mp4BlobUrlRef.current = blobUrl;
        setReadyMp4Blob({ jobId: exportJob.id, blobUrl, filename });
      }
      triggerDirectDownload(blobUrl, filename);
      showNotice(`Saved ${filename}`);
      if (mime !== 'video/mp4') {
        window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      }
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Download failed');
    } finally {
      setDownloading(false);
      setDownloadProg(null);
    }
  };

  const updateProject = useCallback((fn: (p: ProjectData) => ProjectData, skipHistory = false) => {
    setProject((prev) => {
      if (!prev) return prev;
      const next = fn(prev);
      if (next === prev) return prev;
      if (!skipHistory) {
        const now = Date.now();
        // Coalesce rapid slider drags (<400ms) into one undo snapshot
        if (now - lastHistoryPushMsRef.current > 400 || undoStackRef.current.length === 0) {
          undoStackRef.current = [...undoStackRef.current.slice(-39), prev];
          lastHistoryPushMsRef.current = now;
        }
        redoStackRef.current = [];
        setCanUndo(undoStackRef.current.length > 0);
        setCanRedo(false);
      }
      return next;
    });
    setDirty(true);
    setPreviewMode((cur) => (cur === 'mp4' ? 'live' : cur));
  }, []);

  const handleUndo = useCallback(() => {
    const stack = undoStackRef.current;
    if (stack.length === 0) return;
    const prevSnapshot = stack[stack.length - 1];
    undoStackRef.current = stack.slice(0, -1);
    setProject((cur) => {
      if (cur) {
        redoStackRef.current = [...redoStackRef.current.slice(-39), cur];
      }
      return prevSnapshot;
    });
    setCanUndo(undoStackRef.current.length > 0);
    setCanRedo(true);
    setDirty(true);
    showNotice('Undid last change');
  }, [showNotice]);

  const handleRedo = useCallback(() => {
    const stack = redoStackRef.current;
    if (stack.length === 0) return;
    const nextSnapshot = stack[stack.length - 1];
    redoStackRef.current = stack.slice(0, -1);
    setProject((cur) => {
      if (cur) {
        undoStackRef.current = [...undoStackRef.current.slice(-39), cur];
      }
      return nextSnapshot;
    });
    setCanUndo(true);
    setCanRedo(redoStackRef.current.length > 0);
    setDirty(true);
    showNotice('Redid change');
  }, [showNotice]);

  const updateClip = (idx: number, patch: Partial<ClipItem>, skipHistory = false) => {
    updateProject(
      (p) => ({
        ...p,
        clips: p.clips.map((c, i) => (i === idx ? { ...c, ...patch } : c)),
      }),
      skipHistory
    );
  };

  const reorderClip = (fromIdx: number, toIdx: number) => {
    if (fromIdx === toIdx) return;
    updateProject((p) => {
      if (fromIdx < 0 || fromIdx >= p.clips.length || toIdx < 0 || toIdx >= p.clips.length) return p;
      const arr = [...p.clips];
      const [item] = arr.splice(fromIdx, 1);
      arr.splice(toIdx, 0, item);
      // Keep every text overlay anchored to the exact same clip after reordering!
      const remapIdx = (ci: number) => {
        if (ci === fromIdx) return toIdx;
        if (fromIdx < toIdx && ci > fromIdx && ci <= toIdx) return ci - 1;
        if (fromIdx > toIdx && ci >= toIdx && ci < fromIdx) return ci + 1;
        return ci;
      };
      return {
        ...p,
        clips: arr,
        texts: p.texts.map((t) => ({ ...t, clipIndex: remapIdx(t.clipIndex), startFrame: undefined, endFrame: undefined })),
      };
    });
    setSelectedClipIdx(toIdx);
  };

  const moveClip = (idx: number, dir: -1 | 1) => {
    const nextIdx = idx + dir;
    if (!project || nextIdx < 0 || nextIdx >= project.clips.length) return;
    reorderClip(idx, nextIdx);
  };

  const duplicateClip = (idx: number) => {
    updateProject((p) => {
      const c = p.clips[idx];
      if (!c) return p;
      const copy: ClipItem = {
        ...c,
        id: `clip_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        nodes: c.nodes ? c.nodes.map((n) => ({ ...n, id: `n_${Date.now()}_${n.kind}` })) : [],
      };
      const arr = [...p.clips];
      arr.splice(idx + 1, 0, copy);
      return {
        ...p,
        clips: arr,
        texts: p.texts.map((t) => (t.clipIndex > idx ? { ...t, clipIndex: t.clipIndex + 1 } : t)),
      };
    });
    setSelectedClipIdx(idx + 1);
  };

  const deleteClip = useCallback((idx: number) => {
    updateProject((p) => {
      if (p.clips.length <= 1) return p;
      const nextClips = p.clips.filter((_, i) => i !== idx);
      const nextTexts = p.texts
        .filter((t) => t.clipIndex !== idx)
        .map((t) => (t.clipIndex > idx ? { ...t, clipIndex: t.clipIndex - 1 } : t));
      return { ...p, clips: nextClips, texts: nextTexts };
    });
    setSelectedClipIdx((cur) => Math.max(0, Math.min(cur, (project?.clips.length || 2) - 2)));
  }, [project?.clips.length, updateProject]);

  const splitClipAtPlayhead = useCallback(() => {
    if (!project || timings.length === 0) return;
    // Prefer whichever clip the playhead is currently inside; fallback to selectedClipIdx midpoint
    let targetTiming = timings.find((t) => currentTime > t.start + 0.1 && currentTime < t.end - 0.1);
    let localFrac = 0.5;
    if (targetTiming) {
      localFrac = Math.max(0.18, Math.min(0.82, (currentTime - targetTiming.start) / Math.max(0.2, targetTiming.duration)));
    } else {
      targetTiming = timings[selectedClipIdx] || timings[0];
    }
    if (!targetTiming) return;
    const c = targetTiming.clip;
    const span = c.sourceEnd - c.sourceStart;
    if (span < 0.34) {
      showNotice('Clip is too short to split further (min 0.17s per half)');
      return;
    }
    const midSrc = Number((c.sourceStart + span * localFrac).toFixed(3));
    const idx = targetTiming.index;
    const leftClip: ClipItem = { ...c, sourceEnd: midSrc };
    const rightClip: ClipItem = {
      ...c,
      id: `clip_${Date.now()}_split`,
      label: `${c.label} (B)`,
      sourceStart: midSrc,
      transitionIn: 'cut',
      transitionDuration: 0.12,
      nodes: c.nodes ? c.nodes.map((n) => ({ ...n, id: `n_${Date.now()}_${n.kind}` })) : [],
    };
    updateProject((p) => {
      const arr = [...p.clips];
      arr.splice(idx, 1, leftClip, rightClip);
      return {
        ...p,
        clips: arr,
        texts: p.texts.map((t) => (t.clipIndex > idx ? { ...t, clipIndex: t.clipIndex + 1 } : t)),
      };
    });
    setSelectedClipIdx(idx + 1);
    showNotice(`Split Clip #${idx + 1} at ${midSrc.toFixed(2)}s`);
  }, [project, timings, currentTime, selectedClipIdx, updateProject, showNotice]);

  const insertCutInAfter = (idx: number) => {
    if (!project) return;
    const refClip = project.clips[idx] || project.clips[0];
    const fallbackVid = media.find((m) => m.type === 'video' && !isReferenceAssetName(m.name));
    const mediaId = refClip && !refClip.blackCard ? refClip.mediaId : fallbackVid?.id;
    if (!mediaId) {
      showNotice('Upload a video first to insert a cut-in');
      return;
    }
    const asset = media.find((m) => m.id === mediaId);
    const maxD = asset?.duration || 20;
    const startSrc = Math.min(Math.max(0, maxD - 0.5), refClip && !refClip.blackCard ? refClip.sourceEnd + 0.6 : 2.0);
    const endSrc = Math.min(maxD, Number((startSrc + 0.32).toFixed(3)));
    const cutIn: ClipItem = {
      id: `cutin_${Date.now()}`,
      mediaId,
      label: 'Eye Cut-In',
      phase: 'volley',
      shotType: 'closeup',
      sourceStart: Number(startSrc.toFixed(3)),
      sourceEnd: endSrc,
      speed: 1.12,
      velocityCurve: 'ramp_up',
      transitionIn: 'cut',
      transitionDuration: 0.09,
      shake: 0.8,
      cutInZoom: 1.34,
      cutoutMode: 'none',
      keyframes: { scaleStart: 1.34, scaleEnd: 1.0, curve: 'ease_out_exp' },
      nodes: [
        { id: `n_${Date.now()}_s`, kind: 'shake_rot', enabled: true, strength: 0.8 },
        { id: `n_${Date.now()}_z`, kind: 'zoom_kick', enabled: true, strength: 0.72 },
      ],
      brightnessLift: 0.04,
      muted: true,
      volume: 0,
    };
    updateProject((p) => {
      const arr = [...p.clips];
      arr.splice(idx + 1, 0, cutIn);
      return {
        ...p,
        clips: arr,
        texts: p.texts.map((t) => (t.clipIndex > idx ? { ...t, clipIndex: t.clipIndex + 1 } : t)),
      };
    });
    setSelectedClipIdx(idx + 1);
    setTab('clips');
    showNotice('Inserted 0.28s 1.34× Cut-In — adjust zoom, source frame, or transition anytime');
  };

  const insertBlackCardAfter = (idx: number) => {
    if (!project) return;
    const refClip = project.clips[idx] || project.clips[0];
    const fallbackVid = media.find((m) => m.type === 'video' && !isReferenceAssetName(m.name));
    const mediaId = refClip?.mediaId || fallbackVid?.id;
    if (!mediaId) return;
    const card: ClipItem = {
      id: `card_${Date.now()}`,
      mediaId,
      label: 'Black Title Card',
      phase: 'breather',
      shotType: 'wide',
      sourceStart: 0,
      sourceEnd: 0.8,
      speed: 1,
      velocityCurve: 'flat',
      transitionIn: 'cut',
      transitionDuration: 0.1,
      shake: 0,
      cutInZoom: 1,
      brightnessLift: 0,
      blackCard: true,
      muted: true,
      volume: 0,
    };
    const newTextId = `t_card_${Date.now()}`;
    const cardText: TextOverlay = {
      id: newTextId,
      clipIndex: idx + 1,
      text: 'ACT TITLE',
      subtext: 'SCENE BREAK',
      style: 'character_title',
      anim: 'pop',
      tone: 'white',
      positionY: 0.5,
      delayIn: 0.04,
      tailPad: 0.02,
    };
    updateProject((p) => {
      const arr = [...p.clips];
      arr.splice(idx + 1, 0, card);
      const shifted = p.texts.map((t) => (t.clipIndex > idx ? { ...t, clipIndex: t.clipIndex + 1 } : t));
      return { ...p, clips: arr, texts: [...shifted, cardText] };
    });
    setSelectedClipIdx(idx + 1);
    setSelectedTextId(newTextId);
    setTab('text');
    showNotice('Inserted Black Title Card + editable title overlay');
  };

  const addTextOnClip = (clipIdx: number) => {
    const id = `t_${Date.now()}`;
    const nt: TextOverlay = {
      id,
      clipIndex: clipIdx,
      text: 'NEW TEXT',
      style: 'thin_glow',
      anim: 'pop',
      tone: 'white',
      blendMode: 'screen',
      chromatic: true,
      positionX: 0.5,
      positionY: 0.5,
      delayIn: 0.08,
      tailPad: 0.04,
    };
    updateProject((p) => ({ ...p, texts: [...p.texts, nt] }));
    setSelectedTextId(id);
    setTab('text');
    showNotice(`Added text overlay on Clip #${clipIdx + 1}`);
  };

  const duplicateText = (ov: TextOverlay) => {
    const id = `t_${Date.now()}`;
    const nextIdx = Math.min((project?.clips.length || 1) - 1, ov.clipIndex + 1);
    const copy: TextOverlay = { ...ov, id, clipIndex: nextIdx };
    updateProject((p) => ({ ...p, texts: [...p.texts, copy] }));
    setSelectedTextId(id);
    showNotice(`Duplicated text onto Clip #${nextIdx + 1}`);
  };

  const applyClipFxToAll = (idx: number) => {
    if (!project) return;
    const src = project.clips[idx];
    if (!src) return;
    updateProject((p) => ({
      ...p,
      clips: p.clips.map((c, i) =>
        i === idx || c.blackCard
          ? c
          : {
              ...c,
              transitionIn: i === 0 ? 'cut' : src.transitionIn,
              transitionDuration: src.transitionDuration,
              shake: src.shake,
              velocityCurve: src.velocityCurve,
              brightnessLift: src.brightnessLift,
              keyframes: src.keyframes ? { ...src.keyframes } : c.keyframes,
            }
      ),
    }));
    showNotice('Applied transition, velocity & shake style to all video clips');
  };

  const quickClipFeedback = async (rating: 'approve' | 'reject', clip: ClipItem) => {
    try {
      const summary =
        rating === 'approve'
          ? `Liked "${clip.label}" (${clip.transitionIn}, ${(clip.cutInZoom || 1).toFixed(2)}x cut-in, ${clip.speed}x speed)`
          : `Avoid "${clip.label}" style (${clip.transitionIn}, ${clip.phase || 'volley'} phase, ${clip.speed}x speed)`;
      const lesson =
        rating === 'approve'
          ? `Repeat this ${clip.phase || 'volley'} craft choice: ${clip.transitionIn} transition with ${(clip.cutInZoom || 1).toFixed(2)}x zoom.`
          : `Avoid using ${clip.transitionIn} with ${clip.speed}x speed in ${clip.phase || 'volley'} sections like "${clip.label}".`;
      const res = await fetch('/api/brain/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rating,
          scope: clip.transitionIn !== 'cut' ? 'transition' : 'pacing',
          summary,
          lesson,
          clipLabel: clip.label,
        }),
      });
      if (res.ok) {
        setKbVersion((v) => v + 1);
        showNotice(
          rating === 'approve'
            ? `Saved positive preference from "${clip.label}" to AI Brain`
            : `Saved guardrail against "${clip.label}" style to AI Brain`
        );
      }
    } catch {
      showNotice('Could not save clip feedback');
    }
  };

  // Global editing keyboard shortcuts (Undo/Redo, Split, Delete, Step Clips)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (e.key.toLowerCase() === 's' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        splitClipAtPlayhead();
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        deleteClip(selectedClipIdx);
        return;
      }
      if (e.key === 'ArrowLeft' && project) {
        e.preventDefault();
        setSelectedClipIdx((cur) => Math.max(0, cur - 1));
        return;
      }
      if (e.key === 'ArrowRight' && project) {
        e.preventDefault();
        setSelectedClipIdx((cur) => Math.min(project.clips.length - 1, cur + 1));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo, splitClipAtPlayhead, deleteClip, selectedClipIdx, project]);

  const addClipFromMedia = (m: MediaAsset, insertAfterIdx?: number) => {
    if (m.type !== 'video') return;
    const newClip: ClipItem = {
      id: `clip_${Date.now()}`,
      mediaId: m.id,
      label: m.displayName.slice(0, 18),
      phase: 'volley',
      shotType: 'action',
      sourceStart: 0,
      sourceEnd: Math.min(m.duration || 3, 1.0),
      speed: 1,
      velocityCurve: 'flat',
      transitionIn: 'cut',
      transitionDuration: 0.14,
      shake: 0.5,
      cutInZoom: 1,
      brightnessLift: 0,
      muted: true,
      volume: 0.9,
    };
    const targetIdx = typeof insertAfterIdx === 'number' ? insertAfterIdx + 1 : (project?.clips.length || 0);
    updateProject((p) => {
      const arr = [...p.clips];
      arr.splice(targetIdx, 0, newClip);
      return {
        ...p,
        clips: arr,
        texts: p.texts.map((t) => (t.clipIndex >= targetIdx ? { ...t, clipIndex: t.clipIndex + 1 } : t)),
      };
    });
    setSelectedClipIdx(targetIdx);
    setTab('clips');
    showNotice(`Added "${newClip.label}" at Clip #${targetIdx + 1}`);
  };

  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    try {
      for (const file of Array.from(files)) {
        const fd = new FormData();
        fd.append('file', file);
        const res = await fetch('/api/upload', { method: 'POST', body: fd });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Upload failed');
        const asset = data.media as MediaAsset;
        setMedia((prev) => [...prev, asset]);
        if (asset.type === 'image') {
          updateProject((p) => ({
            ...p,
            avatarUrl: asset.url,
            texts: p.texts.map((t) => (t.style === 'outro_card' ? { ...t, avatarUrl: asset.url } : t)),
          }));
          showNotice('Updated outro avatar image');
        } else if (asset.type === 'audio') {
          updateProject((p) => ({ ...p, audio: { ...p.audio, mediaId: asset.id, startOffset: 0 } }));
          showNotice(`Loaded audio "${asset.displayName}"`);
        } else {
          setSelectedVideoIds((prev) => (prev.includes(asset.id) ? prev : [...prev, asset.id]));
          showNotice(`Uploaded "${asset.displayName}" — click Auto-Edit to sync all uploaded clips`);
        }
      }
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setUploading(false);
    }
  };

  const handleTranscribeAudio = async () => {
    if (isTranscribing || !project?.audio.mediaId) return;
    setIsTranscribing(true);
    showNotice('Transcribing master audio with word-level timestamps...');
    try {
      const res = await fetch('/api/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioId: project.audio.mediaId,
          startOffset: project.audio.startOffset || 0,
          duration: project.desiredLength || 30,
          fps: 30,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Transcription failed');
      const words = Array.isArray(data.words) ? data.words : [];
      if (words.length > 0) {
        setCustomLyrics(words.map((w: { word: string }) => w.word).join(', '));
        showNotice(`Transcribed ${words.length} timestamped words from master audio`);
      } else {
        showNotice('Instrumental track detected (no audible vocals in window)');
      }
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Transcription failed');
    } finally {
      setIsTranscribing(false);
    }
  };

  const handleAutoEdit = async (styleOverride?: StylePresetId) => {
    if (isAnalyzing || isRendering) return;
    const style = styleOverride || activeStyle;
    const availVideos = media.filter((m) => m.type === 'video' && !isReferenceAssetName(m.name));
    const chosenIds =
      selectedVideoIds.length > 0
        ? selectedVideoIds.filter((id) => availVideos.some((v) => v.id === id))
        : availVideos.map((v) => v.id);

    if (chosenIds.length === 0) {
      showNotice('Upload at least one video first');
      setTab('media');
      return;
    }

    setIsAnalyzing(true);
    if (styleOverride) setActiveStyle(styleOverride);
    showNotice('Ingesting scenes, beat grid & word-level lyrics...');
    try {
      const res = await fetch('/api/auto-edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoIds: chosenIds,
          audioId: project?.audio.mediaId || null,
          style,
          targetDuration: project?.desiredLength || 30,
          theme: project?.theme || '',
          customLyrics,
          creatorName: project?.creatorName || 'XADER',
          socialHandles: project?.socialHandles || '@tiktok · @instagram · @youtube',
          avatarUrl: project?.avatarUrl || DEFAULT_AVATAR_URL,
          fps: 30,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Auto-edit failed');
      const next = data.project as ProjectData;
      setProject(next);
      setSelectedClipIdx(0);
      setSelectedTextId(next.texts[0]?.id || null);
      setDirty(false);
      setPreviewMode('live');
      setSeekTarget({ time: 0, seq: Date.now() });
      if (next.analysis) {
        const a = next.analysis;
        showNotice(
          `Live preview ready · ${a.shotsDetected} shots · ${a.bpm} BPM · ${Math.round((a.hardCutRatio || 0.7) * 100)}% hard cuts`
        );
      }
      setIsAnalyzing(false);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Auto-edit failed');
      setIsAnalyzing(false);
    }
  };

  const handleSwitchStyle = (styleId: StylePresetId) => {
    setActiveStyle(styleId);
    const next = buildProjectForStyle(media, styleId);
    setProject(next);
    setSelectedClipIdx(0);
    setSelectedTextId(next.texts[0]?.id || null);
    setDirty(false);
    setPreviewMode('live');
    setSeekTarget({ time: 0, seq: Date.now() });
    const label = STYLE_PRESETS.find((s) => s.id === styleId)?.label || styleId;
    showNotice(`${label} loaded — press Space to play live`);
  };

  const handleReset = () => {
    localStorage.removeItem(STORAGE_KEY);
    handleSwitchStyle('monster_trio');
  };

  const jumpToTime = (sec: number) => {
    const safe = Math.max(0, Math.min(Math.max(0, totalDuration - 0.01), sec));
    setCurrentTime(safe);
    setSeekTarget({ time: safe, seq: Date.now() });
    if (videoRef.current) {
      videoRef.current.currentTime = safe;
    }
  };

  const handleLiveTimeChange = useCallback((t: number, activeIdx: number) => {
    setCurrentTime(t);
    setPlayingClipIdx((prev) => (prev === activeIdx ? prev : activeIdx));
  }, []);

  const scrubTimelineFromClientX = (clientX: number) => {
    const tracks = timelineTracksRef.current;
    if (!tracks || totalDuration <= 0.05) return;
    const rect = tracks.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    jumpToTime(frac * totalDuration);
  };

  if (booting || !project) {
    return (
      <div className="h-screen w-screen bg-[#0D0D10] text-[#F4F4F6] flex flex-col items-center justify-center gap-3">
        <Loader2 className="w-6 h-6 animate-spin text-[#E53935]" />
        <span className="text-sm text-[#A1A1AA]">Loading KinetiCut...</span>
      </div>
    );
  }

  const selectedClip = project.clips[selectedClipIdx] || project.clips[0];
  const selectedClipMedia = media.find((m) => m.id === selectedClip?.mediaId);
  const selectedText = project.texts.find((t) => t.id === selectedTextId) || project.texts[0] || null;
  const audioAssets = media.filter((m) => m.type === 'audio');
  const videoAssets = media.filter((m) => m.type === 'video' && !isReferenceAssetName(m.name));

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-[#0B0B0F] text-[#F4F4F7]">
      {/* Studio Top Navigation & Action Toolbar */}
      <header className="h-11 shrink-0 px-3 flex items-center justify-between gap-2.5 bg-[#101015] border-b border-[#22222E]">
        {/* Left: Studio Identity, Project Title & Preview Source Switch */}
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-7 h-7 rounded-md bg-[#E53935] shadow-[0_2px_10px_rgba(229,57,53,0.35)] flex items-center justify-center shrink-0">
            <Film className="w-3.5 h-3.5 text-white" />
          </div>
          <span className="font-semibold text-[14.5px] tracking-tight text-white whitespace-nowrap">
            KinetiCut
          </span>
          <span className="text-[#343446] select-none">/</span>
          <input
            value={project.name}
            onChange={(e) => updateProject((p) => ({ ...p, name: e.target.value }))}
            title="Click to rename project"
            className="bg-transparent hover:bg-[#171720] focus:bg-[#171720] border border-transparent focus:border-[#323244] rounded-md px-2 py-1 text-[12.5px] font-medium text-[#D8D8E4] focus:text-white focus:outline-none w-36 xl:w-44 truncate transition-colors"
          />
          {renderState?.videoUrl && (
            <div className="hidden sm:flex items-center bg-[#0A0A0E] border border-[#22222E] rounded-md p-0.5 shrink-0">
              <button
                type="button"
                onClick={() => setPreviewMode('live')}
                title="Instant 60fps live canvas preview"
                className={`h-6 px-2 text-[10.5px] font-medium rounded-sm cursor-pointer transition-colors whitespace-nowrap ${
                  previewMode === 'live' ? 'bg-[#242434] text-white' : 'text-[#86869A] hover:text-white'
                }`}
              >
                Live
              </button>
              <button
                type="button"
                onClick={() => setPreviewMode('mp4')}
                title="View rendered FFmpeg H.264 MP4"
                className={`h-6 px-2 text-[10.5px] font-medium rounded-sm cursor-pointer transition-colors whitespace-nowrap ${
                  previewMode === 'mp4' ? 'bg-[#E53935] text-white' : 'text-[#86869A] hover:text-white'
                }`}
              >
                MP4{dirty ? ' *' : ''}
              </button>
            </div>
          )}
        </div>

        {/* Center: Editing Mode Segmented Switcher */}
        <div
          className="hidden lg:flex items-center bg-[#0A0A0E] border border-[#22222E] rounded-lg p-0.5 shrink-0"
          role="tablist"
          aria-label="Editing Style Mode"
        >
          {STYLE_PRESETS.map((sp) => {
            const isModeActive = activeStyle === sp.id;
            return (
              <button
                key={sp.id}
                type="button"
                role="tab"
                aria-selected={isModeActive}
                title={sp.summary}
                onClick={() => handleSwitchStyle(sp.id)}
                className={`relative h-7 px-2.5 text-[11px] font-medium rounded-md whitespace-nowrap cursor-pointer transition-all duration-150 ${
                  isModeActive
                    ? 'bg-[#21212E] text-white shadow-sm'
                    : 'text-[#86869A] hover:text-[#E4E4EC] hover:bg-[#15151E]'
                }`}
              >
                {sp.label}
                {isModeActive && (
                  <span className="absolute left-2 right-2 bottom-0.5 h-[2px] rounded-full bg-[#E53935]" />
                )}
              </button>
            );
          })}
        </div>

        {/* Right: AI Tools, Utilities & Prominent Render / Export Actions */}
        <div className="flex items-center gap-1.5 shrink-0">
          {/* AI & Auto-Edit Group */}
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setTab('ai')}
              title="Open AI Editing Brain (Study References, Original AI Direction, Knowledge Base, Self-Critique)"
              className={`h-8 px-2.5 text-[11.5px] font-semibold rounded-md flex items-center gap-1.5 cursor-pointer transition-all duration-150 active:scale-[0.98] whitespace-nowrap border ${
                tab === 'ai'
                  ? 'bg-[#7C3AED]/20 border-[#8B5CF6]/70 text-[#EDE9FE] shadow-[0_0_12px_rgba(139,92,246,0.2)]'
                  : 'bg-[#171624] hover:bg-[#211E33] border-[#2C2845] text-[#DDD6FE]'
              }`}
            >
              <Brain className="w-3.5 h-3.5 text-[#A78BFA] shrink-0" />
              <span>AI Brain</span>
            </button>

            <button
              type="button"
              disabled={isAnalyzing}
              onClick={() => handleAutoEdit()}
              title="Analyze uploaded videos & audio and auto-generate a beat-locked edit"
              className="h-8 px-2.5 text-[11.5px] font-medium bg-[#181822] hover:bg-[#232332] border border-[#282836] text-[#E4E4EC] rounded-md flex items-center gap-1.5 cursor-pointer transition-all duration-150 active:scale-[0.98] disabled:opacity-50 whitespace-nowrap"
            >
              {isAnalyzing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#22D3EE]" />
              ) : (
                <Wand2 className="w-3.5 h-3.5 text-[#67E8F9]" />
              )}
              <span>{isAnalyzing ? 'Analyzing...' : 'Auto-Edit'}</span>
            </button>
          </div>

          <div className="h-5 w-px bg-[#242430] mx-0.5 hidden sm:block" />

          {/* Studio Utilities */}
          <div className="hidden sm:flex items-center gap-1">
            <button
              type="button"
              onClick={() => setRefModalOpen(true)}
              title="Inspect uploaded reference edits & style cues"
              className="h-8 px-2 text-[11.5px] font-medium text-[#9898AA] hover:text-white hover:bg-[#1B1B26] rounded-md flex items-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap"
            >
              <Eye className="w-3.5 h-3.5" />
              <span>Ref</span>
            </button>

            <button
              type="button"
              onClick={handleReset}
              title="Reset timeline to fresh starter edit"
              className="h-8 px-2 text-[11.5px] font-medium text-[#9898AA] hover:text-white hover:bg-[#1B1B26] rounded-md flex items-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset</span>
            </button>
          </div>

          <div className="h-5 w-px bg-[#242430] mx-0.5" />

          {/* Primary Output Group: Prominent Render MP4 + Export */}
          <button
            type="button"
            disabled={isRendering}
            onClick={() => handleRenderPreview()}
            title="Render a real H.264 FFmpeg MP4 preview on the server"
            className="relative overflow-hidden h-8 px-3 text-[11.5px] font-semibold rounded-md flex items-center gap-1.5 cursor-pointer transition-all duration-150 active:scale-[0.98] disabled:opacity-80 bg-[#E53935] hover:bg-[#F04B47] text-white shadow-[0_2px_12px_rgba(229,57,53,0.38)] whitespace-nowrap"
          >
            {isRendering && (
              <span
                className="absolute inset-y-0 left-0 bg-white/15 transition-all duration-200 pointer-events-none"
                style={{ width: `${renderState?.progress || 0}%` }}
              />
            )}
            <span className="relative flex items-center gap-1.5">
              {isRendering ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Play className="w-3.5 h-3.5 fill-current" />
              )}
              <span className="tabular-nums">
                {isRendering ? `Rendering ${renderState?.progress || 0}%` : 'Render MP4'}
              </span>
            </span>
          </button>

          <button
            type="button"
            onClick={() => {
              if (!isExporting) {
                if (dirty) {
                  setExportJob(null);
                } else if (!exportJob && renderState?.status === 'done') {
                  setExportJob(renderState);
                }
              }
              setExportOpen(true);
            }}
            title="Export final MP4 & EDL / Captions / Shot List deliverables"
            className="h-8 px-3 text-[11.5px] font-semibold bg-[#F4F4F7] hover:bg-white text-[#0B0B0F] rounded-md flex items-center gap-1.5 cursor-pointer transition-all duration-150 active:scale-[0.98] whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export</span>
          </button>
        </div>
      </header>

      {/* Main Workspace (Video Preview Stage + Resizable Right Inspector) */}
      <main className="flex-1 min-h-0 flex overflow-hidden">
        {/* Instant 60fps Live Preview Stage OR Rendered FFmpeg MP4 */}
        <section className="flex-1 min-w-0 min-h-0 stage-matte flex items-center justify-center relative overflow-hidden">
          {previewMode === 'mp4' && renderState?.videoUrl ? (
            <div className="w-full h-full p-1.5 flex items-center justify-center">
              <video
                key={renderState.videoUrl}
                ref={videoRef}
                src={renderState.videoUrl}
                controls
                playsInline
                preload="auto"
                onTimeUpdate={(e) => {
                  const t = e.currentTarget.currentTime || 0;
                  setCurrentTime(t);
                  const idx = timings.findIndex((it) => t >= it.start && t < it.end);
                  if (idx >= 0) setPlayingClipIdx(idx);
                }}
                className="w-full h-full object-contain bg-black rounded-md ring-1 ring-white/[0.08] shadow-2xl"
              />
            </div>
          ) : (
            <LivePreviewStage
              project={project}
              media={media}
              seekTarget={seekTarget}
              bypassTransitionClipId={bypassTransitionClipId}
              onTimeChange={handleLiveTimeChange}
              onUnmuteProjectAudio={() =>
                updateProject((p) => ({ ...p, audio: { ...p.audio, muted: false } }))
              }
              onVolumeChange={(vol) =>
                updateProject((p) => ({ ...p, audio: { ...p.audio, volume: vol } }))
              }
            />
          )}

          {isRendering && (
            <div className="absolute top-4 left-1/2 -translate-x-1/2 px-3.5 py-2 rounded-lg bg-[#111118]/92 backdrop-blur-md border border-[#2E2E40] shadow-2xl text-[12px] flex items-center gap-2.5 z-20">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#E53935]" />
              <span className="font-medium text-white">Rendering FFmpeg MP4</span>
              <span className="font-mono tabular-nums text-[#FCA5A5]">{renderState?.progress || 0}%</span>
            </div>
          )}

          {notice && (
            <div className="absolute bottom-16 left-1/2 -translate-x-1/2 px-3.5 py-2 rounded-lg bg-[#151520]/95 backdrop-blur-md border border-[#2E2E42] text-[12px] text-[#F4F4F7] shadow-[0_8px_30px_rgba(0,0,0,0.55)] pointer-events-none z-20 max-w-[90%] truncate">
              {notice}
            </div>
          )}
        </section>

        {/* Resizable Vertical Splitter between Preview & Right Inspector */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize inspector panel"
          data-dragging={resizingPanel === 'inspector'}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            setResizingPanel('inspector');
            resizeDragRef.current = { kind: 'inspector', startPos: e.clientX, origSize: inspectorWidth };
          }}
          onPointerMove={(e) => {
            const drag = resizeDragRef.current;
            if (!drag || drag.kind !== 'inspector') return;
            const delta = drag.startPos - e.clientX;
            setInspectorWidth(Math.max(300, Math.min(480, Math.round(drag.origSize + delta))));
          }}
          onPointerUp={(e) => {
            if (resizeDragRef.current?.kind === 'inspector') {
              resizeDragRef.current = null;
              setResizingPanel(null);
            }
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
          }}
          onPointerCancel={() => {
            resizeDragRef.current = null;
            setResizingPanel(null);
          }}
          title="Drag to resize inspector"
          className="studio-splitter-v"
        />

        {/* Refined Resizable Right Inspector */}
        <aside
          style={{ width: `${inspectorWidth}px` }}
          className="shrink-0 bg-[#121218] flex flex-col min-h-0 overflow-hidden"
        >
          {/* Visually Distinct 8-Tab Navigation Rail */}
          <nav
            aria-label="Studio Inspector Tabs"
            className="shrink-0 grid grid-cols-8 bg-[#0C0C11] border-b border-[#22222E] px-1 pt-1 gap-0.5"
          >
            {([
              ['ai', 'AI', Brain, 'AI Editing Brain: Direct, Study, Knowledge Base & Critique'],
              ['clips', 'Clips', Film, 'Selected clip timing, transitions, cut-ins & motion'],
              ['transitions', 'Trans', Shuffle, 'AI Transition Engine: Multimodal Analysis, 7 Families, Shake, Keyframes & SFX'],
              ['nodes', 'Nodes', GitBranch, 'Per-clip visual effect node pipeline'],
              ['text', 'Text', Type, 'Typography overlays, styles & keyframed motion'],
              ['audio', 'Audio', Music, 'Master soundtrack, offset, fades & volume'],
              ['grade', 'Grade', SlidersHorizontal, 'Color grading, halation, vignette & presets'],
              ['media', 'Media', Upload, 'Project media library & file uploads'],
            ] as const).map(([id, label, Icon, tip]) => {
              const active = tab === id;
              const isAiTab = id === 'ai' || id === 'transitions';
              return (
                <button
                  key={id}
                  type="button"
                  title={tip}
                  onClick={() => setTab(id)}
                  className={`py-2 rounded-t-md flex flex-col items-center gap-1 text-[9.5px] font-medium cursor-pointer relative transition-all duration-150 ${
                    active
                      ? isAiTab
                        ? 'text-[#EDE9FE] bg-[#161522]'
                        : 'text-white bg-[#16161F]'
                      : 'text-[#7C7C8E] hover:text-[#D4D4E0] hover:bg-[#13131B]'
                  }`}
                >
                  <Icon
                    className={`w-3.5 h-3.5 transition-transform duration-150 ${
                      active
                        ? id === 'transitions'
                          ? 'text-[#22D3EE] scale-105'
                          : isAiTab
                            ? 'text-[#A78BFA] scale-105'
                            : 'text-[#F4F4F7] scale-105'
                        : ''
                    }`}
                  />
                  <span>{label}</span>
                  {active && (
                    <span
                      className={`absolute left-1 right-1 bottom-0 h-[2px] rounded-full ${
                        id === 'transitions'
                          ? 'bg-[#22D3EE]'
                          : isAiTab
                            ? 'bg-[#8B5CF6]'
                            : 'bg-[#E53935]'
                      }`}
                    />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Independently Scrollable Inspector Body */}
          <div className="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-4 text-[12px]">
            {/* AI BRAIN TAB */}
            {tab === 'ai' && (
              <AIBrainPanel
                project={project}
                media={media}
                selectedClipIdx={selectedClipIdx}
                selectedVideoIds={selectedVideoIds}
                onToggleVideoId={(id) =>
                  setSelectedVideoIds((cur) => {
                    const base = cur.length > 0 ? cur : videoAssets.map((v) => v.id);
                    return base.includes(id)
                      ? base.length > 1
                        ? base.filter((x) => x !== id)
                        : base
                      : [...base, id];
                  })
                }
                customLyrics={customLyrics}
                onApplyDirectedProject={(next) => {
                  updateProject(() => next, true);
                  setSelectedClipIdx(0);
                  setSelectedTextId(next.texts[0]?.id || null);
                  setPreviewMode('live');
                  setSeekTarget({ time: 0, seq: Date.now() });
                }}
                onApplyRefinedTimeline={(refinedClips, refinedGrade) => {
                  updateProject(
                    (p) => ({
                      ...p,
                      clips: refinedClips,
                      grade: refinedGrade,
                    }),
                    true
                  );
                }}
                onMediaUploaded={(asset) => {
                  setMedia((cur) => (cur.some((m) => m.id === asset.id) ? cur : [...cur, asset]));
                }}
                onNotify={showNotice}
                externalKnowledgeVersion={kbVersion}
              />
            )}

            {/* AI TRANSITION ENGINE TAB */}
            {tab === 'transitions' && (
              <TransitionEnginePanel
                project={project}
                media={media}
                selectedClipIdx={selectedClipIdx}
                onSelectClip={(idx) => {
                  setSelectedClipIdx(idx);
                  const tm = timings[idx];
                  if (tm) jumpToTime(Math.max(0, tm.start - 0.15));
                }}
                onUpdateClip={(idx, patch) => updateClip(idx, patch)}
                onBulkApplyTransitions={(updates: Array<{ clipIndex: number; transition: AITransitionSpec }>) => {
                  updateProject((p) => {
                    const nextClips = [...p.clips];
                    for (const u of updates) {
                      if (nextClips[u.clipIndex]) {
                        nextClips[u.clipIndex] = { ...nextClips[u.clipIndex], aiTransition: u.transition };
                      }
                    }
                    return { ...p, clips: nextClips };
                  });
                }}
                onPreviewTransitionAt={(clipIdx, bypassAi) => {
                  const tm = timings[clipIdx];
                  if (!tm) return;
                  setPreviewMode('live');
                  setBypassTransitionClipId(bypassAi ? tm.clip.id : null);
                  const preRoll = Math.max(0, tm.start - 0.55);
                  setSeekTarget({ time: preRoll, seq: Date.now(), autoPlay: true });
                }}
                bypassTransitionClipId={bypassTransitionClipId}
                onSetBypassTransitionClipId={setBypassTransitionClipId}
                onNotice={showNotice}
              />
            )}

            {/* CLIPS TAB */}
            {tab === 'clips' && selectedClip && (
              <>
                <div className="flex items-center justify-between">
                  <div className="min-w-0">
                    <div className="text-[11px] uppercase tracking-wider text-[#71717A]">
                      Clip #{selectedClipIdx + 1} of {project.clips.length}
                    </div>
                    <input
                      value={selectedClip.label}
                      onChange={(e) => updateClip(selectedClipIdx, { label: e.target.value })}
                      className="mt-0.5 w-full bg-transparent font-semibold text-[14px] text-white focus:outline-none border-b border-transparent focus:border-[#E53935]"
                    />
                  </div>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => moveClip(selectedClipIdx, -1)}
                      className="p-1 text-[#A1A1AA] hover:text-white hover:bg-[#22222B] rounded cursor-pointer"
                      title="Move earlier"
                    >
                      <ArrowUp className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => moveClip(selectedClipIdx, 1)}
                      className="p-1 text-[#A1A1AA] hover:text-white hover:bg-[#22222B] rounded cursor-pointer"
                      title="Move later"
                    >
                      <ArrowDown className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => duplicateClip(selectedClipIdx)}
                      className="p-1 text-[#A1A1AA] hover:text-white hover:bg-[#22222B] rounded cursor-pointer"
                      title="Duplicate clip"
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => deleteClip(selectedClipIdx)}
                      className="p-1 text-[#A1A1AA] hover:text-[#E53935] hover:bg-[#22222B] rounded cursor-pointer"
                      title="Delete clip"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {/* Editable Source Video Selector */}
                <label className="block space-y-1">
                  <div className="flex justify-between text-[#A1A1AA]">
                    <span>Source Video</span>
                    {selectedClipMedia && (
                      <span className="font-mono text-[10.5px] text-[#71717A]">{fmtSec(selectedClipMedia.duration)}</span>
                    )}
                  </div>
                  <select
                    value={selectedClip.mediaId}
                    onChange={(e) => {
                      const nextVid = media.find((m) => m.id === e.target.value);
                      const maxD = nextVid?.duration || 30;
                      const curSpan = Math.max(0.24, selectedClip.sourceEnd - selectedClip.sourceStart);
                      const nextStart = Math.min(selectedClip.sourceStart, Math.max(0, maxD - curSpan));
                      const nextEnd = Math.min(maxD, Number((nextStart + curSpan).toFixed(2)));
                      updateClip(selectedClipIdx, {
                        mediaId: e.target.value,
                        sourceStart: Number(nextStart.toFixed(2)),
                        sourceEnd: Math.max(Number((nextStart + 0.2).toFixed(2)), nextEnd),
                      });
                    }}
                    className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white focus:outline-none focus:border-[#E53935]"
                  >
                    {videoAssets.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.displayName} ({fmtSec(v.duration)})
                      </option>
                    ))}
                  </select>
                </label>

                {/* Quick Manual Edit Actions */}
                <div className="grid grid-cols-4 gap-1">
                  <button
                    type="button"
                    onClick={splitClipAtPlayhead}
                    title="Split clip at playhead or midpoint (S)"
                    className="h-7 px-1.5 rounded bg-[#1B1B24] hover:bg-[#272735] border border-[#2B2B38] text-[10.5px] text-[#E4E4E7] flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <Scissors className="w-3 h-3 text-[#E53935]" />
                    Split
                  </button>
                  <button
                    type="button"
                    onClick={() => insertCutInAfter(selectedClipIdx)}
                    title="Insert a sharp 0.28s 1.34x cut-in right after this clip"
                    className="h-7 px-1.5 rounded bg-[#1B1B24] hover:bg-[#272735] border border-[#2B2B38] text-[10.5px] text-[#E4E4E7] flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <Zap className="w-3 h-3 text-amber-400" />
                    Cut-In
                  </button>
                  <button
                    type="button"
                    onClick={() => insertBlackCardAfter(selectedClipIdx)}
                    title="Insert a black intertitle card after this clip"
                    className="h-7 px-1.5 rounded bg-[#1B1B24] hover:bg-[#272735] border border-[#2B2B38] text-[10.5px] text-[#E4E4E7] flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <Square className="w-3 h-3 text-[#A1A1AA]" />
                    Card
                  </button>
                  <button
                    type="button"
                    onClick={() => addTextOnClip(selectedClipIdx)}
                    title="Add a new editable text overlay on this clip"
                    className="h-7 px-1.5 rounded bg-[#1B1B24] hover:bg-[#272735] border border-[#2B2B38] text-[10.5px] text-[#E4E4E7] flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <Type className="w-3 h-3 text-sky-400" />
                    +Text
                  </button>
                </div>

                {/* Direct Duration & Pacing Presets */}
                {(() => {
                  const rawDur = Math.max(0.15, (selectedClip.sourceEnd - selectedClip.sourceStart) / Math.max(0.3, selectedClip.speed || 1));
                  const maxD = selectedClipMedia?.duration || 60;
                  const setClipDuration = (targetDurSec: number) => {
                    const safeDur = Math.max(0.18, Math.min(12, targetDurSec));
                    const neededSpan = safeDur * Math.max(0.3, selectedClip.speed || 1);
                    let nextStart = selectedClip.sourceStart;
                    let nextEnd = nextStart + neededSpan;
                    if (nextEnd > maxD) {
                      nextEnd = maxD;
                      nextStart = Math.max(0, maxD - neededSpan);
                    }
                    updateClip(selectedClipIdx, {
                      sourceStart: Number(nextStart.toFixed(2)),
                      sourceEnd: Number(Math.max(nextStart + 0.18, nextEnd).toFixed(2)),
                    });
                  };
                  return (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-[#A1A1AA]">
                        <span>Clip Length (Pacing)</span>
                        <div className="flex items-center gap-1">
                          <input
                            type="number"
                            step={0.05}
                            min={0.18}
                            max={12}
                            value={Number(rawDur.toFixed(2))}
                            onChange={(e) => setClipDuration(Number(e.target.value) || 0.5)}
                            className="w-16 h-6 px-1.5 bg-[#1A1A22] border border-[#2A2A34] rounded text-right font-mono text-[11px] text-white"
                          />
                          <span className="text-[10.5px] text-[#71717A]">s</span>
                        </div>
                      </div>
                      <div className="grid grid-cols-4 gap-1">
                        {([
                          ['0.28s', 0.28],
                          ['0.54s', 0.54],
                          ['0.95s', 0.95],
                          ['1.40s', 1.4],
                        ] as const).map(([lbl, d]) => (
                          <button
                            key={lbl}
                            type="button"
                            onClick={() => setClipDuration(d)}
                            className="h-6 rounded bg-[#181821] hover:bg-[#252534] border border-[#272734] font-mono text-[10px] text-[#CBD5E1] cursor-pointer"
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })()}

                {/* Source Frame Position Scrub Slider (moves In+Out window across full video!) */}
                {!selectedClip.blackCard && selectedClipMedia && selectedClipMedia.duration > 1 && (
                  <label className="block space-y-1">
                    <div className="flex justify-between text-[#A1A1AA]">
                      <span>Source Frame Window</span>
                      <span className="font-mono text-[10.5px] text-white">
                        {selectedClip.sourceStart.toFixed(2)}s – {selectedClip.sourceEnd.toFixed(2)}s
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={Math.max(0.1, Number((selectedClipMedia.duration - Math.max(0.2, selectedClip.sourceEnd - selectedClip.sourceStart)).toFixed(2)))}
                      step={0.05}
                      value={Math.min(selectedClip.sourceStart, Math.max(0, selectedClipMedia.duration - 0.2))}
                      onChange={(e) => {
                        const span = Math.max(0.2, selectedClip.sourceEnd - selectedClip.sourceStart);
                        const nextStart = Number(e.target.value);
                        const nextEnd = Math.min(selectedClipMedia.duration, Number((nextStart + span).toFixed(2)));
                        updateClip(selectedClipIdx, { sourceStart: nextStart, sourceEnd: nextEnd });
                      }}
                      className="studio-slider"
                    />
                  </label>
                )}

                <div className="grid grid-cols-2 gap-2.5">
                  <label className="block space-y-1">
                    <span className="text-[#A1A1AA]">In (sec)</span>
                    <input
                      type="number"
                      step={0.05}
                      min={0}
                      max={Math.max(0, (selectedClipMedia?.duration || 60) - 0.18)}
                      value={selectedClip.sourceStart}
                      onChange={(e) => {
                        const v = Math.max(0, Number(e.target.value));
                        updateClip(selectedClipIdx, {
                          sourceStart: v,
                          sourceEnd: Math.max(Number((v + 0.18).toFixed(2)), selectedClip.sourceEnd),
                        });
                      }}
                      className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white font-mono text-[11.5px]"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[#A1A1AA]">Out (sec)</span>
                    <input
                      type="number"
                      step={0.05}
                      min={selectedClip.sourceStart + 0.18}
                      max={selectedClipMedia?.duration || 60}
                      value={selectedClip.sourceEnd}
                      onChange={(e) =>
                        updateClip(selectedClipIdx, {
                          sourceEnd: Math.max(Number((selectedClip.sourceStart + 0.18).toFixed(2)), Number(e.target.value)),
                        })
                      }
                      className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white font-mono text-[11.5px]"
                    />
                  </label>
                </div>

                <label className="block space-y-1">
                  <div className="flex justify-between text-[#A1A1AA]">
                    <span>Transition In</span>
                  </div>
                  <select
                    value={selectedClip.transitionIn}
                    onChange={(e) => updateClip(selectedClipIdx, { transitionIn: e.target.value as TransitionKind })}
                    className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white focus:outline-none focus:border-[#E53935]"
                  >
                    {(Object.keys(TRANSITION_LABELS) as TransitionKind[]).map((k) => (
                      <option key={k} value={k}>
                        {TRANSITION_LABELS[k]}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block space-y-1">
                  <div className="flex justify-between text-[#A1A1AA]">
                    <span>Transition Duration</span>
                    <span className="font-mono text-white">{selectedClip.transitionDuration.toFixed(2)}s</span>
                  </div>
                  <input
                    type="range"
                    min={0.06}
                    max={0.8}
                    step={0.02}
                    value={selectedClip.transitionDuration}
                    onChange={(e) => updateClip(selectedClipIdx, { transitionDuration: Number(e.target.value) })}
                    className="studio-slider"
                  />
                </label>

                <label className="block space-y-1">
                  <div className="flex justify-between text-[#A1A1AA]">
                    <span>Speed</span>
                    <span className="font-mono text-white">{selectedClip.speed.toFixed(2)}×</span>
                  </div>
                  <input
                    type="range"
                    min={0.3}
                    max={3.0}
                    step={0.05}
                    value={selectedClip.speed}
                    onChange={(e) => updateClip(selectedClipIdx, { speed: Number(e.target.value) })}
                    className="studio-slider"
                  />
                </label>

                <label className="block space-y-1">
                  <div className="flex justify-between text-[#A1A1AA]">
                    <span>Velocity Curve (Time Remap)</span>
                  </div>
                  <select
                    value={selectedClip.velocityCurve || 'flat'}
                    onChange={(e) =>
                      updateClip(selectedClipIdx, { velocityCurve: e.target.value as VelocityCurve })
                    }
                    className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white focus:outline-none focus:border-[#E53935]"
                  >
                    {(Object.keys(VELOCITY_CURVE_LABELS) as VelocityCurve[]).map((vc) => (
                      <option key={vc} value={vc}>
                        {VELOCITY_CURVE_LABELS[vc]}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block space-y-1">
                  <div className="flex justify-between text-[#A1A1AA]">
                    <span>Cut-In Zoom</span>
                    <span className="font-mono text-white">{(selectedClip.cutInZoom ?? 1).toFixed(2)}×</span>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={1.65}
                    step={0.02}
                    value={selectedClip.cutInZoom ?? 1}
                    onChange={(e) => updateClip(selectedClipIdx, { cutInZoom: Number(e.target.value) })}
                    className="studio-slider"
                  />
                </label>

                <label className="block space-y-1">
                  <div className="flex justify-between text-[#A1A1AA]">
                    <span>Impact Shake</span>
                    <span className="font-mono text-white">{Math.round(selectedClip.shake * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={selectedClip.shake}
                    onChange={(e) => updateClip(selectedClipIdx, { shake: Number(e.target.value) })}
                    className="studio-slider"
                  />
                </label>

                <label className="block space-y-1">
                  <div className="flex justify-between text-[#A1A1AA]">
                    <span>Brightness Lift</span>
                    <span className="font-mono text-white">+{Math.round(selectedClip.brightnessLift * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={0.25}
                    step={0.01}
                    value={selectedClip.brightnessLift}
                    onChange={(e) => updateClip(selectedClipIdx, { brightnessLift: Number(e.target.value) })}
                    className="studio-slider"
                  />
                </label>

                <div className="grid grid-cols-2 gap-2 pt-1 border-t border-[#24242C]">
                  <label className="block space-y-1">
                    <span className="text-[#A1A1AA]">Edit Role</span>
                    <select
                      value={selectedClip.phase || 'volley'}
                      onChange={(e) => updateClip(selectedClipIdx, { phase: e.target.value as EditPhase })}
                      className="w-full h-7 px-1.5 bg-[#1A1A22] border border-[#2A2A34] rounded text-[11px] text-white"
                    >
                      {(Object.keys(PHASE_LABELS) as EditPhase[]).map((ph) => (
                        <option key={ph} value={ph}>
                          {PHASE_LABELS[ph]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[#A1A1AA]">Shot Framing</span>
                    <select
                      value={selectedClip.shotType || 'action'}
                      onChange={(e) => updateClip(selectedClipIdx, { shotType: e.target.value as ShotType })}
                      className="w-full h-7 px-1.5 bg-[#1A1A22] border border-[#2A2A34] rounded text-[11px] text-white"
                    >
                      {(Object.keys(SHOT_TYPE_LABELS) as ShotType[]).map((st) => (
                        <option key={st} value={st}>
                          {SHOT_TYPE_LABELS[st]}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <div className="space-y-2 pt-2 border-t border-[#24242C]">
                  <div className="flex items-center justify-between">
                    <span className="text-[#A1A1AA]">Clip Audio</span>
                    <button
                      type="button"
                      onClick={() =>
                        updateClip(selectedClipIdx, {
                          muted: selectedClip.muted === false ? true : false,
                          volume: selectedClip.muted !== false && !selectedClip.volume ? 0.85 : selectedClip.volume,
                        })
                      }
                      className={`h-7 px-2.5 rounded flex items-center gap-1.5 text-[11px] font-medium cursor-pointer ${
                        selectedClip.muted !== false ? 'bg-[#22222B] text-[#A1A1AA]' : 'bg-[#E53935]/20 text-[#FF8A80]'
                      }`}
                    >
                      {selectedClip.muted !== false ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
                      {selectedClip.muted !== false ? 'Muted' : 'Unmuted'}
                    </button>
                  </div>
                  {selectedClip.muted === false && (
                    <label className="block space-y-1">
                      <div className="flex justify-between text-[#A1A1AA]">
                        <span>Clip Volume</span>
                        <span className="font-mono text-white">{Math.round((selectedClip.volume ?? 0.85) * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={1.5}
                        step={0.05}
                        value={selectedClip.volume ?? 0.85}
                        onChange={(e) => updateClip(selectedClipIdx, { volume: Number(e.target.value) })}
                        className="studio-slider"
                      />
                    </label>
                  )}
                </div>

                <label className="flex items-center justify-between pt-1">
                  <span className="text-[#A1A1AA]">Black Card (Intertitle / Outro)</span>
                  <input
                    type="checkbox"
                    checked={Boolean(selectedClip.blackCard)}
                    onChange={(e) => updateClip(selectedClipIdx, { blackCard: e.target.checked })}
                    className="accent-[#E53935] cursor-pointer"
                  />
                </label>

                <button
                  type="button"
                  onClick={() => applyClipFxToAll(selectedClipIdx)}
                  className="w-full h-7 bg-[#1A1A23] hover:bg-[#252534] border border-[#2B2B39] rounded text-[11px] text-[#D4D4DC] cursor-pointer"
                >
                  Apply Transition &amp; Shake Style to All Clips
                </button>

                <div className="grid grid-cols-2 gap-1.5 pt-2 border-t border-[#24242C]">
                  <button
                    type="button"
                    onClick={() => quickClipFeedback('approve', selectedClip)}
                    className="h-7 rounded bg-[#14261C] hover:bg-[#1B3527] border border-[#244E36] text-[#86EFAC] text-[10.5px] flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <ThumbsUp className="w-3 h-3" />
                    AI: More Like This
                  </button>
                  <button
                    type="button"
                    onClick={() => quickClipFeedback('reject', selectedClip)}
                    className="h-7 rounded bg-[#2B1618] hover:bg-[#3A1E21] border border-[#5B262B] text-[#FCA5A5] text-[10.5px] flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <ThumbsDown className="w-3 h-3" />
                    AI: Avoid This
                  </button>
                </div>
              </>
            )}

            {/* NODES, KEYFRAMES & CUT-OUTS TAB */}
            {tab === 'nodes' && selectedClip && (() => {
              const kf = selectedClip.keyframes || { scaleStart: 1.18, scaleEnd: 1.0, curve: 'ease_out_exp' as KeyframeCurve };
              const nodes: EffectNode[] = selectedClip.nodes || [];
              const samplePts = Array.from({ length: 21 }, (_, idx) => {
                const u = idx / 20;
                const d = Math.max(0.25, selectedClip.sourceEnd - selectedClip.sourceStart);
                const t = u * d;
                let v = 0;
                if (kf.curve === 'snap_linear') v = u;
                else if (kf.curve === 'ease_in_out') v = 0.5 - 0.5 * Math.cos(Math.PI * u);
                else if (kf.curve === 'bounce') v = 1 - Math.exp(-8 * t) * Math.cos(22 * t);
                else v = 1 - Math.exp(-9.5 * t);
                const y = 44 - Math.max(-0.15, Math.min(1.15, v)) * 32;
                return `${(8 + u * 236).toFixed(1)},${y.toFixed(1)}`;
              }).join(' ');

              const updateKf = (patch: Partial<NonNullable<ClipItem['keyframes']>>) =>
                updateClip(selectedClipIdx, { keyframes: { ...kf, ...patch } });

              const toggleNode = (id: string) =>
                updateClip(selectedClipIdx, {
                  nodes: nodes.map((n) => (n.id === id ? { ...n, enabled: !n.enabled } : n)),
                });

              const setNodeStrength = (id: string, strength: number) =>
                updateClip(selectedClipIdx, {
                  nodes: nodes.map((n) => (n.id === id ? { ...n, strength } : n)),
                });

              const removeNode = (id: string) =>
                updateClip(selectedClipIdx, {
                  nodes: nodes.filter((n) => n.id !== id),
                });

              const addNode = (kind: EffectNodeKind) => {
                if (nodes.some((n) => n.kind === kind)) return;
                updateClip(selectedClipIdx, {
                  nodes: [...nodes, { id: `n_${Date.now()}_${kind}`, kind, enabled: true, strength: 0.8 }],
                });
              };

              return (
                <>
                  <div className="space-y-2">
                    <div className="text-[11px] uppercase tracking-wider text-[#71717A]">
                      Keyframe Graph · Clip #{selectedClipIdx + 1}
                    </div>
                    <div className="bg-[#0E0E13] border border-[#24242F] rounded p-2">
                      <svg viewBox="0 0 252 54" className="w-full h-[54px] block">
                        <line x1="8" y1="44" x2="244" y2="44" stroke="#242430" strokeWidth="1" />
                        <line x1="8" y1="12" x2="244" y2="12" stroke="#242430" strokeDasharray="3 3" strokeWidth="1" />
                        <polyline fill="none" stroke="#E53935" strokeWidth="2.2" points={samplePts} />
                        <circle cx="8" cy="44" r="3.5" fill="#F4F4F6" />
                        <circle cx="244" cy="12" r="3.5" fill="#E53935" />
                      </svg>
                    </div>
                    <select
                      value={kf.curve}
                      onChange={(e) => updateKf({ curve: e.target.value as KeyframeCurve })}
                      className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white"
                    >
                      {(Object.keys(CURVE_LABELS) as KeyframeCurve[]).map((c) => (
                        <option key={c} value={c}>{CURVE_LABELS[c]}</option>
                      ))}
                    </select>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="block space-y-1">
                        <div className="flex justify-between text-[#A1A1AA]">
                          <span>Scale In</span>
                          <span className="font-mono text-white">{kf.scaleStart.toFixed(2)}×</span>
                        </div>
                        <input
                          type="range" min={1} max={1.5} step={0.02}
                          value={kf.scaleStart}
                          onChange={(e) => updateKf({ scaleStart: Number(e.target.value) })}
                          className="studio-slider"
                        />
                      </label>
                      <label className="block space-y-1">
                        <div className="flex justify-between text-[#A1A1AA]">
                          <span>Scale Out</span>
                          <span className="font-mono text-white">{kf.scaleEnd.toFixed(2)}×</span>
                        </div>
                        <input
                          type="range" min={1} max={1.5} step={0.02}
                          value={kf.scaleEnd}
                          onChange={(e) => updateKf({ scaleEnd: Number(e.target.value) })}
                          className="studio-slider"
                        />
                      </label>
                    </div>
                  </div>

                  <div className="space-y-1.5 pt-2 border-t border-[#24242C]">
                    <span className="text-[11px] uppercase tracking-wider text-[#71717A]">Cut-Out / Depth Layer</span>
                    <div className="grid grid-cols-3 gap-1">
                      {([
                        ['none', 'Full'],
                        ['focus_depth', 'Focus Depth'],
                        ['split_duo', 'Split Duo'],
                      ] as Array<[CutoutMode, string]>).map(([mode, lbl]) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => updateClip(selectedClipIdx, { cutoutMode: mode })}
                          className={`h-7 rounded text-[11px] font-medium cursor-pointer border ${
                            (selectedClip.cutoutMode || 'none') === mode
                              ? 'bg-[#E53935]/20 border-[#E53935] text-white'
                              : 'bg-[#1A1A22] border-[#2A2A34] text-[#A1A1AA] hover:text-white'
                          }`}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1.5 pt-2 border-t border-[#24242C]">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] uppercase tracking-wider text-[#71717A]">Effect Node Graph</span>
                      <span className="text-[10px] font-mono text-[#71717A]">{nodes.filter((n) => n.enabled).length} active</span>
                    </div>

                    {nodes.length === 0 ? (
                      <div className="text-[11px] text-[#71717A] bg-[#16161E] border border-dashed border-[#2B2B36] rounded p-2.5 text-center">
                        No effect nodes on this clip yet — add one below or click Auto-Edit.
                      </div>
                    ) : (
                      <div className="space-y-0">
                        {nodes.map((node, ni) => (
                          <div key={node.id} className="flex flex-col items-center">
                            {ni > 0 && <div className="w-[2px] h-2.5 bg-[#3B3B4D]" />}
                            <div
                              className={`w-full rounded border p-2 space-y-1.5 ${
                                node.enabled ? 'bg-[#191922] border-[#38384A]' : 'bg-[#131319] border-[#23232C] opacity-60'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <button
                                  type="button"
                                  onClick={() => toggleNode(node.id)}
                                  className="flex items-center gap-2 text-left cursor-pointer"
                                >
                                  <span
                                    className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                                      node.enabled ? 'bg-[#E53935]' : 'bg-[#4B4B59]'
                                    }`}
                                  />
                                  <span className="font-medium text-white text-[11.5px]">{NODE_LABELS[node.kind]}</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => removeNode(node.id)}
                                  className="p-0.5 text-[#71717A] hover:text-red-400 cursor-pointer"
                                >
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              </div>
                              <div className="flex items-center gap-2">
                                <input
                                  type="range" min={0.1} max={1} step={0.05}
                                  value={node.strength}
                                  disabled={!node.enabled}
                                  onChange={(e) => setNodeStrength(node.id, Number(e.target.value))}
                                  className="studio-slider flex-1"
                                />
                                <span className="text-[10px] font-mono text-[#A1A1AA] w-8 text-right">
                                  {Math.round(node.strength * 100)}%
                                </span>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="flex flex-wrap gap-1 pt-2">
                      {(Object.keys(NODE_LABELS) as EffectNodeKind[])
                        .filter((k) => !nodes.some((n) => n.kind === k))
                        .map((k) => (
                          <button
                            key={k}
                            type="button"
                            onClick={() => addNode(k)}
                            className="h-6 px-2 rounded bg-[#1A1A22] hover:bg-[#262634] border border-[#2A2A34] text-[10px] text-[#CBD5E1] cursor-pointer"
                          >
                            + {NODE_LABELS[k]}
                          </button>
                        ))}
                    </div>
                  </div>
                </>
              );
            })()}

            {/* TEXT TAB */}
            {tab === 'text' && (
              <>
                <div className="flex items-center justify-between">
                  <span className="text-[11px] uppercase tracking-wider text-[#71717A]">
                    Overlays ({project.texts.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const id = `t_${Date.now()}`;
                      const nt: TextOverlay = {
                        id,
                        clipIndex: selectedClipIdx,
                        text: 'NEW TEXT',
                        style: 'floating_lyric',
                        tone: 'white',
                        positionY: 0.5,
                        delayIn: 0.1,
                        tailPad: 0.06,
                      };
                      updateProject((p) => ({ ...p, texts: [...p.texts, nt] }));
                      setSelectedTextId(id);
                    }}
                    className="h-6 px-2 bg-[#23232D] hover:bg-[#30303D] rounded text-[11px] flex items-center gap-1 cursor-pointer"
                  >
                    <Plus className="w-3 h-3" /> Add Text
                  </button>
                </div>

                <div className="space-y-1 max-h-36 overflow-y-auto pr-1">
                  {project.texts.map((ov) => (
                    <button
                      key={ov.id}
                      type="button"
                      onClick={() => setSelectedTextId(ov.id)}
                      className={`w-full px-2.5 py-1.5 rounded text-left flex items-center justify-between gap-2 cursor-pointer border ${
                        selectedText?.id === ov.id
                          ? 'bg-[#1D1D26] border-[#E53935]/70 text-white'
                          : 'bg-[#18181F] border-transparent text-[#A1A1AA] hover:text-white'
                      }`}
                    >
                      <span className="truncate font-medium">{ov.text.replace(/\n/g, ' / ')}</span>
                      <span className="text-[10px] font-mono text-[#71717A] shrink-0">#{ov.clipIndex + 1}</span>
                    </button>
                  ))}
                </div>

                {selectedText && (
                  <div className="pt-3 border-t border-[#24242C] space-y-3">
                    <label className="block space-y-1">
                      <span className="text-[#A1A1AA]">Text (Enter for 2 lines)</span>
                      <textarea
                        rows={2}
                        value={selectedText.text}
                        onChange={(e) =>
                          updateProject((p) => ({
                            ...p,
                            texts: p.texts.map((t) => (t.id === selectedText.id ? { ...t, text: e.target.value } : t)),
                          }))
                        }
                        className="w-full p-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white focus:outline-none focus:border-[#E53935] resize-none"
                      />
                    </label>

                    <label className="block space-y-1">
                      <span className="text-[#A1A1AA]">Style</span>
                      <select
                        value={selectedText.style}
                        onChange={(e) =>
                          updateProject((p) => ({
                            ...p,
                            texts: p.texts.map((t) =>
                              t.id === selectedText.id ? { ...t, style: e.target.value as TextStyle } : t
                            ),
                          }))
                        }
                        className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white"
                      >
                        {(Object.keys(TEXT_STYLE_LABELS) as TextStyle[]).map((st) => (
                          <option key={st} value={st}>
                            {TEXT_STYLE_LABELS[st]}
                          </option>
                        ))}
                      </select>
                    </label>

                    <div className="grid grid-cols-2 gap-2">
                      <label className="block space-y-1">
                        <span className="text-[#A1A1AA]">Color Tone</span>
                        <select
                          value={selectedText.tone}
                          onChange={(e) =>
                            updateProject((p) => ({
                              ...p,
                              texts: p.texts.map((t) =>
                                t.id === selectedText.id ? { ...t, tone: e.target.value as TextTone } : t
                              ),
                            }))
                          }
                          className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white"
                        >
                          <option value="white">White</option>
                          <option value="crimson">Crimson</option>
                          <option value="cyan">Cyan</option>
                          <option value="gold">Gold</option>
                        </select>
                      </label>
                      <label className="block space-y-1">
                        <span className="text-[#A1A1AA]">Clip #</span>
                        <select
                          value={selectedText.clipIndex}
                          onChange={(e) =>
                            updateProject((p) => ({
                              ...p,
                              texts: p.texts.map((t) =>
                                t.id === selectedText.id
                                  ? { ...t, clipIndex: Number(e.target.value), startFrame: undefined, endFrame: undefined }
                                  : t
                              ),
                            }))
                          }
                          className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white"
                        >
                          {project.clips.map((c, i) => (
                            <option key={c.id} value={i}>
                              #{i + 1} {c.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    {selectedText.style === 'outro_card' ? (
                      <div className="space-y-2">
                        <label className="block space-y-1">
                          <span className="text-[#A1A1AA]">Social Handles (dot-separated)</span>
                          <input
                            value={selectedText.subtext || ''}
                            onChange={(e) =>
                              updateProject((p) => ({
                                ...p,
                                socialHandles: e.target.value,
                                texts: p.texts.map((t) =>
                                  t.id === selectedText.id ? { ...t, subtext: e.target.value } : t
                                ),
                              }))
                            }
                            className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white"
                          />
                        </label>
                        <label className="w-full h-7 bg-[#1B1B25] hover:bg-[#252534] border border-dashed border-[#343444] rounded flex items-center justify-center gap-1.5 text-[11px] text-[#CBD5E1] cursor-pointer">
                          <Upload className="w-3 h-3" />
                          Change Outro Avatar Image
                          <input
                            type="file"
                            accept="image/*"
                            className="hidden"
                            onChange={(e) => {
                              handleUploadFiles(e.target.files);
                              e.target.value = '';
                            }}
                          />
                        </label>
                      </div>
                    ) : (
                      <div className="grid grid-cols-2 gap-2">
                        <label className="block space-y-1">
                          <span className="text-[#A1A1AA]">Subtext (optional)</span>
                          <input
                            value={selectedText.subtext || ''}
                            placeholder="e.g. ACT I"
                            onChange={(e) =>
                              updateProject((p) => ({
                                ...p,
                                texts: p.texts.map((t) =>
                                  t.id === selectedText.id ? { ...t, subtext: e.target.value } : t
                                ),
                              }))
                            }
                            className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white"
                          />
                        </label>
                        <label className="block space-y-1">
                          <span className="text-[#A1A1AA]">Accent Word</span>
                          <input
                            value={selectedText.accentWord || ''}
                            placeholder="e.g. MERCY"
                            onChange={(e) =>
                              updateProject((p) => ({
                                ...p,
                                texts: p.texts.map((t) =>
                                  t.id === selectedText.id ? { ...t, accentWord: e.target.value } : t
                                ),
                              }))
                            }
                            className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white"
                          />
                        </label>
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-2">
                      <label className="block space-y-1">
                        <span className="text-[#A1A1AA]">Scene Blend</span>
                        <select
                          value={selectedText.blendMode || ''}
                          onChange={(e) =>
                            updateProject((p) => ({
                              ...p,
                              texts: p.texts.map((t) =>
                                t.id === selectedText.id
                                  ? {
                                      ...t,
                                      blendMode: (e.target.value || undefined) as TextBlendMode | undefined,
                                    }
                                  : t
                              ),
                            }))
                          }
                          className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white"
                        >
                          <option value="">Auto (Style Default)</option>
                          <option value="screen">Screen (Luminous Glow)</option>
                          <option value="multiply">Multiply (Dark Ink)</option>
                          <option value="soft-light">Soft Light (Recessed)</option>
                          <option value="overlay">Overlay (High Contrast)</option>
                          <option value="difference">Difference (Invert)</option>
                          <option value="normal">Normal (Solid)</option>
                        </select>
                      </label>
                      <label className="block space-y-1">
                        <span className="text-[#A1A1AA]">Motion</span>
                        <select
                          value={selectedText.anim || 'slide_up'}
                          onChange={(e) =>
                            updateProject((p) => ({
                              ...p,
                              texts: p.texts.map((t) =>
                                t.id === selectedText.id ? { ...t, anim: e.target.value as TextAnim } : t
                              ),
                            }))
                          }
                          className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white"
                        >
                          <option value="slide_up">Slide Up (Ease-Out)</option>
                          <option value="pop">Snap Pop</option>
                          <option value="drift_down">Drift Down</option>
                          <option value="fade">Soft Fade</option>
                        </select>
                      </label>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <label className="block space-y-1">
                        <div className="flex justify-between text-[#A1A1AA]">
                          <span>Pos X</span>
                          <span className="font-mono text-white">
                            {Math.round((selectedText.positionX ?? 0.5) * 100)}%
                          </span>
                        </div>
                        <input
                          type="range"
                          min={0.1}
                          max={0.9}
                          step={0.01}
                          value={selectedText.positionX ?? 0.5}
                          onChange={(e) =>
                            updateProject((p) => ({
                              ...p,
                              texts: p.texts.map((t) =>
                                t.id === selectedText.id ? { ...t, positionX: Number(e.target.value) } : t
                              ),
                            }))
                          }
                          className="studio-slider"
                        />
                      </label>
                      <label className="block space-y-1">
                        <div className="flex justify-between text-[#A1A1AA]">
                          <span>Pos Y</span>
                          <span className="font-mono text-white">{Math.round(selectedText.positionY * 100)}%</span>
                        </div>
                        <input
                          type="range"
                          min={0.12}
                          max={0.88}
                          step={0.01}
                          value={selectedText.positionY}
                          onChange={(e) =>
                            updateProject((p) => ({
                              ...p,
                              texts: p.texts.map((t) =>
                                t.id === selectedText.id ? { ...t, positionY: Number(e.target.value) } : t
                              ),
                            }))
                          }
                          className="studio-slider"
                        />
                      </label>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <label className="block space-y-1">
                        <div className="flex justify-between text-[#A1A1AA]">
                          <span>Entry Delay</span>
                          <span className="font-mono text-white">{(selectedText.delayIn ?? 0.08).toFixed(2)}s</span>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={0.8}
                          step={0.02}
                          value={selectedText.delayIn ?? 0.08}
                          onChange={(e) =>
                            updateProject((p) => ({
                              ...p,
                              texts: p.texts.map((t) =>
                                t.id === selectedText.id
                                  ? { ...t, delayIn: Number(e.target.value), startFrame: undefined, endFrame: undefined }
                                  : t
                              ),
                            }))
                          }
                          className="studio-slider"
                        />
                      </label>
                      <label className="block space-y-1">
                        <div className="flex justify-between text-[#A1A1AA]">
                          <span>End Pad</span>
                          <span className="font-mono text-white">{(selectedText.tailPad ?? 0.04).toFixed(2)}s</span>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={0.6}
                          step={0.02}
                          value={selectedText.tailPad ?? 0.04}
                          onChange={(e) =>
                            updateProject((p) => ({
                              ...p,
                              texts: p.texts.map((t) =>
                                t.id === selectedText.id
                                  ? { ...t, tailPad: Number(e.target.value), startFrame: undefined, endFrame: undefined }
                                  : t
                              ),
                            }))
                          }
                          className="studio-slider"
                        />
                      </label>
                    </div>

                    <div className="grid grid-cols-2 gap-2 items-end">
                      <label className="block space-y-1">
                        <div className="flex justify-between text-[#A1A1AA]">
                          <span>Tilt Angle</span>
                          <span className="font-mono text-white">{selectedText.tiltDeg ?? 0}°</span>
                        </div>
                        <input
                          type="range"
                          min={-25}
                          max={25}
                          step={1}
                          value={selectedText.tiltDeg ?? 0}
                          onChange={(e) =>
                            updateProject((p) => ({
                              ...p,
                              texts: p.texts.map((t) =>
                                t.id === selectedText.id ? { ...t, tiltDeg: Number(e.target.value) } : t
                              ),
                            }))
                          }
                          className="studio-slider"
                        />
                      </label>
                      <label className="flex items-center justify-between h-8 px-2.5 bg-[#1A1A22] border border-[#2A2A34] rounded cursor-pointer">
                        <span className="text-[11px] text-[#D4D4D8]">RGB Lens Fringe</span>
                        <input
                          type="checkbox"
                          checked={
                            selectedText.chromatic ??
                            (selectedText.style === 'thin_glow' ||
                              selectedText.style === 'scene_ink' ||
                              selectedText.style === 'lyric_box')
                          }
                          onChange={(e) =>
                            updateProject((p) => ({
                              ...p,
                              texts: p.texts.map((t) =>
                                t.id === selectedText.id ? { ...t, chromatic: e.target.checked } : t
                              ),
                            }))
                          }
                          className="accent-[#E53935]"
                        />
                      </label>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => duplicateText(selectedText)}
                        className="h-8 bg-[#1E1E28] hover:bg-[#2A2A38] text-[#E4E4E7] rounded text-[11.5px] font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        <Copy className="w-3.5 h-3.5" /> Duplicate
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          updateProject((p) => ({ ...p, texts: p.texts.filter((t) => t.id !== selectedText.id) }));
                          setSelectedTextId(null);
                        }}
                        className="h-8 bg-[#221A1C] hover:bg-[#331E22] text-[#FF8A80] rounded text-[11.5px] font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" /> Remove
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}

            {/* AUDIO TAB */}
            {tab === 'audio' && (
              <>
                <label className="block space-y-1">
                  <span className="text-[#A1A1AA]">Master Audio Track</span>
                  <select
                    value={project.audio.mediaId || ''}
                    onChange={(e) =>
                      updateProject((p) => ({
                        ...p,
                        audio: { ...p.audio, mediaId: e.target.value || null },
                      }))
                    }
                    className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white"
                  >
                    <option value="">None (silent)</option>
                    {audioAssets.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.displayName} ({fmtSec(a.duration)})
                      </option>
                    ))}
                  </select>
                </label>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[#A1A1AA]">
                    <span>Start Offset (Beat Sync)</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        step={0.05}
                        min={0}
                        max={Math.max(30, (audioAssets.find((a) => a.id === project.audio.mediaId)?.duration || 180) - 2)}
                        value={Number(project.audio.startOffset.toFixed(2))}
                        onChange={(e) =>
                          updateProject((p) => ({
                            ...p,
                            audio: { ...p.audio, startOffset: Math.max(0, Number(e.target.value) || 0) },
                          }))
                        }
                        className="w-16 h-6 px-1.5 bg-[#1A1A22] border border-[#2A2A34] rounded text-right font-mono text-[11px] text-white"
                      />
                      <span className="text-[10.5px] text-[#71717A]">s</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(30, (audioAssets.find((a) => a.id === project.audio.mediaId)?.duration || 60) - 5)}
                    step={0.05}
                    value={project.audio.startOffset}
                    onChange={(e) =>
                      updateProject((p) => ({
                        ...p,
                        audio: { ...p.audio, startOffset: Number(e.target.value) },
                      }))
                    }
                    className="studio-slider"
                  />
                </div>

                <label className="block space-y-1">
                  <div className="flex justify-between text-[#A1A1AA]">
                    <span>Project BPM (Manual Override)</span>
                    <span className="font-mono text-[10.5px] text-[#71717A]">
                      {(60 / Math.max(40, project.analysis?.bpm || 112)).toFixed(2)}s / beat
                    </span>
                  </div>
                  <input
                    type="number"
                    min={50}
                    max={220}
                    step={1}
                    value={Math.round(project.analysis?.bpm || 112)}
                    onChange={(e) => {
                      const nextBpm = Math.max(50, Math.min(220, Number(e.target.value) || 112));
                      updateProject((p) => ({
                        ...p,
                        analysis: {
                          videosAnalyzed: p.analysis?.videosAnalyzed ?? videoAssets.length,
                          shotsDetected: p.analysis?.shotsDetected ?? p.clips.length,
                          clipsPicked: p.analysis?.clipsPicked ?? p.clips.length,
                          dropOffset: p.analysis?.dropOffset ?? p.audio.startOffset,
                          dropAtSec: p.analysis?.dropAtSec ?? 3.0,
                          beatCount: p.analysis?.beatCount ?? Math.round((totalDuration * nextBpm) / 60),
                          avgBrightness: p.analysis?.avgBrightness ?? 110,
                          ...p.analysis,
                          bpm: nextBpm,
                        },
                      }));
                    }}
                    className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white font-mono"
                  />
                </label>

                <label className="block space-y-1">
                  <div className="flex justify-between text-[#A1A1AA]">
                    <span>Volume</span>
                    <span className="font-mono text-white">{Math.round(project.audio.volume * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={1.4}
                    step={0.05}
                    value={project.audio.volume}
                    onChange={(e) =>
                      updateProject((p) => ({
                        ...p,
                        audio: { ...p.audio, volume: Number(e.target.value) },
                      }))
                    }
                    className="studio-slider"
                  />
                </label>

                <div className="grid grid-cols-2 gap-2.5">
                  <label className="block space-y-1">
                    <span className="text-[#A1A1AA]">Fade In (s)</span>
                    <input
                      type="number"
                      step={0.1}
                      min={0}
                      max={3}
                      value={project.audio.fadeIn}
                      onChange={(e) =>
                        updateProject((p) => ({
                          ...p,
                          audio: { ...p.audio, fadeIn: Math.max(0, Number(e.target.value)) },
                        }))
                      }
                      className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white font-mono"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[#A1A1AA]">Fade Out (s)</span>
                    <input
                      type="number"
                      step={0.1}
                      min={0}
                      max={4}
                      value={project.audio.fadeOut}
                      onChange={(e) =>
                        updateProject((p) => ({
                          ...p,
                          audio: { ...p.audio, fadeOut: Math.max(0, Number(e.target.value)) },
                        }))
                      }
                      className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-white font-mono"
                    />
                  </label>
                </div>

                <button
                  type="button"
                  onClick={() =>
                    updateProject((p) => ({ ...p, audio: { ...p.audio, muted: !p.audio.muted } }))
                  }
                  className={`w-full h-8 rounded flex items-center justify-center gap-2 font-medium cursor-pointer ${
                    project.audio.muted ? 'bg-[#E53935]/20 text-[#FF8A80]' : 'bg-[#22222B] text-white'
                  }`}
                >
                  {project.audio.muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                  {project.audio.muted ? 'Audio Muted' : 'Audio Active'}
                </button>
              </>
            )}

            {/* GRADE TAB */}
            {tab === 'grade' && (
              <>
                <div className="space-y-1.5">
                  <span className="text-[11px] uppercase tracking-wider text-[#71717A]">Reference Look Presets</span>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(Object.entries(GRADE_PRESETS) as Array<[StylePresetId | 'natural', { label: string; grade: ProjectData['grade'] }]>).map(
                      ([key, preset]) => (
                        <button
                          key={key}
                          type="button"
                          onClick={() => updateProject((p) => ({ ...p, grade: { ...preset.grade } }))}
                          className={`h-7 bg-[#1C1C25] hover:bg-[#272734] border border-[#2C2C38] rounded text-[11px] font-medium flex items-center justify-center gap-1 cursor-pointer ${
                            key === 'natural' ? 'col-span-2' : ''
                          }`}
                        >
                          <Sparkles className="w-3 h-3 text-[#E53935]" />
                          {preset.label}
                        </button>
                      )
                    )}
                  </div>
                </div>

                {([
                  ['brightness', 'Brightness', -0.15, 0.25, 0.01],
                  ['gamma', 'Shadow Lift (Gamma)', 0.9, 1.35, 0.02],
                  ['contrast', 'Contrast', 0.9, 1.35, 0.02],
                  ['saturation', 'Saturation', 0, 1.7, 0.04],
                  ['sharpness', 'Sharpness', 0, 1, 0.05],
                  ['vignette', 'Vignette', 0, 0.45, 0.02],
                ] as const).map(([key, label, min, max, step]) => (
                  <label key={key} className="block space-y-1">
                    <div className="flex justify-between text-[#A1A1AA]">
                      <span>{label}</span>
                      <span className="font-mono text-white">{(project.grade[key] ?? 0).toFixed(2)}</span>
                    </div>
                    <input
                      type="range"
                      min={min}
                      max={max}
                      step={step}
                      value={project.grade[key] ?? 0}
                      onChange={(e) =>
                        updateProject((p) => ({
                          ...p,
                          grade: { ...p.grade, [key]: Number(e.target.value) },
                        }))
                      }
                      className="studio-slider"
                    />
                  </label>
                ))}

                <div className="pt-2 border-t border-[#24242C] space-y-3">
                  <span className="text-[11px] uppercase tracking-wider text-[#71717A] block">
                    Split-Tone &amp; Impact Optics (Zero Drawn Overlays)
                  </span>
                  {([
                    ['warmth', 'Warm / Cool Split', -0.35, 0.35, 0.02],
                    ['halation', 'Selective Highlight Bloom', 0, 1, 0.04],
                    ['chromatic', 'Impact RGB Split (Hits Only)', 0.4, 1.2, 0.05],
                  ] as const).map(([key, label, min, max, step]) => (
                    <label key={key} className="block space-y-1">
                      <div className="flex justify-between text-[#A1A1AA]">
                        <span>{label}</span>
                        <span className="font-mono text-white">{(project.grade[key] ?? 0).toFixed(2)}</span>
                      </div>
                      <input
                        type="range"
                        min={min}
                        max={max}
                        step={step}
                        value={project.grade[key] ?? 0}
                        onChange={(e) =>
                          updateProject((p) => ({
                            ...p,
                            grade: { ...p.grade, [key]: Number(e.target.value) },
                          }))
                        }
                        className="studio-slider"
                      />
                    </label>
                  ))}
                </div>
              </>
            )}

            {/* MEDIA TAB */}
            {tab === 'media' && (
              <>
                <label className="w-full h-9 bg-[#23232D] hover:bg-[#2E2E3A] border border-dashed border-[#3E3E4C] rounded flex items-center justify-center gap-2 text-[12px] font-medium cursor-pointer">
                  {uploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
                  {uploading ? 'Uploading...' : 'Upload Videos / Audio / Avatar'}
                  <input
                    type="file"
                    multiple
                    accept="video/*,audio/*,image/*"
                    className="hidden"
                    onChange={(e) => {
                      handleUploadFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                </label>

                <div className="grid grid-cols-2 gap-2">
                  <label className="block space-y-1">
                    <span className="text-[10.5px] uppercase tracking-wider text-[#71717A]">Theme / Character</span>
                    <input
                      value={project.theme || ''}
                      onChange={(e) => updateProject((p) => ({ ...p, theme: e.target.value }))}
                      placeholder="e.g. UCHIHA"
                      className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-[11.5px] text-white focus:outline-none focus:border-[#E53935]"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[10.5px] uppercase tracking-wider text-[#71717A]">Target Length (sec)</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={5}
                        max={180}
                        step={1}
                        value={project.desiredLength || 30}
                        onChange={(e) =>
                          updateProject((p) => ({
                            ...p,
                            desiredLength: Math.max(5, Math.min(180, Number(e.target.value) || 30)),
                          }))
                        }
                        className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded font-mono text-[11.5px] text-white focus:outline-none focus:border-[#E53935]"
                      />
                    </div>
                  </label>
                </div>
                <div className="grid grid-cols-4 gap-1 -mt-2">
                  {[15, 30, 45, 60].map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      onClick={() => updateProject((p) => ({ ...p, desiredLength: sec }))}
                      className={`h-6 rounded font-mono text-[10px] border cursor-pointer ${
                        (project.desiredLength || 30) === sec
                          ? 'bg-[#E53935]/20 border-[#E53935] text-white'
                          : 'bg-[#181821] border-[#272734] text-[#9A9AA8] hover:text-white'
                      }`}
                    >
                      {sec}s
                    </button>
                  ))}
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <label className="block space-y-1">
                    <span className="text-[10.5px] uppercase tracking-wider text-[#71717A]">Creator Outro Name</span>
                    <input
                      value={project.creatorName || ''}
                      onChange={(e) => {
                        const val = e.target.value;
                        updateProject((p) => ({
                          ...p,
                          creatorName: val,
                          texts: p.texts.map((t) => (t.style === 'outro_card' ? { ...t, text: val } : t)),
                        }));
                      }}
                      placeholder="XADER"
                      className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-[11.5px] text-white focus:outline-none focus:border-[#E53935]"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[10.5px] uppercase tracking-wider text-[#71717A]">Social Handles</span>
                    <input
                      value={project.socialHandles || ''}
                      onChange={(e) => {
                        const val = e.target.value;
                        updateProject((p) => ({
                          ...p,
                          socialHandles: val,
                          texts: p.texts.map((t) => (t.style === 'outro_card' ? { ...t, subtext: val } : t)),
                        }));
                      }}
                      placeholder="@tiktok · @ig"
                      className="w-full h-8 px-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-[11.5px] text-white focus:outline-none focus:border-[#E53935]"
                    />
                  </label>
                </div>

                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[10.5px] uppercase tracking-wider text-[#71717A]">
                      Lyrics / Word Captions
                    </span>
                    <button
                      type="button"
                      disabled={isTranscribing || !project.audio.mediaId}
                      onClick={handleTranscribeAudio}
                      className="h-6 px-2 rounded bg-[#22222E] hover:bg-[#2E2E3E] text-[10.5px] text-[#E4E4E7] flex items-center gap-1 cursor-pointer disabled:opacity-40"
                    >
                      {isTranscribing ? <Loader2 className="w-3 h-3 animate-spin" /> : <Mic className="w-3 h-3 text-[#E53935]" />}
                      {isTranscribing ? 'Transcribing...' : 'Transcribe Song'}
                    </button>
                  </div>
                  <textarea
                    rows={2}
                    value={customLyrics}
                    onChange={(e) => setCustomLyrics(e.target.value)}
                    placeholder="Auto-transcribed from audio during Auto-Edit, or enter comma-separated words..."
                    className="w-full p-2 bg-[#1A1A22] border border-[#2A2A34] rounded text-[11.5px] text-white placeholder-[#636372] focus:outline-none focus:border-[#E53935]"
                  />
                </div>

                <button
                  type="button"
                  disabled={isAnalyzing || isRendering}
                  onClick={() => handleAutoEdit()}
                  className="w-full h-9 bg-[#E53935] hover:bg-[#F04B47] disabled:opacity-50 text-white rounded font-semibold flex items-center justify-center gap-2 cursor-pointer"
                >
                  {isAnalyzing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Wand2 className="w-4 h-4" />}
                  {isAnalyzing ? 'Ingesting, Beat-Locking & Verifying...' : `Auto-Edit (${project.desiredLength || 30}s Beat-Lock)`}
                </button>

                {(renderState?.verification || project.verification) && (() => {
                  const ver = renderState?.verification || project.verification!;
                  return (
                    <div className="bg-[#15151E] border border-[#272734] rounded p-2.5 text-[11px] space-y-1.5">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-white flex items-center gap-1.5">
                          {ver.passed ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                          ) : (
                            <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                          )}
                          Verification Pass
                        </span>
                        <span className="font-mono text-[10px] text-[#A1A1AA]">
                          {Math.round(ver.hardCutRatio * 100)}% hard cuts
                        </span>
                      </div>
                      <div className="space-y-1">
                        {ver.checks.map((chk) => (
                          <div key={chk.id} className="flex items-start gap-1.5 text-[10.5px]">
                            <span className={chk.passed ? 'text-emerald-400' : 'text-amber-400'}>
                              {chk.passed ? '✓' : '!'}
                            </span>
                            <span className="text-[#CBD5E1] leading-tight">{chk.label}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })()}

                {project.analysis && (
                  <div className="bg-[#16161F] border border-[#282834] rounded p-2.5 text-[11px] space-y-1 text-[#CBD5E1]">
                    <div className="font-semibold text-white">Ingest Telemetry</div>
                    <div className="font-mono text-[10.5px] text-[#A1A1AA]">
                      {project.analysis.videosAnalyzed} video(s) · {project.analysis.shotsDetected} shots · {project.analysis.bpm} BPM
                    </div>
                    <div className="font-mono text-[10.5px] text-[#A1A1AA]">
                      Drop {project.analysis.dropOffset}s · Words {project.analysis.wordsTranscribed ?? 0} ({project.analysis.transcriptionSource || 'auto'})
                    </div>
                  </div>
                )}

                <div className="space-y-2">
                  <div className="text-[11px] uppercase tracking-wider text-[#71717A]">
                    Videos (check to include · click + to append)
                  </div>
                  {videoAssets.map((v) => {
                    const checked = selectedVideoIds.length === 0 || selectedVideoIds.includes(v.id);
                    return (
                      <div
                        key={v.id}
                        className="w-full p-1.5 rounded bg-[#1A1A22] hover:bg-[#23232F] flex items-center gap-2 text-left"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setSelectedVideoIds((prev) => {
                              const base = prev.length === 0 ? videoAssets.map((x) => x.id) : prev;
                              return base.includes(v.id)
                                ? base.filter((id) => id !== v.id)
                                : [...base, v.id];
                            })
                          }
                          className="accent-[#E53935] cursor-pointer shrink-0"
                        />
                        {v.thumbnailUrl ? (
                          <img src={v.thumbnailUrl} alt={v.displayName} className="w-14 h-8 object-cover rounded shrink-0 bg-black" />
                        ) : (
                          <div className="w-14 h-8 rounded bg-black shrink-0" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-[#F4F4F6]">{v.displayName}</div>
                          <div className="text-[10.5px] font-mono text-[#71717A]">{fmtSec(v.duration)}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => addClipFromMedia(v)}
                          title="Append clip manually"
                          className="p-1 text-[#A1A1AA] hover:text-white cursor-pointer shrink-0"
                        >
                          <Plus className="w-4 h-4" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </aside>
      </main>

      {/* Resizable Horizontal Splitter between Workspace & Timeline */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize timeline panel"
        data-dragging={resizingPanel === 'timeline'}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          setResizingPanel('timeline');
          resizeDragRef.current = { kind: 'timeline', startPos: e.clientY, origSize: timelineHeight };
        }}
        onPointerMove={(e) => {
          const drag = resizeDragRef.current;
          if (!drag || drag.kind !== 'timeline') return;
          const delta = drag.startPos - e.clientY;
          setTimelineHeight(Math.max(172, Math.min(380, Math.round(drag.origSize + delta))));
        }}
        onPointerUp={(e) => {
          if (resizeDragRef.current?.kind === 'timeline') {
            resizeDragRef.current = null;
            setResizingPanel(null);
          }
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }}
        onPointerCancel={() => {
          resizeDragRef.current = null;
          setResizingPanel(null);
        }}
        title="Drag to resize timeline"
        className="studio-splitter-h"
      />

      {/* Professional Multi-Track Timeline (Premiere / DaVinci Inspired) */}
      <footer
        style={{ height: `${timelineHeight}px` }}
        className="shrink-0 bg-[#0E0E13] flex flex-col select-none min-h-0"
      >
        {/* Grouped Editing Toolbar */}
        <div className="h-9 shrink-0 px-3 flex items-center justify-between gap-2 text-[11px] bg-[#121218] border-b border-[#22222E]">
          <div className="flex items-center gap-2 min-w-0">
            {/* Precision Timecode & Clip Counter */}
            <div className="font-mono flex items-center gap-1.5 shrink-0 bg-[#0B0B10] border border-[#22222E] rounded-md px-2.5 h-7">
              <span className="text-[#F4F4F7] font-medium tabular-nums">{fmtSec(currentTime)}</span>
              <span className="text-[#4B4B5E]">/</span>
              <span className="text-[#88889C] tabular-nums">{fmtSec(totalDuration)}</span>
              <span className="text-[#343446] mx-0.5">·</span>
              <span className="text-[#9E9EB2] tabular-nums">{project.clips.length} clips</span>
            </div>

            {/* History Group */}
            <div className="flex items-center bg-[#0B0B10] border border-[#22222E] rounded-md p-0.5 shrink-0">
              <button
                type="button"
                disabled={!canUndo}
                onClick={handleUndo}
                title="Undo (Ctrl+Z)"
                className="h-6 w-6 rounded-sm hover:bg-[#1E1E2A] text-[#C8C8D8] hover:text-white disabled:opacity-30 flex items-center justify-center cursor-pointer transition-colors"
              >
                <Undo2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={!canRedo}
                onClick={handleRedo}
                title="Redo (Ctrl+Shift+Z)"
                className="h-6 w-6 rounded-sm hover:bg-[#1E1E2A] text-[#C8C8D8] hover:text-white disabled:opacity-30 flex items-center justify-center cursor-pointer transition-colors"
              >
                <Redo2 className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Cut & Insert Editing Tools Group */}
            <div className="flex items-center gap-1 bg-[#0B0B10] border border-[#22222E] rounded-md p-0.5 shrink-0">
              <button
                type="button"
                onClick={splitClipAtPlayhead}
                title="Split clip at playhead (S)"
                className="h-6 px-2 rounded-sm hover:bg-[#23191D] text-[#E8E8F0] hover:text-white flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
              >
                <Scissors className="w-3 h-3 text-[#E53935]" />
                <span>Split</span>
              </button>
              <div className="w-px h-3.5 bg-[#22222E]" />
              <button
                type="button"
                onClick={() => {
                  const v = videoAssets[0];
                  if (v) addClipFromMedia(v, selectedClipIdx);
                  else setTab('media');
                }}
                title="Insert new video clip after selected"
                className="h-6 px-2 rounded-sm hover:bg-[#1D1D2A] text-[#E8E8F0] hover:text-white flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
              >
                <Plus className="w-3 h-3 text-[#A8A8BC]" />
                <span>Clip</span>
              </button>
              <button
                type="button"
                onClick={() => insertCutInAfter(selectedClipIdx)}
                title="Insert 0.28s 1.34× punch cut-in after selected clip"
                className="h-6 px-2 rounded-sm hover:bg-[#241B35] text-[#E8E8F0] hover:text-white flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
              >
                <Zap className="w-3 h-3 text-[#A78BFA]" />
                <span>Cut-In</span>
              </button>
              <button
                type="button"
                onClick={() => insertBlackCardAfter(selectedClipIdx)}
                title="Insert Black Title Card after selected clip"
                className="h-6 px-2 rounded-sm hover:bg-[#1D1D2A] text-[#D8D8E4] hover:text-white hidden sm:flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
              >
                <Square className="w-3 h-3 text-[#8E8EA2]" />
                <span>Card</span>
              </button>
              <button
                type="button"
                onClick={() => addTextOnClip(selectedClipIdx)}
                title="Add text overlay on selected clip"
                className="h-6 px-2 rounded-sm hover:bg-[#1E1930] text-[#E8E8F0] hover:text-white hidden sm:flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
              >
                <Type className="w-3 h-3 text-[#22D3EE]" />
                <span>Text</span>
              </button>
            </div>
          </div>

          {/* Right: Timeline Zoom Controls */}
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setTimelineZoom((z) => Math.max(45, z - 15))}
              title="Zoom out timeline"
              className="w-6 h-6 rounded-md bg-[#171721] hover:bg-[#232332] border border-[#262634] text-[#A8A8BC] hover:text-white flex items-center justify-center cursor-pointer transition-colors"
            >
              <Minus className="w-3 h-3" />
            </button>
            <input
              type="range"
              aria-label="Timeline zoom"
              min={45}
              max={190}
              step={5}
              value={timelineZoom}
              onChange={(e) => setTimelineZoom(Number(e.target.value))}
              className="studio-slider !w-24"
            />
            <button
              type="button"
              onClick={() => setTimelineZoom((z) => Math.min(190, z + 15))}
              title="Zoom in timeline"
              className="w-6 h-6 rounded-md bg-[#171721] hover:bg-[#232332] border border-[#262634] text-[#A8A8BC] hover:text-white flex items-center justify-center cursor-pointer transition-colors"
            >
              <Plus className="w-3 h-3" />
            </button>
            <span className="font-mono tabular-nums text-[10px] text-[#7E7E92] w-9 text-right">
              {Math.round((timelineZoom / 96) * 100)}%
            </span>
          </div>
        </div>

        {/* Multi-Track Scrollable Timeline Canvas with Sticky Left Track Headers */}
        <div ref={timelineScrollRef} className="flex-1 min-h-0 overflow-x-auto overflow-y-auto bg-[#0C0C11]">
          <div className="flex min-h-full min-w-max">
            {/* Sticky Left Track Header Column (V1, T1, A1) */}
            <div className="sticky left-0 z-30 w-[82px] shrink-0 bg-[#111117] border-r border-[#242432] flex flex-col gap-1 py-1.5 px-1.5 shadow-[4px_0_14px_rgba(0,0,0,0.45)]">
              <div className="h-[22px] shrink-0 flex items-center justify-between px-1">
                <span className="font-mono text-[9.5px] text-[#6E6E82] tracking-wider">30 FPS</span>
              </div>

              <div className="h-[58px] shrink-0 rounded-md bg-[#16161F] border border-[#242432] px-2 flex flex-col justify-center gap-0.5">
                <div className="flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#E53935] shrink-0" />
                  <span className="font-mono text-[10.5px] font-semibold text-[#F4F4F7]">V1</span>
                </div>
                <span className="text-[10px] text-[#8A8A9E]">Video</span>
              </div>

              <div className="h-[26px] shrink-0 rounded-md bg-[#16161F] border border-[#242432] px-2 flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-[#8B5CF6] shrink-0" />
                <span className="font-mono text-[10px] font-semibold text-[#DDD6FE]">T1</span>
                <span className="text-[10px] text-[#8A8A9E]">Text</span>
              </div>

              <div className="h-[30px] shrink-0 rounded-md bg-[#16161F] border border-[#242432] px-1.5 flex items-center justify-between gap-1">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#22D3EE] shrink-0" />
                  <span className="font-mono text-[10px] font-semibold text-[#CFFAFE]">A1</span>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    updateProject((p) => ({ ...p, audio: { ...p.audio, muted: !p.audio.muted } }))
                  }
                  title={project.audio.muted ? 'Unmute A1 audio track' : 'Mute A1 audio track'}
                  className={`w-5 h-5 rounded flex items-center justify-center cursor-pointer transition-colors ${
                    project.audio.muted
                      ? 'bg-[#36171A] text-[#FCA5A5]'
                      : 'text-[#8A8A9E] hover:text-white hover:bg-[#232332]'
                  }`}
                >
                  {project.audio.muted ? <VolumeX className="w-3 h-3" /> : <Volume2 className="w-3 h-3" />}
                </button>
              </div>
            </div>

            {/* Horizontally Scalable Tracks Area */}
            <div className="py-1.5 px-2.5 flex-1">
              <div
                ref={timelineTracksRef}
                className="relative flex flex-col gap-1"
                style={{ width: `${Math.max(960, Math.round(totalDuration * timelineZoom))}px` }}
              >
                {/* Precision Time Ruler with Major & Minor Ticks */}
                <div
                  onPointerDown={(e) => {
                    isScrubbingTimelineRef.current = true;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    scrubTimelineFromClientX(e.clientX);
                  }}
                  onPointerMove={(e) => {
                    if (!isScrubbingTimelineRef.current) return;
                    scrubTimelineFromClientX(e.clientX);
                  }}
                  onPointerUp={(e) => {
                    isScrubbingTimelineRef.current = false;
                    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                      e.currentTarget.releasePointerCapture(e.pointerId);
                    }
                  }}
                  onPointerCancel={() => {
                    isScrubbingTimelineRef.current = false;
                  }}
                  className="relative h-[22px] shrink-0 bg-[#121219] rounded-md border border-[#22222E] cursor-ew-resize overflow-hidden"
                >
                  {(() => {
                    const step = timelineZoom >= 120 ? 1 : 2;
                    const totalTicks = Math.max(2, Math.floor(totalDuration / (step / 2)) + 1);
                    return Array.from({ length: totalTicks }, (_, idx) => {
                      const sec = idx * (step / 2);
                      if (sec > totalDuration) return null;
                      const isMajor = idx % 2 === 0;
                      const leftPct = (sec / Math.max(0.1, totalDuration)) * 100;
                      return (
                        <div
                          key={sec}
                          style={{ left: `${leftPct}%` }}
                          className={`absolute bottom-0 pointer-events-none ${
                            isMajor
                              ? 'top-0 border-l border-[#303042] pl-1.5 flex items-center'
                              : 'h-2 border-l border-[#242434]'
                          }`}
                        >
                          {isMajor && (
                            <span className="text-[9.5px] font-mono tabular-nums text-[#88889E]">
                              {fmtSec(sec)}
                            </span>
                          )}
                        </div>
                      );
                    });
                  })()}
                </div>

                {/* V1 Video Track (drag-to-reorder clips, live right-edge trim handle, drop target for text!) */}
                <div className="relative h-[58px] shrink-0 bg-[#111118] rounded-md border border-[#1E1E2A]">
                  {timings.map((t) => {
                    const active = selectedClipIdx === t.index;
                    const isPlayingHere = playingClipIdx === t.index;
                    const isCutInChip = !t.clip.blackCard && (t.clip.cutInZoom || 1) >= 1.16;
                    const hasAiTrans = t.index > 0 && Boolean(t.clip.aiTransition?.enabled);
                    const hasTransitionIn = hasAiTrans || (t.index > 0 && t.clip.transitionIn !== 'cut');
                    const leftPct = (t.start / Math.max(0.1, totalDuration)) * 100;
                    const widthPct = Math.max(0.7, (t.duration / Math.max(0.1, totalDuration)) * 100);
                    const asset = media.find((m) => m.id === t.clip.mediaId);
                    return (
                      <div
                        key={t.clip.id}
                        draggable
                        onDragStart={(e) => {
                          setDragClipIdx(t.index);
                          setDragTextId(null);
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData('text/plain', String(t.index));
                        }}
                        onDragOver={(e) => {
                          e.preventDefault();
                          if (dragOverClipIdx !== t.index) setDragOverClipIdx(t.index);
                        }}
                        onDragLeave={() => {
                          if (dragOverClipIdx === t.index) setDragOverClipIdx(null);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          setDragOverClipIdx(null);
                          if (dragTextId) {
                            updateProject((p) => ({
                              ...p,
                              texts: p.texts.map((tx) =>
                                tx.id === dragTextId
                                  ? { ...tx, clipIndex: t.index, startFrame: undefined, endFrame: undefined }
                                  : tx
                              ),
                            }));
                            setDragTextId(null);
                            showNotice(`Moved text overlay to Clip #${t.index + 1}`);
                            return;
                          }
                          if (dragClipIdx !== null && dragClipIdx !== t.index) {
                            reorderClip(dragClipIdx, t.index);
                            showNotice(`Moved Clip #${dragClipIdx + 1} → #${t.index + 1}`);
                          }
                          setDragClipIdx(null);
                        }}
                        onDragEnd={() => {
                          setDragClipIdx(null);
                          setDragOverClipIdx(null);
                        }}
                        onClick={() => {
                          setSelectedClipIdx(t.index);
                          setTab('clips');
                          jumpToTime(t.start);
                        }}
                        style={{ left: `${leftPct}%`, width: `calc(${widthPct}% - 2px)` }}
                        className={`group absolute top-1 bottom-1 rounded-md px-2 pr-3 py-1.5 text-left flex flex-col justify-between overflow-hidden cursor-pointer border transition-all duration-150 ${
                          t.clip.blackCard
                            ? 'bg-[#09090D]'
                            : active
                              ? 'bg-[#2B1B20]'
                              : isCutInChip
                                ? 'bg-[#231B34] hover:bg-[#2C2142]'
                                : isPlayingHere
                                  ? 'bg-[#222638]'
                                  : 'bg-[#1A202E] hover:bg-[#22293B]'
                        } ${
                          dragOverClipIdx === t.index
                            ? 'border-[#22D3EE] ring-1 ring-[#22D3EE]/70'
                            : active
                              ? 'border-[#E53935] ring-1 ring-[#E53935]/45 shadow-[0_0_12px_rgba(229,57,53,0.18)]'
                              : isPlayingHere
                                ? 'border-[#F87171]/65'
                                : isCutInChip
                                  ? 'border-[#7C3AED]/65'
                                  : 'border-[#2E384D]'
                        }`}
                        title={`${t.index + 1}. ${t.clip.label} (${t.duration.toFixed(2)}s · ${TRANSITION_LABELS[t.clip.transitionIn]}${isCutInChip ? ` · ${(t.clip.cutInZoom || 1).toFixed(2)}× Cut-In` : ''}) — drag to reorder or drag right edge to trim`}
                      >
                        {/* Subtle top color bar encoding clip type */}
                        <div
                          className={`absolute top-0 left-0 right-0 h-[2px] pointer-events-none ${
                            t.clip.blackCard
                              ? 'bg-[#363646]'
                              : active
                                ? 'bg-[#E53935]'
                                : isCutInChip
                                  ? 'bg-[#8B5CF6]'
                                  : 'bg-[#3B82F6]/70'
                          }`}
                        />

                        {/* Interactive Transition Connector Handle on Cut Boundary */}
                        {t.index > 0 && (
                          <button
                            type="button"
                            draggable={false}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedClipIdx(t.index);
                              setTab('transitions');
                              jumpToTime(Math.max(0, t.start - 0.12));
                            }}
                            title={
                              hasAiTrans
                                ? `Edit AI Transition: ${t.clip.aiTransition?.name} (${t.clip.aiTransition?.duration.toFixed(2)}s)`
                                : `Open AI Transition Engine for Cut #${t.index} → #${t.index + 1}`
                            }
                            className={`absolute left-0 top-1/2 -translate-y-1/2 z-10 flex items-center justify-center transition-all cursor-pointer ${
                              hasAiTrans
                                ? 'w-4 h-5 rounded-r-md bg-[#7C3AED] hover:bg-[#8B5CF6] text-white shadow-[0_0_8px_rgba(124,58,237,0.65)]'
                                : hasTransitionIn
                                  ? 'w-2.5 h-4 rounded-r bg-[#22D3EE]/80 hover:w-3.5 hover:bg-[#22D3EE]'
                                  : 'w-2 h-4 rounded-r bg-[#36364A]/0 group-hover:bg-[#36364A]/80 hover:!bg-[#8B5CF6]'
                            }`}
                          >
                            {hasAiTrans && <Sparkles className="w-2.5 h-2.5" />}
                          </button>
                        )}

                        <div className={`flex items-center justify-between gap-1.5 pointer-events-none ${hasAiTrans ? 'pl-2.5' : ''}`}>
                          <span className="text-[11px] font-semibold text-[#F4F4F7] truncate leading-tight">
                            <span className="font-mono text-[10px] text-[#8E95A8] mr-1">{t.index + 1}</span>
                            {t.clip.label}
                          </span>
                          <span className="text-[9.5px] font-mono tabular-nums text-[#B0B6C8] shrink-0">
                            {t.duration.toFixed(2)}s
                          </span>
                        </div>

                        <div className={`flex items-center justify-between gap-1 text-[9.5px] font-mono truncate pointer-events-none ${hasAiTrans ? 'pl-2.5' : ''}`}>
                          <span
                            className={
                              hasAiTrans
                                ? 'text-[#C4B5FD] truncate font-semibold'
                                : hasTransitionIn
                                  ? 'text-[#67E8F9]/90 truncate'
                                  : 'text-[#8A90A6] truncate'
                            }
                          >
                            {hasAiTrans
                              ? `✦ ${t.clip.aiTransition?.name}`
                              : TRANSITION_LABELS[t.clip.transitionIn]}
                            {isCutInChip ? ` · ${(t.clip.cutInZoom || 1).toFixed(2)}×` : ''}
                            {t.clip.velocityCurve && t.clip.velocityCurve !== 'flat'
                              ? ` · ${
                                  t.clip.velocityCurve === 'impact_ramp'
                                    ? 'Ramp'
                                    : t.clip.velocityCurve === 'ramp_down'
                                      ? 'Slow'
                                      : 'Snap'
                                }`
                              : ''}
                          </span>
                        </div>

                        {/* Live Right-Edge Duration Trim Handle */}
                        <div
                          draggable={false}
                          onClick={(e) => e.stopPropagation()}
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            e.currentTarget.setPointerCapture(e.pointerId);
                            setSelectedClipIdx(t.index);
                            trimStateRef.current = {
                              clipIdx: t.index,
                              startX: e.clientX,
                              origSourceEnd: t.clip.sourceEnd,
                              sourceStart: t.clip.sourceStart,
                              speed: Math.max(0.3, t.clip.speed || 1),
                              maxMediaDur: t.clip.blackCard ? 12 : asset?.duration || 60,
                            };
                          }}
                          onPointerMove={(e) => {
                            const ts = trimStateRef.current;
                            if (!ts || ts.clipIdx !== t.index) return;
                            e.stopPropagation();
                            const dx = e.clientX - ts.startX;
                            const deltaSec = (dx / Math.max(40, timelineZoom)) * ts.speed;
                            const nextEnd = Math.max(
                              ts.sourceStart + 0.18,
                              Math.min(ts.maxMediaDur, Number((ts.origSourceEnd + deltaSec).toFixed(2)))
                            );
                            updateClip(t.index, { sourceEnd: nextEnd }, true);
                          }}
                          onPointerUp={(e) => {
                            if (trimStateRef.current?.clipIdx === t.index) {
                              trimStateRef.current = null;
                            }
                            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                              e.currentTarget.releasePointerCapture(e.pointerId);
                            }
                          }}
                          onPointerCancel={() => {
                            trimStateRef.current = null;
                          }}
                          title="Drag horizontally to trim clip duration"
                          className="absolute top-0 right-0 bottom-0 w-2.5 cursor-col-resize flex items-center justify-center hover:bg-[#E53935]/75 group-hover:bg-white/10 transition-colors"
                        >
                          <span className="w-[2px] h-4 rounded-full bg-white/30 group-hover:bg-white/75 transition-colors" />
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* T1 Text Overlay Track (drag any block onto a clip above to re-anchor!) */}
                <div className="relative h-[26px] shrink-0 bg-[#111118] rounded-md border border-[#1E1E2A]">
                  {project.texts.map((ov) => {
                    const anchor = timings[Math.min(timings.length - 1, Math.max(0, ov.clipIndex))];
                    if (!anchor) return null;
                    const leftPct = (anchor.start / Math.max(0.1, totalDuration)) * 100;
                    const wPct = Math.max(2.4, (anchor.duration / Math.max(0.1, totalDuration)) * 100);
                    const active = selectedText?.id === ov.id;
                    return (
                      <button
                        key={ov.id}
                        type="button"
                        draggable
                        onDragStart={(e) => {
                          setDragTextId(ov.id);
                          setDragClipIdx(null);
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData('text/plain', ov.id);
                        }}
                        onDragEnd={() => {
                          setDragTextId(null);
                          setDragOverClipIdx(null);
                        }}
                        onClick={() => {
                          setSelectedTextId(ov.id);
                          setTab('text');
                          jumpToTime(anchor.start);
                        }}
                        style={{ left: `${leftPct}%`, width: `${wPct}%` }}
                        className={`absolute top-0.5 bottom-0.5 rounded px-2 text-[10px] font-medium truncate cursor-grab active:cursor-grabbing border transition-colors ${
                          active
                            ? 'bg-[#4C1D95]/65 border-[#A78BFA] text-white ring-1 ring-[#A78BFA]/45'
                            : 'bg-[#241B3B] border-[#4C3A7A] text-[#E9D5FF] hover:bg-[#312450]'
                        }`}
                        title={`${ov.text} (${TEXT_STYLE_LABELS[ov.style]}) — click to edit or drag onto any video clip above`}
                      >
                        {ov.text.replace(/\n/g, ' ')}
                      </button>
                    );
                  })}
                </div>

                {/* A1 Audio Track with Stylized Waveform Visualization */}
                <button
                  type="button"
                  onClick={() => setTab('audio')}
                  className={`relative h-[30px] shrink-0 rounded-md px-2.5 flex items-center gap-2 text-[10.5px] font-medium cursor-pointer border overflow-hidden transition-colors ${
                    project.audio.muted
                      ? 'bg-[#14141B] border-[#262634] text-[#76768A]'
                      : 'bg-[#0D1E26] border-[#1A4252] hover:border-[#245A70] text-[#A5F3FC]'
                  }`}
                >
                  {/* Stylized Audio Waveform Background */}
                  {!project.audio.muted && project.audio.mediaId && (
                    <div
                      aria-hidden="true"
                      className="absolute inset-0 px-2 flex items-center gap-[2px] opacity-35 pointer-events-none"
                    >
                      {audioWaveformBars.map((hPct, i) => (
                        <span
                          key={i}
                          className="flex-1 rounded-full bg-[#22D3EE]"
                          style={{ height: `${Math.round(hPct * 0.72)}%` }}
                        />
                      ))}
                    </div>
                  )}

                  <Music className="w-3.5 h-3.5 shrink-0 relative z-10 text-[#22D3EE]" />
                  <span className="truncate relative z-10 drop-shadow-[0_1px_2px_rgba(0,0,0,0.85)]">
                    {project.audio.muted
                      ? 'Master audio muted — click A1 speaker or here to unmute'
                      : `${audioAssets.find((a) => a.id === project.audio.mediaId)?.displayName || 'No audio selected'} · offset ${project.audio.startOffset.toFixed(2)}s · ${Math.round(project.audio.volume * 100)}%`}
                  </span>
                </button>

                {/* High-Visibility Full-Height Live Moving Playhead Needle */}
                <div
                  style={{
                    left: `${Math.min(100, Math.max(0, (currentTime / Math.max(0.1, totalDuration)) * 100))}%`,
                  }}
                  className="absolute top-0 bottom-0 w-[2px] -ml-[1px] bg-[#E53935] shadow-[0_0_10px_rgba(229,57,53,0.9)] pointer-events-none z-20"
                >
                  <div className="w-3 h-3 -ml-[5px] -mt-[1px] bg-[#E53935] rotate-45 rounded-[2px] shadow-[0_2px_6px_rgba(0,0,0,0.65)]" />
                </div>
              </div>
            </div>
          </div>
        </div>
      </footer>

      {/* Export & Deliverables Modal */}
      {exportOpen && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-lg max-h-[90vh] bg-[#13131A] border border-[#2A2A38] rounded-xl shadow-[0_24px_80px_rgba(0,0,0,0.75)] flex flex-col overflow-hidden studio-panel-enter">
            <div className="px-4 py-3.5 border-b border-[#22222E] flex items-center justify-between shrink-0">
              <div>
                <div className="font-semibold text-[15px]">Export &amp; Verify Deliverables</div>
                <div className="text-[11px] text-[#8C8C9A]">
                  H.264 CFR MP4 (CRF 18 on 1080p/4K) + EDL, Keyframe Captions &amp; Shot List JSON
                </div>
              </div>
              <button
                type="button"
                onClick={() => setExportOpen(false)}
                className="p-1 text-[#A1A1AA] hover:text-white rounded cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 space-y-4 text-[13px] overflow-y-auto">
              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1">
                  <span className="text-[11.5px] text-[#A1A1AA]">Resolution</span>
                  <select
                    value={exportRes}
                    disabled={isExporting}
                    onChange={(e) => setExportRes(e.target.value as '720p' | '1080p' | '4k')}
                    className="w-full h-9 px-2 bg-[#101015] border border-[#2A2A34] rounded text-white"
                  >
                    <option value="720p">720p HD (Fast Preview)</option>
                    <option value="1080p">1080p Full HD (CRF 18)</option>
                    <option value="4k">4K UHD (CRF 18)</option>
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-[11.5px] text-[#A1A1AA]">Frame Rate (CFR)</span>
                  <select
                    value={exportFps}
                    disabled={isExporting}
                    onChange={(e) => setExportFps(Number(e.target.value) as 30 | 60)}
                    className="w-full h-9 px-2 bg-[#101015] border border-[#2A2A34] rounded text-white"
                  >
                    <option value={30}>30 fps CFR</option>
                    <option value={60}>60 fps CFR</option>
                  </select>
                </label>
              </div>

              {(exportJob?.verification || renderState?.verification) && (() => {
                const ver = (exportJob?.verification || renderState?.verification)!;
                return (
                  <div className="bg-[#111117] border border-[#262632] rounded-lg p-3 space-y-1.5 text-[11.5px]">
                    <div className="flex items-center justify-between font-semibold text-white">
                      <span className="flex items-center gap-1.5">
                        {ver.passed ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                        ) : (
                          <AlertTriangle className="w-4 h-4 text-amber-400" />
                        )}
                        Mandatory Verification Pass ({ver.checks.filter((c) => c.passed).length}/{ver.checks.length})
                      </span>
                      <span className="font-mono text-[10.5px] text-[#9A9AA8]">
                        {ver.totalCuts} cuts · {ver.captionCount} captions
                      </span>
                    </div>
                    <div className="space-y-1 pt-0.5">
                      {ver.checks.map((c) => (
                        <div key={c.id} className="flex items-start gap-2 text-[11px]">
                          <span className={c.passed ? 'text-emerald-400 font-bold' : 'text-amber-400 font-bold'}>
                            {c.passed ? '✓' : '!'}
                          </span>
                          <div className="leading-snug">
                            <span className="text-[#F4F4F6] font-medium">{c.label}:</span>{' '}
                            <span className="text-[#9A9AA8]">{c.detail}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })()}

              {exportJob?.status === 'running' && (
                <div className="space-y-1.5">
                  <div className="flex justify-between text-[12px] text-[#A1A1AA]">
                    <span>{exportJob.stage}</span>
                    <span className="font-mono text-white">{exportJob.progress}%</span>
                  </div>
                  <div className="h-2 bg-[#23232D] rounded-full overflow-hidden">
                    <div
                      className="h-full bg-[#E53935] transition-all duration-200"
                      style={{ width: `${exportJob.progress}%` }}
                    />
                  </div>
                </div>
              )}

              {exportJob?.status === 'error' && (
                <div className="bg-red-950/50 border border-red-500/40 rounded-lg p-3 text-[12px] text-red-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                  <div className="space-y-0.5 min-w-0">
                    <div className="font-semibold text-red-100">Export failed</div>
                    <div className="text-[11px] text-red-300 break-words">
                      {exportJob.error || 'FFmpeg could not complete this render. Try again or switch to 720p.'}
                    </div>
                  </div>
                </div>
              )}

              {exportJob?.status === 'done' && exportJob.videoUrl && (
                <div className="space-y-3">
                  <video
                    key={exportJob.videoUrl}
                    src={readyMp4Blob?.jobId === exportJob.id ? readyMp4Blob.blobUrl : exportJob.videoUrl}
                    controls
                    playsInline
                    className="w-full aspect-video bg-black rounded border border-[#2A2A34]"
                  />

                  {readyMp4Blob?.jobId === exportJob.id ? (
                    <a
                      href={readyMp4Blob.blobUrl}
                      download={readyMp4Blob.filename}
                      onClick={() => showNotice(`Saving ${readyMp4Blob.filename}...`)}
                      className="w-full h-10 bg-emerald-500 hover:bg-emerald-400 text-[#07110C] font-semibold rounded flex items-center justify-center gap-2 cursor-pointer no-underline transition-colors"
                    >
                      <Download className="w-4 h-4" />
                      <span>
                        Download MP4 Ready ({exportJob.height}p · {exportJob.fps}fps
                        {exportJob.sizeBytes ? ` · ${fmtBytes(exportJob.sizeBytes)}` : ''})
                      </span>
                    </a>
                  ) : (
                    <button
                      type="button"
                      disabled={downloading}
                      onClick={() =>
                        handleDownload(
                          exportJob.downloadUrl || exportJob.deliverables?.finalMp4Url,
                          exportJob.outputName || 'final.mp4',
                          'video/mp4'
                        )
                      }
                      className="w-full h-10 bg-[#F4F4F6] hover:bg-white text-[#0D0D10] font-semibold rounded flex items-center justify-center gap-2 cursor-pointer disabled:opacity-75"
                    >
                      {downloading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                      <span>
                        {downloading
                          ? `Preparing MP4... ${downloadProg ? `${downloadProg.pct}%` : ''}${
                              downloadProg && downloadProg.total > 0
                                ? ` (${fmtBytes(downloadProg.loaded)} / ${fmtBytes(downloadProg.total)})`
                                : ''
                            }`
                          : `Download MP4 (${exportJob.height}p · ${exportJob.fps}fps${
                              exportJob.sizeBytes ? ` · ${fmtBytes(exportJob.sizeBytes)}` : ''
                            })`}
                      </span>
                    </button>
                  )}

                  <div className="flex items-center justify-between text-[11px] text-[#8C8C9A] px-0.5">
                    <span>
                      {readyMp4Blob?.jobId === exportJob.id
                        ? 'Buffered locally — click button above or right-click video → Save Video As'
                        : 'You can also right-click the video player → Save Video As'}
                    </span>
                    <a
                      href={exportJob.downloadUrl || exportJob.deliverables?.finalMp4Url || '#'}
                      download={exportJob.outputName || 'final.mp4'}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[#CBD5E1] hover:text-white underline shrink-0 ml-2"
                    >
                      Direct link
                    </a>
                  </div>

                  {exportJob.deliverables && (
                    <div className="grid grid-cols-3 gap-2">
                      {([
                        ['edit_decision_list.json', exportJob.deliverables.edlJsonUrl],
                        ['captions.json', exportJob.deliverables.captionsJsonUrl],
                        ['shot_list.json', exportJob.deliverables.shotListJsonUrl],
                      ] as const).map(([fname, url]) => (
                        <button
                          key={fname}
                          type="button"
                          onClick={() => handleDownload(url, fname, 'application/json')}
                          className="h-8 px-2 bg-[#1D1D26] hover:bg-[#282836] border border-[#2F2F3D] rounded text-[10.5px] font-mono text-[#E4E4E7] flex items-center justify-center gap-1 cursor-pointer truncate"
                          title={`Download ${fname}`}
                        >
                          <FileJson className="w-3 h-3 text-[#E53935] shrink-0" />
                          <span className="truncate">{fname.replace('.json', '')}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={handleExport}
                    disabled={isExporting}
                    className="w-full h-9 bg-[#22222C] hover:bg-[#2D2D3A] border border-[#323242] text-[#E4E4E7] text-[12px] font-medium rounded flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Re-render at {exportRes} {exportFps}fps
                  </button>
                </div>
              )}

              {(!exportJob || exportJob.status === 'error') && (
                <button
                  type="button"
                  onClick={handleExport}
                  disabled={isExporting}
                  className="w-full h-10 bg-[#E53935] hover:bg-[#F04B47] text-white font-semibold rounded flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  <Download className="w-4 h-4" />
                  {exportJob?.status === 'error' ? 'Retry Export' : `Render & Export (${exportRes} ${exportFps}fps)`}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      {/* Reference Footage Comparison Modal */}
      {refModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-4xl max-h-[90vh] bg-[#13131A] border border-[#2A2A38] rounded-xl shadow-[0_24px_80px_rgba(0,0,0,0.75)] flex flex-col overflow-hidden studio-panel-enter">
            <div className="px-4 py-3.5 border-b border-[#22222E] flex items-center justify-between shrink-0">
              <div>
                <div className="font-semibold text-[15px] text-white">Reference Edits &amp; Style Cues</div>
                <div className="text-[11.5px] text-[#8C8C9A]">
                  Jump to signature transitions in the uploaded reference footage or apply any style directly to your timeline
                </div>
              </div>
              <button
                type="button"
                onClick={() => setRefModalOpen(false)}
                className="p-1 text-[#A1A1AA] hover:text-white rounded cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 overflow-y-auto grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Reference 1 */}
              <div className="bg-[#101015] border border-[#252530] rounded-lg p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[13px] font-semibold text-white">Reference 1 · Monster Trio</div>
                    <div className="text-[11px] text-[#7C7C8C]">Diagonal blade slices, vertical bars, whip-pans &amp; Shonen Punch</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setRefModalOpen(false);
                      handleSwitchStyle('monster_trio');
                    }}
                    className="h-7 px-2.5 bg-[#E53935] hover:bg-[#F04B47] text-white rounded text-[11px] font-semibold cursor-pointer shrink-0"
                  >
                    Apply Style
                  </button>
                </div>
                <video
                  ref={refVideo1Ref}
                  src="/assets/aistudio/Screen_Recording_2026-12-26_045801_288c85bd.mp4"
                  controls
                  playsInline
                  preload="metadata"
                  className="w-full aspect-video bg-black rounded border border-[#23232E]"
                />
                <div className="flex flex-wrap gap-1.5">
                  {[
                    ['0:04 Whip-Pan', 4],
                    ['0:07 Zoom Punch', 7],
                    ['0:09 Manga Bars', 9],
                    ['0:11 Diag Blade', 11],
                    ['0:13 Intertitle', 13],
                    ['0:24 Blade Slice', 24],
                  ].map(([lbl, sec]) => (
                    <button
                      key={lbl as string}
                      type="button"
                      onClick={() => {
                        if (refVideo1Ref.current) {
                          refVideo1Ref.current.currentTime = sec as number;
                          refVideo1Ref.current.play().catch(() => {});
                        }
                      }}
                      className="h-6 px-2 bg-[#1A1A23] hover:bg-[#262634] border border-[#2B2B38] rounded text-[10.5px] font-mono text-[#D4D4DC] cursor-pointer"
                    >
                      {lbl as string}
                    </button>
                  ))}
                </div>
              </div>

              {/* Reference 2 */}
              <div className="bg-[#101015] border border-[#252530] rounded-lg p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[13px] font-semibold text-white">Reference 2 · Multi-Style Reel</div>
                    <div className="text-[11px] text-[#7C7C8C]">Edgerunners flares, Big Three splits &amp; Like Him warm halation</div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {(['edgerunners', 'big_three', 'like_him'] as StylePresetId[]).map((sid) => (
                      <button
                        key={sid}
                        type="button"
                        onClick={() => {
                          setRefModalOpen(false);
                          handleSwitchStyle(sid);
                        }}
                        className="h-7 px-2 bg-[#23232F] hover:bg-[#E53935] text-white rounded text-[10.5px] font-medium cursor-pointer transition-colors"
                      >
                        {sid === 'edgerunners' ? 'Edge' : sid === 'big_three' ? 'Big 3' : 'Like Him'}
                      </button>
                    ))}
                  </div>
                </div>
                <video
                  ref={refVideo2Ref}
                  src="/assets/aistudio/Screen_Recording_2026-12-26_051514_0d1bebb4.mp4"
                  controls
                  playsInline
                  preload="metadata"
                  className="w-full aspect-video bg-black rounded border border-[#23232E]"
                />
                <div className="flex flex-wrap gap-1.5">
                  {[
                    ['0:02 45° Flares', 2],
                    ['0:16 Eye Portal', 16],
                    ['0:34 Big 3 Split', 34],
                    ['1:01 Ichigo Bars', 61],
                    ['1:39 Halftone', 99],
                    ['1:51 Embers', 111],
                  ].map(([lbl, sec]) => (
                    <button
                      key={lbl as string}
                      type="button"
                      onClick={() => {
                        if (refVideo2Ref.current) {
                          refVideo2Ref.current.currentTime = sec as number;
                          refVideo2Ref.current.play().catch(() => {});
                        }
                      }}
                      className="h-6 px-2 bg-[#1A1A23] hover:bg-[#262634] border border-[#2B2B38] rounded text-[10.5px] font-mono text-[#D4D4DC] cursor-pointer"
                    >
                      {lbl as string}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
