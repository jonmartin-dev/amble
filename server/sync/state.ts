// A household's state for sync: every synced row with the time each of its fields last changed,
// and the rows that were removed and when. Merging another copy's state takes, field by field,
// whichever change is later, so every copy that has seen the same changes ends up the same, in
// whatever order they arrive. A row is gone if its removal is later than every change to it.
import type { Db } from '../db/open.ts';
import { pkExpr, quote, setRecording, stamp, syncedColumns } from './capture.ts';
import { formatHlc, isValidHlc, parse as parseHlc, SITE_LENGTH, siteOf, type Clock } from './hlc.ts';
import { SYNCED, type SyncedTable } from './tables.ts';

type Client = Db['$client'];
type Value = string | number | null;

export interface TableState {
  cols: string[];
  /** [key, values in `cols` order, when each changed ('' for before sync)]. */
  rows: [string, Value[], string[]][];
  /** [key, when it was removed]. */
  dead: [string, string][];
}

export interface SyncState {
  v: 1;
  /** The newest migration the copy that wrote it had. */
  schema: string;
  /** Each device's latest change in here, so a device can tell whether its own changes made it in. */
  sites: Record<string, string>;
  tables: Record<string, TableState>;
  /** Rows folded into others: [table, the one that went, the one that stayed]. */
  aliases?: [string, string, string][];
}

export class NewerSchema extends Error {}
export class InvalidSyncState extends Error {}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isValue = (v: unknown): v is Value => v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));

/** Canonical JSON-array primary key matching SQLite's json_array(...), rejecting whitespace tricks. */
function canonicalPk(raw: unknown): string {
  if (typeof raw !== 'string') throw new InvalidSyncState('Invalid primary key.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InvalidSyncState('Invalid primary key.');
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(isValue)) throw new InvalidSyncState('Invalid primary key.');
  return JSON.stringify(parsed);
}

function checkHlc(raw: unknown, allowEmpty: boolean): string {
  if (typeof raw !== 'string') throw new InvalidSyncState('Invalid timestamp.');
  if (raw === '' && allowEmpty) return '';
  if (!isValidHlc(raw)) throw new InvalidSyncState('Invalid timestamp.');
  return raw;
}

/**
 * Validates an incoming sync payload and puts every primary key and alias into SQLite's canonical
 * json_array() form, rejecting duplicate columns and malformed HLCs before any guard or merge looks
 * at it. A time past `maxMs` is from a device whose date is wrong: that change counts as older than
 * any other, and that removal isn't one yet, so everything else still comes in.
 */
