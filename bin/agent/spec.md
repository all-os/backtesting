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
backtester mediante instrucciones en lenguaje natural. El proveedor de inferencia
depende del perfil de despliegue: OpenRouter con DeepSeek para desarrollo y
pruebas manuales de desarrollador; un mock local de la futura API empresarial
para pruebas de integración. La integración real de producción queda pendiente
de recibir su contrato. Cuando se habilite, la inferencia será remota; el agente y
su memoria técnica se ejecutan en el VPS o PC del usuario.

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
- El modelo DeepSeek configurado en OpenRouter debe evaluarse con solicitudes
  multilingües. Si una petición no se entiende, el agente debe reconocerlo y
  pedir que se reformule, en vez de adivinar una acción.

## 3. Alcance y entregas

### MVP

- Generar y modificar **indicadores TypeScript** compatibles con el contrato
  actual del engine.
- El único contenido que el agente puede proponer para modificar son los archivos
  existentes `indicators.ts` y `strategy.ts`, mediante inserciones, reemplazos o
  eliminaciones de código. No puede crear, borrar, renombrar ni editar ningún
  otro archivo. En `strategy.ts` solo puede realizar cambios puntuales solicitados
  explícitamente sobre una estrategia existente; crear o reescribir una estrategia
  completa y cambiar su lógica de trading por iniciativa propia queda fuera del
  MVP. Crear un indicador no autoriza por sí solo cambios en `strategy.ts`.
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
- **LLM:** cliente desacoplado del proveedor, con un perfil de proveedor fijado
  por la configuración confiable del despliegue. Desarrollo y pruebas de
  desarrollador usan OpenRouter con DeepSeek; el perfil de producción usa
  temporalmente un mock local del adaptador de la futura API empresarial, sin
  llamadas de red. El mock es solo para pruebas y no se presenta como generación
  real. El agente no cambia de perfil ni proveedor automáticamente, ni permite
  que una solicitud del usuario o una respuesta del LLM cambie el perfil.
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

Los contratos del proveedor activo, de la UI y del engine deben tener versiones
identificables. Cada operación debe registrar el perfil, proveedor, identificador
de modelo o despliegue y versiones de contrato usadas, sin registrar secretos ni
contenido privado innecesario. Si no se puede confirmar la configuración
requerida, el agente debe detener la generación o cualquier operación con efectos
externos y explicar el motivo.

Las credenciales de cualquier proveedor se obtienen del entorno seguro de
ejecución o del gestor de secretos aprobado; nunca se solicitan en el chat, se
incluyen en prompts, se escriben en archivos, se indexan ni se registran en logs.
`OPENROUTER_API_KEY` solo se usa en desarrollo y pruebas de desarrollador. En
producción, el agente no debe leerla ni enviar solicitudes a OpenRouter. No
implementar login, OAuth ni almacenamiento o renovación de credenciales en el
agente. Usar proveedores simulados en pruebas automatizadas.

### Perfil de desarrollo y pruebas con OpenRouter

- Endpoint: `https://openrouter.ai/api/v1/chat/completions`.
- Modelo predeterminado: `deepseek/deepseek-v4.1-flash-1214`, como en
  `bin/agent/test.py`. Permitir sustituirlo mediante `OPENROUTER_MODEL`, sin
  cambiar de modelo o proveedor automáticamente dentro de este perfil.
- Timeout predeterminado: 120 segundos, configurable mediante
  `OPENROUTER_TIMEOUT`.
- Enviar la clave como `Authorization: Bearer ...` y usar los encabezados
  `HTTP-Referer` y `X-Title` definidos por el cliente de referencia.
- `bin/agent/test.py` sirve como prueba manual de conectividad y referencia de
  petición/respuesta; el agente Rust debe realizar las llamadas HTTP directamente
  con Tokio, no lanzar el script como subproceso por cada solicitud.
- Validar la respuesta JSON y el contenido del mensaje antes de usarlo. El modelo
  no puede invocar herramientas ni endpoints; el orquestador valida propuestas
  estructuradas y ejecuta únicamente operaciones permitidas.
