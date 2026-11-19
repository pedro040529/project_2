import * as THREE from "three";
import { gsap } from "gsap";
import { Config } from "../core/Config";
import type { BajoPresionSituation } from "../core/types";
import type { InstructionsSpec, HudHandle, DecisionHandle } from "../core/UIManager";
import type { IMinigame, MinigameContext } from "./IMinigame";
import type { Deck } from "../core/ScenarioManager";
import type { Participant } from "../entities/Participant";
import { ArenaRuntime } from "./common/ArenaRuntime";
import { PartyActor, cameraSway } from "./common/PartyFx";
import { buildOrbChamber, ORB_SEAT_COLORS } from "../world/ThemedArenas";
import { BurstSystem } from "../world/Burst";
import { AnswerGate, OrbCircuit, OrbEnergy } from "../core/OrbCircuit";
import { feedbackFor } from "../data/feedback";
import { mulberry32 } from "../utils/rng";
import { testTimeScale } from "../utils/testHooks";

/**
 * Orbe Inestable. Estados (cada uno tiene salida por tiempo + watchdog: el orbe jamás
 * queda sin dueño ni bloqueado):
 *  holding    — alguien tiene el orbe: el humano responde (15 s) / el bot "piensa"
 *  feedback   — se mostró el resultado de la respuesta; pausa breve de lectura
 *  flight     — el orbe viaja al siguiente participante
 *  roundBreak — el orbe explotó (100 %) o se estabilizó (0 %); pausa y reaparece uno nuevo
 *
 * La energía solo cambia con las decisiones (no hay cronómetro del orbe).
 */
type Phase = "holding" | "feedback" | "flight" | "roundBreak";

const flightEase = gsap.parseEase("power2.inOut");
/** Tamaño de los personajes en esta escena: la cámara está lejos y a escala 1 se verían diminutos. */
const CHAR_SCALE = 1.55;
/** Zona por la que corren los personajes (distancia al centro del escenario). */
const ROAM_MIN_R = 3.4;
const ROAM_MAX_R = 9.2;

interface Wander {
  tx: number;
  tz: number;
  /** pausa antes de ir al siguiente punto */
  wait: number;
  /** fracción de su velocidad máxima */
  speed: number;
}
const COLOR_LOW = new THREE.Color(0x39e1ff);
const COLOR_MID = new THREE.Color(0xffc83d);
const COLOR_HIGH = new THREE.Color(0xff3b3b);
const COLOR_CALM = new THREE.Color(0xbff6ff);

function energyColor(r: number, out: THREE.Color): THREE.Color {
  return r < 0.6 ? out.copy(COLOR_LOW).lerp(COLOR_MID, r / 0.6) : out.copy(COLOR_MID).lerp(COLOR_HIGH, (r - 0.6) / 0.4);
}

export class BajoPresion implements IMinigame {
  readonly id = "bajo_presion" as const;
  readonly title = "Bajo Presión";

  private ctx!: MinigameContext;
  private arenaRuntime!: ArenaRuntime;
  private hud!: HudHandle;
  private panel!: DecisionHandle;

  private orb!: THREE.Group;
  private orbCore!: THREE.Mesh;
  private orbShell!: THREE.Mesh;
  private orbLight!: THREE.PointLight;
  private orbLabelText!: HTMLElement;
  private holderRing!: THREE.Mesh;
  private bursts!: BurstSystem;
  private tmpColor = new THREE.Color();

  private deck!: Deck<BajoPresionSituation>;
  private readonly duration = Config.bajoPresion.durationSeconds * testTimeScale();
  private timeRemaining = this.duration;
  private finished = false;
  private started = false;
  private rand = mulberry32((Date.now() + 999) & 0xffffffff);
  private clock = 0;

  private circuit!: OrbCircuit;
  private energy!: OrbEnergy;
  private phase: Phase = "holding";
  private phaseT = 0;
  private holdLimit = 0;
  private situation: BajoPresionSituation | null = null;
  private answered = false;
  private gate = new AnswerGate(0.4);
  private streak = 0;
  // --- vida del escenario (ver PartyFx) ---
  private actors = new Map<string, PartyActor>();
  private baseYaw = new Map<string, number>();
  private wander = new Map<string, Wander>();
  private markers = new Map<string, THREE.Mesh>();
  private camShake = 0;
  private camPunch = 0;
  private sparkTimer = 0;
  private trailTimer = 0;
  private prevFov = 60;
  private prevFog: { near: number; far: number } | null = null;
  private calmUntil = 0; // brillo tranquilo tras estabilizarse
  private tickTimer = 0;
  private flight = { from: new THREE.Vector3(), to: new THREE.Vector3(), target: "" };
  private pendingBreak: "exploded" | "stabilized" | null = null;
  private lastAnswerer = "";

