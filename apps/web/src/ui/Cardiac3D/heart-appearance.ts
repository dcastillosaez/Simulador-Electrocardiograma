import { HEART_NODE_NAMES, type HeartNodeName } from "./heart-nodes";

/** Aspecto y agrupación de cada estructura. Es la capa que convierte nueve
 * mallas grises indistinguibles en un corazón legible.
 *
 * Dos materias, dos códigos. La **pared** es tejido y lleva colores de tejido:
 * músculo en las cámaras, más pálido cuanto más fino, y el tono de cada vaso. La
 * **sangre** lleva el convenio de cualquier atlas —circuito izquierdo en rojo,
 * derecho en azul— porque es la que lo merece: el color dice qué lleva dentro la
 * cámara, no de qué está hecha. Mientras el modelo eran moldes macizos las dos
 * cosas se confundían en una. */

/** A qué circuito pertenece. Decide la familia de color. */
export type Circuit = "systemic" | "pulmonary";

/** Qué clase de estructura es. Decide el acabado: una cámara es músculo y
 * sangre vistos a través de una pared mate; un gran vaso es una superficie
 * tensa y algo más brillante. Separarlos evita que doce rojos distintos
 * acaben pareciendo el mismo. */
export type StructureKind = "chamber" | "vessel";

/** Grupos conmutables. Son los que un docente pide de verdad —"enséñame solo
 * los ventrículos"— y no una lista exhaustiva de nodos. */
export type HeartGroup =
  | "ventricles"
  | "atria"
  | "vessels"
  | "valves"
  | "conduction";

export interface Appearance {
  /** Color base en hexadecimal, listo para `THREE.Color`. */
  color: number;
  circuit: Circuit;
  kind: StructureKind;
  group: HeartGroup;
  /** Rugosidad del material. Las cámaras algo más mate que los vasos. */
  roughness: number;
}

/** Tabla, no cadena de condicionales: añadir una estructura al modelo tiene que
 * ser añadir una fila. Cuando el `.glb` se reconstruya con las coronarias, entran
 * aquí.
 *
 * Los tonos se separan por lo que se ve en un corazón abierto: el ventrículo
 * izquierdo es el rojo más oscuro y más mate, porque es el músculo más grueso;
 * las aurículas son más claras; las arterias tiran a marfil, que es el color de
 * una pared elástica, y las venas a un gris azulado. */
export const APPEARANCE: Record<HeartNodeName, Appearance> = {
  LeftVentricle: {
    color: 0xa8453c,
    circuit: "systemic",
    kind: "chamber",
    group: "ventricles",
    roughness: 0.62,
  },
  LeftAtrium: {
    color: 0xcf8069,
    circuit: "systemic",
    kind: "chamber",
    group: "atria",
    roughness: 0.62,
  },
  Aorta: {
    color: 0xe3b79b,
    circuit: "systemic",
    kind: "vessel",
    group: "vessels",
    roughness: 0.42,
  },
  PulmonaryVeins: {
    color: 0xe39a92,
    circuit: "systemic",
    kind: "vessel",
    group: "vessels",
    roughness: 0.42,
  },
  RightVentricle: {
    color: 0xbd6455,
    circuit: "pulmonary",
    kind: "chamber",
    group: "ventricles",
    roughness: 0.62,
  },
  RightAtrium: {
    color: 0xb98a86,
    circuit: "pulmonary",
    kind: "chamber",
    group: "atria",
    roughness: 0.62,
  },
  PulmonaryArtery: {
    color: 0xc3b4c4,
    circuit: "pulmonary",
    kind: "vessel",
    group: "vessels",
    roughness: 0.42,
  },
  SuperiorVenaCava: {
    color: 0x8f9fb8,
    circuit: "pulmonary",
    kind: "vessel",
    group: "vessels",
    roughness: 0.42,
  },
  InferiorVenaCava: {
    color: 0x8f9fb8,
    circuit: "pulmonary",
    kind: "vessel",
    group: "vessels",
    roughness: 0.42,
  },
};

