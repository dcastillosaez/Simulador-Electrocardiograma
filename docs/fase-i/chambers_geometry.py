"""Geometría de las cámaras huecas: distancias, luces, paredes y mallas.

Lo usa `build-chambers.py`, que explica el conjunto. Aquí todo va en milímetros
y sobre una rejilla regular de 1 mm; las unidades de escena solo aparecen al
leer y al escribir el `.glb`.
"""

from __future__ import annotations

import struct
import json
from pathlib import Path

import numpy as np
import trimesh
from scipy import ndimage
from scipy.spatial import cKDTree

MM_PER_UNIT = 222.4
"""El mismo factor que `heart-scale.ts`."""

H = 1.0
ORIGIN = np.array([-80.0, -118.0, -70.0])
SHAPE = np.array([162, 236, 148])
BAND = 16.0
"""Distancia a partir de la cual el campo se satura: nada de lo que se calcula
aquí necesita saber más allá de 16 mm de una superficie."""

STRUCTURES = (
    "LeftVentricle",
    "RightVentricle",
    "LeftAtrium",
    "RightAtrium",
    "Aorta",
    "PulmonaryArtery",
    "PulmonaryVeins",
    "SuperiorVenaCava",
    "InferiorVenaCava",
)
LEFT = ("LeftVentricle", "LeftAtrium", "Aorta", "PulmonaryVeins")
RIGHT = (
    "RightVentricle",
    "RightAtrium",
    "PulmonaryArtery",
    "SuperiorVenaCava",
    "InferiorVenaCava",
)

VALVES = {
    "Tricuspid": ("RightAtrium", "RightVentricle"),
    "Mitral": ("LeftAtrium", "LeftVentricle"),
    "Aortic": ("LeftVentricle", "Aorta"),
    "Pulmonary": ("RightVentricle", "PulmonaryArtery"),
}

# --------------------------------------------------------------- lectura ----


def read_scene(path: Path) -> dict[str, trimesh.Trimesh]:
    """Los nodos del `.glb`, en milímetros y con los vértices soldados."""
    scene = trimesh.load(path)
    nodes: dict[str, trimesh.Trimesh] = {}
    for name in scene.graph.nodes_geometry:
        transform, geometry = scene.graph[name]
        mesh = scene.geometry[geometry].copy()
        mesh.apply_transform(transform)
        mesh.apply_scale(MM_PER_UNIT)
        mesh.merge_vertices(merge_norm=True, merge_tex=True)
        nodes[name] = trimesh.Trimesh(mesh.vertices, mesh.faces, process=True)
    return nodes


def solids(mesh: trimesh.Trimesh) -> list[trimesh.Trimesh]:
    """Los sólidos sueltos de un nodo, de mayor a menor volumen. En los
    ventrículos el primero es el molde de la cavidad y el resto son músculos
    papilares; en las aurículas, molde y pared."""
    parts = [p for p in mesh.split(only_watertight=False) if len(p.faces) > 50]
    return sorted(parts, key=lambda p: -abs(p.volume))


# --------------------------------------------------------------- rejilla ----

AXES = [ORIGIN[i] + H * np.arange(SHAPE[i]) + 1.7e-4 * (i + 1) for i in range(3)]
"""Centros de los vóxeles, con un desplazamiento de décimas de micra para que
ningún rayo pase exactamente por una arista de la fuente."""


def grid_points(slices=None) -> np.ndarray:
    axes = AXES if slices is None else [a[s] for a, s in zip(AXES, slices)]
    gx, gy, gz = np.meshgrid(*axes, indexing="ij")
    return np.column_stack([gx.ravel(), gy.ravel(), gz.ravel()])


def sample(field: np.ndarray, points: np.ndarray, order: int = 1) -> np.ndarray:
    coords = ((points - ORIGIN) / H).T
    return ndimage.map_coordinates(field, coords, order=order, mode="nearest")


