import { beforeEach, describe, expect, it } from 'vitest';
import type { Proposal } from '../../shared/proposals.ts';
import { openDatabase, type Db } from '../db/index.ts';
import { members, type Member } from '../db/schema.ts';
import { seedStarterGroups } from '../db/seed.ts';
import { createGroup, resolveGroup, type Actor } from '../domain/household.ts';
import { addListItems, checkListItems, getListItems } from '../domain/lists.ts';
import { createTasks, getTask, listTasks } from '../domain/tasks.ts';
import { addDays, planningDate } from '../lib/dates.ts';
import { applyProposals } from './apply.ts';
import { createAi, monthSpendUsd, recordUsage, requireAi, AiUnavailable } from './client.ts';
import { buildContext, itemsSoFar, smartAdd, toProposals, type SmartAddOutput } from './smartAdd.ts';
import { fakeAi } from '../testing/ai.ts';
import { config } from '../config.ts';

let db: Db;
let jon: Member;
let alex: Member;
let asJon: Actor;
let today: string;

beforeEach(() => {
  db = openDatabase(':memory:');
  seedStarterGroups(db);
  const add = (email: string, name: string) => db.insert(members).values({ email, name, timezone: 'America/Chicago' }).returning().get();
  jon = add('jon@example.com', 'Jon Martin');
  alex = add('alex@example.com', 'Alex Martin');
  asJon = { member: jon, via: 'app' };
  today = planningDate(jon);
});

const none = { mode: 'none' as const, every: 0, unit: 'week' as const, weekdays: [] as number[], day: 0, nth: 0, weekday: 0, month: 0, months: [] as number[] };
const task = (fields: Partial<Extract<SmartAddOutput['items'][number], { kind: 'add_task' }>['task']>) => ({
  kind: 'add_task' as const,
  task: {
    title: 'Task',
    notes: '',
    group: '',
    for: '',
    planned: '',
    due: '',
    time_of_day: '' as const,
    must_do: false,
    estimate_minutes: 15,
    steps: [],
    links: [],
    repeat: { ...none, weekdays: [], months: [] },
    remind: '',
    ...fields,
  },
});

