import { describe, expect, it } from "vitest";
import { FX_DURATION, PartyActor, cameraSway, neutralPose, type FxKind } from "../src/minigames/common/PartyFx";

const KINDS = Object.keys(FX_DURATION) as Exclude<FxKind, "none">[];
const finite = (p: ReturnType<typeof neutralPose>) => Object.values(p).every((v) => Number.isFinite(v));

describe("PartyActor (vida de los personajes en Bajo Presión)", () => {
  it("en reposo se mueve (rebota) y nunca se hunde bajo el suelo", () => {
    const a = new PartyActor(0, { x: 1, z: 0 });
    let maxY = 0;
    let minScale = 9;
    for (let t = 0; t < 10; t += 0.05) {
      const p = a.pose(t, 0.2, false);
      expect(p.y).toBeGreaterThanOrEqual(0);
      maxY = Math.max(maxY, p.y);
      minScale = Math.min(minScale, p.scaleY);
    }
    expect(maxY).toBeGreaterThan(0.05);
    expect(minScale).toBeLessThan(1);
  });

  it("rebota más alto y tiembla cuando el orbe está a punto de explotar", () => {
    const calm = new PartyActor(0, { x: 1, z: 0 });
    const hot = new PartyActor(0, { x: 1, z: 0 });
    let hMax = 0, cMax = 0, shake = 0;
    for (let t = 0; t < 6; t += 0.02) {
      cMax = Math.max(cMax, calm.pose(t, 0.1, false).y);
      const p = hot.pose(t, 0.95, false);
      hMax = Math.max(hMax, p.y);
      shake = Math.max(shake, Math.abs(p.dx) + Math.abs(p.dz));
    }
    expect(hMax).toBeGreaterThan(cMax);
    expect(shake).toBeGreaterThan(0.01);
  });

  it("quien tiene el orbe se mueve menos y se inclina hacia él", () => {
    const a = new PartyActor(0, { x: 1, z: 0 });
    const holder = a.pose(1.3, 0.5, true);
    expect(holder.leanX).toBeGreaterThan(0.05);
    expect(holder.y).toBeLessThanOrEqual(0.06);
  });

  it.each(KINDS)("el efecto '%s' produce valores válidos y termina volviendo a reposo", (kind) => {
    const a = new PartyActor(0.7, { x: 0, z: 1 });
    a.trigger(kind, 5);
    for (let t = 5; t < 5 + FX_DURATION[kind]; t += 0.02) expect(finite(a.pose(t, 0.5, false))).toBe(true);
    expect(a.isBusy(5 + FX_DURATION[kind] + 0.01)).toBe(false);
    const after = a.pose(5 + FX_DURATION[kind] + 0.5, 0, false);
    expect(after.spin).toBe(0);
    expect(after.y).toBeLessThan(0.2);
  });

  it("celebrar salta alto y da una vuelta completa", () => {
    const a = new PartyActor(0, { x: 1, z: 0 });
    a.trigger("celebrate", 0);
    let maxY = 0, maxSpin = 0;
    for (let t = 0; t < FX_DURATION.celebrate; t += 0.01) {
      const p = a.pose(t, 0, false);
      maxY = Math.max(maxY, p.y);
      maxSpin = Math.max(maxSpin, p.spin);
    }
    expect(maxY).toBeGreaterThan(0.6);
    expect(maxSpin).toBeCloseTo(Math.PI * 2, 1);
  });

  it("la explosión empuja al personaje hacia afuera y lo devuelve a su puesto", () => {
    const a = new PartyActor(0, { x: 0, z: 1 });
    a.trigger("knockback", 0);
    let maxDz = 0;
    for (let t = 0; t < FX_DURATION.knockback; t += 0.01) maxDz = Math.max(maxDz, a.pose(t, 0, false).dz);
    expect(maxDz).toBeGreaterThan(1.5);
    expect(Math.abs(a.pose(FX_DURATION.knockback + 0.1, 0, false).dz)).toBeLessThan(0.05);
  });

  it("la entrada cae desde arriba con retraso escalonado", () => {
    const a = new PartyActor(0, { x: 1, z: 0 });
    a.trigger("enter", 0, 0.3);
    expect(a.pose(0.1, 0, false).y).toBeGreaterThan(5); // aún en el cielo durante el retraso
    expect(a.pose(0.3 + FX_DURATION.enter + 0.05, 0, false).y).toBeLessThan(0.2);
  });

  it("el balanceo de cámara es suave y acotado", () => {
    for (let t = 0; t < 60; t += 0.5) {
      const s = cameraSway(t);
      expect(Math.abs(s.x)).toBeLessThanOrEqual(0.55);
      expect(Math.abs(s.y)).toBeLessThanOrEqual(0.3);
    }
  });
});
