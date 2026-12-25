import Database from 'better-sqlite3';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export interface LegacyMemoryJson {
  memories?: { category?: string; key?: string; value?: string; confidence?: number; updated_at?: number }[];
  episodes?: { summary?: string; created_at?: number }[];
}

const SCHEMA_SQL = `
-- LAYER 1: Checkpointed Working Task DAG
CREATE TABLE IF NOT EXISTS dags (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  status TEXT CHECK(status IN ('queued','running','paused','waiting_approval','completed','failed','cancelled')) NOT NULL,
  priority INTEGER NOT NULL DEFAULT 5,
  budget_tokens INTEGER NOT NULL DEFAULT 150000,
  spent_tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dag_nodes (
  id TEXT PRIMARY KEY,
  dag_id TEXT NOT NULL REFERENCES dags(id) ON DELETE CASCADE,
  worker_role TEXT NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  tool_allowlist_json TEXT NOT NULL,
  max_steps INTEGER NOT NULL DEFAULT 10,
  status TEXT CHECK(status IN ('pending','ready','running','waiting_approval','done','failed','skipped')) NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  idempotency_key TEXT NOT NULL,
  checkpoint_json TEXT,
  output_json TEXT,
  error_text TEXT,
  started_at INTEGER,
  finished_at INTEGER
);

CREATE TABLE IF NOT EXISTS dag_edges (
  dag_id TEXT NOT NULL REFERENCES dags(id) ON DELETE CASCADE,
  from_node_id TEXT NOT NULL REFERENCES dag_nodes(id) ON DELETE CASCADE,
  to_node_id TEXT NOT NULL REFERENCES dag_nodes(id) ON DELETE CASCADE,
  PRIMARY KEY (dag_id, from_node_id, to_node_id)
);

-- LAYER 2: Episodic Failure & Selector Memory
CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dag_id TEXT,
  summary TEXT NOT NULL,
  outcome TEXT CHECK(outcome IN ('success','partial','failed','aborted')) NOT NULL DEFAULT 'success',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS failure_lessons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL,
  target_key TEXT NOT NULL,
  error_signature TEXT NOT NULL,
  remediation TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.75,
  hits INTEGER NOT NULL DEFAULT 1,
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS selector_memory (
  app_or_origin TEXT NOT NULL,
  intent_key TEXT NOT NULL,
  strategy TEXT NOT NULL,
  selector_value TEXT NOT NULL,
  success_count INTEGER NOT NULL DEFAULT 1,
  fail_count INTEGER NOT NULL DEFAULT 0,
  last_verified_at INTEGER NOT NULL,
  PRIMARY KEY (app_or_origin, intent_key, strategy, selector_value)
);

-- LAYER 3: Structured User / Project Knowledge Graph + Flat Facts Compatibility
CREATE TABLE IF NOT EXISTS kg_entities (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  canonical_key TEXT UNIQUE NOT NULL,
  attributes_json TEXT NOT NULL DEFAULT '{}',
  confidence REAL NOT NULL DEFAULT 0.9,
  updated_at INTEGER NOT NULL,
  source_url TEXT,
  fetched_at INTEGER,
  ttl_ms INTEGER,
  volatility TEXT
);

CREATE TABLE IF NOT EXISTS kg_relations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  src_id TEXT NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
  relation TEXT NOT NULL,
  dst_id TEXT NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
  weight REAL NOT NULL DEFAULT 1.0,
  updated_at INTEGER NOT NULL,
  UNIQUE (src_id, relation, dst_id)
);

CREATE TABLE IF NOT EXISTS memory_facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  confidence REAL NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (category, key)
);

CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
  fact_id UNINDEXED,
  category,
  key,
  value,
  tokenize='unicode61 tokenchars ''_-.'''
);

CREATE VIRTUAL TABLE IF NOT EXISTS kg_fts USING fts5(
  entity_id UNINDEXED,
  type,
  name,
  attributes,
  tokenize='unicode61 tokenchars ''_-.'''
);

CREATE VIRTUAL TABLE IF NOT EXISTS lessons_fts USING fts5(
  lesson_id UNINDEXED,
  domain,
  target_key,
  error_signature,
  remediation,
  tokenize='unicode61 tokenchars ''_-.'''
);

CREATE TABLE IF NOT EXISTS meta_flags (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const TOOL_CALL_LIKE = /"(?:tool_calls|functionCall|tool_call_id)"\s*:|<tool_call>|```tool/i;

/**
 * Single WAL-mode SQLite 3-Layer Brain database (`ammu_brain.db`).
 * Pure Node + better-sqlite3, zero Electron dependencies.
 */
export class BrainDb {
  readonly sqlite: Database.Database;

