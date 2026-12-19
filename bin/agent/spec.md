# Especificación del agente de backtesting

## Convenciones normativas

- **Debe / no debe:** requisito obligatorio del MVP.
- **Debería:** recomendación que puede aplazarse si se documenta el motivo.
- **Puede:** comportamiento opcional.
- Si dos instrucciones entran en conflicto, prevalecen los límites de seguridad y
  el contrato del engine; después, el alcance confirmado por el usuario. Una
  respuesta del LLM nunca amplía permisos ni sustituye una confirmación.

## 1. Propósito

Agente local para ayudar al usuario a crear y validar componentes TypeScript del
backtester mediante instrucciones en lenguaje natural. El razonamiento y la
generación de código usan el modelo que el usuario haya habilitado en la API de
una instancia local de OpenCode; puede ser gratuito o tener disponibilidad
limitada y la inferencia puede ejecutarse en la nube. El agente y su memoria
técnica se ejecutan en el VPS o PC del usuario.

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
- El único contenido que el agente puede proponer para modificar son los archivos
  existentes `indicators.ts` y `strategy.ts`, mediante inserciones, reemplazos o
  eliminaciones de código. No puede crear, borrar, renombrar ni editar ningún
  otro archivo. La generación integral de estrategias sigue fuera del MVP.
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
  enruta las solicitudes al modelo habilitado y seleccionado por el usuario;
  puede ser gratuito o tener disponibilidad limitada. «Local» describe la API de
  OpenCode disponible en la máquina; no significa que el modelo de inferencia se
  ejecute localmente. Mantener esta integración desacoplada para permitir
  alternativas futuras. No conectar el agente directamente con el proveedor del
  modelo ni asumir una clave compartida de la aplicación.
- **Memoria técnica:** SQLite con FTS5 para recuperar código, plantillas,
  especificaciones y documentación.
- **Análisis de TypeScript:** Tree-sitter para extraer estructuras y símbolos.
  No sustituye el chequeo de tipos del engine.
- **Grafo de conocimiento:** almacenar relaciones de componentes en la misma
  base de datos SQLite que FTS5 durante el MVP. Separar las bases solo si las
  mediciones justifican el coste y se define una migración.
- **Plataforma de referencia:** Linux con cgroups v2 para poder aplicar el límite
  duro de memoria. Otros sistemas operativos solo se consideran compatibles si
  ofrecen un mecanismo equivalente y se prueban; de lo contrario, se identifican
  como modo sin garantía del límite de 500 MB.

El agente debe tratar la API del engine como contrato. No debe duplicar en Rust
la validación ni asumir que el validador del engine puede enlazarse como una
librería Rust.

Los contratos de OpenCode y del engine deben tener una versión identificable.
Cada operación debe registrar las versiones compatibles usadas. Si una versión
no es compatible o no se puede determinar, el agente debe detener la operación
con efectos externos y explicar el motivo.

La autenticación y gestión de credenciales para proveedores de IA quedan fuera
de esta fase. El agente debe llamar a la API local suministrada por OpenCode, que
gestiona el acceso al modelo habilitado por el usuario. No implementar
login, captura o almacenamiento de credenciales, OAuth, gestión de claves ni
renovación de tokens; tampoco conectarse directamente a proveedores externos ni
copiar sus credenciales. Mantener una interfaz desacoplada para el cliente de la
API local de OpenCode y usar un proveedor simulado en pruebas.

### Descubrimiento y configuración de OpenCode

- La URL base de OpenCode debe ser configurable. Como valores orientativos, el
  servicio suele usar `http://127.0.0.1:49374` en Linux, macOS y WSL, y
  `http://127.0.0.1:28894` en Windows. No asumir que esos puertos son universales:
  la dirección efectiva se obtiene con `opencode service status` y debe poder
  configurarse explícitamente.
- Antes de generar, comprobar disponibilidad con `GET /api/info` y obtener el
  contrato HTTP de la instancia desde `/openapi.json`. Usar únicamente rutas y
  formatos compatibles con ese contrato; no depender de endpoints experimentales
  sin una decisión explícita de adoptarlos.
- Antes de implementar, fijar la operación exacta de generación que usará el
  agente, su esquema de petición/respuesta, cómo selecciona el modelo y cómo
  gestiona streaming, cancelación y errores. Las rutas de sesión y generación
  pueden ser experimentales en OpenCode; comprobarlo en el OpenAPI de la versión
  objetivo y no asumir compatibilidad entre versiones.