export function normalizeSyncState(raw: unknown, maxMs = Infinity): SyncState {
  const tooFar = (hlc: string) => hlc !== '' && parseHlc(hlc).ms > maxMs;
  if (!isPlain(raw) || raw.v !== 1 || typeof raw.schema !== 'string' || raw.schema.length > 100 || !isPlain(raw.sites) || !isPlain(raw.tables)) {
    throw new InvalidSyncState("That isn't Amble's sync data.");
  }
  const sites: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw.sites)) {
    if (typeof k !== 'string' || k.length > 32) throw new InvalidSyncState('Invalid site map.');
    const latest = checkHlc(v, false);
    if (!tooFar(latest)) sites[k] = latest;
  }
  const tables: Record<string, TableState> = {};
  for (const [name, entry] of Object.entries(raw.tables)) {
    if (!isPlain(entry) || !Array.isArray(entry.cols) || !Array.isArray(entry.rows) || !Array.isArray(entry.dead)) {
      throw new InvalidSyncState(`Invalid table ${name}.`);
    }
    const cols: string[] = [];
    const seenCols = new Set<string>();
    for (const c of entry.cols) {
      if (typeof c !== 'string' || seenCols.has(c)) throw new InvalidSyncState(`Duplicate or invalid column in ${name}.`);
      seenCols.add(c);
      cols.push(c);
    }
    const rows: TableState['rows'] = [];
    for (const r of entry.rows) {
      if (!Array.isArray(r) || r.length !== 3 || !Array.isArray(r[1]) || !Array.isArray(r[2])) throw new InvalidSyncState(`Invalid row in ${name}.`);
      if (r[1].length !== cols.length || r[2].length !== cols.length || !r[1].every(isValue)) throw new InvalidSyncState(`Invalid row values in ${name}.`);
      rows.push([canonicalPk(r[0]), [...(r[1] as Value[])], r[2].map((h) => checkHlc(h, true)).map((h) => (tooFar(h) ? '' : h))]);
    }
    const dead: TableState['dead'] = [];
    for (const d of entry.dead) {
      if (!Array.isArray(d) || d.length !== 2) throw new InvalidSyncState(`Invalid tombstone in ${name}.`);
      const at = checkHlc(d[1], true);
      if (!tooFar(at)) dead.push([canonicalPk(d[0]), at]);
    }
    tables[name] = { cols, rows, dead };
  }
  let aliases: [string, string, string][] | undefined;
  if (raw.aliases !== undefined) {
    if (!Array.isArray(raw.aliases)) throw new InvalidSyncState('Invalid aliases.');
    aliases = [];
    for (const a of raw.aliases) {
      if (!Array.isArray(a) || a.length !== 3 || typeof a[0] !== 'string') throw new InvalidSyncState('Invalid alias.');
      aliases.push([a[0], canonicalPk(a[1]), canonicalPk(a[2])]);
    }
  }
  return { v: 1, schema: raw.schema, sites, tables, ...(aliases ? { aliases } : {}) };
}

const max = (a: string | undefined, b: string | undefined) => ((a ?? '') > (b ?? '') ? (a ?? '') : (b ?? ''));

function cellsOf(client: Client, table: string) {
  const out = new Map<string, Map<string, string>>();
  for (const { pk, col, hlc } of client.prepare(`SELECT pk, col, hlc FROM sync_cells WHERE tbl = ?`).all(table) as { pk: string; col: string; hlc: string | null }[]) {
    let row = out.get(pk);
    if (!row) out.set(pk, (row = new Map()));
    row.set(col, hlc ?? '');
  }
  return out;
}

function tombstonesOf(client: Client, table: string) {
  return new Map(
    (client.prepare(`SELECT pk, hlc FROM sync_tombstones WHERE tbl = ?`).all(table) as { pk: string; hlc: string | null }[]).map((r) => [r.pk, r.hlc ?? ''] as const),
  );
}

function rowsOf(client: Client, t: SyncedTable, cols: string[]) {
  const out = new Map<string, Value[]>();
  const sql = `SELECT ${pkExpr(t)} AS __pk, ${cols.map(quote).join(', ')} FROM ${quote(t.name)}`;
  for (const r of client.prepare(sql).raw().all() as Value[][]) out.set(r[0] as string, r.slice(1));
  return out;
}

/**
 * Compact fingerprint of the current synced state, computed from indexed sync metadata without
 * exporting or serializing every table. Changes whenever any synced cell, tombstone, or alias
 * changes, or a row comes in, which may have no time from before its device recorded changes.
 */
export function stateFingerprint(db: Db, clock: Clock, schema: string): string {
  stamp(db, clock);
  const client = db.$client;
  const sites = client
    .prepare(
      `SELECT site, max(h) AS h, count(*) AS n FROM (
         SELECT substr(hlc, -${SITE_LENGTH}) AS site, hlc AS h FROM sync_cells WHERE hlc IS NOT NULL
         UNION ALL
         SELECT substr(hlc, -${SITE_LENGTH}) AS site, hlc AS h FROM sync_tombstones WHERE hlc IS NOT NULL
       ) GROUP BY site ORDER BY site`,
    )
    .all() as { site: string; h: string; n: number }[];
  const counts = client
    .prepare(
      `SELECT
         (SELECT count(*) FROM sync_cells) AS cells,
         (SELECT count(*) FROM sync_tombstones) AS dead,
         (SELECT count(*) FROM sync_aliases) AS aliases,
         ${SYNCED.map((t) => `(SELECT count(*) FROM ${quote(t.name)}) AS ${quote(t.name)}`).join(', ')}`,
    )
    .get() as Record<string, number>;
  return JSON.stringify([schema, counts, sites]);
}

