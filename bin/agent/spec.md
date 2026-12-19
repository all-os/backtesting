# Especificación del agente de backtesting

## 1. Propósito

Agente local para ayudar al usuario a crear y validar componentes TypeScript del
backtester mediante instrucciones en lenguaje natural. El razonamiento y la
generación de código usan inicialmente un modelo gratuito a través de la API de
una instancia local de OpenCode; el agente y su memoria técnica se ejecutan en
el VPS o PC del usuario.

El agente es una herramienta de asistencia para backtesting. La validación
técnica de un componente no garantiza su rentabilidad ni constituye
asesoramiento financiero.

## 2. Idioma y comunicación

- El agente debe aceptar solicitudes en cualquier idioma, sin una lista fija de
  idiomas permitidos ni patrones de comandos limitados a español o inglés.
- Debe interpretar la intención de la solicitud y responder en el mismo idioma
  que la persona utilizó más recientemente. Una preferencia de idioma indicada
  explícitamente por el usuario tiene prioridad.
- Las preguntas de confirmación, los mensajes de estado, los errores y las
  explicaciones —incluida la pregunta sobre aplicar un indicador— deben
  expresarse en ese idioma. El código TypeScript y los identificadores del
  contrato no se traducen; los comentarios pueden seguir el idioma del usuario.
- Si no puede identificar el idioma con suficiente confianza, debe responder en
  inglés por defecto y pedir aclaración en inglés si la necesita.
- Las acciones del backtest deben convertirse a operaciones internas
  independientes del idioma; por ejemplo, las expresiones equivalentes a
  «siguiente» deben activar `next` en cualquier idioma.
- El modelo configurado a través de OpenCode debe evaluarse con solicitudes
  multilingües. Si una petición no se entiende, el agente debe reconocerlo y
  pedir que se reformule, en vez de adivinar una acción.

## 3. Alcance y entregas

### MVP

- Generar y modificar **indicadores TypeScript** compatibles con el contrato
  actual del engine.
- Proponer cambios en el código del editor, incluyendo inserciones, reemplazos
  y eliminaciones de líneas en `indicators.ts` y `strategy.ts`. La generación
  integral de estrategias sigue fuera del MVP.
- Al crear un indicador, mostrar en el chat una vista previa breve del código,
  con acceso a la pestaña **Code** para revisar la propuesta completa, y
  preguntar en el idioma detectado la versión equivalente de «¿Quieres que lo
  aplique?».
- Consultar el conocimiento local antes de generar código.
- Guardar cambios como borrador, validarlos y mostrar al usuario el resultado.
- Aplicar una revisión únicamente después de recibir confirmación explícita.
- Controlar la navegación y reproducción del backtest cuando el usuario lo
  solicite: `prev`, `next`, `play`, `pause`, `speed` y `batch`.
- Integrarse con el engine mediante una API; no automatizar clics ni modificar
  archivos arbitrarios de la UI.

### Evolución posterior

1. Diseño y generación integral de estrategias, después de definir sus
   requisitos de validación y aprobación.
2. Operaciones adicionales del backtest no incluidas en el MVP, expuestas por
   una API con operaciones y permisos explícitos.
3. Automatización de UI solo si no existe una API adecuada y se especifica cómo
   evitar acciones accidentales.

## 4. Tecnología y arquitectura

- **Implementación del agente:** Rust.
- **Asincronía:** Tokio para llamadas de red, acceso a archivos y otras tareas
  concurrentes.
- **Orquestación:** motor ligero propio en Rust, responsable del flujo, permisos,
  límites, cancelación y registro de resultados.
- **LLM:** el agente consume la API local que suministra/expone OpenCode. OpenCode
  enruta las solicitudes al modelo gratuito (*free*) habilitado allí por el
  usuario. «Local» describe la API de OpenCode disponible en la máquina; no
  significa que el modelo de inferencia se ejecute localmente. Mantener esta
  integración desacoplada para permitir alternativas futuras. No conectar el
  agente directamente con el proveedor del modelo ni asumir una clave
  compartida de la aplicación.
