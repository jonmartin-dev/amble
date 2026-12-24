import './fonts.css';
import './styles.css';
import { onlineManager, QueryClient, useQueryClient } from '@tanstack/react-query';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  redirect,
  RouterProvider,
  useCanGoBack,
  useNavigate,
  useParams,
  useRouterState,
} from '@tanstack/react-router';
import { MotionConfig } from 'motion/react';
import { Activity as Keep, lazy, memo, StrictMode, Suspense, useEffect, useLayoutEffect, useRef, useState, type ComponentType } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { DetailStage } from './components/DetailStage.tsx';
import { FloatingToolbar } from './components/FloatingToolbar.tsx';
import { StatusPill } from './components/StatusPill.tsx';
import { basePath } from './lib/api.ts';
import { ADD_TO_LIST, briefingDue } from './lib/briefing.ts';
import { readCalendarsWhileOpen } from './lib/calendar.ts';
import { EXPANDED, InPane, isDetail, MEDIUM, useMedia } from './lib/layout.ts';
import { findRow, morph, peekOrigin } from './lib/morph.ts';
import { useMotion } from './lib/motion-settings.ts';
import { refreshViews, viewsFor } from './lib/mutations.ts';
import { CACHE_MAX_AGE_MS, CACHE_VERSION, claimDevice, idbPersister, prefetchForOffline, shouldSave } from './lib/persist.ts';
import { syncPhoneReminders } from './lib/push.ts';
import { applyUpdate, registerServiceWorker, useUpdateReady } from './lib/pwa.ts';
import { get, useBriefing, useSession } from './lib/queries.ts';
import { todayIso } from './lib/dates.ts';
import { SnackbarProvider, useSnackbar } from './lib/snackbar.tsx';
import { startSync } from './lib/sync.ts';
import { useToday } from './lib/today.ts';
import { applyBootTheme } from './lib/theme-boot.ts';
import { useSyncMemberTheme } from './lib/theme-sync.ts';
import { DeviceBlocked, PageError, StartFailed, Welcome } from './pages/Welcome.tsx';
import { startDriveSync, syncSoon } from './lib/drive-sync.ts';
import { takeGoogleReturn } from './lib/google.ts';
import { takeServerReturn } from './lib/server-sync.ts';
import { onDeviceChange, OPEN_PATH, useDeviceState } from './lib/device.ts';
import { native, QUICK_ADD, startPhone, updateTodayWidget } from './lib/native.ts';
import { readInitialReminderArrival, setReminderArrival } from './lib/reminder-arrival.ts';
import { startTouch } from './lib/touch.ts';
import './lib/radio-keys.ts';
import { Today } from './pages/Today.tsx';

