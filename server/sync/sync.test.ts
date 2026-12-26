import { eq, inArray, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../db/index.ts';
import { activity, busyDays, groups, listItems, members, reminders, subtasks, tasks, type Member } from '../db/schema.ts';
import { seedStarterGroups } from '../db/seed.ts';
import { removeMember, type Actor } from '../domain/household.ts';
import { addListItems } from '../domain/lists.ts';
import { setReminder } from '../domain/reminders.ts';
import { completeTasks, createTasks, getTask, listTasks, moveTasks, skipTask, updateTask } from '../domain/tasks.ts';
import { pullBack, startCapture, stamp } from './capture.ts';
import { Clock, formatHlc, parse } from './hlc.ts';
import { exportState, mergeState, missingMine, pruneHistory, type SyncState } from './state.ts';
import { SYNCED } from './tables.ts';

const SCHEMA = '0010_sync';

/** A device: its own database and clock, with a fake wall clock tests can move. */
function device(name: string, from?: { state(): SyncState }) {
  const db = openDatabase(':memory:');
  let wall = 1_800_000_000_000;
  const clock = new Clock(name.padEnd(8, '0').slice(0, 8), () => wall);
  startCapture(db);
  const d = {
    db,
    clock,
    /** Time passes. What was changed so far gets its time first, as the app does after each request. */
    later(ms = 1000) {
      stamp(db, clock);
      wall += ms;
    },
    state: () => exportState(db, clock, SCHEMA),
    take: (s: SyncState) => mergeState(db, clock, s, SCHEMA),
    member: undefined as unknown as Member,
    actor: () => ({ member: d.member, via: 'app' }) as Actor,
  };
  if (from) {
    d.take(from.state());
    d.member = db.select().from(members).get()!;
  }
  return d;
}
type Device = ReturnType<typeof device>;

/** Everything that syncs, as plain values, to compare copies. */
function contents(db: Db) {
  const out: Record<string, unknown[]> = {};
  for (const t of SYNCED) {
    const local = new Set(t.local ?? []);
    const rows = db.all(sql.raw(`SELECT * FROM "${t.name}" ORDER BY ${t.pk.map((c) => `"${c}"`).join(', ')}`)) as Record<string, unknown>[];
    out[t.name] = rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !local.has(k))));
  }
  return out;
}

/** Each sends to the other until neither has anything new: what a few rounds of sync do. */
function exchange(...devices: Device[]) {
  for (let round = 0; round < 3; round++) for (const a of devices) for (const b of devices) if (a !== b) b.take(a.state());
}

function household() {
  const a = device('aaaa');
  a.member = a.db.insert(members).values({ email: 'sam@example.com', name: 'Sam', timezone: 'America/Chicago', role: 'admin' }).returning().get();
  seedStarterGroups(a.db);
  const b = device('bbbb', a);
  return { a, b };
}

const groupNamed = (d: Device, name: string) => d.db.select().from(groups).where(eq(groups.name, name)).get()!;

