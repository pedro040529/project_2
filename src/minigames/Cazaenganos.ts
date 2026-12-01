import * as THREE from "three";
import { Config } from "../core/Config";
import type { CazaSituation } from "../core/types";
import type { Deck } from "../core/ScenarioManager";
import { feedbackFor } from "../data/feedback";
import type { InstructionsSpec, HudHandle } from "../core/UIManager";
import type { IMinigame, MinigameContext } from "./IMinigame";
import { ArenaRuntime } from "./common/ArenaRuntime";
import { gsap } from "gsap";
import { buildHoloRange } from "../world/ThemedArenas";
import { BurstSystem } from "../world/Burst";
import { mulberry32 } from "../utils/rng";
import { testTimeScale } from "../utils/testHooks";

interface TargetSlot {
  position: THREE.Vector3;
  /** posición de la estación; `position` oscila alrededor de ella */
  base: THREE.Vector3;
  filled: boolean;
  cooldown: number;
  current: CazaSituation | null;
  mesh: THREE.Group | null;
  label: ReturnType<import("../world/LabelRenderer").LabelRenderer["createLabel"]> | null;
  instanceId: number;
  bobSeed: number;
  age: number;
  claimed: boolean;
}

interface PendingAiShot {
  participantId: string;
  slotIndex: number;
  instanceId: number;
  timeLeft: number;
}

function blasterMesh(): THREE.Group {
  // Blaster futurista (utilería idéntica para los 4): cuerpo oscuro, anillos y punta luminosos.
  const g = new THREE.Group();
  const dark = new THREE.MeshStandardMaterial({ color: 0x1b2144, roughness: 0.35, metalness: 0.6 });
  const glow = new THREE.MeshStandardMaterial({ color: 0x39e1ff, emissive: 0x39e1ff, emissiveIntensity: 2.2 });
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.15, 0.4), dark);
  g.add(body);
  const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.055, 0.3, 10), dark);
  barrel.rotation.x = Math.PI / 2;
  barrel.position.z = -0.32;
  g.add(barrel);
  for (const z of [-0.2, -0.34]) {
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.062, 0.012, 6, 14), glow);
    ring.position.z = z;
    g.add(ring);
  }
  const tip = new THREE.Mesh(new THREE.SphereGeometry(0.045, 10, 8), glow);
  tip.position.z = -0.48;
  g.add(tip);
  const grip = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.2, 0.09), dark);
  grip.position.set(0, -0.15, 0.08);
  grip.rotation.x = 0.3;
  g.add(grip);
  const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.145, 0.03, 0.2), glow);
  stripe.position.set(0, 0.08, 0.04);
  g.add(stripe);
  g.scale.setScalar(1.6);
  return g;
}

interface Tracer {
  mesh: THREE.Mesh;
  from: THREE.Vector3;
  to: THREE.Vector3;
  t: number;
  duration: number;
  onImpact?: () => void;
}

function orbMesh(): THREE.Group {
  // Holograma/orbe neutro: MISMA forma y color para todos los mensajes (RNF06).
  // Grande y con haz de luz hasta el suelo para que se vea claramente que es un BLANCO.
  const g = new THREE.Group();
  const core = new THREE.Mesh(
    new THREE.IcosahedronGeometry(0.5, 1),
    new THREE.MeshStandardMaterial({ color: 0xdfe8ff, emissive: 0x4f6bff, emissiveIntensity: 1.2, roughness: 0.3, transparent: true, opacity: 0.95 })
  );
  core.castShadow = true;
  g.add(core);
  const ringMat = new THREE.MeshStandardMaterial({ color: 0x39e1ff, emissive: 0x39e1ff, emissiveIntensity: 2.2 });
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.72, 0.035, 6, 28), ringMat);
  ring.rotation.x = Math.PI / 2.4;
  g.add(ring);
  const beam = new THREE.Mesh(
    new THREE.CylinderGeometry(0.06, 0.06, 1.7, 8, 1, true),
    new THREE.MeshBasicMaterial({ color: 0x39e1ff, transparent: true, opacity: 0.35, depthWrite: false })
  );
  beam.position.y = -0.85;
  g.add(beam);
  const floor = new THREE.Mesh(new THREE.RingGeometry(0.45, 0.6, 24), new THREE.MeshBasicMaterial({ color: 0x39e1ff, transparent: true, opacity: 0.6, side: THREE.DoubleSide, depthWrite: false }));
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -1.68;
  g.add(floor);
  return g;
}

