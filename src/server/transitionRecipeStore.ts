import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  ReferenceTransitionProfile,
  SavedTransitionRecipe,
  StructuredTransitionBlueprint,
  TransitionBlueprintId,
} from '../types';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STORE_PATH = path.join(DATA_DIR, 'transition_recipes.json');

export interface TransitionMemoryStore {
  version: 1;
  recipes: SavedTransitionRecipe[];
  referenceProfiles: ReferenceTransitionProfile[];
  updatedAt: string;
}

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function emptyStore(): TransitionMemoryStore {
  return {
    version: 1,
    recipes: [],
    referenceProfiles: [],
    updatedAt: new Date().toISOString(),
  };
}

export function loadTransitionMemoryStore(): TransitionMemoryStore {
  ensureDir();
  if (!fs.existsSync(STORE_PATH)) {
    const fresh = emptyStore();
    saveTransitionMemoryStore(fresh);
    return fresh;
  }
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<TransitionMemoryStore>;
    return {
      version: 1,
      recipes: Array.isArray(parsed.recipes) ? parsed.recipes : [],
      referenceProfiles: Array.isArray(parsed.referenceProfiles) ? parsed.referenceProfiles : [],
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    const fresh = emptyStore();
    saveTransitionMemoryStore(fresh);
    return fresh;
  }
}

export function saveTransitionMemoryStore(store: TransitionMemoryStore): void {
  ensureDir();
  store.updatedAt = new Date().toISOString();
  const tmpPath = `${STORE_PATH}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmpPath, STORE_PATH);
}

// ============================================================
// Reference Transition Profiles (Temporal Analysis Memory)
// ============================================================

export function saveReferenceProfile(profile: ReferenceTransitionProfile): {
  store: TransitionMemoryStore;
  profile: ReferenceTransitionProfile;
} {
  const store = loadTransitionMemoryStore();
  // Replace existing profile with same id, or keep newest 30 profiles
  store.referenceProfiles = [
    profile,
    ...store.referenceProfiles.filter((r) => r.id !== profile.id),
  ].slice(0, 30);
  saveTransitionMemoryStore(store);
  return { store, profile };
}

export function getReferenceProfileById(id: string): ReferenceTransitionProfile | null {
  if (!id) return null;
  const store = loadTransitionMemoryStore();
  return store.referenceProfiles.find((r) => r.id === id) || null;
}

export function deleteReferenceProfile(id: string): TransitionMemoryStore {
  const store = loadTransitionMemoryStore();
  store.referenceProfiles = store.referenceProfiles.filter((r) => r.id !== id);
  saveTransitionMemoryStore(store);
  return store;
}

// ============================================================
// Transition Recipe Memory (Part 8 — Approved User Recipes!)
// CRITICAL INVARIANT: Unapproved AI runs NEVER overwrite approved user recipes.
// ============================================================

export function saveApprovedTransitionRecipe(input: {
  id?: string;
  name: string;
  description?: string;
  tags?: string[];
  originalBlueprint: StructuredTransitionBlueprint;
  userModifiedBlueprint: StructuredTransitionBlueprint;
  sourceReferenceId?: string;
  approvedByUser: boolean;
  callerSource: 'user' | 'ai';
}): {
  ok: boolean;
  recipe?: SavedTransitionRecipe;
  store: TransitionMemoryStore;
  error?: string;
} {
  const store = loadTransitionMemoryStore();
  const now = new Date().toISOString();

  // Strict guard: AI runs are NEVER permitted to overwrite an approved user recipe!
  if (input.id) {
    const existing = store.recipes.find((r) => r.id === input.id);
    if (existing && existing.approvedByUser && input.callerSource === 'ai') {
      return {
        ok: false,
        store,
        error: `Protected recipe "${existing.name}" was approved by the user and cannot be overwritten by an unapproved AI run.`,
      };
    }
  }

  if (input.callerSource === 'ai' && !input.approvedByUser) {
    return {
      ok: false,
      store,
      error: 'Unapproved AI transition runs cannot be persisted into the approved Transition Recipe library.',
    };
  }

  const bp = input.userModifiedBlueprint;
  const effectCombination = bp.effects.filter((e) => e.enabled).map((e) => e.effectId);
  const existingIdx = input.id ? store.recipes.findIndex((r) => r.id === input.id) : -1;

  if (existingIdx >= 0) {
    const prev = store.recipes[existingIdx];
    const updated: SavedTransitionRecipe = {
      ...prev,
      name: input.name.trim().slice(0, 80) || prev.name,
      description: (input.description ?? prev.description).trim().slice(0, 320),
      tags: Array.isArray(input.tags)
        ? input.tags.map((t) => String(t).trim().slice(0, 32)).filter(Boolean).slice(0, 8)
        : prev.tags,
      // Keep originalBlueprint immutable when updating userModifiedBlueprint!
      originalBlueprint: prev.originalBlueprint,
      userModifiedBlueprint: JSON.parse(JSON.stringify(bp)),
      effectCombination,
      animationCurves: {
        masterEasing: bp.easing,
        outgoingEasing: bp.outgoingAnimation.easing,
        incomingEasing: bp.incomingAnimation.easing,
      },
      successfulParameterRanges: {
        durationMin: Math.max(0.14, Number((bp.durationSec * 0.75).toFixed(2))),
        durationMax: Math.min(0.85, Number((bp.durationSec * 1.35).toFixed(2))),
        intensityMin: Math.max(0.2, Number((bp.intensity * 0.7).toFixed(2))),
        intensityMax: Math.min(1.0, Number((bp.intensity * 1.15).toFixed(2))),
      },
      approvedByUser: Boolean(input.approvedByUser),
      sourceReferenceId: input.sourceReferenceId || prev.sourceReferenceId,
      updatedAt: now,
    };
    store.recipes[existingIdx] = updated;
    saveTransitionMemoryStore(store);
    return { ok: true, recipe: updated, store };
  }

  const created: SavedTransitionRecipe = {
    id: `rcp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    name: input.name.trim().slice(0, 80) || bp.name || 'Saved Transition Recipe',
    description: (input.description || `Approved ${bp.transitionType} recipe with ${effectCombination.join(', ') || 'clean blend'}`).trim().slice(0, 320),
    tags: Array.isArray(input.tags)
      ? input.tags.map((t) => String(t).trim().slice(0, 32)).filter(Boolean).slice(0, 8)
      : [bp.transitionType],
    originalBlueprint: JSON.parse(JSON.stringify(input.originalBlueprint)),
    userModifiedBlueprint: JSON.parse(JSON.stringify(bp)),
    effectCombination,
    animationCurves: {
      masterEasing: bp.easing,
      outgoingEasing: bp.outgoingAnimation.easing,
      incomingEasing: bp.incomingAnimation.easing,
    },
    successfulParameterRanges: {
      durationMin: Math.max(0.14, Number((bp.durationSec * 0.75).toFixed(2))),
      durationMax: Math.min(0.85, Number((bp.durationSec * 1.35).toFixed(2))),
      intensityMin: Math.max(0.2, Number((bp.intensity * 0.7).toFixed(2))),
      intensityMax: Math.min(1.0, Number((bp.intensity * 1.15).toFixed(2))),
    },
    approvedByUser: Boolean(input.approvedByUser),
    sourceReferenceId: input.sourceReferenceId,
    usageCount: 0,
    createdAt: now,
    updatedAt: now,
  };

  store.recipes = [created, ...store.recipes].slice(0, 60);
  saveTransitionMemoryStore(store);
  return { ok: true, recipe: created, store };
}

