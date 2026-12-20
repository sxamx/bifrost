# Backlog de UI — Bifrost Panel

Registro vivo de tareas pendientes de interfaz (`panel/`) y decisiones de producto en espera.

### #142 · Memoria del Playground (prioridad alta)

#### #155 · Actividad de herramientas del bloc

- **#163.** Los eventos también pueden incluir `editar_nota` o `borrar_nota`, con los mismos estados `success` y `error`. Ambas herramientas operan sobre una nota existente por clave exacta. Añadir estos nombres al normalizador y a los grupos de actividad del panel para mostrarlos en la respuesta y al reabrir el chat.

- La respuesta JSON de `POST /api/playground/chat` incluye `notebookToolActivity` cuando se invocó una herramienta habilitada. Al recargar desde `GET /api/playground/chats/:id`, la lista está en `messages[].metrics.notebookToolActivity` del mensaje del asistente. Si falla la generación después de una operación, se conserva en las métricas del mensaje de error del historial.
- Cada evento tiene `{ tool: 'buscar_notas' | 'leer_bloc' | 'guardar_nota', status: 'success' | 'error', complete?: true }`. Hay hasta ocho eventos ordenados por ejecución. El panel puede agrupar por herramienta y contar éxitos y errores por separado, por ejemplo «2 consultas correctas, 1 con error». Una búsqueda sin coincidencias sigue siendo una consulta exitosa.
- Solo `leer_bloc` exitoso puede incluir `complete: true`. Se emite cuando las páginas consultadas durante el turno cubren todas las entradas de una misma revisión. Una lectura parcial puede ser exitosa, y un intento sin datos por falta de presupuesto cuenta como error. Los fallos previos siguen en la lista aunque una lectura posterior complete el bloc.
- El campo es opcional. La inclusión automática del bloc en modo siempre abierto no es una llamada a herramienta. La lista solo contiene nombres permitidos y estados, sin argumentos, texto ni resultados. Se incluye en el resumen final y en el historial.

#### #166 · Streaming del bloc y recuperación de turnos (prioridad alta)

