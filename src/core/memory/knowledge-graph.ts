import { randomUUID } from 'node:crypto';
import type { BrainDb } from './db';

export const FACT_CATEGORIES = ['profile', 'preferences', 'projects', 'notes'] as const;
export type FactCategory = (typeof FACT_CATEGORIES)[number];

export interface FactRecord {
  id: number;
  category: FactCategory;
  key: string;
  value: string;
  confidence: number;
  updated_at: number;
}

export interface ScoredFact extends FactRecord {
  score: number;
}

export interface KgEntity {
  id: string;
  type: string;
  name: string;
  canonicalKey: string;
  attributes: Record<string, unknown>;
  confidence: number;
  updatedAt: number;
  sourceUrl?: string | null;
  fetchedAt?: number | null;
  ttlMs?: number | null;
  volatility?: 'static' | 'live' | null;
}

const TOOL_CALL_LIKE = /"(?:tool_calls|functionCall|tool_call_id)"\s*:|<tool_call>|```tool/i;

export function normalizeFactKey(k: string): string {
  const n = k.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  if (!n) throw new Error('empty memory key');
  return n;
}

/**
 * Layer 3: Structured User / Project Knowledge Graph + FTS5 semantic fact store.
 */
export class KnowledgeGraph {
  constructor(private readonly brain: BrainDb) {}

  upsertFact(input: {
    category: FactCategory;
    key: string;
    value: string;
    confidence: number;
  }): { action: 'inserted' | 'updated' | 'unchanged' | 'rejected'; memory: FactRecord } {
    const key = normalizeFactKey(input.key);
    const value = input.value.replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!value) throw new Error('empty memory value');
    if (TOOL_CALL_LIKE.test(value)) {
      throw new Error('rejected: memory value looks like an executable tool-call payload');
    }
    const conf = Math.min(1, Math.max(0, input.confidence));
    const now = Date.now();
    const db = this.brain.sqlite;

    const existing = db
      .prepare('SELECT * FROM memory_facts WHERE category = ? AND key = ?')
      .get(input.category, key) as FactRecord | undefined;

    if (existing) {
      if (existing.value.toLowerCase() === value.toLowerCase()) {
        const nextConf = Math.min(1, Math.max(existing.confidence, conf) + 0.03);
        db.prepare('UPDATE memory_facts SET confidence = ?, updated_at = ? WHERE id = ?').run(nextConf, now, existing.id);
        return { action: 'unchanged', memory: { ...existing, confidence: nextConf, updated_at: now } };
      }
      if (conf + 0.15 < existing.confidence) {
        return { action: 'rejected', memory: existing };
      }
      db.prepare('UPDATE memory_facts SET value = ?, confidence = ?, updated_at = ? WHERE id = ?').run(value, conf, now, existing.id);
      db.prepare('DELETE FROM facts_fts WHERE fact_id = ?').run(existing.id);
      db.prepare('INSERT INTO facts_fts(fact_id, category, key, value) VALUES (?, ?, ?, ?)').run(existing.id, input.category, key, value);
      return { action: 'updated', memory: { ...existing, value, confidence: conf, updated_at: now } };
    }

    const res = db
      .prepare('INSERT INTO memory_facts(category, key, value, confidence, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(input.category, key, value, conf, now);
    const id = Number(res.lastInsertRowid);
    db.prepare('INSERT INTO facts_fts(fact_id, category, key, value) VALUES (?, ?, ?, ?)').run(id, input.category, key, value);

    // Mirror into Layer 3 Knowledge Graph entity for graph traversal
    if (input.category === 'projects' || input.category === 'profile') {
      this.upsertEntity({
        type: input.category === 'projects' ? 'project' : 'person_attr',
        name: `${key}: ${value}`.slice(0, 80),
        canonicalKey: `${input.category}:${key}`,
        attributes: { value, category: input.category },
        confidence: conf,
      });
    }

    return {
      action: 'inserted',
      memory: { id, category: input.category, key, value, confidence: conf, updated_at: now },
    };
  }

  searchFacts(query: string, limit = 6, category?: FactCategory): ScoredFact[] {
    const tokens = query
      .trim()
      .match(/[\p{L}\p{N}_.-]{2,}/gu)
      ?.map((t) => `"${t.replace(/"/g, '')}"*`) ?? [];
    if (!tokens.length) return [];

    const db = this.brain.sqlite;
    const ftsQuery = tokens.join(' OR ');
    const now = Date.now();
    try {
      const sql = category
        ? `SELECT mf.*, bm25(facts_fts, 1.0, 4.0, 2.0) AS rank
           FROM facts_fts
           JOIN memory_facts mf ON mf.id = facts_fts.fact_id
           WHERE facts_fts MATCH ? AND mf.category = ?
           ORDER BY rank LIMIT ?`
        : `SELECT mf.*, bm25(facts_fts, 1.0, 4.0, 2.0) AS rank
           FROM facts_fts
           JOIN memory_facts mf ON mf.id = facts_fts.fact_id
           WHERE facts_fts MATCH ?
           ORDER BY rank LIMIT ?`;
      const rows = (category
        ? db.prepare(sql).all(ftsQuery, category, limit)
        : db.prepare(sql).all(ftsQuery, limit)) as (FactRecord & { rank: number })[];

      return rows.map((r) => {
        const decay = Math.exp(-((now - r.updated_at) / 86_400_000) / 240);
        return {
          id: r.id,
          category: r.category,
          key: r.key,
          value: r.value,
          confidence: r.confidence,
          updated_at: r.updated_at,
          score: (Math.abs(r.rank) + 0.1) * (0.5 + r.confidence) * decay,
        };
      });
    } catch {
      return [];
    }
  }

  listFacts(category?: FactCategory, limit = 50): FactRecord[] {
    const db = this.brain.sqlite;
    if (category) {
      return db
        .prepare('SELECT * FROM memory_facts WHERE category = ? ORDER BY updated_at DESC LIMIT ?')
        .all(category, limit) as FactRecord[];
    }
    return db.prepare('SELECT * FROM memory_facts ORDER BY updated_at DESC LIMIT ?').all(limit) as FactRecord[];
  }

  deleteFact(category: FactCategory, key: string): boolean {
    const nk = normalizeFactKey(key);
    const db = this.brain.sqlite;
    const row = db
      .prepare('SELECT id FROM memory_facts WHERE category = ? AND key = ?')
      .get(category, nk) as { id: number } | undefined;
    if (!row) return false;
    db.prepare('DELETE FROM facts_fts WHERE fact_id = ?').run(row.id);
    db.prepare('DELETE FROM memory_facts WHERE id = ?').run(row.id);
    return true;
  }

  upsertEntity(input: {
    type: string;
    name: string;
    canonicalKey: string;
    attributes?: Record<string, unknown>;
    confidence?: number;
  }): KgEntity {
    const db = this.brain.sqlite;
    const now = Date.now();
    const attrsJson = JSON.stringify(input.attributes ?? {});
    const existing = db
      .prepare('SELECT id FROM kg_entities WHERE canonical_key = ?')
      .get(input.canonicalKey) as { id: string } | undefined;
    const id = existing?.id ?? randomUUID();

    db.prepare(
      `INSERT INTO kg_entities(id, type, name, canonical_key, attributes_json, confidence, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(canonical_key) DO UPDATE SET
         type = excluded.type,
         name = excluded.name,
         attributes_json = excluded.attributes_json,
         confidence = excluded.confidence,
         updated_at = excluded.updated_at`,
    ).run(id, input.type, input.name, input.canonicalKey, attrsJson, input.confidence ?? 0.9, now);

    db.prepare('DELETE FROM kg_fts WHERE entity_id = ?').run(id);
    db.prepare('INSERT INTO kg_fts(entity_id, type, name, attributes) VALUES (?, ?, ?, ?)').run(
      id,
      input.type,
      input.name,
      attrsJson,
    );

    return {
      id,
      type: input.type,
      name: input.name,
      canonicalKey: input.canonicalKey,
      attributes: input.attributes ?? {},
      confidence: input.confidence ?? 0.9,
      updatedAt: now,
    };
  }

  link(srcCanonicalKey: string, relation: string, dstCanonicalKey: string, weight = 1.0): boolean {
    const db = this.brain.sqlite;
    const src = db.prepare('SELECT id FROM kg_entities WHERE canonical_key = ?').get(srcCanonicalKey) as { id: string } | undefined;
    const dst = db.prepare('SELECT id FROM kg_entities WHERE canonical_key = ?').get(dstCanonicalKey) as { id: string } | undefined;
    if (!src || !dst) return false;
    db.prepare(
      `INSERT INTO kg_relations(src_id, relation, dst_id, weight, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(src_id, relation, dst_id) DO UPDATE SET weight = excluded.weight, updated_at = excluded.updated_at`,
    ).run(src.id, relation, dst.id, weight, Date.now());
    return true;
  }

  searchGraph(query: string, limit = 5): { entity: KgEntity; relations: { relation: string; targetName: string }[] }[] {
    const tokens = query
      .trim()
      .match(/[\p{L}\p{N}_.-]{2,}/gu)
      ?.map((t) => `"${t.replace(/"/g, '')}"*`) ?? [];
    if (!tokens.length) return [];
    const db = this.brain.sqlite;
    try {
      const rows = db
        .prepare(
          `SELECT e.* FROM kg_fts
           JOIN kg_entities e ON e.id = kg_fts.entity_id
           WHERE kg_fts MATCH ?
           ORDER BY bm25(kg_fts) LIMIT ?`,
        )
        .all(tokens.join(' OR '), limit) as {
        id: string;
        type: string;
        name: string;
        canonical_key: string;
        attributes_json: string;
        confidence: number;
        updated_at: number;
      }[];

      const relStmt = db.prepare(
        `SELECT r.relation, e2.name AS target_name
         FROM kg_relations r JOIN kg_entities e2 ON e2.id = r.dst_id
         WHERE r.src_id = ? LIMIT 6`,
      );
      return rows.map((r) => {
        const rels = relStmt.all(r.id) as { relation: string; target_name: string }[];
        return {
          entity: {
            id: r.id,
            type: r.type,
            name: r.name,
            canonicalKey: r.canonical_key,
            attributes: JSON.parse(r.attributes_json || '{}') as Record<string, unknown>,
            confidence: r.confidence,
            updatedAt: r.updated_at,
          },
          relations: rels.map((x) => ({ relation: x.relation, targetName: x.target_name })),
        };
      });
    } catch {
      return [];
    }
  }

  upsertExternalFact(input: {
    canonicalKey: string;
    type: string;
    name: string;
    sourceUrl: string;
    volatility: 'static' | 'live';
    ttlMs: number;
    fetchedAt?: number;
    attributes?: Record<string, unknown>;
    confidence?: number;
  }): KgEntity {
    const db = this.brain.sqlite;
    const now = input.fetchedAt ?? Date.now();
    const attrsJson = JSON.stringify(input.attributes ?? {});
    const existing = db
      .prepare('SELECT id FROM kg_entities WHERE canonical_key = ?')
      .get(input.canonicalKey) as { id: string } | undefined;
    const id = existing?.id ?? randomUUID();

    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO kg_entities(id, type, name, canonical_key, attributes_json, confidence, updated_at, source_url, fetched_at, ttl_ms, volatility)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(canonical_key) DO UPDATE SET
           type = excluded.type,
           name = excluded.name,
           attributes_json = excluded.attributes_json,
           confidence = excluded.confidence,
           updated_at = excluded.updated_at,
           source_url = excluded.source_url,
           fetched_at = excluded.fetched_at,
           ttl_ms = excluded.ttl_ms,
           volatility = excluded.volatility`,
      ).run(
        id,
        input.type,
        input.name,
        input.canonicalKey,
        attrsJson,
        input.confidence ?? 0.85,
        now,
        input.sourceUrl,
        now,
        input.ttlMs,
        input.volatility,
      );
      db.prepare('DELETE FROM kg_fts WHERE entity_id = ?').run(id);
      db.prepare('INSERT INTO kg_fts(entity_id, type, name, attributes) VALUES (?, ?, ?, ?)').run(
        id,
        input.type,
        input.name,
        attrsJson,
      );
    });
    tx();

    return {
      id,
      type: input.type,
      name: input.name,
      canonicalKey: input.canonicalKey,
      attributes: input.attributes ?? {},
      confidence: input.confidence ?? 0.85,
      updatedAt: now,
      sourceUrl: input.sourceUrl,
      fetchedAt: now,
      ttlMs: input.ttlMs,
      volatility: input.volatility,
    };
  }

  findFreshExternalFact(canonicalKey: string, now = Date.now()): KgEntity | null {
    const row = this.brain.sqlite
      .prepare('SELECT * FROM kg_entities WHERE canonical_key = ?')
      .get(canonicalKey) as
      | {
          id: string;
          type: string;
          name: string;
          canonical_key: string;
          attributes_json: string;
          confidence: number;
          updated_at: number;
          source_url: string | null;
          fetched_at: number | null;
          ttl_ms: number | null;
          volatility: 'static' | 'live' | null;
        }
      | undefined;
    if (!row) return null;
    const fetchedAt = row.fetched_at ?? row.updated_at;
    const ttlMs = row.ttl_ms ?? 0;
    if (ttlMs > 0 && now - fetchedAt > ttlMs) return null;
    try {
      return {
        id: row.id,
        type: row.type,
        name: row.name,
        canonicalKey: row.canonical_key,
        attributes: JSON.parse(row.attributes_json || '{}') as Record<string, unknown>,
        confidence: row.confidence,
        updatedAt: row.updated_at,
        sourceUrl: row.source_url,
        fetchedAt,
        ttlMs,
        volatility: row.volatility,
      };
    } catch {
      return null;
    }
  }

  prune(): void {
    const now = Date.now();
    const cutoff = now - 90 * 86_400_000;
    const db = this.brain.sqlite;
    const stale = db
      .prepare('SELECT id FROM memory_facts WHERE confidence < 0.35 AND updated_at < ?')
      .all(cutoff) as { id: number }[];
    for (const s of stale) {
      db.prepare('DELETE FROM facts_fts WHERE fact_id = ?').run(s.id);
      db.prepare('DELETE FROM memory_facts WHERE id = ?').run(s.id);
    }
    const expiredExt = db
      .prepare('SELECT id FROM kg_entities WHERE ttl_ms IS NOT NULL AND fetched_at IS NOT NULL AND (fetched_at + ttl_ms) < ?')
      .all(now - 24 * 60 * 60_000) as { id: string }[];
    for (const e of expiredExt) {
      db.prepare('DELETE FROM kg_fts WHERE entity_id = ?').run(e.id);
      db.prepare('DELETE FROM kg_entities WHERE id = ?').run(e.id);
    }
  }
}
