import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Canvas, useThree } from "@react-three/fiber";
import { OrbitControls } from "@react-three/drei";
import { Vector3 } from "three";
import { SegmentedControl, Slider } from "@ui-system";
import { BLOOD_APPEARANCE, HEART_GROUPS, type HeartGroup } from "./heart-appearance";
import {
  CUT_AXIS_LABELS,
  CUT_AXIS_ORDER,
  CUT_AXES,
  MAX_CUT_POSITION,
  MIN_CUT_POSITION,
  type ActiveCut,
  type CutAxis,
} from "./heart-cut";
import {
  CAMERA_FOV_DEG,
  CAMERA_PRESETS,
  CAMERA_UP,
  DEFAULT_PRESET,
  MAX_ZOOM_DISTANCE,
  MIN_ZOOM_DISTANCE,
  presetDistance,
  presetPosition,
  presetTarget,
  type CameraPreset,
} from "./HeartCamera";
import { HeartModel } from "./HeartModel";
import { HEART_VALVES, VALVE_ORDER } from "./heart-valves";
import { ScaleBar } from "./ScaleBar";
import {
  NO_CYCLE_LABEL,
  ValveReadout,
  apertureLabel,
  volumeLabel,
  type ValveHandle,
  type ValveHandles,
} from "./ValveReadout";
import { useCardiacTimeline, type UseCardiacTimelineResult } from "./useCardiacTimeline";
import { PlaybackClock } from "../../cardiac/playback-clock";
import { createConductionUniforms } from "./ConductionSystem/conduction-material";
import { FollowStructure } from "./ConductionSystem/FollowStructure";
import {
  DIDACTIC_NOTICE,
  type ConductionStructure,
} from "./ConductionSystem/conduction-structures";
import { RESTING_APERTURE } from "../../cardiac/valve-timeline";
import type { SessionRuntime } from "../../simulation-runtime/session-runtime";
import styles from "./HeartScene.module.css";

const PRESET_LABELS: Record<CameraPreset, string> = {
  anterior: "Ant.",
  posterior: "Post.",
  left: "Izq.",
  right: "Der.",
  superior: "Sup.",
  inferior: "Inf.",
  fourChamber: "4 cám.",
};

const PRESET_OPTIONS = (Object.keys(CAMERA_PRESETS) as CameraPreset[]).map(
  (value) => ({ value, label: PRESET_LABELS[value] })
);

/** El mismo rojo que la sangre del modelo: la barra mide lo que se ve dentro. */
const LEFT_BLOOD = `#${BLOOD_APPEARANCE.systemic.fluid.toString(16).padStart(6, "0")}`;

const GROUP_LABELS: Record<HeartGroup, string> = {
  ventricles: "Ventrículos",
  atria: "Aurículas",
  vessels: "Grandes vasos",
  valves: "Válvulas",
  conduction: "Conducción",
};

/** Enciende el recorte local del renderizador.
 *
 * Va aquí y no en las propiedades del `Canvas` porque es un ajuste del
 * renderizador y no del material: sin él, los `clippingPlanes` que llevan los
 * materiales se ignoran en silencio y el corte simplemente no ocurre. */
function LocalClipping() {
  const gl = useThree((state) => state.gl);
  useEffect(() => {
    gl.localClippingEnabled = true;
    return () => {
      gl.localClippingEnabled = false;
    };
  }, [gl]);
  return null;
}

/** Opacidad de la pared mientras nadie toca el mando. Entera, deja ver lo que
 * hay dentro: un corazón es un recipiente, y opaco parece un bloque. Cortado ya se
 * ve el interior por la sección, y la pared opaca es la que se entiende. */
const GLASS_WALL = 0.4;

/** Lo que hay que decir de las partículas mientras se ven. */
const BLOOD_NOTICE = "Partículas orientativas: no son glóbulos.";

/** Lo mínimo que necesitamos de `OrbitControls` sin importar su tipo. */
interface OrbitLike {
  target: Vector3;
  maxDistance: number;
  update(): void;
}

/** Rehace el encuadre cuando cambia la proporción del lienzo.
 *
 * Hace falta porque el `camera` del `Canvas` se evalúa antes de que exista
 * lienzo: sale con proporción 1, que era buena aproximación mientras el panel
 * fue una franja apaisada y deja de serlo con el marco alto. Sin esto el
 * corazón se recorta por los costados, y en silencio — no hay error, solo un
 * modelo cortado que se lee como un modelo mal centrado.
 *
 * Se conserva la órbita del usuario, no solo la vista del preset: se reescala
 * la distancia respecto al objetivo de los controles manteniendo la dirección,
 * y el factor de zoom relativo se respeta. Recolocar la cámara en el preset
 * sería más corto, pero desharía la órbita cada vez que se cambia de
 * derivaciones — que mueve el ancho del ECG y con él el del corazón. */
