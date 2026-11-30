# Anotaciones fisiológicas — Plan de implementación (fase F2)

**Objetivo.** Que el motor diga dónde empieza y acaba cada onda, y que el
trazado congelado lo enseñe: brackets de PR, QRS y QT, ondas resaltadas, paso
por latido e inspector de ese latido.

**Contrato de partida.** §10 de
`docs/superpowers/specs/2026-08-06-ecg-medicion-congelado-design.md`. La fase H
llegó después y cambia parte del terreno; las diferencias están en «Qué cambia
respecto al contrato».

**Estado.** Tareas 0 a 8 implementadas el 30 de noviembre de 2026. De la 9 falta la
revisión clínica, que firma una persona. Redactado sobre `ffbffb4`.

## Lo primero: el PR no es el PR

El contrato define el PR como inicio de P a inicio de QRS, que es como se mide
en papel. El motor hace otra cosa. `FixedPR` suma `pr_s` al **pico** de la P
para colocar el **pico** de la R, y `measure` promedia esa misma distancia. El
panel publica, por tanto, un PR de pico a pico.

La diferencia no es un redondeo. Calculada con las plantillas actuales y un PR
pedido de 160 ms:

| QRS | Panel | Inicio a inicio sobre el trazado |
|---|---|---|
| `normal_qrst` | 160 | 147,8 |
| Paciente, 90 ms | 160 | 146,1 |
| Paciente, 140 ms | 160 | 117,5 |
| Paciente, 220 ms | 160 | 77,5 |

Con los brackets de F2, el alumno vería dos PR distintos para el mismo latido.
Con un QRS de 220 ms, uno normal y otro propio de una preexcitación. Hoy ya
ocurre si mide con el calibrador. Hay tres salidas:

1. **Corregir la conducción** (recomendada). `pr_s` pasa a ser inicio a inicio:
   la política coloca la R en `t_P + inicio_P + pr_s − inicio_QRS`. `measure`
   mide lo mismo. El PR pedido se cumple de verdad y panel, brackets y
   calibrador coinciden. A cambio, los QRS se desplazan y los golden de los
   ritmos con conducción cambian: es un cambio intencional y se declara como tal.
2. **Corregir solo la medida.** La señal no cambia, pero un PR pedido de 160
   mide 148 y se rompe la regla de que los intervalos se cumplen.
3. **Dejarlo.** F2 publicaría una cifra que contradice a la del panel.

El responsable del proyecto aprobó la primera salida el 30 de noviembre de 2026. Los valores de
PR del catálogo se conservan como números, pero ahora con su significado clínico.

## Qué cambia respecto al contrato

**Un campo, no un mensaje.** El §10 pide un mensaje `annotation` por latido. La
fase H fijó que la electricidad viaja dentro de `cardiac_events` para que no
llegue desparejada, y las anotaciones salen de los mismos eventos. Van en
`cardiac_events.annotations`, con `?? []` en el cliente para las sesiones viejas.

**Se publica por adelantado.** El §10 esperaba al final de la T, con un retraso de
hasta 400 ms. Los eventos eléctricos ya se publican adelantados, y lo anunciado
es lo que se dibuja. Las anotaciones usan esa misma ventana y esa misma marca de
agua. El cliente solo enseña una onda cuando su final ya está en el trazado, así
que el último latido puede aparecer a medias, pero nunca con marcas sobre papel
vacío.

**Hay latidos sin P y ondas P sin latido.** Anclar todo a la R deja fuera la P
bloqueada de un Mobitz I, que es justo lo que hay que enseñar. Una anotación
puede llevar solo `p`, o solo lo ventricular.

**La identidad no es `beat_id`.** Los dos trenes de un bloqueo completo se numeran
por separado y una fuente reconstruida vuelve a cero. La clave es la época, el
tipo y el índice, como en la electricidad.

**El corazón 3D sale del alcance.** La fase H ya lo sincroniza con su propia línea
temporal. F2 no la toca.

## Contrato