- Usar datos sintéticos o no sensibles en pruebas de desarrollador. No llamar a
  OpenRouter si falta la clave, vence el timeout o el servicio falla. Informar el
  error y mantener disponibles las funciones locales; no usar otro proveedor ni
  modelo como fallback.

### Perfil provisional de producción: mock de la API empresarial

- Implementar `CompanyApiMock` detrás de la misma interfaz interna prevista para
  el cliente empresarial. Debe ser local, determinista, no usar credenciales ni
  realizar conexiones de red; sus respuestas de fixture deben identificarse
  claramente como simuladas.
- El contrato de la interfaz mock y sus fixtures versionados viven en
  `bin/agent/contracts/company-provider/v1/`. `success.json` es una respuesta
  simulada de propuesta, `transient-error.json` y `permanent-error.json` prueban
  la clasificación de errores y `malformed.json` debe rechazarse por esquema.
- El perfil `production_mock` tiene la generación deshabilitada para uso normal.
  Solo las pruebas pueden inyectar una fixture concreta; el selector de fixture
  pertenece al harness de pruebas y nunca se acepta desde el mensaje del usuario
  ni desde una respuesta del modelo.
- La interfaz común acepta una solicitud versionada con `request_id`, perfil,
  idioma, contexto limitado y contrato de salida solicitado. Devuelve una
  respuesta versionada con `provider_id`, `model_id`, contenido JSON validable o
  un error tipado. El mock ofrece fixtures fijos para propuesta válida,
  respuesta malformada, error transitorio y error permanente; no genera texto
  libre ni inventa una propuesta fuera de los fixtures.
- En el MVP, no afirmar que producción tiene generación IA real ni enviar código,
  datos o resultados a un servicio externo desde este perfil. Si el mock no puede
  satisfacer una operación, devolver “generación real no configurada” y no usar
  OpenRouter como fallback.
- La integración real queda bloqueada hasta recibir y versionar de la empresa el
  endpoint HTTPS, modelo/despliegue, autenticación, fuente de credenciales,
  encabezados, esquemas de petición/respuesta, límites, timeouts, errores y
  condiciones de privacidad/retención. No inferir esos datos desde OpenRouter.
- Al incorporar la integración real, debe reemplazar al mock solo en el perfil
  de producción, validar sus respuestas contra el contrato empresarial y pasar
  pruebas específicas. El modelo no puede invocar herramientas ni endpoints; el
  orquestador ejecuta únicamente operaciones permitidas.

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

- `GET /workspace/files`: devuelve borradores, `workspace_revision`, hashes por
  archivo y un ETag fuerte entre comillas.
- `PUT /workspace/files/indicators`, `PUT /workspace/files/strategy` y
  `PUT /workspace/aggregator`: requieren `If-Match` con el ETag vigente y
  rechazan revisiones obsoletas con `409`.
- `PUT /workspace/files`: guarda cambios de varios archivos y, opcionalmente,
  del agregador como un lote transaccional con `expected_revision`.
- `POST /workspace/validate` recibe `expected_revision`, valida una instantánea
  exacta y devuelve `validated_revision`; comprueba fuentes y tipos de TypeScript,
  pero **no** ejecuta el componente generado en el sandbox.
- `POST /workspace/apply` requiere `expected_revision`, vuelve a comprobar la
  revisión antes de activar y puede cambiar el estado activo; requiere
  confirmación explícita del usuario.
- Las rutas mutables devuelven `428` cuando falta el `If-Match` requerido,
  `409` para una revisión obsoleta y `413` si el contenido supera los límites.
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
- «batch P%» / «lote P%»: interpretar P como porcentaje del máximo de la UI
  (100% = 1000 velas) y establecer el tamaño resultante.

La instrucción explícita autoriza estas acciones reversibles y no requiere
confirmación adicional. Para `prev` y `next`, usar un UUID como clave de
idempotencia; si hay timeout, reintentar con la misma clave. Si la reproducción
está activa al navegar, pausarla primero. No cambiar speed ni batch salvo que el
usuario lo solicite. Validar `speed` en el rango 1–100 y `batch_size` en el rango
1–100000; no ajustar silenciosamente valores fuera de rango.

