import {
  Color,
  DoubleSide,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PointsMaterial,
  type Material,
  type Plane,
} from "three";

/** Hace que una superficie translúcida se lea como la pared de algo hueco.
 *
 * Con una transparencia uniforme el corazón es una mancha rosa: no hay contorno
 * que diga dónde acaba una cámara. Una pared de verdad se ve más densa donde la
 * mirada la recorre de canto, y eso es lo que se imita: el borde de la silueta
 * se cierra y el centro deja ver lo que hay dentro. Lo que emite luz —el frente
 * de activación— tampoco se transparenta.
 *
 * Con el material opaco no hace nada. Se suma a lo que el material ya tuviera
 * inyectado, y por eso hay que llamarla la última. */
export function injectGlass(material: MeshStandardMaterial): void {
  const previous = material.onBeforeCompile;
  const previousKey = material.customProgramCacheKey();
  material.onBeforeCompile = (shader, renderer) => {
    previous.call(material, shader, renderer);
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <opaque_fragment>",
      `#ifndef OPAQUE
{
  float facing = abs(dot(normalize(normal), normalize(vViewPosition)));
  float edge = pow(1.0 - facing, 2.0);
  float glow = dot(totalEmissiveRadiance, vec3(0.22));
  diffuseColor.a = clamp(diffuseColor.a * (0.6 + 2.4 * edge) + glow, 0.0, 1.0);
}
#endif
#include <opaque_fragment>`
    );
  };
  material.customProgramCacheKey = () => `${previousKey}|glass-v2`;
}

/** Escribe profundidad y nada más. Dibujada antes que una pared translúcida,
 * deja ver solo la capa más próxima. */
export function createDepthMaterial(): MeshBasicMaterial {
  return new MeshBasicMaterial({
    colorWrite: false,
    // En la lista de lo translúcido: tiene que ir después de la sangre.
    transparent: true,
    // Un pelo por detrás de la pared, o las dos competirían por el píxel.
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
}

/** El volumen de sangre que llena una cámara. */
export function createFluidMaterial(color: number): MeshStandardMaterial {
  const material = new MeshStandardMaterial({
    color,
    roughness: 0.25,
    metalness: 0,
    transparent: true,
    opacity: FLUID_OPACITY,
    depthWrite: false,
  });
  injectGlass(material);
  return material;
}

export const FLUID_OPACITY = 0.34;
/** La sección de la sangre, en un corte: se tiene que ver que hay líquido, y a
 * través de él la pared del fondo. */
export const FLUID_SECTION_OPACITY = 0.42;

/** Lo que mide una partícula en la escena. Es la muestra de un caudal, no un
 * glóbulo: un hematíe de verdad es trescientas veces menor. */
const CELL_MM = 2.1;
/** `PointsMaterial` escala por la altura del lienzo sin contar el campo de
 * visión; esto lo compensa para los 35° de la escena. */
const POINT_FOV_FACTOR = 1 / Math.tan((35 / 2) * (Math.PI / 180));

export const CELL_SIZE_ATTRIBUTE = "aSize";

/** Las partículas, como esferas pequeñas. */
export function createCellMaterial(color: number, mmPerUnit: number): PointsMaterial {
  const material = new PointsMaterial({
    color: new Color(color),
    size: (CELL_MM / mmPerUnit) * POINT_FOV_FACTOR,
    sizeAttenuation: true,
    transparent: true,
    depthWrite: false,
  });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
attribute float ${CELL_SIZE_ATTRIBUTE};`
      )
      .replace("gl_PointSize = size;", `gl_PointSize = size * ${CELL_SIZE_ATTRIBUTE};`)
      .replace(
        "#include <fog_vertex>",
        `#include <fog_vertex>
// Un punto de tamaño cero se dibuja igual, con un píxel: el que no toca ver se
// saca de la pantalla.
if (${CELL_SIZE_ATTRIBUTE} < 0.05) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);`
      );
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <map_particle_fragment>",
      `vec2 inDisc = gl_PointCoord * 2.0 - 1.0;
float r2 = dot(inDisc, inDisc);
if (r2 > 1.0) discard;
// Una esfera iluminada desde arriba a la izquierda.
diffuseColor.rgb *= 0.6 + 0.55 * max(0.0, dot(vec3(inDisc.x, -inDisc.y, sqrt(1.0 - r2)), vec3(-0.4, 0.5, 0.77)));
diffuseColor.a *= 1.0 - smoothstep(0.75, 1.0, r2);`
    );
  };
  material.customProgramCacheKey = () => "blood-cells-v2";
  return material;
}

/** El material de las once valvas. */
export function createLeafletMaterial(color: number, roughness: number): MeshStandardMaterial {
  return new MeshStandardMaterial({
    color,
    roughness,
    metalness: 0.04,
    // Una valva es una membrana de medio milímetro: vista desde el lado de la
    // aurícula se le ve la cara interior. Sin `DoubleSide` desaparecería justo
    // desde la mitad de los ángulos de cámara.
    side: DoubleSide,
  });
}

/** Pone los planos de corte a un material. El número de planos se compila dentro
 * del sombreador, así que pasar de uno a dos exige recompilar; mover uno ya
 * existente no, que eso es un uniforme. */
export function setClipping(material: Material, planes: Plane[] | null): void {
  const before = material.clippingPlanes?.length ?? 0;
  material.clippingPlanes = planes;
  if (before !== (planes?.length ?? 0)) material.needsUpdate = true;
}

/** Pone la opacidad. `opacity` es un uniforme y se recoge sola; `transparent`
 * cambia el programa de sombreado, y el renderizador no se entera hasta que se
 * le marca `needsUpdate`. Se marca solo cuando cambia de verdad: recompilar en
 * cada movimiento del mando costaría un tirón por píxel arrastrado.
 *
 * Lo translúcido no escribe profundidad: si lo hiciera, una estructura apartada
 * taparía a la que se está mirando. */
export function setOpacity(material: Material, alpha: number): void {
  const translucent = alpha < 1;
  if (material.transparent !== translucent) {
    material.transparent = translucent;
    material.needsUpdate = true;
  }
  material.opacity = alpha;
  material.depthWrite = !translucent;
}
