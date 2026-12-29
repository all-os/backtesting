# Diseño propuesto: motor de backtesting

## Alcance de la primera versión

- Dataset de entrada: `bin/dataset/binance/futures/um/BTCUSDT/merged/BTCUSDT-1m.parquet`.
- Resolución mínima del dataset: **1 minuto**. No se admiten por ahora datasets subminuto; el soporte de 1 segundo, 1 nanosegundo u otras resoluciones queda para una fase futura.
- El timestamp de las velas 1m representa su apertura, normalizado a milisegundos UTC. La estrategia observa la vela solo después de su cierre.
- El replay tendrá un snapshot por cada vela del dataset: un paso de cursor equivale a una vela de 1m.
- Los indicadores pueden pertenecer a timeframes mayores, como los directorios existentes `Timeframes/30m` y `Timeframes/1h`. El motor obtiene esas velas agregando las velas de 1m y solo las expone a la estrategia una vez cerradas.
- El motor calcula y persiste el resultado. El cursor `prev()` / `next()` y la visualización del replay pertenecen a otro servicio.

## Estado actual del engine

`bin/engine/index.ts` es todavía el punto de entrada de ejemplo. El paquete no declara aún dependencias de ejecución. `Timeframes/30m/Indicators/rsi.ts` y `Timeframes/1h/Indicators/rsi.ts` usan el contrato de indicador esperado. `Strategy/index.ts` está vacío, por lo que habrá que definir e implementar el contrato de estrategia como parte del desarrollo.

## Componentes propuestos

1. **Ingesta Parquet**
   - Leer el Parquet con `hyperparquet`.
   - Verificar columnas, tipos, orden temporal, valores OHLCV y duplicados.
   - Confirmar que la granularidad observada corresponde a 1m; fallar con un error claro si el dataset no cumple el alcance actual.
   - En la v1, fallar ante minutos ausentes; no sintetizar ni rellenar velas silenciosamente. Una política distinta requerirá configuración explícita.
   - Calcular un SHA-256 del archivo y registrar tamaño, esquema y rango temporal.
   - Mantener los datos decodificados en memoria en una representación columnar para evitar el coste de millones de objetos JS. Adaptarlos a `ohlcvData` al ejecutar los indicadores.
   - Definir y probar el límite de memoria con el dataset objetivo; si no cabe razonablemente en memoria, diseñar lectura por bloques antes de ampliar el alcance.

2. **Preparación de timeframes**
   - Construir velas de timeframes superiores desde la secuencia de 1m usando intervalos UTC y límites explícitos.
   - Definir las reglas OHLCV de agregación: primer `open`, máximo `high`, mínimo `low`, último `close` y suma de `volume`.
   - Una vela de timeframe superior solo está disponible después de su cierre, para impedir lookahead; no exponer una vela parcial al final del dataset.
   - Guardar cada agregado como un artefacto con su checksum para reutilizarlo.

3. **Ejecución de indicadores**
   - Descubrir los indicadores asociados a cada directorio bajo `Timeframes/<timeframe>/Indicators`.
   - Ejecutar cada indicador con el contrato acordado:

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

   - Validar `schemaVersion`, outputs alineados con las velas del timeframe, valores finitos o `null`, y que `visual` sea serializable y seguro para guardar.
   - En cada paso 1m, exponer el último output del timeframe cuya vela ya cerró (as-of); antes del primer valor disponible, entregar `null`.
   - Persistir los outputs numéricos y el documento visual como parte del artefacto del indicador. El visual completo se guarda una vez, no se copia en cada snapshot.

4. **Simulación de estrategia**
   - Recorrer las velas fuente en orden temporal.
   - En cada paso, entregar a la estrategia solo velas cerradas y valores de indicadores ya disponibles. No exponer arrays futuros a la estrategia.
   - Regla inicial de ejecución: las decisiones se toman al cierre de una vela de 1m y las órdenes de mercado se ejecutan, como pronto, en la apertura de la siguiente vela. No inferir fills intrabar; órdenes limit/stop requieren reglas explícitas antes de admitirse.
   - Definir las reglas de ejecución de forma explícita y configurable: fills, comisiones, slippage y, si corresponde, funding y liquidaciones.
   - Incorporar toda configuración que afecte el resultado al checksum de la simulación.

5. **Persistencia del resultado**
   - Usar SQLite, con transacciones para publicar un resultado completo de forma atómica.
   - Escribir un snapshot por vela de 1m. Cada snapshot tendrá un `seq` creciente, timestamp UTC en milisegundos, estado de estrategia/portafolio y los valores relevantes para ese paso.
   - Agrupar snapshots en chunks ordenados con checksum propio. Esto reduce el overhead de millones de filas individuales y permite al servicio de replay cargar un chunk y avanzar o retroceder por `seq`.
   - El engine no implementa ni controla el cursor de replay.

## Checksums y caché

