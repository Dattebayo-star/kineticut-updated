import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bookmark,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronRight as ChevronRightSm,
  Crosshair,
  Eye,
  Film,
  Layers,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Shuffle,
  Sliders,
  Sparkles,
  Trash2,
  Volume2,
  Wand2,
  Waves,
  XCircle,
  Zap,
} from 'lucide-react';
import {
  AI_BLUEPRINT_META,
  type AITransitionSpec,
  type BeatSyncMode,
  type CameraShakeMode,
  type ClipItem,
  type EasingType,
  type FlashTransitionVariant,
  type MediaAsset,
  type OverlayBlendMode,
  type OverlayTransitionVariant,
  type ProjectData,
  type ReferenceTransitionProfile,
  type RotationTransitionVariant,
  type SavedTransitionRecipe,
  type TransitionBlueprintId,
  type TransitionKeyframe,
  type TransitionMaskKind,
  type TransitionSfxKind,
  type WarpTransitionVariant,
  type ZoomTransitionVariant,
} from '../types';
import {
  buildBlueprintTransition,
  evaluateEasing,
  runTransitionQualityControl,
} from '../utils/transitionKeyframes';
import {
  specToStructuredBlueprint,
  structuredBlueprintToSpec,
} from '../utils/transitionBlueprint';
import {
  TRANSITION_EFFECT_REGISTRY,
  UNSUPPORTED_CAPABILITIES,
} from '../utils/transitionRegistry';
import { playTransitionSfx } from '../utils/transitionSfx';

interface TransitionEnginePanelProps {
  project: ProjectData;
  media?: MediaAsset[];
  selectedClipIdx: number;
  onSelectClip: (idx: number) => void;
  onUpdateClip: (idx: number, patch: Partial<ClipItem>) => void;
  onBulkApplyTransitions: (updates: Array<{ clipIndex: number; transition: AITransitionSpec }>) => void;
  onPreviewTransitionAt: (clipIndex: number, bypassAi: boolean) => void;
  bypassTransitionClipId: string | null;
  onSetBypassTransitionClipId: (clipId: string | null) => void;
  onNotice: (msg: string) => void;
}

const BLUEPRINT_ORDER: TransitionBlueprintId[] = [
  'cinematic_zoom_overlay',
  'rotational_impact',
  'character_mask_reveal',
  'eye_match',
  'double_exposure_flow',
  'warp_impact',
];

const EASING_OPTIONS: Array<{ value: EasingType; label: string }> = [
  { value: 'velocity_curve', label: 'AMV Velocity Curve' },
  { value: 'ease_in_out', label: 'Ease In-Out' },
  { value: 'ease_in', label: 'Ease In (Accel)' },
  { value: 'ease_out', label: 'Ease Out (Settle)' },
  { value: 'overshoot_settle', label: 'Overshoot & Settle' },
  { value: 'cubic_bezier', label: 'Custom Cubic Bezier' },
  { value: 'linear', label: 'Linear' },
];

const SWATCHES = ['#22D3EE', '#F43F5E', '#A78BFA', '#F59E0B', '#FFFFFF', '#38BDF8'];

