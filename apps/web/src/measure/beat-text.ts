import type { BeatAnnotationPayload } from "../types/ws-messages";
import { formatMs, formatSeconds, NO_VALUE } from "./formulas";

/** Cómo se nombra y se escribe un latido.
 *
 * Aquí y no en cada consumidor porque hay dos —el rótulo del canvas y la ficha
 * del inspector, que es lo que lee un lector de pantalla— y tienen que decir
 * lo mismo con las mismas palabras. */
export function beatTitle(beat: BeatAnnotationPayload): string {
  const name = beat.kind === "atrial" ? "P que no conduce" : "Latido";
  return `${name} en ${formatSeconds(beat.t_s)}`;
}

export interface BeatInterval {
  name: "PR" | "QRS" | "QT" | "RR" | "QTc";
  value: number | null;
  text: string;
}

const INTERVALS = [
  ["PR", "pr"],
  ["QRS", "qrs"],
  ["QT", "qt"],
  ["RR", "rr"],
  ["QTc", "qtc"],
] as const;

/** Los cinco, siempre y en el mismo orden: un hueco donde no hay valor dice que
 * no existe, y una casilla que desaparece no dice nada. */
export function beatIntervals(beat: BeatAnnotationPayload): BeatInterval[] {
  return INTERVALS.map(([name, key]) => {
    const value = beat.intervals_ms[key];
    return { name, value, text: value === null ? NO_VALUE : formatMs(value) };
  });
}

/** Si dos anotaciones son el mismo latido. No sirve comparar los objetos: una
 * consulta puede devolver una copia con las ondas que aún no caben recortadas. */
export function isSameBeat(
  a: BeatAnnotationPayload | null,
  b: BeatAnnotationPayload | null
): boolean {
  return (
    a !== null && b !== null && a.kind === b.kind && a.index === b.index && a.t_s === b.t_s
  );
}
