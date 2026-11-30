import type { LeadName } from "../render/layout";
import type { SamplePoint } from "../render/sample-index";
import { caliperReadout, type CaliperReadout, type MeasureContext } from "./formulas";
import type { SnapMode } from "./snap";
import type { BeatAnnotationPayload } from "../types/ws-messages";

/** Un punto medido sobre el trazado. Extiende `SamplePoint` con lo que una
 * medida necesita además de la identidad de la muestra. */
export interface MeasurePoint extends SamplePoint {
  /** Posición en el anillo. Es lo que se dibuja; `sampleIndex` es lo que se
   * mide. Se guardan las dos porque el anillo se sobrescribe y el índice no. */
  ringPos: number;
  voltageV: number;
  lead: LeadName;
  /** Se pidió enganchar en una R y no la había. La marca se queda donde se puso
   * y hay que decirlo: si no, se cree haber medido una R. */
  snapMissed?: true;
}

export type IntervalName = "PR" | "QRS" | "QT";

export type MeasurementResult =
  | { kind: "cursor"; lead: LeadName; timestampS: number; voltageV: number }
  | { kind: "caliper"; readout: CaliperReadout }
  /** Lo dice el motor, no una medida de la pantalla. `ms` es `null` si ese
   * latido no tiene el intervalo, y `beat`, si no hay latido. */
  | {
      kind: "interval";
      interval: IntervalName;
      ms: number | null;
      beat: BeatAnnotationPayload | null;
    };

export type ToolId = "ruler" | "caliper" | "rr" | "pr" | "qrs" | "qt";

/** Una herramienta es un descriptor, no una clase.
 *
 * Todas hacen lo mismo —fijar puntos, aplicar snap, producir un resultado—, así
 * que lo único que las distingue son estos cuatro campos. Añadir la undécima
 * herramienta es añadir una entrada a `TOOLS`. */
export interface MeasurementTool {
  id: ToolId;
  label: string;
  /** Cero en las que leen la anotación: ahí el clic no pone marcas, elige
   * latido. */
  markerCount: number;
  defaultSnap: SnapMode;
  /** `null` mientras falten marcas. No se calcula sobre `hover`: la lectura
   * viva del cursor la dibuja el overlay y nunca entra en el estado. */
  compute(markers: readonly MeasurePoint[], ctx: MeasureContext): MeasurementResult | null;
}

/** Los extremos los da el motor. Una marca puesta a mano no podría mejorarlos. */
function intervalTool(id: "pr" | "qrs" | "qt", label: IntervalName): MeasurementTool {
  return {
    id,
    label,
    markerCount: 0,
    defaultSnap: "signal",
    compute(_markers, ctx) {
      const beat = ctx.beat ?? null;
      return { kind: "interval", interval: label, ms: beat?.intervals_ms[id] ?? null, beat };
    },
  };
}

export const TOOLS: Record<ToolId, MeasurementTool> = {
  ruler: {
    id: "ruler",
    label: "Regla",
    markerCount: 1,
    defaultSnap: "signal",
    compute(markers) {
      if (markers.length < 1) return null;
      const point = markers[0];
      return {
        kind: "cursor",
        lead: point.lead,
        timestampS: point.timestampS,
        voltageV: point.voltageV,
      };
    },
  },
  caliper: {
    id: "caliper",
    label: "Calibrador",
    markerCount: 2,
    defaultSnap: "signal",
    compute(markers, ctx) {
      if (markers.length < 2) return null;
      const [a, b] = markers;
      return {
        kind: "caliper",
        readout: caliperReadout(a.sampleIndex, a.voltageV, b.sampleIndex, b.voltageV, ctx),
      };
    },
  },
  // El RR no es una herramienta nueva: es el calibrador con snap a pico R. Se
  // declara aparte porque el usuario piensa en "medir el RR", no en "cambiar
  // el modo de enganche del calibrador".
  rr: {
    id: "rr",
    label: "RR",
    markerCount: 2,
    defaultSnap: "rpeak",
    compute(markers, ctx) {
      if (markers.length < 2) return null;
      const [a, b] = markers;
      return {
        kind: "caliper",
        readout: caliperReadout(a.sampleIndex, a.voltageV, b.sampleIndex, b.voltageV, ctx),
      };
    },
  },
  pr: intervalTool("pr", "PR"),
  qrs: intervalTool("qrs", "QRS"),
  qt: intervalTool("qt", "QT"),
};
