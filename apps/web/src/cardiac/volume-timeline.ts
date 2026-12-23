import type { MechanicalEventPayload, ValveEventPayload } from "../types/ws-messages";

/** Cuánta sangre hay en el ventrículo, y cuánta ha salido, en cada instante.
 *
 * Los instantes y las proporciones los manda el servidor con cada latido: cuándo
 * abre y cierra cada válvula, qué fracción se expulsa y cuánto del llenado es
 * pasivo. Aquí solo se recorre la curva que definen, igual que
 * `contraction-curve` recorre una contracción. De ahí salen, sin declararlos en
 * ningún sitio, los hechos que hacen que esto sea una bomba y no un globo que
 * late:
 *
 * - En las dos fases isovolumétricas el volumen no cambia, porque no hay ninguna
 *   válvula abierta por la que cambiar.
 * - El ventrículo se queda vacío hasta que se abre la mitral. No se rellena
 *   durante la eyección.
 * - Una diástole corta llena poco, y el latido siguiente expulsa poco.
 * - Sin sístole auricular falta el último tramo del llenado. Y una aurícula que
 *   se contrae contra la válvula cerrada no aporta nada.
 *
 * Todo va en fracción del ventrículo lleno: 1 es el volumen telediastólico de
 * referencia. Sin React ni Three.js, como sus hermanas. */

/** Lo que vale un ciclo de una sesión guardada antes de que el servidor mandara
 * volúmenes. Son los mismos números que declara `MechanicalProfile`. */
const LEGACY = {
  ejection_fraction: 0.6,
  passive_filling_fraction: 0.8,
  filling_time_constant_s: 0.07,
} as const;

/** Constante del goteo que sigue al llenado rápido. En una diástole larga sin
 * aurícula que remate, el ventrículo acaba llenándose igual, pero despacio. */
const SLOW_FILLING_S = 1.2;

/** Una eyección normal vacía 0,6 en unos 270 ms, con el pico al primer tercio.
 * Es la referencia de «caudal máximo»: contra ella, una taquicardia que expulsa
 * poco abre poco las sigmoideas. */
const REFERENCE_PEAK_FLOW = (16 / 9) * (0.6 / 0.27);

export interface VolumeCycle {
  closeAvS: number;
  openSemilunarS: number;
  closeSemilunarS: number;
  openAvS: number;
  /** Volumen al empezar la sístole y al acabarla. */
  endDiastolic: number;
  endSystolic: number;
  /** Lo expulsado por todos los latidos anteriores. Es la posición de la
   * columna de sangre: con ella el instante basta para saber dónde está cada
   * partícula, sin arrastrar nada de un fotograma al siguiente. */
  ejectedBefore: number;
  passive: number;
  tauS: number;
}

interface AtrialKick {
  startS: number;
  peakS: number;
  amplitude: number;
}

/** Fracción expulsada cuando ha pasado la fracción `u` de la eyección. El caudal
 * es máximo al primer tercio y se apaga con suavidad, como en un Doppler. */
export function ejectedFraction(u: number): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  return u * u * (6 - 8 * u + 3 * u * u);
}

function smooth(u: number): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  return 0.5 * (1 - Math.cos(Math.PI * u));
}

export class VolumeTimeline {
  private cycles: (VolumeCycle & { key: string })[] = [];
  private kicks: (AtrialKick & { key: string })[] = [];
  private seen = new Set<string>();

  get size(): number {
    return this.cycles.length;
  }

  push(
    events: readonly MechanicalEventPayload[],
    valves: readonly ValveEventPayload[],
    epoch = 0
  ): void {
    // Primero las aurículas: la sístole auricular de este mismo mensaje es la
    // que remata el llenado del ventrículo que viene a continuación.
    for (const event of events) {
      if (event.chamber !== "atria") continue;
      const key = `a:${epoch}:${event.index}`;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      this.kicks.push({
        key,
        startS: event.t_start_s,
        peakS: event.t_peak_s,
        amplitude: event.amplitude,
      });
    }
    const fresh = valves
      .filter((valve) => !this.seen.has(`v:${epoch}:${valve.index}`))
      .sort((a, b) => a.t_close_av_s - b.t_close_av_s);
    for (const valve of fresh) {
      const key = `v:${epoch}:${valve.index}`;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      const previous = this.cycles[this.cycles.length - 1];
      const endDiastolic = previous ? this.fillingAt(previous, valve.t_close_av_s) : 1;
      const fraction = valve.ejection_fraction ?? LEGACY.ejection_fraction;
      this.cycles.push({
        key,
        closeAvS: valve.t_close_av_s,
        openSemilunarS: valve.t_open_semilunar_s,
        closeSemilunarS: valve.t_close_semilunar_s,
        openAvS: valve.t_open_av_s,
        endDiastolic,
        // El ventrículo se vacía hasta donde le deja su fuerza, venga de donde
        // venga: si llega a medio llenar expulsa menos, no se vacía más.
        endSystolic: Math.min(endDiastolic, 1 - fraction),
        ejectedBefore: previous
          ? previous.ejectedBefore + previous.endDiastolic - previous.endSystolic
          : 0,
        passive: valve.passive_filling_fraction ?? LEGACY.passive_filling_fraction,
        tauS: valve.filling_time_constant_s ?? LEGACY.filling_time_constant_s,
      });
    }
  }

