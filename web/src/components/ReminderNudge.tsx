import { useState } from 'react';
import Bell from '~icons/material-symbols/notifications-off-outline-rounded';
import { declineReminders, enablePush, remindersDeclined, usePushState } from '../lib/push.ts';
import { useReminders } from '../lib/queries.ts';
import { useSnackbar } from '../lib/snackbar.tsx';
import { pushHint } from './ReminderSheet.tsx';

/**
 * On Today, when reminders are coming up and this device was never asked to show them: a new phone
 * that just joined, or a copy restored. Turned down here or in Settings, it doesn't come back.
 */
export function ReminderNudge() {
  const { data: upcoming } = useReminders();
  const push = usePushState();
  const snack = useSnackbar();
  const [declined, setDeclined] = useState(remindersDeclined);
  if (declined || push.state !== 'off' || !upcoming?.length) return null;
  const turnOn = () =>
    enablePush()
      .then((state) => {
        const why = pushHint(state);
        if (why) snack({ message: why });
      })
      .catch((e: Error) => snack({ message: e.message }));
  return (
    <section aria-label="Reminders on this device" className="mt-3 rounded-3xl bg-surface-low p-4 pb-2">
      <p className="flex items-start gap-3">
        <Bell className="mt-0.5 size-5 shrink-0 text-on-surface-variant" aria-hidden />
        <span>
          {upcoming.length === 1 ? 'You have a reminder coming up' : `You have ${upcoming.length} reminders coming up`}, and notifications are off on this device.
        </span>
      </p>
      <div className="mt-1 flex justify-end gap-1">
        <button
          type="button"
          onClick={() => {
            declineReminders();
            setDeclined(true);
          }}
          className="h-10 rounded-full px-4 text-sm font-medium text-on-surface-variant hover:bg-surface-high"
        >
          Not on this device
        </button>
        <button type="button" onClick={() => void turnOn()} className="h-10 rounded-full px-4 text-sm font-medium text-primary hover:bg-surface-high">
          Turn on
        </button>
      </div>
    </section>
  );
}
