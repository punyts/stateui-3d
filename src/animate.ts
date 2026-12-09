import type { FrameTask, Scheduler } from './scheduler.js';
import type { JsonValue, Scene3dTree } from './tree.js';

/**
 * The named animations of a 3D node's `animate` (G3.9b of the graphics epic 3), the 3D twin of the component library's
 * 2D `animate.ts` (G1.8b): played by the renderer on the scene's scheduler and never written to the store. The
 * `motion3d` partial of `@punyts/stateui-components` lists the same names, so any other is `SUI-STATE-INVALID` there.
 * Pure: it touches no three.js object, so it runs in Node with a fake clock; the scene draws the tree it gives
 */
export const ANIMATION3D_NAMES = ['spin', 'bob', 'pulse', 'keyframes', 'path'] as const;

export type Animation3dName = (typeof ANIMATION3D_NAMES)[number];

/** The length of one cycle in milliseconds when `animate` gives no `duration` (as in 2D) */
export const DEFAULT_ANIMATION_DURATION = 1000;

/** How far `pulse` grows a node at the middle of a cycle (a factor of the node's own `scale`, as the 2D `pulse`) */
export const PULSE_GROWTH = 0.15;

/** How high `bob` lifts a node at the middle of a cycle, in scene units along its parent's y axis */
export const BOB_HEIGHT = 0.25;

/** The kinds whose `animate` plays; a camera plays only `keyframes` and `path` (they move it and its `target`) */
const ANIMATED_KINDS: ReadonlySet<Scene3dTree['kind']> = new Set(['light', 'mesh', 'model', 'group3d', 'repeat3d', 'label3d', 'camera']);

/** The animations a camera plays */
const CAMERA_ANIMATIONS: ReadonlySet<Animation3dName> = new Set(['keyframes', 'path']);

/** The values a key of `keyframes` sets: vectors in the node's parent space, `rotation` in degrees */
export const KEYFRAME_VECTORS = ['position', 'rotation', 'scale', 'target'] as const;

type KeyVector = (typeof KEYFRAME_VECTORS)[number];

/** At most this many keys in `keyframes`, and points in a `path` */
export const MAX_ANIMATION_KEYS = 256;

/** The longest `blend` in milliseconds; a longer one is cut to it */
export const MAX_ANIMATION_BLEND = 5000;

/** At most this many `layers` on a node */
export const MAX_ANIMATION_LAYERS = 4;

/** A marker's name: a letter, then letters, digits, `-` or `_`, at most 40 */
const MARKER_NAME = /^[A-Za-z][\w-]{0,39}$/;

/** The points a `smooth` path is drawn through between two of its points */
const SMOOTH_STEPS = 12;

type Vec3 = readonly [number, number, number];

/** One key of `keyframes`: where in the cycle (0 to 1) and the values the node has there */
export interface Keyframe3d {
    readonly at: number;
    readonly values: Partial<Record<KeyVector, Vec3>>;
    /** A skinned mesh's bone rotations in degrees at this key */
    readonly pose?: Readonly<Record<string, Vec3>>;
    /** The marker the node raises each time the animation passes this key */
    readonly event?: string;
}

/** The position of a light whose node sets none (the `light` shape's default, as `scene.ts` draws it) */
const LIGHT_POSITION: readonly number[] = [5, 10, 5];

/** A node's `animate`, read and checked */
export interface Animation3d {
    readonly name: Animation3dName;
    /** One cycle in milliseconds */
    readonly duration: number;
    /** True (the default) to repeat the cycle until the node loses its `animate`; false to play it once and rest */
    readonly loop: boolean;
    /** Milliseconds before the first cycle starts, during which the node rests */
    readonly delay: number;
    /** Milliseconds over which the node eases from where it was into this animation when it replaces another (0: at once) */
    readonly blend: number;
    /** `keyframes`: its keys in the order of `at` */
    readonly keys?: readonly Keyframe3d[];
    /** `path`: the points it moves through (with `smooth`, the curve through them), and the length to each */
    readonly path?: { readonly points: readonly Vec3[]; readonly lengths: readonly number[] };
    /** `path`: turn the node's +z (a camera's view) along the way it moves */
    readonly face?: boolean;
}

