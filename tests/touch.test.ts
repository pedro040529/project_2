import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { InputManager } from "../src/world/InputManager";
import { HumanController } from "../src/entities/controllers/HumanController";
import { isTouchDevice } from "../src/world/touch";

describe("Detección de celular", () => {
  it("?touch=1 y ?touch=0 fuerzan el modo", () => {
    expect(isTouchDevice("?touch=1")).toBe(true);
    expect(isTouchDevice("?touch=0")).toBe(false);
  });
});

describe("InputManager con controles táctiles", () => {
  const elListeners = new Map<string, ((e: unknown) => void)[]>();
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = { window: g.window, document: g.document };

  beforeEach(() => {
    elListeners.clear();
    const target = { addEventListener: () => {}, removeEventListener: () => {} };
    g.window = target;
    g.document = { ...target, hidden: false };
  });
  afterEach(() => {
    g.window = saved.window;
    g.document = saved.document;
  });

  const make = () => {
    const el = {
      addEventListener: (t: string, fn: (e: unknown) => void) => elListeners.set(t, [...(elListeners.get(t) ?? []), fn]),
      removeEventListener: () => {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 400 }),
      requestPointerLock: vi.fn()
    };
    const input = new InputManager(el as unknown as HTMLElement);
    return { input, el };
  };
  const fireEl = (type: string, e: Record<string, unknown>) => (elListeners.get(type) ?? []).forEach((l) => l(e));

  it("el joystick sustituye al teclado como vector de movimiento", () => {
    const { input } = make();
    expect(input.readMoveAxes()).toEqual({ x: 0, y: 0 });
    input.setTouchAxes(0.5, 1);
    expect(input.readMoveAxes()).toEqual({ x: 0.5, y: 1 });
    input.setTouchAxes(0, 0);
    expect(input.readMoveAxes()).toEqual({ x: 0, y: 0 });
  });

  it("arrastrar con el dedo gira la cámara igual que el mouse (se consume una vez)", () => {
    const { input } = make();
    input.addTouchLook(10, -4);
    input.addTouchLook(5, 0);
    expect(input.consumeMouseDelta()).toEqual({ dx: 15, dy: -4 });
    expect(input.consumeMouseDelta()).toEqual({ dx: 0, dy: 0 });
  });

  it("el botón de disparo cuenta como un clic, una sola vez", () => {
    const { input } = make();
    input.pressTouchFire();
    expect(input.consumeClick()).toBe(true);
    expect(input.consumeClick()).toBe(false);
  });

  it("en modo táctil se ignoran los eventos de mouse emulados y no se captura el puntero", () => {
    const { input, el } = make();
    input.attachTouch({ setLayout: () => {} });
    expect(input.touchMode).toBe(true);
    fireEl("mousemove", { clientX: 700, clientY: 20, buttons: 0, movementX: 5, movementY: 5 });
    fireEl("mousedown", { button: 0 });
    expect(input.getMouseNDC()).toEqual({ x: 0, y: 0 }); // la mira sigue en el centro
    expect(input.consumeClick()).toBe(false);
    input.requestPointerLock();
    expect(el.requestPointerLock).not.toHaveBeenCalled();
  });

  it("setTouchLayout avisa a la capa de controles y 'none' suelta el joystick", () => {
    const { input } = make();
    const layouts: string[] = [];
    input.attachTouch({ setLayout: (l) => layouts.push(l) });
    input.setTouchAxes(1, 1);
    input.setTouchLayout("move-fire");
    input.setTouchLayout("none");
    expect(layouts).toEqual(["move-fire", "none"]);
    expect(input.readMoveAxes()).toEqual({ x: 0, y: 0 });
  });
});

describe("HumanController con joystick analógico", () => {
  const fakeInput = (x: number, y: number) => ({ readMoveAxes: () => ({ x, y }) }) as unknown as InputManager;
  it("conserva la intensidad: medio joystick = media velocidad", () => {
    const c = new HumanController(fakeInput(0, 0.5), () => 0);
    c.update(0.016);
    expect(Math.hypot(c.moveIntent.x, c.moveIntent.z)).toBeCloseTo(0.5, 2);
  });
  it("el teclado (diagonal) no pasa de velocidad completa", () => {
    const c = new HumanController(fakeInput(1, 1), () => 0);
    c.update(0.016);
    expect(Math.hypot(c.moveIntent.x, c.moveIntent.z)).toBeCloseTo(1, 5);
  });
  it("la dirección sigue siendo relativa a la cámara", () => {
    const c = new HumanController(fakeInput(0, 1), () => Math.PI / 2);
    c.update(0.016);
    expect(c.moveIntent.x).toBeCloseTo(1, 5); // mirando hacia +X, avanzar es ir hacia +X
    expect(new THREE.Vector2(c.moveIntent.x, c.moveIntent.z).length()).toBeCloseTo(1, 5);
  });
});
