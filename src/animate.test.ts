import { Euler, MathUtils, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { BOB_HEIGHT, DEFAULT_ANIMATION_DURATION, MAX_ANIMATION_BLEND, PULSE_GROWTH, animatedProperties3d, blendProperties3d, createAnimations3d, readAnimation3d } from './animate.js';
import type { Animations3d } from './animate.js';
import { createScheduler } from './scheduler.js';
import type { Scheduler } from './scheduler.js';
import type { JsonValue, Node3dKind, Scene3dTree } from './tree.js';

const ROOT = '$.app.children';

const node = (kind: Node3dKind, key: string, properties: Record<string, JsonValue>, children: Scene3dTree[] = []): Scene3dTree => ({
    kind,
    key,
    path: `${ROOT}.${key}`,
    properties,
    children
});

/** Animations on a scheduler with a fake clock: `tick(ms)` moves the clock and runs the frame that was asked for */
function fakeAnimations(): { animations: Animations3d; scheduler: Scheduler; tick(ms: number): void; requested(): number; waiting(): boolean } {
    let time = 0;
    let pending: (() => void) | undefined;
    let requests = 0;
    const scheduler = createScheduler({
        now: () => time,
        requestFrame(callback) {
            requests += 1;
            pending = callback;
            return requests;
        },
        cancelFrame() {
            pending = undefined;
        },
        onFrame: () => undefined
    });
    return {
        animations: createAnimations3d(scheduler),
        scheduler,
        tick(ms) {
            time += ms;
            const run = pending;
            pending = undefined;
            run?.();
        },
        requested: () => requests,
        waiting: () => pending !== undefined
    };
}

const spinner = (animate: JsonValue = { name: 'spin' }, properties: Record<string, JsonValue> = {}): Scene3dTree => node('mesh', 'box', { geometry: { kind: 'box' }, animate, ...properties });

const propertyOf = (tree: readonly Scene3dTree[], name: string): JsonValue | undefined => tree[0]?.properties[name];

describe('readAnimation3d', () => {
    it('should read the name and the defaults of the 2D animate', () => {
        // Act
        const animation = readAnimation3d({ name: 'bob' });

        // Assert
        expect(animation).toEqual({ name: 'bob', duration: DEFAULT_ANIMATION_DURATION, loop: true, delay: 0, blend: 0 });
    });

    it('should refuse an unknown name, a 2D-only name and a value that is not an object', () => {
        // Act
        const results = [readAnimation3d({ name: 'wobble' }), readAnimation3d({ name: 'fade' }), readAnimation3d('spin'), readAnimation3d(null)];

        // Assert
        expect(results).toEqual([undefined, undefined, undefined, undefined]);
    });
});

describe('animatedProperties3d', () => {
    it('should turn spin about the y axis over the node rotation, a full turn over a cycle', () => {
        // Arrange
        const tree = node('mesh', 'box', { rotation: [10, 20, 30] });
        const animation = readAnimation3d({ name: 'spin' })!;

        // Act
        const quarter = animatedProperties3d(tree, animation, 0.25);

        // Assert
        expect(quarter).toEqual({ rotation: [10, 110, 30] });
    });

    it('should lift bob by BOB_HEIGHT at the middle of a cycle and rest at its ends, from the light default position', () => {
        // Arrange
        const animation = readAnimation3d({ name: 'bob' })!;

        // Act
        const middle = animatedProperties3d(node('mesh', 'box', { position: [1, 2, 3] }), animation, 0.5);
        const end = animatedProperties3d(node('mesh', 'box', { position: [1, 2, 3] }), animation, 0);
        const light = animatedProperties3d(node('light', 'sun', {}), animation, 0.5);

        // Assert
        expect(middle).toEqual({ position: [1, 2 + BOB_HEIGHT, 3] });
        expect(end).toEqual({ position: [1, 2, 3] });
        expect(light).toEqual({ position: [5, 10 + BOB_HEIGHT, 5] });
    });

    it('should grow pulse by PULSE_GROWTH of the node scale at the middle of a cycle', () => {
        // Arrange
        const animation = readAnimation3d({ name: 'pulse' })!;

        // Act
        const middle = animatedProperties3d(node('mesh', 'box', { scale: [2, 1, 1] }), animation, 0.5);

        // Assert
        expect(middle.scale).toEqual([2 * (1 + PULSE_GROWTH), 1 + PULSE_GROWTH, 1 + PULSE_GROWTH]);
    });
});

describe('createAnimations3d', () => {
    it('should play spin frame by frame with a fake clock, from the resting values in the first frame', () => {
        // Arrange
        const { animations, tick } = fakeAnimations();

        // Act
        const first = animations.follow([spinner()]);
        tick(0);
        const start = animations.decorate([spinner()]);
        tick(250);
        const quarter = animations.decorate([spinner()]);

        // Assert
        expect(propertyOf(first, 'rotation')).toBeUndefined();
        expect(propertyOf(start, 'rotation')).toEqual([0, 0, 0]);
        expect(propertyOf(quarter, 'rotation')).toEqual([0, 90, 0]);
        expect(animations.playing).toBe(1);
    });

    it('should ask for no frame when no node animates, and stop asking when the animate goes', () => {
        // Arrange
        const { animations, tick, requested, waiting } = fakeAnimations();

        // Act
        animations.follow([node('mesh', 'box', { geometry: { kind: 'box' } })]);
        const atRest = requested();
        animations.follow([spinner()]);
        tick(16);
        animations.follow([node('mesh', 'box', { geometry: { kind: 'box' } })]);
        tick(16);

        // Assert
        expect(atRest).toBe(0);
        expect(waiting()).toBe(false);
        expect(animations.playing).toBe(0);
    });

    it('should stop asking for frames after one cycle with loop false, and rest', () => {
        // Arrange
        const { animations, tick, waiting } = fakeAnimations();
        const once = spinner({ name: 'spin', duration: 100, loop: false });

        // Act
        animations.follow([once]);
        tick(0);
        tick(50);
        const during = animations.decorate([once]);
        tick(60);

        // Assert
        expect(propertyOf(during, 'rotation')).toEqual([0, 180, 0]);
        expect(propertyOf(animations.decorate([once]), 'rotation')).toBeUndefined();
        expect(waiting()).toBe(false);
    });

    it('should rest with reduced motion and ask for no frame, and start from the beginning when it is turned off', () => {
        // Arrange
        const { animations, scheduler, tick, waiting } = fakeAnimations();
        animations.follow([spinner()]);
        tick(0);
        tick(300);

        // Act
        scheduler.setReduced(true);
        const reduced = animations.follow([spinner()]);
        const frameWhileReduced = waiting();
        scheduler.setReduced(false);
        animations.restart();
        tick(1000);
        const restarted = animations.decorate([spinner()]);
        tick(100);

        // Assert
        expect(propertyOf(reduced, 'rotation')).toBeUndefined();
        expect(frameWhileReduced).toBe(false);
        expect(propertyOf(restarted, 'rotation')).toEqual([0, 0, 0]);
        expect(propertyOf(animations.decorate([spinner()]), 'rotation')).toEqual([0, 36, 0]);
    });

    it('should not play a bob on a camera, the animate of a hidden node or a repeat3d copy, and play the repeat own animate', () => {
        // Arrange
        const { animations, tick } = fakeAnimations();
        const copy: Scene3dTree = { kind: 'mesh', key: 'r1', path: `${ROOT}.shelf.rows.r1`, properties: { animate: { name: 'spin' } }, children: [] };
        const tree = [
            node('camera', 'eye', { animate: { name: 'bob' } }),
            node('mesh', 'gone', { hidden: true, animate: { name: 'spin' } }),
            node('repeat3d', 'shelf', { animate: { name: 'pulse' } }, [copy])
        ];

        // Act
        animations.follow(tree);
        tick(0);
        tick(500);
        const drawn = animations.decorate(tree);

        // Assert
        expect(drawn[0]).toBe(tree[0]);
        expect(drawn[1]).toBe(tree[1]);
        expect(drawn[2]?.properties.scale).toEqual([1 + PULSE_GROWTH, 1 + PULSE_GROWTH, 1 + PULSE_GROWTH]);
        expect(drawn[2]?.children[0]).toBe(copy);
        expect(animations.playing).toBe(1);
    });

    it('should play an animate inside a group, giving new objects only along its path', () => {
        // Arrange
        const { animations, tick } = fakeAnimations();
        const still = node('mesh', 'still', {});
        const inner: Scene3dTree = { kind: 'mesh', key: 'inner', path: `${ROOT}.rack.children.inner`, properties: { animate: { name: 'bob', duration: 1000 } }, children: [] };
        const tree = [still, node('group3d', 'rack', {}, [inner])];

        // Act
        animations.follow(tree);
        tick(0);
        tick(500);
        const drawn = animations.decorate(tree);

        // Assert
        expect(drawn[0]).toBe(still);
        expect(drawn[1]?.children[0]?.properties.position).toEqual([0, BOB_HEIGHT, 0]);
    });
});

describe('keyframes and path', () => {
    const round = (values: JsonValue | undefined): number[] => (values as number[]).map((n) => Math.round(n * 1000) / 1000);

    it('should set each value between the keys that set it, holding the first before and the last after', () => {
        // Arrange: position at three keys, scale only at the middle one, keys given out of order
        const animation = readAnimation3d({
            name: 'keyframes',
            keys: [
                { at: 1, position: [2, 0, 0] },
                { at: 0.2, position: [0, 0, 0] },
                { at: 0.6, position: [1, 1, 0], scale: [2, 2, 2] }
            ]
        })!;
        const box = node('mesh', 'box', {});

        // Act
        const before = animatedProperties3d(box, animation, 0);
        const between = animatedProperties3d(box, animation, 0.4);
        const late = animatedProperties3d(box, animation, 0.8);

        // Assert
        expect(animation.keys?.map((key) => key.at)).toEqual([0.2, 0.6, 1]);
        expect(before).toEqual({ position: [0, 0, 0], scale: [2, 2, 2] });
        expect(round(between.position)).toEqual([0.5, 0.5, 0]);
        expect(round(late.position)).toEqual([1.5, 0.5, 0]);
        expect(late.scale).toEqual([2, 2, 2]);
    });

    it('should turn the bones of a pose bone by bone', () => {
        // Arrange
        const animation = readAnimation3d({ name: 'keyframes', keys: [{ at: 0, pose: { arm: [0, 0, 0] } }, { at: 1, pose: { arm: [0, 0, 90], leg: [10, 0, 0] } }] })!;

        // Act
        const half = animatedProperties3d(node('mesh', 'body', {}), animation, 0.5);

        // Assert
        expect(half).toEqual({ pose: { arm: [0, 0, 45], leg: [10, 0, 0] } });
    });

    it('should refuse keyframes without keys, a key with no at in 0 to 1, and a path of fewer than two points', () => {
        // Act
        const results = [
            readAnimation3d({ name: 'keyframes' }),
            readAnimation3d({ name: 'keyframes', keys: [{ at: 2, position: [0, 0, 0] }] }),
            readAnimation3d({ name: 'path', path: [[0, 0, 0]] }),
            readAnimation3d({ name: 'path', path: [[0, 0, 0], [1, 1]] })
        ];

        // Assert
        expect(results).toEqual([undefined, undefined, undefined, undefined]);
    });

    it('should move along a path by distance, and face +z the way it moves', () => {
        // Arrange: 1 along +x, then 3 along +z
        const animation = readAnimation3d({ name: 'path', path: [[0, 0, 0], [1, 0, 0], [1, 0, 3]], face: true })!;
        const box = node('mesh', 'box', {});

        // Act
        const first = animatedProperties3d(box, animation, 0.125);
        const second = animatedProperties3d(box, animation, 0.5);

        // Assert
        expect(round(first.position)).toEqual([0.5, 0, 0]);
        expect(round(first.rotation)).toEqual([0, 90, 0]);
        expect(round(second.position)).toEqual([1, 0, 1]);
        expect(round(second.rotation)).toEqual([0, 0, 0]);
    });

    it('should keep a node upright on a path toward -z and up a slope', () => {
        // Arrange: back along -z, then up and across
        const animation = readAnimation3d({ name: 'path', path: [[0, 0, 0], [0, 0, -2], [2, 1, -4]], face: true })!;
        const box = node('mesh', 'box', {});
        const turned = (rotation: JsonValue | undefined, vector: Vector3): number[] => {
            const [x, y, z] = (rotation as number[]).map((angle) => MathUtils.degToRad(angle));
            return round(vector.clone().applyEuler(new Euler(x, y, z, 'XYZ')).toArray() as unknown as JsonValue).map((n) => n + 0);
        };

        // Act
        const back = animatedProperties3d(box, animation, 0.2).rotation;
        const climb = animatedProperties3d(box, animation, 0.8).rotation;

        // Assert: +z points the way it moves and +y stays up, with no roll
        expect(turned(back, new Vector3(0, 0, 1))).toEqual([0, 0, -1]);
        expect(turned(back, new Vector3(0, 1, 0))).toEqual([0, 1, 0]);
        expect(turned(climb, new Vector3(0, 0, 1))).toEqual(round([2 / 3, 1 / 3, -2 / 3]));
        expect(turned(climb, new Vector3(1, 0, 0))[1]).toBeCloseTo(0, 2);
    });

    it('should pass through the points of a smooth path, and come back to the first of a closed one', () => {
        // Arrange
        const points = [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]];
        const animation = readAnimation3d({ name: 'path', path: points, smooth: true, closed: true })!;

        // Act
        const end = animatedProperties3d(node('mesh', 'box', {}), animation, 1);
        const listed = animation.path!.points.filter((_, index) => index % 12 === 0).map((point) => round(point as unknown as JsonValue));

        // Assert
        expect(round(end.position)).toEqual([0, 0, 0]);
        expect(listed).toEqual([...points, [0, 0, 0]]);
    });

    it('should play keyframes and a path on a camera, its target with them', () => {
        // Arrange
        const { animations, tick } = fakeAnimations();
        const tree = [node('camera', 'eye', { position: [0, 0, 5], animate: { name: 'keyframes', duration: 1000, keys: [{ at: 0, position: [0, 0, 5], target: [0, 0, 0] }, { at: 1, position: [5, 0, 0], target: [0, 1, 0] }] } })];

        // Act
        animations.follow(tree);
        tick(0);
        tick(500);
        const drawn = animations.decorate(tree);

        // Assert
        expect(drawn[0]?.properties.position).toEqual([2.5, 0, 2.5]);
        expect(drawn[0]?.properties.target).toEqual([0, 0.5, 0]);
        expect(animations.playing).toBe(1);
    });
});

