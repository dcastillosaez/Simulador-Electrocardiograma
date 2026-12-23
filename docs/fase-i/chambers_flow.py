"""Los recorridos de la sangre: líneas de corriente dentro de cada circuito.

Se resuelve el flujo potencial de cada circuito —entra por las venas, sale por la
arteria, no atraviesa paredes— y se siguen sus líneas de corriente. No pretende
ser hemodinámica: es la forma más barata de tener trayectos que llenan la luz, no
se cruzan con una pared y se aprietan donde el conducto se estrecha.

Solo hay un añadido a mano. Un flujo potencial iría de la mitral a la aorta por
el camino corto, sin pasar por el ápex; en el corazón de verdad lo impide la
valva anterior y el remolino que se forma detrás. Aquí lo hace un tabique virtual
entre la cámara de entrada y la de salida, abierto por el lado del ápex.
"""

from __future__ import annotations

import numpy as np
from scipy import ndimage
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra
from scipy.sparse.linalg import LinearOperator, cg

from chambers_geometry import H, ORIGIN, sample

BAFFLE_DEPTH = 0.72
"""Hasta qué fracción del eje largo llega el tabique virtual."""
STEP_MM = 0.4
WALL_MARGIN_MM = 1.2
SEGMENTS = (("vein", 12), ("atrium", 20), ("ventricle", 36), ("artery", 24))
"""Muestras de cada tramo. En las cámaras van por fracción de volumen; en los
vasos también, y su volumen se exporta aparte."""


def _edges(index: np.ndarray, axis: int):
    a = np.moveaxis(index, axis, 0)
    return a[:-1].ravel(), a[1:].ravel()


class Circuit:
    def __init__(self, field, labels, names, inlet_from, outlet_from, baffle) -> None:
        """`field` es la distancia con signo a la luz del circuito; `labels`, a
        cuál de `names` pertenece cada vóxel."""
        lab, _ = ndimage.label(field < -0.3)
        inside = lab == np.bincount(lab.ravel())[1:].argmax() + 1
        self.field, self.labels, self.names = field, labels, names
        self.inside = inside
        voxels = np.argwhere(inside)
        self.points = voxels * H + ORIGIN
        index = np.full(inside.shape, -1)
        index[inside] = np.arange(len(voxels))
        self.index = index
        self.voxels = voxels
        kind = labels[inside]
        chamber = kind == names.index(baffle["ventricle"])
        side = (self.points - baffle["origin"]) @ baffle["across"] > 0
        height = (self.points - baffle["base"]) @ baffle["axis"] / baffle["length"]
        self.open = []
        rows, cols = [], []
        for axis in range(3):
            a, b = _edges(index, axis)
            ok = (a >= 0) & (b >= 0)
            a, b = a[ok], b[ok]
            blocked = chamber[a] & chamber[b] & (side[a] != side[b]) & (height[a] < BAFFLE_DEPTH)
            a, b = a[~blocked], b[~blocked]
            self.open.append((a, b))
            rows += [a, b]
            cols += [b, a]
        rows, cols = np.concatenate(rows), np.concatenate(cols)
        n = len(voxels)
        self.graph = coo_matrix((np.ones(len(rows)), (rows, cols)), shape=(n, n)).tocsr()
        self.inlets = self._tips(kind, inlet_from)
        self.outlets = self._tips(kind, outlet_from)
        self._solve()

    def _tips(self, kind, source) -> np.ndarray:
        """Los extremos de los vasos: los máximos locales de la distancia
        recorrida por dentro desde la cámara o la válvula de la que nacen."""
        vessels, start = source
        mask = np.isin(kind, [self.names.index(v) for v in vessels])
        near = np.isin(kind, [self.names.index(v) for v in start])
        touching = np.flatnonzero(mask & (self.graph @ near.astype(float) > 0))
        sub = np.flatnonzero(mask)
        remap = np.full(len(kind), -1)
        remap[sub] = np.arange(len(sub))
        distance = dijkstra(
            self.graph[sub][:, sub], indices=remap[touching], unweighted=True, min_only=True
        )
        distance[~np.isfinite(distance)] = -1.0
        volume = np.full(self.inside.shape, -1.0)
        volume[tuple(self.voxels[sub].T)] = distance
        peak = ndimage.maximum_filter(volume, size=25)
        tip = (volume > 14.0) & (volume >= peak - 2.0)
        return self.index[tip & self.inside]

    def _solve(self) -> None:
        n = len(self.points)
        known = np.zeros(n, bool)
        value = np.zeros(n)
        known[self.inlets] = known[self.outlets] = True
        value[self.inlets] = 1.0
        degree = np.asarray(self.graph.sum(1)).ravel()
        free = np.flatnonzero(~known & (degree > 0))
        system = -self.graph[free][:, free]
        diagonal = degree[free]
        matrix = LinearOperator(system.shape, matvec=lambda v: system @ v + diagonal * v)
        jacobi = LinearOperator(system.shape, matvec=lambda v: v / diagonal)
        rhs = self.graph[free][:, known] @ value[known]
        solution, info = cg(matrix, rhs, rtol=1e-10, M=jacobi, maxiter=6000)
        if info != 0:
            raise RuntimeError("el flujo potencial no converge")
        value[free] = solution
        # Caudal por cada cara de vóxel. `low[axis]` guarda el que entra por la
        # cara baja de la celda y `high[axis]`, el que sale por la alta.
        self.low = np.zeros((3, *self.inside.shape))
        self.high = np.zeros((3, *self.inside.shape))
        for axis, (a, b) in enumerate(self.open):
            flux = value[a] - value[b]
            self.high[axis][tuple(self.voxels[a].T)] = flux
            self.low[axis][tuple(self.voxels[b].T)] = flux
        ends = np.zeros(n, bool)
        ends[self.inlets] = ends[self.outlets] = True
        self.ends = np.zeros(self.inside.shape, bool)
        self.ends[tuple(self.voxels[ends].T)] = True

    def _velocity(self, points):
        """Lineal entre las dos caras de la celda, que es lo que garantiza que la
        línea no cruce una pared: en una cara cerrada el caudal es cero."""
        u = (points - ORIGIN) / H + 0.5
        cell = np.clip(np.floor(u).astype(int), 0, np.array(self.inside.shape) - 1)
        t = u - cell
        ix = tuple(cell.T)
        v = np.stack(
            [self.low[k][ix] * (1 - t[:, k]) + self.high[k][ix] * t[:, k] for k in range(3)], 1
        )
        return v, self.inside[ix], self.ends[ix]

    def trace(self, seeds: np.ndarray, sign: float):
        """Sigue cada semilla hasta un extremo. Devuelve por línea los puntos y
        la velocidad; las que se atascan salen vacías."""
        points = seeds.copy()
        alive = np.ones(len(seeds), bool)
        arrived = np.zeros(len(seeds), bool)
        track, speeds = [points.copy()], []
        for _ in range(1600):
            v, ok, end = self._velocity(points)
            speed = np.linalg.norm(v, axis=1)
            speeds.append(np.where(alive, speed, np.nan))
            arrived |= alive & end
            alive &= ok & ~end & (speed > 1e-12)
            if not alive.any():
                break
            step = sign * STEP_MM * v / np.maximum(speed, 1e-12)[:, None]
            middle, ok, _ = self._velocity(points + step / 2)
            size = np.linalg.norm(middle, axis=1)
            good = ok & (size > 1e-12)
            step = np.where(good[:, None], sign * STEP_MM * middle / np.maximum(size, 1e-12)[:, None], step)
            points = np.where(alive[:, None], points + step, points)
            track.append(points.copy())
        track, speeds = np.array(track), np.array(speeds)
        out = []
        for i in range(len(seeds)):
            n = int(np.isfinite(speeds[:, i]).sum())
            out.append((track[:n, i], speeds[:n, i]) if arrived[i] else None)
        return out


