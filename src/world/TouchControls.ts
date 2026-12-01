import type { InputManager } from "./InputManager";
import type { TouchLayout } from "./touch";

const STICK_RADIUS = 58; // px que hay que arrastrar el pulgar para el 100 % de velocidad
const DEADZONE = 0.14;
const LOOK_GAIN = 1.25; // un px de dedo = 1,25 px de "mouse"

/**
 * Controles en pantalla para celular: joystick flotante a la izquierda (moverse), arrastrar con el dedo a la
 * derecha (girar la cámara) y, si el minijuego lo pide, un botón grande de disparo. Usa Pointer Events con
 * captura, así que varios dedos funcionan a la vez (mover + mirar + disparar).
 */
export class TouchControls {
  private layer = document.createElement("div");
  private stickZone = document.createElement("div");
  private base = document.createElement("div");
  private thumb = document.createElement("div");
  private lookZone = document.createElement("div");
  private fire = document.createElement("button");
  private hint = document.createElement("div");
  private stickId: number | null = null;
  private stickOrigin = { x: 0, y: 0 };
  private lookId: number | null = null;
  private lookLast = { x: 0, y: 0 };
  private layout: TouchLayout = "none";
  private hintTimer = 0;

  constructor(
    parent: HTMLElement,
    private input: InputManager
  ) {
    this.layer.className = "touch-layer";
    this.stickZone.className = "touch-zone touch-stick-zone";
    this.base.className = "touch-stick-base";
    this.thumb.className = "touch-stick-thumb";
    this.base.appendChild(this.thumb);
    this.stickZone.appendChild(this.base);
    this.lookZone.className = "touch-zone touch-look-zone";
    this.fire.className = "touch-fire";
    this.fire.type = "button";
    this.fire.textContent = "DISPARAR";
    this.fire.setAttribute("aria-label", "Disparar");
    this.hint.className = "touch-hint";
    this.layer.append(this.lookZone, this.stickZone, this.fire, this.hint);
    parent.appendChild(this.layer);

    this.stickZone.addEventListener("pointerdown", this.onStickDown);
    this.stickZone.addEventListener("pointermove", this.onStickMove);
    this.stickZone.addEventListener("pointerup", this.onStickUp);
    this.stickZone.addEventListener("pointercancel", this.onStickUp);
    this.lookZone.addEventListener("pointerdown", this.onLookDown);
    this.lookZone.addEventListener("pointermove", this.onLookMove);
    this.lookZone.addEventListener("pointerup", this.onLookUp);
    this.lookZone.addEventListener("pointercancel", this.onLookUp);
    this.fire.addEventListener("pointerdown", this.onFireDown);
    this.fire.addEventListener("pointerup", () => this.fire.classList.remove("pressed"));
    this.fire.addEventListener("pointercancel", () => this.fire.classList.remove("pressed"));
    this.layer.addEventListener("contextmenu", (e) => e.preventDefault());
    this.setLayout("none");
  }

  setLayout(layout: TouchLayout): void {
    this.layout = layout;
    this.layer.style.display = layout === "none" ? "none" : "block";
    this.fire.style.display = layout === "move-fire" ? "flex" : "none";
    this.resetStick();
    this.lookId = null;
    if (layout === "none") return;
    // en vertical el escenario queda muy pequeño: se sugiere girar el teléfono
    if (window.innerHeight > window.innerWidth) this.showHint("Gira el teléfono (horizontal) para jugar mejor", 4200);
  }

  private showHint(text: string, ms: number): void {
    this.hint.textContent = text;
    this.hint.classList.add("show");
    window.clearTimeout(this.hintTimer);
    this.hintTimer = window.setTimeout(() => this.hint.classList.remove("show"), ms);
  }

  // ---------- joystick flotante ----------
  private resetStick(): void {
    this.stickId = null;
    this.base.classList.remove("active");
    this.thumb.style.transform = "translate(-50%, -50%)";
    this.input.setTouchAxes(0, 0);
  }

  private onStickDown = (e: PointerEvent) => {
    if (this.stickId !== null) return;
    e.preventDefault();
    this.stickId = e.pointerId;
    this.stickZone.setPointerCapture(e.pointerId);
    const rect = this.stickZone.getBoundingClientRect();
    this.stickOrigin = { x: e.clientX, y: e.clientY };
    this.base.style.left = `${e.clientX - rect.left}px`;
    this.base.style.top = `${e.clientY - rect.top}px`;
    this.base.classList.add("active");
    this.thumb.style.transform = "translate(-50%, -50%)";
  };

  private onStickMove = (e: PointerEvent) => {
    if (e.pointerId !== this.stickId) return;
    e.preventDefault();
    let dx = e.clientX - this.stickOrigin.x;
    let dy = e.clientY - this.stickOrigin.y;
    const len = Math.hypot(dx, dy);
    const k = len > STICK_RADIUS ? STICK_RADIUS / len : 1;
    dx *= k;
    dy *= k;
    this.thumb.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
    let ax = dx / STICK_RADIUS;
    let ay = -dy / STICK_RADIUS; // arriba en pantalla = avanzar
    const mag = Math.hypot(ax, ay);
    if (mag < DEADZONE) {
      ax = 0;
      ay = 0;
    } else {
      const scaled = (mag - DEADZONE) / (1 - DEADZONE); // sin salto al salir de la zona muerta
      ax = (ax / mag) * scaled;
      ay = (ay / mag) * scaled;
    }
    this.input.setTouchAxes(ax, ay);
  };

  private onStickUp = (e: PointerEvent) => {
    if (e.pointerId !== this.stickId) return;
    this.resetStick();
  };

  // ---------- girar la cámara arrastrando ----------
  private onLookDown = (e: PointerEvent) => {
    if (this.lookId !== null) return;
    e.preventDefault();
    this.lookId = e.pointerId;
    this.lookLast = { x: e.clientX, y: e.clientY };
    this.lookZone.setPointerCapture(e.pointerId);
  };

  private onLookMove = (e: PointerEvent) => {
    if (e.pointerId !== this.lookId) return;
    e.preventDefault();
    this.input.addTouchLook((e.clientX - this.lookLast.x) * LOOK_GAIN, (e.clientY - this.lookLast.y) * LOOK_GAIN);
    this.lookLast = { x: e.clientX, y: e.clientY };
  };

  private onLookUp = (e: PointerEvent) => {
    if (e.pointerId === this.lookId) this.lookId = null;
  };

  // ---------- disparo ----------
  private onFireDown = (e: PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    this.fire.classList.add("pressed");
    this.input.pressTouchFire();
  };

  get currentLayout(): TouchLayout {
    return this.layout;
  }
}
