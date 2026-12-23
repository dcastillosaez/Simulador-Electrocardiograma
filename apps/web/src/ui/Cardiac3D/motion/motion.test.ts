import { describe, expect, it } from "vitest";
import type { BufferGeometry } from "three";
import { HEART_NODE_NAMES, bloodNodeName } from "../heart-nodes";
import { MM_PER_UNIT } from "../heart-scale";
import { VALVE_LEAFLET_NAMES } from "../heart-valves";
import {
  MAX_VENTRICULAR_CONTRACTION,
  REFERENCE_VENTRICLE_ML,
  chamberVolumeMl,
  contractionForVolume,
  createMotionSample,
  movePoint,
  sampleMotion,
  type ChamberName,
  type HeartPose,
} from "./motion-field";
import { attachMotion } from "./motion-geometry";
import { readHeartModel } from "./heart-model.test-util";

const model = readHeartModel();
const REST: HeartPose = { ventricles: 0, atria: 0 };
const SYSTOLE: HeartPose = { ventricles: 1, atria: 0 };
const KICK: HeartPose = { ventricles: 0, atria: 1 };
const CHAMBERS: ChamberName[] = ["LeftVentricle", "RightVentricle", "LeftAtrium", "RightAtrium"];

type Point = [number, number, number];

function vertices(geometry: BufferGeometry, pose: HeartPose): Point[] {
  const position = geometry.getAttribute("position");
  return Array.from({ length: position.count }, (_, i) =>
    movePoint([position.getX(i), position.getY(i), position.getZ(i)], pose)
  );
}

/** Volumen que encierra una malla, en mililitros. */
function volumeMl(geometry: BufferGeometry, pose: HeartPose): number {
  const points = vertices(geometry, pose);
  const index = geometry.getIndex()!;
  let total = 0;
  for (let i = 0; i < index.count; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => points[index.getX(i + k)]);
    total +=
      a[0] * (b[1] * c[2] - b[2] * c[1]) +
      a[1] * (b[2] * c[0] - b[0] * c[2]) +
      a[2] * (b[0] * c[1] - b[1] * c[0]);
  }
  return ((total / 6) * MM_PER_UNIT ** 3) / 1000;
}

/** Cuántas caras de una malla cruza un rayo. Par fuera, impar dentro. */
function crossings(geometry: BufferGeometry, from: Point, along: Point): number {
  const points = vertices(geometry, REST);
  const index = geometry.getIndex()!;
  let hits = 0;
  for (let i = 0; i < index.count; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => points[index.getX(i + k)]);
    const e1 = b.map((v, k) => v - a[k]);
    const e2 = c.map((v, k) => v - a[k]);
    const p = cross(along, e2);
    const det = dot(e1, p);
    if (Math.abs(det) < 1e-14) continue;
    const s = from.map((v, k) => v - a[k]);
    const u = dot(s, p) / det;
    const q = cross(s, e1);
    const v = dot(along, q) / det;
    if (u >= 0 && v >= 0 && u + v <= 1 && dot(e2, q) / det > 0) hits += 1;
  }
  return hits;
}
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: number[], b: number[]) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

describe("heart.glb", () => {
  it("trae una pared y una sangre por estructura, y las once valvas", () => {
    for (const name of HEART_NODE_NAMES) {
      expect(model[name], name).toBeDefined();
      const blood = model[bloodNodeName(name)];
      expect(blood, bloodNodeName(name)).toBeDefined();
      // Hasta dónde llega lo que se ve; el resto son las caras que la separan de
      // la cámara siguiente.
      expect(blood.extras.wallIndexCount).toBeGreaterThan(0);
      expect(blood.extras.wallIndexCount).toBeLessThanOrEqual(blood.geometry.getIndex()!.count);
    }
    for (const name of VALVE_LEAFLET_NAMES) expect(model[name], name).toBeDefined();
  });

  it("los ventrículos son huecos: desde la sangre se atraviesa una pared, no un bloque", () => {
    for (const name of ["LeftVentricle", "RightVentricle"] as const) {
      const points = vertices(model[bloodNodeName(name)].geometry, REST);
      const centre = [0, 1, 2].map(
        (k) => points.reduce((sum, p) => sum + p[k], 0) / points.length
      ) as Point;
      // Hacia la punta y hacia abajo: lejos de los orificios.
      const hits = crossings(model[name].geometry, centre, [0.35, -0.85, 0.4]);
      expect(hits, name).toBeGreaterThanOrEqual(2);
      expect(hits % 2, name).toBe(0);
    }
  });

  it("la pared del ventrículo izquierdo es mucho más gruesa que la del derecho", () => {
    const wall = (name: ChamberName) => volumeMl(model[name].geometry, REST);
    expect(wall("LeftVentricle")).toBeGreaterThan(1.5 * wall("RightVentricle"));
  });
});

