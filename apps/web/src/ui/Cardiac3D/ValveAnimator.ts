import type { ValveGroup } from "../../cardiac/valve-timeline";
import type { HeartPose } from "./motion/motion-field";
import {
  HEART_VALVES,
  VALVE_LEAFLET_NAMES,
  VALVE_OF_LEAFLET,
  type ValveNodes,
} from "./heart-valves";

export type Apertures = Record<ValveGroup, number>;

/** Los pesos de una valva, por orden: los dos que trae del `.glb` y los tres que
 * añade `attachMotion`. */
export const VALVE_WEIGHTS = {
  open: 0,
  bulge: 1,
  ventricles: 2,
  atria: 3,
  openVentricles: 4,
} as const;

/** Escribe la apertura y la postura del corazón en las once valvas.
 *
 * Muta a propósito, como `applyPose`: corre en cada fotograma y asignar unos
 * números es más barato que construir objetos.
 *
 * Idempotente por construcción: los pesos se escriben desde la apertura, nunca
 * acumulando sobre el anterior. La pose cerrada es siempre el cero, así que
 * ningún error de redondeo puede ir dejando la válvula cada vez más
 * entreabierta a lo largo de una guardia.
 *
 * El acotado a [0, 1] no es defensivo por gusto: fuera de ese intervalo la
 * GPU extrapola el desplazamiento, y una valva con peso 1,2 atraviesa la pared
 * del ventrículo.
 *
 * La apertura son DOS pesos y no uno. El primero es el recorrido: cero cerrada, uno
 * abierta. El segundo es la comba, y existe porque la GPU interpola en línea
 * recta entre las poses que le damos: una valva mitral recorre unos cien
 * grados entre cerrada y abierta, y la cuerda de un arco de cien grados se
 * mete un 38% por dentro. Sin corregirlo, el velo se acortaba esa barbaridad a
 * media apertura y se veía encogerse y volver a crecer en cada latido. El
 * `4a(1−a)` vale cero en los dos extremos y uno en el medio, que es justo
 * donde la cuerda más se aparta del arco.
 *
 * El resto es el anillo del que cuelga, que baja y se estrecha con el ventrículo.
 * El último corrige que una valva abierta esté más adentro que cerrada y el
 * campo la mueva distinto: por eso es el producto de los dos. */
export function applyAperture(
  nodes: ValveNodes,
  apertures: Apertures,
  pose: HeartPose = { ventricles: 0, atria: 0 }
): void {
  for (const name of VALVE_LEAFLET_NAMES) {
    const group = HEART_VALVES[VALVE_OF_LEAFLET[name]].group;
    const influences = nodes[name].morphTargetInfluences;
    if (influences === undefined) continue;
    const aperture = Math.min(1, Math.max(0, apertures[group]));
    influences[VALVE_WEIGHTS.open] = aperture;
    if (influences.length > 1) {
      influences[VALVE_WEIGHTS.bulge] = 4 * aperture * (1 - aperture);
    }
    if (influences.length > VALVE_WEIGHTS.openVentricles) {
      influences[VALVE_WEIGHTS.ventricles] = pose.ventricles;
      influences[VALVE_WEIGHTS.atria] = pose.atria;
      influences[VALVE_WEIGHTS.openVentricles] = aperture * pose.ventricles;
    }
  }
}