```jsonc
{
  "kind": "ventricular",     // "atrial" si es una P que no conduce
  "index": 128,
  "t_s": 12.480,             // R; el pico de la P si es "atrial"
  "sample_index": 6240,
  "template_id": "normal_qrst",
  "p":   { "onset_s": …, "peak_s": …, "offset_s": … },
  "qrs": { "onset_s": …, "q_s": …, "r_s": …, "s_s": …, "offset_s": … },
  "st":  { "onset_s": …, "offset_s": … },
  "t":   { "onset_s": …, "peak_s": …, "offset_s": … },
  "intervals_ms": { "pr": …, "qrs": …, "qt": …, "rr": …, "qtc": … }
}
```

Los fiduciales internos van en segundos relativos a `t_s`, como pide el §10. Los
tiempos, a milisegundos. `null` significa «no existe aquí», nunca un error:

- `p` es `null` si la aurícula no está en modo síncrono (flutter, fibrilación) o
  si el QRS no procede de una P. Las ondas F no son ondas P.
- `pr` exige una P emparejada por índice y `pr_is_measurable`.
- `q_s` y `s_s` salen de los componentes negativos a un lado y otro de la R. Un
  QRS ancho tiene uno solo, así que ambos son `null`.
- `st` va del final del QRS al inicio de la T y es `null` si se solapan.
- Una onda de amplitud cero no existe: `p_scale=0` o `t_scale=0` dan `null`, y sin
  T no hay QT. El panel debe decir lo mismo, y hoy no lo hace: se corrige en la
  tarea 1.
- `rr` y `qtc` son `null` en el primer latido de cada época. El QTc usa Bazett,
  como el panel, sobre el RR anterior. Será distinto del panel con RR irregular:
  uno describe este latido y el otro, diez segundos. La interfaz lo rotula.

Los instantes valen para las doce derivaciones. `r_s` es la referencia temporal,
no «el punto más alto» de esa tira: en aVR es una deflexión negativa.

## Reglas para todas las tareas

- El cliente no detecta ondas ni calcula intervalos clínicos.
- Las anotaciones empiezan **ocultas**: enseñar la respuesta antes de medir anula
  el ejercicio.
- La coordenada canónica es la muestra. Nada nuevo en el bucle del barrido y
  ningún `rhythm_id` en el cliente para decidir qué se pinta.
- Textos en español. Commits sin coautoría ni menciones a herramientas.

---

## Tarea 0 — Red de seguridad

La CI no ejecuta los tests propios de los motores, y las dos tareas siguientes
cambian uno.

**Ficheros.** `.github/workflows/tests.yml`.

- [x] Añadir un trabajo con `ecg-engine`, `heart-engine` y `pharmacology-engine`.
- [x] Comprobar que falla si se altera un golden a propósito en una rama de prueba.

**Cerrada cuando** las tres suites corren en cada PR y bloquean si fallan.

**Resultado.** Las tres suites corren en cada PR y un golden alterado las pone en
rojo. Quedan fuera los benchmarks, que dependen del reloj del runner. Los tres
trabajos son obligatorios en la protección de `master`, que no se aplica a los
administradores.

## Tarea 1 — El PR, de inicio a inicio

**Aprobada e implementada.** Va en su propia PR, sin código de F2, para que el cambio
de señal se pueda revisar y revertir solo.

**Ficheros.** `ecg_engine/conduction.py`, `measurements.py`, `patient.py`, los
golden y los tests de conducción, paciente y medidas. Se repasan
`pharmacology/projection.py` y `heart_engine/electrical.py`.

- [x] Test previo que falla: PR pedido de 160 con QRS de 90, 140 y 220 ms, medido
      inicio a inicio sobre las extensiones de las plantillas.
- [x] `FixedPR`, `WenckebachPR` y `FixedRatioBlock` colocan la R con los inicios de
      la P y del QRS. `max_delay_s` devuelve el nuevo retardo entre picos, porque
      de él depende que no se corte la T entre trozos.
- [x] El QRS no empieza antes de que acabe la P. No hace falta recortar: el PR
      mínimo del editor son 80 ms y la P dura 55. Queda fijado en un test.
- [x] `measure` mide inicio a inicio. Los detectores de disociación siguen
      trabajando con la distancia entre picos: les importa la dispersión.
