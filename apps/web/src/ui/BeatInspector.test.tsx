import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { BeatAnnotationPayload } from "../types/ws-messages";
import { BeatInspector } from "./BeatInspector";

function beat(index: number, t_s: number, pr: number | null): BeatAnnotationPayload {
  return {
    kind: "ventricular",
    index,
    t_s,
    sample_index: Math.round(t_s * 500),
    template_id: "normal_qrst",
    p: { onset_s: -0.2, peak_s: -0.15, offset_s: -0.1 },
    qrs: { onset_s: -0.04, q_s: -0.03, r_s: 0, s_s: 0.03, offset_s: 0.05 },
    st: null,
    t: { onset_s: 0.15, peak_s: 0.25, offset_s: 0.35 },
    intervals_ms: { pr, qrs: 87, qt: 400, rr: 860, qtc: 431 },
  };
}

function blocked(index: number, t_s: number): BeatAnnotationPayload {
  return {
    ...beat(index, t_s, null),
    kind: "atrial",
    qrs: null,
    t: null,
    intervals_ms: { pr: null, qrs: null, qt: null, rr: null, qtc: null },
  };
}

/** Un ciclo de Mobitz I: el PR crece y la cuarta P no conduce. */
const MOBITZ = [beat(0, 1, 160), beat(1, 1.91, 210), beat(2, 2.82, 260), blocked(3, 3.4)];

function Walker() {
  const [at, setAt] = useState<number | null>(null);
  return (
    <BeatInspector
      beat={at === null ? null : MOBITZ[at]}
      position={at === null ? null : at + 1}
      total={MOBITZ.length}
      onStep={(d) =>
        setAt((current) =>
          current === null ? 0 : Math.min(MOBITZ.length - 1, Math.max(0, current + d))
        )
      }
    />
  );
}

describe("BeatInspector", () => {
  it("se recorre un Mobitz I entero con el teclado, y cada paso se anuncia", async () => {
    const user = userEvent.setup();
    render(<Walker />);
    await user.tab();
    const status = screen.getByRole("status");
    expect(status).toBeEmptyDOMElement();

    const heard: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      await user.keyboard("{PageDown}");
      heard.push(status.textContent ?? "");
    }
    expect(heard.map((t) => t.match(/PR \d+ ms/)?.[0] ?? "sin PR")).toEqual([
      "PR 160 ms",
      "PR 210 ms",
      "PR 260 ms",
      "sin PR",
    ]);
    expect(heard[3]).toBe("P que no conduce en 3.400 s, 4 de 4");

    await user.keyboard("{PageUp}");
    expect(status.textContent).toMatch(/^Latido en 2\.820 s, 3 de 4\. PR 260 ms/);
  });

  it("los botones hacen lo mismo", async () => {
    const user = userEvent.setup();
    render(<Walker />);
    await user.click(screen.getByRole("button", { name: "Siguiente" }));
    await user.click(screen.getByRole("button", { name: "Siguiente" }));
    await user.click(screen.getByRole("button", { name: "Anterior" }));
    expect(screen.getByText("1 de 4")).toBeInTheDocument();
  });

  it("en el extremo el botón no hace nada y no pierde el foco", async () => {
    const onStep = vi.fn();
    render(<BeatInspector beat={MOBITZ[3]} position={4} total={4} onStep={onStep} />);
    const next = screen.getByRole("button", { name: "Siguiente" });
    expect(next).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(next);
    expect(onStep).not.toHaveBeenCalled();
    expect(next).toHaveFocus();
  });

  it("donde no hay valor pone un hueco, y la casilla sigue ahí", () => {
    render(<BeatInspector beat={MOBITZ[3]} position={4} total={4} onStep={vi.fn()} />);
    for (const name of ["PR", "QRS", "QT", "RR", "QTc"]) {
      expect(screen.getByText(name)).toBeInTheDocument();
    }
    expect(screen.getAllByText("—")).toHaveLength(5);
  });

  it("sin latidos lo dice y no ofrece pasos", () => {
    render(<BeatInspector beat={null} position={null} total={0} onStep={vi.fn()} />);
    expect(screen.getByText(/no hay latidos anotados/i)).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("las flechas no son suyas", async () => {
    const onStep = vi.fn();
    const user = userEvent.setup();
    render(<BeatInspector beat={MOBITZ[1]} position={2} total={4} onStep={onStep} />);
    await user.tab();
    await user.keyboard("{ArrowRight}{ArrowLeft}");
    expect(onStep).not.toHaveBeenCalled();
  });
});