/** La sangre de cada circuito. `fluid` es el volumen translúcido que llena la
 * luz; `cell`, las partículas que enseñan por dónde va. Las partículas son más
 * claras que el líquido para que se lean dentro de él. */
export const BLOOD_APPEARANCE: Record<Circuit, { fluid: number; cell: number }> = {
  systemic: { fluid: 0xd8202c, cell: 0xff6a5c },
  pulmonary: { fluid: 0x2a5fd0, cell: 0x74a8ff },
};

/** Aspecto de las válvulas. Una fila por válvula y no por valva: las tres
 * sigmoideas de una aórtica son la misma pieza de tejido vistas por tres
 * sitios, y darles colores distintos sugeriría una diferencia que no existe.
 *
 * Es tejido fibroso, y en un corazón abierto se ve blanco nacarado contra el
 * rojo de todo lo demás — de las pocas cosas de la anatomía cardíaca que se
 * reconocen por el color antes que por la forma.
 *
 * Las cuatro comparten color a propósito. Cuál es cuál se lee por dónde está y
 * por el rótulo del panel; teñirlas de cuatro tonos distintos gastaría cuatro
 * colores en una distinción que la posición ya da, y dejaría la escena sin
 * margen para las coronarias del día que lleguen. */
export const VALVE_APPEARANCE: Appearance = {
  color: 0xf5efe2,
  circuit: "systemic",
  kind: "vessel",
  group: "valves",
  // Menos mate que una cavidad y menos que un vaso: una valva sana es lisa y
  // brilla. Ese reflejo es lo que hace legible su movimiento cuando gira
  // dentro de una cámara translúcida.
  roughness: 0.28,
};

/** Los grupos que se pueden aislar. Una cámara se aísla con su sangre dentro: la
 * pared sola no explica nada.
 *
 * La conducción vive dentro de la pared y solo se ve bien con el resto en
 * fantasma. Aislarla la enciende aunque su capa esté apagada (ver
 * `HeartScene`). */
export const HEART_GROUPS = [
  "ventricles",
  "atria",
  "vessels",
  "valves",
  "conduction",
] as const;

/** Qué estructuras caen en cada grupo. Se deriva de la tabla en vez de
 * escribirse aparte: dos listas que hay que mantener a la vez se
 * desincronizan siempre. */
export function nodesInGroup(group: HeartGroup): HeartNodeName[] {
  return HEART_NODE_NAMES.filter((name) => APPEARANCE[name].group === group);
}

/** Estructuras visibles con los grupos activos dados.
 *
 * Ningún grupo activo significa *todo* visible, no nada. Es la diferencia
 * entre un filtro y un interruptor: quien no ha tocado los conmutadores
 * espera ver el corazón entero, y quien los apaga todos ha vuelto al punto de
 * partida, no a una pantalla negra que parece un fallo de carga. */
export function groupIsVisible(
  group: HeartGroup,
  active: ReadonlySet<HeartGroup>
): boolean {
  return active.size === 0 || active.has(group);
}

export function visibleNodes(active: ReadonlySet<HeartGroup>): Set<HeartNodeName> {
  return new Set(
    HEART_NODE_NAMES.filter((name) => groupIsVisible(APPEARANCE[name].group, active))
  );
}

/** Opacidad efectiva de una estructura.
 *
 * Las estructuras ocultas no se apagan del todo: se dejan como un fantasma muy
 * tenue. Un ventrículo aislado flotando en el vacío pierde la referencia de
 * dónde estaba, y recuperarla cuesta un giro de cámara entero. Con el resto
 * insinuado, el aislamiento sigue leyéndose y la orientación no se pierde.
 *
 * Devuelve 1 exacto cuando no hay nada que mezclar, porque un material
 * transparente con opacidad 1 sigue pasando por el camino de mezclado del
 * renderizador y ordena mal contra los opacos. */
export const GHOST_OPACITY = 0.06;

export function opacityFor(
  name: HeartNodeName,
  visible: ReadonlySet<HeartNodeName>,
  baseOpacity: number
): number {
  if (!visible.has(name)) return GHOST_OPACITY;
  return baseOpacity;
}
