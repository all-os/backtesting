1\. **Objetivo:** agente local especializado en generar indicadores de trading en TypeScript.

2\. **Lenguaje del agente:** 100% Rust.

3\. **Runtime:** Tokio para operaciones asíncronas.

4\. **Orquestación:** motor propio y ligero desarrollado en Rust.

5\. **Cerebro:** LLM remoto mediante API para razonamiento, planificación y generación de código. USA OPENCODE MDOELO GRATUITO POR AHORA.

6\. **Memoria técnica (Code RAG):** SQLite + FTS5 para almacenar y recuperar implementaciones, algoritmos, plantillas y snippets.

7\. **Análisis de código:** Tree-sitter para analizar estructuras y AST de TypeScript.

8\. **Grafo de conocimiento (Code Graph):** SQLite para gestionar dependencias, relaciones y compatibilidad entre componentes.

9\. **Generación:** producir código TypeScript reutilizando el conocimiento técnico recuperado.

10\. **Comprobación:** revisión ligera de sintaxis y tipos. El backtester externo valida el indicador.

11\. **Almacenamiento:** biblioteca creciente de indicadores y componentes reutilizables.

12\. **Memoria máxima:** 500 MB de RAM para todo el agente, incluyendo base de datos, caché y procesos auxiliares.

13\. **Restricciones:** sin LLM local, sin backtester integrado, sin simulación de mercado y sin bases de datos pesadas.

14\. **Flujo de trabajo:** solicitud → planificación → recuperación de conocimiento → generación TypeScript → comprobación básica → entrega al backtester.

**Concepto central:** un agente generador de código especializado, construido completamente en Rust, con inteligencia remota y conocimiento técnico local estructurado.