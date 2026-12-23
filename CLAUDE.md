# CLAUDE.md

Plataforma de simulación clínica de ECG. No es un dibujador de ondas: hay un motor fisiológico que genera la señal en las doce derivaciones, un motor de farmacología que modifica el estado del paciente, un corazón 3D que late con el mismo reloj que el trazado y una aplicación de escritorio que lo empaqueta todo. `apps/api/` sirve la señal por WebSocket en frames binarios a 10 Hz y publica las medidas y el estado fisiológico en JSON a 1 Hz; `apps/web/` es el puesto de simulación, con su sistema de diseño en `packages/ui-system/`.

**Uso previsto: docencia.** Si el producto se acerca a herramienta de apoyo clínico real, las implicaciones legales y regulatorias son otras. Mantener el posicionamiento como simulador formativo salvo decisión explícita en contra.

## Dónde está la verdad

Este fichero son reglas, no estado. El estado y el porqué de cada decisión viven en:

- `docs/fase-g/arquitectura.md` — el qué y el por qué de la aplicación de escritorio.
- `docs/fase-g/plan-de-fases.md` — las ocho sub-fases, con criterios de aceptación comprobables.
- `docs/fase-g/estado.md` — qué está hecho, qué falta y qué no puede hacerse sin comprar un certificado o levantar un servidor.
- `docs/fase-d/valvulas.md` — el ciclo de las cuatro válvulas y cómo se sintetizaron las poses.
- `docs/fase-h/propagacion-electrica.md` — especificación de la propagación eléctrica en el corazón 3D, implementada de H1 a H5.
- `docs/fase-h/estado.md` — qué está hecho de la fase H, qué se comprobó, en qué se apartó de la especificación y qué espera revisión humana (anatomía de H1, tiempos de H2, FPS en la máquina de referencia).
- `docs/fase-f2/estado.md` — anotaciones fisiológicas de cada latido: qué está hecho, qué se comprobó y la revisión clínica que falta por firmar.
- `docs/fase-i/camaras-huecas.md` y `docs/fase-i/estado.md` — el corazón hueco: pared, campo de movimiento, volumen y sangre, con lo que falta por revisar.
- `docs/requisitos-del-sistema.md` y `docs/instalacion.md`.
- `Instrucciones.md.txt` e `Instrucciones_Electrocardiograma.md` — el brief original, como contexto histórico.

Al cerrar una fase, el relato va a su `estado.md`. Aquí solo sube lo que se convierte en regla.

## Cómo arrancar

```bash
arrancar.bat
```

Levanta Postgres en Docker (abriendo Docker Desktop si hace falta), aplica migraciones, arranca API y frontend en ventanas separadas y abre el navegador. `parar.bat` detiene el contenedor, que es lo único que queda en segundo plano al cerrar las ventanas.

Frontend en `http://localhost:5600`, API en `http://localhost:8200`. **No son los puertos por defecto, y es a propósito:** el 5173 de Vite y el rango 7990-8089 caen en bloques que Windows reserva para sí en la máquina de desarrollo (Hyper-V y Docker los piden al arrancar). El síntoma no es «puerto ocupado» sino `WinError 10013`, un error de permisos. `arrancar.bat` comprueba que el puerto se pueda escuchar antes de levantar nada y admite `set PUERTO_API=...`. Los rangos reservados se ven con `netsh interface ipv4 show excludedportrange protocol=tcp`.

Escritorio (Tauri 2): `cd apps/desktop && npm run dev`, o `npm run build` para el instalador.

Para ver lo que produce el motor sin montar nada más:

```bash
cd packages/ecg-engine && uv run --extra viz python tools/render_rhythms.py
```

Escribe los trazados en formato de papel de ECG en `tools/output/`.

## Invariantes

Reglas que no se deducen leyendo el código y que, si se rompen, rompen algo.

**Farmacología aislada.** `packages/pharmacology-engine/` no importa nada de `ecg-engine`, y hay un test que lo verifica leyendo los imports de cada módulo. Su única salida es `PhysiologyState`, y `apps/api/src/ecg_api/pharmacology/projection.py` es el único punto del sistema donde ese estado se traduce a `EngineParams`. El resto del estado fisiológico viaja por el canal JSON `pharmacology` a 1 Hz.