- En `POST /api/playground/chat` con `stream: true`, las respuestas con herramientas del bloc emiten texto y razonamiento en `choices[0].delta` y terminan con `data: [DONE]`. La actividad se envía como `{ object: 'bifrost.playground.notebook', activity: { tool, status, complete? } }`. Este evento llega después de intentar la operación. No contiene claves, valores ni argumentos.
- El mismo objeto SSE puede comunicar `{ object: 'bifrost.playground.notebook', phase: 'retrying' | 'closing', code }` durante la recuperación. El evento final `bifrost.playground.metrics` incluye `notebookToolActivity` (hasta ocho operaciones) y `notebookTurn`. Para una respuesta JSON, estos campos están en el objeto principal.
- `notebookTurn` es `{ status: 'complete' }` o `{ status: 'incomplete', code, confirmed, rejected, skippedCalls }`. Los contadores incluyen consultas y escrituras. Un lote que supera el presupuesto queda sin ejecutar. El turno dispone de hasta ocho llamadas y 55 s. Las razones posibles son `tool_limit`, `invalid_tool_call`, `upstream_tool_rejected`, `upstream_stream_error`, `output_limit`, `no_visible_text`, `notebook_context_limit`, `notebook_timeout`, `upstream_rate_limited` `upstream_error`, `notebook_permission_changed` y `notebook_changed`. Una revocación impide reenviar resultados del bloc en una continuación.
- El historial expone el mismo `notebookTurn` en `messages[].metrics.notebookTurn`. Usarlo para mostrar el motivo y los contadores fuera del texto del chat. Si un turno incompleto termina sin texto visible del modelo, el backend muestra un aviso breve. Para reconciliar los indicadores en vivo, usar la lista final de actividad.
- `guardar_nota` crea una nota y devuelve `note_already_exists` si la clave está ocupada. Las actualizaciones usan `editar_nota`. En conflictos de clave, el resultado privado para el modelo puede incluir `availableKeys` y `keysLimited` si la lectura completa está habilitada. Se aplica el presupuesto de lectura del bloc.
- Una búsqueda sin coincidencias devuelve `ok: true` y puede incluir la misma lista de claves. Los cambios externos pueden devolver `notebook_changed` con claves agregadas, modificadas o eliminadas según el permiso de lectura vigente. Un cambio de permiso devuelve `notebook_permission_changed` y detiene esa operación. Los resultados distinguen una nota inválida, un bloc lleno, el presupuesto de lectura agotado y la lectura completa desactivada. Si el bloc está lleno, se indica al modelo que pida confirmación antes de cambiar o borrar notas existentes, salvo que el usuario ya lo haya autorizado.
- `GET /api/playground/chats/:id/notebook` devuelve `{ notebook, revision, maxBytes }` al dueño del chat. `PUT` recibe `{ notebook, revision }` y devuelve el mismo contrato actualizado. `404` indica chat inaccesible, `409` una edición concurrente y `413` un bloc demasiado grande.
- `notebook` incluye `mode: 'off' | 'on_demand' | 'always'`, `allowReadAll`, `contextTokens` (64–2048, 512 por defecto) y `entries: { key, value }[]`. El límite predeterminado de almacenamiento es 8192 bytes y se puede cambiar con `BIFROST_PLAYGROUND_NOTEBOOK_BYTES` (1024–65536). Una lista vacía borra las notas.
- En modo bajo demanda, el modelo puede buscar y guardar notas si admite herramientas. La lectura paginada completa requiere activar `allowReadAll`. El modo siempre abierto adjunta una selección acotada. Al activarlo, explica que el proveedor seleccionado y los fallbacks pueden recibir los datos utilizados. El chat admite streaming y respuesta JSON con el bloc activo.
- El bloc queda fuera de los respaldos generales. Si una importación sustituye la cuenta administradora y reasigna sus chats locales, el bloc de la cuenta anterior se elimina. El recorrido de edición puede mostrar esta regla junto al aviso de privacidad.

> **Regla permanente:** Todo PR de Backend que modifique contratos de API o requiera cambios visuales **debe actualizar este archivo** en el mismo PR. Las tareas de UI se implementan únicamente en olas dedicadas de UI, sin mezclar cambios de componentes con PRs de Backend.

---

## Decisiones ya cerradas (NO cambiar)

- **Selector único de salida (`Sin nodo` / `Máquina principal` / `Nodo externo`) y `Sin nodo` por defecto:** reemplaza el botón separado `Desactivar clave`. Al crear una clave nueva desde el panel, se crea por defecto en `Sin nodo` (`egressMode: 'none'`, `status: 'no_node'`, `nodeId: null`), bloqueando el 100 % de las operaciones salientes (`/v1/chat/completions`, `/v1/embeddings`, `POST .../test` y `syncProviderModels` / `detect-models`). Seleccionar `Máquina principal` (`egressMode: 'direct'`) o `Nodo externo` (`egressMode: 'node'` + `nodeId`) activa el tráfico por esa salida; volver a `Sin nodo` (`egressMode: 'none'`) detiene todo tráfico saliente.
- **Contexto de error en Playground:** mantener el comportamiento actual sin cambios.
- **Visibilidad de `uptime` y `speed` para invitados:** mantener ambas métricas visibles para usuarios invitados por ahora.

---

## UI-1 — Prioridad Alta (Completada)

