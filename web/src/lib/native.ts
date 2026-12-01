// Amble as the Android app: Capacitor around the device build. The phone itself shows each
// reminder at its time, even with Amble closed, so the app hands it the coming ones whenever they
// may have changed (the Reminders plugin: ReminderNotification.java, ReminderActionReceiver.java,
// ReminderSnoozeActivity.java). Done and Snooze on a notification act without opening Amble, with
// Undo, and Later opens a small sheet of other times. For reminders set elsewhere while Amble is
// closed (through Claude, say), the phone checks the household in the background
// (ReminderCheck.java) and shows them the same way.
import { App } from '@capacitor/app';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import type { RichReminder } from '../../../shared/reminders.ts';
import { loadRatio, loadWord } from '../components/ui.tsx';
import { api, type Task, type Today, type UpcomingReminder } from './api.ts';
import { deviceFetch } from './device.ts';
import { stageGesture } from './morph.ts';
import { motionChoices } from './motion-settings.ts';
import { setReminderArrival } from './reminder-arrival.ts';
import { acceptServerReturn } from './server-sync.ts';
import type { PhoneColors } from './theme-boot.ts';

/** Running inside the Android app. */
export const native = Capacitor.isNativePlatform();

// As in server/notify/reminders.ts.
const SNOOZE_MINUTES = 60;
// Android keeps a limited number of alarms for an app; the next hundred reminders are plenty.
const AHEAD = 100;
// Maximum photo preview bytes cached on disk for expanded BigPictureStyle notifications.
const MAX_PHOTO_BYTES = 768 * 1024;
// The reminders handed to the phone, by id, with when it shows each: what it has shown already
// doesn't need showing again when the app catches up.
const HANDED_KEY = 'almanac-phone-reminders';
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

interface NativeReminderAction {
  id: string;
  op: 'done' | 'reopen' | 'snooze';
  taskId: string;
  reminderId: string;
  fireAt?: number;
  prevAt?: number;
  at: number;
}

interface RemindersPlugin {
  checkPermissions(): Promise<{ display: 'granted' | 'denied' | 'prompt' | 'prompt-with-rationale' }>;
  requestPermissions(): Promise<{ display: 'granted' | 'denied' | 'prompt' | 'prompt-with-rationale' }>;
  checkExact(): Promise<{ granted: boolean }>;
  requestExact(): Promise<{ granted: boolean }>;
  sync(options: {
    reminders: RichReminder[];
    open: Record<string, number>;
    colors: { light: Record<string, string>; dark: Record<string, string> };
  }): Promise<void>;
  show(options: {
    reminder: RichReminder;
    colors: { light: Record<string, string>; dark: Record<string, string> };
  }): Promise<{ ok: boolean }>;
  cancelAll(): Promise<void>;
  cachePhoto(options: { fileId: string; data: string }): Promise<void>;
  prunePhotos(options: { keep: string[] }): Promise<void>;
  drainActions(): Promise<{ actions: NativeReminderAction[] }>;
  addListener(event: 'action', listener: () => void): Promise<{ remove(): Promise<void> }>;
}
const Reminders = registerPlugin<RemindersPlugin>('Reminders');

interface ReminderCheckPlugin {
  start(options: { fileId?: string; email?: string | null; server?: string; token?: string; memberId: string }): Promise<void>;
  stop(): Promise<void>;
  handOver(options: { reminders: Record<string, number> }): Promise<void>;
  shown(): Promise<{ reminders: Record<string, number> }>;
}
const ReminderCheck = registerPlugin<ReminderCheckPlugin>('ReminderCheck');

const SystemColors = registerPlugin<{ palettes(): Promise<{ palettes: PhoneColors | null }> }>('SystemColors');
const CodeScanner = registerPlugin<{ scan(): Promise<{ value: string | null }> }>('CodeScanner');

/**
 * Scans a QR code with Google's scanner (CodeScannerPlugin.java), which needs no camera permission:
 * what it says, or null when the person backs out. Throws when the phone can't scan.
 */
export async function scanCode(): Promise<string | null> {
  return (await CodeScanner.scan()).value;
}

