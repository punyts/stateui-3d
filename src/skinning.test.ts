import { BufferGeometry, Float32BufferAttribute, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { LOOK_MOST, MeshSkin, readLook, readSkin, skinWeights } from './skinning.js';

/** A thin bar along +y from 0 to 2: a vertex at each height and side */
function bar(): BufferGeometry {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute([0.1, 0, 0, -0.1, 0, 0, 0.1, 1, 0, -0.1, 1, 0, 0.1, 2, 0, -0.1, 2, 0], 3));
    return geometry;
}

const positions = (geometry: BufferGeometry): number[][] => {
    const array = [...(geometry.getAttribute('position').array as Float32Array)].map((n) => Math.round(n * 1000) / 1000 + 0);
    return array.flatMap((_, index) => (index % 3 === 0 ? [array.slice(index, index + 3)] : []));
};

const SKIN = { bones: { upper: { parent: 'lower', head: [0, 1, 0], tail: [0, 2, 0] }, lower: { head: [0, 0, 0], tail: [0, 1, 0] } } };

describe('readSkin', () => {
    it('should put parents before children, and refuse a cycle or a stray parent', () => {
        // Act
        const bones = readSkin(SKIN);
        const cycle = readSkin({ bones: { a: { parent: 'b', head: [0, 0, 0], tail: [0, 1, 0] }, b: { parent: 'a', head: [0, 0, 0], tail: [0, 1, 0] } } });
        const stray = readSkin({ bones: { a: { parent: 'z', head: [0, 0, 0], tail: [0, 1, 0] } } });

        // Assert
        expect(bones?.map((bone) => [bone.name, bone.parent])).toEqual([
            ['lower', -1],
            ['upper', 0]
        ]);
        expect(cycle).toBeUndefined();
        expect(stray).toBeUndefined();
    });
});

describe('skinWeights', () => {
    it('should give each vertex its nearest bone the most weight, the weights summing to 1', () => {
        // Arrange
        const bones = readSkin(SKIN)!;

        // Act
        const { indices, weights } = skinWeights(bar().getAttribute('position').array, bones);

        // Assert: the bottom follows lower, the top upper
        expect(indices[0]).toBe(0);
        expect(weights[0]).toBeGreaterThan(0.99);
        expect(indices[8]).toBe(1);
        expect(weights[8]).toBeGreaterThan(0.99);
        expect((weights[0] ?? 0) + (weights[1] ?? 0)).toBeCloseTo(1);
    });

    it('should give a vertex before a child bone to its parent, and share one just past the joint', () => {
        // Arrange: a body along x, and a leg hanging from it at x 0, its head at y -0.2
        const bones = readSkin({ bones: { body: { head: [-1, 0, 0], tail: [1, 0, 0] }, leg: { parent: 'body', head: [0, -0.2, 0], tail: [0, -1.2, 0] } } })!;
        // A point on the belly just above the leg's head, one at the joint, one well down the leg
        const points = [0, -0.15, 0, 0.02, -0.3, 0, 0, -0.9, 0];

        // Act
        const { indices, weights } = skinWeights(points, bones);
        const legWeight = (vertex: number): number => [0, 1].reduce((sum, slot) => sum + (indices[vertex * 2 + slot] === 1 ? weights[vertex * 2 + slot]! : 0), 0);

        // Assert: the belly follows the body, the joint both, the lower leg the leg
        expect(legWeight(0)).toBe(0);
        expect(legWeight(1)).toBeGreaterThan(0.2);
        expect(legWeight(1)).toBeLessThan(0.9);
        expect(legWeight(2)).toBeGreaterThan(0.99);
    });
});

describe('MeshSkin', () => {
    it('should bend the top of the bar with its bone, and put it back without the skin', () => {
        // Arrange
        const geometry = bar();
        const skin = new MeshSkin();

        // Act: the upper bone turns a quarter about z, at its head (0, 1, 0)
        skin.set(geometry, SKIN, { upper: [0, 0, 90] }, undefined);
        const bent = positions(geometry);
        skin.release();

        // Assert: the top (0, 2, 0) goes to (-1, 1, 0); the bottom stays
        expect(bent[0]?.[0]).toBeCloseTo(0.1, 2);
        expect(bent[0]?.[1]).toBeCloseTo(0, 2);
        expect(bent[4]?.[0]).toBeCloseTo(-1, 1);
        expect(bent[4]?.[1]).toBeCloseTo(1.1, 1);
        expect(positions(geometry)).toEqual(positions(bar()));
    });

    it('should wait for a geometry without positions, then skin the one that comes', () => {
        // Arrange: the skin reaches the mesh before its geometry
        const skin = new MeshSkin();
        const empty = new BufferGeometry();
        const geometry = bar();

        // Act
        skin.set(empty, SKIN, { upper: [0, 0, 90] }, undefined);
        skin.set(geometry, SKIN, { upper: [0, 0, 90] }, undefined);

        // Assert: nothing was drawn on the empty geometry; the bar is bent
        expect(empty.getAttribute('position')).toBeUndefined();
        expect(positions(geometry)[4]?.[0]).toBeCloseTo(-1, 1);
    });

    it('should carry a child with its parent', () => {
        // Arrange
        const geometry = bar();
        const skin = new MeshSkin();

        // Act: the lower bone turns half a turn about z at the origin
        skin.set(geometry, SKIN, { lower: [0, 0, 180] }, undefined);

        // Assert: the top (0, 2, 0) goes to (0, -2, 0)
        expect(positions(geometry)[4]?.[1]).toBeCloseTo(-2, 3);
    });

    it('should lag a spring bone behind a new pose and swing it to rest', () => {
        // Arrange
        const geometry = bar();
        const skin = new MeshSkin();
        skin.set(geometry, SKIN, {}, { upper: { stiffness: 100, damping: 10 } });

        // Act: the lower bone turns; the upper one is a spring
        skin.set(geometry, SKIN, { lower: [0, 0, 90] }, { upper: { stiffness: 100, damping: 10 } });
        const lagging = positions(geometry)[4]!;
        let frames = 0;
        while (skin.step(1 / 60) && frames < 2000) frames += 1;
        const rested = positions(geometry)[4]!;

        // Assert: posed rigidly the top would be at (-2, 0, 0); the spring first keeps it where it was, then gets there
        expect(lagging[0]).toBeGreaterThan(-1.5);
        expect(skin.swinging).toBe(false);
        expect(rested[0]).toBeCloseTo(-2, 1);
        expect(rested[1]).toBeCloseTo(0.1, 1);
        expect(frames).toBeGreaterThan(5);
    });
});

