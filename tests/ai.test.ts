import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { AIController } from "../src/entities/controllers/AIController";
import { NPC_AVATARS } from "../src/data/characters";

const make = (pos = new THREE.Vector3(0, 0, 0)) => ({ pos, ai: new AIController(NPC_AVATARS.nova.traits!, () => pos, 26) });

describe("AIController: los bots no corren hacia la nada", () => {
  it("sin objetivo se quedan quietos (antes deambulaban a puntos al azar)", () => {
    const { ai } = make();
    for (let i = 0; i < 600; i++) {
      ai.update(1 / 60);
      expect(ai.moveIntent).toEqual({ x: 0, z: 0 });
    }
  });

  it("con objetivo corren hacia él, y al llegar se detienen", () => {
    const { pos, ai } = make();
    ai.setTarget(new THREE.Vector3(10, 0, 0), 0.5);
    ai.update(1 / 60);
    expect(ai.moveIntent.x).toBeGreaterThan(0.9);
    pos.set(9.8, 0, 0);
    ai.update(1 / 60);
    expect(ai.moveIntent).toEqual({ x: 0, z: 0 });
  });

  it("un objetivo fuera del escenario se recorta a su borde", () => {
    const { ai } = make();
    ai.setTarget(new THREE.Vector3(100, 0, 0), 0.5);
    ai.update(1 / 60);
    expect(ai.distanceToTarget()).toBeCloseTo(25, 5); // radio 26 − 1 de margen
  });

  it("limpiar el objetivo los detiene", () => {
    const { ai } = make();
    ai.setTarget(new THREE.Vector3(5, 0, 5), 0.5);
    ai.update(1 / 60);
    ai.setTarget(null);
    ai.update(1 / 60);
    expect(ai.moveIntent).toEqual({ x: 0, z: 0 });
  });
});
