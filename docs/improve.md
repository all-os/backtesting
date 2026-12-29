# Diseño del motor de backtesting

## Alcance

`bin/engine` ejecuta backtests sobre el dataset
`bin/dataset/binance/futures/um/BTCUSDT/merged/BTCUSDT-1m.parquet`. La
granularidad de entrada es de un minuto (1m). El motor carga el dataset en
memoria con el paquete npm `hyparquet` y genera las velas de 30m y 1h mediante
resampleo determinista de las velas originales de 1m.

El motor calcula indicadores y decisiones de estrategia; este diseño no define
la ejecución ni el precio de llenado de órdenes. Si se agrega ejecución, una
orden no puede llenarse con un precio que ya se conocía antes de que se tomara
la decisión.

## Flujo del backtest

```text
┌──────────────────────────────────────────┐
│ Dataset Parquet: velas OHLCV de 1 minuto │
└─────────────────────┬────────────────────┘
                      ▼
┌──────────────────────────────────────────┐
│ bin/engine                               │
│ Carga y valida las velas con hyparquet   │
└─────────────────────┬────────────────────┘
                      ▼
┌──────────────────────────────────────────┐
│ Resampleo                                │
│ Conserva la serie original de 1m         │
│ Deriva series completas de 30m y 1h      │
└─────────────────────┬────────────────────┘
                      ▼
┌──────────────────────────────────────────┐
│ Indicadores por timeframe                │
│ Reciben sus velas y producen outputs     │
│ causales, alineados, y visual JSON       │
└─────────────────────┬────────────────────┘
                      ▼
┌──────────────────────────────────────────┐
│ bin/engine/Strategy                      │
│ Evalúa al cierre de cada vela de 1m      │
│ Emite decisiones por índice de vela     │
└─────────────────────┬────────────────────┘
                       ▼
┌──────────────────────────────────────────┐
│ Backtest completo en memoria             │
│ Aún no escribe resultados en SQLite      │
└─────────────────────┬────────────────────┘
                       ▼
┌──────────────────────────────────────────┐
│ SQLite                                   │
│ Al finalizar, persiste atómicamente      │
│ identidad, velas, outputs, visuales y    │
│ decisiones                              │
└─────────────────────┬────────────────────┘
                       ▼
┌──────────────────────────────────────────┐
│ Servicio de replay (separado del engine)│
│ Lee el backtest y recorre las velas 1m  │
│ con next()/prev()                        │
└──────────────────────────────────────────┘
```

## Convenciones temporales y validación de entrada

- Todos los timestamps son UTC. El timestamp de una vela indica el inicio de
  su intervalo: una vela 1m con timestamp `t` representa `[t, t + 1m)`.
- La entrada debe estar en orden cronológico estricto, con timestamps únicos y
  alineados al minuto. No se reordenan ni se deduplican filas silenciosamente.
- `open`, `high`, `low`, `close` y `volume` deben ser números finitos;
  `volume` debe ser no negativo y los valores OHLC deben cumplir
  `high >= max(open, close, low)` y `low <= min(open, close, high)`.
  Una fila inválida o un dataset vacío hace fallar el backtest con un error
  explícito. No se fabrican velas para cubrir huecos de la serie.
- La serie 1m válida se conserva sin alterar sus velas. Los índices son
  consecutivos, empiezan en cero y se asignan por orden cronológico dentro de
  cada timeframe; un hueco temporal no crea un índice ni una vela sintética.

## Resampleo de velas

Las series de 30m y 1h se derivan de la serie original de 1m usando intervalos
fijos alineados a UTC: `[00:00, 00:30)`, `[00:30, 01:00)` para 30m, y bloques
de una hora para 1h. El timestamp de cada vela resampleada es el inicio del
intervalo.

Un intervalo se emite únicamente si contiene exactamente una vela para cada
timestamp 1m esperado, sin duplicados ni huecos (30 velas para 30m, 60 para
1h). Si falta cualquier vela, se descarta el intervalo completo, incluidos
los intervalos parciales al inicio o al final del dataset. Un hueco no invalida
otros intervalos completos.

La vela OHLCV resultante usa la apertura de la primera vela 1m, el máximo de
los máximos, el mínimo de los mínimos, el cierre de la última vela 1m y la suma
de los volúmenes.

## Indicadores y decisiones de estrategia

`Timeframes/<timeframe>/Indicators` organiza los indicadores por temporalidad.
Cada indicador recibe en `ohlcvData` la serie correspondiente a su timeframe.
Sus outputs se alinean con los índices de esa serie, no necesariamente con los
índices de 1m.

