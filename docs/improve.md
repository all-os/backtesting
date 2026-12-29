# Diseño final: motor básico de backtesting multiframe

## Objetivo y límites

Construir en `bin/engine` un motor de backtesting determinista que cargue el
conjunto de datos completo a memoria, calcule el backtest y persista el
resultado. La granularidad base y de ejecución es 1m; los timeframes superiores
se generan a partir de esa serie. El timeframe principal de la estrategia es
**30m** y `1h` queda disponible como contexto.

Dataset inicial:

```text
bin/dataset/binance/futures/um/BTCUSDT/merged/BTCUSDT-1m.parquet
```

El archivo `bin/engine/contract.ts` es el contrato de indicador de referencia y
**no debe modificarse**.

El replay y la visualización bar a bar pertenecen a otro servicio. El engine no
implementa cursor, `prev`/`next`, endpoints de replay, checkpoints de navegación
ni UI: produce y persiste el resultado del backtest y termina.

## Estado actual observado

- `bin/engine/index.ts` todavía es el scaffold de Bun.
- `bin/engine/strategy.ts` está vacío.
- `bin/engine/contract.ts` contiene un indicador RSI de ejemplo y retorna
  `{ schemaVersion: 1, outputs, visual }`.
- El dataset contiene `timestamp` UTC en milisegundos, además de `open`, `high`,
  `low`, `close` y `volume`.
- Los indicadores reciben `ohlcvData` con `time` en segundos.
- `bin/engine` aún no declara un lector Parquet ni una capa de persistencia.

## Configuración

La configuración describe el timeframe base, los timeframes e indicadores, la
estrategia y el límite de concurrencia:

```ts
{
  baseTimeframe: "1m",
  primaryTimeframe: "30m",
  timeframes: [
    { timeframe: "30m", indicators: [rsi] },
    { timeframe: "1h", indicators: [rsi] },
  ],
  strategy: strategyContract,
  execution: { maxWorkers: 2 },
}
```

`maxWorkers` es un límite superior, no una obligación de ocupar todos los
workers. El número efectivo queda limitado por las tareas independientes, los
recursos disponibles y el límite configurado. El valor predeterminado será
conservador. Los identificadores y las fuentes/configuraciones concretas de los
indicadores se fijarán al implementar.

Las series `30m` y `1h` se resamplean desde 1m y ejecutan sus propios
indicadores. Los outputs se identifican por timeframe e indicador. El RSI de
30m gobierna por defecto las señales; el de 1h queda disponible como contexto y
solo influye si una regla explícita lo solicita.

Cada indicador se ejecuta con el contrato existente:

```ts
run({ ChartGenerator, ohlcvData })
```

La estrategia recibe los outputs y el estado de posición necesario para decidir.
`visual` es un dato de presentación: no interviene en las decisiones ni en la
ejecución de órdenes.

## Flujo del motor

1. Resolver el parquet desde una ruta estable del repositorio, sin depender del
   directorio desde el que se invoque el proceso.
2. Leer el dataset completo a memoria con un lector compatible con Bun.
3. Normalizar timestamps a segundos y validar esquema, orden cronológico,
   duplicados y valores numéricos OHLCV.
4. Mantener 1m como timeline de ejecución y agregar los timeframes configurados.
5. Ejecutar los indicadores independientes en un pool acotado de workers y
   validar sus resultados. Ensamblarlos en el orden de configuración.
6. Esperar todos los outputs requeridos y recorrer las velas 1m
   secuencialmente. Evaluar la estrategia al cierre de cada vela 30m completa,
   exponiéndole solo datos multiframe disponibles en ese instante.
7. Aplicar órdenes, fills y stops; actualizar portfolio, ledger y equity.
8. Crear y persistir un `BacktestResult` versionado. No iniciar ni controlar el
   replay desde el engine.

## Memoria y representación de datos

El engine mantiene el dataset completo en memoria durante el cálculo; no
implementa lectura streaming por chunks. Para limitar copias, la representación
interna puede ser columnar (por ejemplo, buffers numéricos tipados). Se adapta a
`ohlcvData` en el límite del contrato del indicador. Los datos enviados a
workers deben respetar el límite de memoria y no deben transferir buffers que el
proceso principal aún necesite.

El paralelismo se aplica después de preparar las series de timeframe. La
simulación del portfolio permanece secuencial. No se crean snapshots completos
del portfolio por vela salvo que formen parte explícita del resultado requerido.