// Secondary pages and non-default tabs load on demand so cold start only parses the shell and Today.
const loadAddSheet = () => import('./components/AddSheet.tsx');
const AddSheet = lazy(() => loadAddSheet().then((m) => ({ default: m.AddSheet })));
const Backlog = lazy(() => import('./pages/Backlog.tsx').then((m) => ({ default: m.Backlog })));
const Calendar = lazy(() => import('./pages/Calendar.tsx').then((m) => ({ default: m.Calendar })));
const Stats = lazy(() => import('./pages/Stats.tsx').then((m) => ({ default: m.Stats })));
const Activity = lazy(() => import('./pages/Activity.tsx').then((m) => ({ default: m.Activity })));
const Appearance = lazy(() => import('./pages/Appearance.tsx').then((m) => ({ default: m.Appearance })));
const Briefing = lazy(() => import('./pages/Briefing.tsx').then((m) => ({ default: m.Briefing })));
const CalendarsPage = lazy(() => import('./pages/Calendars.tsx').then((m) => ({ default: m.CalendarsPage })));
const Household = lazy(() => import('./pages/Household.tsx').then((m) => ({ default: m.Household })));
const loadListPage = () => import('./pages/ListPage.tsx');
const ListPage = lazy(() => loadListPage().then((m) => ({ default: m.ListPage })));
const MotionSettings = lazy(() => import('./pages/MotionSettings.tsx').then((m) => ({ default: m.MotionSettings })));
const TouchSettings = lazy(() => import('./pages/MotionSettings.tsx').then((m) => ({ default: m.TouchSettings })));
const Notifications = lazy(() => import('./pages/Notifications.tsx').then((m) => ({ default: m.Notifications })));
const Privacy = lazy(() => import('./pages/Privacy.tsx').then((m) => ({ default: m.Privacy })));
const loadTaskDetail = () => import('./pages/TaskDetail.tsx');
const TaskDetail = lazy(() => loadTaskDetail().then((m) => ({ default: m.TaskDetail })));
const AiSettings = lazy(() => import('./pages/AiSettings.tsx').then((m) => ({ default: m.AiSettings })));
const ServerSettingsPage = lazy(() => import('./pages/ServerSettings.tsx').then((m) => ({ default: m.ServerSettingsPage })));
const Capacity = lazy(() => import('./pages/Capacity.tsx').then((m) => ({ default: m.Capacity })));
const ConnectionsPage = lazy(() => import('./pages/Connections.tsx').then((m) => ({ default: m.ConnectionsPage })));
const GroupsSettings = lazy(() => import('./pages/GroupsSettings.tsx').then((m) => ({ default: m.GroupsSettings })));
const Settings = lazy(() => import('./pages/Settings.tsx').then((m) => ({ default: m.Settings })));
const SyncSettings = lazy(() => import('./pages/SyncSettings.tsx').then((m) => ({ default: m.SyncSettings })));

/** Opens an app path (such as /task/<id>, /list/<id> or /settings/notifications) from a notification or widget. */
function openAppPath(rawPath: string) {
  const url = new URL(rawPath, window.location.origin);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const arrival = readInitialReminderArrival(path, url.search);
  if (arrival) setReminderArrival(arrival);
  if (path.startsWith('/task/')) {
    const taskId = path.slice('/task/'.length).split('/')[0];
    if (taskId) return void router.navigate({ to: '/task/$taskId', params: { taskId } });
  }
  if (path.startsWith('/list/')) {
    const groupId = path.slice('/list/'.length).split('/')[0];
    if (groupId) return void router.navigate({ to: '/list/$groupId', params: { groupId } });
  }
  void router.navigate({ to: path as '/' });
}

/** In the Android app: the phone's reminders and home-screen widget follow what changed. */
function phoneChanged() {
  if (!native) return;
  void syncPhoneReminders().catch(() => {});
  void updateTodayWidget().catch(() => {});
}

/** Refreshes after changes are written for as long as the app runs, and says when one was turned down. */
function SyncBridge() {
  const qc = useQueryClient();
  const snack = useSnackbar();
  useEffect(
    () =>
      startSync({
        onSent: (ops) => {
          const { keys, phone } = viewsFor(ops);
          refreshViews(qc, keys);
          // On a device, a change here goes out to Google Drive soon after.
          syncSoon();
          if (phone) phoneChanged();
        },
        onFailed: (failures) => {
          const [first] = failures;
          snack({
            message:
              failures.length === 1
                ? `Couldn't save "${first!.label}": ${first!.message}`
                : `${failures.length} changes couldn't be saved. The first: ${first!.message}`,
          });
          refreshViews(qc);
        },
      }),
    [qc, snack],
  );
  // Calm confirmation when a web notification's Done or Snooze runs while this window is open.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const data = e.data as { type?: string; action?: string; title?: string } | null;
      if (data?.type !== 'outbox-added' || !data.title) return;
      if (data.action === 'done') snack({ message: `Done: ${data.title}` });
      else if (data.action === 'snooze') snack({ message: `Snoozed ${data.title} for 1 hour` });
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => navigator.serviceWorker?.removeEventListener('message', onMessage);
  }, [snack]);
  // A new day while Amble is open: what's planned, carried over and due is all read again.
  const today = useToday();
  const readFor = useRef(today);
  useEffect(() => {
    if (readFor.current === today) return;
    readFor.current = today;
    refreshViews(qc);
    phoneChanged();
  }, [today, qc]);
  // On a device, the worker says when something changed by itself, like a size guess.
  useEffect(
    () =>
      onDeviceChange(() => {
        refreshViews(qc);
        phoneChanged();
      }),
    [qc],
  );
  // With sync on (Google Drive, or the household's server), rounds run while the app is open.
  useEffect(
    () =>
      startDriveSync(() => {
        refreshViews(qc);
        phoneChanged();
      }),
    [qc],
  );
  // In the Android app: the phone gets the coming reminders, and its notifications' actions sync here.
  useEffect(() => {
    phoneChanged();
    return startPhone({
      open: openAppPath,
      resumed: phoneChanged,
      changed: () => {
        refreshViews(qc);
        syncSoon();
        phoneChanged();
      },
    });
  }, [qc]);
  return null;
}

