# Diseño del motor de backtesting

## Alcance

`bin/engine` ejecuta backtests sobre el dataset
`bin/dataset/binance/futures/um/BTCUSDT/merged/BTCUSDT-1m.parquet`. La
granularidad de entrada es de un minuto (1m). El motor carga el dataset en
memoria con el paquete npm `hyparquet` y genera las velas de 30m y 1h mediante
resampleo determinista de las velas originales de 1m.

## Flujo del backtest

```text
┌──────────────────────────────────────────┐
│ Dataset Parquet: velas OHLCV de 1 minuto │
└─────────────────────┬────────────────────┘
                      ▼
┌──────────────────────────────────────────┐
│ bin/engine                               │
│ Carga las velas en memoria con hyparquet │
└─────────────────────┬────────────────────┘
                      ▼
┌──────────────────────────────────────────┐
│ Resampleo                                │
│ Conserva la serie original de 1m         │
│ Deriva series de 30m y 1h                │
└─────────────────────┬────────────────────┘
                      ▼
┌──────────────────────────────────────────┐
│ bin/engine/Timeframes/<timeframe>/       │
│   Indicators/                            │
│ Ejecuta cada indicador con las velas de  │
│ su timeframe (1m, 30m o 1h)              │
│ Devuelve outputs alineados y visual JSON │
└─────────────────────┬────────────────────┘
                      ▼
┌──────────────────────────────────────────┐
│ bin/engine/Strategy                      │
│ Evalúa las reglas sobre la serie de 1m  │
│ y los outputs de indicadores disponibles│
│ Produce decisiones por índice de vela   │
└─────────────────────┬────────────────────┘
                      ▼
┌──────────────────────────────────────────┐
│ SQLite                                   │
│ Persiste la identidad del backtest, las │
│ velas originales y resampleadas, outputs│
│ y visuales, decisiones de estrategia    │
└─────────────────────┬────────────────────┘
                      ▼
┌──────────────────────────────────────────┐
│ Servicio de replay (separado del engine)│
│ Lee el backtest persistido y expone     │
│ next()/prev() recorre las velas de 1m   │
└──────────────────────────────────────────┘
```

## Resampleo de velas

Las series de 30m y 1h se derivan de la serie original de 1m usando intervalos
fijos alineados a UTC: `[00:00, 00:30)`, `[00:30, 01:00)` para 30m, y bloques
de una hora para 1h. El timestamp de cada vela resampleada es el inicio del
intervalo. La vela OHLCV resultante usa la apertura de la primera vela 1m, el
máximo de los máximos, el mínimo de los mínimos, el cierre de la última vela 1m
y la suma de los volúmenes.

Solo se emiten intervalos completos que contienen todas sus velas 1m esperadas
y consecutivas (30 para 30m, 60 para 1h). Se descartan intervalos incompletos,
incluidos los del inicio o final del dataset. La serie de 1m se conserva sin
transformaciones.

`Timeframes/<timeframe>/Indicators` organiza los indicadores por temporalidad.
Cada indicador recibe en `ohlcvData` la serie correspondiente a su timeframe.
Sus outputs se alinean con los índices de esa serie, no necesariamente con los
índices de 1m. Al evaluar una decisión de estrategia solo se pueden usar outputs
de velas de timeframe ya cerradas en el timestamp de decisión; así se evita
usar información futura (lookahead).

`Strategy` consume las velas y los outputs alineados de los indicadores para
evaluar las reglas del backtest. Tanto el orden de ejecución de indicadores como
el de evaluación de la estrategia debe ser estable para mantener el
determinismo.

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

`ohlcvData` contiene las velas OHLCV de la temporalidad del indicador, en orden
cronológico. Cada output debe estar alineado con esas velas. `visual` es el JSON
serializable producido por `ChartGenerator` de `open-charts`, listo para guardar.

## Determinismo

El motor debe producir el mismo resultado ante el mismo dataset, contratos y
configuración. Los límites de los intervalos, el tratamiento de velas
incompletas y el orden de ejecución de indicadores y estrategia deben ser
estables; no se debe depender de valores aleatorios ni de la hora de ejecución.

## Persistencia

Los resultados se guardan en SQLite e incluyen, como mínimo:

- metadatos e identidad del backtest;
- las velas OHLCV originales de 1m y las resampleadas, con timeframe, índice y
  timestamp;
- outputs de indicadores asociados al timeframe y al índice de vela;
- el visual JSON de cada indicador;
- decisiones de estrategia asociadas a cada índice de vela.

Persistir las velas, los outputs y las decisiones permite reproducir el
resultado sin volver a cargar el Parquet ni recalcular los indicadores.

## Servicio de replay

El replay es responsabilidad de un servicio separado de `bin/engine`. Este
servicio lee un backtest persistido en SQLite y expone un cursor con `next()` y
`prev()`. Cada llamada avanza o retrocede exactamente una vela de 1m y devuelve
la vela junto con los últimos outputs disponibles de cada timeframe y la
decisión de estrategia asociada, si existe. Un output de 30m o 1h solo está
disponible después del cierre de su vela resampleada. El cursor comienza antes
de la primera vela;
los límites del resultado impiden avanzar más allá del final o retroceder antes
del inicio.