function SectionHeader({
  title,
  icon: Icon,
  enabled,
  onToggleEnabled,
  open,
  onToggleOpen,
  badge,
}: {
  title: string;
  icon: typeof Sparkles;
  enabled?: boolean;
  onToggleEnabled?: (next: boolean) => void;
  open: boolean;
  onToggleOpen: () => void;
  badge?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-2 px-2.5 py-2 bg-[#14141D] hover:bg-[#191924] transition-colors">
      <button
        type="button"
        onClick={onToggleOpen}
        className="flex-1 flex items-center gap-1.5 text-left min-w-0 cursor-pointer"
      >
        {open ? (
          <ChevronDown className="w-3.5 h-3.5 text-[#8E95A8] shrink-0" />
        ) : (
          <ChevronRightSm className="w-3.5 h-3.5 text-[#8E95A8] shrink-0" />
        )}
        <Icon className={`w-3.5 h-3.5 shrink-0 ${enabled === false ? 'text-[#5C6073]' : 'text-[#22D3EE]'}`} />
        <span className="text-[11px] font-semibold text-[#E8E8F0] truncate">{title}</span>
        {badge && (
          <span className="text-[9.5px] font-mono text-[#94A3B8] bg-[#1E1E2B] px-1.5 py-0.5 rounded shrink-0">
            {badge}
          </span>
        )}
      </button>
      {typeof enabled === 'boolean' && onToggleEnabled && (
        <button
          type="button"
          onClick={() => onToggleEnabled(!enabled)}
          className={`w-8 h-4 rounded-full relative transition-colors cursor-pointer shrink-0 ${
            enabled ? 'bg-[#8B5CF6]' : 'bg-[#282838]'
          }`}
          title={enabled ? `Disable ${title}` : `Enable ${title}`}
        >
          <span
            className={`absolute top-0.5 w-3 h-3 rounded-full bg-white transition-transform ${
              enabled ? 'translate-x-4 left-0.5' : 'left-0.5'
            }`}
          />
        </button>
      )}
    </div>
  );
}

export function TransitionEnginePanel({
  project,
  media = [],
  selectedClipIdx,
  onSelectClip,
  onUpdateClip,
  onBulkApplyTransitions,
  onPreviewTransitionAt,
  bypassTransitionClipId,
  onSetBypassTransitionClipId,
  onNotice,
}: TransitionEnginePanelProps) {
  const [guidance, setGuidance] = useState('');
  const [preferredBlueprint, setPreferredBlueprint] = useState<TransitionBlueprintId | 'auto'>('auto');
  const [busyGenerate, setBusyGenerate] = useState(false);
  const [busyBatch, setBusyBatch] = useState(false);
  const [busyVerify, setBusyVerify] = useState(false);
  const [busyAnalyzeRef, setBusyAnalyzeRef] = useState(false);
  const [busySaveRecipe, setBusySaveRecipe] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [planningNote, setPlanningNote] = useState<string | null>(null);
  const [focalTarget, setFocalTarget] = useState<'A' | 'B'>('B');

  // Reference Video Temporal Profiles + Approved Transition Recipes
  const [referenceProfiles, setReferenceProfiles] = useState<ReferenceTransitionProfile[]>([]);
  const [activeReferenceId, setActiveReferenceId] = useState<string | null>(null);
  const [refVideoId, setRefVideoId] = useState<string>('');
  const [refStartSec, setRefStartSec] = useState<string>('0.5');
  const [refEndSec, setRefEndSec] = useState<string>('2.0');
  const [recipes, setRecipes] = useState<SavedTransitionRecipe[]>([]);
  const [recipeNameInput, setRecipeNameInput] = useState<string>('');

  const [openSections, setOpenSections] = useState<Record<string, boolean>>({
    reference: false,
    verification: true,
    recipes: false,
    registry: false,
    analysis: true,
    qc: false,
    timing: true,
    zoom: true,
    rotation: false,
    overlay: false,
    mask: false,
    edge: false,
    warp: false,
    flash: false,
    shake: false,
    sfx: false,
    keyframes: false,
  });

  const videoAssets = useMemo(() => media.filter((m) => m.type === 'video'), [media]);

  useEffect(() => {
    if (!refVideoId && videoAssets.length > 0) {
      setRefVideoId(videoAssets[0].id);
    }
  }, [videoAssets, refVideoId]);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [refRes, recRes] = await Promise.all([
          fetch('/api/transitions/references'),
          fetch('/api/transitions/recipes'),
        ]);
        if (!active) return;
        if (refRes.ok) {
          const d = await refRes.json();
          if (Array.isArray(d.referenceProfiles)) setReferenceProfiles(d.referenceProfiles);
        }
        if (recRes.ok) {
          const d = await recRes.json();
          if (Array.isArray(d.recipes)) setRecipes(d.recipes);
        }
      } catch {
        // non-blocking initial fetch
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const safeIdx = Math.max(0, Math.min(project.clips.length - 1, selectedClipIdx));
  const incomingClip = project.clips[safeIdx];
  const outgoingClip = safeIdx > 0 ? project.clips[safeIdx - 1] : null;
  const spec = incomingClip?.aiTransition?.enabled ? incomingClip.aiTransition : null;
  const failedReportOnly =
    !spec && incomingClip?.aiTransition?.executionReport?.status === 'failed'
      ? incomingClip.aiTransition.executionReport
      : null;
  const isComparingOriginal = Boolean(incomingClip && bypassTransitionClipId === incomingClip.id);
  const activeReference = useMemo(
    () => referenceProfiles.find((r) => r.id === activeReferenceId) || null,
    [referenceProfiles, activeReferenceId]
  );

  const toggleSection = (key: string) => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const commitSpec = (next: AITransitionSpec, runQc = false) => {
    if (!incomingClip || safeIdx < 1 || !outgoingClip) return;
    let finalSpec = next;
    if (runQc) {
      const prevDur = Math.max(0.2, (outgoingClip.sourceEnd - outgoingClip.sourceStart) / Math.max(0.3, outgoingClip.speed || 1));
      const nextDur = Math.max(0.2, (incomingClip.sourceEnd - incomingClip.sourceStart) / Math.max(0.3, incomingClip.speed || 1));
      finalSpec = runTransitionQualityControl(next, prevDur, nextDur, next.analysis).spec;
    }
    // Always keep deterministic blueprintV2 synchronized with manual edits while preserving originalBlueprintV2!
    const syncedBlueprint = specToStructuredBlueprint(finalSpec, 30);
    finalSpec = {
      ...finalSpec,
      blueprintV2: syncedBlueprint,
      originalBlueprintV2: finalSpec.originalBlueprintV2 || syncedBlueprint,
    };
    onUpdateClip(safeIdx, { aiTransition: finalSpec });
  };

  const patchSpec = (updater: (cur: AITransitionSpec) => AITransitionSpec) => {
    if (!spec) return;
    commitSpec(updater(spec), false);
  };

  const applyBlueprintManually = (bp: TransitionBlueprintId) => {
    if (!incomingClip || !outgoingClip || safeIdx < 1) return;
    const prevDur = Math.max(0.2, (outgoingClip.sourceEnd - outgoingClip.sourceStart) / Math.max(0.3, outgoingClip.speed || 1));
    const nextDur = Math.max(0.2, (incomingClip.sourceEnd - incomingClip.sourceStart) / Math.max(0.3, incomingClip.speed || 1));
    const built = buildBlueprintTransition(bp, {
      focalPointA: spec?.focalPointA || { x: 0.5, y: 0.46, label: outgoingClip.label },
      focalPointB: spec?.focalPointB || { x: 0.5, y: 0.46, label: incomingClip.label },
      analysis: spec?.analysis,
    });
    const { spec: validated } = runTransitionQualityControl(built, prevDur, nextDur, spec?.analysis);
    const syncedBp = specToStructuredBlueprint(validated, 30);
    validated.blueprintV2 = syncedBp;
    validated.originalBlueprintV2 = syncedBp;
    onSetBypassTransitionClipId(null);
    onUpdateClip(safeIdx, { aiTransition: validated });
    onNotice(`Applied ${AI_BLUEPRINT_META[bp].label} to Clip #${safeIdx + 1}`);
  };

  const handleRevertToHardCut = () => {
    if (!incomingClip) return;
    onSetBypassTransitionClipId(null);
    onUpdateClip(safeIdx, { aiTransition: undefined, transitionIn: 'cut' });
    onNotice(`Reverted Clip #${safeIdx + 1} junction to clean hard cut`);
  };

  const handleRevertToOriginalBlueprint = () => {
    if (!spec?.originalBlueprintV2) return;
    const restored = structuredBlueprintToSpec(spec.originalBlueprintV2, {
      ...spec,
      originalBlueprintV2: spec.originalBlueprintV2,
      executionReport: spec.executionReport
        ? { ...spec.executionReport, revertedToOriginal: true }
        : undefined,
    });
    onUpdateClip(safeIdx, { aiTransition: restored });
    onNotice('Reverted transition parameters to the original pre-correction blueprint');
  };

  const handleAnalyzeReference = async () => {
    if (!refVideoId) return;
    setBusyAnalyzeRef(true);
    setErrorMsg(null);
    try {
      const startSec = Number(refStartSec);
      const endSec = Number(refEndSec);
      const resp = await fetch('/api/transitions/reference/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mediaId: refVideoId,
          startSec: Number.isFinite(startSec) ? startSec : undefined,
          endSec: Number.isFinite(endSec) && endSec > startSec ? endSec : undefined,
          sampleCount: 10,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || 'Reference analysis failed.');
      if (Array.isArray(data.referenceProfiles)) setReferenceProfiles(data.referenceProfiles);
      if (data.profile?.id) setActiveReferenceId(data.profile.id);
      setOpenSections((s) => ({ ...s, reference: true }));
      onNotice(
        `Analyzed reference "${data.profile.mediaName}" (${data.profile.observable.sampleCount} frames · ${data.profile.observable.zoomProgression})`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Reference analysis failed.');
    } finally {
      setBusyAnalyzeRef(false);
    }
  };

  const handleDeleteReference = async (id: string) => {
    try {
      const resp = await fetch(`/api/transitions/references/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await resp.json();
      if (resp.ok && Array.isArray(data.referenceProfiles)) {
        setReferenceProfiles(data.referenceProfiles);
        if (activeReferenceId === id) setActiveReferenceId(null);
      }
    } catch {
      // ignore
    }
  };

  const handleReVerifyPreview = async () => {
    if (!spec || safeIdx < 1) return;
    setBusyVerify(true);
    setErrorMsg(null);
    try {
      const resp = await fetch('/api/transitions/verify-execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project,
          clipIndex: safeIdx,
          spec,
          blueprint: spec.blueprintV2,
          referenceProfileId: activeReferenceId,
          fps: 30,
          maxAttempts: 3,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || 'Transition verification failed.');
      onUpdateClip(safeIdx, { aiTransition: data.transition });
      setOpenSections((s) => ({ ...s, verification: true }));
      const rep = data.executionReport;
      onNotice(
        rep?.status === 'completed'
          ? `Preview verified (${rep.finalEvaluation.overallScore}/10 · 0 defects)`
          : rep?.status === 'corrected'
            ? `Auto-corrected in ${rep.attemptsCount} attempts (${rep.finalEvaluation.overallScore}/10)`
            : `Verification flagged ${rep?.failureReasons?.length || 1} issue(s)`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Preview verification failed.');
    } finally {
      setBusyVerify(false);
    }
  };

  const handleSaveRecipe = async () => {
    if (!spec) return;
    setBusySaveRecipe(true);
    setErrorMsg(null);
    try {
      const userBp = spec.blueprintV2 || specToStructuredBlueprint(spec, 30);
      const origBp = spec.originalBlueprintV2 || userBp;
      const resp = await fetch('/api/transitions/recipes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: recipeNameInput.trim() || spec.name,
          description: spec.aiReasoning || `Approved ${spec.blueprint} transition recipe`,
          tags: [spec.blueprint, ...(spec.mask.enabled ? ['mask'] : []), ...(spec.overlay.enabled ? ['overlay'] : [])],
          originalBlueprint: origBp,
          userModifiedBlueprint: userBp,
          sourceReferenceId: activeReferenceId || spec.sourceReferenceId,
          approvedByUser: true,
          callerSource: 'user',
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || 'Failed to save transition recipe.');
      if (Array.isArray(data.recipes)) setRecipes(data.recipes);
      setRecipeNameInput('');
      setOpenSections((s) => ({ ...s, recipes: true }));
      onNotice(`Saved & approved recipe "${data.recipe?.name || spec.name}"`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save recipe.');
    } finally {
      setBusySaveRecipe(false);
    }
  };

  const handleDeleteRecipe = async (id: string) => {
    try {
      const resp = await fetch(`/api/transitions/recipes/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await resp.json();
      if (resp.ok && Array.isArray(data.recipes)) setRecipes(data.recipes);
    } catch {
      // ignore
    }
  };

  const handleAiGenerate = async (recipeIdOverride?: string) => {
    if (!outgoingClip || !incomingClip || safeIdx < 1) return;
    setBusyGenerate(true);
    setErrorMsg(null);
    setPlanningNote(null);
    try {
      const resp = await fetch('/api/transitions/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project,
          clipIndex: safeIdx,
          userGuidance: guidance.trim(),
          preferredBlueprint,
          referenceProfileId: activeReferenceId,
          recipeId: recipeIdOverride || null,
          fps: 30,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data?.error || 'AI transition generation failed.');
      }
      onSetBypassTransitionClipId(null);
      onUpdateClip(safeIdx, { aiTransition: data.transition });
      if (data.planningNote) setPlanningNote(data.planningNote);
      setOpenSections((s) => ({ ...s, analysis: true, verification: true }));

      const rep = data.executionReport;
      if (rep?.status === 'failed') {
        const reason = rep.failureReasons?.[0]?.message || 'Transition validation/verification failed.';
        setErrorMsg(reason);
        onNotice(`Transition failed verification: ${reason}`);
      } else {
        onNotice(
          `${rep?.status === 'corrected' ? 'Auto-corrected' : 'Verified'} "${data.transition.name}" (${rep?.finalEvaluation?.overallScore ?? 9.2}/10) on Cut #${safeIdx}→#${safeIdx + 1}`
        );
        onPreviewTransitionAt(safeIdx, false);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not generate AI transition.');
    } finally {
      setBusyGenerate(false);
    }
  };

  const handleAutoComposeTimeline = async () => {
    if (project.clips.length < 2) return;
    setBusyBatch(true);
    setErrorMsg(null);
    try {
      const resp = await fetch('/api/transitions/auto-compose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project,
          maxTransitions: 4,
          userGuidance: guidance.trim(),
          referenceProfileId: activeReferenceId,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data?.error || 'Timeline auto-compose failed.');
      }
      const updates = Array.isArray(data.updatedClips) ? data.updatedClips : [];
      if (updates.length === 0) {
        onNotice('No suitable long-enough clip junctions found for AI transitions.');
      } else {
        onBulkApplyTransitions(updates);
        const firstIdx = updates[0].clipIndex;
        onSelectClip(firstIdx);
        onNotice(`Composed & verified ${updates.length} transitions across key musical junctions`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Auto-compose failed.');
    } finally {
      setBusyBatch(false);
    }
  };

  // Generate SVG path for live easing/velocity curve preview
  const curveSvgPath = useMemo(() => {
    const easing = spec?.easing || 'velocity_curve';
    const bez = spec?.bezier;
    const pts: string[] = [];
    for (let i = 0; i <= 32; i++) {
      const u = i / 32;
      const y = evaluateEasing(u, easing, bez);
      const sx = 6 + u * 208;
      const sy = 56 - Math.max(-0.15, Math.min(1.18, y)) * 46;
      pts.push(`${i === 0 ? 'M' : 'L'}${sx.toFixed(1)},${sy.toFixed(1)}`);
    }
    return pts.join(' ');
  }, [spec?.easing, spec?.bezier]);

  if (project.clips.length < 2) {
    return (
      <div className="p-3 rounded-lg bg-[#161620] border border-[#252534] text-[#9A9FB2] text-[11.5px] space-y-1.5">
        <div className="font-semibold text-[#E8E8F0] flex items-center gap-1.5">
          <Shuffle className="w-3.5 h-3.5 text-[#A78BFA]" />
          AI Transition Engine
        </div>
        <p>Add at least 2 clips to the timeline to analyze visual continuity and compose AI transitions.</p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* Junction Navigator Header */}
      <div className="rounded-lg bg-[#151521] border border-[#28283B] p-2.5 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="w-5 h-5 rounded bg-[#231B36] border border-[#7C3AED]/45 flex items-center justify-center shrink-0">
              <Shuffle className="w-3 h-3 text-[#C4B5FD]" />
            </span>
            <div className="min-w-0">
              <div className="text-[11px] font-semibold text-[#F4F4F7] leading-tight">
                AI Transition Engine
              </div>
              <div className="text-[10px] text-[#8E95A8] truncate">
                {safeIdx === 0
                  ? 'Clip #1 has no incoming cut — step to Clip #2+'
                  : `Cut #${safeIdx} → #${safeIdx + 1}: ${outgoingClip?.label} → ${incomingClip?.label}`}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              disabled={safeIdx <= 1}
              onClick={() => onSelectClip(Math.max(1, safeIdx - 1))}
              className="p-1 rounded bg-[#1C1C29] border border-[#2C2C3E] text-[#CBD5E1] hover:text-white disabled:opacity-35 cursor-pointer"
              title="Previous clip junction"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <span className="text-[10px] font-mono tabular-nums text-[#A5B4FC] px-1">
              {safeIdx === 0 ? '—' : `${safeIdx}/${project.clips.length - 1}`}
            </span>
            <button
              type="button"
              disabled={safeIdx >= project.clips.length - 1}
              onClick={() => onSelectClip(Math.min(project.clips.length - 1, Math.max(1, safeIdx + 1)))}
              className="p-1 rounded bg-[#1C1C29] border border-[#2C2C3E] text-[#CBD5E1] hover:text-white disabled:opacity-35 cursor-pointer"
              title="Next clip junction"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {safeIdx === 0 ? (
          <button
            type="button"
            onClick={() => onSelectClip(1)}
            className="w-full py-1.5 px-2.5 rounded-md bg-[#231B36] hover:bg-[#2E2348] border border-[#7C3AED]/45 text-[#DDD6FE] text-[11px] font-medium cursor-pointer transition-colors"
          >
            Jump to First Cut (Clip #1 → Clip #2)
          </button>
        ) : (
          <>
            {/* Creative Direction + Preferred Blueprint */}
            <div className="space-y-1.5">
              <input
                type="text"
                value={guidance}
                onChange={(e) => setGuidance(e.target.value)}
                placeholder="Optional AI direction (e.g. match sword swing, eye zoom, smooth double exposure)..."
                className="w-full px-2.5 py-1.5 rounded-md bg-[#0E0E15] border border-[#262636] text-[11px] text-[#F1F5F9] placeholder-[#64687D] focus:outline-none focus:border-[#8B5CF6]"
              />
              <div className="flex items-center gap-1.5">
                <select
                  value={preferredBlueprint}
                  onChange={(e) => setPreferredBlueprint(e.target.value as TransitionBlueprintId | 'auto')}
                  className="flex-1 px-2 py-1.5 rounded-md bg-[#0E0E15] border border-[#262636] text-[10.5px] text-[#D8DCE8] focus:outline-none focus:border-[#8B5CF6]"
                >
                  <option value="auto">AI Auto-Select Best Blueprint</option>
                  {BLUEPRINT_ORDER.map((bp) => (
                    <option key={bp} value={bp}>
                      Guide: {AI_BLUEPRINT_META[bp].label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Primary AI Generation CTAs */}
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                disabled={busyGenerate || busyBatch}
                onClick={() => handleAiGenerate()}
                className="py-2 px-2.5 rounded-md bg-[#7C3AED] hover:bg-[#6D28D9] disabled:opacity-50 text-white text-[11px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors shadow-[0_0_14px_rgba(124,58,237,0.28)]"
              >
                {busyGenerate ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5" />
                )}
                <span>{busyGenerate ? 'Verifying...' : 'AI Plan & Verify'}</span>
              </button>

              <button
                type="button"
                disabled={busyGenerate || busyBatch}
                onClick={handleAutoComposeTimeline}
                className="py-2 px-2.5 rounded-md bg-[#18222F] hover:bg-[#1E2C3D] border border-[#22D3EE]/35 disabled:opacity-50 text-[#A5F3FC] text-[11px] font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                title="Selectively compose and verify high-craft AI transitions on key musical junctions"
              >
                {busyBatch ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Wand2 className="w-3.5 h-3.5" />
                )}
                <span>{busyBatch ? 'Composing...' : 'Auto Timeline'}</span>
              </button>
            </div>

            {activeReference && (
              <div className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-[#14202B] border border-[#22D3EE]/35 text-[10px] text-[#A5F3FC]">
                <span className="truncate">
                  Ref attached: <strong>{activeReference.mediaName}</strong> ({activeReference.observable.zoomProgression} · {activeReference.observable.transitionDurationSec}s)
                </span>
                <button
                  type="button"
                  onClick={() => setActiveReferenceId(null)}
                  className="text-[#94A3B8] hover:text-white shrink-0 cursor-pointer"
                >
                  Detach
                </button>
              </div>
            )}
          </>
        )}

        {planningNote && (
          <div className="px-2.5 py-1.5 rounded bg-[#181B29] border border-[#3B4260] text-[#CBD5E1] text-[10px]">
            {planningNote}
          </div>
        )}

        {errorMsg && (
          <div className="px-2.5 py-1.5 rounded bg-[#2B1419] border border-[#E53935]/45 text-[#FCA5A5] text-[10.5px] flex items-start gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#F87171]" />
            <span>{errorMsg}</span>
          </div>
        )}
      </div>

      {/* Transparent Failure Report when unsupported capability or invalid blueprint rejected */}
      {failedReportOnly && (
        <div className="rounded-lg border border-[#E53935]/50 bg-[#231217] p-2.5 space-y-1.5 text-[10.5px]">
          <div className="flex items-center gap-1.5 text-[#FCA5A5] font-semibold">
            <XCircle className="w-3.5 h-3.5 shrink-0" />
            <span>Transition Generation Rejected</span>
          </div>
          {failedReportOnly.failureReasons.map((fr, idx) => (
            <div key={idx} className="space-y-0.5 pl-5">
              <div className="text-[#FECACA]">{fr.message}</div>
              {fr.suggestion && <div className="text-[10px] text-[#94A3B8]">Alternative: {fr.suggestion}</div>}
            </div>
          ))}
        </div>
      )}

      {/* Reference Video Temporal Analyzer */}
      {safeIdx > 0 && (
        <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
          <SectionHeader
            title="Reference Video Analyzer"
            icon={Film}
            open={openSections.reference}
            onToggleOpen={() => toggleSection('reference')}
            badge={activeReference ? 'Attached' : `${referenceProfiles.length} saved`}
          />
          {openSections.reference && (
            <div className="p-2.5 space-y-2 border-t border-[#202030] text-[10.5px]">
              <div className="space-y-1.5">
                <select
                  value={refVideoId}
                  onChange={(e) => setRefVideoId(e.target.value)}
                  className="w-full px-2 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10.5px] text-[#E2E8F0]"
                >
                  {videoAssets.length === 0 ? (
                    <option value="">No video files loaded</option>
                  ) : (
                    videoAssets.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.displayName || v.name} ({v.duration.toFixed(1)}s)
                      </option>
                    ))
                  )}
                </select>
                <div className="grid grid-cols-3 gap-1.5">
                  <label className="space-y-0.5">
                    <span className="text-[9.5px] text-[#8E95A8]">Start (s)</span>
                    <input
                      type="number"
                      min={0}
                      step={0.1}
                      value={refStartSec}
                      onChange={(e) => setRefStartSec(e.target.value)}
                      className="w-full px-1.5 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10px] font-mono text-[#E2E8F0]"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <span className="text-[9.5px] text-[#8E95A8]">End (s)</span>
                    <input
                      type="number"
                      min={0.2}
                      step={0.1}
                      value={refEndSec}
                      onChange={(e) => setRefEndSec(e.target.value)}
                      className="w-full px-1.5 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10px] font-mono text-[#E2E8F0]"
                    />
                  </label>
                  <button
                    type="button"
                    disabled={!refVideoId || busyAnalyzeRef}
                    onClick={handleAnalyzeReference}
                    className="self-end py-1 px-2 rounded bg-[#1B2A38] hover:bg-[#24394C] border border-[#22D3EE]/35 text-[#A5F3FC] text-[10px] font-semibold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-45"
                  >
                    {busyAnalyzeRef ? <Loader2 className="w-3 h-3 animate-spin" /> : <Activity className="w-3 h-3" />}
                    <span>Analyze</span>
                  </button>
                </div>
              </div>

              {referenceProfiles.length > 0 && (
                <div className="space-y-1.5 max-h-44 overflow-y-auto pr-0.5">
                  {referenceProfiles.map((rp) => {
                    const isActive = rp.id === activeReferenceId;
                    return (
                      <div
                        key={rp.id}
                        className={`p-2 rounded border space-y-1 text-[10px] ${
                          isActive
                            ? 'bg-[#13222E] border-[#22D3EE]/60'
                            : 'bg-[#161622] border-[#242434]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-semibold text-[#E2E8F0] truncate">{rp.mediaName}</span>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => setActiveReferenceId(isActive ? null : rp.id)}
                              className={`px-1.5 py-0.5 rounded text-[9.5px] cursor-pointer ${
                                isActive
                                  ? 'bg-[#22D3EE]/25 text-[#67E8F9]'
                                  : 'bg-[#1E1E2E] text-[#CBD5E1] hover:text-white'
                              }`}
                            >
                              {isActive ? 'Attached' : 'Use Ref'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteReference(rp.id)}
                              className="text-[#787E94] hover:text-[#F87171] cursor-pointer"
                              title="Delete reference profile"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                        <div className="text-[9.5px] text-[#67E8F9] font-mono">
                          Observable: {rp.observable.transitionDurationSec}s · {rp.observable.zoomProgression} · dir {rp.observable.dominantDirectionDeg}° · {rp.observable.sampleCount}f
                        </div>
                        <div className="text-[9.5px] text-[#94A3B8]">
                          Estimated: {rp.estimated.cameraMovement} · {rp.estimated.recommendedBlueprint} ({rp.estimated.estimationSource})
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Approved Transition Recipe Memory */}
      {safeIdx > 0 && (
        <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
          <SectionHeader
            title="Approved Recipe Memory"
            icon={Bookmark}
            open={openSections.recipes}
            onToggleOpen={() => toggleSection('recipes')}
            badge={`${recipes.length} saved`}
          />
          {openSections.recipes && (
            <div className="p-2.5 space-y-2 border-t border-[#202030] text-[10.5px]">
              {spec && (
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={recipeNameInput}
                    onChange={(e) => setRecipeNameInput(e.target.value)}
                    placeholder={`Save "${spec.name}" as recipe...`}
                    className="flex-1 px-2 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10px] text-[#E2E8F0] placeholder-[#64687D]"
                  />
                  <button
                    type="button"
                    disabled={busySaveRecipe}
                    onClick={handleSaveRecipe}
                    className="px-2 py-1 rounded bg-[#231B36] hover:bg-[#31244D] border border-[#8B5CF6]/50 text-[#DDD6FE] text-[10px] font-semibold flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-50"
                  >
                    {busySaveRecipe ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
                    <span>Save & Approve</span>
                  </button>
                </div>
              )}

              {recipes.length === 0 ? (
                <div className="text-[10px] text-[#7E859A]">
                  No approved recipes yet. Edit any transition and click Save & Approve to reuse it on future footage.
                </div>
              ) : (
                <div className="space-y-1.5 max-h-40 overflow-y-auto pr-0.5">
                  {recipes.map((rcp) => (
                    <div
                      key={rcp.id}
                      className="p-2 rounded bg-[#161622] border border-[#242434] flex items-center justify-between gap-2 text-[10px]"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-[#E2E8F0] truncate">{rcp.name}</div>
                        <div className="text-[9.5px] text-[#8E95A8] truncate">
                          {rcp.effectCombination.join(' + ') || rcp.userModifiedBlueprint.transitionType} · {rcp.userModifiedBlueprint.durationSec.toFixed(2)}s
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={busyGenerate}
                          onClick={() => handleAiGenerate(rcp.id)}
                          className="px-1.5 py-0.5 rounded bg-[#231B36] hover:bg-[#322652] text-[#C4B5FD] text-[9.5px] font-medium cursor-pointer"
                        >
                          Adapt
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteRecipe(rcp.id)}
                          className="text-[#787E94] hover:text-[#F87171] cursor-pointer"
                          title="Delete recipe"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Central Effect Registry Inspector */}
      {safeIdx > 0 && (
        <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
          <SectionHeader
            title="Central Effect Registry"
            icon={BookOpen}
            open={openSections.registry}
            onToggleOpen={() => toggleSection('registry')}
            badge={`${TRANSITION_EFFECT_REGISTRY.length} verified`}
          />
          {openSections.registry && (
            <div className="p-2.5 space-y-2 border-t border-[#202030] text-[10px]">
              <div className="space-y-1 max-h-40 overflow-y-auto pr-0.5">
                {TRANSITION_EFFECT_REGISTRY.map((eff) => (
                  <div
                    key={eff.id}
                    className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-[#161622] border border-[#232334]"
                  >
                    <div className="min-w-0">
                      <div className="text-[#E2E8F0] font-medium truncate">{eff.name}</div>
                      <div className="text-[9px] font-mono text-[#7F869D] truncate">{eff.id}</div>
                    </div>
                    <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-[#142524] text-[#6EE7B7] shrink-0">
                      ~{eff.performance.estimatedFrameMs}ms · {eff.exportCompatibility}
                    </span>
                  </div>
                ))}
              </div>
              <div className="pt-1 border-t border-[#222232] space-y-0.5">
                <div className="text-[9.5px] font-semibold text-[#F59E0B]">Explicitly Unsupported (Always Rejected)</div>
                {UNSUPPORTED_CAPABILITIES.map((u) => (
                  <div key={u.id} className="text-[9px] text-[#94A3B8]">
                    • <strong className="text-[#E2E8F0]">{u.id.replace(/_/g, ' ')}</strong>: {u.suggestedAlternative}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Preview Cut & A/B Comparison Strip */}
      {safeIdx > 0 && (
        <div className="grid grid-cols-3 gap-1.5">
          <button
            type="button"
            onClick={() => onPreviewTransitionAt(safeIdx, false)}
            className="py-1.5 px-2 rounded-md bg-[#1B1B27] hover:bg-[#232333] border border-[#2E2E42] text-[#F1F5F9] text-[10.5px] font-medium flex items-center justify-center gap-1 cursor-pointer transition-colors"
            title="Seek 0.55s before this cut and play through the transition"
          >
            <Play className="w-3 h-3 text-[#22D3EE]" />
            <span>Preview Cut</span>
          </button>

          <button
            type="button"
            disabled={!spec}
            onClick={() => {
              if (!incomingClip) return;
              const nextBypass = isComparingOriginal ? null : incomingClip.id;
              onSetBypassTransitionClipId(nextBypass);
              onPreviewTransitionAt(safeIdx, Boolean(nextBypass));
            }}
            className={`py-1.5 px-2 rounded-md border text-[10.5px] font-medium flex items-center justify-center gap-1 cursor-pointer transition-colors disabled:opacity-35 ${
              isComparingOriginal
                ? 'bg-[#2E1F14] border-[#F59E0B]/60 text-[#FDE68A]'
                : 'bg-[#1B1B27] hover:bg-[#232333] border-[#2E2E42] text-[#CBD5E1]'
            }`}
            title="A/B compare the raw original cut vs. the generated AI transition"
          >
            <Eye className="w-3 h-3" />
            <span>{isComparingOriginal ? 'A/B: Raw Cut' : 'A/B Compare'}</span>
          </button>

          <button
            type="button"
            onClick={handleRevertToHardCut}
            className="py-1.5 px-2 rounded-md bg-[#1B1B27] hover:bg-[#2B181C] border border-[#2E2E42] hover:border-[#E53935]/45 text-[#B4B9CC] hover:text-[#FCA5A5] text-[10.5px] font-medium flex items-center justify-center gap-1 cursor-pointer transition-colors"
            title="Remove transition and revert to clean hard cut"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Hard Cut</span>
          </button>
        </div>
      )}

      {/* 6 Adaptive Starting Blueprints */}
      {safeIdx > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-[#888E9F] font-semibold">
            <span>Adaptive Transition Blueprints</span>
            {spec && (
              <span className="text-[#A78BFA] font-mono normal-case">{spec.name}</span>
            )}
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {BLUEPRINT_ORDER.map((bp) => {
              const active = spec?.blueprint === bp;
              return (
                <button
                  key={bp}
                  type="button"
                  onClick={() => applyBlueprintManually(bp)}
                  title={AI_BLUEPRINT_META[bp].description}
                  className={`px-2 py-1.5 rounded-md border text-[10.5px] font-medium text-left transition-all cursor-pointer truncate ${
                    active
                      ? 'bg-[#231B36] border-[#8B5CF6] text-[#EDE9FE] shadow-[0_0_10px_rgba(139,92,246,0.2)]'
                      : 'bg-[#15151E] border-[#252534] text-[#A9AFC2] hover:text-white hover:border-[#3A3A50]'
                  }`}
                >
                  {AI_BLUEPRINT_META[bp].short}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Active Transition Controls */}
      {safeIdx > 0 && spec && (
        <div className="space-y-2">
          {/* 0. Real Preview Verification & Iterative Auto-Correction Report */}
          <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
            <SectionHeader
              title="Execution & Verification Loop"
              icon={ShieldCheck}
              open={openSections.verification}
              onToggleOpen={() => toggleSection('verification')}
              badge={
                spec.executionReport
                  ? `${spec.executionReport.status === 'corrected' ? `Fixed ×${spec.executionReport.attemptsCount}` : spec.executionReport.status} · ${spec.executionReport.finalEvaluation.overallScore}/10`
                  : 'Unverified'
              }
            />
            {openSections.verification && (
              <div className="p-2.5 space-y-2 border-t border-[#202030] text-[10px]">
                <div className="flex items-center justify-between gap-1.5">
                  <div className="text-[#94A3B8] truncate">
                    {spec.blueprintV2 ? (
                      <span className="font-mono text-[#67E8F9]">
                        #{spec.blueprintV2.blueprintHash} · {spec.blueprintV2.totalFrames}f@{spec.blueprintV2.fps}fps
                      </span>
                    ) : (
                      <span>Run low-res render verification</span>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {spec.originalBlueprintV2 &&
                      spec.blueprintV2 &&
                      spec.originalBlueprintV2.blueprintHash !== spec.blueprintV2.blueprintHash && (
                        <button
                          type="button"
                          onClick={handleRevertToOriginalBlueprint}
                          className="px-1.5 py-0.5 rounded bg-[#261E14] border border-[#F59E0B]/40 text-[#FDE68A] hover:bg-[#332719] text-[9.5px] cursor-pointer"
                          title="Revert to original blueprint before auto-corrections or manual tweaks"
                        >
                          Revert Orig
                        </button>
                      )}
                    <button
                      type="button"
                      disabled={busyVerify}
                      onClick={handleReVerifyPreview}
                      className="px-2 py-0.5 rounded bg-[#182734] hover:bg-[#213648] border border-[#22D3EE]/35 text-[#A5F3FC] text-[9.5px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      {busyVerify ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                      <span>Verify Preview</span>
                    </button>
                  </div>
                </div>

                {spec.executionReport && (
                  <>
                    {/* Rendered Filmstrip Thumbnails */}
                    {spec.executionReport.finalEvaluation.frameMetrics.some((m) => m.thumbnailDataUrl) && (
                      <div className="grid grid-cols-5 gap-1">
                        {spec.executionReport.finalEvaluation.frameMetrics
                          .filter((m) => m.thumbnailDataUrl)
                          .slice(0, 5)
                          .map((fm, idx) => (
                            <div
                              key={idx}
                              className="relative rounded overflow-hidden border border-[#26263A] bg-black aspect-video"
                            >
                              <img
                                src={fm.thumbnailDataUrl}
                                alt={`Frame ${Math.round(fm.timeNorm * 100)}%`}
                                className="w-full h-full object-cover"
                              />
                              <span className="absolute bottom-0 right-0 px-1 bg-black/75 text-[8px] font-mono text-[#CBD5E1]">
                                {Math.round(fm.timeNorm * 100)}%
                              </span>
                            </div>
                          ))}
                      </div>
                    )}

                    {/* Objective Technical Checks */}
                    <div className="space-y-1 max-h-40 overflow-y-auto pr-0.5">
                      {spec.executionReport.finalEvaluation.checks.map((ck) => (
                        <div
                          key={ck.id}
                          className="flex items-start justify-between gap-2 px-2 py-1 rounded bg-[#161621]"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1 text-[#E2E8F0] font-medium">
                              {ck.passed ? (
                                <CheckCircle2 className="w-3 h-3 shrink-0 text-[#34D399]" />
                              ) : (
                                <XCircle className="w-3 h-3 shrink-0 text-[#F87171]" />
                              )}
                              <span className="truncate">{ck.label}</span>
                            </div>
                            <div className="text-[9px] text-[#8A90A6] pl-4 font-mono">
                              {ck.measuredValue} (limit: {ck.threshold})
                            </div>
                          </div>
                          <span className="font-mono text-[#A5F3FC] shrink-0">{ck.score.toFixed(1)}</span>
                        </div>
                      ))}
                    </div>

                    {/* Auto-correction attempt log */}
                    {spec.executionReport.attempts.some((a) => a.appliedCorrections.length > 0) && (
                      <div className="p-2 rounded bg-[#151D26] border border-[#22D3EE]/25 space-y-1">
                        <div className="text-[9.5px] font-semibold text-[#67E8F9]">
                          Auto-Corrections Applied ({spec.executionReport.attemptsCount}/{spec.executionReport.maxAttempts} attempts)
                        </div>
                        {spec.executionReport.attempts.flatMap((a) =>
                          a.appliedCorrections.map((c, idx) => (
                            <div key={`${a.attempt}_${idx}`} className="text-[9px] text-[#CBD5E1]">
                              • <strong>{c.field}</strong>: {c.before} → {c.after} ({c.reason})
                            </div>
                          ))
                        )}
                      </div>
                    )}

                    {/* Transparent Failure Reasons */}
                    {spec.executionReport.failureReasons.length > 0 && (
                      <div className="p-2 rounded bg-[#28141A] border border-[#E53935]/40 space-y-1 text-[#FCA5A5]">
                        {spec.executionReport.failureReasons.map((fr, idx) => (
                          <div key={idx} className="text-[9.5px]">
                            • [{fr.code}] {fr.message}
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          {/* 1. AI Visual Analysis Breakdown */}
          {spec.analysis && (
            <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
              <SectionHeader
                title="Visual Intelligence Analysis"
                icon={Sparkles}
                open={openSections.analysis}
                onToggleOpen={() => toggleSection('analysis')}
                badge={`${Math.round(spec.analysis.movementAlignmentScore * 100)}% match`}
              />
              {openSections.analysis && (
                <div className="p-2.5 space-y-2 border-t border-[#202030] text-[10.5px]">
                  <div className="text-[#DDD6FE] bg-[#1B172B] border border-[#7C3AED]/30 rounded px-2 py-1.5 leading-snug">
                    {spec.aiReasoning || spec.analysis.whyThisTransition}
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                    <div className="p-1.5 rounded bg-[#161622] border border-[#242434] space-y-0.5">
                      <div className="text-[#8E95A8] font-semibold">Outgoing Clip</div>
                      <div className="text-[#E2E8F0] truncate">Focus: {spec.analysis.outgoing.mainFocalPoint.label}</div>
                      <div className="text-[#94A3B8] truncate">Cam: {spec.analysis.outgoing.cameraMovement}</div>
                      <div className="text-[#94A3B8] truncate">Motion: {spec.analysis.outgoing.subjectVelocity}</div>
                    </div>
                    <div className="p-1.5 rounded bg-[#161622] border border-[#242434] space-y-0.5">
                      <div className="text-[#8E95A8] font-semibold">Incoming Clip</div>
                      <div className="text-[#E2E8F0] truncate">Focus: {spec.analysis.incoming.mainFocalPoint.label}</div>
                      <div className="text-[#94A3B8] truncate">Cam: {spec.analysis.incoming.cameraMovement}</div>
                      <div className="text-[#94A3B8] truncate">Motion: {spec.analysis.incoming.subjectVelocity}</div>
                    </div>
                  </div>
                  <div className="flex items-center justify-between text-[10px] text-[#94A3B8]">
                    <span>Relation: <strong className="text-[#67E8F9]">{spec.analysis.relationshipType.replace(/_/g, ' ')}</strong></span>
                    {spec.analysis.audioContext && (
                      <span className="font-mono">
                        {spec.analysis.audioContext.bpm} BPM · {spec.analysis.audioContext.eventType.replace(/_/g, ' ')}
                      </span>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 2. 10-Point Transition Quality Control Scorecard */}
          {spec.qc && (
            <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
              <SectionHeader
                title="10-Point Quality Control"
                icon={ShieldCheck}
                open={openSections.qc}
                onToggleOpen={() => toggleSection('qc')}
                badge={`${spec.qc.overallScore.toFixed(1)}/10`}
              />
              {openSections.qc && (
                <div className="p-2.5 space-y-1.5 border-t border-[#202030]">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] text-[#94A3B8]">
                      {spec.qc.autoRefined ? 'Auto-refined for peak smoothness' : 'All criteria verified'}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        commitSpec(spec, true);
                        onNotice('Re-ran 10-point Transition QC & auto-refinement');
                      }}
                      className="text-[10px] px-2 py-0.5 rounded bg-[#1D2837] text-[#67E8F9] hover:bg-[#243448] cursor-pointer"
                    >
                      Re-Refine
                    </button>
                  </div>
                  <div className="space-y-1 max-h-44 overflow-y-auto pr-1">
                    {spec.qc.checks.map((ck) => (
                      <div
                        key={ck.id}
                        className="flex items-start justify-between gap-2 px-2 py-1 rounded bg-[#161621] text-[10px]"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1 text-[#E2E8F0] font-medium">
                            <CheckCircle2
                              className={`w-3 h-3 shrink-0 ${ck.passed ? 'text-[#34D399]' : 'text-[#F59E0B]'}`}
                            />
                            <span className="truncate">{ck.label}</span>
                          </div>
                          <div className="text-[9.5px] text-[#8A90A6] pl-4">{ck.detail}</div>
                        </div>
                        <span className="font-mono text-[#A5F3FC] shrink-0">{ck.score.toFixed(1)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 3. Master Timing, Direction & Interactive 16:9 Focal-Point Pad */}
          <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
            <SectionHeader
              title="Timing, Direction & Focal Points"
              icon={Crosshair}
              open={openSections.timing}
              onToggleOpen={() => toggleSection('timing')}
              badge={`${spec.duration.toFixed(2)}s`}
            />
            {openSections.timing && (
              <div className="p-2.5 space-y-2.5 border-t border-[#202030]">
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Duration</span>
                      <span className="font-mono text-[#E2E8F0]">{spec.duration.toFixed(2)}s</span>
                    </div>
                    <input
                      type="range"
                      min={0.14}
                      max={0.85}
                      step={0.02}
                      value={spec.duration}
                      onChange={(e) => patchSpec((c) => ({ ...c, duration: Number(e.target.value) }))}
                      className="studio-slider-ai w-full"
                    />
                  </label>
                  <label className="space-y-1">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Intensity</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.intensity * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0.15}
                      max={1.0}
                      step={0.02}
                      value={spec.intensity}
                      onChange={(e) => patchSpec((c) => ({ ...c, intensity: Number(e.target.value) }))}
                      className="studio-slider-ai w-full"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Motion Angle</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.directionDeg)}°</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={360}
                      step={5}
                      value={spec.directionDeg}
                      onChange={(e) => patchSpec((c) => ({ ...c, directionDeg: Number(e.target.value) }))}
                      className="studio-slider w-full"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[10px] text-[#9AA0B4] block">Beat Sync Mode</span>
                    <select
                      value={spec.beatSyncMode}
                      onChange={(e) => patchSpec((c) => ({ ...c, beatSyncMode: e.target.value as BeatSyncMode }))}
                      className="w-full px-2 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10.5px] text-[#E2E8F0]"
                    >
                      <option value="pre_beat">Pre-Beat Anticipation</option>
                      <option value="on_beat">On-Beat Impact</option>
                      <option value="through_beat">Through-Beat Flow</option>
                    </select>
                  </label>
                </div>

                {/* Interactive 16:9 Focal Point Pad */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-[#9AA0B4]">Click Frame to Set Pivot</span>
                    <div className="flex gap-1">
                      <button
                        type="button"
                        onClick={() => setFocalTarget('A')}
                        className={`px-1.5 py-0.5 rounded text-[9.5px] font-mono cursor-pointer ${
                          focalTarget === 'A'
                            ? 'bg-[#E53935]/25 border border-[#E53935] text-[#FCA5A5]'
                            : 'bg-[#1A1A26] text-[#8E95A8]'
                        }`}
                      >
                        Out A ({Math.round(spec.focalPointA.x * 100)},{Math.round(spec.focalPointA.y * 100)})
                      </button>
                      <button
                        type="button"
                        onClick={() => setFocalTarget('B')}
                        className={`px-1.5 py-0.5 rounded text-[9.5px] font-mono cursor-pointer ${
                          focalTarget === 'B'
                            ? 'bg-[#22D3EE]/20 border border-[#22D3EE] text-[#A5F3FC]'
                            : 'bg-[#1A1A26] text-[#8E95A8]'
                        }`}
                      >
                        In B ({Math.round(spec.focalPointB.x * 100)},{Math.round(spec.focalPointB.y * 100)})
                      </button>
                    </div>
                  </div>
                  <div
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      const nx = Math.max(0.08, Math.min(0.92, (e.clientX - rect.left) / rect.width));
                      const ny = Math.max(0.08, Math.min(0.92, (e.clientY - rect.top) / rect.height));
                      patchSpec((c) =>
                        focalTarget === 'A'
                          ? {
                              ...c,
                              focalPointA: { ...c.focalPointA, x: Number(nx.toFixed(2)), y: Number(ny.toFixed(2)) },
                              mask: { ...c.mask, x: Number(nx.toFixed(2)), y: Number(ny.toFixed(2)) },
                            }
                          : {
                              ...c,
                              focalPointB: { ...c.focalPointB, x: Number(nx.toFixed(2)), y: Number(ny.toFixed(2)) },
                              mask: { ...c.mask, endX: Number(nx.toFixed(2)), endY: Number(ny.toFixed(2)) },
                            }
                      );
                    }}
                    className="relative w-full aspect-video rounded bg-[#0A0A10] border border-[#28283B] cursor-crosshair overflow-hidden"
                  >
                    {/* Rule of thirds guide */}
                    <div className="absolute inset-0 grid grid-cols-3 grid-rows-3 pointer-events-none opacity-20">
                      <div className="border-r border-b border-[#64748B]" />
                      <div className="border-r border-b border-[#64748B]" />
                      <div className="border-b border-[#64748B]" />
                      <div className="border-r border-b border-[#64748B]" />
                      <div className="border-r border-b border-[#64748B]" />
                      <div className="border-b border-[#64748B]" />
                      <div className="border-r border-[#64748B]" />
                      <div className="border-r border-[#64748B]" />
                      <div />
                    </div>
                    {/* Vector line from A to B */}
                    <svg className="absolute inset-0 w-full h-full pointer-events-none">
                      <line
                        x1={`${spec.focalPointA.x * 100}%`}
                        y1={`${spec.focalPointA.y * 100}%`}
                        x2={`${spec.focalPointB.x * 100}%`}
                        y2={`${spec.focalPointB.y * 100}%`}
                        stroke="#8B5CF6"
                        strokeWidth="1.5"
                        strokeDasharray="3 2"
                      />
                    </svg>
                    <div
                      style={{ left: `${spec.focalPointA.x * 100}%`, top: `${spec.focalPointA.y * 100}%` }}
                      className="absolute -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full bg-[#E53935]/30 border-2 border-[#E53935] flex items-center justify-center text-[8px] font-bold text-white pointer-events-none"
                    >
                      A
                    </div>
                    <div
                      style={{ left: `${spec.focalPointB.x * 100}%`, top: `${spec.focalPointB.y * 100}%` }}
                      className="absolute -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full bg-[#22D3EE]/30 border-2 border-[#22D3EE] flex items-center justify-center text-[8px] font-bold text-white pointer-events-none"
                    >
                      B
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* 4. Family A — Directional & Focal Zoom */}
          <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
            <SectionHeader
              title="A. Directional Zoom"
              icon={Film}
              enabled={spec.zoom.enabled}
              onToggleEnabled={(v) => patchSpec((c) => ({ ...c, zoom: { ...c.zoom, enabled: v } }))}
              open={openSections.zoom}
              onToggleOpen={() => toggleSection('zoom')}
              badge={spec.zoom.enabled ? `${Math.round(spec.zoom.amount * 100)}%` : 'Off'}
            />
            {openSections.zoom && (
              <div className="p-2.5 space-y-2 border-t border-[#202030]">
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={spec.zoom.variant}
                    onChange={(e) =>
                      patchSpec((c) => ({
                        ...c,
                        zoom: { ...c.zoom, variant: e.target.value as ZoomTransitionVariant },
                      }))
                    }
                    className="px-2 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10.5px] text-[#E2E8F0]"
                  >
                    <option value="zoom_through">Zoom-Through (Continuous)</option>
                    <option value="zoom_in">Zoom In</option>
                    <option value="zoom_out">Zoom Out</option>
                    <option value="directional_zoom">Directional Zoom</option>
                    <option value="focal_zoom">Focal-Point Zoom</option>
                    <option value="accelerated_zoom">Accelerated Zoom</option>
                    <option value="smooth_zoom">Smooth Zoom</option>
                    <option value="rotational_zoom">Rotational Zoom</option>
                  </select>
                  <label className="flex items-center gap-1.5 text-[10.5px] text-[#CBD5E1] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={spec.zoom.continuousAcrossCut}
                      onChange={(e) =>
                        patchSpec((c) => ({
                          ...c,
                          zoom: { ...c.zoom, continuousAcrossCut: e.target.checked },
                        }))
                      }
                      className="accent-[#8B5CF6]"
                    />
                    <span>Continuous Flow</span>
                  </label>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Zoom Depth</span>
                      <span className="font-mono text-[#E2E8F0]">{spec.zoom.amount.toFixed(2)}×</span>
                    </div>
                    <input
                      type="range"
                      min={0.08}
                      max={1.8}
                      step={0.04}
                      value={spec.zoom.amount}
                      onChange={(e) => patchSpec((c) => ({ ...c, zoom: { ...c.zoom, amount: Number(e.target.value) } }))}
                      className="studio-slider-ai w-full"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Motion Blur</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.zoom.motionBlur * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={0.85}
                      step={0.03}
                      value={spec.zoom.motionBlur}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, zoom: { ...c.zoom, motionBlur: Number(e.target.value) } }))
                      }
                      className="studio-slider-ai w-full"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Scale X Ratio</span>
                      <span className="font-mono text-[#E2E8F0]">{spec.zoom.scaleXRatio.toFixed(2)}</span>
                    </div>
                    <input
                      type="range"
                      min={0.75}
                      max={1.35}
                      step={0.02}
                      value={spec.zoom.scaleXRatio}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, zoom: { ...c.zoom, scaleXRatio: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Scale Y Ratio</span>
                      <span className="font-mono text-[#E2E8F0]">{spec.zoom.scaleYRatio.toFixed(2)}</span>
                    </div>
                    <input
                      type="range"
                      min={0.75}
                      max={1.35}
                      step={0.02}
                      value={spec.zoom.scaleYRatio}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, zoom: { ...c.zoom, scaleYRatio: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-0.5">
                    <span className="text-[9.5px] text-[#8E95A8]">Outgoing Curve</span>
                    <select
                      value={spec.zoom.outgoingCurve}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, zoom: { ...c.zoom, outgoingCurve: e.target.value as EasingType } }))
                      }
                      className="w-full px-1.5 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10px] text-[#D8DCE8]"
                    >
                      {EASING_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="space-y-0.5">
                    <span className="text-[9.5px] text-[#8E95A8]">Incoming Curve</span>
                    <select
                      value={spec.zoom.incomingCurve}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, zoom: { ...c.zoom, incomingCurve: e.target.value as EasingType } }))
                      }
                      className="w-full px-1.5 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10px] text-[#D8DCE8]"
                    >
                      {EASING_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>
            )}
          </div>

          {/* 5. Family B — Rotational Transitions */}
          <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
            <SectionHeader
              title="B. Rotational Motion"
              icon={RotateCcw}
              enabled={spec.rotation.enabled}
              onToggleEnabled={(v) => patchSpec((c) => ({ ...c, rotation: { ...c.rotation, enabled: v } }))}
              open={openSections.rotation}
              onToggleOpen={() => toggleSection('rotation')}
              badge={spec.rotation.enabled ? `${Math.round(spec.rotation.angleDeg)}°` : 'Off'}
            />
            {openSections.rotation && (
              <div className="p-2.5 space-y-2 border-t border-[#202030]">
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={spec.rotation.variant}
                    onChange={(e) =>
                      patchSpec((c) => ({
                        ...c,
                        rotation: { ...c.rotation, variant: e.target.value as RotationTransitionVariant },
                      }))
                    }
                    className="px-2 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10.5px] text-[#E2E8F0]"
                  >
                    <option value="clockwise">Clockwise</option>
                    <option value="counterclockwise">Counterclockwise</option>
                    <option value="rotational_zoom">Rotational Zoom</option>
                    <option value="opposing">Opposing Rotation</option>
                    <option value="short_impact">Short Impact Tilt</option>
                    <option value="directional_swing">Rotation + Drift</option>
                  </select>
                  <label className="flex items-center gap-1.5 text-[10.5px] text-[#CBD5E1] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={spec.rotation.opposingIncoming}
                      onChange={(e) =>
                        patchSpec((c) => ({
                          ...c,
                          rotation: { ...c.rotation, opposingIncoming: e.target.checked },
                        }))
                      }
                      className="accent-[#8B5CF6]"
                    />
                    <span>Opposing Incoming</span>
                  </label>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Angle</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.rotation.angleDeg)}°</span>
                    </div>
                    <input
                      type="range"
                      min={-70}
                      max={70}
                      step={2}
                      value={spec.rotation.angleDeg}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, rotation: { ...c.rotation, angleDeg: Number(e.target.value) } }))
                      }
                      className="studio-slider-ai w-full"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Dir Drift</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.rotation.directionalDrift * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={spec.rotation.directionalDrift}
                      onChange={(e) =>
                        patchSpec((c) => ({
                          ...c,
                          rotation: { ...c.rotation, directionalDrift: Number(e.target.value) },
                        }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                </div>
              </div>
            )}
          </div>

          {/* 6. Family C — Double Overlay & Opacity */}
          <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
            <SectionHeader
              title="C. Double Overlay & Opacity"
              icon={Layers}
              enabled={spec.overlay.enabled}
              onToggleEnabled={(v) => patchSpec((c) => ({ ...c, overlay: { ...c.overlay, enabled: v } }))}
              open={openSections.overlay}
              onToggleOpen={() => toggleSection('overlay')}
              badge={spec.overlay.enabled ? spec.overlay.blendMode : 'Off'}
            />
            {openSections.overlay && (
              <div className="p-2.5 space-y-2 border-t border-[#202030]">
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={spec.overlay.variant}
                    onChange={(e) =>
                      patchSpec((c) => ({
                        ...c,
                        overlay: { ...c.overlay, variant: e.target.value as OverlayTransitionVariant },
                      }))
                    }
                    className="px-2 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10.5px] text-[#E2E8F0]"
                  >
                    <option value="double_exposure">Double Exposure</option>
                    <option value="cross_opacity">Cross Opacity Blend</option>
                    <option value="offset_double">Offset Double Overlay</option>
                    <option value="ghost_character">Ghosted Character</option>
                    <option value="delayed_reveal">Delayed Reveal</option>
                    <option value="layered_blend">Layered Scene Blend</option>
                    <option value="directional_overlay">Directional Overlay</option>
                  </select>
                  <select
                    value={spec.overlay.blendMode}
                    onChange={(e) =>
                      patchSpec((c) => ({
                        ...c,
                        overlay: { ...c.overlay, blendMode: e.target.value as OverlayBlendMode },
                      }))
                    }
                    className="px-2 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10.5px] text-[#E2E8F0]"
                  >
                    <option value="screen">Blend: Screen</option>
                    <option value="overlay">Blend: Overlay</option>
                    <option value="lighten">Blend: Lighten</option>
                    <option value="soft-light">Blend: Soft Light</option>
                    <option value="source-over">Blend: Normal</option>
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Peak Opacity</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.overlay.peakOpacity * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0.1}
                      max={0.9}
                      step={0.03}
                      value={spec.overlay.peakOpacity}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, overlay: { ...c.overlay, peakOpacity: Number(e.target.value) } }))
                      }
                      className="studio-slider-ai w-full"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Ghost Decay</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.overlay.ghostDecay * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0.5}
                      max={1}
                      step={0.02}
                      value={spec.overlay.ghostDecay}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, overlay: { ...c.overlay, ghostDecay: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Offset X</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.overlay.offsetX * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={-0.18}
                      max={0.18}
                      step={0.01}
                      value={spec.overlay.offsetX}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, overlay: { ...c.overlay, offsetX: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Scale Delta</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.overlay.scaleDelta * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={-0.25}
                      max={0.45}
                      step={0.02}
                      value={spec.overlay.scaleDelta}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, overlay: { ...c.overlay, scaleDelta: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                </div>
              </div>
            )}
          </div>

          {/* 7. Family D — Mask Transitions */}
          <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
            <SectionHeader
              title="D. Mask Transitions"
              icon={Eye}
              enabled={spec.mask.enabled}
              onToggleEnabled={(v) =>
                patchSpec((c) => ({
                  ...c,
                  mask: { ...c.mask, enabled: v, kind: v && c.mask.kind === 'none' ? 'eye' : c.mask.kind },
                }))
              }
              open={openSections.mask}
              onToggleOpen={() => toggleSection('mask')}
              badge={spec.mask.enabled ? spec.mask.kind : 'Off'}
            />
            {openSections.mask && (
              <div className="p-2.5 space-y-2 border-t border-[#202030]">
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={spec.mask.kind}
                    onChange={(e) =>
                      patchSpec((c) => ({
                        ...c,
                        mask: { ...c.mask, kind: e.target.value as TransitionMaskKind, enabled: e.target.value !== 'none' },
                      }))
                    }
                    className="px-2 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10.5px] text-[#E2E8F0]"
                  >
                    <option value="eye">Eye-Shaped Mask</option>
                    <option value="silhouette">Character Silhouette</option>
                    <option value="circular">Circular Mask</option>
                    <option value="radial">Radial Soft Mask</option>
                    <option value="linear">Linear Wipe Mask</option>
                    <option value="object_follow">Object-Following</option>
                    <option value="geometric">Geometric Polygon</option>
                  </select>
                  <label className="flex items-center gap-1.5 text-[10.5px] text-[#CBD5E1] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={spec.mask.invert}
                      onChange={(e) => patchSpec((c) => ({ ...c, mask: { ...c.mask, invert: e.target.checked } }))}
                      className="accent-[#8B5CF6]"
                    />
                    <span>Invert Mask</span>
                  </label>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Feather</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.mask.feather * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={0.9}
                      step={0.03}
                      value={spec.mask.feather}
                      onChange={(e) => patchSpec((c) => ({ ...c, mask: { ...c.mask, feather: Number(e.target.value) } }))}
                      className="studio-slider-ai w-full"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Expansion</span>
                      <span className="font-mono text-[#E2E8F0]">{spec.mask.expansion.toFixed(2)}</span>
                    </div>
                    <input
                      type="range"
                      min={-0.3}
                      max={0.8}
                      step={0.04}
                      value={spec.mask.expansion}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, mask: { ...c.mask, expansion: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                </div>
              </div>
            )}
          </div>

          {/* 8. Family E — Edge Detection & Luminous Outline */}
          <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
            <SectionHeader
              title="E. Edge Detection & Outline"
              icon={Sparkles}
              enabled={spec.edge.enabled}
              onToggleEnabled={(v) => patchSpec((c) => ({ ...c, edge: { ...c.edge, enabled: v } }))}
              open={openSections.edge}
              onToggleOpen={() => toggleSection('edge')}
              badge={spec.edge.enabled ? `${Math.round(spec.edge.intensity * 100)}%` : 'Off'}
            />
            {openSections.edge && (
              <div className="p-2.5 space-y-2 border-t border-[#202030]">
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Threshold</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.edge.threshold * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0.12}
                      max={0.85}
                      step={0.03}
                      value={spec.edge.threshold}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, edge: { ...c.edge, threshold: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Glow Radius</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.edge.glowRadius * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.04}
                      value={spec.edge.glowRadius}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, edge: { ...c.edge, glowRadius: Number(e.target.value) } }))
                      }
                      className="studio-slider-ai w-full"
                    />
                  </label>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    {SWATCHES.map((col) => (
                      <button
                        key={col}
                        type="button"
                        onClick={() => patchSpec((c) => ({ ...c, edge: { ...c.edge, color: col } }))}
                        style={{ backgroundColor: col }}
                        className={`w-4 h-4 rounded-full cursor-pointer border ${
                          spec.edge.color.toUpperCase() === col ? 'border-white scale-110' : 'border-black/40'
                        }`}
                      />
                    ))}
                  </div>
                  <label className="flex items-center gap-1.5 text-[10px] text-[#CBD5E1] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={spec.edge.persistAcrossCut}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, edge: { ...c.edge, persistAcrossCut: e.target.checked } }))
                      }
                      className="accent-[#22D3EE]"
                    />
                    <span>Persist Across Cut</span>
                  </label>
                </div>
              </div>
            )}
          </div>

          {/* 9. Family F — Warp, Displacement & RGB Split */}
          <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
            <SectionHeader
              title="F. Warp & RGB Displacement"
              icon={Waves}
              enabled={spec.warp.enabled}
              onToggleEnabled={(v) => patchSpec((c) => ({ ...c, warp: { ...c.warp, enabled: v } }))}
              open={openSections.warp}
              onToggleOpen={() => toggleSection('warp')}
              badge={spec.warp.enabled ? spec.warp.variant : 'Off'}
            />
            {openSections.warp && (
              <div className="p-2.5 space-y-2 border-t border-[#202030]">
                <select
                  value={spec.warp.variant}
                  onChange={(e) =>
                    patchSpec((c) => ({ ...c, warp: { ...c.warp, variant: e.target.value as WarpTransitionVariant } }))
                  }
                  className="w-full px-2 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10.5px] text-[#E2E8F0]"
                >
                  <option value="turbulent">Turbulent Displacement</option>
                  <option value="directional">Directional Warp</option>
                  <option value="horizontal">Horizontal Distortion</option>
                  <option value="vertical">Vertical Distortion</option>
                  <option value="rgb_split">RGB Chromatic Separation</option>
                  <option value="wave">Wave Distortion</option>
                  <option value="ripple">Radial Ripple</option>
                  <option value="impact">Impact Shockwave</option>
                  <option value="liquid">Liquid Scene Warp</option>
                </select>
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Warp Strength</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.warp.strength * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={0.9}
                      step={0.03}
                      value={spec.warp.strength}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, warp: { ...c.warp, strength: Number(e.target.value) } }))
                      }
                      className="studio-slider-ai w-full"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>RGB Split</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.warp.rgbSplit * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={0.9}
                      step={0.03}
                      value={spec.warp.rgbSplit}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, warp: { ...c.warp, rgbSplit: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                </div>
              </div>
            )}
          </div>

          {/* 10. Family G — Flash & Impact */}
          <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
            <SectionHeader
              title="G. Flash & Impact"
              icon={Zap}
              enabled={spec.flash.enabled}
              onToggleEnabled={(v) => patchSpec((c) => ({ ...c, flash: { ...c.flash, enabled: v } }))}
              open={openSections.flash}
              onToggleOpen={() => toggleSection('flash')}
              badge={spec.flash.enabled ? spec.flash.variant.replace('_', ' ') : 'Off'}
            />
            {openSections.flash && (
              <div className="p-2.5 space-y-2 border-t border-[#202030]">
                <select
                  value={spec.flash.variant}
                  onChange={(e) =>
                    patchSpec((c) => ({ ...c, flash: { ...c.flash, variant: e.target.value as FlashTransitionVariant } }))
                  }
                  className="w-full px-2 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10.5px] text-[#E2E8F0]"
                >
                  <option value="exposure_flash">Exposure Flash</option>
                  <option value="white_flash">White Flash</option>
                  <option value="black_flash">Black Dip Flash</option>
                  <option value="radial_flash">Radial Focal Flash</option>
                  <option value="light_leak">Cinematic Light Leak</option>
                  <option value="glow_burst">Glow Burst</option>
                  <option value="impact_frame">Anime Impact Frame</option>
                </select>
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Intensity</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.flash.intensity * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0.1}
                      max={0.78}
                      step={0.03}
                      value={spec.flash.intensity}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, flash: { ...c.flash, intensity: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Window</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.flash.durationRatio * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0.1}
                      max={0.38}
                      step={0.02}
                      value={spec.flash.durationRatio}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, flash: { ...c.flash, durationRatio: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                </div>
              </div>
            )}
          </div>

          {/* 11. Dedicated Camera Shake Engine (All 7 Modes + 7 Parameters) */}
          <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
            <SectionHeader
              title="Camera Shake Engine"
              icon={Activity}
              enabled={spec.shake.enabled}
              onToggleEnabled={(v) => patchSpec((c) => ({ ...c, shake: { ...c.shake, enabled: v } }))}
              open={openSections.shake}
              onToggleOpen={() => toggleSection('shake')}
              badge={spec.shake.enabled ? spec.shake.mode : 'Off'}
            />
            {openSections.shake && (
              <div className="p-2.5 space-y-2 border-t border-[#202030]">
                <select
                  value={spec.shake.mode}
                  onChange={(e) =>
                    patchSpec((c) => ({ ...c, shake: { ...c.shake, mode: e.target.value as CameraShakeMode } }))
                  }
                  className="w-full px-2 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10.5px] text-[#E2E8F0]"
                >
                  <option value="impact">Impact Shake</option>
                  <option value="position">Position XY Shake</option>
                  <option value="rotational">Rotational Shake</option>
                  <option value="zoom">Zoom Pulse Shake</option>
                  <option value="directional">Directional Shake</option>
                  <option value="handheld">Subtle Handheld Motion</option>
                  <option value="distortion">Distortion Shake</option>
                </select>
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Intensity</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.shake.intensity * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0.05}
                      max={1}
                      step={0.03}
                      value={spec.shake.intensity}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, shake: { ...c.shake, intensity: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Frequency</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.shake.frequency)}Hz</span>
                    </div>
                    <input
                      type="range"
                      min={6}
                      max={50}
                      step={1}
                      value={spec.shake.frequency}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, shake: { ...c.shake, frequency: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Duration</span>
                      <span className="font-mono text-[#E2E8F0]">{spec.shake.duration.toFixed(2)}s</span>
                    </div>
                    <input
                      type="range"
                      min={0.1}
                      max={0.55}
                      step={0.02}
                      value={spec.shake.duration}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, shake: { ...c.shake, duration: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Decay</span>
                      <span className="font-mono text-[#E2E8F0]">{spec.shake.decay.toFixed(0)}</span>
                    </div>
                    <input
                      type="range"
                      min={3}
                      max={20}
                      step={1}
                      value={spec.shake.decay}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, shake: { ...c.shake, decay: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Randomness</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.shake.randomness * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={spec.shake.randomness}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, shake: { ...c.shake, randomness: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Smoothness</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.shake.smoothness * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={spec.shake.smoothness}
                      onChange={(e) =>
                        patchSpec((c) => ({ ...c, shake: { ...c.shake, smoothness: Number(e.target.value) } }))
                      }
                      className="studio-slider w-full"
                    />
                  </label>
                </div>
              </div>
            )}
          </div>

          {/* 12. Transition SFX Synchronization */}
          <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
            <SectionHeader
              title="Transition SFX Layer"
              icon={Volume2}
              open={openSections.sfx}
              onToggleOpen={() => toggleSection('sfx')}
              badge={spec.sfx.kind === 'none' ? 'Off' : spec.sfx.kind}
            />
            {openSections.sfx && (
              <div className="p-2.5 space-y-2 border-t border-[#202030]">
                <div className="flex items-center gap-1.5">
                  <select
                    value={spec.sfx.kind}
                    onChange={(e) =>
                      patchSpec((c) => ({ ...c, sfx: { ...c.sfx, kind: e.target.value as TransitionSfxKind } }))
                    }
                    className="flex-1 px-2 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10.5px] text-[#E2E8F0]"
                  >
                    <option value="none">No SFX (Music Only)</option>
                    <option value="whoosh">Whoosh Sweep</option>
                    <option value="swish">Fast Swish</option>
                    <option value="impact">Impact Hit</option>
                    <option value="bass_hit">Sub Bass Drop</option>
                    <option value="riser">Tension Riser</option>
                    <option value="glitch">Digital Glitch Burst</option>
                  </select>
                  <button
                    type="button"
                    disabled={spec.sfx.kind === 'none'}
                    onClick={() => playTransitionSfx(spec.sfx, false)}
                    className="px-2 py-1 rounded bg-[#1E2538] hover:bg-[#27314A] text-[#A5F3FC] text-[10px] font-medium cursor-pointer disabled:opacity-35"
                  >
                    Audition
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>SFX Volume</span>
                      <span className="font-mono text-[#E2E8F0]">{Math.round(spec.sfx.volume * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.04}
                      value={spec.sfx.volume}
                      onChange={(e) => patchSpec((c) => ({ ...c, sfx: { ...c.sfx, volume: Number(e.target.value) } }))}
                      className="studio-slider-ai w-full"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <div className="flex justify-between text-[10px] text-[#9AA0B4]">
                      <span>Pitch</span>
                      <span className="font-mono text-[#E2E8F0]">{spec.sfx.pitch.toFixed(2)}×</span>
                    </div>
                    <input
                      type="range"
                      min={0.65}
                      max={1.5}
                      step={0.05}
                      value={spec.sfx.pitch}
                      onChange={(e) => patchSpec((c) => ({ ...c, sfx: { ...c.sfx, pitch: Number(e.target.value) } }))}
                      className="studio-slider w-full"
                    />
                  </label>
                </div>
              </div>
            )}
          </div>

          {/* 13. Keyframe & Easing Curve Graph Editor */}
          <div className="rounded-lg border border-[#26263A] overflow-hidden bg-[#111119]">
            <SectionHeader
              title="Keyframes & Easing Graph"
              icon={Sliders}
              open={openSections.keyframes}
              onToggleOpen={() => toggleSection('keyframes')}
              badge={`${spec.keyframes.length} KFs`}
            />
            {openSections.keyframes && (
              <div className="p-2.5 space-y-2.5 border-t border-[#202030]">
                <div className="space-y-1.5">
                  <select
                    value={spec.easing}
                    onChange={(e) => patchSpec((c) => ({ ...c, easing: e.target.value as EasingType }))}
                    className="w-full px-2 py-1 rounded bg-[#0C0C12] border border-[#262638] text-[10.5px] text-[#E2E8F0]"
                  >
                    {EASING_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>

                  {/* Live Easing Curve SVG Visualizer */}
                  <div className="rounded bg-[#0A0A10] border border-[#232334] p-1">
                    <svg viewBox="0 0 220 62" className="w-full h-14">
                      <line x1="6" y1="56" x2="214" y2="56" stroke="#252538" strokeWidth="1" />
                      <line x1="6" y1="10" x2="214" y2="10" stroke="#252538" strokeWidth="1" strokeDasharray="2 2" />
                      <line x1="110" y1="6" x2="110" y2="58" stroke="#2E2E44" strokeWidth="1" strokeDasharray="2 2" />
                      <path d={curveSvgPath} fill="none" stroke="#8B5CF6" strokeWidth="2.2" strokeLinecap="round" />
                      {spec.keyframes.map((kf) => (
                        <circle
                          key={kf.id}
                          cx={6 + kf.time * 208}
                          cy={56 - evaluateEasing(kf.time, spec.easing, spec.bezier) * 46}
                          r="3.2"
                          fill="#22D3EE"
                          stroke="#0A0A10"
                          strokeWidth="1"
                        />
                      ))}
                    </svg>
                  </div>

                  {spec.easing === 'cubic_bezier' && (
                    <div className="grid grid-cols-2 gap-1.5 text-[9.5px]">
                      {(['p1x', 'p1y', 'p2x', 'p2y'] as const).map((k) => {
                        const val = spec.bezier?.[k] ?? (k.includes('1') ? 0.25 : 0.75);
                        return (
                          <label key={k} className="space-y-0.5">
                            <div className="flex justify-between text-[#8E95A8]">
                              <span>{k.toUpperCase()}</span>
                              <span className="font-mono text-[#CBD5E1]">{val.toFixed(2)}</span>
                            </div>
                            <input
                              type="range"
                              min={k.endsWith('x') ? 0.05 : -0.4}
                              max={k.endsWith('x') ? 0.95 : 1.4}
                              step={0.05}
                              value={val}
                              onChange={(e) =>
                                patchSpec((c) => ({
                                  ...c,
                                  bezier: {
                                    p1x: c.bezier?.p1x ?? 0.25,
                                    p1y: c.bezier?.p1y ?? 0.9,
                                    p2x: c.bezier?.p2x ?? 0.35,
                                    p2y: c.bezier?.p2y ?? 1.0,
                                    [k]: Number(e.target.value),
                                  },
                                }))
                              }
                              className="studio-slider-ai w-full"
                            />
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Editable Keyframe List */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-semibold text-[#9AA0B4]">Animated Keyframes</span>
                    <button
                      type="button"
                      onClick={() => {
                        const newKf: TransitionKeyframe = {
                          id: `kf_${Date.now().toString(36)}`,
                          time: 0.5,
                          easing: spec.easing,
                          scaleX: 1.35,
                          scaleY: 1.35,
                          rotation: 0,
                          opacity: 0.5,
                          blur: 0.35,
                        };
                        patchSpec((c) => ({
                          ...c,
                          keyframes: [...c.keyframes, newKf].sort((a, b) => a.time - b.time),
                        }));
                      }}
                      className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#1E1E2E] hover:bg-[#2A2A40] text-[#C4B5FD] text-[10px] cursor-pointer"
                    >
                      <Plus className="w-3 h-3" /> Add KF
                    </button>
                  </div>

                  <div className="space-y-1.5 max-h-48 overflow-y-auto pr-0.5">
                    {spec.keyframes.map((kf, idx) => (
                      <div
                        key={kf.id}
                        className="p-1.5 rounded bg-[#161622] border border-[#252536] space-y-1.5 text-[10px]"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-mono text-[#67E8F9] font-semibold">
                            KF #{idx + 1} @ {Math.round(kf.time * 100)}%
                          </span>
                          {spec.keyframes.length > 2 && (
                            <button
                              type="button"
                              onClick={() =>
                                patchSpec((c) => ({
                                  ...c,
                                  keyframes: c.keyframes.filter((k) => k.id !== kf.id),
                                }))
                              }
                              className="text-[#787E94] hover:text-[#F87171] cursor-pointer"
                              title="Delete keyframe"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                        <div className="grid grid-cols-3 gap-1.5">
                          <label className="space-y-0.5">
                            <span className="text-[9px] text-[#8E95A8]">Time %</span>
                            <input
                              type="number"
                              min={0}
                              max={100}
                              value={Math.round(kf.time * 100)}
                              onChange={(e) => {
                                const tVal = Math.max(0, Math.min(1, Number(e.target.value) / 100));
                                patchSpec((c) => ({
                                  ...c,
                                  keyframes: c.keyframes
                                    .map((k) => (k.id === kf.id ? { ...k, time: tVal } : k))
                                    .sort((a, b) => a.time - b.time),
                                }));
                              }}
                              className="w-full px-1.5 py-0.5 rounded bg-[#0C0C12] border border-[#262638] text-[10px] font-mono text-[#E2E8F0]"
                            />
                          </label>
                          <label className="space-y-0.5">
                            <span className="text-[9px] text-[#8E95A8]">Scale</span>
                            <input
                              type="number"
                              min={0.6}
                              max={2.4}
                              step={0.05}
                              value={Number((kf.scaleX ?? 1).toFixed(2))}
                              onChange={(e) => {
                                const sv = Math.max(0.6, Math.min(2.4, Number(e.target.value) || 1));
                                patchSpec((c) => ({
                                  ...c,
                                  keyframes: c.keyframes.map((k) =>
                                    k.id === kf.id ? { ...k, scaleX: sv, scaleY: sv } : k
                                  ),
                                }));
                              }}
                              className="w-full px-1.5 py-0.5 rounded bg-[#0C0C12] border border-[#262638] text-[10px] font-mono text-[#E2E8F0]"
                            />
                          </label>
                          <label className="space-y-0.5">
                            <span className="text-[9px] text-[#8E95A8]">Rot °</span>
                            <input
                              type="number"
                              min={-70}
                              max={70}
                              step={2}
                              value={Math.round(kf.rotation ?? 0)}
                              onChange={(e) => {
                                const rv = Math.max(-70, Math.min(70, Number(e.target.value) || 0));
                                patchSpec((c) => ({
                                  ...c,
                                  keyframes: c.keyframes.map((k) => (k.id === kf.id ? { ...k, rotation: rv } : k)),
                                }));
                              }}
                              className="w-full px-1.5 py-0.5 rounded bg-[#0C0C12] border border-[#262638] text-[10px] font-mono text-[#E2E8F0]"
                            />
                          </label>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