  async load(ctx: MinigameContext): Promise<void> {
    this.ctx = ctx;
    this.arenaRuntime = new ArenaRuntime(ctx, Config.arena.hotPotatoRadius, buildOrbChamber, 0.68);
    this.hud = ctx.ui.mountHUD();
    this.hud.showPointerHint(null);
    this.hud.setObjective("Responde bien para enfriar el orbe: al 100 % explota, al 0 % se estabiliza.");
    this.panel = ctx.ui.mountDecisionPanel();
    this.bursts = new BurstSystem(this.arenaRuntime.group);
    this.deck = ctx.scenarios.bajoPresionDeck();

    // Vista de escenario: desde atrás y arriba del jugador se ven los 4 puestos y el orbe. En pantallas
    // anchas el panel de preguntas va a la derecha, así que el escenario se corre un poco a la izquierda.
    this.arenaRuntime.stageCamera = (cam) => {
      // Cámara estilo "party game": detrás de tu puesto, ángulo suave y lente cerrada (poca deformación).
      const fov = 38 - this.camPunch * 4;
      if (Math.abs(cam.fov - fov) > 0.01) {
        cam.fov = fov;
        cam.updateProjectionMatrix();
      }
      const w = window.innerWidth;
      const h = window.innerHeight;
      const aspect = w / h;
      const dir = new THREE.Vector3(18, 19.5, 0);
      const dist = dir.length();
      const halfH = dist * Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
      const halfW = halfH * aspect;
      // Zona libre para el escenario: en pantallas anchas el panel va a la derecha; en estrechas, abajo.
      const wide = w >= 1000;
      const panelW = wide ? Math.min(640, Math.max(470, w * 0.36)) + 20 : 0;
      const freeW = (w - panelW) / w;
      const freeH = wide ? 1 : 0.5;
      // Alejar lo necesario para que el disco (≈26 u) quepa en la zona libre.
      const needW = 30 / (2 * halfW * freeW);
      const needH = 22 / (2 * halfH * freeH);
      const k = Math.max(1, needW, needH);
      const side = wide ? -(panelW / w) * halfW * k : 0;
      const lift = wide ? 0 : 5.5 * k; // en estrechas, mirar más cerca para que la escena suba sobre el panel
      const sw = cameraSway(this.clock); // balanceo lento: la cámara respira
      const sh = this.camShake;
      cam.position.set(
        dir.x * k + sw.x * 0.5 + (Math.random() - 0.5) * sh,
        dir.y * k + sw.y + (Math.random() - 0.5) * sh * 0.6,
        side + sw.x * 0.6 + (Math.random() - 0.5) * sh
      );
      cam.lookAt(-1.5 + lift, 0.2, side);
    };
    this.prevFov = this.ctx.camera.fov;
    // La cámara queda lejos: sin niebla cercana para que el escenario no se desvanezca.
    const fog = this.ctx.scene.fog as THREE.Fog | null;
    if (fog) {
      this.prevFog = { near: fog.near, far: fog.far };
      fog.near = 150;
      fog.far = 400;
    }
    // Se responde con teclado o clic en los botones: el clic no debe capturar el mouse.
    this.ctx.input.captureOnClick = false;
    this.ctx.input.exitPointerLock();

    // Cada quien se queda en su puesto mirando al centro: el orbe viaja, los jugadores no.
    const center = new THREE.Vector3(0, 0, 0);
    for (const rig of this.arenaRuntime.rigs.values()) {
      rig.movementLocked = true;
      rig.lookAt(center);
    }

    // Vida: cada personaje rebota con su propio ritmo y tiene una burbuja de emoción sobre la cabeza.
    let idx = 0;
    for (const [id, rig] of this.arenaRuntime.rigs) {
      rig.root.rotation.order = "YXZ"; // girar primero y luego inclinar: la inclinación es relativa a hacia dónde mira
      const pos = this.participant(id).position;
      const len = Math.hypot(pos[0], pos[2]) || 1;
      this.actors.set(id, new PartyActor(idx * 1.9, { x: pos[0] / len, z: pos[2] / len }));
      this.baseYaw.set(id, rig.root.rotation.y);
      this.wander.set(id, { tx: pos[0], tz: pos[2], wait: 0.4 + idx * 0.35, speed: 0.55 + (idx % 3) * 0.1 });
      // aro de color bajo cada personaje: se sabe quién es quién aunque todos corran
      const marker = new THREE.Mesh(
        new THREE.RingGeometry(0.75, 0.95, 40),
        new THREE.MeshBasicMaterial({ color: this.seatColor(id), side: THREE.DoubleSide, transparent: true, opacity: 0.85, depthWrite: false })
      );
      marker.rotation.x = -Math.PI / 2;
      marker.position.y = 0.05;
      this.arenaRuntime.group.add(marker);
      this.markers.set(id, marker);
      idx++;
    }

    this.buildOrb();
    this.holderRing = new THREE.Mesh(
      new THREE.RingGeometry(0.8, 1.05, 48),
      new THREE.MeshBasicMaterial({ color: 0xffd23c, side: THREE.DoubleSide, transparent: true, opacity: 0.9 })
    );
    this.holderRing.rotation.x = -Math.PI / 2;
    this.holderRing.position.y = 0.16;
    this.arenaRuntime.group.add(this.holderRing);

    this.circuit = new OrbCircuit({
      ids: ctx.participants.map((p) => p.id),
      humanId: "human",
      maxNpcHolds: Config.bajoPresion.maxNpcHolds,
      rand: this.rand
    });
    this.circuit.holderId = ctx.participants[Math.floor(this.rand() * ctx.participants.length)].id;
    this.energy = new OrbEnergy({ initial: Config.bajoPresion.initialEnergy });
    this.snapOrbToHolder();
  }

