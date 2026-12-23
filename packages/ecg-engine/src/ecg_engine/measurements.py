"""Medidas fisiológicas derivadas de una simulación.

Son la base de los golden measurements. Su valor está en que fallan con un
mensaje que se entiende: «el PR medio pasó de 160 a 190 ms» dice algo, «el
array difiere en la posición 4127» no dice nada.

Los tiempos se miden sobre los **eventos**, no sobre la señal: detectar picos
en una señal con ruido introduce sus propios errores, y aquí lo que interesa
es verificar la fisiología que el motor pretende generar.
"""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass
from fractions import Fraction
from typing import Sequence

import numpy as np

from .beat import get_template, has_wave, onset_shift_s, qrs_duration_s, qt_duration_s
from .pairing import pair_atrioventricular
from .types import LEAD_ORDER, CardiacEvent, EventKind, WaveTarget

PR_DISSOCIATION_THRESHOLD_S: float = 0.05
"""Por encima de esta dispersión, el PR deja de considerarse medible.

En un bloqueo AV completo cada QRS cae a una distancia arbitraria de la P
anterior. Promediar esas distancias daría un número perfectamente calculado y
clínicamente falso, así que se devuelve NaN.

El mismo umbral decide la disociación en `av_relationship`, y es el mismo
hecho visto dos veces: un PR que no se puede promediar es exactamente un PR
que no existe porque nadie manda sobre nadie.
"""

MAX_CONDUCTION_PERIOD: int = 6
"""Cada cuántos latidos, como mucho, puede repetirse un patrón de conducción.

Un Wenckebach conduce con un PR distinto en cada posición del ciclo y vuelve
a empezar: sus intervalos P-QRS son dispersos pero **periódicos**. Sin mirar
esa periodicidad, la dispersión sola lo confunde con una disociación, y basta
un ciclo de cinco para que ocurra.

El tope tiene que ser bajo, y no por rendimiento. Dos cámaras disociadas
también repiten patrón —si van a 75 y a 40, la distancia P-QRS se repite cada
ocho latidos— así que un tope alto acabaría llamando «conducción» a una
disociación. Seis cubre los ciclos de Wenckebach que se ven y se queda por
debajo de los periodos que producen los escapes del catálogo.

Queda un caso que ni esto ni nadie resuelve: la disociación isorrítmica, con
las dos cámaras al mismo paso. Ahí el trazado es genuinamente ambiguo y un
cardiólogo tampoco puede distinguirla de una conducción fija sin más datos.
"""

MIN_SINGLE_BEAT_WINDOW_S: float = 3.0
"""Ventana mínima para dar una frecuencia con un solo latido.

Tres segundos son el RR del escape más lento que describe el catálogo, 20 lpm.
Por debajo, un latido suelto no dice nada de la frecuencia: lo único que hay es
que la ventana es corta.
"""

AV_RATIO_MAX_TERM: int = 6
"""Mayor número que puede aparecer a un lado de la relación.

Cubre lo que se ve en la práctica —1:1, 2:1, 3:1, 4:1, y los Wenckebach 3:2,
4:3, 5:4— y deja fuera las fracciones que solo describen ruido. Sin este
tope, cualquier par de frecuencias produce una proporción exacta y que nadie
escribiría jamás en un informe, del tipo 22:3.
"""

QTC_MIN_RR_S: float = 0.6 - 1e-3
"""RR mínimo (100 lpm) para publicar un QTc, con margen de redondeo."""

DISSOCIATED: str = "dissociated"
"""Aurícula y ventrículo laten cada uno por su cuenta."""

VARIABLE: str = "variable"
"""Hay conducción, pero sin una proporción que se pueda escribir."""

AV_RATIO_TOLERANCE: float = 0.03
"""Error relativo que se admite entre la fracción y las frecuencias reales.

Las frecuencias se miden sobre una ventana finita, así que un 2:1 perfecto
llega como 2,004:1. Por encima de este margen la relación se declara
variable en vez de inventar un ratio.
"""


@dataclass(frozen=True, slots=True)
class Measurements:
    """Las medidas de una tira, en unidades SI.

    Hay dos frecuencias y no una porque en el corazón hay dos relojes. En
    un ritmo sinusal marcan lo mismo y la distinción parece pedante; en un
    bloqueo AV completo la aurícula va a 75 y el ventrículo a 40, y decir
    «la frecuencia» sin apellido es decir un número que no describe a nadie.
    El pulso del paciente, lo que un clínico llama frecuencia cardíaca, es
    siempre `ventricular_rate_hz`.
    """

    atrial_rate_hz: float
    ventricular_rate_hz: float
    rr_mean_s: float
    rr_std_s: float
    pr_mean_s: float
    qrs_duration_s: float
    qt_s: float
    r_amplitude_lead_ii_v: float

    def as_dict(self) -> dict[str, float]:
        return {k: float(v) for k, v in asdict(self).items()}


