"""Fase F2: las anotaciones que recibe el cliente.

Los fiduciales los prueba `ecg-engine`. Aquí se comprueba lo que añade la
publicación: que no se repiten ni se pierden entre mensajes, que el RR cruza las
fronteras y que lo anunciado es lo que de verdad se dibuja.
"""

from __future__ import annotations

import asyncio
import json

import numpy as np
import pytest
from ecg_engine import EngineParams
from ecg_engine.annotations import annotate
from ecg_engine.catalog import RHYTHM_IDS, get_rhythm
from ecg_engine.mechanics import ContractionMode
from ecg_engine.patient import PatientSpec
from ecg_engine.types import LEAD_ORDER, VariabilityParams

from ecg_api.frames import decode_frame, encode_frame
from ecg_api.simulation import SimulationManager
from ecg_api.streaming import stream_cardiac

MIN_BUFFER_S = 0.3
"""`FrameBuffer.minS` del cliente: por debajo, la reproducción se detiene."""

DRUGS = [
    ("av_block_third", "atropine", 1.0),
    ("ventricular_tachycardia", "epinephrine", 1.0),
    ("atrial_flutter", "adenosine", 6.0),
]


def advance(manager, chunks, *, at=None):
    """Avanza y publica como `stream_cardiac`, unas cuatro veces por segundo.
    `at` son acciones por número de trozo. Devuelve los mensajes, cada uno con
    el instante de generación en que salió, y los trozos de señal."""
    messages, signal = [], []
    for k in range(chunks):
        if at and k in at:
            at[k](manager)
        signal.append(manager.next_chunk())
        if k % 5 in (1, 4):
            messages.append((manager.duration_s, manager.cardiac_events()))
    return messages, signal


def started(rhythm_id, params=None):
    manager = SimulationManager()
    manager.start(rhythm_id, params, seed=1)
    return manager


def annotations_of(messages):
    return [a for _, p in messages for a in p["annotations"]]


def beats_of(messages):
    return [a for a in annotations_of(messages) if a["kind"] == "ventricular"]


def test_el_mensaje_cardiaco_lleva_el_contrato_completo():
    messages, _ = advance(started("sinus_normal"), 40)
    first = annotations_of(messages)[0]
    assert set(first) == {
        "kind", "index", "t_s", "sample_index", "template_id",
        "p", "qrs", "st", "t", "intervals_ms",
    }  # fmt: skip
    assert set(first["p"]) == set(first["t"]) == {"onset_s", "peak_s", "offset_s"}
    assert set(first["qrs"]) == {"onset_s", "q_s", "r_s", "s_s", "offset_s"}
    assert set(first["st"]) == {"onset_s", "offset_s"}
    assert set(first["intervals_ms"]) == {"pr", "qrs", "qt", "rr", "qtc"}


@pytest.mark.parametrize("rhythm_id", RHYTHM_IDS)
def test_lo_anunciado_en_un_minuto_es_lo_que_se_dibuja(rhythm_id):
    """Ni una de más, ni una de menos, ni un RR distinto por haberse publicado
    a trozos."""
    manager = started(rhythm_id)
    messages, _ = advance(manager, 600)
    published = annotations_of(messages)
    json.dumps(published, allow_nan=False)

    source = manager._engine.source  # noqa: SLF001
    if not hasattr(source, "events"):
        assert published == []
        return
    definition = get_rhythm(rhythm_id)
    expected, _ = annotate(
        source.events(0.0, manager._electrical_published_until_s),  # noqa: SLF001
        atrial_organized=(
            definition.mechanical_profile.atrial_mode is ContractionMode.SYNCHRONOUS
        ),
        pairs_by_index=source.pairs_by_index,
        pr_is_measurable=definition.pr_is_measurable,
        sample_rate_hz=500,
    )
    assert published

    def key(a):
        return a["t_s"], a["kind"], a["index"]

    assert sorted(published, key=key) == sorted(
        (a.as_payload() for a in expected), key=key
    )


@pytest.mark.parametrize("rhythm_id", RHYTHM_IDS)
def test_cada_latido_llega_antes_de_reproducirse(rhythm_id):
    messages, _ = advance(started(rhythm_id), 300)
    for generated_s, payload in messages:
        for a in payload["annotations"]:
            onset_s = (a["p"] or a["qrs"])["onset_s"]
            assert a["t_s"] + onset_s >= generated_s - MIN_BUFFER_S, a