  private buildOrb(): void {
    this.orb = new THREE.Group();
    this.orbCore = new THREE.Mesh(
      new THREE.SphereGeometry(0.32, 24, 20),
      new THREE.MeshStandardMaterial({ color: 0x39e1ff, emissive: 0x39e1ff, emissiveIntensity: 2.2, roughness: 0.2 })
    );
    this.orbShell = new THREE.Mesh(
      new THREE.IcosahedronGeometry(0.5, 1),
      new THREE.MeshBasicMaterial({ color: 0xffffff, wireframe: true, transparent: true, opacity: 0.7 })
    );
    this.orbLight = new THREE.PointLight(0x39e1ff, 6, 9, 2);
    this.orb.add(this.orbCore, this.orbShell, this.orbLight);
    const label = this.ctx.labelRenderer.createLabel("ORBE", "");
    label.position.set(2.1, -2.95, 0); // debajo de la plataforma de quien lo tiene: no tapa al personaje
    this.orbLabelText = label.element.lastChild as HTMLElement;
    this.orb.add(label);
    this.arenaRuntime.group.add(this.orb);
  }

  getInstructions(): InstructionsSpec {
    return {
      id: this.id,
      step: 3,
      title: "Bajo Presión",
      goal: "Todos corren por el escenario mientras el Orbe Inestable viaja solo de mano en mano; quien lo recibe se detiene a atraparlo. Cuando te toque, tienes 15 segundos para elegir una de 3 respuestas. Si la energía llega al 100 % explota; si llega a 0 % se estabiliza.",
      rules: [
        { points: "+100", text: "Respuesta correcta · el orbe se enfría 10 %", tone: "good" },
        { points: "−50", text: "Respuesta incorrecta o sin responder · el orbe se calienta 25 %", tone: "bad" },
        { points: "💥", text: "Si explota, quien lo desencadenó pierde puntos extra", tone: "neutral" }
      ],
      controls: [
        { key: "1-3", label: "Elegir la respuesta con el teclado" },
        { key: "Clic", label: "…o hacer clic sobre la respuesta" }
      ]
    };
  }

  start(): void {
    this.started = true;
    this.ctx.audio.playMinigameMusic(() => this.musicIntensity());
    // los 4 personajes "caen" a su plataforma, uno tras otro
    let order = 0;
    for (const id of this.arenaRuntime.rigs.keys()) this.fx(id, "enter", order++ * 0.14);
    this.beginHolding();
  }

  private musicIntensity(): number {
    return Math.min(1, Math.max(0, this.energy.ratio));
  }

  private participant(id: string): Participant {
    return this.ctx.participants.find((p) => p.id === id)!;
  }

  private seatColor(id: string): number {
    const i = this.ctx.participants.findIndex((p) => p.id === id);
    return ORB_SEAT_COLORS[Math.max(0, i) % ORB_SEAT_COLORS.length];
  }

  private holderAnchor(id: string): THREE.Vector3 {
    const p = this.participant(id).position;
    return new THREE.Vector3(p[0], 3.05, p[2]); // sobre la cabeza del personaje agrandado
  }

