# Fase F2 — estado de implementación

Qué hacen las anotaciones fisiológicas, qué se comprobó ejecutándolas y qué espera a una persona. El plan, con el resultado de cada tarea, es `docs/superpowers/plans/2026-11-30-ecg-anotaciones-f2.md`.

Última revisión: 30 de noviembre de 2026, sobre `0b8aa17`. Motor de ECG 1.1.0.

## Resumen

| Parte | Estado | Dónde entró | Pendiente de una persona |
|---|---|---|---|
| PR de inicio a inicio | Hecha | PR 52 | Firmar la definición de PR |
| Tests de los motores en la CI | Hecha | PR 53 | — |
| Emparejamiento, fiduciales y publicación | Hecha | PR 55 | Revisión clínica de los fiduciales |
| Línea temporal, brackets, herramientas y ficha | Hecha | PR 56 | Prueba con un lector de pantalla real |

La programación está terminada. F2 no se da por cerrada hasta que alguien con criterio clínico firme la revisión del final.

## Cómo funciona

El motor sabe dónde empieza y acaba cada onda porque la ha dibujado él. `annotate` (`ecg_engine/annotations.py`) lo lee de la plantilla del latido, sin detectar nada en la señal, y la API lo publica en `cardiac_events.annotations` con la misma ventana y la misma marca de agua que la electricidad. El cliente guarda esas anotaciones en `AnnotationTimeline` y solo enseña las ondas que ya están enteras en el papel.

Con el trazado congelado se puede encender «Ver anotaciones», que empieza apagado para no dar la respuesta antes de que el alumno mida. Enseña los brackets de PR, QRS y QT en la tira activa y, si se elige, una onda resaltada en todas. Las herramientas PR, QRS y QT leen el intervalo del latido que se pulse. El enganche a pico R usa la R del motor y, si no hay ninguna a 150 ms, lo dice. La ficha «Este latido» recorre los latidos con botones o con Re Pág y Av Pág, incluidas las P que no conducen.

## Decisiones que conviene conocer

**Qué es una anotación.** Un latido con su P dentro, si la tiene, o una P suelta que no conduce. `null` significa que eso no existe aquí, nunca que haya fallado: una FA no tiene P y una P bloqueada no tiene QRS.

**Este latido y la media no son lo mismo.** La ficha describe un latido y el panel del ritmo promedia diez segundos. En un Mobitz I ninguno de los PR coincide con la media, y los rótulos lo dicen.

**Una onda con un hueco de red no se pinta.** Ni con el hueco en un extremo ni con el hueco en medio: en el anillo las dos mitades están pegadas y el bracket mediría menos de lo que dura.

**La época es una frontera del trazado.** Cuando la fuente se reconstruye, se descartan las ondas viejas que iban a terminar después y las nuevas que habrían empezado antes. El primer latido de una sesión puede quedarse por eso sin P o sin QRS.

**La poda va con los mensajes.** Vive en `useCardiacTimeline`, que es quien hace crecer las colas, y corre aunque la escena 3D no esté montada.

## Tests ejecutados

En local, el 30 de noviembre de 2026, sobre `0b8aa17`:

| Suite | Resultado |
|---|---|
| `packages/ecg-engine`, con golden y benchmarks | 663 pasan, 4 omitidos |
| `packages/heart-engine` | 77 pasan |
| `packages/pharmacology-engine` | 111 pasan |
| `apps/api` con SQLite | 355 pasan; los 2 de migración dan error por falta de Postgres en local |
| `apps/api` con Postgres y con SQLite, en la CI de la PR 56 | en verde |
| `apps/web` y `packages/ui-system` | sin errores de tipos; 795 pasan en 76 ficheros |
| `build-conduction-paths.py --check` y `build-activation-map.py --check` | idénticos a lo versionado |

Los de `apps/desktop` no se ejecutaron en local: F2 no toca Rust, y su trabajo de la CI pasó.

## Prueba en el navegador

Con la API en marcha y el ritmo de verdad, congelando a los doce segundos y recorriendo los latidos con los eventos de teclado:

| Caso | Lo que se vio |
|---|---|
| Sinusal normal | PR 160, QRS 87 y QT 400 ms en todos los latidos completos; la R, en la muestra exacta del pico de II |
| Mobitz I | PR de 160, 210 y 260 ms y después una P que no conduce, ciclo tras ciclo |
| Bloqueo completo | QRS de 130 ms cada 1500 ms sin PR, y las P por su cuenta |
| Fibrilación auricular | QRS y QT sin P ni PR, con el RR irregular |
| Fibrilación ventricular | Ningún latido, y la interfaz lo dice |
| Paciente con QRS de 220 ms, PR de 180 y QT de 460 | Ficha, panel y trazado dan 220, 180 y 460 |

En los seis casos las anotaciones estaban apagadas al congelar. También se vieron los dos temas, 25, 50 y 100 mm/s, y el PNG del puesto, que las incluye si están a la vista y no si se apagan.

El panel del navegador limita el refresco, así que se usó un temporizador en lugar del de pantalla. Eso produjo huecos de señal reales, y los latidos que faltaban eran justo los que caían en ellos. No sirve, en cambio, para juzgar la fluidez.

## Un fallo anterior que apareció por el camino

Con zoom y el cursor de escritura fuera de la ventana, el repintado borraba buena parte del trazado: daba a la banda de barrido la vuelta a la ventana en vez de al anillo. Corregido en `render/sweep-rebuilder.ts`, con tests que fallan sin el arreglo.

## Lo que falta

**Lector de pantalla.** Se comprobó el texto que se anuncia en cada paso, no cómo suena. Hay que recorrer un Mobitz I con NVDA o Narrador.

**Revisión clínica.** La firma una persona; Claude no es fuente de verdad clínica. Hay que mirar, con los trazados delante:

1. Que el inicio y el final de P, QRS y T, que el motor sitúa a ±2,5 desviaciones típicas, caen donde los pondría alguien que mide a mano.
2. Que el PR va del inicio de la P al inicio del QRS, y que los valores del catálogo son correctos con ese significado.
3. Que es aceptable publicar una P que en el papel no se distingue, como la enterrada en una TV, por ser un dato del motor.
4. Que el QTc de cada latido, con Bazett sobre el RR anterior, no confunde con RR muy irregular: en la FA de la prueba fue de 356 a 673 ms con un QT fijo de 400.

| Revisado por | Cargo | Fecha | Resultado |
|---|---|---|---|
| | | | |
