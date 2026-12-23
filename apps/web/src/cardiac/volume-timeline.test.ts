import { describe, expect, it } from "vitest";
import { VolumeTimeline, ejectedFraction } from "./volume-timeline";
import type { MechanicalEventPayload, ValveEventPayload } from "../types/ws-messages";

interface Beat {
  /** Inicio de la sístole ventricular. */
  at: number;
  rr: number;
  /** Inicio de la sístole auricular, si la hay. */
  atrial?: number;
  fraction?: number;
}

function build(beats: Beat[]): VolumeTimeline {
  const timeline = new VolumeTimeline();
  beats.forEach((beat, index) => {
    const systole = beat.rr * 0.4;
    const events: MechanicalEventPayload[] =
      beat.atrial === undefined
        ? []
        : [
            {
              chamber: "atria",
              t_start_s: beat.atrial,
              t_peak_s: beat.atrial + 0.05,
              t_end_s: beat.atrial + 0.11,
              amplitude: 1,
              index,
            },
          ];
    const valves: ValveEventPayload[] = [
      {
        t_close_av_s: beat.at,
        t_open_semilunar_s: beat.at + 0.05,
        t_close_semilunar_s: beat.at + systole,
        t_open_av_s: beat.at + systole + 0.07,
        index,
        ejection_fraction: beat.fraction ?? 0.6,
        passive_filling_fraction: 0.8,
        filling_time_constant_s: 0.07,
      },
    ];
    timeline.push(events, valves);
  });
  return timeline;
}

/** `n` latidos regulares, con o sin aurícula. */
function regular(n: number, rr: number, atria: boolean): VolumeTimeline {
  return build(
    Array.from({ length: n }, (_, i) => ({
      at: 1 + i * rr,
      rr,
      atrial: atria ? 1 + i * rr - 0.16 : undefined,
    }))
  );
}

const stroke = (t: VolumeTimeline, at: number, rr: number) =>
  t.ejectedAt(at + rr * 0.4) - t.ejectedAt(at);

