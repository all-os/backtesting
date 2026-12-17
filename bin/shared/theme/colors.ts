import themeColors from "./colors.json";

export const COLOR_THEME = themeColors;

const ui = COLOR_THEME.ui;

export const OPEN_CHARTS_COLORS = {
  bg: ui.surface,
  bg2: ui.surface,
  bg3: ui.floating,
  grid: ui.border,
  gridAlt: ui.border,
  text: ui.text,
  textDim: ui.muted,
  bull: ui.up,
  bear: ui.down,
  bullDim: `color-mix(in srgb, ${ui.up} 15%, transparent)`,
  bearDim: `color-mix(in srgb, ${ui.down} 15%, transparent)`,
  line: ui.fast,
  area1: `color-mix(in srgb, ${ui.fast} 28%, transparent)`,
  area2: "transparent",
  ma: ui.slow,
  bb: ui.fast,
  bbFill: `color-mix(in srgb, ${ui.fast} 5%, transparent)`,
  cross: `color-mix(in srgb, ${ui.muted} 25%, transparent)`,
  crossPt: ui.fast,
  vol: `color-mix(in srgb, ${ui.muted} 25%, transparent)`,
  volBull: `color-mix(in srgb, ${ui.up} 30%, transparent)`,
  volBear: `color-mix(in srgb, ${ui.down} 30%, transparent)`,
  accent: ui.fast,
};

export function applyUiColors(): void {
  const root = document.documentElement;
  for (const [name, value] of Object.entries(ui)) {
    root.style.setProperty(`--theme-${toKebabCase(name)}`, value);
  }
}

function toKebabCase(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}
