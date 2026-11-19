/**
 * Capa de "vida" para los personajes de Bajo Presión (estilo party game).
 *
 * Los personajes no caminan en este minijuego —cada quien está en su puesto— así que la sensación de juego
 * viene de movimiento a nivel de personaje completo: rebote al ritmo, saltos al acertar, caídas al fallar,
 * lanzar/atrapar el orbe y salir despedido si explota. Todo es matemática pura (sin three.js) para poder
 * probarla: `pose()` devuelve desplazamientos y escalas que el minijuego aplica al `root` del personaje.
 */

export type FxKind = "none" | "enter" | "celebrate" | "fail" | "launch" | "catch" | "startle" | "knockback";

export interface Pose {
  /** altura extra (unidades de mundo) */
  y: number;
  /** desplazamiento horizontal extra (mundo) */
  dx: number;
  dz: number;
  /** inclinación hacia delante (+) o atrás (−), radianes */
  leanX: number;
  /** inclinación lateral, radianes */
  leanZ: number;
  /** giro extra sobre el eje vertical, radianes */
  spin: number;
  /** estirar/aplastar (1 = normal) */
  scaleY: number;
  scaleXZ: number;
}

export const FX_DURATION: Record<Exclude<FxKind, "none">, number> = {
  enter: 0.9,
  celebrate: 1.15,
  fail: 1.2,
  launch: 0.5,
  catch: 0.65,
  startle: 0.45,
  knockback: 1.7
};

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const easeOutCubic = (u: number) => 1 - Math.pow(1 - u, 3);

function easeOutBounce(u: number): number {
  const n1 = 7.5625;
  const d1 = 2.75;
  if (u < 1 / d1) return n1 * u * u;
  if (u < 2 / d1) return n1 * (u -= 1.5 / d1) * u + 0.75;
  if (u < 2.5 / d1) return n1 * (u -= 2.25 / d1) * u + 0.9375;
  return n1 * (u -= 2.625 / d1) * u + 0.984375;
}

export function neutralPose(): Pose {
  return { y: 0, dx: 0, dz: 0, leanX: 0, leanZ: 0, spin: 0, scaleY: 1, scaleXZ: 1 };
}

export class PartyActor {
  private kind: FxKind = "none";
  private start = 0;
  private delay = 0;

  /**
   * @param phase desfase del rebote (cada personaje con el suyo para que no se muevan en bloque)
   * @param outward dirección unitaria (x, z) desde el centro hacia el puesto; sirve para el empujón de la explosión
   */
  constructor(
    private readonly phase: number,
    private readonly outward: { x: number; z: number }
  ) {}

  trigger(kind: Exclude<FxKind, "none">, now: number, delay = 0): void {
    this.kind = kind;
    this.start = now;
    this.delay = delay;
  }

  /** ¿Hay un efecto puntual en curso? */
  isBusy(now: number): boolean {
    return this.kind !== "none" && now - this.start - this.delay < FX_DURATION[this.kind];
  }

  /**
   * @param now reloj del minijuego (segundos)
   * @param energy 0..1: energía del orbe; el rebote se acelera y tiembla cuando sube
   * @param holder true si este personaje tiene el orbe
   * @param moving true si va corriendo (la carrera ya trae su propio rebote: no se suma el de reposo)
   */
  pose(now: number, energy: number, holder: boolean, moving = false): Pose {
    const p = neutralPose();

    // ---- rebote base ("baila" al ritmo de la tensión) ----
    if (moving) return this.withFx(p, now);
    const rate = holder ? 3.2 + energy * 3 : 2.6 + energy * 6;
    const s = Math.sin(now * rate + this.phase);
    p.y = Math.max(0, s) * (holder ? 0.05 : 0.11 + energy * 0.12);
    p.scaleY = 1 + s * (holder ? 0.012 : 0.035);
    p.scaleXZ = 1 - s * (holder ? 0.006 : 0.02);
    p.leanZ = Math.sin(now * rate * 0.5 + this.phase * 1.7) * (holder ? 0.03 : 0.07);
    if (holder) p.leanX = 0.06 + energy * 0.12; // el que tiene el orbe se inclina hacia él, nervioso
    // con el orbe a punto de explotar todos tiemblan
    if (energy > 0.65) {
      const k = (energy - 0.65) / 0.35;
      p.dx += Math.sin(now * 47 + this.phase) * 0.045 * k;
      p.dz += Math.cos(now * 53 + this.phase * 2) * 0.045 * k;
    }

    return this.withFx(p, now);
  }

