# Theme

## Color palette

The palette is defined in `app/assets/css/palette.css` as Tailwind theme colors.

| Token | Value | Usage |
| --- | --- | --- |
| `background` | `#07080e` | Main page background |
| `background-glow` | `rgb(70 90 145 / 0.15)` | Subtle glow at the top of the page |
| `surface` | `#0e101a` | Cards and chart surfaces |
| `featured-surface` | `#151722` | Highlighted pricing plan |
| `floating` | `rgb(24 27 39 / 0.92)` | Chart tooltip background |
| `border` | `rgb(255 255 255 / 0.09)` | Subtle borders |
| `text` | `#f4f6fc` | Primary text |
| `muted` | `#9fa4b3` | Secondary text and chart labels |
| `fast` | `#3987e5` | Fast moving-average line |
| `slow` | `#c98500` | Slow moving-average line |
| `up` | `#26a69a` | Rising candles |
| `down` | `#ef5350` | Falling candles |

Use the tokens as Tailwind color utilities, for example `bg-background`,
`text-muted`, and `stroke-fast`.