describe("campo de movimiento", () => {
  it("en reposo no mueve nada", () => {
    expect(movePoint([0.1, -0.05, 0.1], REST)).toEqual([0.1, -0.05, 0.1]);
  });

  it("no mueve lo que queda fuera del corazón", () => {
    expect(movePoint([3, 3, 3], SYSTOLE)).toEqual([3, 3, 3]);
  });

  it("no pliega el tejido: ningún vértice invierte su entorno en plena sístole", () => {
    const sample = createMotionSample();
    for (const name of HEART_NODE_NAMES) {
      const position = model[name].geometry.getAttribute("position");
      for (let i = 0; i < position.count; i += 7) {
        sampleMotion(position.getX(i), position.getY(i), position.getZ(i), sample, true);
        const j = sample.jacobian;
        const determinant = dot(
          [1 + j[0], j[1], j[2]],
          cross([j[3], 1 + j[4], j[5]], [j[6], j[7], 1 + j[8]])
        );
        expect(determinant).toBeGreaterThan(0);
      }
    }
  });

  it("la sístole ventricular vacía los ventrículos y ensancha las aurículas", () => {
    for (const name of ["LeftVentricle", "RightVentricle"] as const) {
      expect(chamberVolumeMl(name, SYSTOLE)).toBeLessThan(0.65 * chamberVolumeMl(name, REST));
    }
    // El anillo baja y tira del suelo de la aurícula: así aspira de las venas.
    for (const name of ["LeftAtrium", "RightAtrium"] as const) {
      expect(chamberVolumeMl(name, SYSTOLE)).toBeGreaterThan(chamberVolumeMl(name, REST));
      expect(chamberVolumeMl(name, KICK)).toBeLessThan(0.8 * chamberVolumeMl(name, REST));
    }
  });

  it("los dos ventrículos expulsan lo mismo", () => {
    const stroke = (name: ChamberName) =>
      chamberVolumeMl(name, REST) - chamberVolumeMl(name, SYSTOLE);
    expect(stroke("LeftVentricle") / stroke("RightVentricle")).toBeCloseTo(1, 1);
  });

  it("los polinomios dicen lo que mide la malla que se dibuja", () => {
    for (const name of CHAMBERS) {
      const { geometry } = model[bloodNodeName(name)];
      for (const pose of [REST, SYSTOLE, KICK]) {
        const ratio = volumeMl(geometry, pose) / chamberVolumeMl(name, pose);
        // La sangre se dibuja unas décimas por dentro del endocardio.
        expect(ratio, `${name} ${JSON.stringify(pose)}`).toBeGreaterThan(0.85);
        expect(ratio, `${name} ${JSON.stringify(pose)}`).toBeLessThan(1.05);
      }
    }
  });

  it("el músculo se engrosa al contraerse: conserva su volumen, no encoge", () => {
    const { geometry } = model.LeftVentricle;
    const ratio = volumeMl(geometry, SYSTOLE) / volumeMl(geometry, REST);
    expect(ratio).toBeGreaterThan(0.85);
    expect(ratio).toBeLessThan(1.15);
  });
});

describe("contractionForVolume", () => {
  it("es la inversa del volumen: lo que se ve mide lo que dice el motor", () => {
    for (const atria of [0, 0.5, 1]) {
      for (const fraction of [0.95, 0.8, 0.6, 0.45, 0.4]) {
        const ventricles = contractionForVolume(fraction, atria);
        const drawn = chamberVolumeMl("LeftVentricle", { ventricles, atria });
        expect(drawn / REFERENCE_VENTRICLE_ML).toBeCloseTo(fraction, 5);
      }
    }
  });

  it("lleno es reposo, y vacío no pasa del máximo que admite el campo", () => {
    expect(contractionForVolume(1)).toBe(0);
    expect(contractionForVolume(1.2)).toBe(0);
    expect(contractionForVolume(0)).toBe(MAX_VENTRICULAR_CONTRACTION);
  });
});

describe("attachMotion", () => {
  it("la cuenta de la GPU lleva cada vértice a donde dice el campo", () => {
    const { geometry } = model.LeftVentricle;
    const slots = attachMotion(geometry);
    const position = geometry.getAttribute("position");
    const [v, a] = [slots.ventricles, slots.atria].map(
      (slot) => geometry.morphAttributes.position![slot]
    );
    for (let i = 0; i < position.count; i += 501) {
      const expected = movePoint([position.getX(i), position.getY(i), position.getZ(i)], {
        ventricles: 0.7,
        atria: 0.4,
      });
      expect(position.getX(i) + 0.7 * v.getX(i) + 0.4 * a.getX(i)).toBeCloseTo(expected[0], 5);
      expect(position.getY(i) + 0.7 * v.getY(i) + 0.4 * a.getY(i)).toBeCloseTo(expected[1], 5);
      expect(position.getZ(i) + 0.7 * v.getZ(i) + 0.4 * a.getZ(i)).toBeCloseTo(expected[2], 5);
    }
  });

  it("es idempotente: la escena sale de una caché y se prepara más de una vez", () => {
    const { geometry } = model.LeftAtrium;
    const first = attachMotion(geometry);
    const targets = geometry.morphAttributes.position;
    expect(attachMotion(geometry)).toBe(first);
    expect(geometry.morphAttributes.position).toBe(targets);
  });

  it("una valva abierta con el ventrículo contraído acaba donde le toca", () => {
    const { geometry } = model.MitralAnterior;
    const open = geometry.morphAttributes.position![0];
    const slots = attachMotion(geometry);
    expect(slots).toEqual({ ventricles: 2, atria: 3, openVentricles: 4 });
    // Las normales van por el mismo índice que las posiciones.
    expect(geometry.morphAttributes.normal).toHaveLength(5);
    const position = geometry.getAttribute("position");
    const targets = geometry.morphAttributes.position!;
    for (let i = 0; i < position.count; i += 97) {
      const expected = movePoint(
        [
          position.getX(i) + open.getX(i),
          position.getY(i) + open.getY(i),
          position.getZ(i) + open.getZ(i),
        ],
        SYSTOLE
      );
      const x = position.getX(i) + open.getX(i) + targets[2].getX(i) + targets[4].getX(i);
      expect(x).toBeCloseTo(expected[0], 5);
    }
  });
});
