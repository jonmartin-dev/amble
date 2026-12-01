// Lightweight theme boot: restores saved theme CSS synchronously from localStorage so
// @material/material-color-utilities doesn't have to load on cold start when the theme hasn't changed.
import { palettes } from './palettes.ts';

export type ThemeMode = 'system' | 'light' | 'dark';
export type ThemeStyle = 'tonal' | 'expressive' | 'vibrant' | 'fidelity' | 'neutral';
export type ThemeContrast = 0 | 0.5 | 1;

export interface ThemePrefs {
  mode: ThemeMode;
  /** One of Amble's palettes (lib/palettes.ts), by id. */
  palette: string;
  /** The palette's nearest color as the themes before palettes knew it, with `style`, for a device still on an older version. */
  seed: string;
  style: ThemeStyle;
  contrast: ThemeContrast;
  /** The phone's own colors, where it has them (Android 12 and later); the palette everywhere else. */
  phone: boolean;
}

/**
 * The palettes Android 12 and later make from the wallpaper (Material You), each a few tones of
 * one hue, as hex: primary, secondary and tertiary accents, then the two neutrals.
 */
export interface PhoneColors {
  accent1: string[];
  accent2: string[];
  accent3: string[];
  neutral1: string[];
  neutral2: string[];
}

export const defaultTheme: ThemePrefs = { mode: 'system', palette: 'grove', seed: '#2e6a57', style: 'tonal', contrast: 0, phone: false };

export const THEME_STORAGE_KEY = 'almanac-theme';
export const THEME_CSS_CACHE_KEY = 'almanac-theme-css';

const OLD_SEEDS: Record<string, string> = {
  '#2e6a57': 'grove',
  '#0f6e78': 'tidepool',
  '#3a5ba9': 'harbor',
  '#6b55a8': 'dusk',
  '#a8476b': 'fig',
  '#b5562b': 'clay',
  '#a87a12': 'chamomile',
  '#56616b': 'slate',
};

/** Fast palette lookup for known palette ids and legacy seeds without loading the HCT solver. */
export function fastPaletteId(prefs: Partial<Pick<ThemePrefs, 'palette' | 'seed'>>): string | null {
  if (prefs.palette && palettes.some((p) => p.id === prefs.palette)) return prefs.palette;
  const seed = prefs.seed?.toLowerCase();
  if (!seed) return defaultTheme.palette;
  return OLD_SEEDS[seed] ?? null;
}

export function loadRawLocalTheme(): Partial<ThemePrefs> | null {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw) return JSON.parse(raw) as Partial<ThemePrefs>;
  } catch {
    // Private mode or corrupt value.
  }
  return null;
}

export function paintThemeCss(mode: ThemeMode, css: string, lightSurface: string, darkSurface: string) {
  let el = document.getElementById('almanac-theme') as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement('style');
    el.id = 'almanac-theme';
    document.head.appendChild(el);
  }
  el.textContent = css;

  const root = document.documentElement;
  if (mode === 'system') delete root.dataset.mode;
  else root.dataset.mode = mode;

  const isDark = mode === 'dark' || (mode === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    if (mode === 'system') {
      if (meta.media.includes('dark')) meta.content = darkSurface;
      else if (meta.media.includes('light')) meta.content = lightSurface;
      else meta.content = isDark ? darkSurface : lightSurface;
    } else {
      meta.content = mode === 'dark' ? darkSurface : lightSurface;
    }
  }
}

export function cacheKeyFor(prefs: Partial<ThemePrefs>): string {
  const palette = fastPaletteId(prefs) ?? prefs.palette ?? defaultTheme.palette;
  return JSON.stringify({
    palette,
    seed: prefs.seed ?? defaultTheme.seed,
    contrast: prefs.contrast ?? defaultTheme.contrast,
    phone: Boolean(prefs.phone),
  });
}

export function saveCachedThemeCss(prefs: ThemePrefs, css: string, lightSurface: string, darkSurface: string) {
  try {
    localStorage.setItem(THEME_CSS_CACHE_KEY, JSON.stringify({ key: cacheKeyFor(prefs), css, lightSurface, darkSurface }));
  } catch {
    // Ignore storage quota errors.
  }
}

/**
 * Applies the saved theme synchronously before first paint using cached CSS if available, loading
 * the full Material color solver asynchronously only on a cache miss (first visit or custom theme).
 */
export function applyBootTheme() {
  const saved = loadRawLocalTheme();
  const mode: ThemeMode = saved?.mode === 'light' || saved?.mode === 'dark' ? saved.mode : 'system';
  const root = document.documentElement;
  if (mode === 'system') delete root.dataset.mode;
  else root.dataset.mode = mode;

  try {
    const cachedRaw = localStorage.getItem(THEME_CSS_CACHE_KEY);
    if (cachedRaw) {
      const cached = JSON.parse(cachedRaw) as { key?: string; css?: string; lightSurface?: string; darkSurface?: string };
      if (cached.key === cacheKeyFor(saved ?? defaultTheme) && cached.css && cached.lightSurface && cached.darkSurface) {
        paintThemeCss(mode, cached.css, cached.lightSurface, cached.darkSurface);
        return;
      }
    }
  } catch {
    // Fall through to async computation.
  }

  void import('./theme.ts').then(({ applyTheme, loadLocalTheme }) => applyTheme(loadLocalTheme()));
}
