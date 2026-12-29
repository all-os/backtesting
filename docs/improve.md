# Diseño: motor básico de backtesting multiframe

## Objetivo

Construir en `bin/engine` un motor de backtesting determinista que cargue en
memoria el dataset:

```text
bin/dataset/binance/futures/um/BTCUSDT/merged/BTCUSDT-1m.parquet
```

La granularidad base y de ejecución es 1m. Los timeframes superiores se generan
a partir de esa serie. El timeframe principal de la estrategia es **30m**; 1h
queda disponible como timeframe secundario/de contexto. El usuario configura
indicadores por timeframe y una estrategia que consume sus outputs.

El archivo `bin/engine/contract.ts` es el contrato de indicador de referencia
y **no debe modificarse**.

## Estado actual observado

- `bin/engine/index.ts` todavía es el scaffold de Bun.
- `bin/engine/strategy.ts` está vacío.
- `bin/engine/contract.ts` contiene un indicador RSI de ejemplo y retorna
  `{ schemaVersion: 1, outputs, visual }`.
- El generador del dataset produce una columna `timestamp` UTC en
  milisegundos, además de `open`, `high`, `low`, `close` y `volume`.
- El código de indicadores recibe `ohlcvData` con `time` en segundos.
- `bin/engine` aún no declara un lector Parquet.

## Modelo de configuración

La configuración debe describir los indicadores de cada timeframe y la
estrategia que se ejecutará después:

```ts
{
  baseTimeframe: "1m",
  primaryTimeframe: "30m",
  timeframes: [
    { timeframe: "30m", indicators: [rsi] },
    { timeframe: "1h", indicators: [rsi] },
  ],
  strategy: strategyContract,
}
```

Las series `30m` y `1h` se resamplean desde la serie base `1m`; cada una tiene
su propio RSI y sus outputs quedan identificados por timeframe. El RSI de 30m
gobierna por defecto las señales de la estrategia; el RSI de 1h queda disponible
como contexto y solo afecta decisiones si se define una regla explícita.

Los identificadores, fuentes/configuración de indicadores y el formato exacto
del contrato de estrategia se concretarán al implementar. Cada indicador se
ejecutará con el contrato existente:

```ts
run({ ChartGenerator, ohlcvData })
```

La estrategia recibirá señales/valores de `outputs`; `visual` sirve para
visualización y no interviene en las decisiones ni en la ejecución de órdenes.

## Flujo del motor

1. Resolver la ruta del parquet desde la raíz del repositorio, sin depender del
   directorio desde el que se invoque el proceso.
2. Leer el dataset completo a memoria con un lector compatible con Bun.
3. Normalizar timestamps a segundos y validar esquema, orden cronológico,
   duplicados y valores numéricos OHLCV.
4. Mantener la serie 1m como timeline principal y agregar cada timeframe
   configurado.
5. Ejecutar los indicadores asociados a cada serie y validar sus resultados.
6. Recorrer las velas 1m cronológicamente para simular fills y stop-loss.
   Evaluar señales de estrategia al cierre de cada vela 30m completada,
   entregándole solo valores multiframe disponibles en ese instante.
7. Ejecutar órdenes, actualizar portfolio/equity y devolver trades, métricas y
   datos necesarios para inspeccionar el backtest.

## Resampleo y prevención de lookahead

Los intervalos se alinean a límites UTC basados en Unix epoch. La agregación
OHLCV es:

- `open`: apertura de la primera vela 1m del intervalo.
- `high`: máximo de las velas 1m incluidas.
- `low`: mínimo de las velas 1m incluidas.
- `close`: cierre de la última vela 1m incluida.
- `volume`: suma del volumen de las velas 1m incluidas.

Una vela de timeframe superior solo se considera disponible después de cerrar
el intervalo. El motor debe asociar cada vela agregada con el índice 1m en que
se completó (`completedAtIndex`). La estrategia no podrá leer una vela ni un
output de timeframe superior antes de ese índice.

No se deben fabricar velas 1m para cubrir huecos. La política para intervalos
superiores incompletos (por huecos o por el final del dataset) debe ser
explícita y testeada; la opción conservadora inicial es no publicar intervalos
incompletos.

## Outputs de indicadores

El motor debe conservar el formato del contrato y validar:

- `schemaVersion === 1`.
- `outputs` como mapa de outputs.
- Para esta primera versión, cada output consumible es `kind: "series"`.
- `values` tiene la misma longitud que la serie OHLCV recibida por ese
  indicador.
- Cada valor es finito o `null`; no se aceptan `NaN` ni infinitos.