@pytest.mark.parametrize("qrs_ms", [90.0, 140.0])
def test_sample_index_senala_la_r_en_los_frames_que_recibe_el_cliente(qrs_ms):
    """El índice del cliente sale del `t_start_s` de cada frame. En esa misma
    coordenada, la muestra anotada tiene que ser el pico de la R."""
    params = EngineParams(
        patient=PatientSpec(qrs_ms=qrs_ms, qt_ms=420.0),
        variability=VariabilityParams(amplitude_fraction=0.0),
    )
    manager = started("custom_patient", params)
    messages, chunks = advance(manager, 100)

    lead = {}
    for chunk in chunks:
        frame = decode_frame(
            encode_frame(
                session_id=manager.session_id,
                sequence_number=chunk.sequence_number,
                sample_rate_hz=500,
                t_start_s=chunk.t_start_s,
                channels_v=chunk.channels_v,
            )
        )
        base = round(frame.t_start_s * frame.sample_rate_hz)
        channel = frame.channels_v[LEAD_ORDER.index("II")]
        lead.update((base + i, float(v)) for i, v in enumerate(channel))

    beats = [b for b in beats_of(messages) if 100 < b["sample_index"] < max(lead) - 100]
    assert len(beats) > 5
    for beat in beats:
        index = beat["sample_index"]
        window = range(index - 40, index + 41)
        peak = max(window, key=lead.__getitem__)
        assert abs(peak - index) <= 1


def test_las_anotaciones_no_se_repiten():
    for rhythm_id in ("sinus_normal", "av_block_third", "av_block_second_mobitz_i"):
        messages, _ = advance(started(rhythm_id), 200)
        keys = [(a["kind"], a["index"]) for a in annotations_of(messages)]
        assert len(keys) == len(set(keys))


def test_solo_el_primer_latido_queda_sin_rr():
    messages, _ = advance(started("sinus_normal"), 200)
    without = [b["index"] for b in beats_of(messages) if b["intervals_ms"]["rr"] is None]
    assert without == [0]


def test_en_pausa_no_hay_anotaciones_nuevas():
    manager = started("sinus_normal")
    advance(manager, 30)
    manager.cardiac_events()
    assert manager.cardiac_events()["annotations"] == []


@pytest.mark.parametrize("rhythm_id, drug, dose", DRUGS)
def test_un_farmaco_que_reconstruye_la_fuente_no_mezcla_epocas_en_el_rr(
    rhythm_id, drug, dose
):
    manager = started(rhythm_id)
    messages, _ = advance(
        manager, 300, at={30: lambda m: m.administer(drug, dose, "IV")}
    )
    by_epoch: dict[float, list[dict]] = {}
    for _, payload in messages:
        by_epoch.setdefault(payload["source_started_s"], []).extend(
            a for a in payload["annotations"] if a["kind"] == "ventricular"
        )
    assert len(by_epoch) > 1, "el fármaco no llegó a reconstruir la fuente"
    for beats in by_epoch.values():
        for k, beat in enumerate(beats):
            rr = beat["intervals_ms"]["rr"]
            if k == 0:
                assert rr is None
            else:
                expected = (beat["t_s"] - beats[k - 1]["t_s"]) * 1000.0
                assert rr == pytest.approx(expected, abs=1.1)


def test_editar_al_paciente_cambia_las_anotaciones_de_la_fuente_nueva():
    manager = started("custom_patient", EngineParams(patient=PatientSpec(pr_ms=160.0)))
    advance(manager, 50)
    manager.update(EngineParams(patient=PatientSpec(pr_ms=280.0)))
    messages, _ = advance(manager, 50)
    assert {b["intervals_ms"]["pr"] for b in beats_of(messages)} == {280.0}


def test_cambiar_de_ritmo_olvida_la_ultima_r():
    manager = started("sinus_normal")
    advance(manager, 50)
    manager.start("sinus_tachycardia", None, seed=1)
    messages, _ = advance(manager, 30)
    beats = beats_of(messages)
    assert beats[0]["intervals_ms"]["rr"] is None
    assert beats[0]["t_s"] < 2.0  # el reloj nuevo empieza en cero


def test_panel_y_anotaciones_dan_el_mismo_pr():
    manager = started("custom_patient", EngineParams(patient=PatientSpec(pr_ms=200.0)))
    messages, _ = advance(manager, 120)
    panel = manager.measurements()["values"]["pr_ms"]
    assert np.mean([b["intervals_ms"]["pr"] for b in beats_of(messages)]) == (
        pytest.approx(panel)
    )


@pytest.mark.parametrize(
    "field, is_published",
    [("events", True), ("electrical", True), ("annotations", True), (None, False)],
)
def test_el_bucle_publica_si_hay_algo_que_contar(field, is_published):
    manager = started("sinus_normal")
    payload = {"type": "cardiac_events", "events": [], "electrical": [], "annotations": []}
    if field is not None:
        payload[field] = [{}]
    manager.cardiac_events = lambda: payload  # type: ignore[method-assign]
    published: list[dict] = []

    async def publish(message):
        published.append(message)

    async def run():
        task = asyncio.create_task(stream_cardiac(manager, publish, interval_s=0.01))
        await asyncio.sleep(0.03)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    asyncio.run(run())
    assert published  # el estado del corazón sale siempre
    assert any(m is payload for m in published) is is_published
