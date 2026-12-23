# Análisis de comportamiento, errores y mejoras — 22 de diciembre de 2026

Revisión completa del simulador (motores, API, web y empaquetado de escritorio)
en busca de comportamientos incorrectos, fallos y oportunidades de mejora. **No
se ha modificado código de la aplicación**: este documento es solo el informe.

Punto de partida: `master` en `30443ca`. Entorno de pruebas: contenedor Linux,
Python 3.12 con `uv`, Node 22, Chromium de Playwright. API en modo degradado
(sin PostgreSQL disponible) y web servida por Vite.

---

## Estado a 23 de diciembre de 2026

Corregidos B1 a B5. En B5 la aurícula se contrae y el ventrículo queda parado (asistolia ventricular). El QTc ya no se publica por encima de 100 lpm. De las mejoras están hechas la reconexión automática, los linters en CI (la auditoría de dependencias bloquea desde crítico en npm y ante cualquier aviso en la API), las medidas provisionales, el recuento de la relación AV sobre eventos, la consulta previa a `/api/health` para evitar los 503, el origen `127.0.0.1` y la prueba de regresión.

Queda pendiente describir el patrón de Wenckebach en el panel (mejora 4), las cachés de eventos que crecen con la sesión y la actualización de `jsdom`.

---

## 1. Resumen

| Gravedad | Nº | Asunto |
| :--- | :--: | :--- |
| Grave | 1 | Cualquier `update` sobre un paciente a medida divide por dos su frecuencia auricular |
| Media | 3 | Hueco de medidas durante una rampa de fármaco · franja opaca al congelar · relación AV falsa en Mobitz I |
| Baja / clínica | 1 | Paciente con aurícula viva y sin escape: el 3D y las constantes lo dan por muerto |
| Sospechas | 2 | QTc de Bazett en ritmos muy rápidos · cachés de eventos que crecen con la sesión |

Todas las suites pasan en el punto de partida: `ecg-engine` 646 ✓ (4 omitidos),
`heart-engine` 77 ✓, `pharmacology-engine` 111 ✓, `apps/api` 355 ✓ (2 errores
solo por falta de PostgreSQL), `apps/web` 795 ✓ en 76 ficheros y `tsc -b
--noEmit` limpio. Los cinco fallos de abajo no los cubre ningún test: todos se
reproducen con los pasos que se indican.

---

## 2. Bugs confirmados

### B1 — (Grave) Mover el eje —o cualquier parámetro— desploma la frecuencia de un paciente a medida

* **Dónde:** `packages/ecg-engine/src/ecg_engine/engine.py:214-215`, comparado
  con `packages/ecg-engine/src/ecg_engine/engine.py:49-70`.
* **Pasos (interfaz):**
  1. Elegir «Paciente a medida», conducción «Bloqueo fijo n:1» con relación 2:1
     y aurícula a 70 lpm. El panel muestra `FC ONDAS P 70 / FC COMPLEJOS QRS 35`.
  2. Pulsar una sola vez `+5°` en el eje eléctrico.
* **Esperado:** el eje gira; las dos frecuencias no se tocan.
* **Real:** el panel pasa a `FC ONDAS P 35 / FC COMPLEJOS QRS 18`. Cada
  `update` posterior vuelve a dividir.
* **Reproducción por API** (`SimulationManager.update` con el eco del servidor y
  el eje a 20°, 10 s antes y 20 s después):

  | Caso | Antes (aurícula/ventrículo) | Después |
  | :--- | :--- | :--- |
  | 2:1, aurícula 80 | 80,6 / 40,2 | **40,0 / 20,0** |
  | Wenckebach ciclo 4, aurícula 75 | 75,5 / 56,6 | **56,5 / 43,0** |
  | Conducido 1:1, aurícula 70 | 70,3 / 70,3 | 70,4 / 70,4 (sin daño visible) |

* **Causa:** en `update_params`, cuando el paciente y los mandos del ritmo no
  han cambiado, se ejecuta `self._source.set_rate_hz(self._params.heart_rate_hz)`
  bajo la única condición `if not self._definition.rhythm_parameters:`. La
  definición `custom_patient` no declara mandos propios, así que entra siempre;
  y en un paciente el `heart_rate_hz` resuelto es la frecuencia **ventricular**,
  que acaba fijando el tren **auricular**. Con 1:1 no se nota porque las dos
  frecuencias coinciden. `_build_source` sí hace la exclusión correcta
  (`if patient is not None:` → `build_patient_source`, sin `set_rate_hz`); el
  comentario de `engine.py:209-213` describe exactamente este fallo para los
  ritmos del catálogo, pero la condición se quedó corta para el paciente.