const SaveFile = registerPlugin<{
  pick(options: { name: string; mime: string }): Promise<{ uri: string | null }>;
  write(options: { uri: string; data: string; append?: boolean }): Promise<void>;
  beginOpen(options: { name: string }): Promise<{ id: string }>;
  writeOpen(options: { id: string; data: string }): Promise<void>;
  finishOpen(options: { id: string; mime: string }): Promise<void>;
}>('SaveFile');

interface BackEvent {
  progress: number;
  edge: 'left' | 'right';
}
const BackGesture = registerPlugin<{
  setEnabled(options: { enabled: boolean }): Promise<void>;
  addListener(event: 'start' | 'progress', listener: (e: BackEvent) => void): Promise<{ remove(): Promise<void> }>;
  addListener(event: 'cancel' | 'back', listener: () => void): Promise<{ remove(): Promise<void> }>;
}>('BackGesture');

/**
 * While a task or list is open, the phone's back gesture comes to the app as it's made
 * (BackGesturePlugin.java), so the page can shrink with the finger, as Android's own screens do.
 */
export function setBackGesture(enabled: boolean) {
  if (native) void BackGesture.setEnabled({ enabled }).catch(() => {});
}

/**
 * A moment the hand should feel: something ticked off or unticked, a switch, one of a few choices,
 * a long press, or a swipe past the point where letting go will act.
 */
export type Feel = 'done' | 'undone' | 'on' | 'off' | 'pick' | 'hold' | 'line';
const TouchFeedback = registerPlugin<{ play(options: { kind: Feel }): Promise<void> }>('TouchFeedback');

/**
 * In the Android app, the phone's own click for it (TouchFeedbackPlugin.java), which follows its
 * touch feedback setting. A browser that can vibrate only buzzes for a long press or a swipe, since
 * a buzz on every tick would be too much. Off with Haptics in Settings, Touch.
 */
export function haptic(kind: Feel) {
  if (!motionChoices().haptics) return;
  if (native) void TouchFeedback.play({ kind }).catch(() => {});
  else if (kind === 'hold' || kind === 'line') navigator.vibrate?.(10);
}

// Chunk size for native file transfers: a multiple of 3 bytes so base64 chunks stay small (~680 KB).
const FILE_CHUNK_BYTES = 512 * 1023;

/**
 * Saves a file where the person picks, on Android's own save screen (SaveFilePlugin.java): Downloads,
 * Google Drive or anywhere else it offers. False when they back out. Writes in chunks so large
 * backups and attachments don't spike memory across the bridge.
 */
export async function saveFile(name: string, mime: string, bytes: Uint8Array): Promise<boolean> {
  const { uri } = await SaveFile.pick({ name, mime });
  if (!uri) return false;
  if (bytes.length === 0) {
    await SaveFile.write({ uri, data: '', append: false });
    return true;
  }
  for (let offset = 0; offset < bytes.length; offset += FILE_CHUNK_BYTES) {
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + FILE_CHUNK_BYTES));
    await SaveFile.write({ uri, data: bytesToBase64(chunk), append: offset > 0 });
  }
  return true;
}

/** Writes a task attachment to cache and hands it to Android's native viewer via FileProvider. */
export async function openFile(name: string, mime: string, bytes: Uint8Array): Promise<void> {
  const { id } = await SaveFile.beginOpen({ name });
  for (let offset = 0; offset < bytes.length; offset += FILE_CHUNK_BYTES) {
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + FILE_CHUNK_BYTES));
    await SaveFile.writeOpen({ id, data: bytesToBase64(chunk) });
  }
  await SaveFile.finishOpen({ id, mime: mime || 'application/octet-stream' });
}

/** Cancels scheduled native alarms and clears handed-over tracking before restoring a backup copy. */
export async function clearPhoneBeforeRestore(): Promise<void> {
  try {
    localStorage.removeItem(HANDED_KEY);
  } catch {}
  if (!native) return;
  await Reminders.cancelAll().catch(() => {});
  await ReminderCheck.stop().catch(() => {});
}

/** Reads the phone's Material You colors again (they change with the wallpaper); true if they did. */
async function refreshPhoneColors() {
  const { setPhoneColors } = await import('./theme.ts');
  return setPhoneColors((await SystemColors.palettes()).palettes);
}

function handed(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(HANDED_KEY) ?? '{}') as Record<string, number>;
  } catch {
    return {};
  }
}