- [x] `measure` devuelve `NaN` en el QT si la T tiene amplitud cero.
- [x] Regenerar golden. Revisar ritmo a ritmo que solo cambia la colocación del
      QRS y que los ritmos sin conducción quedan iguales (diferencias por debajo de 1e-18 V).
- [x] Subir `ecg_engine.__version__` a 1.1.0.
- [x] Dejar constancia del cambio de señal en el commit.

**Resultado.** Solo se mueve el QRS; ninguna P cambia. En los ritmos sinusales, la
TSV, los bloqueos de primer grado y Mobitz I y el IAM se retrasa 12,25 ms; en el
paciente por defecto, 13,86. En el flutter se adelanta 5,25: allí no hay PR, pero
`FixedRatioBlock` usa la misma referencia. FA, TV, FV y bloqueo completo conservan
sus golden sin tocar.

**Cerrada cuando** pedir un PR produce ese PR, medido sobre el trazado, con
cualquier QRS; el bloqueo de primer grado sigue por encima de 200 ms; generar 10 s
de una vez o en trozos de 100 ms da la misma señal; y pasan las tres suites.

## Tarea 2 — Emparejar en un solo sitio

`derive_electrical_impulses` ya empareja P y QRS. Una segunda copia acabaría
contradiciéndola.

**Ficheros.** Crear `ecg_engine/pairing.py` y su test; modificar
`heart_engine/electrical.py`.

- [x] Extraer una función pura que reciba los eventos y `pairs_by_index`, y
      devuelva P conducidas, P bloqueadas y QRS sin P.
- [x] `electrical.py` la usa. Sus tests pasan sin tocarlos.

**Cerrada cuando** solo hay una lógica de emparejamiento y la salida eléctrica no
cambia.

**Resultado.** Salida idéntica byte a byte en los trece ritmos del catálogo y 32
pacientes, con ventanas de 10 s y de 250 ms. La función no habla de bloqueos, sino
de ondas sin QRS: en una FA o una disociación tampoco lo tienen.

## Tarea 3 — Fiduciales en el motor

**Ficheros.** Crear `ecg_engine/annotations.py` y `tests/unit/test_annotations.py`.

- [x] `annotate(events, *, atrial_organized, pairs_by_index, pr_is_measurable,
      sample_rate_hz, previous_r_s)` devuelve las anotaciones y la última R.
- [x] Los fiduciales salen de `target_extent_s` y de los componentes de la plantilla.
- [x] Tests por ritmo: sinusal completo; Mobitz I con PR creciente y una P sola;
      bloqueo completo y TV con P y QRS separados y `pr` nulo; flutter y FA sin
      `p`; FV sin anotaciones; paciente de 140 ms con QRS de 140.
- [x] Los intervalos coinciden con `measure` en ritmos regulares.
- [x] Los inicios y finales de P, QRS y T coinciden con los tramos de la
      electricidad para el mismo evento.
- [x] El resultado no depende de cómo se trocee la ventana, RR incluido.

**Cerrada cuando** la tabla de ritmos pasa y ningún golden cambia.

**Resultado.** El contraste con la electricidad vive en `heart-engine`, el único que
ve los dos lados. Con la P invisible (`p_scale=0`) `measure` publicaba un PR que no
se puede medir: ahora da `NaN`, como la anotación.

## Tarea 4 — Publicación

**Ficheros.** `ecg_api/cardiac.py`, `simulation.py`, `streaming.py`, sus tests y
`apps/web/src/types/ws-messages.ts`.

- [x] Campo `annotations` sobre `electrical_events`, con su marca de agua.
- [x] `SimulationManager` guarda la última R y la olvida al cambiar de época.
- [x] `sample_index` es `round(t_s × frecuencia)`; un test lo compara con el índice
      que el cliente deduce de los frames.
- [x] `stream_cardiac` publica también si solo hay anotaciones.
- [x] Tests: sin duplicados ni huecos entre publicaciones; en pausa no sale nada;
      un fármaco que reconstruye la fuente no mezcla épocas en el RR.

**Cerrada cuando** lo anunciado coincide con lo dibujado en una sesión de 60 s por
cada ritmo con latidos.