const isRecord = (value: JsonValue | undefined): value is Record<string, JsonValue> => value !== null && typeof value === 'object' && !Array.isArray(value);

const nonNegative = (value: JsonValue | undefined, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback);

const isVector3 = (value: JsonValue | undefined): value is number[] =>
    Array.isArray(value) && value.length === 3 && value.every((n) => typeof n === 'number' && Number.isFinite(n));

/** The keys of `keyframes`: each with an `at` from 0 to 1, in its order; a value or bone that is not a vector is left out */
function readKeys(value: JsonValue | undefined): Keyframe3d[] | undefined {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ANIMATION_KEYS) return undefined;
    const keys: Keyframe3d[] = [];
    for (const key of value) {
        if (!isRecord(key) || typeof key.at !== 'number' || !(key.at >= 0 && key.at <= 1)) return undefined;
        const values: Partial<Record<KeyVector, Vec3>> = {};
        for (const name of KEYFRAME_VECTORS) if (isVector3(key[name])) values[name] = key[name] as unknown as Vec3;
        const pose = isRecord(key.pose) ? Object.fromEntries(Object.entries(key.pose).filter(([, angles]) => isVector3(angles))) : undefined;
        const event = typeof key.event === 'string' && MARKER_NAME.test(key.event) ? key.event : undefined;
        keys.push({ at: key.at, values, ...(pose !== undefined && { pose: pose as unknown as Record<string, Vec3> }), ...(event !== undefined && { event }) });
    }
    return keys.sort((a, b) => a.at - b.at);
}

/** A point of a uniform Catmull-Rom curve between `b` and `c` at `t` */
const catmullRom = (a: Vec3, b: Vec3, c: Vec3, d: Vec3, t: number): Vec3 =>
    [0, 1, 2].map((k) => {
        const [p0, p1, p2, p3] = [a[k]!, b[k]!, c[k]!, d[k]!];
        return 0.5 * (2 * p1 + (p2 - p0) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (3 * p1 - p0 - 3 * p2 + p3) * t * t * t);
    }) as unknown as Vec3;

/** The points of a `path` (with `smooth`, the curve through them; `closed` back to the first) and the length to each */
function readPath(value: JsonValue | undefined, smooth: boolean, closed: boolean): Animation3d['path'] {
    if (!Array.isArray(value) || value.length < 2 || value.length > MAX_ANIMATION_KEYS || !value.every(isVector3)) return undefined;
    const given = value as unknown as Vec3[];
    const ring = closed ? [...given, given[0]!] : given;
    const at = (index: number): Vec3 => (closed ? given[(index + given.length) % given.length]! : given[Math.max(0, Math.min(given.length - 1, index))]!);
    const points: Vec3[] = smooth ? [] : ring;
    if (smooth) {
        for (let index = 0; index < ring.length - 1; index += 1)
            for (let step = 0; step < SMOOTH_STEPS; step += 1) points.push(catmullRom(at(index - 1), at(index), at(index + 1), at(index + 2), step / SMOOTH_STEPS));
        points.push(ring[ring.length - 1]!);
    }
    const lengths = [0];
    for (let index = 1; index < points.length; index += 1) lengths.push(lengths[index - 1]! + Math.hypot(...[0, 1, 2].map((k) => points[index]![k]! - points[index - 1]![k]!)));
    return { points, lengths };
}

/**
 * The animation of an `animate` value; undefined when there is none, its name is not one of `ANIMATION3D_NAMES`, or
 * `keyframes` has no well-formed `keys` (or `path` no `path` of two points or more)
 */
export function readAnimation3d(value: JsonValue | undefined): Animation3d | undefined {
    if (!isRecord(value)) return undefined;
    const name = value.name;
    if (typeof name !== 'string' || !(ANIMATION3D_NAMES as readonly string[]).includes(name)) return undefined;
    const base = {
        name: name as Animation3dName,
        duration: nonNegative(value.duration, DEFAULT_ANIMATION_DURATION),
        loop: value.loop !== false,
        delay: nonNegative(value.delay, 0),
        blend: Math.min(MAX_ANIMATION_BLEND, nonNegative(value.blend, 0))
    };
    if (name === 'keyframes') {
        const keys = readKeys(value.keys);
        return keys === undefined ? undefined : { ...base, keys };
    }
    if (name === 'path') {
        const path = readPath(value.path, value.smooth === true, value.closed === true);
        return path === undefined ? undefined : { ...base, path, face: value.face === true };
    }
    return base;
}

