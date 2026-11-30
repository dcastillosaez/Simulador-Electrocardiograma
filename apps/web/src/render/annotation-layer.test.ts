import { describe, expect, it, vi } from "vitest";
import { getTheme, THEME_NAMES } from "@ui-system/themes/index";
import { AnnotationTimeline } from "../cardiac/annotation-timeline";
import type { BeatAnnotationPayload } from "../types/ws-messages";
import { beatTitle } from "../measure/beat-text";
import {
  activeLeadOf,
  beatsOnPaper,
  drawAnnotations,
  drawMeasuredInterval,
  drawSelectedBeat,
  intervalsOf,
  spanPieces,
  type AnnotationFrame,
  type SpanGeometry,
} from "./annotation-layer";
import { PX_PER_MM } from "./grid-layer";
import type { LeadName } from "./layout";
import { computeLayoutMetrics } from "./layout-engine";
import { SampleIndexRing } from "./sample-index";

const RATE = 500;
const CAPACITY = 5000;

function beat(index: number, t: number): BeatAnnotationPayload {
  return {
    kind: "ventricular",
    index,
    t_s: t,
    sample_index: Math.round(t * RATE),
    template_id: "normal_qrst",
    p: { onset_s: -0.2, peak_s: -0.15, offset_s: -0.1 },
    qrs: { onset_s: -0.04, q_s: -0.03, r_s: 0, s_s: 0.03, offset_s: 0.05 },
    st: { onset_s: 0.05, offset_s: 0.15 },
    t: { onset_s: 0.15, peak_s: 0.25, offset_s: 0.35 },
    intervals_ms: { pr: 160, qrs: 90, qt: 390, rr: 800, qtc: 436 },
  };
}

/** Anillo con las muestras `[from, to)`, saltándose las de `gap`. */
function ring(from: number, to: number, gap: [number, number] = [0, 0]): SampleIndexRing {
  const indices: number[] = [];
  for (let i = from; i < to; i += 1) {
    if (i < gap[0] || i >= gap[1]) indices.push(i);
  }
  const result = new SampleIndexRing(CAPACITY);
  result.push(new Float64Array(indices));
  return result;
}

function geometry(indexRing: SampleIndexRing, over: Partial<SpanGeometry> = {}): SpanGeometry {
  return {
    indexRing,
    view: { startRingPos: 0, visibleSamples: CAPACITY },
    // Un píxel por muestra: las x se leen directamente como muestras.
    pxPerSample: 1,
    sampleRateHz: RATE,
    erasedSamples: 0,
    ...over,
  };
}

describe("spanPieces", () => {
  it("cae en la muestra exacta", () => {
    expect(spanPieces(1, 1.4, geometry(ring(0, 3000)))).toEqual([
      { x0: 500, x1: 700, startsHere: true, endsHere: true },
    ]);
  });

  it.each([25, 50, 100])("a %i mm/s la muestra es la misma y la escala cambia", (speed) => {
    const zoom = speed / 25;
    const g = geometry(ring(0, CAPACITY), {
      view: { startRingPos: 400, visibleSamples: CAPACITY / zoom },
      pxPerSample: zoom,
    });
    const [piece] = spanPieces(1, 1.4, g);
    expect(piece.x0 / zoom + 400).toBeCloseTo(500);
    expect(piece.x1 / zoom + 400).toBeCloseTo(700);
  });

  it("con la ventana a media onda, el borde cortado no lleva remate", () => {
    const g = geometry(ring(0, CAPACITY), {
      view: { startRingPos: 600, visibleSamples: 1000 },
    });
    // El final, en la 700; el principio quedó a la izquierda de la ventana.
    expect(spanPieces(1, 1.4, g)).toEqual([
      { x0: 0, x1: 100, startsHere: false, endsHere: true },
    ]);
    const right = geometry(ring(0, CAPACITY), {
      view: { startRingPos: 0, visibleSamples: 600 },
    });
    expect(spanPieces(1, 1.4, right)).toEqual([
      { x0: 500, x1: 599, startsHere: true, endsHere: false },
    ]);
  });

  it("fuera de la ventana no hay nada", () => {
    const g = geometry(ring(0, CAPACITY), {
      view: { startRingPos: 2000, visibleSamples: 1000 },
    });
    expect(spanPieces(1, 1.4, g)).toEqual([]);
  });

  it("al dar la vuelta al anillo se parte en dos y no atraviesa la tira", () => {
    // Muestras 2000-6999: la 5000 está en la posición 0.
    const pieces = spanPieces(9.8, 10.2, geometry(ring(0, 7000)));
    expect(pieces).toEqual([
      { x0: 4900, x1: 4999, startsHere: true, endsHere: false },
      { x0: 0, x1: 100, startsHere: false, endsHere: true },
    ]);
  });

  it("lo que cruza el cursor de escritura se corta en la primera muestra que queda", () => {
    // La más vieja es la 2000, en la posición 2000 (el cursor).
    const pieces = spanPieces(3.8, 4.2, geometry(ring(0, 7000)));
    expect(pieces).toEqual([{ x0: 2000, x1: 2100, startsHere: false, endsHere: true }]);
  });

  it("tampoco se pinta sobre el hueco de barrido", () => {
    const g = geometry(ring(0, 7000), { erasedSamples: 40 });
    expect(spanPieces(3.8, 4.2, g)[0].x0).toBe(2040);
    expect(spanPieces(3.8, 4.06, g)).toEqual([]);
  });

  it("con un extremo en un hueco de red, la onda no se pinta", () => {
    expect(spanPieces(1, 1.4, geometry(ring(0, 3000, [480, 520])))).toEqual([]);
    expect(spanPieces(1, 1.4, geometry(ring(0, 3000, [690, 720])))).toEqual([]);
  });

  it("con el hueco por medio tampoco: en el papel mediría menos de lo que dura", () => {
    expect(spanPieces(1, 1.4, geometry(ring(0, 3000, [560, 610])))).toEqual([]);
  });

  it("un hueco en otra parte no la mueve de su muestra", () => {
    const [piece] = spanPieces(1, 1.4, geometry(ring(0, 3000, [100, 150])));
    expect(piece.x0).toBe(450);
    expect(piece.x1).toBe(650);
  });

  it("sin señal o sin haber llegado, nada", () => {
    expect(spanPieces(1, 1.4, geometry(new SampleIndexRing(CAPACITY)))).toEqual([]);
    expect(spanPieces(1, 1.4, geometry(ring(0, 600)))).toEqual([]);
  });
});

