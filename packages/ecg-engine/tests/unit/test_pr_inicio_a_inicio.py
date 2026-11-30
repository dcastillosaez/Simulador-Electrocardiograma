"""El PR se mide como en papel: del inicio de la P al inicio del QRS.

Se comprueba sobre las extensiones de las plantillas, sin pasar por `measure`:
medir con la misma cuenta que coloca el latido daría por bueno cualquier error
que compartieran las dos.
"""

import math

import numpy as np
import pytest

from ecg_engine import EcgEngine, EngineParams, get_rhythm, measure
from ecg_engine.beat import get_template, target_extent_s
from ecg_engine.conduction import FixedPR, FixedRatioBlock, WenckebachPR
from ecg_engine.patient import (
    MAX_PR_MS,
    MIN_PR_MS,
    AvConduction,
    PatientSpec,
    build_patient_source,
)
from ecg_engine.types import CardiacEvent, EventKind, WaveTarget

SAMPLE_RATE_HZ = 500


def onset_s(event: CardiacEvent) -> float:
    target = WaveTarget.P if event.kind is EventKind.ATRIAL else WaveTarget.QRS
    return event.t_s + target_extent_s(get_template(event.template_id), target)[0]


def paper_pr_s(events) -> list[float]:
    """El PR de cada latido conducido, emparejado por índice."""
    p_by_index = {e.index: e for e in events if e.kind is EventKind.ATRIAL}
    return [
        onset_s(e) - onset_s(p_by_index[e.index])
        for e in events
        if e.kind is EventKind.VENTRICULAR and e.index in p_by_index
    ]


def patient_events(spec: PatientSpec):
    return build_patient_source(spec, np.random.default_rng(1)).events(0.0, 10.0)


@pytest.mark.parametrize("qrs_ms", [60.0, 90.0, 140.0, 220.0])
@pytest.mark.parametrize("pr_ms", [MIN_PR_MS, 160.0, 280.0, MAX_PR_MS])
def test_el_pr_pedido_es_el_del_trazado_con_cualquier_qrs(pr_ms, qrs_ms):
    spec = PatientSpec(atrial_rate_bpm=60.0, pr_ms=pr_ms, qrs_ms=qrs_ms, qt_ms=450.0)
    intervals = paper_pr_s(patient_events(spec))
    assert intervals
    assert intervals == pytest.approx([pr_ms / 1000.0] * len(intervals))


@pytest.mark.parametrize("qrs_ms", [90.0, 220.0])
def test_el_bloqueo_de_un_paciente_tambien_respeta_su_pr(qrs_ms):
    spec = PatientSpec(
        atrial_rate_bpm=120.0,
        av_conduction=AvConduction.RATIO,
        conduction_ratio=2,
        pr_ms=180.0,
        qrs_ms=qrs_ms,
        qt_ms=420.0,
    )
    intervals = paper_pr_s(patient_events(spec))
    assert intervals == pytest.approx([0.18] * len(intervals))


@pytest.mark.parametrize(
    "rhythm_id, expected_s",
    [
        ("sinus_normal", 0.16),
        ("sinus_tachycardia", 0.16),
        ("sinus_bradycardia", 0.16),
        ("stemi_inferior", 0.16),
        ("svt", 0.09),
        ("av_block_first", 0.26),
    ],
)
def test_los_ritmos_de_conduccion_fija_cumplen_su_pr(rhythm_id, expected_s):
    engine = EcgEngine(rhythm_id=rhythm_id, seed=1, sample_rate_hz=SAMPLE_RATE_HZ)
    intervals = paper_pr_s(engine.source.events(0.0, 10.0))
    assert intervals == pytest.approx([expected_s] * len(intervals))


def test_mobitz_i_alarga_el_pr_del_papel():
    engine = EcgEngine(rhythm_id="av_block_second_mobitz_i", seed=1)
    intervals = paper_pr_s(engine.source.events(0.0, 10.0))
    assert intervals[:3] == pytest.approx([0.16, 0.21, 0.26])


@pytest.mark.parametrize("qrs_ms", [90.0, 140.0, 220.0])
def test_measure_publica_el_mismo_pr_que_se_ve(qrs_ms):
    spec = PatientSpec(pr_ms=160.0, qrs_ms=qrs_ms, qt_ms=450.0)
    events = patient_events(spec)
    signal = np.zeros((12, 10 * SAMPLE_RATE_HZ))
    result = measure(events, signal, SAMPLE_RATE_HZ)
    assert result.pr_mean_s == pytest.approx(np.mean(paper_pr_s(events)))
    assert result.pr_mean_s == pytest.approx(0.160)


def test_el_qrs_nunca_empieza_antes_de_que_acabe_la_p():
    """Con el PR mínimo del editor queda segmento PR; no hace falta recortar."""
    start, end = target_extent_s(get_template("sinus_p"), WaveTarget.P)
    assert MIN_PR_MS / 1000.0 > end - start


@pytest.mark.parametrize(
    "policy",
    [
        FixedPR(pr_s=0.26, template_id="wide_qrst"),
        WenckebachPR(0.16, 0.05, 4, template_id="wide_qrst"),
        FixedRatioBlock(2, 0.2, template_id="wide_qrst"),
    ],
)
@pytest.mark.parametrize("atrial_template", ["sinus_p", "flutter_f"])
def test_max_delay_cubre_el_retardo_real_entre_picos(policy, atrial_template):
    """De él depende el margen hacia atrás del render: si se queda corto, la T
    de un latido se corta en la frontera entre dos trozos."""
    atrial = [
        CardiacEvent(EventKind.ATRIAL, float(i), atrial_template, i) for i in range(12)
    ]
    conducted = policy.conduct(atrial, np.random.default_rng(1), 0.0, 12.0)
    assert max(e.t_s - atrial[e.index].t_s for e in conducted) <= policy.max_delay_s + 1e-9


@pytest.mark.parametrize("qrs_ms", [90.0, 220.0])
@pytest.mark.parametrize("pr_ms", [160.0, MAX_PR_MS])
def test_la_senal_no_depende_del_troceado(pr_ms, qrs_ms):
    spec = PatientSpec(atrial_rate_bpm=60.0, pr_ms=pr_ms, qrs_ms=qrs_ms, qt_ms=450.0)

    def engine():
        built = EcgEngine(rhythm_id="custom_patient", seed=1, sample_rate_hz=SAMPLE_RATE_HZ)
        built.update_params(EngineParams(patient=spec))
        return built

    whole = engine().generate(5000)
    chunked_engine = engine()
    chunked = np.concatenate([chunked_engine.generate(50) for _ in range(100)], axis=1)
    np.testing.assert_allclose(chunked, whole, atol=1e-9)


def test_sin_onda_t_no_hay_qt():
    spec = PatientSpec(t_amplitude_scale=0.0)
    signal = np.zeros((12, 10 * SAMPLE_RATE_HZ))
    assert math.isnan(measure(patient_events(spec), signal, SAMPLE_RATE_HZ).qt_s)


def test_el_bloqueo_de_primer_grado_sigue_por_encima_de_200_ms():
    definition = get_rhythm("av_block_first")
    engine = EcgEngine(rhythm_id=definition.rhythm_id, seed=1)
    assert min(paper_pr_s(engine.source.events(0.0, 10.0))) > 0.200
