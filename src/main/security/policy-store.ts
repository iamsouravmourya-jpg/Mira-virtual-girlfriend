import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface PolicyGrantRecord {
  path: string;
  addedAt: number;
  addedBy: string;
}

interface PersistedPolicy {
  version: 1;
  authorizedRoots: PolicyGrantRecord[];
}

/**
 * Persists Sourav Sir's explicitly authorized workspace roots atomically (temp write + rename)
 * and holds ephemeral session/once grants strictly in memory.
 */
export class PolicyStore {
  private permanentRoots = new Map<string, PolicyGrantRecord>();
  private sessionGrants = new Set<string>();
  private onceGrants = new Map<string, number>(); // canonicalPath -> remaining uses

  constructor(
    private readonly filePath: string,
    defaultRoots: string[] = [],
  ) {
    this.load();
    for (const r of defaultRoots) {
      const norm = r.trim();
      if (norm && !this.permanentRoots.has(norm.toLowerCase())) {
        this.permanentRoots.set(norm.toLowerCase(), {
          path: norm,
          addedAt: Date.now(),
          addedBy: 'startup_workspace',
        });
      }
    }
    this.save();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PersistedPolicy>;
      for (const rec of parsed.authorizedRoots ?? []) {
        if (rec && typeof rec.path === 'string' && rec.path.trim()) {
          this.permanentRoots.set(rec.path.toLowerCase(), {
            path: rec.path,
            addedAt: Number(rec.addedAt) || Date.now(),
            addedBy: String(rec.addedBy || 'user'),
          });
        }
      }
    } catch {
      // Corrupt policy falls back to empty permanent set (fail-closed)
    }
  }

  private save(): void {
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      const payload: PersistedPolicy = {
        version: 1,
        authorizedRoots: [...this.permanentRoots.values()],
      };
      writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      renameSync(tmp, this.filePath);
    } catch {
      /* ignore ephemeral disk error */
    }
  }

  listAuthorizedRoots(): string[] {
    return [...this.permanentRoots.values()].map((r) => r.path);
  }

  listSessionGrants(): string[] {
    return [...this.sessionGrants];
  }

  addAuthorizedRoot(canonicalRoot: string, addedBy = 'sourav_sir'): void {
    this.permanentRoots.set(canonicalRoot.toLowerCase(), {
      path: canonicalRoot,
      addedAt: Date.now(),
      addedBy,
    });
    this.save();
  }

  removeAuthorizedRoot(canonicalRoot: string): boolean {
    const ok = this.permanentRoots.delete(canonicalRoot.toLowerCase());
    if (ok) this.save();
    return ok;
  }

  grantSession(canonicalPath: string): void {
    this.sessionGrants.add(canonicalPath.toLowerCase());
  }

  grantOnce(canonicalPath: string): void {
    const key = canonicalPath.toLowerCase();
    this.onceGrants.set(key, (this.onceGrants.get(key) ?? 0) + 1);
  }

  consumeOnce(canonicalPath: string): boolean {
    const key = canonicalPath.toLowerCase();
    const n = this.onceGrants.get(key) ?? 0;
    if (n <= 0) return false;
    if (n === 1) this.onceGrants.delete(key);
    else this.onceGrants.set(key, n - 1);
    return true;
  }
}