def occupancy(mesh: trimesh.Trimesh) -> np.ndarray:
    """Qué vóxeles caen dentro de un sólido cerrado, por paridad de rayos en Z."""
    inside = np.zeros(SHAPE, bool)
    low, high = mesh.bounds
    ix = np.flatnonzero((AXES[0] > low[0]) & (AXES[0] < high[0]))
    iy = np.flatnonzero((AXES[1] > low[1]) & (AXES[1] < high[1]))
    gx, gy = np.meshgrid(ix, iy, indexing="ij")
    gx, gy = gx.ravel(), gy.ravel()
    origins = np.column_stack([AXES[0][gx], AXES[1][gy], np.full(gx.size, low[2] - 5.0)])
    rays = np.tile([0.0, 0.0, 1.0], (len(origins), 1))
    hits, ray, _ = mesh.ray.intersects_location(origins, rays, multiple_hits=True)
    if len(hits) == 0:
        return inside
    order = np.lexsort((hits[:, 2], ray))
    z, ray = hits[order, 2], ray[order]
    start = np.flatnonzero(np.r_[True, ray[1:] != ray[:-1]])
    end = np.r_[start[1:], len(ray)]
    for a, b in zip(start, end):
        crossings = z[a:b]
        crossings = crossings[np.r_[True, np.diff(crossings) > 1e-4]]
        if len(crossings) % 2:
            continue
        inside[gx[ray[a]], gy[ray[a]]] = np.searchsorted(crossings, AXES[2]) % 2 == 1
    return inside


def signed_distance(mesh: trimesh.Trimesh) -> np.ndarray:
    """Distancia con signo a la superficie de un sólido: negativa dentro.

    El signo sale de la paridad y la magnitud del punto de la superficie más
    próximo, corregida con su plano: con muestras cada milímetro, la distancia
    al punto a secas se equivoca medio milímetro justo en la superficie, que es
    donde se extraen las mallas."""
    field = np.full(SHAPE, BAND, np.float32)
    low = np.maximum(np.floor((mesh.bounds[0] - BAND - ORIGIN) / H).astype(int), 0)
    high = np.minimum(np.ceil((mesh.bounds[1] + BAND - ORIGIN) / H).astype(int) + 1, SHAPE)
    box = tuple(slice(a, b) for a, b in zip(low, high))
    vertices, faces = trimesh.remesh.subdivide_to_size(mesh.vertices, mesh.faces, max_edge=1.0)
    fine = trimesh.Trimesh(vertices, faces, process=True)
    points = grid_points(box)
    distance, nearest = cKDTree(fine.vertices).query(
        points, distance_upper_bound=BAND, workers=-1
    )
    found = np.isfinite(distance)
    value = np.full(len(points), BAND)
    offset = points[found] - fine.vertices[nearest[found]]
    normal = np.asarray(fine.vertex_normals)[nearest[found]]
    along = np.abs(np.einsum("ij,ij->i", offset, normal))
    across = np.sqrt(np.maximum(distance[found] ** 2 - along**2, 0.0))
    value[found] = np.hypot(along, np.maximum(across - 0.58, 0.0))
    shape = tuple(s.stop - s.start for s in box)
    inside = occupancy(mesh)[box]
    field[box] = np.where(inside, -value.reshape(shape), value.reshape(shape))
    return field


def smooth_min(a: np.ndarray, b: np.ndarray, k: float) -> np.ndarray:
    """Mínimo que redondea el encuentro en vez de dejar una arista."""
    h = np.clip(0.5 + 0.5 * (b - a) / k, 0.0, 1.0)
    return b + (a - b) * h - k * h * (1.0 - h)


def smoothstep(x: np.ndarray) -> np.ndarray:
    x = np.clip(x, 0.0, 1.0)
    return x * x * (3.0 - 2.0 * x)


# --------------------------------------------------------------- anillos ----


