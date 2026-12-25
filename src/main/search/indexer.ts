import Database from 'better-sqlite3';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import type { CivicFirewall } from '../security/firewall';
import type { WinHostClient } from '../os/win-host-client';

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'bin',
  'obj',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  '.cache',
]);

const TEXT_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.cs', '.csproj', '.json', '.md', '.txt',
  '.html', '.css', '.scss', '.yaml', '.yml', '.toml', '.sql', '.ps1', '.sh', '.xml', '.env.example',
]);

const MAX_FILE_BYTES = 1_500_000;

function extractSymbols(content: string): string {
  const syms = new Set<string>();
  const re = /\b(?:export\s+(?:async\s+)?)?(?:function|class|interface|type|enum|const|def|async\s+def|public\s+class|internal\s+class)\s+([A-Za-z_][A-Za-z0-9_]{1,64})/g;
  for (let m = re.exec(content); m; m = re.exec(content)) {
    if (m[1]) syms.add(m[1]);
    if (syms.size >= 80) break;
  }
  return [...syms].join(' ');
}

export interface WorkspaceSearchHit {
  path: string;
  source: 'fts5' | 'everything';
  snippet: string;
  symbols?: string;
  score: number;
}

/**
 * Sub-50ms local search engine combining:
 * 1. SQLite FTS5 WAL content & symbol index confined strictly to firewall.authorizedRoots
 * 2. Everything SDK filename lookup via WinHost when available
 * 3. Incremental file watching with debounced re-indexing
 */
export class WorkspaceIndexer {
  private readonly db: Database.Database;
  private watchers = new Map<string, FSWatcher>();
  private pendingFiles = new Set<string>();
  private debounceTimer: NodeJS.Timeout | null = null;

