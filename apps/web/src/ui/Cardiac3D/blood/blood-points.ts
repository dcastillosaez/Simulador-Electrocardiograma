import { BufferAttribute, BufferGeometry, DynamicDrawUsage, type PointsMaterial } from "three";
import { MM_PER_UNIT } from "../heart-scale";
import { APPEARANCE, BLOOD_APPEARANCE, type HeartGroup } from "../heart-appearance";
import { CELL_SIZE_ATTRIBUTE, createCellMaterial } from "../heart-materials";
import type { CardiacMotion } from "../cardiac-motion";
import { createSwarm, updateSwarm, type BloodSwarm } from "./blood-flow";
import { SEGMENT_NAMES, flowCircuits, type CircuitSide, type SegmentName } from "./flow-paths";

/** Las partículas de un circuito, listas para dibujar. */
export interface BloodPoints {
  side: CircuitSide;
  swarm: BloodSwarm;
  geometry: BufferGeometry;
  material: PointsMaterial;
}

const SIDES: readonly CircuitSide[] = ["left", "right"];

export function createBloodPoints(): BloodPoints[] {
  const circuits = flowCircuits();
  return SIDES.map((side) => {
    const swarm = createSwarm(circuits[side]);
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new BufferAttribute(swarm.position, 3).setUsage(DynamicDrawUsage)
    );
    geometry.setAttribute(
      CELL_SIZE_ATTRIBUTE,
      new BufferAttribute(swarm.size, 1).setUsage(DynamicDrawUsage)
    );
    const { circuit } = APPEARANCE[circuits[side].ventricle];
    return {
      side,
      swarm,
      geometry,
      material: createCellMaterial(BLOOD_APPEARANCE[circuit].cell, MM_PER_UNIT),
    };
  });
}

const GROUP_OF_SEGMENT: Record<SegmentName, HeartGroup> = {
  vein: "vessels",
  atrium: "atria",
  ventricle: "ventricles",
  artery: "vessels",
};

/** En qué tramos se ven las partículas según lo aislado.
 *
 * Una cámara aislada enseña su sangre y no la de las demás. Las válvulas aisladas
 * las enseñan todas: una válvula sin nada que la cruce no explica para qué se
 * abre. */
export function visibleSegments(isolated: ReadonlySet<HeartGroup>): readonly boolean[] {
  const cavities = SEGMENT_NAMES.some((name) => isolated.has(GROUP_OF_SEGMENT[name]));
  const all = isolated.size === 0 || (isolated.has("valves") && !cavities);
  return SEGMENT_NAMES.map((name) => all || isolated.has(GROUP_OF_SEGMENT[name]));
}

/** Coloca las partículas en un instante y avisa a la GPU. */
export function moveBloodPoints(
  points: readonly BloodPoints[],
  motion: CardiacMotion,
  segments: readonly boolean[]
): void {
  for (const { swarm, geometry } of points) {
    updateSwarm(swarm, motion);
    for (let i = 0; i < swarm.count; i += 1) {
      if (!segments[swarm.segment[i]]) swarm.size[i] = 0;
    }
    geometry.getAttribute("position").needsUpdate = true;
    geometry.getAttribute(CELL_SIZE_ATTRIBUTE).needsUpdate = true;
  }
}