  constructor(dbFile: string) {
    if (dbFile !== ':memory:') {
      mkdirSync(path.dirname(dbFile), { recursive: true });
    }
    this.sqlite = new Database(dbFile, { timeout: 5000 });
    this.sqlite.pragma('busy_timeout = 5000');
    this.sqlite.pragma('journal_mode = WAL');
    this.sqlite.pragma('foreign_keys = ON');
    this.sqlite.pragma('synchronous = NORMAL');
    this.sqlite.pragma('cache_size = -16000');
    this.sqlite.pragma('temp_store = MEMORY');
    this.sqlite.exec(SCHEMA_SQL);
    this.ensureColumn('kg_entities', 'source_url', 'TEXT');
    this.ensureColumn('kg_entities', 'fetched_at', 'INTEGER');
    this.ensureColumn('kg_entities', 'ttl_ms', 'INTEGER');
    this.ensureColumn('kg_entities', 'volatility', 'TEXT');
  }

  private ensureColumn(table: string, column: string, sqlType: string): void {
    const cols = this.sqlite.pragma(`table_info(${table})`) as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${sqlType}`);
    }
  }

  checkpoint(mode: 'PASSIVE' | 'TRUNCATE' = 'PASSIVE'): void {
    try {
      this.sqlite.pragma(`wal_checkpoint(${mode})`);
    } catch {
      /* ignore checkpoint contention on shutdown or in-memory DB */
    }
  }

  migrateLegacyMemoryJson(jsonPath: string): { importedFacts: number; importedEpisodes: number } {
    if (!existsSync(jsonPath)) return { importedFacts: 0, importedEpisodes: 0 };
    const flagKey = `migrated:${path.resolve(jsonPath).toLowerCase()}`;
    const already = this.sqlite.prepare('SELECT value FROM meta_flags WHERE key = ?').get(flagKey) as { value: string } | undefined;
    if (already) return { importedFacts: 0, importedEpisodes: 0 };

    let parsed: LegacyMemoryJson;
    try {
      parsed = JSON.parse(readFileSync(jsonPath, 'utf8')) as LegacyMemoryJson;
    } catch {
      return { importedFacts: 0, importedEpisodes: 0 };
    }

    const validCats = new Set(['profile', 'preferences', 'projects', 'notes']);
    let importedFacts = 0;
    let importedEpisodes = 0;

    const insFact = this.sqlite.prepare(
      `INSERT INTO memory_facts(category, key, value, confidence, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(category, key) DO UPDATE SET
         value = excluded.value,
         confidence = MAX(memory_facts.confidence, excluded.confidence),
         updated_at = MAX(memory_facts.updated_at, excluded.updated_at)`,
    );
    const getFactId = this.sqlite.prepare('SELECT id FROM memory_facts WHERE category = ? AND key = ?');
    const delFts = this.sqlite.prepare('DELETE FROM facts_fts WHERE fact_id = ?');
    const insFts = this.sqlite.prepare('INSERT INTO facts_fts(fact_id, category, key, value) VALUES (?, ?, ?, ?)');
    const insEp = this.sqlite.prepare('INSERT INTO episodes(dag_id, summary, outcome, created_at) VALUES (NULL, ?, ?, ?)');
    const setFlag = this.sqlite.prepare('INSERT OR REPLACE INTO meta_flags(key, value) VALUES (?, ?)');

    const tx = this.sqlite.transaction(() => {
      for (const m of parsed.memories ?? []) {
        const rawCat = String(m.category ?? 'notes').toLowerCase();
        const cat = validCats.has(rawCat) ? rawCat : 'notes';
        const key = String(m.key ?? '').trim();
        const val = String(m.value ?? '').trim();
        if (!key || !val || TOOL_CALL_LIKE.test(val)) continue;
        insFact.run(cat, key, val, Math.min(1, Math.max(0, Number(m.confidence ?? 0.8))), Number(m.updated_at ?? Date.now()));
        const row = getFactId.get(cat, key) as { id: number } | undefined;
        if (row) {
          delFts.run(row.id);
          insFts.run(row.id, cat, key, val);
        }
        importedFacts++;
      }
      for (const ep of parsed.episodes ?? []) {
        const s = String(ep.summary ?? '').trim();
        if (!s || TOOL_CALL_LIKE.test(s)) continue;
        insEp.run(s.slice(0, 280), 'success', Number(ep.created_at ?? Date.now()));
        importedEpisodes++;
      }
      setFlag.run(flagKey, String(Date.now()));
    });
    tx();
    return { importedFacts, importedEpisodes };
  }

  close(): void {
    this.checkpoint('PASSIVE');
    this.sqlite.close();
  }
}