- El usuario conecta su cuenta/proveedor en OpenCode con `/connect` y elige el
  modelo con `/models`. El agente debe usar el modelo configurado allí, no
  iniciar flujos de autenticación ni cambiar de modelo o proveedor por su cuenta.
- **Big Pickle** puede documentarse como ejemplo opcional si aparece en
  `/models`; su disponibilidad gratuita y temporal puede cambiar. No es un
  requisito del agente ni se debe asumir que seguirá disponible. La inferencia
  puede ejecutarse en la nube y, por tanto, el contexto enviado sale de la
  máquina según las condiciones del proveedor conectado.
- Por defecto, aceptar solo una URL de loopback para el servicio. Una dirección
  remota requiere configuración explícita y las protecciones de autenticación,
  autorización y transporte seguro definidas en la sección de seguridad.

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

El agente solo puede proponer cambios para `indicators.ts` y `strategy.ts`.
No puede modificar la configuración del agregador ni ningún otro archivo o
recurso del workspace. Debe conservar los cambios del usuario fuera del alcance
de la solicitud.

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
«aplícalo» o «dale»—, la UI aplica la propuesta al modelo de Monaco sin pedir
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

### Contrato entre el agente y la UI

- La UI debe enviar al agente una instantánea del contenido relevante del editor,
  no solo el borrador guardado en el engine. Para cada archivo incluir: ruta
  permitida, contenido, hash SHA-256 del contenido UTF-8 exacto y versión del
  modelo de Monaco. Indicar también si el archivo tiene cambios sin guardar.
- La respuesta del agente debe ser una propuesta estructurada, con identificador,
  archivos base y hashes, resumen, diff y ediciones concretas. Cada edición debe
  especificar el rango de Monaco, el texto esperado en ese rango y el texto de
  reemplazo. El agente no debe escribir en el modelo de Monaco ni en el
  workspace por su cuenta.
- La UI debe mostrar el diff completo y aplicar todas las ediciones como una
  operación atómica solo si los hashes y las versiones base siguen coincidiendo
  y el texto esperado no cambió. Si hay una discrepancia, no aplicar ninguna
  edición: marcar la propuesta como obsoleta y pedir que se regenere o resuelva
  el conflicto.
- Tras aplicar una propuesta, la UI debe dejar los archivos pendientes de guardar
  y ofrecer deshacer. Deshacer debe restaurar exactamente el contenido anterior
  de esa operación, sin descartar cambios posteriores del usuario.
- La lista blanca de edición contiene exclusivamente `indicators.ts` y
  `strategy.ts`. Rechazar rutas absolutas, rutas fuera de esa lista y operaciones
  sobre archivos que no formen parte de la solicitud. El agente puede leer la
  configuración del agregador como contexto, pero no modificarla ni llamar a
  `PUT /workspace/aggregator`.
- El agente no debe escribir directamente en ningún archivo del workspace. La
  UI aplica las propuestas aprobadas en Monaco; guardar el borrador sigue siendo
  una acción explícita de la UI/usuario.

### Contrato de las APIs

- La definición de cada ruta, petición, respuesta, rango válido y error debe
  mantenerse en un esquema versionado (OpenAPI o equivalente) junto al engine.
  Las pruebas del agente deben comprobar sus peticiones y respuestas contra ese
  contrato; evitar mantener una segunda definición divergente en Rust.
- Documentar el origen y protocolo de la API local de OpenCode, las versiones
  compatibles, los límites y los errores de transporte. Si OpenCode no ofrece
  una respuesta estructurada compatible, el agente debe rechazarla para
  operaciones con efectos y pedir una nueva generación; no inferir llamadas a
  herramientas desde texto libre.
- Informar por separado los resultados de validación estática, ejecución aislada
  y activación. `/workspace/validate` comprueba fuentes y tipos; no demuestra que
  el componente se ejecute correctamente. La ejecución aislada y
  `/workspace/apply` tienen efectos y condiciones distintas, tal como se define
  en este contrato.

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
7. **Aplicar al editor:** solo tras una respuesta afirmativa, pedir a la UI que
   aplique atómicamente la propuesta al modelo de Monaco y lo marque como
   pendiente de guardar. Una respuesta negativa deja el editor intacto.
8. **Guardar y validar:** a petición del usuario, persistir el borrador y
   ejecutar el chequeo de tipos; usar la validación aislada cuando esté
   disponible.