**Añadir una molécula es añadir un YAML** en `packages/pharmacology-engine/src/pharmacology_engine/catalog/data/`. Si alguna vez obliga a tocar código fuera de ahí, la arquitectura ha fallado.

**El fármaco entra por el mando que le toca.** En los ritmos con mandos propios lo declara `RHYTHM_DRIVES`: la sinusal mueve la aurícula de un bloqueo completo, la automaticidad los focos (escape, taquicardia ventricular) y la conducción AV el grado de bloqueo del flutter; un paciente inventado responde igual, con su aurícula, su escape y su bloqueo. El efecto va en escalones del 5 % porque cada cambio de mando reconstruye la fuente, y el pulso que se publica es el que genera el motor, no el que calcula la farmacología.

**La hemodinámica pasa por `circulation_adjusted`** antes de publicarse, que la corrige con el perfil mecánico del ritmo: sin sístole ventricular no hay tensión, ni gasto, ni respiración, por mucho que la farmacología sepa calcularlas.

**La fisiología vive en `MechanicalProfile`**, no en el cliente. Los instantes del ciclo los manda el servidor (`packages/heart-engine/src/heart_engine/valves.py`) —cuatro por sístole para las válvulas, no dos, porque entre el cierre auriculoventricular y la apertura de las sigmoideas hay contracción y relajación isovolumétricas—; del cliente es solo cómo transcurre el viaje entre esos instantes. La patada auricular es la sístole auricular leída de la misma línea temporal, así que una fibrilación auricular se lleva la onda A por delante sin ningún caso especial.

**Las cámaras son huecas y el volumen manda.** `heart.glb` lleva por estructura una pared y una sangre, y dos luces que solo se comunican por las válvulas. El servidor declara en cada latido cuánto se vacía y cómo se llena el ventrículo, `contractionForVolume` deduce la postura y la sangre se coloca por mililitros: nunca al revés. Animar una contracción y dejar que el volumen salga solo dio un ventrículo que crecía en sístole durante meses.

**Todo se deforma con un solo campo** (`motion/heart-motion.json`): pared, sangre, valvas y conducción. Una pieza con su propia escala o su propio pivote se despega de las demás.

**Las valvas se validan en siete puntos del recorrido**, compuestos con la misma cuenta que hace la GPU: que no asomen del órgano y que al abrirse no se hundan en la pared. Validar solo las dos poses extremas da por bueno lo que al usuario se le ve asomar: ha fallado así dos veces.

**La escala del trazado la negocian las dos dimensiones**, no solo el ancho. El papel encoge —milímetro más pequeño, cuadrícula igual de cuadrada, los mismos 250 mm a lo ancho— hasta que los 40 mm de tira a 10 mm/mV caben en el alto disponible, y solo si ni al mínimo de escala caben se baja la ganancia. Sacarla del ancho a secas descarta de oficio la ganancia estándar. El reparto lo calcula `computeLayoutMetrics` (`apps/web/src/render/layout-engine.ts`, campo `ecgWidthPx`), y el sobrante horizontal es del corazón 3D, no una franja vacía. En esa columna manda el inspector: pide primero su alto natural y el escenario scrollea con lo que quede, con suelo de 220 px. El marco del corazón ocupa ese sobrante entero, alto incluido, y el precio lo paga la cámara: con `fov` vertical un lienzo estrecho recorta el modelo por los costados, así que encuadra por el lado corto (`framingRadius`).

**Un replay solo es verificable si la sesión guarda la versión del motor farmacológico.** Las administraciones se registran en `drug_administrations` y los casos inventados en `custom_patients`; cambiar el motor sin registrar su versión convierte el historial en algo que ya no se puede reproducir.

**La electricidad es la tercera línea temporal, con el mismo reloj.** El servidor manda los instantes de cada tramo (`heart-engine/electrical.py`, dentro de `cardiac_events`) y el cliente solo interpola el pulso; despolarización y contracción no se funden, para que una disociación electromecánica pueda existir. El origen de un impulso lo declaran el catálogo (`atrial_origin`), la `PatientSpec` y las políticas (`pairs_by_index`), nunca se deduce emparejando índices. Su ventana se publica adelantada, pero siempre dentro de `RENDER_MARGIN_S`: anunciar un evento que el motor aún no ha fijado sería anunciar lo que quizá no se dibuje.

