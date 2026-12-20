"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.MemoryStore = exports.CATEGORIES = void 0;
exports.normalizeKey = normalizeKey;
const better_sqlite3_1 = __importDefault(require("better-sqlite3"));
const node_fs_1 = require("node:fs");
exports.CATEGORIES = ['profile', 'preferences', 'projects', 'notes'];
const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  category    TEXT    NOT NULL CHECK (category IN ('profile','preferences','projects','notes')),
  key         TEXT    NOT NULL,
  value       TEXT    NOT NULL,
  confidence  REAL    NOT NULL DEFAULT 0.7 CHECK (confidence BETWEEN 0 AND 1),
  updated_at  INTEGER NOT NULL,
  UNIQUE (category, key)
);
CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated_at DESC);
CREATE TABLE IF NOT EXISTS episodes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  summary    TEXT    NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  key, value, content='memories', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, key, value) VALUES (new.id, new.key, new.value);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, key, value) VALUES ('delete', old.id, old.key, old.value);
END;
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, key, value) VALUES ('delete', old.id, old.key, old.value);
  INSERT INTO memories_fts(rowid, key, value) VALUES (new.id, new.key, new.value);
END;`;
const STOP = new Set([
    'the', 'a', 'an', 'is', 'am', 'are', 'to', 'of', 'and', 'or', 'in', 'on', 'for', 'my', 'me', 'i', 'you', 'it', 'this', 'that',
    'what', 'how', 'do', 'does', 'can', 'could', 'tell', 'please', 'mera', 'meri', 'mere', 'hai', 'hain', 'ka', 'ki', 'ke', 'ko',
    'se', 'mein', 'aur', 'kya', 'kaun', 'tum', 'tumhe', 'mujhe', 'main', 'ho', 'tha', 'thi', 'bhi', 'nahi', 'yaar',
]);
const words = (s) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const tokenSet = (s) => new Set(words(s));
const jaccard = (a, b) => {
    let inter = 0;
    for (const t of a)
        if (b.has(t))
            inter++;
    const union = a.size + b.size - inter;
    return union === 0 ? 0 : inter / union;
};
function normalizeKey(k) {
    const n = k.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 48);
    if (!n)
        throw new Error('empty memory key');
    return n;
}
function ftsQuery(q) {
    const t = [...new Set(words(q).filter((w) => w.length > 1 && !STOP.has(w)))].slice(0, 12);
    return t.map((w) => `"${w}"*`).join(' OR ');
}
class MemoryStore {
    db;
    jsonFile;
    jsonState;
    constructor(file) {
        this.jsonFile = file.replace(/\.db$/i, '.json');
        this.jsonState = { nextId: 1, nextEpId: 1, memories: [], episodes: [] };
        try {
            const db = new better_sqlite3_1.default(file);
            db.pragma('journal_mode = WAL');
            db.pragma('synchronous = NORMAL');
            db.exec(SCHEMA);
            this.db = db;
        }
        catch (err) {
            console.warn(`[mira] SQLite unavailable (${err instanceof Error ? err.message : String(err)}); using JSON memory store.`);
            this.db = null;
            if ((0, node_fs_1.existsSync)(this.jsonFile)) {
                try {
                    this.jsonState = JSON.parse((0, node_fs_1.readFileSync)(this.jsonFile, 'utf8'));
                }
                catch {
                    // start fresh if corrupt
                }
            }
        }
    }
    saveJson() {
        try {
            (0, node_fs_1.writeFileSync)(this.jsonFile, JSON.stringify(this.jsonState, null, 2), 'utf8');
        }
        catch {
            // ignore write errors
        }
    }
    getByKey(category, key) {
        const nk = normalizeKey(key);
        if (!this.db)
            return this.jsonState.memories.find((m) => m.category === category && m.key === nk);
        return this.db
            .prepare('SELECT * FROM memories WHERE category = ? AND key = ?')
            .get(category, nk);
    }
    getById(id) {
        if (!this.db) {
            const m = this.jsonState.memories.find((x) => x.id === id);
            if (!m)
                throw new Error(`memory ${id} vanished`);
            return m;
        }
        const m = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
        if (!m)
            throw new Error(`memory ${id} vanished`);
        return m;
    }
    /** Dedupe policy: same key+value -> reinforce; same key, new value -> replace unless much less confident;
     *  new key but >=80% token overlap with an existing value in the category -> merge into that row. */
    upsert(i) {
        const key = normalizeKey(i.key);
        const value = i.value.replace(/\s+/g, ' ').trim().slice(0, 500);
        if (!value)
            throw new Error('empty memory value');
        const conf = Math.min(1, Math.max(0, i.confidence));
        const now = Date.now();
        if (!this.db) {
            const cur = this.getByKey(i.category, key);
            if (cur) {
                if (cur.value.toLowerCase() === value.toLowerCase()) {
                    cur.confidence = Math.min(1, Math.max(cur.confidence, conf) + 0.03);
                    cur.updated_at = now;
                    this.saveJson();
                    return { action: 'unchanged', memory: cur };
                }
                if (conf + 0.15 < cur.confidence)
                    return { action: 'rejected', memory: cur };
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
            const mem = { id: this.jsonState.nextId++, category: i.category, key, value, confidence: conf, updated_at: now };
            this.jsonState.memories.push(mem);
            this.saveJson();
            return { action: 'inserted', memory: mem };
        }
        return this.db.transaction(() => {
            const cur = this.getByKey(i.category, key);
            if (cur) {
                if (cur.value.toLowerCase() === value.toLowerCase()) {
                    return this.update(cur.id, cur.value, Math.min(1, Math.max(cur.confidence, conf) + 0.03), now, 'unchanged');
                }
                if (conf + 0.15 < cur.confidence) {
                    return { action: 'rejected', memory: cur };
                }
                return this.update(cur.id, value, conf, now, 'updated');
            }
            const dup = this.findNearDuplicate(i.category, value);
            if (dup) {
                return this.update(dup.id, value, Math.max(conf, dup.confidence), now, 'merged');
            }
            const info = this.db
                .prepare('INSERT INTO memories (category, key, value, confidence, updated_at) VALUES (?, ?, ?, ?, ?)')
                .run(i.category, key, value, conf, now);
            return { action: 'inserted', memory: this.getById(Number(info.lastInsertRowid)) };
        })();
    }
    update(id, value, conf, now, action) {
        this.db.prepare('UPDATE memories SET value = ?, confidence = ?, updated_at = ? WHERE id = ?').run(value, conf, now, id);
        return { action, memory: this.getById(id) };
    }
    findNearDuplicate(category, value) {
        const a = tokenSet(value);
        if (a.size < 3)
            return undefined;
        const rows = this.db
            ? this.db
                .prepare('SELECT * FROM memories WHERE category = ? ORDER BY updated_at DESC LIMIT 300')
                .all(category)
            : this.jsonState.memories.filter((m) => m.category === category);
        return rows.find((r) => jaccard(a, tokenSet(r.value)) >= 0.8);
    }
    /** FTS5 BM25 (key weighted 4x) re-ranked by confidence and recency (240-day decay). */
    search(query, limit = 6, category) {
        if (!this.db) {
            const qTokens = new Set(words(query).filter((w) => w.length > 1 && !STOP.has(w)));
            if (qTokens.size === 0)
                return [];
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
        const q = ftsQuery(query);
        if (!q)
            return [];
        const rows = this.db
            .prepare(`SELECT m.id, m.category, m.key, m.value, m.confidence, m.updated_at, bm25(memories_fts, 4.0, 1.0) AS rank
           FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid
          WHERE memories_fts MATCH ? ORDER BY rank LIMIT ?`)
            .all(q, limit * 4);
        const now = Date.now();
        return rows
            .filter((r) => !category || r.category === category)
            .map(({ rank, ...m }) => ({
            ...m,
            score: -rank * (0.5 + m.confidence) * Math.exp(-((now - m.updated_at) / 86_400_000) / 240),
        }))
            .sort((a, b) => b.score - a.score)
            .slice(0, limit);
    }
    list(category, limit = 50) {
        if (!this.db) {
            return this.jsonState.memories
                .filter((m) => !category || m.category === category)
                .sort((a, b) => b.updated_at - a.updated_at)
                .slice(0, limit);
        }
        return category
            ? this.db
                .prepare('SELECT * FROM memories WHERE category = ? ORDER BY updated_at DESC LIMIT ?')
                .all(category, limit)
            : this.db.prepare('SELECT * FROM memories ORDER BY updated_at DESC LIMIT ?').all(limit);
    }
    delete(category, key) {
        const nk = normalizeKey(key);
        if (!this.db) {
            const before = this.jsonState.memories.length;
            this.jsonState.memories = this.jsonState.memories.filter((m) => !(m.category === category && m.key === nk));
            if (this.jsonState.memories.length < before) {
                this.saveJson();
                return true;
            }
            return false;
        }
        return this.db.prepare('DELETE FROM memories WHERE category = ? AND key = ?').run(category, nk).changes > 0;
    }
    addEpisode(summary) {
        if (!this.db) {
            this.jsonState.episodes.push({ id: this.jsonState.nextEpId++, summary: summary.slice(0, 280), created_at: Date.now() });
            this.saveJson();
            return;
        }
        this.db.prepare('INSERT INTO episodes (summary, created_at) VALUES (?, ?)').run(summary.slice(0, 280), Date.now());
    }
    recentEpisodes(n = 5) {
        if (!this.db) {
            return [...this.jsonState.episodes].sort((a, b) => b.created_at - a.created_at).slice(0, n);
        }
        return this.db.prepare('SELECT * FROM episodes ORDER BY created_at DESC LIMIT ?').all(n);
    }
    /** Stale cleanup: low-confidence rows untouched for 90 days; keep the newest 200 episodes. */
    prune() {
        if (!this.db) {
            const cutoff = Date.now() - 90 * 86_400_000;
            this.jsonState.memories = this.jsonState.memories.filter((m) => !(m.confidence < 0.35 && m.updated_at < cutoff));
            this.jsonState.episodes = [...this.jsonState.episodes].sort((a, b) => b.created_at - a.created_at).slice(0, 200);
            this.saveJson();
            return;
        }
        this.db
            .prepare('DELETE FROM memories WHERE confidence < 0.35 AND updated_at < ?')
            .run(Date.now() - 90 * 86_400_000);
        this.db
            .prepare('DELETE FROM episodes WHERE id NOT IN (SELECT id FROM episodes ORDER BY created_at DESC LIMIT 200)')
            .run();
    }
    close() {
        this.db?.close();
    }
}
exports.MemoryStore = MemoryStore;
