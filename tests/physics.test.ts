import { describe, expect, it } from "vitest";
import { PhysicsWorld } from "../src/world/PhysicsWorld";

const step = (w: PhysicsWorld, seconds: number, drive?: () => void) => {
  for (let t = 0; t < seconds; t += 1 / 60) {
    drive?.();
    w.step(1 / 60);
  }
};

describe("Física de los personajes", () => {
  it("arranca con aceleración: no alcanza la velocidad máxima en el primer fotograma, pero sí poco después", () => {
    const w = new PhysicsWorld(30);
    const b = w.addCharacterBody("a");
    w.driveVelocity("a", 1, 0, 7, 1 / 60);
    expect(b.velocity.x).toBeGreaterThan(0);
    expect(b.velocity.x).toBeLessThan(7);
    step(w, 0.4, () => w.driveVelocity("a", 1, 0, 7, 1 / 60));
    expect(b.velocity.x).toBeGreaterThan(6.5); // (el motor resta ~3 % por amortiguamiento lineal)
    expect(b.velocity.x).toBeLessThanOrEqual(7);
  });

  it("frena con inercia en vez de parar en seco, y termina quieto", () => {
    const w = new PhysicsWorld(30);
    const b = w.addCharacterBody("a");
    step(w, 0.5, () => w.driveVelocity("a", 1, 0, 7, 1 / 60));
    w.driveVelocity("a", 0, 0, 7, 1 / 60);
    expect(b.velocity.x).toBeGreaterThan(0.5);
    step(w, 0.5, () => w.driveVelocity("a", 0, 0, 7, 1 / 60));
    expect(Math.abs(b.velocity.x)).toBeLessThan(0.05);
  });

  it("sin dt conserva el comportamiento anterior (velocidad directa)", () => {
    const w = new PhysicsWorld(30);
    const b = w.addCharacterBody("a");
    w.driveVelocity("a", 0, 1, 5);
    expect(b.velocity.z).toBe(5);
  });

  it("en el borde del escenario desliza: conserva el movimiento tangencial y no se sale", () => {
    const w = new PhysicsWorld(10);
    const b = w.addCharacterBody("a");
    b.position.set(9.3, 0.38, 0);
    // empuja hacia afuera y hacia un lado
    step(w, 1, () => w.driveVelocity("a", 0.7, 0.7, 6, 1 / 60));
    expect(Math.hypot(b.position.x, b.position.z)).toBeLessThanOrEqual(10 - 0.6 + 1e-6);
    expect(b.position.z).toBeGreaterThan(2); // se fue deslizando por el borde
  });

  it("al chocar dos personajes rebotan y avisan del golpe", () => {
    const w = new PhysicsWorld(30);
    const a = w.addCharacterBody("a");
    const c = w.addCharacterBody("c");
    a.position.set(-2, 0.38, 0);
    c.position.set(2, 0.38, 0);
    const bumps: string[] = [];
    w.onBump((e) => bumps.push(e.id));
    step(w, 1.2, () => {
      w.driveVelocity("a", 1, 0, 8, 1 / 60);
      w.driveVelocity("c", -1, 0, 8, 1 / 60);
    });
    expect(bumps.length).toBeGreaterThan(0);
    // no se atraviesan: siguen en su lado (con un margen por el empuje)
    expect(a.position.x).toBeLessThan(c.position.x);
  });
});
