# Landing theme and branding

This document records the visual system used by `services/landing`. The source
of truth is `app/assets/css/palette.css`, `app/assets/css/main.css`, and the
utility classes in `app/app.vue`; chart-specific SVG styling lives in
`app/assets/js/backtest.js`.

## Brand

- **Name / wordmark:** Openstrategy.
- **Mark:** a compact, white three-bar chart icon, paired with the wordmark.
- **Positioning:** a focused backtesting and market-data product. The visual
  identity is analytical and restrained: a near-black canvas, crisp white
  typography, quiet glass-like surfaces, and limited color reserved for chart
  series and market direction.
- **Overall feel:** dark, high-contrast, precise, premium, and data-dense
  without relying on heavy decoration.

## Color palette

The palette is declared as Tailwind theme colors in `app/assets/css/palette.css`.

| Token | Value | Role |
| --- | --- | --- |
| `background` | `#07080e` | Page canvas and dark text on light buttons |
| `background-glow` | `rgb(70 90 145 / 0.15)` | Cool, subtle glow at the top of the page |
| `surface` | `#0e101a` | Main panels, cards, and chart candle bodies |
| `featured-surface` | `#151722` | Emphasized pricing card |
| `floating` | `rgb(24 27 39 / 0.92)` | Floating chart tooltip |
| `border` | `rgb(255 255 255 / 0.09)` | Default quiet dividers and outlines |
| `text` | `#f4f6fc` | Primary text |
| `muted` | `#9fa4b3` | Secondary text, descriptions, chart labels |
| `fast` | `#3987e5` | Fast moving-average series |
| `slow` | `#c98500` | Slow moving-average series |
| `up` | `#26a69a` | Rising candles |
| `down` | `#ef5350` | Falling candles |

### Translucent accents

White is also used with opacity for glass, chart overlays, and fine detail:

| Treatment | Value / utility | Use |
| --- | --- | --- |
| Navigation glass | `bg-background/65` | Translucent sticky navigation |
| Glass button | `bg-white/7`, `border-white/20` | Secondary actions |
| Tooltip outline | `border-white/15` | Floating tooltip edge |
| Main panel outline | `border-white/12` | Backtest panel edge |
| Featured outline | `border-white/40` | Pricing emphasis |
| Chart position band | `fill-white/4` | Days spent in a position |
| Chart grid | `stroke-white/6` | Low-contrast horizontal guides |
| Position legend swatch | `bg-white/12` | Position-state indicator |
| Cursor guide | `stroke-white/35` | Active chart day |
| Area and point highlights | `0.18`, `fill-white/25` | Equity chart area and active point |

The page background layers a radial gradient
(`ellipse 70% 620px at 50% 0`) of `background-glow` over `background`.
Decorative white glows and hairlines are used sparingly around the backtest
panel and primary actions.

## Typography

- **Font stack:** `"Inter", system-ui, sans-serif`.
- **Rendering:** antialiased; body text uses the primary text color.
- **Hierarchy:** semibold headings with tight negative tracking; body copy and
  labels use muted color where they are secondary.
- **Data:** use tabular numerals for chart labels, table values, progress, and
  metrics so changing numbers remain aligned.
- **Responsive hero heading:** `clamp(2.4rem, 6.5vw, 4rem)`, line-height `1.04`,
  tracking `-0.045em`.
- **Section heading:** `clamp(2rem, 4.5vw, 2.75rem)`, tracking `-0.035em`.
- **Body copy:** approximately `1.05rem` with relaxed line-height; constrain
  prose to about `46ch` and use balanced wrapping for prominent copy.
- **Navigation and compact copy:** typically `0.8rem`–`0.9rem`.

## Shape, borders, and radius

There are no custom radius tokens; the landing uses Tailwind's standard radius
utilities.

| Shape | Utility | Approx. radius | Use |
| --- | --- | --- | --- |
| Pill | `rounded-full` | Fully rounded | Navigation, buttons, status badge |
| Large card | `rounded-3xl` | `24px` | Backtest panel and pricing group/cards |
| Tooltip | `rounded-xl` | `12px` | Chart tooltip |
| Tiny chart swatch | `rounded-[3px]` | `3px` | “In position” legend marker |

- Standard borders are `1px` and use `border-border` unless a component calls
  for a stronger translucent white edge.
- Internal panel separators use `border-b` / `border-t` in the same subtle
  border color.
- The metrics grid uses a `1px`-equivalent `gap-px` over the border color to
  create dividers between cells.
