import { describe, expect, it } from "vitest";
import { SweepBuffer } from "../render/sweep-buffer";
import { computeLayoutMetrics } from "../render/layout-engine";
import { PX_PER_MM } from "../render/grid-layer";
import { AnnotationTimeline } from "../cardiac/annotation-timeline";
import { SampleIndexRing } from "../render/sample-index";
import type { BeatAnnotationPayload } from "../types/ws-messages";
import { snap } from "./snap";

const SAMPLE_RATE_HZ = 500;
const CAPACITY = 1000;

const METRICS = computeLayoutMetrics({
  availableWidthPx: 10 * 25 * PX_PER_MM,
  availableHeightPx: 600,
  rowCount: 6,
  columnCount: 1,
  gain: 10,
  paperSpeedMmS: 25,
});

/** Una linea plana con una R de `peakMv` en la muestra `peakAt`. */
function sweepWithPeak(peakAt: number, peakMv: number): SweepBuffer {
  const sweep = new SweepBuffer(CAPACITY);
  const samples = new Float32Array(CAPACITY);
  samples[peakAt] = peakMv / 1000;
  sweep.push(samples);
  return sweep;
}

function ringFrom(first: number, gap: [number, number] = [0, 0]): SampleIndexRing {
  const ring = new SampleIndexRing(CAPACITY);
  const indices: number[] = [];
  for (let i = first; indices.length < CAPACITY; i++) {
    if (i < gap[0] || i >= gap[1]) indices.push(i);
  }
  ring.push(new Float64Array(indices));
  return ring;
}

function ctxFor(sweep: SweepBuffer) {
  return {
    sweep,
    sampleRateHz: SAMPLE_RATE_HZ,
    metrics: METRICS,
    view: { startRingPos: 0, visibleSamples: CAPACITY },
    capacity: CAPACITY,
    indexRing: ringFrom(0),
  };
}

describe("modo señal", () => {
  it("el voltaje sale del trazo, no de donde esta el puntero", () => {
    const sweep = sweepWithPeak(500, 1.2);
    const r = snap({ rawRingPos: 500, rawVoltageV: -0.9 / 1000 }, "signal", ctxFor(sweep));

    expect(r.ringPos).toBe(500);
    expect(r.voltageV * 1000).toBeCloseTo(1.2, 6);
    expect(r.snapped).toBe(true);
  });
});

describe("modo rejilla", () => {
  it("la marca cae en un multiplo exacto de milimetro", () => {
    // A 500Hz y 25mm/s, un milimetro son 20 muestras.
    const sweep = sweepWithPeak(500, 1.2);
    const r = snap({ rawRingPos: 507, rawVoltageV: 0 }, "grid", ctxFor(sweep));
    expect(r.ringPos).toBe(500);
  });

  it("redondea hacia arriba cuando toca", () => {
    const sweep = sweepWithPeak(500, 1.2);
    const r = snap({ rawRingPos: 513, rawVoltageV: 0 }, "grid", ctxFor(sweep));
    expect(r.ringPos).toBe(520);
  });

  it("el voltaje tambien cae en la rejilla", () => {
    // Con ganancia 10mm/mV, un milimetro son 0,1mV.
    const sweep = sweepWithPeak(500, 1.2);
    const r = snap({ rawRingPos: 500, rawVoltageV: 0.83 / 1000 }, "grid", ctxFor(sweep));
    expect(r.voltageV * 1000).toBeCloseTo(0.8, 6);
  });
});

function beat(index: number, rSample: number): BeatAnnotationPayload {
  return {
    kind: "ventricular",
    index,
    t_s: rSample / SAMPLE_RATE_HZ,
    sample_index: rSample,
    template_id: "normal_qrst",
    p: null,
    qrs: { onset_s: -0.04, q_s: null, r_s: 0, s_s: null, offset_s: 0.05 },
    st: null,
    t: null,
    intervals_ms: { pr: null, qrs: 90, qt: null, rr: null, qtc: null },
  };
}

function annotated(...samples: number[]): AnnotationTimeline {
  const timeline = new AnnotationTimeline();
  timeline.push(samples.map((sample, index) => beat(index, sample)));
  return timeline;
}

describe("modo pico R", () => {
  const at = (rawRingPos: number, annotations?: AnnotationTimeline, over = {}) =>
    snap({ rawRingPos, rawVoltageV: 0 }, "rpeak", {
      ...ctxFor(sweepWithPeak(500, 1.2)),
      annotations,
      ...over,
    });

  it("engancha en la R del motor y toma el voltaje de la tira", () => {
    const r = at(530, annotated(500));
    expect(r).toMatchObject({ ringPos: 500, snapped: true });
    expect(r.voltageV * 1000).toBeCloseTo(1.2, 6);
  });

  it("manda el motor aunque al lado haya un pico más alto", () => {
    expect(at(495, annotated(480)).ringPos).toBe(480);
  });

  it("engancha en una tira donde la R apenas se ve", () => {
    const flat = ctxFor(sweepWithPeak(500, 0.02));
    expect(at(520, annotated(500), flat)).toMatchObject({ ringPos: 500, snapped: true });
  });

  it("de dos R, la más próxima", () => {
    expect(at(540, annotated(500, 570)).ringPos).toBe(570);
  });

  it("a 150 ms engancha y una muestra más allá no", () => {
    expect(at(575, annotated(500)).snapped).toBe(true);
    expect(at(576, annotated(500))).toMatchObject({ ringPos: 576, snapped: false });
  });

  it("en una FV no engancha, por muchos picos que haya", () => {
    expect(at(505, new AnnotationTimeline())).toMatchObject({ ringPos: 505, snapped: false });
    expect(at(505)).toMatchObject({ ringPos: 505, snapped: false });
  });

  it("si la R cayó en un hueco de red no engancha en la muestra de al lado", () => {
    const r = at(480, annotated(500), { indexRing: ringFrom(0, [490, 520]) });
    expect(r).toMatchObject({ ringPos: 480, snapped: false });
  });

  it("con el anillo dado la vuelta, la posición es la de esa muestra", () => {
    const ring = ringFrom(0);
    ring.push(new Float64Array(400).map((_, i) => 1000 + i));
    const r = at(210, annotated(1200), { indexRing: ring });
    expect(r).toMatchObject({ ringPos: 200, snapped: true });
  });

  it("no engancha en una R que aún no se ha dibujado", () => {
    expect(at(990, annotated(1010)).snapped).toBe(false);
  });

  it("el RR de dos latidos es el que dice la anotación", () => {
    const beats = annotated(300, 718);
    const ring = ringFrom(0);
    const a = ring.at(at(320, beats).ringPos);
    const b = ring.at(at(700, beats).ringPos);
    expect(b - a).toBe(418);
  });
});
