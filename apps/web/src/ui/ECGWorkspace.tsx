import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppShell,
  Badge,
  Panel,
  SectionTitle,
  Sidebar,
  StatusBar,
  Tooltip,
} from "@ui-system";
import { getTheme, setTheme, type ThemeName } from "@ui-system/themes/index";
import { SessionRuntime } from "../simulation-runtime/session-runtime";
import { CatalogClient } from "../simulation-runtime/catalog-client";
import { describeClose } from "../simulation-runtime/close-reasons";
import { INTENDED_USE_FULL, INTENDED_USE_SHORT } from "./intended-use";
import { captureElement } from "../render/dom-snapshot";
import { useSessionStore } from "../state/session-store";
import { RhythmSelector } from "./RhythmSelector";
import { BasicControlPanel } from "./BasicControlPanel";
import { AdvancedControlPanel } from "./AdvancedControlPanel";
import { AxisControl } from "./AxisControl";
import { PharmacologyPanel } from "./PharmacologyPanel";
import { PatientEditor } from "./PatientEditor";
import { EcgDisplay } from "./EcgDisplay";
import { HeartScene } from "./Cardiac3D/HeartScene";
import { MeasureOverlay, type MeasureOverlayHandle } from "./MeasureOverlay";
import { WorkspaceHeader } from "./WorkspaceHeader";
import { WorkspaceInspector } from "./WorkspaceInspector";
import type { ConductionStructure } from "./Cardiac3D/ConductionSystem/conduction-structures";
import { useCardiacTimeline } from "./Cardiac3D/useCardiacTimeline";
import { extentOf } from "../cardiac/annotation-timeline";
import { isSameBeat } from "../measure/beat-text";
import { beatsOnPaper, type WaveName } from "../render/annotation-layer";
import type { BeatAnnotationPayload } from "../types/ws-messages";
import { PlaybackClock } from "../cardiac/playback-clock";
import { ReviewCursor, type ReviewCursorHandle } from "./review/ReviewCursor";
import { ReviewTransport } from "./review/ReviewTransport";
import { LadderPanel } from "./ladder/LadderPanel";
import { reviewSnapshotLines, useReview } from "./review/useReview";
import { useLayoutMetrics } from "./hooks/useLayoutMetrics";
import { useSimulationRuntime } from "./hooks/useSimulationRuntime";
import { composeSnapshotLines, useSweepRenderer } from "./hooks/useSweepRenderer";
import { formatClock, useClock } from "./hooks/useClock";
import { useExport } from "./hooks/useExport";
import type { MeasurementSession } from "../measure/session";
import type { SnapMode } from "../measure/snap";
import type { ToolId } from "../measure/tools";
import {
  columnsForLayout,
  leadColumnsForLayout,
  rowsForLayout,
  type LayoutId,
} from "../render/layout";
import {
  REFERENCE_PAPER_SPEED_MM_S,
  type Compression,
  type GainSetting,
} from "../render/layout-engine";
import { clampStart, followSpan, nextPaperSpeed } from "../measure/zoom";
import { CUSTOM_PATIENT_ID, type RhythmDetail } from "../types/rhythms";
import { DEFAULT_PATIENT, type PatientPayload } from "../types/patients";
import styles from "./ECGWorkspace.module.css";

const DEFAULT_VARIABILITY = {
  respiration_hz: 0.25,
  rsa_fraction: 0.04,
  amplitude_fraction: 0.03,
  rr_jitter_fraction: 0.015,
};
const SILENT_NOISE = { emg_v: 0, mains_v: 0, baseline_v: 0, motion_v: 0, clip_v: null };
const DEFAULT_AXIS = {
  orientation_deg: 50,
  p_offset_deg: 3.4,
  qrs_offset_deg: 0,
  st_offset_deg: 0,
  t_offset_deg: 0,
};
const DEFAULT_SAMPLE_RATE_HZ = 500;

/** Los valores de partida de los mandos de un ritmo, tal y como los declara
 * el catálogo. */
function defaultRhythmValues(rhythm: RhythmDetail): Record<string, number> {
  return Object.fromEntries(
    Object.entries(rhythm.rhythm_parameters ?? {}).map(([name, range]) => [
      name,
      range.default,
    ])
  );
}
/** Cuánto se espera antes de mandar al servidor un cambio del editor de
 * paciente. Ver el efecto que lo usa. */
