export type StrategyData = {
  blockId: string
  eyebrow: string
  title: string
  subtitle: string
  icon: string
  tag: string
  value: string
  acceptsInput: boolean
  datasetId?: string
  code?: string
  indicators?: IndicatorEntry[]
  timeframes?: string[]
}

export type IndicatorEntry = {
  id: string
  indicatorId: string
  title: string
  subtitle: string
  tag: string
  timeframe: string
}

export const timeframeOptions = [
  '1m',
  '3m',
  '5m',
  '15m',
  '30m',
  '1h',
  '2h',
  '4h',
  '6h',
  '8h',
  '12h',
  '1d',
  '3d',
  '1w',
] as const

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
    blockId: 'timeframe',
    category: 'TIMEFRAMES',
    eyebrow: 'TIMEFRAMES',
    title: 'Timeframes',
    subtitle: 'Multi-timeframe',
    librarySubtitle: 'Strategy timeframes',
    icon: '◷',
    iconClass: 'data-icon',
    tag: 'TIMEFRAMES',
    acceptsInput: true,
    maxInstances: 1,
    description: 'Select and manage the candle intervals used by this strategy.',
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
    blockId: 'strategy',
    category: 'STRATEGY',
    eyebrow: 'STRATEGY',
    title: 'Strategy',
    subtitle: 'Custom strategy code',
    librarySubtitle: 'Write strategy code',
    icon: '</>',
    iconClass: 'logic-icon',
    tag: 'CODE',
    acceptsInput: true,
    maxInstances: 1,
    description: 'Write and manage the code for this strategy.',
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