describe('MeshSkin springs (V7 review)', () => {
    it('should stay finite with the stiffest spring through slow frames', () => {
        // Arrange
        const geometry = bar();
        const skin = new MeshSkin();
        const springs = { upper: { stiffness: 1_000_000, damping: 0.1 } };
        skin.set(geometry, SKIN, {}, springs);

        // Act: the pose changes, then two hundred frames of the longest step
        skin.set(geometry, SKIN, { lower: [0, 0, 90] }, springs);
        for (let frame = 0; frame < 200; frame += 1) skin.step(0.05);

        // Assert
        expect(positions(geometry).flat().every((n) => Number.isFinite(n) && Math.abs(n) < 10)).toBe(true);
    });
});

describe('MeshSkin look', () => {
    /** A head on a neck: the neck from the origin up to (0, 1, 0), and a nose at (0, 1, 1) that shows where it faces */
    function head(): BufferGeometry {
        const geometry = new BufferGeometry();
        geometry.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 0, 1, 0, 0, 1, 1], 3));
        return geometry;
    }
    const NECK = { bones: { neck: { head: [0, 0, 0], tail: [0, 1, 0] } } };

    it('should turn the look bone toward the target, its pose kept under the turn', () => {
        // Arrange
        const geometry = head();
        const skin = new MeshSkin();
        skin.set(geometry, NECK, {}, undefined, { bone: 'neck' });

        // Act: the target is 30 degrees to the left (+x) of the front, level with the origin
        const drawn = skin.aim(new Vector3(Math.sin(Math.PI / 6), 0, Math.cos(Math.PI / 6)));

        // Assert: the nose turns 30 degrees about y
        expect(drawn).toBe(true);
        const nose = positions(geometry)[2]!;
        expect(nose[0]).toBeCloseTo(0.5, 3);
        expect(nose[1]).toBeCloseTo(1, 3);
        expect(nose[2]).toBeCloseTo(Math.cos(Math.PI / 6), 3);
    });

    it('should turn at most `most` degrees each way, and draw nothing for a target that has not moved', () => {
        // Arrange
        const geometry = head();
        const skin = new MeshSkin();
        skin.set(geometry, NECK, {}, undefined, { bone: 'neck', most: 45 });

        // Act: the target is straight to the side, then the same again
        skin.aim(new Vector3(5, 0, 0));
        const again = skin.aim(new Vector3(5, 0, 0));

        // Assert
        const nose = positions(geometry)[2]!;
        expect(nose[0]).toBeCloseTo(Math.SQRT1_2, 3);
        expect(nose[2]).toBeCloseTo(Math.SQRT1_2, 3);
        expect(again).toBe(false);
    });

    it('should look down at a target below, and not at all without a look or for a bone the skin does not have', () => {
        // Arrange
        const below = head();
        const plain = head();
        const stray = head();
        const skins = [new MeshSkin(), new MeshSkin(), new MeshSkin()];
        skins[0]!.set(below, NECK, {}, undefined, { bone: 'neck' });
        skins[1]!.set(plain, NECK, {}, undefined);
        skins[2]!.set(stray, NECK, {}, undefined, { bone: 'tail' });

        // Act: the target is 45 degrees below the front
        const drawn = skins.map((skin) => skin.aim(new Vector3(0, -1, 1)));

        // Assert: the nose dips 45 degrees about the neck's foot, from (0, 1, 1) to (0, 0, 1.414); the others stay at rest
        expect(drawn).toEqual([true, false, false]);
        expect(positions(below)[2]![1]).toBeCloseTo(0, 3);
        expect(positions(below)[2]![2]).toBeCloseTo(Math.SQRT2, 3);
        expect(positions(plain)[2]).toEqual([0, 1, 1]);
        expect(positions(stray)[2]).toEqual([0, 1, 1]);
    });

    it('should read a look with a bone, keeping most between 0 and 180', () => {
        // Act & Assert
        expect(readLook({ bone: 'neck' })).toEqual({ bone: 'neck', most: LOOK_MOST });
        expect(readLook({ bone: 'neck', most: 400 })).toEqual({ bone: 'neck', most: 180 });
        expect(readLook({ most: 30 })).toBeUndefined();
        expect(readLook(null)).toBeUndefined();
    });
});