const BUSY_DAYS_RETENTION_DAYS = 90;
/** How long a removal is kept for copies that haven't heard of it. One that comes back later needs `gone` (mergeState). */
export const TOMBSTONE_RETENTION_DAYS = 180;

/**
 * Removes old busy_days (>90d) and old sync_tombstones (>180d) so sync payloads and SQLite stay
 * bounded over years of use. Activity history is kept forever. Runs with sync recording paused so
 * pruning busy_days does not create tombstones.
 */
export function pruneHistory(db: Db, now = Date.now()): { busyDays: number; tombstones: number } {
  const client = db.$client;
  const busyCutoff = Temporal.Instant.fromEpochMilliseconds(now - BUSY_DAYS_RETENTION_DAYS * 86_400_000)
    .toZonedDateTimeISO('UTC')
    .toPlainDate()
    .toString();
  const tombstoneCutoff = formatHlc(Math.max(0, now - TOMBSTONE_RETENTION_DAYS * 86_400_000));
  return db.transaction(() => {
    const cap = client.prepare(`SELECT "on" FROM sync_capture WHERE id = 1`).get() as { on: number } | undefined;
    const wasOn = cap?.on === 1;
    if (wasOn) setRecording(db, false);
    try {
      const busyRes = client.prepare(`DELETE FROM busy_days WHERE date < ?`).run(busyCutoff);
      client.prepare(`DELETE FROM sync_cells WHERE tbl = 'busy_days' AND json_extract(pk, '$[1]') < ?`).run(busyCutoff);
      const deadRes = client.prepare(`DELETE FROM sync_tombstones WHERE hlc IS NOT NULL AND hlc < ?`).run(tombstoneCutoff);
      return { busyDays: busyRes.changes, tombstones: deadRes.changes };
    } finally {
      if (wasOn) setRecording(db, true);
    }
  });
}

/** Everything this copy has, for writing out. Stamps changes still waiting for a time first. */
export function exportState(db: Db, clock: Clock, schema: string): SyncState {
  stamp(db, clock);
  const client = db.$client;
  return db.transaction(() => {
    const tables: Record<string, TableState> = {};
    const sites: Record<string, string> = {};
    const note = (hlc: string) => {
      if (!hlc) return;
      const site = siteOf(hlc);
      if ((sites[site] ?? '') < hlc) sites[site] = hlc;
    };
    for (const t of SYNCED) {
      const cols = syncedColumns(client, t);
      const cells = cellsOf(client, t.name);
      const rows: TableState['rows'] = [];
      for (const [pk, values] of rowsOf(client, t, cols)) {
        const times = cells.get(pk);
        const hlcs = cols.map((c) => times?.get(c) ?? '');
        hlcs.forEach(note);
        rows.push([pk, values, hlcs]);
      }
      const dead: TableState['dead'] = [];
      for (const [pk, hlc] of tombstonesOf(client, t.name)) {
        note(hlc);
        dead.push([pk, hlc]);
      }
      tables[t.name] = { cols, rows, dead };
    }
    return { v: 1, schema, sites, tables, aliases: aliasesOf(db) };
  });
}

/** The row one was folded into, as far as that goes, or the row itself. */
export function foldedInto(aliases: SyncState['aliases'], tbl: string, pk: string): string {
  const into = new Map(aliases?.filter(([t]) => t === tbl).map(([, from, to]) => [from, to]));
  let at = pk;
  for (let i = 0; i <= into.size && into.has(at); i++) at = into.get(at)!;
  return at;
}

