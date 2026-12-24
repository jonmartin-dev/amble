import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useState } from 'react';
import Add from '~icons/material-symbols/add-rounded';
import ChevronRight from '~icons/material-symbols/chevron-right-rounded';
import ExpandMore from '~icons/material-symbols/expand-more-rounded';
import Search from '~icons/material-symbols/search-rounded';
import Sparkle from '~icons/material-symbols/auto-awesome-outline-rounded';
import { OrganizeSheet } from '../components/OrganizeSheet.tsx';
import { GroupIcon, tone } from '../components/icons.tsx';
import { MoveSheet } from '../components/MoveSheet.tsx';
import { GroupSheet } from '../components/GroupSheet.tsx';
import { PageHeader } from '../components/PageHeader.tsx';
import { TaskRow } from '../components/TaskRow.tsx';
import { Chip, ListLink, ScrollRow, SectionTitle, titleAction } from '../components/ui.tsx';
import type { Group, Task } from '../lib/api.ts';
import { todayIso } from '../lib/dates.ts';
import { expressive } from '../lib/motion.ts';
import { useAi, useGroups, useMe, useMembers, useTasks } from '../lib/queries.ts';
import { useSyncState } from '../lib/sync.ts';
import { useToday } from '../lib/today.ts';

// A group shows this many tasks to begin with, and this many more at a time. Hundreds of rows at
// once take seconds to build on a slow phone, and nobody reads that far down.
const FIRST = 20;
const MORE = 50;
// The most the server hands over at once.
const MOST = 1000;

function GroupSection({
  group,
  tasks,
  render,
}: {
  group: Pick<Group, 'name' | 'icon' | 'color'> & { id?: string };
  tasks: Task[];
  render: (t: Task) => React.ReactNode;
}) {
  // Until it's opened or closed by hand, an empty group shows closed, so a just-made one is plain to
  // see without spreading out, and it opens once something's in it.
  const [toggled, setOpen] = useState<boolean | null>(null);
  const open = toggled ?? tasks.length > 0;
  const [shown, setShown] = useState(FIRST);
  const rest = tasks.length - shown;
  return (
    <section className="mt-3" data-group={group.id}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full items-center gap-3 rounded-3xl px-1 py-2 text-left"
      >
        <span className={`grid size-10 place-items-center rounded-2xl ${tone(group.color)}`}>
          <GroupIcon name={group.icon} className="size-5" />
        </span>
        <span className="min-w-0 flex-1 font-medium wrap-anywhere">{group.name}</span>
        <span className="text-sm text-on-surface-variant">{tasks.length}</span>
        <motion.span animate={{ rotate: open ? 0 : -90 }} transition={expressive.fastSpatial}>
          <ExpandMore className="size-6 text-on-surface-variant" aria-hidden />
        </motion.span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.ul
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={expressive.defaultSpatial}
            className="flex flex-col gap-2 overflow-hidden pt-1"
          >
            {tasks.length === 0 && <li className="rounded-3xl bg-surface-low px-4 py-3 text-sm text-on-surface-variant">Nothing open here.</li>}
            <AnimatePresence initial={false} mode="popLayout">
              {tasks.slice(0, shown).map((t) => (
                <motion.li key={t.id} layout="position" exit={{ opacity: 0, scale: 0.95 }} transition={expressive.defaultSpatial}>
                  {render(t)}
                </motion.li>
              ))}
            </AnimatePresence>
            {rest > 0 && (
              <li>
                <button type="button" onClick={() => setShown((n) => n + MORE)} className="h-12 w-full rounded-full text-sm font-medium text-primary hover:bg-surface-low">
                  Show {Math.min(rest, MORE)} more
                </button>
              </li>
            )}
          </motion.ul>
        )}
      </AnimatePresence>
    </section>
  );
}

