"""Regresiones del informe de `docs/analisis/2026-12-22-bugs-y-mejoras.md`."""

import math

import pytest

from ecg_engine import EcgEngine, EngineParams, av_relationship, measure, qtc_bazett_s
from ecg_engine.catalog import get_rhythm, list_rhythms
from ecg_engine.patient import AvConduction, PatientSpec
from ecg_engine.mechanics import ContractionMode
from ecg_engine.types import EventKind


def _rates(engine: EcgEngine, start_s: float, end_s: float) -> tuple[int, int]:
    events = engine.source.events(start_s, end_s)
    return tuple(
        sum(e.kind is kind for e in events)
        for kind in (EventKind.ATRIAL, EventKind.VENTRICULAR)
    )


@pytest.mark.parametrize("conduction", list(AvConduction))
def test_update_sin_cambios_no_mueve_las_frecuencias_del_paciente(conduction):
    spec = PatientSpec(atrial_rate_bpm=80.0, av_conduction=conduction)
    engine = EcgEngine("custom_patient", 1, params=EngineParams(patient=spec))
    engine.generate(5000)
    before = _rates(engine, 0.0, 10.0)
    engine.update_params(engine.params)
    engine.generate(15000)
    after = _rates(engine, 30.0, 40.0)
    assert after == pytest.approx(before, abs=1)


@pytest.mark.parametrize(
    "rhythm_id",
    [r.rhythm_id for r in list_rhythms() if r.rhythm_id != "ventricular_fibrillation"],
)
def test_update_sin_cambios_no_mueve_las_frecuencias_del_catalogo(rhythm_id):
    params = EngineParams(
        heart_rate_hz=get_rhythm(rhythm_id).default_parameters["heart_rate_hz"]
    )
    engine = EcgEngine(rhythm_id, 1, params=params)
    if not hasattr(engine.source, "events"):
        pytest.skip("sin eventos")
    engine.generate(5000)
    before = _rates(engine, 0.0, 10.0)
    engine.update_params(engine.params)
    engine.generate(15000)
    after = _rates(engine, 30.0, 40.0)
    # Holgura del 10 %: en la FA el RR es aleatorio.
    assert after == pytest.approx(before, rel=0.1, abs=2)


def test_mobitz_i_publica_4_3_estable():
    spec = PatientSpec(
        atrial_rate_bpm=75.0,
        av_conduction=AvConduction.WENCKEBACH,
        wenckebach_cycle=4,
    )
    engine = EcgEngine("custom_patient", 1, params=EngineParams(patient=spec))
    signal = engine.generate(60000)
    for second in range(10, 110):
        events = engine.source.events(second - 10, second)
        result = measure(events, signal, engine.sample_rate_hz, pairs_by_index=True)
        relation = av_relationship(
            events,
            result.atrial_rate_hz,
            result.ventricular_rate_hz,
            pairs_by_index=True,
        )
        assert relation == "4:3"
        assert result.ventricular_rate_hz * 60 == pytest.approx(56.25, abs=1.5)


def test_auricula_sin_escape_se_contrae_y_el_ventriculo_no():
    spec = PatientSpec(
        atrial_rate_bpm=70.0,
        av_conduction=AvConduction.COMPLETE_BLOCK,
        escape_rate_bpm=0.0,
    )
    profile = spec.mechanical_profile
    assert profile.atrial_mode is ContractionMode.SYNCHRONOUS
    assert profile.ventricular_mode is ContractionMode.ABSENT


def test_qtc_no_se_publica_por_encima_de_100_lpm():
    assert math.isnan(qtc_bazett_s(0.32, 0.4))
    assert not math.isnan(qtc_bazett_s(0.36, 0.6))
