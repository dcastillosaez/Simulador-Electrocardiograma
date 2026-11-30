import { Metric, MetricGrid, SegmentedControl } from "@ui-system";
import {
  formatBpm,
  formatMs,
  formatMv,
  formatSeconds,
  formatSquares,
} from "../measure/formulas";
import type { MeasurementSession } from "../measure/session";
import type { SnapMode } from "../measure/snap";
import { TOOLS, type ToolId } from "../measure/tools";
import { WAVE_LABEL, type WaveName } from "../render/annotation-layer";
import styles from "./MeasurePanel.module.css";

const TOOL_OPTIONS: Array<{ value: ToolId; label: string }> = [
  { value: "ruler", label: TOOLS.ruler.label },
  { value: "caliper", label: TOOLS.caliper.label },
  { value: "rr", label: TOOLS.rr.label },
];

/** Aparte de las otras: aquí los extremos los pone el motor. */
const INTERVAL_OPTIONS: Array<{ value: ToolId; label: string }> = [
  { value: "pr", label: TOOLS.pr.label },
  { value: "qrs", label: TOOLS.qrs.label },
  { value: "qt", label: TOOLS.qt.label },
];

const SNAP_OPTIONS: Array<{ value: SnapMode; label: string }> = [
  { value: "signal", label: "Señal" },
  { value: "grid", label: "Rejilla" },
  { value: "rpeak", label: "Pico R" },
];

type HighlightOption = WaveName | "none";

const HIGHLIGHT_OPTIONS: Array<{ value: HighlightOption; label: string }> = [
  { value: "none", label: "Ninguna" },
  { value: "p", label: WAVE_LABEL.p },
  { value: "qrs", label: WAVE_LABEL.qrs },
  { value: "st", label: WAVE_LABEL.st },
  { value: "t", label: WAVE_LABEL.t },
];

/** Las anotaciones del motor, vistas desde el panel. */
export interface AnnotationControls {
  visible: boolean;
  /** No hay ningún latido anotado en el papel: una fibrilación ventricular, o
   * un servidor que no los publica. */
  isEmpty: boolean;
  highlight: WaveName | null;
  onToggle: () => void;
  onHighlightChange: (wave: WaveName | null) => void;
}

export interface MeasurePanelProps {
  session: MeasurementSession;
  annotations: AnnotationControls;
  onToolChange: (tool: ToolId) => void;
  onSnapChange: (mode: SnapMode) => void;
}

/** La lectura de la medida, en el DOM.
 *
 * Existe además del rótulo del canvas y no en su lugar: lo dibujado en canvas
 * no existe para un lector de pantalla, y esta es la única vía por la que el
 * resultado llega a quien no ve la pantalla. Por eso el resultado —y no el
 * cursor, que cambia sesenta veces por segundo— es lo que se publica a React.
 *
 * El rótulo lo pone el apartado que lo envuelve: este componente es contenido,
 * y quien decide cómo se separa del resto del inspector es el inspector. */
export function MeasurePanel({
  session,
  annotations,
  onToolChange,
  onSnapChange,
}: MeasurePanelProps) {
  const result = session.result;
  const readsAnnotation = TOOLS[session.tool].markerCount === 0;
  const missed = session.markers.filter((marker) => marker.snapMissed).length;

  return (
    <>
      <SegmentedControl
        label="Herramienta"
        value={session.tool}
        options={TOOL_OPTIONS}
        onChange={onToolChange}
      />
      {/* Rótulos a la vista, y ocultos al lector, que ya los oye en el grupo: sin
          ellos hay dos botoneras con un «QRS» y no se sabe cuál hace qué. */}
      <span className={styles.caption} aria-hidden>
        Medir en un latido
      </span>
      <SegmentedControl
        label="Intervalo del latido"
        value={session.tool}
        options={INTERVAL_OPTIONS}
        onChange={onToolChange}
      />
      {/* Donde no se ponen marcas no hay nada que enganchar. */}
      {!readsAnnotation && (
        <SegmentedControl
          label="Enganche"
          value={session.snapMode}
          options={SNAP_OPTIONS}
          onChange={onSnapChange}
        />
      )}
      <button
        type="button"
        className={styles.toggle}
        aria-pressed={annotations.visible}
        onClick={annotations.onToggle}
      >
        Ver anotaciones
      </button>
      {annotations.visible && annotations.isEmpty && (
        <p role="status">No hay latidos anotados en este trazado.</p>
      )}
      {annotations.visible && !annotations.isEmpty && (
        <>
          <span className={styles.caption} aria-hidden>
            Resaltar onda
          </span>
          <SegmentedControl<HighlightOption>
            label="Onda resaltada"
            value={annotations.highlight ?? "none"}
            options={HIGHLIGHT_OPTIONS}
            onChange={(wave) =>
              annotations.onHighlightChange(wave === "none" ? null : wave)
            }
          />
        </>
      )}

      {result === null && (
        <p>
          {readsAnnotation
            ? "Elige un latido del trazado para leer su intervalo."
            : session.tool === "ruler"
              ? "Marca un punto del trazado para leer su tiempo y voltaje."
              : "Marca dos puntos del trazado para medir la distancia entre ellos."}
        </p>
      )}

      {missed > 0 && (
        <p role="status">
          {missed === 1
            ? "Una marca no ha encontrado una R cerca y se ha quedado donde se puso."
            : "Las marcas no han encontrado una R cerca y se han quedado donde se pusieron."}
        </p>
      )}

      {result?.kind === "interval" && (
        <div role="status">
          {result.beat === null ? (
            <p>No hay ningún latido anotado en este trazado.</p>
          ) : (
            <>
              <MetricGrid>
                <Metric
                  label={result.interval}
                  value={result.ms === null ? "—" : formatMs(result.ms)}
                />
                <Metric label="Latido en" value={formatSeconds(result.beat.t_s)} />
              </MetricGrid>
              {result.ms === null && (
                <p>
                  {result.beat.kind === "atrial"
                    ? "Es una P que no conduce: no tiene intervalos."
                    : `Este latido no tiene ${result.interval} medible.`}
                </p>
              )}
            </>
          )}
        </div>
      )}

      {result?.kind === "cursor" && (
        <div role="status">
          <MetricGrid>
            <Metric label="Derivación" value={result.lead} />
            <Metric label="t" value={formatSeconds(result.timestampS)} />
            <Metric label="V" value={formatMv(result.voltageV * 1000)} />
          </MetricGrid>
        </div>
      )}

      {result?.kind === "caliper" && (
        <div role="status">
          <MetricGrid>
            <Metric label="Δt" value={formatMs(result.readout.deltaMs)} />
            <Metric label="ΔV" value={formatMv(result.readout.deltaMv)} />
            {/* «Equivalente» y no «FC»: son los latidos por minuto que habría si
                todos los intervalos midieran esto, no la frecuencia medida. */}
            <Metric label="Frec. equivalente" value={formatBpm(result.readout.equivalentBpm)} />
            <Metric label="Cuadros pequeños" value={formatSquares(result.readout.smallSquares)} />
            <Metric label="Cuadros grandes" value={formatSquares(result.readout.largeSquares)} />
          </MetricGrid>
        </div>
      )}
    </>
  );
}
