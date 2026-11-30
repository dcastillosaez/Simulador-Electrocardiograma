"""Qué onda auricular provoca cada QRS.

Lo necesitan el recorrido del impulso, en `heart-engine`, y las anotaciones del
trazado. Vive aquí, en un solo sitio, porque dos copias de esta cuenta
acabarían enseñando un latido conducido en el corazón y bloqueado en el papel.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Sequence

from .types import CardiacEvent, EventKind


@dataclass(frozen=True, slots=True)
class AtrioventricularPairing:
    """El reparto de los eventos de una llamada a `events`, en su orden."""

    conducted: tuple[tuple[CardiacEvent, CardiacEvent], ...]
    """Cada onda auricular con el QRS que provoca."""

    unconducted: tuple[CardiacEvent, ...]
    """Ondas auriculares sin QRS. No todas son bloqueos: las ondas f de una
    fibrilación o las P de una disociación tampoco tienen el suyo."""

    unpaired: tuple[CardiacEvent, ...]
    """QRS que ninguna onda auricular de la llamada explica."""


def pair_atrioventricular(
    events: Sequence[CardiacEvent], *, pairs_by_index: bool
) -> AtrioventricularPairing:
    """Empareja por índice, y solo si la política de conducción lo conserva.

    `BeatBasedSource.events` entrega cada onda auricular junto con el QRS que
    provoca, aunque caiga después del final de la ventana: que falte se sabe sin
    mirar al futuro y no depende de cómo se trocee. Con `pairs_by_index` falso
    —bloqueo completo, TV, FA— los QRS se numeran aparte, y que un índice
    coincida no es conducción.
    """
    atrial = {e.index: e for e in events if e.kind is EventKind.ATRIAL}
    ventricular = [e for e in events if e.kind is EventKind.VENTRICULAR]
    qrs_by_index = (
        {e.index: e for e in ventricular if e.index in atrial}
        if pairs_by_index
        else {}
    )
    return AtrioventricularPairing(
        conducted=tuple(
            (wave, qrs_by_index[index])
            for index, wave in atrial.items()
            if index in qrs_by_index
        ),
        unconducted=tuple(
            wave for index, wave in atrial.items() if index not in qrs_by_index
        ),
        unpaired=tuple(e for e in ventricular if e.index not in qrs_by_index),
    )