## Resampleo y prevención de lookahead

Los intervalos se alinean a límites UTC basados en Unix epoch. La agregación
OHLCV es:

- `open`: apertura de la primera vela 1m del intervalo.
- `high`: máximo de las velas 1m incluidas.
- `low`: mínimo de las velas 1m incluidas.
- `close`: cierre de la última vela 1m incluida.
- `volume`: suma del volumen de las velas 1m incluidas.

Una vela superior solo está disponible después del cierre de su intervalo. Cada
vela agregada incluye `completedAtIndex`, el índice 1m en que quedó completa.
La estrategia no puede leer esa vela ni sus outputs antes de ese índice.

No se fabrican velas 1m para cubrir huecos. La política conservadora inicial es
no publicar intervalos superiores incompletos: se descartan si faltan velas 1m
esperadas o si el dataset termina antes del cierre del intervalo. Esta regla se
prueba explícitamente.

## Contrato y outputs de indicadores

El engine valida cada resultado del contrato:

- `schemaVersion === 1`.
- `outputs` es un mapa de outputs.
- En esta versión, cada output consumible tiene `kind: "series"`.
- `values` tiene la misma longitud que la serie OHLCV recibida.
- Cada valor es finito o `null`; no se aceptan `NaN` ni infinitos.

Los outputs se identifican por timeframe, indicador y nombre de serie para
evitar colisiones. Los `null` se conservan como valores no disponibles. `visual`
se conserva como información de presentación del contrato, si forma parte del
resultado persistido, y nunca se usa para decidir ni simular órdenes.

## Workers y determinismo

El pool de workers ejecuta tareas independientes de indicadores. Cada tarea
incluye un ID estable —timeframe e indicador— y sus entradas/configuración. El
límite de concurrencia se respeta incluso si hay más tareas configuradas.

- Los workers no comparten estado mutable del portfolio.
- La finalización puede ocurrir en cualquier orden; el proceso principal valida
  y ensambla resultados por el orden estable de configuración.
- Un fallo se propaga con el ID de la tarea, el timeframe y el indicador.
- El resultado debe ser idéntico con uno o varios workers y con distinto orden
  de finalización.
- Se usa la API de workers compatible con Bun, que se verificará al
  implementar. Se evitarán copias grandes innecesarias y se medirá el coste de
  transferencia de datos.
- Los workers aportan paralelismo de cálculo; **no** son un sandbox para código
  de indicadores o estrategias no confiable.

La estrategia, la aplicación de fills y el cálculo de estado del portfolio son
secuenciales y cronológicos. No se usa aleatoriedad ni reloj de pared para
determinar resultados.

## Estrategia RSI inicial y ejecución

La estrategia inicial es long-only:

- **BUY:** RSI de 30m `<= 30` y no hay posición abierta.
- **SELL:** RSI de 30m `>= 70` y hay una posición long abierta.
- RSI de 1h queda disponible como contexto; no filtra señales salvo que se
  configure una regla explícita.
- No se abren posiciones short ni compras adicionales mientras exista una
  posición abierta.

Convenciones de ejecución para evitar lookahead:

- La estrategia evalúa señales al cierre de cada vela 30m completada.
- La orden de mercado resultante se llena en la apertura de la siguiente vela
  1m disponible. No se llena una orden sin una vela posterior.
- Comisión, slippage y sizing son parámetros explícitos; no hay valores ocultos.
- El stop inicial es `entryPrice * 0.99` respecto al precio de entrada efectivo.
  En una vela posterior, si el mínimo alcanza el stop, el cierre usa el precio
  del stop; si la apertura está por debajo, usa la apertura para reflejar el
  gap.
- El stop tiene prioridad como cierre protector. Una posición cerrada por stop
  no genera un segundo SELL en la misma vela.
- El recorrido 1m actualiza portfolio y equity de forma cronológica.

Apalancamiento, liquidaciones y posiciones short quedan fuera de esta versión.

## Resultado y persistencia

El engine produce y persiste un resultado final, identificado por `runId` y
`schemaVersion`, que incluye como mínimo:

- versión del motor, configuración efectiva e identificación/huella del dataset
  y del rango temporal procesado;
- outputs de indicadores por timeframe, indicador y serie;
- ledger ordenado de decisiones, órdenes y fills;
- trades cerrados y métricas del backtest;
- serie de equity y datos calculados necesarios para inspeccionar el resultado;
- `visual` de los contratos, si el formato de resultado lo conserva.

