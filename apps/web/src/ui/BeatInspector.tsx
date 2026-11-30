import type { KeyboardEvent } from "react";
import { beatIntervals, beatTitle } from "../measure/beat-text";
import type { BeatAnnotationPayload } from "../types/ws-messages";
import styles from "./BeatInspector.module.css";

export interface BeatInspectorProps {
  beat: BeatAnnotationPayload | null;
  /** Qué lugar ocupa entre los del papel, desde 1. `null` sin latido elegido. */
  position: number | null;
  total: number;
  onStep: (direction: 1 | -1) => void;
}

/** La ficha de un latido del trazado congelado, y el paso de uno a otro.
 *
 * Son los números de **este** latido, los que dice el motor; los del apartado
 * del ritmo son la media de diez segundos, y pueden no coincidir: en un Mobitz
 * I ninguno de los PR es la media.
 *
 * Re Pág y Av Pág, y no las flechas: en el trazado ya mueven el cursor por
 * muestras, y que la misma tecla haga dos cosas según dónde esté el foco es
 * como se acaba midiendo otra cosa. */
export function BeatInspector({ beat, position, total, onStep }: BeatInspectorProps) {
  if (total === 0) return <p>No hay latidos anotados en este trazado.</p>;

  const atStart = position === 1;
  const atEnd = position === total;
  const handleKeyDown = (event: KeyboardEvent) => {
    const direction = beatStepOf(event.key);
    if (direction === null) return;
    event.preventDefault();
    onStep(direction);
  };

  return (
    <div
      className={styles.inspector}
      role="group"
      aria-label="Paso por latido"
      onKeyDown={handleKeyDown}
    >
      <div className={styles.row}>
        {/* `aria-disabled` y no `disabled`: al llegar al último, un botón
            deshabilitado pierde el foco y quien va con teclado se queda sin
            sitio. */}
        <button
          type="button"
          className={styles.step}
          aria-disabled={atStart}
          aria-keyshortcuts="PageUp"
          title="Re Pág"
          onClick={() => !atStart && onStep(-1)}
        >
          Anterior
        </button>
        <span className={styles.position}>{position === null ? `${total} latidos` : `${position} de ${total}`}</span>
        <button
          type="button"
          className={styles.step}
          aria-disabled={atEnd}
          aria-keyshortcuts="PageDown"
          title="Av Pág"
          onClick={() => !atEnd && onStep(1)}
        >
          Siguiente
        </button>
      </div>
      {/* Una sola región viva con todo lo que cambia: si cada cifra anunciara
          lo suyo, un paso serían seis avisos. */}
      <p className={styles.srOnly} role="status">
        {beat && position !== null ? announcementOf(beat, position, total) : ""}
      </p>
      {beat && (
        <>
          <p className={styles.title}>{beatTitle(beat)}</p>
          <dl className={styles.values}>
            {beatIntervals(beat).map(({ name, text }) => (
              <div key={name} className={styles.pair}>
                <dt>{name}</dt>
                <dd>{text}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </div>
  );
}

/** La dirección que pide una tecla, o `null`. La comparte el trazado, donde
 * hacen lo mismo. */
export function beatStepOf(key: string): 1 | -1 | null {
  if (key === "PageDown") return 1;
  if (key === "PageUp") return -1;
  return null;
}

function announcementOf(
  beat: BeatAnnotationPayload,
  position: number,
  total: number
): string {
  const values = beatIntervals(beat)
    .filter(({ value }) => value !== null)
    .map(({ name, text }) => `${name} ${text}`);
  return [`${beatTitle(beat)}, ${position} de ${total}`, ...values].join(". ");
}