* **Arreglo propuesto:** añadir el paciente a la guarda, igual que en la
  construcción:

  ```python
  if self._params.patient is None and not self._definition.rhythm_parameters:
      self._source.set_rate_hz(self._params.heart_rate_hz)
  ```

  Conviene además un test de regresión que haga `update_params` con los mismos
  parámetros y compruebe que las dos frecuencias del paciente no se mueven.

### B2 — (Media) Las medidas desaparecen de la pantalla mientras sube un fármaco

* **Dónde:** `apps/api/src/ecg_api/simulation.py:286-288` y
  `apps/api/src/ecg_api/simulation.py:309-317`, junto con
  `apps/api/src/ecg_api/pharmacology/projection.py:55`.
* **Pasos:** paciente 2:1 con aurícula a 80 → administrar adrenalina y dejar
  correr 60 s leyendo `measurements()` una vez por segundo.
* **Esperado:** las medidas evolucionan con el fármaco, con algún hueco corto.
* **Real:** `measurements()` devuelve `None` en **31 de los 60 segundos**. Con
  `av_block_third` + atropina, 24 de 60. Las frecuencias sí progresan
  (80/40 → 119,6/59,8 y 75/40 → 99,6/44,0), pero el panel se queda en blanco
  durante la mitad de la rampa, justo cuando el alumno mira el efecto.
* **Causa:** los efectos de un fármaco se aplican en escalones del 5 %
  (`DRIVE_FACTOR_STEP`). Cada escalón reconstruye la fuente, eso cambia
  `source_started_s`, lo que fuerza `self._window.reset()`, y después no se
  publica nada hasta que la ventana acumule `MEASUREMENT_SETTLE_S = 3,0 s`. Con
  un escalón cada pocos segundos, el asentamiento se solapa con el siguiente.
* **Arreglo propuesto (dos opciones, no excluyentes):**
  1. Seguir publicando las **últimas medidas válidas** marcadas como
     provisionales (`stale: true` en el payload) en lugar de `None`, y que el
     cliente las muestre atenuadas; así nunca hay panel vacío.
  2. Distinguir una reconstrucción *estructural* (cambia el grado de bloqueo) de
     una *de frecuencia* (solo se mueve el ritmo sinusal): la segunda no
     invalida los intervalos ya medidos y no debería reiniciar la ventana
     entera.

### B3 — (Media, visual) Al congelar antes de la primera vuelta del barrido aparece un bloque opaco sin rejilla

* **Dónde:** `apps/web/src/render/overlay-layer.ts:376-392`
  (`drawUnwrittenRegion`), llamada desde `apps/web/src/render/overlay-layer.ts:112`.
* **Pasos:** elegir cualquier ritmo, esperar ~14 s (menos de lo que dura una
  vuelta completa del anillo) y pulsar «Congelar».
* **Esperado:** según el propio comentario de la función, «una zona atenuada»
  que avisa de hasta dónde se puede medir; la rejilla debe seguir viéndose.
* **Real:** la parte aún no escrita se cubre con un rectángulo **opaco** del
  color de la rejilla fina: un bloque rojo liso en tema Monitor (`#421010`) y
  rosa liso en tema Papel (`#F4C6C6`), que tapa rejilla y separación entre
  tiras y parece un error de pintado. Comprobado con capturas en los dos temas,
  en `sinus_normal` y en `av_block_second_mobitz_i`; congelando a los 25 s, con
  el anillo ya lleno, no aparece (la función sale por `writtenCount >= capacity`).
  Los canvas de rejilla y trazo no cambian al congelar: lo añade el overlay.
* **Causa:** `ctx.fillStyle = frame.theme.gridMinor; ctx.fillRect(...)` sin
  `globalAlpha`. El velo de anotaciones sí lo hace bien
  (`apps/web/src/render/annotation-layer.ts:314-316`, con `BAND_ALPHA`).
* **Arreglo propuesto:** pintar con transparencia, igual que la banda de
  anotaciones:

  ```ts
  ctx.globalAlpha = UNWRITTEN_ALPHA;   // p. ej. 0,35
  ctx.fillStyle = frame.theme.gridMinor;
  ...
  ctx.globalAlpha = 1;
  ```

  y añadir al test de `overlay-layer` una comprobación de que la zona no escrita
  deja ver la rejilla.

### B4 — (Media, didáctica) Mobitz I publica una relación AV y una frecuencia que no son las del ritmo

* **Dónde:** `packages/ecg-engine/src/ecg_engine/measurements.py:263-270`
  (`av_relationship`) y `packages/ecg-engine/src/ecg_engine/measurements.py:273-289`
  (`_rate_hz`).
* **Pasos:** ritmo «Bloqueo AV de 2.º grado Mobitz I» con ciclo 4 (es decir,
  4:3 real y 56,25 lpm ventriculares) y leer las medidas una vez por segundo
  durante 120 s.
