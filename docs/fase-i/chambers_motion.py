"""El movimiento de las cámaras: un solo campo de deformación para todo.

Dos campos de desplazamiento sobre el espacio —la sístole ventricular y la
auricular— en vez de una escala por malla. Lo que se mueve en el corazón es
tejido continuo: con un campo, la pared, el anillo que cuelga de ella, la valva
que cuelga del anillo y la sangre que lo atraviesa se mueven con la misma cuenta
y no pueden separarse.

La forma de cada campo sale de tres hechos, no de un ajuste a ojo:

- La pared ventricular no se comprime. Si la cavidad se estrecha y se acorta, el
  músculo que la rodea engrosa lo que toque para conservar su volumen; de ahí
  sale cuánto se mueve el epicardio, que es bastante menos que el endocardio.
- El ápex apenas se mueve y la base desciende hacia él, así que el plano
  valvular tira de las aurículas y las llena mientras el ventrículo se vacía.
- El ventrículo derecho se vacía como un fuelle: su pared libre va hacia el
  tabique.

Las magnitudes se declaran abajo, con su referencia de rango normal.
"""

from __future__ import annotations

import base64
import json

import numpy as np
from scipy import ndimage
from scipy.sparse import coo_matrix, diags
from scipy.sparse.linalg import LinearOperator, cg

from chambers_geometry import BAND, H, ORIGIN, SHAPE, sample, smoothstep

SOLVE_STEP = 2
"""Paso, en vóxeles, de la rejilla sobre la que se resuelve el campo."""

MITRAL_DESCENT_MM = 12.0
"""Descenso del anillo mitral hacia el ápex. Normal, 12-15 mm."""
TRICUSPID_DESCENT_MM = 18.0
"""Descenso del anillo tricuspídeo (TAPSE). Normal, por encima de 17 mm."""
AORTIC_DESCENT_MM = 9.0
PULMONARY_DESCENT_MM = 8.0
ANNULUS_SCALE = 0.90
"""El anillo se estrecha algo en sístole: un 20 % menos de área."""
ATRIAL_RECOIL_MM = 2.0
"""Lo que la contracción auricular levanta el plano valvular."""

MOTION_LOW = np.array([-65.0, -45.0, -57.5])
MOTION_HIGH = np.array([80.0, 105.0, 72.5])
"""Caja, en milímetros, dentro de la que algo se mueve. Fuera quedan el tramo
bajo de la cava inferior y las puntas de los vasos."""
MOTION_STEP = 5.0


def _landmark_shift(points, landmarks, power=2.0):
    """Desplazamiento longitudinal interpolado entre puntos de referencia."""
    total = np.zeros(len(points))
    out = np.zeros_like(points)
    for position, shift in landmarks:
        weight = 1.0 / (np.sum((points - position) ** 2, axis=1) + 25.0) ** (power / 2)
        total += weight
        out += weight[:, None] * shift
    return out / total[:, None]