| Estado | ID | Área / Archivo | Descripción técnica |
| --- | --- | --- | --- |
| [x] | `UX-NODE-01` | `ProviderVaultCard` / `ProvidersTab` | Reemplazar el botón separado `Desactivar clave` por un selector único de salida (`Sin nodo` / `Máquina principal` / `Nodo externo`) consumiendo `key.egressMode` (`'none' \| 'direct' \| 'node'`), `api.setKeyEgress(providerId, keyId, { egressMode, nodeId?, confirmForce? })` (sobre `PATCH /api/providers/:id/keys/:keyId/node`) y el default de `api.addProviderKey` (`egressMode: 'none'`, `status: 'no_node'`). Mantener el flujo de confirmación `409 NODE_PROVIDER_COLLISION` al elegir `Nodo externo`, deshabilitar/indicar bloqueo en la acción «Probar clave» cuando `egressMode === 'none'` o `status === 'no_node'`, y mostrar claramente el estado de nodo offline cuando `egressMode === 'node'` y `status === 'no_node'`. |
| [x] | `LOG-01` | `OverviewTab` | Eliminar el fallback que mezcla unidades `tokens` y `peticiones` al resumir cuota; respetar unidades homogéneas y estados `null`. |
| [x] | `LOG-05` | `MetricsTab` | Respetar estrictamente valores `null` (sin datos) en percentiles, uptime y caché; nunca renderizar `null` como `0` o `0%`. |
| [x] | `UI-02` | `panel/public/sw.js` | Endurecer el Service Worker PWA para manejar actualizaciones, fallos de red y respuestas no cacheables de forma robusta sin dejar la SPA bloqueada. |
| [x] | `UI-03` | `ModelsTab` | Usar coincidencia exacta al resolver/seleccionar modelos para evitar colisiones por subcadenas parciales. |
| [x] | `UI-04` | `CompareTab` | Preservar la selección actual de modelos del usuario cuando falle una petición o recarga, en lugar de borrar la comparación. |
| [x] | `NEM-04` | Benchmarks / Epoch AI | Mostrar la métrica `ECI` de Epoch AI y normalizar correctamente escalas `0..1` a porcentaje `0..100%`. |
| [x] | `LIC-01..05` | Pie de benchmarks y catálogo | Aplicar cumplimiento **mínimo exacto** en la misma línea de pie (sin banners intrusivos): enlace clicable `CC BY 4.0`, cita de 1 línea para Epoch AI, **OpenCharts solo enlace directo sin etiqueta `CC BY 4.0`**, y enlace a `models.dev`. |
| [x] | `SEC-13` | Enlaces externos | Implementar y aplicar un helper `safeExternalHref` para validar URLs externas (`http:`/`https:`) provenientes de manifiestos y metadatos antes de renderizar enlaces `href`. |
| [x] | `BF-02` | Actualización de manifiestos | Mostrar diálogo de confirmación explícita al actualizar un manifiesto instalado cuando el cambio altere campos sensibles (`baseUrl`, `auth` o `sourceId`). |
| [x] | `BF-07` | `BackupsTab` | Añadir campo de reautenticación de contraseña de administrador al exportar respaldos que incluyan claves/credenciales cifradas. |
| [x] | `UI-15` | `PlaygroundTab`, `UsersTab`, `ApiKeysTab`, `NodesTab` | Corregir el `useEffect` de cierre con `Escape` en los modales de confirmación/edición: actualmente incluye el estado `busy`/`saving`/`deleting` en sus dependencias y ejecuta `set*ModalError(null)`, borrando al instante cualquier error de API al finalizar la petición. Separar la limpieza del error a la apertura del modal para que los errores (p. ej. `403`, `400`, `500`) permanezcan visibles. |

---

## UI-2 — Prioridad Media (Completada)

