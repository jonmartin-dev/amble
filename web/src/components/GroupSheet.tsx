import { useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useId, useState } from 'react';
import Archive from '~icons/material-symbols/archive-outline-rounded';
import Check from '~icons/material-symbols/check-rounded';
import ExpandMore from '~icons/material-symbols/expand-more-rounded';
import { LIST_TEMPLATES, listTemplate, type ListTemplate } from '../../../shared/templates.ts';
import { api, type Group } from '../lib/api.ts';
import { expressive } from '../lib/motion.ts';
import { useSnackbar } from '../lib/snackbar.tsx';
import { wrote } from '../lib/sync.ts';
import { onceSheetsClose } from '../lib/viewport.ts';
import { ChipRow } from './fields.tsx';
import { GROUP_ICON_NAMES, GroupIcon, tone } from './icons.tsx';
import { Chip, Sheet, Switch } from './ui.tsx';

// In the order they sit in the theme (lib/theme.ts), cool to warm. The names are only ids.
const colors = ['blue', 'teal', 'green', 'violet', 'rose', 'orange', 'lime'];

// The first choice, spelled out: a group made by mistake for a list took its items as tasks to do.
const KINDS = [
  { value: 'list', label: 'List', icon: 'checklist', about: 'Things to buy, pack or check off, kept as you write them' },
  { value: 'tasks', label: 'Task group', icon: 'folder', about: 'Things to do, to plan onto a day' },
] as const;

/**
 * Make a group or list, or, given one, rename, recolor or archive it. `kind` is the one picked when
 * it opens to make one. A new list opens once it's made, ready for its first items.
 */