El intérprete local puede corregir una errata de un carácter en verbos largos
de control (incluida una transposición adyacente) si el resto del comando
identifica inequívocamente un control y su valor. Si detecta una petición de
reproducción incompleta o ambigua, debe pedir aclaración y no enviarla al
generador de indicadores.

Para una petición que contiene términos de reproducción pero no se pudo resolver
localmente, el perfil `development` puede usar el modelo configurado para
clasificarla, únicamente si existe consentimiento explícito para `user_message`.
El clasificador recibe solo el mensaje y el locale; no recibe código, mercado,
resultados ni herramientas. Debe devolver una intención JSON cerrada con acción,
valor, unidad y confianza. Solo se ejecutan acciones permitidas con confianza
de al menos 0.85 y valores dentro de rango. Sin consentimiento, con salida
inválida o con baja confianza, se pide aclaración localmente. Nunca se deriva
una petición de reproducción al generador de indicadores.

Comprobar la respuesta de Master antes de afirmar que una acción tuvo éxito.
Master puede rechazar `play` si no hay una siguiente vela o si Finish está en
ejecución; las operaciones de cursor también pueden rechazarse durante Finish o
un replay. En esos casos, informar el motivo y no afirmar que el estado cambió.
No simular clics.

Las rutas de borrador son compartidas. El engine serializa lecturas/escrituras y
usa control optimista de revisiones; si la revisión base no coincide, devuelve
`409` sin escribir. Las escrituras por lote usan staging y recuperación tras
reinicio. El agente no debe sobrescribir cambios ajenos sin detectarlo y avisar.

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

En `strategy.ts`, el agente solo puede hacer una modificación acotada cuando el
usuario la solicita explícitamente y sobre una estrategia existente. No puede
generar una estrategia completa, reemplazar la existente ni inferir o cambiar
reglas de trading a partir de una solicitud de indicador.

Se consideran cambios puntuales permitidos: corregir un error de tipos sin
cambiar semántica; conectar o desconectar un indicador nombrado por el usuario;
o cambiar un parámetro o regla de entrada/salida que el usuario haya especificado
explícitamente. La propuesta debe preservar el resto del archivo y su formato
cuando sea posible. Si el cambio pedido no identifica suficientemente el
parámetro, indicador o regla, el agente debe aclararlo antes de generar.

Para una edición solicitada de `strategy.ts`, la UI usa el mismo flujo de
propuesta: resumen del efecto, vista previa, diff completo en **Code** y la
pregunta «¿Quieres que lo aplique?» en el idioma detectado. Una respuesta
afirmativa aplica solo el diff aprobado al modelo de Monaco; no guarda ni activa
la estrategia. Una respuesta negativa o ambigua no modifica el editor.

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

- La comunicación agente–UI usa HTTP JSON versión 1, mediante el proxy local de
  la UI al agente. El agente escucha solo en `127.0.0.1`; el proxy permite
  únicamente el origen UI configurado y usa un token aleatorio de sesión en
  `Authorization: Bearer`. El token se entrega por el launcher local, vive solo
  en memoria, no se registra ni persiste, y no se aceptan CORS comodín ni
  conexiones remotas directas.
- En desarrollo, el proxy Vite lee `AGENT_URL` (por defecto
  `http://127.0.0.1:3200`) y `AGENT_SESSION_TOKEN`; la misma configuración debe
  entregarse al agente desde el launcher. En despliegues no-Vite, un proxy de
  origen local debe aplicar las mismas reglas y nunca exponer el listener del
  agente directamente a la red.
- El `session_id` es un UUID creado por la UI y queda ligado al token de sesión.
  Toda operación queda asociada a esa sesión; consultar, cancelar o aprobar una
  operación de otra sesión devuelve `404` y no revela si existe.
