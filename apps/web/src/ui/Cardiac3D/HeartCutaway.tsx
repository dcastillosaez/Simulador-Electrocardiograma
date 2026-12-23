import { useEffect, useMemo, useRef } from "react";
import { useFrame } from "@react-three/fiber";
import {
  AlwaysStencilFunc,
  BackSide,
  DecrementWrapStencilOp,
  DoubleSide,
  FrontSide,
  IncrementWrapStencilOp,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NotEqualStencilFunc,
  Plane,
  PlaneGeometry,
  ReplaceStencilOp,
} from "three";
import { CAP_SIZE } from "./heart-cut";
import { followPose } from "./HeartAnimator";
import { CUT_SLOT, RENDER_ORDER } from "./render-order";

/** Secciones del corte.
 *
 * Cortar una malla cerrada con un plano no deja una superficie: deja un agujero
 * por el que se ve el interior de la cáscara. Estas tapas lo cierran con el color
 * de lo que se ha cortado. Como cada estructura es una **pared**, la sección es
 * un anillo con su grosor real y en medio queda la luz; la sangre que la llena es
 * otro sólido, con su propia sección translúcida.
 *
 * La técnica es la del ejemplo `webgl_clipping_stencil` de Three.js: por cada
 * sólido se cuentan en el buffer de stencil las caras traseras menos las
 * delanteras —donde el resultado no es cero, el rayo entró y no salió, así que ahí
 * hay material cortado— y después se pinta un cuadrado enorme dejando pasar solo
 * esos píxeles.
 *
 * **Vale igual para varios planos a la vez.** La cuenta del stencil no depende
 * de qué plano abrió el sólido: solo hay que añadir un cuadrado por plano,
 * recortado por los demás.
 *
 * Dos detalles que no son opcionales:
 *
 * El orden de dibujado va explícito (`render-order.ts`): cuenta, sección, y el
 * resto al final. Con el orden por defecto la tapa se dibujaría antes de que el
 * stencil estuviera escrito. Y la cuenta de un sólido translúcido va en la lista
 * de lo translúcido, como su tapa: en la otra se quedaría escrita y la primera
 * pared la borraría.
 *
 * El stencil se limpia después de la **última** tapa de cada sólido. Antes
 * contaminaría a las que faltan de ese mismo; después, la cuenta pasaría al
 * siguiente. */

/** Un sólido que el corte secciona. */
export interface CutSolid {
  key: string;
  /** La malla que se ve. Las del stencil comparten su geometría y su postura: el
   * borde de la sección no puede bailar contra la pared que late. */
  mesh: Mesh;
  color: number;
  opacity: number;
}

export interface HeartCutawayProps {
  solids: readonly CutSolid[];
  /** Planos activos. La geometría se conserva donde está del lado bueno de
   * todos: dos planos abren una esquina, tres un octante. */
  planes: Plane[];
}

interface CapEntry {
  mesh: Mesh;
  plane: Plane;
}

function createStencilPair(planes: Plane[], transparent: boolean) {
  // No pintan nada ni miran la profundidad, solo llevan la cuenta. Llevan
  // **todos** los planos: tiene que ser la del sólido ya recortado, o la tapa de
  // uno se saldría por donde corta otro.
  const base = {
    depthWrite: false,
    depthTest: false,
    colorWrite: false,
    stencilWrite: true,
    stencilFunc: AlwaysStencilFunc,
    clippingPlanes: planes,
    transparent,
  };
  const back = new MeshBasicMaterial({ ...base, side: BackSide });
  back.stencilFail = IncrementWrapStencilOp;
  back.stencilZFail = IncrementWrapStencilOp;
  back.stencilZPass = IncrementWrapStencilOp;

  const front = new MeshBasicMaterial({ ...base, side: FrontSide });
  front.stencilFail = DecrementWrapStencilOp;
  front.stencilZFail = DecrementWrapStencilOp;
  front.stencilZPass = DecrementWrapStencilOp;
  return { back, front };
}

/** Material de una sección. La cara se ve por los dos lados porque el plano puede
 * acabar mirando hacia cualquier parte al orbitar. */
