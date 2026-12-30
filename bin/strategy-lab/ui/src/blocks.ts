export type StrategyData = {
  blockId: string
  eyebrow: string
  title: string
  subtitle: string
  icon: string
  tag: string
  value: string
  acceptsInput: boolean
  indicators?: IndicatorEntry[]
}

export type IndicatorEntry = {
  id: string
  blockId: string
  title: string
  subtitle: string
  tag: string
}

export type BlockDefinition = Omit<StrategyData, 'value' | 'indicators'> & {
  category: string
  librarySubtitle: string
  iconClass: string
  description: string
  maxInstances?: number
}

export const blockLibrary: BlockDefinition[] = [
  {
    blockId: 'dataset',
    category: 'DATA',
    eyebrow: 'DATA',
    title: 'Dataset',
    subtitle: 'OHLCV market data',
    librarySubtitle: 'Bars input',
    icon: 'database',
    iconClass: 'data-icon',
    tag: 'DATASET',
    acceptsInput: false,
    maxInstances: 1,
    description: 'Load candle data for a selected market and timeframe.',
  },
  {
    blockId: 'indicators',
    category: 'CONTAINERS',
    eyebrow: 'CONTAINER',
    title: 'Indicators',
    subtitle: 'Indicator container',
    librarySubtitle: 'Indicator container',
    icon: '∿',
    iconClass: 'indicator-icon',
    tag: 'INDICATORS',
    acceptsInput: true,
    maxInstances: 1,
    description: 'Collect and manage the indicators used by this strategy.',
  },
  {
    blockId: 'moving-average',
    category: 'INDICATORS',
    eyebrow: 'INDICATOR',
    title: 'Moving average',
    subtitle: 'Trend calculation',
    librarySubtitle: 'Trend & momentum',
    icon: '∿',
    iconClass: 'indicator-icon',
    tag: 'SMA · 20',
    acceptsInput: true,
    description: 'Calculate a moving average from the incoming price series.',
  },
  {
    blockId: 'price-crossover',
    category: 'LOGIC',
    eyebrow: 'LOGIC',
    title: 'Price crossover',
    subtitle: 'Compare two series',
    librarySubtitle: 'Conditions & signals',
    icon: '⇄',
    iconClass: 'logic-icon',
    tag: 'CONDITION',
    acceptsInput: true,
    description: 'Create a signal when the fast and slow series cross.',
  },
  {
    blockId: 'place-order',
    category: 'EXECUTION',
    eyebrow: 'EXECUTION',
    title: 'Place order',
    subtitle: 'Manage position',
    librarySubtitle: 'Orders & risk',
    icon: '⌁',
    iconClass: 'execution-icon',
    tag: 'ACTION',
    acceptsInput: true,
    description: 'Define how the strategy enters or exits a position.',
  },
]
