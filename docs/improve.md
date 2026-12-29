# Diseño: caché de indicadores

## Objetivo

Cuando una ejecución conserva los mismos datos, contratos y código para algunos
indicadores, reutilizar sus resultados y ejecutar solo los indicadores que
cambiaron. Todos los contratos admitidos deben ser deterministas y cacheables;
no se necesita una opción de opt-in por indicador.

El engine solo acepta contratos autocontenidos: no consumen datos ajenos a las
velas OHLCVT ni configuración proporcionada externamente. Sus parámetros están
hardcodeados, definidos y validados dentro del propio contrato, y no se pueden
modificar mediante configuración de ejecución. OHLCVT es la única entrada de
datos dinámica. El contrato, su timeframe y sus dependencias también forman
parte de la identidad del cálculo.

`bin/engine/contract.ts` se considera inmutable y no debe modificarse para
implementar la caché. Los parámetros existentes permanecen tal como están.

Todos los indicadores exponen la misma función `run`:

```ts
export function run({ ChartGenerator, ohlcvData }) {
  // ...
}
```

El argumento que el engine entrega a `run` contiene exclusivamente
`ChartGenerator` y `ohlcvData`. No debe pasar configuración, parámetros,
metadatos de tarea ni otros valores o dependencias. Los parámetros permanecen
hardcodeados, definidos y validados dentro del contrato. `run` genera los outputs
y, cuando corresponda, el `visual` producido por `ChartGenerator`. No hay otra
API del contrato.

Cada indicador es independiente: su resultado depende de las velas OHLCVT de su
timeframe y de sus propios parámetros. No recibe ni consume outputs de otros
indicadores.

La caché solo evita cálculos de indicadores. Cada solicitud vuelve a ejecutar
la estrategia y el backtest completo para generar decisiones, órdenes, trades,
equity y métricas coherentes con la configuración actual.

## Clave e invalidación

La clave de cada resultado debe identificar exactamente el cálculo e incluir:

- huella de las velas OHLCVT exactas entregadas a `run` (incluidos su orden y
  timeframe), además de la identidad del dataset de origen y la versión del
  algoritmo de resampleo. La huella debe corresponder a los mismos datos que se
  leyeron, no a una lectura posterior de un archivo que pudo cambiar;
- timeframe e identidad estable del indicador;
- SHA-256 del contenido del módulo de contrato realmente ejecutado y huellas de
  los artefactos ejecutables de todas sus dependencias transitivas; el hash del
  contrato cubre también los parámetros hardcodeados en él. Si un contrato se
  garantiza autocontenido, su hash identifica su código, pero no verifica la
  integridad del resultado guardado;
- huella o versión inmutable del contrato y de cualquier dependencia del motor
  que pueda afectar a `outputs`, incluido el runtime;
- huellas de los artefactos realmente cargados de `/open-charts`,
  `ChartGenerator` y sus dependencias, ya que `visual` también se guarda y forma
  parte del resultado cacheado. Una etiqueta de versión por sí sola no basta si
  el código ejecutado puede cambiar sin cambiar esa etiqueta.

No usar solamente el nombre o la ruta del módulo como huella de código. El hash
debe calcularse sobre el contenido del módulo realmente ejecutado y los
artefactos de sus dependencias, de modo que cualquier cambio que pueda afectar al
resultado cambie la clave. Si no se puede calcular una huella fiable del contrato
ejecutado y sus dependencias, no reutilizar esa entrada. Un cambio en un indicador
debe invalidar su resultado, sin invalidar los resultados de otros indicadores
independientes.

El engine no inspecciona, serializa ni permite sobrescribir los parámetros del
indicador. Sus cambios quedan reflejados en la huella del código ejecutable del
contrato. La configuración de estrategia y ejecución no forma parte de esta
clave porque no afecta al cálculo del indicador. No hay dependencias entre
tareas de indicadores.

## Almacenamiento y flujo

- Añadir a SQLite una tabla independiente para la caché, sin cambiar el historial
  de ejecuciones completas en `backtest_runs`.
- Guardar por entrada la clave, metadatos de cálculo, outputs, el `visual`
  devuelto por `ChartGenerator` y fecha de creación/uso. `visual` no se valida
  contra un esquema de charts ni se transforma semánticamente, pero se persiste
  como JSON. Si está presente, debe ser un valor JSON válido (null, boolean,
  string, número finito, array u objeto compuesto recursivamente por esos
  valores); no se admiten valores que JSON omita o transforme, como `undefined`,
  `NaN`, `Infinity`, `BigInt`, funciones o referencias cíclicas. Al recuperarlo
  se obtiene el mismo valor JSON, no la identidad ni los prototipos del objeto
  original. Se aplica la misma regla al `visual` de `BacktestResult` persistido
  en `backtest_runs`. `ChartGenerator.build()` declara su resultado como
  serializable a JSON: con llamadas conformes a la API, genera un `ChartDocument`
  de datos y comandos, sin guardar los callbacks como funciones; los valores
  escalares no finitos de las series se representan como `null`. Esto garantiza
  serialización, no saneamiento de seguridad: código JavaScript que pase valores
  inválidos en runtime puede eludir las restricciones de tipos.