describe("intervalsOf", () => {
  it("PR, QRS y QT van de inicio a inicio, a fin y a fin", () => {
    const [pr, qrs, qt] = intervalsOf(beat(0, 1));
    expect([pr.t0S, pr.t1S]).toEqual([0.8, 0.96]);
    expect([qrs.t0S, qrs.t1S]).toEqual([0.96, 1.05]);
    expect([qt.t0S, qt.t1S]).toEqual([0.96, 1.35]);
  });

  it("sin número del motor no hay bracket, aunque estén las dos ondas", () => {
    const b = beat(0, 1);
    b.intervals_ms.pr = null;
    expect(intervalsOf(b).map((i) => i.name)).toEqual(["QRS", "QT"]);
  });

  it("una P que no conduce no tiene intervalos", () => {
    const lone: BeatAnnotationPayload = {
      ...beat(0, 1),
      kind: "atrial",
      qrs: null,
      st: null,
      t: null,
      intervals_ms: { pr: null, qrs: null, qt: null, rr: null, qtc: null },
    };
    expect(intervalsOf(lone)).toEqual([]);
  });
});

const LEADS: LeadName[][] = [
  ["I", "II"],
  ["V1", "V2"],
];
const METRICS = computeLayoutMetrics({
  availableWidthPx: 2 * 10 * 25 * PX_PER_MM,
  availableHeightPx: 400,
  rowCount: 2,
  columnCount: 2,
  gain: 10,
  paperSpeedMmS: 25,
});

function makeCtx() {
  const strokes: string[] = [];
  const fills: Array<{ rect: number[]; alpha: number }> = [];
  const texts: Array<{ text: string; x: number; y: number }> = [];
  let alpha = 1;
  const ctx = {
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    setLineDash: vi.fn(),
    measureText: (text: string) => ({ width: text.length * 6 }),
    fillRect: (...rect: number[]) => fills.push({ rect, alpha }),
    fillText: (text: string, x: number, y: number) => texts.push({ text, x, y }),
    get globalAlpha() {
      return alpha;
    },
    set globalAlpha(value: number) {
      alpha = value;
    },
    set strokeStyle(value: string) {
      strokes.push(value);
    },
    fillStyle: "",
    lineWidth: 0,
    font: "",
    textAlign: "left",
    textBaseline: "top",
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, strokes, fills, texts };
}

function frame(over: Partial<AnnotationFrame> = {}): AnnotationFrame {
  const timeline = new AnnotationTimeline();
  timeline.push([beat(0, 1), beat(1, 1.8), beat(2, 2.6)]);
  return {
    timeline,
    highlight: null,
    layout: { leadColumns: LEADS, metrics: METRICS },
    view: { startRingPos: 0, visibleSamples: CAPACITY },
    sampleRateHz: RATE,
    indexRing: ring(0, 2000),
    theme: getTheme("dark").ecg,
    activeLead: "II",
    focusTimeS: null,
    ...over,
  };
}