- **Memoria técnica:** SQLite con FTS5 para recuperar código, plantillas,
  especificaciones y documentación.
- **Análisis de TypeScript:** Tree-sitter para extraer estructuras y símbolos.
  No sustituye el chequeo de tipos del engine.
- **Grafo de conocimiento:** almacenar relaciones de componentes en SQLite.
  Definir si comparte la base de datos de FTS5 o usa otra antes de implementar.

El agente debe tratar la API del engine como contrato. No debe duplicar en Rust
la validación ni asumir que el validador del engine puede enlazarse como una
librería Rust.

La autenticación y gestión de credenciales para proveedores de IA quedan fuera
de esta fase. El agente debe llamar a la API local suministrada por OpenCode, que
gestiona el acceso al modelo *free* habilitado por el usuario. No implementar
login, captura o almacenamiento de credenciales, OAuth, gestión de claves ni
renovación de tokens; tampoco conectarse directamente a proveedores externos ni
copiar sus credenciales. Mantener una interfaz desacoplada para el cliente de la
API local de OpenCode y usar un proveedor simulado en pruebas.

### Orquestación de workflows

- En el MVP, implementar el flujo como una máquina de estados explícita en Rust,
  con el estado necesario persistido en SQLite. No incorporar un framework
  genérico de agentes o workflows en esta fase.
- El LLM puede producir propuestas y resultados estructurados, pero no invocar
  herramientas, endpoints ni comandos arbitrarios. El orquestador valida las
  respuestas y ejecuta únicamente operaciones permitidas por el contrato.
- Persistir para cada operación su identificador, versión del formato de estado,
  etapa, plazos, referencias a los resultados necesarios y, cuando corresponda,
  la revisión o hash del workspace y las claves de idempotencia. No guardar
  secretos ni contenido privado innecesario en el estado o los logs.
- Asociar cada aprobación a la propuesta, revisión y hash exactos que el usuario
  revisó. Si cambia el contenido relevante antes de ejecutar la acción, invalidar
  la aprobación y pedir que el usuario revise la nueva propuesta.
- Después de un reinicio, identificar las operaciones interrumpidas. Reanudar
  automáticamente solo etapas de lectura o idempotentes. Antes de repetir una
  operación con efectos externos, consultar su resultado o estado y reutilizar la
  misma clave de idempotencia; nunca activar automáticamente una revisión.
- Evaluar Temporal en una fase posterior solo si se necesitan workflows duraderos
  con esperas prolongadas, varios workers o recuperación distribuida. Si se
  adopta, ejecutar llamadas externas como Activities y recibir aprobaciones como
  señales del workflow. El servicio de workflows debe tener límites de recursos
  propios; guardar en su historial solo los datos mínimos necesarios, prefiriendo
  referencias a contenido privado almacenado localmente.

## 5. Integración con el backtester

El engine ya ofrece estas rutas de workspace en
`bin/engine/src/workspace/server.ts`:

- `GET /workspace/files`: devuelve borradores de indicadores, estrategia y
  configuración del agregador.
- `PUT /workspace/files/indicators` y `PUT /workspace/files/strategy`: guardan
  el contenido completo del archivo de borrador correspondiente.
- `PUT /workspace/aggregator`: guarda los timeframes del agregador.
- `POST /workspace/validate`: comprueba fuentes y tipos de TypeScript; **no**
  ejecuta el componente generado en el sandbox.
- `POST /workspace/apply`: valida y aplica una revisión al backtest activo.
  Puede cambiar el estado activo, por lo que requiere confirmación del usuario.
- `GET /master/playback` y `POST /master/playback` (`{"playing": true|false}`):
  consultan y cambian el estado de reproducción del backtest.
- `POST /master/prev` y `POST /master/next` (`{"idempotency_key": "<UUID>"}`):
  mueven el cursor usando el `batch_size` configurado.
- `POST /master/playback/speed` (`{"speed": 1..100}`): cambia la velocidad.
- `POST /master/playback/batch-size` (`{"batch_size": 1..100000}`): establece
  cuántas velas avanzar o retroceder por paso y por iteración de reproducción.