**Resultado.** Una fuente reconstruida empieza sin RR: la última R era de la vieja y
quizá de un instante que ya no va a ocurrir. La `sample_index` se comprobó contra el
pico real de la R en los frames codificados, con un error máximo de una muestra.

## Tarea 5 — Línea temporal en el cliente

**Ficheros.** Crear `apps/web/src/cardiac/annotation-timeline.ts` y su test;
modificar `useCardiacTimeline.ts` y `HeartModel.tsx`.

- [x] Patrón de `ElectricalTimeline`: `push` con época, descarte de huérfanos,
      `prune`, `clear`. Consultas: por ventana, la más próxima y la anterior o
      siguiente.
- [x] La poda vive hoy solo en `HeartModel`. Se mueve a un sitio que corra aunque
      la escena no esté montada, o una sesión sin corazón crecería sin límite.
- [x] Visible solo lo que termina antes de la última muestra del anillo.

**Cerrada cuando** ocho horas simuladas no acumulan anotaciones, con el corazón
montado y sin él.

**Resultado.** La poda vive en `useCardiacTimeline` y corre con los mensajes: lo que
hace crecer una cola es lo que la acota. Toda consulta pide el instante de la última
muestra y el latido aparece onda a onda, con cada intervalo cuando termina la última
onda que lo delimita. Si la fuente se reconstruye, la época corta por los dos lados:
se descarta la onda vieja que iba a terminar después y la nueva que habría empezado
antes. La más próxima se mide contra la extensión del latido, no contra su R.

## Tarea 6 — Brackets y resaltado

**Ficheros.** Crear `render/annotation-layer.ts` y su test; modificar
`overlay-layer.ts`, `MeasureOverlay.tsx`, `ECGWorkspace.tsx` y el panel de medida.

- [x] Interruptor «Ver anotaciones», apagado al congelar y al cambiar de sesión.
- [x] Brackets PR, QRS y QT sobre la tira activa; banda de la onda elegida en todas.
- [x] Posición por `findNearestRingPos`. Si el inicio o el final cae en un hueco de
      red, la onda no se pinta: pegarla al borde sería medir el hueco.
- [x] Correcto a 25, 50 y 100 mm/s y con el anillo dado la vuelta. Un bracket que
      cruza el cursor de escritura se corta, no atraviesa la tira.
- [x] Contraste suficiente en los dos temas y nunca color como única señal.
- [x] La exportación los incluye si están visibles.

**Cerrada cuando** los bordes caen en la muestra correcta en los tres zooms y el
canvas solo se redibuja al cambiar algo.

**Resultado.** Tres filas fijas al pie de la tira activa (la del cursor, la de la
última marca o la II) y rótulo siempre con nombre: un número suelto no es una
lectura. El latido bajo el cursor se rotula entero aunque no quepa. La banda marca la
onda elegida en todos los latidos a la vista. Tampoco se pinta la onda que tiene el
hueco en medio: en el anillo sus dos mitades están pegadas y mediría menos de lo que
dura. Color propio (`ecg.annotation`), porque en papel el cursor es del tono de la
rejilla; un test fija el contraste. En la aplicación, la R cae a una muestra como
mucho del pico real y solo faltan los latidos con un hueco de verdad.

## Tarea 7 — Herramientas y snap

**Ficheros.** `measure/tools.ts`, `session.ts`, `snap.ts`, `formulas.ts` y tests.

- [x] Herramientas PR, QRS y QT con cero marcas: leen la anotación más próxima al
      cursor. `compute` recibe hoy solo marcas y contexto: la anotación entra por el
      contexto, para no abrir otro camino.
- [x] El clic elige latido; `place` no puede añadir marcas cuando `markerCount` es 0.
- [x] Pico R: `t_s` de la anotación ventricular más próxima, dentro de ±150 ms. Se
      borra la heurística y su umbral. Sin anotación no engancha y lo dice, como hoy.
- [x] El voltaje sigue saliendo de la tira.

**Cerrada cuando** el RR de dos latidos es el de la anotación, con un error máximo
de una muestra, y en FV no engancha.

