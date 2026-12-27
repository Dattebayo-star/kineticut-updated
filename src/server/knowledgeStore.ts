import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type {
  CreativeIdentity,
  CritiqueReport,
  DirectorDecisionLog,
  EditingKnowledgeBase,
  EditingPrinciple,
  FeedbackEntry,
  PrincipleCategory,
  StudiedReference,
} from '../types';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const KB_PATH = path.join(DATA_DIR, 'editing_knowledge.json');

function defaultIdentity(): CreativeIdentity {
  return {
    manifesto:
      'Apprentice editor ready to study reference edits, extract the underlying craft principles behind rhythm, visual flow, motion continuity, and color mood, and synthesize original edits tailored to each raw footage set.',
    signatureStrengths: [
      'Beat-locked rhythmic phrasing with intentional contrast between tension and release',
      'Forward-moving shot continuity within scene mini-arcs',
      'Non-destructive timeline reasoning grounded in real optical operations',
    ],
    preferredCombos: [],
    guardrails: [
      'Never stack consecutive slow transitions or dissolve over fast rhythmic drops',
      'Acknowledge uncertainty explicitly when a technique cannot be reliably inferred from a reference',
      'Prefer purposeful hard cuts over gratuitous effects',
    ],
    maturityLevel: 'Apprentice',
    updatedAt: new Date().toISOString(),
  };
}

