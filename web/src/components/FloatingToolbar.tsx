import { Link, useRouterState } from '@tanstack/react-router';
import { useEffect, useRef, type CSSProperties } from 'react';
import Add from '~icons/material-symbols/add-rounded';
import Chart from '~icons/material-symbols/bar-chart-rounded';
import CalendarOutline from '~icons/material-symbols/calendar-month-outline-rounded';
import CalendarFilled from '~icons/material-symbols/calendar-month-rounded';
import ListOutline from '~icons/material-symbols/list-alt-outline-rounded';
import ListFilled from '~icons/material-symbols/list-alt-rounded';
import SunOutline from '~icons/material-symbols/wb-sunny-outline-rounded';
import SunFilled from '~icons/material-symbols/wb-sunny-rounded';
import { haptic } from '../lib/native.ts';

/** The app's four pages. */
const NAV_ITEMS = [
  { to: '/', label: 'Today', Icon: SunOutline, ActiveIcon: SunFilled },
  { to: '/backlog', label: 'Backlog', Icon: ListOutline, ActiveIcon: ListFilled },
  { to: '/calendar', label: 'Calendar', Icon: CalendarOutline, ActiveIcon: CalendarFilled },
  { to: '/stats', label: 'Stats', Icon: Chart, ActiveIcon: Chart },
] as const;

/**
 * The app's way around, the same parts on every screen: the four pages in a pill, a circle sliding
 * to the one showing, and the + beside it. On a phone it floats along the bottom. On a wider screen
 * it stands upright in a gutter down the left edge, each page's name under its icon, where there's
 * room for words and a hand already is (styles.css lays out both).
 *
 * `away`: slid down out of sight, on a phone's pages with their own back arrow.
 * `current`: the page showing beside an open task or list on a wide screen, which stays lit.
 */
export function FloatingToolbar({ onAdd, label, away = false, current = null }: { onAdd: () => void; label: string; away?: boolean; current?: string | null }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  // The briefing is the start of Today, so Today stays lit there and tapping it goes on to the day.
  const isActive = (to: string) => (current ? to === current : to === '/' ? pathname === '/' || pathname === '/briefing' : pathname.startsWith(to));
  const active = NAV_ITEMS.findIndex(({ to }) => isActive(to));
  // On a page that isn't one of these, the circle fades where it last was.
  const last = useRef(0);
  if (active >= 0) last.current = active;

  // Scrolling down a page on a phone, it shrinks a little toward the bottom edge to get out of the
  // way of what's being read. Scrolling back up, reaching the top, or going to another page brings
  // it back. Not reaching the end: on a short page that comes at once, and it shrank and grew in a
  // blink. An attribute rather than state, so scrolling never renders anything.
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = body.current!;
    el.removeAttribute('data-compact');
    let from = window.scrollY;
    const onScroll = () => {
      const y = window.scrollY;
      // A few pixels either way is a finger settling, not a change of direction.
      if (Math.abs(y - from) < 8) return;
      el.toggleAttribute('data-compact', y > from && y > 48);
      from = y;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [pathname]);

  return (
    <>
      {/* Toward the bottom edge the page fades into its own color, so rows and buttons dissolve
          before they reach the toolbar rather than showing behind it, as the top does under the
          status bar (styles.css). Under the status pill and the toolbar, over the page. */}
      <div aria-hidden className={`toolbar-fade pointer-events-none fixed inset-x-0 bottom-0 z-9 medium:hidden ${away ? 'opacity-0' : ''}`} />
      <div
        className={`toolbar fixed z-10 flex justify-center ${away ? 'toolbar-away' : ''}`}
        // Its own layer when a task or list morphs open or closed (lib/morph.ts), so it stays on top
        // rather than going under the card and popping back in after.
        style={{ viewTransitionName: 'toolbar' }}
        inert={away}
      >
        {/* Material's vibrant toolbar: a color the pages' cards don't use, so it stands off whatever
            scrolls under it. The + is round like the toolbar's ends and wears the app's main color,
            as its Save and Create buttons do. */}
        <div ref={body} className="toolbar-body flex items-center gap-3">
          <nav aria-label="Main" className="toolbar-tabs relative flex items-center gap-1 rounded-full bg-primary-container p-2 shadow-lg">
            {/* One circle that slides between tabs: along the bar on a phone, down it on a wider
                screen (--at is which tab). A CSS transition keeps it on the GPU, so it glides the
                moment a tab is tapped, even while the new page is still being built. */}
            <span
              aria-hidden
              className="toolbar-pill absolute size-12 rounded-full bg-surface-container"
              style={{ '--at': last.current, '--pill-scale': active >= 0 ? 1 : 0.6, opacity: active >= 0 ? 1 : 0 } as CSSProperties}
            />
            {NAV_ITEMS.map(({ to, label, Icon, ActiveIcon }) => {
              const active = isActive(to);
              const Glyph = active ? ActiveIcon : Icon;
              return (
                <Link
                  key={to}
                  to={to}
                  aria-label={label}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => !active && haptic('pick')}
                  className="toolbar-tab relative grid size-12 place-items-center rounded-full text-on-primary-container"
                >
                  <Glyph className={`relative size-6 ${active ? 'text-on-surface' : ''}`} aria-hidden />
                  <span aria-hidden className="toolbar-label relative">
                    {label}
                  </span>
                </Link>
              );
            })}
          </nav>
          <button type="button" aria-label={label} onClick={onAdd} data-morph="add" className="grid size-14 shrink-0 place-items-center rounded-full bg-primary text-on-primary shadow-lg">
            <Add className="size-6" aria-hidden />
          </button>
        </div>
      </div>
    </>
  );
}
