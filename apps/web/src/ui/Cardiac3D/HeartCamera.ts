/** Vistas anatómicas estándar.
 *
 * El spec descarta la cámara libre: en una herramienta clínica, una vista sin
 * nombre no se puede comunicar ni reproducir. Se orbita desde un preset, y el
 * preset siempre se puede recuperar.
 *
 * Coordenadas en el sistema del modelo tal y como lo escribe
 * `docs/fase-d/build-heart-model.py`: Y hacia la cabeza, Z hacia el frente del
 * paciente, X hacia su izquierda. */
export const CAMERA_PRESETS = {
  anterior: [0, 0, 1],
  posterior: [0, 0, -1],
  left: [1, 0, 0],
  right: [-1, 0, 0],
  superior: [0, 1, 0],
  inferior: [0, -1, 0],
  // De frente al corte de cuatro cámaras (`heart-cut.ts`).
  fourChamber: [0.1893, 0.9439, 0.2708],
} as const satisfies Record<string, readonly [number, number, number]>;

export type CameraPreset = keyof typeof CAMERA_PRESETS;

/** Qué eje del modelo apunta hacia arriba en la pantalla, por vista.
 *
 * En las cuatro vistas de perfil es la cabeza del paciente. En la superior y
 * la inferior no puede serlo —la cámara mira justo por ese eje— y se usa el
 * frente del paciente, que es como se orienta un corte axial: anterior arriba.
 *
 * Antes esto no se declaraba. Las vistas superior e inferior llevaban un Z de
 * 0,001 para que la orientación no degenerara, y con eso *no* degeneraba pero
 * quedaba indefinida: el corazón salía girado en diagonal, distinto según el
 * redondeo. Y una silueta girada ocupa en vertical hasta su diagonal, así que
 * además se salía del encuadre.
 *
 * En la de cuatro cámaras, arriba es la base del corazón y abajo la punta: las
 * aurículas encima de los ventrículos y el lado izquierdo del paciente a la
 * derecha, como en cualquier lámina. */
export const CAMERA_UP = {
  anterior: [0, 1, 0],
  posterior: [0, 1, 0],
  left: [0, 1, 0],
  right: [0, 1, 0],
  superior: [0, 0, 1],
  inferior: [0, 0, 1],
  fourChamber: [-0.5037, 0.3303, -0.7993],
} as const satisfies Record<CameraPreset, readonly [number, number, number]>;

export const DEFAULT_PRESET: CameraPreset = "anterior";

/** Campo de visión vertical de la escena, en grados. Tiene que coincidir con
 * el `fov` que `HeartScene` le pasa a la cámara: de ahí sale la distancia. */
export const CAMERA_FOV_DEG = 35;

/** Media caja del modelo en cada eje, medida sobre `heart.glb`. La escala viene
 * de los moldes de la fuente, normalizados a altura 1; las paredes le añaden su
 * grosor por fuera. */
export const MODEL_HALF_EXTENTS = { x: 0.325, y: 0.513, z: 0.302 } as const;

/** Radio de la esfera que envuelve el modelo: 0,678, la diagonal de esa caja.
 *
 * Ya no se usa para encuadrar —para eso está la silueta de cada vista— pero
 * sigue siendo el suelo del zoom: por dentro de esa esfera la cámara puede
 * meterse en la geometría. Es exactamente lo que pasaba con la distancia de
 * 0,32 que había antes, que dejaba la cámara *dentro* del corazón y llenaba el
 * panel con una pared de un solo color. De ahí venía la impresión de que el
 * modelo era un bloque gris sin cavidades. */
export const MODEL_BOUNDING_RADIUS = Math.hypot(
  MODEL_HALF_EXTENTS.x,
  MODEL_HALF_EXTENTS.y,
  MODEL_HALF_EXTENTS.z
);

/** Aire alrededor de la silueta. Un 8%: lo justo para que el corazón no toque
 * los bordes del panel. */
export const FRAMING_MARGIN = 1.08;

const HALF_FOV_RAD = (CAMERA_FOV_DEG / 2) * (Math.PI / 180);

/** Mitad de la silueta que presenta el modelo en una vista, separada en sus
 * dos ejes de pantalla, en unidades de escena.
 *
 * Es la proyección de la caja sobre cada eje de la pantalla. En las seis vistas
 * que miran por un eje coincide con la cara perpendicular: de frente se ve el
 * alzado (0,325 × 0,513) y desde arriba la planta, que es bastante más pequeña.
 *
 * Vertical y horizontal van por separado porque el encuadre las trata
 * distinto: el `fov` de una cámara en perspectiva es el vertical, y el
 * horizontal sale de multiplicarlo por la proporción del lienzo. Mientras el
 * panel fue una franja apaisada bastaba con la mayor de las dos —el ancho
 * sobraba siempre—; con el marco alto que ocupa el sobrante del ECG ya no. */
export function silhouetteHalfExtents(preset: CameraPreset): {
  up: number;
  right: number;
} {
  if (preset === "fourChamber") return FOUR_CHAMBER_SECTION;
  const up = CAMERA_UP[preset];
  const [dx, dy, dz] = CAMERA_PRESETS[preset];
  const [ux, uy, uz] = up;
  return {
    up: projectedHalfExtent(up),
    right: projectedHalfExtent([uy * dz - uz * dy, uz * dx - ux * dz, ux * dy - uy * dx]),
  };
}