**Resultado.** El «como hoy» no era cierto: `snap` devolvía `snapped`, pero la interfaz
lo descartaba. Ahora lo dicen el rótulo del cursor y el panel. El pico R se busca por
la R y los intervalos por la extensión del latido, que es lo que se tiene debajo. Con
el teclado, Enter engancha también: antes medir un RR obligaba a acertar la muestra.
Una R en un hueco de red no engancha en la muestra vecina. El intervalo medido se
dibuja aunque las anotaciones estén apagadas. En la aplicación, el RR dio 800 ms
frente a 800,4 del motor.

## Tarea 8 — Inspector y paso por latido

**Ficheros.** Crear `ui/BeatInspector.tsx` y su test; modificar
`WorkspaceInspector.tsx` y `ECGWorkspace.tsx`.

- [x] Ficha del latido con sus intervalos y `—` donde hay `null`, rotulada «este
      latido» frente a «media de 10 s».
- [x] Anterior y siguiente, con botón y teclado. No usan las flechas del overlay,
      que ya mueven el cursor por muestras. Recorren también las P bloqueadas.
- [x] Si el latido sale de la ventana con zoom, la ventana lo sigue. Con el repaso
      abierto, elegir un latido lleva el cursor a su `t_s`.
- [x] Mismo texto en el canvas y en el DOM; respeta el alto de la columna del
      inspector.

**Cerrada cuando** se recorre un Mobitz I completo con el teclado y un lector de
pantalla.

**Resultado.** Re Pág y Av Pág, en la ficha y sobre el trazado. Se recorren los
latidos con su instante en el papel, P bloqueadas incluidas; la consulta «anterior o
siguiente» de la tarea 5 sobraba y se quitó. Los textos salen de
`measure/beat-text.ts`, que usan el canvas y la ficha, y una sola región viva anuncia
cada paso. Midiendo un intervalo, el paso lleva también la medida. Apareció un fallo
anterior: con zoom y el cursor de escritura fuera de la ventana, el repintado borraba
buena parte del trazado; corregido en `sweep-rebuilder.ts`. En la aplicación se recorrió un
Mobitz I (160, 210, 260, P sola) y se vio a 100 mm/s. Falta oírlo con un lector de
pantalla de verdad: lo comprobado es el texto que se anuncia.

## Tarea 9 — Cierre

- [x] Suites completas, y prueba en el navegador con sinusal, Mobitz I, bloqueo
      completo, FA, FV y un paciente con QRS ancho.
- [x] Crear `docs/fase-f2/estado.md` y actualizar `requisitos-del-sistema.md`.
- [x] Subir a `CLAUDE.md` la definición de PR y la regla del emparejamiento único.
- [ ] Revisión clínica de fiduciales y definición de PR, firmada por una persona.

**Resultado.** Los seis casos, en la aplicación y con lo que se vio, están en
`docs/fase-f2/estado.md`, junto con la lista de lo que hay que revisar y el hueco para
firmarlo. La definición de PR ya estaba en `CLAUDE.md` desde la tarea 1. Falta también
recorrer un Mobitz I con un lector de pantalla real.

## Fuera de alcance

Autoevaluación («marca dónde empieza el QRS»), medir entre derivaciones, ondas F
y f anotadas, onda U, QTc con otra fórmula y exportación a PDF. La autoevaluación
es el siguiente paso natural y merece su propio diseño.

## Riesgos

| Riesgo | Mitigación |
|---|---|
| El cambio de PR altera los golden y oculta una regresión | PR propia, tarea 0 antes y comparación ritmo a ritmo |
| El criterio de ±2,5σ no coincide con el ojo clínico | Es el que ya usa el motor; se revisa en la tarea 9 sin tocar el contrato |
| Una P enterrada en una TV parece visible porque tiene marca | Se rotula como dato del motor, no como lo que se aprecia en el papel |
| A frecuencias altas la T se solapa con la P siguiente | Se publican ambas; los rótulos se escalonan y no se inventa un corte |

## Orden

0 y 1 son PR separadas. 2, 3 y 4 forman la PR del servidor; de 5 a 8, la del
cliente; 9 cierra. La 3 necesita la 1 fusionada: sus tests fijan el PR.