function AspectFraming({ preset }: { preset: CameraPreset }) {
  const camera = useThree((state) => state.camera);
  const controls = useThree((state) => state.controls) as OrbitLike | null;
  const width = useThree((state) => state.size.width);
  const height = useThree((state) => state.size.height);
  const framedDistance = useRef(presetDistance(preset, 1));

  useEffect(() => {
    if (width <= 0 || height <= 0) return;
    const required = presetDistance(preset, width / height);
    const target = controls?.target ?? new Vector3(...presetTarget(preset));
    const offset = camera.position.clone().sub(target);
    const zoom = offset.length() / framedDistance.current;
    framedDistance.current = required;
    camera.position.copy(target).add(offset.setLength(required * zoom));
    if (controls) {
      // El techo del zoom se midió para el marco apaisado. Un marco muy
      // estrecho puede necesitar más distancia que ese techo, y entonces los
      // controles recortarían justo el encuadre que acabamos de calcular.
      if (controls.maxDistance < required) controls.maxDistance = required * 1.5;
      controls.update();
    }
  }, [camera, controls, preset, width, height]);

  return null;
}

export interface HeartSceneProps {
  runtime: SessionRuntime;
  /** La cabeza de reproducción compartida con el repaso. Sin ella, la escena
   * usa la del directo. */
  clock?: PlaybackClock;
  /** Las líneas temporales, si las aporta quien también las necesita (el
   * repaso). Sin ellas la escena crea las suyas. */
  cardiac?: UseCardiacTimelineResult;
  /** La estructura de conducción seleccionada. Vive fuera de la escena porque
   * su ficha se lee en el inspector. */
  selectedStructure?: ConductionStructure | null;
  onSelectStructure?: (structure: ConductionStructure | null) => void;
  /** La cámara gira alrededor de la estructura elegida. */
  followStructure?: boolean;
}