export function getRecipeById(id: string): SavedTransitionRecipe | null {
  if (!id) return null;
  const store = loadTransitionMemoryStore();
  return store.recipes.find((r) => r.id === id) || null;
}

export function deleteTransitionRecipe(id: string): TransitionMemoryStore {
  const store = loadTransitionMemoryStore();
  store.recipes = store.recipes.filter((r) => r.id !== id);
  saveTransitionMemoryStore(store);
  return store;
}

export function incrementRecipeUsage(id: string): void {
  const store = loadTransitionMemoryStore();
  const r = store.recipes.find((x) => x.id === id);
  if (!r) return;
  r.usageCount = (r.usageCount || 0) + 1;
  saveTransitionMemoryStore(store);
}

export function findBestApprovedRecipe(context: {
  preferredType?: TransitionBlueprintId | 'auto';
  guidance?: string;
}): SavedTransitionRecipe | null {
  const store = loadTransitionMemoryStore();
  const approved = store.recipes.filter((r) => r.approvedByUser);
  if (approved.length === 0) return null;

  const q = (context.guidance || '').toLowerCase();
  let best: SavedTransitionRecipe | null = null;
  let bestScore = 0;

  for (const r of approved) {
    let score = 0;
    if (context.preferredType && context.preferredType !== 'auto' && r.userModifiedBlueprint.transitionType === context.preferredType) {
      score += 3;
    }
    if (q) {
      if (r.name.toLowerCase().includes(q) || q.includes(r.name.toLowerCase())) score += 4;
      for (const tag of r.tags) {
        if (q.includes(tag.toLowerCase())) score += 1.5;
      }
      for (const eff of r.effectCombination) {
        if (q.includes(eff.replace(/_/g, ' '))) score += 1.2;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = r;
    }
  }

  return bestScore >= 2 ? best : null;
}
