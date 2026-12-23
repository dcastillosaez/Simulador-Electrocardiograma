/** Estructuras del modelo, por nombre. El contrato con el modelo anatómico.
 *
 * Nunca por índice: el orden de los nodos de un GLB cambia al reexportar, y
 * el fallo sería silencioso —el ventrículo latiendo y la aorta encogiéndose—
 * en vez de un error. Aquí, si falta un nombre, la carga falla con un
 * mensaje que dice cuál.
 *
 * Cada una es una **pared**: un sólido hueco con el grosor que le toca a esa
 * cámara o a ese vaso, por dentro del cual corre la sangre. El tabique no es una
 * estructura aparte: es la pared que comparten los dos ventrículos. Las genera
 * `docs/fase-i/build-chambers.py` a partir de BodyParts3D, que solo trae los
 * moldes de las cavidades; ver `docs/fase-i/camaras-huecas.md`. */
export const HEART_NODE_NAMES = [
  "LeftAtrium",
  "RightAtrium",
  "LeftVentricle",
  "RightVentricle",
  "Aorta",
  "PulmonaryArtery",
  "PulmonaryVeins",
  "SuperiorVenaCava",
  "InferiorVenaCava",
] as const;

export type HeartNodeName = (typeof HEART_NODE_NAMES)[number];

/** La sangre que contiene cada estructura, como malla propia. Las de un mismo
 * circuito se tocan a través de las válvulas: son una sola luz troceada para
 * poder aislar una cámara con su contenido. */
export function bloodNodeName(name: HeartNodeName): `Blood${HeartNodeName}` {
  return `Blood${name}`;
}

/** Lo mínimo que hace falta de un `Object3D` para buscar por nombre. Tiparlo así
 * en vez de contra `THREE.Object3D` mantiene este módulo comprobable sin
 * instanciar Three.js. */
export interface Object3DLike {
  name: string;
  children: Object3DLike[];
}

export type HeartNodes = Record<HeartNodeName, Object3DLike>;

function bindByName(
  root: Object3DLike,
  nodeName: (name: HeartNodeName) => string,
  what: string
): HeartNodes {
  const wanted = new Map(HEART_NODE_NAMES.map((name) => [nodeName(name), name]));
  const found: Partial<HeartNodes> = {};

  const visit = (node: Object3DLike): void => {
    const name = wanted.get(node.name);
    if (name !== undefined) found[name] = node;
    for (const child of node.children) visit(child);
  };
  visit(root);

  const missing = HEART_NODE_NAMES.filter((name) => found[name] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `El modelo no trae ${what}: ${missing.map(nodeName).join(", ")}. ` +
        "Regenera heart.glb con docs/fase-i/build-chambers.py."
    );
  }
  return found as HeartNodes;
}

/** Las paredes. */
export function bindHeartNodes(root: Object3DLike): HeartNodes {
  return bindByName(root, (name) => name, "estas estructuras");
}

/** La sangre de cada estructura. */
export function bindBloodNodes(root: Object3DLike): HeartNodes {
  return bindByName(root, bloodNodeName, "la sangre de estas estructuras");
}