  private holderLabel(id: string): string {
    return id === "human" ? "Tú" : this.participant(id).name;
  }

  private snapOrbToHolder(): void {
    this.orb.position.copy(this.holderAnchor(this.circuit.holderId));
  }

  // ---------------- vida del escenario ----------------

  private fx(id: string, kind: Parameters<PartyActor["trigger"]>[0], delay = 0): void {
    this.actors.get(id)?.trigger(kind, this.clock, delay);
  }

  /** Punto al que correr: la mitad de las veces cerca de quien tiene el orbe (esperando recibirlo), si no, a cualquier parte. */
  private pickWanderTarget(id: string): { x: number; z: number } {
    const holder = this.participant(this.circuit.holderId).position;
    let x = 0;
    let z = 0;
    if (id !== this.circuit.holderId && this.rand() < 0.5) {
      const a = this.rand() * Math.PI * 2;
      const r = 2.8 + this.rand() * 3;
      x = holder[0] + Math.cos(a) * r;
      z = holder[2] + Math.sin(a) * r;
    } else {
      const a = this.rand() * Math.PI * 2;
      const r = ROAM_MIN_R + this.rand() * (ROAM_MAX_R - ROAM_MIN_R);
      x = Math.cos(a) * r;
      z = Math.sin(a) * r;
    }
    // dentro de la zona de juego y lejos del pedestal central
    const r = Math.hypot(x, z) || 1;
    const clamped = Math.min(ROAM_MAX_R, Math.max(ROAM_MIN_R, r));
    return { x: (x / r) * clamped, z: (z / r) * clamped };
  }

  /**
   * Movimiento "por guion": todos corren por el escenario de punto en punto con pausas cortas (y muchas
   * veces hacia quien tiene el orbe). Quien lo tiene se queda quieto; quien va a recibirlo se detiene
   * para atraparlo. Se calcula ANTES del paso de física.
   */
  private driveMovement(dt: number): void {
    const holderId = this.circuit.holderId;
    const incoming = this.phase === "flight" ? this.flight.target : null;
    for (const [id, rig] of this.arenaRuntime.rigs) {
      const w = this.wander.get(id);
      if (!w) continue;
      const pos = rig.participant.position;
      const busy = !!this.actors.get(id)?.isBusy(this.clock);
      let ix = 0;
      let iz = 0;
      if (id !== holderId && id !== incoming && !busy) {
        if (w.wait > 0) {
          w.wait -= dt;
        } else {
          const dx = w.tx - pos[0];
          const dz = w.tz - pos[2];
          const d = Math.hypot(dx, dz);
          if (d < 0.6) {
            const next = this.pickWanderTarget(id);
            w.tx = next.x;
            w.tz = next.z;
            w.wait = 0.15 + this.rand() * 0.8;
          } else {
            ix = dx / d;
            iz = dz / d;
            // rodea el pedestal central en vez de atravesarlo
            const r = Math.hypot(pos[0], pos[2]) || 1;
            if (r < 3.2) {
              const push = ((3.2 - r) / 3.2) * 2.2;
              ix += (pos[0] / r) * push;
              iz += (pos[2] / r) * push;
              const m = Math.hypot(ix, iz) || 1;
              ix /= m;
              iz /= m;
            }
            ix *= w.speed;
            iz *= w.speed;
          }
        }
      }
      rig.scriptedIntent = { x: ix, z: iz };
    }
  }

