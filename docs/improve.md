# Mejoras: indicadores publicados en el backtesting

## Objetivo

Integrar en el backtesting los indicadores publicados en `bin/indicators`.
`bin/ui` enviará únicamente la configuración de IDs publicados por timeframe;
el código `contract.ts` se resolverá y ejecutará en el backend.

Ejemplo de configuración:

```text
Timeframe1:
  IndicatorId
  IndicatorId
  IndicatorId

Timeframe2:
  IndicatorId

Strategy:
  sin cambios en esta fase
```

Cada timeframe puede tener cero o varios indicadores publicados.

## Cambios

1. **Configuración de indicadores**
   - Definir el formato persistido como una asociación de timeframe a una lista
     de `indicatorId`.
   - Validar que el timeframe exista en la configuración del agregador.
   - Rechazar IDs duplicados dentro del mismo timeframe y permitir que un mismo
     indicador se configure en distintos timeframes, si esa es la selección
     explícita del usuario.
   - No aceptar código `contract.ts` enviado por `bin/ui`.

2. **Selección en `bin/ui`**
   - Consultar el catálogo publicado y mostrar sus indicadores disponibles.
   - Usar el botón `Indicators` del header de cada gráfico para abrir el
     selector del timeframe de ese gráfico y permitir agregar o quitar IDs
     publicados.
   - Eliminar por completo el botón `Editor` y todo lo que contiene; no basta
     con ocultarlo o desactivarlo. Retirar su componente y toda la implementación
     exclusiva en `bin/ui`, incluidos Monaco y sus workers, pestañas y presets
     de código, chat/propuestas del agente, validación, aplicación y
     deshacer/rehacer. Eliminar también los componentes, servicios, estado,
     imports y dependencias que queden sin uso por retirar el Editor. Conservar
     únicamente la funcionalidad compartida o necesaria para el backtest.
   - Reemplazarlo por un botón `Strategy` que abra un drawer. El drawer muestra
     los timeframes seleccionados y los indicadores publicados seleccionados,
     agrupados por timeframe, y refleja los cambios hechos desde cada gráfico.
   - Dejar vacía la sección de estrategia del drawer como placeholder: no
     incluir editor de código ni implementar o ejecutar Strategy en esta fase.
   - Enviar la configuración de IDs y la estrategia actual al backend.
   - No ejecutar ni compilar contratos en el navegador.

3. **Resolución desde `bin/indicators`**
   - El servicio `bin/indicators` solo publica contratos que superan la
     verificación del compilador de `indicator-lab`. Los contratos publicados
     no se actualizan ni borran mediante la API.
   - El engine obtiene cada contrato publicado mediante
     `GET /api/indicators/{id}`, que devuelve la fuente `contractTs` y su
     `sha256`.
   - El listado `GET /api/indicators` se usa para los metadatos de selección;
     contiene información resumida, no la fuente del contrato.
   - El `sha256` identifica los bytes UTF-8 exactos de `contractTs`.
   - Resolver los contratos al activar o validar una revisión, no en cada vela,
     y comprobar que el `sha256` corresponde a la fuente recibida.
   - Guardar en la revisión la identidad del indicador, su `sha256`, la versión
     del esquema, el timeframe y una copia exacta de cada fuente `contract.ts`
     resuelta. Ejecutar desde esa copia para que el backtest pueda reproducirse
     aunque el catálogo no esté disponible posteriormente.
   - Como el API actual resuelve un indicador por solicitud, considerar
     solicitudes paralelas con límites o un endpoint de resolución por lotes si
     el número de IDs lo requiere.

