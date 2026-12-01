import { useEffect } from 'react';
import { useMe } from './queries.ts';
import { defaultTheme, fastPaletteId, loadRawLocalTheme } from './theme-boot.ts';

/**
 * Applies the signed-in member's saved theme when it differs from this device's copy.
 * Dynamically loads the full Material color solver only when the theme actually changed so
 * @material/material-color-utilities stays out of the initial bundle.
 */
export function useSyncMemberTheme() {
  const me = useMe();
  useEffect(() => {
    if (!me?.theme) return;
    const local = loadRawLocalTheme();
    const same =
      (local?.mode ?? defaultTheme.mode) === (me.theme.mode ?? defaultTheme.mode) &&
      (fastPaletteId(local ?? defaultTheme) ?? local?.palette) === (fastPaletteId(me.theme) ?? me.theme.palette) &&
      (local?.contrast ?? defaultTheme.contrast) === (me.theme.contrast ?? defaultTheme.contrast) &&
      Boolean(local?.phone) === Boolean(me.theme.phone);
    if (same) return;
    const nextTheme = me.theme;
    void import('./theme.ts').then(({ applyTheme, withDefaults }) => applyTheme(withDefaults(nextTheme)));
  }, [me?.theme]);
}