| Estado | ID | Área / Archivo | Descripción técnica |
| --- | --- | --- | --- |
| [x] | `LOG-11` | `OverviewTab` | Eliminar sparklines ficticios/sintéticos y mostrar únicamente datos reales o estado vacío limpio. |
| [x] | `LOG-12` | Cuotas / `OverviewTab` | Mostrar de forma explícita `00:00 UTC` en reinicios diarios y `Sin límite fijo` cuando no exista techo configurado/inferido. |
| [x] | `LOG-17` | `NodesTab` | Mostrar `tlsFingerprint` y `publicIpWarning` para nodos en modo `public_ip` en el alta y detalle del nodo. |
| [x] | `LOG-13` | `UsersTab` | Soportar y mostrar claramente cuota ilimitada (`dailyTokenLimit: null`) al crear/editar y listar usuarios. |
| [x] | `UI-16` | `UsersTab` | Añadir botón de actualización manual y/o refresco automático al recuperar foco en Usuarios e invitaciones para que los contadores de tokens consumidos reflejen el tráfico reciente sin depender de `F5`. |
| [x] | `UI-17` | `OverviewTab` | En modo Docker (`runtimeMode === 'docker'`), mostrar un indicador informativo (p. ej. «Compilando imagen Docker en GHCR…») cuando `GET /api/system/update-status` devuelva `dockerImageBuilding === true && !updateAvailable` (`dockerImageReady === false`), manteniendo deshabilitado el botón de Watchtower hasta que la imagen esté publicada. |
| [x] | `LOG-14` | Playground | Indicar claramente cuando un modelo está deshabilitado y añadir botón de cancelar generación en curso (`AbortController`). |
| [x] | `LOG-15` | `BackupsTab` y `App.tsx` | Añadir nota informativa indicando que el historial del Playground no se incluye en respaldos y ejecutar refresco completo de estado en `App.tsx` tras restaurar un respaldo. |
| [x] | `LOG-16` | Formularios | Reforzar validaciones del lado cliente antes de enviar peticiones (campos obligatorios, rangos numéricos, formatos de endpoint/URL). |
| [x] | `UI-05` | `LogsTab` | Corregir paginación de logs y limpiar/manejar correctamente el estado anterior cuando ocurre un error de consulta. |
| [x] | `UI-06` | `TechTerm` | Mejorar posicionamiento y experiencia táctil de `TechTerm` en móvil y corregir conflictos de `z-index`. |
| [x] | `UI-07` | `InfoTip` y modales | Cerrar `InfoTip` al presionar `Escape` y gestionar correctamente foco y cierre accesible en modales. |
| [x] | `UI-08` | `panel/index.html` / PWA iOS | Configurar `apple-mobile-web-app-status-bar-style` con `black-translucent` y ajustar áreas seguras (`safe-area-inset`). |
| [x] | `UI-09` | Responsive móvil | Corregir desbordamientos horizontales (*overflow*) en tablas, tarjetas y barras de acción en pantallas estrechas. |
| [x] | `UI-10` | `App.tsx` / Paleta `⌘K` | Deshabilitar el atajo `⌘K` en la pantalla de inicio de sesión y reiniciar completamente el estado local al cerrar sesión (logout). |
| [x] | `DEV-QUOTA-CAL-01` | Diagnóstico Admin / `MetricsTab` (solo `admin`) | Añadir vista/subsección de diagnóstico Developer/Admin **«Calibración de Cuotas (Predicho vs Real)»** consumiendo `GET /api/admin/quota-calibration` (`api.getQuotaCalibration({ providerId?, granularity?: 'hour' \| 'day', range?: '24h' \| '7d' \| '30d' })`, solo visible para `role === 'admin'`). Contrato de respuesta: `{ granularity, range, tolerancePct, generatedAt, summary: { totalBuckets, evaluatedBuckets, greenCount, redCount, neutralCount, accuracyPct, meanAbsErrorPct }, providers: [{ providerId, providerName, unit, activeWindow, summary, buckets: [{ bucketStart, bucketStartIso, label, unit, predictedLimit, latestPredictedLimit, confidence, usableKeysCount, actualUsed, allKeysExhausted, exhaustedAt, exhaustedUsed, deltaPct, status, updatedAt }] }] }`. Renderizar semáforo determinista por bucket (`green`: acierto dentro de ±10 % / mín. ±2 unidades con agotamiento real `429`; `red`: overshoot `actualUsed > predictedLimit + tol` o agotamiento prematuro `exhaustedUsed < predictedLimit - tol`; `neutral`: gris / sin agotamiento ni overshoot o `predictedLimit === null`), comparativa `predictedLimit` vs `actualUsed` + `exhaustedUsed`, y tarjetas KPI de `accuracyPct` y `meanAbsErrorPct` preservando estrictamente `null` como `—` (nunca `0%`). |

---

## UI-3 — Prioridad Baja / Limpieza (Completada)

