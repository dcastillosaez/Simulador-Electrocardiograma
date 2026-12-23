import { describe, expect, it } from "vitest";
import { movePoint } from "../motion/motion-field";
import { motionSlots } from "../motion/motion-geometry";
import { MM_PER_UNIT } from "../heart-scale";
import {
  CONDUCTION_CHAMBERS,
  CONDUCTION_DATA,
  CONDUCTION_STRUCTURES,
  STRUCTURE_INFO,
} from "./conduction-structures";
import {
  PROGRESS_ATTRIBUTE,
  STRUCTURE_ATTRIBUTE,
  buildConductionGeometry,
} from "./conduction-geometry";

function distanceMm(a: number[], b: number[]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) * MM_PER_UNIT;
}

describe("datos del sistema de conducción", () => {
  it("traen las siete estructuras, con trayectos", () => {
    for (const structure of CONDUCTION_STRUCTURES) {
      expect(CONDUCTION_DATA.structures[structure].paths.length).toBeGreaterThan(0);
    }
  });

  it("la red de Purkinje respeta el tope de segmentos con el que se generó", () => {
    const segments = CONDUCTION_DATA.structures.purkinje.paths.reduce(
      (total, path) => total + path.points.length - 1,
      0
    );
    expect(segments).toBeLessThanOrEqual(CONDUCTION_DATA.purkinje_max_segments);
    expect(CONDUCTION_DATA.seed).toBeTypeOf("number");
  });

  it("el progreso del pulso no retrocede dentro de un trayecto", () => {
    for (const structure of CONDUCTION_STRUCTURES) {
      for (const path of CONDUCTION_DATA.structures[structure].paths) {
        expect(path.progress).toHaveLength(path.points.length);
        for (let i = 1; i < path.progress.length; i += 1) {
          expect(path.progress[i]).toBeGreaterThanOrEqual(path.progress[i - 1] - 1e-4);
        }
        for (const value of path.progress) {
          expect(value).toBeGreaterThanOrEqual(0);
          expect(value).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it("los esquemas se declaran como tales en los datos y en la ficha", () => {
    expect(new Set(CONDUCTION_DATA.didactic)).toEqual(
      new Set(CONDUCTION_STRUCTURES.filter((s) => STRUCTURE_INFO[s].didactic))
    );
  });

  it("cada trayecto va en la pared de una de las cuatro cámaras", () => {
    for (const structure of CONDUCTION_STRUCTURES) {
      for (const path of CONDUCTION_DATA.structures[structure].paths) {
        expect(CONDUCTION_CHAMBERS).toContain(path.chamber);
      }
    }
  });
});

describe("deformación de la conducción", () => {
  const POSES = [
    { atria: 1, ventricles: 0 },
    { atria: 0, ventricles: 1 },
    { atria: 1, ventricles: 1 },
  ];

  it("los trayectos que se tocan en reposo se siguen tocando contraídos", () => {
    // Un punto del espacio solo tiene un desplazamiento: el nodo AV cuelga de la
    // aurícula y el His del ventrículo, y no hay hueco que pueda abrirse.
    const av = CONDUCTION_DATA.structures.av_node.paths[0].points.at(-1)!;
    const his = CONDUCTION_DATA.structures.his_bundle.paths[0].points[0];
    const rest = distanceMm(av, his);
    for (const pose of POSES) {
      expect(distanceMm(movePoint(av, pose), movePoint(his, pose))).toBeLessThan(rest + 0.3);
    }
  });

  it("se mueven con su pared: el nodo AV baja con el anillo en la sístole", () => {
    const { av_his_junction } = CONDUCTION_DATA.landmarks;
    const moved = movePoint(av_his_junction, { atria: 0, ventricles: 1 });
    expect(distanceMm(moved, av_his_junction)).toBeGreaterThan(3);
  });
});

describe("buildConductionGeometry", () => {
  const geometry = buildConductionGeometry(CONDUCTION_DATA);

  it("da una geometría con los atributos del pulso y las dos sístoles", () => {
    const count = geometry.getAttribute("position").count;
    expect(count).toBeGreaterThan(0);
    expect(geometry.getAttribute(PROGRESS_ATTRIBUTE).count).toBe(count);
    expect(geometry.getAttribute(STRUCTURE_ATTRIBUTE).count).toBe(count);
    expect(motionSlots(geometry)).toEqual({ ventricles: 0, atria: 1, openVentricles: null });
    expect(geometry.morphAttributes.position).toHaveLength(2);
  });

  it("los vértices quedan en coordenadas de la escena, pegados a su trayecto", () => {
    const position = geometry.getAttribute("position");
    const world = [position.getX(0), position.getY(0), position.getZ(0)];
    const all = CONDUCTION_STRUCTURES.flatMap((s) =>
      CONDUCTION_DATA.structures[s].paths.flatMap((p) => p.points)
    );
    const nearest = Math.min(...all.map((p) => distanceMm(p, world)));
    expect(nearest).toBeLessThan(1.0);
  });
});
