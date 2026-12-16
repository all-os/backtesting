import type {
  ChartEngine,
  MainPane,
  PriceTag,
  SeriesDefinition,
} from 'open-charts'
import type { OhlcvBar } from './types.js'

export interface OhlcParams {
  bullColor: string
  bearColor: string
}

export interface OhlcTooltipRow {
  label: string
  value: string
  color: string
}

export interface OhlcSeriesConfig {
  id: string
  label: string
  color: string
  layer: 'background' | 'foreground'
  priceTagColor: string
  params?: Partial<OhlcParams>
}

/**
 * Candlestick series for open-charts.
 * Renders OHLC only; the `volume` field is intentionally ignored.
 */
export function OhlcSeries(
  config: OhlcSeriesConfig,
): SeriesDefinition<OhlcvBar, OhlcvBar, OhlcParams, OhlcTooltipRow> {
  const params: OhlcParams = {
    bullColor: config.params?.bullColor ?? '#089981',
    bearColor: config.params?.bearColor ?? '#F23645',
  }

  return {
    id: config.id,
    label: config.label,
    color: config.color,
    layer: config.layer,
    priceTagColor: config.priceTagColor,
    params,

    compute(data: readonly OhlcvBar[]): OhlcvBar[] {
      return [...data]
    },

    updateIncremental(
      data: readonly OhlcvBar[],
      values: OhlcvBar[],
      isNewBar: boolean,
    ): void {
      const bar = data[data.length - 1]
      if (!bar) return

      if (isNewBar || values.length === 0) {
        values.push(bar)
      } else {
        values[values.length - 1] = bar
      }
    },

    render(
      ctx: CanvasRenderingContext2D,
      pane: MainPane,
      engine: ChartEngine,
      _data: readonly OhlcvBar[],
      values: readonly OhlcvBar[],
      renderParams: OhlcParams,
      priceMin: number,
      priceMax: number,
    ): void {
      const barWidth = Math.max(1, Math.round(engine.barWidth) - 1)
      const halfWidth = Math.max(1, Math.floor(barWidth / 2))

      const start = Math.max(0, engine.viewStart)
      const end = Math.min(engine.viewEnd, values.length)

      ctx.save()

      for (let i = start; i < end; i++) {
        const bar = values[i]
        if (!bar) continue

        const x = Math.round(engine.utils.xOf(i))
        const color = bar.close >= bar.open
          ? renderParams.bullColor
          : renderParams.bearColor

        const yHigh = Math.round(
          engine.utils.yOf(bar.high, pane, priceMin, priceMax),
        )
        const yLow = Math.round(
          engine.utils.yOf(bar.low, pane, priceMin, priceMax),
        )
        const yOpen = Math.round(
          engine.utils.yOf(bar.open, pane, priceMin, priceMax),
        )
        const yClose = Math.round(
          engine.utils.yOf(bar.close, pane, priceMin, priceMax),
        )

        ctx.strokeStyle = color
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(x + 0.5, yHigh)
        ctx.lineTo(x + 0.5, yLow)
        ctx.stroke()

        const top = Math.min(yOpen, yClose)
        const height = Math.max(1, Math.abs(yClose - yOpen))

        if (barWidth >= 2) {
          ctx.fillStyle = color
          ctx.fillRect(x - halfWidth + 1, top, barWidth - 1, height)
        } else {
          ctx.beginPath()
          ctx.moveTo(x + 0.5, top)
          ctx.lineTo(x + 0.5, top + height)
          ctx.stroke()
        }
      }

      ctx.restore()
    },

    tooltipRow(values: readonly OhlcvBar[], index: number): OhlcTooltipRow | null {
      const bar = values[index]
      if (!bar) return null

      return {
        label: 'OHLC',
        value: `O:${bar.open.toFixed(2)} H:${bar.high.toFixed(2)} L:${bar.low.toFixed(2)} C:${bar.close.toFixed(2)}`,
        color: bar.close >= bar.open ? params.bullColor : params.bearColor,
      }
    },

    priceTags(
      _data: readonly OhlcvBar[],
      values: readonly OhlcvBar[],
    ): readonly PriceTag[] {
      const last = values[values.length - 1]
      if (!last) return []

      return [
        {
          value: last.close,
          color: config.priceTagColor,
          label: '',
        },
      ]
    },

    valueRange(
      _data: readonly OhlcvBar[],
      values: readonly OhlcvBar[],
      start: number,
      end: number,
    ) {
      let lo = Infinity
      let hi = -Infinity

      const from = Math.max(0, start)
      const to = Math.min(end, values.length)

      for (let i = from; i < to; i++) {
        const bar = values[i]
        if (!bar) continue

        lo = Math.min(lo, bar.low)
        hi = Math.max(hi, bar.high)
      }

      if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
        return { lo: 0, hi: 1 }
      }

      return { lo, hi }
    },

    legend(
      _data: readonly OhlcvBar[],
      values: readonly OhlcvBar[],
      index: number,
      legendParams: OhlcParams,
    ) {
      const bar = values[index]
      if (!bar) return []

      const color = bar.close >= bar.open
        ? legendParams.bullColor
        : legendParams.bearColor
      const pct = ((bar.close - bar.open) / bar.open) * 100

      return [
        { label: 'O', value: bar.open.toFixed(2), color },
        { label: 'H', value: bar.high.toFixed(2), color },
        { label: 'L', value: bar.low.toFixed(2), color },
        { label: 'C', value: bar.close.toFixed(2), color },
        {
          label: '%',
          value: `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`,
          color,
        },
      ]
    },
  }
}
