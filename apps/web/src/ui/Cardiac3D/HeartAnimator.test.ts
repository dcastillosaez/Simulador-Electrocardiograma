import { Mesh } from "three";
import { describe, expect, it } from "vitest";
import { applyPose, followPose, type PosableMesh } from "./HeartAnimator";

const wall = (): PosableMesh => ({
  morphTargetInfluences: [0, 0],
  slots: { ventricles: 0, atria: 1, openVentricles: null },
});

describe("applyPose", () => {
  it("escribe las dos sístoles en todas las mallas", () => {
    const meshes = [wall(), wall()];

    applyPose(meshes, { ventricles: 0.8, atria: 0.3 });

    for (const mesh of meshes) expect(mesh.morphTargetInfluences).toEqual([0.8, 0.3]);
  });

  it("es idempotente: aplicar dos veces la misma postura no acumula", () => {
    const mesh = wall();

    applyPose([mesh], { ventricles: 1, atria: 0 });
    applyPose([mesh], { ventricles: 1, atria: 0 });

    expect(mesh.morphTargetInfluences).toEqual([1, 0]);
  });

  it("acepta el temblor negativo de una aurícula que fibrila", () => {
    const mesh = wall();

    applyPose([mesh], { ventricles: 0, atria: -0.06 });

    expect(mesh.morphTargetInfluences).toEqual([0, -0.06]);
  });

  it("escribe en los huecos que diga cada malla", () => {
    const mesh: PosableMesh = {
      morphTargetInfluences: [9, 9, 0, 0],
      slots: { ventricles: 2, atria: 3, openVentricles: null },
    };

    applyPose([mesh], { ventricles: 1, atria: 0.5 });

    expect(mesh.morphTargetInfluences).toEqual([9, 9, 1, 0.5]);
  });
});

describe("followPose", () => {
  it("quien sigue se deforma con el mismo array, no con una copia", () => {
    const leader = new Mesh();
    leader.morphTargetInfluences = [0, 0];
    const follower = new Mesh();

    followPose(follower, leader);
    leader.morphTargetInfluences[0] = 0.7;

    expect(follower.morphTargetInfluences![0]).toBe(0.7);
  });
});