/** One of a node's `layers`: an animation played over its `animate`, on some bones only, at a weight */
export interface Layer3d extends Animation3d {
    /** The bones of `pose` it moves; all it keys when left out */
    readonly bones?: readonly string[];
    /** How much of it shows over the animation under it, 0 to 1 (1 by default) */
    readonly weight: number;
}

/**
 * The `layers` of a node: by name, each an animation as `animate` takes with `bones` and `weight`; at most
 * `MAX_ANIMATION_LAYERS`, the rest and any that does not read left out
 */
export function readLayers3d(value: JsonValue | undefined): Map<string, Layer3d> {
    const layers = new Map<string, Layer3d>();
    if (!isRecord(value)) return layers;
    for (const [name, given] of Object.entries(value)) {
        if (layers.size >= MAX_ANIMATION_LAYERS) break;
        const animation = readAnimation3d(given);
        if (animation === undefined || !isRecord(given)) continue;
        const bones = Array.isArray(given.bones) ? given.bones.filter((bone): bone is string => typeof bone === 'string') : undefined;
        const weight = typeof given.weight === 'number' && Number.isFinite(given.weight) ? Math.max(0, Math.min(1, given.weight)) : 1;
        layers.set(name, { ...animation, ...(bones !== undefined && { bones }), weight });
    }
    return layers;
}

const mix = (a: Vec3, b: Vec3, t: number): number[] => [0, 1, 2].map((k) => a[k]! + (b[k]! - a[k]!) * t);

/** The value between the keys that set it at `p`: the first key's before it, the last's after it */
function sample(keys: readonly { at: number; value: Vec3 }[], p: number): number[] | undefined {
    if (keys.length === 0) return undefined;
    const after = keys.findIndex((key) => key.at >= p);
    if (after === -1) return [...keys[keys.length - 1]!.value];
    if (after === 0) return [...keys[0]!.value];
    const a = keys[after - 1]!;
    const b = keys[after]!;
    return mix(a.value, b.value, b.at === a.at ? 1 : (p - a.at) / (b.at - a.at));
}

/** The values of `keyframes` at `p`: each vector and bone between the keys that set it, a pose over the node's own */
function keyframeProperties(node: Scene3dTree, keys: readonly Keyframe3d[], p: number): Record<string, JsonValue> {
    const properties: Record<string, JsonValue> = {};
    for (const name of KEYFRAME_VECTORS) {
        const value = sample(keys.flatMap((key) => (key.values[name] === undefined ? [] : [{ at: key.at, value: key.values[name]! }])), p);
        if (value !== undefined) properties[name] = value;
    }
    const bones = new Set(keys.flatMap((key) => Object.keys(key.pose ?? {})));
    if (bones.size > 0)
        properties.pose = {
            ...(isRecord(node.properties['pose']) ? node.properties['pose'] : {}),
            ...Object.fromEntries(
            [...bones].map((bone) => [bone, sample(keys.flatMap((key) => (key.pose?.[bone] === undefined ? [] : [{ at: key.at, value: key.pose[bone]! }])), p)!])
            )
        };
    return properties;
}

/**
 * Where a `path` has the node at `p`, by distance along it, and with `face` the rotation in degrees (XYZ) that turns
 * its +z along the way it moves and keeps it upright (a camera: its `target` one unit ahead)
 */