9. **Aplicar al backtest:** es una operación separada; requiere confirmación
   explícita y debe informar el identificador de revisión y el resultado.

Si una etapa falla, explicar el error y mantener el backtest activo sin cambios.
Los reintentos de operaciones que puedan aplicar una revisión deben ser
idempotentes.

### Ciclo de aprobación

- Representar cada aprobación pendiente con un identificador de operación, la
  acción exacta (`editor.apply` o `backtest.activate`), el hash de la propuesta,
  su archivo o revisión base y su estado. Una aprobación solo autoriza esa acción
  y ese contenido; no autoriza guardar ni activar el backtest por implicación.
- La confirmación debe proceder del usuario mediante la UI o el canal de
  conversación asociado. El LLM no puede emitir, inventar ni reutilizar una
  aprobación.
- Una propuesta obsoleta, un cambio en el hash base, la cancelación o el reinicio
  del agente invalidan la aprobación. Tras reiniciar, el agente puede recuperar
  la propuesta para mostrarla, pero debe solicitar una aprobación nueva.
- Las aprobaciones pendientes deben tener un plazo de expiración configurable.
  Antes del primer despliegue se debe fijar y probar un valor por defecto; al
  vencer, no ejecutar la acción y solicitar una nueva revisión.
- Para activar el backtest, la confirmación debe identificar claramente la
  revisión y el efecto de cambiar el estado activo. La confirmación para editar
  el código del editor nunca cuenta como aprobación de activación.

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
  propuestas para `indicators.ts` y `strategy.ts`; no puede escribir otros
  archivos ni la configuración del agregador.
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
- En el MVP, extraer archivos comprimidos únicamente desde fuentes autorizadas,
  con límites de tamaño y cantidad de archivos; rechazar rutas de destino fuera
  del directorio de ingesta y no seguir enlaces simbólicos al indexar.
- Ejecutar cualquier código generado únicamente mediante el validador aislado
  del engine. No conceder acceso de red al código de usuario durante esa
  validación.
- Requerir aprobación antes de activar una revisión o realizar una operación
  que cambie el backtest activo.
- Limitar tamaños de entrada/salida, tiempo de ejecución, reintentos y
  concurrencia; permitir cancelar una operación.
- No exponer las APIs locales a interfaces de red no confiables. Si la topología
  requiere acceso remoto, documentar y exigir autenticación, autorización y
  transporte cifrado antes de habilitarlo.
- No guardar el contenido completo de prompts o respuestas en logs por defecto.
  Definir retención para operaciones y logs, y permitir eliminar la base de
  conocimiento local y sus datos derivados.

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
- Mantener una configuración de ejemplo versionada con límites, unidades,
  valores por defecto y rangos permitidos para cada parámetro operacional:
  memoria, tamaños de entrada y salida, contexto, timeouts por etapa y global,
  concurrencia, reintentos y expiración de aprobaciones. No desplegar con valores
  obligatorios sin definir ni aceptar silenciosamente valores fuera de rango.
- Probar cada perfil de configuración admitido. Si el sistema operativo no puede
  imponer un límite duro de memoria, el agente debe informar que ese perfil no
  garantiza el presupuesto de 500 MB; no presentarlo como límite aplicado.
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

1. El agente puede recuperar conocimiento local y generar un indicador que pasa
   la validación estática del contrato TypeScript vigente; el resultado no se
   presenta como prueba de que el indicador se ejecuta correctamente.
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
19. La UI aplica una propuesta solo si coinciden sus hashes y versiones base;
    ante un conflicto no aplica cambios parciales y permite deshacer sin descartar
    ediciones posteriores del usuario.
20. Una aprobación de `editor.apply` no activa el backtest; una aprobación de
    `backtest.activate` queda ligada al hash y la revisión exactos, y se invalida
    tras cambios o reinicio.
21. Las peticiones y respuestas del agente pasan pruebas de contrato contra el
    esquema versionado de las APIs de OpenCode y del engine.
22. Los resultados distinguen validación estática, ejecución aislada y
    activación; nunca presentan la validación estática como prueba de ejecución
    correcta.
23. La configuración de despliegue define y valida los límites y valores por
    defecto requeridos, y las pruebas verifican los perfiles de sistemas
    operativos que se declaran compatibles.
24. Las pruebas demuestran que el agente solo puede proponer cambios para
    `indicators.ts` y `strategy.ts`, y que rechaza cualquier intento de modificar
    otros archivos o la configuración del agregador.