/** Media extensión de la sección de cuatro cámaras y su altura sobre el centro,
 * medidas en `heart.glb`. Esa vista no encuadra el corazón sino el corte, que es
 * lo que tiene delante: la mitad de encima se ha quitado. */
const FOUR_CHAMBER_SECTION = { up: 0.365, right: 0.295 } as const;
const FOUR_CHAMBER_DEPTH = 0.055;

/** Lo que ocupa la caja del modelo a lo largo de una dirección. */
function projectedHalfExtent(axis: readonly [number, number, number]): number {
  const { x, y, z } = MODEL_HALF_EXTENTS;
  const length = Math.hypot(...axis);
  return (Math.abs(axis[0]) * x + Math.abs(axis[1]) * y + Math.abs(axis[2]) * z) / length;
}

/** La mayor de las dos semiextensiones de la silueta. Sigue siendo lo que
 * encuadra un panel al menos tan ancho como alto. */
export function silhouetteRadius(preset: CameraPreset): number {
  const { up, right } = silhouetteHalfExtents(preset);
  return Math.max(up, right);
}

/** Radio que de verdad hay que encuadrar en un lienzo de esa proporción.
 *
 * `aspect` es ancho/alto. Por encima de 1 manda la vertical y esto devuelve lo
 * mismo que `silhouetteRadius`: es el caso que ya había. Por debajo de 1 —un
 * marco más alto que ancho— el campo horizontal se estrecha en esa misma
 * proporción, y encuadrar por la vertical recorta el corazón por los costados
 * sin avisar. Dividir la semiextensión horizontal por la proporción es
 * exactamente lo que hace falta para que quepan las dos.
 *
 * Se acota `aspect` a 1 por arriba a propósito: en un panel apaisado el ancho
 * sobra, pero reducir el radio por eso acercaría la cámara hasta que la
 * silueta tocara el borde superior. El aire del 8% se mantiene. */
export function framingRadius(preset: CameraPreset, aspect: number): number {
  const { up, right } = silhouetteHalfExtents(preset);
  return Math.max(up, right / Math.min(aspect, 1));
}

/** Media profundidad del modelo en la dirección de la mirada.
 *
 * Hace falta porque la proyección es en perspectiva y no ortográfica: lo que
 * tiene que caber en el encuadre no es la silueta a la distancia del centro,
 * sino la **cara de delante**, que está media profundidad más cerca y por
 * tanto se ve más grande.
 *
 * En la vista superior esto no es un detalle: el corazón mide 1,0 de alto, así
 * que su cara superior está a media unidad de ventaja. Encuadrando por el
 * plano central el modelo se salía del panel un 29% — comprobado proyectando
 * las esquinas de las nueve mallas a coordenadas de pantalla. */
export function viewDepth(preset: CameraPreset): number {
  if (preset === "fourChamber") return FOUR_CHAMBER_DEPTH;
  return projectedHalfExtent(CAMERA_PRESETS[preset]);
}

/** Distancia de la cámara para esa vista.
 *
 * `profundidad + radio/tan(fov/2)`: el primer sumando lleva la cámara hasta la
 * cara de delante del modelo y el segundo la aleja lo justo para que esa cara
 * quepa. Es la condición exacta para una caja — la esquina que más se acerca
 * al borde del encuadre es siempre una de las cuatro de esa cara.
 *
 * Sustituye a encajar la esfera envolvente, que daba una distancia única de
 * 2,17 para todas las vistas y dejaba el corazón pequeño con los lados vacíos,
 * sobre todo desde arriba, donde su silueta mide la mitad.
 *
 * El precio de encuadrar ajustado: orbitando lejos del preset el modelo puede
 * salirse por los bordes. Se arregla con la rueda, y a cambio las vistas
 * nombradas —que es como se usa esto— llenan el panel. */
export function presetDistance(preset: CameraPreset, aspect = 1): number {
  return (
    viewDepth(preset) +
    (framingRadius(preset, aspect) * FRAMING_MARGIN) / Math.tan(HALF_FOV_RAD)
  );
}

/** Límites del zoom de `OrbitControls`.
 *
 * El mínimo se queda justo fuera de la esfera envolvente: acercarse más mete
 * la cámara en la geometría. El máximo se mide contra la vista que más lejos
 * pone la cámara, para que siempre se pueda alejar de verdad. */
export const MIN_ZOOM_DISTANCE = MODEL_BOUNDING_RADIUS * 1.05;
export const MAX_ZOOM_DISTANCE =
  Math.max(...(Object.keys(CAMERA_PRESETS) as CameraPreset[]).map(presetDistance)) * 3;

/** El punto al que mira cada vista: el centro del corazón. La de cuatro cámaras
 * mira algo más abajo, para que la punta quede por encima de los mandos. */
export function presetTarget(preset: CameraPreset): [number, number, number] {
  if (preset !== "fourChamber") return [0, 0, 0];
  const [x, y, z] = CAMERA_UP.fourChamber;
  return [-0.06 * x, -0.06 * y, -0.06 * z];
}

/** Posición de la cámara para esa vista. La dirección se normaliza antes de
 * escalarla, para que la distancia al objetivo sea exactamente la calculada. */
export function presetPosition(
  preset: CameraPreset,
  aspect = 1
): [number, number, number] {
  const [x, y, z] = CAMERA_PRESETS[preset];
  const length = Math.hypot(x, y, z);
  const distance = presetDistance(preset, aspect) / length;
  const [tx, ty, tz] = presetTarget(preset);
  return [tx + x * distance, ty + y * distance, tz + z * distance];
}
