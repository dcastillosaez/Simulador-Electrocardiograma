import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { CardiacTimeline } from "../../cardiac/cardiac-timeline";
import { ValveTimeline } from "../../cardiac/valve-timeline";
import { VolumeTimeline } from "../../cardiac/volume-timeline";
import { ElectricalTimeline } from "../../cardiac/electrical-timeline";
import { AnnotationTimeline } from "../../cardiac/annotation-timeline";
import { HeartStateTimeline } from "../../cardiac/heart-state-timeline";
import type { PlaybackClock } from "../../cardiac/playback-clock";
import type { SessionRuntime } from "../../simulation-runtime/session-runtime";
import type {
  CardiacEventsMessage,
  HeartStateMessage,
} from "../../types/ws-messages";

export type HeartStateValues = HeartStateMessage["values"];

/** Cuánto se conserva de más por detrás de lo que abarca el papel. Un segundo
 * cubre de sobra la contracción más larga en curso. */
const PRUNE_MARGIN_S = 1;

/** Cuánto tiene que avanzar la cabeza entre dos podas. Filtrar las colas con
 * cada mensaje es trabajo tirado: crecen a unos dos eventos por segundo. */
const PRUNE_EVERY_S = 2;

export interface UseCardiacTimelineResult {
  /** En una ref y no en estado: la escribe el WebSocket y la lee el bucle de
   * dibujo sesenta veces por segundo. Guardarla en `useState` provocaría un
   * re-render de React por cada mensaje del servidor sin que cambie un solo
   * píxel del árbol, que es exactamente lo que la arquitectura de la fase C
   * excluye del camino caliente. */
  timeline: MutableRefObject<CardiacTimeline>;
  /** La coreografía valvular, por el mismo motivo y del mismo mensaje.
   *
   * Va en su propia cola y no dentro de `CardiacTimeline` porque son dos
   * preguntas distintas sobre el mismo latido: cuánto se ha contraído una
   * cámara y cuánto está abierta una válvula no comparten ni curva ni reposo
   * —una contracción parte de cero, una auriculoventricular parte de abierta—.
   * Comparten el reloj, que es lo que las mantiene sincronizadas. */
  valves: MutableRefObject<ValveTimeline>;
  /** Cuánta sangre hay en el ventrículo y cuánta ha salido. Se alimenta de los
   * mismos eventos que las válvulas: el volumen cambia cuando hay una abierta. */
  volumes: MutableRefObject<VolumeTimeline>;
  /** La secuencia eléctrica: tercera línea temporal del mismo mensaje y del
   * mismo reloj. Separada de las contracciones porque una disociación
   * electromecánica tiene que poder existir. */
  electrical: MutableRefObject<ElectricalTimeline>;
  /** Los fiduciales de cada latido, que el trazado señala y mide. */
  annotations: MutableRefObject<AnnotationTimeline>;
  /** El estado mecánico como tramos en el tiempo. Lo lee el dibujo, que en el
   * repaso puede estar seis segundos por detrás del último estado. */
  heartStates: MutableRefObject<HeartStateTimeline>;
  /** En estado sí: cambia cuatro veces por segundo como mucho, y hay
   * interfaz —modo de cada cámara— que depende de él. */
  heartState: HeartStateValues | null;
}

/** Reparte lo que llega del servidor en las líneas temporales y las poda.
 *
 * La poda va aquí, con los mensajes, y no en el bucle de dibujo del corazón:
 * el trazado también las lee y puede estar en pantalla sin la escena, y lo que
 * hace crecer una cola es justo lo que tiene que acotarla.
 *
 * `enabled` falso deja el hook montado pero sin escuchar: lo usa la escena
 * cuando las líneas temporales se las da otro (el puesto, que las comparte con
 * el repaso). Los hooks no se pueden llamar condicionalmente. */
export function useCardiacTimeline(
  runtime: SessionRuntime,
  clock: PlaybackClock,
  enabled = true
): UseCardiacTimelineResult {
  const timeline = useRef(new CardiacTimeline());
  const valves = useRef(new ValveTimeline());
  const volumes = useRef(new VolumeTimeline());
  const electrical = useRef(new ElectricalTimeline());
  const annotations = useRef(new AnnotationTimeline());
  const heartStates = useRef(new HeartStateTimeline());
  const [heartState, setHeartState] = useState<HeartStateValues | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let prunedAtS: number | null = null;
    const prune = () => {
      // Contra la cabeza del directo y no contra el cursor, que en el repaso
      // va hacia atrás: podar contra él tiraría justo el pasado que se quiere
      // mirar. El margen es lo que abarca el papel.
      const liveS = clock.liveTimeS;
      if (liveS === null) return;
      if (prunedAtS !== null && liveS - prunedAtS < PRUNE_EVERY_S) return;
      prunedAtS = liveS;
      const horizon = liveS - clock.retentionS - PRUNE_MARGIN_S;
      timeline.current.prune(horizon);
      valves.current.prune(horizon);
      volumes.current.prune(horizon);
      electrical.current.prune(horizon);
      annotations.current.prune(horizon);
      heartStates.current.prune(horizon);
    };
    const onEvents = (message: CardiacEventsMessage) => {
      const epoch = message.source_started_s ?? 0;
      timeline.current.push(message.events, epoch);
      // `?? []` y no `message.valves` a secas: una sesión guardada antes de
      // que el servidor publicara válvulas se reproduce sin ellas en vez de
      // reventar al primer mensaje.
      valves.current.push(message.valves ?? [], epoch);
      volumes.current.push(message.events, message.valves ?? [], epoch);
      // Lo mismo para la electricidad: una sesión guardada sin este campo se
      // reproduce sin impulsos.
      electrical.current.push(message.electrical ?? [], epoch);
      annotations.current.push(message.annotations ?? [], epoch);
      prune();
    };
    const onState = (message: HeartStateMessage) => {
      // Sin `t_s` —una sesión anterior a la fase H3— el estado vale desde el
      // principio, que es lo que hacía antes.
      heartStates.current.push(message.values, message.t_s ?? 0);
      setHeartState(message.values);
      prune();
    };
    // Un ritmo nuevo arranca en t=0: sin vaciar, las contracciones del ritmo
    // anterior seguirían en cola con instantes que el reloj nuevo va a
    // recorrer otra vez, y el corazón latiría al ritmo viejo un rato.
    const onStarted = () => {
      prunedAtS = null;
      timeline.current.clear();
      valves.current.clear();
      volumes.current.clear();
      electrical.current.clear();
      annotations.current.clear();
      heartStates.current.clear();
      setHeartState(null);
    };

    runtime.on("cardiacEvents", onEvents);
    runtime.on("heartState", onState);
    runtime.on("started", onStarted);
    return () => {
      runtime.off("cardiacEvents", onEvents);
      runtime.off("heartState", onState);
      runtime.off("started", onStarted);
    };
  }, [runtime, clock, enabled]);

  return { timeline, valves, volumes, electrical, annotations, heartStates, heartState };
}
