import { BufferGeometry, Float32BufferAttribute, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { BONES_PER_VERTEX, LOOK_CHAIN_MOST, LOOK_GIVE_UP, LOOK_MOST, MeshSkin, readLook, readSkin, skinWeights } from './skinning.js';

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
        expect(indices[4 * BONES_PER_VERTEX]).toBe(1);
        expect(weights[4 * BONES_PER_VERTEX]).toBeGreaterThan(0.99);
        expect([...weights.slice(0, BONES_PER_VERTEX)].reduce((sum, weight) => sum + weight, 0)).toBeCloseTo(1);
    });

    it('should give a vertex before a child bone to its parent, and share one just past the joint', () => {
        // Arrange: a body along x, and a leg hanging from it at x 0, its head at y -0.2
        const bones = readSkin({ bones: { body: { head: [-1, 0, 0], tail: [1, 0, 0] }, leg: { parent: 'body', head: [0, -0.2, 0], tail: [0, -1.2, 0] } } })!;
        // A point on the belly just above the leg's head, one at the joint, one well down the leg
        const points = [0, -0.15, 0, 0.02, -0.3, 0, 0, -0.9, 0];

        // Act
        const { indices, weights } = skinWeights(points, bones);
        const legWeight = (vertex: number): number => Array.from({ length: BONES_PER_VERTEX }, (_, slot) => vertex * BONES_PER_VERTEX + slot).reduce((sum, at) => sum + (indices[at] === 1 && weights[at]! > 0 ? weights[at]! : 0), 0);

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
        skin.settle();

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

        // Act: the target is 60 degrees to the side, then the same again
        const target = new Vector3(Math.sin(Math.PI / 3), 0, Math.cos(Math.PI / 3)).multiplyScalar(5);
        skin.aim(target);
        skin.settle();
        const again = skin.aim(target.clone());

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
        for (const skin of skins) skin.settle();

        // Assert: the nose dips 45 degrees about the neck's foot, from (0, 1, 1) to (0, 0, 1.414); the others stay at rest
        expect(drawn).toEqual([true, false, false]);
        expect(positions(below)[2]![1]).toBeCloseTo(0, 3);
        expect(positions(below)[2]![2]).toBeCloseTo(Math.SQRT2, 3);
        expect(positions(plain)[2]).toEqual([0, 1, 1]);
        expect(positions(stray)[2]).toEqual([0, 1, 1]);
    });

    it('should ease toward the target over frames without overshooting, swinging until it is there', () => {
        // Arrange
        const geometry = head();
        const skin = new MeshSkin();
        skin.set(geometry, NECK, {}, undefined, { bone: 'neck' });

        // Act: the target is 30 degrees to the left; frames of 1/60 s for two seconds
        skin.aim(new Vector3(Math.sin(Math.PI / 6), 0, Math.cos(Math.PI / 6)));
        const first = positions(geometry)[2]![0]!;
        const xs: number[] = [];
        for (let frame = 0; frame < 120 && skin.swinging; frame += 1) {
            skin.step(1 / 60);
            xs.push(positions(geometry)[2]![0]!);
        }

        // Assert: it starts at the front, turns a little in the first frame, never past 30 degrees, and comes to rest there
        expect(first).toBeCloseTo(0, 5);
        expect(xs[0]!).toBeGreaterThan(0);
        expect(xs[0]!).toBeLessThan(0.1);
        expect(Math.max(...xs)).toBeLessThanOrEqual(0.5 + 1e-6);
        expect(xs.at(-1)!).toBeCloseTo(0.5, 3);
        expect(skin.swinging).toBe(false);
    });

    it('should turn back to the front for a target behind, past most by more than LOOK_GIVE_UP, until it is within most again', () => {
        // Arrange
        const geometry = head();
        const skin = new MeshSkin();
        skin.set(geometry, NECK, {}, undefined, { bone: 'neck', most: 60 });
        const at = (degrees: number): Vector3 => new Vector3(Math.sin((degrees * Math.PI) / 180), 0, Math.cos((degrees * Math.PI) / 180));
        const nose = (): number => positions(geometry)[2]![0]!;

        // Act: 70 degrees (held at 60), 100 (given up), 75 (still given up), 50 (looked at again)
        const seen = [70, 100, 75, 50].map((degrees) => {
            skin.aim(at(degrees));
            skin.settle();
            return nose();
        });

        // Assert
        expect(seen[0]).toBeCloseTo(Math.sin(Math.PI / 3), 3);
        expect(seen[1]).toBeCloseTo(0, 5);
        expect(seen[2]).toBeCloseTo(0, 5);
        expect(seen[3]).toBeCloseTo(Math.sin((50 * Math.PI) / 180), 3);
        expect(LOOK_GIVE_UP).toBe(25);
    });

    it('should spread the turn over a chain, the look bone turning most, and face the target at the end of it', () => {
        // Arrange: a neck from the origin to (0, 1, 0) and a head on it to (0, 1, 1); a nose at the head's tail
        const geometry = new BufferGeometry();
        geometry.setAttribute('position', new Float32BufferAttribute([0, 0.5, 0, 0, 1, 0.5, 0, 1, 1], 3));
        const skin = new MeshSkin();
        const bones = { bones: { neck: { head: [0, 0, 0], tail: [0, 1, 0] }, head: { parent: 'neck', head: [0, 1, 0], tail: [0, 1, 1] } } };
        skin.set(geometry, bones, {}, undefined, { bone: 'head', most: 90, chain: 2 });

        // Act: the target is far to the side at 60 degrees
        skin.aim(new Vector3(Math.sin(Math.PI / 3), 0, Math.cos(Math.PI / 3)).multiplyScalar(100));
        skin.settle();

        // Assert: the neck turns a third (20 degrees) and the head the rest, so the head bone faces 60 degrees
        const neck = skin.boneMatrix('neck')!;
        const headMatrix = skin.boneMatrix('head')!;
        const facing = (matrix: typeof neck): number => {
            const forward = new Vector3(0, 0, 1).transformDirection(matrix);
            return (Math.atan2(forward.x, forward.z) * 180) / Math.PI;
        };
        expect(facing(neck)).toBeCloseTo(20, 1);
        expect(facing(headMatrix)).toBeCloseTo(60, 1);
        expect(readLook({ bone: 'head', chain: 9 })?.chain).toBe(LOOK_CHAIN_MOST);
    });

    it('should read a look with a bone, keeping most between 0 and 180 and chain 1 by default', () => {
        // Act & Assert
        expect(readLook({ bone: 'neck' })).toEqual({ bone: 'neck', most: LOOK_MOST, chain: 1 });
        expect(readLook({ bone: 'neck', most: 400, chain: 0 })).toEqual({ bone: 'neck', most: 180, chain: 1 });
        expect(readLook({ most: 30 })).toBeUndefined();
        expect(readLook(null)).toBeUndefined();
    });
});
