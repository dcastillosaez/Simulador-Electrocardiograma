import type { EcgTheme } from "@ui-system/themes/types";
import { beatTitle, isSameBeat } from "../measure/beat-text";
import { formatMs } from "../measure/formulas";
import { extentOf, type AnnotationTimeline } from "../cardiac/annotation-timeline";
import type { IntervalName } from "../measure/tools";
import type { BeatAnnotationPayload } from "../types/ws-messages";
import type { LeadName } from "./layout";
import { COLUMN_GAP_PX, STRIP_GAP_PX } from "./layout-engine";
import { ERASE_BAND_MM } from "./lead-canvas";
import { pxPerSample, type StripLayout, type TraceView } from "./measure-geometry";
import type { SampleIndexRing } from "./sample-index";

/** La onda que se resalta. El resto del latido se lee por sus brackets. */
export type WaveName = "p" | "qrs" | "st" | "t";

export const WAVE_LABEL: Record<WaveName, string> = {
  p: "P",
  qrs: "QRS",
  st: "ST",
  t: "T",
};

/** Lo que se quiere ver. `null` en el overlay es «anotaciones apagadas». */
export interface AnnotationSettings {
  timeline: AnnotationTimeline;
  highlight: WaveName | null;
}

/** Un tramo visible, en píxeles dentro de la tira. `startsHere` y `endsHere`
 * dicen si ese extremo es el de la onda o un corte: un corte no lleva remate,
 * que es lo que se lee como «aquí empieza». */
export interface SpanPiece {
  x0: number;
  x1: number;
  startsHere: boolean;
  endsHere: boolean;
}

export interface SpanGeometry {
  indexRing: SampleIndexRing;
  view: TraceView;
  pxPerSample: number;
  sampleRateHz: number;
  /** Muestras que tapa el hueco de barrido por delante del cursor. Siguen en
   * el anillo, pero no están dibujadas. */
  erasedSamples: number;
}

/** Dónde cae en pantalla el intervalo `[t0S, t1S]`.
 *
 * Vacío si alguno de sus extremos cayó en un hueco de red, o si lo hay por
 * medio: en el anillo lo de antes y lo de después están pegados, así que el
 * bracket mediría en el papel menos de lo que dura. Lo que ya se llevó el
 * barrido, en cambio, se corta: el resto de la onda sigue ahí. */
export function spanPieces(t0S: number, t1S: number, geometry: SpanGeometry): SpanPiece[] {
  const { indexRing, view, sampleRateHz } = geometry;
  const capacity = indexRing.capacity;
  const oldest = indexRing.oldestSampleIndex;
  if (oldest === null) return [];

  const isFull = indexRing.writtenCount >= capacity;
  const firstDrawn = isFull
    ? indexRing.at(indexRing.writeCursor + Math.min(geometry.erasedSamples, capacity - 1))
    : oldest;

  const onset = Math.round(t0S * sampleRateHz);
  const end = Math.round(t1S * sampleRateHz);
  const start = Math.max(onset, firstDrawn);
  if (end <= start) return [];

  const startPos = exactRingPos(indexRing, start);
  const endPos = exactRingPos(indexRing, end);
  if (startPos === null || endPos === null) return [];
  const length = wrap(endPos - startPos, capacity);
  if (length !== end - start) return [];

  // En muestras desde el borde izquierdo de la ventana. Lo que da la vuelta al
  // anillo reaparece por la izquierda, en otra pieza.
  const from = wrap(startPos - view.startRingPos, capacity);
  const to = from + length;
  const lastVisible = Math.min(view.visibleSamples, capacity) - 1;
  const pieces: SpanPiece[] = [];
  const add = (a: number, b: number, startsHere: boolean, endsHere: boolean) => {
    const left = Math.max(0, a);
    const right = Math.min(lastVisible, b);
    if (right < left || (right === left && a !== b)) return;
    pieces.push({
      x0: left * geometry.pxPerSample,
      x1: right * geometry.pxPerSample,
      startsHere: startsHere && a >= 0,
      endsHere: endsHere && b <= lastVisible,
    });
  };
  const startsWhole = start === onset;
  if (to < capacity) {
    add(from, to, startsWhole, true);
  } else {
    add(from, capacity - 1, startsWhole, false);
    add(0, to - capacity, false, true);
  }
  return pieces;
}