export function HeartScene({
  runtime,
  clock: sharedClock,
  cardiac,
  selectedStructure = null,
  onSelectStructure,
  followStructure = false,
}: HeartSceneProps) {
  const ownClock = useMemo(() => new PlaybackClock(runtime.buffer), [runtime]);
  const clock = sharedClock ?? ownClock;
  const own = useCardiacTimeline(runtime, clock, cardiac === undefined);
  const { timeline, valves, volumes, electrical, heartStates, heartState } = cardiac ?? own;
  const [preset, setPreset] = useState<CameraPreset>(DEFAULT_PRESET);
  const [isolated, setIsolated] = useState<ReadonlySet<HeartGroup>>(new Set());
  // `null` mientras no se mueva el mando: la escena elige.
  const [chosenOpacity, setChosenOpacity] = useState<number | null>(null);
  const [blood, setBlood] = useState(true);
  // Apagada por defecto: es una capa que se enciende a propósito, y sus vías auriculares y su red de Purkinje son un esquema.
  const [conduction, setConduction] = useState(false);
  const conductionUniforms = useMemo(() => createConductionUniforms(), []);
  // Un corte por eje, cada uno con su profundidad. `null` es apagado.
  const [cuts, setCuts] = useState<Record<CutAxis, number | null>>({
    fourChamber: null,
    coronal: null,
    transversal: null,
    sagittal: null,
  });

  const toggleCut = useCallback(
    (axis: CutAxis) => {
      const opening = cuts[axis] === null;
      setCuts((current) => ({
        ...current,
        [axis]: opening ? CUT_AXES[axis].defaultPosition : null,
      }));
      // El de cuatro cámaras es oblicuo y desde cualquier otra vista se ve de
      // canto: se abre ya de frente.
      if (axis === "fourChamber") {
        setPreset((current) =>
          opening ? "fourChamber" : current === "fourChamber" ? DEFAULT_PRESET : current
        );
      }
    },
    [cuts]
  );

  // Y al revés: esa vista encuadra la sección, así que elegirla abre el corte.
  // Salir de ella no lo cierra, para poder mirarlo desde otro lado.
  const choosePreset = useCallback((next: CameraPreset) => {
    setPreset(next);
    if (next !== "fourChamber") return;
    setCuts((current) => ({
      ...current,
      fourChamber: current.fourChamber ?? CUT_AXES.fourChamber.defaultPosition,
    }));
  }, []);

  const moveCut = useCallback((axis: CutAxis, position: number) => {
    setCuts((current) => ({ ...current, [axis]: position }));
  }, []);

  // La lista que baja al modelo. Se memoiza porque `HeartModel` la usa como
  // dependencia para decidir si hay que recompilar los materiales.
  const activeCuts: ActiveCut[] = useMemo(
    () =>
      CUT_AXIS_ORDER.filter((axis) => cuts[axis] !== null).map((axis) => ({
        axis,
        position: cuts[axis] as number,
      })),
    [cuts]
  );
  const conductionShown = conduction || isolated.has("conduction");
  // Con la conducción encendida la pared sigue translúcida aunque haya corte: va
  // dentro del músculo.
  const wallOpacity =
    chosenOpacity ?? (activeCuts.length > 0 && !conductionShown ? 1 : GLASS_WALL);
  const scaleBarRef = useRef<HTMLDivElement>(null);
  const scaleLabelRef = useRef<HTMLSpanElement>(null);
  const phaseRef = useRef<HTMLSpanElement>(null);
  const valveHandles = useRef<ValveHandles>({});
  const volumeHandle = useRef<ValveHandle>({ fill: null, state: null });

  // Las devoluciones de llamada que enganchan cada fila del panel con su
  // hueco. Memoizadas por dos: React llama a una `ref` con `null` y luego con
  // el elemento cada vez que la función cambia de identidad, y con una función
  // nueva por renderizado el panel se desengancharía al mover cualquier mando.
  const registerValve = useMemo(
    () =>
      Object.fromEntries(
        VALVE_ORDER.map((valve) => [
          valve,
          {
            fill: (element: HTMLSpanElement | null) => {
              (valveHandles.current[valve] ??= { fill: null, state: null }).fill =
                element;
            },
            state: (element: HTMLSpanElement | null) => {
              (valveHandles.current[valve] ??= { fill: null, state: null }).state =
                element;
            },
          },
        ])
      ),
    []
  );

  const toggleGroup = useCallback((group: HeartGroup) => {
    setIsolated((current) => {
      const next = new Set(current);
      if (!next.delete(group)) next.add(group);
      return next;
    });
  }, []);

  return (
    <section className={styles.scene} aria-label="Corazón 3D">
      <Canvas
        // `key`: cambiar de preset reposiciona la cámara. Sin remontar, los
        // OrbitControls conservan su objetivo y la vista nueva sale torcida.
        key={preset}
        camera={{
          position: presetPosition(preset),
          // `up` explícito y no el de Three.js por defecto: en las vistas
          // superior e inferior el eje Y es la dirección de mirada y no puede
          // ser además el "arriba" de la pantalla.
          up: CAMERA_UP[preset],
          fov: CAMERA_FOV_DEG,
          near: 0.01,
          far: 20,
        }}
        // `powerPreference: high-performance` pide la GPU dedicada en
        // portátiles con gráficos híbridos, donde la integrada no sostiene 60
        // fps con este número de triángulos.
        // `stencil: true` no es opcional y no es el valor por defecto: desde
        // Three.js r163 el contexto se crea sin buffer de stencil para ahorrar
        // memoria. Sin él las tapas del corte no se recortan contra nada y el
        // cuadrado entero se pinta encima de la escena — que es exactamente lo
        // que pasaba antes de añadir esta línea.
        gl={{ antialias: true, powerPreference: "high-performance", stencil: true }}
        dpr={[1, 2]}
      >
        {/* Luces suaves y nada de sombras duras: una sombra marcada sobre un
            modelo anatómico se lee como relieve que no existe.

            El spec pedía además un entorno de imagen. No se usa el
            `<Environment preset>` de drei porque descarga su HDRI de un CDN
            en tiempo de ejecución, y esta aplicación tiene que funcionar sin
            red —hay empaquetado de escritorio—. Un relleno hemisférico da un
            resultado parecido sin salir a Internet. */}
        <LocalClipping />
        <AspectFraming preset={preset} />
        <FollowStructure structure={followStructure ? selectedStructure : null} />
        <ScaleBar barRef={scaleBarRef} labelRef={scaleLabelRef} />
        <ValveReadout
          clock={clock}
          heartStates={heartStates}
          valves={valves}
          timeline={timeline}
          volumes={volumes}
          heartState={heartState}
          phaseRef={phaseRef}
          handles={valveHandles}
          volumeHandle={volumeHandle}
        />

        <hemisphereLight args={["#fff4ee", "#2b2233", 0.55]} />
        <ambientLight intensity={0.35} />
        <directionalLight position={[2, 3, 4]} intensity={1.1} />
        <directionalLight position={[-3, 1, -2]} intensity={0.5} />

        <Suspense fallback={null}>
          <HeartModel
            clock={clock}
            heartStates={heartStates}
            timeline={timeline}
            valves={valves}
            volumes={volumes}
            electrical={electrical}
            heartState={heartState}
            isolated={isolated}
            wallOpacity={wallOpacity}
            showBlood={blood}
            cuts={activeCuts}
            // Aislar la conducción la enciende: aislar algo que no se ve
            // dejaría el corazón en fantasma y nada delante.
            showConduction={conductionShown}
            conductionUniforms={conductionUniforms}
            selectedStructure={selectedStructure}
            onSelectStructure={onSelectStructure}
          />
        </Suspense>

        {/* Nunca autoRotate: el spec lo descarta, y con razón — un modelo que
            gira solo impide fijar la vista para comparar dos latidos. */}
        <OrbitControls
          // `makeDefault`: sin esto los controles no se publican en el estado
          // de la escena y `AspectFraming` no puede leer su objetivo ni
          // avisarles de que ha movido la cámara.
          makeDefault
          target={presetTarget(preset)}
          enablePan
          enableZoom
          autoRotate={false}
          minDistance={MIN_ZOOM_DISTANCE}
          maxDistance={MAX_ZOOM_DISTANCE}
        />
      </Canvas>

      {/* Todo lo que no es el modelo vive en esta rejilla, y no suelto en las
          cuatro esquinas de la escena. La diferencia se nota cuando el marco
          es estrecho: con esquinas, la botonera de vistas y la lectura de
          válvulas se pisan en cuanto el panel baja de unos 520px, que es
          justo lo que mide el sobrante que le deja el ECG en una pantalla
          normal. Con rejilla, la misma declaración de áreas sirve para el
          marco ancho y para el alto — solo cambia el reparto.

          `pointer-events` apagado en la rejilla y encendido solo en los
          mandos: la rejilla cubre la escena entera, y si capturase el ratón
          no se podría orbitar el corazón por ninguna parte. */}
      <div className={styles.chrome}>
        {/* Barra de escala. Un corte sin referencia se mira; con ella se mide,
            que es lo que distingue una herramienta docente de una ilustración. */}
        <div className={styles.scale} aria-hidden="true">
          <div ref={scaleBarRef} className={styles.scaleBar} />
          <span ref={scaleLabelRef} className={styles.scaleLabel} />
        </div>

        <div className={styles.presets}>
          <SegmentedControl
            label="Vista"
            value={preset}
            options={PRESET_OPTIONS}
            onChange={choosePreset}
          />
        </div>

        {/* Fase del ciclo, volumen de los ventrículos y estado de las cuatro
            válvulas. Es lo mismo que se ve en el modelo, escrito: deja leer que
            la mitral se cierra con el QRS y que en las dos fases isovolumétricas
            el volumen no cambia.

            `aria-hidden`, como la barra de escala y por el mismo motivo: un
            valor que cambia sesenta veces por segundo no se puede leer en voz
            alta, y anunciarlo dejaría el lector de pantalla inservible. */}
        <div className={styles.valves} aria-hidden="true">
          {/* El contenido inicial es la posición de reposo, no un hueco: antes
              del primer latido las válvulas están donde las deja la presión, y
              un panel en blanco se lee como un fallo de carga. React no vuelve a
              tocarlo —el literal no cambia entre renderizados— así que lo que
              escriba `ValveReadout` después se queda. */}
          <span ref={phaseRef} className={styles.valvePhase}>
            {NO_CYCLE_LABEL}
          </span>
          <div className={styles.valveRow}>
            <span className={styles.valveName}>Ventrículos</span>
            <span className={styles.valveTrack}>
              <span
                ref={(element) => {
                  volumeHandle.current.fill = element;
                }}
                className={styles.bloodFill}
                style={{ backgroundColor: LEFT_BLOOD }}
              />
            </span>
            <span
              ref={(element) => {
                volumeHandle.current.state = element;
              }}
              className={styles.valveState}
            >
              {volumeLabel(1)}
            </span>
          </div>
          {VALVE_ORDER.map((valve) => (
            <div key={valve} className={styles.valveRow}>
              <span className={styles.valveName}>{HEART_VALVES[valve].label}</span>
              <span className={styles.valveTrack}>
                <span
                  ref={registerValve[valve].fill}
                  className={styles.valveFill}
                  style={{
                    width: `${RESTING_APERTURE[HEART_VALVES[valve].group] * 100}%`,
                  }}
                />
              </span>
              <span ref={registerValve[valve].state} className={styles.valveState}>
                {apertureLabel(RESTING_APERTURE[HEART_VALVES[valve].group])}
              </span>
            </div>
          ))}
        </div>

        {/* Aislamiento y opacidad. Botones de dos estados y no un
            `SegmentedControl`: los grupos se combinan —ventrículos *y*
            aurículas— y un radiogroup solo deja elegir uno.

            Ninguno pulsado enseña el corazón entero. Lo que se aparta no
            desaparece: se queda como un fantasma, porque una cámara aislada
            flotando en el vacío pierde la referencia de dónde estaba. */}
        <div className={styles.layers}>
          <div className={styles.groups} role="group" aria-label="Aislar estructuras">
            {HEART_GROUPS.map((group) => (
              <button
                key={group}
                type="button"
                className={`${styles.group} ${isolated.has(group) ? styles.groupActive : ""}`}
                aria-pressed={isolated.has(group)}
                onClick={() => toggleGroup(group)}
              >
                {GROUP_LABELS[group]}
              </button>
            ))}
          </div>
          {/* Las capas, aparte de los grupos de aislar: no son alternativas a las
              cámaras sino lo que llevan dentro. */}
          <div className={styles.groups} role="group" aria-label="Capas">
            <button
              type="button"
              className={`${styles.group} ${blood ? styles.groupActive : ""}`}
              aria-pressed={blood}
              onClick={() => setBlood((on) => !on)}
            >
              Sangre
            </button>
            <button
              type="button"
              className={`${styles.group} ${conduction ? styles.groupActive : ""}`}
              aria-pressed={conduction}
              onClick={() => setConduction((on) => !on)}
            >
              {/* Otro rótulo que el del grupo de aislar: los dos botones
                  conviven y hacen cosas distintas — este enciende la capa,
                  aquel deja el resto del corazón en fantasma. */}
              Ver conducción
            </button>
          </div>
          {/* La advertencia va pegada a la capa y solo cuando se ve: una
              animación convincente parece más exacta de lo que es, y quien la
              mira tiene que saber qué parte es esquema. */}
          {blood && <p className={styles.didactic}>{BLOOD_NOTICE}</p>}
          {conductionShown && <p className={styles.didactic}>{DIDACTIC_NOTICE}</p>}
          {/* Los planos son combinables, no alternativas: Three.js conserva
              la geometría que está del lado bueno de todos, así que dos abren
              una esquina y tres un octante. */}
          <div className={styles.groups} role="group" aria-label="Planos de corte">
            {CUT_AXIS_ORDER.map((axis) => (
              <button
                key={axis}
                type="button"
                className={`${styles.group} ${cuts[axis] !== null ? styles.groupActive : ""}`}
                aria-pressed={cuts[axis] !== null}
                onClick={() => toggleCut(axis)}
              >
                {CUT_AXIS_LABELS[axis]}
              </button>
            ))}
          </div>
          {/* `key` en todos: estos aparecen y desaparecen, y sin clave React
              reutiliza la instancia del hermano al reconciliar. El síntoma es
              que mover un mando cambia el valor de otro. */}
          {CUT_AXIS_ORDER.filter((axis) => cuts[axis] !== null).map((axis) => (
            <Slider
              key={`cut-${axis}`}
              label={CUT_AXIS_LABELS[axis]}
              value={cuts[axis] as number}
              min={MIN_CUT_POSITION}
              max={MAX_CUT_POSITION}
              step={0.01}
              onChange={(value) => moveCut(axis, value)}
            />
          ))}
          <Slider
            key="opacity"
            label="Opacidad de la pared"
            value={wallOpacity}
            min={0.1}
            max={1}
            step={0.05}
            onChange={setChosenOpacity}
          />
        </div>

        {/* La licencia del modelo es CC BY-SA: la atribución tiene que estar
            donde se ve el modelo, no solo en el repositorio. El texto es el que
            la licencia exige literalmente, abreviado a lo que cabe. */}
        <p className={styles.attribution}>
          Modelo: BodyParts3D © The Database Center for Life Science (CC BY-SA 2.1 JP)
        </p>
      </div>
    </section>
  );
}