- The highlighted pricing card uses a brighter white border to distinguish it
  from the surrounding plans.

## Elevation, glow, and blur

Custom shadows are defined in `app/assets/css/main.css`:

| Token | Value | Role |
| --- | --- | --- |
| `shadow-glow` | `0 0 22px rgb(255 255 255 / 0.38), 0 0 70px rgb(255 255 255 / 0.2)` | Primary button halo |
| `shadow-glow-strong` | `0 0 30px rgb(255 255 255 / 0.55), 0 0 90px rgb(255 255 255 / 0.3)` | Primary button hover |
| `shadow-glow-short` | `0 0 18px rgb(255 255 255 / 0.3)` | Compact CTA halo |
| `shadow-glass` | `inset 0 0 18px rgb(255 255 255 / 0.08)` | Secondary glass button |
| `shadow-glass-strong` | `inset 0 0 22px rgb(255 255 255 / 0.16), 0 0 30px rgb(255 255 255 / 0.14)` | Secondary button hover |
| `shadow-window` | `0 40px 120px -40px rgb(0 0 0 / 0.9)` | Backtest panel and tooltip |
| `shadow-highlight` | `0 0 60px rgb(255 255 255 / 0.14), inset 0 0 40px rgb(255 255 255 / 0.05)` | Featured pricing card |

Glass elements use backdrop blur (`backdrop-blur-xl` on navigation,
`backdrop-blur-lg` on secondary buttons, and `backdrop-blur-md` on tooltips).
The chart panel has a soft ambient white glow and a thin top highlight.

## Components and visual behavior

### Buttons

- Base buttons are medium-weight, centered, pill-shaped, and use a `1px`
  border. Default padding is `px-7 py-3.5` with `0.95rem` type.
- Hover lifts the button by `2px` and transitions
  translate, shadow, and background over `200ms`.
- **Primary:** white background and border, dark `background` text, glow that
  intensifies on hover.
- **Glass / secondary:** translucent white surface, subtle white border,
  primary text, inset glass shadow, and backdrop blur.
- **Small:** `px-5`, `9px` vertical padding, `0.875rem` type.
- Respect reduced-motion preferences by disabling transitions and the hover
  lift.

### Navigation

The navigation is a sticky, pill-shaped glass bar near the top of a centered
content column. It uses a subtle border, `background/65`, strong backdrop blur,
and a white mark/wordmark. Links are muted by default and brighten on hover;
the compact sign-in action uses the primary button style.

### Panels and pricing

- Main content panels use the `surface` color, a large radius, a fine
  translucent border, and deep `shadow-window` elevation.
- The backtest panel is organized with understated horizontal separators and
  small, orderly metric cells.
- Pricing uses a shared `surface` container. The recommended plan is lifted
  on wider screens, has a brighter border, `featured-surface`, and
  `shadow-highlight`; its “Recommended” badge is a white pill with dark text.

### Tables and tooltips

- Tables are full-width, compact, whitespace-preserving, and tabular-numeric.
  Header and cell rows have subtle bottom rules; headers stay sticky over the
  `surface` background.
- Tooltips are compact floating surfaces with `floating` background, a subtle
  white border, `rounded-xl`, deep shadow, and backdrop blur. Labels are muted;
  values are right-aligned in primary text.

### Charts

- Keep chart chrome low contrast: muted, tabular axis labels and very subtle
  white grid lines.
- Use `fast` blue and `slow` amber for moving averages; use `up` teal and
  `down` red for candle direction.
- Buy/sell markers and the equity series are white. Position ranges use a
  faint white fill; cursor guides are brighter but still translucent.
- The equity area fades from white at `18%` opacity to transparent.

## Layout and accessibility cues

- Content is centered with a maximum width of `1080px` and `16px` side gutters:
  `w-[min(1080px,100%-32px)]`.
- Layouts expand at Tailwind's `sm` breakpoint; the pricing grid switches to
  three columns at `801px`.
- Keyboard focus is a clearly visible `2px` white outline with a `4px` offset.
- Interactive text links brighten from muted to primary text on hover.
- Preserve semantic/accessible labels, keyboard chart navigation, and reduced
  motion behavior when reusing the design.

## Source mapping

- Palette tokens: `app/assets/css/palette.css`
- Font, shadows, base rules, and reusable component styles:
  `app/assets/css/main.css`
- Brand mark, layout, component composition, and responsive utilities:
  `app/app.vue`
- SVG chart colors and translucent chart treatments:
  `app/assets/js/backtest.js`
