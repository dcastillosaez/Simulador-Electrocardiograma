import { describe, expect, it } from "vitest";
import { CardiacTimeline } from "../../cardiac/cardiac-timeline";
import { VolumeTimeline } from "../../cardiac/volume-timeline";
import type { MechanicalEventPayload, ValveEventPayload } from "../../types/ws-messages";
import { cardiacMotionAt } from "./cardiac-motion";
import { REFERENCE_VENTRICLE_ML, chamberVolumeMl } from "./motion/motion-field";
import type { HeartStateValues } from "./useCardiacTimeline";

const STATE: HeartStateValues = {
  rhythm_id: "sinus_normal",
  heart_rate_bpm: 70,
  atrial_mode: "synchronous",
  ventricular_mode: "synchronous",
  atrial_amplitude: 1,
  ventricular_amplitude: 1,
  flutter_hz: 5,
};

const RR = 0.86;

function beats(count: number) {
  const events: MechanicalEventPayload[] = [];
  const valves: ValveEventPayload[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = 1 + i * RR;
    events.push(
      { chamber: "atria", t_start_s: t - 0.16, t_peak_s: t - 0.11, t_end_s: t - 0.05, amplitude: 1, index: i },
      { chamber: "ventricles", t_start_s: t, t_peak_s: t + 0.15, t_end_s: t + 0.34, amplitude: 1, index: i }
    );
    valves.push({
      t_close_av_s: t,
      t_open_semilunar_s: t + 0.05,
      t_close_semilunar_s: t + 0.34,
      t_open_av_s: t + 0.41,
      index: i,
      ejection_fraction: 0.6,
      passive_filling_fraction: 0.8,
      filling_time_constant_s: 0.07,
    });
  }
  const timeline = new CardiacTimeline();
  timeline.push(events);
  const volumes = new VolumeTimeline();
  volumes.push(events, valves);
  return { timeline, volumes };
}

describe("cardiacMotionAt", () => {
  it("la cavidad dibujada mide el volumen que da la línea temporal, en todo el ciclo", () => {
    const { timeline, volumes } = beats(3);
    for (let t = 1; t < 1 + 2 * RR; t += 0.02) {
      const { pose, volume } = cardiacMotionAt(t, timeline, volumes, STATE);
      const drawn = chamberVolumeMl("LeftVentricle", pose) / REFERENCE_VENTRICLE_ML;
      expect(drawn).toBeCloseTo(volume, 2);
    }
  });

  it("en las isovolumétricas el ventrículo no cambia de tamaño", () => {
    const { timeline, volumes } = beats(2);
    const at = (t: number) => cardiacMotionAt(t, timeline, volumes, STATE).pose.ventricles;
    expect(at(1.045)).toBeCloseTo(at(1.005), 6);
    expect(at(1.4)).toBeCloseTo(at(1.345), 6);
    expect(at(1.4)).toBeGreaterThan(0.9);
  });

  it("un ventrículo que fibrila tiembla y no expulsa", () => {
    const state: HeartStateValues = {
      ...STATE,
      ventricular_mode: "fibrillating",
      ventricular_amplitude: 0.06,
    };
    const samples = Array.from({ length: 50 }, (_, i) =>
      cardiacMotionAt(i * 0.03, new CardiacTimeline(), new VolumeTimeline(), state)
    );
    expect(new Set(samples.map((s) => s.pose.ventricles.toFixed(4))).size).toBeGreaterThan(10);
    for (const s of samples) {
      expect(Math.abs(s.pose.ventricles)).toBeLessThan(0.2);
      expect(s.ejected).toBe(0);
      expect(s.outflow).toBe(0);
    }
  });

  it("una aurícula ausente no se contrae", () => {
    const { timeline, volumes } = beats(2);
    const state: HeartStateValues = { ...STATE, atrial_mode: "absent" };
    expect(cardiacMotionAt(1 + RR - 0.11, timeline, volumes, state).pose.atria).toBe(0);
    expect(cardiacMotionAt(1 + RR - 0.11, timeline, volumes, STATE).pose.atria).toBeGreaterThan(0.9);
  });

  it("una sesión sin válvulas late con sus contracciones", () => {
    const { timeline } = beats(2);
    const { pose } = cardiacMotionAt(1.15, timeline, new VolumeTimeline(), STATE);
    expect(pose.ventricles).toBeCloseTo(1, 2);
  });
});