def qtc_bazett_s(qt_s: float, rr_s: float) -> float:
    """QT corregido por frecuencia, fórmula de Bazett: QTc = QT / √RR.

    Se expone como función suelta y no como campo de `Measurements` a
    propósito: añadir un campo obligaría a regenerar los golden measurements
    de los doce ritmos, que es mucha superficie de cambio para una raíz
    cuadrada. Quien quiera el QTc lo compone con `qt_s` y `rr_mean_s`.

    Bazett sobrecorrige en los extremos —infla el QTc en taquicardia y lo
    hunde en bradicardia— y eso es sabido desde 1920. Se usa igualmente
    porque es la que llevan los monitores de cabecera y la que el alumno va a
    encontrarse en la planta; enseñar otra distinta sería enseñar mal.

    Un valor no medible se propaga como no medible: `measure` devuelve NaN
    ante una disociación AV o morfologías mezcladas, y corregir un NaN no lo
    convierte en un número.
    """
    if math.isnan(qt_s) or math.isnan(rr_s) or rr_s <= 0.0:
        return math.nan
    # Por encima de 100 lpm Bazett infla la cifra hasta valores absurdos
    # (836 ms en una TV): mejor no publicar nada que enseñarla.
    if rr_s < QTC_MIN_RR_S:
        return math.nan
    return qt_s / math.sqrt(rr_s)


def _event_times(events: Sequence[CardiacEvent], kind: EventKind) -> np.ndarray:
    return np.array([e.t_s for e in events if e.kind is kind], dtype=np.float64)


def _atrioventricular_intervals(
    atrial_times: np.ndarray, ventricular_times: np.ndarray
) -> list[float]:
    """Distancia de cada QRS a la actividad auricular que lo precede.

    Va de pico a pico: su dispersión dice si alguien manda sobre alguien, y
    para eso da igual desde dónde se mida. El PR sí lo corrige `_pr_mean_s`.
    """
    if atrial_times.size == 0 or ventricular_times.size == 0:
        return []
    intervals: list[float] = []
    for qrs_s in ventricular_times:
        preceding = atrial_times[atrial_times <= qrs_s]
        if preceding.size:
            intervals.append(float(qrs_s - preceding[-1]))
    return intervals


def _is_steady(values: Sequence[float]) -> bool:
    return bool(values) and float(np.std(values)) <= PR_DISSOCIATION_THRESHOLD_S


def _is_dissociated(intervals: list[float]) -> bool:
    """Cierto cuando cada QRS cae a una distancia arbitraria de su P.

    No confundir con «no hay PR»: en un flutter 2:1 tampoco se publica un PR,
    pero cada QRS sigue a su onda F a distancia fija y la conducción existe.
    Lo que delata la disociación es que la distancia no siga ninguna regla.

    Dos reglas cuentan como conducción. La distancia constante es la
    evidente. La otra es la periódica: un Wenckebach alarga el PR latido a
    latido y vuelve a empezar, así que sus intervalos están dispersos —hasta
    150 ms de diferencia entre el primero y el último del ciclo— mientras el
    ventrículo obedece a la aurícula sin fallar. Mirar solo la dispersión
    llamaba «disociación» a un ritmo perfectamente conducido.
    """
    if not intervals:
        return False
    if _is_steady(intervals):
        return False  # conducción con PR constante
    for period in range(2, MAX_CONDUCTION_PERIOD + 1):
        if len(intervals) < 2 * period:
            break
        if all(_is_steady(intervals[start::period]) for start in range(period)):
            return False  # conducción con patrón periódico
    return True


def _conduction_cycle(events: Sequence[CardiacEvent]) -> tuple[int, int] | None:
    """(ondas P, QRS) del ciclo de conducción más corto que explica la tira.

    Se cuenta sobre los eventos y no dividiendo frecuencias: una ventana
    cortada a mitad de un Wenckebach daba 5:4 o «variable» en un 4:3 regular.
    Solo vale para políticas que emparejan por índice.
    """
    pairing = pair_atrioventricular(events, pairs_by_index=True)
    waves = sorted(
        [(wave.t_s, True) for wave, _ in pairing.conducted]
        + [(wave.t_s, False) for wave in pairing.unconducted]
    )
    pattern = [conducted for _, conducted in waves]
    for period in range(1, min(MAX_CONDUCTION_PERIOD, len(pattern) - 1) + 1):
        if pattern[period:] == pattern[:-period] and any(pattern[:period]):
            return period, sum(pattern[:period])
    return None


