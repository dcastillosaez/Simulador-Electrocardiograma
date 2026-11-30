import type { BeatAnnotationPayload } from "../types/ws-messages";

interface StoredAnnotation {
  key: string;
  epoch: number;
  firstS: number;
  lastS: number;
  beat: BeatAnnotationPayload;
}

type Accept = (beat: BeatAnnotationPayload) => boolean;

/** El servidor publica en milisegundos redondeados y la época sin redondear. */
const ROUNDING_S = 1e-3;

/** Cola de anotaciones de latido, consultable por instante.
 *
 * Cuarta línea temporal, con el patrón de `ElectricalTimeline` y sin reloj
 * propio. El servidor anuncia los latidos con adelanto, así que toda consulta
 * pide `drawnUntilS`, el instante de la última muestra escrita en el anillo:
 * solo se devuelven las ondas que terminan antes. Señalar una onda que aún no
 * se ha dibujado sería marcar papel en blanco —o el trazo de la vuelta
 * anterior, que es peor—. */
export class AnnotationTimeline {
  private items: StoredAnnotation[] = [];
  private seen = new Set<string>();
  private currentEpoch: number | null = null;

  get size(): number {
    return this.items.length;
  }

  /** Añade anotaciones, descartando las ya conocidas.
   *
   * La clave lleva la época porque una fuente reconstruida vuelve a numerar
   * desde 0, y la cámara porque la P 3 y el QRS 3 de un bloqueo completo son
   * dos cosas.
   *
   * La época es también una frontera del trazado: la fuente vieja deja de
   * dibujar en ella y la nueva no dibuja antes. Por eso se descartan las ondas
   * viejas que iban a terminar después y las nuevas que habrían empezado
   * antes: de las dos hay, como mucho, un trozo en el papel. */
  push(incoming: readonly BeatAnnotationPayload[], epoch = 0): void {
    if (this.currentEpoch !== null && epoch !== this.currentEpoch) {
      this.items = this.items.flatMap((item) => {
        if (item.epoch === epoch) return [item];
        const beat = restrict(item.beat, -Infinity, epoch);
        return beat ? [store(beat, item.epoch)] : [];
      });
      this.seen = new Set(this.items.map((item) => item.key));
    }
    this.currentEpoch = epoch;

    for (const payload of incoming) {
      const key = keyOf(payload, epoch);
      if (this.seen.has(key)) continue;
      const beat = restrict(payload, epoch, Infinity);
      if (beat === null) continue;
      this.seen.add(key);
      this.items.push(store(beat, epoch));
    }
    // Con la cámara de desempate: en una disociación una P y una R pueden caer
    // en el mismo milisegundo, y quien recorre los latidos necesita un orden.
    this.items.sort(
      (a, b) => a.beat.t_s - b.beat.t_s || a.beat.kind.localeCompare(b.beat.kind)
    );
  }

  /** Las que tocan `[t0S, t1S]`, en orden. */
  between(t0S: number, t1S: number, drawnUntilS: number): BeatAnnotationPayload[] {
    const found: BeatAnnotationPayload[] = [];
    for (const item of this.items) {
      if (item.lastS < t0S || item.firstS > t1S) continue;
      const beat = drawn(item, drawnUntilS);
      // Se vuelve a mirar con lo que queda: lo que tocaba la ventana pudo ser
      // justo la onda que aún no está dibujada.
      if (beat === null) continue;
      const [firstS, lastS] = extentOf(beat);
      if (lastS >= t0S && firstS <= t1S) found.push(beat);
    }
    return found;
  }

