"""Fiduciales de cada latido: dónde empieza, culmina y acaba cada onda.

No se detecta nada sobre la señal. Los instantes salen de la plantilla del
latido, la misma que lo dibuja, así que son la verdad del motor y no una
estimación: buscar picos en una señal con ruido sería inventar una segunda.

Describe **este** latido. `measurements` promedia diez segundos y describe el
ritmo: son cosas distintas y no deben fusionarse.

`None` significa «no existe aquí», nunca un error. Una FA no tiene P, una P
bloqueada no tiene QRS y una FV no tiene latidos que anotar.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Sequence

from .beat import get_template, has_wave, target_extent_s
from .measurements import qtc_bazett_s
from .pairing import pair_atrioventricular
from .types import BeatTemplate, CardiacEvent, EventKind, WaveTarget


@dataclass(frozen=True, slots=True)
class WaveFiducials:
    """Una P o una T. Segundos relativos al instante del latido."""

    onset_s: float
    peak_s: float
    offset_s: float

    def as_payload(self) -> dict[str, float]:
        return {
            "onset_s": round(self.onset_s, 3),
            "peak_s": round(self.peak_s, 3),
            "offset_s": round(self.offset_s, 3),
        }


@dataclass(frozen=True, slots=True)
class QrsFiducials:
    """`r_s` es la referencia temporal, no el punto más alto de cada tira: en
    aVR es una deflexión negativa. Un QRS ancho de un solo componente no tiene
    Q ni S diferenciadas."""

    onset_s: float
    q_s: float | None
    r_s: float
    s_s: float | None
    offset_s: float

    def as_payload(self) -> dict[str, float | None]:
        return {
            "onset_s": round(self.onset_s, 3),
            "q_s": _rounded(self.q_s, 3),
            "r_s": round(self.r_s, 3),
            "s_s": _rounded(self.s_s, 3),
            "offset_s": round(self.offset_s, 3),
        }


@dataclass(frozen=True, slots=True)
class SegmentFiducials:
    onset_s: float
    offset_s: float

    def as_payload(self) -> dict[str, float]:
        return {
            "onset_s": round(self.onset_s, 3),
            "offset_s": round(self.offset_s, 3),
        }


@dataclass(frozen=True, slots=True)
class BeatIntervals:
    """En segundos, como todo el motor. Los milisegundos son del contrato."""

    pr_s: float | None = None
    qrs_s: float | None = None
    qt_s: float | None = None
    rr_s: float | None = None
    qtc_s: float | None = None

    def as_payload(self) -> dict[str, float | None]:
        return {
            "pr": _ms(self.pr_s),
            "qrs": _ms(self.qrs_s),
            "qt": _ms(self.qt_s),
            "rr": _ms(self.rr_s),
            "qtc": _ms(self.qtc_s),
        }


@dataclass(frozen=True, slots=True)
class BeatAnnotation:
    """Un latido, o una P que no llega a serlo.

    `kind` es ventricular si hay QRS, con su P dentro cuando la tiene, y
    auricular si es una P sin QRS. La pareja (`kind`, `index`) solo identifica
    dentro de una fuente: reconstruirla vuelve a contar desde cero.
    """

    kind: EventKind
    index: int
    t_s: float
    sample_index: int
    template_id: str
    p: WaveFiducials | None
    qrs: QrsFiducials | None
    st: SegmentFiducials | None
    t: WaveFiducials | None
    intervals: BeatIntervals

    def as_payload(self) -> dict[str, Any]:
        return {
            "kind": self.kind.value,
            "index": self.index,
            "t_s": round(self.t_s, 3),
            "sample_index": self.sample_index,
            "template_id": self.template_id,
            "p": self.p.as_payload() if self.p else None,
            "qrs": self.qrs.as_payload() if self.qrs else None,
            "st": self.st.as_payload() if self.st else None,
            "t": self.t.as_payload() if self.t else None,
            "intervals_ms": self.intervals.as_payload(),
        }


def annotate(
    events: Sequence[CardiacEvent],
    *,
    atrial_organized: bool,
    pairs_by_index: bool,
    pr_is_measurable: bool,
    sample_rate_hz: int,
    previous_r_s: float | None = None,
) -> tuple[list[BeatAnnotation], float | None]:
    """Anota los eventos de una llamada a `events`, ordenados por instante.

    Devuelve también la última R, que hay que pasar en `previous_r_s` la próxima
    vez: es lo que hace que el RR no dependa de dónde caiga la frontera entre
    dos ventanas. Quien llama la olvida al reconstruirse la fuente.

    Sin aurícula organizada no hay ondas P: las F de un flutter y las f de una
    fibrilación no lo son, aunque una F conduzca.
    """
    pairing = pair_atrioventricular(events, pairs_by_index=pairs_by_index)
    annotations: list[BeatAnnotation] = []

    if atrial_organized:
        for wave in pairing.unconducted:
            p = _wave(wave, WaveTarget.P, wave.t_s)
            if p is None:
                continue  # una P de amplitud cero no deja nada que anotar
            annotations.append(
                _annotation(wave, sample_rate_hz, p=p, intervals=BeatIntervals())
            )

    beats = [(None, qrs) for qrs in pairing.unpaired]
    beats += [
        (wave if atrial_organized else None, qrs) for wave, qrs in pairing.conducted
    ]
    beats.sort(key=lambda beat: beat[1].t_s)
    for wave, event in beats:
        rr_s = None if previous_r_s is None else event.t_s - previous_r_s
        previous_r_s = event.t_s
        annotations.append(
            _ventricular(event, wave, rr_s, pr_is_measurable, sample_rate_hz)
        )

    annotations.sort(key=lambda item: (item.t_s, item.kind.value))
    return annotations, previous_r_s


def _ventricular(
    event: CardiacEvent,
    wave: CardiacEvent | None,
    rr_s: float | None,
    pr_is_measurable: bool,
    sample_rate_hz: int,
) -> BeatAnnotation:
    template = get_template(event.template_id)
    qrs = _qrs(template)
    t = _wave(event, WaveTarget.T, event.t_s)
    p = _wave(wave, WaveTarget.P, event.t_s) if wave is not None else None
    # Con la T pegada al QRS no queda segmento que señalar.
    st = (
        SegmentFiducials(qrs.offset_s, t.onset_s)
        if t is not None and t.onset_s > qrs.offset_s
        else None
    )
    qt_s = t.offset_s - qrs.onset_s if t is not None else None
    qtc_s = (
        qtc_bazett_s(qt_s, rr_s)
        if qt_s is not None and rr_s is not None
        else math.nan
    )
    intervals = BeatIntervals(
        pr_s=qrs.onset_s - p.onset_s if p is not None and pr_is_measurable else None,
        qrs_s=qrs.offset_s - qrs.onset_s,
        qt_s=qt_s,
        rr_s=rr_s,
        qtc_s=None if math.isnan(qtc_s) else qtc_s,
    )
    return _annotation(
        event, sample_rate_hz, p=p, qrs=qrs, st=st, t=t, intervals=intervals
    )


def _annotation(
    event: CardiacEvent,
    sample_rate_hz: int,
    *,
    intervals: BeatIntervals,
    p: WaveFiducials | None = None,
    qrs: QrsFiducials | None = None,
    st: SegmentFiducials | None = None,
    t: WaveFiducials | None = None,
) -> BeatAnnotation:
    return BeatAnnotation(
        kind=event.kind,
        index=event.index,
        t_s=event.t_s,
        sample_index=round(event.t_s * sample_rate_hz),
        template_id=event.template_id,
        p=p,
        qrs=qrs,
        st=st,
        t=t,
        intervals=intervals,
    )


def _wave(
    event: CardiacEvent, target: WaveTarget, reference_s: float
) -> WaveFiducials | None:
    """La onda de un evento, relativa a `reference_s`. Culmina en su componente
    de mayor amplitud, sea cual sea su signo: una T invertida también culmina."""
    template = get_template(event.template_id)
    if not has_wave(template, target):
        return None
    start, end = target_extent_s(template, target)
    peak = max(template.components_for(target), key=lambda c: abs(c.amplitude_v))
    shift_s = event.t_s - reference_s
    return WaveFiducials(shift_s + start, shift_s + peak.center_s, shift_s + end)


def _qrs(template: BeatTemplate) -> QrsFiducials:
    """Q y S son las deflexiones negativas a un lado y otro de la R, que es el
    instante del evento y por tanto el cero."""
    start, end = target_extent_s(template, WaveTarget.QRS)
    negative = [
        c.center_s for c in template.components_for(WaveTarget.QRS) if c.amplitude_v < 0
    ]
    return QrsFiducials(
        onset_s=start,
        q_s=max((c for c in negative if c < 0.0), default=None),
        r_s=0.0,
        s_s=min((c for c in negative if c > 0.0), default=None),
        offset_s=end,
    )


def _rounded(value: float | None, digits: int) -> float | None:
    return None if value is None else round(value, digits)


def _ms(seconds: float | None) -> float | None:
    return None if seconds is None else round(seconds * 1000.0, 1)
