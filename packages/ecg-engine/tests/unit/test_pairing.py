import pytest

from ecg_engine import EcgEngine
from ecg_engine.pairing import pair_atrioventricular
from ecg_engine.types import CardiacEvent, EventKind


def event(kind: EventKind, t_s: float, index: int) -> CardiacEvent:
    template = "sinus_p" if kind is EventKind.ATRIAL else "normal_qrst"
    return CardiacEvent(kind=kind, t_s=t_s, template_id=template, index=index)


def p(t_s: float, index: int) -> CardiacEvent:
    return event(EventKind.ATRIAL, t_s, index)


def qrs(t_s: float, index: int) -> CardiacEvent:
    return event(EventKind.VENTRICULAR, t_s, index)


def pairing_of(rhythm_id: str):
    source = EcgEngine(rhythm_id=rhythm_id, seed=3).source
    return pair_atrioventricular(
        source.events(0.0, 10.0), pairs_by_index=source.pairs_by_index
    )


def test_no_events_is_an_empty_pairing():
    result = pair_atrioventricular([], pairs_by_index=True)
    assert (result.conducted, result.unconducted, result.unpaired) == ((), (), ())


def test_each_event_ends_up_in_exactly_one_group():
    events = [p(0.0, 0), qrs(0.2, 0), p(0.8, 1), qrs(1.5, 7)]
    result = pair_atrioventricular(events, pairs_by_index=True)
    assert result.conducted == ((events[0], events[1]),)
    assert result.unconducted == (events[2],)
    assert result.unpaired == (events[3],)


def test_a_shared_index_is_not_conduction_if_the_policy_numbers_apart():
    events = [p(0.0, 0), qrs(0.2, 0)]
    result = pair_atrioventricular(events, pairs_by_index=False)
    assert result.conducted == ()
    assert result.unconducted == (events[0],)
    assert result.unpaired == (events[1],)


@pytest.mark.parametrize("rhythm_id", ["sinus_normal", "av_block_first", "svt"])
def test_one_to_one_rhythms_pair_every_wave(rhythm_id):
    result = pairing_of(rhythm_id)
    assert result.conducted
    assert result.unconducted == result.unpaired == ()


def test_mobitz_i_leaves_one_wave_per_cycle_without_qrs():
    result = pairing_of("av_block_second_mobitz_i")
    assert result.unpaired == ()
    assert {wave.index % 4 for wave in result.unconducted} == {3}


def test_flutter_pairs_the_f_wave_that_conducts():
    result = pairing_of("atrial_flutter")
    assert result.unpaired == ()
    assert all(wave.index % 2 == 0 for wave, _ in result.conducted)


@pytest.mark.parametrize(
    "rhythm_id", ["av_block_third", "ventricular_tachycardia", "atrial_fibrillation"]
)
def test_rhythms_that_number_apart_never_pair(rhythm_id):
    result = pairing_of(rhythm_id)
    assert result.conducted == ()
    assert result.unconducted and result.unpaired


@pytest.mark.parametrize(
    "rhythm_id", ["sinus_normal", "av_block_second_mobitz_i", "atrial_flutter"]
)
def test_pairing_does_not_depend_on_the_window(rhythm_id):
    """Un QRS que cae fuera de la ventana llega igual con su onda."""
    whole = pairing_of(rhythm_id)
    source = EcgEngine(rhythm_id=rhythm_id, seed=3).source
    chunks = [
        pair_atrioventricular(
            source.events(i / 10, (i + 1) / 10), pairs_by_index=source.pairs_by_index
        )
        for i in range(100)
    ]
    assert sum((c.conducted for c in chunks), ()) == whole.conducted
    assert sum((c.unconducted for c in chunks), ()) == whole.unconducted
    assert sum((c.unpaired for c in chunks), ()) == whole.unpaired