export class Cazaenganos implements IMinigame {
  readonly id = "cazaenganos" as const;
  readonly title = "Cazaengaños";

  private ctx!: MinigameContext;
  private arenaRuntime!: ArenaRuntime;
  private hud!: HudHandle;
  private slots: TargetSlot[] = [];
  private deck!: Deck<CazaSituation>;
  private readonly duration = Config.cazaenganos.durationSeconds * testTimeScale();
  private timeRemaining = this.duration;
  private finished = false;
  private started = false;
  private rand = mulberry32((Date.now() + 777) & 0xffffffff);
  private nextInstanceId = 1;
  private aiTimers = new Map<string, number>();
  private pendingAiShots: PendingAiShot[] = [];
  private raycaster = new THREE.Raycaster();
  private tracers: Tracer[] = [];
  private bursts!: BurstSystem;
  private lastShotAt = -10;
  private clock = 0;
  private waveTimeLeft = 0;
  private wavesTriggered = 0;
  private streak = 0;

  async load(ctx: MinigameContext): Promise<void> {
    this.ctx = ctx;
    this.arenaRuntime = new ArenaRuntime(ctx, Config.arena.sharedRadius, buildHoloRange);
    this.bursts = new BurstSystem(this.arenaRuntime.group);
    this.hud = ctx.ui.mountHUD();
    this.hud.setObjective("Lee quién escribe y de dónde viene. Dispara solo a los engaños; dejar pasar una publicación no cuesta puntos.");
    // El cursor del sistema hace de mira: no se necesita pointer lock ni
    // capturar el mouse para apuntar, así que un crosshair fijo al centro
    // de pantalla ya no representaría dónde apunta realmente el disparo.
    this.hud.showCrosshair(true);
    // Tercera persona: el primer clic captura el mouse; después el mouse gira la cámara (y al personaje)
    // y la mira queda en el centro de la pantalla.
    if (!this.ctx.input.touchMode) this.hud.showEventBanner("Haz clic en la pantalla para controlar la cámara con el mouse", 4500);

    // Blaster de juguete en la mano de los 4 — antes disparaban "de la nada".
    for (const rig of this.arenaRuntime.rigs.values()) {
      rig.character.attachToRightHand(blasterMesh());
    }

    this.deck = this.ctx.scenarios.cazaDeck();
    // los bots cambian el peso de pie mientras leen (en vez de quedarse clavados)
    this.arenaRuntime.getAIControllers().forEach(({ rig }, i) => rig.character.setAmbient(i, 0.3));

    const radius = this.arenaRuntime.arena.radius * 0.7;
    for (let i = 0; i < Config.cazaenganos.targetsOnScreen; i++) {
      const angle = (i / Config.cazaenganos.targetsOnScreen) * Math.PI * 2;
      this.slots.push({
        position: new THREE.Vector3(Math.cos(angle) * radius * 0.6, 1.6, Math.sin(angle) * radius * 0.6),
        base: new THREE.Vector3(),
        filled: false,
        cooldown: this.rand() * 1.5,
        current: null,
        mesh: null,
        label: null,
        instanceId: 0,
        age: 0,
        claimed: false,
        bobSeed: this.rand() * 10
      });
    }
  }

