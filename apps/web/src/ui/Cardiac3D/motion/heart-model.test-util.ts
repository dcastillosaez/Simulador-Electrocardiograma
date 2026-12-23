import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BufferAttribute, BufferGeometry } from "three";

export interface ModelNode {
  geometry: BufferGeometry;
  extras: Record<string, number>;
}

/** El `.glb` versionado, leído sin cargador: posiciones, normales, índices, poses
 * y lo que lleve cada nodo en `extras`. Solo para los tests, que tienen que mirar
 * el modelo que se publica. */
export function readHeartModel(): Record<string, ModelNode> {
  // Relativo a `apps/web`, que es desde donde corre vitest (local y en CI).
  const data = readFileSync(resolve(process.cwd(), "public/models/heart.glb"));
  const length = data.readUInt32LE(12);
  const doc = JSON.parse(data.subarray(20, 20 + length).toString("utf8"));
  const binary = data.subarray(20 + length + 8);
  const read = (index: number): BufferAttribute => {
    const accessor = doc.accessors[index];
    const view = doc.bufferViews[accessor.bufferView];
    const width = accessor.type === "VEC3" ? 3 : 1;
    const Type = { 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array }[
      accessor.componentType as 5126 | 5125 | 5123
    ];
    const start = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const size = accessor.count * width * Type.BYTES_PER_ELEMENT;
    const copy = new Uint8Array(size);
    copy.set(binary.subarray(start, start + size));
    return new BufferAttribute(new Type(copy.buffer), width);
  };
  const nodes: Record<string, ModelNode> = {};
  for (const node of doc.nodes) {
    if (node.mesh === undefined) continue;
    const primitive = doc.meshes[node.mesh].primitives[0];
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", read(primitive.attributes.POSITION));
    geometry.setAttribute("normal", read(primitive.attributes.NORMAL));
    geometry.setIndex(read(primitive.indices));
    if (primitive.targets) {
      geometry.morphTargetsRelative = true;
      geometry.morphAttributes.position = primitive.targets.map(
        (t: { POSITION: number }) => read(t.POSITION)
      );
    }
    nodes[node.name] = { geometry, extras: node.extras ?? {} };
  }
  return nodes;
}
