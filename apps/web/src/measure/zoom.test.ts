import { describe, expect, it } from "vitest";
import { clampStart, followSpan, nextPaperSpeed, PAPER_SPEEDS_MM_S } from "./zoom";

describe("nextPaperSpeed", () => {
  it("sube por los escalones de un electrocardiografo", () => {
    expect(nextPaperSpeed(25, 1)).toBe(50);
    expect(nextPaperSpeed(50, 1)).toBe(100);
  });

  it("no pasa del ultimo escalon", () => {
    expect(nextPaperSpeed(100, 1)).toBe(100);
  });

  it("baja y se detiene en la velocidad de referencia", () => {
    expect(nextPaperSpeed(50, -1)).toBe(25);
    expect(nextPaperSpeed(25, -1)).toBe(25);
  });

  it("los escalones son los del equipo real", () => {
    expect(PAPER_SPEEDS_MM_S).toEqual([25, 50, 100]);
  });
});

describe("clampStart", () => {
  it("con el anillo lleno se puede recorrer todo", () => {
    expect(clampStart(3000, 1250, 5000, 5000)).toBe(3000);
  });

  it("no deja pasar del final del anillo lleno", () => {
    expect(clampStart(4500, 1250, 5000, 5000)).toBe(3750);
  });

  it("no deja empezar antes del origen", () => {
    expect(clampStart(-100, 1250, 5000, 5000)).toBe(0);
  });

  it("con el anillo a medias, el limite es lo escrito", () => {
    // La zona nunca escrita no se puede medir: dejar entrar ahi mostraria una
    // linea plana que parece señal y no lo es.
    expect(clampStart(1500, 1250, 5000, 2000)).toBe(750);
  });

  it("si lo escrito no llena la ventana, se empieza en el origen", () => {
    expect(clampStart(500, 1250, 5000, 800)).toBe(0);
  });
});

describe("followSpan", () => {
  const view = { startRingPos: 1000, visibleSamples: 2500 };

  it("no se mueve si el tramo ya se ve entero", () => {
    expect(followSpan(1200, 1500, view, 5000)).toBeNull();
    expect(followSpan(1000, 3499, view, 5000)).toBeNull();
  });

  it("si se sale por un lado lo trae con margen a la izquierda", () => {
    expect(followSpan(3400, 3700, view, 5000)).toBe(3150);
    expect(followSpan(800, 1100, view, 5000)).toBe(550);
  });

  it("da la vuelta al anillo", () => {
    expect(followSpan(100, 400, view, 5000)).toBe(4850);
    const wrapped = { startRingPos: 4000, visibleSamples: 2500 };
    expect(followSpan(4900, 200, wrapped, 5000)).toBeNull();
  });

  it("con el anillo entero a la vista no hay adónde ir", () => {
    expect(followSpan(4900, 200, { startRingPos: 0, visibleSamples: 5000 }, 5000)).toBeNull();
  });
});