/** `findNearestRingPos` y no una búsqueda a secas: devuelve siempre algo, y lo
 * que aquí importa es si ese algo es la muestra pedida o la orilla del hueco. */
function exactRingPos(ring: SampleIndexRing, sampleIndex: number): number | null {
  const ringPos = ring.findNearestRingPos(sampleIndex);
  return ringPos !== null && ring.at(ringPos) === sampleIndex ? ringPos : null;
}

interface Interval {
  name: IntervalName;
  ms: number;
  t0S: number;
  t1S: number;
}

/** Los intervalos de un latido que el motor da por medibles. El cliente no
 * calcula ninguno: si el número no viene, no hay bracket, aunque estén las dos
 * ondas que lo delimitarían. */
export function intervalsOf(beat: BeatAnnotationPayload): Interval[] {
  const { p, qrs, t, intervals_ms: ms, t_s } = beat;
  const found: Interval[] = [];
  if (p && qrs && ms.pr !== null) {
    found.push({ name: "PR", ms: ms.pr, t0S: t_s + p.onset_s, t1S: t_s + qrs.onset_s });
  }
  if (qrs && ms.qrs !== null) {
    found.push({ name: "QRS", ms: ms.qrs, t0S: t_s + qrs.onset_s, t1S: t_s + qrs.offset_s });
  }
  if (qrs && t && ms.qt !== null) {
    found.push({ name: "QT", ms: ms.qt, t0S: t_s + qrs.onset_s, t1S: t_s + t.offset_s });
  }
  return found;
}

/** Dónde se dibuja. */
export interface AnnotationSurface {
  layout: StripLayout;
  view: TraceView;
  sampleRateHz: number;
  indexRing: SampleIndexRing;
  theme: EcgTheme;
  /** La tira que lleva los brackets. */
  activeLead: LeadName;
}

export interface AnnotationFrame extends AnnotationSettings, AnnotationSurface {
  /** Instante bajo el cursor: su latido se rotula siempre. */
  focusTimeS: number | null;
  /** El latido elegido, que manda sobre el del cursor. */
  selectedBeat?: BeatAnnotationPayload | null;
}

const ROWS = ["PR", "QRS", "QT"] as const;
const ROW_PITCH_PX = 12;
const ROWS_MARGIN_PX = 3;
const CAP_PX = 4;
/** Por debajo de la letra de la banda, que va pegada al canto. */
const SELECTION_TOP_PX = 20;
const LABEL_FONT_PX = 10;
const LABEL_GAP_PX = 3;
const PLATE_PADDING_PX = 2;
/** Lo bastante tenue para que el trazo siga mandando. El borde, que va a
 * opacidad entera, es el que dice dónde empieza y dónde acaba. */
const BAND_ALPHA = 0.18;

/** Brackets y resaltado del trazado congelado.
 *
 * Tres filas fijas —PR, QRS y QT— al pie de la tira activa: un PR y un QRS son
 * contiguos y un QT los contiene, así que en una sola línea no se sabría cuál
 * es cuál. La fila y el rótulo son la señal; el color solo acompaña. */
export function drawAnnotations(ctx: CanvasRenderingContext2D, frame: AnnotationFrame): void {
  const ring = frame.indexRing;
  const newest = ring.newestSampleIndex;
  const oldest = ring.oldestSampleIndex;
  if (newest === null || oldest === null) return;

  const geometry = geometryOf(frame);
  const drawnUntilS = newest / frame.sampleRateHz;
  const beats = frame.timeline.between(oldest / frame.sampleRateHz, drawnUntilS, drawnUntilS);

  ctx.save();
  prepare(ctx, frame.theme);

  if (frame.highlight) drawBands(ctx, frame, beats, geometry, frame.highlight);
  drawBrackets(ctx, frame, beats, geometry, drawnUntilS);
  ctx.restore();
}

