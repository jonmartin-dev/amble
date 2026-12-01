import { useCallback, useEffect, useRef, useState } from 'react';
import { recolor } from './morph.ts';
import { useSaveMe } from './mutations.ts';
import { useMe } from './queries.ts';
import type { ThemePrefs } from './theme-boot.ts';
import { applyTheme, loadLocalTheme, withDefaults } from './theme.ts';

/** Current theme with a setter that applies instantly and saves to the member (debounced, and offline too). */
export function useTheme() {
  const me = useMe();
  const saveMe = useSaveMe();
  const [prefs, setPrefs] = useState<ThemePrefs>(() => (me?.theme ? withDefaults(me.theme) : loadLocalTheme()));
  const current = useRef(prefs);
  const saveMeRef = useRef(saveMe);
  saveMeRef.current = saveMe;
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    if (!dirty.current) return;
    dirty.current = false;
    saveMeRef.current({ theme: current.current }, 'Change the theme');
  }, []);

  const update = useCallback(
    (patch: Partial<ThemePrefs>) => {
      const next = { ...current.current, ...patch };
      current.current = next;
      dirty.current = true;
      setPrefs(next);
      recolor(() => applyTheme(next));
      clearTimeout(timer.current);
      timer.current = setTimeout(flush, 500);
    },
    [flush],
  );

  useEffect(() => flush, [flush]);

  return { prefs, update };
}
