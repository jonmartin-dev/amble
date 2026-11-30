import { Link } from '@tanstack/react-router';
import { motion } from 'motion/react';
import Check from '~icons/material-symbols/check-rounded';
import Close from '~icons/material-symbols/close-rounded';
import Event from '~icons/material-symbols/event-outline-rounded';
import Bell from '~icons/material-symbols/notifications-active-outline-rounded';
import Snooze from '~icons/material-symbols/snooze-rounded';
import type { Task } from '../lib/api.ts';
import { expressive } from '../lib/motion.ts';
import { useTaskActions } from '../lib/mutations.ts';

interface Props {
  task: Task;
  /** Shown on the linked list (e.g. Groceries) for a trip task like Grocery run. */
  onList?: boolean;
  onSnooze: () => void;
  onMove: () => void;
  onDismiss: () => void;
}

/**
 * Calm action bar shown when someone lands on a task or its linked list from a reminder
 * notification: finish it, snooze to another time, or move it to a lighter day in one tap.
 */
export function ReminderBanner({ task, onList = false, onSnooze, onMove, onDismiss }: Props) {
  const actions = useTaskActions();

  return (
    <motion.section
      aria-label="Reminder actions"
      initial={{ opacity: 0, y: -8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -6, transition: { duration: 0.16 } }}
      transition={expressive.fastSpatial}
      className="mt-4 rounded-[1.75rem] bg-secondary-container p-3.5 text-on-secondary-container"
    >
      <div className="flex items-center gap-2.5 pl-1">
        <Bell className="size-5 shrink-0 text-primary" aria-hidden />
        <p className="min-w-0 flex-1 truncate text-sm font-medium">
          {onList ? (
            <Link to="/task/$taskId" params={{ taskId: task.id }} className="hover:underline">
              {task.title} · Your reminder
            </Link>
          ) : (
            'Your reminder'
          )}
        </p>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss reminder bar"
          className="-mr-1 grid size-9 shrink-0 place-items-center rounded-full hover:bg-on-secondary-container/10"
        >
          <Close className="size-5" aria-hidden />
        </button>
      </div>
      <div className="mt-2.5 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => {
            actions.complete(task, true);
            onDismiss();
          }}
          className="press flex h-10 items-center gap-1.5 rounded-full bg-primary px-4 text-sm font-medium text-on-primary"
        >
          <Check className="size-4.5" aria-hidden />
          Done
        </button>
        <button
          type="button"
          onClick={onSnooze}
          className="press flex h-10 items-center gap-1.5 rounded-full bg-surface/75 px-4 text-sm font-medium text-on-surface"
        >
          <Snooze className="size-4.5" aria-hidden />
          Snooze
        </button>
        <button
          type="button"
          onClick={onMove}
          className="press flex h-10 items-center gap-1.5 rounded-full bg-surface/75 px-4 text-sm font-medium text-on-surface"
        >
          <Event className="size-4.5" aria-hidden />
          Move
        </button>
      </div>
    </motion.section>
  );
}
