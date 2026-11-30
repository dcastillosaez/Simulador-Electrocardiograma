"""Las anotaciones del trazado y el recorrido del impulso dicen lo mismo.

Son dos vistas del mismo latido, calculadas en dos paquetes. Si el QRS del papel
y el del corazón empezaran en instantes distintos, el alumno vería dos verdades.
"""

from __future__ import annotations

import numpy as np
import pytest

from ecg_engine.annotations import annotate
from ecg_engine.catalog import RHYTHM_IDS, get_rhythm
from ecg_engine.mechanics import ContractionMode
from ecg_engine.patient import AvConduction, PatientSpec, build_patient_source
from ecg_engine.types import EventKind, ImpulseOrigin
from heart_engine import derive_electrical_impulses


def both(source, profile, origin, pr_is_measurable):
    events = source.events(0.0, 10.0)
    impulses = derive_electrical_impulses(
        events,
        profile,
        atrial_origin=origin,
        pairs_by_index=source.pairs_by_index,
        dissociated=source.is_dissociated,
    )
    annotations, _ = annotate(
        events,
        atrial_organized=profile.atrial_mode is ContractionMode.SYNCHRONOUS,
        pairs_by_index=source.pairs_by_index,
        pr_is_measurable=pr_is_measurable,
        sample_rate_hz=500,
    )
    return impulses, annotations


def assert_agree(impulses, annotations):
    assert annotations and len(impulses) == len(annotations)
    by_key = {}
    for impulse in impulses:
        tramos = {s.structure: (s.t_start_s, s.t_end_s) for s in impulse.segments}
        kind = (
            EventKind.VENTRICULAR
            if "ventricular_myocardium" in tramos
            else EventKind.ATRIAL
        )
        by_key[kind, impulse.impulse] = (impulse, tramos)
    for a in annotations:
        impulse, tramos = by_key[a.kind, a.index]
        waves = {
            "right_atrium": a.p,
            "ventricular_myocardium": a.qrs,
            "ventricular_recovery": a.t,
        }
        for structure, wave in waves.items():
            if wave is None:
                assert structure not in tramos
                continue
            assert tramos[structure] == pytest.approx(
                (a.t_s + wave.onset_s, a.t_s + wave.offset_s)
            )
        if a.p is None:
            # Sin P propia: un foco ventricular, o una aurícula desorganizada.
            assert "sa_node" not in tramos
        if a.kind is EventKind.ATRIAL:
            assert impulse.outcome == "blocked"
        if impulse.origin is ImpulseOrigin.VENTRICULAR:
            assert a.p is None and a.intervals.pr_s is None


@pytest.mark.parametrize(
    "rhythm_id",
    [r for r in RHYTHM_IDS if r not in ("ventricular_fibrillation", "custom_patient")],
)
def test_los_ritmos_del_catalogo(rhythm_id):
    definition = get_rhythm(rhythm_id)
    source = definition.build_source(np.random.default_rng(1))
    assert_agree(
        *both(
            source,
            definition.mechanical_profile,
            definition.atrial_origin,
            definition.pr_is_measurable,
        )
    )


@pytest.mark.parametrize("conduction", list(AvConduction))
@pytest.mark.parametrize("qrs_ms", [90.0, 220.0])
def test_los_pacientes(conduction, qrs_ms):
    spec = PatientSpec(av_conduction=conduction, qrs_ms=qrs_ms, qt_ms=450.0)
    source = build_patient_source(spec, np.random.default_rng(1))
    assert_agree(
        *both(source, spec.mechanical_profile, spec.atrial_origin, spec.pr_is_measurable)
    )
