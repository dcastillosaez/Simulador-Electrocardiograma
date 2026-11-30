import { useCallback, useEffect, useRef, useState } from "react";
import { activeLeadOf } from "../../render/annotation-layer";
import {
  hitTest,
  pxPerSample,
  pxToRingPos,
  pxToVoltage,
  type StripLayout,
  type TraceView,
} from "../../render/measure-geometry";
import {
  apply,
  createSession,
  isColdChange,
  type MeasurementSession,
  type SessionEvent,
} from "../../measure/session";
import type { AnnotationTimeline } from "../../cardiac/annotation-timeline";
import { snap, type SnapMode, type SnapResult } from "../../measure/snap";
import { TOOLS, type MeasurePoint, type ToolId } from "../../measure/tools";
import type { BeatAnnotationPayload } from "../../types/ws-messages";
import type { MeasureSource } from "./useSweepRenderer";

export interface UseMeasureParams {
  layout: StripLayout;
  sampleRateHz: number;
  paperSpeedMmS: number;
  view: TraceView;
  getSource: () => MeasureSource | null;
  /** Las anotaciones del motor: de ellas salen los intervalos y el pico R. */
  beats?: AnnotationTimeline;
  onResultChange: (session: MeasurementSession) => void;
}

export interface UseMeasureResult {
  /** La sesión viva. Se lee desde el bucle de dibujo, nunca desde el render. */
  sessionRef: React.MutableRefObject<MeasurementSession>;
  /** Copia de los campos fríos, para lo que sí debe re-renderizar. */
  cold: MeasurementSession;
  dirtyRef: React.MutableRefObject<boolean>;
  pointAt: (xPx: number, yPx: number) => MeasurePoint | null;
  dispatch: (event: SessionEvent, chosen?: BeatAnnotationPayload) => void;
  moveCursorBySamples: (delta: number) => void;
  /** Coloca el punto del cursor del teclado, que se mueve sin enganche. */
  placeCursor: () => void;
  /** Con una herramienta de intervalo, la lee en este latido. */
  measureBeat: (beat: BeatAnnotationPayload) => void;
  setTool: (tool: ToolId) => void;
  setSnapMode: (mode: SnapMode) => void;
}

/** Dueño de la sesión de medición.
 *
 * La sesión vive en una `ref` porque `hover` cambia a la cadencia del puntero:
 * meterla en el estado de React volvería a renderizar el árbol sesenta veces
 * por segundo. Solo los cambios «fríos» —herramienta, snap, marcas, resultado—
 * se publican. */