Un output asociado a la vela de índice `i` solo puede depender de esa vela y de
velas anteriores del mismo timeframe. Está prohibido usar datos de velas
posteriores, incluso si el indicador se ejecuta sobre la serie completa. Los
outputs son los únicos datos de indicadores que puede consumir la estrategia;
`visual` es un artefacto de presentación y nunca participa en el cálculo de
decisiones.

La estrategia evalúa una decisión después del cierre de cada vela 1m. El
instante de decisión es el timestamp de cierre de esa vela (`t + 1m`). Puede
usar un output de cualquier timeframe únicamente si la vela que lo origina ya
cerró en ese instante; el cierre es inclusivo. Por ejemplo, a las 10:00 puede
usar el output de la vela 30m `[09:30, 10:00)`, pero no uno de `[10:00, 10:30)`.
Esta regla también aplica a los outputs de 1m.

El orden de ejecución es estable: timeframes en el orden `1m`, `30m`, `1h`;
indicadores en orden ascendente por identificador estable dentro de cada
timeframe; y reglas de estrategia en el orden declarado en la configuración.
Los empates o identificadores duplicados se rechazan, no se resuelven según el
orden accidental del sistema de archivos.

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
cronológico. Cada output debe estar alineado con esas velas y cumplir el
requisito de causalidad anterior. `visual` es JSON serializable producido por
`ChartGenerator` de `open-charts`, listo para guardar. Los visuales pueden
representar la serie completa, pero no son una vista temporal del replay; un
cliente que muestre el replay debe ocultar la parte futura.

Los outputs y visuales deben ajustarse a su esquema y contener únicamente
valores JSON válidos. `NaN`, infinito y `-infinito` hacen fallar el backtest;
`null` solo se permite cuando el esquema del indicador define explícitamente
su significado. No se convierten silenciosamente números inválidos a `null`.

## Determinismo

El motor debe producir el mismo resultado ante el mismo contenido de dataset,
configuración y versiones de contratos. Los límites de intervalos, la
validación de entrada, el tratamiento de velas incompletas y el orden de
ejecución deben ser estables. El cálculo no debe depender de valores
aleatorios, la hora de ejecución, el orden del sistema de archivos ni otros
valores externos no incluidos en la configuración.

La identidad del backtest se deriva de una serialización canónica de:

- hash del contenido del dataset de entrada;
- configuración y parámetros del backtest;
- versión del motor y de los esquemas persistidos;
- identificadores, versiones y parámetros de indicadores y estrategia;
- timeframes y reglas de resampleo.

La fecha de ejecución puede persistirse como metadato, pero no forma parte de
la identidad ni afecta los cálculos.

## Persistencia

Los resultados se guardan en SQLite e incluyen, como mínimo:

- identidad del backtest, metadatos y configuración/versiones necesarias para
  identificar exactamente la ejecución;
- velas OHLCV originales de 1m y resampleadas, con timeframe, índice y
  timestamp;
- outputs de indicadores asociados a su identificador, timeframe e índice de
  vela;
- el visual JSON de cada indicador;
- decisiones de estrategia asociadas al índice de vela de 1m.

La escritura en SQLite comienza únicamente cuando el backtest ha terminado de
calcularse. El motor conserva en memoria los resultados durante el cálculo y,
al finalizar, los persiste atómicamente. El replay solo puede leer ejecuciones
completas, nunca resultados parciales. Persistir las velas, los outputs y las
decisiones permite reproducir el resultado sin volver a cargar el Parquet ni
recalcular los indicadores.

## Servicio de replay

El replay es responsabilidad de un servicio separado de `bin/engine`. Lee un
backtest completo de SQLite y expone un cursor sobre las velas originales de
1m, en orden cronológico. No sintetiza velas para cubrir huecos temporales.

El cursor empieza antes de la primera vela. `next()` avanza una vela almacenada
y devuelve esa vela con los últimos outputs disponibles de cada timeframe y
la decisión asociada a su índice 1m, si existe. La disponibilidad se calcula
al cierre de la vela 1m devuelta, usando la misma regla temporal que la
estrategia. Si aún no hay output cerrado para un timeframe, su valor es
`null` en la respuesta.

`prev()` retrocede una vela almacenada. Si `next()` se llama después de la
última vela, o `prev()` antes de la primera, devuelve `null` y el cursor no se
mueve. Desde el estado inicial, `prev()` también devuelve `null`. El replay no
recalcula indicadores ni decisiones.
