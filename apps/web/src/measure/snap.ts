import type { LayoutMetrics } from "../render/layout-engine";
import type { TraceView } from "../render/measure-geometry";
import type { AnnotationTimeline } from "../cardiac/annotation-timeline";
import type { SampleIndexRing } from "../render/sample-index";
import type { SweepBuffer } from "../render/sweep-buffer";

export type SnapMode = "signal" | "grid" | "rpeak";

/** A qué distancia de una R se engancha, en segundos. 150 ms a cada lado cubre
 * el QRS más ancho sin llegar a la T del latido anterior. */
export const RPEAK_WINDOW_S = 0.15;

export interface SnapInput {
  rawRingPos: number;
  rawVoltageV: number;
}

export interface SnapContext {
  sweep: SweepBuffer;
  sampleRateHz: number;
  metrics: LayoutMetrics;
  view: TraceView;
  capacity: number;
  indexRing: SampleIndexRing;
  /** Las anotaciones del motor. Sin ellas no hay pico R al que enganchar. */
  annotations?: AnnotationTimeline;
}

export interface SnapResult {
  ringPos: number;
  voltageV: number;
  /** `false` cuando el modo pedía enganchar y no había dónde. La interfaz lo
   * muestra: un snap que falla en silencio hace creer que se midió una R
   * cuando se midió un punto cualquiera. */
  snapped: boolean;
}

/** Dónde cae realmente la marca.
 *
 * El modo `rpeak` engancha en la R que publica el motor. No se busca ningún
 * pico en la señal: en una FV hay picos de sobra y ninguna R. */
export function snap(input: SnapInput, mode: SnapMode, ctx: SnapContext): SnapResult {
  switch (mode) {
    case "grid":
      return snapToGrid(input, ctx);
    case "rpeak":
      return snapToRPeak(input, ctx);
    default:
      return snapToSignal(input.rawRingPos, ctx, true);
  }
}

/** El voltaje sale del trazo, nunca del puntero: así no se mide el fondo. */
function snapToSignal(ringPos: number, ctx: SnapContext, snapped: boolean): SnapResult {
  return { ringPos, voltageV: ctx.sweep.at(ringPos), snapped };
}

function snapToGrid(input: SnapInput, ctx: SnapContext): SnapResult {
  const samplesPerMm = ctx.sampleRateHz / paperSpeedOf(ctx.metrics);
  const offset = wrap(input.rawRingPos - ctx.view.startRingPos, ctx.capacity);
  const snappedOffset = Math.round(offset / samplesPerMm) * samplesPerMm;

  const mvPerMm = 1 / ctx.metrics.clinicalGainMmPerMv;
  const mv = input.rawVoltageV * 1000;

  return {
    ringPos: wrap(ctx.view.startRingPos + Math.round(snappedOffset), ctx.capacity),
    voltageV: (Math.round(mv / mvPerMm) * mvPerMm) / 1000,
    snapped: true,
  };
}

function snapToRPeak(input: SnapInput, ctx: SnapContext): SnapResult {
  const newest = ctx.indexRing.newestSampleIndex;
  const sampleIndex = ctx.indexRing.at(input.rawRingPos);
  const beat =
    newest === null
      ? null
      : (ctx.annotations?.nearestR(
          sampleIndex / ctx.sampleRateHz,
          newest / ctx.sampleRateHz
        ) ?? null);

  const windowSamples = RPEAK_WINDOW_S * ctx.sampleRateHz;
  const ringPos =
    beat !== null && Math.abs(beat.sample_index - sampleIndex) <= windowSamples
      ? // Exacta: si la R cayó en un hueco de red, la muestra de al lado no lo es.
        ctx.indexRing.findRingPos(beat.sample_index)
      : null;
  // El instante lo pone el motor; el voltaje, la tira sobre la que se mide.
  return ringPos === null
    ? snapToSignal(input.rawRingPos, ctx, false)
    : snapToSignal(ringPos, ctx, true);
}

/** La velocidad vigente, recuperada de las métricas: `pixelsPerSecond` son
 * milímetros por segundo multiplicados por la escala. */
function paperSpeedOf(metrics: LayoutMetrics): number {
  return metrics.pixelsPerSecond / metrics.viewportScalePxPerMm;
}

function wrap(value: number, modulus: number): number {
  return ((value % modulus) + modulus) % modulus;
}