describe("drawAnnotations", () => {
  it("rotula cada intervalo con su nombre y nunca con el número solo", () => {
    const { ctx, texts } = makeCtx();
    drawAnnotations(ctx, frame());
    expect(texts.length).toBeGreaterThan(0);
    for (const { text } of texts) expect(text).toMatch(/^(PR|QRS|QT)( \d+( ms)?)?$/);
  });

  it("los tres intervalos van en filas distintas, dentro de la tira activa", () => {
    const { ctx, texts } = makeCtx();
    drawAnnotations(ctx, frame({ focusTimeS: 1 }));
    const y = (name: string) => texts.find((t) => t.text.startsWith(`${name} `))!.y;
    expect(y("PR")).toBeLessThan(y("QRS"));
    expect(y("QRS")).toBeLessThan(y("QT"));
    // II es la segunda fila de la primera columna.
    expect(y("PR")).toBeGreaterThan(METRICS.stripHeightPx);
    for (const t of texts) expect(t.x).toBeLessThan(METRICS.stripWidthPx);
  });

  it("el latido bajo el cursor se rotula entero aunque no quepa", () => {
    const crowded = new AnnotationTimeline();
    for (let i = 0; i < 8; i += 1) crowded.push([beat(i, 1 + i * 0.36)]);
    const { ctx, texts } = makeCtx();
    drawAnnotations(ctx, frame({ timeline: crowded, focusTimeS: 1.72 }));
    for (const full of ["PR 160 ms", "QRS 90 ms", "QT 390 ms"]) {
      expect(texts.filter((t) => t.text === full).length).toBeGreaterThanOrEqual(1);
    }
  });

  it("la banda va en todas las tiras y su letra solo en la activa", () => {
    const { ctx, fills, texts } = makeCtx();
    drawAnnotations(ctx, frame({ highlight: "p" }));
    const bands = fills.filter((f) => f.alpha < 1);
    // Tres P en cuatro tiras.
    expect(bands).toHaveLength(12);
    expect(new Set(bands.map((b) => `${b.rect[0] > METRICS.stripWidthPx}:${b.rect[1]}`)).size).toBe(4);
    expect(texts.filter((t) => t.text === "P")).toHaveLength(3);
  });

  it("no pinta lo que aún no está en el papel", () => {
    const { ctx, fills, texts } = makeCtx();
    // Hasta 1,2 s: el primer latido sin su T, y nada más.
    drawAnnotations(ctx, frame({ indexRing: ring(0, 600), highlight: "t" }));
    expect(fills.filter((f) => f.alpha < 1)).toEqual([]);
    expect(texts.some((t) => t.text.startsWith("QT"))).toBe(false);
    expect(texts.some((t) => t.text.startsWith("PR"))).toBe(true);
  });

  it("sin latidos no dibuja nada, y restaura el contexto", () => {
    const { ctx, texts } = makeCtx();
    drawAnnotations(ctx, frame({ timeline: new AnnotationTimeline(), highlight: "qrs" }));
    expect(texts).toEqual([]);
    expect(ctx.stroke).not.toHaveBeenCalled();
    expect(ctx.restore).toHaveBeenCalledTimes(1);
  });

  it("solo usa el color de anotación del tema", () => {
    const { ctx, strokes } = makeCtx();
    drawAnnotations(ctx, frame({ highlight: "qrs" }));
    expect(new Set(strokes)).toEqual(new Set([getTheme("dark").ecg.annotation]));
  });
});

describe("activeLeadOf", () => {
  const layout = { leadColumns: LEADS, metrics: METRICS };

  it("manda el cursor, luego la última marca y luego la II", () => {
    expect(activeLeadOf({ lead: "V1" }, { lead: "I" }, layout)).toBe("V1");
    expect(activeLeadOf(null, { lead: "I" }, layout)).toBe("I");
    expect(activeLeadOf(null, null, layout)).toBe("II");
  });

  it("una derivación que ya no está en pantalla no cuenta", () => {
    expect(activeLeadOf({ lead: "V6" }, null, layout)).toBe("II");
    expect(activeLeadOf(null, null, { ...layout, leadColumns: [["V1", "V2"]] })).toBe("V1");
  });
});