export function GroupSheet({
  open,
  onClose,
  group,
  kind: startKind = 'tasks',
  stay = false,
  onMade,
  onArchived,
}: {
  open: boolean;
  onClose: () => void;
  group?: Group | null;
  kind?: 'tasks' | 'list';
  /** Stays where it was opened instead of going to a new list. */
  stay?: boolean;
  /** Called with a group or list once it's made. */
  onMade?: (made: Group) => void;
  /** Called once the group or list is archived, for a page that's showing it to leave. */
  onArchived?: () => void;
}) {
  const snack = useSnackbar();
  const navigate = useNavigate();
  const editing = group != null;
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'tasks' | 'list'>('tasks');
  const [color, setColor] = useState('blue');
  const [icon, setIcon] = useState('folder');
  const [isPrivate, setPrivate] = useState(false);
  const [template, setTemplate] = useState('default');
  // The starter kit's name, or null for an empty list.
  const [kit, setKit] = useState<string | null>(null);
  // Whether the name is still the template's, so picking another template can replace it.
  const [named, setNamed] = useState(false);
  const [showLook, setShowLook] = useState(false);
  const kindId = useId();

  useEffect(() => {
    if (!open) return;
    setName(group?.name ?? '');
    setKind(group?.kind ?? startKind);
    setColor(group?.color ?? 'blue');
    setIcon(group?.icon ?? 'folder');
    setPrivate(group?.privateTo != null);
    setTemplate('default');
    setKit(null);
    setNamed(false);
    setShowLook(editing);
    // Opened to make a list: the plain template's look, set here rather than through pickTemplate,
    // whose name check would read the name and `named` left from the last time it was open.
    if (!editing && startKind === 'list') {
      const t = listTemplate('default');
      setIcon(t.icon);
      setKit(t.kits?.[0]?.name ?? null);
      setPrivate(!!t.private);
    }
    // Only when it opens or turns to another group: the list page hands over a fresh copy each
    // time it draws, and that mustn't undo what's being typed.
  }, [open, group?.id]);

  // A template brings its own look, name, kit and privacy; the person can still change them.
  const pickTemplate = (t: ListTemplate) => {
    setTemplate(t.id);
    setIcon(t.icon);
    if (t.id !== 'default') setColor(t.color);
    if (!name.trim() || !named) setName(t.id === 'default' ? '' : t.name);
    setKit(t.kits?.[0]?.name ?? null);
    setPrivate(!!t.private);
  };

  // Every view, the group's own page and its tasks' included.
  const refresh = () => wrote('/groups');
  const onError = (e: Error) => snack({ message: e.message });

  const save = useMutation({
    mutationFn: () =>
      editing
        ? api<{ group: Group }>(`/groups/${group.id}`, { method: 'PATCH', body: JSON.stringify({ name, icon, color }) })
        : api<{ group: Group }>('/groups', {
            method: 'POST',
            body: JSON.stringify({ name, kind, color, icon, private: isPrivate, ...(kind === 'list' && { template, kit }) }),
          }),
    onSuccess: ({ group: made }) => {
      // Where it stays put, whatever opened it shows the new one, and a message would cover that.
      if (!stay) snack({ message: editing ? `Saved ${name}` : `Made ${name}` });
      onClose();
      if (editing) return;
      onMade?.(made);
      // Straight to it, so it's plain where it went and the next thing is adding to it. A new task
      // group shows on the backlog, empty, where it was made.
      if (made.kind === 'list' && !stay) onceSheetsClose(() => void navigate({ to: '/list/$groupId', params: { groupId: made.id } }));
    },
    onError,
    onSettled: refresh,
  });

  const archive = useMutation({
    mutationFn: (g: Group) => api(`/groups/${g.id}/archive`, { method: 'POST', body: '{}' }),
    onSuccess: (_, g) => {
      const open = `${g.open} open ${g.open === 1 ? 'task' : 'tasks'}`;
      // A private group takes its tasks along, since everyone sees what's in no group.
      const moved = g.kind !== 'tasks' || g.open === 0 ? '' : g.privateTo ? ` Its ${open} went with it.` : ` Its ${open} ${g.open === 1 ? 'is' : 'are'} in No group now.`;
      snack({
        message: `Archived ${g.name}.${moved}`,
        action: {
          label: 'Undo',
          run: () => void api(`/groups/${g.id}/archive`, { method: 'POST', body: JSON.stringify({ restore: true }) }).then(refresh, onError),
        },
      });
      onClose();
      onArchived?.();
    },
    onError,
    onSettled: refresh,
  });

  const noun = kind === 'list' ? 'list' : 'group';
  const picked = listTemplate(template);
  const look = (
    <>
      <div className="mt-4 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Icon">
        {GROUP_ICON_NAMES.map((i) => (
          <motion.button
            key={i}
            type="button"
            role="radio"
            aria-checked={icon === i}
            aria-label={i}
            onClick={() => setIcon(i)}
            // In percent, both ways: from 999px the change would only show at the very end.
            animate={{ borderRadius: icon === i ? '35%' : '50%' }}
            transition={expressive.fastSpatial}
            className={`tap grid size-10 place-items-center ${icon === i ? tone(color) : 'bg-surface-high text-on-surface-variant'}`}
          >
            <GroupIcon name={i} className="size-5" />
          </motion.button>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-2" role="radiogroup" aria-label="Color">
        {colors.map((c) => (
          <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={`Color ${colors.indexOf(c) + 1}`} onClick={() => setColor(c)} className={`grid size-10 place-items-center rounded-full ${tone(c)}`}>
            {color === c && <Check className="size-5" aria-hidden />}
          </button>
        ))}
      </div>
    </>
  );

  return (
    <Sheet
      open={open}
      onClose={onClose}
      label={editing ? `Edit ${noun}` : 'New group or list'}
      header={<p className="display pb-1 text-2xl font-medium">{editing ? `Edit ${noun}` : `New ${noun}`}</p>}
      footer={
        <>
          <button
            type="submit"
            form="group-form"
            disabled={!name.trim() || save.isPending}
            className="press h-12 w-full rounded-full bg-primary font-medium text-on-primary disabled:opacity-50"
          >
            {editing ? 'Save' : 'Create'}
          </button>
          {editing && (
            <button
              type="button"
              onClick={() => archive.mutate(group)}
              disabled={archive.isPending}
              className="mt-1 flex h-12 w-full items-center justify-center gap-2 rounded-full font-medium text-error hover:bg-surface-high"
            >
              <Archive className="size-5" aria-hidden />
              Archive {noun}
            </button>
          )}
        </>
      }
    >
      <form
        id="group-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) save.mutate();
        }}
      >
        {!editing && (
          <div className="mt-1 grid grid-cols-2 gap-2" role="radiogroup" aria-label="Kind">
            {KINDS.map((k) => {
              const on = kind === k.value;
              return (
                <button
                  key={k.value}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  aria-label={k.label}
                  aria-describedby={`${kindId}-${k.value}`}
                  onClick={() => {
                    if (on) return;
                    setKind(k.value);
                    if (k.value === 'list') pickTemplate(picked);
                    else {
                      setIcon('folder');
                      setPrivate(false);
                      if (!named) setName('');
                    }
                  }}
                  className={`press flex flex-col gap-1 rounded-3xl p-3.5 text-left transition-colors ${
                    on ? 'bg-secondary-container text-on-secondary-container' : 'bg-surface-high'
                  }`}
                >
                  <span className="flex items-center gap-2 font-medium">
                    {on ? <Check className="size-5" aria-hidden /> : <GroupIcon name={k.icon} className="size-5" />}
                    {k.label}
                  </span>
                  <span id={`${kindId}-${k.value}`} className={`text-sm leading-snug ${on ? '' : 'text-on-surface-variant'}`}>
                    {k.about}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        <input
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setNamed(true);
          }}
          maxLength={60}
          placeholder={kind === 'list' ? 'Name the list' : 'Garden, Car, Taxes…'}
          aria-label="Name"
          className="mt-3 w-full rounded-2xl bg-surface-high px-4 py-3.5 text-lg outline-none placeholder:text-on-surface-variant"
        />

        {!editing && kind === 'list' && (
          <>
            <div className="mt-4 grid grid-cols-3 gap-2" role="radiogroup" aria-label="Kind of list">
              {LIST_TEMPLATES.map((t) => {
                const on = template === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    onClick={() => pickTemplate(t)}
                    className={`press flex flex-col items-center gap-1.5 rounded-3xl px-1 pt-3 pb-2.5 text-center transition-colors ${
                      on ? 'bg-secondary-container text-on-secondary-container' : 'bg-surface-high'
                    }`}
                  >
                    <motion.span
                      animate={{ borderRadius: on ? '35%' : '50%' }}
                      transition={expressive.fastSpatial}
                      className={`grid size-10 place-items-center ${tone(t.id === 'default' ? color : t.color)}`}
                    >
                      {on ? <Check className="size-5" aria-hidden /> : <GroupIcon name={t.icon} className="size-5" />}
                    </motion.span>
                    <span className="text-[0.8125rem] leading-tight font-medium">{t.name}</span>
                  </button>
                );
              })}
            </div>
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.p
                key={picked.id}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={expressive.fastSpatial}
                className="mt-3 px-1 text-sm text-on-surface-variant"
              >
                {picked.description}
              </motion.p>
            </AnimatePresence>
            {picked.kits && (
              <ChipRow label="Start with">
                {picked.kits.map((k) => (
                  <Chip key={k.name} selected={kit === k.name} onClick={() => setKit(k.name)}>
                    {k.name}
                  </Chip>
                ))}
                <Chip selected={kit === null} onClick={() => setKit(null)}>
                  Nothing
                </Chip>
              </ChipRow>
            )}
          </>
        )}

        {editing && group.privateTo && <p className="mt-3 px-1 text-sm text-on-surface-variant">Only you can see this {noun}.</p>}
        {!editing && (
          <div className="mt-4 flex items-center gap-3 rounded-3xl bg-surface-high px-4 py-3">
            <span className="min-w-0 flex-1">
              <span className="block">Only me</span>
              <span className="block text-sm text-on-surface-variant">
                {kind === 'list' && picked.private ? 'Gift ideas start private, so nobody sees their own' : `Nobody else sees this ${noun}`}
              </span>
            </span>
            <Switch checked={isPrivate} onChange={setPrivate} label="Only me" />
          </div>
        )}

        {editing || kind === 'tasks' ? (
          look
        ) : (
          <>
            <button
              type="button"
              onClick={() => setShowLook((v) => !v)}
              aria-expanded={showLook}
              className="mt-3 flex w-full items-center gap-3 rounded-full py-2 pr-2 pl-1 text-sm font-medium text-primary"
            >
              <span className={`grid size-8 place-items-center rounded-xl ${tone(color)}`}>
                <GroupIcon name={icon} className="size-4" />
              </span>
              <span className="flex-1 text-left">Change the icon or color</span>
              <motion.span animate={{ rotate: showLook ? 180 : 0 }} transition={expressive.fastSpatial}>
                <ExpandMore className="size-5" aria-hidden />
              </motion.span>
            </button>
            <AnimatePresence initial={false}>
              {showLook && (
                <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={expressive.fastSpatial} className="overflow-hidden">
                  {look}
                </motion.div>
              )}
            </AnimatePresence>
          </>
        )}
        <div className="h-2" />
      </form>
    </Sheet>
  );
}
