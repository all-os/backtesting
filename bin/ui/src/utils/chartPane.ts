/** "main" and "price" both refer to the primary OHLC chart. */
export function isMainChartPane(paneId: string | undefined): boolean {
  return paneId === undefined || /^(main|price)$/i.test(paneId);
}
