Agente que tiene la funcion de ayudar al usuario a realizar los backtesting en la /ui.

El agente es local en el VPS/PC donde corre el backtest pero usa una API externa para la IA( ACTUALMENTE MODELO FREE DE OPENCODE )

El agente tiene la habilidad de controlar los botones del backtest (llamando a las funciones respectivas en /ui).

El agente tiene la habilidad de editar el codigo del /ui editor para crear indicadores y strategias, validarlas y aplicarlas.

El agente tiene un nucleo de conocimiento: codigo .ts ( implementaciones de indicadores ya hechos), y archivos de texto.md. ( especificaciones sobre indicadores custom)

El agente tiene limites y consulta sus limites antes de actuar.

El agente usa maximo 500mb de RAM.

El agente conoce directamente el codigo de /engine para su base de conocmiento. y se adapta a los cambios futuros del codigo de /engine

Debido a que el agente genera codigo para el /ui editor puede reutilizar el validador de /engine.

El agente cuenta con la libreria ta-lib en /library por default para indicadores basicos. Pero puede aceptar otras librerias que se coloquen en la carpeta /library. Tendra que analizar su codigo.


1\. **Objetivo:** agente local especializado en generar indicadores de trading en TypeScript.

2\. **Lenguaje del agente:** 100% Rust.

3\. **Runtime:** Tokio para operaciones asíncronas.

4\. **Orquestación:** motor propio y ligero desarrollado en Rust.

5\. **Cerebro:** LLM remoto mediante API para razonamiento, planificación y generación de código. USA OPENCODE MDOELO GRATUITO POR AHORA.

6\. **Memoria técnica (Code RAG):** SQLite + FTS5 para almacenar y recuperar implementaciones, algoritmos, plantillas y snippets.

7\. **Análisis de código:** Tree-sitter para analizar estructuras y AST de TypeScript.

8\. **Grafo de conocimiento (Code Graph):** SQLite para gestionar dependencias, relaciones y compatibilidad entre componentes.

9\. **Generación:** producir código TypeScript reutilizando el conocimiento técnico recuperado.

10\. **Comprobación:** revisión ligera de sintaxis y tipos. El backtester valida el indicador.

11\. **Almacenamiento:** biblioteca creciente de indicadores y componentes reutilizables.

12\. **Memoria máxima:** 500 MB de RAM para todo el agente, incluyendo base de datos, caché y procesos auxiliares.


14\. **Flujo de trabajo:** solicitud → planificación → recuperación de conocimiento → generación TypeScript → comprobación básica → entrega al usuario backtester.

**Concepto central:** un agente generador de código especializado, construido completamente en Rust, con inteligencia remota y conocimiento técnico local estructurado.