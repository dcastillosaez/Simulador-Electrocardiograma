import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useCardiacTimeline } from "./useCardiacTimeline";
import { PlaybackClock } from "../../cardiac/playback-clock";
import { SessionRuntime } from "../../simulation-runtime/session-runtime";
import type { CardiacEventsMessage, StartedMessage } from "../../types/ws-messages";

/** Un mensaje con un latido en `t` de cada línea temporal. */
function message(index: number, t: number): CardiacEventsMessage {
  return {
    type: "cardiac_events",
    t_start_s: t,
    t_end_s: t + 0.25,
    source_started_s: 0,
    events: [
      {
        chamber: "ventricles",
        t_start_s: t,
        t_peak_s: t + 0.15,
        t_end_s: t + 0.35,
        amplitude: 1,
        index,
      },
    ],
    valves: [
      {
        t_close_av_s: t,
        t_open_semilunar_s: t + 0.05,
        t_close_semilunar_s: t + 0.3,
        t_open_av_s: t + 0.35,
        index,
      },
    ],
    electrical: [
      {
        impulse: index,
        origin: "sinus",
        outcome: "conducted",
        segments: [
          { structure: "ventricular_myocardium", t_start_s: t, t_end_s: t + 0.09 },
        ],
      },
    ],
    annotations: [
      {
        kind: "ventricular",
        index,
        t_s: t,
        sample_index: Math.round(t * 500),
        template_id: "normal_qrst",
        p: null,
        qrs: { onset_s: -0.04, q_s: null, r_s: 0, s_s: null, offset_s: 0.05 },
        st: null,
        t: { onset_s: 0.15, peak_s: 0.25, offset_s: 0.35 },
        intervals_ms: { pr: null, qrs: 90, qt: 390, rr: 800, qtc: 436 },
      },
    ],
  };
}

function setup() {
  const runtime = new SessionRuntime(
    "ws://localhost:0",
    () => ({ send: () => {}, close: () => {}, readyState: 1 }) as unknown as WebSocket
  );
  const head = { playbackTimeS: null as number | null };
  const clock = new PlaybackClock(head);
  clock.retentionS = 10;
  // Solo el hook: aquí no hay escena ni bucle de dibujo que pode por él.
  const hook = renderHook(() => useCardiacTimeline(runtime, clock));
  const sizes = () => {
    const { timeline, valves, electrical, annotations } = hook.result.current;
    return [timeline, valves, electrical, annotations].map((ref) => ref.current.size);
  };
  return { runtime, head, clock, sizes, hook };
}

describe("retención de useCardiacTimeline", () => {
  it("reparte las anotaciones, y una sesión sin ellas no revienta", () => {
    const { runtime, sizes } = setup();
    runtime.emit("cardiacEvents", message(0, 1));
    expect(sizes()).toEqual([1, 1, 1, 1]);
    const { annotations: _, ...old } = message(1, 2);
    runtime.emit("cardiacEvents", old);
    expect(sizes()).toEqual([2, 2, 2, 1]);
  });

  it("un ritmo nuevo lo vacía todo, y sus latidos no caen por la cabeza vieja", () => {
    const { runtime, head, sizes } = setup();
    head.playbackTimeS = 500;
    runtime.emit("cardiacEvents", message(0, 499));
    head.playbackTimeS = null;
    runtime.emit("started", { type: "started" } as StartedMessage);
    expect(sizes()).toEqual([0, 0, 0, 0]);
    runtime.emit("cardiacEvents", message(0, 1));
    expect(sizes()).toEqual([1, 1, 1, 1]);
  });

  it("ocho horas sin corazón montado no acumulan nada", () => {
    const { runtime, head, sizes } = setup();
    let largest = 0;
    for (let i = 0, t = 0; t < 8 * 3600; i += 1, t += 60 / 72) {
      head.playbackTimeS = t;
      runtime.emit("cardiacEvents", message(i, t + 0.5));
      largest = Math.max(largest, ...sizes());
    }
    expect(largest).toBeLessThanOrEqual(20);
  });

  it("poda contra la cabeza del directo, no contra el cursor del repaso", () => {
    const { runtime, head, clock, sizes } = setup();
    runtime.emit("cardiacEvents", message(0, 5));
    head.playbackTimeS = 12;
    // Con el cursor delante de la cabeza, podar contra él se llevaría el latido.
    clock.reviewTimeS = 99;
    runtime.emit("cardiacEvents", message(1, 12.5));
    expect(sizes()).toEqual([2, 2, 2, 2]);
  });

  it("al desmontar deja de escuchar", () => {
    const { runtime, sizes, hook } = setup();
    hook.unmount();
    runtime.emit("cardiacEvents", message(0, 1));
    expect(sizes()).toEqual([0, 0, 0, 0]);
  });
});
