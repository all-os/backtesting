# Diseño: caché de indicadores

## Objetivo

Cuando una ejecución conserva los mismos datos, contratos y código para algunos
indicadores, reutilizar sus resultados y ejecutar solo los indicadores que
cambiaron. Todos los indicadores se consideran deterministas y cacheables; no se
necesita una opción de opt-in por indicador.

El engine solo acepta contratos autocontenidos: no requieren datos ni
configuración externa. Sus parámetros están definidos y validados dentro del
propio contrato; las velas OHLCVT son la única entrada variable del cálculo.

Cada indicador es independiente: su resultado depende de las velas OHLCVT de su
timeframe y de sus propios parámetros. No recibe ni consume outputs de otros
indicadores.

La caché solo evita cálculos de indicadores. Cada solicitud vuelve a ejecutar
la estrategia y el backtest completo para generar decisiones, órdenes, trades,
equity y métricas coherentes con la configuración actual.

## Clave e invalidación

La clave de cada resultado debe identificar exactamente el cálculo e incluir:

- huella del dataset de entrada y versión del algoritmo de resampleo;
- timeframe e identidad estable del indicador;
- identidad del contrato y sus parámetros, serializados de forma canónica;
- huella del código ejecutable del indicador y de sus dependencias de código;
- versión del contrato de indicador y de cualquier dependencia del motor que
  pueda afectar al resultado.

No usar solamente el nombre o la ruta del módulo como huella de código. Si no
se puede calcular una huella fiable del artefacto ejecutable y sus dependencias,
no reutilizar esa entrada. Un cambio en un indicador debe invalidar su resultado,
sin invalidar los resultados de otros indicadores independientes.

Los parámetros definidos dentro del contrato deben quedar cubiertos por su
identidad serializada de forma canónica y por la validación del contrato. Cada
clave se calcula solo con los datos OHLCVT de entrada, el timeframe, el contrato
y sus parámetros, y el código y dependencias que puedan afectar a ese indicador.
No hay dependencias entre tareas de indicadores.

## Almacenamiento y flujo

- Añadir a SQLite una tabla independiente para la caché, sin cambiar el historial
  de ejecuciones completas en `backtest_runs`.
- Guardar por entrada la clave, metadatos de cálculo, outputs, `visual` y fecha
  de creación/uso.
- Consultar por clave después de cargar y resamplear el dataset.
- Validar las entradas recuperadas con el mismo contrato que los resultados
  nuevos. Una entrada ilegible, inválida o incompatible se trata como un fallo
  de caché y se recalcula.
- Enviar a workers únicamente las tareas sin una entrada válida. Combinar los
  resultados cacheados y recién calculados en el orden de configuración.
- Guardar solo resultados nuevos que hayan terminado correctamente y pasado la
  validación. No cachear fallos parciales.
- Volver a ejecutar siempre el backtest completo con el conjunto final de
  outputs de indicadores.

La escritura debe ser atómica. La política de retención debe limitar el
crecimiento de SQLite y permitir eliminar entradas antiguas sin afectar los
resultados de backtests ya persistidos.

Los errores exclusivos de la caché deben tratarse como *fail-open*: una entrada
ilegible, inválida o incompatible se considera un miss y se recalcula; si falla
la lectura general de la caché, se desactiva para esa ejecución y se calculan
los indicadores sin reutilizar entradas; si falla una escritura, se conserva el
resultado calculado y continúa la ejecución. Registrar una advertencia, sin
ocultar errores de cálculo ni fallos en la persistencia obligatoria del
backtest.

## Seguridad y determinismo

Todos los indicadores son deterministas sobre su OHLCVT de entrada: con las
mismas velas, timeframe, contrato, parámetros, código y dependencias, producen
el mismo resultado. Los parámetros quedan cubiertos por la identidad
serializada del contrato y se validan dentro de este. No pueden depender de
outputs de otros indicadores. Por tanto, un resultado cacheado válido equivale
a recalcular el indicador. La clave debe cubrir todos esos inputs para impedir
reutilizar cálculos obsoletos.

La caché no convierte los indicadores en código seguro ni los aísla: los
workers siguen sin ser un sandbox. Se deben validar outputs tanto al calcularlos
como al leerlos de SQLite; la base de datos de caché debe tratarse como datos,
no como código ejecutable.

## Cambios de implementación

- `bin/engine/types.ts`: definir los metadatos necesarios para identificar el
  cálculo, sin un flag de cacheabilidad por indicador.
- `bin/engine/indicators.ts`: generar huellas de las entradas y del artefacto
  ejecutable; validar resultados recuperados.
- `bin/engine/persistence.ts`: añadir la tabla y las operaciones de lectura,
  escritura y eliminación de entradas de caché.
- `bin/engine/index.ts`: consultar la caché, ejecutar solo misses, combinar
  resultados y volver a ejecutar `runBacktest`.
- Pruebas: comprobar hits, misses, invalidación al cambiar datos, timeframe,
  contrato, código o dependencias de código; fallback ante datos dañados; y
  equivalencia entre ejecuciones con caché fría y caliente.
- `bin/engine/README.md`: documentar la clave, invalidación, retención y límite
  de seguridad.