def contact_ring(up: trimesh.Trimesh, down: trimesh.Trimesh):
    """El anillo de una válvula: dónde se tocan los dos moldes que separa. La
    misma definición que `add-heart-valves.py`."""
    a = np.asarray(up.vertices)
    b = np.asarray(down.vertices)
    distance, _ = cKDTree(b).query(a)
    ring = a[distance <= np.percentile(distance, 3.0)]
    centre = ring.mean(0)
    _, _, axes = np.linalg.svd(ring - centre, full_matrices=False)
    normal = axes[2]
    if normal @ (b.mean(0) - centre) < 0:
        normal = -normal
    planar = (ring - centre) - np.outer((ring - centre) @ normal, normal)
    return centre, normal, float(np.median(np.linalg.norm(planar, axis=1)))


def tube_field(a: np.ndarray, b: np.ndarray, radius: float, flat: bool = False) -> np.ndarray:
    """Distancia con signo a un tubo de `a` a `b`. Con `flat`, los extremos son
    planos: un orificio valvular es un disco grueso, no una cápsula."""
    field = np.full(SHAPE, BAND, np.float32)
    low = np.minimum(a, b) - radius - 6.0
    high = np.maximum(a, b) + radius + 6.0
    i0 = np.maximum(np.floor((low - ORIGIN) / H).astype(int), 0)
    i1 = np.minimum(np.ceil((high - ORIGIN) / H).astype(int) + 1, SHAPE)
    box = tuple(slice(p, q) for p, q in zip(i0, i1))
    points = grid_points(box)
    axis = b - a
    length = np.linalg.norm(axis)
    axis = axis / length
    along = (points - a) @ axis
    if flat:
        radial = np.linalg.norm((points - a) - np.outer(along, axis), axis=1)
        value = np.maximum(radial - radius, np.abs(along - length / 2) - length / 2)
    else:
        closest = a + np.outer(np.clip(along, 0.0, length), axis)
        value = np.linalg.norm(points - closest, axis=1) - radius
    field[box] = value.reshape(tuple(s.stop - s.start for s in box))
    return field


# ---------------------------------------------------------------- mallas ----


def extract(field: np.ndarray, reduction: float) -> trimesh.Trimesh:
    """La superficie `field = 0`, cerrada y con las normales hacia fuera."""
    import fast_simplification
    from skimage.measure import marching_cubes

    padded = np.pad(field, 1, constant_values=float(BAND))
    dense, triangles, _, _ = marching_cubes(padded, 0.0, spacing=(H, H, H))
    dense = dense + ORIGIN - H
    vertices, faces = dense, triangles
    if reduction > 0:
        vertices, faces = fast_simplification.simplify(
            dense.astype(np.float32), triangles.astype(np.int32), target_reduction=reduction, agg=5
        )
    mesh = trimesh.Trimesh(vertices, faces, process=True)
    if mesh.volume < 0:
        mesh.invert()
    return mesh


def drop_crumbs(mesh: trimesh.Trimesh, min_faces: int = 60) -> trimesh.Trimesh:
    """Quita esquirlas: trozos de pared de pocos triángulos que deja el reparto
    entre estructuras vecinas y que flotarían sueltos."""
    parts = mesh.split(only_watertight=False)
    keep = [p for p in parts if len(p.faces) >= min_faces]
    return trimesh.util.concatenate(keep) if len(keep) < len(parts) else mesh


# ------------------------------------------------------------------- glb ----


