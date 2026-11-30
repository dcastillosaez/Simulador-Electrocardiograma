import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { getTheme } from "@ui-system/themes/index";
import { AnnotationTimeline } from "../cardiac/annotation-timeline";
import { PX_PER_MM } from "../render/grid-layer";
import type { LeadName } from "../render/layout";
import { computeLayoutMetrics } from "../render/layout-engine";
import { SampleIndexRing } from "../render/sample-index";
import { SweepBuffer } from "../render/sweep-buffer";
import {
  MeasureOverlay,
  type MeasureOverlayHandle,
  type MeasureOverlayProps,
} from "./MeasureOverlay";

const CAPACITY = 1000;

const ring = new SampleIndexRing(CAPACITY);
ring.push(new Float64Array(CAPACITY).map((_, i) => i));
const sweep = new SweepBuffer(CAPACITY);
sweep.push(new Float32Array(CAPACITY));
const SOURCE = {
  sweeps: new Map<LeadName, SweepBuffer>([["II", sweep]]),
  indexRing: ring,
  capacity: CAPACITY,
};

const PROPS: MeasureOverlayProps = {
  active: true,
  layout: {
    leadColumns: [["II"]],
    metrics: computeLayoutMetrics({
      availableWidthPx: 10 * 25 * PX_PER_MM,
      availableHeightPx: 600,
      rowCount: 1,
      columnCount: 1,
      gain: 10,
      paperSpeedMmS: 25,
    }),
  },
  sampleRateHz: 500,
  paperSpeedMmS: 25,
  theme: getTheme("dark").ecg,
  getSource: () => SOURCE,
  view: { startRingPos: 0, visibleSamples: CAPACITY },
  magnifier: false,
  onResultChange: () => {},
  onPan: () => {},
  onZoom: () => {},
};

describe("MeasureOverlay con anotaciones", () => {
  const clearRect = vi.fn();
  const fillText = vi.fn();
  let frames: FrameRequestCallback[] = [];

  beforeEach(() => {
    clearRect.mockClear();
    fillText.mockClear();
    frames = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () =>
        ({
          clearRect,
          fillText,
          measureText: () => ({ width: 10 }),
          save: vi.fn(),
          restore: vi.fn(),
          fillRect: vi.fn(),
          beginPath: vi.fn(),
          moveTo: vi.fn(),
          lineTo: vi.fn(),
          stroke: vi.fn(),
          setLineDash: vi.fn(),
        }) as unknown as CanvasRenderingContext2D
    );
  });

  afterEach(() => vi.restoreAllMocks());

  const run = (n: number) =>
    act(() => {
      for (let i = 0; i < n; i += 1) {
        const pending = frames;
        frames = [];
        pending.at(-1)?.(i * 16);
      }
    });

  it("se repinta una vez al encenderlas y ninguna mientras nada cambia", () => {
    const timeline = new AnnotationTimeline();
    timeline.push([
      {
        kind: "ventricular",
        index: 0,
        t_s: 1,
        sample_index: 500,
        template_id: "normal_qrst",
        p: null,
        qrs: { onset_s: -0.04, q_s: null, r_s: 0, s_s: null, offset_s: 0.05 },
        st: null,
        t: null,
        intervals_ms: { pr: null, qrs: 90, qt: null, rr: null, qtc: null },
      },
    ]);
    const { rerender } = render(<MeasureOverlay {...PROPS} />);
    run(5);
    clearRect.mockClear();

    const annotations = { timeline, highlight: null };
    rerender(<MeasureOverlay {...PROPS} annotations={annotations} />);
    run(5);
    expect(clearRect).toHaveBeenCalledTimes(1);
    expect(fillText).toHaveBeenCalledWith("QRS 90 ms", expect.anything(), expect.anything());

    // El puesto se renderiza cada segundo por el reloj: mismas props, nada.
    rerender(<MeasureOverlay {...PROPS} annotations={annotations} />);
    run(60);
    expect(clearRect).toHaveBeenCalledTimes(1);

    fillText.mockClear();
    rerender(<MeasureOverlay {...PROPS} annotations={null} />);
    run(5);
    expect(clearRect).toHaveBeenCalledTimes(2);
    expect(fillText).not.toHaveBeenCalled();
  });

  it("mover la ventana o cambiar de tema repinta", () => {
    const { rerender } = render(<MeasureOverlay {...PROPS} />);
    run(3);
    clearRect.mockClear();
    const view = { startRingPos: 100, visibleSamples: 500 };
    rerender(<MeasureOverlay {...PROPS} view={view} />);
    run(3);
    rerender(<MeasureOverlay {...PROPS} view={view} theme={getTheme("light").ecg} />);
    run(3);
    expect(clearRect).toHaveBeenCalledTimes(2);
  });
});