- Publicar y mantener los esquemas JSON versionados bajo
  `bin/agent/contracts/ui/v1/`. Las rutas mínimas son:
  - `POST /agent/v1/operations`: recibe `protocol_version`, `session_id`,
    `request_id` (UUID idempotente), `locale`, `message` y, si aplica,
    `editor_snapshot` con `workspace_revision` y archivos
    `{path, content, sha256, monaco_version, dirty}`. Responde `202` con
    `{protocol_version, operation_id, status: "queued"}`. Repetir un
    `request_id` de la misma sesión devuelve la operación original.
  - `GET /agent/v1/operations/{operation_id}`: devuelve estado (`queued`,
    `running`, `awaiting_user`, `completed`, `failed`, `cancelled` o `expired`),
    `stage`, `progress`, `deadline`, y exactamente uno de `result` o `error`
    cuando la operación termina. `error` contiene `code`, `message` localizado
    y `retryable`; `result` contiene la propuesta versionada o el resultado
    estructurado.
  - `POST /agent/v1/operations/{operation_id}/cancel`: cancela la operación
    autenticada; devuelve el estado final o `409` si ya terminó.
  - `POST /agent/v1/operations/{operation_id}/approval`: recibe decisión
    explícita (`approve` o `reject`), `action`, `proposal_id`,
    `proposal_sha256` y `base_revision`. Rechaza aprobaciones vencidas, ya usadas,
    obsoletas o no asociadas a esa operación.
- Todas las peticiones y respuestas incluyen `protocol_version`; una versión
  incompatible, cualquier campo desconocido o cuerpo inválido se
  rechaza sin efectos. El contrato define límites de cuerpo, códigos HTTP (400
  inválida, 401 sin token, 404 recurso no visible para la sesión, 409 conflicto,
  413 cuerpo excesivo y 429 capacidad excedida), errores, idempotencia de
  `request_id` y plazos. El token identifica la sesión, pero no sustituye la
  confirmación explícita de cada acción protegida.
- La UI debe enviar al agente una instantánea del contenido relevante del editor,
  no solo el borrador guardado en el engine. Para cada archivo incluir: ruta
  permitida, contenido, hash SHA-256 del contenido UTF-8 exacto y versión del
  modelo de Monaco. Indicar también si el archivo tiene cambios sin guardar.
- La respuesta del agente debe ser una propuesta estructurada, con identificador,
  archivos base y hashes, resumen, diff y ediciones concretas. Cada edición debe
  especificar el rango de Monaco, el texto esperado en ese rango y el texto de
  reemplazo. Los rangos deben usar líneas y columnas de Monaco (base 1, fin
  exclusivo y columnas contadas en unidades UTF-16); el esquema debe definir
  cómo se representan inserciones, finales de línea y varias ediciones
  coincidentes. El agente no debe escribir en el modelo de Monaco ni en el
  workspace por su cuenta.
- Calcular `proposal_sha256` como SHA-256 del JSON UTF-8 canónico de la propuesta
  sin el campo `proposal_sha256`, con claves ordenadas lexicográficamente, sin
  espacios insignificantes y con los mismos valores/codificación que se envían a
  la UI. Rechazar ediciones solapadas o duplicadas en un mismo archivo antes de
  mostrarlas o aplicarlas.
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
- Los resultados de validación deben identificar el hash y la revisión exactos
  que se comprobaron. Como `/workspace/validate` valida el borrador guardado, la
  UI debe, ante una acción explícita de guardar y validar, persistir la
  instantánea exacta del editor y validar esa revisión. Si el engine no puede
  garantizarlo, debe añadirse una operación de validación de instantánea o
  revisión, sin efectos secundarios. Nunca presentar como validado contenido
  distinto del que se comprobó.

### Contrato de las APIs

- La definición de cada ruta, petición, respuesta, rango válido y error se
  mantiene en `bin/engine/src/workspace/openapi.json`, versionado junto al
  engine. El protocolo agente–UI se mantiene en
  `bin/agent/contracts/ui/v1/openapi.json`.
  Las pruebas del agente deben comprobar sus peticiones y respuestas contra ese
  contrato; evitar mantener una segunda definición divergente en Rust.
