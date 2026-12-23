"""Construye el corazón hueco: `apps/web/public/models/heart.glb` y sus datos.

    python docs/fase-i/build-chambers.py            # genera los tres ficheros
    python docs/fase-i/build-chambers.py --check    # comprueba que no han cambiado

BodyParts3D representa las cavidades por su contenido: el «ventrículo izquierdo»
de la fuente es el molde de la sangre que cabe dentro, y las aurículas, un molde
más una pared suelta. Dibujados tal cual son bloques macizos apoyados unos en
otros. Este script les da la vuelta y usa cada molde como lo que es, un hueco:

1. Convierte los moldes en distancias con signo sobre una rejilla de 1 mm
   (`chambers_geometry.py`) y abre los cuatro orificios valvulares, así que
   quedan dos luces continuas: venas, aurícula, ventrículo y arteria, una por
   circuito, sin comunicación entre ellas.
2. Rodea esas luces con una pared del grosor que toca a cada cámara y la reparte
   en las nueve estructuras de siempre.
3. Calcula cómo se deforma todo ello en las dos sístoles (`chambers_motion.py`)
   y cuánto volumen le queda a cada cámara en cada postura.
4. Traza por dónde va la sangre (`chambers_flow.py`).

La entrada es `docs/fase-d/heart-casts.glb`, que producen `build-heart-model.py`
y `add-heart-valves.py`. Las valvas auriculoventriculares conservan su forma y se
apoyan en la pared nueva; las sigmoideas se reconstruyen (`chambers_valves.py`).
Decisiones, cifras y límites en `docs/fase-i/camaras-huecas.md`.

Requisitos: numpy scipy trimesh rtree embreex networkx scikit-image
fast-simplification.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import sys
import tempfile
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

# Un solo hilo, y antes de cargar numpy. El orden en que se suma un producto
# escalar cambia con el número de hilos, y con el último decimal cambia qué líneas
# de corriente llegan al final: sin esto `--check` dependería de cuántos núcleos
# tenga la máquina.
os.environ["OPENBLAS_NUM_THREADS"] = "1"

import numpy as np  # noqa: E402
import trimesh  # noqa: E402
from scipy import ndimage  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent))

from chambers_flow import SEGMENTS, Circuit, streamlines  # noqa: E402
from chambers_valves import rest_on_wall, semilunar_cusps  # noqa: E402
from chambers_geometry import (  # noqa: E402
    BAND,
    H,
    LEFT,
    MM_PER_UNIT,
    ORIGIN,
    RIGHT,
    SHAPE,
    STRUCTURES,
    VALVES,
    contact_ring,
    drop_crumbs,
    extract,
    grid_points,
    read_glb_raw,
    read_scene,
    sample,
    signed_distance,
    smooth_min,
    smoothstep,
    solids,
    tube_field,
    write_glb,
)
from chambers_motion import (  # noqa: E402
    MOTION_HIGH,
    MOTION_LOW,
    MOTION_STEP,
    MotionField,
    build_fields,
)

ROOT = Path(__file__).resolve().parents[2]
CASTS = ROOT / "docs" / "fase-d" / "heart-casts.glb"
MODEL = ROOT / "apps" / "web" / "public" / "models" / "heart.glb"
CARDIAC = ROOT / "apps" / "web" / "src" / "ui" / "Cardiac3D"
MOTION_JSON = CARDIAC / "motion" / "heart-motion.json"
FLOW_JSON = CARDIAC / "blood" / "flow-paths.json"
VERSION = "1.0.0"

LEAFLETS = {
    "Tricuspid": ("TricuspidAnterior", "TricuspidPosterior", "TricuspidSeptal"),
    "Mitral": ("MitralAnterior", "MitralPosterior"),
    "Aortic": ("AorticLeft", "AorticRight", "AorticAnterior"),
    "Pulmonary": ("PulmonaryLeft", "PulmonaryPosterior", "PulmonaryRight"),
}
ORIFICE_GAP_MM = {"Tricuspid": 1.3, "Mitral": 2.2, "Aortic": 0.5, "Pulmonary": 3.8}
"""Cuánto se acercan los dos moldes de cada válvula. Entre ellos la fuente deja
el hueco de la propia válvula, y es lo que hay que abrir para comunicarlos."""
SEMILUNAR = {"Aortic": (-6.5, 6.0), "Pulmonary": (-10.5, 2.5)}
"""Altura, sobre el centro de las valvas de la fuente, del fondo y de las
comisuras de cada sigmoidea. Es también el tramo en que la raíz tiene que ser un
conducto limpio."""

WALL_MM = {
    # base (junto al anillo), cuerpo. Rangos normales en adulto: ventrículo
    # izquierdo 6-10 mm, derecho 2-5, aurículas 1,5-3, aorta en torno a 2.
    "LeftVentricle": (2.5, 10.0),
    "RightVentricle": (2.0, 4.3),
    "LeftAtrium": (2.0, 2.0),
    "RightAtrium": (2.0, 2.0),
    "Aorta": (2.2, 2.2),
    "PulmonaryArtery": (1.8, 1.8),
    "PulmonaryVeins": (1.3, 1.3),
    "SuperiorVenaCava": (1.4, 1.4),
    "InferiorVenaCava": (1.4, 1.4),
}
WALL_TAPER_MM = {"LeftVentricle": 16.0, "RightVentricle": 12.0}
CIRCUIT_SEPTUM_MM = 0.9
"""Semigrosor mínimo de lo que separa la sangre arterial de la venosa."""
CREVICE_MM = 3.0
"""Rendijas entre paredes vecinas que en el corazón ocupa la grasa."""
BLOOD_INSET_MM = 0.3
"""La sangre se dibuja despegada del endocardio lo justo para que las dos
superficies no se disputen el mismo píxel."""

SYSTOLIC_SQUEEZE = 0.545
RIGHT_SQUEEZE = 0.46
ATRIAL_SQUEEZE_MM = {"LeftAtrium": 4.0, "RightAtrium": 3.5}
"""Los tres se eligen para que el volumen salga normal, no al revés: fracción de
eyección del 60 % en la postura de sístole, los dos ventrículos expulsando lo
mismo y las aurículas entre 63 y 35 mL. `check` lo comprueba."""

POSES = [(v, a) for v in (0.0, 0.25, 0.5, 0.75, 1.0, 1.15) for a in (-0.2, 0.0, 0.5, 1.0)]
"""Posturas (ventrículos, aurículas) en las que se valida."""

SEEDS_PER_CIRCUIT = 120

# ------------------------------------------------------------- anatomía ----


def build_lumens(nodes):
    parts = {
        f"{name}.{i}": signed_distance(solid)
        for name in STRUCTURES
        for i, solid in enumerate(solids(nodes[name]))
    }

    def nearest(name, start=0):
        keys = [k for k in parts if k.split(".")[0] == name and int(k.split(".")[1]) >= start]
        return np.minimum.reduce([parts[k] for k in keys])

    lumens = {
        # Los papilares ocupan sitio dentro de la cavidad: son pared, no sangre.
        "LeftVentricle": np.maximum(parts["LeftVentricle.0"], -nearest("LeftVentricle", 1)),
        "RightVentricle": np.maximum(parts["RightVentricle.0"], -nearest("RightVentricle", 1)),
        "LeftAtrium": parts["LeftAtrium.0"],
        "RightAtrium": parts["RightAtrium.0"],
    }
    for vessel in STRUCTURES[4:]:
        lumens[vessel] = nearest(vessel)
    lumens = {
        k: ndimage.gaussian_filter(v, (0.7 if k == "PulmonaryVeins" else 1.2) / H)
        for k, v in lumens.items()
    }
    walls = {"LeftAtrium": parts["LeftAtrium.1"], "RightAtrium": parts["RightAtrium.1"]}
    return lumens, walls


def find_rings(nodes, lumens):
    """Centro, normal (hacia donde va la sangre) y radio de cada orificio."""
    rings = {}
    for valve, (up, down) in VALVES.items():
        if valve in ("Tricuspid", "Mitral"):
            rings[valve] = contact_ring(solids(nodes[up])[0], solids(nodes[down])[0])
            continue
        # En las sigmoideas los moldes apenas se tocan; mandan las valvas.
        points = np.vstack([nodes[n].vertices for n in LEAFLETS[valve]])
        centre = points.mean(0)
        _, axes = np.linalg.eigh(np.cov((points - centre).T))
        normal = axes[:, 0]
        if normal @ (nodes[down].vertices.mean(0) - centre) < 0:
            normal = -normal
        lateral = (points - centre) - np.outer((points - centre) @ normal, normal)
        radius = float(np.median(np.linalg.norm(lateral, axis=1)))
        rings[valve] = (centre, normal, radius)
        # Los dos moldes acaban cada uno a su aire y dejan rebabas en medio.
        low, high = SEMILUNAR[valve]
        for name, a, b in ((up, low - 2.0, 1.0), (down, -1.0, high + 2.0)):
            tube = tube_field(centre + a * normal, centre + b * normal, radius - 1.0, flat=True)
            lumens[name] = smooth_min(lumens[name], tube, 2.0)
    return rings


def open_orifices(lumens, rings):
    """Los dos circuitos, cada uno una sola luz, y el centro real de cada paso."""
    points = grid_points().astype(np.float32)
    bridges, centres = {}, {}
    for valve, (up, down) in VALVES.items():
        centre, _, radius = rings[valve]
        ball = np.linalg.norm(points - centre.astype(np.float32), axis=1) - (radius + 8.0)
        bridge = np.maximum(
            np.maximum(lumens[up], lumens[down]) - ORIFICE_GAP_MM[valve], ball.reshape(SHAPE)
        )
        bridges[valve] = bridge
        added = (bridge < 0) & (lumens[up] > 0) & (lumens[down] > 0)
        centres[valve] = points[added.ravel()].mean(0).astype(float)

    def union(names, valves):
        field = np.minimum.reduce([lumens[n] for n in names])
        for valve in valves:
            field = smooth_min(field, bridges[valve], 1.5)
        return field

    left = union(LEFT, ("Mitral", "Aortic"))
    right = union(RIGHT, ("Tricuspid", "Pulmonary"))
    apart = (left - right) / 2
    return (
        np.maximum(left, apart + CIRCUIT_SEPTUM_MM),
        np.maximum(right, -apart + CIRCUIT_SEPTUM_MM),
        centres,
    )


def build_walls(lumens, atrial_walls, rings, left, right):
    points = grid_points()

    def away(valve, sign, distance):
        centre, normal, _ = rings[valve]
        return smoothstep(sign * ((points - centre) @ normal).reshape(SHAPE) / distance)

    taper = {
        "LeftVentricle": ("Mitral", "Aortic"),
        "RightVentricle": ("Tricuspid", "Pulmonary"),
    }
    thickness = {}
    for name, (base, body) in WALL_MM.items():
        if name in taper:
            inlet, outlet = taper[name]
            reach = WALL_TAPER_MM[name]
            thickness[name] = base + (body - base) * np.minimum(
                away(inlet, 1, reach), away(outlet, -1, reach)
            )
        else:
            thickness[name] = np.float64(base)
    skins = {k: lumens[k] - thickness[k] for k in STRUCTURES}
    for name, wall in atrial_walls.items():
        skins[name] = smooth_min(skins[name], wall, 1.5)
    stack = np.stack([skins[k] for k in STRUCTURES])
    first, second = np.sort(stack, axis=0)[:2]
    outer = smooth_min(first, second, 4.0)
    near = outer < CREVICE_MM
    closed = CREVICE_MM - ndimage.distance_transform_edt(near) * H
    outer = np.minimum(outer, ndimage.gaussian_filter(closed, 0.8))
    tissue = np.maximum(outer, -np.minimum(left, right))
    return thickness, stack, outer, tissue


# --------------------------------------------------------------- mallas ----


def field_normals(field, mesh, sigma=0.8):
    """Normales del campo del que sale la malla y no de sus triángulos: dos
    piezas vecinas comparten campo, así que la luz no delata la junta."""
    smooth = ndimage.gaussian_filter(field, sigma)
    slope = np.column_stack([sample(g, mesh.vertices) for g in np.gradient(smooth, H)])
    slope /= np.maximum(np.linalg.norm(slope, axis=1, keepdims=True), 1e-9)
    own = np.asarray(mesh.vertex_normals)
    keep = np.einsum("ij,ij->i", slope, own) > 0.3
    return np.where(keep[:, None], slope, own)


def as_node(mesh, normals, faces=None):
    return {
        "position": mesh.vertices / MM_PER_UNIT,
        "normal": normals,
        "faces": mesh.faces if faces is None else faces,
    }


def split(stack, k):
    """Negativo donde la estructura `k` gana a todas las demás."""
    others = np.delete(stack, k, axis=0).min(0)
    return (stack[k] - others) / 2


def build_meshes(lumens, stack, tissue, left, right):
    out, solids_out = {}, {}
    for k, name in enumerate(STRUCTURES):
        mesh = drop_crumbs(extract(np.maximum(tissue, split(stack, k)), 0.88), 60)
        out[name] = as_node(mesh, field_normals(tissue, mesh))
        solids_out[name] = mesh
    for names, circuit in ((LEFT, left), (RIGHT, right)):
        blood = circuit + BLOOD_INSET_MM
        inner = np.stack([lumens[n] for n in names])
        for k, name in enumerate(names):
            mesh = drop_crumbs(extract(np.maximum(blood, split(inner, k)), 0.88), 60)
            # Las caras que separan una cámara de la siguiente cierran el sólido
            # —hace falta para taparlo al cortarlo— pero no se dibujan: dentro
            # de una misma luz no hay ninguna pared. Van al final del índice.
            centre = mesh.triangles_center
            shared = np.abs(sample(blood, centre)) > 0.45
            faces = np.vstack([mesh.faces[~shared], mesh.faces[shared]])
            node = as_node(mesh, field_normals(blood, mesh), faces)
            node["extras"] = {"wallIndexCount": int(3 * (~shared).sum())}
            out[f"Blood{name}"] = node
            solids_out[f"Blood{name}"] = mesh
    return out, solids_out


# ----------------------------------------------------------- movimiento ----

MONOMIALS = [(i, j) for i in range(4) for j in range(4 - i)]


def volume_polynomial(mesh, motion):
    """Volumen, en mL, en función de las dos posturas. Las posiciones son
    lineales en ellas, así que el volumen es exactamente un polinomio cúbico."""
    shift = motion.evaluate(mesh.vertices)
    poses = [(a / 3, b / 3) for a in range(4) for b in range(4)]
    volumes = [
        trimesh.Trimesh(mesh.vertices + a * shift[0] + b * shift[1], mesh.faces, process=False).volume
        for a, b in poses
    ]
    matrix = np.array([[a**i * b**j for i, j in MONOMIALS] for a, b in poses])
    return np.linalg.lstsq(matrix, np.array(volumes) / 1000.0, rcond=None)[0]


def polynomial(coefficients, v, a):
    return float(sum(c * v**i * a**j for c, (i, j) in zip(coefficients, MONOMIALS)))


def far_point(lumen, ring):
    inside = np.argwhere(lumen < 0) * H + ORIGIN
    distance = np.linalg.norm(inside - ring[0], axis=1)
    return inside[distance > np.percentile(distance, 99.7)].mean(0)


def build_motion(lumens, thickness, rings):
    apexes = {
        "LeftVentricle": far_point(lumens["LeftVentricle"], rings["Mitral"]),
        "RightVentricle": far_point(lumens["RightVentricle"], rings["Tricuspid"]),
    }
    fields, info = build_fields(
        lumens, thickness, rings, apexes, SYSTOLIC_SQUEEZE, RIGHT_SQUEEZE, ATRIAL_SQUEEZE_MM
    )
    raw = MotionField.fit(fields, MOTION_LOW, MOTION_HIGH, MOTION_STEP)
    # Lo que se valida es lo que se exporta: enteros de 1/1000 mm.
    motion = MotionField(raw.origin, raw.step, np.round(raw.coefficients * 1000) / 1000)
    return motion, apexes, info


# --------------------------------------------------------------- flujos ----


def disc_seeds(ring, count):
    centre, normal, radius = ring
    u = np.cross(normal, [0.0, 0.0, 1.0])
    u /= np.linalg.norm(u)
    v = np.cross(normal, u)
    k = np.arange(count) + 0.5
    r = radius * 0.96 * np.sqrt(k / count)
    angle = np.pi * (3.0 - np.sqrt(5.0)) * k
    return centre + (r * np.cos(angle))[:, None] * u + (r * np.sin(angle))[:, None] * v


def trace_circuit(field, lumens, names, ring_in, ring_out, apex, veins, atrium, ventricle, artery):
    labels = np.argmin(np.stack([lumens[n] for n in names]), axis=0)
    base = ring_in[0]
    axis = apex - base
    length = float(np.linalg.norm(axis))
    axis = axis / length
    between = ring_out[0] - base
    across = between - (between @ axis) * axis
    gap = np.linalg.norm(across)
    across = across / gap
    share = ring_in[2] / (ring_in[2] + ring_out[2])
    circuit = Circuit(
        field, labels, names, (veins, (atrium,)), ((artery,), (ventricle,)),
        {"ventricle": ventricle, "origin": base + share * gap * across, "across": across,
         "base": base, "axis": axis, "length": length},
    )
    lines = streamlines(
        circuit, disc_seeds(ring_in, SEEDS_PER_CIRCUIT), (veins, (atrium,), (ventricle,), (artery,))
    )

    def volume(group):
        return sum(float(((lumens[n] < 0) & circuit.inside).sum()) * H**3 / 1000.0 for n in group)

    return {"lines": lines, "vein": volume(veins), "artery": volume((artery,))}


def build_flows(lumens, rings, apexes, left, right):
    jobs = {
        "left": (left, {n: lumens[n] for n in LEFT}, LEFT, rings["Mitral"], rings["Aortic"],
                 apexes["LeftVentricle"], ("PulmonaryVeins",), "LeftAtrium", "LeftVentricle", "Aorta"),
        "right": (right, {n: lumens[n] for n in RIGHT}, RIGHT, rings["Tricuspid"], rings["Pulmonary"],
                  apexes["RightVentricle"], ("SuperiorVenaCava", "InferiorVenaCava"),
                  "RightAtrium", "RightVentricle", "PulmonaryArtery"),
    }
    with ProcessPoolExecutor(2) as pool:
        running = {side: pool.submit(trace_circuit, *job) for side, job in jobs.items()}
        return {side: future.result() for side, future in running.items()}


# --------------------------------------------------------------- salida ----


def encode(array, scale):
    return base64.b64encode(np.round(array * scale).astype("<i2").tobytes()).decode("ascii")


def motion_document(motion, volumes):
    return {
        "version": VERSION,
        "generator": "docs/fase-i/build-chambers.py",
        "mm_per_unit": MM_PER_UNIT,
        "origin_mm": motion.origin.tolist(),
        "step_mm": motion.step,
        "shape": list(motion.coefficients.shape[1:4]),
        "counts_per_mm": 1000,
        "coefficients": encode(motion.coefficients, 1000),
        "monomials": [list(m) for m in MONOMIALS],
        "volumes_ml": {k: [round(float(c), 4) for c in v] for k, v in volumes.items()},
    }


def flow_document(flows):
    return {
        "version": VERSION,
        "generator": "docs/fase-i/build-chambers.py",
        "counts_per_mm": 100,
        "segments": [{"name": n, "samples": c} for n, c in SEGMENTS],
        "circuits": {
            side: {
                "lines": int(len(flow["lines"])),
                "vein_ml": round(flow["vein"], 1),
                "artery_ml": round(flow["artery"], 1),
                "points": encode(flow["lines"], 100),
            }
            for side, flow in flows.items()
        },
    }


# --------------------------------------------------------- comprobación ----


def check(motion, volumes, solids_out, leaflets, outer, left, right, flows):
    """Lo que tiene que cumplirse para que esto sea un corazón y no un dibujo
    de un corazón. Devuelve las cifras y la lista de incumplimientos."""
    report, failures = [], []

    def require(ok, text):
        report.append(("  " if ok else "✗ ") + text)
        if not ok:
            failures.append(text)

    for side, field in (("izquierdo", left), ("derecho", right)):
        lab, _ = ndimage.label(field < 0)
        size = np.sort(np.bincount(lab.ravel())[1:])[::-1]
        require(size[0] > 0.995 * size.sum(), f"circuito {side}: {size.sum() / 1000:.0f} mL en una sola luz")
    require(not np.any((left < 0) & (right < 0)), "los dos circuitos no se comunican")

    v = {k: (lambda a, b, c=c: polynomial(c, a, b)) for k, c in volumes.items()}
    lv, rv = v["LeftVentricle"], v["RightVentricle"]
    fraction = 1 - lv(1, 0) / lv(0, 0)
    require(0.57 <= fraction <= 0.63, f"fracción de eyección izquierda {fraction:.3f}")
    left_sv, right_sv = lv(0, 0) - lv(1, 0), rv(0, 0) - rv(1, 0)
    require(abs(left_sv - right_sv) < 3, f"volumen sistólico {left_sv:.1f} y {right_sv:.1f} mL")
    for name in ("LeftAtrium", "RightAtrium"):
        full, passive, empty = v[name](1, 0), v[name](0, 0), v[name](0, 1)
        require(full > passive > empty, f"{name}: {full:.1f} → {passive:.1f} → {empty:.1f} mL")

    axes = [np.arange(lo, hi, 2.5) for lo, hi in zip(MOTION_LOW, MOTION_HIGH)]
    probe = np.stack(np.meshgrid(*axes, indexing="ij"), -1).reshape(-1, 3)
    probe = probe[sample(outer, probe) < 2.0]
    _, jacobian = motion.evaluate(probe, True)
    worst = min(
        (float(np.linalg.det(np.eye(3) + a * jacobian[0] + b * jacobian[1]).min()), (a, b))
        for a, b in POSES
    )
    require(worst[0] > 0.05, f"el tejido no se pliega: determinante mínimo {worst[0]:.2f} en {worst[1]}")

    for name, mesh in solids_out.items():
        require(is_closed(mesh), f"{name}: {len(mesh.vertices)} vértices, cerrada")

    for valve, names in LEAFLETS.items():
        field = left if valve in ("Mitral", "Aortic") else right
        peek, buried = -99.0, 0.0
        for name in names:
            node = leaflets[name]
            opened, bulge = (t["position"] for t in node["targets"])
            hinge = sample(field, node["position"])
            for s in np.linspace(0, 1, 7):
                now = node["position"] + s * opened + 4 * s * (1 - s) * bulge
                peek = max(peek, float(sample(outer, now).max()))
                depth = sample(field, now)
                buried = max(buried, float(np.percentile(depth - np.maximum(hinge, 0.0), 99)))
        require(peek < 0.0, f"{valve}: no asoma del órgano (le quedan {-peek:.1f} mm)")
        require(buried < 1.2, f"{valve}: al abrirse entra en la pared {max(buried, 0):.1f} mm como mucho")

    for side, field in (("left", left), ("right", right)):
        lines = flows[side]["lines"]
        # También entre muestra y muestra, que es por donde interpola el cliente.
        between = np.stack([lines[:, :-1] * (1 - f) + lines[:, 1:] * f for f in (0, 0.25, 0.5, 0.75)])
        depth = sample(field, between.reshape(-1, 3))
        require(len(lines) >= 60, f"{side}: {len(lines)} trayectos")
        require(np.percentile(depth, 99.9) < 0.3, f"{side}: los trayectos no salen de la luz ({depth.max():.1f} mm el peor)")
    return report, failures


def build_leaflets(casts, rings, left, right):
    leaflets = {}
    for valve, names in LEAFLETS.items():
        field = left if valve in ("Mitral", "Aortic") else right
        source = {n: casts[n]["position"] * MM_PER_UNIT for n in names}
        if valve in SEMILUNAR:
            leaflets.update(semilunar_cusps(field, rings[valve], source, names, *SEMILUNAR[valve]))
            continue
        for name in names:
            node = casts[name]
            targets = [
                {"position": t["position"] * MM_PER_UNIT, "normal": t["normal"]}
                for t in node["targets"]
            ]
            leaflets[name] = {
                "position": source[name],
                "normal": node["normal"],
                "faces": node["faces"],
                "targets": rest_on_wall(field, source[name], node["faces"], targets),
            }
    return leaflets


def in_scene_units(node):
    return {
        **node,
        "position": node["position"] / MM_PER_UNIT,
        "targets": [{**t, "position": t["position"] / MM_PER_UNIT} for t in node["targets"]],
    }


def is_closed(mesh):
    """Cada arista recorrida tantas veces en un sentido como en el otro. Es lo
    que necesita la tapa del corte, que cuenta caras."""
    edges = mesh.edges
    count = len(mesh.vertices)
    return np.array_equal(
        np.sort(edges[:, 0] * count + edges[:, 1]), np.sort(edges[:, 1] * count + edges[:, 0])
    )


def generate(casts_path=CASTS):
    clock = time.time()

    def lap(what):
        nonlocal clock
        print(f"· {what} ({time.time() - clock:.0f} s)", flush=True)
        clock = time.time()

    nodes = read_scene(casts_path)
    casts = read_glb_raw(casts_path)
    lumens, atrial_walls = build_lumens(nodes)
    lap("luces")
    rings = find_rings(nodes, lumens)
    left, right, centres = open_orifices(lumens, rings)
    thickness, stack, outer, tissue = build_walls(lumens, atrial_walls, rings, left, right)
    lap("paredes")
    leaflets = build_leaflets(casts, rings, left, right)
    # Para moverlos cuenta por dónde pasa la sangre, no dónde se tocan los moldes.
    for valve in ("Tricuspid", "Mitral"):
        rings[valve] = (centres[valve], *rings[valve][1:])
    motion, apexes, _ = build_motion(lumens, thickness, rings)
    lap("movimiento")
    volumes = {
        k: volume_polynomial(extract(lumens[k], 0.0), motion)
        for k in ("LeftVentricle", "RightVentricle", "LeftAtrium", "RightAtrium")
    }
    lap("volúmenes")
    meshes, solids_out = build_meshes(lumens, stack, tissue, left, right)
    lap("mallas")
    flows = build_flows(lumens, rings, apexes, left, right)
    lap("trayectos")
    for name, node in leaflets.items():
        meshes[name] = in_scene_units(node)
    report, failures = check(motion, volumes, solids_out, leaflets, outer, left, right, flows)
    return meshes, motion_document(motion, volumes), flow_document(flows), report, failures


def write(meshes, motion, flows, model, motion_json, flow_json):
    write_glb(model, meshes)
    for path, document in ((motion_json, motion), (flow_json, flows)):
        path.parent.mkdir(parents=True, exist_ok=True)
        text = json.dumps(document, ensure_ascii=False, indent=1)
        path.write_text(text + "\n", encoding="utf-8", newline="\n")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--check", action="store_true", help="no escribe: compara")
    arguments = parser.parse_args()
    start = time.time()
    meshes, motion, flows, report, failures = generate()
    print("\n".join(report))
    if failures:
        print(f"\n{len(failures)} comprobaciones fallidas; no se escribe nada.")
        return 1
    targets = (MODEL, MOTION_JSON, FLOW_JSON)
    if arguments.check:
        with tempfile.TemporaryDirectory() as folder:
            fresh = [Path(folder) / p.name for p in targets]
            write(meshes, motion, flows, *fresh)
            stale = [p.name for p, q in zip(targets, fresh) if p.read_bytes() != q.read_bytes()]
        print(f"\n{'No coinciden: ' + ', '.join(stale) if stale else 'Todo coincide'} ({time.time() - start:.0f} s)")
        return 1 if stale else 0
    write(meshes, motion, flows, *targets)
    print(f"\nEscritos los tres ficheros en {time.time() - start:.0f} s.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