/** The rows folded into others here. */
export const aliasesOf = (db: Db) => db.$client.prepare(`SELECT tbl, from_pk, to_pk FROM sync_aliases`).raw().all() as NonNullable<SyncState['aliases']>;

/**
 * Counts someone's private groups here, and what's in them, as added now. Taking someone out of a
 * household removes those there, and once they're back that would reach their own devices too.
 */
export function keepPrivate(db: Db, memberId: string) {
  const client = db.$client;
  const own = `SELECT id FROM groups WHERE private_to = ?`;
  for (const t of SYNCED) {
    const cols = syncedColumns(client, t);
    const theirs = t.name === 'groups' ? 'private_to = ?' : cols.includes('group_id') ? `group_id IN (${own})` : cols.includes('task_id') ? `task_id IN (SELECT id FROM tasks WHERE group_id IN (${own}))` : null;
    if (!theirs) continue;
    client
      .prepare(`INSERT INTO sync_cells (tbl, pk, col, hlc) SELECT ?, ${pkExpr(t)}, ?, NULL FROM ${quote(t.name)} WHERE ${theirs} ON CONFLICT(tbl, pk, col) DO UPDATE SET hlc = NULL`)
      .run(t.name, t.pk[0], memberId);
  }
}

/** Whose changes a state is missing: true if this device made a change it doesn't have yet. */
export function missingMine(db: Db, clock: Clock, remote: SyncState | null): boolean {
  stamp(db, clock);
  const mine = db.$client
    .prepare(
      `SELECT max(h) AS h FROM (SELECT max(hlc) AS h FROM sync_cells WHERE substr(hlc, -${clock.site.length}) = ? UNION ALL SELECT max(hlc) FROM sync_tombstones WHERE substr(hlc, -${clock.site.length}) = ?)`,
    )
    .get(clock.site, clock.site) as { h: string | null };
  if (!mine.h) return remote == null;
  return (remote?.sites[clock.site] ?? '') < mine.h;
}

/**
 * Whether this copy has any change another copy lacks, its own or one it took in from elsewhere: for
 * a device carrying changes between two places (the household's server, and the Drive file the
 * household is moving from), where missingMine would only see its own.
 */
export function missingAny(db: Db, clock: Clock, remote: SyncState | null): boolean {
  stamp(db, clock);
  const latest = db.$client
    .prepare(
      `SELECT site, max(h) AS h FROM (SELECT substr(hlc, -${SITE_LENGTH}) AS site, hlc AS h FROM sync_cells UNION ALL SELECT substr(hlc, -${SITE_LENGTH}), hlc FROM sync_tombstones) GROUP BY site`,
    )
    .all() as { site: string; h: string }[];
  if (!latest.length) return remote == null;
  return latest.some((l) => (remote?.sites[l.site] ?? '') < l.h);
}

const where = (t: SyncedTable) => t.pk.map((c) => `${quote(c)} = ?`).join(' AND ');

export interface MergeResult {
  /** Rows added, changed or removed here. */
  changed: number;
}

/**
 * Takes in another copy's state. Fields and removals that are later than this copy's win; the
 * rest stay. Two rows that are really one (the same email on two people) become one, the same way
 * on every copy. Afterwards, references to rows that are gone move to the row that took their
 * place, or are settled the way the schema says (cleared, or removed with them), and the few rules
 * that span rows are put right again.
 *
 * `gone` is for a copy that was away so long that removals since may have been pruned: each
 * device's latest change in the other copy when this one last looked. What that copy knew, down to
 * its last change, and has now neither as a row nor as removed was removed there, so it goes here too.
 */