Mapeo de instrucciones:

- «prev» / «anterior»: llamar a `/master/prev`.
- «next» / «siguiente»: llamar a `/master/next`.
- «play» / «activa el modo play» / «reanuda»: establecer `playing: true`.
- «pause» / «pausa» / «detén»: establecer `playing: false`.
- «speed N» / «velocidad N»: establecer `speed: N`.
- «batch N» / «lote N»: establecer `batch_size: N`.

La instrucción explícita autoriza estas acciones reversibles y no requiere
confirmación adicional. Para `prev` y `next`, usar un UUID como clave de
idempotencia; si hay timeout, reintentar con la misma clave. Si la reproducción
está activa al navegar, pausarla primero. No cambiar speed ni batch salvo que el
usuario lo solicite. Validar `speed` en el rango 1–100 y `batch_size` en el rango
1–100000; no ajustar silenciosamente valores fuera de rango.

Comprobar la respuesta de Master antes de afirmar que una acción tuvo éxito.
Master puede rechazar `play` si no hay una siguiente vela o si Finish está en
ejecución; las operaciones de cursor también pueden rechazarse durante Finish o
un replay. En esos casos, informar el motivo y no afirmar que el estado cambió.
No simular clics.

Las rutas de borrador actuales son compartidas. Antes de permitir sesiones
concurrentes del agente y la UI, se debe implementar aislamiento de borradores
por sesión o un mecanismo equivalente de bloqueo y control de revisiones. El
agente no debe sobrescribir cambios ajenos sin detectarlo y avisar.

Para validar código en ejecución sin cambiar el backtest activo, el engine debe
exponer una operación de validación aislada y sin efectos secundarios. Esta
operación debe reutilizar el validador sandbox existente y devolver errores
estructurados. Hasta que exista, el agente puede usar `/workspace/validate`
para el chequeo de tipos, pero no debe llamar a `/workspace/apply` como método
de prueba.

El agente solo puede editar los archivos y la configuración de workspace
permitidos por el contrato. Debe conservar los cambios del usuario fuera del
alcance de la solicitud.

Para crear un indicador, el agente debe devolver una propuesta estructurada a la
UI, no escribir directamente en el workspace. El chat muestra una vista previa
truncada y una acción «Ver en Code»; esta abre `indicators.ts` en la pestaña
**Code** y permite revisar el código completo y su diff sin modificar todavía el
borrador. Debajo de la vista previa, el agente pregunta en el idioma detectado
la versión equivalente de «¿Quieres que lo aplique?». Si el usuario está
hablando español, debe usar exactamente esa frase.

En este contexto, «aplicarlo» significa incorporar el indicador propuesto a
`indicators.ts` en el editor, no guardarlo en el workspace ni activarlo en el
backtest. Ante una respuesta afirmativa inequívoca —por ejemplo, «sí»,
«aplícalo» o «dale»—, el agente aplica el cambio al modelo de Monaco sin pedir
otra confirmación, conserva el código no relacionado y deja el archivo pendiente
de guardar. Si la respuesta es negativa, el editor permanece sin cambios; si es
ambigua, el agente pide aclaración. La UI debe permitir deshacer el cambio.

El agente debe basar la propuesta en el contenido actual y asociarla con una
versión o hash del archivo. Si el contenido cambia antes de aceptar la propuesta,
debe actualizarla o pedir resolución; nunca sobrescribir cambios concurrentes.
Solo las acciones normales de guardar/validar persisten el borrador mediante las
rutas `PUT` del workspace. Aplicar una revisión al backtest es una operación
distinta y requiere confirmación explícita. Esto modifica el código mostrado en
el editor, no la implementación de la UI (`App.vue`, `Editor.vue` u otros
archivos fuente de la aplicación).

## 6. Flujo de trabajo

1. **Interpretar:** determinar si la solicitud está dentro del alcance y
   aclarar requisitos ambiguos que afecten el código.
2. **Comprobar límites:** verificar permisos, tamaño de entrada, memoria,
   límites del proveedor y estado del workspace antes de actuar.
