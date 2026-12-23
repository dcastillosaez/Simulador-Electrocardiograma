import { useCallback, useEffect, useMemo, useRef, type MutableRefObject } from "react";
import { useFrame } from "@react-three/fiber";
import { useGLTF } from "@react-three/drei";
import { MeshBasicMaterial, MeshStandardMaterial, Plane, Vector3, type Mesh } from "three";
import { applyPose, followPose, type PosableMesh } from "./HeartAnimator";
import {
  HEART_NODE_NAMES,
  bindBloodNodes,
  bindHeartNodes,
  type HeartNodeName,
  type HeartNodes,
  type Object3DLike,
} from "./heart-nodes";
import {
  APPEARANCE,
  BLOOD_APPEARANCE,
  GHOST_OPACITY,
  VALVE_APPEARANCE,
  groupIsVisible,
  opacityFor,
  visibleNodes,
  type HeartGroup,
} from "./heart-appearance";
import { VALVE_LEAFLET_NAMES, bindValveNodes } from "./heart-valves";
import { applyAperture } from "./ValveAnimator";
import { cardiacMotionAt } from "./cardiac-motion";
import { attachMotionToMesh } from "./motion/motion-geometry";
import {
  CUT_AXES,
  CUT_AXIS_ORDER,
  cutPlaneConstant,
  type ActiveCut,
  type CutAxis,
} from "./heart-cut";
import { HeartCutaway, type CutSolid } from "./HeartCutaway";
import { RENDER_ORDER } from "./render-order";
import {
  FLUID_SECTION_OPACITY,
  createDepthMaterial,
  createFluidMaterial,
  createLeafletMaterial,
  injectGlass,
  setClipping,
  setOpacity,
} from "./heart-materials";
import { createBloodPoints, moveBloodPoints, visibleSegments } from "./blood/blood-points";
import type { CardiacTimeline } from "../../cardiac/cardiac-timeline";
import type { ValveTimeline } from "../../cardiac/valve-timeline";
import type { VolumeTimeline } from "../../cardiac/volume-timeline";
import type { ElectricalTimeline } from "../../cardiac/electrical-timeline";
import type { HeartStateTimeline } from "../../cardiac/heart-state-timeline";
import type { PlaybackClock } from "../../cardiac/playback-clock";
import { writePulseUniforms } from "./ConductionSystem/conduction-pulse";
import {
  ACTIVATED_MESHES,
  attachActivation,
  createTissueUniforms,
  injectActivation,
  writeTissueUniforms,
} from "./activation/tissue-activation";
import { writeContinuousActivity } from "./activation/continuous-activity";
import type { HeartStateValues } from "./useCardiacTimeline";
import { ConductionSystem } from "./ConductionSystem/ConductionSystem";
import type { ConductionUniforms } from "./ConductionSystem/conduction-material";
import type { ConductionStructure } from "./ConductionSystem/conduction-structures";

export const HEART_MODEL_URL = "/models/heart.glb";

export interface HeartModelProps {
  /** La cabeza de reproducción: la del directo, o el cursor del repaso. */
  clock: PlaybackClock;
  heartStates: MutableRefObject<HeartStateTimeline>;
  timeline: MutableRefObject<CardiacTimeline>;
  valves: MutableRefObject<ValveTimeline>;
  volumes: MutableRefObject<VolumeTimeline>;
  electrical: MutableRefObject<ElectricalTimeline>;
  heartState: HeartStateValues | null;
  /** Grupos aislados. Vacío significa el corazón entero. */
  isolated: ReadonlySet<HeartGroup>;
  /** Opacidad de la pared visible, de 0 a 1. Las valvas, la sangre y la
   * conducción no la siguen: es la pared la que las tapa. */
  wallOpacity: number;
  /** Enseña la sangre: el volumen que llena cada cámara y las partículas que lo
   * recorren. */
  showBlood: boolean;
  /** Cortes anatómicos activos. Vacío deja el corazón entero. No son
   * excluyentes: dos planos abren una esquina y tres un octante. */
  cuts: ActiveCut[];
  /** Enseña el sistema de conducción. */
  showConduction: boolean;
  conductionUniforms: ConductionUniforms;
  selectedStructure: ConductionStructure | null;
  onSelectStructure?: (structure: ConductionStructure | null) => void;
}

const asMesh = (nodes: HeartNodes, name: HeartNodeName) => nodes[name] as unknown as Mesh;