Los artefactos se identifican por sus dependencias, no solo por `backtestId`. Así, una edición dentro del mismo backtest puede reutilizar los cálculos que siguen siendo válidos.

| Artefacto | Componentes de su clave |
|---|---|
| Dataset | SHA-256 del Parquet, versión del esquema |
| Velas de timeframe | checksum de velas de entrada, timeframe y versión de las reglas de agregación |
| Indicador | checksum de sus velas, código y dependencias declaradas, configuración, versión del contrato y versiones relevantes del runtime/chart |
| Simulación | checksum de estrategia, configuración de ejecución, hashes de indicadores consumidos y versión del motor |
| Chunk de snapshots | configuración efectiva, rango `seq` y contenido canónico del chunk |

El código cargado dinámicamente debe incluirse en las dependencias hasheadas; no se permite que un indicador use código no declarado que pueda cambiar el resultado sin invalidar su caché.

Consecuencias de invalidación:

- Cambiar la estrategia invalida la simulación y sus snapshots, pero conserva dataset, timeframes e indicadores.
- Cambiar un indicador invalida ese indicador y los resultados de estrategia que dependen de él; los demás indicadores pueden reutilizarse.
- Cambiar reglas de un timeframe invalida sus velas y los indicadores que las usan.
- Cambiar el dataset invalida todas las etapas dependientes.

`backtestId` representa el backtest editable; cada cálculo terminado debería quedar como una revisión/run. El backtest apunta a la revisión activa solo después de que todas sus escrituras y verificaciones hayan concluido correctamente. Un error no debe borrar el último resultado válido.

## Determinismo

- Definir una serialización canónica para los datos hasheados: orden estable de claves, arrays en orden temporal y rechazo de `NaN` e infinitos. Definir explícitamente el tratamiento de `-0`.
- Usar SHA-256 para artefactos y chunks; calcular además un checksum raíz encadenando los chunks en orden.
- Registrar la versión del engine, del contrato y del runtime junto a cada run.
- No depender de hora actual, aleatoriedad sin semilla, locale, orden no definido de iteración ni servicios externos durante el cálculo.
- Fijar las convenciones de números y redondeo en la estrategia y ejecución. Para valores monetarios, preferir una representación decimal/ticks con escala definida cuando las operaciones requieran exactitud financiera.
- Verificar checksums al reutilizar caché y al leer los resultados persistidos.

## Esquema SQLite inicial (propuesta)

- `backtests`: `backtest_id`, `active_run_id`, metadatos.
- `runs`: `run_id`, `backtest_id`, estado, checksums efectivos, versiones y checksum raíz del resultado.
- `artifacts`: `cache_key`, tipo, versión de esquema, payload y checksum.
- `run_artifacts`: asociación entre un run y los artefactos que consume o produce.
- `snapshot_chunks`: `run_id`, `first_seq`, `count`, rango de timestamps, codec, payload y checksum.

La base debe habilitar claves foráneas, transacciones y un modo de concurrencia adecuado para el servicio que la lea. El Parquet de origen permanece como dataset; SQLite persiste el resultado del backtest y los artefactos reutilizables.

## Timestamp para la versión 1m

El timestamp de origen representa la apertura de la vela. Normalizarlo a milisegundos UTC y conservar el orden del dataset. Una vela 1m con apertura `t` se considera cerrada en `t + 1m`; los timeframes mayores siguen la misma convención de intervalos UTC semiabiertos `[inicio, fin)`. El cursor usa `seq` como posición autoritativa y el timestamp como dato de mercado. La complejidad de representar timestamps submilisegundo se aplaza junto con la futura admisión de datasets inferiores a 1m.

## Fases de implementación sugeridas

1. Definir tipos y configuración: OHLCV, timeframes, outputs, estrategia, snapshot y versiones de esquema.
2. Implementar lectura/validación del Parquet de 1m y checksums del dataset.
3. Implementar agregación de timeframes y caché por checksum.
4. Ejecutar y validar indicadores existentes, con caché por indicador.
5. Definir el contrato de estrategia y las reglas de ejecución; implementar la simulación temporal sin lookahead.
6. Persistir runs, artefactos y chunks de snapshots en SQLite con publicación atómica.
7. Añadir pruebas de límites temporales y ejecución: comprobar cierres 1m/30m, disponibilidad de indicadores, ausencia de fills intrabar y ejecución no anterior a la siguiente apertura; probar también la política de minutos ausentes.
8. Añadir pruebas de determinismo: repetir el mismo run y comparar checksums; modificar por separado estrategia, indicador, dependencia de indicador, timeframe y dataset para verificar la reutilización esperada.
9. Medir memoria y tamaño de SQLite con el dataset objetivo; fijar límites configurables de chunks (por filas y/o bytes) a partir de esas mediciones.

## Fuera de alcance por ahora

- Datasets con granularidad menor que 1m, incluidos 1s y 1ns.
- Cambios al contrato de indicadores para representar timestamps submilisegundo.
- Servicio de replay, API de cursor y visualización del resultado.