/** El intervalo que se acaba de medir, en la tira en que se eligió. Va aparte
 * del resto: medir un PR lo enseña aunque las anotaciones estén apagadas. */
export function drawMeasuredInterval(
  ctx: CanvasRenderingContext2D,
  beat: BeatAnnotationPayload,
  name: IntervalName,
  surface: AnnotationSurface
): void {
  const interval = intervalsOf(beat).find((candidate) => candidate.name === name);
  if (!interval) return;
  ctx.save();
  prepare(ctx, surface.theme);
  placeBrackets(
    ctx,
    surface,
    spanPieces(interval.t0S, interval.t1S, geometryOf(surface)).map((piece) => ({
      interval,
      row: ROWS.indexOf(name),
      piece,
      focused: true,
    }))
  );
  ctx.restore();
}

/** El latido elegido: un bracket arriba, de su primera onda a la última, con el
 * mismo título que la ficha del inspector. Es lo único que señala una P que no
 * conduce, que no tiene intervalos; a los demás se los añade `withIntervals`. */
export function drawSelectedBeat(
  ctx: CanvasRenderingContext2D,
  beat: BeatAnnotationPayload,
  surface: AnnotationSurface,
  withIntervals: boolean
): void {
  const strip = locateLead(surface.activeLead, surface.layout);
  if (!strip) return;
  const geometry = geometryOf(surface);
  const [firstS, lastS] = extentOf(beat);
  const pieces = spanPieces(firstS, lastS, geometry);
  ctx.save();
  prepare(ctx, surface.theme);
  const y = strip.top + SELECTION_TOP_PX;
  for (const piece of pieces) drawBracket(ctx, strip.left, y, piece);
  const last = pieces.at(-1);
  if (last) {
    const title = beatTitle(beat);
    const width = ctx.measureText(title).width;
    const x = clamp(last.x0, 0, Math.max(0, surface.layout.metrics.stripWidthPx - width));
    plateText(ctx, title, strip.left + x, y + ROW_PITCH_PX, width, surface.theme);
  }
  if (withIntervals) {
    placeBrackets(
      ctx,
      surface,
      intervalsOf(beat).flatMap((interval) =>
        spanPieces(interval.t0S, interval.t1S, geometry).map((piece) => ({
          interval,
          row: ROWS.indexOf(interval.name),
          piece,
          focused: true,
        }))
      )
    );
  }
  ctx.restore();
}

/** Los latidos que se pueden recorrer: los que tienen su instante en el papel,
 * ni sobrescrito ni perdido en un hueco. P sin conducir incluidas. */
export function beatsOnPaper(
  timeline: AnnotationTimeline,
  ring: SampleIndexRing,
  sampleRateHz: number
): BeatAnnotationPayload[] {
  const oldest = ring.oldestSampleIndex;
  const newest = ring.newestSampleIndex;
  if (oldest === null || newest === null) return [];
  const drawnUntilS = newest / sampleRateHz;
  return timeline
    .between(oldest / sampleRateHz, drawnUntilS, drawnUntilS)
    .filter((beat) => ring.findRingPos(beat.sample_index) !== null);
}

function geometryOf(surface: AnnotationSurface): SpanGeometry {
  const { metrics } = surface.layout;
  const pps = pxPerSample(metrics, surface.sampleRateHz);
  return {
    indexRing: surface.indexRing,
    view: surface.view,
    pxPerSample: pps,
    sampleRateHz: surface.sampleRateHz,
    erasedSamples: Math.ceil((ERASE_BAND_MM * metrics.viewportScalePxPerMm) / pps),
  };
}