export function mergeState(db: Db, clock: Clock, raw: SyncState, schema: string, { gone }: { gone?: Record<string, string> } = {}): MergeResult {
  const remote = normalizeSyncState(raw, clock.maxAcceptableMs());
  if (remote.schema > schema) throw new NewerSchema(`That copy was written by a newer Amble (${remote.schema}).`);
  // Local changes get their times first, so they can be weighed against the incoming ones.
  stamp(db, clock);
  for (const hlc of Object.values(remote.sites)) clock.see(hlc);
  const client = db.$client;
  let changed = 0;
  // References are settled by hand below, so a removal arriving here doesn't clear them first.
  // (SQLite only changes this outside a transaction.)
  const enforced = !client.inTransaction;
  if (enforced) client.pragma('foreign_keys = OFF');
  // Known before anything goes, since a task whose private group is gone looks like any other.
  const privateGroups = new Set((client.prepare(`SELECT id FROM groups WHERE private_to IS NOT NULL`).all() as { id: string }[]).map((g) => g.id));
  const theirGroups = remote.tables.groups;
  const privateAt = theirGroups?.cols.indexOf('private_to') ?? -1;
  for (const [pk, values] of theirGroups?.rows ?? []) if (privateAt >= 0 && values[privateAt] != null) privateGroups.add((JSON.parse(pk) as string[])[0]!);
  try {
    db.transaction(() => {
      const addAlias = client.prepare(`INSERT OR IGNORE INTO sync_aliases (tbl, from_pk, to_pk) VALUES (?, ?, ?)`);
      for (const [tbl, from, to] of remote.aliases ?? []) addAlias.run(tbl, from, to);
      const record = (on: boolean) => setRecording(db, on);
      record(false);
      try {
        for (const t of SYNCED) {
          const theirs = remote.tables[t.name];
          if (!theirs) continue;
          if (gone) changed += dropGone(client, t, theirs, knownTo(remote, gone));
          changed += mergeTable(client, t, theirs, record);
        }
      } finally {
        record(true);
      }
      // Whatever this copy does to settle things is its own change, so it's recorded like one.
      followAliases(client);
      settleReferences(client, privateGroups);
      reconcile(client);
      for (const t of SYNCED) {
        client.prepare(`DELETE FROM sync_cells WHERE tbl = ? AND pk NOT IN (SELECT ${pkExpr(t)} FROM ${quote(t.name)})`).run(t.name);
      }
    });
  } finally {
    if (enforced) client.pragma('foreign_keys = ON');
  }
  stamp(db, clock);
  return { changed };
}

/**
 * Whether the other copy had heard of a change. Copies pass on everything they have, so one that has
 * a device's later change had its earlier ones too. A field from before sync was on has no time to
 * tell by: the copy had it if it still knows the latest there was when this one last looked (`seen`).
 * A copy that started over since, or lost what this one last sent, knows neither.
 */
function knownTo(remote: SyncState, seen: Record<string, string>) {
  const has = (hlc: string) => hlc !== '' && hlc <= (remote.sites[siteOf(hlc)] ?? '');
  const same = has(Object.values(seen).reduce(max, ''));
  return (hlc: string) => (hlc === '' ? same : has(hlc));
}

/** Takes out rows the other copy knew all of and has forgotten since, having removed them (`gone` in mergeState). */
function dropGone(client: Client, t: SyncedTable, theirs: TableState, known: (hlc: string) => boolean): number {
  const there = new Set([...theirs.rows, ...theirs.dead].map(([pk]) => pk));
  const cols = syncedColumns(client, t);
  const cells = cellsOf(client, t.name);
  const remove = client.prepare(`DELETE FROM ${quote(t.name)} WHERE ${where(t)}`);
  let dropped = 0;
  for (const [pk] of rowsOf(client, t, t.pk)) {
    if (there.has(pk) || !cols.every((c) => known(cells.get(pk)?.get(c) ?? ''))) continue;
    remove.run(...(JSON.parse(pk) as Value[]));
    dropped++;
  }
  return dropped;
}

