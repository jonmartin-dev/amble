import { useState, type ReactNode } from 'react';
import Alarm from '~icons/material-symbols/alarm-outline-rounded';
import Bell from '~icons/material-symbols/notifications-off-outline-rounded';
import { allowExactReminders, useExactReminders } from '../lib/native.ts';
import { declineReminders, enablePush, remindersDeclined, usePushState } from '../lib/push.ts';
import { useReminders } from '../lib/queries.ts';
import { useSnackbar } from '../lib/snackbar.tsx';
import { pushHint } from './ReminderSheet.tsx';

/**
 * On Today, when reminders are coming up and something on this device would keep them from showing
 * on time: it was never asked to show them (a new phone that just joined, or a copy restored), or
 * Android may hold them back. Turned down here or in Settings, neither comes back.
 */
export function ReminderNudge() {
  const { data: upcoming } = useReminders();
  const push = usePushState();
  const [exact, checkExact] = useExactReminders();
  const snack = useSnackbar();
  const [declined, setDeclined] = useState(() => ({ show: remindersDeclined('show'), exact: remindersDeclined('exact') }));
  if (!upcoming?.length) return null;
  const decline = (what: 'show' | 'exact') => {
    declineReminders(what);
    setDeclined((d) => ({ ...d, [what]: true }));
  };
  if (push.state === 'off' && !declined.show) {
    const turnOn = () =>
      enablePush()
        .then((state) => {
          const why = pushHint(state);
          if (why) snack({ message: why });
        })
        .catch((e: Error) => snack({ message: e.message }));
    return (
      <Nudge icon={<Bell />} no="Not on this device" onNo={() => decline('show')} yes="Turn on" onYes={() => void turnOn()}>
        {upcoming.length === 1 ? 'You have a reminder coming up' : `You have ${upcoming.length} reminders coming up`}, and notifications are off on this device.
      </Nudge>
    );
  }
  if (push.state === 'on' && exact === false && !declined.exact) {
    return (
      <Nudge icon={<Alarm />} no="Leave it" onNo={() => decline('exact')} yes="Allow" onYes={() => void allowExactReminders().then(checkExact)}>
        Android can show your reminders up to an hour late. Allow Alarms and reminders for Amble to have them on time.
      </Nudge>
    );
  }
  return null;
}

function Nudge({ icon, children, no, onNo, yes, onYes }: { icon: ReactNode; children: ReactNode; no: string; onNo: () => void; yes: string; onYes: () => void }) {
  return (
    <section aria-label="Reminders on this device" className="mt-3 rounded-3xl bg-surface-low p-4 pb-2">
      <p className="flex items-start gap-3">
        <span className="mt-0.5 shrink-0 text-on-surface-variant [&>svg]:size-5" aria-hidden>
          {icon}
        </span>
        <span>{children}</span>
      </p>
      <div className="mt-1 flex flex-wrap justify-end gap-1">
        <button type="button" onClick={onNo} className="h-10 rounded-full px-4 text-sm font-medium text-on-surface-variant hover:bg-surface-high">
          {no}
        </button>
        <button type="button" onClick={onYes} className="h-10 rounded-full px-4 text-sm font-medium text-primary hover:bg-surface-high">
          {yes}
        </button>
      </div>
    </section>
  );
}
