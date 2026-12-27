import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Edit3,
  Loader2,
  Plus,
  SlidersHorizontal,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  Upload,
  Wand2,
  Wrench,
  X,
} from 'lucide-react';
import {
  PRINCIPLE_CATEGORY_LABELS,
  type ClipItem,
  type ColorGrade,
  type CritiqueReport,
  type EditingKnowledgeBase,
  type EditingPrinciple,
  type FeedbackRating,
  type FeedbackScope,
  type MediaAsset,
  type PrincipleCategory,
  type ProjectData,
  type TimelineRefinementPatch,
} from '../types';
import { isReferenceAssetName } from '../data/defaultProject';

type BrainSubTab = 'direct' | 'study' | 'knowledge' | 'critique';

const SCOPE_LABELS: Record<FeedbackScope, string> = {
  overall: 'Overall Edit',
  pacing: 'Pacing & Rhythm',
  transition: 'Transition',
  cut_in: 'Cut-In / Impact',
  color: 'Color Grade',
  typography: 'Typography',
  sound: 'Sound / Music',
  sequence: 'Shot Sequence',
};

interface AIBrainPanelProps {
  project: ProjectData;
  media: MediaAsset[];
  selectedClipIdx: number;
  selectedVideoIds: string[];
  onToggleVideoId: (id: string) => void;
  customLyrics: string;
  onApplyDirectedProject: (next: ProjectData) => void;
  onApplyRefinedTimeline: (clips: ClipItem[], grade: ColorGrade, appliedCount: number) => void;
  onMediaUploaded: (asset: MediaAsset) => void;
  onNotify: (msg: string) => void;
  externalKnowledgeVersion?: number;
}

