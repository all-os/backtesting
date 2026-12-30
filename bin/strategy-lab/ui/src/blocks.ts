export type StrategyData = {
  blockId: string
  eyebrow: string
  title: string
  subtitle: string
  icon: string
  tag: string
  value: string
  acceptsInput: boolean
}

export type BlockDefinition = Omit<StrategyData, 'value'> & {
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
    librarySubtitle: 'Market input',
    icon: 'database',
    iconClass: 'data-icon',
    tag: 'DATASET',
    acceptsInput: false,
    maxInstances: 1,
    description: 'Load candle data for a selected market and timeframe.',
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
