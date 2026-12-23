import document from "./heart-motion.json";

/** Cómo se mueve cada punto del corazón.
 *
 * Dos campos de desplazamiento sobre el espacio —la sístole ventricular y la
 * auricular— en vez de una escala por malla. La pared, la valva que cuelga de
 * ella, el haz de Purkinje que lleva dentro y la sangre que la toca preguntan al
 * mismo campo, así que no pueden separarse: un punto del espacio solo tiene un
 * desplazamiento.
 *
 * El campo lo calcula `docs/fase-i/build-chambers.py`, que comprueba además que
 * no pliega el tejido y que las cámaras se vacían lo que deben. Aquí solo se
 * evalúa, y con la misma B-spline cúbica con la que se comprobó. */

interface MotionDocument {
  mm_per_unit: number;
  origin_mm: number[];
  step_mm: number;
  shape: number[];
  counts_per_mm: number;
  coefficients: string;
  monomials: number[][];
  volumes_ml: Record<string, number[]>;
}

const DATA = document as unknown as MotionDocument;

export type ChamberName = "LeftVentricle" | "RightVentricle" | "LeftAtrium" | "RightAtrium";

/** Cuánto se ha contraído cada par de cámaras: 0 en reposo, 1 en una sístole
 * normal. */
export interface HeartPose {
  ventricles: number;
  atria: number;
}

function decodeInt16(base64: string): Int16Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

const [NX, NY, NZ] = DATA.shape;
const FIELD_SIZE = NX * NY * NZ * 3;
const STEP = DATA.step_mm / DATA.mm_per_unit;
const ORIGIN = DATA.origin_mm.map((v) => v / DATA.mm_per_unit);

/** Los coeficientes de los dos campos, en unidades de escena. */
const COEFFICIENTS = (() => {
  const counts = decodeInt16(DATA.coefficients);
  const scale = 1 / (DATA.counts_per_mm * DATA.mm_per_unit);
  const out = new Float32Array(counts.length);
  for (let i = 0; i < counts.length; i += 1) out[i] = counts[i] * scale;
  return out;
})();

const weight = new Float64Array(12);
const slope = new Float64Array(12);

function basis(axis: number, t: number): void {
  const s = 1 - t;
  const w = axis * 4;
  weight[w] = (s * s * s) / 6;
  weight[w + 1] = (3 * t * t * t - 6 * t * t + 4) / 6;
  weight[w + 2] = (-3 * t * t * t + 3 * t * t + 3 * t + 1) / 6;
  weight[w + 3] = (t * t * t) / 6;
  slope[w] = -(s * s) / (2 * STEP);
  slope[w + 1] = (3 * t * t - 4 * t) / (2 * STEP);
  slope[w + 2] = (-3 * t * t + 2 * t + 1) / (2 * STEP);
  slope[w + 3] = (t * t) / (2 * STEP);
}

/** Lo que devuelve `sampleMotion`: los dos desplazamientos (ventricular y
 * auricular, tres componentes cada uno) y, si se piden, sus dos jacobianos por
 * filas. Se reutiliza entre llamadas. */
export interface MotionSample {
  shift: Float64Array;
  jacobian: Float64Array;
}

export function createMotionSample(): MotionSample {
  return { shift: new Float64Array(6), jacobian: new Float64Array(18) };
}