- `GET /workspace/files` debe devolver una `workspace_revision` determinista:
  SHA-256 de la serialización JSON canónica del array ordenado
  `[["aggregator.json", aggregator_sha256], ["indicators.ts", indicators_sha256],
  ["strategy.ts", strategy_sha256]]`. También devuelve el hash de cada recurso.
  Los `PUT` individuales requieren
   `If-Match: "<workspace_revision>"`; sin ese encabezado responden `428`.
   Para guardar más de un archivo se añade
  `PUT /workspace/files` con `expected_revision`, los contenidos a guardar y,
  opcionalmente, la configuración del agregador. El engine compara la revisión y
  persiste el lote atómicamente. `PUT /workspace/aggregator` también requiere
  `If-Match`. Un conflicto devuelve `409` sin escrituras parciales; una respuesta
  exitosa devuelve la nueva revisión y hashes.
- `POST /workspace/validate` recibe `expected_revision`. Bajo bloqueo, el engine
  comprueba esa revisión y captura una instantánea inmutable antes de validar;
  devuelve `validated_revision`, `valid` y errores estructurados. Si la revisión
  no coincide, responde `409`. `/workspace/apply` requiere la revisión/hash
  aprobados en `expected_revision` y los rechaza si el borrador cambió. Antes de
  activar, el engine vuelve a comprobar la revisión y no activa una aprobación
  obsoleta. La UI nunca sobrescribe cambios concurrentes silenciosamente.
- Documentar y versionar por separado el contrato de OpenRouter (solo desarrollo
  y pruebas manuales) y el contrato local de `CompanyApiMock` (sin red, fixtures
  deterministas en `bin/agent/contracts/company-provider/v1/`). La especificación
  del futuro contrato empresarial queda como pendiente hasta que la empresa la
  proporcione. Rechazar respuestas malformadas o incompatibles; no inferir
  llamadas a herramientas desde texto libre.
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
- El código fuente, los datos de mercado y los resultados privados solo se envían
  a un proveedor remoto cuando el usuario haya habilitado explícitamente la
  generación remota. El consentimiento se guarda por workspace y proveedor,
  queda deshabilitado por defecto y puede revocarse en cualquier momento. Cambiar
  proveedor/modelo o empezar a enviar una nueva categoría de datos invalida el
  consentimiento anterior. Antes de cada operación remota, la UI identifica el
  proveedor y los tipos de datos que se enviarán; revocar bloquea nuevas llamadas
  y cancela las que aún no se hayan enviado. La UI informa si una solicitud ya
  enviada no puede retirarse. En desarrollo/pruebas manuales, usar solo datos
  sintéticos o no sensibles. `CompanyApiMock` debe identificarse como simulado y
  no requiere consentimiento para envío remoto porque no transmite datos fuera
  del proceso.
- La clave `OPENROUTER_API_KEY` pertenece al usuario y nunca se incluye en
  prompts, archivos indexados, estado persistido o logs. No introducir claves
  compartidas ni guardar secretos en esta fase.
- Si OpenRouter no está disponible, falta su configuración o credencial, o el
  modelo configurado no se puede usar, el agente debe abstenerse de llamarlo y
  comunicar que la generación no está disponible. `CompanyApiMock` nunca debe
  hacer llamadas de red. Ningún perfil cambia de proveedor o modelo ni habilita
  el envío de datos implícitamente.
- Tratar respuestas del LLM, archivos indexados y dependencias como entradas no
  confiables. No ejecutar comandos arbitrarios sugeridos por el modelo.
- Permitir salida de red del agente únicamente al endpoint HTTPS de OpenRouter
  en el perfil de desarrollo/pruebas manuales y a los servicios locales
  autorizados del engine. El mock de producción no tiene salida de red. Al
  integrar el proveedor empresarial, su endpoint debe añadirse explícitamente a
  la lista permitida. El código de usuario ejecutado en el validador aislado no
  obtiene acceso de red.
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
  Retener metadatos de operación y logs por un máximo de 30 días; no registrar
  prompts ni respuestas completos. Permitir borrar los metadatos antes de ese
  plazo y eliminar la base de conocimiento y sus derivados a petición del usuario.