describe("MeasureOverlay midiendo con las anotaciones", () => {
  const beat = (index: number, sample: number) => ({
    kind: "ventricular" as const,
    index,
    t_s: sample / 500,
    sample_index: sample,
    template_id: "normal_qrst",
    p: null,
    qrs: { onset_s: -0.04, q_s: null, r_s: 0, s_s: null, offset_s: 0.05 },
    st: null,
    t: null,
    intervals_ms: { pr: null, qrs: 90, qt: null, rr: null, qtc: null },
  });

  function setup(tool: "rr" | "qrs") {
    const beats = new AnnotationTimeline();
    beats.push([beat(0, 100), beat(1, 518)]);
    const onResultChange = vi.fn();
    const handle = createRef<MeasureOverlayHandle>();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    render(
      <MeasureOverlay {...PROPS} ref={handle} beats={beats} onResultChange={onResultChange} />
    );
    act(() => handle.current!.setTool(tool));
    return () => onResultChange.mock.calls.at(-1)![0];
  }

  const press = (key: string, times = 1) => {
    for (let i = 0; i < times; i += 1) {
      fireEvent.keyDown(screen.getByRole("application"), { key });
    }
  };

  afterEach(() => vi.restoreAllMocks());

  it("con el teclado, el RR es el de la anotación aunque el cursor no acierte", () => {
    const last = setup("rr");
    // El primer Enter saca el cursor; luego, a 10 y a 20 muestras de cada R.
    press("Enter");
    press("ArrowRight", 110);
    press("Enter");
    press("ArrowRight", 388);
    press("Enter");
    expect(last().result.readout.deltaMs).toBeCloseTo(836, 6);
  });

  it("con el teclado, Enter elige latido", () => {
    const last = setup("qrs");
    press("Enter");
    press("ArrowRight", 90);
    press("Enter");
    expect(last().markers).toEqual([]);
    expect(last().result).toMatchObject({ interval: "QRS", ms: 90, beat: { index: 0 } });
  });
});

describe("MeasureOverlay y el paso por latido", () => {
  afterEach(() => vi.restoreAllMocks());

  it("Re Pág y Av Pág piden otro latido; las flechas siguen moviendo el cursor", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const onStepBeat = vi.fn();
    render(<MeasureOverlay {...PROPS} onStepBeat={onStepBeat} />);
    const surface = screen.getByRole("application");
    fireEvent.keyDown(surface, { key: "PageDown" });
    fireEvent.keyDown(surface, { key: "PageUp" });
    fireEvent.keyDown(surface, { key: "ArrowRight" });
    expect(onStepBeat.mock.calls).toEqual([[1], [-1]]);
  });

  it("midiendo un intervalo, el paso lleva la medida al latido nuevo", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const onResultChange = vi.fn();
    const handle = createRef<MeasureOverlayHandle>();
    render(<MeasureOverlay {...PROPS} ref={handle} onResultChange={onResultChange} />);
    const next = {
      kind: "ventricular" as const,
      index: 4,
      t_s: 1,
      sample_index: 500,
      template_id: "normal_qrst",
      p: null,
      qrs: { onset_s: -0.04, q_s: null, r_s: 0, s_s: null, offset_s: 0.05 },
      st: null,
      t: null,
      intervals_ms: { pr: null, qrs: 91, qt: null, rr: null, qtc: null },
    };
    onResultChange.mockClear();
    act(() => handle.current!.measureBeat(next));
    // Con el calibrador no hay nada que llevar.
    expect(onResultChange).not.toHaveBeenCalled();

    act(() => handle.current!.setTool("qrs"));
    act(() => handle.current!.measureBeat(next));
    expect(onResultChange.mock.calls.at(-1)![0].result).toMatchObject({ ms: 91, beat: next });
  });
});