describe('sync', () => {
  it('copies a household to a new device and keeps them in step', () => {
    const { a, b } = household();
    expect(contents(b.db)).toEqual(contents(a.db));
    const [task] = createTasks(a.db, a.actor(), [{ title: 'Mow the lawn', groupId: groupNamed(a, 'Home').id, estimateMinutes: 45 }]);
    b.take(a.state());
    expect(getTask(b.db, b.member, task!.id)).toMatchObject({ title: 'Mow the lawn', groupName: 'Home', estimateMinutes: 45 });
    expect(contents(b.db)).toEqual(contents(a.db));
  });

  it('keeps both of two changes to different fields, and the later of two to the same one', () => {
    const { a, b } = household();
    const [task] = createTasks(a.db, a.actor(), [{ title: 'Call the plumber' }]);
    b.take(a.state());
    // Offline, each changes something.
    updateTask(a.db, a.actor(), task!.id, { notes: 'The kitchen sink' });
    a.later();
    updateTask(b.db, b.actor(), task!.id, { estimateMinutes: 15 });
    b.later(5000);
    updateTask(a.db, a.actor(), task!.id, { title: 'Call the plumber (A)' });
    a.later(10_000);
    updateTask(b.db, b.actor(), task!.id, { title: 'Call the plumber (B, later)' });
    exchange(a, b);
    for (const d of [a, b]) {
      expect(getTask(d.db, d.member, task!.id)).toMatchObject({ title: 'Call the plumber (B, later)', notes: 'The kitchen sink', estimateMinutes: 15 });
    }
    expect(contents(b.db)).toEqual(contents(a.db));
  });

  it('ends up the same whatever order three devices hear from each other in', () => {
    const { a, b } = household();
    const c = device('cccc', a);
    const [t] = createTasks(a.db, a.actor(), [{ title: 'Paint the fence' }]);
    b.take(a.state());
    c.take(a.state());
    updateTask(a.db, a.actor(), t!.id, { title: 'Paint the fence white' });
    b.later(300);
    updateTask(b.db, b.actor(), t!.id, { title: 'Paint the fence green', mustDo: true });
    c.later(700);
    updateTask(c.db, c.actor(), t!.id, { notes: 'Two coats', addSubtasks: ['Buy paint'] });
    createTasks(c.db, c.actor(), [{ title: 'Return the ladder' }]);
    // C hears from B before A; A hears only from C at first.
    c.take(b.state());
    a.take(c.state());
    b.take(a.state());
    exchange(a, b, c);
    expect(contents(b.db)).toEqual(contents(a.db));
    expect(contents(c.db)).toEqual(contents(a.db));
    expect(getTask(a.db, a.member, t!.id)).toMatchObject({ title: 'Paint the fence green', mustDo: true, notes: 'Two coats' });
  });

  it('carries removals, and a removal loses to a later change', () => {
    const { a, b } = household();
    const [t] = createTasks(a.db, a.actor(), [{ title: 'Pack for the trip', subtasks: ['Socks', 'Charger'] }]);
    b.take(a.state());
    const [socks, charger] = getTask(a.db, a.member, t!.id).subtasks;
    a.later();
    updateTask(a.db, a.actor(), t!.id, { removeSubtasks: [socks!.id] });
    b.later(5000);
    // B, later and unaware, checks off the charger and renames the task.
    updateTask(b.db, b.actor(), t!.id, { checkSubtasks: [charger!.id], title: 'Pack!' });
    exchange(a, b);
    for (const d of [a, b]) {
      expect(getTask(d.db, d.member, t!.id).subtasks.map((s) => [s.title, s.done])).toEqual([['Charger', true]]);
    }
    expect(contents(b.db)).toEqual(contents(a.db));
  });

  it("keeps someone who was taken out out, whatever their own phone changed before it heard, until they're added again", () => {
    const { a, b } = household();
    const ali = a.db.insert(members).values({ email: 'ali@example.com', name: 'Ali', timezone: 'America/Chicago' }).returning().get();
    b.take(a.state());
    a.later(1000);
    removeMember(a.db, ali);
    b.later(60_000);
    b.db.update(members).set({ smartAdd: false }).where(eq(members.id, ali.id)).run();
    exchange(b, a);
    for (const d of [a, b]) expect(d.db.select().from(members).all().map((m) => m.name)).toEqual(['Sam']);
    // As a server does when Ali's phone comes back with a code, under the id it always had.
    a.later(120_000);
    a.db.insert(members).values({ id: ali.id, email: 'ali@example.com', name: 'Ali', timezone: 'America/Chicago' }).run();
    exchange(a, b);
    for (const d of [a, b]) expect(d.db.select().from(members).all().map((m) => m.name).sort()).toEqual(['Ali', 'Sam']);
    expect(contents(b.db)).toEqual(contents(a.db));
  });

  it('takes in someone taken out and added again under a new id, whichever id sorts first', () => {
    for (const [first, second] of [['a', 'b'], ['b', 'a']] as const) {
      const { a, b } = household();
      const ali = { email: 'ali@example.com', name: 'Ali', timezone: 'America/Chicago' };
      a.db.insert(members).values({ id: first, ...ali }).run();
      b.take(a.state());
      a.later();
      a.db.delete(members).where(eq(members.id, first)).run();
      a.db.insert(members).values({ id: second, ...ali }).run();
      exchange(a, b);
      for (const d of [a, b]) expect(d.db.select().from(members).all().filter((m) => m.name === 'Ali').map((m) => m.id)).toEqual([second]);
    }
  });

  it("goes on syncing with a device whose date is days ahead, and takes its changes once the date's right", () => {
    const { a, b } = household();
    const [fence, shed] = createTasks(a.db, a.actor(), [{ title: 'Fix the fence' }, { title: 'Paint the shed' }]);
    const c = device('cccc', a);
    exchange(a, b, c);
    const DAY = 86_400_000;
    // B's date is ten days on. It renames one task, removes another, and adds one.
    b.later(10 * DAY);
    updateTask(b.db, b.actor(), fence!.id, { title: 'Mend the fence' });
    b.db.delete(tasks).where(eq(tasks.id, shed!.id)).run();
    const [bins] = createTasks(b.db, b.actor(), [{ title: 'Bins out' }]);
    a.later(60_000);
    createTasks(a.db, a.actor(), [{ title: 'Call mom' }]);
    const taken = a.take(b.state());
    // When A's date gets within a day of B's, it's worth another look.
    expect(taken.ahead).toBe(1_800_000_000_000 + 9 * DAY);
    c.take(b.state());
    exchange(a, b, c);
    const titles = (d: Device) => d.db.select().from(tasks).all().map((t) => t.title).sort();
    // What's new comes in; what it changed waits, and no one is stuck.
    for (const d of [a, c]) expect(titles(d)).toEqual(['Bins out', 'Call mom', 'Fix the fence', 'Paint the shed']);
    expect(titles(b)).toEqual(['Bins out', 'Call mom', 'Mend the fence']);
    // None of the others' own times ran ahead with it.
    a.later();
    updateTask(a.db, a.actor(), bins!.id, { title: 'Bins out tonight' });
    expect(Object.values(a.state().sites).every((hlc) => parse(hlc).ms < 1_800_000_000_000 + DAY)).toBe(true);

    // B's date is put right: its changes are from now on ordinary ones, in the order they were made.
    b.later(-10 * DAY + 3 * 60_000);
    expect(pullBack(b.db, b.clock)).toBe(true);
    expect(pullBack(b.db, b.clock)).toBe(false);
    exchange(a, b, c);
    for (const d of [a, b, c]) expect(titles(d)).toEqual(['Bins out', 'Call mom', 'Mend the fence']);
    expect(contents(b.db)).toEqual(contents(a.db));
    expect(contents(c.db)).toEqual(contents(a.db));
    b.later();
    updateTask(b.db, b.actor(), fence!.id, { title: 'Fence, again' });
    exchange(a, b, c);
    expect(titles(c)).toContain('Fence, again');
  });

  it("leaves its changes as they are when it's this device's date that is behind", () => {
    const { a, b } = household();
    createTasks(a.db, a.actor(), [{ title: 'Fix the fence' }]);
    exchange(a, b);
    b.later();
    createTasks(b.db, b.actor(), [{ title: 'Call mom' }]);
    stamp(b.db, b.clock);
    const before = b.state();
    // A server that starts before it knows the time, years back.
    b.later(-3 * 365 * 86_400_000);
    expect(pullBack(b.db, b.clock)).toBe(false);
    expect(b.state()).toEqual(before);
    // With only its own changes to go by, there's no telling.
    const alone = device('dddd');
    alone.later(10 * 86_400_000);
    startCapture(alone.db);
    alone.db.insert(members).values({ email: 'jo@example.com', name: 'Jo', timezone: 'America/Chicago' }).run();
    stamp(alone.db, alone.clock);
    alone.later(-10 * 86_400_000);
    expect(pullBack(alone.db, alone.clock)).toBe(false);
  });

  it("keeps what another copy may never have had, however long it's been", () => {
    const DAY = 86_400_000;
    for (const other of ['started over', 'an old copy'] as const) {
      const { a, b } = household();
      createTasks(a.db, a.actor(), [{ title: 'Fix the fence' }]);
      b.take(a.state());
      const old = device('oldd', a);
      a.later(DAY);
      b.later(DAY);
      createTasks(b.db, b.actor(), [{ title: 'Call mom' }]);
      a.take(b.state());
      const seen = b.state().sites;
      // The household's copy is lost, and put back from one with less in it, or none.
      const again = other === 'an old copy' ? old : device('newn');
      again.later(200 * DAY);
      if (other === 'an old copy') createTasks(again.db, again.actor(), [{ title: 'Months later' }]);
      b.later(200 * DAY);
      mergeState(b.db, b.clock, again.state(), SCHEMA, { gone: seen });
      const titles = b.db.select().from(tasks).all().map((t) => t.title);
      expect(titles, other).toEqual(expect.arrayContaining(['Fix the fence', 'Call mom']));
      expect(b.db.select().from(members).all(), other).toHaveLength(1);
    }
  });

  it("doesn't bring back what was removed while a device was away longer than removals are kept", () => {
    const { a, b } = household();
    const ali = a.db.insert(members).values({ email: 'ali@example.com', name: 'Ali', timezone: 'America/Chicago' }).returning().get();
    const secret = a.db.insert(groups).values({ name: 'Surprises', privateTo: ali.id }).returning().get();
    const [old, touched] = createTasks(a.db, a.actor(), [{ title: 'Old one', subtasks: ['Step'] }, { title: 'Touched while away' }]);
    a.db.insert(tasks).values({ title: 'Ring for Sam', groupId: secret.id, updatedAt: new Date() }).run();
    b.take(a.state());
    const seen = b.state().sites;
    const DAY = 86_400_000;
    a.later(DAY);
    removeMember(a.db, ali);
    a.db.delete(tasks).where(inArray(tasks.id, [old!.id, touched!.id])).run();
    a.later(200 * DAY);
    pruneHistory(a.db, 1_800_000_000_000 + 201 * DAY);
    b.later(201 * DAY);
    updateTask(b.db, b.actor(), touched!.id, { title: 'Touched while away, just now' });
    createTasks(b.db, b.actor(), [{ title: 'New while away' }]);

    // Taken in as usual, everything from then would still be here, and go back to everyone.
    b.take(a.state());
    expect(b.db.select().from(members).all()).toHaveLength(2);
    mergeState(b.db, b.clock, a.state(), SCHEMA, { gone: seen });
    // Nothing's left of them that would look like changes the other copy lacks.
    const cells = (d: Device) => (d.db.$client.prepare(`SELECT count(*) AS n FROM sync_cells WHERE tbl = 'tasks' AND pk = ?`).get(JSON.stringify([old!.id])) as { n: number }).n;
    expect(cells(b)).toBe(0);
    a.take(b.state());
    for (const d of [a, b]) {
      expect(d.db.select().from(members).all().map((m) => m.name)).toEqual(['Sam']);
      expect(d.db.select().from(tasks).all().map((t) => t.title).sort()).toEqual(['New while away', 'Touched while away, just now']);
      expect(d.db.select().from(subtasks).all()).toEqual([]);
    }
    expect(contents(b.db)).toEqual(contents(a.db));
  });

  it('clears or removes what pointed at a row another device removed', () => {
    const { a, b } = household();
    const [t] = createTasks(a.db, a.actor(), [{ title: 'Fix the gate' }]);
    b.take(a.state());
    // A removes the task outright; B, earlier and offline, gave it a step.
    b.later(100);
    updateTask(b.db, b.actor(), t!.id, { addSubtasks: ['Buy hinges'] });
    a.later(60_000);
    a.db.delete(tasks).where(eq(tasks.id, t!.id)).run();
    exchange(a, b);
    for (const d of [a, b]) {
      expect(d.db.select().from(tasks).where(eq(tasks.id, t!.id)).get()).toBeUndefined();
      expect(d.db.select().from(subtasks).all()).toEqual([]);
    }
    expect(contents(b.db)).toEqual(contents(a.db));
  });

  it("removes a task that turns up after its private group's person was taken out, rather than showing it to everyone", () => {
    const { a, b } = household();
    const ali = a.db.insert(members).values({ email: 'ali@example.com', name: 'Ali', timezone: 'America/Chicago' }).returning().get();
    const secret = a.db.insert(groups).values({ name: 'Surprises', privateTo: ali.id }).returning().get();
    b.take(a.state());
    a.later();
    // Offline, Ali's phone adds to it while Sam takes Ali out.
    b.db.insert(tasks).values({ title: 'Ring for Sam', groupId: secret.id, updatedAt: new Date() }).run();
    b.later();
    a.later(5000);
    removeMember(a.db, ali);
    exchange(a, b);
    for (const d of [a, b]) expect(d.db.select().from(tasks).all()).toEqual([]);
    expect(contents(b.db)).toEqual(contents(a.db));
  });

  it('makes one next task when two devices finish a repeating task offline', () => {
    const { a, b } = household();
    const today = '2026-10-15';
    const [t] = createTasks(a.db, a.actor(), [{ title: 'Take out the bins', plannedDate: today, repeat: { mode: 'schedule', every: 1, unit: 'week' }, subtasks: ['Recycling'] }]);
    b.take(a.state());
    completeTasks(a.db, a.actor(), [t!.id]);
    b.later(2000);
    completeTasks(b.db, b.actor(), [t!.id]);
    exchange(a, b);
    for (const d of [a, b]) {
      const open = d.db.select().from(tasks).where(eq(tasks.status, 'open')).all();
      expect(open.map((x) => x.title)).toEqual(['Take out the bins']);
      expect(d.db.select().from(subtasks).where(eq(subtasks.taskId, open[0]!.id)).all()).toHaveLength(1);
    }
    expect(contents(b.db)).toEqual(contents(a.db));
  });

  it('puts milk on the list once when two people add it offline', () => {
    const { a, b } = household();
    const grocery = groupNamed(a, 'Groceries');
    addListItems(a.db, a.actor(), grocery, [{ name: 'Milk' }]);
    b.later(500);
    addListItems(b.db, b.actor(), groupNamed(b, 'Groceries'), [{ name: 'milk ' }, { name: 'Eggs' }]);
    exchange(a, b);
    for (const d of [a, b]) {
      expect(
        d.db
          .select()
          .from(listItems)
          .all()
          .map((i) => i.name.trim().toLowerCase())
          .sort(),
      ).toEqual(['eggs', 'milk']);
    }
    expect(contents(b.db)).toEqual(contents(a.db));
  });

  it('keeps one reminder per person per task, and a moved one goes out again on every device', () => {
    const { a, b } = household();
    const [t] = createTasks(a.db, a.actor(), [{ title: 'Call Mom' }]);
    b.take(a.state());
    const soon = new Date(Date.now() + 3_600_000);
    setReminder(a.db, a.member, t!.id, soon);
    setReminder(b.db, b.member, t!.id, new Date(soon.getTime() + 60_000));
    exchange(a, b);
    expect(a.db.select().from(reminders).all()).toHaveLength(1);
    expect(contents(b.db)).toEqual(contents(a.db));
    // B showed it; then A moves it. B shows it again at the new time.
    b.db.update(reminders).set({ sentAt: new Date(), outcome: 'sent' }).run();
    a.later(120_000);
    setReminder(a.db, a.member, t!.id, new Date(soon.getTime() + 7_200_000));
    b.take(a.state());
    expect(b.db.select().from(reminders).get()).toMatchObject({ sentAt: null, outcome: null });
  });

  it('knows when a copy is missing its own changes, so a write someone else overwrote is sent again', () => {
    const { a, b } = household();
    // The shared copy as A last wrote it.
    let shared = a.state();
    createTasks(a.db, a.actor(), [{ title: 'From A' }]);
    expect(missingMine(a.db, a.clock, shared)).toBe(true);
    shared = a.state();
    expect(missingMine(a.db, a.clock, shared)).toBe(false);
    // B, working from an older copy, writes over A's.
    createTasks(b.db, b.actor(), [{ title: 'From B' }]);
    shared = b.state();
    a.take(shared);
    expect(missingMine(a.db, a.clock, shared)).toBe(true);
    shared = a.state();
    b.take(shared);
    expect(b.db.select({ title: tasks.title }).from(tasks).all().map((t) => t.title).sort()).toEqual(['From A', 'From B']);
  });

  it('makes one person of the same email added on two devices, keeping what was handed to either', () => {
    const { a, b } = household();
    const [t1] = createTasks(a.db, a.actor(), [{ title: 'Pick up the cake' }]);
    const [t2] = createTasks(b.db, b.actor(), [{ title: 'Book the hall' }]);
    // Offline, each adds Ali and hands Ali a task.
    const aliA = a.db.insert(members).values({ email: 'ali@example.com', name: 'Ali', timezone: 'America/Chicago' }).returning().get();
    a.db.update(tasks).set({ assigneeId: aliA.id }).where(eq(tasks.id, t1!.id)).run();
    b.later(100);
    const aliB = b.db.insert(members).values({ email: 'ali@example.com', name: 'Ali K', timezone: 'America/Chicago' }).returning().get();
    b.db.update(tasks).set({ assigneeId: aliB.id }).where(eq(tasks.id, t2!.id)).run();
    exchange(a, b);
    const keep = aliA.id < aliB.id ? aliA.id : aliB.id;
    for (const d of [a, b]) {
      const alis = d.db.select().from(members).where(eq(members.email, 'ali@example.com')).all();
      expect(alis.map((m) => m.id)).toEqual([keep]);
      expect(d.db.select({ assignee: tasks.assigneeId }).from(tasks).all().map((t) => t.assignee)).toEqual([keep, keep]);
    }
    expect(contents(b.db)).toEqual(contents(a.db));
  });

  it('joins a server that has its own row for the same person without losing their tasks', () => {
    // A household on devices, where Jon is one id...
    const phone = device('phone000');
    phone.member = phone.db.insert(members).values({ email: 'jon@example.com', name: 'Jon', timezone: 'America/Chicago', role: 'admin' }).returning().get();
    seedStarterGroups(phone.db);
    createTasks(phone.db, phone.actor(), [{ title: 'From the phone' }]);
    // ...and a server that ran for months, where Jon is another.
    const server = device('server00');
    server.member = server.db.insert(members).values({ email: 'jon@example.com', name: 'Jon Martin', timezone: 'America/Chicago', role: 'admin' }).returning().get();
    createTasks(server.db, server.actor(), [{ title: 'From the server' }]);
    exchange(phone, server);
    const jons = server.db.select().from(members).where(eq(members.email, 'jon@example.com')).all();
    expect(jons).toHaveLength(1);
    for (const d of [phone, server]) {
      const made = d.db.select({ title: tasks.title, by: tasks.createdById, to: tasks.assigneeId }).from(tasks).all();
      expect(made.map((t) => t.title).sort()).toEqual(['From the phone', 'From the server']);
      expect(made.every((t) => t.by === jons[0]!.id && t.to === jons[0]!.id)).toBe(true);
    }
    expect(contents(server.db)).toEqual(contents(phone.db));
  });

  it('keeps one reminder when an older one and a new one are on the same task for the same person', () => {
    const { a, b } = household();
    const [t] = createTasks(a.db, a.actor(), [{ title: 'Call Mom' }]);
    b.take(a.state());
    // A reminder from before ids were worked out, with an id of its own.
    a.db.insert(reminders).values({ id: crypto.randomUUID(), taskId: t!.id, memberId: a.member.id, fireAt: new Date(Date.now() + 3_600_000) }).run();
    setReminder(b.db, b.member, t!.id, new Date(Date.now() + 7_200_000));
    exchange(a, b);
    expect(a.db.select().from(reminders).all()).toHaveLength(1);
    expect(contents(b.db)).toEqual(contents(a.db));
  });

  it('takes rows from before sync was on as older than any change since', () => {
    const a = device('aaaa');
    // A server that ran for a while before syncing: its rows have no times.
    const server = openDatabase(':memory:');
    const jon = server.insert(members).values({ email: 'jon@example.com', name: 'Jon', timezone: 'America/Chicago', role: 'admin' }).returning().get();
    seedStarterGroups(server);
    createTasks(server, { member: jon, via: 'app' }, [{ title: 'Old task' }]);
    const serverClock = new Clock('server00', () => 1_800_000_000_000);
    startCapture(server);
    a.take(exportState(server, serverClock, SCHEMA));
    a.member = a.db.select().from(members).get()!;
    const old = a.db.select().from(tasks).get()!;
    updateTask(a.db, a.actor(), old.id, { title: 'Old task, renamed' });
    mergeState(server, serverClock, a.state(), SCHEMA);
    expect(server.select().from(tasks).get()?.title).toBe('Old task, renamed');
    expect(stamp(server, serverClock)).toBe(0);
  });

  it('goes by where a repeating task ended up when one device skipped it and another moved it', () => {
    const next = (first: 'skip' | 'move') => {
      const { a, b } = household();
      const [mop] = createTasks(a.db, a.actor(), [{ title: 'Mop', plannedDate: '2090-01-20', repeat: { mode: 'schedule', every: 1, unit: 'week' } }]);
      a.later();
      b.later(2000);
      b.take(a.state());
      const skip = () => skipTask(a.db, a.actor(), mop!.id);
      const move = () => moveTasks(b.db, b.actor(), [mop!.id], '2090-01-21');
      if (first === 'skip') skip();
      else move();
      a.later(5000);
      b.later(5000);
      if (first === 'skip') move();
      else skip();
      exchange(a, b);
      expect(contents(b.db)).toEqual(contents(a.db));
      const { plannedDate } = getTask(a.db, a.member, mop!.id);
      completeTasks(a.db, a.actor(), [mop!.id]);
      return [plannedDate, listTasks(a.db, a.member, { query: 'Mop' })[0]!.plannedDate];
    };
    // Moved last, it's still the 20th's one, and the 27th's comes after it.
    expect(next('skip')).toEqual(['2090-01-21', '2090-01-27']);
    expect(next('move')).toEqual(['2090-01-27', '2090-02-03']);
  });

  it("takes changes from a phone that hasn't updated, and keeps what only this version has", () => {
    const { a, b } = household();
    const weekly = { mode: 'schedule', every: 1, unit: 'week' } as const;
    const [mine] = createTasks(a.db, a.actor(), [{ title: 'Water the ferns', plannedDate: '2090-01-18', repeat: weekly }]);
    moveTasks(a.db, a.actor(), [mine!.id], '2090-01-20');
    b.take(a.state());
    updateTask(b.db, b.actor(), mine!.id, { notes: 'Not the cactus' });
    const [theirs] = createTasks(b.db, b.actor(), [{ title: 'Bins out', plannedDate: '2090-01-19', repeat: weekly, remindAt: new Date(Date.now() + 3_600_000) }]);
    // What an Amble from before these columns writes.
    const state = b.state();
    for (const [table, col] of [['tasks', 'moved_from'], ['reminders', 'usual_at'], ['reminders', 'snoozed']] as const) {
      const t = state.tables[table]!;
      const at = t.cols.indexOf(col);
      expect(at).toBeGreaterThan(-1);
      state.tables[table] = {
        ...t,
        cols: t.cols.filter((_, i) => i !== at),
        rows: t.rows.map(([pk, values, hlcs]) => [pk, values.filter((_, i) => i !== at), hlcs.filter((_, i) => i !== at)]),
      };
    }
    a.take({ ...state, schema: '0009_before' });
    const row = (id: string) => a.db.select().from(tasks).where(eq(tasks.id, id)).get();
    expect(row(mine!.id)).toMatchObject({ notes: 'Not the cactus', movedFrom: { plannedDate: '2090-01-18', on: '2090-01-20' } });
    expect(row(theirs!.id)).toMatchObject({ title: 'Bins out', movedFrom: null });
    expect(a.db.select().from(reminders).get()).toMatchObject({ taskId: theirs!.id, usualAt: null, snoozed: false });
    // One made there still comes back a week on.
    completeTasks(a.db, a.actor(), [theirs!.id]);
    expect(a.db.select().from(tasks).all().find((t) => t.title === 'Bins out' && !t.completedAt)?.plannedDate).toBe('2090-01-26');
  });

  it('prunes old busy_days (>90d) without creating tombstones, prunes old tombstones (>180d), and keeps activity forever', () => {
    const now = Date.UTC(2026, 6, 1, 12); // 2026-07-01
    const a = device('aaaa');
    a.member = a.db.insert(members).values({ email: 'jon@example.com', name: 'Jon', timezone: 'America/Chicago', role: 'admin' }).returning().get();
    // 100d old vs 30d old busy_days
    a.db.insert(busyDays).values([
      { memberId: a.member.id, date: '2026-03-01', minutes: 90, events: 2 },
      { memberId: a.member.id, date: '2026-06-01', minutes: 60, events: 1 },
    ]).run();
    // Old activity (>200d) must never be deleted
    a.db.insert(activity).values({ memberId: a.member.id, via: 'app', action: 'task.created', createdAt: new Date(now - 365 * 86_400_000) }).run();
    stamp(a.db, a.clock);
    // Insert an old tombstone (200d ago) and a recent tombstone (30d ago)
    const oldHlc = formatHlc(now - 200 * 86_400_000, 0, 'aaaa0000');
    const newHlc = formatHlc(now - 30 * 86_400_000, 0, 'aaaa0000');
    a.db.$client.prepare(`INSERT INTO sync_tombstones (tbl, pk, hlc) VALUES ('tasks', '["old"]', ?), ('tasks', '["new"]', ?)`).run(oldHlc, newHlc);

    const pruned = pruneHistory(a.db, now);
    expect(pruned).toEqual({ busyDays: 1, tombstones: 1 });
    expect(a.db.select().from(busyDays).all().map((b) => b.date)).toEqual(['2026-06-01']);
    // No tombstone created for the pruned busy_day, and its sync_cells are cleaned up.
    expect(a.db.$client.prepare(`SELECT tbl, pk FROM sync_tombstones`).all()).toEqual([{ tbl: 'tasks', pk: '["new"]' }]);
    expect(a.db.$client.prepare(`SELECT pk FROM sync_cells WHERE tbl = 'busy_days'`).all()).toEqual([
      { pk: JSON.stringify([a.member.id, '2026-06-01']) },
      { pk: JSON.stringify([a.member.id, '2026-06-01']) },
      { pk: JSON.stringify([a.member.id, '2026-06-01']) },
      { pk: JSON.stringify([a.member.id, '2026-06-01']) },
    ]);
    // Activity is kept forever.
    expect(a.db.select().from(activity).all()).toHaveLength(1);
    // Sync capture recording is still enabled afterwards.
    expect((a.db.$client.prepare(`SELECT "on" FROM sync_capture WHERE id = 1`).get() as { on: number }).on).toBe(1);
  });
});