def write_glb(path: Path, meshes: dict[str, dict]) -> None:
    """Escribe el `.glb` a mano: posición, normal, índices y, en las valvas, sus
    dos poses como *morph targets*. A mano porque el fichero se versiona y se
    compara byte a byte, y porque el exportador de trimesh no escribe poses."""
    binary = bytearray()
    views, accessors, gltf_meshes, nodes = [], [], [], []

    def add(array: np.ndarray, target: int | None, bounds: bool = False) -> int:
        while len(binary) % 4:
            binary.append(0)
        view = {"buffer": 0, "byteOffset": len(binary), "byteLength": array.nbytes}
        if target is not None:
            view["target"] = target
        views.append(view)
        binary.extend(array.tobytes())
        scalar = array.ndim == 1
        accessor = {
            "bufferView": len(views) - 1,
            "componentType": 5125 if array.dtype == np.uint32 else 5126,
            "count": int(len(array)),
            "type": "SCALAR" if scalar else "VEC3",
        }
        if bounds:
            accessor["min"] = [float(v) for v in array.min(0)]
            accessor["max"] = [float(v) for v in array.max(0)]
        accessors.append(accessor)
        return len(accessors) - 1

    for name, mesh in meshes.items():
        position = mesh["position"].astype(np.float32)
        primitive = {
            "attributes": {
                "POSITION": add(position, 34962, bounds=True),
                "NORMAL": add(mesh["normal"].astype(np.float32), 34962),
            },
            "indices": add(mesh["faces"].astype(np.uint32).ravel(), 34963),
            "mode": 4,
        }
        entry: dict = {"primitives": [primitive], "name": name}
        if mesh.get("targets"):
            primitive["targets"] = [
                {
                    "POSITION": add(t["position"].astype(np.float32), 34962, bounds=True),
                    "NORMAL": add(t["normal"].astype(np.float32), 34962),
                }
                for t in mesh["targets"]
            ]
            entry["weights"] = [0.0] * len(mesh["targets"])
        gltf_meshes.append(entry)
        node = {"name": name, "mesh": len(gltf_meshes) - 1}
        if mesh.get("extras"):
            node["extras"] = mesh["extras"]
        nodes.append(node)

    while len(binary) % 4:
        binary.append(0)
    root = {"name": "Heart", "children": list(range(len(nodes)))}
    document = {
        "asset": {
            "version": "2.0",
            "generator": "docs/fase-i/build-chambers.py",
            "copyright": "BodyParts3D, (c) The Database Center for Life Science, CC BY-SA 2.1 JP",
        },
        "scene": 0,
        "scenes": [{"nodes": [len(nodes)]}],
        "nodes": nodes + [root],
        "meshes": gltf_meshes,
        "accessors": accessors,
        "bufferViews": views,
        "buffers": [{"byteLength": len(binary)}],
    }
    text = json.dumps(document, separators=(",", ":")).encode("utf-8")
    text += b" " * (-len(text) % 4)
    total = 12 + 8 + len(text) + 8 + len(binary)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as out:
        out.write(struct.pack("<III", 0x46546C67, 2, total))
        out.write(struct.pack("<II", len(text), 0x4E4F534A))
        out.write(text)
        out.write(struct.pack("<II", len(binary), 0x004E4942))
        out.write(bytes(binary))


def read_glb_raw(path: Path) -> dict[str, dict]:
    """Cada malla tal como la lee el cliente: mismos vértices y mismo orden,
    con la traslación de su nodo sumada y, si las trae, sus poses."""
    data = path.read_bytes()
    size = struct.unpack("<I", data[12:16])[0]
    doc = json.loads(data[20 : 20 + size])
    binary = data[20 + size + 8 :]

    def accessor(index: int) -> np.ndarray:
        acc = doc["accessors"][index]
        view = doc["bufferViews"][acc["bufferView"]]
        offset = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
        dtype = {5126: np.float32, 5125: np.uint32, 5123: np.uint16}[acc["componentType"]]
        width = {"SCALAR": 1, "VEC3": 3}[acc["type"]]
        array = np.frombuffer(binary, dtype, acc["count"] * width, offset)
        return array.reshape(-1, width) if width > 1 else array

    out = {}
    for node in doc["nodes"]:
        if "mesh" not in node:
            continue
        primitive = doc["meshes"][node["mesh"]]["primitives"][0]
        if "matrix" in node:
            shift = np.array(node["matrix"][12:15])
        else:
            shift = np.array(node.get("translation", [0.0, 0.0, 0.0]))
        out[node["name"]] = {
            "position": accessor(primitive["attributes"]["POSITION"]).astype(float) + shift,
            "normal": accessor(primitive["attributes"]["NORMAL"]).astype(float),
            "faces": accessor(primitive["indices"]).astype(np.int64).reshape(-1, 3),
            "extras": node.get("extras", {}),
            "targets": [
                {
                    "position": accessor(t["POSITION"]).astype(float),
                    "normal": accessor(t["NORMAL"]).astype(float),
                }
                for t in primitive.get("targets", [])
            ],
        }
    return out