  /** Aplica rebote, orientación hacia el orbe e inclinaciones a cada personaje (después de la física). */
  private animateActors(dt: number): void {
    const holderId = this.circuit.holderId;
    const energy = this.energy.ratio;
        for (const [id, rig] of this.arenaRuntime.rigs) {
      const actor = this.actors.get(id);
      if (!actor) continue;
      const root = rig.root;
      // corriendo mira hacia donde va; parado (quien tiene el orbe) mira al centro del escenario
      const intent = rig.scriptedIntent;
      const moving = !!intent && Math.hypot(intent.x, intent.z) > 0.05;
      let faceX = 0;
      let faceZ = 0;
      if (this.phase === "flight" && id === holderId) {
        faceX = this.flight.to.x;
        faceZ = this.flight.to.z;
      } else if (this.phase === "flight" && id === this.flight.target) {
        const from = this.participant(holderId).position;
        faceX = from[0];
        faceZ = from[2];
      }
      const desired = moving ? rig.participant.heading : Math.atan2(faceX - root.position.x, faceZ - root.position.z);
      let yaw = this.baseYaw.get(id) ?? desired;
      let diff = desired - yaw;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      yaw += diff * (1 - Math.exp(-dt * (moving ? 16 : 9)));
      this.baseYaw.set(id, yaw);

      const pose = actor.pose(this.clock, energy, id === holderId && this.orb.visible, moving);
      root.position.x += pose.dx;
      root.position.z += pose.dz;
      root.position.y += pose.y;
      root.rotation.set(pose.leanX, yaw + pose.spin, pose.leanZ);
      root.scale.set(pose.scaleXZ * CHAR_SCALE, pose.scaleY * CHAR_SCALE, pose.scaleXZ * CHAR_SCALE);

      if (id !== holderId && energy > 0.7 && this.phase !== "roundBreak") rig.character.showExpression("surprised", 0.3);
      const marker = this.markers.get(id);
      if (marker) marker.position.set(rig.participant.position[0], 0.05, rig.participant.position[2]);

    }

    // chispas de colores sobre las plataformas y estela del orbe al volar
    this.sparkTimer -= dt;
    if (this.sparkTimer <= 0) {
      this.sparkTimer = 0.28;
      const who = this.ctx.participants[Math.floor(this.rand() * this.ctx.participants.length)];
      const p = who.position;
      this.bursts.emit(new THREE.Vector3(p[0] + (this.rand() - 0.5) * 2, 0.4, p[2] + (this.rand() - 0.5) * 2), this.seatColor(who.id), 2, 1.3, 0.45);
    }
    if (this.phase === "flight") {
      this.trailTimer -= dt;
      if (this.trailTimer <= 0) {
        this.trailTimer = 0.035;
        this.bursts.emit(this.orb.position.clone(), (this.orbCore.material as THREE.MeshStandardMaterial).color.getHex(), 2, 0.7, 0.55);
      }
    }
    this.camShake = Math.max(0, this.camShake - dt * 1.7);
    this.camPunch = Math.max(0, this.camPunch - dt * 1.3);
  }

  private setPhase(phase: Phase): void {
    this.phase = phase;
    this.phaseT = 0;
  }

  // ---------------- holding ----------------

  private beginHolding(): void {
    const id = this.circuit.holderId;
    const holder = this.participant(id);
    this.setPhase("holding");
    this.answered = false;
    this.snapOrbToHolder();
    this.ctx.audio.orbCatch();
    holder.state = "deciding";
    this.arenaRuntime.rigs.get(id)?.character.setHoldingOrb(true);
    if (!this.actors.get(id)?.isBusy(this.clock)) this.fx(id, "catch");
    gsap.fromTo(this.orb.scale, { x: 1.5, y: 0.7, z: 1.5 }, { x: 1, y: 1, z: 1, duration: 0.45, ease: "elastic.out(1, 0.5)" });

    this.situation = this.deck.draw();
    this.gate.close();
    this.arenaRuntime.getHumanController()?.clearPending(); // nada pulsado antes cuenta como respuesta
    if (id === "human") {
      this.holdLimit = Config.bajoPresion.decisionSeconds;
      const sit = this.situation;
      this.gate.open();
      // el botón solo vale para ESTA pregunta (un botón viejo nunca responde una nueva)
      this.panel.show(`${sit.remitente} te escribe`, sit.pregunta, sit.opciones.map((o) => o.texto), (i) => {
        if (this.situation === sit && this.circuit.holderId === "human" && this.gate.tryAnswer()) this.resolve(i);
      });
      this.panel.setTimeLeft(1, this.holdLimit);
    } else {
      // los bots tardan según su personalidad (Pixel analiza más; Nova se precipita)
      const cfg = Config.bajoPresion.npcThinkSeconds;
      const traits = holder.avatar.traits!;
      const k = Math.min(1, traits.decisionDelay / 3.2);
      this.holdLimit = cfg.min + (cfg.max - cfg.min) * k * 0.8 + this.rand() * 0.8;
      this.panel.showStatus(`${holder.name} tiene el orbe y está decidiendo…`);
      this.panel.setTimeLeft(null);
    }
    this.panel.setEnergy(this.energy.value);
  }