4. **Ejecución batch en `bin/engine`**
   - Adaptar `Indicators` para recibir las fuentes de contratos publicadas y
     fijadas en la revisión, junto con su ID y timeframe.
   - Transpilar `contract.ts` una vez al cargar la revisión, usando la misma
     versión y configuración del compilador que `indicator-lab`, y cachear el
     resultado por hash. No transpilar de nuevo al mover el cursor.
   - Ejecutar el `run({ ChartGenerator, ohlcvData })` normal de `contract.ts`
     sobre la serie completa OHLCV de cada timeframe.
   - Proporcionar `ChartGenerator` desde `open-charts/generator`; el engine no
     importa `ChartClient` ni código de renderizado de navegador.
   - No convertir los contratos a `update(bar, state)` ni mantener estado
     incremental de contrato.
   - Ejecutar cada contrato una vez por dataset/configuración y reutilizar el
     resultado al mover el cursor; definir explícitamente el ciclo de cálculo y
     caché para no recalcular el historial en cada avance.
   - Alinear cada output con su barra y timeframe. En timeframes agregados,
     conservar el mapeo entre la posición de la serie y el índice de cierre de
     la vela agregada.
   - Normalizar las claves de `outputs` a identificadores estables que incluyan
     el indicador y la clave de output, evitando colisiones entre contratos.
   - Mantener `outputs` y `visual` como resultados diferenciados: los outputs
     quedan disponibles para su visualización y usos futuros, pero no se
     conectan a Strategy en esta fase.

5. **Visualización en `bin/ui`**
   - Transportar el `ChartDocument` producido por cada contrato desde el engine
     hasta el UI.
   - Mostrar cada documento asociado a su indicador y timeframe usando
     `ChartClient`.
   - Soportar `visual: null`, cero indicadores por timeframe y varios
     documentos en un mismo timeframe.
   - No sustituir el visual de un indicador por otro al actualizar el cursor o
     cambiar de timeframe.

6. **Compatibilidad y validación**
   - Definir si se elimina el mecanismo anterior de indicadores escritos en
     `indicators.ts` o si se mantiene temporalmente por compatibilidad. La nueva
     configuración de indicadores publicados no debe permitir eludir el
     catálogo.
   - `indicator-lab` verifica y publica el contrato TypeScript; el engine
     transpila la fuente fijada para ejecutarla y valida los resultados
     producidos durante el backtest.
   - Establecer límites para cantidad de indicadores, tamaño de resultados,
     duración de ejecución y errores de contratos.
   - Validar en runtime el esquema, tamaño y alineación de `outputs` y `visual`
     con los datos del backtest; la verificación de publicación no sustituye
     estas comprobaciones.
   - Revisar que los contratos usados para backtesting no introduzcan
     look-ahead al calcular series completas.

## Strategy fuera de alcance

No modificar Strategy, su contrato, su ciclo de actualización ni la ejecución
de órdenes en esta fase. Mantener una implementación placeholder no-op que
cumpla la interfaz que el runtime actual requiere (`update`,
`applyOldState` y `getOldState`); `update` devuelve `[]`. No eliminar el módulo
ni conectar los outputs de los indicadores a Strategy. Esa integración se
resolverá en una fase futura. El drawer `Strategy` de la UI es solo un resumen
de la selección de timeframes e indicadores; su sección de estrategia queda
vacía.

## Pruebas de aceptación

- Cero, uno y varios IDs publicados por timeframe.
- Indicadores repetidos en timeframes distintos y rechazo de duplicados en el
  mismo timeframe.
- ID inexistente, fuente no disponible o revisión con hash incompatible.
- Rechazo de una fuente cuyo `sha256` no coincida y reproducción de una revisión
  desde la fuente guardada aunque el catálogo no esté disponible.
- Ejecución batch con un output y con múltiples outputs, incluyendo valores
  `null`.
- Alineación de outputs con barras fuente y agregadas.
- Reutilización de resultados al avanzar, retroceder y reproducir un backtest.
- Visuales nulos, múltiples `ChartDocument` y actualización correcta de
  `ChartClient`.
- Selección de indicadores publicados desde el botón `Indicators` del gráfico
  correspondiente y reflejo de la selección en el drawer `Strategy`.
- El botón y todo el contenido e implementación exclusiva de `Editor` se han
  eliminado (no quedan ocultos ni desactivados); el drawer `Strategy` muestra la
  selección y deja vacía la sección de estrategia.
- Confirmar que Strategy permanece sin cambios y no consume outputs.