export function AIBrainPanel({
  project,
  media,
  selectedClipIdx,
  selectedVideoIds,
  onToggleVideoId,
  customLyrics,
  onApplyDirectedProject,
  onApplyRefinedTimeline,
  onMediaUploaded,
  onNotify,
  externalKnowledgeVersion = 0,
}: AIBrainPanelProps) {
  const [subTab, setSubTab] = useState<BrainSubTab>('direct');
  const [kb, setKb] = useState<EditingKnowledgeBase | null>(null);
  const [loadingKb, setLoadingKb] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Study state
  const [studyMediaId, setStudyMediaId] = useState<string>('');
  const [studyNotes, setStudyNotes] = useState('');
  const [isStudying, setIsStudying] = useState(false);
  const [isUploadingRef, setIsUploadingRef] = useState(false);
  const [lastStudyStats, setLastStudyStats] = useState<{
    name: string;
    addedCount: number;
    reinforcedCount: number;
  } | null>(null);
  const refUploadInputRef = useRef<HTMLInputElement | null>(null);

  // Direct state
  const [creativeBrief, setCreativeBrief] = useState(
    project.theme || 'Build tension slowly with deliberate framing, hit the drop with sharp eye cut-ins and kinetic motion-matched transitions, and close on an emotional payoff.'
  );
  const [targetDuration, setTargetDuration] = useState(project.desiredLength || 26);
  const [autoSelfCritique, setAutoSelfCritique] = useState(true);
  const [isDirecting, setIsDirecting] = useState(false);
  const [advancedDirectOpen, setAdvancedDirectOpen] = useState(false);
  const [appliedPrinciplesOpen, setAppliedPrinciplesOpen] = useState(true);

  // Knowledge editing state
  const [categoryFilter, setCategoryFilter] = useState<PrincipleCategory | 'all'>('all');
  const [editingPrincipleId, setEditingPrincipleId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<Partial<EditingPrinciple>>({});
  const [addingRule, setAddingRule] = useState(false);
  const [newRule, setNewRule] = useState<{
    category: PrincipleCategory;
    title: string;
    principle: string;
    whyItWorks: string;
    whenToUse: string;
    whenToAvoid: string;
  }>({
    category: 'pacing',
    title: '',
    principle: '',
    whyItWorks: '',
    whenToUse: '',
    whenToAvoid: '',
  });
  const [editingManifesto, setEditingManifesto] = useState(false);
  const [manifestoDraft, setManifestoDraft] = useState('');

  // Critique & Feedback state
  const [isCritiquing, setIsCritiquing] = useState(false);
  const [pendingCritique, setPendingCritique] = useState<CritiqueReport | null>(null);
  const [fbRating, setFbRating] = useState<FeedbackRating>('approve');
  const [fbScope, setFbScope] = useState<FeedbackScope>('overall');
  const [fbSummary, setFbSummary] = useState('');
  const [fbLesson, setFbLesson] = useState('');
  const [fbAttachClip, setFbAttachClip] = useState(false);
  const [isSavingFb, setIsSavingFb] = useState(false);

  const studyCandidates = useMemo(() => {
    const list = media.filter((m) => m.type === 'video' || m.type === 'image');
    return [...list].sort((a, b) => {
      const aRef = isReferenceAssetName(a.name) || a.type === 'image' ? 0 : 1;
      const bRef = isReferenceAssetName(b.name) || b.type === 'image' ? 0 : 1;
      return aRef - bRef;
    });
  }, [media]);

  const footageVideos = useMemo(
    () => media.filter((m) => m.type === 'video' && !isReferenceAssetName(m.name)),
    [media]
  );

  useEffect(() => {
    if (!studyMediaId && studyCandidates.length > 0) {
      setStudyMediaId(studyCandidates[0].id);
    }
  }, [studyCandidates, studyMediaId]);

  const fetchKb = async () => {
    try {
      const res = await fetch('/api/brain/knowledge');
      const data = await res.json();
      if (res.ok && data.kb) {
        setKb(data.kb as EditingKnowledgeBase);
        if (data.kb.lastCritique) setPendingCritique(data.kb.lastCritique);
      }
    } catch {
      // ignore initial load error
    } finally {
      setLoadingKb(false);
    }
  };

  useEffect(() => {
    fetchKb();
  }, [externalKnowledgeVersion]);

  const handleUploadReference = async (file: File) => {
    setIsUploadingRef(true);
    setErrorMsg(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch('/api/upload', { method: 'POST', body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      const asset = data.media as MediaAsset;
      onMediaUploaded(asset);
      setStudyMediaId(asset.id);
      onNotify(`Uploaded reference "${asset.displayName}" — ready to study`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Reference upload failed');
    } finally {
      setIsUploadingRef(false);
    }
  };

  const handleStudyReference = async () => {
    if (!studyMediaId) {
      setErrorMsg('Select or upload a reference video or screenshot first.');
      return;
    }
    setIsStudying(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/brain/study', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mediaId: studyMediaId, userNotes: studyNotes }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Reference study failed');
      setKb(data.kb as EditingKnowledgeBase);
      setLastStudyStats({
        name: data.reference?.name || 'Reference',
        addedCount: data.addedCount || 0,
        reinforcedCount: data.reinforcedCount || 0,
      });
      setStudyNotes('');
      onNotify(
        `Studied "${data.reference?.name}" · +${data.addedCount} new, ${data.reinforcedCount} reinforced principles`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Reference study failed');
    } finally {
      setIsStudying(false);
    }
  };

  const handleDirectOriginalEdit = async () => {
    setIsDirecting(true);
    setErrorMsg(null);
    onNotify('AI Director inspecting footage, combining learned principles & self-critiquing...');
    try {
      const chosenIds =
        selectedVideoIds.length > 0 ? selectedVideoIds : footageVideos.map((v) => v.id);
      const res = await fetch('/api/brain/direct', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoIds: chosenIds,
          audioId: project.audio.mediaId || null,
          creativeBrief,
          targetDuration,
          fps: 30,
          creatorName: project.creatorName,
          socialHandles: project.socialHandles,
          avatarUrl: project.avatarUrl,
          customLyrics,
          runSelfCritique: autoSelfCritique,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'AI direction failed');
      if (data.kb) setKb(data.kb as EditingKnowledgeBase);
      if (data.critique) setPendingCritique(data.critique as CritiqueReport);
      onApplyDirectedProject(data.project as ProjectData);
      onNotify(
        `Original AI edit ready · ${data.project.clips.length} clips${
          data.critique ? ` · Self-Critique ${data.critique.overallScore}/10 (${data.critique.appliedCount} refinements)` : ''
        }`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'AI direction failed');
    } finally {
      setIsDirecting(false);
    }
  };

  const handleCritique = async (autoApply: boolean) => {
    setIsCritiquing(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/brain/critique', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clips: project.clips,
          texts: project.texts,
          grade: project.grade,
          audio: project.audio,
          bpm: project.analysis?.bpm,
          creativeBrief,
          autoApply,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Critique failed');
      if (data.kb) setKb(data.kb as EditingKnowledgeBase);
      if (data.critique) setPendingCritique(data.critique as CritiqueReport);
      if (autoApply && data.refinedClips && data.refinedGrade) {
        onApplyRefinedTimeline(data.refinedClips, data.refinedGrade, data.critique?.appliedCount || 0);
        onNotify(
          `Applied ${data.critique?.appliedCount || 0} AI refinements · Score ${data.critique?.overallScore}/10`
        );
      } else {
        onNotify(`Critique complete · Overall ${data.critique?.overallScore}/10`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Critique failed');
    } finally {
      setIsCritiquing(false);
    }
  };

  const applyPendingPatchesLocally = (patches: TimelineRefinementPatch[]) => {
    const nextClips = project.clips.map((c) => ({ ...c }));
    const nextGrade = { ...project.grade };
    let count = 0;
    for (const p of patches) {
      if (p.gradePatch) {
        Object.assign(nextGrade, p.gradePatch);
        count++;
      }
      if (typeof p.clipIndex === 'number' && p.clipPatch && nextClips[p.clipIndex] && !nextClips[p.clipIndex].blackCard) {
        const c = nextClips[p.clipIndex];
        const cp = p.clipPatch;
        if (cp.transitionIn && p.clipIndex > 0) c.transitionIn = cp.transitionIn;
        if (typeof cp.transitionDuration === 'number') c.transitionDuration = cp.transitionDuration;
        if (typeof cp.speed === 'number') c.speed = cp.speed;
        if (cp.velocityCurve) c.velocityCurve = cp.velocityCurve;
        if (typeof cp.shake === 'number') c.shake = cp.shake;
        if (typeof cp.cutInZoom === 'number') c.cutInZoom = cp.cutInZoom;
        if (typeof cp.brightnessLift === 'number') c.brightnessLift = cp.brightnessLift;
        if (typeof cp.durationScale === 'number') {
          const span = Math.max(0.24, c.sourceEnd - c.sourceStart);
          c.sourceEnd = Number((c.sourceStart + Math.max(0.26, Math.min(3.2, span * cp.durationScale))).toFixed(3));
        }
        count++;
      }
    }
    onApplyRefinedTimeline(nextClips, nextGrade, count);
    onNotify(`Applied ${count} critique refinement patches to timeline`);
  };

  const submitFeedback = async (override?: {
    rating: FeedbackRating;
    scope: FeedbackScope;
    summary: string;
    lesson: string;
    clipLabel?: string;
  }) => {
    const payload = override || {
      rating: fbRating,
      scope: fbScope,
      summary: fbSummary.trim(),
      lesson: fbLesson.trim() || fbSummary.trim(),
      clipLabel: fbAttachClip ? project.clips[selectedClipIdx]?.label : undefined,
    };
    if (!payload.summary) {
      setErrorMsg('Write a short note on what worked or what to avoid.');
      return;
    }
    setIsSavingFb(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/brain/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not save feedback');
      setKb(data.kb as EditingKnowledgeBase);
      if (!override) {
        setFbSummary('');
        setFbLesson('');
      }
      onNotify(
        payload.rating === 'reject'
          ? 'Rejection recorded — added to AI guardrails'
          : 'Preference learned and saved to Knowledge Base'
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save feedback');
    } finally {
      setIsSavingFb(false);
    }
  };

  const handleSavePrincipleEdit = async (id: string) => {
    try {
      const res = await fetch(`/api/brain/principles/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(editDraft),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Update failed');
      setKb(data.kb as EditingKnowledgeBase);
      setEditingPrincipleId(null);
      onNotify('Editing principle updated');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not update principle');
    }
  };

  const handleQuickWeight = async (p: EditingPrinciple, weight: number) => {
    try {
      const res = await fetch(`/api/brain/principles/${encodeURIComponent(p.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ weight }),
      });
      const data = await res.json();
      if (res.ok && data.kb) setKb(data.kb as EditingKnowledgeBase);
    } catch {
      // ignore
    }
  };

  const handleDeletePrinciple = async (id: string) => {
    try {
      const res = await fetch(`/api/brain/principles/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await res.json();
      if (res.ok && data.kb) {
        setKb(data.kb as EditingKnowledgeBase);
        onNotify('Removed principle from Knowledge Base');
      }
    } catch {
      // ignore
    }
  };

  const handleAddManualPrinciple = async () => {
    if (!newRule.title.trim() || !newRule.principle.trim()) {
      setErrorMsg('Enter both a rule title and what the AI should do.');
      return;
    }
    setErrorMsg(null);
    try {
      const res = await fetch('/api/brain/principles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newRule),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to add principle');
      setKb(data.kb as EditingKnowledgeBase);
      setAddingRule(false);
      setNewRule({ category: 'pacing', title: '', principle: '', whyItWorks: '', whenToUse: '', whenToAvoid: '' });
      onNotify('New editing principle taught to AI');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to add principle');
    }
  };

  const handleSaveManifesto = async () => {
    try {
      const res = await fetch('/api/brain/identity', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ manifesto: manifestoDraft }),
      });
      const data = await res.json();
      if (res.ok && data.kb) {
        setKb(data.kb as EditingKnowledgeBase);
        setEditingManifesto(false);
        onNotify('Updated AI Creative Manifesto');
      }
    } catch {
      // ignore
    }
  };

  const handleRemoveGuardrail = async (idx: number) => {
    if (!kb) return;
    const next = kb.identity.guardrails.filter((_, i) => i !== idx);
    const res = await fetch('/api/brain/identity', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guardrails: next }),
    });
    const data = await res.json();
    if (res.ok && data.kb) setKb(data.kb as EditingKnowledgeBase);
  };

  const handleDeleteFeedback = async (id: string) => {
    const res = await fetch(`/api/brain/feedback/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const data = await res.json();
    if (res.ok && data.kb) setKb(data.kb as EditingKnowledgeBase);
  };

  const filteredPrinciples = useMemo(() => {
    if (!kb) return [];
    const list =
      categoryFilter === 'all'
        ? kb.principles
        : kb.principles.filter((p) => p.category === categoryFilter);
    return [...list].sort((a, b) => b.weight - a.weight);
  }, [kb, categoryFilter]);

  if (loadingKb) {
    return (
      <div className="py-12 flex flex-col items-center gap-2.5 text-[#8E8EA0]">
        <Loader2 className="w-5 h-5 animate-spin text-[#8B5CF6]" />
        <span className="text-[11.5px]">Loading AI Editing Brain...</span>
      </div>
    );
  }

  const aiBusy = isDirecting || isStudying || isCritiquing || isUploadingRef;
  const activePoolCount = selectedVideoIds.length || footageVideos.length;

  return (
    <div className="space-y-3.5 studio-panel-enter">
      {/* AI Creative Assistant Header */}
      <div className="relative overflow-hidden rounded-lg bg-[#14131E] border border-[#2B2740] p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-md bg-[#7C3AED]/15 border border-[#8B5CF6]/35 flex items-center justify-center shrink-0">
              <Brain className="w-4 h-4 text-[#A78BFA]" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-[13px] text-[#F4F4F7] tracking-tight truncate">
                  AI Editing Brain
                </span>
                <span className="text-[10px] font-mono text-[#67E8F9] shrink-0">
                  {kb?.identity.maturityLevel || 'Apprentice'}
                </span>
              </div>
              <div className="flex items-center gap-2 text-[10.5px] text-[#9494A8] font-mono tabular-nums mt-0.5">
                <span>{kb?.references.length || 0} refs</span>
                <span className="text-[#3C3C4E]">·</span>
                <span>{kb?.principles.length || 0} principles</span>
                <span className="text-[#3C3C4E]">·</span>
                <span>{kb?.feedback.length || 0} notes</span>
              </div>
            </div>
          </div>
          {aiBusy && (
            <Loader2 className="w-4 h-4 animate-spin text-[#22D3EE] shrink-0" />
          )}
        </div>

        {/* Active AI Processing Indicator */}
        {aiBusy && (
          <div className="absolute left-0 right-0 bottom-0 h-[2px] bg-[#1F1C30] overflow-hidden">
            <div className="h-full w-1/3 bg-gradient-to-r from-[#8B5CF6] via-[#22D3EE] to-[#8B5CF6] ai-progress-bar" />
          </div>
        )}
      </div>

      {/* Segmented AI Navigation Tabs */}
      <div className="grid grid-cols-4 gap-1 bg-[#0C0C11] p-1 rounded-lg border border-[#22222E]">
        {([
          ['direct', 'Direct', Sparkles],
          ['study', 'Study', BookOpen],
          ['knowledge', 'Brain', Brain],
          ['critique', 'Critique', Wrench],
        ] as const).map(([id, label, Icon]) => {
          const active = subTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => {
                setSubTab(id);
                setErrorMsg(null);
              }}
              className={`h-7 rounded-md text-[11px] font-medium flex items-center justify-center gap-1 cursor-pointer transition-all duration-150 whitespace-nowrap ${
                active
                  ? 'bg-[#7C3AED] text-white shadow-[0_1px_8px_rgba(124,58,237,0.35)]'
                  : 'text-[#8E8EA0] hover:text-[#F4F4F7] hover:bg-[#171722]'
              }`}
            >
              <Icon className="w-3 h-3 shrink-0" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      {errorMsg && (
        <div className="p-2.5 rounded-lg bg-[#271316] border border-[#6E262B] text-[11px] text-[#FCA5A5] flex items-start gap-2">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#F87171]" />
          <span className="flex-1 leading-snug">{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="text-[#FCA5A5] hover:text-white cursor-pointer"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      {/* ==================== 1. DIRECT (INDEPENDENT ORIGINAL EDIT) ==================== */}
      {subTab === 'direct' && (
        <div className="space-y-3.5 studio-panel-enter">
          {/* User Creative Direction Input */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="text-[11px] text-[#D4D4E0] font-semibold tracking-tight">
                Creative Objective &amp; Vision
              </label>
              <span className="text-[10px] font-mono text-[#717182] tabular-nums">
                {targetDuration}s · {activePoolCount} clips
              </span>
            </div>
            <div className="rounded-lg bg-[#101017] border border-[#282838] focus-within:border-[#8B5CF6] focus-within:ring-1 focus-within:ring-[#8B5CF6]/30 transition-all duration-150">
              <textarea
                rows={4}
                value={creativeBrief}
                onChange={(e) => setCreativeBrief(e.target.value)}
                placeholder="Describe the story, emotional arc, energy, or mood you want the AI to direct..."
                className="w-full p-2.5 bg-transparent text-[11.5px] text-[#F4F4F7] placeholder:text-[#5E5E70] leading-relaxed focus:outline-none resize-none"
              />
              <div className="px-2.5 py-1.5 border-t border-[#1D1D28] flex items-center justify-between text-[10px] text-[#7A7A8E]">
                <span>Your instruction</span>
                <span className="font-mono tabular-nums">{creativeBrief.trim().length} chars</span>
              </div>
            </div>
          </div>

          {/* Primary AI Direction CTA */}
          <button
            type="button"
            disabled={isDirecting}
            onClick={handleDirectOriginalEdit}
            className="w-full h-9 rounded-lg bg-[#7C3AED] hover:bg-[#8B5CF6] disabled:opacity-50 text-white font-semibold text-[12px] flex items-center justify-center gap-2 cursor-pointer shadow-[0_2px_14px_rgba(124,58,237,0.32)] transition-all duration-150 active:scale-[0.98]"
          >
            {isDirecting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wand2 className="w-3.5 h-3.5" />}
            <span>{isDirecting ? 'Directing & Self-Critiquing...' : 'Create Original AI Edit'}</span>
          </button>

          {/* Collapsible Advanced AI Settings */}
          <div className="rounded-lg bg-[#13131A] border border-[#232330] overflow-hidden">
            <button
              type="button"
              onClick={() => setAdvancedDirectOpen((v) => !v)}
              className="w-full px-3 py-2 flex items-center justify-between text-[11px] font-medium text-[#B8B8C8] hover:text-white hover:bg-[#191924] transition-colors cursor-pointer"
            >
              <span className="flex items-center gap-1.5">
                <SlidersHorizontal className="w-3 h-3 text-[#8E8EA0]" />
                <span>Advanced Direct Settings</span>
              </span>
              {advancedDirectOpen ? (
                <ChevronDown className="w-3.5 h-3.5 text-[#717182]" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-[#717182]" />
              )}
            </button>

            {advancedDirectOpen && (
              <div className="px-3 pb-3 pt-2 border-t border-[#1F1F2B] space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-[#A1A1B0]">Target Length</span>
                  <div className="flex items-center gap-1">
                    {[16, 24, 30, 42].map((sec) => (
                      <button
                        key={sec}
                        type="button"
                        onClick={() => setTargetDuration(sec)}
                        className={`h-6 px-2 rounded-md text-[10.5px] font-mono tabular-nums cursor-pointer border transition-colors ${
                          targetDuration === sec
                            ? 'bg-[#262040] border-[#8B5CF6] text-white'
                            : 'bg-[#101017] border-[#252532] text-[#8E8EA0] hover:text-white'
                        }`}
                      >
                        {sec}s
                      </button>
                    ))}
                  </div>
                </div>

                {footageVideos.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] text-[#A1A1B0]">
                      <span>Raw Footage Pool</span>
                      <span className="font-mono text-[10px] text-[#717182] tabular-nums">
                        {activePoolCount}/{footageVideos.length} active
                      </span>
                    </div>
                    <div className="max-h-28 overflow-y-auto space-y-1 pr-0.5">
                      {footageVideos.map((v) => {
                        const checked = selectedVideoIds.length === 0 || selectedVideoIds.includes(v.id);
                        return (
                          <label
                            key={v.id}
                            className="flex items-center gap-2 px-2 py-1.5 rounded-md bg-[#0E0E14] border border-[#22222E] text-[11px] cursor-pointer hover:border-[#343448] transition-colors"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => onToggleVideoId(v.id)}
                              className="accent-[#8B5CF6]"
                            />
                            <span className="truncate flex-1 text-[#E4E4EC]">{v.displayName}</span>
                            <span className="font-mono text-[10px] text-[#717182] tabular-nums">
                              {v.duration.toFixed(1)}s
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                <label className="flex items-center gap-2 text-[11px] text-[#C8C8D6] cursor-pointer pt-0.5">
                  <input
                    type="checkbox"
                    checked={autoSelfCritique}
                    onChange={(e) => setAutoSelfCritique(e.target.checked)}
                    className="accent-[#8B5CF6]"
                  />
                  <span>Auto self-critique &amp; refine timeline before presenting</span>
                </label>
              </div>
            )}
          </div>

          {kb?.references.length === 0 && (
            <div className="p-2.5 rounded-lg bg-[#141320] border border-[#2B2642] text-[11px] text-[#B4B0C8] leading-snug">
              Tip: Open{' '}
              <button
                type="button"
                onClick={() => setSubTab('study')}
                className="text-[#C4B5FD] hover:text-white underline cursor-pointer"
              >
                Study
              </button>{' '}
              first to analyze reference edits so the AI learns your craft principles before directing.
            </div>
          )}

          {/* Latest AI Director Reasoning Surface */}
          {kb?.lastDirectorLog && (
            <div className="space-y-2.5 pt-2.5 border-t border-[#22222E]">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Sparkles className="w-3 h-3 text-[#A78BFA]" />
                  <span className="text-[11px] uppercase tracking-wider text-[#B8B4CC] font-semibold">
                    AI Director Notes
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={isSavingFb}
                    onClick={() =>
                      submitFeedback({
                        rating: 'approve',
                        scope: 'overall',
                        summary: `Approved AI direction: "${project.name}"`,
                        lesson: kb.lastDirectorLog?.pacingRationale || 'Keep this rhythm and creative synthesis.',
                      })
                    }
                    title="Approve this edit so the AI reinforces these principles"
                    className="h-6 px-2 rounded-md bg-[#12261C] hover:bg-[#193627] border border-[#224C36] text-[#86EFAC] text-[10px] font-medium flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    <ThumbsUp className="w-2.5 h-2.5" />
                    Approve
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFbRating('reject');
                      setFbScope('overall');
                      setSubTab('critique');
                    }}
                    title="Reject or critique what went wrong so the AI learns"
                    className="h-6 px-2 rounded-md bg-[#2A1518] hover:bg-[#3A1D21] border border-[#5A2429] text-[#FCA5A5] text-[10px] font-medium flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    <ThumbsDown className="w-2.5 h-2.5" />
                    Reject
                  </button>
                </div>
              </div>

              <div className="rounded-lg bg-[#14131E] border border-[#2A2640] divide-y divide-[#232036] text-[11px]">
                <div className="p-2.5 space-y-1">
                  <div className="text-[10px] uppercase tracking-wider text-[#A78BFA] font-medium">
                    Creative Vision
                  </div>
                  <p className="text-[#EAEAF2] leading-relaxed">{kb.lastDirectorLog.creativeVision}</p>
                </div>

                <div className="p-2.5 space-y-1">
                  <div className="text-[10px] uppercase tracking-wider text-[#67E8F9] font-medium">
                    Original Synthesis
                  </div>
                  <p className="text-[#CBD5E1] leading-relaxed">{kb.lastDirectorLog.originalIdentityNote}</p>
                </div>

                <div className="p-2.5 space-y-1">
                  <div className="text-[10px] uppercase tracking-wider text-[#8E8EA0] font-medium">
                    Pacing &amp; Color Rationale
                  </div>
                  <p className="text-[#A8A8B8] leading-relaxed">
                    {kb.lastDirectorLog.pacingRationale} {kb.lastDirectorLog.colorRationale}
                  </p>
                </div>

                {kb.lastDirectorLog.principlesApplied.length > 0 && (
                  <div className="p-2.5 space-y-1.5">
                    <button
                      type="button"
                      onClick={() => setAppliedPrinciplesOpen((v) => !v)}
                      className="w-full flex items-center justify-between text-[10px] uppercase tracking-wider text-[#8E8EA0] hover:text-white font-medium cursor-pointer"
                    >
                      <span>Principles Applied ({kb.lastDirectorLog.principlesApplied.length})</span>
                      {appliedPrinciplesOpen ? (
                        <ChevronDown className="w-3 h-3" />
                      ) : (
                        <ChevronRight className="w-3 h-3" />
                      )}
                    </button>
                    {appliedPrinciplesOpen && (
                      <div className="space-y-1.5 pt-0.5">
                        {kb.lastDirectorLog.principlesApplied.map((pa, idx) => (
                          <div
                            key={idx}
                            className="p-2 rounded-md bg-[#0F0F16] border border-[#232234]"
                          >
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="font-medium text-[#F4F4F7] text-[10.5px]">{pa.title}</span>
                              <span className="text-[9.5px] text-[#67E8F9]/85 font-mono truncate">
                                {pa.sourceRefs.slice(0, 2).join(' + ') || pa.category}
                              </span>
                            </div>
                            <p className="text-[10.5px] text-[#9A9AAE] mt-0.5 leading-snug">{pa.howApplied}</p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {kb.lastDirectorLog.uncertainties.length > 0 && (
                  <div className="p-2.5 space-y-1">
                    <div className="text-[10px] uppercase tracking-wider text-amber-400/90 font-medium">
                      Honest Uncertainties
                    </div>
                    <ul className="space-y-0.5 text-[10.5px] text-[#A8A8B8] list-disc pl-3.5">
                      {kb.lastDirectorLog.uncertainties.map((u, idx) => (
                        <li key={idx}>{u}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ==================== 2. STUDY (REFERENCE-BASED LEARNING) ==================== */}
      {subTab === 'study' && (
        <div className="space-y-3.5 studio-panel-enter">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="text-[11px] text-[#D4D4E0] font-semibold">Reference Video or Frame</label>
              <button
                type="button"
                disabled={isUploadingRef}
                onClick={() => refUploadInputRef.current?.click()}
                className="text-[11px] text-[#A78BFA] hover:text-[#C4B5FD] font-medium flex items-center gap-1 cursor-pointer transition-colors"
              >
                {isUploadingRef ? <Loader2 className="w-3 h-3 animate-spin" /> : <Upload className="w-3 h-3" />}
                Upload Ref
              </button>
              <input
                ref={refUploadInputRef}
                type="file"
                accept="video/*,image/*"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleUploadReference(f);
                  e.target.value = '';
                }}
              />
            </div>
            <select
              value={studyMediaId}
              onChange={(e) => setStudyMediaId(e.target.value)}
              className="w-full h-8 px-2.5 bg-[#101017] border border-[#282838] rounded-md text-[11.5px] text-white focus:outline-none focus:border-[#8B5CF6]"
            >
              {studyCandidates.map((m) => (
                <option key={m.id} value={m.id}>
                  [{m.type === 'image' ? 'Image' : isReferenceAssetName(m.name) ? 'Ref Video' : 'Video'}] {m.displayName}
                  {m.type === 'video' ? ` (${m.duration.toFixed(1)}s)` : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="text-[11px] text-[#A1A1B0] font-medium">Focus Notes (optional)</label>
            <textarea
              rows={2}
              value={studyNotes}
              onChange={(e) => setStudyNotes(e.target.value)}
              placeholder="e.g., Study how the cut-ins accelerate before the drop and how text blends into highlights..."
              className="w-full p-2.5 bg-[#101017] border border-[#282838] rounded-lg text-[11.5px] text-white placeholder:text-[#5E5E70] leading-relaxed focus:outline-none focus:border-[#8B5CF6] resize-none"
            />
          </div>

          <button
            type="button"
            disabled={isStudying || !studyMediaId}
            onClick={handleStudyReference}
            className="w-full h-9 rounded-lg bg-[#7C3AED] hover:bg-[#8B5CF6] disabled:opacity-50 text-white font-semibold text-[12px] flex items-center justify-center gap-1.5 cursor-pointer shadow-[0_2px_12px_rgba(124,58,237,0.3)] transition-all duration-150 active:scale-[0.98]"
          >
            {isStudying ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <BookOpen className="w-3.5 h-3.5" />}
            <span>{isStudying ? 'Analyzing Telemetry & Craft...' : 'Study Reference Deeply'}</span>
          </button>

          {lastStudyStats && (
            <div className="p-2.5 rounded-lg bg-[#11241B] border border-[#214B35] text-[11px] text-[#A7F3D0] flex items-center gap-2">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
              <span>
                Learned from <strong>{lastStudyStats.name}</strong>: +{lastStudyStats.addedCount} new,{' '}
                {lastStudyStats.reinforcedCount} reinforced principles.
              </span>
            </div>
          )}

          {/* Studied Reference History */}
          <div className="space-y-2 pt-2.5 border-t border-[#22222E]">
            <div className="flex items-center justify-between text-[10.5px] uppercase tracking-wider text-[#8E8EA0] font-semibold">
              <span>Studied References</span>
              <span className="font-mono tabular-nums text-[#67E8F9]">{kb?.references.length || 0}</span>
            </div>
            {!kb || kb.references.length === 0 ? (
              <p className="text-[11px] text-[#717182] leading-relaxed">
                No references studied yet. Select one of the uploaded reference videos or screenshots above to start building the AI&apos;s craft library.
              </p>
            ) : (
              <div className="space-y-2">
                {kb.references.map((ref) => (
                  <div
                    key={ref.id}
                    className="p-2.5 rounded-lg bg-[#13131B] border border-[#252534] space-y-2 text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-[#F4F4F7] truncate">{ref.name}</span>
                      <span className="font-mono text-[9.5px] uppercase text-[#8E8EA0] shrink-0">
                        {ref.mediaType}
                      </span>
                    </div>
                    {ref.telemetry && (
                      <div className="grid grid-cols-3 gap-1 font-mono tabular-nums text-[10px] text-[#67E8F9] bg-[#0D141A] border border-[#1B2D3A] px-2 py-1.5 rounded-md">
                        <span>{ref.telemetry.detectedCuts} cuts</span>
                        <span>avg {ref.telemetry.avgShotSec}s</span>
                        <span>{ref.telemetry.bpm ? `${ref.telemetry.bpm} BPM` : `Y ${ref.telemetry.avgLuma}`}</span>
                      </div>
                    )}
                    <p className="text-[#D4D4E0] leading-relaxed">{ref.summary}</p>
                    {ref.creativeIntent && (
                      <p className="text-[#9A9AAE] text-[10.5px] leading-snug">
                        <strong className="text-[#E4E4EC]">Why:</strong> {ref.creativeIntent}
                      </p>
                    )}
                    {ref.uncertainties.length > 0 && (
                      <div className="text-[10px] text-amber-300/90 leading-snug">
                        <strong>Uncertain:</strong> {ref.uncertainties.slice(0, 2).join(' · ')}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ==================== 3. KNOWLEDGE BASE & IDENTITY ==================== */}
      {subTab === 'knowledge' && kb && (
        <div className="space-y-3.5 studio-panel-enter">
          {/* Creative Identity Card */}
          <div className="p-3 rounded-lg bg-[#14131E] border border-[#2B2642] space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[10.5px] uppercase tracking-wider text-[#A78BFA] font-semibold">
                Editing Identity · {kb.identity.maturityLevel}
              </span>
              {!editingManifesto && (
                <button
                  type="button"
                  onClick={() => {
                    setManifestoDraft(kb.identity.manifesto);
                    setEditingManifesto(true);
                  }}
                  className="text-[10.5px] text-[#9A9AAE] hover:text-white flex items-center gap-1 cursor-pointer transition-colors"
                >
                  <Edit3 className="w-2.5 h-2.5" />
                  Edit
                </button>
              )}
            </div>

            {editingManifesto ? (
              <div className="space-y-2">
                <textarea
                  rows={3}
                  value={manifestoDraft}
                  onChange={(e) => setManifestoDraft(e.target.value)}
                  className="w-full p-2 bg-[#0E0E15] border border-[#343448] rounded-md text-[11px] text-white focus:outline-none focus:border-[#8B5CF6]"
                />
                <div className="flex gap-1.5 justify-end">
                  <button
                    type="button"
                    onClick={() => setEditingManifesto(false)}
                    className="h-6 px-2.5 rounded-md bg-[#222230] text-[10.5px] text-[#CBD5E1] cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleSaveManifesto}
                    className="h-6 px-2.5 rounded-md bg-[#7C3AED] text-[10.5px] text-white font-medium cursor-pointer"
                  >
                    Save
                  </button>
                </div>
              </div>
            ) : (
              <p className="text-[11px] text-[#DEDEE8] leading-relaxed">{kb.identity.manifesto}</p>
            )}

            {kb.identity.preferredCombos.length > 0 && (
              <div className="pt-2 border-t border-[#242138] space-y-1">
                <div className="text-[9.5px] uppercase tracking-wider text-[#67E8F9] font-medium">
                  Cross-Reference Synthesis
                </div>
                {kb.identity.preferredCombos.map((c, i) => (
                  <div key={i} className="text-[10.5px] text-[#B0B0C2] leading-snug">• {c}</div>
                ))}
              </div>
            )}

            {kb.identity.guardrails.length > 0 && (
              <div className="pt-2 border-t border-[#242138] space-y-1">
                <div className="text-[9.5px] uppercase tracking-wider text-amber-400/90 font-medium">
                  Learned Guardrails
                </div>
                {kb.identity.guardrails.map((g, i) => (
                  <div key={i} className="flex items-start justify-between gap-1.5 text-[10.5px] text-[#FCA5A5]/90">
                    <span className="leading-snug">• {g}</span>
                    <button
                      type="button"
                      onClick={() => handleRemoveGuardrail(i)}
                      className="text-[#717182] hover:text-white shrink-0 cursor-pointer"
                      title="Remove guardrail"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Filter + Add Manual Rule */}
          <div className="flex items-center gap-1.5">
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value as PrincipleCategory | 'all')}
              className="flex-1 h-8 px-2.5 bg-[#101017] border border-[#282838] rounded-md text-[11px] text-white focus:outline-none focus:border-[#8B5CF6]"
            >
              <option value="all">All Principles ({kb.principles.length})</option>
              {(Object.keys(PRINCIPLE_CATEGORY_LABELS) as PrincipleCategory[]).map((cat) => (
                <option key={cat} value={cat}>
                  {PRINCIPLE_CATEGORY_LABELS[cat]}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => setAddingRule((v) => !v)}
              className="h-8 px-2.5 rounded-md bg-[#1D1D28] hover:bg-[#282838] border border-[#2E2E40] text-[11px] font-medium text-white flex items-center gap-1 cursor-pointer shrink-0 transition-colors"
            >
              <Plus className="w-3 h-3 text-[#A78BFA]" />
              Teach
            </button>
          </div>

          {addingRule && (
            <div className="p-3 rounded-lg bg-[#151520] border border-[#32304A] space-y-2 text-[11px]">
              <div className="font-semibold text-white">Teach a Reusable Editing Principle</div>
              <select
                value={newRule.category}
                onChange={(e) => setNewRule((r) => ({ ...r, category: e.target.value as PrincipleCategory }))}
                className="w-full h-7 px-2 bg-[#0E0E15] border border-[#2A2A38] rounded-md text-white"
              >
                {(Object.keys(PRINCIPLE_CATEGORY_LABELS) as PrincipleCategory[]).map((cat) => (
                  <option key={cat} value={cat}>
                    {PRINCIPLE_CATEGORY_LABELS[cat]}
                  </option>
                ))}
              </select>
              <input
                value={newRule.title}
                onChange={(e) => setNewRule((r) => ({ ...r, title: e.target.value }))}
                placeholder="Principle title (e.g., Eye-Line Double-Time Drop)"
                className="w-full h-7 px-2 bg-[#0E0E15] border border-[#2A2A38] rounded-md text-white focus:outline-none focus:border-[#8B5CF6]"
              />
              <textarea
                rows={2}
                value={newRule.principle}
                onChange={(e) => setNewRule((r) => ({ ...r, principle: e.target.value }))}
                placeholder="What is the craft rule?"
                className="w-full p-2 bg-[#0E0E15] border border-[#2A2A38] rounded-md text-white resize-none focus:outline-none focus:border-[#8B5CF6]"
              />
              <input
                value={newRule.whyItWorks}
                onChange={(e) => setNewRule((r) => ({ ...r, whyItWorks: e.target.value }))}
                placeholder="Why does this work visually/emotionally?"
                className="w-full h-7 px-2 bg-[#0E0E15] border border-[#2A2A38] rounded-md text-white focus:outline-none focus:border-[#8B5CF6]"
              />
              <div className="flex justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setAddingRule(false)}
                  className="h-6 px-2.5 rounded-md bg-[#232330] text-[#CBD5E1] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleAddManualPrinciple}
                  className="h-6 px-2.5 rounded-md bg-[#7C3AED] text-white font-medium cursor-pointer"
                >
                  Save Rule
                </button>
              </div>
            </div>
          )}

          {/* Principles List */}
          {filteredPrinciples.length === 0 ? (
            <p className="text-[11px] text-[#717182] leading-relaxed">
              No principles in this category yet. Study a reference video/screenshot or click &ldquo;Teach&rdquo; above.
            </p>
          ) : (
            <div className="space-y-2">
              {filteredPrinciples.map((p) => {
                const isEditing = editingPrincipleId === p.id;
                return (
                  <div
                    key={p.id}
                    className="p-2.5 rounded-lg bg-[#13131B] border border-[#242432] hover:border-[#323246] transition-colors space-y-1.5 text-[11px]"
                  >
                    {isEditing ? (
                      <div className="space-y-1.5">
                        <input
                          value={editDraft.title ?? p.title}
                          onChange={(e) => setEditDraft((d) => ({ ...d, title: e.target.value }))}
                          className="w-full h-7 px-2 bg-[#0E0E15] border border-[#343448] rounded-md text-white font-medium"
                        />
                        <textarea
                          rows={2}
                          value={editDraft.principle ?? p.principle}
                          onChange={(e) => setEditDraft((d) => ({ ...d, principle: e.target.value }))}
                          className="w-full p-1.5 bg-[#0E0E15] border border-[#343448] rounded-md text-white resize-none"
                        />
                        <textarea
                          rows={2}
                          value={editDraft.whyItWorks ?? p.whyItWorks}
                          onChange={(e) => setEditDraft((d) => ({ ...d, whyItWorks: e.target.value }))}
                          className="w-full p-1.5 bg-[#0E0E15] border border-[#343448] rounded-md text-[#CBD5E1] resize-none"
                        />
                        <div className="flex justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setEditingPrincipleId(null)}
                            className="h-6 px-2 rounded-md bg-[#232330] text-[#CBD5E1] cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => handleSavePrincipleEdit(p.id)}
                            className="h-6 px-2.5 rounded-md bg-[#7C3AED] text-white flex items-center gap-1 cursor-pointer"
                          >
                            <Check className="w-3 h-3" />
                            Save
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="flex items-start justify-between gap-1.5">
                          <div className="min-w-0">
                            <span className="text-[9.5px] uppercase tracking-wider text-[#A78BFA] font-semibold">
                              {PRINCIPLE_CATEGORY_LABELS[p.category]}
                            </span>
                            <div className="font-semibold text-[#F4F4F7] leading-tight mt-0.5">{p.title}</div>
                          </div>
                          <div className="flex items-center gap-0.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingPrincipleId(p.id);
                                setEditDraft({
                                  title: p.title,
                                  principle: p.principle,
                                  whyItWorks: p.whyItWorks,
                                });
                              }}
                              className="p-1 text-[#8E8EA0] hover:text-white cursor-pointer"
                              title="Edit principle"
                            >
                              <Edit3 className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeletePrinciple(p.id)}
                              className="p-1 text-[#8E8EA0] hover:text-[#F87171] cursor-pointer"
                              title="Delete principle"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                        <p className="text-[#DFDFE8] leading-snug">{p.principle}</p>
                        <p className="text-[10.5px] text-[#9494A8] leading-snug">
                          <strong className="text-[#CBD5E1]">Why:</strong> {p.whyItWorks}
                        </p>
                        <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-[#20202C]">
                          <span className="text-[9.5px] text-[#78788C] truncate">
                            {p.sourceRefNames.join(' · ') || 'Manual'}
                          </span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <span className="font-mono tabular-nums text-[9.5px] text-[#A8A8BC]">
                              {p.weight.toFixed(1)}×
                            </span>
                            <input
                              type="range"
                              min={0.2}
                              max={2.0}
                              step={0.1}
                              value={p.weight}
                              onChange={(e) => handleQuickWeight(p, Number(e.target.value))}
                              className="studio-slider-ai !w-14"
                            />
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ==================== 4. SELF-CRITIQUE & FEEDBACK MEMORY ==================== */}
      {subTab === 'critique' && (
        <div className="space-y-3.5 studio-panel-enter">
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={isCritiquing}
              onClick={() => handleCritique(false)}
              className="h-8 rounded-lg bg-[#1A1A25] hover:bg-[#242434] border border-[#2C2C3E] text-[11px] font-medium text-white flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
            >
              {isCritiquing ? <Loader2 className="w-3 h-3 animate-spin" /> : <Wrench className="w-3 h-3 text-[#A78BFA]" />}
              Critique Only
            </button>
            <button
              type="button"
              disabled={isCritiquing}
              onClick={() => handleCritique(true)}
              className="h-8 rounded-lg bg-[#7C3AED] hover:bg-[#8B5CF6] text-[11px] font-semibold text-white flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 shadow-[0_2px_10px_rgba(124,58,237,0.3)] transition-all active:scale-[0.98]"
            >
              {isCritiquing ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
              Critique &amp; Refine
            </button>
          </div>

          {pendingCritique && (
            <div className="p-3 rounded-lg bg-[#14131E] border border-[#2A2640] space-y-2.5 text-[11px]">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-white">Self-Critique Report</span>
                <span className="font-mono tabular-nums text-[12px] font-bold text-[#67E8F9]">
                  {pendingCritique.overallScore.toFixed(1)} / 10
                </span>
              </div>
              <p className="text-[#CBD5E1] leading-relaxed">{pendingCritique.summary}</p>

              {/* 8 Scored Craft Dimensions */}
              <div className="space-y-2 pt-1">
                {pendingCritique.dimensions.map((d) => (
                  <div key={d.key} className="space-y-1">
                    <div className="flex items-center justify-between text-[10.5px]">
                      <span className="text-[#D8D8E4] font-medium">{d.label}</span>
                      <span className="font-mono tabular-nums text-white">{d.score.toFixed(1)}</span>
                    </div>
                    <div className="h-1.5 bg-[#0C0C12] rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${
                          d.score >= 8 ? 'bg-emerald-500' : d.score >= 6.5 ? 'bg-amber-400' : 'bg-[#E53935]'
                        }`}
                        style={{ width: `${Math.min(100, d.score * 10)}%` }}
                      />
                    </div>
                    <div className="text-[10px] text-[#8E8EA0] leading-snug">{d.assessment}</div>
                  </div>
                ))}
              </div>

              {pendingCritique.weaknesses.length > 0 && (
                <div className="pt-2 border-t border-[#242138]">
                  <div className="text-[10px] uppercase tracking-wider text-[#FCA5A5] font-medium">
                    Identified Weaknesses
                  </div>
                  <ul className="mt-1 space-y-0.5 text-[10.5px] text-[#A8A8B8] list-disc pl-3.5">
                    {pendingCritique.weaknesses.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}

              {pendingCritique.refinements.length > 0 && (
                <div className="pt-2 border-t border-[#242138] space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] uppercase tracking-wider text-[#86EFAC] font-medium">
                      Executable Refinements ({pendingCritique.refinements.length})
                    </span>
                    {pendingCritique.appliedCount === 0 && (
                      <button
                        type="button"
                        onClick={() => applyPendingPatchesLocally(pendingCritique.refinements)}
                        className="h-5 px-2 rounded-md bg-[#7C3AED] hover:bg-[#8B5CF6] text-[10px] text-white font-medium cursor-pointer"
                      >
                        Apply All
                      </button>
                    )}
                  </div>
                  {pendingCritique.refinements.map((r, i) => (
                    <div key={i} className="p-2 rounded-md bg-[#0F0F16] border border-[#232234] text-[10.5px] text-[#CBD5E1]">
                      <span className="font-mono text-[#67E8F9] mr-1.5">
                        {typeof r.clipIndex === 'number' ? `Clip #${r.clipIndex + 1}` : 'Grade'}
                      </span>
                      {r.reason}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Teach from User Feedback */}
          <div className="p-3 rounded-lg bg-[#13131B] border border-[#242432] space-y-2 text-[11px]">
            <div className="font-semibold text-white">Teach From Your Feedback</div>
            <div className="grid grid-cols-3 gap-1">
              {([
                ['approve', 'Approve'],
                ['reject', 'Reject'],
                ['modify', 'Modify'],
              ] as const).map(([val, lbl]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => setFbRating(val)}
                  className={`h-7 rounded-md text-[10.5px] font-medium cursor-pointer border transition-colors ${
                    fbRating === val
                      ? val === 'approve'
                        ? 'bg-[#142F21] border-[#2E7D4E] text-[#86EFAC]'
                        : val === 'reject'
                          ? 'bg-[#35161A] border-[#8B2B32] text-[#FCA5A5]'
                          : 'bg-[#2C2313] border-[#8C6D23] text-amber-300'
                      : 'bg-[#0E0E15] border-[#242430] text-[#8E8EA0] hover:text-white'
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              <select
                value={fbScope}
                onChange={(e) => setFbScope(e.target.value as FeedbackScope)}
                className="h-7 px-2 bg-[#0E0E15] border border-[#282838] rounded-md text-[11px] text-white"
              >
                {(Object.keys(SCOPE_LABELS) as FeedbackScope[]).map((sc) => (
                  <option key={sc} value={sc}>
                    {SCOPE_LABELS[sc]}
                  </option>
                ))}
              </select>
              <label className="flex items-center gap-1.5 text-[10.5px] text-[#A1A1B0] cursor-pointer px-1">
                <input
                  type="checkbox"
                  checked={fbAttachClip}
                  onChange={(e) => setFbAttachClip(e.target.checked)}
                  className="accent-[#8B5CF6]"
                />
                <span className="truncate">Clip #{selectedClipIdx + 1}</span>
              </label>
            </div>

            <input
              value={fbSummary}
              onChange={(e) => setFbSummary(e.target.value)}
              placeholder={
                fbRating === 'reject'
                  ? 'What felt wrong? (e.g., Glitch cuts felt too busy during calm intro)'
                  : 'What worked well? (e.g., Double-time eye cut-in on drop hit hard)'
              }
              className="w-full h-7 px-2.5 bg-[#0E0E15] border border-[#282838] rounded-md text-white focus:outline-none focus:border-[#8B5CF6]"
            />
            <input
              value={fbLesson}
              onChange={(e) => setFbLesson(e.target.value)}
              placeholder="Rule for future edits (optional — defaults to note above)"
              className="w-full h-7 px-2.5 bg-[#0E0E15] border border-[#282838] rounded-md text-white focus:outline-none focus:border-[#8B5CF6]"
            />
            <button
              type="button"
              disabled={isSavingFb}
              onClick={() => submitFeedback()}
              className="w-full h-8 rounded-md bg-[#222232] hover:bg-[#2E2E42] border border-[#323246] text-white font-medium cursor-pointer disabled:opacity-50 transition-colors"
            >
              {isSavingFb ? 'Saving...' : 'Save to AI Memory'}
            </button>
          </div>

          {/* Feedback Memory Log */}
          {kb && kb.feedback.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[10.5px] uppercase tracking-wider text-[#8E8EA0] font-semibold">
                <span>Feedback Memory</span>
                <span className="font-mono tabular-nums">{kb.feedback.length}</span>
              </div>
              {kb.feedback.map((f) => (
                <div
                  key={f.id}
                  className="p-2.5 rounded-lg bg-[#121219] border border-[#232330] text-[10.5px] flex items-start justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`uppercase font-mono text-[9.5px] font-semibold ${
                          f.rating === 'approve'
                            ? 'text-emerald-400'
                            : f.rating === 'reject'
                              ? 'text-[#F87171]'
                              : 'text-amber-300'
                        }`}
                      >
                        {f.rating}
                      </span>
                      <span className="text-[#78788C]">· {SCOPE_LABELS[f.scope]}</span>
                      {f.clipLabel && <span className="text-[#78788C] truncate">· {f.clipLabel}</span>}
                    </div>
                    <div className="text-[#E4E4EC] mt-0.5 leading-snug">{f.summary}</div>
                    {f.lesson !== f.summary && (
                      <div className="text-[#9494A8] mt-0.5 leading-snug">Rule: {f.lesson}</div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDeleteFeedback(f.id)}
                    className="text-[#717182] hover:text-[#F87171] shrink-0 cursor-pointer"
                    title="Delete feedback note"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
