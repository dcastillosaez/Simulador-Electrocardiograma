import json
import math

import numpy as np
import pytest

from ecg_engine import EcgEngine, get_rhythm, list_rhythms, measure, qtc_bazett_s
from ecg_engine.annotations import annotate
from ecg_engine.mechanics import ContractionMode
from ecg_engine.patient import AvConduction, PatientSpec, build_patient_source
from ecg_engine.types import EventKind

SAMPLE_RATE_HZ = 500
DURATION_S = 10.0

ONE_TO_ONE = [
    "sinus_normal",
    "sinus_tachycardia",
    "sinus_bradycardia",
    "stemi_inferior",
    "svt",
    "av_block_first",
]


def annotate_source(source, profile, pr_is_measurable, t0_s, t1_s, previous_r_s=None):
    events = source.events(t0_s, t1_s) if hasattr(source, "events") else []
    return annotate(
        events,
        atrial_organized=profile.atrial_mode is ContractionMode.SYNCHRONOUS,
        pairs_by_index=bool(getattr(source, "pairs_by_index", False)),
        pr_is_measurable=pr_is_measurable,
        sample_rate_hz=SAMPLE_RATE_HZ,
        previous_r_s=previous_r_s,
    )


def rhythm_annotations(rhythm_id, t0_s=0.0, t1_s=DURATION_S, source=None, previous=None):
    definition = get_rhythm(rhythm_id)
    source = source or EcgEngine(rhythm_id=rhythm_id, seed=3).source
    return annotate_source(
        source,
        definition.mechanical_profile,
        definition.pr_is_measurable,
        t0_s,
        t1_s,
        previous,
    )


def patient_annotations(spec):
    source = build_patient_source(spec, np.random.default_rng(3))
    return annotate_source(
        source, spec.mechanical_profile, spec.pr_is_measurable, 0.0, DURATION_S
    )[0]


def split(annotations):
    atrial = [a for a in annotations if a.kind is EventKind.ATRIAL]
    return atrial, [a for a in annotations if a.kind is EventKind.VENTRICULAR]


@pytest.mark.parametrize("rhythm_id", ONE_TO_ONE)
def test_a_conducted_beat_carries_all_its_waves_in_order(rhythm_id):
    annotations, _ = rhythm_annotations(rhythm_id)
    atrial, beats = split(annotations)
    assert atrial == []
    for beat in beats:
        assert beat.p.onset_s < beat.p.peak_s < beat.p.offset_s
        assert beat.p.offset_s <= beat.qrs.onset_s
        assert beat.qrs.onset_s < beat.qrs.q_s < beat.qrs.r_s
        assert beat.qrs.r_s < beat.qrs.s_s < beat.qrs.offset_s
        assert beat.st.onset_s == beat.qrs.offset_s
        assert beat.st.offset_s == beat.t.onset_s
        assert beat.t.onset_s < beat.t.peak_s < beat.t.offset_s


def test_mobitz_i_grows_the_pr_and_leaves_a_lone_p():
    annotations, _ = rhythm_annotations("av_block_second_mobitz_i")
    atrial, beats = split(annotations)
    assert [b.intervals.pr_s for b in beats[:3]] == pytest.approx([0.16, 0.21, 0.26])
    assert {a.index % 4 for a in atrial} == {3}
    for lone in atrial:
        assert lone.p.peak_s == 0.0
        assert lone.qrs is lone.st is lone.t is None
        assert set(lone.as_payload()["intervals_ms"].values()) == {None}


@pytest.mark.parametrize("rhythm_id", ["av_block_third", "ventricular_tachycardia"])
def test_a_dissociation_annotates_each_chamber_on_its_own(rhythm_id):
    annotations, _ = rhythm_annotations(rhythm_id)
    atrial, beats = split(annotations)
    assert atrial and beats
    assert all(a.p is not None for a in atrial)
    for beat in beats:
        assert beat.p is None and beat.intervals.pr_s is None
        # Un complejo ancho de un solo componente no tiene Q ni S.
        assert beat.qrs.q_s is None and beat.qrs.s_s is None


@pytest.mark.parametrize("rhythm_id", ["atrial_flutter", "atrial_fibrillation"])
def test_f_waves_are_not_p_waves(rhythm_id):
    annotations, _ = rhythm_annotations(rhythm_id)
    atrial, beats = split(annotations)
    assert atrial == [] and beats
    assert all(b.p is None and b.intervals.pr_s is None for b in beats)


def test_ventricular_fibrillation_has_nothing_to_annotate():
    assert rhythm_annotations("ventricular_fibrillation") == ([], None)


@pytest.mark.parametrize("qrs_ms", [90.0, 140.0, 220.0])
def test_a_patient_gets_the_intervals_asked_for(qrs_ms):
    spec = PatientSpec(pr_ms=180.0, qrs_ms=qrs_ms, qt_ms=460.0)
    for beat in patient_annotations(spec):
        assert beat.intervals.pr_s == pytest.approx(0.180)
        assert beat.intervals.qrs_s == pytest.approx(qrs_ms / 1000.0)
        assert beat.intervals.qt_s == pytest.approx(0.460)