  /** Respuesta del jugador en turno (índice 0..2) o `null` si se acabó el tiempo. */
  private resolve(index: number | null): void {
    if (this.phase !== "holding" || this.answered || !this.situation) return;
    this.answered = true;
    const sit = this.situation;
    const holderId = this.circuit.holderId;
    const holder = this.participant(holderId);
    const isHuman = holderId === "human";
    const correctIndex = sit.opciones.findIndex((o) => o.id === sit.correcta);
    const correct = index !== null && index === correctIndex;
    const cfg = Config.bajoPresion;
    const points = correct ? cfg.points.correcta : index === null ? cfg.points.sinRespuesta : cfg.points.incorrecta;
    const delta = correct ? cfg.energyOnCorrect : index === null ? cfg.energyOnTimeout : cfg.energyOnWrong;
    this.lastAnswerer = holderId;

    this.ctx.scoreManager.award(holder, points, `${sit.id}:${index === null ? "timeout" : sit.opciones[index].id}`, "bajo_presion");
    if (isHuman) {
      this.ctx.summary.recordPressureDecision(correct ? "buena" : "mala");
      this.streak = correct ? this.streak + 1 : 0;
      this.hud.setStreak(this.streak, 0);
    }
    const status = this.energy.apply(delta);
    this.panel.setEnergy(this.energy.value);

    const rig = this.arenaRuntime.rigs.get(holderId);
    if (correct) {
      this.fx(holderId, "celebrate");
      rig?.character.triggerReaction("celebrate", 0.9);
      this.ctx.audio.feedbackGood();
      this.bursts.emit(this.orb.position.clone(), 0x8dff6a, 22, 3.5);
    } else {
      this.fx(holderId, "fail");
      this.camShake = Math.max(this.camShake, 0.25);
      rig?.character.triggerReaction("lose", 0.9);
      this.ctx.audio.feedbackBad();
    }
    const fmt = (n: number) => `${n > 0 ? "+" : ""}${n}`;
    this.hud.showRivalPing(this.holderLabel(holderId), fmt(points));

    if (isHuman) {
      const head = index === null ? "⏱ Se acabó el tiempo" : correct ? "✔ Correcto" : "✖ Incorrecto";
      this.panel.reveal(correctIndex, index, `${head} (${fmt(points)}) · ${feedbackFor(sit.categoria, correct)}`);
      this.panel.setTimeLeft(null);
    } else {
      this.panel.showStatus(`${holder.name} ${correct ? "acertó" : "falló"} (${fmt(points)})`);
    }

    if (status === "exploded" || status === "stabilized") {
      this.pendingBreak = status;
      this.setPhase("feedback"); // se lee el resultado y luego entra la pausa de ronda
    } else {
      this.pendingBreak = null;
      this.setPhase("feedback");
    }
  }

  private resolveNpc(): void {
    const sit = this.situation;
    if (!sit) return;
    const traits = this.participant(this.circuit.holderId).avatar.traits!;
    // la precisión baja un poco con la dificultad; los bots no "saben" la respuesta de antemano
    const acc = Math.max(0.2, traits.accuracy - 0.1 * (sit.dificultad - 1));
    const correctIndex = sit.opciones.findIndex((o) => o.id === sit.correcta);
    let pick = correctIndex;
    if (this.rand() >= acc) {
      const wrong = [0, 1, 2].filter((i) => i !== correctIndex);
      pick = wrong[Math.floor(this.rand() * wrong.length)];
    }
    this.resolve(pick);
  }

  // ---------------- feedback → flight / round break ----------------

  private feedbackDone(): void {
    if (this.pendingBreak) this.beginRoundBreak(this.pendingBreak);
    else this.startFlight();
  }

  private beginRoundBreak(kind: "exploded" | "stabilized"): void {
    const cfg = Config.bajoPresion.points;
    const responsibleId = this.lastAnswerer || this.circuit.holderId;
    const responsible = this.participant(responsibleId);
    this.pendingBreak = null;
    this.panel.setTimeLeft(null);
    this.arenaRuntime.rigs.get(this.circuit.holderId)?.character.setHoldingOrb(false);
    if (kind === "exploded") {
      this.ctx.scoreManager.award(responsible, cfg.explosionExtra, "explosion", "bajo_presion");
      this.ctx.audio.explosion();
      this.bursts.emit(this.orb.position.clone(), 0xff5a3b, 60, 8, 1.6);
      this.bursts.emit(this.orb.position.clone(), 0xffc83d, 40, 5, 1.2);
      this.arenaRuntime.rigs.get(responsibleId)?.character.triggerReaction("lose", 1.4);
      responsible.state = "losing";
      this.fx(responsibleId, "knockback");
      for (const other of this.actors.keys()) {
        if (other === responsibleId) continue;
        this.fx(other, "startle");
      }
      this.camShake = 1;
      this.camPunch = 1;
      this.panel.showStatus(`💥 ¡El orbe explotó en manos de ${this.holderLabel(responsibleId)}! (${cfg.explosionExtra} extra)`);
      this.hud.showRivalPing(this.holderLabel(responsibleId), `${cfg.explosionExtra}`);
      this.orb.visible = false;
    } else {
      this.ctx.scoreManager.award(responsible, cfg.estabilizacionBono, "estabilizacion", "bajo_presion");
      this.ctx.audio.victory();
      this.bursts.emit(this.orb.position.clone(), 0xbff6ff, 50, 4, 1.2);
      this.arenaRuntime.rigs.get(responsibleId)?.character.triggerReaction("celebrate", 1.6);
      let n = 0;
      for (const other of this.actors.keys()) {
        this.fx(other, "celebrate", n++ * 0.12);
      }
      this.camPunch = 0.6;
      this.panel.showStatus(`✨ ¡El orbe se estabilizó! ${this.holderLabel(responsibleId)} lo enfrió (+${cfg.estabilizacionBono})`);
      this.hud.showRivalPing(this.holderLabel(responsibleId), `+${cfg.estabilizacionBono}`);
      this.calmUntil = this.clock + Config.bajoPresion.roundBreakSeconds;
    }
    this.panel.setEnergy(this.energy.value);
    this.holderRing.visible = false;
    this.setPhase("roundBreak");
  }