3. **Recuperar conocimiento:** buscar implementaciones y especificaciones
   relevantes, incluyendo las versiones compatibles del engine y de las
   librerías.
4. **Planificar:** resumir qué va a crear o cambiar y qué archivos afectará.
5. **Generar propuesta:** producir TypeScript y un cambio estructurado que
   respete los contratos y convenciones del engine, sin escribirlo directamente
   al workspace.
6. **Previsualizar:** mostrar una vista previa breve en el chat y ofrecer abrir
   el código completo y su diff en la pestaña **Code**. Preguntar en el idioma
   detectado la versión equivalente de «¿Quieres que lo aplique?».
7. **Aplicar al editor:** solo tras una respuesta afirmativa, modificar el
   modelo de Monaco y marcarlo como pendiente de guardar. Una respuesta negativa
   deja el borrador intacto.
8. **Guardar y validar:** a petición del usuario, persistir el borrador y
   ejecutar el chequeo de tipos; usar la validación aislada cuando esté
   disponible.
9. **Aplicar al backtest:** es una operación separada; requiere confirmación
   explícita y debe informar el identificador de revisión y el resultado.

Si una etapa falla, explicar el error y mantener el backtest activo sin cambios.
Los reintentos de operaciones que puedan aplicar una revisión deben ser
idempotentes.

## 7. Conocimiento y librerías

- Fuentes iniciales: implementaciones TypeScript del engine, especificaciones
  Markdown de indicadores, plantillas aprobadas y documentación local.
- La fuente canónica del contrato de ejecución es el código de
  `bin/engine/src`; la base indexada es una copia derivada y debe poder
  reconstruirse.
- Detectar cambios en las fuentes y marcar o regenerar entradas incompatibles.
  Asociar los registros relevantes con una versión o hash del engine.
- La carpeta `bin/agent/library` puede contener TA-Lib y otras librerías
  autorizadas. Registrar para cada una su versión, licencia, API y compatibilidad
  con el runtime TypeScript del backtester.
- Para cada indicador que TA-Lib implemente o especifique, consultar siempre
  primero esa fuente en `bin/agent/library/ta-lib-*` y tratar su implementación
  y especificación como la referencia prioritaria para la fórmula, parámetros,
  inicialización, resultados y casos límite. Esta prioridad se mantiene frente
  al conocimiento del modelo, ejemplos y fuentes secundarias, incluso si la
  solicitud no menciona TA-Lib. Si no se puede seguir directamente porque la API
  no es compatible o no está aprobada por el engine, reproducir su semántica en
  TypeScript cuando sea posible y explicar cualquier diferencia. El contrato de
  integración y ejecución del engine sigue siendo obligatorio.
- Analizar e indexar dependencias no equivale a confiar en ellas: no ejecutar
  código de librerías durante la ingesta. Solo usar dependencias disponibles y
  aprobadas por el engine.
- Evitar duplicados, limitar el tamaño de los documentos indexados y permitir
  eliminar o reconstruir el índice.

## 8. Seguridad, privacidad y permisos

- El agente solo puede leer las fuentes necesarias para la solicitud y escribir
  en el workspace autorizado.
- El código fuente, los datos de mercado y los resultados privados solo se
  envían a través de la instancia local de OpenCode cuando el usuario haya
  habilitado y configurado el uso del modelo. Enviar el contexto mínimo.
- Las credenciales pertenecen al usuario y nunca se incluyen en prompts,
  archivos indexados o logs. La autenticación y las credenciales de proveedores
  se gestionan fuera del agente, en OpenCode; no introducir claves compartidas
  ni persistir secretos en esta fase.
- Si OpenCode no está disponible o el usuario no tiene un modelo habilitado, el
  agente debe abstenerse de llamar a la IA y comunicar que la generación no está
  disponible. No debe cambiar a otro proveedor ni habilitar el uso
  implícitamente.
- Tratar respuestas del LLM, archivos indexados y dependencias como entradas no
  confiables. No ejecutar comandos arbitrarios sugeridos por el modelo.