/** The table's unique column sets other than its primary key, like members' email. */
function uniqueSets(client: Client, table: string): string[][] {
  const indexes = client.prepare(`PRAGMA index_list(${quote(table)})`).all() as { name: string; unique: number; origin: string }[];
  return indexes
    .filter((i) => i.unique && i.origin !== 'pk')
    .map((i) => (client.prepare(`PRAGMA index_info(${quote(i.name)})`).all() as { name: string }[]).map((c) => c.name));
}

function mergeTable(client: Client, t: SyncedTable, theirs: TableState, record: (on: boolean) => void): number {
  const cols = syncedColumns(client, t);
  const known = new Set(cols);
  const local = rowsOf(client, t, cols);
  const cells = cellsOf(client, t.name);
  const tombs = tombstonesOf(client, t.name);
  const theirDead = new Map(theirs.dead);
  const folded = new Set((client.prepare(`SELECT from_pk FROM sync_aliases WHERE tbl = ?`).all(t.name) as { from_pk: string }[]).map((a) => a.from_pk));
  const uniques = uniqueSets(client, t.name);
  const upsertCell = client.prepare(`INSERT INTO sync_cells (tbl, pk, col, hlc) VALUES (?, ?, ?, ?) ON CONFLICT(tbl, pk, col) DO UPDATE SET hlc = excluded.hlc`);
  const upsertTomb = client.prepare(`INSERT INTO sync_tombstones (tbl, pk, hlc) VALUES (?, ?, ?) ON CONFLICT(tbl, pk) DO UPDATE SET hlc = excluded.hlc`);
  const dropTomb = client.prepare(`DELETE FROM sync_tombstones WHERE tbl = ? AND pk = ?`);
  const dropCells = client.prepare(`DELETE FROM sync_cells WHERE tbl = ? AND pk = ?`);
  const remove = client.prepare(`DELETE FROM ${quote(t.name)} WHERE ${where(t)}`);
  const addAlias = client.prepare(`INSERT OR REPLACE INTO sync_aliases (tbl, from_pk, to_pk) VALUES (?, ?, ?)`);
  let changed = 0;

  const idAt = theirs.cols.indexOf('id');
  /**
   * The latest change that keeps a row from an earlier removal: any to it, except for people. Someone
   * taken out stays out whatever their own phone changed before it heard; only adding them again,
   * which times their id again, brings them back.
   */
  const keeps = (pk: string, hlcs: string[] = []) => {
    const mine = cells.get(pk);
    if (t.name === 'members') return max(mine?.get('id'), hlcs[idAt]);
    return [...(mine?.values() ?? []), ...hlcs].reduce(max, '');
  };

  const kill = (pk: string, hlc: string) => {
    if (local.has(pk)) {
      remove.run(...(JSON.parse(pk) as Value[]));
      local.delete(pk);
      changed++;
    }
    dropCells.run(t.name, pk);
    upsertTomb.run(t.name, pk, hlc);
  };

  /** A local row other than `pk` that the incoming one would clash with on a unique field. */
  const clashWith = (pk: string, byCol: Map<string, Value>) => {
    for (const set of uniques) {
      const values = set.map((c) => byCol.get(c));
      // NULLs never clash in a unique index.
      if (values.some((v) => v == null)) continue;
      const row = client
        .prepare(`SELECT ${pkExpr(t)} AS pk FROM ${quote(t.name)} WHERE ${set.map((c) => `${quote(c)} = ?`).join(' AND ')} AND ${pkExpr(t)} != ?`)
        .get(...(values as Value[]), pk) as { pk: string } | undefined;
      if (row) return row.pk;
    }
    return null;
  };

  // Removals of rows they no longer have at all. First, so someone taken out and added again
  // (the same email under a new id) isn't taken for one person made twice.
  const theirRows = new Set(theirs.rows.map((r) => r[0]));
  for (const [pk, hlc] of theirs.dead) {
    if (theirRows.has(pk)) continue;
    if (local.has(pk) && keeps(pk) >= hlc) continue;
    if ((tombs.get(pk) ?? '') >= hlc && !local.has(pk)) continue;
    kill(pk, max(hlc, tombs.get(pk)));
  }

  for (const [pk, values, hlcs] of theirs.rows) {
    // Folded into another row already: it lives on as that one.
    if (folded.has(pk)) continue;
    const mine = cells.get(pk);
    const tomb = max(tombs.get(pk), theirDead.get(pk));
    // The later of each field.
    const wins: { col: string; value: Value; hlc: string }[] = [];
    theirs.cols.forEach((col, i) => {
      if (!known.has(col)) return;
      const ours = mine?.get(col) ?? '';
      const theirsAt = hlcs[i] ?? '';
      if (theirsAt > ours || (!local.has(pk) && theirsAt >= ours)) wins.push({ col, value: values[i] ?? null, hlc: theirsAt });
    });
    // A removal wins only if it's later than every change; the same moment is a row kept.
    const alive = !tomb || keeps(pk, hlcs) >= tomb;
    if (!alive) {
      kill(pk, tomb);
      continue;
    }
    if (local.has(pk)) {
      if (wins.length === 0) continue;
      const extra = t.name === 'reminders' && wins.some((w) => w.col === 'fire_at') ? `, sent_at = NULL, outcome = NULL` : '';
      client
        .prepare(`UPDATE ${quote(t.name)} SET ${wins.map((w) => `${quote(w.col)} = ?`).join(', ')}${extra} WHERE ${where(t)}`)
        .run(...wins.map((w) => w.value), ...(JSON.parse(pk) as Value[]));
    } else {
      const present = theirs.cols.filter((c) => known.has(c));
      const byCol = new Map(theirs.cols.map((c, i) => [c, values[i] ?? null]));
      const clash = clashWith(pk, byCol);
      if (clash) {
        // The same thing made twice: every copy keeps the smaller key and folds the other into it.
        const keep = pk < clash ? pk : clash;
        addAlias.run(t.name, keep === pk ? clash : pk, keep);
        if (keep === clash) continue;
        // Theirs stays, so ours goes; that removal is this copy's change, for the others to hear.
        record(true);
        remove.run(...(JSON.parse(clash) as Value[]));
        record(false);
        local.delete(clash);
      }
      client.prepare(`INSERT INTO ${quote(t.name)} (${present.map(quote).join(', ')}) VALUES (${present.map(() => '?').join(', ')})`).run(...present.map((c) => byCol.get(c)!));
      if (tombs.has(pk)) dropTomb.run(t.name, pk);
    }
    changed++;
    for (const w of wins) if (w.hlc) upsertCell.run(t.name, pk, w.col, w.hlc);
  }

  return changed;
}