def _pr_mean_s(events: Sequence[CardiacEvent], pr_is_measurable: bool) -> float:
    """El PR medio, del inicio de la P al inicio del QRS.

    Las plantillas son las mismas en todos los latidos conducidos de un ritmo;
    si conviven varias se promedia la corrección de cada pareja.
    """
    if not pr_is_measurable:
        # El ritmo no tiene PR por definición. No hay nada que promediar y el
        # umbral estadístico de abajo no basta: en un flutter la relación
        # F-QRS es perfectamente regular, así que la dispersión es cero y
        # cualquier guardarraíl basado en dispersión la daría por buena.
        return math.nan
    atrial_times = _event_times(events, EventKind.ATRIAL)
    intervals = _atrioventricular_intervals(
        atrial_times, _event_times(events, EventKind.VENTRICULAR)
    )
    if not intervals:
        return math.nan
    if _is_dissociated(intervals):
        return math.nan  # disociación auriculoventricular
    atrial = [e for e in events if e.kind is EventKind.ATRIAL]
    if not all(has_wave(get_template(e.template_id), WaveTarget.P) for e in atrial):
        return math.nan  # conduce, pero sin P visible no hay desde dónde medir
    shifts = []
    for qrs in (e for e in events if e.kind is EventKind.VENTRICULAR):
        preceding = int(np.searchsorted(atrial_times, qrs.t_s, side="right")) - 1
        if preceding >= 0:
            shifts.append(
                onset_shift_s(atrial[preceding].template_id, qrs.template_id)
            )
    return float(np.mean(intervals) + np.mean(shifts))


def av_relationship(
    events: Sequence[CardiacEvent],
    atrial_rate_hz: float,
    ventricular_rate_hz: float,
    dissociated: bool = False,
    pairs_by_index: bool = False,
) -> str | None:
    """Cómo se relacionan las dos frecuencias, dicho como lo diría un informe.

    Devuelve `"2:1"`, `"4:3"` y demás cuando hay conducción con una relación
    reconocible; `"variable"` cuando la hay pero sin proporción estable —la
    respuesta ventricular de una fibrilación—; `"dissociated"` cuando no hay
    mando alguno; y `None` cuando falta una de las dos frecuencias y no hay
    nada que relacionar.

    Va suelta y no como campo de `Measurements` por lo mismo que
    `qtc_bazett_s`: es una lectura derivada de dos medidas que ya están
    publicadas, y meterla dentro obligaría a que los golden measurements
    —que son números— guardaran texto.

    Dos números iguales no bastan para decir 1:1. En una taquicardia
    ventricular las aurículas pueden ir casualmente al mismo paso que el
    foco sin que ninguna gobierne a la otra, así que la disociación se
    comprueba antes, y sobre los eventos: es la dispersión de la distancia
    P-QRS la que lo dice.

    `dissociated` lo aporta quien conoce la conducción, porque hay disociación
    que los eventos no delatan: una TV a 150 sobre una aurícula a 75 repite la
    distancia cada dos latidos, y sin este dato salía «1:2» en vez de
    «disociada».
    """
    if (
        math.isnan(atrial_rate_hz)
        or math.isnan(ventricular_rate_hz)
        or atrial_rate_hz <= 0.0
        or ventricular_rate_hz <= 0.0
    ):
        return None

    if dissociated:
        return DISSOCIATED
    atrial_times = _event_times(events, EventKind.ATRIAL)
    ventricular_times = _event_times(events, EventKind.VENTRICULAR)
    if _is_dissociated(_atrioventricular_intervals(atrial_times, ventricular_times)):
        return DISSOCIATED

    cycle = _conduction_cycle(events) if pairs_by_index else None
    if cycle is not None:
        # Sin reducir: un ciclo 4:2 es un 2:1, y `Fraction` ya lo escribe así.
        counted = Fraction(*cycle)
        return f"{counted.numerator}:{counted.denominator}"

    measured = atrial_rate_hz / ventricular_rate_hz
    ratio = Fraction(measured).limit_denominator(AV_RATIO_MAX_TERM)
    if ratio.numerator > AV_RATIO_MAX_TERM or ratio.numerator < 1:
        return VARIABLE
    if abs(float(ratio) - measured) / float(ratio) > AV_RATIO_TOLERANCE:
        return VARIABLE
    return f"{ratio.numerator}:{ratio.denominator}"


