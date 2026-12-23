import { BufferAttribute, type BufferGeometry, type Mesh } from "three";
import { createMotionSample, sampleMotion } from "./motion-field";

/** Dónde quedan las dos sístoles entre las poses de una malla. */
export interface MotionSlots {
  ventricles: number;
  atria: number;
  /** Solo en las valvas: lo que la sístole ventricular mueve de más a una valva
   * abierta respecto a la misma valva cerrada. */
  openVentricles: number | null;
}

const SLOTS = "heartMotion";

/** La postura vive en la geometría y no en la malla porque varias mallas la
 * comparten: la que se ve y las dos que cuentan caras para tapar el corte. */
export function motionSlots(geometry: BufferGeometry): MotionSlots | null {
  return (geometry.userData[SLOTS] as MotionSlots | undefined) ?? null;
}

/** Normal deformada, sin normalizar la entrada: la cofactora de `I + J`
 * aplicada a la normal. Escribe la diferencia con la original. */
function normalShift(
  j: Float64Array,
  o: number,
  nx: number,
  ny: number,
  nz: number,
  out: Float32Array,
  at: number
): void {
  const a = 1 + j[o];
  const b = j[o + 1];
  const c = j[o + 2];
  const d = j[o + 3];
  const e = 1 + j[o + 4];
  const f = j[o + 5];
  const g = j[o + 6];
  const h = j[o + 7];
  const i = 1 + j[o + 8];
  const x = (e * i - f * h) * nx + (f * g - d * i) * ny + (d * h - e * g) * nz;
  const y = (c * h - b * i) * nx + (a * i - c * g) * ny + (b * g - a * h) * nz;
  const z = (b * f - c * e) * nx + (c * d - a * f) * ny + (a * e - b * d) * nz;
  const length = Math.hypot(x, y, z) || 1;
  out[at] = x / length - nx;
  out[at + 1] = y / length - ny;
  out[at + 2] = z / length - nz;
}

/** Añade a una geometría sus dos sístoles como poses.
 *
 * Con ellas, deformar el corazón entero cuesta dos números por malla y
 * fotograma: el trabajo lo hace la GPU, y las mallas del corte y el clic del
 * ratón ven exactamente la misma deformación que el dibujo. Se calcula una vez,
 * al cargar.
 *
 * Si la geometría ya trae poses —las valvas— se añade una más. Una valva abierta
 * está en otro sitio que cerrada, y ahí el campo la mueve distinto: sin esa
 * corrección la mitral, que se abre con el ventrículo todavía encogido, se
 * saldría por la pared. */
export function attachMotion(geometry: BufferGeometry): MotionSlots {
  const known = motionSlots(geometry);
  if (known) return known;

  const position = geometry.getAttribute("position");
  const normal = geometry.getAttribute("normal");
  const count = position.count;
  const own = geometry.morphAttributes.position ?? [];
  const opened = own[0];
  const ventricles = new Float32Array(count * 3);
  const atria = new Float32Array(count * 3);
  const ventriclesNormal = new Float32Array(count * 3);
  const atriaNormal = new Float32Array(count * 3);
  const correction = opened ? new Float32Array(count * 3) : null;
  const sample = createMotionSample();

  for (let i = 0; i < count; i += 1) {
    const at = i * 3;
    const x = position.getX(i);
    const y = position.getY(i);
    const z = position.getZ(i);
    sampleMotion(x, y, z, sample, true);
    for (let c = 0; c < 3; c += 1) {
      ventricles[at + c] = sample.shift[c];
      atria[at + c] = sample.shift[3 + c];
    }
    if (normal) {
      const nx = normal.getX(i);
      const ny = normal.getY(i);
      const nz = normal.getZ(i);
      normalShift(sample.jacobian, 0, nx, ny, nz, ventriclesNormal, at);
      normalShift(sample.jacobian, 9, nx, ny, nz, atriaNormal, at);
    }
    if (correction && opened) {
      sampleMotion(x + opened.getX(i), y + opened.getY(i), z + opened.getZ(i), sample);
      for (let c = 0; c < 3; c += 1) {
        correction[at + c] = sample.shift[c] - ventricles[at + c];
      }
    }
  }

  const slots: MotionSlots = {
    ventricles: own.length,
    atria: own.length + 1,
    openVentricles: correction ? own.length + 2 : null,
  };
  const positions = [...own, new BufferAttribute(ventricles, 3), new BufferAttribute(atria, 3)];
  // Una pose sin normales propias lleva ceros: las dos listas se leen por el mismo
  // índice, y una más corta desplazaría todas las siguientes.
  const ownNormals = own.map(
    (_, i) => geometry.morphAttributes.normal?.[i] ?? new BufferAttribute(new Float32Array(count * 3), 3)
  );
  const normals = [
    ...ownNormals,
    new BufferAttribute(ventriclesNormal, 3),
    new BufferAttribute(atriaNormal, 3),
  ];
  if (correction) {
    positions.push(new BufferAttribute(correction, 3));
    normals.push(new BufferAttribute(new Float32Array(count * 3), 3));
  }
  geometry.morphAttributes.position = positions;
  geometry.morphAttributes.normal = normals;
  geometry.morphTargetsRelative = true;
  geometry.userData[SLOTS] = slots;
  geometry.computeBoundingSphere();
  return slots;
}

/** Prepara una malla cargada para moverse con el corazón. */
export function attachMotionToMesh(mesh: Mesh): MotionSlots {
  const slots = attachMotion(mesh.geometry);
  // La escena está en la caché del cargador y sobrevive al componente: la segunda
  // vez los pesos ya están, y rehacerlos soltaría a las mallas que los comparten.
  if (mesh.morphTargetInfluences?.length !== mesh.geometry.morphAttributes.position?.length) {
    mesh.updateMorphTargets();
  }
  return slots;
}