// The four tabs stay built once they've been opened, so switching back only shows a page instead of
// building it again. A hidden page keeps its state (a search, the week being looked at) while its
// effects stop. Memoized, so the shell re-rendering on each navigation doesn't render every kept page again.
const TABS: Record<string, ComponentType> = { '/': memo(Today), '/backlog': memo(Backlog), '/calendar': memo(Calendar), '/stats': memo(Stats) };
// Settings, the pages that open from it, and Activity: each has its own back arrow, so the phone's
// toolbar steps aside there.
const SUBPAGES = ['/settings', '/appearance', '/connections', '/household', '/activity'];

// A task or list morphing open over a page or closed back into it moves the page's scroll itself
// (Root, below), so the router leaves the scroll alone for that change of page. Scrolling first, it
// would move the old page before the morph took its picture: to the top, with the row that was
// tapped further down or off the screen.
let morphing = false;

// When the app opened. Data read since then is fresh, not the copy saved from the last time.
const opened = Date.now();

function Root() {
  const qc = useQueryClient();
  const session = useSession();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const deviceState = useDeviceState();
  // If Amble can't start and a new version is waiting, the new one may well be the fix.
  const updateReady = useUpdateReady();
  const stuck = deviceState === 'failed' || (!session.data && session.isError);
  useEffect(() => {
    if (stuck && updateReady) applyUpdate();
  }, [stuck, updateReady]);
  // The page on screen. The location changes the moment a link is tapped, but the old page stays
  // until the new one is ready; keying on the location would build the old page again in between.
  const shown = useRouterState({ select: (s) => s.matches.at(-1)?.pathname ?? s.location.pathname });
  const navigate = useNavigate();
  const canGoBack = useCanGoBack();
  const [adding, setAdding] = useState(false);
  const [addLoaded, setAddLoaded] = useState(false);
  useEffect(() => {
    if (adding) setAddLoaded(true);
  }, [adding]);
  // The Android widget's + opens quick add.
  useEffect(() => {
    const add = () => setAdding(true);
    window.addEventListener(QUICK_ADD, add);
    return () => window.removeEventListener(QUICK_ADD, add);
  }, []);
  const memberId = session.data?.member?.id;
  // Setup makes the person partway through, with two steps still to go. It says when it's done, or
  // the next time the session is read (a minute in, or coming back to the app) would cut it short.
  const [settingUp, setSettingUp] = useState(false);
  useSyncMemberTheme();

  // Opened at Today on the day's first open, the briefing comes first. Which one is settled before
  // either shows, so Today doesn't flash up and then give way to it. The answer comes from this
  // device and is quick, and a briefing already seen today needs none. If it's slow anyway, Today
  // shows after a moment and the briefing follows it there (Today.tsx).
  const [opening, setOpening] = useState(pathname === '/');
  const briefing = useBriefing(!!memberId && opening);
  // isFetchedAfterMount can't tell here: restoring the saved copy counts as a read after this mounts.
  const fresh = briefing.dataUpdatedAt >= opened || briefing.errorUpdatedAt >= opened;
  const due = fresh && briefingDue(briefing.data);
  const settled = fresh || (!!briefing.data?.seen && briefing.data.date === todayIso());
  useEffect(() => {
    if (!opening) return;
    if (pathname !== '/' || shown !== '/') setOpening(false);
    else if (!memberId) return;
    else if (due) void navigate({ to: '/briefing' });
    else if (settled) setOpening(false);
  }, [opening, memberId, pathname, shown, due, settled, navigate]);
  useEffect(() => {
    if (!opening || !memberId) return;
    const t = setTimeout(() => setOpening(false), 2000);
    return () => clearTimeout(t);
  }, [opening, memberId]);

  const tab = shown in TABS ? shown : null;
  // On a wide screen a task or list opens beside the page it came from, which stays as it was.
  const wide = useMedia(EXPANDED);
  // From here up the toolbar stands in its own gutter at the left, so it never has to leave.
  const sideToolbar = useMedia(MEDIUM);
  const [lastTab, setLastTab] = useState('/');
  useEffect(() => {
    if (tab) setLastTab(tab);
  }, [tab]);
  const split = wide && isDetail(shown);
  // Narrower, a task or list opens from the page it came from (DetailStage), the row that was tapped
  // growing into it. It's built first, out of sight, and then the browser morphs one into the other
  // (morph(), lib/morph.ts); closing is the same the other way. A page opened from another page
  // takes its place without moving.
  const motion = useMotion();
  const staged = !wide;
  const [stage, setStage] = useState<{ path: string; phase: 'building' | 'open' | 'leaving'; inSheet: boolean } | null>(null);
  const [overlay, setOverlay] = useState(false);
  // Only from one of the four pages, which stay built beneath it.
  const [seen, setSeen] = useState(shown);
  if (shown !== seen) {
    setSeen(shown);
    // Before the shell has drawn (a cold start from a notification), skip staging a morph over Today.
    const ready = !!memberId;
    if (staged && ready && isDetail(shown) && stage && stage.phase !== 'leaving') setStage({ ...stage, path: shown, phase: 'open' });
    else if (staged && ready && isDetail(shown) && seen in TABS) {
      setStage({ path: shown, phase: 'building', inSheet: !!peekOrigin(shown)?.inSheet });
      setOverlay(true);
      morphing = true;
    } else if (stage && stage.phase !== 'leaving' && !isDetail(shown)) {
      setStage({ ...stage, phase: 'leaving' });
      morphing = true;
    }
  }
  if (stage && !staged) {
    setStage(null);
    setOverlay(false);
  }
  const listScroll = useRef(0);
  // A page that shrank into its row by itself at the end of a drag (DetailStage): it goes without a morph.
  const shrunk = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (stage?.phase === 'building') {
      listScroll.current = window.scrollY;
      morph('open', findRow(stage.path), () => {
        flushSync(() => {
          setStage((s) => s && { ...s, phase: 'open' });
          setOverlay(false);
        });
        window.scrollTo(0, 0);
        return document.querySelector('main');
      });
    } else if (stage?.phase === 'leaving' && shrunk.current === stage.path) {
      shrunk.current = null;
      setStage(null);
      setOverlay(false);
    } else if (stage?.phase === 'leaving') {
      const from = overlay ? document.querySelector<HTMLElement>('[data-stage]') : document.querySelector('main');
      morph('close', from, () => {
        flushSync(() => {
          setStage(null);
          setOverlay(false);
        });
        window.scrollTo(0, listScroll.current);
        return findRow(stage.path);
      });
    }
    // Once for each step; `overlay` is read as it is when the step starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage?.phase]);
  const listed = tab ?? (split ? lastTab : null);
  // The page a task or list opened over. It stays built and running beneath it, only out of sight
  // while the task sits in its place, so it comes back exactly as it was, without rising in again.
  const under = stage && stage.phase !== 'leaving' ? lastTab : null;
  // Closing from in its place, the page it goes back to stays out of sight until the morph swaps them.
  const waiting = stage?.phase === 'leaving' && !overlay ? listed : null;
  const [kept, setKept] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (listed && !kept.has(listed)) setKept(new Set(kept).add(listed));
  }, [listed, kept]);
  // Prefetch quick-add and the task/list route chunks once idle so + opens with the keyboard and row morphs don't wait on a chunk fetch.
  useEffect(() => {
    if (!memberId) return;
    const warm = () => {
      void loadAddSheet();
      void loadTaskDetail();
      void loadListPage();
    };
    if ('requestIdleCallback' in window) {
      const id = window.requestIdleCallback(warm, { timeout: 3000 });
      return () => window.cancelIdleCallback(id);
    }
    const t = setTimeout(warm, 1500);
    return () => clearTimeout(t);
  }, [memberId]);

  // Tapping a reminder while the app is open brings it to that task or linked list.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const data = e.data as { type?: string; path?: string } | null;
      if (data?.type === 'open' && data.path) openAppPath(data.path);
    };
    const onOpen = (e: Event) => {
      const path = (e as CustomEvent<{ path?: string }>).detail?.path;
      if (path) openAppPath(path);
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    window.addEventListener(OPEN_PATH, onOpen);
    return () => {
      navigator.serviceWorker?.removeEventListener('message', onMessage);
      window.removeEventListener(OPEN_PATH, onOpen);
    };
  }, []);

  useEffect(() => {
    if (!memberId) return;
    // Every list and the whole backlog get loaded now, so they open at once.
    void claimDevice(qc, memberId).then(() => prefetchForOffline(qc, get));
  }, [qc, memberId]);
  useEffect(() => (memberId ? readCalendarsWhileOpen(qc) : undefined), [qc, memberId]);

  if (pathname === '/privacy')
    return (
      <Suspense fallback={<div className="min-h-dvh" />}>
        <Privacy />
      </Suspense>
    );
  if (deviceState !== 'ready' && deviceState !== 'starting') return <DeviceBlocked state={deviceState} />;
  if (session.isPending) return <div className="min-h-dvh" />;
  if (!session.data && session.isError) return <StartFailed error={session.error} />;
  if (!session.data?.member || settingUp) return <Welcome onSettingUp={setSettingUp} />;
  // Settling which page comes first (above).
  if (opening && shown === '/') return <div className="min-h-dvh" />;

  // On a list (open on its own or beside a page), + adds to it.
  const onList = pathname.startsWith('/list/');
  const onAdd = () => (onList ? window.dispatchEvent(new Event(ADD_TO_LIST)) : setAdding(true));
  const addLabel = onList ? 'Add to this list' : 'Add a task';
  const subpage = SUBPAGES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  // No toolbar there on a phone. The briefing keeps it: with only Start my day to tap, it felt like
  // a door to get through rather than a page, and any tab is as good a way on.
  const bare = subpage;

  return (
    <div className="min-h-dvh" style={{ paddingLeft: 'var(--rail)' }}>
      <div className={split ? 'flex items-start' : undefined}>
        <main
          className={
            split
              ? // Its own scroll, so picking one task after another doesn't move the list.
                'sticky top-0 h-dvh w-[min(26rem,44%)] shrink-0 overflow-y-auto overscroll-contain px-4 pb-10 [scrollbar-width:thin]'
              : // At least the screen's height, so a short page morphs into the whole screen.
                `mx-auto min-h-dvh max-w-xl px-4 medium:max-w-2xl medium:px-6 medium:pb-12 ${bare ? 'pb-12' : 'pb-36'}`
          }
          style={{ paddingTop: 'max(1.5rem, env(safe-area-inset-top))' }}
        >
          {/* Each page rises in softly as it shows: a CSS animation, which stays smooth while the page
              is built and plays again whenever a kept tab goes from hidden to shown. */}
          {Object.entries(TABS).map(([path, Page]) =>
            kept.has(path) || path === listed ? (
              <Keep key={path} mode={path === listed || path === under ? 'visible' : 'hidden'}>
                <div
                  className={`page-in ${(path === under && !overlay) || path === waiting ? 'hidden' : ''}`}
                  data-tab={path}
                  data-cascade={motion.cascade || undefined}
                  data-shown={path === listed || (path === under && overlay) || undefined}
                >
                  <Suspense fallback={<div className="min-h-dvh" />}>
                    <Page />
                  </Suspense>
                </div>
              </Keep>
            ) : null,
          )}
          {!listed && !under && (
            <div key={shown} className="page-in">
              <Suspense fallback={<div className="min-h-dvh" />}>
                <Outlet />
              </Suspense>
            </div>
          )}
          {stage && (
            <DetailStage
              key={stage.path}
              overlay={overlay}
              setOverlay={setOverlay}
              building={stage.phase === 'building'}
              inSheet={stage.inSheet}
              path={stage.path}
              onBack={(closed) => {
                shrunk.current = closed ? stage.path : null;
                if (canGoBack) router.history.back();
                else void navigate({ to: lastTab as '/' });
              }}
              backGesture={motion.back}
              pull={motion.pull}
            >
              <Suspense fallback={<div className="min-h-dvh" />}>{detailFor(stage.path)}</Suspense>
            </DetailStage>
          )}
        </main>
        {split && (
          <section
            aria-label="Open beside"
            className="pane min-h-[calc(100dvh-1.5rem)] min-w-0 flex-1 rounded-[2rem]"
            style={{ marginTop: 'max(0.75rem, env(safe-area-inset-top))', marginRight: 'max(0.75rem, env(safe-area-inset-right))' }}
          >
            <InPane.Provider value={true}>
              <div key={shown} className="page-in mx-auto max-w-2xl px-6 pt-5 pb-12">
                <Suspense fallback={<div className="min-h-dvh" />}>
                  <Outlet />
                </Suspense>
              </div>
            </InPane.Provider>
          </section>
        )}
      </div>
      <StatusPill />
      <FloatingToolbar onAdd={onAdd} label={addLabel} away={bare && !sideToolbar} current={split ? listed : null} />
      {addLoaded && (
        <Suspense fallback={null}>
          <AddSheet open={adding} onClose={() => setAdding(false)} plannedByDefault={pathname === '/'} />
        </Suspense>
      )}
    </div>
  );
}

