 EVALUAR ESTRATEGIA — flujo horizontal

Eje de velas 1m  ───────────────────────────────────────────────────────────────►
                   vela 0       vela 1       vela 2       ...       vela N
                     │            │            │                       │
                     └────────────┴────────────┴───────────────────────┘
                          Se procesa cada vela 1m en orden

Por cada vela:
[Calcular hora
 de decisión:
 cierre de 1m]
       ──► [Avanzar cursores
            1m / 30m / 1h]
                 ──► [Detectar qué
                      timeframe cerró]
                           ──► [Despachar reglas
                                según evaluateOn]
                                      │
                  ┌───────────────────┴────────────────────┐
                  │                                        │
          No hay regla activa                      Hay regla(s) activa(s)
                  │                                        │
        [Pasar a la siguiente]             [Crear snapshot disponible]
                                                   │
                                                   ├─ última vela cerrada
                                                   ├─ indicadores actual/anterior
                                                   └─ isNewCandle
                                                         │
                                                         ▼
                                              [Ejecutar regla(s)
                                               en orden, una a una]
                                                         │
                                                         ▼
                                              [¿Retorno distinto de
                                               undefined, null y false?]
                                                   │              │
                                                  No             Sí
                                                   │              │
                                         [No registrar]   [Añadir decisión
                                                   └───────► a decisions]
                                                                  │
                                                                  ▼
                                                      [Siguiente regla
                                                       o vela 1m]


JE DE VELAS 1m  ───────────────────────────────────────────────────────►

Por cada vela:
[ Cierre 1m ]
      → [ Actualizar cursores 1m / 30m / 1h ]
      → [ Detectar cierres nuevos ]
      → [ Filtrar reglas por evaluateOn ]
             ├─ Ninguna activa ───────────────────────────→ [ Siguiente vela ]
             └─ Regla(s) activa(s)
                    → [ Crear snapshot causal ]
                    → [ Ejecutar reglas en orden ]
                    → [ Revisar resultado ]
                           ├─ undefined / null / false ───→ [ No registrar ]
                           └─ Otro valor ─────────────────→ [ Añadir decisión ]
                    → [ Siguiente vela ]                                                       