describe("VolumeTimeline", () => {
  const RR = 0.8;
  const sinus = regular(6, RR, true);
  const beat = 1 + 4 * RR;

  it("no cambia el volumen con las cuatro válvulas cerradas", () => {
    const filled = sinus.volumeAt(beat);
    for (const dt of [0.01, 0.03, 0.05]) {
      expect(sinus.volumeAt(beat + dt)).toBeCloseTo(filled, 6);
    }
    const emptied = sinus.volumeAt(beat + 0.32);
    for (const dt of [0.33, 0.36, 0.39]) {
      expect(sinus.volumeAt(beat + dt)).toBeCloseTo(emptied, 6);
    }
  });

  it("vacía el ventrículo en la eyección y no lo rellena hasta que abre la mitral", () => {
    let previous = sinus.volumeAt(beat + 0.05);
    for (let dt = 0.06; dt <= 0.39; dt += 0.01) {
      const now = sinus.volumeAt(beat + dt);
      expect(now).toBeLessThanOrEqual(previous + 1e-9);
      previous = now;
    }
    expect(sinus.volumeAt(beat + 0.32)).toBeCloseTo(0.4, 6);
  });

  it("expulsa el 60 % en un ritmo sinusal en reposo", () => {
    expect(sinus.volumeAt(beat)).toBeGreaterThan(0.97);
    expect(stroke(sinus, beat, RR)).toBeCloseTo(0.6, 1);
  });

  it("lo que sale es lo que falta: ningún volumen se pierde", () => {
    for (let dt = 0; dt < 0.32; dt += 0.02) {
      const out = sinus.ejectedAt(beat + dt) - sinus.ejectedAt(beat);
      expect(sinus.volumeAt(beat) - sinus.volumeAt(beat + dt)).toBeCloseTo(out, 9);
    }
  });

  it("es continuo de un latido al siguiente", () => {
    let previous = sinus.volumeAt(1);
    for (let t = 1; t < 1 + 5 * RR; t += 0.002) {
      const now = sinus.volumeAt(t);
      expect(Math.abs(now - previous)).toBeLessThan(0.02);
      previous = now;
    }
  });

  it("la patada auricular pone el último quinto del llenado", () => {
    const without = regular(6, RR, false);
    const gain = sinus.volumeAt(beat) - without.volumeAt(beat);
    expect(gain).toBeGreaterThan(0.06);
    expect(gain).toBeLessThan(0.15);
    // El aporte ocurre durante la contracción, no antes.
    expect(sinus.volumeAt(beat - 0.17)).toBeCloseTo(without.volumeAt(beat - 0.17), 6);
  });

  it("una aurícula que se contrae contra la válvula cerrada no llena nada", () => {
    const cannon = build([
      { at: 1, rr: RR },
      { at: 1 + RR, rr: RR, atrial: 1 + 0.1 },
    ]);
    const without = build([
      { at: 1, rr: RR },
      { at: 1 + RR, rr: RR },
    ]);
    for (let t = 1; t < 1 + RR; t += 0.02) {
      expect(cannon.volumeAt(t)).toBeCloseTo(without.volumeAt(t), 9);
    }
  });

  it("una taquicardia expulsa menos porque no le da tiempo a llenarse", () => {
    const fast = 60 / 180;
    const tachycardia = regular(8, fast, false);
    const at = 1 + 6 * fast;
    expect(tachycardia.volumeAt(at)).toBeLessThan(0.85);
    expect(stroke(tachycardia, at, fast)).toBeLessThan(0.45);
    expect(stroke(tachycardia, at, fast)).toBeGreaterThan(0.1);
  });

  it("en un ritmo irregular, tras un RR corto sale menos sangre que tras uno largo", () => {
    const irregular = build([
      { at: 1, rr: 0.7 },
      { at: 1.42, rr: 0.7 },
      { at: 2.6, rr: 0.7 },
    ]);
    expect(stroke(irregular, 1.42, 0.7)).toBeLessThan(stroke(irregular, 2.6, 0.7) * 0.7);
  });

  it("solo hay caudal en la eyección, y es máximo al primer tercio", () => {
    expect(sinus.outflowAt(beat + 0.03)).toBe(0);
    expect(sinus.outflowAt(beat + 0.35)).toBe(0);
    const third = sinus.outflowAt(beat + 0.05 + 0.09);
    expect(third).toBeGreaterThan(0.9);
    expect(sinus.outflowAt(beat + 0.05 + 0.2)).toBeLessThan(third);
    expect(ejectedFraction(0)).toBe(0);
    expect(ejectedFraction(1)).toBe(1);
  });

  it("podar no cambia lo que queda en pantalla", () => {
    const whole = regular(12, RR, true);
    const pruned = regular(12, RR, true);
    const from = 1 + 6.3 * RR;
    pruned.prune(from);
    expect(pruned.size).toBeLessThan(whole.size);
    for (let t = from; t < 1 + 12 * RR; t += 0.05) {
      expect(pruned.volumeAt(t)).toBe(whole.volumeAt(t));
      expect(pruned.ejectedAt(t)).toBe(whole.ejectedAt(t));
    }
  });

  it("sin latidos el ventrículo se queda lleno y nada circula", () => {
    const empty = new VolumeTimeline();
    expect(empty.volumeAt(3)).toBe(1);
    expect(empty.ejectedAt(3)).toBe(0);
    expect(empty.outflowAt(3)).toBe(0);
  });

  it("reproduce una sesión guardada antes de que viajaran los volúmenes", () => {
    const legacy = new VolumeTimeline();
    legacy.push(
      [],
      [
        {
          t_close_av_s: 1,
          t_open_semilunar_s: 1.05,
          t_close_semilunar_s: 1.32,
          t_open_av_s: 1.39,
          index: 0,
        },
      ]
    );
    expect(legacy.volumeAt(1.35)).toBeCloseTo(0.4, 6);
  });
});