class LeftVentricleAxis:
    """Coordenadas del ventrículo izquierdo: altura entre base y ápex y radio
    respecto al centro de cada sección."""

    def __init__(self, lumen, base, apex) -> None:
        self.base, self.apex = base, apex
        self.length = float(np.linalg.norm(apex - base))
        self.axis = (apex - base) / self.length
        inside = np.argwhere(lumen < 0) * H + ORIGIN
        height = (inside - base) @ self.axis / self.length
        self.knots = np.linspace(0.0, 1.0, 13)
        centres = []
        for k in self.knots:
            near = np.abs(height - np.clip(k, 0.06, 0.94)) < 0.06
            centre = inside[near].mean(0)
            centres.append(centre - ((centre - base) @ self.axis) * self.axis)
        self.centres = ndimage.gaussian_filter1d(np.array(centres), 1.0, axis=0, mode="nearest")

    def coordinates(self, points):
        height = (points - self.base) @ self.axis / self.length
        clipped = np.clip(height, 0.0, 1.0)
        centre = np.column_stack(
            [np.interp(clipped, self.knots, self.centres[:, i]) for i in range(3)]
        )
        planar = points - np.outer((points - self.base) @ self.axis, self.axis)
        # `centres` están ya sin su componente axial.
        radial = planar - centre
        return height, radial

    def displacement(self, points, depth, squeeze):
        """`depth` es la distancia con signo a la cavidad. Dentro, cada sección
        se encoge `squeeze`; fuera, el radio sale de conservar la pared."""
        height, radial = self.coordinates(points)
        r = np.maximum(np.linalg.norm(radial, axis=1), 1e-3)
        inner = np.clip(r - np.maximum(depth, 0.0), 1.0, None)
        h = np.clip(height, 0.0, 1.0)
        scale = ANNULUS_SCALE + (squeeze - ANNULUS_SCALE) * smoothstep(h / 0.35)
        shift = MITRAL_DESCENT_MM * (1.0 - h) ** 1.2
        shortening = 1.0 - MITRAL_DESCENT_MM * 1.2 * (1.0 - h) ** 0.2 / self.length
        outside = np.sqrt((scale * inner) ** 2 + np.maximum(r**2 - inner**2, 0.0) / shortening)
        new = np.where(depth > 0, np.minimum(outside, r), scale * r)
        return radial * (new / r - 1.0)[:, None] + np.outer(shift, self.axis)


def solve_harmonic(fixed: np.ndarray, values: np.ndarray) -> np.ndarray:
    """Extiende los desplazamientos conocidos al resto del espacio resolviendo
    la ecuación de Laplace: la interpolación más suave que hay, y sin rebotes,
    porque una función armónica nunca pasa de los valores de su frontera."""
    shape = fixed.shape
    index = np.arange(fixed.size).reshape(shape)
    rows, cols = [], []
    for axis in range(3):
        a = np.moveaxis(index, axis, 0)
        rows += [a[:-1].ravel(), a[1:].ravel()]
        cols += [a[1:].ravel(), a[:-1].ravel()]
    rows, cols = np.concatenate(rows), np.concatenate(cols)
    adjacency = coo_matrix((np.ones(len(rows)), (rows, cols)), shape=(fixed.size,) * 2).tocsr()
    degree = np.asarray(adjacency.sum(1)).ravel()
    free = np.flatnonzero(~fixed.ravel())
    known = np.flatnonzero(fixed.ravel())
    system = (diags(degree) - adjacency)[free]
    matrix, coupling = system[:, free], system[:, known]
    diagonal = degree[free]
    jacobi = LinearOperator(matrix.shape, matvec=lambda v: v / diagonal)
    out = np.zeros((fixed.size, 3))
    flat = values.reshape(-1, 3)
    out[known] = flat[known]
    for k in range(3):
        if not np.any(flat[known, k]):
            continue
        solution, info = cg(matrix, -coupling @ flat[known, k], rtol=1e-4, M=jacobi, maxiter=2000)
        if info != 0:
            raise RuntimeError("el campo de deformación no converge")
        out[free, k] = solution
    return out.reshape(*shape, 3)


