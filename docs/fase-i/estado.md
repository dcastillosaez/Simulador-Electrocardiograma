# Fase I — estado

Qué está hecho, qué se comprobó ejecutándolo y qué espera a una persona. El diseño y sus porqués están en `camaras-huecas.md`.

Última revisión: 23 de diciembre de 2026.

## Hecho

Las cuatro cámaras son huecas, con pared de grosor propio, y se comunican solo por sus válvulas. Pared, sangre, valvas y conducción se deforman con el mismo campo. El volumen lo declara el servidor en cada latido y la postura se deduce de él. La sangre avanza por la columna de cada circuito y se puede ocultar. Hay un corte de cuatro cámaras y una vista que lo abre.

La conducción y el mapa de activación de la fase H se regeneraron sobre la pared nueva. Ya no hay un grupo por cámara ni malla `Myocardium`.

## Comprobado

| Suite | Resultado |
|---|---|
| `apps/web` (vitest) | 847 pasan |
| `packages/ecg-engine` | 665 pasan, 4 omitidos; ningún golden regenerado |
| `packages/heart-engine` | 79 pasan |
| `packages/pharmacology-engine` | 111 pasan |
| `apps/api` con SQLite | 363 pasan |
| `tsc`, `eslint`, `ruff` | sin errores |
| `--check` de los tres generadores | idéntico |

El `--check` de `build-chambers.py` falló dos veces con la máquina de desarrollo muy cargada y coincide siempre en reposo. No es el script: al repetir en numpy una operación idéntica durante 50 segundos con los ocho núcleos ocupados, 4 resultados salieron con uno o dos bits cambiados. Mientras no se revise ese equipo, los generadores hay que ejecutarlos sin nada más en marcha.

No se ejecutaron los tests de la API contra Postgres ni los *benchmarks*.

Los tests nuevos leen el `heart.glb` que se publica. Comprueban que un rayo desde la sangre atraviesa una pared y no un bloque, que los volúmenes de la malla coinciden con los que usa el cliente, que el músculo conserva el suyo al contraerse y que en las fases isovolumétricas la sangre está quieta.

En pantalla se miraron la sinusal, la fibrilación auricular, el flutter, la fibrilación ventricular, la taquicardia ventricular y el bloqueo completo, además del aislamiento, los cortes y la conducción. En el repaso, volver a un instante ya visto da exactamente los mismos píxeles. En una RTX 2070 Super cada fotograma tarda 6,1 ms de mediana y 6,8 en el percentil 95, con corte y sin él.

## Pendiente de una persona

- **Revisión anatómica y clínica.** Grosores, descenso de los anillos y reparto del llenado son valores normales de libro aplicados a un modelo sin pared ventricular propia. Nadie con criterio clínico los ha firmado.
- **Rendimiento en un equipo modesto.** Solo hay medidas en una GPU dedicada.

## Límites conocidos

El modelo cambia cuánto se vacía el ventrículo, no lo lleno que está al empezar. En una hipovolemia ocurre al revés y aquí no se distingue. Tampoco hay insuficiencias ni estenosis valvulares, y los papilares no están modelados.
