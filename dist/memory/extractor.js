"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MemoryExtractor = void 0;
const zod_1 = require("zod");
const store_1 = require("./store");
const Out = zod_1.z.object({
    facts: zod_1.z
        .array(zod_1.z.object({
        category: zod_1.z.enum(store_1.CATEGORIES),
        key: zod_1.z.string().min(2).max(60),
        value: zod_1.z.string().min(1).max(300),
        confidence: zod_1.z.number().min(0).max(1),
    }))
        .max(6),
    episode: zod_1.z.string().max(280).nullable().optional(),
});
const SYSTEM = `You extract durable facts about the USER from one conversation turn. Reply with JSON only:
{"facts":[{"category":"profile|preferences|projects|notes","key":"snake_case_stable_key","value":"short fact","confidence":0.0-1.0}],"episode":"one-sentence summary or null"}
Rules: only facts the USER explicitly stated (never the assistant's words, never inferences). Skip secrets (passwords, OTPs, card/ID numbers) and one-off requests (play a song, open an app).
profile=name, location, job, relationships. preferences=likes/dislikes/habits/style. projects=things they are building. notes=other durable facts.
If KNOWN MEMORIES already holds the fact, reuse its exact key (corrections replace the value). confidence 0.9 explicit statement, 0.7 casual mention.
"episode" only for a notable event worth recalling later, else null. If nothing qualifies: {"facts":[],"episode":null}.`;
class MemoryExtractor {
    llm;
    store;
    log;
    queue = [];
    running = false;
    constructor(llm, store, log) {
        this.llm = llm;
        this.store = store;
        this.log = log;
    }
    /** Fire-and-forget: returns immediately; work happens on a serial queue (max 8 pending). */
    enqueue(job) {
        if (job.user.trim().length < 12)
            return;
        this.queue.push(job);
        if (this.queue.length > 8)
            this.queue.shift();
        void this.pump();
    }
    async pump() {
        if (this.running)
            return;
        this.running = true;
        try {
            let job = this.queue.shift();
            while (job) {
                await this.run(job).catch((e) => this.log(`extractor: ${e instanceof Error ? e.message : String(e)}`));
                job = this.queue.shift();
            }
        }
        finally {
            this.running = false;
        }
    }
    async run(job) {
        const known = this.store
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
            const parsed = Out.parse(JSON.parse(raw.replace(/^```(?:json)?|```$/gim, '').trim()));
            for (const f of parsed.facts) {
                if (f.confidence >= 0.6)
                    this.store.upsert(f);
            }
            if (parsed.episode)
                this.store.addEpisode(parsed.episode);
        }
        finally {
            clearTimeout(timer);
        }
    }
}
exports.MemoryExtractor = MemoryExtractor;