- Ejecutar cualquier código generado únicamente mediante el validador aislado
  del engine. No conceder acceso de red al código de usuario durante esa
  validación.
- Requerir aprobación antes de activar una revisión o realizar una operación
  que cambie el backtest activo.
- Limitar tamaños de entrada/salida, tiempo de ejecución, reintentos y
  concurrencia; permitir cancelar una operación.

## 9. Requisitos de calidad para indicadores

El código generado debe:

- Cumplir las interfaces de indicadores y los timeframes admitidos por el engine.
- Manejar correctamente el estado inicial, datos insuficientes, valores nulos y
  resultados no finitos.
- Ser determinista para la misma secuencia de velas y estado previo.
- No consultar información futura ni introducir *lookahead*.
- Respetar límites de tamaño y cantidad de indicadores impuestos por el engine.
- Incluir una breve explicación de la fórmula, parámetros, inicialización y
  supuestos.

La validación de sintaxis y tipos confirma compatibilidad estructural, no
corrección financiera. Cuando haya una referencia conocida, añadir pruebas de
casos normales, bordes y valores esperados; mostrar claramente qué no se pudo
verificar.

Para las pruebas automatizadas de indicadores TypeScript, usar Vitest para
comprobar vectores de referencia y resultados esperados, y fast-check para
pruebas basadas en propiedades y generación de casos límite. Estas herramientas
deben estar aprobadas y el código generado solo puede ejecutarse mediante el
validador aislado del engine. Hasta que esa validación aislada esté disponible,
no ejecutar el código generado para probarlo y comunicar que solo se realizó
validación estática.

## 10. Recursos y operación

- **Presupuesto del agente:** máximo de 500 MB (500 000 000 bytes) para el
  proceso Rust y sus propios recursos: Tokio, SQLite, cachés, Tree-sitter,
  buffers de red y auxiliares que lance directamente.
- Aplicar el límite duro en el sistema operativo, preferentemente con cgroups
  v2/systemd en Linux (`memory.max`); usar un límite preventivo (`memory.high`)
  alrededor del 80 % para empezar a liberar recursos antes de llegar al máximo.
- El servidor de OpenCode y el validador del engine son procesos/servicios
  separados y no se contabilizan dentro de los 500 MB del agente. Deben tener
  límites propios; además, medir su consumo y el total del host para no ocultar
  presión de memoria en el VPS/PC. El agente no carga el modelo de IA en memoria:
  solicita inferencia mediante la API de OpenCode.
- Acotar el consumo interno: SQLite con caché de páginas limitada (objetivo
  inicial: 16 MiB); indexar archivos incrementalmente; parsear un archivo por vez
  y liberar el AST al terminar; recuperar un número limitado de fragmentos RAG;
  limitar el tamaño de solicitudes y respuestas; y mantener una sola operación
  intensiva de generación/indexación a la vez.
- Al acercarse al límite, liberar cachés y cancelar o pausar tareas de indexación
  no esenciales. Ante límites excedidos, devolver un error controlado sin
  corromper la base de conocimiento ni los borradores.
- Definir límites configurables para tamaño de la base local, buffers, contexto
  enviado al LLM, duración de llamadas y concurrencia.
- La indisponibilidad del proveedor remoto no debe corromper borradores ni
  impedir consultar el conocimiento local.
- Registrar operaciones, duración, versión del engine/proveedor y errores sin
  almacenar secretos ni contenido privado innecesario.

### Tareas atascadas, timeouts y reintentos

- Asignar a cada operación un identificador y registrar su etapa, hora de inicio,
  plazo límite y último progreso. Un watchdog debe detectar plazos vencidos y
  falta de progreso en tareas locales; las tareas largas deben reportar progreso
  entre unidades de trabajo acotadas.
- Definir plazos máximos configurables por etapa y para la operación completa.
  Las llamadas de red deben tener timeout y seleccionar concurrentemente entre
  completar, vencer el plazo o recibir cancelación. Los valores por defecto deben
  establecerse y probarse antes de desplegar el agente.