  private endRoundBreak(): void {
    this.arenaRuntime.rigs.get(this.circuit.holderId)?.character.setHoldingOrb(false);
    this.participant(this.circuit.holderId).state = "idle";
    this.energy.reset();
    this.circuit.respawn();
    this.orb.visible = true;
    this.beginHolding();
  }

  private startFlight(): void {
    const fromId = this.circuit.holderId;
    const targetId = this.circuit.chooseNext();
    this.participant(fromId).state = "idle";
    this.arenaRuntime.rigs.get(fromId)?.character.triggerThrow();
    this.fx(fromId, "launch");
    this.flight.from.copy(this.orb.position);
    this.flight.to.copy(this.holderAnchor(targetId));
    this.flight.target = targetId;
    this.panel.showStatus(`El orbe viaja hacia ${this.holderLabel(targetId)}…`);
    this.ctx.audio.balloonPass();
    this.setPhase("flight");
  }

  private updateFlight(): void {
    const t = Math.min(1, this.phaseT / Config.bajoPresion.flightSeconds);
    const e = flightEase(t);
    this.orb.position.copy(this.flight.from).lerp(this.flight.to, e);
    this.orb.position.y += Math.sin(e * Math.PI) * 1.4;
    if (t >= 1) {
      this.circuit.arrive(this.flight.target);
      this.beginHolding();
    }
  }

  // ---------------- frame ----------------

  update(dt: number): void {
    if (!this.started || this.finished) return;
    this.clock += dt;
    this.timeRemaining -= dt;
    this.hud.setTimer(this.timeRemaining);
    this.phaseT += dt;
    this.gate.tick(dt);
    const isHumanTurn = this.circuit.holderId === "human";
    // fuera de tu turno, cualquier tecla o clic se descarta (no queda en cola para la próxima pregunta)
    if (!(this.phase === "holding" && isHumanTurn)) this.arenaRuntime.getHumanController()?.clearPending();

    switch (this.phase) {
      case "holding":
        if (isHumanTurn) {
          const left = Math.max(0, this.holdLimit - this.phaseT);
          this.panel.setTimeLeft(left / this.holdLimit, left);
          this.handleHumanInput();
          if (this.phaseT >= this.holdLimit) {
            this.gate.tryAnswer();
            this.resolve(null);
          }
        } else if (this.phaseT >= this.holdLimit) {
          this.resolveNpc();
        }
        break;
      case "feedback": {
        const wait = isHumanTurn ? Config.bajoPresion.feedbackSeconds : Config.bajoPresion.npcFeedbackSeconds;
        if (this.phaseT >= wait) this.feedbackDone();
        break;
      }
      case "flight":
        this.updateFlight();
        break;
      case "roundBreak":
        if (this.phaseT >= Config.bajoPresion.roundBreakSeconds) this.endRoundBreak();
        break;
    }

    // Watchdog: ningún estado puede durar más de lo razonable (el orbe jamás se bloquea).
    if (this.phaseT > Config.bajoPresion.decisionSeconds + 12) {
      if (this.phase === "roundBreak") this.endRoundBreak();
      else if (this.phase === "flight") {
        this.circuit.arrive(this.flight.target);
        this.beginHolding();
      } else if (this.phase === "holding") this.answered ? this.feedbackDone() : this.resolve(null);
      else this.feedbackDone();
    }

    this.updateOrbVisuals(dt);
    this.bursts.update(dt);
    this.driveMovement(dt);
    this.arenaRuntime.update(dt);
    this.animateActors(dt);

    this.hud.setRanking(
      [...this.ctx.participants]
        .sort((a, b) => b.minigameScore - a.minigameScore)
        .map((p, i) => ({ participantId: p.id, name: p.name, score: p.minigameScore, rank: i + 1 })),
      (id) => this.ctx.participants.find((p) => p.id === id)!.avatar.primaryColor
    );

    // El tiempo agotado cierra la partida en un corte limpio (nunca a mitad de la decisión del humano).
    if (this.timeRemaining <= 0) {
      const humanBusy = isHumanTurn && (this.phase === "holding" || this.phase === "feedback");
      if (!humanBusy || this.timeRemaining < -(Config.bajoPresion.decisionSeconds + 4)) this.finished = true;
    }
  }