export async function phoneNotifyPermission(): Promise<'granted' | 'denied' | 'prompt'> {
  const { display } = await Reminders.checkPermissions();
  return display === 'granted' ? 'granted' : display === 'denied' ? 'denied' : 'prompt';
}

export async function askPhoneNotifyPermission(): Promise<'granted' | 'denied' | 'prompt'> {
  const { display } = await Reminders.requestPermissions();
  return display === 'granted' ? 'granted' : display === 'denied' ? 'denied' : 'prompt';
}

/**
 * Whether Android lets Amble show reminders on the minute ("Alarms and reminders" in its
 * settings). Without it they still show, sometimes a few minutes late while the phone is idle.
 */
export async function exactReminders() {
  return (await Reminders.checkExact()).granted;
}

/** Opens Android's setting for reminders on the minute; when it's back, they're handed over again. */
export async function allowExactReminders() {
  await Reminders.requestExact();
  await schedulePhoneReminders();
}

function bytesToBase64(bytes: Uint8Array) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

const cachedPhotos = new Set<string>();

/** Caches small photo previews on disk so expanded BigPictureStyle notifications work offline. */
async function cacheReminderPhotos(items: { photoFileId: string | null; photoHasPreview: boolean }[]) {
  const needed = items.filter((r) => r.photoFileId != null);
  const keep = [...new Set(needed.map((r) => r.photoFileId!))];
  for (const r of needed) {
    const id = r.photoFileId!;
    if (cachedPhotos.has(id)) continue;
    try {
      const res = await deviceFetch(r.photoHasPreview ? `/files/${id}/preview` : `/files/${id}`);
      if (!res.ok) continue;
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length === 0 || bytes.length > MAX_PHOTO_BYTES) continue;
      await Reminders.cachePhoto({ fileId: id, data: bytesToBase64(bytes) });
      cachedPhotos.add(id);
    } catch {
      // Missing file bytes (not synced yet): the notification still shows without the photo.
    }
  }
  await Reminders.prunePhotos({ keep }).catch(() => {});
}

// Clear any alarms left over from older builds that used @capacitor/local-notifications.
let legacyCleared = false;
async function clearLegacyLocalNotifications() {
  if (legacyCleared) return;
  legacyCleared = true;
  try {
    const { notifications } = await LocalNotifications.getPending();
    if (notifications.length) await LocalNotifications.cancel({ notifications: notifications.map((n) => ({ id: n.id })) });
  } catch {
    // Ignore when no legacy alarms exist.
  }
}

let onShadeChange: (() => void) | null = null;
let draining: Promise<boolean> | null = null;

/**
 * Applies Done, Reopen and Snooze actions tapped silently in the notification shade (either just
 * now while Amble is open, or earlier while Amble was closed). Returns true if anything changed.
 */
export function drainPhoneActions(): Promise<boolean> {
  if (!native) return Promise.resolve(false);
  if (draining) return draining;
  draining = (async () => {
    try {
      const { actions } = await Reminders.drainActions();
      if (!actions?.length) return false;
      for (const a of actions) {
        const age = String(Math.max(0, Date.now() - (a.at || Date.now())));
        const headers = { 'Amble-Age': age };
        if (a.op === 'done' && a.taskId) {
          await api(`/tasks/${a.taskId}/complete`, { method: 'POST', headers, body: JSON.stringify({ done: true }) }).catch(() => {});
        } else if (a.op === 'reopen' && a.taskId) {
          await api(`/tasks/${a.taskId}/complete`, { method: 'POST', headers, body: JSON.stringify({ done: false }) }).catch(() => {});
        } else if (a.op === 'snooze' && a.fireAt) {
          const atIso = new Date(a.fireAt).toISOString();
          const ok = a.reminderId
            ? await api(`/reminders/${a.reminderId}/snooze`, { method: 'POST', headers, body: JSON.stringify({ at: atIso }) })
                .then(() => true)
                .catch(() => false)
            : false;
          if (!ok && a.taskId) {
            await api(`/tasks/${a.taskId}`, { method: 'PATCH', headers, body: JSON.stringify({ remindAt: atIso }) }).catch(() => {});
          }
        }
      }
      onShadeChange?.();
      return true;
    } catch {
      return false;
    } finally {
      draining = null;
    }
  })();
  return draining;
}

let scheduling: Promise<void> | null = null;
let again = false;

