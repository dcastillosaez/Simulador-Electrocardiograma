# Cámaras huecas, pared que se contrae y sangre que pasa

Hasta esta fase el corazón 3D era una suma de bloques. BodyParts3D representa cada cavidad por su contenido: lo que llama «ventrículo izquierdo» es el molde de la sangre que cabe dentro. Dibujábamos esos moldes tal cual, macizos, apoyados unos en otros, y cada uno se escalaba por su cuenta sobre su propio pivote. Alrededor flotaba un miocardio sintetizado y dentro no pasaba nada.

Ahora hay cuatro cámaras con pared y luz, dos circuitos continuos que se comunican solo por sus válvulas, un único campo que deforma todo a la vez y sangre que avanza lo que la fisiología dice que avanza.

## De los moldes a las cámaras

`build-chambers.py` parte de `docs/fase-d/heart-casts.glb`, que son los moldes de siempre con sus valvas, y los usa como lo que son: huecos.

Primero convierte cada molde en una distancia con signo sobre una rejilla de 1 mm. En esa representación unir dos cavidades por un orificio, engordar una pared o comprobar que dos cosas no se tocan son operaciones de una línea, y no hay booleanas de mallas que se rompan. Abre después los cuatro orificios. Quedan dos luces continuas —venas, aurícula, ventrículo, arteria— de 206 y 316 mL, y el generador falla si una se comunica con la otra.

La pared rodea esas luces con el grosor que toca a cada estructura:

| Estructura | Grosor en el cuerpo | Referencia en el adulto |
|---|---|---|
| Ventrículo izquierdo | 10 mm, 2,5 mm junto al anillo | 6-10 mm |
| Ventrículo derecho | 4,3 mm, 2 mm junto al anillo | 2-5 mm |
| Aurículas | 2 mm | 1,5-3 mm |
| Aorta | 2,2 mm | unos 2 mm |
| Arteria pulmonar | 1,8 mm | — |
| Cavas y venas pulmonares | 1,3-1,4 mm | — |

**La pared ventricular es geometría deducida, no escaneada.** La fuente no trae pared libre de los ventrículos (`docs/fase-d/miocardio-y-fuente.md` lo demuestra), así que su forma interior es anatomía y su grosor es un valor normal aplicado de manera uniforme. Las trabéculas y los papilares no están modelados; las cuerdas de las valvas acaban en la pared.

Las sigmoideas de la fuente no servían para una raíz hueca y se reconstruyen a partir de su posición y su tamaño: tres velos en U colgados de sus comisuras. Las auriculoventriculares conservan la forma original, con la pose abierta corregida para que se apoye en la pared en vez de atravesarla.

## Un solo campo de movimiento

La versión anterior escalaba cada malla sobre su pivote. Con cámaras huecas eso no vale: la pared, el anillo que cuelga de ella, la valva que cuelga del anillo y la sangre que lo cruza son tejido continuo, y con una escala por pieza se separan.

Hay dos campos de desplazamiento definidos sobre el espacio, uno por la sístole ventricular y otro por la auricular, guardados como una B-spline cúbica cada 5 mm (`motion/heart-motion.json`). Cualquier punto, sea de lo que sea, pregunta al mismo campo. Dos piezas que se tocan en reposo se siguen tocando contraídas porque no hay manera de que hagan otra cosa.

Tres hechos dan la forma. El músculo no se comprime, así que al estrecharse la cavidad la pared engrosa y el epicardio se mueve mucho menos que el endocardio. La punta casi no se mueve y la base baja hacia ella: 12 mm el anillo mitral y 18 mm el tricuspídeo, dentro de lo normal. Ese descenso tira del suelo de las aurículas y las llena mientras el ventrículo se vacía. El ventrículo derecho, por último, se cierra como un fuelle contra el tabique.

En el cliente el campo se convierte en *morph targets*, así que cada fotograma solo escribe dos números por malla. Las valvas llevan un tercero que corrige el movimiento según lo abiertas que estén.

## El volumen manda

La relación se ha invertido. Antes había una curva de contracción y el volumen era lo que saliera; de hecho el ventrículo llegaba a crecer en sístole y nadie lo había medido. Ahora el servidor declara cuánta sangre se mueve en cada latido y la postura se deduce de ahí.

