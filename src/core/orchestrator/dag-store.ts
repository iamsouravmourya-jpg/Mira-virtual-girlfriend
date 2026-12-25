import { randomUUID } from 'node:crypto';
import type { BrainDb } from '../memory/db';
import type { DagCreateSpec, DagNodeRecord, DagRecord, DagStatus, NodeStatus, WorkerRole } from '../ports';
import { DEFAULT_WORKER_TOOLS } from './workers';

/**
 * Layer 1: Checkpointed Working Task DAG persistence & crash recovery.
 */
export class DagStore {
  constructor(private readonly brain: BrainDb) {}

  createDag(spec: DagCreateSpec): DagRecord {
    const db = this.brain.sqlite;
    const dagId = spec.id ?? randomUUID();
    const now = Date.now();

    const idMap = new Map<string, string>();
    for (const n of spec.nodes) {
      idMap.set(n.id, `${dagId}:${n.id}`);
    }

    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO dags(id, title, goal, status, priority, budget_tokens, spent_tokens, created_at, updated_at)
         VALUES (?, ?, ?, 'queued', ?, ?, 0, ?, ?)`,
      ).run(dagId, spec.title, spec.goal, spec.priority ?? 5, spec.budgetTokens ?? 150_000, now, now);

      const insNode = db.prepare(
        `INSERT INTO dag_nodes(
           id, dag_id, worker_role, title, prompt, tool_allowlist_json, max_steps,
           status, attempt, max_attempts, idempotency_key
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 3, ?)`,
      );
      const insEdge = db.prepare(
        'INSERT INTO dag_edges(dag_id, from_node_id, to_node_id) VALUES (?, ?, ?)',
      );

      for (const n of spec.nodes) {
        const dbNodeId = idMap.get(n.id)!;
        const allowlist = n.toolAllowlist?.length ? n.toolAllowlist : [...DEFAULT_WORKER_TOOLS[n.workerRole]];
        const hasDeps = (n.dependsOn?.length ?? 0) > 0;
        insNode.run(
          dbNodeId,
          dagId,
          n.workerRole,
          n.title,
          n.prompt,
          JSON.stringify(allowlist),
          n.maxSteps ?? 10,
          hasDeps ? 'pending' : 'ready',
          n.idempotencyKey ?? `${dagId}:${n.id}`,
        );
        for (const dep of n.dependsOn ?? []) {
          const fromId = idMap.get(dep);
          if (fromId) insEdge.run(dagId, fromId, dbNodeId);
        }
      }
    });
    tx();
    return this.getDag(dagId)!;
  }

  getDag(dagId: string): DagRecord | null {
    const db = this.brain.sqlite;
    const d = db.prepare('SELECT * FROM dags WHERE id = ?').get(dagId) as {
      id: string;
      title: string;
      goal: string;
      status: DagStatus;
      priority: number;
      budget_tokens: number;
      spent_tokens: number;
      created_at: number;
      updated_at: number;
    } | undefined;
    if (!d) return null;
    const nodes = db
      .prepare('SELECT * FROM dag_nodes WHERE dag_id = ? ORDER BY rowid ASC')
      .all(dagId) as Record<string, unknown>[];
    return {
      id: d.id,
      title: d.title,
      goal: d.goal,
      status: d.status,
      priority: d.priority,
      budgetTokens: d.budget_tokens,
      spentTokens: d.spent_tokens,
      createdAt: d.created_at,
      updatedAt: d.updated_at,
      nodes: nodes.map(mapNode),
    };
  }

  listDags(limit = 20): DagRecord[] {
    const rows = this.brain.sqlite
      .prepare('SELECT id FROM dags ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as { id: string }[];
    return rows.map((r) => this.getDag(r.id)).filter((d): d is DagRecord => d !== null);
  }

  listActiveDags(): DagRecord[] {
    const rows = this.brain.sqlite
      .prepare("SELECT id FROM dags WHERE status IN ('queued','running','waiting_approval') ORDER BY priority ASC, created_at ASC")
      .all() as { id: string }[];
    return rows.map((r) => this.getDag(r.id)).filter((d): d is DagRecord => d !== null);
  }

  setDagStatus(dagId: string, status: DagStatus): void {
    this.brain.sqlite.prepare('UPDATE dags SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), dagId);
  }

  setNodeState(
    nodeId: string,
    patch: {
      status?: NodeStatus;
      attempt?: number;
      checkpointJson?: string | null;
      outputJson?: string | null;
      errorText?: string | null;
      startedAt?: number | null;
      finishedAt?: number | null;
    },
  ): void {
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (patch.status !== undefined) { sets.push('status = ?'); vals.push(patch.status); }
    if (patch.attempt !== undefined) { sets.push('attempt = ?'); vals.push(patch.attempt); }
    if (patch.checkpointJson !== undefined) { sets.push('checkpoint_json = ?'); vals.push(patch.checkpointJson); }
    if (patch.outputJson !== undefined) { sets.push('output_json = ?'); vals.push(patch.outputJson); }
    if (patch.errorText !== undefined) { sets.push('error_text = ?'); vals.push(patch.errorText); }
    if (patch.startedAt !== undefined) { sets.push('started_at = ?'); vals.push(patch.startedAt); }
    if (patch.finishedAt !== undefined) { sets.push('finished_at = ?'); vals.push(patch.finishedAt); }
    if (!sets.length) return;
    vals.push(nodeId);
    this.brain.sqlite.prepare(`UPDATE dag_nodes SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  promoteReadyNodes(dagId: string): DagNodeRecord[] {
    const db = this.brain.sqlite;
    const pending = db
      .prepare("SELECT id FROM dag_nodes WHERE dag_id = ? AND status = 'pending'")
      .all(dagId) as { id: string }[];
    for (const p of pending) {
      const unfinishedDeps = db
        .prepare(
          `SELECT COUNT(*) AS c FROM dag_edges e
           JOIN dag_nodes n ON n.id = e.from_node_id
           WHERE e.to_node_id = ? AND n.status != 'done'`,
        )
        .get(p.id) as { c: number };
      if (unfinishedDeps.c === 0) {
        db.prepare("UPDATE dag_nodes SET status = 'ready' WHERE id = ?").run(p.id);
      }
    }
    const readyRows = db
      .prepare("SELECT * FROM dag_nodes WHERE dag_id = ? AND status = 'ready' ORDER BY rowid ASC")
      .all(dagId) as Record<string, unknown>[];
    return readyRows.map(mapNode);
  }

  getNodeOutputs(dagId: string): Record<string, unknown> {
    const rows = this.brain.sqlite
      .prepare("SELECT id, title, output_json FROM dag_nodes WHERE dag_id = ? AND status = 'done' AND output_json IS NOT NULL")
      .all(dagId) as { id: string; title: string; output_json: string }[];
    const out: Record<string, unknown> = {};
    for (const r of rows) {
      try {
        out[r.title] = JSON.parse(r.output_json);
      } catch {
        out[r.title] = r.output_json;
      }
    }
    return out;
  }

  /**
   * Crash-recovery hook: resets any node stuck in 'running' or 'waiting_approval' back to 'ready'
   * while preserving completed ('done') nodes and step checkpoints.
   */
  recoverInterrupted(): string[] {
    const db = this.brain.sqlite;
    const interrupted = db
      .prepare("SELECT id FROM dags WHERE status IN ('running','waiting_approval')")
      .all() as { id: string }[];
    const tx = db.transaction(() => {
      for (const d of interrupted) {
        db.prepare(
          "UPDATE dag_nodes SET status = 'ready' WHERE dag_id = ? AND status IN ('running','waiting_approval')",
        ).run(d.id);
        db.prepare("UPDATE dags SET status = 'queued', updated_at = ? WHERE id = ?").run(Date.now(), d.id);
      }
    });
    tx();
    return interrupted.map((d) => d.id);
  }
}

function mapNode(r: Record<string, unknown>): DagNodeRecord {
  return {
    id: String(r.id),
    dagId: String(r.dag_id),
    workerRole: String(r.worker_role) as WorkerRole,
    title: String(r.title),
    prompt: String(r.prompt),
    toolAllowlist: JSON.parse(String(r.tool_allowlist_json || '[]')) as string[],
    maxSteps: Number(r.max_steps ?? 10),
    status: String(r.status) as NodeStatus,
    attempt: Number(r.attempt ?? 0),
    maxAttempts: Number(r.max_attempts ?? 3),
    idempotencyKey: String(r.idempotency_key),
    checkpointJson: r.checkpoint_json ? String(r.checkpoint_json) : null,
    outputJson: r.output_json ? String(r.output_json) : null,
    errorText: r.error_text ? String(r.error_text) : null,
    startedAt: r.started_at !== null && r.started_at !== undefined ? Number(r.started_at) : null,
    finishedAt: r.finished_at !== null && r.finished_at !== undefined ? Number(r.finished_at) : null,
  };
}
