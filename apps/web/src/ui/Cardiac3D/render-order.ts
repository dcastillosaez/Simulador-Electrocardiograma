/** El orden en que se dibuja el corazón.
 *
 * Con órganos huecos y translúcidos el orden no es un detalle: la sangre va
 * dentro de la pared, así que se dibuja antes que ella, y la pared se dibuja
 * detrás de una pasada que solo escribe profundidad para que se vea su cara
 * exterior y no las cuatro que atraviesa la mirada.
 *
 * Three.js dibuja primero lo opaco y después lo translúcido, cada lista por su
 * `renderOrder`. Lo de aquí arriba es de la primera; lo demás, de la segunda. */

/** Hueco por sólido cortado: su cuenta de stencil y una sección por plano. */
export const CUT_SLOT = 10;

export const RENDER_ORDER = {
  /** Secciones de la pared, desde aquí y de `CUT_SLOT` en `CUT_SLOT`. */
  wallSection: 0,
  /** La pared opaca, detrás de todas las secciones. */
  opaqueWall: 100,
  /** Valvas y conducción: van dentro, y el corte las deja a la vista. */
  inner: 101,

  bloodCells: 110,
  bloodFluid: 120,
  bloodSection: 200,
  wallDepth: 300,
  wall: 301,
  ghostDepth: 310,
  ghost: 311,
} as const;