El resultado incluye una referencia estable al dataset (ID/huella y rango). No
se duplica el parquet por defecto: el servicio consumidor resuelve la fuente de
mercado mediante esa referencia. Si no existe un almacén compartido e inmutable,
se deberá persistir también una copia de los datos de mercado usados para que la
referencia no quede rota.

La persistencia se implementa en SQLite y se encapsula detrás de una interfaz de
repositorio, separada del cálculo. En Bun se usa la API integrada `bun:sqlite`;
no se añade un servidor de base de datos ni una dependencia SQLite externa. La
ruta del archivo SQLite se configura mediante `BACKTEST_DB_PATH` y debe
resolver a un archivo persistente, no a una base de datos en memoria.

Cada `runId` se guarda como una fila completa en una tabla `backtest_runs`, con
`run_id` como clave primaria, `schema_version`, metadatos consultables del motor
y del dataset, y el `BacktestResult` versionado serializado en una columna
`result_json`. La carga debe reconstruir un resultado equivalente al calculado;
los metadatos y el JSON deben validarse para que no diverjan. El contrato lógico
del `BacktestResult` sigue versionado e independiente del esquema físico de
SQLite.

La escritura se realiza en una transacción: no se confirma la fila hasta que el
resultado completo se haya serializado y validado. Si ocurre un error, se hace
rollback; el servicio consumidor nunca debe ver una ejecución parcial. La
interfaz de repositorio ofrece al menos guardar y recuperar por `runId`.

El servicio de replay es propietario de la navegación, el cursor y la
visualización. El engine no crea checkpoints de navegación ni expone APIs de
replay.

## Organización sugerida

Mantener la implementación dentro de `bin/engine`, además de este documento:

- `index.ts`: CLI y orquestación.
- `data.ts`: carga Parquet, normalización y validación OHLCV.
- `timeframes.ts`: resampleo UTC y alineación con el índice 1m.
- `indicators.ts`: ejecución y validación de contratos.
- `strategy.ts`: contrato y evaluación de estrategia.
- `backtest.ts`: ciclo cronológico, órdenes, portfolio y resultado.
- `worker.ts`: worker que ejecuta una tarea de indicador.
- `worker-pool.ts` (o equivalente): límite de concurrencia, IDs estables,
  propagación de errores y ensamblado determinista.
- `persistence.ts`: contrato de repositorio e implementación SQLite con
  escritura atómica de resultados.
- Tests con Bun y datos sintéticos, sin requerir el dataset completo.

La dependencia propuesta para leer Parquet es `hyparquet`, instalada desde
`bin/engine` con:

```bash
npm install hyparquet
```

Durante la implementación se debe verificar su compatibilidad con Bun, la
compatibilidad del worker runtime y la resolución de dependencias locales.

`ChartGenerator` ya existe en `bin/open-charts` y se exporta por la API pública
`open-charts/generator`. El engine debe consumir ese paquete local (por ejemplo,
mediante `file:../open-charts`) e importar `ChartGenerator` desde
`open-charts/generator`; `ChartGenerator.build()` produce un `ChartDocument`
serializable. Se verificará la resolución del paquete con Bun. No se debe crear
un sustituto ni modificar `contract.ts`.

## Pruebas de aceptación

1. **Datos:** esquema, tipos, unidades de tiempo, orden, duplicados y valores
   OHLCV inválidos.
2. **Resampleo:** OHLCV correcto, alineación UTC, huecos e intervalos
   incompletos.
3. **Contratos:** versión/esquema inválido, longitud desalineada, `null`, `NaN`
   e infinitos.
4. **Multiframe:** ningún valor superior se observa antes de `completedAtIndex`.
5. **Ejecución:** señal al cierre 30m y fill en la siguiente apertura 1m;
   stop-loss, gap, prioridad del stop y ausencia de fill en la última vela.
6. **Workers:** límite de concurrencia, resultados idénticos entre ejecuciones
   seriales/paralelas y con distinto orden de finalización.
7. **Errores de workers:** fallo propagado con contexto identificable de tarea,
   timeframe e indicador.
8. **Determinismo:** mismos datos y configuración producen iguales decisiones,
   operaciones y métricas.
9. **Persistencia SQLite:** resultado versionado, lectura de vuelta equivalente
   al resultado calculado, recuperación por `runId` y ausencia de resultado
   parcial ante un fallo de escritura/transacción.
