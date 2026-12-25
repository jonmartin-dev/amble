// Sizes for tasks that arrive without one: added from the plain form, by Claude, or offline. A
// background job sends them to the model in batches, with the household's own estimates as examples,
// and fills in the gaps. Anything someone sizes themselves in the meantime is left alone.
import { and, desc, eq, inArray, isNull, lt } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/index.ts';
import { groups, subtasks, tasks } from '../db/schema.ts';
import { AiUnavailable, ask, effortFor, requireAi, type Ai } from './client.ts';
import { ownEstimates, roundEstimate } from './smartAdd.ts';

const BATCH = 40;
const EXAMPLES = 30;
// Give someone a moment to size a task themselves before the model does.
const SETTLE_MS = 30_000;
const MAX_TRIES = 2;
// Then it's left for a day: the model being out of reach twice says nothing about the task.
const TRY_AGAIN_MS = 24 * 3_600_000;
const MAX_TRACKED_TRIES = 1_000;

const Output = z.object({
  estimates: z.array(
    z.object({
      task: z.string().describe('The task ref, like t3'),
      minutes: z.number().int().describe('Minutes of actually doing it'),
    }),
  ),
});

const SYSTEM = `You estimate how long household tasks take: minutes of actually doing the task, not waiting around it. Give one estimate for every task listed.

Match this household's own estimates when similar tasks are listed; they know their pace. Otherwise: quick calls, messages and small admin 5-15; small chores 15-30; errands 30-60; bigger jobs 60-240. A task's steps say how big it is. Round to 5 minutes above 10.`;

export function createEstimator(db: Db, ai: Ai, timezone: string) {
  // Tasks the model skipped or that failed, so a bad one isn't sent forever.
  const tries = new Map<string, { count: number; at: number }>();
  const tried = (id: string) => {
    const last = tries.get(id);
    return last && Date.now() - last.at < TRY_AGAIN_MS ? last.count : 0;
  };

  /** Sizes up to one batch of unsized open tasks. Returns how many got an estimate. */
  async function run(): Promise<number> {
    if (!ai.available) return 0;
    const pending = db
      .select({ id: tasks.id, title: tasks.title, notes: tasks.notes, group: groups.name })
      .from(tasks)
      .leftJoin(groups, eq(tasks.groupId, groups.id))
      .where(and(eq(tasks.status, 'open'), isNull(tasks.estimateMinutes), isNull(tasks.aiEstimateMinutes), lt(tasks.createdAt, new Date(Date.now() - SETTLE_MS))))
      .orderBy(desc(tasks.createdAt))
      .limit(BATCH * 2)
      .all()
      .filter((t) => tried(t.id) < MAX_TRIES)
      .slice(0, BATCH);
    if (pending.length === 0) return 0;

    let setup;
    try {
      setup = requireAi(ai, db, timezone);
    } catch (err) {
      if (err instanceof AiUnavailable) return 0;
      throw err;
    }
    for (const t of pending) {
      tries.set(t.id, { count: tried(t.id) + 1, at: Date.now() });
      while (tries.size > MAX_TRACKED_TRIES) {
        const oldest = tries.keys().next().value;
        if (oldest === undefined) break;
        tries.delete(oldest);
      }
    }

    const steps = db.select({ taskId: subtasks.taskId, title: subtasks.title }).from(subtasks).where(inArray(subtasks.taskId, pending.map((t) => t.id))).all();
    const refs = new Map(pending.map((t, i) => [`t${i + 1}`, t.id]));
    const examples = ownEstimates(db, EXAMPLES);
    const lines = pending.map((t, i) => {
      const own = steps.filter((s) => s.taskId === t.id).map((s) => s.title);
      return [
        `t${i + 1} ${t.title}`,
        t.group && `group: ${t.group}`,
        own.length && `steps: ${own.join('; ')}`,
        t.notes && `notes: ${t.notes.replace(/\s+/g, ' ').slice(0, 200)}`,
      ]
        .filter(Boolean)
        .join(' · ');
    });
    const content = [
      examples.length ? `How long things take here (their own estimates):\n${examples.map((e) => `${e.title}: ${e.minutes} min`).join('\n')}` : 'This household has no estimates of its own yet.',
      `Tasks to estimate:\n${lines.join('\n')}`,
    ].join('\n\n');

    let output;
    try {
      ({ output } = await ask(db, ai, {
        feature: 'estimate',
        memberId: null,
        timezone,
        system: SYSTEM,
        content,
        schema: Output,
        effort: effortFor(setup, 'low'),
        maxTokens: 4000,
      }));
    } catch (err) {
      // No answer, or one that doesn't fit: these tasks get another go next time, up to MAX_TRIES.
      if (!(err instanceof AiUnavailable)) throw err;
      console.warn('Estimates:', err.message);
      return 0;
    }

    let filled = 0;
    db.transaction(() => {
      for (const e of output.estimates) {
        const id = refs.get(e.task);
        const minutes = roundEstimate(e.minutes);
        if (!id || !minutes) continue;
        // Not touching updatedAt: this fills a gap quietly rather than changing the task.
        const done = db
          .update(tasks)
          .set({ estimateMinutes: minutes, estimateSource: 'ai', aiEstimateMinutes: minutes })
          .where(and(eq(tasks.id, id), isNull(tasks.estimateMinutes)))
          .run();
        filled += done.changes;
        if (done.changes > 0) tries.delete(id);
      }
    });
    return filled;
  }

  return { run };
}
