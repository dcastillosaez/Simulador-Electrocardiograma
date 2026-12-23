import { useCallback, useEffect, useMemo, type MutableRefObject } from "react";
import type { ThreeEvent } from "@react-three/fiber";
import type { Mesh, Plane } from "three";
import type { PosableMesh } from "../HeartAnimator";
import { motionSlots } from "../motion/motion-geometry";
import {
  CONDUCTION_DATA,
  CONDUCTION_STRUCTURES,
  structureAt,
  type ConductionStructure,
} from "./conduction-structures";
import { STRUCTURE_ATTRIBUTE, buildConductionGeometry } from "./conduction-geometry";
import { createConductionMaterial, type ConductionUniforms } from "./conduction-material";

export interface ConductionSystemProps {
  uniforms: ConductionUniforms;
  /** La malla se entrega aquí para que `HeartModel` le ponga la misma postura que
   * a la pared, en el mismo fotograma. */
  meshRef: MutableRefObject<PosableMesh | null>;
  visible: boolean;
  opacity: number;
  /** Los mismos planos de corte que el resto del corazón. */
  planes: Plane[] | null;
  /** Orden de dibujo cuando hay corte: detrás de las tapas, como las valvas. */
  renderOrder: number;
  selected: ConductionStructure | null;
  onSelect?: (structure: ConductionStructure | null) => void;
}

/** El sistema de conducción dentro de la pared: una malla con los tubos de todas
 * las estructuras.
 *
 * La geometría y el material se crean una vez, al montar. Lo que cambia
 * durante la reproducción —la postura y el pulso— son números
 * que escribe el bucle de dibujo: ni una geometría ni un material nuevos por
 * fotograma. */
export function ConductionSystem({
  uniforms,
  meshRef,
  visible,
  opacity,
  planes,
  renderOrder,
  selected,
  onSelect,
}: ConductionSystemProps) {
  const geometry = useMemo(() => buildConductionGeometry(CONDUCTION_DATA), []);
  const material = useMemo(() => createConductionMaterial(uniforms), [uniforms]);

  useEffect(
    () => () => {
      geometry.dispose();
      material.dispose();
    },
    [geometry, material]
  );

  useEffect(() => {
    const translucent = opacity < 1;
    const before = material.clippingPlanes?.length ?? 0;
    material.clippingPlanes = planes;
    if (material.transparent !== translucent || before !== (planes?.length ?? 0)) {
      material.transparent = translucent;
      material.needsUpdate = true;
    }
    material.opacity = opacity;
    material.depthWrite = !translucent;
  }, [material, opacity, planes]);

  useEffect(() => {
    uniforms.uSelected.value = selected === null ? -1 : CONDUCTION_STRUCTURES.indexOf(selected);
  }, [uniforms, selected]);

  const register = useCallback(
    (mesh: Mesh | null) => {
      const slots = motionSlots(geometry);
      if (mesh === null || slots === null) {
        meshRef.current = null;
        return;
      }
      mesh.updateMorphTargets();
      meshRef.current = Object.assign(mesh, { slots });
    },
    [geometry, meshRef]
  );

  const handleClick = (event: ThreeEvent<MouseEvent>) => {
    if (!onSelect) return;
    // El clic llega también a lo que hay detrás; el tubo es el primero que
    // toca el rayo y con él basta.
    event.stopPropagation();
    const mesh = event.object as Mesh;
    const face = event.face;
    if (!face) return;
    const attribute = mesh.geometry.getAttribute(STRUCTURE_ATTRIBUTE);
    const structure = structureAt(attribute.getX(face.a));
    onSelect(structure === selected ? null : structure);
  };

  // Apagada no se monta: un grupo invisible seguiría recibiendo los rayos del
  // clic. La geometría está memorizada y sobrevive al apagado, así que
  // encender la capa no construye nada.
  if (!visible) return null;

  return (
    <mesh
      ref={register}
      geometry={geometry}
      material={material}
      renderOrder={renderOrder}
      onClick={handleClick}
    />
  );
}