/** Hands the phone this person's coming reminders, in place of what it had. */
export function schedulePhoneReminders(): Promise<void> {
  if (scheduling) {
    again = true;
    return scheduling;
  }
  scheduling = (async () => {
    try {
      do {
        again = false;
        await reschedule();
      } while (again);
    } finally {
      scheduling = null;
    }
  })();
  return scheduling;
}

function toRichPayload(r: UpcomingReminder): RichReminder {
  return { ...r, at: Date.parse(r.at) };
}

async function reschedule() {
  if ((await phoneNotifyPermission()) !== 'granted') return;
  await drainPhoneActions();
  await clearLegacyLocalNotifications();
  const { reminders, open } = await api<{ reminders: UpcomingReminder[]; open?: Record<string, number> }>('/reminders');
  const now = Date.now();
  const coming = reminders.filter((r) => Date.parse(r.at) > now).slice(0, AHEAD);
  await cacheReminderPhotos(coming);
  await Reminders.sync({
    reminders: coming.map(toRichPayload),
    open: open ?? {},
    colors: await widgetColorPair(),
  });
  // Keeps what was handed over until well after it showed.
  const kept = Object.fromEntries(Object.entries(handed()).filter(([, at]) => at <= now && at > now - KEEP_MS));
  for (const r of coming) kept[r.id] = Date.parse(r.at);
  try {
    localStorage.setItem(HANDED_KEY, JSON.stringify(kept));
  } catch {
    // Without storage, a reminder can show twice when the app catches up; never not at all.
  }
  // The background check leaves these to the phone's own alarms.
  await ReminderCheck.handOver({ reminders: kept }).catch(() => {});
}

/**
 * While the household syncs through Drive or a server, the phone checks about every 15 minutes for
 * this person's reminders set elsewhere, and shows them with Amble closed. Stops otherwise.
 */
export async function checkInBackground() {
  if (!native) return;
  const where = await api<{ fileId?: string; email?: string | null; server?: string; token?: string; memberId: string } | null>('/sync/background');
  if (where) await ReminderCheck.start(where);
  else await ReminderCheck.stop();
}

/** Takes every reminder back from the phone: notifications are off here. */
export async function cancelPhoneReminders() {
  await Reminders.cancelAll().catch(() => {});
  await clearLegacyLocalNotifications();
  localStorage.removeItem(HANDED_KEY);
  await ReminderCheck.stop().catch(() => {});
}

/**
 * The app's own reminder check found one due: the phone showed it already if it was handed over
 * for that time, or shows it now (one set for right now, or the sample test notification).
 */
export async function showOnPhone(message: {
  title: string;
  body?: string;
  tag?: string;
  data?: { kind?: string; reminderId?: string; taskId?: string; at?: number };
  rich?: RichReminder;
}) {
  if ((await phoneNotifyPermission()) !== 'granted') return false;
  const isTest = message.data?.kind === 'test' || message.tag === 'amble-test';
  const id = message.rich?.id ?? message.data?.reminderId ?? message.tag;
  if (!isTest) {
    const at = id ? handed()[id] : undefined;
    if (at != null && at <= Date.now()) return true;
    // Or the background check showed it, for that time, while the app was closed.
    if (id && message.data?.at != null) {
      const { reminders } = await ReminderCheck.shown().catch(() => ({ reminders: {} as Record<string, number> }));
      if (reminders[id] === message.data.at) return true;
    }
  }
  const reminder: RichReminder = message.rich ?? {
    id: id ?? crypto.randomUUID(),
    taskId: message.data?.taskId ?? '',
    title: message.title,
    at: message.data?.at ?? Date.now(),
    body: message.body ?? null,
    subText: null,
    notes: null,
    dueLabel: null,
    steps: [],
    stepsTotal: 0,
    stepsDone: 0,
    listId: null,
    listName: null,
    listItems: [],
    listCount: 0,
    groupName: null,
    isPrivate: false,
    estimateMinutes: null,
    mustDo: false,
    fromName: null,
    handedBackNote: null,
    linkUrl: null,
    linkTitle: null,
    photoFileId: null,
    photoHasPreview: false,
    isTest,
  };
  if (reminder.photoFileId) await cacheReminderPhotos([reminder]);
  const { ok } = await Reminders.show({
    reminder,
    colors: await widgetColorPair(),
  });
  return ok;
}