export function Backlog() {
  const me = useMe();
  const { data: household } = useMembers();
  const { data: groups } = useGroups();
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery('');
      return;
    }
    const t = setTimeout(() => setDebouncedQuery(trimmed), 150);
    return () => clearTimeout(t);
  }, [query]);
  const [mine, setMine] = useState(false);
  const [unplanned, setUnplanned] = useState(false);
  const [moving, setMoving] = useState<Task | null>(null);
  // Which "New" was tapped, so the sheet opens on that kind.
  const [creating, setCreating] = useState<'tasks' | 'list' | null>(null);
  // A task group just made, brought into view once it's drawn, so it's plain where it went.
  const [made, setMade] = useState<string | null>(null);
  useEffect(() => {
    if (!made) return;
    const el = document.querySelector(`[data-group="${made}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setMade(null);
  }, [made, groups]);
  const [tidying, setTidying] = useState(false);
  const { data: ai } = useAi();
  const { online } = useSyncState();
  const params: Record<string, string> = { limit: String(MOST) };
  if (debouncedQuery) params.q = debouncedQuery;
  if (mine && me) params.assignee = me.id;
  if (unplanned) params.unplanned = '1';
  const { data: tasks } = useTasks(params);
  const today = useToday();

  const render = (t: Task) => <TaskRow task={t} today={today} meId={me?.id ?? ''} onMove={setMoving} showDay showGroup={false} />;
  // A search finds lists by name too. They have no person or day, so the filters leave them out.
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const lists = groups?.filter((g) => g.kind === 'list' && words.every((w) => g.name.toLowerCase().includes(w))) ?? [];
  const taskGroups = groups?.filter((g) => g.kind === 'tasks') ?? [];
  const ungrouped = tasks?.filter((t) => !t.groupId) ?? [];
  const filtering = Boolean(query.trim() || mine || unplanned);
  const showLists = !filtering || (words.length > 0 && !mine && !unplanned && lists.length > 0);

  return (
    <>
      <PageHeader title="Backlog" />

      <label className="flex items-center gap-3 rounded-full bg-surface-high px-4 py-3">
        <Search className="size-5 text-on-surface-variant" aria-hidden />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search tasks and lists"
          aria-label="Search tasks and lists"
          className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-on-surface-variant"
        />
      </label>
      <ScrollRow className="-mx-4 mt-1 -mb-2 flex gap-2 overflow-x-auto px-4 py-2">
        {(household?.members.length ?? 0) > 1 && (
          <Chip selected={mine} onClick={() => setMine((v) => !v)}>
            Just mine
          </Chip>
        )}
        <Chip selected={unplanned} onClick={() => setUnplanned((v) => !v)}>
          Not planned yet
        </Chip>
        {ai?.available && online && (tasks?.length ?? 0) > 1 && !filtering && (
          <Chip onClick={() => setTidying(true)} icon={<Sparkle aria-hidden />}>
            Tidy up
          </Chip>
        )}
      </ScrollRow>

      {/* Lists come first, always with a way to start one, so a new list is never hunted for
          under every task. */}
      {showLists && (
        <>
          <SectionTitle
            action={
              !filtering && (
                <button type="button" onClick={() => setCreating('list')} className={`${titleAction} flex items-center gap-1`}>
                  <Add className="size-5" aria-hidden />
                  New list
                </button>
              )
            }
          >
            Lists
          </SectionTitle>
          {groups && lists.length === 0 && (
            <p className="rounded-3xl bg-surface-low p-5 text-on-surface-variant">No lists yet. Groceries, packing, gift ideas and the like go on one.</p>
          )}
          <ul className="flex flex-col gap-2">
            {lists.map((g) => (
              <li key={g.id}>
                <ListLink
                  groupId={g.id}
                  className={(open) =>
                    `flex items-center gap-4 rounded-3xl p-3 pr-4 transition-colors ${open ? 'bg-secondary-container' : 'bg-surface-low hover:bg-surface-container'}`
                  }
                >
                  <span className={`grid size-12 place-items-center rounded-2xl ${tone(g.color)}`}>
                    <GroupIcon name={g.icon} className="size-6" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium wrap-anywhere">{g.name}</span>
                    <span className="block text-sm text-on-surface-variant">
                      {g.open === 0 ? 'Nothing on it' : `${g.open} ${g.open === 1 ? 'item' : 'items'}`}
                    </span>
                  </span>
                  <ChevronRight className="size-6 text-on-surface-variant" aria-hidden />
                </ListLink>
              </li>
            ))}
          </ul>
        </>
      )}

      <SectionTitle
        action={
          !filtering && (
            <button type="button" onClick={() => setCreating('tasks')} className={`${titleAction} flex items-center gap-1`}>
              <Add className="size-5" aria-hidden />
              New group
            </button>
          )
        }
      >
        Tasks
      </SectionTitle>
      {tasks && tasks.length === 0 && (
        <p className="rounded-3xl bg-surface-low p-5 text-on-surface-variant">
          {!filtering ? 'No tasks yet. Add one with the plus button.' : showLists ? 'No tasks match.' : 'Nothing matches.'}
        </p>
      )}
      {tasks && tasks.length >= MOST && <p className="px-1 text-sm text-on-surface-variant">These are the first {MOST} tasks. Search finds the rest.</p>}
      {taskGroups.map((g) => {
        const inGroup = tasks?.filter((t) => t.groupId === g.id) ?? [];
        // Empty groups show too, unless it's a search or filter, so one just made doesn't seem to vanish.
        return (inGroup.length > 0 || !filtering) && <GroupSection key={g.id} group={g} tasks={inGroup} render={render} />;
      })}
      {ungrouped.length > 0 && <GroupSection group={{ name: 'No group', icon: 'folder', color: 'teal' }} tasks={ungrouped} render={render} />}

      <MoveSheet task={moving} today={today} onClose={() => setMoving(null)} />
      <GroupSheet
        open={creating !== null}
        kind={creating ?? undefined}
        onClose={() => setCreating(null)}
        onMade={(g) => g.kind === 'tasks' && setMade(g.id)}
      />
      <OrganizeSheet open={tidying} onClose={() => setTidying(false)} />
    </>
  );
}