- Ante timeout o cancelación, propagar una señal de cancelación a las tareas
  hijas, esperar su terminación y liberar sus recursos. No dejar tareas
  desvinculadas ejecutándose en segundo plano. La cancelación del usuario no se
  reintenta automáticamente.
- Reintentar como máximo dos veces los fallos transitorios, con espera
  exponencial y *jitter*, solo cuando la operación sea idempotente. Reutilizar la
  misma clave de idempotencia. No reintentar errores de validación ni repetir a
  ciegas una operación cuyo resultado sea incierto; consultar su estado primero.
- Si una operación vence, cancelar o falla, informar el identificador, la última
  etapa completada y el motivo. Conservar los borradores y dejar el backtest
  activo sin cambios; nunca aplicar una revisión parcial.

### Resiliencia y estabilidad

- Aislar los fallos por operación: un error del proveedor, del índice o del
  engine no debe tumbar el agente ni corromper otras tareas o el conocimiento
  local. Mantener acotadas las colas y la concurrencia.
- Persistir las actualizaciones locales de forma transaccional y conservar el
  último estado válido. Al reiniciar, identificar las operaciones que quedaron
  interrumpidas; no reanudar automáticamente acciones con efectos externos y
  permitir reconstruir los índices derivados.
- Degradarse de forma controlada: si OpenCode no está disponible, mantener la
  consulta del conocimiento local y explicar que la generación no está
  disponible, sin cambiar de proveedor implícitamente.
- Probar la estabilidad ante timeouts, cancelaciones, indisponibilidad de
  servicios, errores de almacenamiento y cambios concurrentes; verificar que no
  haya corrupción, tareas huérfanas ni cambios parciales en el backtest.

## 11. Criterios de aceptación del MVP

1. El agente puede recuperar conocimiento local y generar un indicador que
   compile con el contrato TypeScript vigente.
2. Muestra una vista previa breve en el chat y permite abrir la propuesta
   completa en la pestaña **Code**.
3. Una respuesta afirmativa aplica el indicador a `indicators.ts` en el editor;
   una negativa no modifica el editor y una respuesta ambigua pide aclaración.
4. Aplicar el indicador al editor no lo guarda ni lo activa en el backtest.
5. Puede guardar cambios como borrador sin activar el backtest.
6. Presenta errores de validación de forma comprensible y no activa en el
   backtest código que no haya superado las comprobaciones requeridas.
7. Solo aplica una revisión al backtest después de una confirmación explícita.
8. Un error, timeout o cancelación no activa una revisión parcialmente validada.
9. Detecta cambios concurrentes del borrador y evita sobrescribirlos en
   silencio.
10. No ejecuta código generado fuera del sandbox ni envía secretos al proveedor.
11. Pruebas de carga de generación, indexación y recuperación demuestran que el
    grupo de recursos del agente no supera 500 MB; OpenCode y el validador se
    miden y limitan por separado.
12. La documentación identifica qué validaciones son estáticas y cuáles se
    ejecutan en sandbox, sin presentarlas como garantía de rentabilidad.
13. Comprende solicitudes y ejecuta intenciones equivalentes en distintos
    idiomas; responde en el idioma detectado y usa inglés cuando no pueda
    identificarlo.
14. Un watchdog detecta tareas vencidas o locales sin progreso, permite
    cancelarlas y garantiza que un timeout, fallo o cancelación no deje tareas
    huérfanas ni active una revisión parcial.
15. Pruebas de fallos y recuperación demuestran que el agente conserva el último
    estado válido, no corrompe el índice o los borradores y se degrada de forma
    controlada cuando OpenCode o el engine no están disponibles.
16. Las pruebas de reinicio demuestran que el agente identifica operaciones
    interrumpidas, recupera solo etapas seguras y no repite efectos externos ni
    activa una revisión automáticamente.
17. Una aprobación pendiente queda invalidada si cambia el hash de la propuesta
    o la revisión asociada; el agente solicita que el usuario revise el contenido
    actualizado antes de continuar.
18. Las pruebas demuestran que una respuesta del LLM no puede ejecutar
    herramientas, endpoints o comandos fuera de la lista permitida.
