"""La frontera entre motores: `PhysiologyState` → `EngineParams`."""

from __future__ import annotations

from dataclasses import replace

import pytest

from ecg_api.pharmacology import (
    baseline_from_params,
    circulation_adjusted,
    project,
)
from ecg_api.pharmacology.projection import (
    EJECTION_FRACTION_RANGE,
    REFERENCE_STROKE_VOLUME_ML,
    pumping_profile,
)
from ecg_engine import AxisParams, EngineParams, NoiseParams, VariabilityParams
from ecg_engine.catalog import get_rhythm
from ecg_engine.mechanics import NORMAL_PROFILE
from pharmacology_engine import PhysiologyState

PARAMS = EngineParams(
    heart_rate_hz=75 / 60,
    noise=NoiseParams(emg_v=0.01),
    variability=VariabilityParams(rsa_fraction=0.09),
    axis=AxisParams(orientation_deg=30.0, qrs_offset_deg=12.0),
)


def test_el_basal_toma_la_frecuencia_de_mando() -> None:
    state = baseline_from_params(PARAMS).state
    assert state.heart_rate_bpm == pytest.approx(75.0)
    assert state.sinus_rate_bpm == pytest.approx(75.0)


def test_el_basal_toma_la_orientacion_del_eje() -> None:
    assert baseline_from_params(PARAMS).state.axis_deg == pytest.approx(30.0)


def test_la_proyeccion_conserva_ruido_y_variabilidad() -> None:
    """Describen la medición, no al paciente: ningún fármaco los toca."""
    projected = project(PARAMS, PhysiologyState(heart_rate_bpm=140.0))
    assert projected.noise == PARAMS.noise
    assert projected.variability == PARAMS.variability


def test_la_proyeccion_conserva_los_desfases_de_onda() -> None:
    """Los desfases describen el ritmo (un hemibloqueo, una isquemia), no la
    farmacología: sobreescribirlos borraría el ritmo al administrar."""
    projected = project(PARAMS, PhysiologyState(axis_deg=-20.0))
    assert projected.axis.qrs_offset_deg == pytest.approx(12.0)
    assert projected.axis.orientation_deg == pytest.approx(-20.0)


def test_la_proyeccion_traduce_la_frecuencia() -> None:
    projected = project(PARAMS, PhysiologyState(heart_rate_bpm=120.0))
    assert projected.heart_rate_hz == pytest.approx(2.0)


def test_ida_y_vuelta_sin_farmacos() -> None:
    """Sin efecto, proyectar el basal devuelve los mandos —salvo el último
    bit del flotante, que es justo la razón de que `engine_params_at`
    cortocircuite en vez de proyectar."""
    state = baseline_from_params(PARAMS).state
    projected = project(PARAMS, state)
    assert projected.heart_rate_hz == pytest.approx(PARAMS.heart_rate_hz)
    assert projected.axis.orientation_deg == pytest.approx(
        PARAMS.axis.orientation_deg
    )


class TestCirculacionEfectiva:
    """Lo que el ritmo hace mecánicamente manda sobre la hemodinámica.

    Una fibrilación ventricular es una parada cardíaca: el ventrículo tiembla
    y no expulsa nada. Publicar 120/75 y 14 rpm sobre ese trazado enseña
    justo lo contrario de lo que hay que enseñar —que es una parada— y basta
    para que un clínico deje de fiarse del simulador.
    """

    def test_un_ritmo_que_bombea_no_se_toca(self) -> None:
        state = PhysiologyState()
        assert circulation_adjusted(state, NORMAL_PROFILE) is state

    def test_una_fibrilacion_ventricular_no_tiene_tension_ni_respiracion(
        self,
    ) -> None:
        adjusted = circulation_adjusted(
            PhysiologyState(), get_rhythm("ventricular_fibrillation").mechanical_profile
        )
        assert adjusted.systolic_bp_mmhg == 0.0
        assert adjusted.diastolic_bp_mmhg == 0.0
        assert adjusted.mean_bp_mmhg == 0.0
        assert adjusted.respiratory_rate_bpm == 0.0

    def test_una_fibrilacion_ventricular_no_tiene_gasto_ni_pulso(self) -> None:
        adjusted = circulation_adjusted(
            PhysiologyState(), get_rhythm("ventricular_fibrillation").mechanical_profile
        )
        assert adjusted.stroke_volume_ml == 0.0
        assert adjusted.cardiac_output_l_min == 0.0
        assert adjusted.heart_rate_bpm == 0.0

    def test_la_fibrilacion_auricular_si_bombea(self) -> None:
        """La aurícula fibrila, el ventrículo no: hay pulso y hay tensión.

        El ajuste mira la cámara que expulsa, no la que está desorganizada.
        """
        adjusted = circulation_adjusted(
            PhysiologyState(), get_rhythm("atrial_fibrillation").mechanical_profile
        )
        assert adjusted.systolic_bp_mmhg > 0.0
        assert adjusted.cardiac_output_l_min > 0.0

    def test_no_toca_lo_que_un_farmaco_todavia_puede_cambiar(self) -> None:
        """La adrenalina sigue actuando sobre un corazón en fibrilación: eso
        es justo lo que se hace en una parada. La contractilidad y los
        intervalos no son salidas hemodinámicas y se dejan en paz."""
        state = PhysiologyState(contractility=1.8, qt_interval_ms=380.0)
        adjusted = circulation_adjusted(
            state, get_rhythm("ventricular_fibrillation").mechanical_profile
        )
        assert adjusted.contractility == pytest.approx(1.8)
        assert adjusted.qt_interval_ms == pytest.approx(380.0)