export function useMeasure({
  layout,
  sampleRateHz,
  paperSpeedMmS,
  view,
  getSource,
  beats,
  onResultChange,
}: UseMeasureParams): UseMeasureResult {
  const sessionRef = useRef<MeasurementSession>(createSession("caliper"));
  const dirtyRef = useRef(true);
  const [cold, setCold] = useState<MeasurementSession>(sessionRef.current);

  const measureCtx = {
    sampleRateHz,
    paperSpeedMmS,
    clinicalGainMmPerMv: layout.metrics.clinicalGainMmPerMv,
  };

  const dispatch = useCallback(
    (event: SessionEvent, chosen?: BeatAnnotationPayload) => {
      const before = sessionRef.current;
      // El latido se busca solo al elegir, que es cuando hace falta: en el
      // movimiento del puntero sería trabajo tirado sesenta veces por segundo.
      const newest = getSource()?.indexRing.newestSampleIndex ?? null;
      const beat =
        chosen ??
        (event.type === "place" && beats && newest !== null
          ? beats.nearest(event.point.timestampS, newest / sampleRateHz)
          : null);
      const after = apply(before, event, { ...measureCtx, beat });
      sessionRef.current = after;
      dirtyRef.current = true;
      if (isColdChange(before, after)) {
        setCold(after);
        onResultChange(after);
      }
    },
    // `measureCtx` se reconstruye en cada render; sus tres campos son los que
    // importan y son primitivos.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      sampleRateHz,
      paperSpeedMmS,
      layout.metrics.clinicalGainMmPerMv,
      onResultChange,
      getSource,
      beats,
    ]
  );

  /** Traduce un punto del canvas a una muestra medida, con snap aplicado.
   * `null` en los huecos entre tiras, fuera del área, y en la parte del
   * anillo que todavía no tiene señal. */
  const pointAt = useCallback(
    (xPx: number, yPx: number): MeasurePoint | null => {
      const source = getSource();
      if (!source) return null;
      const hit = hitTest(xPx, yPx, layout);
      if (!hit) return null;
      const sweep = source.sweeps.get(hit.lead);
      if (!sweep) return null;

      const pps = pxPerSample(layout.metrics, sampleRateHz);
      const rawRingPos = pxToRingPos(hit.xInStrip, view, pps, source.capacity);
      const rawVoltageV = pxToVoltage(hit.yInStrip, layout.metrics.stripHeightPx, layout.metrics);

      // No se mide sobre la parte del anillo que nunca se ha escrito: ahí solo
      // hay ceros de relleno, no señal. Se mira antes de enganchar, porque el
      // índice de una posición sin escribir es un cero que parece un instante.
      const written = source.indexRing.writtenCount;
      const isUnwritten = (ringPos: number) =>
        written < source.capacity && ringPos >= written;
      if (isUnwritten(rawRingPos)) return null;

      const snapped = snap({ rawRingPos, rawVoltageV }, sessionRef.current.snapMode, {
        sweep,
        sampleRateHz,
        metrics: layout.metrics,
        view,
        capacity: source.capacity,
        indexRing: source.indexRing,
        annotations: beats,
      });
      if (isUnwritten(snapped.ringPos)) return null;

      return toPoint(source, snapped, hit.lead, sampleRateHz);
    },
    [getSource, layout, sampleRateHz, view, beats]
  );

  /** Mueve el cursor por teclado. Sin esto la herramienta solo existe para
   * quien usa ratón, y su resultado nunca llegaría al DOM. */
  const moveCursorBySamples = useCallback(
    (delta: number) => {
      const source = getSource();
      if (!source) return;
      const current = sessionRef.current.hover;
      const lead = current?.lead ?? layout.leadColumns[0][0];
      const sweep = source.sweeps.get(lead);
      if (!sweep) return;

      const base = current?.ringPos ?? view.startRingPos;
      const ringPos = (((base + delta) % source.capacity) + source.capacity) % source.capacity;
      const sampleIndex = source.indexRing.at(ringPos);

      sessionRef.current = apply(
        sessionRef.current,
        {
          type: "hover",
          point: {
            ringPos,
            sampleIndex,
            timestampS: sampleIndex / sampleRateHz,
            voltageV: sweep.at(ringPos),
            lead,
          },
        },
        measureCtx
      );
      dirtyRef.current = true;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [getSource, layout, sampleRateHz, view, paperSpeedMmS]
  );

  const placeCursor = useCallback(() => {
    const point = sessionRef.current.hover;
    const source = getSource();
    if (!point) {
      moveCursorBySamples(0);
      return;
    }
    const sweep = source?.sweeps.get(point.lead);
    // Solo el pico R: es el único enganche que cambia de instante lo que se
    // mide. Sin esto, medir un RR con el teclado obligaba a acertar la muestra.
    if (!source || !sweep || sessionRef.current.snapMode !== "rpeak") {
      dispatch({ type: "place", point });
      return;
    }
    const snapped = snap({ rawRingPos: point.ringPos, rawVoltageV: point.voltageV }, "rpeak", {
      sweep,
      sampleRateHz,
      metrics: layout.metrics,
      view,
      capacity: source.capacity,
      indexRing: source.indexRing,
      annotations: beats,
    });
    dispatch({ type: "place", point: toPoint(source, snapped, point.lead, sampleRateHz) });
  }, [beats, dispatch, getSource, layout.metrics, moveCursorBySamples, sampleRateHz, view]);

  const measureBeat = useCallback(
    (beat: BeatAnnotationPayload) => {
      const { tool, hover, anchor } = sessionRef.current;
      const source = getSource();
      if (TOOLS[tool].markerCount > 0 || !source) return;
      const ringPos = source.indexRing.findRingPos(beat.sample_index);
      if (ringPos === null) return;
      const lead = activeLeadOf(anchor, hover, layout);
      dispatch(
        {
          type: "place",
          point: {
            ringPos,
            sampleIndex: beat.sample_index,
            timestampS: beat.t_s,
            voltageV: source.sweeps.get(lead)?.at(ringPos) ?? 0,
            lead,
          },
        },
        beat
      );
    },
    [dispatch, getSource, layout]
  );

  const setTool = useCallback((tool: ToolId) => dispatch({ type: "setTool", tool }), [dispatch]);
  const setSnapMode = useCallback(
    (snapMode: SnapMode) => dispatch({ type: "setSnap", snapMode }),
    [dispatch]
  );

  // Un cambio de geometría invalida las marcas: describen posiciones del anillo
  // que ya no caen donde caían.
  useEffect(() => {
    dispatch({ type: "clear" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout.metrics.stripWidthPx, layout.metrics.stripHeightPx, paperSpeedMmS]);

  return {
    sessionRef,
    cold,
    dirtyRef,
    pointAt,
    dispatch,
    moveCursorBySamples,
    placeCursor,
    measureBeat,
    setTool,
    setSnapMode,
  };
}

function toPoint(
  source: MeasureSource,
  snapped: SnapResult,
  lead: MeasurePoint["lead"],
  sampleRateHz: number
): MeasurePoint {
  const sampleIndex = source.indexRing.at(snapped.ringPos);
  return {
    ringPos: snapped.ringPos,
    sampleIndex,
    timestampS: sampleIndex / sampleRateHz,
    voltageV: snapped.voltageV,
    lead,
    ...(snapped.snapped ? {} : { snapMissed: true as const }),
  };
}
