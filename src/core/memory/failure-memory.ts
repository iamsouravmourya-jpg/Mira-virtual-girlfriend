import type { BrainDb } from './db';

export interface EpisodeRecord {
  id: number;
  dag_id: string | null;
  summary: string;
  outcome: 'success' | 'partial' | 'failed' | 'aborted';
  created_at: number;
}

export interface FailureLesson {
  id: number;
  domain: string;
  targetKey: string;
  errorSignature: string;
  remediation: string;
  confidence: number;
  hits: number;
  lastSeenAt: number;
}

export interface SelectorRecord {
  appOrOrigin: string;
  intentKey: string;
  strategy: string;
  selectorValue: string;
  successCount: number;
  failCount: number;
  lastVerifiedAt: number;
}

const TOOL_CALL_LIKE = /"(?:tool_calls|functionCall|tool_call_id)"\s*:|<tool_call>|```tool/i;

/**
 * Layer 2: Episodic Failure & Selector Memory.
 * Remembers why UI/browser/tool steps failed and ranks working UIA/DOM selectors by historical reliability.
 */
export class FailureMemory {
  constructor(private readonly brain: BrainDb) {}

  recordEpisode(summary: string, outcome: EpisodeRecord['outcome'] = 'success', dagId?: string): void {
    const clean = summary.trim();
    if (!clean || TOOL_CALL_LIKE.test(clean)) return;
    this.brain.sqlite
      .prepare('INSERT INTO episodes(dag_id, summary, outcome, created_at) VALUES (?, ?, ?, ?)')
      .run(dagId ?? null, clean.slice(0, 280), outcome, Date.now());
  }

  recentEpisodes(n = 10): EpisodeRecord[] {
    return this.brain.sqlite
      .prepare('SELECT * FROM episodes ORDER BY created_at DESC LIMIT ?')
      .all(n) as EpisodeRecord[];
  }

  recordLesson(input: {
    domain: string;
    targetKey: string;
    errorSignature: string;
    remediation: string;
    confidence?: number;
  }): void {
    const db = this.brain.sqlite;
    const now = Date.now();
    const sig = input.errorSignature.slice(0, 200);
    const existing = db
      .prepare('SELECT id, hits FROM failure_lessons WHERE domain = ? AND target_key = ? AND error_signature = ?')
      .get(input.domain, input.targetKey, sig) as { id: number; hits: number } | undefined;

    if (existing) {
      db.prepare('UPDATE failure_lessons SET remediation = ?, hits = ?, last_seen_at = ? WHERE id = ?').run(
        input.remediation.slice(0, 300),
        existing.hits + 1,
        now,
        existing.id,
      );
      db.prepare('DELETE FROM lessons_fts WHERE lesson_id = ?').run(existing.id);
      db.prepare(
        'INSERT INTO lessons_fts(lesson_id, domain, target_key, error_signature, remediation) VALUES (?, ?, ?, ?, ?)',
      ).run(existing.id, input.domain, input.targetKey, sig, input.remediation.slice(0, 300));
      return;
    }

    const res = db
      .prepare(
        'INSERT INTO failure_lessons(domain, target_key, error_signature, remediation, confidence, hits, last_seen_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
      )
      .run(input.domain, input.targetKey, sig, input.remediation.slice(0, 300), input.confidence ?? 0.8, now);
    const id = Number(res.lastInsertRowid);
    db.prepare(
      'INSERT INTO lessons_fts(lesson_id, domain, target_key, error_signature, remediation) VALUES (?, ?, ?, ?, ?)',
    ).run(id, input.domain, input.targetKey, sig, input.remediation.slice(0, 300));
  }

  findLessons(query: string, limit = 5): FailureLesson[] {
    const tokens = query
      .trim()
      .match(/[\p{L}\p{N}_.-]{2,}/gu)
      ?.map((t) => `"${t.replace(/"/g, '')}"*`) ?? [];
    if (!tokens.length) return [];
    try {
      const rows = this.brain.sqlite
        .prepare(
          `SELECT fl.* FROM lessons_fts
           JOIN failure_lessons fl ON fl.id = lessons_fts.lesson_id
           WHERE lessons_fts MATCH ?
           ORDER BY bm25(lessons_fts) LIMIT ?`,
        )
        .all(tokens.join(' OR '), limit) as {
        id: number;
        domain: string;
        target_key: string;
        error_signature: string;
        remediation: string;
        confidence: number;
        hits: number;
        last_seen_at: number;
      }[];
      return rows.map((r) => ({
        id: r.id,
        domain: r.domain,
        targetKey: r.target_key,
        errorSignature: r.error_signature,
        remediation: r.remediation,
        confidence: r.confidence,
        hits: r.hits,
        lastSeenAt: r.last_seen_at,
      }));
    } catch {
      return [];
    }
  }

  recordSelectorOutcome(input: {
    appOrOrigin: string;
    intentKey: string;
    strategy: string;
    selectorValue: string;
    success: boolean;
  }): void {
    const now = Date.now();
    this.brain.sqlite
      .prepare(
        `INSERT INTO selector_memory(app_or_origin, intent_key, strategy, selector_value, success_count, fail_count, last_verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(app_or_origin, intent_key, strategy, selector_value) DO UPDATE SET
           success_count = selector_memory.success_count + ?,
           fail_count = selector_memory.fail_count + ?,
           last_verified_at = excluded.last_verified_at`,
      )
      .run(
        input.appOrOrigin,
        input.intentKey,
        input.strategy,
        input.selectorValue,
        input.success ? 1 : 0,
        input.success ? 0 : 1,
        now,
        input.success ? 1 : 0,
        input.success ? 0 : 1,
      );
  }

  bestSelectors(appOrOrigin: string, intentKey: string, limit = 6): SelectorRecord[] {
    const rows = this.brain.sqlite
      .prepare(
        `SELECT * FROM selector_memory
         WHERE app_or_origin = ? AND intent_key = ?
         ORDER BY (success_count - fail_count * 2) DESC, last_verified_at DESC
         LIMIT ?`,
      )
      .all(appOrOrigin, intentKey, limit) as {
      app_or_origin: string;
      intent_key: string;
      strategy: string;
      selector_value: string;
      success_count: number;
      fail_count: number;
      last_verified_at: number;
    }[];
    return rows.map((r) => ({
      appOrOrigin: r.app_or_origin,
      intentKey: r.intent_key,
      strategy: r.strategy,
      selectorValue: r.selector_value,
      successCount: r.success_count,
      failCount: r.fail_count,
      lastVerifiedAt: r.last_verified_at,
    }));
  }

  prune(maxEpisodes = 250): void {
    this.brain.sqlite
      .prepare(
        `DELETE FROM episodes WHERE id NOT IN (SELECT id FROM episodes ORDER BY created_at DESC LIMIT ?)`,
      )
      .run(maxEpisodes);
  }
}