  /** La más próxima a `tS`. Se mide contra la extensión del latido y no contra
   * su R: con el corazón rápido, el final de una T queda más cerca de la R
   * siguiente que de la suya. Entre dos que contienen el instante —una P suelta
   * sobre una T— desempata la R, o el pico de la P. */
  nearest(
    tS: number,
    drawnUntilS: number,
    accept?: Accept
  ): BeatAnnotationPayload | null {
    let best: BeatAnnotationPayload | null = null;
    let bestGap = Infinity;
    let bestCenter = Infinity;
    for (const item of this.items) {
      const beat = drawn(item, drawnUntilS);
      if (beat === null || (accept && !accept(beat))) continue;
      const [firstS, lastS] = extentOf(beat);
      const gap = Math.max(firstS - tS, tS - lastS, 0);
      const center = Math.abs(beat.t_s - tS);
      if (gap < bestGap || (gap === bestGap && center < bestCenter)) {
        best = beat;
        bestGap = gap;
        bestCenter = center;
      }
    }
    return best;
  }

  /** El latido cuya R está más cerca de `tS`. Aquí sí cuenta la R y no la
   * extensión: es a ella a la que se engancha una marca. */
  nearestR(tS: number, drawnUntilS: number): BeatAnnotationPayload | null {
    let best: BeatAnnotationPayload | null = null;
    for (const item of this.items) {
      const beat = drawn(item, drawnUntilS);
      if (beat === null || beat.qrs === null) continue;
      if (best === null || Math.abs(beat.t_s - tS) < Math.abs(best.t_s - tS)) best = beat;
    }
    return best;
  }

  /** Descarta lo que terminó antes de `tS`, contra la cabeza del directo. */
  prune(tS: number): void {
    this.items = this.items.filter((item) => item.lastS >= tS);
    this.seen = new Set(this.items.map((item) => item.key));
  }

  clear(): void {
    this.items = [];
    this.seen.clear();
    this.currentEpoch = null;
  }
}

function keyOf(beat: BeatAnnotationPayload, epoch: number): string {
  return `${epoch}:${beat.kind}:${beat.index}`;
}

function store(beat: BeatAnnotationPayload, epoch: number): StoredAnnotation {
  const [firstS, lastS] = extentOf(beat);
  return { key: keyOf(beat, epoch), epoch, firstS, lastS, beat };
}

/** Del inicio de su primera onda al final de la última. */
export function extentOf(beat: BeatAnnotationPayload): [number, number] {
  let firstS = Infinity;
  let lastS = -Infinity;
  for (const wave of [beat.p, beat.qrs, beat.st, beat.t]) {
    if (wave === null) continue;
    firstS = Math.min(firstS, beat.t_s + wave.onset_s);
    lastS = Math.max(lastS, beat.t_s + wave.offset_s);
  }
  return [firstS, lastS];
}

function drawn(item: StoredAnnotation, untilS: number): BeatAnnotationPayload | null {
  // El caso corriente: ya está entera en el papel.
  if (item.lastS <= untilS) return item.beat;
  if (item.firstS > untilS) return null;
  return restrict(item.beat, -Infinity, untilS);
}

/** El latido con solo las ondas que caben enteras en `[fromS, untilS]`, o
 * `null` si no queda ninguna. Un intervalo se va con cualquiera de las ondas
 * que lo delimitan. */
function restrict(
  beat: BeatAnnotationPayload,
  fromS: number,
  untilS: number
): BeatAnnotationPayload | null {
  const fit = <W extends { onset_s: number; offset_s: number }>(
    wave: W | null
  ): W | null =>
    wave !== null &&
    beat.t_s + wave.onset_s >= fromS - ROUNDING_S &&
    beat.t_s + wave.offset_s <= untilS + ROUNDING_S
      ? wave
      : null;
  const p = fit(beat.p);
  const qrs = fit(beat.qrs);
  const st = fit(beat.st);
  const t = fit(beat.t);
  if (!p && !qrs && !st && !t) return null;
  if (p === beat.p && qrs === beat.qrs && st === beat.st && t === beat.t) return beat;
  const { pr, qrs: qrsMs, qt, rr, qtc } = beat.intervals_ms;
  return {
    ...beat,
    p,
    qrs,
    st,
    t,
    intervals_ms: {
      pr: p && qrs ? pr : null,
      qrs: qrs ? qrsMs : null,
      qt: qrs && t ? qt : null,
      rr: qrs ? rr : null,
      qtc: qrs && t ? qtc : null,
    },
  };
}