function pathProperties(node: Scene3dTree, path: NonNullable<Animation3d['path']>, face: boolean, p: number): Record<string, JsonValue> {
    const { points, lengths } = path;
    const total = lengths[lengths.length - 1]!;
    const distance = total * p;
    let index = 1;
    while (index < points.length - 1 && lengths[index]! < distance) index += 1;
    const from = points[index - 1]!;
    const to = points[index]!;
    const span = lengths[index]! - lengths[index - 1]!;
    const position = mix(from, to, span === 0 ? 0 : (distance - lengths[index - 1]!) / span);
    if (!face) return { position };
    const delta = [0, 1, 2].map((k) => to[k]! - from[k]!);
    const length = Math.hypot(...delta) || 1;
    const [dx, dy, dz] = delta.map((d) => d / length) as [number, number, number];
    if (node.kind === 'camera') return { position, target: [position[0]! + dx, position[1]! + dy, position[2]! + dz] };
    // The turn Ry(yaw) Rx(pitch), which keeps the node upright, as XYZ angles: without the z angle a node moving
    // toward -z would be turned over
    const degrees = 180 / Math.PI;
    return { position, rotation: [Math.atan2(-dy, dz) * degrees + 0, Math.asin(Math.max(-1, Math.min(1, dx))) * degrees + 0, Math.atan2(dx * dy, dz) * degrees + 0] };
}

/**
 * The properties an animation gives a node at progress `p` of a cycle (0 to 1), over the node's own values: `spin`
 * turns `rotation` a full turn about the node's y axis, `bob` lifts `position` by `BOB_HEIGHT` and back, and `pulse`
 * grows `scale` by `PULSE_GROWTH` and back. Each is at the node's resting values at 0 and 1. `keyframes` sets each value its keys
 * set, between the keys around `p` (`pose` bone by bone); `path` moves `position` along its points by distance
 */
export function animatedProperties3d(node: Scene3dTree, animation: Animation3d, p: number): Record<string, JsonValue> {
    const wave = Math.sin(Math.PI * p);
    switch (animation.name) {
        case 'spin': {
            const [x, y, z] = isVector3(node.properties.rotation) ? node.properties.rotation : [0, 0, 0];
            return { rotation: [x!, y! + 360 * p, z!] };
        }
        case 'bob': {
            const position = node.properties.position;
            const [x, y, z] = isVector3(position) ? position : node.kind === 'light' ? LIGHT_POSITION : [0, 0, 0];
            return { position: [x!, y! + BOB_HEIGHT * wave, z!] };
        }
        case 'pulse': {
            const factor = 1 + PULSE_GROWTH * wave;
            const scale = isVector3(node.properties.scale) ? node.properties.scale : [1, 1, 1];
            return { scale: scale.map((part) => part * factor) };
        }
        case 'keyframes':
            return keyframeProperties(node, animation.keys ?? [], p);
        case 'path':
            return animation.path === undefined ? {} : pathProperties(node, animation.path, animation.face === true, p);
    }
}

/** The values a blend eases, and what a node has for one it does not set */
const BLENDED: Readonly<Record<string, readonly number[]>> = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], target: [0, 0, 0] };

/**
 * The values of `to` eased from `from` by `t` (0 to 1): each of `position`, `rotation` (the short way round), `scale` and `target` and each
 * bone of `pose`, a value one side lacks taken from the node's own (its rest) or the default. Pure
 */
export function blendProperties3d(
    node: Scene3dTree,
    from: Readonly<Record<string, JsonValue>>,
    to: Readonly<Record<string, JsonValue>>,
    t: number
): Record<string, JsonValue> {
    const own = (name: string): readonly number[] => (isVector3(node.properties[name]) ? (node.properties[name] as number[]) : BLENDED[name]!);
    const out: Record<string, JsonValue> = { ...to };
    for (const name of Object.keys(BLENDED)) {
        const [hasFrom, hasTo] = [isVector3(from[name]), isVector3(to[name])];
        if (!hasFrom && !hasTo) continue;
        if (name === 'target' && !(hasFrom && hasTo)) continue;
        const a = hasFrom ? (from[name] as number[]) : own(name);
        const b = hasTo ? (to[name] as number[]) : own(name);
        // An angle turns the short way: from 170 to -170 is 20 degrees, not 340
        const delta = (k: number): number => (name === 'rotation' ? ((((b[k]! - a[k]!) % 360) + 540) % 360) - 180 : b[k]! - a[k]!);
        out[name] = [0, 1, 2].map((k) => a[k]! + delta(k) * t);
    }
    if (isRecord(from.pose) || isRecord(to.pose)) {
        const rest = isRecord(node.properties.pose) ? node.properties.pose : {};
        const a = isRecord(from.pose) ? from.pose : rest;
        const b = isRecord(to.pose) ? to.pose : rest;
        const bone = (pose: Record<string, JsonValue>, name: string): readonly number[] =>
            isVector3(pose[name]) ? (pose[name] as number[]) : isVector3(rest[name]) ? (rest[name] as number[]) : [0, 0, 0];
        out.pose = Object.fromEntries(
            [...new Set([...Object.keys(a), ...Object.keys(b)])].map((name) => {
                const [x, y] = [bone(a, name), bone(b, name)];
                return [name, [0, 1, 2].map((k) => x[k]! + (y[k]! - x[k]!) * t)];
            })
        );
    }
    return out;
}