  private handleHumanInput(): void {
    const human = this.arenaRuntime.getHumanController();
    if (!human || !this.situation || this.answered) return;
    const key = human.consumeNumberKey();
    human.consumeClick();
    // durante el margen inicial la tecla se descarta; después, una sola respuesta por pregunta
    if (key && this.situation.opciones[key - 1] && this.gate.tryAnswer()) this.resolve(key - 1);
  }

  private updateOrbVisuals(dt: number): void {
    const r = this.energy.ratio;
    if (this.phase !== "flight") {
      const base = this.holderAnchor(this.circuit.holderId);
      base.y += Math.sin(this.clock * 3) * 0.08;
      if (r > 0.75) {
        const shake = (r - 0.75) * 0.5;
        base.x += (this.rand() - 0.5) * shake;
        base.z += (this.rand() - 0.5) * shake;
      }
      if (this.phase !== "roundBreak") this.orb.position.copy(base);
    }
    const calm = this.clock < this.calmUntil;
    const col = calm ? this.tmpColor.copy(COLOR_CALM) : energyColor(r, this.tmpColor);
    const mat = this.orbCore.material as THREE.MeshStandardMaterial;
    mat.color.copy(col);
    mat.emissive.copy(col);
    mat.emissiveIntensity = calm ? 0.9 : 0.7 + r * 1.5;
    (this.orbShell.material as THREE.MeshBasicMaterial).color.copy(col);
    this.orbLight.color.copy(col);
    this.orbLight.intensity = calm ? 4 : 3 + r * 15;
    const pulse = 1 + r * 0.4 + Math.sin(this.clock * (3 + r * 15)) * (0.03 + r * 0.1);
    this.orbCore.scale.setScalar(calm ? 0.9 : pulse);
    this.orbShell.rotation.y += dt * (0.8 + r * 6);
    this.orbShell.rotation.x += dt * (0.5 + r * 4);
    this.orbLabelText.textContent = `${this.holderLabel(this.circuit.holderId)} · ${Math.round(this.energy.value)} %`;

    const hp = this.participant(this.circuit.holderId).position;
    this.holderRing.position.set(hp[0], 0.16, hp[2]);
    (this.holderRing.material as THREE.MeshBasicMaterial).color.setHex(this.seatColor(this.circuit.holderId));
    this.holderRing.scale.setScalar(1 + Math.sin(this.clock * 6) * 0.06);
    this.holderRing.visible = this.phase === "holding" || this.phase === "feedback";

    // pulso de tensión: más rápido y agudo cuanta más energía tiene el orbe
    if (this.phase !== "roundBreak") {
      this.tickTimer -= dt;
      if (this.tickTimer <= 0) {
        this.ctx.audio.tensionTick(r);
        this.tickTimer = 1.1 - 0.9 * r;
      }
    }
  }

  isFinished(): boolean {
    return this.finished;
  }

  dispose(): void {
    this.panel.hide();
    for (const m of this.markers.values()) {
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
      m.removeFromParent();
    }
    this.markers.clear();
    this.hud.unmount();
    this.bursts.dispose();
    this.orb.removeFromParent();
    this.orbLabelText.parentElement?.remove();
    this.arenaRuntime.dispose();
    this.ctx.input.captureOnClick = true;
    const fogNow = this.ctx.scene.fog as THREE.Fog | null;
    if (fogNow && this.prevFog) {
      fogNow.near = this.prevFog.near;
      fogNow.far = this.prevFog.far;
    }
    this.ctx.camera.fov = this.prevFov;
    this.ctx.camera.updateProjectionMatrix();
  }
}
