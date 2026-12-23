"""Las valvas, encajadas en luces de verdad.

Las de la fase D se colocaron contra moldes macizos: bastaba con que no asomaran
del órgano. Con las cámaras huecas eso no llega, porque una valva que atraviesa
su pared se ve desde dentro.

- Las auriculoventriculares son las de la fuente, con sus cuerdas. Solo se corrige
  la pose abierta: donde se metía en la pared, se apoya en ella.
- Las sigmoideas se vuelven a hacer. Las de la fuente venían ya talladas contra
  el molde y al abrirse salían hasta 9 mm fuera de la arteria. Una sigmoidea
  tiene una forma muy definida —tres bolsillos cosidos a la pared por una línea en
  corona, que cerrados se tocan en una estrella de tres puntas y abiertos se
  pegan a la pared— y aquí se construye sobre la pared que le ha tocado.
"""

from __future__ import annotations

import numpy as np
from scipy import ndimage

from chambers_geometry import H, sample, smoothstep

CUSP_SPAN = 26
CUSP_RISE = 14
LEAFLET_HALF_MM = 0.35
OPEN_FRACTION = 0.86
"""Hasta dónde llega el borde libre abierto, en radios. No toca la pared: detrás
queda el seno, que es lo que permite que la valva vuelva a cerrarse."""
CONTACT_MM = 0.8


def lumen_axis(field, ring):
    """El centro de la luz en el plano del anillo."""
    centre, normal, radius = ring
    u = np.cross(normal, [0.0, 0.0, 1.0])
    u /= np.linalg.norm(u)
    v = np.cross(normal, u)
    centre = centre.copy()
    for _ in range(5):
        reach = wall_radius(field, centre, normal, u, v, np.linspace(0, 2 * np.pi, 72, False), 0.0, radius)
        angle = np.linspace(0, 2 * np.pi, 72, False)
        area = reach**2
        centre = centre + (2 / 3) * (
            (reach * area * np.cos(angle)).sum() * u + (reach * area * np.sin(angle)).sum() * v
        ) / area.sum()
    return centre, u, v


def wall_radius(field, centre, normal, u, v, angle, height, radius):
    """Distancia del eje a la pared en cada dirección. Con tope: en la boca de
    un vaso que se bifurca no hay pared a esa altura."""
    steps = np.arange(2.0, 1.3 * radius, 0.25)
    angle, height = np.broadcast_arrays(angle, height)
    ray = np.cos(angle)[..., None] * u + np.sin(angle)[..., None] * v
    points = centre + height[..., None, None] * normal + steps[:, None] * ray[..., None, :]
    outside = sample(field, points.reshape(-1, 3)).reshape(points.shape[:-1]) > 0
    first = np.where(outside.any(-1), outside.argmax(-1), len(steps) - 1)
    return steps[first]


def semilunar_cusps(field, ring, casts, names, nadir, commissure):
    """Las tres valvas de una sigmoidea sobre su pared. `nadir` y `commissure`
    son las alturas, sobre el anillo, del fondo del bolsillo y de sus dos
    esquinas."""
    centre, normal, radius = ring
    centre, u, v = lumen_axis(field, ring)
    # Cada valva conserva el lado que tenía en la fuente, y con él su nombre.
    bearing = []
    for name in names:
        out = casts[name].mean(0) - centre
        bearing.append(np.arctan2(out @ v, out @ u))
    order = np.argsort(bearing)
    turn = np.angle(np.mean([np.exp(1j * (bearing[k] - 2 * np.pi * i / 3)) for i, k in enumerate(order)]))
    cusps = {}
    for i, k in enumerate(order):
        middle = turn + 2 * np.pi * i / 3
        cusps[names[k]] = _cusp(field, centre, normal, u, v, middle, radius, nadir, commissure)
    return cusps


