import { describe, expect, it } from "vitest";
import type { CardiacMotion } from "../cardiac-motion";
import type { HeartGroup } from "../heart-appearance";
import { contractionForVolume } from "../motion/motion-field";
import {
  PERIOD_ML,
  createSwarm,
  placeInCircuit,
  updateSwarm,
  type BloodSwarm,
  type FlowPlace,
} from "./blood-flow";
import { visibleSegments } from "./blood-points";
import { SEGMENT_NAMES, flowCircuits, type SegmentName } from "./flow-paths";

const { left, right } = flowCircuits();

function motion(volume: number, ejected: number, atria = 0): CardiacMotion {
  return {
    pose: { ventricles: contractionForVolume(volume, atria), atria },
    volume,
    ejected,
    outflow: 0,
  };
}

function census(swarm: BloodSwarm): Record<SegmentName, number> {
  const count = { vein: 0, atrium: 0, ventricle: 0, artery: 0 };
  for (let i = 0; i < swarm.count; i += 1) {
    if (swarm.size[i] > 0) count[SEGMENT_NAMES[swarm.segment[i]]] += 1;
  }
  return count;
}

function snapshot(swarm: BloodSwarm, at: CardiacMotion) {
  updateSwarm(swarm, at);
  return { position: swarm.position.slice(), size: swarm.size.slice(), census: census(swarm) };
}

describe("placeInCircuit", () => {
  const place: FlowPlace = { segment: "vein", fraction: 0 };

  it("reparte la columna de sangre: arteria, ventrículo, aurícula, vena", () => {
    const where = (ahead: number) =>
      placeInCircuit(ahead, 100, 50, 10, 60, place) ? place.segment : null;
    expect(where(-30)).toBe("artery");
    expect(where(20)).toBe("ventricle");
    expect(where(120)).toBe("atrium");
    expect(where(155)).toBe("vein");
    expect(where(-61)).toBeNull();
    expect(where(161)).toBeNull();
  });

  it("no hay salto al cruzar una válvula: un tramo acaba donde empieza el otro", () => {
    placeInCircuit(100.001, 100, 50, 10, 60, place);
    expect(place.segment).toBe("atrium");
    expect(place.fraction).toBeCloseTo(1, 3);
    placeInCircuit(99.999, 100, 50, 10, 60, place);
    expect(place.segment).toBe("ventricle");
    expect(place.fraction).toBeCloseTo(0, 3);
  });
});

describe("la sangre por fases", () => {
  for (const circuit of [left, right]) {
    describe(circuit.side === "left" ? "circuito izquierdo" : "circuito derecho", () => {
      const swarm = createSwarm(circuit);
      const full = snapshot(swarm, motion(1, 0));
      const emptied = snapshot(swarm, motion(0.4, 0.6));

      it("la eyección pasa sangre del ventrículo a la arteria", () => {
        expect(emptied.census.ventricle).toBeLessThan(0.55 * full.census.ventricle);
      });

      it("durante la eyección la aurícula se llena desde las venas", () => {
        expect(emptied.census.atrium).toBeGreaterThan(full.census.atrium);
      });

      it("el llenado pasa sangre de la aurícula al ventrículo sin que salga nada", () => {
        const refilled = snapshot(swarm, motion(1, 0.6));
        expect(refilled.census.ventricle).toBeGreaterThan(1.8 * emptied.census.ventricle);
        expect(refilled.census.artery).toBe(emptied.census.artery);
      });

      it("en las isovolumétricas la sangre está quieta", () => {
        const again = snapshot(swarm, motion(0.4, 0.6));
        expect(again.position).toEqual(emptied.position);
      });

      it("todo cae dentro del corazón", () => {
        for (let i = 0; i < full.position.length; i += 1) {
          expect(Math.abs(full.position[i])).toBeLessThan(0.6);
        }
      });
    });
  }

  it("la aurícula que se contrae con la mitral cerrada devuelve sangre a las venas", () => {
    // Es la onda en cañón de un bloqueo completo: no hay otro sitio a donde ir.
    const swarm = createSwarm(right);
    const relaxed = snapshot(swarm, motion(0.4, 0.6, 0)).census;
    const kicked = snapshot(swarm, motion(0.4, 0.6, 1)).census;
    expect(kicked.atrium).toBeLessThan(relaxed.atrium);
    expect(kicked.ventricle).toBe(relaxed.ventricle);
  });

  it("es función pura del instante: se llega igual desde delante y desde detrás", () => {
    const swarm = createSwarm(left);
    const direct = snapshot(swarm, motion(0.7, 12.3));
    for (const ejected of [20, 3, 15.5]) updateSwarm(swarm, motion(0.9, ejected));
    const again = snapshot(swarm, motion(0.7, 12.3));
    expect(again.size).toEqual(direct.size);
    // Las que valen cero no se dibujan, y su sitio es el último que tuvieron.
    direct.size.forEach((size, i) => {
      if (size === 0) return;
      for (let c = i * 3; c < i * 3 + 3; c += 1) {
        expect(again.position[c]).toBe(direct.position[c]);
      }
    });
  });

  it("al dar la vuelta el período no salta nada", () => {
    // El patrón se repite cada volumen sistólico. Justo antes y justo después del
    // salto del índice tiene que haber las mismas partículas en los mismos sitios.
    const swarm = createSwarm(left);
    const period = PERIOD_ML / (PERIOD_ML / 0.6);
    const sorted = (at: CardiacMotion) => {
      const { position, size } = snapshot(swarm, at);
      const xs: number[] = [];
      for (let i = 0; i < size.length; i += 1) if (size[i] > 0.05) xs.push(position[i * 3]);
      return xs.sort((a, b) => a - b);
    };
    const before = sorted(motion(1, period * (1 - 1e-7)));
    const after = sorted(motion(1, period * (1 + 1e-7)));
    expect(after.length).toBe(before.length);
    after.forEach((x, i) => expect(x).toBeCloseTo(before[i], 3));
  });
});

describe("visibleSegments", () => {
  const shown = (...groups: HeartGroup[]) =>
    SEGMENT_NAMES.filter((_, i) => visibleSegments(new Set(groups))[i]);

  it("sin aislar nada se ve toda", () => {
    expect(shown()).toEqual([...SEGMENT_NAMES]);
  });

  it("una cámara aislada enseña solo su sangre", () => {
    expect(shown("ventricles")).toEqual(["ventricle"]);
    expect(shown("vessels")).toEqual(["vein", "artery"]);
  });

  it("las válvulas aisladas la enseñan toda: es lo que las cruza", () => {
    expect(shown("valves")).toEqual([...SEGMENT_NAMES]);
    expect(shown("valves", "atria")).toEqual(["atrium"]);
    expect(shown("conduction")).toEqual([]);
  });
});