Los outputs se identifican por timeframe, indicador y nombre de serie para
evitar colisiones. Los valores `null` se mantienen y se entregan a la
estrategia como valores no disponibles.

## Determinismo y paralelismo

Los cálculos de indicadores y/o resampleos independientes pueden ejecutarse en
un pool acotado de workers. No se debe depender del orden de finalización:
cada tarea lleva un identificador estable y los resultados se ensamblan en el
orden definido por la configuración.

El recorrido de estrategia y la aplicación de fills se mantienen secuenciales
y cronológicos, sin estado compartido concurrentemente. Con la misma entrada,
configuración y parámetros, el motor debe producir los mismos outputs,
decisiones, operaciones y métricas. No se utilizarán aleatoriedad ni reloj de
pared para determinar resultados.

Los workers aportan paralelismo de cálculo; no deben considerarse un sandbox
para ejecutar código de indicadores o estrategias no confiable.

## Ejecución de operaciones

Convención inicial propuesta para evitar lookahead:

- La estrategia evalúa señales al cierre de cada vela 30m completada.
- Una orden de mercado resultante se llena en la apertura de la siguiente vela
  1m, que es la granularidad de ejecución.
- No se llena una orden que no tenga una vela posterior disponible.
- Comisión y slippage son parámetros explícitos; el valor inicial puede ser
  cero para que el comportamiento sea sencillo de verificar.
- Se mantiene el estado del portfolio y un ledger ordenado de órdenes/fills,
  operaciones y equity.

### Reglas de la estrategia RSI inicial

- **BUY:** cuando el RSI de 30m sea `<= 30` y no haya una posición abierta. La
  compra se llena en la apertura de la siguiente vela 1m.
- **SELL:** cuando el RSI de 30m sea `>= 70` y haya una posición long abierta.
  La venta cierra esa posición y se llena en la apertura de la siguiente vela
  1m.
- **Stop-loss:** colocar el nivel en un `-1%` respecto al precio de entrada
  efectivo (`entryPrice * 0.99`). Si el mínimo de una vela posterior alcanza o
  cruza ese nivel, cerrar la posición al precio del stop; si la vela abre por
  debajo del stop, usar el precio de apertura para reflejar el gap.
- RSI se calcula en `30m` y `1h`. El de `30m` gobierna BUY/SELL; el de `1h` es
  contexto y solo debe influir si se añade una regla de filtro explícita.
- La estrategia inicial es **long-only**: no abre posiciones short ni emite
  compras adicionales mientras ya haya una posición abierta.
- El stop-loss tiene prioridad como cierre protector; una posición cerrada por
  stop no debe generar un segundo SELL por la misma vela.

El sizing, las comisiones y el slippage se configuran explícitamente en el
backtest. Posiciones short, apalancamiento y reglas de liquidación quedan fuera
de esta estrategia inicial.

## Organización sugerida

Mantener los cambios dentro de `bin/engine`, además de este documento:

- `index.ts`: CLI/orquestación del backtest.
- `data.ts`: carga Parquet, normalización y validación OHLCV.
- `timeframes.ts`: resampleo y alineación con el índice 1m.
- `indicators.ts`: ejecución y validación de contratos de indicadores.
- `strategy.ts`: tipos/ejecución del contrato de estrategia.
- `backtest.ts`: ciclo cronológico, órdenes, portfolio y resultados.
- `worker.ts` (o equivalente): tareas paralelas acotadas y resultados ordenados.
- Tests con Bun: usar datos sintéticos, sin requerir el dataset completo.

La dependencia Parquet propuesta es `hyparquet`, instalada desde `bin/engine`
con:

```bash
npm install hyparquet
```

Durante la implementación se debe verificar su compatibilidad con Bun y cómo
proporcionar `ChartGenerator` al contrato dentro de `bin/engine`, sin alterar
`contract.ts`.

## Pruebas de aceptación

1. Carga del parquet: columnas, tipos, unidades de tiempo, orden y duplicados.
2. Resampleo: OHLCV correcto, límites UTC, intervalos incompletos y huecos.
3. Contratos: esquema inválido, longitud desalineada, `null`, `NaN` e infinitos.
4. Multiframe: un valor superior no se observa antes del cierre de su vela.
5. Ejecución: señal RSI evaluada al cierre de 30m y fill en la siguiente
   apertura 1m; stop-loss y gap; sin fill en la última vela.
6. Determinismo: resultados idénticos entre ejecuciones y con distinto orden
   de finalización de workers.
7. Paralelismo: límite de concurrencia respetado y errores de tareas propagados
   con contexto identificable.