* **Esperado:** `4:3` estable y una frecuencia ventricular en torno a 56.
* **Real:** la relación publicada se reparte en `4:3` 46 veces, `5:4` 40 veces y
  `variable` 25 veces; la frecuencia alterna entre 55 y 60. En pantalla se lee
  «COND. AV Variable» y «FC COMPLEJOS QRS 55» en un ritmo perfectamente regular.
* **Causa:** la relación no se cuenta sobre los eventos, se deduce del cociente
  de dos frecuencias medidas, y cada una sale del intervalo medio sobre una
  ventana de 10 s cortada en cualquier punto del ciclo de Wenckebach, donde los
  RR no son uniformes. Con `AV_RATIO_TOLERANCE = 0,03` basta un ciclo truncado
  para que `Fraction(...).limit_denominator(6)` caiga en `5:4` o se declare
  variable.
* **Arreglo propuesto:** contar P y QRS **sobre los eventos** dentro de la
  ventana (que el motor ya tiene: `_event_times`) en lugar de dividir
  frecuencias, o exigir un número entero de ciclos antes de publicar la
  relación. Es un fallo didáctico: Wenckebach es justo el ritmo donde el alumno
  tiene que leer la relación.

### B5 — (Baja, decisión clínica) Un paciente con aurícula viva y sin escape sale como corazón parado

* **Dónde:** `packages/ecg-engine/src/ecg_engine/patient.py:225-231`, usado desde
  `apps/api/src/ecg_api/simulation.py:334-344`.
* **Pasos:** paciente a medida con aurícula a 70 lpm, bloqueo completo y escape
  ventricular a 0.
* **Esperado (a decidir):** la señal es coherente —12 ondas P en 10 s y el panel
  dice «FC auricular 70,3»—, así que cabría esperar que el corazón 3D muestre
  al menos la contracción auricular.
* **Real:** `mechanical_profile` devuelve `ABSENT/ABSENT` en cuanto
  `ventricular_rate_bpm <= 0`, sin mirar la aurícula: 0 contracciones, 0
  impulsos eléctricos, 0 anotaciones y `heart_state` a cero, mientras el ECG
  sigue dibujando ondas P.
* **Causa:** la primera guarda de `mechanical_profile` corta antes de evaluar
  `has_atrial_activity`.
* **Pendiente de revisión humana:** clínicamente es defendible llamarlo parada
  (sin gasto cardíaco no hay perfusión), pero entonces la incoherencia está en
  la otra punta: el ECG muestra actividad auricular y el 3D un corazón inmóvil
  del todo. Si se decide que la aurícula debe contraerse, el arreglo es
  devolver un perfil con `atrial_mode=SYNCHRONOUS` y `ventricular_mode=ABSENT`
  cuando `has_atrial_activity` sea cierto; si se decide que no, convendría al
  menos un aviso en la interfaz («actividad auricular sin respuesta
  ventricular: disociación electromecánica»).

---

## 3. Sospechas y puntos pendientes de revisión humana

* **QTc de Bazett en ritmos muy rápidos.** Con TV sale 836 ms y con flutter
  632 ms. La fórmula de Bazett sobrecorrige por encima de 100 lpm y publicar esa
  cifra sin matiz puede enseñar mal. Ya figura como revisión clínica pendiente
  en `docs/fase-f2/estado.md`; aquí solo se confirma que sigue publicándose.
  Decisión sugerida: ocultar el QTc por encima de cierta frecuencia o cambiar a
  Fridericia, pero es una decisión clínica, no técnica.
* **Cachés de eventos que crecen durante toda la sesión.** `EventTrain._times_s`
  e `IrregularConduction._times_s` acumulan los instantes de todos los eventos
  generados desde que se construyó la fuente. En una clase de 50 minutos sin
  reconstrucción el consumo crece sin techo. No se ha medido impacto real ni se
  ha observado degradación en 25 minutos de uso: queda como sospecha.
* **Franja al congelar con anotaciones y paso a paso.** La primera vez que se
  observó B3 se había pulsado «Ver anotaciones» y avanzado latidos con
  `PageDown`; después se reprodujo sin ninguna de las dos cosas, así que la
  causa es la descrita en B3. No se ha explorado si el paso a paso añade algún
  artefacto propio.

---

## 4. Mejoras propuestas, por prioridad

1. **Reconexión automática del WebSocket con reintento escalonado.** Hoy, al
   caer la API, la interfaz muestra «Desconectado» con un botón «Reconectar» y
   ahí se queda: 35 s después de que la API vuelva sigue desconectada. El botón
   funciona y restaura el ritmo seleccionado sin errores de consola. Es un
   no-objetivo documentado de la fase del frontend
   (`docs/superpowers/specs/2026-07-28-ecg-frontend-design.md:13`), pero en un
   aula con portátiles que suspenden es la mejora de mayor impacto por esfuerzo:
   tres reintentos con espera creciente y aviso del estado.