def _cusp(field, centre, normal, u, v, middle, radius, nadir, commissure):
    across = np.linspace(-1.0, 1.0, CUSP_SPAN)
    rise = np.linspace(0.0, 1.0, CUSP_RISE)
    s, t = np.meshgrid(across, rise, indexing="ij")
    tall = commissure - nadir
    angle = middle + s * (np.pi / 3) * 0.985
    foot = nadir + tall * np.abs(s) ** 2.0
    # El borde libre cuelga un poco entre las comisuras.
    edge = commissure - 0.16 * tall * (1.0 - s**2)
    height_open = foot + (edge - foot) * t
    angles, heights = angle.ravel(), height_open.ravel()
    reach = wall_radius(field, centre, normal, u, v, angles, heights, radius).reshape(s.shape)
    reach = ndimage.gaussian_filter(reach, 1.5, mode="nearest")
    foot_reach = reach[:, :1]

    def place(r, a, z):
        return (
            centre
            + (r * np.cos(a))[..., None] * u
            + (r * np.sin(a))[..., None] * v
            + z[..., None] * normal
        )

    lift = np.sin(np.pi * t / 2)
    opened = place(reach * (1.0 - (1.0 - OPEN_FRACTION) * lift * (1.0 - s**4)), angle, height_open)

    # Cerrada: el borde libre va de una comisura al centro y a la otra, pegado a
    # las dos vecinas; el vientre cuelga hacia el ventrículo.
    corner = middle + np.sign(s) * np.pi / 3
    free = place(np.abs(s) * reach[:, -1:], corner, edge)
    free = free + 0.45 * (np.cos(middle) * u + np.sin(middle) * v)
    attached = place(np.broadcast_to(foot_reach, s.shape), angle, foot)
    blend = smoothstep(t)[..., None] * 0.35 + t[..., None] * 0.65
    closed = attached + (free - attached) * blend
    sag = (0.30 * tall * np.sin(np.pi * t) ** 0.9 * (1.0 - s**2))[..., None]
    closed = closed - sag * normal
    closed[:, 0] = opened[:, 0]
    halfway = 0.10 * tall * (np.sin(np.pi * t / 2) * (1.0 - s**2))[..., None] * normal

    faces = _shell_faces(*s.shape)
    rest, rest_normal = _shell(closed)
    wide, wide_normal = _shell(opened)
    mid, mid_normal = _shell((closed + opened) / 2 + halfway)
    if _volume(rest, faces) < 0:
        faces = faces[:, ::-1]
    return {
        "position": rest,
        "normal": rest_normal,
        "faces": faces,
        "targets": [
            {"position": wide - rest, "normal": wide_normal - rest_normal},
            {
                "position": mid - (rest + wide) / 2,
                "normal": mid_normal - (rest_normal + wide_normal) / 2,
            },
        ],
    }


def _surface_normals(grid):
    a = np.gradient(grid, axis=0)
    b = np.gradient(grid, axis=1)
    n = np.cross(a, b)
    return n / np.maximum(np.linalg.norm(n, axis=-1, keepdims=True), 1e-9)


def _shell(grid):
    """Lámina con grosor: dos caras y, con sus propios vértices, el canto."""
    n = _surface_normals(grid)
    front, back = grid + LEAFLET_HALF_MM * n, grid - LEAFLET_HALF_MM * n
    return (
        np.vstack([front.reshape(-1, 3), back.reshape(-1, 3)]),
        np.vstack([n.reshape(-1, 3), -n.reshape(-1, 3)]),
    )


def _shell_faces(rows, cols):
    index = np.arange(rows * cols).reshape(rows, cols)
    a, b, c, d = index[:-1, :-1], index[1:, :-1], index[1:, 1:], index[:-1, 1:]
    front = np.vstack([np.column_stack([a.ravel(), b.ravel(), c.ravel()]),
                       np.column_stack([a.ravel(), c.ravel(), d.ravel()])])
    back = front[:, ::-1] + rows * cols
    loop = np.r_[index[:, 0], index[-1, 1:], index[-2::-1, -1], index[0, -2:0:-1]]
    after = np.roll(loop, -1)
    shift = rows * cols
    rim = np.vstack([np.column_stack([loop, loop + shift, after]),
                     np.column_stack([after, loop + shift, after + shift])])
    return np.vstack([front, back, rim])


def _volume(vertices, faces):
    a, b, c = (vertices[faces[:, k]] for k in range(3))
    return float(np.einsum("ij,ij->i", a, np.cross(b, c)).sum())


def rest_on_wall(field, position, faces, targets):
    """Pose abierta y pose intermedia de una valva auriculoventricular, apoyadas
    en la pared donde la atravesaban. Lo que en reposo ya está dentro de la
    pared es la inserción, y ahí se queda."""
    smooth = ndimage.gaussian_filter(field, 1.0)
    slope = np.gradient(smooth, H)
    allowed = np.maximum(sample(field, position), -CONTACT_MM)
    edges = np.vstack([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]])
    edges = np.vstack([edges, edges[:, ::-1]])
    # La malla del `.glb` repite vértices donde cambia la normal.
    _, weld = np.unique(np.round(position, 3), axis=0, return_inverse=True)
    weld = weld.ravel()
    count = weld.max() + 1

    def spread(values):
        out = np.zeros((count, 3))
        total = np.zeros(count)
        np.add.at(out, weld[edges[:, 0]], values[weld[edges[:, 1]]])
        np.add.at(total, weld[edges[:, 0]], 1.0)
        return 0.5 * values + 0.5 * out / np.maximum(total, 1.0)[:, None]

    def settle(pose):
        pose = pose.copy()
        for _ in range(12):
            over = np.maximum(sample(field, pose) - allowed, 0.0)
            if over.max() < 0.1:
                break
            g = np.column_stack([sample(k, pose) for k in slope])
            g /= np.maximum(np.linalg.norm(g, axis=1, keepdims=True), 1e-6)
            push = np.zeros((count, 3))
            total = np.zeros(count)
            np.add.at(push, weld, -g * over[:, None])
            np.add.at(total, weld, 1.0)
            push /= total[:, None]
            for _ in range(3):
                push = spread(push)
            pose = pose + push[weld]
        return pose

    wide = settle(position + targets[0]["position"])
    mid = settle(position + targets[0]["position"] / 2 + targets[1]["position"])
    return [
        {"position": wide - position, "normal": targets[0]["normal"]},
        {"position": mid - (position + wide) / 2, "normal": targets[1]["normal"]},
    ]
