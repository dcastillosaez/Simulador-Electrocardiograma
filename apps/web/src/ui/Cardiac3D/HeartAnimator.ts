import type { Mesh } from "three";
import type { HeartPose } from "./motion/motion-field";
import type { MotionSlots } from "./motion/motion-geometry";

/** Lo mínimo que el animador necesita de una malla. Tiparlo así y no contra
 * `THREE.Mesh` lo mantiene comprobable sin WebGL. */
export interface PosableMesh {
  morphTargetInfluences?: number[];
  slots: MotionSlots;
}

/** Pone una lista de mallas en una postura.
 *
 * Muta a propósito: corre en cada fotograma y escribir dos números por malla es
 * más barato que construir objetos. E idempotente: los pesos salen de la postura
 * y nunca del valor anterior, así que ningún error de redondeo puede ir
 * encogiendo el corazón a lo largo de una guardia. */
export function applyPose(meshes: readonly PosableMesh[], pose: HeartPose): void {
  for (const mesh of meshes) {
    const influences = mesh.morphTargetInfluences;
    if (influences === undefined) continue;
    influences[mesh.slots.ventricles] = pose.ventricles;
    influences[mesh.slots.atria] = pose.atria;
  }
}

/** Hace que `follower` se deforme exactamente igual que `leader`, compartiendo el
 * mismo array de pesos: quien mueva uno mueve los dos. Lo usan las mallas que
 * cuentan caras para tapar el corte, que tienen que ser el mismo sólido que se
 * ve. */
export function followPose(follower: Mesh, leader: Mesh): void {
  follower.morphTargetInfluences = leader.morphTargetInfluences;
}
