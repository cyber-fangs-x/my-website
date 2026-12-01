// theme.ts — the site's accent color, chosen per page by
// `<body data-theme-color="...">`.
//
// Why: the accent shows up in two places, the CSS (`--primary-color`, read
// by ui_design/style.css) and the animated background grid (background.ts),
// and both must agree. Keeping the palette in one table here, instead of a
// switch inside the background scene script, means adding or retuning a
// theme is a one-line edit, and a page without the background scene still
// gets its CSS accent.
//
// Every page loads this file with its own <script type="module"> tag;
// background.ts imports it too. A module only ever runs once per page, so
// both just share the one evaluation.

/** One theme: the base hex the grid uses, and how much brighter the CSS accent is. */
interface ThemeColor {
    hex: number;
    /** multiplier on each RGB channel for `--primary-color` (clamped at 255). */
    brighten: number;
}

/** The palette. Keys are the allowed `data-theme-color` values. */
export const THEME_COLORS = {
    purple: { hex: 0x7900B2, brighten: 1.43 },
    blue: { hex: 0x00B2FF, brighten: 1.1 },
    green: { hex: 0x00B200, brighten: 1.43 },
    red: { hex: 0xB20000, brighten: 1.43 },
    gray: { hex: 0x8D94A0, brighten: 1.43 },
} satisfies Record<string, ThemeColor>;

export type ThemeName = keyof typeof THEME_COLORS;

/** Used when a page's attribute is missing or not in THEME_COLORS. */
export const DEFAULT_THEME: ThemeName = 'gray';

/**
 * brightenToCss(hex, factor)
 *
 * Why: the CSS accent is drawn on dark panels, so it's a brighter version of
 * the base color the grid uses.
 *
 * How: scales each 8-bit channel by `factor`, clamps at 255, and formats the
 * result as a `#rrggbb` string.
 */
function brightenToCss(hex: number, factor: number): string {
    const r = Math.min(255, Math.round(((hex >> 16) & 0xFF) * factor));
    const g = Math.min(255, Math.round(((hex >> 8) & 0xFF) * factor));
    const b = Math.min(255, Math.round((hex & 0xFF) * factor));
    return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`;
}

/**
 * getThemeName()
 *
 * Why: one place decides which theme a page is in, so the CSS and the grid
 * can't disagree, including on the fallback.
 *
 * How: reads `data-theme-color` from <body>. A missing or unknown value warns
 * once and falls back to DEFAULT_THEME.
 */
let warned = false;
export function getThemeName(): ThemeName {
    const name = document.body.getAttribute('data-theme-color');
    if (name !== null && name in THEME_COLORS) return name as ThemeName;
    if (!warned) {
        console.warn(`[theme] unknown data-theme-color "${name}"; using "${DEFAULT_THEME}"`);
        warned = true;
    }
    return DEFAULT_THEME;
}

/**
 * getAccentColor()
 *
 * Why: the background grid draws in the page's base accent color.
 *
 * How: THEME_COLORS lookup for getThemeName().
 *
 * @returns the base hex, e.g. 0x7900B2 for purple.
 */
export function getAccentColor(): number {
    return THEME_COLORS[getThemeName()].hex;
}

/**
 * applyThemeColor()
 *
 * Why: sets the CSS accent every page's stylesheet reads.
 *
 * How: writes the brightened accent to `--primary-color` on <html>.
 */
export function applyThemeColor(): void {
    const { hex, brighten } = THEME_COLORS[getThemeName()];
    document.documentElement.style.setProperty('--primary-color', brightenToCss(hex, brighten));
}

// Module scripts run after the document is parsed, so <body> exists here;
// the guard only matters if this is ever imported from a non-module context.
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', applyThemeColor);
} else {
    applyThemeColor();
}