- Consultar por clave después de cargar y resamplear el dataset.
- Validar los `outputs` recuperados con el mismo esquema y reglas del contrato
  que los resultados nuevos. No validar `visual` contra un esquema de charts ni
  transformar su valor JSON; sí exigir que pueda serializarse sin pérdida según
  las reglas anteriores. Un payload ilegible, un `visual` que no se pueda parsear
  o unos `outputs` inválidos se tratan como un fallo de caché y se recalculan.
- Guardar la entrada cacheada como un payload JSON que incluya la clave,
  metadatos de cálculo, `outputs` y `visual` (incluida su presencia o ausencia).
  Calcular el checksum sobre los bytes UTF-8 exactos de ese payload tal como se
  persiste, excluyendo el propio checksum. Al leer, comprobar primero el
  checksum y luego parsear el JSON; no volver a serializar ni normalizar el valor
  para calcularlo. Así también se detectan alteraciones de `outputs` que aún
  pasarían la validación de esquema. El checksum detecta corrupción accidental,
  pero no demuestra que un resultado se haya producido realmente ejecutando
  `run`.
- Enviar a workers únicamente las tareas sin una entrada válida. Combinar los
  resultados cacheados y recién calculados en el orden de configuración.
- Guardar solo resultados nuevos que hayan terminado correctamente y pasado la
  validación. No cachear fallos parciales.
- Si un miss se debe a una entrada inválida o corrupta para esa clave, reemplazar
  esa fila al guardar el resultado recalculado mediante un `UPSERT` atómico por
  clave, incluyendo el payload, el checksum y los metadatos. No dejar la fila
  corrupta ni depender de un `INSERT` que falle por conflicto de clave.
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
mismas velas, timeframe, contrato, código y dependencias, producen el mismo
resultado. Los parámetros están hardcodeados y se validan dentro del contrato;
el engine no los recibe ni los altera, y su código queda cubierto por la huella
del artefacto ejecutable. No pueden depender de outputs de otros indicadores.
Por tanto, un resultado cacheado válido equivale a recalcular el indicador. La
clave debe cubrir todos esos inputs para impedir reutilizar cálculos obsoletos.

La caché no convierte los indicadores en código seguro ni los aísla: los
workers siguen sin ser un sandbox. Todo contrato aceptado debe ser inmutable y
tener pruebas que demuestren que `run`, con las mismas velas OHLCVT y las mismas
versiones de sus dependencias, produce los mismos `outputs` y `visual`. `run`
no debe depender del reloj, aleatoriedad, estado mutable compartido, entorno,
archivos ni red. Las dependencias declaradas, incluida `/open-charts`, deben ser
deterministas para la versión incluida en la clave.

Se deben validar los outputs tanto al calcularlos como al leerlos de SQLite.
`visual` no se valida contra un esquema de charts, pero debe ser JSON válido y se
persiste como tal; su ida y vuelta conserva el valor JSON, no la identidad ni los
prototipos del objeto. El checksum de caché cubre los bytes UTF-8 del payload
completo persistido, incluidos `outputs`, `visual` y los metadatos de identidad.
Detecta corrupción accidental, pero no autentica un resultado plausible
alterado. La base de datos debe tener controles de escritura adecuados; si no se
confía en su integridad, no se deben reutilizar entradas sin autenticación
verificable fuera de la propia base de datos. La caché se trata como datos, nunca
como código ejecutable.

## Cambios de implementación

- `bin/engine/types.ts` y `bin/engine/config.ts`: definir los metadatos necesarios
  para identificar el cálculo, sin un flag de cacheabilidad por indicador ni
  configuración externa de parámetros de indicadores.
- `bin/engine/indicators.ts`: generar huellas de las entradas y del artefacto
  ejecutable y sus dependencias, incluida `/open-charts`; validar outputs nuevos
  y recuperados, manteniendo `visual` opaco.
- `bin/engine/worker-pool.ts` y `bin/engine/worker.ts`: no pasar configuración
  externa de indicadores a `run`.
- `bin/engine/persistence.ts`: añadir la tabla y las operaciones de lectura,
  escritura y eliminación de entradas de caché.
- `bin/engine/index.ts`: consultar la caché, ejecutar solo misses, combinar
  resultados y volver a ejecutar `runBacktest`.
- Pruebas: comprobar determinismo de `run` para los mismos OHLCVT y versiones de
  dependencias; hits, misses e invalidación al cambiar datos, timeframe,
  contrato, código o dependencias (incluida `/open-charts`); fallback ante datos
  dañados; ida y vuelta JSON de `visual` y detección de corrupción en los bytes
  del payload completo, incluidos `outputs` válidos por esquema pero alterados;
  rechazo de valores de `visual` no representables sin pérdida en JSON; que no
  se pase configuración externa de parámetros a los indicadores; y equivalencia
  entre ejecuciones con caché fría y caliente.
- `bin/engine/README.md`: documentar la clave, invalidación, retención y límite
  de seguridad.