  /**
   * Elige una posición para un objetivo nuevo probando varios candidatos y
   * quedándose con el que queda más lejos de TODOS los objetivos ya
   * activos — antes era 100% al azar y podían aparecer pegados o
   * superpuestos entre sí.
   */
  private pickSpreadPosition(): THREE.Vector3 {
    // Nueve estaciones fijas: no existe un fallback que coloque mensajes pegados.
    const occupied = this.slots.filter(s => s.filled).map(s => s.base);
    const stations: THREE.Vector3[] = [];
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
      stations.push(new THREE.Vector3(x * 8, 1.7, z * 8));
    }
    const available = stations.filter(p => occupied.every(q => q.distanceTo(p) >= 7.9));
    return available[Math.floor(this.rand() * available.length)]!;
  }

  private nextDeckMessage(): CazaSituation {
    // nunca dos veces la misma publicación a la vez
    let sit = this.deck.draw();
    for (let tries = 0; tries < 6 && this.slots.some((x) => x.current?.id === sit.id); tries++) sit = this.deck.draw();
    return sit;
  }

  private fillSlot(slot: TargetSlot): void {
    const msg = this.nextDeckMessage();
    slot.current = msg;
    slot.base.copy(this.pickSpreadPosition());
    slot.position.copy(slot.base);
    slot.filled = true;
    slot.age = 0;
    slot.claimed = false;
    slot.instanceId = this.nextInstanceId++;

    const mesh = orbMesh();
    mesh.position.copy(slot.position);
    this.arenaRuntime.group.add(mesh);
    slot.mesh = mesh;
    gsap.fromTo(mesh.scale, { x: 0.01, y: 0.01, z: 0.01 }, { x: 1, y: 1, z: 1, duration: 0.55, ease: "back.out(2)" });
    this.bursts.emit(slot.position.clone(), 0x39e1ff, 10, 2.5, 0.7);

    const label = this.ctx.labelRenderer.createLabel(`${msg.remitente} · ${msg.contexto}`, msg.texto);
    label.position.set(0, 1.05, 0);
    label.element.dataset.instanceId = String(slot.instanceId);
    mesh.add(label);
    slot.label = label;
  }

  private clearSlot(slot: TargetSlot): void {
    if (this.hovered === slot) this.hovered = null;
    slot.mesh?.traverse(obj => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        const materials = Array.isArray(obj.material) ? obj.material : [obj.material];
        materials.forEach(m => m.dispose());
      }
    });
    slot.mesh?.removeFromParent();
    slot.mesh = null;
    // ver comentario equivalente en AtrapaOEvita.clearSlot: CSS2DObject no
    // se autolimpia al remover un ancestro, solo al removerse él mismo.
    slot.label?.element.remove();
    slot.label = null;
    slot.filled = false;
    slot.current = null;
    slot.cooldown = Config.cazaenganos.respawnCooldown * (0.6 + this.rand() * 0.8);
  }

  getInstructions(): InstructionsSpec {
    return {
      id: this.id,
      step: 2, // el orden real lo fija MatchManager
      title: "Cazaengaños",
      goal: "Publicaciones holográficas aparecen en la arena con su autor y su procedencia. Dispara solo a las que sean un engaño, antes que tus rivales.",
      rules: [
        { points: "+100", text: "Disparar a un engaño", tone: "good" },
        { points: "−50", text: "Disparar a una publicación normal", tone: "bad" },
        { points: "0", text: "Dejar pasar una publicación", tone: "neutral" }
      ],
      controls: [
        { key: "WASD", label: "Moverse" },
        { key: "Mouse", label: "Mirar alrededor: la cámara y tu personaje giran hacia donde mueves el mouse (primer clic para activarlo, Esc lo libera)" },
        { key: "Clic", label: "Disparar a la tarjeta que tengas en la mira (se pone amarilla)" }
      ]
    };
  }

  start(): void {
    this.started = true;
    // Estilo shooter en tercera persona: se captura el mouse al empezar (aprovecha el clic de "Listo");
    // si el navegador no lo permite, el primer clic en la pantalla lo captura.
    this.ctx.input.requestPointerLock();
    this.ctx.input.setTouchLayout("move-fire"); // celular: joystick + arrastrar para mirar + botón de disparo
    this.ctx.audio.playMinigameMusic(() => this.musicIntensity());
  }

  /** 0 la mayor parte de la ronda, sube a 1 en el último 35% del tiempo — la música se acelera cuando se acaba. */
  private musicIntensity(): number {
    const ratio = 1 - this.timeRemaining / this.duration;
    return Math.min(1, Math.max(0, (ratio - 0.65) / 0.35));
  }

  private screenPosOf(worldPos: THREE.Vector3): { x: number; y: number } {
    const v = worldPos.clone().project(this.ctx.camera);
    const rect = this.ctx.renderer.domElement.getBoundingClientRect();
    return { x: rect.left + ((v.x + 1) / 2) * rect.width, y: rect.top + ((-v.y + 1) / 2) * rect.height };
  }

  private destroy(slot: TargetSlot, participantId: string): void {
    if (!slot.current) return;
    const msg = slot.current;
    const participant = this.ctx.participants.find((p) => p.id === participantId)!;
    const wasCorrect = msg.accionCorrecta === "disparar";
    const points = wasCorrect ? Config.cazaenganos.points.correcta : Config.cazaenganos.points.incorrecta;
    if (participant.controllerKind === "human") {
      this.ctx.summary.recordDetection(wasCorrect, msg.categoria);
      this.streak = wasCorrect ? this.streak + 1 : 0;
      this.hud.setStreak(this.streak, 0);
      if (wasCorrect && this.streak > 0 && this.streak % 3 === 0) this.hud.showEventBanner(`¡Racha de ${this.streak} engaños detectados!`, 1800);
    }

    this.ctx.scoreManager.award(participant, points, msg.id, "cazaenganos");

    const screenPos = this.screenPosOf(slot.position);
    if (participant.controllerKind === "human") {
      this.hud.showScorePopup(screenPos.x, screenPos.y, `${points > 0 ? "+" : ""}${points}`, points > 0);
      this.hud.showFeedback(`${points > 0 ? "+" : ""}${points} · ${feedbackFor(msg.categoria, wasCorrect)}`, wasCorrect);
    } else {
      this.hud.showRivalPing(participant.name, `${points > 0 ? "+" : ""}${points}`);
    }

    if (wasCorrect) this.ctx.audio.destroyTarget(true);
    else this.ctx.audio.destroyTarget(false);

    const rig = this.arenaRuntime.rigs.get(participantId);
    rig?.character.triggerReaction(wasCorrect ? "celebrate" : "lose", 0.8);

    this.bursts.emit(slot.position.clone(), wasCorrect ? 0x8dff6a : 0xff4f6a, 34, 6, 1.1);
    this.clearSlot(slot);
    // Los lectores cancelan su acción en el siguiente frame si desaparece el objetivo.
  }

  /** Bolita de energía visible viajando de la mano del tirador al objetivo — antes se disparaba "de la nada". */
  private spawnTracer(fromWorld: THREE.Vector3, toWorld: THREE.Vector3, onImpact?: () => void): void {
    const mesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.14, 8, 8),
      new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x39e1ff, emissiveIntensity: 2.4, roughness: 0.3 })
    );
    mesh.position.copy(fromWorld);
    this.arenaRuntime.group.add(mesh);
    const duration = Math.max(0.18, fromWorld.distanceTo(toWorld) / Config.cazaenganos.projectileSpeed);
    this.tracers.push({ mesh, from: fromWorld.clone(), to: toWorld.clone(), t: 0, duration, onImpact });
  }

  private updateTracers(dt: number): void {
    for (let i = this.tracers.length - 1; i >= 0; i--) {
      const tr = this.tracers[i];
      tr.t += dt;
      const p = Math.min(1, tr.t / tr.duration);
      tr.mesh.position.lerpVectors(tr.from, tr.to, p);
      tr.mesh.scale.setScalar(1 - p * 0.3);
      if (p >= 1) {
        tr.onImpact?.();
        tr.mesh.geometry.dispose();
        (tr.mesh.material as THREE.Material).dispose();
        tr.mesh.removeFromParent();
        this.tracers.splice(i, 1);
      }
    }
  }

  /** Posición del cursor en píxeles de pantalla (donde se dibuja la mira). */
  private cursorClient(): { x: number; y: number } {
    const ndc = this.ctx.input.getMouseNDC();
    const view = this.ctx.renderer.domElement.getBoundingClientRect();
    return { x: view.left + (ndc.x + 1) * view.width / 2, y: view.top + (1 - ndc.y) * view.height / 2 };
  }

  /** Objetivo bajo la mira (con ayuda de puntería generosa, pensada para jugadores jóvenes). */
  private findTarget(ray: THREE.Ray): TargetSlot | null {
    let best: { slot: TargetSlot; screenDist: number } | null = null;
    const { x: mx, y: my } = this.cursorClient();
    for (const slot of this.slots) {
      if (!slot.filled || !slot.mesh || slot.claimed) continue;
      if (slot.position.clone().project(this.ctx.camera).z > 1) continue;
      const toTarget = slot.position.clone().sub(ray.origin);
      if (toTarget.dot(ray.direction) <= 0) continue;
      const dist = toTarget.length();
      const proj = ray.direction.clone().multiplyScalar(toTarget.dot(ray.direction));
      const angularDist = toTarget.clone().sub(proj).length() / Math.max(1, dist);
      const rect = slot.label?.element.getBoundingClientRect();
      const labelHit = slot.label?.element.style.visibility !== "hidden" && rect && mx >= rect.left - 8 && mx <= rect.right + 8 && my >= rect.top - 8 && my <= rect.bottom + 8;
      if (labelHit) return slot;
      if (angularDist < Math.min(0.16, Math.max(0.07, 1.0 / dist))) {
        if (!best || angularDist < best.screenDist) best = { slot, screenDist: angularDist };
      }
    }
    return best?.slot ?? null;
  }

  private hovered: TargetSlot | null = null;
  private missHints = 0;

  /** La mira sigue al cursor y se ilumina al apuntar a una publicación; ésta se agranda. */
  private updateAim(): void {
    const human = this.arenaRuntime.getHumanController();
    if (!human) return;
    const target = this.findTarget(human.getAimRay(this.ctx.camera));
    const c = this.cursorClient();
    this.hud.aimCrosshair(c.x, c.y, !!target);
    this.hud.showPointerHint(this.ctx.input.touchMode
      ? "Apunta con el centro de la pantalla (se pone amarilla sobre una tarjeta) y pulsa DISPARAR"
      : this.ctx.input.pointerLocked
      ? "Mueve el mouse para mirar · clic para disparar (mira amarilla = hay una tarjeta) · WASD: moverte · Esc: soltar el mouse"
      : "Haz clic en la pantalla para activar la cámara con el mouse");
    if (target !== this.hovered) {
      this.hovered?.label?.element.classList.remove("aimed");
      target?.label?.element.classList.add("aimed");
      if (this.hovered?.mesh) gsap.to(this.hovered.mesh.scale, { x: 1, y: 1, z: 1, duration: 0.12 });
      if (target?.mesh) gsap.to(target.mesh.scale, { x: 1.3, y: 1.3, z: 1.3, duration: 0.12 });
      this.hovered = target;
    }
  }

  private handleHumanShoot(): void {
    const human = this.arenaRuntime.getHumanController();
    if (!human) return;
    if (!human.consumeClick()) return;
    // Enfriamiento: disparar sin leer no sale a cuenta (además, un fallo rompe la racha).
    if (this.clock - this.lastShotAt < Config.cazaenganos.shotCooldownSeconds) return;
    this.lastShotAt = this.clock;

    const ray = human.getAimRay(this.ctx.camera);
    const best = this.findTarget(ray);

    if (best) {
      this.fire(best, "human");
      return;
    }
    // Sin objetivo bajo la mira: el disparo llega al suelo con un destello y una pista,
    // en lugar de perderse en el aire.
    this.ctx.audio.shoot();
    const humanRig = this.arenaRuntime.getHumanRig();
    humanRig?.character.triggerShot();
    const end = new THREE.Vector3();
    if (!ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -0.1), end) || end.distanceTo(ray.origin) > 40) {
      end.copy(ray.origin).addScaledVector(ray.direction, 18);
    }
    if (humanRig) {
      humanRig.faceTarget(end);
      const handPos = humanRig.character.getRightHandWorldPosition(new THREE.Vector3());
      this.spawnTracer(handPos, end, () => this.bursts.emit(end.clone(), 0x9aa7c7, 8, 2, 0.5));
    }
    if (this.missHints < 3) {
      this.missHints++;
      this.hud.showFeedback("Apunta a una publicación: la mira se pone amarilla cuando puedes disparar.", false, 2200);
    }
  }

  private fire(slot: TargetSlot, participantId: string): void {
    if (slot.claimed || !slot.filled) return;
    slot.claimed = true;
    const rig = this.arenaRuntime.rigs.get(participantId)!;
    const pos = new THREE.Vector3(...rig.participant.position);
    rig.faceTarget(slot.position);
    rig.character.triggerShot();
    this.ctx.audio.shoot();
    const instanceId = slot.instanceId;
    this.spawnTracer(rig.character.getRightHandWorldPosition(new THREE.Vector3()), slot.position.clone(), () => {
      if (slot.filled && slot.instanceId === instanceId) this.destroy(slot, participantId);
    });
  }

  private updateAI(dt: number): void {
    for (const { participant, controller, rig } of this.arenaRuntime.getAIControllers()) {
      const traits = participant.avatar.traits!;
      const pending = this.pendingAiShots.find(s => s.participantId === participant.id);
      if (pending) {
        const slot = this.slots[pending.slotIndex];
        if (!slot.filled || slot.claimed || slot.instanceId !== pending.instanceId) {
          this.pendingAiShots = this.pendingAiShots.filter(s => s !== pending);
          participant.state = "idle";
          controller.setTarget(null);
          this.aiTimers.set(participant.id, 0.8 + this.rand() * 1.2);
          continue;
        }
        controller.setTarget(this.readingSpot(participant.position, slot.position), 0.8);
        rig.faceTarget(slot.position);
        pending.timeLeft -= dt;
        if (pending.timeLeft <= 0 && slot.age >= 7) {
          const correct = this.rand() < Math.max(0.2, traits.accuracy - 0.1 * ((slot.current!.dificultad ?? 1) - 1));
          const wantsShot = slot.current!.accionCorrecta === "disparar";
          if (correct ? wantsShot : !wantsShot) this.fire(slot, participant.id);
          this.pendingAiShots = this.pendingAiShots.filter(s => s !== pending);
          participant.state = "idle";
          controller.setTarget(null);
          this.aiTimers.set(participant.id, 1.2 + this.rand() * 1.3);
        }
        continue;
      }
      const timer = (this.aiTimers.get(participant.id) ?? (2 + this.rand() * 2)) - dt;
      this.aiTimers.set(participant.id, timer);
      if (timer > 0) continue;
      const pos = new THREE.Vector3(...participant.position);
      const candidates = this.slots.filter(slot => slot.filled && !slot.claimed && slot.position.distanceTo(pos) < 16 &&
        !this.pendingAiShots.some(shot => shot.instanceId === slot.instanceId));
      this.aiTimers.set(participant.id, 1 + this.rand());
      if (!candidates.length) continue;
      const chosen = candidates[Math.floor(this.rand() * candidates.length)];
      const words = chosen.current!.texto.split(/\s+/).length;
      this.pendingAiShots.push({ participantId: participant.id, slotIndex: this.slots.indexOf(chosen), instanceId: chosen.instanceId,
        timeLeft: Math.max(4, words / 4) + traits.reactionTime + this.rand() * 1.5 });
      participant.state = "deciding";
      controller.setTarget(this.readingSpot(participant.position, chosen.position), 0.8);
    }
  }

  /** Punto desde el que un bot lee una tarjeta: se acerca hasta ~6 unidades de ella (si ya está cerca, se queda). */
  private readingSpot(from: ArrayLike<number>, card: THREE.Vector3): THREE.Vector3 {
    const READ_DISTANCE = 6;
    const pos = new THREE.Vector3(from[0], 0, from[2]);
    const dir = new THREE.Vector3(card.x - pos.x, 0, card.z - pos.z);
    const d = dir.length();
    if (d <= READ_DISTANCE || d === 0) return pos;
    return pos.addScaledVector(dir.normalize(), d - READ_DISTANCE);
  }

  /** Oleadas: tres momentos de mayor intensidad en los que los objetivos reaparecen mucho más rápido. */
  private updateWaves(dt: number): void {
    if (this.waveTimeLeft > 0) this.waveTimeLeft -= dt;
    const elapsed = 1 - this.timeRemaining / this.duration;
    const marks = Config.cazaenganos.waveAtProgress;
    if (this.wavesTriggered < marks.length && elapsed >= marks[this.wavesTriggered]) {
      this.wavesTriggered++;
      this.waveTimeLeft = Config.cazaenganos.waveSeconds;
      this.hud.showEventBanner(`¡Oleada ${this.wavesTriggered}! Aparecen objetivos más rápido: lee antes de disparar.`, 3500);
      this.ctx.audio.transition();
    }
  }

  update(dt: number): void {
    if (!this.started || this.finished) return;
    this.timeRemaining -= dt;
    this.clock += dt;
    this.hud.setTimer(this.timeRemaining);
    this.updateWaves(dt);

    for (const slot of this.slots) {
      if (!slot.filled) {
        slot.cooldown -= dt * (this.waveTimeLeft > 0 ? 3 : 1);
        if (slot.cooldown <= 0) this.fillSlot(slot);
      } else if (slot.mesh) {
        slot.age += dt;
        if (slot.age > 26 && !slot.claimed && !this.pendingAiShots.some(s => s.instanceId === slot.instanceId)) { this.clearSlot(slot); continue; }
        slot.bobSeed += dt;
        // deriva lenta y legible alrededor de su estación
        slot.position.x = slot.base.x + Math.sin(slot.bobSeed * 0.55) * 1.3;
        slot.position.z = slot.base.z + Math.cos(slot.bobSeed * 0.42) * 1.3;
        slot.mesh.position.x = slot.position.x;
        slot.mesh.position.z = slot.position.z;
        slot.mesh.position.y = slot.position.y + Math.sin(slot.bobSeed * 1.6) * 0.08;
        slot.mesh.rotation.y += dt * 0.8;
      }
    }

    this.updateAI(dt);
    this.arenaRuntime.update(dt);
    const hr = this.arenaRuntime.getHumanRig();
    if (hr) hr.facingYaw = this.arenaRuntime.cameraRig.getYaw();
    this.updateAim();
    this.handleHumanShoot();
    this.updateTracers(dt);
    this.bursts.update(dt);

    this.hud.setRanking(
      [...this.ctx.participants]
        .sort((a, b) => b.minigameScore - a.minigameScore)
        .map((p, i) => ({ participantId: p.id, name: p.name, score: p.minigameScore, rank: i + 1 })),
      (id) => this.ctx.participants.find((p) => p.id === id)!.avatar.primaryColor
    );

    if (this.timeRemaining <= 0) this.finished = true;
  }

  isFinished(): boolean {
    return this.finished;
  }

  dispose(): void {
    for (const slot of this.slots) this.clearSlot(slot);
    this.bursts.dispose();
    for (const tr of this.tracers) tr.mesh.removeFromParent();
    this.tracers = [];
    this.hud.unmount();
    this.arenaRuntime.dispose();
    this.ctx.renderer.domElement.style.cursor = "default";
    this.ctx.input.captureOnClick = true;
    void this.raycaster;
  }
}