class MotionField:
    """Los dos campos sobre una rejilla gruesa, evaluados con una B-spline
    cúbica. Es exactamente la cuenta que hace el cliente (`motion-field.ts`):
    los volúmenes y las comprobaciones de este script valen para lo que se ve
    porque se miden con el campo exportado y no con el que lo generó."""

    def __init__(self, origin, step, coefficients) -> None:
        self.origin = np.asarray(origin, float)
        self.step = float(step)
        self.coefficients = coefficients  # (2, nx, ny, nz, 3) en milímetros

    @staticmethod
    def fit(fields, low, high, step):
        axes = [np.arange(low[i], high[i] + 1e-6, step) for i in range(3)]
        gx, gy, gz = np.meshgrid(*axes, indexing="ij")
        nodes = np.column_stack([gx.ravel(), gy.ravel(), gz.ravel()])
        out = []
        for field in fields:
            grid = np.stack([sample(field[..., k], nodes) for k in range(3)], axis=-1)
            grid = grid.reshape(len(axes[0]), len(axes[1]), len(axes[2]), 3)
            # Los bordes valen cero: fuera de la rejilla nada se mueve.
            for axis in range(3):
                edge = np.moveaxis(grid, axis, 0)
                edge[:2] = 0.0
                edge[-2:] = 0.0
            # Las muestras hacen de coeficientes sin prefiltrar: la spline no pasa
            # por ellas, las alisa, y ese alisado es lo que evita que el tejido se
            # pliegue junto a los anillos.
            out.append(grid)
        return MotionField(np.array(low, float), step, np.array(out))

    @staticmethod
    def load(path):
        """El campo tal como lo lee el cliente, de `heart-motion.json`."""
        document = json.loads(path.read_text(encoding="utf-8"))
        counts = np.frombuffer(base64.b64decode(document["coefficients"]), "<i2")
        return MotionField(
            document["origin_mm"],
            document["step_mm"],
            counts.reshape(2, *document["shape"], 3) / document["counts_per_mm"],
        )

    def _basis(self, points):
        u = (points - self.origin) / self.step
        cell = np.floor(u).astype(int)
        t = u - cell
        w = np.stack(
            [
                (1 - t) ** 3 / 6,
                (3 * t**3 - 6 * t**2 + 4) / 6,
                (-3 * t**3 + 3 * t**2 + 3 * t + 1) / 6,
                t**3 / 6,
            ],
            axis=1,
        )
        d = np.stack(
            [-((1 - t) ** 2) / 2, (3 * t**2 - 4 * t) / 2, (-3 * t**2 + 2 * t + 1) / 2, t**2 / 2],
            axis=1,
        ) / self.step
        return cell, w, d

    def evaluate(self, points, jacobian=False):
        points = np.asarray(points, float)
        cell, w, d = self._basis(points)
        shape = np.array(self.coefficients.shape[1:4])
        value = np.zeros((2, len(points), 3))
        gradient = np.zeros((2, len(points), 3, 3)) if jacobian else None
        for i in range(4):
            for j in range(4):
                for k in range(4):
                    node = cell + np.array([i - 1, j - 1, k - 1])
                    ok = np.all((node >= 0) & (node < shape), axis=1)
                    n = np.where(ok[:, None], node, 0)
                    c = self.coefficients[:, n[:, 0], n[:, 1], n[:, 2]] * ok[None, :, None]
                    wx, wy, wz = w[:, i, 0], w[:, j, 1], w[:, k, 2]
                    value += c * (wx * wy * wz)[None, :, None]
                    if jacobian:
                        g = np.stack([d[:, i, 0] * wy * wz, wx * d[:, j, 1] * wz, wx * wy * d[:, k, 2]], -1)
                        gradient += c[..., None] * g[None, :, None, :]
        return (value, gradient) if jacobian else value

    def move(self, points, ventricles, atria):
        value = self.evaluate(points)
        return points + ventricles * value[0] + atria * value[1]


