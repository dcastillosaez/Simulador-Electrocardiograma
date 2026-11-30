import { describe, expect, it } from "vitest";
import { AnnotationTimeline } from "./annotation-timeline";
import type { BeatAnnotationPayload } from "../types/ws-messages";

/** Un latido conducido con la R en `t`. Los números enseñan la forma; los de
 * verdad los manda el servidor. */
function beat(index: number, t: number): BeatAnnotationPayload {
  return {
    kind: "ventricular",
    index,
    t_s: t,
    sample_index: Math.round(t * 500),
    template_id: "normal_qrst",
    p: { onset_s: -0.2, peak_s: -0.15, offset_s: -0.1 },
    qrs: { onset_s: -0.04, q_s: -0.03, r_s: 0, s_s: 0.03, offset_s: 0.05 },
    st: { onset_s: 0.05, offset_s: 0.15 },
    t: { onset_s: 0.15, peak_s: 0.25, offset_s: 0.35 },
    intervals_ms: { pr: 160, qrs: 90, qt: 390, rr: 800, qtc: 436 },
  };
}

function loneP(index: number, t: number): BeatAnnotationPayload {
  return {
    ...beat(index, t),
    kind: "atrial",
    p: { onset_s: -0.05, peak_s: 0, offset_s: 0.05 },
    qrs: null,
    st: null,
    t: null,
    intervals_ms: { pr: null, qrs: null, qt: null, rr: null, qtc: null },
  };
}

const ALL = Infinity;

function filled(...items: BeatAnnotationPayload[]): AnnotationTimeline {
  const timeline = new AnnotationTimeline();
  timeline.push(items);
  return timeline;
}

describe("AnnotationTimeline", () => {
  it("no duplica, y distingue la P 3 del QRS 3", () => {
    const timeline = filled(beat(3, 2), loneP(3, 2.6));
    timeline.push([beat(3, 2), loneP(3, 2.6)]);
    expect(timeline.size).toBe(2);
  });

  it("devuelve por orden lo que toca la ventana, aunque llegue desordenado", () => {
    const timeline = filled(beat(1, 2), beat(0, 1), beat(2, 3));
    expect(timeline.between(0.9, 2.1, ALL).map((b) => b.index)).toEqual([0, 1]);
    // El borde: la T del primero acaba en 1,35 y la P del segundo empieza en 1,8.
    expect(timeline.between(1.4, 1.7, ALL)).toEqual([]);
    expect(timeline.between(1.3, 1.7, ALL).map((b) => b.index)).toEqual([0]);
  });

  it("la más próxima se mide contra la extensión del latido, no contra su R", () => {
    const timeline = filled(beat(0, 1), beat(1, 1.6));
    // En 1,34 la R más cercana es la de 1,6, pero se está sobre la T de la otra.
    expect(timeline.nearest(1.34, ALL)?.index).toBe(0);
    expect(timeline.nearest(1.39, ALL)?.index).toBe(1);
    expect(timeline.nearest(99, ALL)?.index).toBe(1);
  });

  it("una P montada en una T se elige si el instante está sobre ella", () => {
    const timeline = filled(beat(0, 1), loneP(0, 1.25));
    expect(timeline.nearest(1.26, ALL)?.kind).toBe("atrial");
    expect(timeline.nearest(1.05, ALL)?.kind).toBe("ventricular");
  });

  it("el filtro decide qué cuenta", () => {
    const timeline = filled(beat(0, 1), loneP(0, 1.25));
    const onlyBeats = (b: BeatAnnotationPayload) => b.kind === "ventricular";
    expect(timeline.nearest(1.26, ALL, onlyBeats)?.kind).toBe("ventricular");
  });

  it("una P y una R en el mismo instante tienen un orden fijo", () => {
    const kinds = (t: AnnotationTimeline) => t.between(0, 9, ALL).map((b) => b.kind);
    expect(kinds(filled(beat(0, 1), loneP(0, 1)))).toEqual(["atrial", "ventricular"]);
    expect(kinds(filled(loneP(0, 1), beat(0, 1)))).toEqual(["atrial", "ventricular"]);
  });

  it("vacía no responde nada", () => {
    const timeline = new AnnotationTimeline();
    expect(timeline.nearest(1, ALL)).toBeNull();
    expect(timeline.between(0, 9, ALL)).toEqual([]);
  });
});

