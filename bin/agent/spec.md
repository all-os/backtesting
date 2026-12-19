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

## 2. Alcance y entregas

### MVP

- Generar y modificar **indicadores TypeScript** compatibles con el contrato
  actual del engine.
- Consultar el conocimiento local antes de generar código.
- Guardar cambios como borrador, validarlos y mostrar al usuario el resultado.
- Aplicar una revisión únicamente después de recibir confirmación explícita.
- Integrarse con el engine mediante una API; no automatizar clics ni modificar
  archivos arbitrarios de la UI.

### Evolución posterior

1. Generación y edición de estrategias, después de definir sus requisitos de
   validación y aprobación.
2. Controles de backtest adicionales, expuestos por una API con operaciones y
   permisos explícitos.
3. Automatización de UI solo si no existe una API adecuada y se especifica cómo
   evitar acciones accidentales.

## 3. Tecnología y arquitectura

- **Implementación del agente:** Rust.
- **Asincronía:** Tokio para llamadas de red, acceso a archivos y otras tareas
  concurrentes.
- **Orquestación:** motor ligero propio en Rust, responsable del flujo, permisos,
  límites, cancelación y registro de resultados.
- **LLM:** integración inicial con la API local de OpenCode y el modelo gratuito
  que tenga configurado el usuario. Mantener proveedor y modelo configurables
  para permitir alternativas futuras. La instancia y la configuración de
  OpenCode son específicas del usuario; no se presupone una clave compartida de
  la aplicación.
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
de esta fase. El agente debe usar la instancia local de OpenCode ya configurada
por el usuario y no implementar login, captura o almacenamiento de credenciales,
OAuth, gestión de claves ni renovación de tokens. No debe conectarse directamente
a proveedores externos ni copiar sus credenciales: OpenCode gestiona esa
configuración. Mantener una interfaz desacoplada para el cliente LLM y usar un
proveedor simulado en pruebas.

## 4. Integración con el backtester

El engine ya ofrece estas rutas de workspace en
`bin/engine/src/workspace/server.ts`:

- `GET /workspace/files`: devuelve borradores de indicadores, estrategia y
  configuración del agregador.
- `PUT /workspace/files/indicators` y `PUT /workspace/files/strategy`: guardan
  código de borrador.
- `PUT /workspace/aggregator`: guarda los timeframes del agregador.
- `POST /workspace/validate`: comprueba fuentes y tipos de TypeScript; **no**
  ejecuta el componente generado en el sandbox.
- `POST /workspace/apply`: valida y aplica una revisión al backtest activo.
  Puede cambiar el estado activo, por lo que requiere confirmación del usuario.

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

## 5. Flujo de trabajo

1. **Interpretar:** determinar si la solicitud está dentro del alcance y
   aclarar requisitos ambiguos que afecten el código.
2. **Comprobar límites:** verificar permisos, tamaño de entrada, memoria,
   límites del proveedor y estado del workspace antes de actuar.
3. **Recuperar conocimiento:** buscar implementaciones y especificaciones
   relevantes, incluyendo las versiones compatibles del engine y de las
   librerías.
4. **Planificar:** resumir qué va a crear o cambiar y qué archivos afectará.
5. **Generar:** producir TypeScript que respete los contratos, tipos y
   convenciones del engine.
6. **Guardar como borrador:** nunca activar código automáticamente.
7. **Validar:** ejecutar el chequeo de tipos del engine y, cuando esté
   disponible, la validación aislada en sandbox.
8. **Presentar:** mostrar el diff, los resultados y cualquier limitación o
   advertencia.
9. **Aplicar:** solicitar confirmación explícita y luego usar la operación de
   aplicación del engine. Informar el identificador de revisión y el resultado.

Si una etapa falla, explicar el error y mantener el backtest activo sin cambios.
Los reintentos de operaciones que puedan aplicar una revisión deben ser
idempotentes.

## 6. Conocimiento y librerías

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
- Analizar e indexar dependencias no equivale a confiar en ellas: no ejecutar
  código de librerías durante la ingesta. Solo usar dependencias disponibles y
  aprobadas por el engine.
- Evitar duplicados, limitar el tamaño de los documentos indexados y permitir
  eliminar o reconstruir el índice.

## 7. Seguridad, privacidad y permisos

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

## 8. Requisitos de calidad para indicadores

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

## 9. Recursos y operación

- **Memoria máxima:** 500 MB para el proceso del agente y sus auxiliares que
  formen parte de su grupo de recursos. Medir el máximo de memoria residente
  bajo carga, incluidas las operaciones de indexación y validación que le
  correspondan.
- El límite de memoria del agente no modifica los límites aislados del
  validador del engine. Documentar y probar ambos límites por separado y en
  conjunto en el entorno de despliegue.
- Definir límites configurables para tamaño de la base local, caché, tamaño de
  solicitud, duración de llamadas al LLM y concurrencia.
- La indisponibilidad del proveedor remoto no debe corromper borradores ni
  impedir consultar el conocimiento local.
- Registrar operaciones, duración, versión del engine/proveedor y errores sin
  almacenar secretos ni contenido privado innecesario.

## 10. Criterios de aceptación del MVP

1. El agente puede recuperar conocimiento local y generar un indicador que
   compile con el contrato TypeScript vigente.
2. Puede guardar cambios como borrador sin activar el backtest.
3. Presenta errores de validación de forma comprensible y no aplica código que
   no haya superado las comprobaciones requeridas.
4. Solo aplica una revisión después de una confirmación explícita del usuario.
5. Un error, timeout o cancelación no activa una revisión parcialmente validada.
6. Detecta cambios concurrentes del borrador y evita sobrescribirlos en
   silencio.
7. No ejecuta código generado fuera del sandbox ni envía secretos al proveedor.
8. Una prueba de carga demuestra que el proceso del agente se mantiene dentro
   del límite de 500 MB definido para su grupo de recursos.
9. La documentación identifica qué validaciones son estáticas y cuáles se
   ejecutan en sandbox, sin presentarlas como garantía de rentabilidad.
