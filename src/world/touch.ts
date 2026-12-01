/** Detección de dispositivo táctil. `?touch=1` / `?touch=0` fuerzan el modo (para probar en el computador). */
export function isTouchDevice(search: string = typeof window !== "undefined" ? window.location.search : ""): boolean {
  const forced = new URLSearchParams(search).get("touch");
  if (forced === "1") return true;
  if (forced === "0") return false;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  // el puntero principal es un dedo (celulares y tablets); un portátil con pantalla táctil y mouse sigue usando mouse
  return window.matchMedia("(pointer: coarse)").matches;
}

/** Qué controles en pantalla mostrar: ninguno, joystick de movimiento, o joystick + botón de disparo. */
export type TouchLayout = "none" | "move" | "move-fire";