/** Contraste WCAG entre dos colores `#RRGGBB`. */
function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, bl] = [1, 3, 5]
      .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe.each(THEME_NAMES)("contraste en el tema %s", (name) => {
  const ecg = getTheme(name).ecg;

  it("el rótulo se lee sobre su placa y el bracket sobre la rejilla", () => {
    expect(contrast(ecg.annotation, ecg.background)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(ecg.annotation, ecg.gridMinor)).toBeGreaterThanOrEqual(3);
    expect(contrast(ecg.annotation, ecg.gridMajor)).toBeGreaterThanOrEqual(3);
  });

  it("el trazo se sigue leyendo debajo de la banda", () => {
    const mix = (i: number) => {
      const at = (hex: string) => parseInt(hex.slice(i, i + 2), 16);
      return Math.round(at(ecg.annotation) * 0.18 + at(ecg.background) * 0.82)
        .toString(16)
        .padStart(2, "0");
    };
    expect(contrast(ecg.trace, `#${mix(1)}${mix(3)}${mix(5)}`)).toBeGreaterThanOrEqual(4.5);
  });

  it("no es el color del trazo", () => {
    expect(ecg.annotation).not.toBe(ecg.trace);
  });
});

describe("drawMeasuredInterval", () => {
  const { highlight: _h, timeline: _t, focusTimeS: _f, ...surface } = frame();

  it("dibuja solo ese intervalo, con su valor, en la tira elegida", () => {
    const { ctx, texts } = makeCtx();
    drawMeasuredInterval(ctx, beat(0, 1), "PR", { ...surface, activeLead: "V1" });
    expect(texts.map((t) => t.text)).toEqual(["PR 160 ms"]);
    expect(texts[0].x).toBeGreaterThan(METRICS.stripWidthPx);
    expect(texts[0].y).toBeLessThan(METRICS.stripHeightPx);
  });

  it("sin ese intervalo no dibuja nada", () => {
    const { ctx, texts } = makeCtx();
    const b = beat(0, 1);
    b.intervals_ms.pr = null;
    drawMeasuredInterval(ctx, b, "PR", surface);
    expect(texts).toEqual([]);
    expect(ctx.stroke).not.toHaveBeenCalled();
  });
});

describe("el latido elegido", () => {
  const { highlight: _h, timeline: _t, focusTimeS: _f, ...surface } = frame();

  it("lleva el mismo título que la ficha, y sus intervalos si se piden", () => {
    const withAll = makeCtx();
    drawSelectedBeat(withAll.ctx, beat(0, 1), surface, true);
    expect(withAll.texts.map((t) => t.text).sort()).toEqual(
      [beatTitle(beat(0, 1)), "PR 160 ms", "QRS 90 ms", "QT 390 ms"].sort()
    );
    const alone = makeCtx();
    drawSelectedBeat(alone.ctx, beat(0, 1), surface, false);
    expect(alone.texts.map((t) => t.text)).toEqual([beatTitle(beat(0, 1))]);
  });

  it("señala una P que no conduce", () => {
    const { ctx, texts } = makeCtx();
    const lone: BeatAnnotationPayload = { ...beat(0, 1), kind: "atrial", qrs: null, st: null, t: null };
    drawSelectedBeat(ctx, lone, surface, true);
    expect(texts.map((t) => t.text)).toEqual(["P que no conduce en 1.000 s"]);
    expect(ctx.stroke).toHaveBeenCalledTimes(1);
  });

  it("con todas a la vista, el que se rotula entero es el elegido y no el del cursor", () => {
    const crowded = new AnnotationTimeline();
    for (let i = 0; i < 8; i += 1) {
      const b = beat(i, 1 + i * 0.36);
      b.intervals_ms.pr = 100 + i;
      crowded.push([b]);
    }
    const { ctx, texts } = makeCtx();
    drawAnnotations(
      ctx,
      frame({ timeline: crowded, focusTimeS: 1.72, selectedBeat: crowded.nearest(2.44, 99) })
    );
    const full = texts.filter((t) => /^PR \d+ ms$/.test(t.text)).map((t) => t.text);
    expect(full).toContain("PR 104 ms");
    expect(full).not.toContain("PR 102 ms");
  });
});

describe("beatsOnPaper", () => {
  const timeline = new AnnotationTimeline();
  timeline.push([beat(0, 1), beat(1, 1.8), beat(2, 2.6), beat(3, 3.4)]);

  it("deja fuera los perdidos en un hueco y los que no han llegado", () => {
    expect(beatsOnPaper(timeline, ring(0, 2000, [880, 920]), RATE).map((b) => b.index)).toEqual([
      0, 2, 3,
    ]);
    expect(beatsOnPaper(timeline, ring(0, 1000), RATE).map((b) => b.index)).toEqual([0, 1]);
    expect(beatsOnPaper(timeline, new SampleIndexRing(10), RATE)).toEqual([]);
  });
});