  constructor(
    dbPath: string,
    private readonly firewall: CivicFirewall,
    private readonly winHost?: WinHostClient,
  ) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('temp_store = MEMORY');
    this.db.pragma('mmap_size = 134217728');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS indexed_files (
        path TEXT PRIMARY KEY,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL,
        symbols TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS file_chunks_fts USING fts5(
        path,
        symbols,
        content,
        tokenize='unicode61 tokenchars ''_-.'''
      );
    `);
  }

  indexAuthorizedRoots(roots: string[], maxFilesPerRoot = 4000): { indexed: number; skipped: number; durationMs: number } {
    const t0 = performance.now();
    let indexed = 0;
    let skipped = 0;

    const getMeta = this.db.prepare('SELECT mtime_ms, size FROM indexed_files WHERE path = ?');
    const delFts = this.db.prepare('DELETE FROM file_chunks_fts WHERE path = ?');
    const insMeta = this.db.prepare(
      'INSERT INTO indexed_files(path, mtime_ms, size, symbols, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET mtime_ms=excluded.mtime_ms, size=excluded.size, symbols=excluded.symbols, updated_at=excluded.updated_at',
    );
    const insFts = this.db.prepare('INSERT INTO file_chunks_fts(path, symbols, content) VALUES (?, ?, ?)');

    const tx = this.db.transaction((files: { path: string; mtimeMs: number; size: number }[]) => {
      const now = Date.now();
      for (const f of files) {
        const existing = getMeta.get(f.path) as { mtime_ms: number; size: number } | undefined;
        if (existing && Math.abs(existing.mtime_ms - f.mtimeMs) < 1 && existing.size === f.size) {
          skipped++;
          continue;
        }
        try {
          const text = readFileSync(f.path, 'utf8');
          const symbols = extractSymbols(text);
          delFts.run(f.path);
          insFts.run(f.path, symbols, text.slice(0, 120_000));
          insMeta.run(f.path, f.mtimeMs, f.size, symbols, now);
          indexed++;
        } catch {
          skipped++;
        }
      }
    });

    const batch: { path: string; mtimeMs: number; size: number }[] = [];
    for (const root of roots) {
      if (!existsSync(root)) continue;
      this.walk(root, batch, maxFilesPerRoot);
      this.ensureWatcher(root);
    }
    tx(batch);
    return { indexed, skipped, durationMs: Math.round(performance.now() - t0) };
  }

  private walk(dir: string, out: { path: string; mtimeMs: number; size: number }[], cap: number): void {
    if (out.length >= cap) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= cap) break;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const auth = this.firewall.isAuthorizedSync(full);
      if (auth.hardDenied || !auth.ok || auth.isSymlink) continue;

      if (entry.isDirectory()) {
        this.walk(full, out, cap);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!TEXT_EXTS.has(ext) && !entry.name.endsWith('.md')) continue;
        try {
          const st = statSync(full);
          if (st.size <= MAX_FILE_BYTES) {
            out.push({ path: auth.canonicalPath, mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch {
          /* skip transient file */
        }
      }
    }
  }

  private ensureWatcher(root: string): void {
    const key = root.toLowerCase();
    if (this.watchers.has(key)) return;
    try {
      const w = watch(root, { recursive: true }, (_ev, filename) => {
        if (!filename) return;
        const full = path.join(root, filename);
        if (full.split(/[\\/]/).some((seg) => IGNORED_DIRS.has(seg))) return;
        this.pendingFiles.add(full);
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => this.flushPending(), 250);
      });
      this.watchers.set(key, w);
    } catch {
      /* recursive watch unsupported on some mount types */
    }
  }

  private flushPending(): void {
    const files = [...this.pendingFiles];
    this.pendingFiles.clear();
    const delFts = this.db.prepare('DELETE FROM file_chunks_fts WHERE path = ?');
    const delMeta = this.db.prepare('DELETE FROM indexed_files WHERE path = ?');
    const insMeta = this.db.prepare(
      'INSERT INTO indexed_files(path, mtime_ms, size, symbols, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET mtime_ms=excluded.mtime_ms, size=excluded.size, symbols=excluded.symbols, updated_at=excluded.updated_at',
    );
    const insFts = this.db.prepare('INSERT INTO file_chunks_fts(path, symbols, content) VALUES (?, ?, ?)');

    const tx = this.db.transaction(() => {
      for (const raw of files) {
        const auth = this.firewall.isAuthorizedSync(raw);
        if (auth.hardDenied || !auth.ok || auth.isSymlink) continue;
        if (!existsSync(auth.canonicalPath)) {
          delFts.run(auth.canonicalPath);
          delMeta.run(auth.canonicalPath);
          continue;
        }
        try {
          const st = statSync(auth.canonicalPath);
          if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
          const ext = path.extname(auth.canonicalPath).toLowerCase();
          if (!TEXT_EXTS.has(ext)) continue;
          const text = readFileSync(auth.canonicalPath, 'utf8');
          const symbols = extractSymbols(text);
          delFts.run(auth.canonicalPath);
          insFts.run(auth.canonicalPath, symbols, text.slice(0, 120_000));
          insMeta.run(auth.canonicalPath, st.mtimeMs, st.size, symbols, Date.now());
        } catch {
          /* ignore transient file lock */
        }
      }
    });
    tx();
  }

  async search(query: string, roots: string[], limit = 15): Promise<{ durationMs: number; hits: WorkspaceSearchHit[] }> {
    const t0 = performance.now();
    const tokens = query
      .trim()
      .match(/[\p{L}\p{N}_.-]{2,}/gu)
      ?.map((t) => `"${t.replace(/"/g, '')}"*`) ?? [];
    const hits: WorkspaceSearchHit[] = [];

    if (tokens.length > 0) {
      const ftsQuery = tokens.join(' OR ');
      try {
        const rows = this.db
          .prepare(
            `SELECT path, symbols, snippet(file_chunks_fts, 2, '[', ']', '…', 18) AS snip, bm25(file_chunks_fts, 3.0, 4.0, 1.0) AS rank
             FROM file_chunks_fts WHERE file_chunks_fts MATCH ? ORDER BY rank LIMIT ?`,
          )
          .all(ftsQuery, limit) as { path: string; symbols: string; snip: string; rank: number }[];
        for (const r of rows) {
          const auth = this.firewall.isAuthorizedSync(r.path);
          if (!auth.ok || auth.hardDenied) continue;
          hits.push({
            path: r.path,
            source: 'fts5',
            snippet: r.snip.replace(/\s+/g, ' ').trim(),
            symbols: r.symbols,
            score: Math.abs(r.rank),
          });
        }
      } catch {
        /* malformed FTS token -> ignore */
      }
    }

    if (hits.length < limit && this.winHost?.isConnected) {
      try {
        const ev = await this.winHost.call('search.everything', { query, roots, limit: limit - hits.length }, 1200);
        const seen = new Set(hits.map((h) => h.path.toLowerCase()));
        for (const item of ev.hits) {
          const auth = this.firewall.isAuthorizedSync(item.path);
          if (!auth.ok || auth.hardDenied || seen.has(auth.canonicalPath.toLowerCase())) continue;
          hits.push({
            path: auth.canonicalPath,
            source: 'everything',
            snippet: `${item.name} (${item.size} bytes)`,
            score: 0.5,
          });
        }
      } catch {
        /* Everything optional */
      }
    }

    return { durationMs: Math.round(performance.now() - t0), hits: hits.slice(0, limit) };
  }

  stats(): { fileCount: number } {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM indexed_files').get() as { c: number };
    return { fileCount: row.c };
  }

  close(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    for (const w of this.watchers.values()) {
      try {
        w.close();
      } catch {
        /* ignore */
      }
    }
    this.watchers.clear();
    this.db.close();
  }
}