| Estado | ID / Referencia | Ubicación | Descripción técnica |
| --- | --- | --- | --- |
| [x] | Referencias residuales `bifrost-providers` (6) | `panel/src/App.tsx`, `panel/src/components/OnboardingCard.tsx`, `panel/src/components/ProvidersTab.tsx` | Reemplazar las 6 referencias heredadas a `bifrost-providers` por `mazzapata/providers`. |
| [x] | `LOG-18`–`LOG-20` | Vistas de métricas y logs | Ajustes menores de consistencia en etiquetas, unidades y formatos de visualización. |
| [x] | `UI-11`–`UI-14` | Panel general | Pulido visual menor, espaciado y consistencia tipográfica/semántica (siempre sin `cursor: help`). |
| [x] | Texto sin traducir `"Updated ..."` | `panel/src/components/ModelBenchmarksPanel.tsx` | Unificar texto `"Updated ..."` al español coherente con el resto del panel. |

---

## Ola UI-4 — Pendiente (Multimodal, Docs y Rutas)

| Estado | ID | Área / Archivo | Descripción técnica |
| --- | --- | --- | --- |
| [x] | `PG-MEDIA-01` | Prioridad Alta — `PlaygroundTab` | Adjuntar fotos en el Playground: botón adjuntar, pegar desde portapapeles (`Ctrl+V`) y arrastrar y soltar (*drag & drop*), con compresión en el cliente a WebP/JPEG `≤ 512 KiB` (máx. 4 imágenes por mensaje; MIME permitidos `image/jpeg`, `image/png`, `image/webp`, `image/gif`; límite backend `768 KiB` por imagen / `2 MiB` total / `16 MiB` cuerpo HTTP). Mostrar vista previa en el composer y en las burbujas del historial leyendo `message.attachments`. Añadir aviso claro cuando el modelo seleccionado no declara `'image'` en `modalities.input`. Renderizar un cartel específico y comprensible cuando `err.data.code === 'modality_not_supported'` o `message.metrics?.errorCode === 'modality_not_supported'`, diferenciado visualmente de errores `429` / *rate limit*. Mostrar nota/placeholder informando del `DEFAULT_PLAYGROUND_SYSTEM_PROMPT` honesto anti-alucinación activo automáticamente cuando el campo de *system prompt* está vacío (y opcionalmente permitir desactivarlo con `useDefaultSystemPrompt: false`). |
| [x] | `DOCS-01` | Prioridad Alta — nueva pestaña `DocsTab` + navegación en `App.tsx` | Promovido desde `UI-FUTURO`. Apartado de documentación integrada dentro del panel accesible para `admin` y `guest`, con URL base dinámica (`window.location.origin + '/v1'`) y snippets copiables en 1 clic para: Cursor, Zed, OpenCode, cURL, SDK Node.js, SDK Python, envío de imágenes/multimodal (`content: [{ type: 'text' }, { type: 'image_url' }]`), y (solo visible para `role === 'admin'`) despliegue tras proxy inverso HTTPS (`BIFROST_TRUST_PROXY=true`) y vinculación de nodos de salida. |
| [x] | `ROUTE-UI-01` | Prioridad Alta — nueva vista/pestaña `RoutesTab` + Catálogo/Playground/Usuarios | Editor visual de grafos DAG para **Rutas Condicionales** expuestas como modelos virtuales `route/<slug>` (Issue #129). **Contratos Admin (`/api/routes*`, solo `role === 'admin'`):** `GET /api/routes` (`{ routes }`), `GET /api/routes/:id` (`{ route }`, acepta `id` o `slug`), `POST /api/routes` (`201`, `{ route }`), `PUT /api/routes/:id` (`{ route }`), `DELETE /api/routes/:id` (`{ ok, id, slug }`), y simulador *dry-run* offline `POST /api/routes/:id/simulate` (`{ nodeOutcomes?: Record<nodeId, 'ok' \| 'rate_limit' \| 'modality_not_supported' \| 'other_error'> }` -> `{ routeId, slug, virtualModelId, outcome: 'resolved' \| 'failed', resolvedNodeId, resolvedModelFullId, hops, maxHops, steps: [{ hop, nodeId, modelFullId, result, matchedEdgeId, matchedCondition, nextNodeId }] }`). **Estructura del grafo:** `{ slug, name, description?, enabled?, entryNodeId, maxHops (1..16, default 6), graph: { nodes: [{ id, modelFullId, label?, position: { x, y } }] (1..24, sin referencias recursivas `route/*`), edges: [{ id, sourceNodeId, targetNodeId, condition, priority (0..1000) }] (0..64, DAG sin ciclos ni auto-lazos) } }`. **Las 4 condiciones de arista:** `on_rate_limit`, `on_modality_unsupported`, `on_other_error`, `on_any_error` (precedencia: condición específica por `priority ASC`, luego `on_any_error` por `priority ASC`). **Integración en Catálogo, Playground y Usuarios:** renderizar distintivo visual de ruta virtual (`isVirtualRoute === true`, `providerId === 'route'`, `routeSlug`, `routeName`, `routeNodeCount`, `routeModels`, `available`) en `ModelsTab` y selector de `PlaygroundTab` (mostrando opcionalmente el modelo resuelto/saltos de `X-Bifrost-Resolved-Model` / `X-Bifrost-Route-Hops`), y permitir asignar `route/<slug>` en `allowedModels` de usuarios invitados e invitaciones (`UsersTab`). Métodos cliente ya listos en `panel/src/api.ts`: `api.listRoutes()`, `api.getRoute()`, `api.createRoute()`, `api.updateRoute()`, `api.deleteRoute()`, `api.simulateRoute()`. |
| [x] | `NODE-UPD-01` | Prioridad Alta — `NodesTab.tsx` (Auto-updater de nodos de salida) | Mostrar feedback rico y diagnóstico accionable en `NodesTab.tsx` al ejecutar `api.updateNode(nodeId)` (`POST /api/nodes/:id/update`) y `api.testNode(nodeId)` (`POST /api/nodes/:id/test`). **Contrato de éxito (`POST /api/nodes/:id/update` -> `NodeUpdateResult`):** `{ ok: true, upToDate: boolean, restarting: boolean, message: string, previousCommit: string \| null, newCommit: string \| null }` (mostrar transición `previousCommit → newCommit` cuando cambie de revisión). **Contrato de diagnóstico en error (`400`/`404`/`409`/`502`, accesible vía `ApiError.data` / `NodeUpdateErrorDetails`):** `{ error: string, code?: 'legacy_shallow_git_history' \| 'git_dubious_ownership' \| 'permission_denied' \| 'repo_not_found' \| 'update_in_progress' \| 'update_requires_active_token' \| 'timeout' \| 'tls_fingerprint_mismatch' \| 'unreachable' \| 'npm_install_failed' \| 'build_failed' \| 'git_fetch_failed' \| 'git_reset_failed' \| 'unknown_error', stage?: string \| null, hint?: string \| null, recoveryCommand?: string \| null, details?: string \| null }`. Renderizar tarjeta de diagnóstico estructurado con causa (`error`), sugerencia (`hint`), bloque de código con botón de copia en 1 clic para `recoveryCommand` (cuando esté presente, p. ej. nodos heredados `legacy_shallow_git_history`, `git_dubious_ownership` o `permission_denied`), y detalle técnico plegable (`details`). **Contrato opcional de salud (`POST /api/nodes/:id/test` -> `ExitNodeTestResult`):** `{ ok, status, latencyMs, error?, updatePhase?: 'idle' \| 'checking' \| 'pulling' \| 'installing' \| 'building' \| 'restarting' \| 'error', updateMessage?: string \| null }` para mostrar el progreso/estado de actualización en vivo del nodo tras un reinicio o timeout. |

---

### Consumo de rutas

Prioridad media. El backend expone `GET /api/routes/:id/usage?range=7d` (solo administradores, ID o slug, admite rutas inactivas). Rangos UTC: `today`, `24h`, `7d` (predeterminado), `30d`. Devuelve `{ routeId, range, rangeStartSec, rangeEndSec, totals, nodes }`. Cada elemento de `nodes` incluye `nodeId`, `modelFullId` y los mismos campos que `totals`: `usageRecords`, `promptTokens`, `completionTokens`, `reasoningTokens` y `cachedTokens`.

`usageRecords` cuenta los registros de uso de los intentos, incluidos los fallbacks registrados. Una solicitud puede generar varios registros. Los tokens de cach? y razonamiento se informan por separado y pueden solaparse con entrada o salida seg?n el proveedor. El desglose conserva los pares hist?ricos de nodo y modelo aunque se edite el grafo. Sin datos, los totales son cero y `nodes` est? vac?o. La atribuci?n comienza con este cambio. Los totales y cada par nodo/modelo incluyen `errorRecords` (registros con estado `error`) y `totalTokens` (entrada + salida + razonamiento seg?n la misma convenci?n de las m?tricas de actividad). Por nodo/modelo se devuelven `tokenSharePct` (porcentaje de esos tokens sobre la ruta), `avgTtftMs` y `avgTokensPerSec` (promedios de las muestras positivas de registros exitosos o reanudados). Se devuelve `null` para un porcentaje sin consumo o un promedio sin muestras. Para consumo general de un modelo en toda la instancia, sigue disponible `GET /api/metrics/activity?groupBy=model&filterId=<modelFullId>`.


### Ejecuciones de rutas

Prioridad media. `GET /api/routes/:id/executions?range=7d&limit=25` (solo administradores, ID o slug) entrega `{ routeId, range, rangeStartSec, rangeEndSec, summary, executions, nextBefore }`. Los rangos son los mismos del endpoint de consumo. Pasar `nextBefore` como `before` para obtener la p?gina siguiente. `limit` admite de 1 a 100 entradas.

`summary` cuenta solicitudes finalizadas del periodo (`requests, succeeded, failed, cancelled, quotaRejected, withFallback`). Cada ejecuci?n incluye `id, createdAt, durationMs, outcome, resolvedModelFullId, steps`. Los saltos se ordenan seg?n el recorrido e incluyen `nodeId, modelFullId, status, errorCategory` y, cuando se sigue una conexi?n, `matchedCondition`. En streaming, el estado HTTP del salto puede ser 200 aunque el resultado final sea error o cancelaci?n. El consumo permanece consultable por separado. El registro comienza con este cambio y solo contiene informaci?n operativa, sin datos de la cuenta ni contenido de la conversaci?n. Solo se registran solicitudes que llegan al motor de rutas. Un rechazo anterior en la autenticaci?n o cuota general queda fuera del registro. Los recorridos y su correlaci?n por solicitud son locales a la instancia y quedan fuera de los respaldos cifrados; estos conservan la atribuci?n de consumo por ruta y nodo.

---
## Modelos manuales por proveedor

Prioridad media. Para administradores, `POST /api/providers/:id/manual-models` agrega un identificador exacto con `{ modelId }` en proveedores con detección por API. `DELETE` sobre la misma URL con el mismo cuerpo retira el alta manual. Ambos devuelven `{ ok: true, fullId }`. La API marca los modelos manuales con `manual: true` en el catálogo y en el resultado de detección. Si el proveedor descubre el mismo ID, Bifrost mantiene una entrada y enriquece sus metadatos. Retirar el alta deja disponible el modelo si la detección vigente lo incluye. El alta es local y conserva el selector de salida y la visibilidad existentes. El administrador debe conocer las condiciones de los IDs ausentes. Si la API del proveedor reporta un ID que incumple las reglas gratuitas, se bloquea el alta con `409`. Una redetección desactiva el modelo manual si descubre que incumple esas reglas.
---

## Proveedores por URL base

Prioridad media. Para administradores, `POST /api/providers/local-url` con `{ id, name, baseUrl }` devuelve `201 { provider }`. Las fichas usan API OpenAI compatible y origen `local-url`. El alta no consulta el endpoint del proveedor; valida el destino por DNS. Un ID existente devuelve `409`. Registrar la clave en el flujo de claves existente enviando `egressMode: 'none'`. La detección por `/models` exige precios declarados en cero. Para endpoints sin esos metadatos, usar el alta manual de #143. Las fichas locales no se actualizan desde el marketplace.
## Retención de uso y logs

Solo administradores. `GET /api/system/retention` devuelve `{ policy: { usageDays, systemDays } }`. Usar 30, 90, 120 o 365 días, o `null` para ilimitado. `POST` sobre esa URL previsualiza los registros afectados por una política. `PUT` guarda la política con `{ usageDays, systemDays, previewedAt, usageRows, systemRows, confirm: true }` para plazos finitos. Si la previsualización expiró o cambió, devuelve `409`. La previsualización dura cinco minutos.

El mantenimiento purga en lotes de hasta 5.000 filas por categoría con fecha anterior al corte. Las dos políticas empiezan en ilimitado. La retención vive en la instancia y no activa el borrado en otro despliegue al restaurar un respaldo. El historial de ejecuciones de rutas queda fuera de este ajuste.
## Ventana de contexto y recorte del Playground

`POST /api/playground/chat` admite `context: { action: 'preview' | 'trim' | 'compact' | 'compact-only' | 'reuse', triggerPct?, targetPct?, omitTurns? }`. `preview` estima o simula recorte sin solicitar generación, gastar cuota ni escribir el chat. Devuelve `{ context }` con el desglose por rol, presupuesto de entrada y salida, porcentajes estimados, cantidad de turnos y mensajes que se omitirían, y `approximateMedia` para indicar que el coste de adjuntos es aproximado.

`trim` aplica el recorte al envío actual, al superar el umbral (85 %) hacia el objetivo (65 %) o por `omitTurns`. El prompt del sistema y el turno reciente se conservan. La respuesta incluye `X-Bifrost-Context-Omitted` y `X-Bifrost-Context-Estimated-Tokens`. Si el contenido protegido excede el presupuesto, devuelve `413` con `code: 'context_budget_exceeded'`. Las rutas y los modelos sin límite conocido muestran un porcentaje nulo y conservan el recorte explícito por turnos. `compact` evalúa el umbral al pulsar Enviar y compacta antes de la generación. `compact-only` con `omitTurns` compacta manualmente sin guardar un turno nuevo ni enviar el mensaje al modelo de chat. Ambas requieren un chat guardado. La compactación hace una llamada con el modelo o ruta seleccionados para resumir el texto de los turnos antiguos. No envía binarios de adjuntos a esa llamada. Si falla o no libera suficiente espacio, devuelve un error `context_compaction_*`; la UI permite reintentar o recortar y conserva el borrador.

La respuesta de generación incluye `X-Bifrost-Context-Summarized` con el número de mensajes resumidos. `GET /api/playground/chats/:id` puede incluir `contextSummary: { text, coveredMessages }`, solo para el propietario, y `contextOmittedMessages` cuando el último envío omitió mensajes. El resumen se guarda cifrado, se reutiliza mientras coincida el prefijo de la conversación y se elimina con el chat. La UI debe marcar ese prefijo como resumido y mostrar el progreso de compactación. `reuse` reutiliza el resumen existente cuando el modo automático está desactivado. No genera nuevos resúmenes ni descarta turnos. Sin opciones de contexto en la petición, se mantiene el envío normal. No hay ejecuciones en segundo plano.

## UI-FUTURO — Decisiones en standby (NO implementar sin diseñar antes con el dueño)

> **IMPORTANTE:** Ninguno de los siguientes puntos debe implementarse sin una definición de diseño y aprobación previa del dueño del repositorio.

- **Límite opcional de peticiones por minuto/hora (`RPM` / `RPH`) para invitados:** diseño de configuración por usuario invitado + gráfico de peticiones totales.
- **Retención configurable de métricas e indicador de recursos:** selector de retención (`30` / `90` / `120` días / `Ilimitado`) + indicador de uso de espacio en disco y RAM pensado para despliegues en VM de 1 GB de RAM.