function prepare(ctx: CanvasRenderingContext2D, theme: EcgTheme): void {
  ctx.lineWidth = 1;
  ctx.strokeStyle = theme.annotation;
  ctx.font = `${LABEL_FONT_PX}px monospace`;
  ctx.textBaseline = "middle";
  ctx.setLineDash([]);
}

/** La banda va en TODAS las tiras: el instante es común a las doce, y ver la
 * misma P en II y en V1 es justo lo que se quiere enseñar. */
function drawBands(
  ctx: CanvasRenderingContext2D,
  frame: AnnotationFrame,
  beats: readonly BeatAnnotationPayload[],
  geometry: SpanGeometry,
  waveName: WaveName
): void {
  const { metrics, leadColumns } = frame.layout;
  const label = WAVE_LABEL[waveName];
  for (const beat of beats) {
    const wave = beat[waveName];
    if (!wave) continue;
    const pieces = spanPieces(beat.t_s + wave.onset_s, beat.t_s + wave.offset_s, geometry);
    for (const piece of pieces) {
      leadColumns.forEach((leads, column) => {
        const left = column * (metrics.stripWidthPx + COLUMN_GAP_PX);
        leads.forEach((lead, row) => {
          const top = row * (metrics.stripHeightPx + STRIP_GAP_PX);
          ctx.fillStyle = frame.theme.annotation;
          ctx.globalAlpha = BAND_ALPHA;
          ctx.fillRect(left + piece.x0, top, piece.x1 - piece.x0, metrics.stripHeightPx);
          ctx.globalAlpha = 1;
          ctx.beginPath();
          if (piece.startsHere) verticalLine(ctx, left + piece.x0, top, metrics.stripHeightPx);
          if (piece.endsHere) verticalLine(ctx, left + piece.x1, top, metrics.stripHeightPx);
          ctx.stroke();
          if (lead === frame.activeLead) {
            const width = ctx.measureText(label).width;
            plateText(
              ctx,
              label,
              left + clamp((piece.x0 + piece.x1 - width) / 2, 0, metrics.stripWidthPx - width),
              top + LABEL_FONT_PX / 2 + PLATE_PADDING_PX,
              width,
              frame.theme
            );
          }
        });
      });
    }
  }
}

interface PlacedBracket {
  interval: Interval;
  row: number;
  piece: SpanPiece;
  focused: boolean;
}

function drawBrackets(
  ctx: CanvasRenderingContext2D,
  frame: AnnotationFrame,
  beats: readonly BeatAnnotationPayload[],
  geometry: SpanGeometry,
  drawnUntilS: number
): void {
  const focus =
    frame.selectedBeat ??
    (frame.focusTimeS === null
      ? null
      : frame.timeline.nearest(
          frame.focusTimeS,
          drawnUntilS,
          (beat) => beat.kind === "ventricular"
        ));

  const placed: PlacedBracket[] = [];
  for (const beat of beats) {
    for (const interval of intervalsOf(beat)) {
      const row = ROWS.indexOf(interval.name);
      for (const piece of spanPieces(interval.t0S, interval.t1S, geometry)) {
        placed.push({
          interval,
          row,
          piece,
          focused: isSameBeat(focus, beat),
        });
      }
    }
  }
  placeBrackets(ctx, frame, placed);
}