def _resample(points, weight, count):
    s = np.r_[0.0, np.cumsum(0.5 * (weight[1:] + weight[:-1]))]
    s /= s[-1]
    # Al ralentí de los rincones se le pone tope, así que dos muestras seguidas
    # nunca quedan en el mismo sitio.
    want = np.linspace(0.0, 1.0, count)
    return np.column_stack([np.interp(want, s, points[:, k]) for k in range(3)])


def streamlines(circuit: Circuit, seeds: np.ndarray, order: tuple[tuple[str, ...], ...]):
    """Las líneas que pasan por `seeds` (puntos del anillo auriculoventricular),
    troceadas por estructura y remuestreadas. `order` da las estructuras de cada
    tramo: venas, aurícula, ventrículo y arteria."""
    up = circuit.trace(seeds, -1.0)
    down = circuit.trace(seeds, 1.0)
    smooth = ndimage.gaussian_filter(circuit.field, 1.0)
    slope = np.stack(np.gradient(smooth, H))
    lines = []
    for a, b in zip(up, down):
        if a is None or b is None:
            continue
        points = np.vstack([a[0][::-1], b[0][1:]])
        speed = np.r_[a[1][::-1], b[1][1:]]
        points = ndimage.gaussian_filter1d(points, 4.0, axis=0, mode="nearest")
        for _ in range(6):
            depth = sample(circuit.field, points)
            push = np.maximum(depth + WALL_MARGIN_MM, 0.0)
            if push.max() < 0.05:
                break
            g = np.column_stack([sample(slope[k], points) for k in range(3)])
            g /= np.maximum(np.linalg.norm(g, axis=1, keepdims=True), 1e-6)
            points = points - g * push[:, None]
            points = ndimage.gaussian_filter1d(points, 1.5, axis=0, mode="nearest")
        cell = np.clip(np.round((points - ORIGIN) / H).astype(int), 0, np.array(circuit.inside.shape) - 1)
        kind = circuit.labels[tuple(cell.T)]
        stage = np.zeros(len(points), int)
        for i, group in enumerate(order):
            stage[np.isin(kind, [circuit.names.index(n) for n in group])] = i
        # Un trayecto no vuelve atrás: el tramo es el mayor alcanzado hasta ahí,
        # y se decide mirando cuándo se abandona cada uno por última vez.
        cuts = [int(np.flatnonzero(stage <= i).max()) + 1 for i in range(3)]
        bounds = [0, *cuts, len(points)]
        if any(q - p < 8 for p, q in zip(bounds, bounds[1:])):
            continue
        parts = []
        for (p, q), (_, count) in zip(zip(bounds, bounds[1:]), SEGMENTS):
            piece = slice(max(p - 1, 0), q)
            v = speed[piece]
            weight = 1.0 / (v + 0.8 * np.median(v))
            parts.append(_resample(points[piece], weight, count))
        lines.append(np.vstack(parts))
    return np.array(lines)