interface WidgetTask {
  id: string;
  title: string;
  label: string;
  due: boolean;
  mustDo: boolean;
}

interface TodayWidgetPlugin {
  update(day: {
    validUntil: number;
    date: string;
    load: string;
    heavy: boolean;
    percent: number;
    tasks: WidgetTask[];
    colors: { light: Record<string, string>; dark: Record<string, string> };
  }): Promise<void>;
  pin(): Promise<{ asked: boolean }>;
}
const TodayWidget = registerPlugin<TodayWidgetPlugin>('TodayWidget');
// The planning day ends at 4am, as on the server.
const DAY_CUTOFF_HOUR = 4;
const WIDGET_TASKS = 30;
const TIME_OF_DAY = { morning: 'Morning', afternoon: 'Afternoon', evening: 'Evening' } as const;
const TIMES = Object.keys(TIME_OF_DAY);

/** The widget's and notification sheet's colors from the app's theme. */
async function widgetColorPair() {
  const { loadLocalTheme, themeVariables } = await import('./theme.ts');
  const prefs = loadLocalTheme();
  const build = (dark: boolean) => {
    const v = themeVariables(prefs, dark);
    const pick = (name: string) => v[`--md-${name}`]!;
    return {
      surface: pick('surface'),
      row: pick('surface-high'),
      onSurface: pick('on-surface'),
      onSurfaceVariant: pick('on-surface-variant'),
      primary: pick('primary'),
      primaryContainer: pick('primary-container'),
      onPrimaryContainer: pick('on-primary-container'),
      secondaryContainer: pick('secondary-container'),
      onSecondaryContainer: pick('on-secondary-container'),
      outline: pick('outline'),
      track: pick('surface-highest'),
      warm: pick('warm'),
      warmContainer: pick('warm-container'),
      onWarmContainer: pick('on-warm-container'),
    };
  };
  return { light: build(false), dark: build(true) };
}

/** Hands the home-screen widget today's open tasks, for it to show until the day is over. */
export async function updateTodayWidget() {
  if (!native) return;
  const day = await api<Today>('/today');
  const due = new Set(day.due.map((t) => t.id));
  // In Today's order: the day by time of day, then what's left from before, then what's due.
  const when = (t: Task) => (t.timeOfDay ? TIMES.indexOf(t.timeOfDay) : TIMES.length);
  const planned = [...day.planned].sort((a, b) => when(a) - when(b));
  const seen = new Set<string>();
  const tasks = [...planned, ...day.carriedOver, ...day.due].filter((t) => !seen.has(t.id) && seen.add(t.id));
  const [y, m, d] = day.today.split('-').map(Number);
  const date = new Date(y!, m! - 1, d!);
  await TodayWidget.update({
    validUntil: new Date(y!, m! - 1, d! + 1, DAY_CUTOFF_HOUR).getTime(),
    date: date.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }),
    load: loadWord(day.load),
    heavy: day.load.level === 'full' || day.load.level === 'over',
    percent: Math.round(loadRatio(day.load) * 100),
    tasks: tasks.slice(0, WIDGET_TASKS).map((t) => ({
      id: t.id,
      title: t.title,
      label: due.has(t.id) ? 'Due today' : t.timeOfDay ? TIME_OF_DAY[t.timeOfDay] : '',
      due: due.has(t.id),
      mustDo: t.mustDo,
    })),
    colors: await widgetColorPair(),
  });
}

/** Opens quick add, from the widget's +. */
export const QUICK_ADD = 'amble:quick-add';

/** Legacy fallback for Done or Snooze links from older alarms still on a phone after an update. */
function legacyReminderAction(action: string, taskId: string, reminderId: string | null | undefined) {
  return action === 'done'
    ? api(`/tasks/${taskId}/complete`, { method: 'POST', body: JSON.stringify({ done: true }) })
    : action === 'snooze' && reminderId
      ? api(`/reminders/${reminderId}/snooze`, { method: 'POST', body: JSON.stringify({ minutes: SNOOZE_MINUTES }) })
      : null;
}

// Cold-start intents reach both App.getLaunchUrl() and appUrlOpen; ignore an immediate duplicate.
let lastLink: { url: string; at: number } | null = null;

