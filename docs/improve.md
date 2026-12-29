# Diseño del motor de backtesting

## Alcance

`bin/engine` ejecuta backtests sobre el dataset
`bin/dataset/binance/futures/um/BTCUSDT/merged/BTCUSDT-1m.parquet`. La
granularidad de entrada es de un minuto (1m). El motor carga el dataset en
memoria con el paquete npm `hyparquet` y no agrega velas a otras granularidades.

## Contrato de indicadores

Todos los indicadores usan el mismo contrato:

```ts
export function run({ ChartGenerator, ohlcvData }) {
  // ...
  return {
    schemaVersion: 1,
    outputs: {},
    visual: generator.build(),
  };
}
```

`ohlcvData` contiene las velas OHLCV en el orden del dataset. Cada output debe
estar alineado con esas velas. `visual` es el JSON serializable producido por
`ChartGenerator` de `open-charts`, listo para guardar.

## Determinismo

El motor debe producir el mismo resultado ante el mismo dataset, contratos y
configuración. El orden de las velas y de ejecución de los indicadores debe ser
estable; no se debe depender de valores aleatorios ni de la hora de ejecución
para calcular el resultado.

## Persistencia

Los resultados se guardan en SQLite e incluyen, como mínimo:

- metadatos e identidad del backtest;
- las velas OHLCV originales, con su índice y timestamp;
- outputs de indicadores asociados a cada índice de vela;
- el visual JSON de cada indicador.

Persistir las velas y los outputs permite reproducir el resultado sin volver a
cargar el Parquet ni recalcular los indicadores.

## Servicio de replay

El replay es responsabilidad de un servicio separado de `bin/engine`. Este
servicio lee un backtest persistido en SQLite y expone un cursor con `next()` y
`prev()`. Cada llamada avanza o retrocede exactamente una vela de 1m y devuelve
la vela junto con sus outputs. El cursor comienza antes de la primera vela;
los límites del resultado impiden avanzar más allá del final o retroceder antes
del inicio.