/** The page for a task or list, by its address. */
function detailFor(path: string) {
  const [, kind, id = ''] = path.split('/');
  return kind === 'task' ? <TaskDetail key={id} taskId={id} /> : <ListPage key={id} groupId={id} />;
}

const rootRoute = createRootRoute({ component: Root });
const routeTree = rootRoute.addChildren([
  createRoute({ getParentRoute: () => rootRoute, path: '/', component: Today }),
  createRoute({ getParentRoute: () => rootRoute, path: '/backlog', component: Backlog }),
  createRoute({ getParentRoute: () => rootRoute, path: '/calendar', component: Calendar }),
  createRoute({ getParentRoute: () => rootRoute, path: '/stats', component: Stats }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings', component: Settings }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings/appearance', component: Appearance }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings/connections', component: ConnectionsPage }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings/household', component: Household }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings/activity', component: Activity }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings/groups', component: GroupsSettings }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings/capacity', component: Capacity }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings/ai', component: AiSettings }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings/calendars', component: CalendarsPage }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings/motion', component: MotionSettings }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings/touch', component: TouchSettings }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings/notifications', component: Notifications }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings/sync', component: SyncSettings }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings/server', component: ServerSettingsPage }),
  // Legacy root settings URLs kept as redirects so existing links and bookmarks keep working.
  createRoute({ getParentRoute: () => rootRoute, path: '/appearance', beforeLoad: () => { throw redirect({ to: '/settings/appearance', replace: true }); } }),
  createRoute({ getParentRoute: () => rootRoute, path: '/connections', beforeLoad: () => { throw redirect({ to: '/settings/connections', replace: true }); } }),
  createRoute({ getParentRoute: () => rootRoute, path: '/household', beforeLoad: () => { throw redirect({ to: '/settings/household', replace: true }); } }),
  createRoute({ getParentRoute: () => rootRoute, path: '/activity', beforeLoad: () => { throw redirect({ to: '/settings/activity', replace: true }); } }),
  createRoute({ getParentRoute: () => rootRoute, path: '/briefing', component: Briefing }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/task/$taskId',
    component: function TaskRoute() {
      const { taskId } = useParams({ strict: false });
      return <TaskDetail key={taskId} taskId={taskId ?? ''} />;
    },
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/list/$groupId',
    component: function ListRoute() {
      const { groupId } = useParams({ strict: false });
      return <ListPage key={groupId} groupId={groupId ?? ''} />;
    },
  }),
  createRoute({ getParentRoute: () => rootRoute, path: '/privacy', component: Privacy }),
]);