- Versionar el esquema SQLite con `PRAGMA user_version`. Aplicar migraciones
  secuenciales guardadas en `bin/agent/migrations/` y transaccionales al inicio;
  la versión 1 está en `0001_initial.sql`. Crear cualquier copia temporal con la
  API de backup de SQLite (incluido WAL), permisos `0600`, y eliminarla al
  confirmar el éxito. Si una migración falla, hacer rollback/restaurar la última
  base válida y detener el inicio; si la base tiene una versión más nueva que el
  binario, no degradarla ni sobrescribirla. El índice de conocimiento es derivado
  y debe poder reconstruirse desde sus fuentes canónicas.
- La base no debe guardar prompts ni respuestas completos en la tabla de
  operaciones: conserva solo hash de la solicitud, etapa, estado, versiones,
  referencias a resultados y errores saneados. Los resultados privados necesarios
  para recuperar una propuesta se guardan localmente y caducan con la operación.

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
- La inferencia del proveedor remoto activo no se contabiliza como memoria del
  agente; sí cuentan sus buffers y conexiones HTTP locales. El validador del
  engine es un proceso/servicio separado, con límites propios. Medir también el
  consumo del validador y del host para no ocultar presión de memoria en el VPS/PC.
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
- La configuración de ejemplo debe enumerar cada parámetro con nombre, tipo,
  unidad, valor por defecto, mínimo, máximo y perfil al que aplica. Si un valor
  requerido no está definido o no valida, el perfil correspondiente no puede
  iniciar operaciones.
- Valores iniciales del MVP para `bin/agent/config.example.toml`:

  | Parámetro | Predeterminado | Rango permitido | Perfil |
  | --- | ---: | ---: | --- |
  | `memory_max_bytes` | 500 000 000 | fijo | Todos |
  | `memory_high_bytes` | 400 000 000 | 300 000 000–450 000 000 | Linux/cgroups |
  | `sqlite_cache_bytes` | 16 777 216 | 4 194 304–67 108 864 | Todos |
  | `knowledge_db_max_bytes` | 1 073 741 824 | 67 108 864–10 737 418 240 | Todos |
  | `max_source_bytes_per_file` | 262 144 | fijo; debe coincidir con engine | Todos |
  | `max_user_message_bytes` | 16 384 | 1 024–65 536 | Todos |
  | `max_provider_response_bytes` | 262 144 | 16 384–1 048 576 | Proveedor remoto |
  | `max_retrieved_fragments` | 8 | 1–32 | Todos |
  | `max_fragment_bytes` | 8 192 | 1 024–32 768 | Todos |
  | `max_context_tokens` | 16 000 | 1 024–32 000, limitado por proveedor | OpenRouter |
  | `max_output_tokens` | 4 096 | 256–8 192, limitado por proveedor | OpenRouter |
  | `max_concurrent_heavy_operations` | 1 | fijo en el MVP | Todos |
  | `max_queued_operations` | 4 | 1–16 | Todos |
  | `operation_timeout_seconds` | 180 | 30–600 | Todos |
  | `knowledge_timeout_seconds` | 5 | 1–30 | Todos |
  | `provider_timeout_seconds` | 120 | 10–180 | OpenRouter |
  | `static_validation_timeout_seconds` | 30 | 5–120 | Engine |
  | `isolated_validation_timeout_seconds` | 60 | 10–300 | Engine |
  | `approval_ttl_seconds` | 600 | 60–3 600 | Todos |
  | `max_transient_retries` | 2 | fijo | Todos |

  Los límites de tokens aplican solo a proveedores que los admiten; el adaptador
  rechaza valores que excedan su contrato, sin reducirlos silenciosamente.
  `CompanyApiMock` no consume cuota ni realiza llamadas remotas. Un cambio de
  estos valores por defecto requiere actualizar las pruebas de carga, límites y
  expiración correspondientes.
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
- Degradarse de forma controlada: si el proveedor remoto del perfil activo no
  está disponible, mantener la consulta del conocimiento local y explicar que la
  generación no está disponible, sin cambiar de proveedor implícitamente.
- Probar la estabilidad ante timeouts, cancelaciones, indisponibilidad de
  servicios, errores de almacenamiento y cambios concurrentes; verificar que no
  haya corrupción, tareas huérfanas ni cambios parciales en el backtest.

## 11. Criterios de aceptación del MVP