  /** Aplica el efecto puntual (si lo hay) sobre la pose base. */
  private withFx(p: Pose, now: number): Pose {
    // ---- efecto puntual ----
    if (this.kind === "none") return p;
    const t = now - this.start - this.delay;
    const dur = FX_DURATION[this.kind];
    if (t < 0) {
      if (this.kind === "enter") p.y = 9; // aún "en el cielo", fuera de la vista
      return p;
    }
    if (t >= dur) {
      this.kind = "none";
      return p;
    }
    const u = t / dur;

    switch (this.kind) {
      case "enter": {
        p.y = 9 * (1 - easeOutBounce(u));
        p.scaleY = u < 0.45 ? 1.25 - u * 0.4 : 1;
        p.scaleXZ = u < 0.45 ? 0.88 : 1;
        break;
      }
      case "celebrate": {
        // dos saltos con un giro completo en el primero
        const j = Math.abs(Math.sin(u * Math.PI * 2));
        p.y += j * 0.85;
        p.spin = u < 0.5 ? easeOutCubic(u * 2) * Math.PI * 2 : Math.PI * 2;
        p.scaleY += (1 - j) * -0.12 + j * 0.1;
        p.leanZ += Math.sin(u * 20) * 0.12;
        break;
      }
      case "fail": {
        // se agacha de golpe y se va de espaldas
        const crouch = Math.sin(clamp01(u * 2.2) * Math.PI);
        p.scaleY -= 0.2 * crouch;
        p.scaleXZ += 0.1 * crouch;
        p.leanX = -0.45 * Math.sin(u * Math.PI) + (p.leanX || 0) * (1 - u);
        p.leanZ += Math.sin(u * 28) * 0.1 * (1 - u);
        break;
      }
      case "launch": {
        p.leanX = 0.4 * Math.sin(u * Math.PI);
        p.y += 0.35 * Math.sin(u * Math.PI);
        break;
      }
      case "catch": {
        // se encoge esperando el orbe y salta al recibirlo
        if (u < 0.3) {
          p.scaleY -= 0.18 * Math.sin((u / 0.3) * Math.PI * 0.5);
        } else {
          const v = (u - 0.3) / 0.7;
          p.y += 0.55 * Math.sin(v * Math.PI);
          p.scaleY += 0.1 * Math.sin(v * Math.PI);
        }
        break;
      }
      case "startle": {
        p.y += 0.4 * Math.sin(u * Math.PI);
        p.leanX = -0.3 * Math.sin(u * Math.PI);
        break;
      }
      case "knockback": {
        // sale despedido hacia afuera dando una vuelta de campana, y vuelve a su puesto
        const away = Math.sin(clamp01(u * 1.15) * Math.PI);
        p.dx += this.outward.x * 2.2 * away;
        p.dz += this.outward.z * 2.2 * away;
        p.y += 2.4 * 4 * u * (1 - u);
        p.leanX = -easeOutCubic(clamp01(u * 1.3)) * Math.PI * 2;
        p.scaleY -= 0.15 * Math.sin(clamp01((u - 0.8) * 5) * Math.PI);
        break;
      }
    }
    return p;
  }
}

/** Cuánto vale 0..1 el "movimiento de cámara" (balanceo) en un instante; separado para probarlo. */
export function cameraSway(now: number): { x: number; y: number } {
  return { x: Math.sin(now * 0.45) * 0.55, y: Math.sin(now * 0.31 + 1) * 0.3 };
}
