import { REFERENCE_PAPER_SPEED_MM_S } from "../render/layout-engine";

/** Velocidades de un electrocardiógrafo. Escalones y no una escala continua:
 * el número que aparece en pantalla tiene que ser uno que el alumno reconozca
 * cuando se ponga delante de una máquina. */
export const PAPER_SPEEDS_MM_S = [25, 50, 100] as const;

export function nextPaperSpeed(current: number, direction: 1 | -1): number {
  const index = PAPER_SPEEDS_MM_S.indexOf(current as (typeof PAPER_SPEEDS_MM_S)[number]);
  const from = index < 0 ? 0 : index;
  const next = Math.min(PAPER_SPEEDS_MM_S.length - 1, Math.max(0, from + direction));
  return PAPER_SPEEDS_MM_S[next];
}

/** Dónde puede empezar la ventana visible.
 *
 * El anillo no cambia de tamaño al hacer zoom: se enseña un trozo. El límite
 * superior es lo escrito, no la capacidad — la zona que nunca se ha escrito
 * pintaría una línea plana que parece señal. */
export function clampStart(
  start: number,
  visibleSamples: number,
  capacity: number,
  writtenCount: number
): number {
  const available = Math.min(capacity, writtenCount);
  const maxStart = Math.max(0, available - visibleSamples);
  return Math.min(maxStart, Math.max(0, Math.round(start)));
}

/** Margen a la izquierda de lo que se sigue, en fracción de la ventana. */
const FOLLOW_MARGIN = 0.1;

/** Dónde llevar la ventana para que el tramo quepa entero, o `null` si ya se ve.
 *
 * Con la ventana del ancho del anillo no hay adónde ir: se ve todo. */
export function followSpan(
  firstRingPos: number,
  lastRingPos: number,
  view: { startRingPos: number; visibleSamples: number },
  capacity: number
): number | null {
  if (view.visibleSamples >= capacity) return null;
  const wrap = (value: number) => ((value % capacity) + capacity) % capacity;
  const from = wrap(firstRingPos - view.startRingPos);
  const to = wrap(lastRingPos - view.startRingPos);
  if (from <= to && to < view.visibleSamples) return null;
  return wrap(firstRingPos - Math.round(view.visibleSamples * FOLLOW_MARGIN));
}

export function isReferenceSpeed(paperSpeedMmS: number): boolean {
  return paperSpeedMmS === REFERENCE_PAPER_SPEED_MM_S;
}
