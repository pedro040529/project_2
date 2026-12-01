import * as CANNON from "cannon-es";
import { Config } from "../core/Config";

export interface BumpEvent {
  id: string;
  otherId: string | null;
  /** velocidad de impacto a lo largo de la normal (u/s) */
  impact: number;
}

/**
 * Envoltorio delgado sobre cannon-es. Se usa para colisión física real entre
 * los 4 personajes y contra los props estáticos de la arena (choques al
 * correr contra un árbol de cartón, empujones entre participantes), NO para
 * detectar recolección de objetivos: eso lo hacen los minijuegos por
 * distancia (más fiable y predecible para gameplay competitivo).
 */
export class PhysicsWorld {
  readonly world: CANNON.World;
  private bodies = new Map<string, CANNON.Body>();
  private idOfBody = new Map<CANNON.Body, string>();
  private bumpListeners: ((e: BumpEvent) => void)[] = [];
  private readonly charMaterial = new CANNON.Material("character");

  constructor(private arenaRadius: number) {
    this.world = new CANNON.World({ gravity: new CANNON.Vec3(0, 0, 0) });
    this.world.broadphase = new CANNON.SAPBroadphase(this.world);
    this.world.allowSleep = false;

    // Los personajes son esferas con fixedRotation (no pueden "rodar"), así
    // que la fricción por defecto de cannon-es (0.3) las frena en seco y las
    // deja pegadas al tocar un prop o a otro personaje — nada de deslizar.
    // Para un controller arcade top-down no hace falta fricción realista:
    // se baja a casi cero para que el roce con bordes/props se sienta como
    // un deslizamiento suave en vez de una traba.
    this.world.defaultContactMaterial.friction = 0.01;
    this.world.defaultContactMaterial.restitution = 0.12; // un poco de rebote contra props
    // entre personajes el choque rebota: se empujan y se separan en vez de quedar pegados
    this.world.addContactMaterial(
      new CANNON.ContactMaterial(this.charMaterial, this.charMaterial, { friction: 0, restitution: 0.55 })
    );
  }

  /** Avisa cuando un personaje choca con algo a velocidad apreciable (para reaccionar: tropiezo, sonido…). */
  onBump(listener: (e: BumpEvent) => void): void {
    this.bumpListeners.push(listener);
  }

  addCharacterBody(id: string, radius = 0.38): CANNON.Body {
    const body = new CANNON.Body({
      mass: 1,
      shape: new CANNON.Sphere(radius),
      linearDamping: 0.88,
      angularDamping: 1,
      fixedRotation: true,
      material: this.charMaterial,
      position: new CANNON.Vec3(0, radius, 0)
    });
    body.addEventListener("collide", (e: { body: CANNON.Body; contact: CANNON.ContactEquation }) => {
      const impact = Math.abs(e.contact.getImpactVelocityAlongNormal());
      if (impact < Config.physics.bumpImpactSpeed) return;
      const other = this.idOfBody.get(e.body) ?? null;
      for (const l of this.bumpListeners) l({ id, otherId: other, impact });
    });
    this.world.addBody(body);
    this.bodies.set(id, body);
    this.idOfBody.set(body, id);
    return body;
  }

  addStaticBox(halfExtents: { x: number; y: number; z: number }, position: { x: number; y: number; z: number }): void {
    const body = new CANNON.Body({
      mass: 0,
      shape: new CANNON.Box(new CANNON.Vec3(halfExtents.x, halfExtents.y, halfExtents.z)),
      position: new CANNON.Vec3(position.x, position.y, position.z)
    });
    this.world.addBody(body);
  }

  addStaticCylinder(radius: number, height: number, position: { x: number; y: number; z: number }): void {
    const shape = new CANNON.Cylinder(radius, radius, height, 10);
    const body = new CANNON.Body({ mass: 0, position: new CANNON.Vec3(position.x, position.y, position.z) });
    body.addShape(shape);
    this.world.addBody(body);
  }

  getBody(id: string): CANNON.Body | undefined {
    return this.bodies.get(id);
  }

  /**
   * Lleva la velocidad del personaje hacia la que pide el controlador, con aceleración y frenado limitados
   * (arranca y se detiene con una pequeña inercia). Los empujones de los choques no se borran de golpe: se
   * van absorbiendo. Sin `dt` (compatibilidad) fija la velocidad directamente.
   */
  driveVelocity(id: string, dirX: number, dirZ: number, speed: number, dt = 0): void {
    const body = this.bodies.get(id);
    if (!body) return;
    const tx = dirX * speed;
    const tz = dirZ * speed;
    if (dt <= 0) {
      body.velocity.x = tx;
      body.velocity.z = tz;
      return;
    }
    const dx = tx - body.velocity.x;
    const dz = tz - body.velocity.z;
    const dist = Math.hypot(dx, dz);
    const wantsToMove = Math.hypot(tx, tz) > 0.01;
    const step = (wantsToMove ? Config.physics.acceleration : Config.physics.braking) * dt;
    if (dist <= step || dist === 0) {
      body.velocity.x = tx;
      body.velocity.z = tz;
    } else {
      body.velocity.x += (dx / dist) * step;
      body.velocity.z += (dz / dist) * step;
    }
  }

  step(dt: number): void {
    this.world.step(1 / 60, dt, 8);
    // límite circular de la arena: clamp manual (más simple/robusto que un muro físico segmentado)
    for (const body of this.bodies.values()) {
      const distSq = body.position.x * body.position.x + body.position.z * body.position.z;
      const maxR = this.arenaRadius - 0.6;
      if (distSq > maxR * maxR) {
        const dist = Math.sqrt(distSq);
        const nx = body.position.x / dist;
        const nz = body.position.z / dist;
        body.position.x = nx * maxR;
        body.position.z = nz * maxR;
        // desliza por el borde: se anula solo la parte de la velocidad que empuja hacia afuera
        const vn = body.velocity.x * nx + body.velocity.z * nz;
        if (vn > 0) {
          body.velocity.x -= vn * nx;
          body.velocity.z -= vn * nz;
        }
      }
      body.position.y = 0.38;
      body.velocity.y = 0;
    }
  }

  dispose(): void {
    for (const body of this.bodies.values()) this.world.removeBody(body);
    this.bodies.clear();
  }
}
