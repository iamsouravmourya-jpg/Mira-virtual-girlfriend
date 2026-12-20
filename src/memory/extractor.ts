import { z } from 'zod';
import type { LlmProvider } from '../main/llm/types';
import { CATEGORIES, type MemoryStore } from './store';

const Out = z.object({
  facts: z
    .array(
      z.object({
        category: z.enum(CATEGORIES),
        key: z.string().min(2).max(60),
        value: z.string().min(1).max(300),
        confidence: z.number().min(0).max(1),
      }),
    )
    .max(6),
  episode: z.string().max(280).nullable().optional(),
});

const SYSTEM = `You extract durable facts about the USER from one conversation turn. Reply with JSON only:
{"facts":[{"category":"profile|preferences|projects|notes","key":"snake_case_stable_key","value":"short fact","confidence":0.0-1.0}],"episode":"one-sentence summary or null"}
Rules: only facts the USER explicitly stated (never the assistant's words, never inferences). Skip secrets (passwords, OTPs, card/ID numbers) and one-off requests (play a song, open an app).
profile=name, location, job, relationships. preferences=likes/dislikes/habits/style. projects=things they are building. notes=other durable facts.
If KNOWN MEMORIES already holds the fact, reuse its exact key (corrections replace the value). confidence 0.9 explicit statement, 0.7 casual mention.
"episode" only for a notable event worth recalling later, else null. If nothing qualifies: {"facts":[],"episode":null}.`;

interface Job {
  user: string;
  assistant: string;
}

export class MemoryExtractor {
  private queue: Job[] = [];
  private running = false;

  constructor(
    private readonly llm: LlmProvider,
    private readonly store: MemoryStore,
    private readonly log: (m: string) => void,
  ) {}

  /** Fire-and-forget: returns immediately; work happens on a serial queue (max 8 pending). */
  enqueue(job: Job): void {
    if (job.user.trim().length < 12) return;
    this.queue.push(job);
    if (this.queue.length > 8) this.queue.shift();
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      let job = this.queue.shift();
      while (job) {
        await this.run(job).catch((e: unknown) => this.log(`extractor: ${e instanceof Error ? e.message : String(e)}`));
        job = this.queue.shift();
      }
    } finally {
      this.running = false;
    }
  }

  private async run(job: Job): Promise<void> {
    const known =
      this.store
        .search(job.user, 6)
        .map((m) => `${m.category}/${m.key}: ${m.value}`)
        .join('\n') || '(none)';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20_000);
    try {
      const raw = await this.llm.completeJson({
        system: SYSTEM,
        signal: ctrl.signal,
        user: `KNOWN MEMORIES:\n${known}\n\nUSER SAID:\n${job.user}\n\nASSISTANT REPLIED:\n${job.assistant}`,
      });
      const cleaned = raw.replace(/^```(?:json)?|```$/gim, '').trim();
      const sIdx = cleaned.indexOf('{');
      const eIdx = cleaned.lastIndexOf('}');
      const jsonText = sIdx >= 0 && eIdx > sIdx ? cleaned.slice(sIdx, eIdx + 1) : cleaned;
      const parsed = Out.parse(JSON.parse(jsonText));
      for (const f of parsed.facts) {
        if (f.confidence >= 0.6) {
          try {
            this.store.upsert(f);
          } catch (err) {
            this.log(`extractor skipped fact (${f.key}): ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      if (parsed.episode) {
        try {
          this.store.addEpisode(parsed.episode);
        } catch (err) {
          this.log(`extractor skipped episode: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }
}