def _rate_hz(times_s: np.ndarray, duration_s: float) -> float:
    """Frecuencia a partir del intervalo medio entre eventos.

    Contar eventos y dividir por la ventana solo da múltiplos de una décima
    de hercio en diez segundos: un sinusal a 70 salía 66 o 72 según cuántos
    latidos cayeran dentro, al lado de un RR de 861 ms que dice 69,7, y un
    escape a 35 alternaba entre 30 y 36. Con dos eventos ya hay un intervalo
    y la cifra es la del ritmo. El recuento queda para un único evento, donde
    no hay intervalo que medir, y solo sobre una ventana que lo justifique:
    un latido en los primeros 100 ms de una sesión no son 600 lpm.
    """
    if times_s.size >= 2:
        return 1.0 / float(np.diff(times_s).mean())
    if times_s.size == 1 and duration_s >= MIN_SINGLE_BEAT_WINDOW_S:
        return 1.0 / duration_s
    return math.nan


def measure(
    events: Sequence[CardiacEvent],
    signal_v: np.ndarray,
    sample_rate_hz: int,
    pr_is_measurable: bool = True,
    atrial_rate_is_measurable: bool = True,
    pairs_by_index: bool = False,
) -> Measurements:
    """Extrae las medidas fisiológicas de una simulación.

    `pr_is_measurable` lo aporta el catálogo, porque es un hecho del ritmo y
    no de la señal. Sin él, un flutter publicaría un PR de 140 ms: la
    relación entre la onda F que conduce y su QRS es regular como un reloj,
    así que ningún guardarraíl estadístico la delata.

    `atrial_rate_is_measurable` es lo mismo para la frecuencia auricular, y
    viene del mismo sitio: contar ondas siempre da un número, pero las 420
    ondas f por minuto de una fibrilación no son una frecuencia auricular.
    Cuando el ritmo dice que no se cuentan, se publica NaN.
    """
    atrial = _event_times(events, EventKind.ATRIAL)
    ventricular = _event_times(events, EventKind.VENTRICULAR)

    duration_s = signal_v.shape[1] / float(sample_rate_hz)
    ventricular_rate_hz = _rate_hz(ventricular, duration_s)
    atrial_rate_hz = (
        _rate_hz(atrial, duration_s) if atrial_rate_is_measurable else math.nan
    )

    rr = np.diff(ventricular) if ventricular.size > 1 else np.array([])
    rr_mean_s = float(rr.mean()) if rr.size else math.nan
    rr_std_s = float(rr.std()) if rr.size else math.nan

    # Con bloqueo periódico los RR no son uniformes y la media de una ventana
    # cortada en cualquier punto bailaba. El ciclo entero sale de la aurícula.
    cycle = _conduction_cycle(events) if pairs_by_index else None
    if cycle is not None and cycle[0] > cycle[1] and atrial.size > 1:
        ventricular_rate_hz = _rate_hz(atrial, duration_s) * cycle[1] / cycle[0]
        rr_mean_s = 1.0 / ventricular_rate_hz

    ventricular_events = [e for e in events if e.kind is EventKind.VENTRICULAR]
    template_ids = {e.template_id for e in ventricular_events}
    if len(template_ids) == 1:
        template = get_template(next(iter(template_ids)))
        qrs_s = qrs_duration_s(template)
        qt_s = qt_duration_s(template)
    else:
        # Sin latidos ventriculares no hay nada que medir. Y con latidos de
        # morfología distinta en el mismo trazado —conducidos y de escape
        # conviviendo— tampoco existe «el» QRS: hay dos. Devolver el del
        # primero sería un número arbitrario con apariencia de medida, el
        # mismo error que el PR evita ante una disociación.
        qrs_s = math.nan
        qt_s = math.nan

    return Measurements(
        atrial_rate_hz=atrial_rate_hz,
        ventricular_rate_hz=ventricular_rate_hz,
        rr_mean_s=rr_mean_s,
        rr_std_s=rr_std_s,
        pr_mean_s=_pr_mean_s(events, pr_is_measurable),
        qrs_duration_s=qrs_s,
        qt_s=qt_s,
        r_amplitude_lead_ii_v=float(signal_v[LEAD_ORDER.index("II")].max()),
    )
