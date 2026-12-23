import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useCardiacTimeline } from "./useCardiacTimeline";
import { PlaybackClock } from "../../cardiac/playback-clock";
import { SessionRuntime } from "../../simulation-runtime/session-runtime";
import type {
  CardiacEventsMessage,
  HeartStateMessage,
} from "../../types/ws-messages";

function makeRuntime(): SessionRuntime {
  // No se conecta: los tests emiten a mano sobre el emisor, que es la
  // superficie que el hook consume.
  return new SessionRuntime("ws://localhost:0", () => ({}) as WebSocket);
}

/** Sin cabeza de reproducción no se poda nada: aquí se prueba el reparto. */
const CLOCK = new PlaybackClock({ playbackTimeS: null });

const EVENTS: CardiacEventsMessage = {
  type: "cardiac_events",
  t_start_s: 1,
  t_end_s: 1.25,
  events: [
    {
      chamber: "ventricles",
      t_start_s: 1.0,
      t_peak_s: 1.15,
      t_end_s: 1.4,
      amplitude: 1,
      index: 0,
    },
  ],
  valves: [
    {
      t_close_av_s: 1.0,
      t_open_semilunar_s: 1.05,
      t_close_semilunar_s: 1.4,
      t_open_av_s: 1.47,
      index: 0,
    },
  ],
};

const STATE: HeartStateMessage = {
  type: "heart_state",
  values: {
    rhythm_id: "sinus_normal",
    heart_rate_bpm: 72,
    atrial_mode: "synchronous",
    ventricular_mode: "synchronous",
    atrial_amplitude: 1,
    ventricular_amplitude: 1,
    flutter_hz: 5,
  },
};

describe("useCardiacTimeline", () => {
  it("empieza con la timeline vacía y sin estado", () => {
    const runtime = makeRuntime();

    const { result } = renderHook(() => useCardiacTimeline(runtime, CLOCK));

    expect(result.current.timeline.current.size).toBe(0);
    expect(result.current.valves.current.size).toBe(0);
    expect(result.current.heartState).toBeNull();
  });

  it("encola los eventos que llegan", () => {
    const runtime = makeRuntime();
    const { result } = renderHook(() => useCardiacTimeline(runtime, CLOCK));

    act(() => runtime.emit("cardiacEvents", EVENTS));

    expect(result.current.timeline.current.size).toBe(1);
  });

  it("encola la coreografía valvular del mismo mensaje", () => {
    // Contracciones y válvulas llegan juntas a propósito: si se pudieran
    // separar, el corazón latiría con las válvulas del latido anterior.
    const runtime = makeRuntime();
    const { result } = renderHook(() => useCardiacTimeline(runtime, CLOCK));

    act(() => runtime.emit("cardiacEvents", EVENTS));

    expect(result.current.valves.current.size).toBe(1);
    // Y los volúmenes, que salen de las mismas válvulas.
    expect(result.current.volumes.current.size).toBe(1);
  });

  it("aguanta un mensaje sin válvulas", () => {
    // Una sesión guardada antes de que el servidor las publicara se
    // reproduce sin ellas, no revienta.
    const runtime = makeRuntime();
    const { result } = renderHook(() => useCardiacTimeline(runtime, CLOCK));
    const { valves: _, ...antiguo } = EVENTS;

    act(() => runtime.emit("cardiacEvents", antiguo as CardiacEventsMessage));

    expect(result.current.timeline.current.size).toBe(1);
    expect(result.current.valves.current.size).toBe(0);
  });

  it("guarda el último estado recibido", () => {
    const runtime = makeRuntime();
    const { result } = renderHook(() => useCardiacTimeline(runtime, CLOCK));

    act(() => runtime.emit("heartState", STATE));

    expect(result.current.heartState?.rhythm_id).toBe("sinus_normal");
  });

  it("vacía la timeline al arrancar una sesión nueva", () => {
    const runtime = makeRuntime();
    const { result } = renderHook(() => useCardiacTimeline(runtime, CLOCK));
    act(() => runtime.emit("cardiacEvents", EVENTS));

    act(() =>
      runtime.emit("started", {
        type: "started",
        session_id: "s",
        seed: 1,
        sample_rate_hz: 500,
        channels: 12,
        params: {
          heart_rate_hz: 70 / 60,
          noise: { emg_v: 0, mains_v: 0, baseline_v: 0, motion_v: 0, clip_v: null },
          variability: {
            respiration_hz: 0.25,
            rsa_fraction: 0.04,
            amplitude_fraction: 0.03,
            rr_jitter_fraction: 0.015,
          },
          axis: {
            orientation_deg: 50,
            p_offset_deg: 3.4,
            qrs_offset_deg: 0,
            st_offset_deg: 0,
            t_offset_deg: 0,
          },
        },
      })
    );

    expect(result.current.timeline.current.size).toBe(0);
    expect(result.current.valves.current.size).toBe(0);
    expect(result.current.volumes.current.size).toBe(0);
  });

  it("se desuscribe al desmontar", () => {
    const runtime = makeRuntime();
    const { result, unmount } = renderHook(() => useCardiacTimeline(runtime, CLOCK));
    const timeline = result.current.timeline.current;

    unmount();
    runtime.emit("cardiacEvents", EVENTS);

    expect(timeline.size).toBe(0);
  });
});

describe("useCardiacTimeline — electricidad", () => {
  const WITH_ELECTRICAL: CardiacEventsMessage = {
    ...EVENTS,
    electrical: [
      {
        impulse: 0,
        origin: "sinus",
        outcome: "conducted",
        segments: [{ structure: "sa_node", t_start_s: 0.8, t_end_s: 0.8 }],
      },
    ],
  };

  it("encola los impulsos del mismo mensaje", () => {
    const runtime = makeRuntime();
    const { result } = renderHook(() => useCardiacTimeline(runtime, CLOCK));
    act(() => runtime.emit("cardiacEvents", WITH_ELECTRICAL));
    expect(result.current.electrical.current.size).toBe(1);
  });

  it("una sesión guardada sin electricidad se reproduce sin ella", () => {
    const runtime = makeRuntime();
    const { result } = renderHook(() => useCardiacTimeline(runtime, CLOCK));
    act(() => runtime.emit("cardiacEvents", EVENTS));
    expect(result.current.electrical.current.size).toBe(0);
    expect(result.current.timeline.current.size).toBe(1);
  });

  it("un ritmo nuevo no deja ningún impulso del anterior", () => {
    const runtime = makeRuntime();
    const { result } = renderHook(() => useCardiacTimeline(runtime, CLOCK));
    act(() => runtime.emit("cardiacEvents", WITH_ELECTRICAL));
    act(() => runtime.emit("started", { type: "started" } as never));
    expect(result.current.electrical.current.size).toBe(0);
  });
});