describe("lo que aún no está dibujado", () => {
  const timeline = filled(beat(0, 1));

  it("el latido aparece onda a onda", () => {
    const at = (untilS: number) => timeline.nearest(1, untilS);
    expect(at(0.85)).toBeNull();
    expect(at(0.95)).toMatchObject({ qrs: null, st: null, t: null });
    expect(at(0.95)?.p).not.toBeNull();
    expect(at(1.1)).toMatchObject({ st: null, t: null });
    expect(at(1.2)?.st).not.toBeNull();
    expect(at(1.34)?.t).toBeNull();
    expect(at(1.35)).toEqual(beat(0, 1));
  });

  it("los intervalos llegan con la última onda que los delimita", () => {
    const at = (untilS: number) => timeline.nearest(1, untilS)?.intervals_ms;
    expect(at(0.95)).toEqual({ pr: null, qrs: null, qt: null, rr: null, qtc: null });
    expect(at(1.1)).toEqual({ pr: 160, qrs: 90, qt: null, rr: 800, qtc: null });
    expect(at(1.4)).toEqual(beat(0, 1).intervals_ms);
  });

  it("una onda pendiente no hace que el latido toque la ventana", () => {
    expect(timeline.between(1.2, 1.3, 1.25)).toEqual([]);
    expect(timeline.between(1.2, 1.3, 1.4)).toHaveLength(1);
  });

  it("consultar no modifica lo guardado", () => {
    timeline.nearest(1, 0.95);
    expect(timeline.nearest(1, ALL)).toEqual(beat(0, 1));
  });
});

describe("fuente reconstruida", () => {
  it("el mismo número de otra época es otro latido", () => {
    const timeline = filled(beat(0, 1));
    timeline.push([beat(0, 5)], 4);
    expect(timeline.size).toBe(2);
  });

  it("descarta lo que la fuente vieja anunció para después", () => {
    const timeline = filled(beat(0, 1), beat(1, 2));
    timeline.push([], 1.5);
    expect(timeline.between(0, 9, ALL).map((b) => b.index)).toEqual([0]);
  });

  it("de un latido partido por la frontera solo queda lo que llegó a dibujarse", () => {
    const timeline = filled(beat(0, 1));
    timeline.push([], 1.2);
    const cut = timeline.nearest(1, ALL);
    expect(cut?.t).toBeNull();
    expect(cut?.st).not.toBeNull();
    expect(cut?.intervals_ms).toEqual({ pr: 160, qrs: 90, qt: null, rr: 800, qtc: null });
  });

  it("la fuente nueva no enseña una P que habría empezado antes que ella", () => {
    const timeline = new AnnotationTimeline();
    timeline.push([beat(0, 4.15)], 4);
    const first = timeline.nearest(4, ALL);
    expect(first?.p).toBeNull();
    expect(first?.intervals_ms.pr).toBeNull();
    expect(first?.intervals_ms.qrs).toBe(90);
  });

  it("al vaciar se olvida la época y se puede volver a empezar", () => {
    const timeline = filled(beat(0, 1));
    timeline.push([beat(0, 5)], 4);
    timeline.clear();
    expect(timeline.size).toBe(0);
    timeline.push([beat(0, 1)], 0);
    expect(timeline.size).toBe(1);
  });
});

describe("poda", () => {
  it("tira lo que terminó y conserva el latido a medias", () => {
    const timeline = filled(beat(0, 1), beat(1, 2));
    timeline.prune(2.2);
    expect(timeline.between(0, 9, ALL).map((b) => b.index)).toEqual([1]);
  });
});

describe("la R más próxima", () => {
  it("se mide contra la R y salta las P sueltas", () => {
    const timeline = filled(beat(0, 1), loneP(0, 1.3), beat(1, 1.6));
    // En 1,34 se está sobre la T del primero, pero la R más cercana es la otra.
    expect(timeline.nearestR(1.34, ALL)?.index).toBe(1);
    expect(timeline.nearestR(1.29, ALL)?.index).toBe(0);
  });

  it("no cuenta un QRS a medio dibujar", () => {
    const timeline = filled(beat(0, 1));
    expect(timeline.nearestR(1, 1.02)).toBeNull();
    expect(timeline.nearestR(1, 1.05)?.index).toBe(0);
  });
});
