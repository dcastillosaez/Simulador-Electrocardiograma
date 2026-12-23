import type { CardiacTimeline } from "../../cardiac/cardiac-timeline";
import type { VolumeTimeline } from "../../cardiac/volume-timeline";
import { tremorExcursion } from "../../cardiac/tremor";
import { contractionForVolume, type HeartPose } from "./motion/motion-field";
import type { HeartStateValues } from "./useCardiacTimeline";

/** Todo lo que hace falta saber de un instante para dibujar el corazón. */
export interface CardiacMotion {
  pose: HeartPose;
  /** Volumen del ventrículo, en fracción del telediastólico. */
  volume: number;
  /** Lo expulsado desde el principio, en la misma unidad. */
  ejected: number;
  /** Caudal por las sigmoideas, de 0 a 1. */
  outflow: number;
}

/** Contracción de las aurículas en `tS`: de 0 a 1 si se contraen, y un temblor
 * alrededor de cero si fibrilan o aletean.
 *
 * Contracción organizada y temblor son excluyentes por cámara, y quien decide
 * cuál toca es el servidor. Aquí no se pregunta por el ritmo, solo por el modo:
 * es lo que mantiene el cliente libre de casos especiales. */
export function atrialContraction(
  tS: number,
  timeline: CardiacTimeline,
  heartState: HeartStateValues | null
): number {
  // Sin estado todavía: lo único razonable es reproducir los eventos que
  // hayan llegado. El estado llega como muy tarde 250 ms después del primero.
  if (heartState === null) return timeline.excursionAt("atria", tS);
  switch (heartState.atrial_mode) {
    case "synchronous":
      return timeline.excursionAt("atria", tS);
    case "fluttering":
    case "fibrillating":
      return tremorExcursion(tS, heartState.flutter_hz, heartState.atrial_amplitude);
    case "absent":
      return 0;
  }
}

/** Tono de un ventrículo que fibrila: el músculo está a medio tensar y tiembla,
 * no relajado del todo. */
const FIBRILLATION_TONE = 1;

/** La postura del corazón en `tS`, deducida del volumen.
 *
 * El orden importa: el servidor dice cuánta sangre queda y de ahí sale cuánto se
 * ha contraído el músculo. Al revés —una curva de contracción que se dibuja y ya
 * veremos qué volumen encierra— el ventrículo llegó a crecer en sístole durante
 * meses sin que nada lo avisara.
 *
 * Vive en su propio módulo porque lo consultan dos sitios que tienen que
 * coincidir: el que deforma el corazón y el que escribe el panel. */
export function cardiacMotionAt(
  tS: number,
  timeline: CardiacTimeline,
  volumes: VolumeTimeline,
  heartState: HeartStateValues | null
): CardiacMotion {
  const volume = volumes.volumeAt(tS);
  const atria = atrialContraction(tS, timeline, heartState);
  // Una sesión guardada antes de que el servidor publicara válvulas no trae con
  // qué calcular volúmenes: late con sus contracciones, que es lo que hacía.
  let ventricles =
    volumes.size === 0
      ? timeline.excursionAt("ventricles", tS)
      : contractionForVolume(volume, atria);
  const mode = heartState?.ventricular_mode;
  if (heartState !== null && (mode === "fibrillating" || mode === "fluttering")) {
    const amplitude = heartState.ventricular_amplitude;
    ventricles +=
      amplitude * FIBRILLATION_TONE + tremorExcursion(tS, heartState.flutter_hz, amplitude);
  }
  return {
    pose: { ventricles, atria },
    volume,
    ejected: volumes.ejectedAt(tS),
    outflow: volumes.outflowAt(tS),
  };
}
