import document from "./flow-paths.json";
import { MM_PER_UNIT } from "../heart-scale";
import { createMotionSample, sampleMotion, type ChamberName } from "../motion/motion-field";

/** Por dónde va la sangre: las líneas de corriente de cada circuito.
 *
 * Las calcula `docs/fase-i/build-chambers.py` dentro de la luz, y comprueba que
 * ninguna la abandona. Cada línea va de una vena a una arteria y está partida en
 * los cuatro tramos que la sangre recorre —vena, aurícula, ventrículo, arteria—,
 * con las muestras repartidas por volumen: a la misma cantidad de sangre, el
 * mismo número de pasos. */

export type CircuitSide = "left" | "right";
export const SEGMENT_NAMES = ["vein", "atrium", "ventricle", "artery"] as const;
export type SegmentName = (typeof SEGMENT_NAMES)[number];

interface FlowDocument {
  counts_per_mm: number;
  segments: { name: SegmentName; samples: number }[];
  circuits: Record<
    CircuitSide,
    { lines: number; vein_ml: number; artery_ml: number; points: string }
  >;
}

const DATA = document as unknown as FlowDocument;

export interface FlowCircuit {
  side: CircuitSide;
  atrium: ChamberName;
  ventricle: ChamberName;
  lines: number;
  veinMl: number;
  arteryMl: number;
  /** Primera muestra de cada tramo y cuántas tiene. */
  segments: Record<SegmentName, { start: number; samples: number }>;
  samplesPerLine: number;
  /** Por muestra, nueve números: posición en reposo y lo que la mueven la
   * sístole ventricular y la auricular. */
  data: Float32Array;
}

export const FLOW_STRIDE = 9;

function decode(side: CircuitSide): FlowCircuit {
  const entry = DATA.circuits[side];
  const binary = atob(entry.points);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const counts = new Int16Array(bytes.buffer);
  const scale = 1 / (DATA.counts_per_mm * MM_PER_UNIT);
  const total = counts.length / 3;
  const data = new Float32Array(total * FLOW_STRIDE);
  const sample = createMotionSample();
  for (let i = 0; i < total; i += 1) {
    const x = counts[i * 3] * scale;
    const y = counts[i * 3 + 1] * scale;
    const z = counts[i * 3 + 2] * scale;
    sampleMotion(x, y, z, sample);
    const at = i * FLOW_STRIDE;
    data[at] = x;
    data[at + 1] = y;
    data[at + 2] = z;
    for (let c = 0; c < 6; c += 1) data[at + 3 + c] = sample.shift[c];
  }
  const segments = {} as FlowCircuit["segments"];
  let start = 0;
  for (const { name, samples } of DATA.segments) {
    segments[name] = { start, samples };
    start += samples;
  }
  return {
    side,
    atrium: side === "left" ? "LeftAtrium" : "RightAtrium",
    ventricle: side === "left" ? "LeftVentricle" : "RightVentricle",
    lines: entry.lines,
    veinMl: entry.vein_ml,
    arteryMl: entry.artery_ml,
    segments,
    samplesPerLine: start,
    data,
  };
}

let cached: Record<CircuitSide, FlowCircuit> | null = null;

/** Los dos circuitos. Se decodifican la primera vez que alguien los pide. */
export function flowCircuits(): Record<CircuitSide, FlowCircuit> {
  cached ??= { left: decode("left"), right: decode("right") };
  return cached;
}
