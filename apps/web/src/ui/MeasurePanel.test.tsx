import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createSession, apply } from "../measure/session";
import { MeasurePanel, type AnnotationControls } from "./MeasurePanel";
import type { MeasurePoint } from "../measure/tools";

const CTX = { sampleRateHz: 500, paperSpeedMmS: 25, clinicalGainMmPerMv: 10 };

function point(sampleIndex: number, mv: number): MeasurePoint {
  return {
    ringPos: sampleIndex,
    sampleIndex,
    timestampS: sampleIndex / 500,
    voltageV: mv / 1000,
    lead: "II",
  };
}

function sessionWithCaliper() {
  let s = createSession("caliper");
  s = apply(s, { type: "place", point: point(1000, 0) }, CTX);
  return apply(s, { type: "place", point: point(1082, 1.21) }, CTX);
}

function renderPanel(
  session = createSession("caliper"),
  over: Partial<AnnotationControls> = {}
) {
  const annotations: AnnotationControls = {
    visible: false,
    isEmpty: false,
    highlight: null,
    onToggle: vi.fn(),
    onHighlightChange: vi.fn(),
    ...over,
  };
  const onTool = vi.fn();
  const onSnap = vi.fn();
  render(
    <MeasurePanel
      session={session}
      annotations={annotations}
      onToolChange={onTool}
      onSnapChange={onSnap}
    />
  );
  return { onTool, onSnap, annotations };
}

describe("MeasurePanel", () => {
  it("sin medida, invita a medir en vez de mostrar ceros", () => {
    renderPanel();
    expect(screen.getByText(/marca dos puntos/i)).toBeInTheDocument();
  });

  it("publica el resultado del calibrador en el DOM", () => {
    // Es la unica via por la que la medida llega a un lector de pantalla: lo
    // dibujado en canvas no existe para el.
    renderPanel(sessionWithCaliper());

    expect(screen.getByText("164 ms")).toBeInTheDocument();
    expect(screen.getByText("+1.21 mV")).toBeInTheDocument();
    expect(screen.getByText("366 lpm")).toBeInTheDocument();
    expect(screen.getByText("4.1")).toBeInTheDocument();
    expect(screen.getByText("0.82")).toBeInTheDocument();
  });

  it("el resultado se anuncia como estado", () => {
    renderPanel(sessionWithCaliper());
    expect(screen.getByRole("status")).toBeInTheDocument();
  });

  it("permite cambiar de herramienta", async () => {
    const user = userEvent.setup();
    const { onTool } = renderPanel();

    await user.click(screen.getByRole("radio", { name: "RR" }));

    expect(onTool).toHaveBeenCalledWith("rr");
  });

  it("permite cambiar el modo de enganche", async () => {
    const user = userEvent.setup();
    const { onSnap } = renderPanel();

    await user.click(screen.getByRole("radio", { name: /rejilla/i }));

    expect(onSnap).toHaveBeenCalledWith("grid");
  });

  it("las anotaciones empiezan apagadas y sin elegir onda", async () => {
    const { annotations } = renderPanel();
    const toggle = screen.getByRole("button", { name: "Ver anotaciones" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("radiogroup", { name: "Onda resaltada" })).toBeNull();
    await userEvent.click(toggle);
    expect(annotations.onToggle).toHaveBeenCalledTimes(1);
  });

  it("encendidas, se elige la onda o ninguna", async () => {
    const { annotations } = renderPanel(undefined, { visible: true, highlight: "p" });
    const waves = within(screen.getByRole("radiogroup", { name: "Onda resaltada" }));
    await userEvent.click(waves.getByRole("radio", { name: "QRS" }));
    expect(annotations.onHighlightChange).toHaveBeenCalledWith("qrs");
    await userEvent.click(screen.getByRole("radio", { name: "Ninguna" }));
    expect(annotations.onHighlightChange).toHaveBeenLastCalledWith(null);
  });

  it("sin latidos anotados lo dice en vez de callar", () => {
    renderPanel(undefined, { visible: true, isEmpty: true });
    expect(screen.getByText(/no hay latidos anotados/i)).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: "Onda resaltada" })).toBeNull();
  });
});

describe("MeasurePanel con intervalos del motor", () => {
  const BEAT = {
    kind: "ventricular" as const,
    index: 0,
    t_s: 2,
    sample_index: 1000,
    template_id: "normal_qrst",
    p: null,
    qrs: { onset_s: -0.04, q_s: null, r_s: 0, s_s: null, offset_s: 0.05 },
    st: null,
    t: null,
    intervals_ms: { pr: null, qrs: 90, qt: null, rr: null, qtc: null },
  };
  const measured = (tool: "pr" | "qrs", beat: typeof BEAT | null | object) =>
    apply(
      createSession(tool),
      { type: "place", point: point(1000, 0) },
      { ...CTX, beat: beat as typeof BEAT | null }
    );

  it("se eligen aparte, y sin marcas no se ofrece enganche", async () => {
    const { onTool } = renderPanel(createSession("pr"));
    expect(screen.queryByRole("radiogroup", { name: "Enganche" })).toBeNull();
    expect(screen.getByText(/elige un latido/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("radio", { name: "QT" }));
    expect(onTool).toHaveBeenCalledWith("qt");
  });

  it("enseña el valor y de qué latido es", () => {
    renderPanel(measured("qrs", BEAT));
    expect(screen.getByText("90 ms")).toBeInTheDocument();
    expect(screen.getByText("2.000 s")).toBeInTheDocument();
  });

  it("donde no hay intervalo dice por qué", () => {
    renderPanel(measured("pr", BEAT));
    expect(screen.getByText("—")).toBeInTheDocument();
    expect(screen.getByText(/no tiene PR medible/)).toBeInTheDocument();
  });

  it("una P bloqueada se nombra como tal", () => {
    renderPanel(measured("pr", { ...BEAT, kind: "atrial", qrs: null }));
    expect(screen.getByText(/P que no conduce/)).toBeInTheDocument();
  });

  it("sin latidos anotados lo dice", () => {
    renderPanel(measured("pr", null));
    expect(screen.getByText(/ningún latido anotado/)).toBeInTheDocument();
  });

  it("una marca que no enganchó se declara", () => {
    const s = apply(
      createSession("rr"),
      { type: "place", point: { ...point(1000, 0), snapMissed: true } },
      CTX
    );
    renderPanel(s);
    expect(screen.getByText(/no ha encontrado una R cerca/)).toBeInTheDocument();
  });
});