describe('keyframes over a pose (V7 review)', () => {
    it("should keep the node's own bones that the keys do not name", () => {
        // Arrange
        const animation = readAnimation3d({ name: 'keyframes', keys: [{ at: 0, pose: { leg: [0, 0, 0] } }, { at: 1, pose: { leg: [20, 0, 0] } }] })!;
        const walker = node('mesh', 'walker', { pose: { arm: [0, 0, 45], leg: [5, 0, 0] } });

        // Act
        const properties = animatedProperties3d(walker, animation, 0.5);

        // Assert
        expect(properties.pose).toEqual({ arm: [0, 0, 45], leg: [10, 0, 0] });
    });
});

describe('blend between animations', () => {
    /** A clip that holds the leg at `leg` degrees (and the mesh `lift` up) all cycle, with `blend` */
    const hold = (leg: number, blend: number, lift?: number, loop = true, duration = 400): JsonValue => {
        const key = (at: number): JsonValue => ({ at, pose: { leg: [leg, 0, 0] }, ...(lift !== undefined && { position: [0, lift, 0] }) });
        return { name: 'keyframes', duration, loop, blend, keys: [key(0), key(1)] };
    };
    const dog = (animate: JsonValue): Scene3dTree => node('mesh', 'dog', { animate });
    const legOf = (tree: readonly Scene3dTree[]): number => ((propertyOf(tree, 'pose') as Record<string, number[]>).leg ?? [])[0]!;

    it('should ease from where the animation it replaces had the node into the new one over blend, then play it alone', () => {
        // Arrange: a walk that holds the leg at 40 and lifts the mesh 0.1
        const { animations, tick } = fakeAnimations();
        animations.follow([dog(hold(40, 0, 0.1))]);
        tick(0);
        tick(100);

        // Act: a stand with the leg at 0 and no lift replaces it, blending over 200 ms
        animations.follow([dog(hold(0, 200))]);
        tick(0);
        const start = animations.decorate([dog(hold(0, 200))]);
        tick(100);
        const half = animations.decorate([dog(hold(0, 200))]);
        tick(100);
        const done = animations.decorate([dog(hold(0, 200))]);

        // Assert: smoothstep halfway is a half; the lift eases to the node's own (none)
        expect(legOf(start)).toBe(40);
        expect(propertyOf(start, 'position')).toEqual([0, 0.1, 0]);
        expect(legOf(half)).toBeCloseTo(20);
        expect((propertyOf(half, 'position') as number[])[1]).toBeCloseTo(0.05);
        expect(legOf(done)).toBe(0);
        expect(propertyOf(done, 'position')).toBeUndefined();
    });

    it('should blend from the node own values when nothing played before, and not in an export', () => {
        // Arrange
        const { animations, tick } = fakeAnimations();

        // Act
        animations.follow([dog(hold(40, 100))]);
        tick(0);
        tick(50);
        const blended = animations.decorate([dog(hold(40, 100))]);
        const sampled = animations.sample([dog(hold(40, 100))], 50);

        // Assert
        expect(legOf(blended)).toBeCloseTo(20);
        expect(legOf(sampled)).toBe(40);
    });

    it('should keep asking for frames through a blend into an animation that already ended', () => {
        // Arrange: a 50 ms clip played once, blended into over 200 ms
        const { animations, tick, waiting } = fakeAnimations();
        animations.follow([dog(hold(40, 0))]);
        tick(0);

        // Act
        animations.follow([dog(hold(0, 200, undefined, false, 50))]);
        tick(0);
        tick(100);
        const during = waiting();
        const half = animations.decorate([dog(hold(0, 200, undefined, false, 50))]);
        tick(150);
        tick(10);

        // Assert: the ended clip rests at the node's own pose, which the blend reaches
        expect(during).toBe(true);
        expect(legOf(half)).toBeCloseTo(20);
        expect(waiting()).toBe(false);
    });

    it('should turn a rotation the short way round, through 180 and not through 0', () => {
        // Arrange
        const runner = node('group', 'runner', {});

        // Act
        const half = blendProperties3d(runner, { rotation: [0, 170, 0] }, { rotation: [0, -170, 0] }, 0.5);

        // Assert
        expect(half.rotation).toEqual([0, 180, 0]);
    });

    it('should cut a blend longer than MAX_ANIMATION_BLEND and read a negative one as none', () => {
        // Act
        const long = readAnimation3d({ name: 'spin', blend: MAX_ANIMATION_BLEND * 2 });
        const negative = readAnimation3d({ name: 'spin', blend: -5 });

        // Assert
        expect(long?.blend).toBe(MAX_ANIMATION_BLEND);
        expect(negative?.blend).toBe(0);
    });
});