const PATIENT_APPLY_DELAY_MS = 200;

/** El indicador es clínico, no técnico: en pantalla no aparece nunca un
 * "46 px/tira", porque ni el médico ni el alumno saben qué hacer con ese
 * número. La explicación va en el tooltip. */
const COMPRESSION_LABEL: Record<Compression, string> = {
  normal: "Normal",
  compact: "Vista compacta",
  "very-compact": "Vista muy compacta",
};
const COMPRESSION_TONE = {
  normal: "ok",
  compact: "warning",
  "very-compact": "critical",
} as const;
const COMPRESSION_HINT =
  "Altura disponible insuficiente para la representación óptima de 12 derivaciones.";

/** Lo mínimo que se le deja al corazón a lo ancho.
 *
 * Por debajo de esto el modelo se ve de lejos y los mandos de vista se
 * amontonan: es el ancho a partir del cual la escena sigue siendo útil. Si el
 * ECG necesita menos de lo disponible, el corazón se queda con todo el resto y
 * no solo con este mínimo. */
const HEART_MIN_WIDTH_PX = 260;
/** El aire entre el ECG y el corazón. Es `--space-3`, y se descuenta del ancho
 * disponible porque el reparto lo calcula el motor de layout, no el CSS. */
const STAGE_GAP_PX = 12;

export interface ECGWorkspaceProps {
  wsUrl: string;
  apiBaseUrl: string;
  /** Token del modo escritorio. Vacío en navegador: ahí el backend no lo
   * exige, porque no está al alcance de cualquier proceso de la máquina. */
  backendToken?: string;
  webSocketFactory?: (url: string, protocols?: string[]) => WebSocket;
}

/** Esperas entre reintentos de conexión. */
const RETRY_DELAYS_MS = [2000, 5000, 15000];
/** Sin cierre limpio (1006), servidor que se va (1001) o reinicia (1012). */
const RETRYABLE_CLOSE_CODES = new Set([1001, 1006, 1012]);

