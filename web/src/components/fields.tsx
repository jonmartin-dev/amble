// Chip pickers for a task's fields, shared by quick add and the smart add review cards.
import { useEffect, useRef, type ReactNode } from 'react';
import Add from '~icons/material-symbols/add-rounded';
import Event from '~icons/material-symbols/event-outline-rounded';
import Flag from '~icons/material-symbols/flag-rounded';
import type { Group, HouseholdMember, TimeOfDay } from '../lib/api.ts';
import { addDays, dayLabel, firstName } from '../lib/dates.ts';
import { GroupIcon } from './icons.tsx';
import { Chip, ScrollRow } from './ui.tsx';

/** A row of chips that scrolls sideways, edge to edge inside a sheet (or a card, with `tight`). */
export function ChipRow({ label, children, tight }: { label?: string; children: ReactNode; tight?: boolean }) {
  return (
    <div className="mt-2.5">
      {label && <p className="mb-1.5 px-1 text-xs text-on-surface-variant">{label}</p>}
      <ScrollRow className={`-my-2 flex gap-2 overflow-x-auto pt-2 pb-3 ${tight ? '-mx-3 px-3' : '-mx-5 px-5'}`}>{children}</ScrollRow>
    </div>
  );
}

const LAST_DATE = '2099-12-31';
const TYPED_MS = 500;

/**
 * The date box under a chip or a button. Picked from the calendar, a date counts at once. Typed on a
 * keyboard, it goes through others on the way (over March 5, the 1 of 12 is January 5, and a year
 * starts as 0002), so it counts once the typing stops and it's a date someone could mean.
 */
export function DateInput({ value = null, min = '2000-01-01', label, onPick, className = 'absolute inset-0 opacity-0' }: { value?: string | null; min?: string; label: string; onPick: (d: string | null) => void; className?: string }) {
  const box = useRef<HTMLInputElement>(null);
  const typing = useRef(false);
  const wait = useRef<ReturnType<typeof setTimeout>>(undefined);
  // The date both sides have: the box is left to the browser, so it can be halfway through one.
  const agreed = useRef(value ?? '');
  const show = () => {
    agreed.current = value ?? '';
    if (box.current && box.current.value !== agreed.current) box.current.value = agreed.current;
  };
  useEffect(() => {
    if (!typing.current) show();
  }, [value]);
  useEffect(() => () => clearTimeout(wait.current), []);
  const take = () => {
    clearTimeout(wait.current);
    const el = box.current;
    if (!el || el.value === agreed.current) return;
    // Empty with a part of a date still in it (badInput) is one being typed, not one taken off.
    if (el.value ? el.value < min || el.value > LAST_DATE : el.validity.badInput) return;
    agreed.current = el.value;
    onPick(el.value || null);
  };
  const latest = useRef(take);
  latest.current = take;
  return (
    <input
      ref={box}
      type="date"
      min={min}
      max={LAST_DATE}
      defaultValue={value ?? ''}
      onKeyDown={(e) => {
        if (e.key !== 'Tab') typing.current = true;
      }}
      onChange={(e) => {
        if (!typing.current) return take();
        clearTimeout(wait.current);
        // Emptied, it may be about to have another date typed in: that counts on leaving the box.
        if (e.target.value) wait.current = setTimeout(() => latest.current(), TYPED_MS);
      }}
      onBlur={() => {
        if (typing.current) take();
        typing.current = false;
        show();
      }}
      onClick={(e) => {
        try {
          e.currentTarget.showPicker?.();
        } catch {}
      }}
      className={className}
      aria-label={label}
    />
  );
}

/** A chip that opens the date picker. */
export function DateChip({
  value,
  label,
  onPick,
  min,
  keepFocus,
}: {
  value: string | null;
  label: string;
  onPick: (d: string | null) => void;
  min?: string;
  keepFocus?: boolean;
}) {
  return (
    <label
      onPointerDown={keepFocus ? (e) => e.preventDefault() : undefined}
      className={`chip cursor-pointer ${value ? 'chip-on' : ''}`}
    >
      <Event aria-hidden />
      {label}
      <DateInput value={value} min={min} label={label} onPick={onPick} />
    </label>
  );
}

