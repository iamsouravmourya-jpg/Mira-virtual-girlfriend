import path from 'node:path';
import { BrainDb } from '../core/memory/db';
import { FailureMemory, type EpisodeRecord } from '../core/memory/failure-memory';
import {
  FACT_CATEGORIES,
  KnowledgeGraph,
  normalizeFactKey,
  type FactCategory,
  type FactRecord,
  type ScoredFact,
} from '../core/memory/knowledge-graph';

export const CATEGORIES = FACT_CATEGORIES;
export type Category = FactCategory;
export type Memory = FactRecord;
export type ScoredMemory = ScoredFact;
export type Episode = { id: number; summary: string; created_at: number };

export const normalizeKey = normalizeFactKey;

export interface UpsertInput {
  category: Category;
  key: string;
  value: string;
  confidence: number;
}

export interface UpsertResult {
  action: 'inserted' | 'updated' | 'merged' | 'unchanged' | 'rejected';
  memory: Memory;
}

/**
 * Persistent 3-Layer SQLite MemoryStore adapter backed by BrainDb (`ammu_brain.db`).
 * Automatically imports any legacy `memory.json` once on startup.
 */
export class MemoryStore {
  readonly brain: BrainDb;
  readonly kg: KnowledgeGraph;
  readonly failure: FailureMemory;

  constructor(dbPath: string, legacyJsonPaths: string[] = []) {
    const resolvedDb = dbPath.endsWith('.json') ? dbPath.replace(/\.json$/i, '.db') : dbPath;
    this.brain = new BrainDb(resolvedDb);
    this.kg = new KnowledgeGraph(this.brain);
    this.failure = new FailureMemory(this.brain);

    const candidateJsons = new Set<string>([
      ...legacyJsonPaths,
      resolvedDb.replace(/\.db$/i, '.json'),
      path.join(path.dirname(resolvedDb), 'memory.json'),
    ]);
    for (const jsonFile of candidateJsons) {
      this.brain.migrateLegacyMemoryJson(jsonFile);
    }
  }

  getByKey(category: Category, key: string): Memory | undefined {
    const nk = normalizeKey(key);
    return this.kg.listFacts(category, 200).find((f) => f.key === nk);
  }

  upsert(i: UpsertInput): UpsertResult {
    return this.kg.upsertFact(i);
  }

  search(query: string, limit = 6, category?: Category): ScoredMemory[] {
    return this.kg.searchFacts(query, limit, category);
  }

  list(category?: Category, limit = 50): Memory[] {
    return this.kg.listFacts(category, limit);
  }

  delete(category: Category, key: string): boolean {
    return this.kg.deleteFact(category, key);
  }

  addEpisode(summary: string, outcome: EpisodeRecord['outcome'] = 'success', dagId?: string): void {
    this.failure.recordEpisode(summary, outcome, dagId);
  }

  recentEpisodes(n = 5): Episode[] {
    return this.failure.recentEpisodes(n).map((e) => ({
      id: e.id,
      summary: e.summary,
      created_at: e.created_at,
    }));
  }

  prune(): void {
    this.kg.prune();
    this.failure.prune(250);
  }

  close(): void {
    this.brain.close();
  }
}