export function createCapMaterial(
  color: number,
  opacity: number,
  otherPlanes: Plane[]
): MeshStandardMaterial {
  const material = new MeshStandardMaterial({
    color,
    side: DoubleSide,
    // Una sección de tejido no brilla. Más mate que la superficie exterior, que
    // es lo que la hace leerse como corte y no como otra cara del modelo.
    roughness: 0.95,
    metalness: 0,
    transparent: opacity < 1,
    opacity,
    depthWrite: opacity >= 1,
    stencilWrite: true,
    stencilRef: 0,
    stencilFunc: NotEqualStencilFunc,
  });
  if (otherPlanes.length > 0) material.clippingPlanes = otherPlanes;
  material.stencilFail = ReplaceStencilOp;
  material.stencilZFail = ReplaceStencilOp;
  material.stencilZPass = ReplaceStencilOp;
  return material;
}

export function HeartCutaway({ solids, planes }: HeartCutawayProps) {
  const caps = useRef<CapEntry[]>([]);
  const capGeometry = useMemo(() => new PlaneGeometry(CAP_SIZE, CAP_SIZE), []);

  const stencil = useMemo(
    () => ({
      opaque: createStencilPair(planes, false),
      translucent: createStencilPair(planes, true),
    }),
    [planes]
  );

  const capMaterials = useMemo(
    () =>
      solids.map((solid) =>
        planes.map((plane) =>
          createCapMaterial(
            solid.color,
            solid.opacity,
            planes.filter((other) => other !== plane)
          )
        )
      ),
    [solids, planes]
  );

  useEffect(() => () => capGeometry.dispose(), [capGeometry]);
  useEffect(
    () => () => {
      for (const { back, front } of Object.values(stencil)) {
        back.dispose();
        front.dispose();
      }
    },
    [stencil]
  );
  useEffect(
    () => () => {
      for (const material of capMaterials.flat()) material.dispose();
    },
    [capMaterials]
  );

  useFrame(() => {
    // Cada tapa se pega a su plano, que se mueve con el mando.
    for (const { mesh, plane } of caps.current) {
      plane.coplanarPoint(mesh.position);
      // `lookAt` orienta el +Z del objeto hacia el punto. El cuadrado tiene su
      // normal en +Z y la normal del plano apunta hacia la mitad que se queda,
      // así que se mira al lado contrario para que la tapa dé la cara a quien
      // observa.
      mesh.lookAt(
        mesh.position.x - plane.normal.x,
        mesh.position.y - plane.normal.y,
        mesh.position.z - plane.normal.z
      );
    }
  });

  return (
    <>
      {solids.map((solid, index) => {
        const translucent = solid.opacity < 1;
        const { back, front } = translucent ? stencil.translucent : stencil.opaque;
        const order =
          (translucent ? RENDER_ORDER.bloodSection : RENDER_ORDER.wallSection) +
          index * CUT_SLOT;
        const follow = (mesh: Mesh | null) => {
          if (mesh) followPose(mesh, solid.mesh);
        };
        return (
          <group key={solid.key}>
            {[back, front].map((material, side) => (
              <mesh
                key={side}
                ref={follow}
                geometry={solid.mesh.geometry}
                material={material}
                renderOrder={order}
                frustumCulled={false}
              />
            ))}
            {planes.map((plane, i) => (
              <CapMesh
                key={i}
                geometry={capGeometry}
                material={capMaterials[index][i]}
                plane={plane}
                renderOrder={order + 1 + i}
                clearsStencil={i === planes.length - 1}
                register={caps}
              />
            ))}
          </group>
        );
      })}
    </>
  );
}

/** Una tapa. Vive aparte porque necesita una referencia para colgarle el
 * `onAfterRender` que limpia el stencil, y eso no se puede pasar como
 * propiedad: React Three Fiber trata los `on*` como manejadores de puntero. */
function CapMesh({
  geometry,
  material,
  plane,
  renderOrder,
  clearsStencil,
  register,
}: {
  geometry: PlaneGeometry;
  material: MeshStandardMaterial;
  plane: Plane;
  renderOrder: number;
  clearsStencil: boolean;
  register: { current: CapEntry[] };
}) {
  const ref = useRef<Mesh>(null);

  useEffect(() => {
    const mesh = ref.current;
    if (!mesh) return;
    register.current.push({ mesh, plane });
    if (clearsStencil) {
      mesh.onAfterRender = (renderer) => renderer.clearStencil();
    }
    return () => {
      mesh.onAfterRender = () => {};
      register.current = register.current.filter((entry) => entry.mesh !== mesh);
    };
  }, [plane, clearsStencil, register]);

  return (
    <mesh
      ref={ref}
      geometry={geometry}
      material={material}
      renderOrder={renderOrder}
      frustumCulled={false}
    />
  );
}