def build_fields(lumens, thickness, rings, apexes, squeeze, right_squeeze, atrial_depth):
    """Resuelve los dos campos. Devuelve los dos en la rejilla de 1 mm."""
    s = SOLVE_STEP
    start = np.floor((MOTION_LOW - ORIGIN) / H).astype(int)
    stop = np.ceil((MOTION_HIGH - ORIGIN) / H).astype(int) + 1
    coarse = tuple(slice(a, b, s) for a, b in zip(start, stop))
    axes = [ORIGIN[i] + H * np.arange(start[i], stop[i], s) for i in range(3)]
    grid = np.stack(np.meshgrid(*axes, indexing="ij"), axis=-1)
    shape = grid.shape[:3]
    points = grid.reshape(-1, 3)
    d = {k: v[coarse].ravel() for k, v in lumens.items()}
    band = 1.2 * s * H / 2

    lv_axis = LeftVentricleAxis(lumens["LeftVentricle"], rings["Mitral"][0], apexes["LeftVentricle"])
    lv = lv_axis.displacement(points, d["LeftVentricle"], squeeze)
    e_lv = lv_axis.axis
    e_rv = apexes["RightVentricle"] - rings["Tricuspid"][0]
    e_rv = e_rv / np.linalg.norm(e_rv)
    ring_shift = {
        "Mitral": MITRAL_DESCENT_MM * e_lv,
        "Tricuspid": TRICUSPID_DESCENT_MM * e_rv,
        "Aortic": AORTIC_DESCENT_MM * e_lv,
        # Hacia el ápex, como los otros tres, y no a lo largo de su propio eje:
        # el tracto de salida derecho cruza a cuatro milímetros por delante de la
        # raíz aórtica, y dos vecinos que se mueven en sentidos distintos pliegan
        # el tejido que los separa.
        "Pulmonary": PULMONARY_DESCENT_MM * (e_lv + e_rv) / np.linalg.norm(e_lv + e_rv),
    }
    longitudinal = _landmark_shift(
        points,
        [(rings[name][0], shift) for name, shift in ring_shift.items()]
        + [(apexes["RightVentricle"], 0.0 * e_rv), (apexes["LeftVentricle"], 0.0 * e_lv)],
    )

    above = {n: (points - r[0]) @ r[1] for n, r in rings.items()}
    # Las coordenadas del ventrículo izquierdo solo dicen algo por debajo de su
    # base; por encima manda el descenso del plano valvular.
    in_body = smoothstep(above["Mitral"] / 10.0) * smoothstep(-above["Aortic"] / 10.0)
    near = in_body[:, None] * lv + (1.0 - in_body[:, None]) * longitudinal

    # El derecho, como fuelle: hacia el tabique (y, en su tracto de salida,
    # hacia la raíz aórtica, que es lo que tiene detrás).
    # Con su propia transformada de distancia: el campo de las luces se satura a
    # `BAND`, y la pared libre queda más lejos que eso.
    behind = (np.minimum(lumens["LeftVentricle"], lumens["Aorta"]) < 0)[coarse]
    septum = ndimage.gaussian_filter(ndimage.distance_transform_edt(~behind) * s * H, 1.0)
    slope = np.stack(np.gradient(septum, s * H), axis=-1).reshape(-1, 3)
    slope /= np.maximum(np.linalg.norm(slope, axis=1, keepdims=True), 1e-6)
    reach = np.maximum(septum.ravel() - 7.0, 0.0)
    # Junto a los dos anillos la pared está cosida al esqueleto fibroso y no se
    # cierra como en el cuerpo.
    grip = smoothstep(above["Tricuspid"] / 22.0) * smoothstep(-above["Pulmonary"] / 22.0)
    rv = -(1.0 - right_squeeze) * (reach * grip)[:, None] * slope
    share = np.clip(reach / 10.0, 0.0, 1.0)[:, None]
    rv = (1 - share) * near + share * (longitudinal + rv)

    fixed = np.zeros(len(points), bool)
    value = np.zeros((len(points), 3))

    def pin(mask, displacement):
        fixed[mask] = True
        value[mask] = displacement[mask] if displacement.ndim == 2 else displacement

    zero = np.zeros(3)
    wall = thickness["LeftVentricle"][coarse].ravel()
    body = (above["Mitral"] > 3.0) & (above["Aortic"] < -3.0)
    inside_lv = (d["LeftVentricle"] < band) & body
    pin(inside_lv, lv)
    free_side = np.minimum(d["RightVentricle"], d["LeftAtrium"]) > 3.0
    pin((np.abs(d["LeftVentricle"] - wall) < band) & body & free_side & (wall > 8.0), lv)
    pin((d["RightVentricle"] < band) & (above["Tricuspid"] > 3.0) & (above["Pulmonary"] < -3.0)
        & ~inside_lv, rv)
    for name, (centre, normal, radius) in rings.items():
        offset = points - centre
        axial = offset @ normal
        lateral = offset - np.outer(axial, normal)
        disc = (np.abs(axial) < 2.5) & (np.linalg.norm(lateral, axis=1) < radius + 3.0)
        pin(disc, (ANNULUS_SCALE - 1.0) * lateral + ring_shift[name])

    def far_from(name, centre, distance):
        return (d[name] < band) & (np.linalg.norm(points - centre, axis=1) > distance)

    pin(far_from("Aorta", rings["Aortic"][0], 42.0), zero)
    pin(far_from("PulmonaryArtery", rings["Pulmonary"][0], 38.0), zero)
    for vein in ("PulmonaryVeins", "SuperiorVenaCava", "InferiorVenaCava"):
        pin((d[vein] < band) & (d["LeftAtrium"] > 0) & (d["RightAtrium"] > 0), zero)
    # El techo y la pared posterior de las aurículas están sujetos por las
    # venas. Las orejuelas no: están sobre la raíz de los grandes vasos y se
    # mueven con ella.
    to_ring = np.min([np.linalg.norm(points - r[0], axis=1) - r[2] for r in rings.values()], axis=0)
    veins = np.minimum.reduce([d["PulmonaryVeins"], d["SuperiorVenaCava"], d["InferiorVenaCava"]])
    roof = (to_ring > 18.0) & (veins < 14.0)
    pin((np.minimum(d["LeftAtrium"], d["RightAtrium"]) < band) & roof, zero)

    def close_box(mask):
        cube = mask.reshape(shape).copy()
        for axis in range(3):
            edge = np.moveaxis(cube, axis, 0)
            edge[0] = edge[-1] = True
        return cube

    systole = solve_harmonic(close_box(fixed), value.reshape(*shape, 3))

    # --- Sístole auricular: cada pared auricular hacia dentro, sin pasar de
    # la mitad de lo que mide la cavidad en ese punto; en las orejuelas, que
    # son estrechas, un desplazamiento fijo las cerraría del todo.
    fixed[:] = False
    value[:] = 0.0
    for name, ring in (("LeftAtrium", "Mitral"), ("RightAtrium", "Tricuspid")):
        field = ndimage.gaussian_filter(lumens[name], 1.5)
        local = ndimage.maximum_filter(-field[coarse], size=9).ravel()
        inward = -np.stack([g[coarse] for g in np.gradient(field, H)], axis=-1).reshape(-1, 3)
        inward /= np.maximum(np.linalg.norm(inward, axis=1, keepdims=True), 1e-6)
        centre, normal, radius = rings[ring]
        offset = points - centre
        away = smoothstep((np.linalg.norm(offset, axis=1) - radius) / 12.0)
        veins = np.minimum.reduce([d["PulmonaryVeins"], d["SuperiorVenaCava"], d["InferiorVenaCava"]])
        away = away * smoothstep(veins / 8.0)
        depth = np.minimum(atrial_depth[name], 0.45 * local) * away
        pin((np.abs(d[name]) < band), inward * depth[:, None])
        axial = offset @ normal
        disc = (np.abs(axial) < 2.5) & (np.linalg.norm(offset - np.outer(axial, normal), axis=1) < radius + 3.0)
        pin(disc, -ATRIAL_RECOIL_MM * normal)
    for name in ("LeftVentricle", "RightVentricle"):
        ring = rings["Mitral" if name == "LeftVentricle" else "Tricuspid"]
        pin((d[name] < band) & ((points - ring[0]) @ ring[1] > 18.0), zero)
    for vessel in ("Aorta", "PulmonaryArtery"):
        pin(d[vessel] < 0, zero)
    for vein in ("PulmonaryVeins", "SuperiorVenaCava", "InferiorVenaCava"):
        pin((d[vein] < band) & (d["LeftAtrium"] > 0) & (d["RightAtrium"] > 0), zero)
    atrial = solve_harmonic(close_box(fixed), value.reshape(*shape, 3))

    full = []
    for field in (systole, atrial):
        zoomed = np.zeros((*SHAPE, 3), np.float32)
        index = np.stack(
            np.meshgrid(*[(np.arange(n) - a) / s for n, a in zip(SHAPE, start)], indexing="ij")
        )
        for k in range(3):
            zoomed[..., k] = ndimage.map_coordinates(field[..., k], index, order=1, cval=0.0)
        full.append(zoomed)
    return full, {"ring_shift": ring_shift, "lv_axis": e_lv, "rv_axis": e_rv}