def test_la_proyeccion_conserva_los_mandos_del_ritmo() -> None:
    """Los mandos de un flutter o de un bloqueo completo describen el ritmo,
    no la farmacología: un mapa vacío el motor lo lee como «valores de
    catálogo» y reconstruye la fuente con ellos."""
    params = EngineParams(rhythm={"atrial_rate_hz": 250 / 60, "conduction_ratio": 4.0})
    projected = project(params, PhysiologyState(heart_rate_bpm=60.0))
    assert dict(projected.rhythm) == dict(params.rhythm)


class TestMandosPorRitmo:
    """La proyección sobre los ritmos que declaran sus propios mandos."""

    BLOQUEO = EngineParams(
        rhythm={"atrial_rate_hz": 75 / 60, "escape_rate_hz": 35 / 60}
    )

    def test_el_basal_de_un_bloqueo_completo_toma_su_auricula(self) -> None:
        # El de mando es el escape (35); la sinusal es la aurícula (75).
        state = baseline_from_params(
            replace(self.BLOQUEO, heart_rate_hz=35 / 60),
            rhythm_id="av_block_third",
        ).state
        assert state.sinus_rate_bpm == pytest.approx(75.0)

    def test_un_efecto_despreciable_deja_los_mandos_exactos(self) -> None:
        """Un mando que cambiara por un 1 % reconstruiría la fuente sin
        que el trazado mostrara nada distinto."""
        baseline = PhysiologyState(sinus_rate_bpm=75.0)
        state = PhysiologyState(sinus_rate_bpm=75.6, automaticity=1.01)
        projected = project(
            self.BLOQUEO, state, rhythm_id="av_block_third", baseline=baseline
        )
        assert dict(projected.rhythm) == dict(self.BLOQUEO.rhythm)

    def test_la_sinusal_mueve_la_auricula_y_no_el_escape(self) -> None:
        baseline = PhysiologyState(sinus_rate_bpm=75.0)
        state = PhysiologyState(sinus_rate_bpm=90.0)
        projected = project(
            self.BLOQUEO, state, rhythm_id="av_block_third", baseline=baseline
        )
        assert projected.rhythm["atrial_rate_hz"] * 60 == pytest.approx(90.0)
        assert projected.rhythm["escape_rate_hz"] * 60 == pytest.approx(35.0)

    @pytest.mark.parametrize(
        ("av_conduction", "ratio"),
        [(1.35, 2.0), (1.0, 2.0), (0.8, 3.0), (0.7, 3.0), (0.5, 4.0)],
    )
    def test_el_nodo_decide_el_grado_de_bloqueo_del_flutter(
        self, av_conduction: float, ratio: float
    ) -> None:
        params = EngineParams(rhythm={"atrial_rate_hz": 5.0, "conduction_ratio": 2.0})
        projected = project(
            params,
            PhysiologyState(av_conduction=av_conduction),
            rhythm_id="atrial_flutter",
            baseline=PhysiologyState(),
        )
        assert projected.rhythm["conduction_ratio"] == ratio
        assert projected.rhythm["atrial_rate_hz"] == 5.0

    def test_sin_basal_no_se_toca_ningun_mando(self) -> None:
        projected = project(
            self.BLOQUEO, PhysiologyState(sinus_rate_bpm=120.0), rhythm_id="av_block_third"
        )
        assert dict(projected.rhythm) == dict(self.BLOQUEO.rhythm)


class TestPumpingProfile:
    """Lo que se vacía el ventrículo en pantalla es lo que dice el panel."""

    def test_con_el_volumen_sistolico_de_referencia_el_perfil_no_cambia(self) -> None:
        state = PhysiologyState(stroke_volume_ml=REFERENCE_STROKE_VOLUME_ML)
        assert pumping_profile(state, NORMAL_PROFILE).ejection_fraction == pytest.approx(
            NORMAL_PROFILE.ejection_fraction
        )

    def test_la_fraccion_sigue_al_volumen_sistolico(self) -> None:
        half = PhysiologyState(stroke_volume_ml=REFERENCE_STROKE_VOLUME_ML / 2)
        assert pumping_profile(half, NORMAL_PROFILE).ejection_fraction == pytest.approx(
            NORMAL_PROFILE.ejection_fraction / 2
        )

    @pytest.mark.parametrize("stroke_volume_ml", [0.0, 5.0, 300.0])
    def test_no_se_sale_de_lo_que_el_modelo_sabe_dibujar(
        self, stroke_volume_ml: float
    ) -> None:
        low, high = EJECTION_FRACTION_RANGE
        adjusted = pumping_profile(
            PhysiologyState(stroke_volume_ml=stroke_volume_ml), NORMAL_PROFILE
        )
        assert low <= adjusted.ejection_fraction <= high

    def test_un_ventriculo_que_fibrila_no_tiene_nada_que_ajustar(self) -> None:
        profile = get_rhythm("ventricular_fibrillation").mechanical_profile
        assert pumping_profile(PhysiologyState(), profile) is profile
