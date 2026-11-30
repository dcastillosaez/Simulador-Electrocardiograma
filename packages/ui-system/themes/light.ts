import { palette } from "../tokens/tokens";
import type { Theme } from "./types";

/** Papel de ECG. No es un tema inventado: son los colores que el renderer ya
 * tenía escritos a mano antes de esta entrega. Existe además por una razón
 * estructural — con un solo tema la costura de intercambio no se ejercita
 * nunca, y se descubre que no funciona el día que hace falta. */
export const lightTheme: Theme = {
  name: "light",
  ecg: {
    background: palette.paperWhite,
    gridMinor: palette.paperGridDim,
    gridMajor: palette.paperGridBright,
    trace: palette.paperInk,
    calibration: palette.ink700,
    cursor: palette.paperGridBright,
    annotation: palette.markBlue,
  },
  panel: {
    background: palette.paperWhite,
    border: palette.paperGridDim,
    hover: palette.paperGridDim,
    // Sobre papel el escalón va al revés que en el monitor: un gris muy claro
    // sobre blanco. La jerarquía es la misma; el sentido del contraste, no.
    inset: palette.ink100,
  },
  inspector: {
    ok: palette.signalOk,
    warning: palette.signalWarning,
    critical: palette.signalError,
  },
  axis: {
    normal: palette.axisNormal,
    left: palette.axisLeft,
    right: palette.axisRight,
    extreme: palette.axisExtreme,
  },
  text: {
    primary: palette.ink900,
    muted: palette.ink700,
  },
  surface: {
    background: palette.paperWhite,
  },
};
