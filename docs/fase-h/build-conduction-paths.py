"""Genera los trayectos del sistema de conducción sobre `heart.glb`.

El corazón del simulador no trae sistema de conducción: BodyParts3D no lo
modela, y el proyecto ya decidió no inventar geometría anatómica a mano. Este
script lo **calcula** sobre las superficies que sí existen, igual que
`docs/fase-d/add-heart-valves.py` calcula las poses de las valvas:

- El endocardio es la superficie de la sangre de cada cámara (`Blood…` en el
  modelo). Purkinje y las ramas se apoyan en ella, algo más de un milímetro
  hacia dentro del músculo, que es donde está el subendocardio.
- Las vías auriculares y los dos nodos van dentro de la pared auricular, a 1 mm
  de la sangre.
- La región septal sale de donde las dos cavidades ventriculares están más
  próximas: el haz de His cruza por ahí.
- Los recorridos sobre una superficie son geodésicas (Dijkstra sobre la malla
  subdividida), no líneas rectas, porque una recta atravesaría la cavidad.
- La red de Purkinje es un árbol de caminos mínimos desde las ramas hasta
  puntos elegidos con semilla fija y un tope de segmentos: el resultado es
  reproducible y se versiona.

**Qué es esquema y qué no.** Los puntos de referencia —unión de la cava superior
con la aurícula, anillo tricuspídeo, región septal, músculos papilares— salen de
la geometría. El trazado de las vías auriculares y de Purkinje es un esquema
didáctico: no reconstruye fibras reales, y la interfaz lo dice.

**Deformación.** Los trayectos se mueven con el campo del corazón
(`docs/fase-i/chambers_motion.py`, exportado en `heart-motion.json`), el mismo
que mueve la pared que los contiene. No hay un grupo por cámara ni uniones que
puedan abrirse: un punto del espacio solo tiene un desplazamiento.

**Validación.** En siete posturas del ciclo, deformando pared, sangre y
trayectos con esa cuenta, y sobre la curva que dibuja el cliente (Catmull-Rom
centrípeta con su tubo), no solo los puntos exportados:

- Por fuera: ningún punto de ningún trayecto asoma del órgano (rayos en 42
  direcciones).
- Por dentro: las ramas y Purkinje quedan en el músculo, a una distancia acotada
  del endocardio, y nunca en la sangre.

Uso:

    uv run --python 3.12 --with trimesh --with numpy --with scipy \\
        --with networkx --with rtree --with embreex \\
        python docs/fase-h/build-conduction-paths.py [--check]

Con `--check` no escribe nada: regenera y compara byte a byte con el fichero
versionado. Es la prueba de que la misma semilla da exactamente los mismos
datos.

Fuente del modelo: BodyParts3D, Copyright(c) The Database Center for Life
Science licensed by CC Attribution-Share Alike 2.1 Japan.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import trimesh
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra
from scipy.spatial import cKDTree

REPO_ROOT = Path(__file__).resolve().parents[2]
MODEL = REPO_ROOT / "apps" / "web" / "public" / "models" / "heart.glb"
CASTS = REPO_ROOT / "docs" / "fase-d" / "heart-casts.glb"
"""Los moldes de la fuente. De ellos solo se toman los músculos papilares, que en
el modelo final son parte de la pared y no una pieza suelta."""
MOTION = (
    REPO_ROOT / "apps" / "web" / "src" / "ui" / "Cardiac3D" / "motion" / "heart-motion.json"
)
OUTPUT = (
    REPO_ROOT
    / "apps"
    / "web"
    / "src"
    / "ui"
    / "Cardiac3D"
    / "ConductionSystem"
    / "conduction-paths.json"
)

sys.path.insert(0, str(REPO_ROOT / "docs" / "fase-i"))
from chambers_geometry import read_glb_raw  # noqa: E402
from chambers_motion import MotionField  # noqa: E402

FORMAT_VERSION = 2
SEED = 20261105
"""Semilla de la red de Purkinje. Cambiarla cambia la red: es un dato más del
fichero y viaja dentro de él."""

MM_PER_UNIT = 222.4
"""El mismo factor que `heart-scale.ts`: el modelo está normalizado y esto es lo
que mide en milímetros una unidad de escena."""

# --------------------------------------------------------------- geometría ----

SUBDIVIDE_MM = 1.5
"""Arista máxima de la malla sobre la que se trazan las geodésicas: un camino que
tiene que pegarse a la superficie necesita más vértices que un dibujo."""

SAMPLE_MM = 1.0
"""Separación de los puntos exportados. El cliente pasa una Catmull-Rom por
ellos; a esta distancia la curva y la poligonal no se separan ni una décima."""

ATRIAL_DEPTH_MM = 1.0
"""Profundidad de las vías auriculares dentro de la pared, que mide unos 2 mm
(`docs/fase-i/camaras-huecas.md`), medida desde la sangre."""

VENTRICULAR_OFFSET_MM = 1.4
"""Distancia de ramas y Purkinje a la sangre: subendocardio. La superficie de la
sangre se dibuja 0,3 mm por dentro del endocardio."""

RADIUS_MM = {
    "sa_node": 0.6,
    "atrial_pathways": 0.35,
    "av_node": 0.6,
    "his_bundle": 0.6,
    "left_bundle_branch": 0.45,
    "right_bundle_branch": 0.45,
    "purkinje": 0.25,
}
"""Radio del tubo de cada estructura. No es anatomía —un nodo SA mide más que
esto— sino lo que cabe en la pared sin asomar, que es lo que se valida."""

SA_NODE_LENGTH_MM = 8.0
AV_NODE_LENGTH_MM = 5.0

PURKINJE_TARGETS = {"LeftVentricle": 55, "RightVentricle": 35}
"""Puntos de destino de la red de Purkinje en cada ventrículo."""

PURKINJE_MAX_SEGMENTS = 3000
"""Tope de segmentos de toda la red. Si el árbol lo superase, el script falla en
vez de recortar en silencio."""

BASAL_EXCLUSION_MM = 8.0
"""Purkinje no llega al anillo de las válvulas: los puntos de destino se toman a
más de esta distancia de los anillos."""

PURKINJE_ENDOCARDIUM_MAX_MM = 2.6
"""Distancia máxima admitida entre Purkinje y el endocardio en cualquier punto
del ciclo. La cota mínima es el radio del tubo: por debajo, el tubo tocaría el
molde."""

# ---------------------------------------------------------- deformación ----

CHAMBERS = ("LeftVentricle", "RightVentricle", "LeftAtrium", "RightAtrium")
STRUCTURES = (*CHAMBERS, "Aorta", "PulmonaryArtery", "PulmonaryVeins", "SuperiorVenaCava",
              "InferiorVenaCava")

ESCAPE_DIRECTIONS = 42


CYCLE_POINTS = [
    # (aurículas, ventrículos), en contracción: 0 en reposo, 1 en la sístole
    # normal. Los dos extremos por separado —que es como ocurren— y el camino.
    (0.4, 0.0),
    (1.0, 0.0),
    (0.5, 0.05),
    (0.0, 0.35),
    (0.0, 0.75),
    (0.0, 1.0),
    (0.0, 0.5),
]
"""Siete posturas de un ciclo normal."""


def cycle_points() -> list[tuple[float, float]]:
    return list(CYCLE_POINTS)


# --------------------------------------------------------------- lectura ----


def read_model(path: Path) -> tuple[dict[str, trimesh.Trimesh], dict[str, trimesh.Trimesh]]:
    """La superficie de la sangre y la pared de cada estructura, en unidades de
    escena. De la sangre, solo lo que toca pared: las caras que separan una
    cámara de la siguiente están en mitad de un orificio, y ningún trayecto
    puede cruzarlo."""
    raw = read_glb_raw(path)
    blood, walls = {}, {}
    for name in STRUCTURES:
        node = raw[f"Blood{name}"]
        faces = node["faces"][: node["extras"]["wallIndexCount"] // 3]
        blood[name] = trimesh.Trimesh(node["position"], faces, process=True)
        walls[name] = trimesh.Trimesh(raw[name]["position"], raw[name]["faces"], process=True)
    return blood, walls


def read_nodes(path: Path) -> dict[str, trimesh.Trimesh]:
    scene = trimesh.load(path)
    nodes: dict[str, trimesh.Trimesh] = {}
    for node in scene.graph.nodes_geometry:
        transform, geometry = scene.graph[node]
        mesh = scene.geometry[geometry].copy()
        mesh.apply_transform(transform)
        nodes[node] = mesh
    return nodes


def cavity(mesh: trimesh.Trimesh) -> trimesh.Trimesh:
    """La pieza principal de una superficie, sin las motas que deja el reparto
    de la luz entre estructuras vecinas."""
    parts = mesh.split(only_watertight=False)
    return max(parts, key=lambda p: len(p.faces))


def papillary_muscles(mesh: trimesh.Trimesh) -> list[trimesh.Trimesh]:
    parts = [p for p in mesh.split(only_watertight=False) if len(p.vertices) > 100]
    main = max(parts, key=lambda p: abs(p.volume))
    return [p for p in parts if p is not main]


def lined(mesh: trimesh.Trimesh, walls: list[trimesh.Trimesh], depth_mm: float) -> trimesh.Trimesh:
    """La parte de la superficie de la sangre que tiene pared detrás.

    En el borde de un orificio la sangre de la aurícula acaba donde empieza la del
    ventrículo, y queda una franja sin músculo. Un trayecto que la cruzase iría
    por el aire, colgado de la válvula."""
    vertices, faces = trimesh.remesh.subdivide_to_size(
        mesh.vertices, mesh.faces, max_edge=SUBDIVIDE_MM / MM_PER_UNIT
    )
    fine = trimesh.Trimesh(vertices, faces, process=True)
    probe = np.asarray(fine.vertices) + np.asarray(fine.vertex_normals) * (depth_mm / MM_PER_UNIT)
    backed = np.zeros(len(probe), dtype=bool)
    for wall in walls:
        backed |= wall.contains(probe)
    fine.update_faces(backed[fine.faces].all(axis=1))
    fine.remove_unreferenced_vertices()
    return cavity(fine)


# ------------------------------------------------------------- superficie ----


class Surface:
    """Una superficie subdividida, con su grafo de aristas para geodésicas."""

    def __init__(self, mesh: trimesh.Trimesh, name: str) -> None:
        vertices, faces = trimesh.remesh.subdivide_to_size(
            mesh.vertices, mesh.faces, max_edge=SUBDIVIDE_MM / MM_PER_UNIT
        )
        self.name = name
        self.mesh = trimesh.Trimesh(vertices, faces, process=True)
        self.vertices = np.asarray(self.mesh.vertices)
        self.normals = np.asarray(self.mesh.vertex_normals)
        edges = np.asarray(self.mesh.edges_unique)
        lengths = np.linalg.norm(
            self.vertices[edges[:, 0]] - self.vertices[edges[:, 1]], axis=1
        )
        n = len(self.vertices)
        self.graph = coo_matrix(
            (
                np.concatenate([lengths, lengths]),
                (
                    np.concatenate([edges[:, 0], edges[:, 1]]),
                    np.concatenate([edges[:, 1], edges[:, 0]]),
                ),
            ),
            shape=(n, n),
        ).tocsr()
        self.tree = cKDTree(self.vertices)

    def nearest(self, point: np.ndarray) -> int:
        return int(self.tree.query(point)[1])

    def geodesic(self, start: int, end: int) -> list[int]:
        _, predecessors = dijkstra(
            self.graph, directed=False, indices=start, return_predecessors=True
        )
        path = [end]
        while path[-1] != start:
            previous = int(predecessors[path[-1]])
            if previous < 0:
                raise RuntimeError(f"{self.name}: no hay camino entre {start} y {end}")
            path.append(previous)
        return path[::-1]

    def offset(self, indices: list[int], distance_mm: float) -> np.ndarray:
        """Los vértices del camino desplazados por su normal hacia fuera del
        molde. La superficie de la sangre lleva las normales hacia fuera, que es lo
        que da el signo."""
        idx = np.asarray(indices)
        return self.vertices[idx] + self.normals[idx] * (distance_mm / MM_PER_UNIT)


def resample(points: np.ndarray, spacing_mm: float) -> np.ndarray:
    """Remuestrea una poligonal a paso constante, conservando los extremos."""
    if len(points) < 2:
        return points
    steps = np.linalg.norm(np.diff(points, axis=0), axis=1)
    arc = np.concatenate([[0.0], np.cumsum(steps)])
    total = arc[-1]
    count = max(2, int(np.ceil(total * MM_PER_UNIT / spacing_mm)) + 1)
    targets = np.linspace(0.0, total, count)
    return np.column_stack([np.interp(targets, arc, points[:, k]) for k in range(3)])


def smooth(points: np.ndarray, passes: int = 3) -> np.ndarray:
    """Suavizado laplaciano que conserva los extremos: quita el zigzag de una
    geodésica sobre triángulos sin despegarla de la superficie más de lo que
    luego se valida."""
    out = points.copy()
    for _ in range(passes):
        out[1:-1] = 0.25 * out[:-2] + 0.5 * out[1:-1] + 0.25 * out[2:]
    return out


def arc_length(points: np.ndarray) -> np.ndarray:
    steps = np.linalg.norm(np.diff(points, axis=0), axis=1)
    return np.concatenate([[0.0], np.cumsum(steps)])


# --------------------------------------------------------------- trayecto ----


class Path3D:
    """Un trayecto: puntos, la cámara de la que cuelga y la distancia recorrida
    por el impulso desde el inicio de su estructura (en unidades de escena)."""

    def __init__(
        self, structure: str, chamber: str, points: np.ndarray, start_distance: float
    ) -> None:
        self.structure = structure
        self.chamber = chamber
        self.points = points
        self.distance = start_distance + arc_length(points)


def straight(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    count = max(2, int(np.ceil(np.linalg.norm(b - a) * MM_PER_UNIT / SAMPLE_MM)) + 1)
    return np.linspace(a, b, count)


def truncate(points: np.ndarray, length_mm: float) -> np.ndarray:
    arc = arc_length(points) * MM_PER_UNIT
    keep = points[arc <= length_mm]
    return keep if len(keep) >= 2 else points[:2]


def surface_path(
    surface: Surface, start: int, end: int, distance_mm: float
) -> np.ndarray:
    raw = surface.offset(surface.geodesic(start, end), distance_mm)
    return smooth(resample(raw, SAMPLE_MM))


def contact_points(a: np.ndarray, b: np.ndarray, within_mm: float) -> np.ndarray:
    """Puntos de `a` a menos de `within_mm` de `b`, contados desde la distancia
    mínima entre las dos: entre dos cavidades siempre queda la pared, y
    su grosor no es el mismo en todas las uniones."""
    distance, _ = cKDTree(b).query(a)
    mm = distance * MM_PER_UNIT
    return a[mm <= mm.min() + within_mm]


def purkinje_tree(
    surface: Surface,
    roots: list[np.ndarray],
    root_distance: list[float],
    excluded: np.ndarray,
    targets: int,
    rng: np.random.Generator,
    chamber: str,
) -> list[Path3D]:
    """Árbol de caminos mínimos desde las ramas hasta `targets` puntos.

    Un súper-nodo une todas las raíces con un coste igual a la distancia que el
    impulso ya ha recorrido hasta ellas: así cada punto de destino cuelga de la
    rama que antes lo alcanzaría, que es la idea de un árbol de activación y no
    un adorno."""
    n = len(surface.vertices)
    root_ids = [surface.nearest(p) for p in roots]
    # Súper-nodo n, aristas dirigidas hacia cada raíz.
    rows = np.full(len(root_ids), n)
    cols = np.asarray(root_ids)
    weights = np.asarray(root_distance) + 1e-9
    base = surface.graph.tocoo()
    graph = coo_matrix(
        (
            np.concatenate([base.data, weights]),
            (np.concatenate([base.row, rows]), np.concatenate([base.col, cols])),
        ),
        shape=(n + 1, n + 1),
    ).tocsr()
    dist, predecessors = dijkstra(graph, directed=True, indices=n, return_predecessors=True)

    candidates = np.flatnonzero(~excluded & np.isfinite(dist[:n]))
    chosen = np.sort(rng.choice(candidates, size=min(targets, len(candidates)), replace=False))

    # Unión de los caminos: cada vértice apunta a su padre en el árbol.
    parent: dict[int, int] = {}
    for target in chosen:
        node = int(target)
        while node != n and node not in parent:
            previous = int(predecessors[node])
            parent[node] = previous
            node = previous

    children: dict[int, list[int]] = {}
    for child, father in parent.items():
        children.setdefault(father, []).append(child)
    for value in children.values():
        value.sort()

    # Cadenas entre bifurcaciones: cada una será un tubo.
    chains: list[list[int]] = []
    stack = [(n, child) for child in children.get(n, [])]
    while stack:
        start, node = stack.pop()
        chain = [start, node] if start != n else [node]
        while len(children.get(node, [])) == 1:
            node = children[node][0]
            chain.append(node)
        chains.append(chain)
        for child in children.get(node, []):
            stack.append((node, child))

    paths: list[Path3D] = []
    for chain in sorted(chains, key=lambda c: (c[0], c[-1])):
        if len(chain) < 2:
            continue
        idx = np.asarray(chain)
        points = surface.offset(chain, VENTRICULAR_OFFSET_MM)
        path = Path3D("purkinje", chamber, points, 0.0)
        path.distance = dist[idx]
        paths.append(path)
    return paths


RELAX_MARGIN_MM = 0.25
"""Holgura que se pide por encima del radio del tubo al separar un trayecto de
las superficies. Absorbe lo que se mueven las mallas respecto al grupo de la
conducción a lo largo del ciclo."""


def relax(points: np.ndarray, radius_mm: float, surfaces: trimesh.Trimesh) -> np.ndarray:
    """Aparta de las superficies los puntos que quedan demasiado cerca.

    Una geodésica desplazada un milímetro sobre una superficie rugosa no
    queda a un milímetro de todo: en el hueco septal, junto a la aorta o donde
    el miocardio sintetizado es más fino, pasa rozando. Empujar en la dirección
    contraria a la superficie más próxima no basta en un hueco estrecho —el
    empujón lo lleva contra la de enfrente—, así que cada punto corto prueba
    desplazamientos en 26 direcciones y se queda con el que más le despeja. Es
    una función del punto y nada más: dos trayectos que comparten un extremo lo
    siguen compartiendo después."""
    target = (radius_mm + RELAX_MARGIN_MM) / MM_PER_UNIT
    offsets = np.array(
        [
            (x, y, z)
            for x in (-1, 0, 1)
            for y in (-1, 0, 1)
            for z in (-1, 0, 1)
            if (x, y, z) != (0, 0, 0)
        ],
        dtype=float,
    )
    offsets /= np.linalg.norm(offsets, axis=1, keepdims=True)
    out = points.copy()
    for _ in range(20):
        _, distance, _ = trimesh.proximity.closest_point(surfaces, out)
        short = np.flatnonzero(distance < target)
        if len(short) == 0:
            break
        step = 0.25 / MM_PER_UNIT
        candidates = (out[short, None, :] + offsets[None] * step).reshape(-1, 3)
        _, reach, _ = trimesh.proximity.closest_point(surfaces, candidates)
        reach = reach.reshape(len(short), len(offsets))
        best = np.argmax(reach, axis=1)
        improves = reach[np.arange(len(short)), best] > distance[short]
        moved = short[improves]
        out[moved] = out[moved] + offsets[best[improves]] * step
    return out


def relax_curve(path: "Path3D", surfaces: trimesh.Trimesh) -> None:
    """Aparta un trayecto de las superficies, comprobando la curva y no solo
    sus puntos.

    Entre dos puntos separados un milímetro puede colarse una arista viva del
    miocardio sintetizado: los puntos quedan lejos y la curva que los une la
    roza. Donde pasa eso se inserta el punto medio de la Catmull-Rom y se
    vuelve a apartar, hasta que la curva entera queda limpia. La distancia
    recorrida del punto insertado es la media de sus vecinos."""
    radius = RADIUS_MM[path.structure]
    for _ in range(8):
        path.points = relax(path.points, radius, surfaces)
        mids = catmull_rom_midpoints(path.points)
        if len(mids) == 0:
            return
        _, distance, _ = trimesh.proximity.closest_point(surfaces, mids)
        bad = np.flatnonzero(distance * MM_PER_UNIT < radius + 0.5 * RELAX_MARGIN_MM)
        if len(bad) == 0:
            return
        mid_distance = 0.5 * (path.distance[bad] + path.distance[bad + 1])
        path.points = np.insert(path.points, bad + 1, mids[bad], axis=0)
        path.distance = np.insert(path.distance, bad + 1, mid_distance)


# -------------------------------------------------------------- validación ----


def deform(points: np.ndarray, motion: MotionField, pose: tuple[float, float]) -> np.ndarray:
    """La misma cuenta que hace la GPU: posición más los dos desplazamientos."""
    atria, ventricles = pose
    return motion.move(points * MM_PER_UNIT, ventricles, atria) / MM_PER_UNIT


def deformed_skin(meshes, motion, pose) -> trimesh.Trimesh:
    return trimesh.util.concatenate(
        [
            trimesh.Trimesh(deform(np.asarray(m.vertices), motion, pose), m.faces, process=False)
            for m in meshes
        ]
    )


def escape_directions(count: int) -> np.ndarray:
    i = np.arange(count) + 0.5
    polar = np.arccos(1.0 - 2.0 * i / count)
    azimuth = np.pi * (1.0 + 5.0**0.5) * i
    return np.column_stack(
        [np.cos(azimuth) * np.sin(polar), np.sin(azimuth) * np.sin(polar), np.cos(polar)]
    )


def visible_from_outside(points: np.ndarray, skin: trimesh.Trimesh) -> np.ndarray:
    directions = escape_directions(ESCAPE_DIRECTIONS)
    origins = np.repeat(points, len(directions), axis=0)
    rays = np.tile(directions, (len(points), 1))
    blocked = skin.ray.intersects_any(origins + rays * 1e-5, rays)
    return (~blocked.reshape(len(points), len(directions))).any(axis=1)


def catmull_rom_midpoints(points: np.ndarray) -> np.ndarray:
    """Puntos a mitad de cada tramo de la Catmull-Rom centrípeta que construye
    `CatmullRomCurve3` en el cliente (su tipo por defecto). Se valida la curva
    que se dibuja, no solo los puntos por los que pasa."""
    if len(points) < 2:
        return np.empty((0, 3))
    padded = np.vstack(
        [2 * points[0] - points[1], points, 2 * points[-1] - points[-2]]
    )
    out = []
    for i in range(1, len(padded) - 2):
        p0, p1, p2, p3 = padded[i - 1], padded[i], padded[i + 1], padded[i + 2]
        dt0 = max(np.linalg.norm(p1 - p0) ** 0.5, 1e-4)
        dt1 = max(np.linalg.norm(p2 - p1) ** 0.5, 1e-4)
        dt2 = max(np.linalg.norm(p3 - p2) ** 0.5, 1e-4)
        if dt1 < 1e-4:
            dt1 = 1.0
        if dt0 < 1e-4:
            dt0 = dt1
        if dt2 < 1e-4:
            dt2 = dt1
        t1 = ((p1 - p0) / dt0 - (p2 - p0) / (dt0 + dt1) + (p2 - p1) / dt1) * dt1
        t2 = ((p2 - p1) / dt1 - (p3 - p1) / (dt1 + dt2) + (p3 - p2) / dt2) * dt1
        # Hermite cúbico en u = 0,5.
        out.append(0.5 * p1 + 0.125 * t1 + 0.5 * p2 - 0.125 * t2)
    return np.asarray(out)


def tube_surface(points: np.ndarray, radius_mm: float, sides: int = 6) -> np.ndarray:
    """Puntos de la superficie del tubo: un anillo de `sides` puntos alrededor
    de cada punto de la curva, en el plano normal a la tangente. Es la
    geometría que dibuja el cliente (`TubeGeometry` con seis lados), y es lo que
    tiene que quedar dentro del órgano, no solo el eje."""
    if len(points) < 2:
        return np.empty((0, 3))
    tangent = np.gradient(points, axis=0)
    tangent /= np.maximum(np.linalg.norm(tangent, axis=1, keepdims=True), 1e-12)
    helper = np.where(
        np.abs(tangent[:, [0]]) < 0.9, np.array([[1.0, 0.0, 0.0]]), np.array([[0.0, 1.0, 0.0]])
    )
    u = np.cross(tangent, helper)
    u /= np.linalg.norm(u, axis=1, keepdims=True)
    v = np.cross(tangent, u)
    r = radius_mm / MM_PER_UNIT
    rings = [
        points + r * (np.cos(a) * u + np.sin(a) * v)
        for a in np.linspace(0.0, 2.0 * np.pi, sides, endpoint=False)
    ]
    return np.vstack(rings)


def validate(paths: list[Path3D], blood, walls, motion) -> dict:
    """Comprueba las dos caras de la pared en las siete posturas del ciclo.
    Devuelve las medidas; lanza si alguna condición falla."""
    failures: list[str] = []
    worst = {
        "organ_visible_points": 0,
        "tube_points_checked": 0,
        "subendocardial_mm": [np.inf, 0.0],
    }
    samples = []
    for path in paths:
        dense = np.vstack([path.points, catmull_rom_midpoints(path.points)])
        samples.append((path, dense, tube_surface(path.points, RADIUS_MM[path.structure])))

    lining = {name: cavity(blood[name]) for name in ("LeftVentricle", "RightVentricle")}
    for pose in cycle_points():
        organ = deformed_skin(walls.values(), motion, pose)
        points = np.vstack([np.vstack([dense, tube]) for _, dense, tube in samples])
        names = np.concatenate(
            [np.full(len(dense) + len(tube), path.structure) for path, dense, tube in samples]
        )
        visible = visible_from_outside(deform(points, motion, pose), organ)
        for structure in np.unique(names[visible]):
            count = int((visible & (names == structure)).sum())
            failures.append(f"{pose}: {structure} asoma fuera del órgano en {count} puntos")
        worst["organ_visible_points"] += int(visible.sum())
        worst["tube_points_checked"] += len(points)

        for chamber, mesh in lining.items():
            surface = deformed_skin([mesh], motion, pose)
            for structure in ("left_bundle_branch", "right_bundle_branch", "purkinje"):
                own = [d for path, d, _ in samples if path.structure == structure and path.chamber == chamber]
                if not own:
                    continue
                posed = deform(np.vstack(own), motion, pose)
                closest, distance, face = trimesh.proximity.closest_point(surface, posed)
                mm = distance * MM_PER_UNIT
                outward = np.einsum("ij,ij->i", posed - closest, surface.face_normals[face]) >= 0
                low, high = worst["subendocardial_mm"]
                if structure == "purkinje":
                    worst["subendocardial_mm"] = [
                        min(low, float(mm.min())), max(high, float(mm.max()))
                    ]
                    if mm.max() > PURKINJE_ENDOCARDIUM_MAX_MM:
                        failures.append(f"{pose}: Purkinje a {mm.max():.2f} mm del endocardio ({chamber})")
                if mm.min() < RADIUS_MM[structure] or not outward.all():
                    failures.append(
                        f"{pose}: {structure} entra en la sangre ({chamber}): {mm.min():.2f} mm, "
                        f"{int((~outward).sum())} puntos"
                    )
        print(f"  postura aurículas={pose[0]:.2f} ventrículos={pose[1]:.2f}: revisada")

    if failures:
        for failure in failures[:40]:
            print("  MAL:", failure)
        raise SystemExit(f"la validación falló en {len(failures)} comprobaciones")

    worst["subendocardial_mm"] = [round(v, 3) for v in worst["subendocardial_mm"]]
    return worst


# ------------------------------------------------------------------- main ----


def build(nodes, walls, casts) -> tuple[list[Path3D], dict]:
    rng = np.random.default_rng(SEED)
    atrial_walls = [walls["RightAtrium"], walls["LeftAtrium"]]
    ra_cavity = lined(nodes["RightAtrium"], atrial_walls, ATRIAL_DEPTH_MM)
    la_cavity = lined(nodes["LeftAtrium"], atrial_walls, ATRIAL_DEPTH_MM)
    lv_cast = cavity(nodes["LeftVentricle"])
    rv_cast = cavity(nodes["RightVentricle"])
    ra = Surface(ra_cavity, "RightAtrium")
    la = Surface(la_cavity, "LeftAtrium")
    lv = Surface(lv_cast, "LeftVentricle")
    rv = Surface(rv_cast, "RightVentricle")

    paths: list[Path3D] = []
    landmarks: dict[str, list[float]] = {}

    # --- Nodo SA: unión anterolateral de la cava superior con la aurícula.
    svc_contact = contact_points(ra.vertices, np.asarray(nodes["SuperiorVenaCava"].vertices), 3.0)
    anterolateral = np.array([-1.0, 0.0, 1.0]) / np.sqrt(2.0)
    sa_point = svc_contact[np.argmax(svc_contact @ anterolateral)]
    sa = ra.nearest(sa_point)
    # Hacia abajo por la cresta terminal: hacia la desembocadura de la cava
    # inferior por la cara lateral.
    ivc_contact = contact_points(ra.vertices, np.asarray(nodes["InferiorVenaCava"].vertices), 3.0)
    crista_end = ra.nearest(ivc_contact[np.argmin(ivc_contact @ np.array([1.0, 0.0, 0.0]))])

    # --- Nodo AV: el punto de la aurícula derecha más próximo al ventrículo
    # izquierdo junto al anillo tricuspídeo. Es el tabique auriculoventricular,
    # el vértice del triángulo de Koch.
    tricuspid = contact_points(ra.vertices, rv.vertices, 3.0)
    near_ring = cKDTree(tricuspid).query(ra.vertices)[0] * MM_PER_UNIT <= 8.0
    candidates = np.flatnonzero(near_ring)
    lv_distance = cKDTree(lv.vertices).query(ra.vertices[candidates])[0]
    av = int(candidates[np.argmin(lv_distance)])

    # Vías internodales: anterior, media y posterior. Esquema didáctico.
    ra_centre = ra.vertices.mean(0)
    height = ra.vertices[:, 1]
    mid = np.abs(height - np.median(height)) * MM_PER_UNIT < 6.0
    anterior_waypoint = int(np.flatnonzero(mid)[np.argmax(ra.vertices[mid, 2])])
    posterior_waypoint = crista_end

    sa_path = ra.geodesic(sa, crista_end)
    sa_points = truncate(
        smooth(resample(ra.offset(sa_path, ATRIAL_DEPTH_MM), SAMPLE_MM)),
        SA_NODE_LENGTH_MM,
    )
    paths.append(Path3D("sa_node", "RightAtrium", sa_points, 0.0))

    def atrial_route(waypoints: list[int]) -> np.ndarray:
        chunks = []
        for a, b in zip(waypoints[:-1], waypoints[1:]):
            chunks.extend(ra.geodesic(a, b) if not chunks else ra.geodesic(a, b)[1:])
        return smooth(resample(ra.offset(chunks, ATRIAL_DEPTH_MM), SAMPLE_MM))

    for waypoints in ([sa, anterior_waypoint, av], [sa, av], [sa, posterior_waypoint, av]):
        route = Path3D("atrial_pathways", "RightAtrium", atrial_route(waypoints), 0.0)
        # La pared auricular es fina, y junto al surco lo es más: a una
        # profundidad fija la vía asoma. Se aparta de sus dos caras.
        relax_curve(route, walls["RightAtrium"])
        paths.append(route)

    # Haz de Bachmann: de la aurícula derecha a la izquierda por arriba y por
    # delante, cruzando por donde las dos aurículas se tocan.
    ra_la = contact_points(ra.vertices, la.vertices, 4.0)
    superior_anterior = np.array([0.0, 1.0, 1.0]) / np.sqrt(2.0)
    crossing = ra.nearest(ra_la[np.argmax(ra_la @ superior_anterior)])
    bachmann_ra = atrial_route([sa, crossing])
    la_entry = la.nearest(ra.vertices[crossing])
    appendage = int(np.argmax(la.vertices @ np.array([1.0, 0.3, 1.0])))
    bachmann_la = smooth(
        resample(la.offset(la.geodesic(la_entry, appendage), ATRIAL_DEPTH_MM), SAMPLE_MM)
    )
    start = Path3D("atrial_pathways", "RightAtrium", bachmann_ra, 0.0)
    paths.append(start)
    bridge = straight(bachmann_ra[-1], bachmann_la[0])
    paths.append(
        Path3D("atrial_pathways", "LeftAtrium", bridge, float(start.distance[-1]))
    )
    paths.append(
        Path3D(
            "atrial_pathways",
            "LeftAtrium",
            bachmann_la,
            float(start.distance[-1]) + float(arc_length(bridge)[-1]),
        )
    )

    # Nodo AV: un tramo corto hacia el anillo, en dirección al His.
    septal_ring = ra.nearest(tricuspid[np.argmin(cKDTree(lv.vertices).query(tricuspid)[0])])
    av_points = truncate(
        smooth(resample(ra.offset(ra.geodesic(av, septal_ring), ATRIAL_DEPTH_MM), SAMPLE_MM)),
        AV_NODE_LENGTH_MM,
    )
    paths.append(Path3D("av_node", "RightAtrium", av_points, 0.0))

    # --- Región septal: donde las dos cavidades ventriculares están más cerca.
    rv_tree = cKDTree(rv.vertices)
    gap, partner = rv_tree.query(lv.vertices)
    septal = gap * MM_PER_UNIT <= 6.0
    septal_mid = 0.5 * (lv.vertices[septal] + rv.vertices[partner[septal]])
    # His: del final del nodo AV al punto del hueco septal más próximo.
    his_end = septal_mid[np.argmin(np.linalg.norm(septal_mid - av_points[-1], axis=1))]
    his_points = straight(av_points[-1], his_end)
    paths.append(Path3D("his_bundle", "LeftVentricle", his_points, 0.0))
    landmarks["av_his_junction"] = av_points[-1].round(6).tolist()

    # --- Ramas. La izquierda baja por la cara izquierda del tabique y se
    # abre hacia los dos papilares; la derecha baja por la derecha hacia el
    # papilar anterior. Los papilares son los componentes sueltos de cada
    # molde, así que también salen de la geometría.
    def papillary_base(mesh: trimesh.Trimesh, surface: Surface) -> list[np.ndarray]:
        bases = []
        for muscle in papillary_muscles(mesh):
            vertices = np.asarray(muscle.vertices)
            distance = surface.tree.query(vertices)[0]
            bases.append(vertices[np.argmin(distance)])
        return bases

    lv_papillaries = papillary_base(casts["LeftVentricle"], lv)
    rv_papillaries = papillary_base(casts["RightVentricle"], rv)
    # Anterolateral: el de más Z. Posteromedial: el de menos.
    lv_papillaries.sort(key=lambda p: p[2])
    rv_anterior = max(rv_papillaries, key=lambda p: p[2])

    lv_entry = lv.nearest(his_end)
    septal_centre = lv.nearest(lv.vertices[septal].mean(0))
    lbb_paths = []
    distance_offset = float(arc_length(his_points)[-1])
    for target in (
        lv.nearest(lv_papillaries[-1]),
        septal_centre,
        lv.nearest(lv_papillaries[0]),
    ):
        points = surface_path(lv, lv_entry, target, VENTRICULAR_OFFSET_MM)
        points = np.vstack([his_end, points])
        path = Path3D("left_bundle_branch", "LeftVentricle", points, 0.0)
        lbb_paths.append(path)
        paths.append(path)

    rv_entry = rv.nearest(his_end)
    rbb_points = np.vstack(
        [his_end, surface_path(rv, rv_entry, rv.nearest(rv_anterior), VENTRICULAR_OFFSET_MM)]
    )
    rbb = Path3D("right_bundle_branch", "RightVentricle", rbb_points, 0.0)
    paths.append(rbb)
    landmarks["his_right_bundle_junction"] = his_end.round(6).tolist()

    # --- Purkinje: árbol desde los puntos de las ramas.
    def rings(surface: Surface, others: list[str]) -> np.ndarray:
        excluded = np.zeros(len(surface.vertices), dtype=bool)
        for other in others:
            near = cKDTree(np.asarray(nodes[other].vertices)).query(surface.vertices)[0]
            excluded |= near * MM_PER_UNIT <= BASAL_EXCLUSION_MM
        return excluded

    lv_roots, lv_root_d = [], []
    for path in lbb_paths:
        lv_roots.extend(path.points[1:])
        lv_root_d.extend(path.distance[1:])
    paths.extend(
        purkinje_tree(
            lv, lv_roots, lv_root_d,
            rings(lv, ["LeftAtrium", "Aorta"]),
            PURKINJE_TARGETS["LeftVentricle"], rng, "LeftVentricle",
        )
    )
    paths.extend(
        purkinje_tree(
            rv, list(rbb.points[1:]), list(rbb.distance[1:]),
            rings(rv, ["RightAtrium", "PulmonaryArtery"]),
            PURKINJE_TARGETS["RightVentricle"], rng, "RightVentricle",
        )
    )

    # Las distancias del His se cuentan desde su origen; las de las ramas y
    # Purkinje, desde el final del His. Así el pulso de un tramo sale de donde
    # terminó el anterior.
    _ = distance_offset

    # Los trayectos ventriculares se apartan solo de la sangre: lo que importa
    # es que el tubo no se meta en ella. De la piel exterior
    # ya se ocupa la validación, que mira la superficie del tubo entera.
    surfaces = trimesh.util.concatenate([lv_cast, rv_cast])
    for path in paths:
        if path.chamber in ("LeftVentricle", "RightVentricle"):
            relax_curve(path, surfaces)
    his = next(p for p in paths if p.structure == "his_bundle")
    right = next(p for p in paths if p.structure == "right_bundle_branch")
    landmarks["av_his_junction"] = his.points[0].round(6).tolist()
    landmarks["his_right_bundle_junction"] = right.points[0].round(6).tolist()
    return paths, landmarks


DRIVE_GROUPS = {
    "sa_node": "sa_node",
    "atrial_pathways": "atrial_pathways",
    "av_node": "av_node",
    "his_bundle": "his_bundle",
    "left_bundle_branch": "ventricular_conduction",
    "right_bundle_branch": "ventricular_conduction",
    "purkinje": "ventricular_conduction",
}
"""Qué estructuras comparten normalización de la posición del pulso. Ramas y
Purkinje se recorren como un único trayecto: el reparto del tiempo entre ellas no
tiene fuente (ver `activation-timing.yaml`), así que se les da la misma ventana
y una sola escala de distancia, y el frente avanza continuo de una a otra."""


def serialise(paths: list[Path3D], landmarks, validation) -> str:
    maxima: dict[str, float] = {}
    for path in paths:
        group = DRIVE_GROUPS[path.structure]
        maxima[group] = max(maxima.get(group, 0.0), float(path.distance.max()))

    structures: dict[str, dict] = {}
    segments = 0
    for path in paths:
        group = DRIVE_GROUPS[path.structure]
        entry = structures.setdefault(
            path.structure,
            {"radius_mm": RADIUS_MM[path.structure], "paths": []},
        )
        progress = path.distance / maxima[group] if maxima[group] > 0 else path.distance
        entry["paths"].append(
            {
                "chamber": path.chamber,
                "points": [[round(float(c), 5) for c in p] for p in path.points],
                "progress": [round(float(v), 4) for v in progress],
            }
        )
        segments += len(path.points) - 1

    purkinje_segments = sum(len(p["points"]) - 1 for p in structures["purkinje"]["paths"])
    if purkinje_segments > PURKINJE_MAX_SEGMENTS:
        raise SystemExit(
            f"Purkinje tiene {purkinje_segments} segmentos, por encima del tope "
            f"{PURKINJE_MAX_SEGMENTS}"
        )

    document = {
        "format_version": FORMAT_VERSION,
        "generator": "docs/fase-h/build-conduction-paths.py",
        "seed": SEED,
        "purkinje_max_segments": PURKINJE_MAX_SEGMENTS,
        "units": "escena (1 unidad = 222,4 mm)",
        "didactic": ["atrial_pathways", "purkinje"],
        "landmarks": landmarks,
        "validation": validation,
        "cycle_points": [list(p) for p in cycle_points()],
        "segments": segments,
        "structures": structures,
    }
    return json.dumps(document, ensure_ascii=False, separators=(",", ":")) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--skip-validation", action="store_true")
    args = parser.parse_args()

    blood, walls = read_model(MODEL)
    motion = MotionField.load(MOTION)
    paths, landmarks = build(blood, walls, read_nodes(CASTS))
    for structure in RADIUS_MM:
        own = [p for p in paths if p.structure == structure]
        length = sum(float(arc_length(p.points)[-1]) for p in own) * MM_PER_UNIT
        print(f"  {structure:20} trayectos={len(own):4} longitud={length:7.1f} mm")

    if args.skip_validation:
        validation = {"skipped": True}
    else:
        print("Validación (las dos caras de la pared, siete posturas):")
        validation = validate(paths, blood, walls, motion)
        print("  ", validation)

    text = serialise(paths, landmarks, validation)
    if args.check:
        current = OUTPUT.read_text(encoding="utf-8") if OUTPUT.exists() else ""
        if current != text:
            print("MAL: regenerar no da el mismo fichero")
            return 1
        print("BIEN: la misma semilla da exactamente los mismos datos")
        return 0
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_text(text, encoding="utf-8")
    print(f"Escrito {OUTPUT.relative_to(REPO_ROOT)} ({len(text) / 1024:.0f} KiB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