/** Foreign keys pointing at a table, as [child table, its column]. Single-column keys only. */
function referencesTo(client: Client, parent: string) {
  const out: [string, string][] = [];
  const tables = client.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[];
  for (const { name } of tables) {
    for (const k of client.prepare(`PRAGMA foreign_key_list(${quote(name)})`).all() as { table: string; from: string; seq: number }[]) {
      if (k.table === parent && k.seq === 0) out.push([name, k.from]);
    }
  }
  return out;
}

/** Moves everything that points at a folded row onto the one that took its place, then removes it. */
function followAliases(client: Client) {
  const aliases = client.prepare(`SELECT tbl, from_pk, to_pk FROM sync_aliases`).all() as { tbl: string; from_pk: string; to_pk: string }[];
  for (const { tbl, from_pk, to_pk } of aliases) {
    const t = SYNCED.find((s) => s.name === tbl);
    if (!t || t.pk.length !== 1) continue;
    const [from] = JSON.parse(from_pk) as Value[];
    const [to] = JSON.parse(to_pk) as Value[];
    for (const [child, col] of referencesTo(client, tbl)) {
      // A row that would clash where it lands (the same day, a reminder on the same task) gives way.
      client.prepare(`UPDATE OR IGNORE ${quote(child)} SET ${quote(col)} = ? WHERE ${quote(col)} = ?`).run(to, from);
      client.prepare(`DELETE FROM ${quote(child)} WHERE ${quote(col)} = ?`).run(from);
    }
    client.prepare(`DELETE FROM ${quote(tbl)} WHERE ${where(t)}`).run(from);
  }
}