def test_a_flat_t_has_no_t_no_st_and_no_qt():
    for beat in patient_annotations(PatientSpec(t_amplitude_scale=0.0)):
        assert beat.t is beat.st is None
        assert beat.intervals.qt_s is beat.intervals.qtc_s is None


def test_an_inverted_t_is_still_a_t():
    inverted = patient_annotations(PatientSpec(t_amplitude_scale=-1.0))
    upright = patient_annotations(PatientSpec())
    assert [b.t for b in inverted] == [b.t for b in upright]


def test_an_invisible_p_has_no_p_and_no_pr():
    for beat in patient_annotations(PatientSpec(p_amplitude_scale=0.0)):
        assert beat.p is None and beat.intervals.pr_s is None


def test_an_invisible_blocked_p_is_not_annotated():
    spec = PatientSpec(
        p_amplitude_scale=0.0, av_conduction=AvConduction.RATIO, conduction_ratio=2
    )
    atrial, beats = split(patient_annotations(spec))
    assert atrial == [] and beats


def test_without_atrial_activity_only_the_escape_is_annotated():
    atrial, beats = split(patient_annotations(PatientSpec(atrial_rate_bpm=0.0)))
    assert atrial == [] and beats
    assert all(b.p is None for b in beats)


def test_a_t_touching_the_qrs_leaves_no_st():
    spec = PatientSpec(qrs_ms=220.0, qt_ms=240.0)
    assert all(b.st is None and b.t is not None for b in patient_annotations(spec))


def test_rr_and_qtc_start_with_the_second_beat():
    _, beats = split(rhythm_annotations("sinus_normal")[0])
    assert beats[0].intervals.rr_s is beats[0].intervals.qtc_s is None
    for before, beat in zip(beats, beats[1:]):
        rr_s = beat.t_s - before.t_s
        assert beat.intervals.rr_s == pytest.approx(rr_s)
        assert beat.intervals.qtc_s == pytest.approx(
            qtc_bazett_s(beat.intervals.qt_s, rr_s)
        )


@pytest.mark.parametrize("rhythm_id", ONE_TO_ONE + ["av_block_second_mobitz_i"])
def test_intervals_agree_with_measure(rhythm_id):
    engine = EcgEngine(rhythm_id=rhythm_id, seed=3, sample_rate_hz=SAMPLE_RATE_HZ)
    signal = engine.generate(int(DURATION_S * SAMPLE_RATE_HZ))
    result = measure(engine.source.events(0.0, DURATION_S), signal, SAMPLE_RATE_HZ)
    _, beats = split(rhythm_annotations(rhythm_id, source=engine.source)[0])

    def mean(name):
        values = [getattr(b.intervals, name) for b in beats]
        return np.mean([v for v in values if v is not None])

    assert mean("pr_s") == pytest.approx(result.pr_mean_s)
    assert mean("qrs_s") == pytest.approx(result.qrs_duration_s)
    assert mean("qt_s") == pytest.approx(result.qt_s)
    assert mean("rr_s") == pytest.approx(result.rr_mean_s)


@pytest.mark.parametrize("rhythm_id", [d.rhythm_id for d in list_rhythms()])
def test_annotations_do_not_depend_on_the_window(rhythm_id):
    whole, last = rhythm_annotations(rhythm_id)
    source = EcgEngine(rhythm_id=rhythm_id, seed=3).source
    chunked, previous = [], None
    for i in range(40):
        part, previous = rhythm_annotations(
            rhythm_id, i / 4, (i + 1) / 4, source, previous
        )
        chunked += part
    key = lambda a: (a.t_s, a.kind.value)  # noqa: E731
    assert sorted(chunked, key=key) == whole
    assert previous == last


@pytest.mark.parametrize("rhythm_id", [d.rhythm_id for d in list_rhythms()])
def test_the_payload_is_valid_json_and_indexes_the_sample(rhythm_id):
    for annotation in rhythm_annotations(rhythm_id)[0]:
        payload = annotation.as_payload()
        json.dumps(payload, allow_nan=False)
        assert payload["sample_index"] == round(annotation.t_s * SAMPLE_RATE_HZ)
        assert payload["kind"] in ("atrial", "ventricular")


def test_the_panel_has_no_pr_either_when_the_p_is_invisible():
    """El panel y la anotación no pueden contradecirse."""
    source = build_patient_source(
        PatientSpec(p_amplitude_scale=0.0), np.random.default_rng(3)
    )
    signal = np.zeros((12, int(DURATION_S * SAMPLE_RATE_HZ)))
    result = measure(source.events(0.0, DURATION_S), signal, SAMPLE_RATE_HZ)
    assert math.isnan(result.pr_mean_s)