/** El corazón: nueve paredes huecas, la sangre que contienen, once valvas entre
 * ellas y la conducción dentro del músculo.
 *
 * Todo se mueve con la misma postura —dos números, la sístole ventricular y la
 * auricular— que la GPU convierte en deformación. No hay escalas ni pivotes: una
 * pared que se contrae baja su anillo, se engrosa y reduce la luz a la vez, y lo
 * que cuelga de ella la acompaña porque pregunta al mismo campo. */
export function HeartModel({
  clock,
  heartStates,
  timeline,
  valves,
  volumes,
  electrical,
  heartState: latestHeartState,
  isolated,
  wallOpacity,
  showBlood,
  cuts,
  showConduction,
  conductionUniforms,
  selectedStructure,
  onSelectStructure,
}: HeartModelProps) {
  const { scene } = useGLTF(HEART_MODEL_URL);
  const { walls, blood, leaflets, posable } = useMemo(() => {
    const root = scene as unknown as Object3DLike;
    const bound = {
      walls: bindHeartNodes(root),
      blood: bindBloodNodes(root),
      leaflets: bindValveNodes(root),
    };
    // Las poses de la contracción se añaden una vez, al cargar. Las valvas las
    // llevan también, pero sus pesos los escribe `applyAperture`.
    const list: PosableMesh[] = [];
    for (const name of HEART_NODE_NAMES) {
      for (const nodes of [bound.walls, bound.blood]) {
        const mesh = asMesh(nodes, name);
        list.push(Object.assign(mesh, { slots: attachMotionToMesh(mesh) }));
      }
    }
    for (const name of VALVE_LEAFLET_NAMES) {
      attachMotionToMesh(bound.leaflets[name] as unknown as Mesh);
    }
    return { ...bound, posable: list };
  }, [scene]);
  const conductionMesh = useRef<PosableMesh | null>(null);

  // La activación del tejido (fase H4): un uniforme por tejido, compartido por
  // las paredes de las cuatro cámaras, y dos atributos por vértice que se añaden
  // una vez al cargar. Las mallas cuyo número de vértices no cuadra con el
  // mapa se quedan sin activación (ver `attachActivation`).
  const tissueUniforms = useMemo(() => createTissueUniforms(), []);
  const activated = useMemo(() => {
    const ok = new Set<HeartNodeName>();
    for (const name of ACTIVATED_MESHES) {
      if (attachActivation(name, asMesh(walls, name).geometry)) ok.add(name);
    }
    return ok;
  }, [walls]);

  const wallMaterials = useMemo(() => {
    const table = {} as Record<HeartNodeName, MeshStandardMaterial>;
    for (const name of HEART_NODE_NAMES) {
      const look = APPEARANCE[name];
      table[name] = new MeshStandardMaterial({
        color: look.color,
        roughness: look.roughness,
        // Un tejido no es metal. Un pelín por encima de cero para que los
        // grandes vasos cojan algo del reflejo especular y no queden planos.
        metalness: 0.04,
      });
      if (activated.has(name)) injectActivation(table[name], tissueUniforms);
      injectGlass(table[name]);
    }
    return table;
  }, [activated, tissueUniforms]);

  const shared = useMemo(
    () => ({
      systemic: createFluidMaterial(BLOOD_APPEARANCE.systemic.fluid),
      pulmonary: createFluidMaterial(BLOOD_APPEARANCE.pulmonary.fluid),
      leaflet: createLeafletMaterial(VALVE_APPEARANCE.color, VALVE_APPEARANCE.roughness),
      depth: createDepthMaterial(),
      // Las caras que separan la sangre de una cámara de la de la siguiente están
      // en mitad de un orificio. Cierran el sólido para el corte, pero no son
      // una superficie: no se dibujan.
      divider: new MeshBasicMaterial({ visible: false }),
    }),
    []
  );
  const bloodPoints = useMemo(() => createBloodPoints(), []);

  // Un plano por eje, creados una vez. Three.js guarda la referencia dentro
  // de cada material, así que hay que mover *estos* objetos, no sustituirlos:
  // creando uno nuevo en cada cambio del mando, los materiales seguirían
  // apuntando al viejo y el corte no se movería.
  const planes = useMemo(() => {
    const table = {} as Record<CutAxis, Plane>;
    for (const axis of CUT_AXIS_ORDER) {
      const [x, y, z] = CUT_AXES[axis].normal;
      table[axis] = new Plane(new Vector3(x, y, z), 0);
    }
    return table;
  }, []);

  // Se reconstruye solo cuando cambia qué ejes están activos, no cuando se mueve
  // un mando: el número de planos está cocido en el programa de sombreado y
  // cambiarlo obliga a recompilar. De ahí que dependa de una clave de texto.
  const activeAxes = cuts.map((cut) => cut.axis).join(",");
  const activePlanes = useMemo(
    () =>
      activeAxes === "" ? null : activeAxes.split(",").map((axis) => planes[axis as CutAxis]),
    [planes, activeAxes]
  );

  // La escena viene del caché de `useGLTF` y sobrevive a este componente, así
  // que los materiales hay que soltarlos a mano: cambiar de preset de cámara
  // remonta el `Canvas`, y sin esto se acumularía un juego por cada cambio de
  // vista.
  useEffect(
    () => () => {
      for (const material of Object.values(wallMaterials)) material.dispose();
      for (const material of Object.values(shared)) material.dispose();
      for (const { geometry, material } of bloodPoints) {
        geometry.dispose();
        material.dispose();
      }
    },
    [wallMaterials, shared, bloodPoints]
  );

  useEffect(() => {
    tissueUniforms.uActivationOn.value = showConduction ? 1 : 0;
  }, [tissueUniforms, showConduction]);

  useEffect(() => {
    for (const cut of cuts) {
      planes[cut.axis].constant = cutPlaneConstant(cut.axis, cut.position);
    }
  }, [planes, cuts]);

  useEffect(() => {
    // Todo lo del corazón se recorta con los mismos planos. Sin esto las valvas o
    // las partículas se quedarían flotando delante de la sección.
    for (const material of Object.values(wallMaterials)) setClipping(material, activePlanes);
    for (const material of Object.values(shared)) setClipping(material, activePlanes);
    for (const { material } of bloodPoints) setClipping(material, activePlanes);
  }, [wallMaterials, shared, bloodPoints, activePlanes]);

  const visible = useMemo(() => visibleNodes(isolated), [isolated]);
  const segments = useMemo(() => visibleSegments(isolated), [isolated]);

  useEffect(() => {
    for (const name of HEART_NODE_NAMES) {
      const wall = asMesh(walls, name);
      const alpha = opacityFor(name, visible, wallOpacity);
      setOpacity(wallMaterials[name], alpha);
      wall.material = wallMaterials[name];
      wall.renderOrder =
        alpha >= 1
          ? RENDER_ORDER.opaqueWall
          : visible.has(name)
            ? RENDER_ORDER.wall
            : RENDER_ORDER.ghost;

      const fluid = asMesh(blood, name);
      const { geometry } = fluid;
      if (geometry.groups.length === 0) {
        const surface = (fluid.userData.wallIndexCount as number | undefined) ?? Infinity;
        const total = geometry.getIndex()?.count ?? 0;
        geometry.addGroup(0, Math.min(surface, total), 0);
        geometry.addGroup(surface, Math.max(0, total - surface), 1);
      }
      fluid.material = [shared[APPEARANCE[name].circuit], shared.divider];
      fluid.renderOrder = RENDER_ORDER.bloodFluid;
      // Una cámara apartada se queda sin su sangre: un fantasma con el líquido
      // dentro seguiría siendo lo que más se ve.
      fluid.visible = showBlood && visible.has(name);
    }

    // Las válvulas son un grupo más: aisladas, dejan el resto en fantasma.
    setOpacity(shared.leaflet, groupIsVisible("valves", isolated) ? 1 : GHOST_OPACITY);
    for (const name of VALVE_LEAFLET_NAMES) {
      const mesh = leaflets[name] as unknown as Mesh;
      mesh.material = shared.leaflet;
      mesh.renderOrder = RENDER_ORDER.inner;
    }
  }, [walls, blood, leaflets, wallMaterials, shared, visible, isolated, wallOpacity, showBlood]);

  const solids = useMemo<CutSolid[]>(() => {
    const shown = HEART_NODE_NAMES.filter((name) => visible.has(name));
    return [
      // La sección de la pared es opaca aunque la pared no lo sea: es lo que
      // enseña cuánto músculo hay.
      ...shown.map((name) => ({
        key: name,
        mesh: asMesh(walls, name),
        color: APPEARANCE[name].color,
        opacity: 1,
      })),
      ...(showBlood ? shown : []).map((name) => ({
        key: `Blood${name}`,
        mesh: asMesh(blood, name),
        color: BLOOD_APPEARANCE[APPEARANCE[name].circuit].fluid,
        opacity: FLUID_SECTION_OPACITY,
      })),
    ];
  }, [walls, blood, visible, showBlood]);

  useFrame(() => {
    // El reloj es la cabeza de reproducción del buffer, NUNCA el reloj de
    // rAF ni `Date.now()`. Es lo que hace que el corazón y el trazado vayan
    // sincronizados por construcción: en pausa, en pre-roll y en underrun
    // este valor se queda quieto, y el corazón se congela con el trazo.
    //
    // `advance()` no se llama aquí: la llama `useSweepRenderer`, una sola vez
    // por tick. Llamarla también aquí consumiría trozos que el ECG nunca
    // llegaría a dibujar.
    //
    // En el repaso, el cursor manda en vez de la cabeza: `clock` devuelve uno u
    // otro y aquí no se distingue. Todo lo que sigue es función pura de `tS`,
    // así que el mismo instante da la misma imagen llegando desde delante,
    // desde detrás o a cualquier velocidad.
    const tS = clock.timeS;
    if (tS === null) return;

    const heartState = heartStates.current.valuesAt(tS) ?? latestHeartState;
    const motion = cardiacMotionAt(tS, timeline.current, volumes.current, heartState);

    // Pared, sangre, valvas y conducción, en la misma llamada: si fueran en
    // otra, un fotograma podría dibujar el His con la postura del anterior y el
    // corazón con la de este.
    applyPose(posable, motion.pose);
    if (conductionMesh.current) applyPose([conductionMesh.current], motion.pose);
    applyAperture(
      leaflets,
      {
        // La patada auricular *es* la sístole auricular: la misma contracción que
        // encoge la aurícula levanta la onda A.
        atrioventricular: valves.current.apertureAt(
          "atrioventricular",
          tS,
          motion.pose.atria
        ),
        semilunar: valves.current.apertureAt("semilunar", tS, motion.outflow),
      },
      motion.pose
    );
    if (showBlood) moveBloodPoints(bloodPoints, motion, segments);

    // El pulso, del mismo `tS`. Se escribe aunque la capa esté apagada: son
    // siete pares de números, y así encenderla no enseña un fotograma viejo.
    writePulseUniforms(electrical.current, tS, conductionUniforms);
    writeTissueUniforms(electrical.current, tS, tissueUniforms);
    writeContinuousActivity(heartState, tS, conductionUniforms, tissueUniforms);
  });

  return (
    <>
      <primitive object={scene} />
      {HEART_NODE_NAMES.map((name) => {
        const shown = visible.has(name);
        if (shown && wallOpacity >= 1) return null;
        return (
          <WallDepth
            key={`depth-${name}`}
            wall={asMesh(walls, name)}
            material={shared.depth}
            renderOrder={shown ? RENDER_ORDER.wallDepth : RENDER_ORDER.ghostDepth}
          />
        );
      })}
      {showBlood &&
        bloodPoints.map(({ side, geometry, material }) => (
          <points
            key={side}
            geometry={geometry}
            material={material}
            renderOrder={RENDER_ORDER.bloodCells}
            // Las posiciones cambian en cada fotograma: su esfera envolvente
            // sería siempre la de otro.
            frustumCulled={false}
          />
        ))}
      <ConductionSystem
        uniforms={conductionUniforms}
        meshRef={conductionMesh}
        visible={showConduction}
        opacity={groupIsVisible("conduction", isolated) ? 1 : GHOST_OPACITY}
        planes={activePlanes}
        renderOrder={RENDER_ORDER.inner}
        selected={selectedStructure}
        onSelect={onSelectStructure}
      />
      {activePlanes !== null && <HeartCutaway solids={solids} planes={activePlanes} />}
    </>
  );
}

/** La pasada de profundidad de una pared translúcida (ver `render-order.ts`). */
function WallDepth({
  wall,
  material,
  renderOrder,
}: {
  wall: Mesh;
  material: MeshBasicMaterial;
  renderOrder: number;
}) {
  const follow = useCallback(
    (mesh: Mesh | null) => {
      if (mesh) followPose(mesh, wall);
    },
    [wall]
  );
  return (
    <mesh
      ref={follow}
      geometry={wall.geometry}
      material={material}
      renderOrder={renderOrder}
    />
  );
}

useGLTF.preload(HEART_MODEL_URL);