Con los cuatro instantes valvulares viajan tres cifras más: `ejection_fraction`, `passive_filling_fraction` y `filling_time_constant_s`. Salen de `MechanicalProfile`, y la primera se corrige con el volumen sistólico que calcula la farmacología (`pumping_profile`, en `projection.py`), para que un inotropo vacíe más el ventrículo en pantalla y no solo en el panel.

`volume-timeline.ts` recorre la curva que definen. De ella salen, sin que nadie los declare, los hechos que distinguen una bomba de un globo que late: en las dos fases isovolumétricas el volumen no cambia, el ventrículo sigue vacío hasta que abre la mitral, una diástole corta llena poco y el latido siguiente expulsa poco, y sin aurícula falta el último tramo del llenado.

`contractionForVolume` busca la contracción que deja en el modelo exactamente ese volumen. Tiene en cuenta la aurícula, porque al contraerse sube el anillo y agranda el ventrículo un 2-4 %: sin descontarlo, una sístole auricular contra la mitral cerrada hacía cruzar sangre por una válvula que no deja pasar.

| Volumen del modelo | Reposo | Sístole ventricular | Sístole auricular |
|---|---|---|---|
| Ventrículo izquierdo | 92,5 mL | 38,3 mL | 94,6 mL |
| Ventrículo derecho | 113,7 mL | 59,2 mL | 116,2 mL |
| Aurícula izquierda | 51,4 mL | 62,5 mL | 36,1 mL |
| Aurícula derecha | 84,1 mL | 106,2 mL | 63,5 mL |

Los dos ventrículos expulsan lo mismo, 54 mL, con una fracción de eyección izquierda de 0,59.

## La sangre

Tiene dos capas. El líquido es una superficie propia por estructura, tres décimas por dentro del endocardio, translúcida, roja en el circuito izquierdo y azul en el derecho. Las partículas enseñan hacia dónde va.

Los trayectos son líneas de corriente de un flujo potencial resuelto dentro de cada luz: llenan la cavidad, no cruzan paredes y se aprietan donde el conducto se estrecha. Un flujo potencial puro iría de la mitral a la aorta sin pasar por la punta, así que en el ventrículo hay un tabique virtual que obliga a dar la vuelta.

**Las partículas no son glóbulos ni esto es hemodinámica.** Lo dice la propia interfaz. No hay remolinos, ni gradientes de velocidad cerca de la pared, ni regurgitación.

Lo que sí es exacto es cuánta sangre pasa. Cada partícula ocupa un puesto fijo en una columna medida en mililitros y su sitio depende del volumen de cada cámara y de lo expulsado hasta ese instante. Nada se acumula entre fotogramas, y por eso el repaso del trazado congelado funciona igual hacia atrás que hacia delante.

## Lo que se ve

El corazón entero se dibuja con pared de cristal, y se vuelve opaca al cortarla. La vista «4 cám.» abre además el corte que pasa por las dos válvulas auriculoventriculares y la punta, el de cualquier ecocardiograma: es donde mejor se leen el grosor de cada pared y el paso de una cámara a otra. La tapa del corte dibuja un anillo de músculo y, dentro, la sección de la sangre.

## Regenerar

```bash
uv run --with numpy --with scipy --with trimesh --with rtree --with embreex \
    --with networkx --with scikit-image --with fast-simplification \
    python docs/fase-i/build-chambers.py
```

Tarda alrededor de minuto y medio y escribe `heart.glb`, `heart-motion.json` y `flow-paths.json`. Con `--check` no escribe: comprueba que el resultado es idéntico byte a byte.

El orden importa, porque cada paso lee lo que deja el anterior: `build-chambers.py`, después `docs/fase-h/build-conduction-paths.py` y al final `build-activation-map.py`.

Antes de escribir valida que los circuitos no se comunican, que cada malla es cerrada, que el tejido no se pliega en veinticuatro posturas, que ninguna valva asoma del órgano ni se hunde en la pared en siete puntos de su recorrido y que ningún trayecto sale de la luz.