// Back from Google's sign-in (Drive sync): keep the token and restore the address before the
// router reads it.
takeGoogleReturn();
// Back from signing in on the household's server, the same way.
takeServerReturn();
// Opened in a new tab from a web notification: capture the reminder arrival before cleaning the URL.
{
  const path = basePath && window.location.pathname.startsWith(basePath) ? window.location.pathname.slice(basePath.length) || '/' : window.location.pathname;
  const arrival = readInitialReminderArrival(path, window.location.search);
  if (arrival) {
    setReminderArrival(arrival);
    window.history.replaceState(null, '', window.location.pathname);
  }
}

// Apply the saved theme before the first paint so there's no flash of the default colors.
applyBootTheme();

// No View Transitions between screens: on a phone the crossfade's snapshots held up every switch,
// and the page's own rise-in already marks the change.
const router = createRouter({
  routeTree,
  basepath: basePath || '/',
  defaultErrorComponent: PageError,
  // Back and forward bring a page back where it was scrolled, and a new one starts at the top; not
  // while a task or list morphs, which moves the scroll itself (`morphing`, above).
  scrollRestoration: () => {
    const free = !morphing;
    morphing = false;
    return free;
  },
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

const queryClient = new QueryClient({
  defaultOptions: {
    // Kept as long as the saved copy, so the app opens at once. The data is right here on the
    // device, so nothing waits for a connection.
    queries: { retry: 1, refetchOnWindowFocus: true, gcTime: CACHE_MAX_AGE_MS, networkMode: 'always' },
    mutations: { networkMode: 'always' },
  },
});
// The API is on this device, so it's always reachable.
onlineManager.setOnline(true);
// A ripple under the finger and the phone's click, for every control.
startTouch();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PersistQueryClientProvider
      client={queryClient}
      persistOptions={{
        persister: idbPersister(),
        maxAge: CACHE_MAX_AGE_MS,
        buster: CACHE_VERSION,
        dehydrateOptions: { shouldDehydrateQuery: shouldSave },
      }}
      // The saved copy shows at once; everything on screen still refreshes from the server.
      onSuccess={() => void queryClient.invalidateQueries()}
    >
      <MotionConfig reducedMotion="user">
        <SnackbarProvider>
          <SyncBridge />
          <RouterProvider router={router} />
        </SnackbarProvider>
      </MotionConfig>
    </PersistQueryClientProvider>
  </StrictMode>,
);

registerServiceWorker();

// The page (or, beside an open task, the list) has scrolled: the strip under a phone's status bar
// fades out over what's beneath it (styles.css). Other scrollers, like a sheet's, don't count.
document.addEventListener(
  'scroll',
  (e) => {
    const scroller = e.target === document ? document.scrollingElement : e.target instanceof HTMLElement && e.target.tagName === 'MAIN' ? e.target : null;
    if (scroller) document.documentElement.toggleAttribute('data-scrolled', scroller.scrollTop > 0);
  },
  { capture: true, passive: true },
);