1. En el perfil de desarrollo, el agente puede recuperar conocimiento local y,
   con OpenRouter habilitado, generar un indicador que pasa la validación
   estática del contrato TypeScript vigente; el resultado no se presenta como
   prueba de que el indicador se ejecuta correctamente. `CompanyApiMock` se usa
   solo para probar la integración y nunca se presenta como generación real.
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
11. Pruebas de carga de generación simulada, indexación y recuperación demuestran
     que el grupo de recursos del agente no supera 500 MB; el validador se mide y
     limita por separado, y la inferencia remota no se contabiliza como memoria
     local. Las pruebas de carga no envían prompts a OpenRouter.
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
    controlada cuando OpenRouter o el engine no están disponibles.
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
    esquema versionado del proveedor correspondiente al perfil y del contrato
    del engine.
22. Los resultados distinguen validación estática, ejecución aislada y
    activación; nunca presentan la validación estática como prueba de ejecución
    correcta.
23. La configuración de despliegue define y valida los límites y valores por
    defecto requeridos, y las pruebas verifican los perfiles de sistemas
    operativos que se declaran compatibles.
24. Las pruebas demuestran que el agente solo puede proponer cambios para
    `indicators.ts` y `strategy.ts`, y que rechaza cualquier intento de modificar
    otros archivos o la configuración del agregador.
25. Las pruebas demuestran que OpenRouter solo se usa en desarrollo/pruebas
    manuales y que el perfil provisional de producción usa únicamente
    `CompanyApiMock`, sin llamadas de red ni fallback. La UI identifica el
    resultado como simulado; la integración empresarial real permanece
    deshabilitada hasta que su contrato esté disponible.
26. La generación remota está deshabilitada hasta que el usuario la habilite
    explícitamente. Antes de cada operación, la UI identifica el proveedor activo
    y los tipos de datos que se enviarán; las pruebas verifican que el agente
    envía solo el contexto mínimo.
27. Las peticiones, respuestas, estados, errores y cancelaciones del protocolo
    agente–UI validan contra su esquema versionado. Una versión incompatible o
    una edición con rangos, hash o texto esperado incorrectos se rechaza sin
    cambios parciales.
28. Guardar y validar comprueba la misma revisión/hash del editor. Una escritura
    concurrente basada en una revisión obsoleta se rechaza, y el agente no afirma
    que se validó contenido diferente.
29. Las pruebas cubren `prev`, `next`, `play`, `pause`, `speed` y `batch`,
    incluyendo rangos inválidos, rechazos de Master, pausado antes de navegar y
    reintentos idempotentes tras timeout.
30. Las pruebas demuestran que una solicitud para crear un indicador no modifica
    `strategy.ts`; los cambios de estrategia solo se proponen ante una petición
    explícita y puntual, nunca como generación o reemplazo integral.
35. Los fixtures de `CompanyApiMock` cubren propuesta válida, respuesta
    malformada, error transitorio y permanente; el mock nunca realiza solicitudes
    de red y la UI etiqueta todas sus respuestas como simuladas.
36. Las ediciones de `strategy.ts` se limitan a las categorías permitidas y
    conservan el código no relacionado; las solicitudes insuficientemente
    específicas piden aclaración.
37. Las pruebas verifican la retención máxima de 30 días, el borrado anticipado,
    la migración SQLite con rollback ante fallo y el rechazo de una base de datos
    con versión más nueva.
31. Pruebas UI–agente validan rutas, campos, estados, autorización por token,
    cancelación, expiración e incompatibilidad de versión contra los esquemas
    JSON de `bin/agent/contracts/ui/v1/`.
32. Pruebas de consentimiento verifican que está deshabilitado por defecto, que
    queda ligado a workspace/proveedor/categorías de datos y que revocarlo bloquea
    nuevas llamadas remotas.
33. Pruebas del engine verifican el control de revisión, guardado atómico por
    lote, respuesta `409` ante conflictos y que validar/aplicar solo afectan la
    revisión exacta solicitada.
34. La configuración de ejemplo contiene los valores iniciales de la tabla,
    valida tipos y rangos, y el arranque falla explícitamente ante valores
    ausentes, incompatibles o fuera de rango.