function placeBrackets(
  ctx: CanvasRenderingContext2D,
  frame: AnnotationSurface,
  placed: PlacedBracket[]
): void {
  const strip = locateLead(frame.activeLead, frame.layout);
  if (!strip) return;
  const { metrics } = frame.layout;
  const rowY = (row: number) =>
    strip.top +
    metrics.stripHeightPx -
    ROWS_MARGIN_PX -
    (ROWS.length - 1 - row + 0.5) * ROW_PITCH_PX;

  for (const item of placed) drawBracket(ctx, strip.left, rowY(item.row), item.piece);
  placed.sort((a, b) => a.row - b.row || a.piece.x0 - b.piece.x0);
  // Los del latido enfocado, al final: se rotulan siempre, aunque tengan que
  // montarse sobre el bracket de al lado.
  for (const pass of [false, true]) {
    placed.forEach((item, i) => {
      if (item.focused !== pass || !item.piece.endsHere) return;
      const next = placed[i + 1];
      const limit = next && next.row === item.row ? next.piece.x0 : metrics.stripWidthPx;
      const room = limit - item.piece.x1 - 2 * LABEL_GAP_PX;
      const text = item.focused
        ? labelTiers(item.interval)[0]
        : labelTiers(item.interval).find((t) => ctx.measureText(t).width <= room);
      if (!text) return;
      const width = ctx.measureText(text).width;
      // A la derecha del bracket; si ahí se sale de la tira, a la izquierda.
      const fits = item.piece.x1 + LABEL_GAP_PX + width <= metrics.stripWidthPx;
      const x = fits
        ? item.piece.x1 + LABEL_GAP_PX
        : Math.max(0, item.piece.x0 - LABEL_GAP_PX - width);
      plateText(ctx, text, strip.left + x, rowY(item.row), width, frame.theme);
    });
  }
}

/** Del rótulo entero al mínimo que sigue diciendo qué es. Nunca el número
 * solo: «160» sin saber de qué no es una lectura. */
function labelTiers(interval: Interval): string[] {
  return [
    `${interval.name} ${formatMs(interval.ms)}`,
    `${interval.name} ${Math.round(interval.ms)}`,
    interval.name,
  ];
}

function drawBracket(
  ctx: CanvasRenderingContext2D,
  left: number,
  y: number,
  piece: SpanPiece
): void {
  ctx.beginPath();
  ctx.moveTo(left + piece.x0, y);
  ctx.lineTo(left + piece.x1, y);
  if (piece.startsHere) verticalLine(ctx, left + piece.x0, y - CAP_PX, 2 * CAP_PX);
  if (piece.endsHere) verticalLine(ctx, left + piece.x1, y - CAP_PX, 2 * CAP_PX);
  ctx.stroke();
}

function verticalLine(
  ctx: CanvasRenderingContext2D,
  x: number,
  top: number,
  height: number
): void {
  ctx.moveTo(x, top);
  ctx.lineTo(x, top + height);
}

/** Texto sobre una placa del color del papel. Encima de la rejilla y del trazo
 * no hay color de letra que se lea siempre. */
function plateText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  centerY: number,
  width: number,
  theme: EcgTheme
): void {
  ctx.fillStyle = theme.background;
  ctx.fillRect(
    x - PLATE_PADDING_PX,
    centerY - LABEL_FONT_PX / 2 - 1,
    width + 2 * PLATE_PADDING_PX,
    LABEL_FONT_PX + 2
  );
  ctx.fillStyle = theme.annotation;
  ctx.textAlign = "left";
  ctx.fillText(text, x, centerY);
}

function locateLead(
  lead: LeadName,
  layout: StripLayout
): { left: number; top: number } | null {
  for (let column = 0; column < layout.leadColumns.length; column += 1) {
    const row = layout.leadColumns[column].indexOf(lead);
    if (row < 0) continue;
    return {
      left: column * (layout.metrics.stripWidthPx + COLUMN_GAP_PX),
      top: row * (layout.metrics.stripHeightPx + STRIP_GAP_PX),
    };
  }
  return null;
}

/** La tira de los brackets: la del primero que haya —el cursor, la última
 * marca— y si no la II, que es la de leer el ritmo. */
export function activeLeadOf(
  first: { lead: LeadName } | null,
  second: { lead: LeadName } | null,
  layout: StripLayout
): LeadName {
  const visible = layout.leadColumns.flat();
  for (const lead of [first?.lead, second?.lead, "II" as const]) {
    if (lead && visible.includes(lead)) return lead;
  }
  return visible[0];
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function wrap(value: number, modulus: number): number {
  return ((value % modulus) + modulus) % modulus;
}
