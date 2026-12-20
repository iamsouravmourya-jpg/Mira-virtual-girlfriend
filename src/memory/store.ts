import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const CATEGORIES = ['profile', 'preferences', 'projects', 'notes'] as const;
export type Category = (typeof CATEGORIES)[number];

export interface Memory {
  id: number;
  category: Category;
  key: string;
  value: string;
  confidence: number;
  updated_at: number;
}

export interface ScoredMemory extends Memory {
  score: number;
}

export interface Episode {
  id: number;
  summary: string;
  created_at: number;
}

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

const STOP = new Set([
  'the', 'a', 'an', 'is', 'am', 'are', 'to', 'of', 'and', 'or', 'in', 'on', 'for', 'my', 'me', 'i', 'you', 'it', 'this', 'that',
  'what', 'how', 'do', 'does', 'can', 'could', 'tell', 'please', 'mera', 'meri', 'mere', 'hai', 'hain', 'ka', 'ki', 'ke', 'ko',
  'se', 'mein', 'aur', 'kya', 'kaun', 'tum', 'tumhe', 'mujhe', 'main', 'ho', 'tha', 'thi', 'bhi', 'nahi', 'yaar',
]);

const words = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const tokenSet = (s: string): Set<string> => new Set(words(s));

const jaccard = (a: Set<string>, b: Set<string>): number => {
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
};

export function normalizeKey(k: string): string {
  const n = k.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  if (!n) throw new Error('empty memory key');
  return n;
}

interface JsonState {
  nextId: number;
  nextEpId: number;
  memories: Memory[];
  episodes: Episode[];
}

const TOOL_CALL_LIKE = /"(?:tool_calls|functionCall|tool_call_id)"\s*:|<tool_call>|```tool/i;

export class MemoryStore {
  private readonly jsonFile: string;
  private jsonState: JsonState;

  constructor(file: string) {
    this.jsonFile = file.replace(/\.db$/i, '.json');
    this.jsonState = { nextId: 1, nextEpId: 1, memories: [], episodes: [] };
    if (existsSync(this.jsonFile)) {
      try {
        this.jsonState = JSON.parse(readFileSync(this.jsonFile, 'utf8')) as JsonState;
      } catch {
        // start fresh if file is corrupt
      }
    }
  }

  private saveJson(): void {
    try {
      mkdirSync(path.dirname(this.jsonFile), { recursive: true });
      writeFileSync(this.jsonFile, JSON.stringify(this.jsonState, null, 2), 'utf8');
    } catch {
      // ignore ephemeral disk write failures
    }
  }

  getByKey(category: Category, key: string): Memory | undefined {
    const nk = normalizeKey(key);
    return this.jsonState.memories.find((m) => m.category === category && m.key === nk);
  }

  /** Dedupe policy: same key+value -> reinforce; same key, new value -> replace unless much less confident;
   *  new key but >=80% token overlap with an existing value in the category -> merge into that row. */
  upsert(i: UpsertInput): UpsertResult {
    const key = normalizeKey(i.key);
    const value = i.value.replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!value) throw new Error('empty memory value');
    // Defense in depth: executable tool-call payloads must never be persisted into memory.json.
    if (TOOL_CALL_LIKE.test(value)) throw new Error('rejected: memory value looks like an executable tool-call payload');
    const conf = Math.min(1, Math.max(0, i.confidence));
    const now = Date.now();

    const cur = this.getByKey(i.category, key);
    if (cur) {
      if (cur.value.toLowerCase() === value.toLowerCase()) {
        cur.confidence = Math.min(1, Math.max(cur.confidence, conf) + 0.03);
        cur.updated_at = now;
        this.saveJson();
        return { action: 'unchanged', memory: cur };
      }
      if (conf + 0.15 < cur.confidence) return { action: 'rejected', memory: cur };
      cur.value = value;
      cur.confidence = conf;
      cur.updated_at = now;
      this.saveJson();
      return { action: 'updated', memory: cur };
    }

    const dup = this.findNearDuplicate(i.category, value);
    if (dup) {
      dup.value = value;
      dup.confidence = Math.max(conf, dup.confidence);
      dup.updated_at = now;
      this.saveJson();
      return { action: 'merged', memory: dup };
    }

    const mem: Memory = { id: this.jsonState.nextId++, category: i.category, key, value, confidence: conf, updated_at: now };
    this.jsonState.memories.push(mem);
    this.saveJson();
    return { action: 'inserted', memory: mem };
  }

  private findNearDuplicate(category: Category, value: string): Memory | undefined {
    const a = tokenSet(value);
    if (a.size < 3) return undefined;
    return this.jsonState.memories
      .filter((m) => m.category === category)
      .find((r) => jaccard(a, tokenSet(r.value)) >= 0.8);
  }

  /** Token-overlap scoring (key weighted 4x) re-ranked by confidence and recency (240-day decay). */
  search(query: string, limit = 6, category?: Category): ScoredMemory[] {
    const qTokens = new Set(words(query).filter((w) => w.length > 1 && !STOP.has(w)));
    if (qTokens.size === 0) return [];
    const now = Date.now();
    return this.jsonState.memories
      .filter((m) => !category || m.category === category)
      .map((m) => {
        const kScore = [...qTokens].filter((t) => m.key.toLowerCase().includes(t)).length * 4;
        const vScore = [...qTokens].filter((t) => m.value.toLowerCase().includes(t)).length;
        const rank = kScore + vScore;
        return { ...m, score: rank * (0.5 + m.confidence) * Math.exp(-((now - m.updated_at) / 86_400_000) / 240) };
      })
      .filter((m) => m.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  list(category?: Category, limit = 50): Memory[] {
    return this.jsonState.memories
      .filter((m) => !category || m.category === category)
      .sort((a, b) => b.updated_at - a.updated_at)
      .slice(0, limit);
  }

  delete(category: Category, key: string): boolean {
    const nk = normalizeKey(key);
    const before = this.jsonState.memories.length;
    this.jsonState.memories = this.jsonState.memories.filter((m) => !(m.category === category && m.key === nk));
    if (this.jsonState.memories.length < before) {
      this.saveJson();
      return true;
    }
    return false;
  }

  addEpisode(summary: string): void {
    // Episodes are conversation summaries; tool-call transcripts are executable replay vectors, so skip them.
    if (TOOL_CALL_LIKE.test(summary)) return;
    this.jsonState.episodes.push({ id: this.jsonState.nextEpId++, summary: summary.slice(0, 280), created_at: Date.now() });
    this.saveJson();
  }

  recentEpisodes(n = 5): Episode[] {
    return [...this.jsonState.episodes].sort((a, b) => b.created_at - a.created_at).slice(0, n);
  }

  /** Stale cleanup: low-confidence rows untouched for 90 days; keep the newest 200 episodes. */
  prune(): void {
    const cutoff = Date.now() - 90 * 86_400_000;
    this.jsonState.memories = this.jsonState.memories.filter((m) => !(m.confidence < 0.35 && m.updated_at < cutoff));
    this.jsonState.episodes = [...this.jsonState.episodes].sort((a, b) => b.created_at - a.created_at).slice(0, 200);
    this.saveJson();
  }

  close(): void {
    // no-op for JSON store
  }
}