function createEmptyKnowledgeBase(): EditingKnowledgeBase {
  return {
    version: 1,
    references: [],
    principles: [],
    identity: defaultIdentity(),
    feedback: [],
  };
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

export function loadKnowledgeBase(): EditingKnowledgeBase {
  ensureDataDir();
  if (!fs.existsSync(KB_PATH)) {
    const fresh = createEmptyKnowledgeBase();
    saveKnowledgeBase(fresh);
    return fresh;
  }
  try {
    const raw = fs.readFileSync(KB_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<EditingKnowledgeBase>;
    return {
      version: 1,
      references: Array.isArray(parsed.references) ? parsed.references : [],
      principles: Array.isArray(parsed.principles) ? parsed.principles : [],
      identity: parsed.identity ? { ...defaultIdentity(), ...parsed.identity } : defaultIdentity(),
      feedback: Array.isArray(parsed.feedback) ? parsed.feedback : [],
      lastCritique: parsed.lastCritique,
      lastDirectorLog: parsed.lastDirectorLog,
    };
  } catch {
    const fresh = createEmptyKnowledgeBase();
    saveKnowledgeBase(fresh);
    return fresh;
  }
}

export function saveKnowledgeBase(kb: EditingKnowledgeBase): void {
  ensureDataDir();
  const tmpPath = `${KB_PATH}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(kb, null, 2), 'utf8');
  fs.renameSync(tmpPath, KB_PATH);
}

function normalizeText(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function tokenOverlap(a: string, b: string): number {
  const ta = new Set(normalizeText(a).split(' ').filter((w) => w.length > 3));
  const tb = new Set(normalizeText(b).split(' ').filter((w) => w.length > 3));
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const w of ta) if (tb.has(w)) shared++;
  return shared / Math.min(ta.size, tb.size);
}

/**
 * Merges newly extracted principles from a reference study into the persistent knowledge base.
 * If a matching craft principle already exists from another reference, reinforces its weight,
 * merges the provenance (`sourceRefIds`/`sourceRefNames`), and refines the synthesis instead of duplicating.
 */
export function recordStudiedReference(
  ref: Omit<StudiedReference, 'id' | 'extractedPrincipleIds'>,
  newPrinciples: Array<{
    category: PrincipleCategory;
    title: string;
    principle: string;
    whyItWorks: string;
    whenToUse: string;
    whenToAvoid: string;
    confidence: number;
  }>,
  identityUpdate?: Partial<CreativeIdentity>
): { kb: EditingKnowledgeBase; reference: StudiedReference; addedCount: number; reinforcedCount: number } {
  const kb = loadKnowledgeBase();
  const now = new Date().toISOString();
  const refId = `ref_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;

  const extractedPrincipleIds: string[] = [];
  let addedCount = 0;
  let reinforcedCount = 0;

  for (const np of newPrinciples) {
    const existing = kb.principles.find(
      (p) =>
        p.category === np.category &&
        (tokenOverlap(p.title, np.title) >= 0.55 || tokenOverlap(p.principle, np.principle) >= 0.5)
    );

    if (existing) {
      if (!existing.sourceRefIds.includes(refId)) existing.sourceRefIds.push(refId);
      if (!existing.sourceRefNames.includes(ref.name)) existing.sourceRefNames.push(ref.name);
      existing.weight = Number(Math.min(2.0, existing.weight + 0.18).toFixed(2));
      existing.confidence = Number(Math.min(1.0, Math.max(existing.confidence, np.confidence)).toFixed(2));
      // Deepen explanation if the new observation adds nuance
      if (np.whyItWorks.length > existing.whyItWorks.length + 15) {
        existing.whyItWorks = np.whyItWorks;
      }
      existing.updatedAt = now;
      extractedPrincipleIds.push(existing.id);
      reinforcedCount++;
    } else {
      const id = `pr_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
      const created: EditingPrinciple = {
        id,
        category: np.category,
        title: np.title.slice(0, 120),
        principle: np.principle.slice(0, 480),
        whyItWorks: np.whyItWorks.slice(0, 480),
        whenToUse: np.whenToUse.slice(0, 300),
        whenToAvoid: np.whenToAvoid.slice(0, 300),
        confidence: Number(Math.max(0.15, Math.min(1.0, np.confidence || 0.75)).toFixed(2)),
        weight: 1.0,
        sourceRefIds: [refId],
        sourceRefNames: [ref.name],
        updatedAt: now,
      };
      kb.principles.unshift(created);
      extractedPrincipleIds.push(id);
      addedCount++;
    }
  }

  // Keep principles curated (cap at 60 highest-weighted principles)
  if (kb.principles.length > 60) {
    kb.principles.sort((a, b) => b.weight * b.confidence - a.weight * a.confidence);
    kb.principles = kb.principles.slice(0, 60);
  }

  const storedRef: StudiedReference = {
    ...ref,
    id: refId,
    extractedPrincipleIds,
  };

  // Replace prior study of the exact same mediaId if re-studied, keeping history clean
  kb.references = [storedRef, ...kb.references.filter((r) => r.mediaId !== ref.mediaId)].slice(0, 24);

  // Evolve creative identity maturity based on total references & principles mastered
  const totalRefs = kb.references.length;
  const maturityLevel: CreativeIdentity['maturityLevel'] =
    totalRefs >= 4 || kb.principles.length >= 20
      ? 'Auteur'
      : totalRefs >= 2 || kb.principles.length >= 8
        ? 'Journeyman'
        : 'Apprentice';

  kb.identity = {
    ...kb.identity,
    ...(identityUpdate || {}),
    maturityLevel,
    updatedAt: now,
  };

  saveKnowledgeBase(kb);
  return { kb, reference: storedRef, addedCount, reinforcedCount };
}

export function updatePrincipleInStore(
  id: string,
  patch: Partial<Pick<EditingPrinciple, 'title' | 'principle' | 'whyItWorks' | 'whenToUse' | 'whenToAvoid' | 'weight' | 'category'>>
): EditingKnowledgeBase | null {
  const kb = loadKnowledgeBase();
  const idx = kb.principles.findIndex((p) => p.id === id);
  if (idx < 0) return null;
  const cur = kb.principles[idx];
  kb.principles[idx] = {
    ...cur,
    ...patch,
    weight:
      typeof patch.weight === 'number'
        ? Number(Math.max(0.2, Math.min(2.0, patch.weight)).toFixed(2))
        : cur.weight,
    updatedAt: new Date().toISOString(),
  };
  saveKnowledgeBase(kb);
  return kb;
}

export function deletePrincipleFromStore(id: string): EditingKnowledgeBase {
  const kb = loadKnowledgeBase();
  kb.principles = kb.principles.filter((p) => p.id !== id);
  saveKnowledgeBase(kb);
  return kb;
}

export function addManualPrincipleToStore(input: {
  category: PrincipleCategory;
  title: string;
  principle: string;
  whyItWorks: string;
  whenToUse?: string;
  whenToAvoid?: string;
}): EditingKnowledgeBase {
  const kb = loadKnowledgeBase();
  const now = new Date().toISOString();
  kb.principles.unshift({
    id: `pr_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
    category: input.category,
    title: input.title.slice(0, 120),
    principle: input.principle.slice(0, 480),
    whyItWorks: input.whyItWorks.slice(0, 480),
    whenToUse: (input.whenToUse || 'When matching creative intent').slice(0, 300),
    whenToAvoid: (input.whenToAvoid || 'When it conflicts with pacing or mood').slice(0, 300),
    confidence: 1.0,
    weight: 1.3,
    sourceRefIds: ['user_taught'],
    sourceRefNames: ['Editor Rule (User)'],
    updatedAt: now,
  });
  saveKnowledgeBase(kb);
  return kb;
}

export function updateIdentityInStore(patch: Partial<CreativeIdentity>): EditingKnowledgeBase {
  const kb = loadKnowledgeBase();
  kb.identity = {
    ...kb.identity,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  saveKnowledgeBase(kb);
  return kb;
}

export function recordFeedbackInStore(
  entry: Omit<FeedbackEntry, 'id' | 'createdAt'>,
  affectedPrincipleIds?: string[]
): { kb: EditingKnowledgeBase; feedback: FeedbackEntry } {
  const kb = loadKnowledgeBase();
  const now = new Date().toISOString();
  const feedback: FeedbackEntry = {
    ...entry,
    id: `fb_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
    createdAt: now,
  };
  kb.feedback = [feedback, ...kb.feedback].slice(0, 50);

  // Reinforce or dampen linked principles based on user approval/rejection
  if (affectedPrincipleIds && affectedPrincipleIds.length > 0) {
    for (const pid of affectedPrincipleIds) {
      const p = kb.principles.find((x) => x.id === pid);
      if (!p) continue;
      if (entry.rating === 'approve') {
        p.weight = Number(Math.min(2.0, p.weight + 0.15).toFixed(2));
      } else if (entry.rating === 'reject') {
        p.weight = Number(Math.max(0.2, p.weight - 0.22).toFixed(2));
      }
      p.updatedAt = now;
    }
  }

  // Record explicit guardrail when user rejects a mistake
  if (entry.rating === 'reject' && entry.lesson.trim()) {
    const guardrail = `Avoid: ${entry.lesson.trim().slice(0, 160)}`;
    if (!kb.identity.guardrails.includes(guardrail)) {
      kb.identity.guardrails = [guardrail, ...kb.identity.guardrails].slice(0, 12);
      kb.identity.updatedAt = now;
    }
  }

  saveKnowledgeBase(kb);
  return { kb, feedback };
}

export function deleteFeedbackFromStore(id: string): EditingKnowledgeBase {
  const kb = loadKnowledgeBase();
  kb.feedback = kb.feedback.filter((f) => f.id !== id);
  saveKnowledgeBase(kb);
  return kb;
}

export function saveDirectorAndCritiqueState(
  directorLog?: DirectorDecisionLog,
  critique?: CritiqueReport
): EditingKnowledgeBase {
  const kb = loadKnowledgeBase();
  if (directorLog) kb.lastDirectorLog = directorLog;
  if (critique) kb.lastCritique = critique;
  saveKnowledgeBase(kb);
  return kb;
}