2. **Linters en CI.** `.github/workflows/tests.yml` ejecuta pytest, `tsc -b
   --noEmit` y `npm test`, pero no hay ni `ruff` ni `eslint` configurados en el
   repositorio, y `npm audit` y `pip-audit` terminan en `|| true`, de modo que
   avisan pero nunca fallan. Añadir `ruff check` y `eslint` como trabajos
   bloqueantes y decidir explícitamente qué nivel de vulnerabilidad rompe la
   build.
3. **No dejar el panel de medidas en blanco** (ver B2): publicar las últimas
   medidas marcadas como provisionales es más útil que no publicar nada, y es
   un cambio pequeño en el payload.
4. **Contar la relación AV sobre eventos** (ver B4): además de corregir el
   fallo, permite publicar el patrón («4:3 con alargamiento progresivo del PR»),
   que es justo lo que se quiere enseñar en Wenckebach.
5. **Test de humo de la interfaz en modo degradado.** La API sin base de datos
   responde `503` con mensaje claro en `/api/sessions` y `/api/patients`, y la
   web sigue funcionando, pero esos `503` llegan a la consola del navegador en
   cada carga. Conviene capturarlos y mostrar un aviso único («historial no
   disponible») en lugar de dejar errores sueltos en consola.
6. **Documentar el requisito de origen (CORS).** Abrir la web por
   `http://127.0.0.1:5600` en lugar de `http://localhost:5600` deja la API
   rechazando todo (`No Access-Control-Allow-Origin` y WebSocket `403`), porque
   `CORS_ORIGINS` solo lista `localhost`. No es un fallo, pero es una trampa de
   media hora para quien monte el entorno; o se documenta en el README o se
   añade `127.0.0.1` a los orígenes por defecto de desarrollo.
7. **Prueba de regresión de «update que no cambia nada».** B1 aparece porque
   el cliente reenvía el estado completo al tocar un control y el motor
   reinterpreta parte de él. Un test que llame a `update_params` con los mismos
   parámetros —paciente, cada ritmo del catálogo y cada conducción— y compruebe
   que ninguna frecuencia se mueve habría detectado B1 y protege de la familia
   entera de fallos.

---

## 5. Qué se ha probado y qué no

**Probado**

* Suites completas de los tres motores, de la API (SQLite) y de la web, más
  comprobación de tipos del frontend.
* API en modo degradado: `/api/health`, `/api/rhythms`, `/api/drugs` (200);
  `/api/sessions` y `/api/patients` (503 con mensaje). Cabeceras de seguridad
  presentes (`x-content-type-options`, CSP `default-src 'none'`,
  `referrer-policy: no-referrer`).
* Recorrido en Chromium (1600×950) por los **12 ritmos del catálogo y el
  paciente a medida**: todos arrancan y publican panel coherente.
* Congelar, «Ver anotaciones», paso a paso por latidos, exportación a PNG
  (descarga correcta), vistas Monitor y Papel, y ventanas de 1024×700 y 800×600
  («Vista compacta» y «Vista muy compacta»), sin errores de consola más allá de
  los `503` del modo degradado.
* Farmacología: rampas de adrenalina y atropina sobre paciente a medida y
  bloqueo completo, con lectura de medidas segundo a segundo.
* Caída y vuelta del WebSocket: parada y arranque de la API con la sesión
  abierta, reconexión manual y comprobación de que se conserva el ritmo.
* Corazón 3D: contracciones, impulsos y `heart_state` leídos por API en varios
  ritmos y en el caso de B5.

**No probado**

* **Aplicación de escritorio (Tauri).** `cargo test` del crate falla en Linux
  por dependencias de GTK (`gdk-3.0` ausente): el crate es solo para Windows.
  Ni el instalador, ni la licencia, ni el empaquetado del backend se han podido
  verificar aquí.
* **Migraciones de PostgreSQL.** Los 2 errores de `apps/api` son de
  `test_migration.py`, que exige un PostgreSQL que el contenedor no tiene. El
  esquema portable y el modo degradado sí se han comprobado con SQLite.
* **Sesiones largas.** La más larga ha sido de unos 25 minutos; no se ha medido
  consumo de memoria ni deriva del reloj en una clase completa.
* **Varios clientes simultáneos** sobre la misma sesión y el comportamiento del
  servidor al llenarse.
* **Impresión y exportación a PDF**, si las hubiera; solo se ha probado la
  exportación a PNG.