describe('smart add context', () => {
  it('describes the household with short refs and keeps private groups private', () => {
    createGroup(db, { member: alex, via: 'app' }, { name: 'Alex secret', private: true });
    createTasks(db, asJon, [{ title: 'Fix the fence gate', groupId: resolveGroup(db, jon, 'Home').id, estimateMinutes: 60 }]);
    const groceries = resolveGroup(db, jon, 'Groceries', 'list');
    addListItems(db, asJon, groceries, [{ name: 'Oat milk' }, { name: 'Bananas', quantity: '6' }]);
    checkListItems(db, asJon, groceries, ['Oat milk']);
    const { text, refs } = buildContext(db, jon, { plannedDate: today });
    expect(text).toContain(`m1 Jon Martin (typing)`);
    expect(text).toMatch(/g1 Home: Fix the fence gate/);
    expect(text).toMatch(/On it now: i1 Bananas \(6\)/);
    expect(text).toMatch(/Bought or packed before: Oat milk/);
    expect(text).toMatch(/Fix the fence gate: 60 min/);
    expect(text).toMatch(/opened the add sheet from today's list/);
    expect(text).not.toContain('Alex secret');
    expect(refs.tasks.size).toBe(1);
  });

  it('names a group picked in the add sheet, so what was typed is read for it', () => {
    const bring = createGroup(db, asJon, { name: 'Bring to the hospital' });
    const picked = buildContext(db, jon, { groupId: bring.id, explicit: ['groupId'] }).text;
    expect(picked).toMatch(/apply them to new tasks unless the text says otherwise: group g\d+ \(Bring to the hospital\)\./);
    expect(picked).toContain(`They're adding to "Bring to the hospital"`);
    // Only a group they picked themselves; one carried in quietly isn't theirs to read things by.
    expect(buildContext(db, jon, { groupId: bring.id }).text).not.toContain("They're adding to");
  });
});

describe('turning answers into proposals', () => {
  it('maps refs to ids and drops what does not check out', () => {
    const [fence] = createTasks(db, asJon, [{ title: 'Fix the fence gate' }]);
    const groceries = resolveGroup(db, jon, 'Groceries', 'list');
    addListItems(db, asJon, groceries, [{ name: 'Bananas' }]);
    const { refs } = buildContext(db, jon);
    const proposals = toProposals(
      {
        items: [
          task({ title: 'call mom.', group: 'g3', for: 'm2', planned: addDays(today, 1), time_of_day: 'evening', estimate_minutes: 12, links: ['https://example.com', 'javascript:alert(1)'] }),
          task({ title: 'Yesterday thing', planned: addDays(today, -1), group: 'g99', repeat: { ...none, mode: 'schedule', every: 1, unit: 'week', weekdays: [7], months: [] } }),
          { kind: 'add_to_list', list: 'l1', name: 'chicken thighs', quantity: '2 lbs', section: 'meat & seafood', store: '', note: '' },
          { kind: 'add_to_list', list: 'l9', name: 'Nowhere', quantity: '', section: '', store: '', note: '' },
          { kind: 'update_task', task: 't1', title: '', notes: '', group: '', for: '', planned: 'none', due: '', time_of_day: '', must_do: 'yes', estimate_minutes: 0, add_steps: [], repeat: none, remind: '' },
          { kind: 'update_task', task: 't99', title: 'Ghost', notes: '', group: '', for: '', planned: '', due: '', time_of_day: '', must_do: '', estimate_minutes: 0, add_steps: [], repeat: none, remind: '' },
          { kind: 'complete_task', task: 't1' },
          { kind: 'check_off', list: 'l1', item: 'i1' },
        ],
        unclear: '',
      },
      refs,
      jon,
      today,
    );
    expect(proposals).toEqual<Proposal[]>([
      {
        kind: 'task',
        task: expect.objectContaining({
          title: 'Call mom',
          groupId: resolveGroup(db, jon, 'Calls').id,
          assigneeId: alex.id,
          plannedDate: addDays(today, 1),
          timeOfDay: 'evening',
          estimateMinutes: 10,
          estimateSource: 'ai',
          links: ['https://example.com'],
          repeat: null,
        }),
      },
      { kind: 'task', task: expect.objectContaining({ title: 'Yesterday thing', plannedDate: null, groupId: null, assigneeId: jon.id, repeat: { mode: 'schedule', every: 1, unit: 'week', weekdays: [7] } }) },
      { kind: 'list_item', listId: groceries.id, name: 'Chicken thighs', quantity: '2 lbs', section: 'Meat & seafood', note: null },
      { kind: 'update', taskId: fence!.id, title: 'Fix the fence gate', changes: { plannedDate: null, mustDo: true } },
      { kind: 'complete', taskId: fence!.id, title: 'Fix the fence gate' },
      { kind: 'check', listId: groceries.id, itemId: expect.any(String), name: 'Bananas' },
    ]);
  });
});

describe('fields longer than saving takes', () => {
  it('are cut to fit, so the rest still saves, and a cut title is whole in the notes', () => {
    const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
    const { refs } = buildContext(db, jon);
    const [long, item] = toProposals(
      {
        items: [
          task({ title: words(200), steps: [words(100)], links: ['https://example.com', `https://example.com/${'a'.repeat(3000)}`] }),
          { kind: 'add_to_list', list: 'l1', name: words(60), quantity: words(20), section: '', store: '', note: words(100) },
        ],
        unclear: '',
      },
      refs,
      jon,
      today,
    );
    if (long?.kind !== 'task' || item?.kind !== 'list_item') throw new Error('not a task and an item');
    expect(long.task.title.length).toBeLessThanOrEqual(500);
    expect(long.task.notes).toContain('word199');
    expect(long.task.subtasks[0]!.length).toBeLessThanOrEqual(300);
    expect(long.task.links).toEqual(['https://example.com']);
    expect(item.name.length).toBeLessThanOrEqual(200);
    expect(item.quantity!.length).toBeLessThanOrEqual(40);
    expect(item.note!.length).toBeLessThanOrEqual(300);
  });
});

describe('notes on a task already there', () => {
  it('go after what it says, once', () => {
    const [dentist] = createTasks(db, asJon, [{ title: 'Dentist', notes: 'Gate code 4417.' }]);
    const change: Proposal = { kind: 'update', taskId: dentist!.id, title: 'Dentist', changes: { notes: 'At 2pm' } };
    applyProposals(db, asJon, [change]);
    applyProposals(db, asJon, [change]);
    expect(getTask(db, jon, dentist!.id).notes).toBe('Gate code 4417.\nAt 2pm');
  });
});

describe('reminders in smart add', () => {
  it('turns a local time into a reminder, and drops times that have passed or make no sense', () => {
    const [fence] = createTasks(db, asJon, [{ title: 'Fix the fence gate' }]);
    const { refs } = buildContext(db, jon);
    const tomorrow = addDays(today, 1);
    const proposals = toProposals(
      {
        items: [
          task({ title: 'Call mom', planned: tomorrow, remind: `${tomorrow}T18:00` }),
          task({ title: 'Old', remind: '2020-01-01T09:00' }),
          task({ title: 'Nonsense', remind: 'soon' }),
          { kind: 'update_task', task: 't1', title: '', notes: '', group: '', for: '', planned: '', due: '', time_of_day: '', must_do: '', estimate_minutes: 0, add_steps: [], repeat: none, remind: 'none' },
        ],
        unclear: '',
      },
      refs,
      jon,
      today,
    );
    const sixPm = Temporal.PlainDateTime.from(`${tomorrow}T18:00`).toZonedDateTime('America/Chicago').toInstant().toString({ smallestUnit: 'millisecond' });
    expect(proposals.map((p) => (p.kind === 'task' ? p.task.remindAt : p.kind === 'update' ? p.changes : null))).toEqual([sixPm, null, null, { remindAt: null }]);

    applyProposals(db, asJon, [proposals[0]!]);
    const call = listTasks(db, jon).find((t) => t.title === 'Call mom')!;
    expect(call.reminder?.at.toISOString()).toBe(sixPm);
    expect(fence).toBeTruthy();
  });

  it('takes new people and places on lists sorted by them, and stores only where a list has them', () => {
    const gifts = createGroup(db, asJon, { name: 'Gift ideas', kind: 'list', template: 'gifts' });
    addListItems(db, asJon, gifts, [{ name: 'Scarf', section: 'Mom' }]);
    const { text, refs } = buildContext(db, jon);
    expect(text).toMatch(/Gift ideas \(gift ideas list; sections are by for: Mom, and new ones are fine\)/);
    expect(text).toMatch(/Groceries \(groceries list; aisle sections: Produce, .*; has stores\)/);
    const groceriesRef = [...refs.lists].find(([, l]) => l.id === resolveGroup(db, jon, 'Groceries', 'list').id)![0];
    const giftsRef = [...refs.lists].find(([, l]) => l.id === gifts.id)![0];
    const proposals = toProposals(
      {
        items: [
          { kind: 'add_to_list', list: giftsRef, name: 'Puzzle', quantity: '', section: 'mom', store: 'Target', note: '' },
          { kind: 'add_to_list', list: giftsRef, name: 'Hat', quantity: '', section: 'grandpa', store: '', note: '' },
          { kind: 'add_to_list', list: groceriesRef, name: 'Rice', quantity: '', section: 'Aisle 9', store: 'Costco', note: '' },
        ],
        unclear: '',
      },
      refs,
      jon,
      today,
    );
    expect(proposals).toEqual([
      expect.objectContaining({ name: 'Puzzle', section: 'Mom' }),
      expect.objectContaining({ name: 'Hat', section: 'Grandpa' }),
      expect.objectContaining({ name: 'Rice', section: null, store: 'Costco' }),
    ]);
    expect(proposals[0]).not.toHaveProperty('store');
    // No aisle from Haiku: the server guesses one when it's saved.
    applyProposals(db, asJon, [proposals[2]!]);
    expect(getListItems(db, resolveGroup(db, jon, 'Groceries', 'list')).open).toEqual([expect.objectContaining({ name: 'Rice', section: 'Pantry', store: 'Costco' })]);
  });

  it('tells Haiku the time now, so "in an hour" works', () => {
    expect(buildContext(db, jon).text).toMatch(/and it's \d{4}-\d{2}-\d{2}T\d{2}:\d{2} now/);
  });
});

describe('reading the answer as it comes', () => {
  const answer = {
    items: [
      task({ title: 'Call the {dentist}', notes: 'Ask about "Friday" \\ or Monday]' }),
      { kind: 'add_to_list', list: 'l1', name: 'Eggs', quantity: '12', section: '', store: '', note: '' },
      task({ title: 'Mow the lawn', steps: ['Edge', 'Bag it'] }),
    ],
    unclear: '',
  };
  const text = JSON.stringify(answer);

  it('finds each item once it is written out in full, whatever its strings hold', () => {
    const cut = (marker: string) => text.slice(0, text.indexOf(marker));
    expect(itemsSoFar(cut('Call the'))).toEqual([]);
    expect(itemsSoFar(cut('add_to_list'))).toEqual([answer.items[0]]);
    expect(itemsSoFar(cut('Bag it'))).toEqual(answer.items.slice(0, 2));
    expect(itemsSoFar(text)).toEqual(answer.items);
    // Thinking and a fence before the JSON don't count, and nothing is read mid-thought.
    expect(itemsSoFar(`<think>{"items": [{"x": 1}]}</think>\n\`\`\`json\n${text}`)).toEqual(answer.items);
    expect(itemsSoFar(`<think>{"items": [{"x": 1}]}`)).toEqual([]);
    // Keys written in another order, as a model only told the schema might.
    expect(itemsSoFar('{"unclear": "", "items": [{"kind": "complete_task", "task": "t1"}, {"kind": ')).toEqual([{ kind: 'complete_task', task: 't1' }]);
  });

  it('hands over each proposal as the model writes it, the same ones it ends with', async () => {
    const ai = fakeAi(() => ({ items: [task({ title: 'Call the dentist' }), task({ title: 'Mow the lawn' }), task({ title: '' })], unclear: '' }));
    const seen: Proposal[] = [];
    const result = await smartAdd(db, ai, jon, { text: 'call the dentist, mow the lawn', timezone: 'America/Chicago', onProposal: (p) => seen.push(p) });
    expect(seen.map((p) => p.kind === 'task' && p.task.title)).toEqual(['Call the dentist', 'Mow the lawn']);
    expect(seen).toEqual(result.proposals);
  });
});

describe('applying proposals', () => {
  it('saves everything in one go as the person who accepted it', () => {
    const [fence] = createTasks(db, asJon, [{ title: 'Fix the fence gate' }]);
    const groceries = resolveGroup(db, jon, 'Groceries', 'list');
    const result = applyProposals(db, asJon, [
      {
        kind: 'task',
        task: {
          title: 'Water the plants',
          notes: null,
          groupId: resolveGroup(db, jon, 'Home').id,
          assigneeId: null,
          plannedDate: null,
          dueDate: null,
          timeOfDay: null,
          mustDo: false,
          estimateMinutes: 10,
          estimateSource: 'ai',
          subtasks: [],
          links: [],
          repeat: { mode: 'schedule', every: 1, unit: 'week', weekdays: [7] },
        },
      },
      { kind: 'list_item', listId: groceries.id, name: 'Eggs', quantity: '12', section: 'Dairy & eggs', note: null },
      { kind: 'update', taskId: fence!.id, title: 'Fix the fence gate', changes: { assigneeId: alex.id, plannedDate: addDays(today, 2) } },
    ]);
    expect(result).toMatchObject({ added: 1, updated: 1, listed: 1 });
    const [plants] = listTasks(db, jon, { query: 'plants' });
    expect(plants).toMatchObject({ assigneeId: null, estimateSource: 'ai', repeat: { weekdays: [7] } });
    expect(Temporal.PlainDate.from(plants!.plannedDate!).dayOfWeek).toBe(7);
    expect(getTask(db, jon, fence!.id)).toMatchObject({ assigneeId: alex.id, plannedDate: addDays(today, 2) });
    expect(getListItems(db, groceries).open).toMatchObject([{ name: 'Eggs', quantity: '12', section: 'Dairy & eggs' }]);
  });
});

describe('AI budget', () => {
  it('refuses without a key and once the month is spent', () => {
    expect(() => requireAi(createAi({ ...config, ai: { ...config.ai, apiKey: '' } }), db, 'America/Chicago')).toThrow(AiUnavailable);
    const ai = createAi({ ...config, ai: { ...config.ai, apiKey: 'test-key', monthlyCapUsd: 0.01 } });
    expect(requireAi(ai, db, 'America/Chicago')).toBeTruthy();
    recordUsage(db, { memberId: jon.id, feature: 'smart_add', model: 'claude-haiku-5-5', effort: 'medium', prices: [0.1, 0.5], usage: { input: 60_000, output: 10_000, cached: 0 }, durationMs: 1, ok: true });
    expect(monthSpendUsd(db, 'America/Chicago')).toBeCloseTo(0.011, 5);
    expect(() => requireAi(ai, db, 'America/Chicago')).toThrow(/budget/);
  });

  it("excludes other members' private tasks from ownEstimates context", () => {
    const priv = createGroup(db, { member: jon, via: 'app' }, { name: 'Surprise', private: true });
    createTasks(db, { member: jon, via: 'app' }, [{ title: 'Buy secret ring', groupId: priv.id, estimateMinutes: 45 }]);
    createTasks(db, { member: jon, via: 'app' }, [{ title: 'Shared chore', estimateMinutes: 20 }]);
    const alexContext = buildContext(db, alex).text;
    expect(alexContext).toContain('Shared chore: 20 min');
    expect(alexContext).not.toContain('Buy secret ring');
    const jonContext = buildContext(db, jon).text;
    expect(jonContext).toContain('Buy secret ring: 45 min');
  });
});
