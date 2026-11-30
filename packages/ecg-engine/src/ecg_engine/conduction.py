"""Políticas de conducción auriculoventricular.

El tren auricular emite ondas P y no sabe nada de bloqueos. Estas políticas
consumen esos eventos y deciden cuáles conducen y con qué PR.

Toda política es determinista **a partir del índice del evento**, nunca del
número de llamadas recibidas. Ese detalle es lo que permite renderizar la
señal por chunks sin que el resultado dependa de dónde caigan las fronteras.

Añadir Mobitz II o preexcitación consiste en escribir una política nueva
aquí, sin tocar los trenes.
"""

from __future__ import annotations

from bisect import bisect_left
from dataclasses import dataclass
from typing import Protocol, Sequence, runtime_checkable

import numpy as np

from .beat import get_template, onset_shift_s, target_extent_s
from .types import CardiacEvent, EventKind, WaveTarget


@runtime_checkable
class ConductionPolicy(Protocol):
    """Convierte eventos auriculares en eventos ventriculares.

    La ventana `[t0_s, t1_s)` llega explícita y no se deduce de los eventos
    recibidos. Las políticas puras la ignoran, porque su salida depende solo
    del índice de cada P. `IrregularConduction` la necesita: sin ella tendría
    que adivinar el rango a partir del primer y el último evento auricular, y
    entonces su corrección dependería de cuántas ondas f caigan en el trozo
    —un invariante que vive en el renderer, no aquí—. Una fibrilación
    auricular perdería latidos en silencio el día que alguien ajustara el
    margen de render.
    """

    def conduct(
        self,
        atrial: Sequence[CardiacEvent],
        rng: np.random.Generator,
        t0_s: float,
        t1_s: float,
    ) -> list[CardiacEvent]: ...


def _ventricular(source: CardiacEvent, pr_s: float, template_id: str) -> CardiacEvent:
    """Crea el QRS que resulta de conducir una P, conservando su índice.

    `pr_s` es el PR del papel, de inicio de P a inicio de QRS, y los eventos
    marcan picos: la R se coloca restando lo que las separa. Sumar el PR al
    pico de la P lo acortaba tanto más cuanto más ancho fuera el QRS, y un
    PR pedido de 160 ms con un QRS de 220 se leía como 78 en el trazado.
    """
    return CardiacEvent(
        kind=EventKind.VENTRICULAR,
        t_s=source.t_s + pr_s - onset_shift_s(source.template_id, template_id),
        template_id=template_id,
        index=source.index,
    )


def _max_peak_delay_s(pr_s: float, template_id: str) -> float:
    """Cota del retardo entre el pico de la P y el de la R.

    La política no conoce la plantilla auricular, así que no descuenta la
    media P que queda antes de su pico: sobra margen, nunca falta.
    """
    qrs_start, _ = target_extent_s(get_template(template_id), WaveTarget.QRS)
    return pr_s - qrs_start


@dataclass(frozen=True, slots=True)
class FixedPR:
    """Conducción 1:1 con PR constante.

    Cubre el ritmo sinusal, las taquicardias y bradicardias sinusales, la
    TSV y —con un `pr_s` largo— el bloqueo AV de primer grado. El bloqueo de
    primer grado no merece una política propia: es exactamente esto.
    """

    pr_s: float
    template_id: str = "normal_qrst"

    #: Cada QRS conserva el índice de la P que lo provocó. Es lo que permite
    #: saber, sin mirar al futuro, qué P conduce y cuál se queda en el nodo AV.
    pairs_by_index = True

    @property
    def max_delay_s(self) -> float:
        return _max_peak_delay_s(self.pr_s, self.template_id)

    def conduct(
        self,
        atrial: Sequence[CardiacEvent],
        rng: np.random.Generator,
        t0_s: float,
        t1_s: float,
    ) -> list[CardiacEvent]:
        return [_ventricular(p, self.pr_s, self.template_id) for p in atrial]


@dataclass(frozen=True, slots=True)
class WenckebachPR:
    """Mobitz I: el PR se alarga hasta que un latido no conduce.

    Dentro de cada ciclo de `cycle_length` ondas P, la posición `i` conduce
    con `pr_base_s + i * pr_increment_s`, salvo la última, que se bloquea.
    Tras la caída, el PR vuelve al valor base.
    """

    pr_base_s: float
    pr_increment_s: float
    cycle_length: int
    template_id: str = "normal_qrst"

    pairs_by_index = True

    def __post_init__(self) -> None:
        if self.cycle_length < 2:
            raise ValueError(
                f"cycle_length debe ser al menos 2, recibido {self.cycle_length}"
            )

    @property
    def max_delay_s(self) -> float:
        """Lo fija la última P que conduce, que es la penúltima del ciclo."""
        longest_pr_s = self.pr_base_s + (self.cycle_length - 2) * self.pr_increment_s
        return _max_peak_delay_s(longest_pr_s, self.template_id)

    def conduct(
        self,
        atrial: Sequence[CardiacEvent],
        rng: np.random.Generator,
        t0_s: float,
        t1_s: float,
    ) -> list[CardiacEvent]:
        conducted: list[CardiacEvent] = []
        for p in atrial:
            position = p.index % self.cycle_length
            if position == self.cycle_length - 1:
                continue  # latido caído
            pr_s = self.pr_base_s + position * self.pr_increment_s
            conducted.append(_ventricular(p, pr_s, self.template_id))
        return conducted