  /** Volumen del ventrículo mientras se llena tras el ciclo `cycle`. */
  private fillingAt(cycle: VolumeCycle, tS: number): number {
    const since = tS - cycle.openAvS;
    if (since <= 0) return cycle.endSystolic;
    const x = since / cycle.tauS;
    const rapid = 1 - (1 + x) * Math.exp(-x);
    // Lo que falta después del llenado rápido lo ponen la aurícula, si se
    // contrae con la válvula abierta, o el goteo.
    let missing = Math.exp(-Math.max(0, since - 4 * cycle.tauS) / SLOW_FILLING_S);
    for (const kick of this.kicks) {
      if (kick.startS >= tS || kick.peakS <= cycle.openAvS) continue;
      const span = Math.max(1e-3, kick.peakS - kick.startS);
      const given =
        smooth((tS - kick.startS) / span) - smooth((cycle.openAvS - kick.startS) / span);
      missing *= 1 - Math.min(1, Math.max(0, kick.amplitude * given));
    }
    const share = cycle.passive * rapid + (1 - cycle.passive) * (1 - missing);
    return cycle.endSystolic + (1 - cycle.endSystolic) * share;
  }

  private cycleAt(tS: number): VolumeCycle | null {
    let current: VolumeCycle | null = null;
    for (const cycle of this.cycles) {
      if (cycle.closeAvS > tS) break;
      current = cycle;
    }
    return current;
  }

  /** Volumen del ventrículo en `tS`. Antes del primer latido está lleno. */
  volumeAt(tS: number): number {
    const cycle = this.cycleAt(tS);
    if (cycle === null) return this.cycles[0]?.endDiastolic ?? 1;
    if (tS <= cycle.closeSemilunarS) {
      return cycle.endDiastolic - this.strokeAt(cycle, tS);
    }
    return this.fillingAt(cycle, tS);
  }

  private strokeAt(cycle: VolumeCycle, tS: number): number {
    const span = Math.max(1e-3, cycle.closeSemilunarS - cycle.openSemilunarS);
    return (
      (cycle.endDiastolic - cycle.endSystolic) *
      ejectedFraction((tS - cycle.openSemilunarS) / span)
    );
  }

  /** Todo lo expulsado hasta `tS`. Solo crece, y solo durante la eyección. */
  ejectedAt(tS: number): number {
    const cycle = this.cycleAt(tS);
    if (cycle === null) return this.cycles[0]?.ejectedBefore ?? 0;
    return cycle.ejectedBefore + this.strokeAt(cycle, tS);
  }

  /** Caudal por las sigmoideas, de 0 a 1 sobre el de un latido normal. */
  outflowAt(tS: number): number {
    const cycle = this.cycleAt(tS);
    if (cycle === null) return 0;
    const span = Math.max(1e-3, cycle.closeSemilunarS - cycle.openSemilunarS);
    const u = (tS - cycle.openSemilunarS) / span;
    if (u <= 0 || u >= 1) return 0;
    const rate = ((cycle.endDiastolic - cycle.endSystolic) / span) * 12 * u * (1 - u) ** 2;
    return Math.min(1, rate / REFERENCE_PEAK_FLOW);
  }

  /** Descarta lo que ya no puede influir en `tS`. Conserva el último ciclo
   * anterior: es el que dice con cuánta sangre empezó el siguiente. */
  prune(tS: number): void {
    let keepFrom = 0;
    for (let i = 0; i < this.cycles.length; i += 1) {
      if (this.cycles[i].closeAvS <= tS) keepFrom = i;
    }
    if (keepFrom > 0) this.cycles = this.cycles.slice(keepFrom);
    const oldest = Math.min(tS, this.cycles[0]?.openAvS ?? tS);
    this.kicks = this.kicks.filter((kick) => kick.peakS >= oldest);
    this.seen = new Set([...this.cycles, ...this.kicks].map((item) => item.key));
  }

  clear(): void {
    this.cycles = [];
    this.kicks = [];
    this.seen.clear();
  }
}