/** Desplazamiento de un punto de la escena en cada una de las dos sístoles. */
export function sampleMotion(
  x: number,
  y: number,
  z: number,
  out: MotionSample,
  withJacobian = false
): void {
  const { shift, jacobian } = out;
  shift.fill(0);
  if (withJacobian) jacobian.fill(0);
  const ux = (x - ORIGIN[0]) / STEP;
  const uy = (y - ORIGIN[1]) / STEP;
  const uz = (z - ORIGIN[2]) / STEP;
  const cx = Math.floor(ux);
  const cy = Math.floor(uy);
  const cz = Math.floor(uz);
  // Fuera de la caja nada se mueve: es el tramo de los vasos que ya no es
  // corazón.
  if (cx < -2 || cy < -2 || cz < -2 || cx > NX || cy > NY || cz > NZ) return;
  basis(0, ux - cx);
  basis(1, uy - cy);
  basis(2, uz - cz);
  for (let i = 0; i < 4; i += 1) {
    const ix = cx + i - 1;
    if (ix < 0 || ix >= NX) continue;
    for (let j = 0; j < 4; j += 1) {
      const iy = cy + j - 1;
      if (iy < 0 || iy >= NY) continue;
      const wxy = weight[i] * weight[4 + j];
      const dxy = slope[i] * weight[4 + j];
      const xdy = weight[i] * slope[4 + j];
      for (let k = 0; k < 4; k += 1) {
        const iz = cz + k - 1;
        if (iz < 0 || iz >= NZ) continue;
        const wz = weight[8 + k];
        const w = wxy * wz;
        const at = ((ix * NY + iy) * NZ + iz) * 3;
        for (let c = 0; c < 3; c += 1) {
          const a = COEFFICIENTS[at + c];
          const b = COEFFICIENTS[FIELD_SIZE + at + c];
          shift[c] += w * a;
          shift[3 + c] += w * b;
          if (withJacobian) {
            const gx = dxy * wz;
            const gy = xdy * wz;
            const gz = wxy * slope[8 + k];
            jacobian[c * 3] += gx * a;
            jacobian[c * 3 + 1] += gy * a;
            jacobian[c * 3 + 2] += gz * a;
            jacobian[9 + c * 3] += gx * b;
            jacobian[10 + c * 3] += gy * b;
            jacobian[11 + c * 3] += gz * b;
          }
        }
      }
    }
  }
}

const scratch = createMotionSample();

/** Dónde acaba un punto de la escena en una postura. La cuenta que hace la GPU,
 * escrita para poder medirla. */
export function movePoint(
  point: readonly [number, number, number],
  pose: HeartPose
): [number, number, number] {
  sampleMotion(point[0], point[1], point[2], scratch);
  const s = scratch.shift;
  return [
    point[0] + pose.ventricles * s[0] + pose.atria * s[3],
    point[1] + pose.ventricles * s[1] + pose.atria * s[4],
    point[2] + pose.ventricles * s[2] + pose.atria * s[5],
  ];
}

/** Volumen de una cámara, en mililitros, en una postura. Es exacto y no un
 * ajuste: las posiciones son lineales en la postura, así que el volumen que
 * encierran es un polinomio cúbico. */
export function chamberVolumeMl(chamber: ChamberName, pose: HeartPose): number {
  const coefficients = DATA.volumes_ml[chamber];
  let total = 0;
  for (let i = 0; i < DATA.monomials.length; i += 1) {
    const [v, a] = DATA.monomials[i];
    total += coefficients[i] * pose.ventricles ** v * pose.atria ** a;
  }
  return total;
}

/** Contracción máxima que admite el campo sin acercarse a plegar el tejido. */
export const MAX_VENTRICULAR_CONTRACTION = 1.2;

/** El volumen telediastólico del ventrículo izquierdo del modelo, en
 * mililitros: lo que vale un 1 en `VolumeTimeline`. */
export const REFERENCE_VENTRICLE_ML = chamberVolumeMl("LeftVentricle", {
  ventricles: 0,
  atria: 0,
});

/** Mitades sucesivas: con veinte, el error es de una millonésima. */
const BISECTIONS = 20;

const trial: HeartPose = { ventricles: 0, atria: 0 };

/** Cuánto tiene que contraerse el ventrículo para quedarse con esta fracción de
 * su volumen. Es la función que hace que lo que se ve mida lo que dice el
 * motor: el volumen manda y la postura se deduce, nunca al revés.
 *
 * Cuenta con la aurícula porque al contraerse tira del anillo hacia arriba y
 * agranda el ventrículo un 2-4 %. Sin descontarlo, una sístole auricular contra
 * la mitral cerrada haría cruzar sangre por una válvula que no deja pasar. */
export function contractionForVolume(fraction: number, atria = 0): number {
  const target = fraction * REFERENCE_VENTRICLE_ML;
  trial.atria = atria;
  let low = 0;
  let high = MAX_VENTRICULAR_CONTRACTION;
  trial.ventricles = low;
  if (chamberVolumeMl("LeftVentricle", trial) <= target) return low;
  trial.ventricles = high;
  if (chamberVolumeMl("LeftVentricle", trial) >= target) return high;
  for (let i = 0; i < BISECTIONS; i += 1) {
    const middle = (low + high) / 2;
    trial.ventricles = middle;
    if (chamberVolumeMl("LeftVentricle", trial) > target) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}