/**
 * A row can arrive pointing at one another device removed or folded. Each reference moves to the
 * row that took its place if there is one; otherwise it's settled as its foreign key says: removed
 * along with it (ON DELETE CASCADE) or cleared. A task whose private group is gone is removed too,
 * since in no group everyone would see it.
 */
function settleReferences(client: Client, privateGroups: Set<string>) {
  for (let pass = 0; pass < 10; pass++) {
    const broken = client.prepare('PRAGMA foreign_key_check').all() as { table: string; rowid: number; parent: string; fkid: number }[];
    if (broken.length === 0) return;
    const keys = new Map<string, { id: number; from: string; on_delete: string }[]>();
    for (const b of broken) {
      if (!keys.has(b.table)) keys.set(b.table, client.prepare(`PRAGMA foreign_key_list(${quote(b.table)})`).all() as { id: number; from: string; on_delete: string }[]);
      const fk = keys.get(b.table)!.filter((k) => k.id === b.fkid);
      if (fk.length === 1) {
        const value = (client.prepare(`SELECT ${quote(fk[0]!.from)} AS v FROM ${quote(b.table)} WHERE rowid = ?`).get(b.rowid) as { v: Value } | undefined)?.v;
        const alias = client.prepare(`SELECT to_pk FROM sync_aliases WHERE tbl = ? AND from_pk = json_array(?)`).get(b.parent, value) as { to_pk: string } | undefined;
        if (alias) {
          const [to] = JSON.parse(alias.to_pk) as Value[];
          client.prepare(`UPDATE OR IGNORE ${quote(b.table)} SET ${quote(fk[0]!.from)} = ? WHERE rowid = ?`).run(to, b.rowid);
          client.prepare(`DELETE FROM ${quote(b.table)} WHERE rowid = ? AND ${quote(fk[0]!.from)} = ?`).run(b.rowid, value);
          continue;
        }
      }
      const secret = b.table === 'tasks' && fk[0]?.from === 'group_id' && privateGroups.has((client.prepare(`SELECT group_id AS g FROM tasks WHERE rowid = ?`).get(b.rowid) as { g: string } | undefined)?.g ?? '');
      // tasks.list_id says nothing about removals in databases migration 0009 made, and it's cleared as the schema says.
      if (fk[0]?.on_delete !== 'CASCADE' && !secret) {
        client.prepare(`UPDATE ${quote(b.table)} SET ${fk.map((k) => `${quote(k.from)} = NULL`).join(', ')} WHERE rowid = ?`).run(b.rowid);
      } else client.prepare(`DELETE FROM ${quote(b.table)} WHERE rowid = ?`).run(b.rowid);
    }
  }
}

/**
 * Rules that span rows, which two devices can each keep while breaking them together: a repeating
 * task has one open task at a time, and a list has one of each item still to get. The earliest
 * stays; every device picks the same one.
 */
function reconcile(client: Client) {
  const extraRepeats = client
    .prepare(
      `SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY series_id ORDER BY created_at, id) AS n FROM tasks WHERE status = 'open' AND series_id IS NOT NULL) WHERE n > 1`,
    )
    .all() as { id: string }[];
  for (const { id } of extraRepeats) client.prepare(`UPDATE tasks SET status = 'archived', updated_at = ? WHERE id = ?`).run(Date.now(), id);

  const extraItems = client
    .prepare(
      `SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY group_id, lower(trim(name)) ORDER BY created_at, id) AS n FROM list_items WHERE checked_at IS NULL) WHERE n > 1`,
    )
    .all() as { id: string }[];
  for (const { id } of extraItems) client.prepare(`DELETE FROM list_items WHERE id = ?`).run(id);
}