/**
 * Where a link from a notification or the home-screen widget goes:
 * - dev.jonmartin.amble://task/<id>?from=reminder&reminder=<rid>
 * - dev.jonmartin.amble://list/<id>?task=<tid>&from=reminder&reminder=<rid>
 * - dev.jonmartin.amble://settings/notifications
 * - dev.jonmartin.amble://add or ://today
 * - dev.jonmartin.amble://signed-in (returning from the household's server)
 */
function followLink(url: string, open: (path: string) => void, changed: () => void) {
  const now = Date.now();
  if (lastLink && lastLink.url === url && now - lastLink.at < 2000) return;
  lastLink = { url, at: now };

  let link: URL;
  try {
    link = new URL(url);
  } catch {
    return;
  }
  if (link.host === 'signed-in') return acceptServerReturn(link.searchParams);
  const id = link.pathname.replace(/^\//, '');
  if (link.host === 'settings') {
    open(id ? `/settings/${id}` : '/settings');
    return;
  }
  const act = link.host === 'task' && id ? legacyReminderAction(link.searchParams.get('do') ?? '', id, link.searchParams.get('reminder')) : null;
  if (act) {
    void act.then(changed, () => {});
    return;
  }
  if (link.host === 'task' && id) {
    if (link.searchParams.get('from') === 'reminder') {
      setReminderArrival({ taskId: id, reminderId: link.searchParams.get('reminder'), listId: null });
    }
    open(`/task/${id}`);
  } else if (link.host === 'list' && id) {
    const taskId = link.searchParams.get('task');
    if (link.searchParams.get('from') === 'reminder' && taskId) {
      setReminderArrival({ taskId, reminderId: link.searchParams.get('reminder'), listId: id });
    }
    open(`/list/${id}`);
  } else {
    open('/');
    // After the page it's on has drawn.
    if (link.host === 'add') setTimeout(() => window.dispatchEvent(new Event(QUICK_ADD)), 300);
  }
}

/** Asks the home screen to place the widget (Android shows its own prompt); false if it can't. */
export async function pinTodayWidget() {
  await updateTodayWidget().catch(() => {});
  return (await TodayWidget.pin()).asked;
}

/**
 * Starts the phone's side of the app: a tap on a reminder opens its task or linked list, silent
 * shade actions drain into the database right away, the back button goes back (or leaves, from
 * the first page), the widget's links open their page, and coming back to the app brings the
 * widget and reminders up to date.
 */
export function startPhone({ open, changed, resumed }: { open: (path: string) => void; changed: () => void; resumed: () => void }) {
  if (!native) return () => {};
  onShadeChange = changed;
  // The theme, widget and notification tint follow the phone's colors when someone picked them.
  const recolor = () =>
    void refreshPhoneColors().then(async (updated) => {
      if (!updated) return;
      const { applyTheme, loadLocalTheme } = await import('./theme.ts');
      applyTheme(loadLocalTheme());
      void updateTodayWidget().catch(() => {});
      void schedulePhoneReminders().catch(() => {});
    }, () => {});
  recolor();
  void drainPhoneActions();

  const listeners = [
    Reminders.addListener('action', () => void drainPhoneActions()),
    // Back in front, maybe after shade actions or on a new day: drain first, then catch up.
    App.addListener('resume', () => {
      recolor();
      void drainPhoneActions().finally(resumed);
    }),
    App.addListener('appUrlOpen', ({ url }) => followLink(url, open, changed)),
    App.addListener('backButton', ({ canGoBack }) => {
      if (canGoBack) history.back();
      else void App.minimizeApp();
    }),
    BackGesture.addListener('start', ({ edge }) => stageGesture()?.start('back', edge)),
    BackGesture.addListener('progress', ({ progress }) => stageGesture()?.move(progress)),
    BackGesture.addListener('cancel', () => stageGesture()?.end(false)),
    // The gesture went through, or the back button: either way, back.
    BackGesture.addListener('back', () => {
      if (!stageGesture()?.end(true)) history.back();
    }),
  ];
  // Opened from the widget or a notification: the link that opened it.
  void App.getLaunchUrl().then((launch) => launch?.url && followLink(launch.url, open, changed));
  return () => {
    onShadeChange = null;
    for (const l of listeners) void l.then((h) => h.remove());
  };
}