/**
 * The values of a node under `layer` at progress `p` over `base` (the node's values under its own animation), at
 * weight `w`: each vector the layer sets eased from the base's by `w` (rotation the short way), and each bone it moves
 * (its `bones`, or those its keys name) the same. Pure
 */
export function layerProperties3d(node: Scene3dTree, base: Readonly<Record<string, JsonValue>>, layer: Layer3d, p: number, w: number): Record<string, JsonValue> {
    const under = { ...node, properties: base };
    const over = animatedProperties3d(under, layer, p);
    const { pose, ...vectors } = over;
    const blended = blendProperties3d(under, base, vectors, w);
    const out: Record<string, JsonValue> = { ...base, ...blended };
    if (isRecord(pose)) {
        const bones = layer.bones ?? [...new Set((layer.keys ?? []).flatMap((key) => Object.keys(key.pose ?? {})))];
        const rest = isRecord(base.pose) ? base.pose : {};
        const moved = Object.fromEntries(bones.filter((bone) => isVector3(pose[bone])).map((bone) => [bone, pose[bone]!]));
        out.pose = { ...rest, ...(blendProperties3d(under, { pose: rest }, { pose: moved }, w).pose as Record<string, JsonValue>) };
    }
    return out;
}

/** A node's event from its animation: a key's `marker`, or where it was when its moving animation was replaced, removed or ended */
export type Animation3dEvent =
    | { readonly name: 'marker'; readonly marker: string; readonly at: number }
    | { readonly name: 'settle'; readonly reason: 'replaced' | 'removed' | 'ended'; readonly values: Readonly<Record<string, JsonValue>> };

/** The animations of a scene's nodes */
export interface Animations3d {
    /**
     * Takes the tree of an update: a node that gains `animate`, or whose `animate` changed, starts its animation in the
     * next frame; one that lost it (or is hidden or gone) stops. Gives the tree with each animation where it is now (the
     * resting tree while motion is reduced or nothing animates)
     */
    follow(tree: readonly Scene3dTree[]): readonly Scene3dTree[];
    /** The tree with each animation where it is now; the same tree when none plays or motion is reduced */
    decorate(tree: readonly Scene3dTree[]): readonly Scene3dTree[];
    /** Starts every animation again from its beginning (reduced motion turned off) */
    restart(): void;
    /** The tree with every followed animation where it is `elapsed` milliseconds after all of them started (an export) */
    sample(tree: readonly Scene3dTree[], elapsed: number): readonly Scene3dTree[];
    /** The milliseconds of the longest followed animation, its delay and one cycle; 0 when none is followed */
    readonly longest: number;
    /** The number of nodes whose animation plays now (not resting, not ended) */
    readonly playing: number;
    /** Stops every animation */
    dispose(): void;
}

interface Playing {
    readonly animation: Animation3d;
    /** The node as the last tree gave it */
    node: Scene3dTree;
    /** Milliseconds into the animation (after its delay) at the last frame, to find the keys passed since */
    mark?: number;
    /** A layer: its bones and weight */
    readonly layer?: Layer3d;
    /** A layer taken off: the time it started fading out over its blend */
    leaving?: number;
    readonly signature: string;
    /** The scheduler time the animation started at, set in its first frame; undefined until then */
    start: number | undefined;
    /** With a `blend`: the node's values when this animation replaced the one before, eased from over the blend */
    from?: Record<string, JsonValue> | undefined;
}