export function WhenChips({ value, today, onChange }: { value: string | null; today: string; onChange: (d: string | null) => void }) {
  const later = value && value > addDays(today, 1) ? value : null;
  return (
    <>
      <Chip selected={value === null} onClick={() => onChange(null)}>
        Someday
      </Chip>
      <Chip selected={value === today} onClick={() => onChange(today)}>
        Today
      </Chip>
      <Chip selected={value === addDays(today, 1)} onClick={() => onChange(addDays(today, 1))}>
        Tomorrow
      </Chip>
      <DateChip value={later} min={today} label={later ? dayLabel(later, today) : 'Pick a day'} onPick={onChange} />
    </>
  );
}

/** The task groups to pick from. With `onNewList`, the lists come before them, with a way to start one, then a thin line. */
export function GroupChips({ groups, value, onChange, onNewList }: { groups: Group[]; value: string | null; onChange: (id: string | null) => void; onNewList?: () => void }) {
  const chip = (g: Group) => (
    <Chip key={g.id} selected={value === g.id} onClick={() => onChange(g.id)} icon={<GroupIcon name={g.icon} className="size-4" />}>
      {g.name}
    </Chip>
  );
  return (
    <>
      <Chip selected={value === null} onClick={() => onChange(null)}>
        No group
      </Chip>
      {onNewList && (
        <>
          {groups.filter((g) => g.kind === 'list').map(chip)}
          <Chip onClick={onNewList} icon={<Add aria-hidden />}>
            New list
          </Chip>
          <span aria-hidden className="mx-1 w-px shrink-0 self-stretch bg-outline-variant" />
        </>
      )}
      {groups.filter((g) => g.kind === 'tasks').map(chip)}
    </>
  );
}

/** Who it's for. `value` undefined means "me" where the field allows leaving it out. */
export function PersonChips({
  members,
  me,
  value,
  onChange,
}: {
  members: HouseholdMember[];
  me: string;
  value: string | null;
  onChange: (id: string | null) => void;
}) {
  return (
    <>
      <Chip selected={value === me} onClick={() => onChange(me)}>
        Me
      </Chip>
      {members
        .filter((m) => m.id !== me)
        .map((m) => (
          <Chip key={m.id} selected={value === m.id} onClick={() => onChange(m.id)}>
            {firstName(m.name)}
          </Chip>
        ))}
      <Chip selected={value === null} onClick={() => onChange(null)}>
        Anyone
      </Chip>
    </>
  );
}

export function TimeChips({ value, onChange }: { value: TimeOfDay | null; onChange: (t: TimeOfDay | null) => void }) {
  return (
    <>
      <Chip selected={value === null} onClick={() => onChange(null)}>
        Any time
      </Chip>
      {(['morning', 'afternoon', 'evening'] as const).map((t) => (
        <Chip key={t} selected={value === t} onClick={() => onChange(t)}>
          <span className="capitalize">{t}</span>
        </Chip>
      ))}
    </>
  );
}

export function MustDoChip({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <Chip selected={value} onClick={() => onChange(!value)} icon={<Flag />}>
      Must do
    </Chip>
  );
}

export const ESTIMATES = [5, 10, 15, 30, 45, 60, 90, 120, 180];

export function estimateLabel(m: number) {
  if (m < 60) return `${m} min`;
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60}` : `${m / 60} h`;
}

export function EstimateChips({ value, onChange }: { value: number | null; onChange: (m: number | null) => void }) {
  const options = value && !ESTIMATES.includes(value) ? [...ESTIMATES, value].sort((a, b) => a - b) : ESTIMATES;
  return (
    <>
      {options.map((m) => (
        <Chip key={m} selected={value === m} onClick={() => onChange(value === m ? null : m)}>
          {estimateLabel(m)}
        </Chip>
      ))}
    </>
  );
}