export function ECGWorkspace({
  wsUrl,
  apiBaseUrl,
  backendToken = "",
  webSocketFactory,
}: ECGWorkspaceProps) {
  const runtime = useMemo(
    () => new SessionRuntime(wsUrl, webSocketFactory, backendToken),
    [wsUrl, webSocketFactory, backendToken]
  );
  const catalogClient = useMemo(
    () => new CatalogClient({ baseUrl: apiBaseUrl, token: backendToken }),
    [apiBaseUrl, backendToken]
  );
  const store = useSessionStore();

  const [selectedRhythm, setSelectedRhythm] = useState<RhythmDetail | null>(null);
  const [advancedMode, setAdvancedMode] = useState(false);
  const [layout, setLayout] = useState<LayoutId>("6");
  const [themeName, setThemeName] = useState<ThemeName>("dark");
  const [gain, setGain] = useState<GainSetting>("auto");
  const [hasConnectedOnce, setHasConnectedOnce] = useState(false);
  // El congelado es LOCAL y no espera al servidor: el usuario ve el trazado
  // parado en el mismo frame en que pulsa. El `pause` viaja en paralelo para
  // que el motor deje de generar.
  const [isFrozen, setIsFrozen] = useState(false);
  // El zoom es una herramienta de congelado: en marcha, la ventana visible es
  // donde escribe el barrido, y cambiarla a mitad de escritura deja el cursor
  // fuera de pantalla. Al reanudar se vuelve a la velocidad de referencia.
  const [paperSpeedMmS, setPaperSpeedMmS] = useState<number>(REFERENCE_PAPER_SPEED_MM_S);
  const [viewStartRingPos, setViewStartRingPos] = useState(0);
  const [magnifier, setMagnifier] = useState(false);
  // Apagadas al congelar y al cambiar de sesión: lo primero que hace quien
  // congela es mirar el trazado, y enseñarle ya las ondas marcadas le quita
  // el ejercicio de encontrarlas.
  const [showAnnotations, setShowAnnotations] = useState(false);
  const [highlight, setHighlight] = useState<WaveName | null>(null);
  const [selectedBeat, setSelectedBeat] = useState<BeatAnnotationPayload | null>(null);
  // El paciente inventado vive aquí y no dentro del editor: es un parámetro
  // de la simulación como la frecuencia o el ruido, y al cambiar de ritmo y
  // volver tiene que seguir siendo el mismo paciente.
  const [patient, setPatient] = useState<PatientPayload>(DEFAULT_PATIENT);
  const isCustomPatient = store.selectedRhythmId === CUSTOM_PATIENT_ID;
  // El último paciente que ya viaja hacia el servidor, por `start` o por
  // `update`. Sin él, elegir el paciente personalizado mandaba el `start` con
  // el paciente y, 200 ms después, un `update` con el mismo: el motor
  // reconstruía la fuente sin motivo y el trazado daba un salto al arrancar.
  const appliedPatientRef = useRef<PatientPayload | null>(null);

  const leadColumns = useMemo(() => leadColumnsForLayout(layout), [layout]);
  const sampleRateHz = store.sampleRateHz ?? DEFAULT_SAMPLE_RATE_HZ;
  const theme = getTheme(themeName);

  useSimulationRuntime(runtime);

  const { containerRef, metrics } = useLayoutMetrics({
    rowCount: rowsForLayout(layout),
    columnCount: columnsForLayout(layout),
    gain,
    paperSpeedMmS,
    reservedWidthPx: HEART_MIN_WIDTH_PX + STAGE_GAP_PX,
  });

  // La ventana visible del anillo. A la velocidad de referencia son los
  // segundos completos de la tira; al hacer zoom, la misma cuenta da menos
  // muestras porque `stripSeconds` se deriva de la velocidad vigente.
  const measureView = useMemo(
    () => ({
      startRingPos: viewStartRingPos,
      visibleSamples: Math.round(metrics.stripSeconds * sampleRateHz),
    }),
    [viewStartRingPos, metrics.stripSeconds, sampleRateHz]
  );

  const { registerTrace, registerGrid, isAwaitingSignal, composeSnapshot, getMeasureSource } =
    useSweepRenderer({
      runtime,
      leadColumns,
      sampleRateHz,
      metrics,
      theme,
      frozen: isFrozen,
      view: measureView,
    });

  const measureOverlayRef = useRef<MeasureOverlayHandle>(null);

  const playbackClock = useMemo(() => new PlaybackClock(runtime.buffer), [runtime]);
  // Las líneas temporales del corazón viven aquí y no dentro de la escena: el
  // repaso las necesita para saltar de tramo en tramo y nombrar la fase, y
  // tienen que ser las mismas que dibuja el corazón.
  const cardiac = useCardiacTimeline(runtime, playbackClock);
  // Lo que se conserva por detrás de la cabeza del directo es lo que abarca
  // el papel: más allá el repaso no puede llegar.
  // Es la misma cuenta con la que `useSweepRenderer` dimensiona el anillo: el
  // ancho de la tira a la velocidad de papel de referencia.
  playbackClock.retentionS =
    metrics.stripWidthPx / (REFERENCE_PAPER_SPEED_MM_S * metrics.viewportScalePxPerMm);
  const reviewCursorRef = useRef<ReviewCursorHandle>(null);
  const reviewTimeRef = useRef<HTMLSpanElement>(null);
  const reviewPhaseRef = useRef<HTMLSpanElement>(null);
  const reviewSliderRef = useRef<HTMLInputElement>(null);
  const review = useReview({
    runtime,
    frozen: isFrozen,
    clock: playbackClock,
    electrical: cardiac.electrical,
    getMeasureSource,
    sampleRateHz,
    metrics,
    view: measureView,
    onFollow: setViewStartRingPos,
    cursor: reviewCursorRef,
    timeLabel: reviewTimeRef,
    phaseLabel: reviewPhaseRef,
    slider: reviewSliderRef,
  });
  const hideAnnotations = useCallback(() => {
    setShowAnnotations(false);
    setHighlight(null);
  }, []);
  const resetBeats = useCallback(() => {
    hideAnnotations();
    setSelectedBeat(null);
  }, [hideAnnotations]);
  useEffect(() => {
    runtime.on("started", resetBeats);
    return () => runtime.off("started", resetBeats);
  }, [runtime, resetBeats]);
  // Lo mismo que recrea los anillos: el latido elegido ya no está en el papel.
  useEffect(
    () => setSelectedBeat(null),
    [leadColumns, metrics.stripWidthPx, metrics.viewportScalePxPerMm, sampleRateHz]
  );

  // Los dos memorizados: el overlay repinta cuando cambian, y el reloj de la
  // barra de estado vuelve a renderizar el puesto cada segundo.
  const stripLayout = useMemo(() => ({ leadColumns, metrics }), [leadColumns, metrics]);
  const annotationSettings = useMemo(
    () => (showAnnotations ? { timeline: cardiac.annotations.current, highlight } : null),
    [showAnnotations, highlight, cardiac.annotations]
  );
  const listBeats = useCallback(() => {
    const ring = getMeasureSource()?.indexRing;
    return ring ? beatsOnPaper(cardiac.annotations.current, ring, sampleRateHz) : [];
  }, [getMeasureSource, cardiac.annotations, sampleRateHz]);
  const frozenBeats = isFrozen ? listBeats() : [];
  const beatIndex = frozenBeats.findIndex((beat) => isSameBeat(beat, selectedBeat));

  const viewRef = useRef(measureView);
  viewRef.current = measureView;
  const seekReview = review.seek;
  /** Elige un latido: el cursor del repaso va a su instante, y la ventana lo
   * sigue si con el zoom no se ve entero. */
  const focusBeat = useCallback(
    (beat: BeatAnnotationPayload) => {
      setSelectedBeat(beat);
      seekReview(beat.t_s);
      const ring = getMeasureSource()?.indexRing;
      if (!ring) return;
      const [firstS, lastS] = extentOf(beat);
      const first = ring.findNearestRingPos(Math.round(firstS * sampleRateHz));
      const last = ring.findNearestRingPos(Math.round(lastS * sampleRateHz));
      if (first === null || last === null) return;
      const start = followSpan(first, last, viewRef.current, ring.capacity);
      if (start !== null) setViewStartRingPos(start);
    },
    [getMeasureSource, sampleRateHz, seekReview]
  );
  const stepBeat = (direction: 1 | -1) => {
    const beats = listBeats();
    // Sin latido elegido se empieza por el extremo del que se viene: hacia
    // atrás por el último, que es donde se congeló.
    const from =
      beatIndex >= 0 ? beatIndex + direction : direction > 0 ? 0 : beats.length - 1;
    const beat = beats[from];
    if (!beat) return;
    focusBeat(beat);
    measureOverlayRef.current?.measureBeat(beat);
  };
  // Estable: el overlay limpia la sesión cuando cambia, y con otra función en
  // cada renderizado se llamarían el uno al otro sin fin.
  const handleMeasure = useCallback(
    (session: MeasurementSession) => {
      setMeasureSession(session);
      if (session.result?.kind === "interval" && session.result.beat) {
        focusBeat(session.result.beat);
      }
    },
    [focusBeat]
  );
  /** El puesto entero, que es la unidad que se exporta como imagen. */
  const shellRef = useRef<HTMLDivElement>(null);
  const [measureSession, setMeasureSession] = useState<MeasurementSession | null>(null);
  // La estructura de conducción elegida en el corazón. Aquí y no en la escena
  // porque su ficha se lee en el inspector, que es la columna de leer.
  const [conductionStructure, setConductionStructure] =
    useState<ConductionStructure | null>(null);
  const [followStructure, setFollowStructure] = useState(false);

  const now = useClock();
  const clock = formatClock(now);

  // El sello va DENTRO de la imagen, no solo en el nombre del fichero: un
  // fichero se renombra y la imagen se queda sin fecha.
  const snapshotWithStamp = useCallback(
    () =>
      composeSnapshot({
        stamp: clock,
        overlay: measureOverlayRef.current?.getCanvas() ?? null,
        readout: [
          ...composeSnapshotLines(isFrozen ? measureSession : null),
          // En el repaso, la captura dice de qué instante y de qué fase es el
          // corazón que enseña: el trazado congelado y el corazón ya no son
          // del mismo momento si no se dice.
          ...reviewSnapshotLines(playbackClock, cardiac.electrical.current),
        ],
      }),
    [composeSnapshot, clock, isFrozen, measureSession, playbackClock, cardiac.electrical]
  );

  // Lo que se exporta es el puesto entero, no el ECG suelto: la ganancia, la
  // velocidad, el ritmo elegido, los fármacos y las medidas están en los
  // paneles, y una imagen sin ellos no se puede leer después.
  //
  // Las tiras entran solas: cada canvas del DOM se rasteriza por separado, así
  // que las dos capas de cada derivación —rejilla y trazo— y el overlay de
  // medición se superponen en la captura igual que en pantalla. El trazado se
  // compone aquí únicamente para saber si hay algo que exportar; el mismo
  // canvas es el respaldo si la captura del puesto falla.
  const captureWorkstation = useCallback(async () => {
    const shell = shellRef.current;
    if (!shell || !snapshotWithStamp()) return null;
    return captureElement(shell, {
      background: theme.surface.background,
      scale: window.devicePixelRatio || 1,
    });
  }, [snapshotWithStamp, theme]);

  const { exportPng, toggleRecording, isRecording, exportError } = useExport({
    composeSnapshot: captureWorkstation,
    composeTraceOnly: snapshotWithStamp,
  });

  const hasSession =
    store.connectionState === "running" || store.connectionState === "paused";

  const toggleFreeze = () => {
    resetBeats();
    if (isFrozen) {
      setIsFrozen(false);
      // El zoom no sobrevive al descongelado: en marcha la ventana visible es
      // donde escribe el barrido.
      setPaperSpeedMmS(REFERENCE_PAPER_SPEED_MM_S);
      setViewStartRingPos(0);
      setMagnifier(false);
      runtime.resume();
    } else {
      setIsFrozen(true);
      runtime.pause();
    }
  };

  const handleZoom = useCallback((direction: 1 | -1) => {
    setPaperSpeedMmS((current) => nextPaperSpeed(current, direction));
    // Al cambiar de escalón la ventana cambia de tamaño; volver al origen es
    // predecible y evita quedarse mirando un tramo que ya no es el que había
    // debajo del cursor.
    setViewStartRingPos(0);
  }, []);

  const handlePan = useCallback(
    (deltaSamples: number) => {
      const source = getMeasureSource();
      if (!source) return;
      setViewStartRingPos((start) =>
        clampStart(
          start - deltaSamples,
          measureView.visibleSamples,
          source.capacity,
          source.indexRing.writtenCount
        )
      );
    },
    [getMeasureSource, measureView.visibleSamples]
  );

  // El CSS toma su juego de custom properties del atributo del elemento raíz.
  useEffect(() => {
    setTheme(themeName);
  }, [themeName]);

  useEffect(() => {
    if (store.connectionState === "connected" || store.connectionState === "running") {
      setHasConnectedOnce(true);
    }
  }, [store.connectionState]);

  const handleRhythmSelect = (rhythmId: string, detail: RhythmDetail) => {
    setSelectedRhythm(detail);
    store.selectRhythm(rhythmId);
    // Un ritmo nuevo arranca un trazado nuevo: dejarlo congelado mostraría el
    // ritmo anterior detenido mientras el motor genera otro distinto. El zoom
    // se va con el congelado, igual que al descongelar a mano.
    setIsFrozen(false);
    setPaperSpeedMmS(REFERENCE_PAPER_SPEED_MM_S);
    setViewStartRingPos(0);
    setMagnifier(false);
    runtime.start(rhythmId, {
      heart_rate_hz: detail.default_parameters.heart_rate_hz,
      noise: SILENT_NOISE,
      variability: DEFAULT_VARIABILITY,
      axis: DEFAULT_AXIS,
      // Los mandos propios arrancan en su valor de catálogo. Sin esto, el
      // primer movimiento de uno tendría que adivinar dónde estaban los
      // demás.
      rhythm: defaultRhythmValues(detail),
      // Al elegir el paciente personalizado arranca el que haya configurado,
      // no uno en blanco: volver a él después de mirar un flutter no debería
      // borrar el caso que se estaba montando.
      ...(rhythmId === CUSTOM_PATIENT_ID ? { patient } : {}),
    });
    if (rhythmId === CUSTOM_PATIENT_ID) {
      appliedPatientRef.current = patient;
    }
  };

  // Reintento escalonado cuando el servidor desaparece: un portátil que
  // suspende o una API reiniciada no deberían pedir un clic. Solo para cierres
  // anómalos; el de inactividad y el de aforo completo son deliberados.
  const [retryAttempt, setRetryAttempt] = useState(0);
  const retriesRef = useRef(0);
  useEffect(() => {
    if (store.connectionState !== "idle") {
      retriesRef.current = 0;
      setRetryAttempt(0);
    }
  }, [store.connectionState]);
  useEffect(() => {
    const code = store.lastDisconnect?.code;
    const delayMs = RETRY_DELAYS_MS[retriesRef.current];
    if (code === undefined || !RETRYABLE_CLOSE_CODES.has(code) || !selectedRhythm) return;
    if (delayMs === undefined) {
      setRetryAttempt(0);
      return;
    }
    setRetryAttempt(retriesRef.current + 1);
    const timer = setTimeout(() => {
      retriesRef.current += 1;
      handleRhythmSelect(selectedRhythm.rhythm_id, selectedRhythm);
    }, delayMs);
    return () => clearTimeout(timer);
    // Cada cierre trae un objeto nuevo: es lo único que debe disparar.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store.lastDisconnect]);

  const currentParams =
    store.params ??
    (selectedRhythm
      ? {
          heart_rate_hz: selectedRhythm.default_parameters.heart_rate_hz,
          noise: SILENT_NOISE,
          variability: DEFAULT_VARIABILITY,
          axis: DEFAULT_AXIS,
        }
      : null);

  // Un cambio en el editor viaja al servidor con un respiro de por medio.
  //
  // Cada `update` reconstruye la fuente del paciente en el motor —un PR
  // distinto es otro paciente, no un ajuste de un tren en marcha— y mandar
  // uno por cada pulsación de un deslizador dejaría el trazado dando saltos.
  // Doscientos milisegundos es lo que tarda en soltarse un control sin que la
  // respuesta se sienta lenta.
  const handlePatientChange = useCallback(
    (next: PatientPayload) => setPatient(next),
    []
  );

  useEffect(() => {
    if (!isCustomPatient || !currentParams) return;
    if (patient === appliedPatientRef.current) return;
    const timer = window.setTimeout(() => {
      appliedPatientRef.current = patient;
      runtime.update({ ...currentParams, patient });
    }, PATIENT_APPLY_DELAY_MS);
    return () => window.clearTimeout(timer);
    // `currentParams` cambia con cada respuesta del servidor, incluida la que
    // provoca este mismo efecto: depender de él reenviaría el paciente en
    // bucle. Lo que dispara el envío es el paciente, que es lo que el usuario
    // ha tocado.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patient, isCustomPatient, runtime]);

  // El panel de medición vive en el inspector y la sesión vive dentro del
  // overlay: sin este puente, cambiar de herramienta desde el panel no tendría
  // forma de llegar hasta el `MeasurementSession` que el overlay dibuja.
  const handleToolChange = useCallback((tool: ToolId) => {
    measureOverlayRef.current?.setTool(tool);
  }, []);
  const handleSnapChange = useCallback((mode: SnapMode) => {
    measureOverlayRef.current?.setSnapMode(mode);
  }, []);

  return (
    <AppShell
      ref={shellRef}
      header={
        <WorkspaceHeader
          layout={layout}
          onLayoutChange={setLayout}
          themeName={themeName}
          onThemeChange={setThemeName}
          gain={gain}
          onGainChange={setGain}
          isFrozen={isFrozen}
          onToggleFreeze={toggleFreeze}
          freezeDisabled={!hasSession}
          magnifier={magnifier}
          onToggleMagnifier={() => setMagnifier((on) => !on)}
          onExportPng={exportPng}
          isRecording={isRecording}
          onToggleRecording={toggleRecording}
        />
      }
      sidebar={
        // El Panel va DENTRO del Sidebar y no en su lugar: `Sidebar` es quien
        // aporta el landmark `complementary` con nombre, y sin el envoltorio
        // un lector de pantalla pierde la zona entera.
        <Sidebar>
          <Panel>
            <SectionTitle>Paciente</SectionTitle>
            <RhythmSelector
              catalogClient={catalogClient}
              selectedRhythmId={store.selectedRhythmId}
              onSelect={handleRhythmSelect}
            />
            {selectedRhythm && currentParams && isCustomPatient && (
              <PatientEditor
                patient={patient}
                ranges={selectedRhythm.patient_parameters}
                onChange={handlePatientChange}
                catalogClient={catalogClient}
              />
            )}
            {selectedRhythm && currentParams && !isCustomPatient && (
              advancedMode ? (
                <AdvancedControlPanel
                  noise={currentParams.noise}
                  onChange={(noise) => runtime.update({ ...currentParams, noise })}
                  onSwitchToBasic={() => setAdvancedMode(false)}
                />
              ) : (
                <BasicControlPanel
                  heartRateHz={currentParams.heart_rate_hz}
                  heartRateRange={selectedRhythm.editable_parameters.heart_rate_hz}
                  rhythmParameters={selectedRhythm.rhythm_parameters ?? {}}
                  rhythmValues={currentParams.rhythm ?? {}}
                  onRhythmParameterChange={(name, value) =>
                    runtime.update({
                      ...currentParams,
                      // Los mandos vigentes se completan con los que el
                      // catálogo declara: al arrancar, `rhythm` viene vacío y
                      // mandar solo el que se acaba de mover dejaría al motor
                      // rellenando los demás con sus valores por defecto.
                      rhythm: { ...defaultRhythmValues(selectedRhythm), ...currentParams.rhythm, [name]: value },
                    })
                  }
                  noise={currentParams.noise}
                  onHeartRateChange={(hz) => runtime.update({ ...currentParams, heart_rate_hz: hz })}
                  onNoiseChange={(noise) => runtime.update({ ...currentParams, noise })}
                  onSwitchToAdvanced={() => setAdvancedMode(true)}
                />
              )
            )}
            {selectedRhythm && currentParams && (
              <>
                <SectionTitle>Eje eléctrico</SectionTitle>
                <AxisControl
                  valueDeg={currentParams.axis.orientation_deg}
                  min={selectedRhythm.editable_parameters.orientation_deg.minimum}
                  max={selectedRhythm.editable_parameters.orientation_deg.maximum}
                  referenceDeg={selectedRhythm.editable_parameters.orientation_deg.default}
                  onChange={(orientation_deg) =>
                    runtime.update({
                      ...currentParams,
                      axis: { ...currentParams.axis, orientation_deg },
                    })
                  }
                />
              </>
            )}
            {/* La farmacologia va en el mismo panel del paciente y no en el
                inspector: es una accion sobre el enfermo, como elegir el
                ritmo o mover la frecuencia. El inspector es para leer. */}
            <SectionTitle>Farmacología</SectionTitle>
            <PharmacologyPanel
              catalogClient={catalogClient}
              activeDrugs={store.activeDrugs}
              interactions={store.interactions}
              disabled={!hasSession}
              onAdminister={(drugId, dose, route) =>
                runtime.administer(drugId, dose, route)
              }
            />
          </Panel>
        </Sidebar>
      }
      ecg={
        // El corazón va dentro del área `ecg` del grid, no en una zona nueva:
        // así el `AppShell` no se toca. Y va al lado y no debajo porque es
        // donde queda sitio: el ECG ocupa a lo ancho lo que le pide el papel
        // —ni un píxel más, o la escala tendría que estirarse y la ganancia
        // estándar volvería a no caber— y lo que sobra deja de ser franja
        // vacía. De paso el corazón gana un marco casi cuadrado, que le sienta
        // mejor que la banda apaisada de antes.
        //
        // El contenedor medido es el área entera, no el panel del ECG: el
        // ancho de ese panel SALE de estas métricas, así que no puede ser
        // también su entrada.
        <div className={styles.stage} ref={containerRef}>
          <div
            className={styles.ecgPane}
            style={{ width: `${Math.round(metrics.ecgWidthPx)}px` }}
          >
            <EcgDisplay
              leadColumns={leadColumns}
              metrics={metrics}
              registerTrace={registerTrace}
              registerGrid={registerGrid}
              overlay={
                <>
                <ReviewCursor
                  ref={reviewCursorRef}
                  columns={leadColumns.length}
                  metrics={metrics}
                />
                <MeasureOverlay
                  ref={measureOverlayRef}
                  active={isFrozen}
                  layout={stripLayout}
                  sampleRateHz={sampleRateHz}
                  paperSpeedMmS={paperSpeedMmS}
                  theme={theme.ecg}
                  view={measureView}
                  magnifier={magnifier}
                  annotations={annotationSettings}
                  beats={cardiac.annotations.current}
                  getSource={getMeasureSource}
                  selectedBeat={selectedBeat}
                  onStepBeat={stepBeat}
                  onResultChange={handleMeasure}
                  onPan={handlePan}
                  onZoom={handleZoom}
                />
                </>
              }
            />
          </div>
          <div className={styles.heartPane}>
            {isFrozen && (
              <ReviewTransport
                review={review}
                timeLabel={reviewTimeRef}
                phaseLabel={reviewPhaseRef}
                slider={reviewSliderRef}
              />
            )}
            <div className={styles.heartFrame}>
              <HeartScene
                runtime={runtime}
                clock={playbackClock}
                cardiac={cardiac}
                selectedStructure={conductionStructure}
                onSelectStructure={setConductionStructure}
                followStructure={followStructure}
              />
            </div>
          </div>
        </div>
      }
      inspector={
        <WorkspaceInspector
          lastError={store.lastError}
          disconnectReason={describeClose(store.lastDisconnect)}
          connectionState={store.connectionState}
          hasConnectedOnce={hasConnectedOnce}
          retryAttempt={retryAttempt}
          onReconnect={
            selectedRhythm
              ? () => handleRhythmSelect(selectedRhythm.rhythm_id, selectedRhythm)
              : undefined
          }
          isAwaitingSignal={isAwaitingSignal}
          isFrozen={isFrozen}
          gainFits={metrics.gainFits}
          exportError={exportError}
          rhythmName={selectedRhythm?.display_name ?? null}
          rhythmId={selectedRhythm?.rhythm_id ?? null}
          atrialActivity={store.atrialActivity}
          avRelationship={store.avRelationship}
          axisDeg={currentParams?.axis.orientation_deg ?? null}
          measurements={store.measurements}
          measurementsStale={store.measurementsStale}
          physiology={store.physiology}
          measureSession={isFrozen ? measureSession : null}
          annotations={{
            visible: showAnnotations,
            isEmpty: frozenBeats.length === 0,
            highlight,
            onToggle: () => (showAnnotations ? hideAnnotations() : setShowAnnotations(true)),
            onHighlightChange: setHighlight,
          }}
          beatStep={
            isFrozen
              ? {
                  beat: selectedBeat,
                  position: beatIndex < 0 ? null : beatIndex + 1,
                  total: frozenBeats.length,
                  onStep: stepBeat,
                }
              : null
          }
          isReviewing={review.active}
          onToolChange={handleToolChange}
          onSnapChange={handleSnapChange}
          conductionStructure={conductionStructure}
          onCloseConductionStructure={() => {
            setConductionStructure(null);
            setFollowStructure(false);
          }}
          followingStructure={followStructure}
          ladder={
            <LadderPanel
              electrical={cardiac.electrical}
              clock={playbackClock}
              label={selectedRhythm?.display_name ?? "sin ritmo"}
            />
          }
          onToggleFollowStructure={() => setFollowStructure((on) => !on)}
        />
      }
      status={
        <StatusBar>
          <span>{store.connectionState}</span>
          <span>{sampleRateHz} Hz</span>
          {/* La ganancia efectiva, siempre visible y con su origen: un ECG a
              media ganancia que no lo declare se lee mal, porque el QRS
              parece la mitad de alto de lo que es. */}
          <span>
            {metrics.clinicalGainMmPerMv} mm/mV{metrics.gainIsAuto ? " (auto)" : ""}
          </span>
          {/* Dinamico desde el zoom temporal: a 50mm/s el mismo intervalo
              ocupa el doble de papel, y un trazado que no declara su velocidad
              se lee mal. */}
          <span>{paperSpeedMmS} mm/s</span>
          {/* Los segundos por tira son la lectura que importa: en el formato
              partido cada una muestra la mitad, y no decirlo llevaria a contar
              mal un intervalo largo. */}
          <span>{metrics.stripSeconds} s/tira</span>
          <span>Frames perdidos {store.framesLost}</span>
          <Tooltip content={COMPRESSION_HINT}>
            <Badge tone={COMPRESSION_TONE[metrics.compression]}>
              {COMPRESSION_LABEL[metrics.compression]}
            </Badge>
          </Tooltip>
          {/* El uso previsto, en pantalla mientras se usa. Quien abre la
              ventana no lee el README ni los metadatos del instalador, y desde
              que esto se distribuye como un `.exe` alguien puede tenerlo
              abierto en un hospital. */}
          <Tooltip content={INTENDED_USE_FULL}>
            <Badge tone="warning">{INTENDED_USE_SHORT}</Badge>
          </Tooltip>
          {/* Empujado al extremo derecho. La hora de un registro clínico no es
              decoración: una tira sin sello temporal no se puede situar
              después en la historia de nadie. */}
          <time className={styles.clock} dateTime={now.toISOString()}>
            {clock}
          </time>
        </StatusBar>
      }
    />
  );
}
