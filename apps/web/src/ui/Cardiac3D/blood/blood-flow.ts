import { REFERENCE_VENTRICLE_ML, chamberVolumeMl } from "../motion/motion-field";
import type { CardiacMotion } from "../cardiac-motion";
import { FLOW_STRIDE, SEGMENT_NAMES, type FlowCircuit, type SegmentName } from "./flow-paths";

/** Dónde está cada partícula de sangre en un instante.
 *
 * La idea es una columna de sangre que atraviesa el circuito como atraviesa un
 * tubo: lo que sale por delante deja sitio a lo que viene detrás. Cada partícula
 * lleva apuntada cuánta sangre tiene por delante hasta la sigmoidea. Restarle lo
 * ya expulsado dice en qué punto de la columna está; los volúmenes de cada
 * cámara en ese instante dicen a qué cámara corresponde ese punto.
 *
 * Con eso las fases salen solas:
 *
 * - En la eyección la columna avanza: lo del ventrículo pasa a la arteria.
 * - En el llenado no sale nada, pero el ventrículo crece por detrás: la sangre
 *   que estaba en la aurícula queda dentro de él sin que nadie la empuje.
 * - En las isovolumétricas nada cambia, y la sangre se para.
 * - Si la aurícula se contrae con la válvula cerrada, su contenido solo puede
 *   volver a las venas.
 *
 * Es función pura del instante: no hay velocidades que integrar ni nada que
 * recordar entre fotogramas, así que el repaso puede ir hacia atrás.
 *
 * El patrón se repite cada `PERIOD_ML`, y por eso basta saber lo expulsado
 * módulo ese volumen. Las partículas son una muestra, no glóbulos: hay unos
 * millares y de tamaño de milímetro. */

/** Un volumen sistólico normal. */
export const PERIOD_ML = 0.6 * REFERENCE_VENTRICLE_ML;

/** Partículas por línea y período. */
const PER_LINE = 3;
const GOLDEN = 0.6180339887498949;

/** Tramo en el que una partícula aparece y desaparece, en fracción del vaso. */
const FADE = 0.12;

export interface BloodSwarm {
  circuit: FlowCircuit;
  /** Cuántas veces cabe el período en todo el circuito, con holgura. */
  first: number;
  copies: number;
  count: number;
  position: Float32Array;
  /** Tamaño relativo, de 0 (no se ve) a 1. */
  size: Float32Array;
  /** Por partícula, el índice de su tramo en `SEGMENT_NAMES`. */
  segment: Uint8Array;
}

export function createSwarm(circuit: FlowCircuit): BloodSwarm {
  const rest = { ventricles: 0, atria: 0 };
  const largest =
    chamberVolumeMl(circuit.ventricle, rest) +
    chamberVolumeMl(circuit.atrium, { ventricles: 1.2, atria: 0 }) +
    circuit.veinMl;
  const first = -Math.ceil(circuit.arteryMl / PERIOD_ML) - 1;
  const last = Math.ceil(largest / PERIOD_ML) + 1;
  const copies = last - first + 1;
  const count = circuit.lines * PER_LINE * copies;
  return {
    circuit,
    first,
    copies,
    count,
    position: new Float32Array(count * 3),
    size: new Float32Array(count),
    segment: new Uint8Array(count),
  };
}

/** En qué punto del circuito cae una partícula que tiene `aheadMl` de sangre
 * por delante hasta la sigmoidea. `fraction` va en el sentido de la corriente. */
export interface FlowPlace {
  segment: SegmentName;
  fraction: number;
}

export function placeInCircuit(
  aheadMl: number,
  ventricleMl: number,
  atriumMl: number,
  veinMl: number,
  arteryMl: number,
  out: FlowPlace
): boolean {
  if (aheadMl < 0) {
    out.segment = "artery";
    out.fraction = -aheadMl / arteryMl;
    return out.fraction <= 1;
  }
  if (aheadMl < ventricleMl) {
    out.segment = "ventricle";
    out.fraction = 1 - aheadMl / ventricleMl;
    return true;
  }
  const beforeValve = aheadMl - ventricleMl;
  if (beforeValve < atriumMl) {
    out.segment = "atrium";
    out.fraction = 1 - beforeValve / atriumMl;
    return true;
  }
  out.segment = "vein";
  out.fraction = 1 - (beforeValve - atriumMl) / veinMl;
  return out.fraction >= 0;
}

const place: FlowPlace = { segment: "vein", fraction: 0 };

/** Coloca todas las partículas de un circuito. Escribe en los arrays del
 * enjambre; no crea nada. */
export function updateSwarm(swarm: BloodSwarm, motion: CardiacMotion): void {
  const { circuit, position, size, segment } = swarm;
  const { pose } = motion;
  const ventricleMl = chamberVolumeMl(circuit.ventricle, pose);
  const atriumMl = chamberVolumeMl(circuit.atrium, pose);
  const gone = (motion.ejected * REFERENCE_VENTRICLE_ML) % PERIOD_ML;
  const { data, samplesPerLine } = circuit;

  let index = 0;
  for (let line = 0; line < circuit.lines; line += 1) {
    const base = line * samplesPerLine;
    for (let k = 0; k < PER_LINE; k += 1) {
      // La razón áurea reparte las partículas de líneas vecinas sin que formen
      // frentes: un pistón de verdad no lleva rayas.
      const label = ((line * GOLDEN + k / PER_LINE) % 1) * PERIOD_ML;
      for (let copy = 0; copy < swarm.copies; copy += 1, index += 1) {
        const ahead = label + (swarm.first + copy) * PERIOD_ML - gone;
        if (
          !placeInCircuit(
            ahead,
            ventricleMl,
            atriumMl,
            circuit.veinMl,
            circuit.arteryMl,
            place
          )
        ) {
          size[index] = 0;
          continue;
        }
        const span = circuit.segments[place.segment];
        const at = place.fraction * (span.samples - 1);
        const low = Math.min(span.samples - 2, Math.floor(at));
        const t = at - low;
        const a = (base + span.start + low) * FLOW_STRIDE;
        const b = a + FLOW_STRIDE;
        for (let c = 0; c < 3; c += 1) {
          const from =
            data[a + c] + pose.ventricles * data[a + 3 + c] + pose.atria * data[a + 6 + c];
          const to =
            data[b + c] + pose.ventricles * data[b + 3 + c] + pose.atria * data[b + 6 + c];
          position[index * 3 + c] = from + (to - from) * t;
        }
        segment[index] = SEGMENT_NAMES.indexOf(place.segment);
        size[index] =
          place.segment === "vein"
            ? Math.min(1, place.fraction / FADE)
            : place.segment === "artery"
              ? Math.min(1, (1 - place.fraction) / FADE)
              : 1;
      }
    }
  }
}