/**
 * Follows the nodes with `animate` and plays them through one frame task of the scheduler (`request`), which asks for
 * frames only while an animation plays: none when no node animates, none while motion is reduced (the scheduler runs
 * no tasks then, and every node shows its resting values), and none after an animation with `loop: false` ended. The
 * copies of a `repeat3d` (its instances, G3.6) are not followed: the repeat's own `animate` moves them all, a copy's
 * own does not play. A camera plays only `keyframes` and `path`. A node's `layers` play over its `animate`, each fading
 * in and out over its `blend`. Nothing is written to the store: the values exist only in the tree the scene draws.
 * `onEvent` is told, while motion is not reduced, each `marker` a key names as the animation passes it, and each
 * `settle` of a node whose `keyframes` or `path` is replaced, taken off or ends, with the values it had
 */
export function createAnimations3d(scheduler: Scheduler, onEvent?: (node: Scene3dTree, event: Animation3dEvent) => void): Animations3d {
    const playing = new Map<string, Playing>();
    const layers = new Map<string, Map<string, Playing>>();
    let cancel: (() => void) | undefined;
    let disposed = false;

    const smooth = (s: number): number => {
        const t = Math.max(0, Math.min(1, s));
        return t * t * (3 - 2 * t);
    };

    const everyEntry = (): Playing[] => [...playing.values(), ...[...layers.values()].flatMap((own) => [...own.values()])];

    /** True while an animation has frames left at `now` (its delay or a cycle to play, or it has not started) */
    const running = (entry: Playing, now: number): boolean =>
        entry.start === undefined ||
        entry.animation.loop ||
        now - entry.start - entry.animation.delay < entry.animation.duration ||
        (entry.from !== undefined && now - entry.start < entry.animation.blend) ||
        (entry.layer !== undefined && now - entry.start - entry.animation.delay < entry.animation.blend) ||
        entry.leaving !== undefined;

    const moves = (animation: Animation3d): boolean => animation.name === 'keyframes' || animation.name === 'path';

    /** The position, rotation and scale of a node's values, rounded, for a `settle` */
    const settled = (values: Readonly<Record<string, JsonValue>>): Record<string, JsonValue> =>
        Object.fromEntries(
            ['position', 'rotation', 'scale'].filter((name) => isVector3(values[name])).map((name) => [name, (values[name] as number[]).map((n) => Math.round(n * 1e4) / 1e4 + 0)])
        );

    /** Tells `onEvent` the markers of the keys an animation passed since its last frame, and that a moving one ended */
    const pass = (entry: Playing, now: number): void => {
        if (onEvent === undefined || entry.start === undefined || entry.leaving !== undefined) return;
        const { duration, delay, loop, keys } = entry.animation;
        const elapsed = now - entry.start - delay;
        const before = entry.mark;
        if (elapsed < 0 || duration <= 0 || (before !== undefined && before >= elapsed)) return;
        entry.mark = elapsed;
        if (!loop && before !== undefined && before >= duration) return;
        const from = before ?? -1;
        // After a long frame (a hidden tab) only the last few cycles: the latest markers, not a burst of old ones
        const last = loop ? Math.floor(elapsed / duration) : 0;
        const first = Math.max(Math.floor(Math.max(0, from) / duration), last - 3);
        for (let cycle = first; cycle <= last; cycle += 1)
            for (const key of keys ?? []) {
                const at = (cycle + key.at) * duration;
                if (key.event !== undefined && at > from && at <= elapsed) onEvent(entry.node, { name: 'marker', marker: key.event, at: key.at });
            }
        if (!loop && entry.layer === undefined && moves(entry.animation) && elapsed >= duration)
            onEvent(entry.node, { name: 'settle', reason: 'ended', values: settled({ ...entry.node.properties, ...animatedProperties3d(entry.node, entry.animation, 1) }) });
    };

    const task: FrameTask = (now) => {
        let any = false;
        for (const entry of everyEntry()) {
            entry.start ??= now;
            pass(entry, now);
            if (running(entry, now)) any = true;
        }
        for (const own of layers.values())
            for (const [name, entry] of own) if (entry.leaving !== undefined && now - entry.leaving >= entry.animation.blend) own.delete(name);
        if (!any) cancel = undefined;
        return any;
    };

    const ensureTask = (): void => {
        if (disposed || cancel !== undefined) return;
        const now = scheduler.now();
        if (everyEntry().some((entry) => running(entry, now))) cancel = scheduler.request(task);
    };

    /** Tells `onEvent` where a node was under a moving animation that is replaced or taken off */
    const settle = (entry: Playing, reason: 'replaced' | 'removed', node: Scene3dTree): void => {
        if (onEvent === undefined || scheduler.reduced || entry.start === undefined || !moves(entry.animation)) return;
        const { duration, delay, loop } = entry.animation;
        // One that ended already told where it ended
        if (!loop && scheduler.now() - entry.start - delay >= duration) {
            // An end no frame reported (frames paused): told as ended, where it ended
            if (entry.mark === undefined || entry.mark < duration)
                onEvent(entry.node, { name: 'settle', reason: 'ended', values: settled({ ...entry.node.properties, ...animatedProperties3d(entry.node, entry.animation, 1) }) });
            return;
        }
        onEvent(node, { name: 'settle', reason, values: settled(current(node, entry, scheduler.now(), true)) });
    };

    /** Follows a node's `layers`: a new or changed one starts, one taken off fades out over its blend */
    const followLayers = (node: Scene3dTree, seen: Set<string>): void => {
        const given = readLayers3d(node.properties.layers);
        const own = layers.get(node.path) ?? new Map<string, Playing>();
        if (given.size === 0 && own.size === 0) return;
        seen.add(`${node.path}\u0000layers`);
        layers.set(node.path, own);
        for (const [name, layer] of given) {
            const signature = JSON.stringify(layer);
            const before = own.get(name);
            if (before === undefined || before.signature !== signature || before.leaving !== undefined)
                own.set(name, { animation: layer, signature, start: undefined, layer, node });
            else before.node = node;
        }
        for (const [name, entry] of own) {
            if (given.has(name) || entry.leaving !== undefined) continue;
            if (entry.animation.blend <= 0 || scheduler.reduced || entry.start === undefined) own.delete(name);
            else {
                entry.leaving = scheduler.now();
                entry.node = node;
            }
        }
    };

    const collect = (nodes: readonly Scene3dTree[], seen: Set<string>): void => {
        for (const node of nodes) {
            if (node.properties.hidden === true || node.properties.visible === false) continue;
            const read = ANIMATED_KINDS.has(node.kind) ? readAnimation3d(node.properties.animate) : undefined;
            const animation = node.kind === 'camera' && read !== undefined && !CAMERA_ANIMATIONS.has(read.name) ? undefined : read;
            const before = playing.get(node.path);
            if (animation !== undefined) {
                const signature = JSON.stringify(animation);
                seen.add(node.path);
                if (before?.signature !== signature) {
                    if (before !== undefined) settle(before, 'replaced', node);
                    // A blend starts from where the node is: under the animation it had, or at its own values
                    const from = animation.blend <= 0 || scheduler.reduced ? undefined : before === undefined ? { ...node.properties } : current(node, before, scheduler.now(), true);
                    playing.set(node.path, { animation, signature, start: undefined, from, node });
                } else before.node = node;
            } else if (before !== undefined) settle(before, 'removed', node);
            if (ANIMATED_KINDS.has(node.kind) && node.kind !== 'camera') followLayers(node, seen);
            // A repeat's copies are its instances (G3.6): their own `animate` does not play
            if (node.kind !== 'repeat3d') collect(node.children, seen);
        }
    };

    /** The progress in the cycle of an animation at `now`, or undefined when the node rests */
    const progress = (entry: Playing, now: number): number | undefined => {
        if (entry.start === undefined) return undefined;
        const { duration, delay, loop } = entry.animation;
        const elapsed = now - entry.start - delay;
        if (elapsed < 0 || duration <= 0) return undefined;
        // A layer played once holds its last key until it is taken off
        if (!loop && elapsed >= duration) return entry.layer === undefined ? undefined : 1;
        return (elapsed % duration) / duration;
    };

    /** A node's values at `now` under `entry` (its own before the animation starts or after it ends), eased from `from` while blending */
    function current(node: Scene3dTree, entry: Playing, now: number, blending: boolean): Readonly<Record<string, JsonValue>> {
        const p = progress(entry, now);
        const animated = p === undefined ? node.properties : { ...node.properties, ...animatedProperties3d(node, entry.animation, p) };
        if (!blending || entry.from === undefined) return animated;
        const since = entry.start === undefined ? 0 : now - entry.start;
        if (since >= entry.animation.blend) {
            entry.from = undefined;
            return animated;
        }
        return { ...node.properties, ...blendProperties3d(node, entry.from, animated, smooth(since / entry.animation.blend)) };
    }

    /** A node's values with its layers over `base`, each at its weight, faded in from its start and out from its leaving */
    const layered = (node: Scene3dTree, base: Readonly<Record<string, JsonValue>>, now: number, blending: boolean): Readonly<Record<string, JsonValue>> => {
        const own = layers.get(node.path);
        if (own === undefined) return base;
        let values = base;
        for (const entry of own.values()) {
            const p = progress(entry, now);
            if (p === undefined || entry.layer === undefined) continue;
            const blend = entry.animation.blend;
            const fadeIn = !blending || blend <= 0 ? 1 : smooth((now - entry.start! - entry.animation.delay) / blend);
            const fadeOut = !blending || entry.leaving === undefined || blend <= 0 ? 1 : 1 - smooth((now - entry.leaving) / blend);
            values = layerProperties3d(node, values, entry.layer, p, entry.layer.weight * fadeIn * fadeOut);
        }
        return values;
    };

    const decorateNodes = (nodes: readonly Scene3dTree[], now: number, blending: boolean): readonly Scene3dTree[] => {
        let changed = false;
        const result = nodes.map((node) => {
            const entry = playing.get(node.path);
            const properties = layered(node, entry === undefined ? node.properties : current(node, entry, now, blending), now, blending);
            const children = node.children.length === 0 || node.kind === 'repeat3d' ? node.children : decorateNodes(node.children, now, blending);
            if (properties === node.properties && children === node.children) return node;
            changed = true;
            return { ...node, properties, children };
        });
        return changed ? result : nodes;
    };

    const idle = (): boolean => playing.size === 0 && layers.size === 0;

    const decorate = (tree: readonly Scene3dTree[]): readonly Scene3dTree[] => (disposed || idle() || scheduler.reduced ? tree : decorateNodes(tree, scheduler.now(), true));

    return {
        follow(tree) {
            if (disposed) return tree;
            const seen = new Set<string>();
            collect(tree, seen);
            for (const path of [...playing.keys()]) if (!seen.has(path)) playing.delete(path);
            for (const [path, own] of [...layers]) if (!seen.has(`${path}\u0000layers`) || own.size === 0) layers.delete(path);
            // While motion is reduced every node rests; when it is turned off each animation starts from its beginning
            if (scheduler.reduced)
                for (const entry of everyEntry()) {
                    entry.start = undefined;
                    entry.from = undefined;
                    entry.mark = undefined;
                }
            if (idle()) {
                cancel?.();
                cancel = undefined;
            } else ensureTask();
            return decorate(tree);
        },
        decorate,
        sample(tree, elapsed) {
            if (disposed || idle()) return tree;
            const entries = everyEntry();
            const starts = new Map(entries.map((entry) => [entry, entry.start]));
            for (const entry of entries) entry.start = 0;
            // A layer fading out is gone in an export
            const leaving = [...layers.values()].flatMap((own) => [...own].filter(([, entry]) => entry.leaving !== undefined).map(([name, entry]) => ({ own, name, entry })));
            for (const { own, name } of leaving) own.delete(name);
            const sampled = decorateNodes(tree, elapsed, false);
            for (const { own, name, entry } of leaving) own.set(name, entry);
            for (const [entry, start] of starts) entry.start = start;
            return sampled;
        },
        get longest() {
            let longest = 0;
            for (const { animation } of everyEntry()) longest = Math.max(longest, animation.delay + animation.duration);
            return longest;
        },
        restart() {
            if (disposed) return;
            for (const entry of everyEntry()) {
                entry.start = undefined;
                entry.mark = undefined;
            }
            ensureTask();
        },
        get playing() {
            if (disposed || scheduler.reduced) return 0;
            const now = scheduler.now();
            let count = 0;
            for (const entry of everyEntry()) if (entry.start !== undefined && progress(entry, now) !== undefined) count += 1;
            return count;
        },
        dispose() {
            disposed = true;
            cancel?.();
            cancel = undefined;
            playing.clear();
            layers.clear();
        }
    };
}
