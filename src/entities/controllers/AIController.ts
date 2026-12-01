import * as THREE from "three";
import type { IController, MoveIntent } from "./IController";
import type { NpcTraits } from "../../core/types";

/**
 * Controlador de NPC: NO decide qué hacer (eso lo decide cada minijuego,
 * leyendo `traits` para simular reacción/precisión/riesgo), solo convierte
 * "quiero ir a este punto" en movimiento físico creíble. Así el mismo
 * controlador sirve para los 3 minijuegos.
 */
export class AIController implements IController {
  readonly kind = "ai" as const;
  readonly moveIntent: MoveIntent = { x: 0, z: 0 };

  private target: THREE.Vector3 | null = null;
  private arrivalRadius = 0.5;

  constructor(
    readonly traits: NpcTraits,
    private getPosition: () => THREE.Vector3,
    private arenaRadius: number
  ) {}

  /**
   * El minijuego fija (o limpia con null) hacia dónde quiere que corra el NPC. Sin objetivo el NPC se queda
   * quieto: antes deambulaba a puntos al azar y parecía correr hacia la nada.
   */
  setTarget(point: THREE.Vector3 | null, arrivalRadius = 0.5): void {
    this.target = point;
    this.arrivalRadius = arrivalRadius;
    // nunca fuera del escenario
    if (this.target) {
      const max = this.arenaRadius - 1;
      const r = Math.hypot(this.target.x, this.target.z);
      if (r > max) this.target = new THREE.Vector3((this.target.x / r) * max, this.target.y, (this.target.z / r) * max);
    }
  }

  hasTarget(): boolean {
    return this.target !== null;
  }

  distanceToTarget(): number {
    if (!this.target) return Infinity;
    return this.getPosition().distanceTo(this.target);
  }

  hasArrived(): boolean {
    return this.distanceToTarget() <= this.arrivalRadius;
  }

  update(_dt: number): void {
    const pos = this.getPosition();
    if (!this.target || this.hasArrived()) {
      this.moveIntent.x = this.moveIntent.z = 0;
      return;
    }
    const dir = new THREE.Vector3(this.target.x - pos.x, 0, this.target.z - pos.z);
    const dist = dir.length();
    if (dist < 0.05) {
      this.moveIntent.x = 0;
      this.moveIntent.z = 0;
      return;
    }
    dir.normalize();
    // frena al acercarse al objetivo para no "vibrar" sobre el punto
    const speedScale = Math.min(1, dist / 0.6);
    this.moveIntent.x = dir.x * speedScale;
    this.moveIntent.z = dir.z * speedScale;
  }
}