@dataclass(frozen=True, slots=True)
class FixedRatioBlock:
    """Conducción n:1 con PR constante.

    Es la política del flutter auricular (2:1, 4:1) y serviría igual para un
    Mobitz II, que no entra en el MVP.
    """

    ratio: int
    pr_s: float
    template_id: str = "normal_qrst"

    pairs_by_index = True

    def __post_init__(self) -> None:
        if self.ratio < 2:
            raise ValueError(f"ratio debe ser al menos 2, recibido {self.ratio}")

    @property
    def max_delay_s(self) -> float:
        return _max_peak_delay_s(self.pr_s, self.template_id)

    def conduct(
        self,
        atrial: Sequence[CardiacEvent],
        rng: np.random.Generator,
        t0_s: float,
        t1_s: float,
    ) -> list[CardiacEvent]:
        return [
            _ventricular(p, self.pr_s, self.template_id)
            for p in atrial
            if p.index % self.ratio == 0
        ]


@dataclass(frozen=True, slots=True)
class CompleteBlock:
    """BAV de tercer grado: ninguna P alcanza el ventrículo.

    Los QRS no desaparecen: los aporta una fuente de escape ventricular
    independiente, configurada en el catálogo. Aquí simplemente no se
    conduce nada, que es justo lo que ocurre en el nodo AV.
    """

    #: Los QRS del escape llevan su propia numeración: un índice que coincida
    #: con el de una P no es conducción.
    pairs_by_index = False

    def conduct(
        self,
        atrial: Sequence[CardiacEvent],
        rng: np.random.Generator,
        t0_s: float,
        t1_s: float,
    ) -> list[CardiacEvent]:
        return []


class IrregularConduction:
    """Conducción irregular de la fibrilación auricular.

    Es la única política **con estado**, y por dos motivos independientes.

    El primero es clínico: en la FA la frecuencia que importa es la respuesta
    ventricular, y esa la fija el nodo AV, no la aurícula. Controlar la
    frecuencia de una FA significa mover `mean_rr_s`, que es justo lo que hace
    un frenador del nodo AV. De ahí que sea mutable.

    El segundo es de determinismo. Las demás políticas derivan su
    comportamiento del índice del evento auricular, así que son puras. Esta no
    puede: la irregularidad del RR sale del RNG, y sortear en cada llamada
    haría que el resultado dependiera de dónde caigan las fronteras de chunk.
    Por eso mantiene una línea temporal cacheada que solo crece hacia adelante,
    exactamente el mismo patrón que `EventTrain`. Sin esa caché, renderizar
    10 s de una vez y renderizar cien chunks de 100 ms darían señales
    distintas, y los golden de muestras y de eventos describirían latidos
    diferentes sin que ningún test lo delatara.

    La actividad auricular en la FA es caótica y de alta frecuencia; el nodo AV
    deja pasar impulsos de forma impredecible. El resultado es un RR
    genuinamente irregular, no un RR regular con ruido encima.
    """

    _MIN_RR_S: float = 0.24

    #: Los QRS de una FA se numeran en su propia línea temporal: no hay una
    #: onda f concreta que los provoque.
    pairs_by_index = False

    def __init__(
        self,
        mean_rr_s: float,
        rr_spread_s: float,
        template_id: str = "normal_qrst",
    ) -> None:
        self.mean_rr_s = mean_rr_s
        self.rr_spread_s = rr_spread_s
        self.template_id = template_id
        self._times_s: list[float] = [0.0]
        self._spread_fraction = rr_spread_s / mean_rr_s

    def set_rate_hz(self, rate_hz: float) -> None:
        """Ajusta la respuesta ventricular media.

        Solo afecta a los latidos aún no generados: la caché ya emitida no se
        reescribe, igual que en `EventTrain`.

        La dispersión escala con el RR. Fija en 200 ms, a 180 lpm valía más de
        la mitad del RR medio: `_MIN_RR_S` recortaba solo la cola corta y la
        respuesta se quedaba en 163 con el mando en 180.
        """
        if rate_hz <= 0.0:
            raise ValueError(f"rate_hz debe ser positivo, recibido {rate_hz}")
        self.mean_rr_s = 1.0 / rate_hz
        self.rr_spread_s = self.mean_rr_s * self._spread_fraction

    def _extend_until(self, t_s: float, rng: np.random.Generator) -> None:
        while self._times_s[-1] < t_s:
            step_s = float(rng.normal(self.mean_rr_s, self.rr_spread_s))
            self._times_s.append(self._times_s[-1] + max(step_s, self._MIN_RR_S))

    def conduct(
        self,
        atrial: Sequence[CardiacEvent],
        rng: np.random.Generator,
        t0_s: float,
        t1_s: float,
    ) -> list[CardiacEvent]:
        """Devuelve los latidos ventriculares de la ventana `[t0_s, t1_s)`.

        La ventana llega dada, no se deduce de `atrial`. Deducirla sería un
        error sutil y difícil de ver: en la fibrilación auricular las ondas f
        van a unas 420 por minuto, así que un trozo corto puede contener una
        sola onda o ninguna, y el rango inferido se colapsaría a un instante
        —o al conjunto vacío— dejando fuera latidos que sí debían sonar.
        """
        self._extend_until(t1_s, rng)
        first = bisect_left(self._times_s, t0_s)
        last = bisect_left(self._times_s, t1_s)
        return [
            CardiacEvent(
                kind=EventKind.VENTRICULAR,
                t_s=self._times_s[index],
                template_id=self.template_id,
                index=index,
            )
            for index in range(first, last)
        ]