**Qué P provoca cada QRS se decide en un solo sitio**, `pair_atrioventricular` (`ecg_engine/pairing.py`). Lo usan la propagación eléctrica y las anotaciones; una segunda copia acabaría enseñando un latido conducido en el corazón y bloqueado en el papel.

**Las ondas las anota el motor y el cliente no detecta ninguna.** Los fiduciales salen de la plantilla que dibuja el latido (`annotations.py`) y viajan en `cardiac_events`, con la misma ventana y la misma marca de agua que la electricidad; `null` significa que eso no existe, no que falle. El cliente solo enseña ondas que ya están enteras en el papel, no pinta la que tenga un hueco de red y empieza con las anotaciones apagadas: dar la respuesta antes de medir anula el ejercicio. La ficha de un latido y la media de diez segundos no se funden.

**Los tiempos de activación son datos con fuente.** Viven en `packages/heart-engine/src/heart_engine/data/activation-timing.yaml`, con referencia completa por valor, `version` y `revision_clinica`. Un valor sin fuente no entra: el motor usa el límite que ya marca el trazado y el YAML lo lista en `sin_fuente`.

**Lo que dibuja el corazón es función pura del tiempo.** Pose, válvulas, pulso, tejido y actividad continua se calculan del instante y de las líneas temporales, sin nada acumulado entre fotogramas; lo caótico lleva semilla fija. Por eso el repaso del trazado congelado funciona: mueve un cursor (`PlaybackClock`) y nunca consume el buffer ni habla con el servidor. La poda de las líneas temporales es contra la cabeza del directo, con margen igual al papel, y va con los mensajes (`useCardiacTimeline`), no con el dibujo: tiene que correr aunque la escena no esté montada.

**La geometría del corazón se genera, no se edita a mano**, y en este orden, porque cada paso lee el anterior: `docs/fase-i/build-chambers.py`, `docs/fase-h/build-conduction-paths.py` y `build-activation-map.py`. Los tres validan antes de escribir y regeneran idéntico con `--check`. Ningún módulo de la propagación pregunta por un `rhythm_id`, y un test lo comprueba.

**Golden signals en tres niveles.** Si cambia la señal de un ritmo, es cambio intencional o es regresión. No hay tercera opción.

**El esquema de base de datos es portable.** Con `with_variant`, Postgres recibe `JSONB` y `UUID` nativos y SQLite `JSON` y `CHAR(32)`; los tests corren contra los dos (`ECG_TEST_DB=postgres|sqlite`). Y hay modo degradado: la aplicación arranca sin base de datos, `/api/health` lo declara en `persistence` y `/api/sessions` responde 503 con el motivo.

**La lógica clínica no vive en la UI.** Vive en especificaciones, tests, datasets y reglas versionadas. Los escenarios se diseñan como especificaciones declarativas —estado inicial, eventos, condiciones, transiciones, resultados esperados—, no como pantallas, y nada se simula con `if/else` disperso. Claude no es fuente de verdad clínica.

## Catálogo

Doce ritmos más `custom_patient`, que no es un ritmo sino un hueco que rellena el usuario: lo eléctrico viaja como `PatientSpec` (`packages/ecg-engine/src/ecg_engine/patient.py`) dentro de `EngineParams` y lo hemodinámico alimenta el basal del motor farmacológico; la API reparte las dos mitades. Los intervalos se cumplen: pedir un QRS de 140 ms produce una señal en la que `measure` mide 140. El PR va del inicio de la P al inicio del QRS, como en papel, aunque los eventos marquen picos: la conversión vive solo en `onset_shift_s` (`beat.py`), y la usan la conducción al colocar y `measure` al medir. La plantilla de latido se reconstruye del propio `template_id`, que lleva la especificación escrita dentro (`custom_beat.py`), así que no hay registro global que crezca ni golden que pierda su significado.

`heart_rate_hz` significa siempre lo mismo, el pulso ventricular. Tres ritmos tienen dos marcapasos y no caben en una sola frecuencia, así que declaran los suyos en `rhythm_parameters` y el motor **calcula** el ventricular (`derived_rate_hz`) en vez de aceptarlo: el flutter (aurícula y grado de bloqueo), la taquicardia ventricular (su foco) y el bloqueo completo (sinusal y escape por separado). La fibrilación ventricular sí es de frecuencia fija, que ahí es verdad clínica.
