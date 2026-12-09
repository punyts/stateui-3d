import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import type { BufferAttribute, BufferGeometry } from 'three';
import type { JsonValue } from './tree.js';
import { smoothNormals } from './geometries.js';

/*
 * A mesh's skeleton (docs/design/stateui-mesh-editor.md, V7): `skin` gives bones by name, each with a `head` and a
 * `tail` in the mesh's own space and an optional `parent`; `pose` turns bones by `[rx, ry, rz]` degrees (Euler XYZ)
 * about their heads. A bone's world transform is its parent's, times a move to its head from the parent's head, times
 * its rotation: the logic engine's `posedBones` and `reach` reckon the same way. The skinning runs on the CPU: the posed
 * vertices are written into the geometry, so bounds, hits and picks see the mesh as it is drawn. Each vertex follows its
 * `BONES_PER_VERTEX` (four) bones of most weight (`skinWeights`): the inverse fourth power of the distance to each bone's segment, passed from
 * a child bone to its parent about their joint. A bone in `springs` lags
 * behind where its pose puts it and swings there, stepped in the scheduler's frames
 */

/** At most this many bones, as the logic engine's `MAX_SKIN_BONES` */
export const MAX_SKIN_BONES = 32;

/** The bones a vertex follows */
export const BONES_PER_VERTEX = 4;

/** Below this a spring is at rest */
const SPRING_REST = 1e-4;

/** A spring's defaults: how hard it pulls to its pose, how much of its speed it loses each second */
export const SPRING_STIFFNESS = 120;
export const SPRING_DAMPING = 12;
/** The most stiffness and damping a spring takes */
export const MAX_SPRING_STIFFNESS = 2_000;
export const MAX_SPRING_DAMPING = 100;
/** The longest step a spring moves in, in seconds: a longer frame is moved in parts */
const SPRING_STEP = 1 / 120;

type Vec3 = readonly [number, number, number];

export interface Bone {
    readonly name: string;
    /** The index of its parent among the bones (parents come first), or -1 */
    readonly parent: number;
    readonly head: Vec3;
    readonly tail: Vec3;
}

export interface Spring {
    readonly stiffness: number;
    readonly damping: number;
}

const isRecord = (value: JsonValue | undefined): value is Record<string, JsonValue> => value !== null && typeof value === 'object' && !Array.isArray(value);

const isVector3 = (value: JsonValue | undefined): value is [number, number, number] =>
    Array.isArray(value) && value.length === 3 && value.every((n) => typeof n === 'number' && Number.isFinite(n));

/** The bones of a `skin`, parents before children; undefined when it is not a well-formed skeleton */
export function readSkin(value: JsonValue | undefined): readonly Bone[] | undefined {
    if (!isRecord(value) || !isRecord(value.bones)) return undefined;
    const given = value.bones;
    const names = Object.keys(given);
    if (names.length === 0 || names.length > MAX_SKIN_BONES) return undefined;
    const bones: Bone[] = [];
    const index = new Map<string, number>();
    // Parents first: each pass places the bones whose parent is placed; a pass that places none means a cycle or a stray parent
    let left = names;
    while (left.length > 0) {
        const next: string[] = [];
        for (const name of left) {
            const bone = given[name];
            if (!isRecord(bone) || !isVector3(bone.head) || !isVector3(bone.tail)) return undefined;
            const parent = bone.parent;
            if (parent !== undefined && typeof parent !== 'string') return undefined;
            if (parent !== undefined && !index.has(parent)) {
                next.push(name);
                continue;
            }
            index.set(name, bones.length);
            bones.push({ name, parent: parent === undefined ? -1 : index.get(parent)!, head: bone.head, tail: bone.tail });
        }
        if (next.length === left.length) return undefined;
        left = next;
    }
    return bones;
}

/** The bone rotations of a `pose` in degrees; a value that is not a vector is left out */
export function readPose(value: JsonValue | undefined): ReadonlyMap<string, Vec3> {
    if (!isRecord(value)) return new Map();
    return new Map(Object.entries(value).filter((entry): entry is [string, [number, number, number]] => isVector3(entry[1])));
}

/** The springs of a mesh's `springs`, by bone name: `stiffness` and `damping` of each, kept positive */
export function readSprings(value: JsonValue | undefined): ReadonlyMap<string, Spring> {
    if (!isRecord(value)) return new Map();
    const positive = (n: JsonValue | undefined, fallback: number, most: number): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.min(n, most) : fallback);
    return new Map(
        Object.entries(value).map(([name, spring]) => [
            name,
            {
                stiffness: positive(isRecord(spring) ? spring.stiffness : undefined, SPRING_STIFFNESS, MAX_SPRING_STIFFNESS),
                damping: positive(isRecord(spring) ? spring.damping : undefined, SPRING_DAMPING, MAX_SPRING_DAMPING)
            }
        ])
    );
}

/** How far a look turns a bone by default, left or right and up or down, in degrees */
export const LOOK_MOST = 60;

/** The most bones a look spreads its turn over: the look's bone and the bones above it */
export const LOOK_CHAIN_MOST = 4;

/** How far past `most` a target may go before the look gives it up and turns back to the front, in degrees */
export const LOOK_GIVE_UP = 25;

/** How quickly a look follows its target: the rate of its critically damped ease, a second; about 0.5 s to settle */
export const LOOK_RATE = 10;

/**
 * A mesh's `look`: the bone that turns toward the camera, how far it may turn each way in degrees, and how many bones
 * share the turn (`chain`: the bone and those above it, the nearer the bone the larger its share)
 */
export interface Look {
    readonly bone: string;
    readonly most: number;
    readonly chain: number;
}

/** The `look` of a mesh; undefined without a bone name. `most` is kept between 0 and 180, `chain` between 1 and 4 */
export function readLook(value: JsonValue | undefined): Look | undefined {
    if (!isRecord(value) || typeof value.bone !== 'string') return undefined;
    const most = typeof value.most === 'number' && Number.isFinite(value.most) ? Math.max(0, Math.min(180, value.most)) : LOOK_MOST;
    const chain = typeof value.chain === 'number' && Number.isFinite(value.chain) ? Math.max(1, Math.min(LOOK_CHAIN_MOST, Math.round(value.chain))) : 1;
    return { bone: value.bone, most, chain };
}

/** Where a look faces now and how fast it turns, in radians: `yaw` about y, `pitch` up or down */
interface LookState {
    yaw: number;
    pitch: number;
    yawSpeed: number;
    pitchSpeed: number;
    /** True while the target is out of reach and the look faces the front, until it comes back within `most` */
    away: boolean;
}

/** A look's target is aimed at again only when it moves more than this, in the mesh's units */
const LOOK_REST = 1e-4;

/** The distance from a point to the segment from `a` to `b`, and where along it the point falls (0 at a, 1 at b, unclamped) */
function segmentDistance(x: number, y: number, z: number, a: Vec3, b: Vec3): { distance: number; along: number } {
    const [ax, ay, az] = a;
    const [dx, dy, dz] = [b[0] - ax, b[1] - ay, b[2] - az];
    const length = dx * dx + dy * dy + dz * dz;
    const along = length === 0 ? 1 : ((x - ax) * dx + (y - ay) * dy + (z - az) * dz) / length;
    const t = Math.max(0, Math.min(1, along));
    return { distance: Math.hypot(x - ax - dx * t, y - ay - dy * t, z - az - dz * t), along };
}

/** How far along a child bone (a share of its length) its weight passes from its parent to itself */
export const JOINT_BLEND = 0.3;

/**
 * For each vertex, the `BONES_PER_VERTEX` bones of most weight and their weights, which sum to 1. A bone's weight is the
 * inverse fourth power of the vertex's distance to its segment; a child bone passes it to its parent for a vertex before
 * its head, and part of it over the first `JOINT_BLEND` of its length, so the skin about a joint bends and does not tear
 */
export function skinWeights(rest: ArrayLike<number>, bones: readonly Bone[]): { indices: Uint8Array; weights: Float32Array } {
    const count = rest.length / 3;
    const indices = new Uint8Array(count * BONES_PER_VERTEX);
    const weights = new Float32Array(count * BONES_PER_VERTEX);
    const raw = new Float64Array(bones.length);
    for (let vertex = 0; vertex < count; vertex += 1) {
        const [x, y, z] = [rest[vertex * 3]!, rest[vertex * 3 + 1]!, rest[vertex * 3 + 2]!];
        const segments = bones.map((bone) => segmentDistance(x, y, z, bone.head, bone.tail));
        segments.forEach((segment, index) => (raw[index] = 1 / (segment.distance ** 4 + 1e-9)));
        // Parents come before their children: from the last bone back, each passes its parent the share it gives up
        for (let index = bones.length - 1; index >= 0; index -= 1) {
            const parent = bones[index]!.parent;
            if (parent < 0) continue;
            const t = Math.max(0, Math.min(1, segments[index]!.along / JOINT_BLEND));
            const kept = t * t * (3 - 2 * t);
            raw[parent] = raw[parent]! + raw[index]! * (1 - kept);
            raw[index] = raw[index]! * kept;
        }
        const heaviest = [...bones.keys()].sort((a, b) => raw[b]! - raw[a]!).slice(0, BONES_PER_VERTEX);
        const total = heaviest.reduce((sum, index) => sum + raw[index]!, 0);
        heaviest.forEach((index, slot) => {
            indices[vertex * BONES_PER_VERTEX + slot] = index;
            weights[vertex * BONES_PER_VERTEX + slot] = raw[index]! / total;
        });
    }
    return { indices, weights };
}

/** Where a spring's tail is and how fast it goes, in the mesh's own space */
interface SpringState {
    readonly at: Vector3;
    readonly speed: Vector3;
}

const DEGREES = Math.PI / 180;

/**
 * A mesh's skeleton at work: holds the rest positions of its geometry and the weights, and writes the posed positions
 * into the geometry. The same skin on a new geometry takes the new geometry's rest positions
 */
export class MeshSkin {
    private bones: readonly Bone[] = [];
    private signature = '';
    private pose: ReadonlyMap<string, Vec3> = new Map();
    private springs: ReadonlyMap<string, Spring> = new Map();
    private readonly states = new Map<string, SpringState>();
    private geometry: BufferGeometry | undefined;
    private rest: Float32Array | undefined;
    private binding: { indices: Uint8Array; weights: Float32Array } | undefined;
    /** Each bone's skin matrix as last drawn, in the order of `bones`: its posed world times a move from its head at rest */
    private matrices: Matrix4[] = [];

    /**
     * The matrix that carries a point of the mesh at rest to where the bone's pose puts it (springs as drawn now), in
     * the mesh's space; undefined for a bone the skin does not have or before the skin is drawn
     */
    boneMatrix(name: string): Matrix4 | undefined {
        return this.matrices[this.bones.findIndex((bone) => bone.name === name)];
    }

    /**
     * What a GLB export writes of the skin: the bones, the pose drawn now, the geometry's rest positions and each
     * vertex's bones and weights; undefined without bones
     */
    get exported(): { bones: readonly Bone[]; pose: ReadonlyMap<string, Vec3>; rest: Float32Array; indices: Uint8Array; weights: Float32Array } | undefined {
        if (this.rest === undefined || this.bones.length === 0) return undefined;
        this.binding ??= skinWeights(this.rest, this.bones);
        return { bones: this.bones, pose: this.pose, rest: this.rest, ...this.binding };
    }

    /** True while a spring swings: `step` has frames to play */
    get swinging(): boolean {
        return this.moving;
    }

    private moving = false;

    private look: Look | undefined;
    private target: Vector3 | undefined;
    private readonly facing: LookState = { yaw: 0, pitch: 0, yawSpeed: 0, pitchSpeed: 0, away: false };
    /** True while `settle` draws: the look goes straight to its target */
    private snap = false;

    /** True when the mesh has a `look` whose bone the skin has: `aim` turns it */
    get looking(): boolean {
        const look = this.look;
        return look !== undefined && this.bones.some((bone) => bone.name === look.bone);
    }

    /**
     * Sets the look's target, a point in the mesh's own space (the camera), and draws; the look eases toward it in the
     * frames after (`swinging`). False when it has not moved since the last aim, so nothing is drawn
     */
    aim(target: Vector3): boolean {
        if (!this.looking || (this.target !== undefined && this.target.distanceTo(target) <= LOOK_REST)) return false;
        this.target = target.clone();
        this.draw(0);
        return true;
    }

    /** Takes a mesh's `skin`, `pose`, `springs` and `look` and its geometry; draws the pose (springs where they were) */
    set(geometry: BufferGeometry, skin: JsonValue | undefined, pose: JsonValue | undefined, springs: JsonValue | undefined, look?: JsonValue): void {
        this.look = readLook(look);
        const signature = JSON.stringify(skin ?? null);
        if (geometry !== this.geometry) {
            this.geometry = geometry;
            // A mesh whose geometry is not set yet has no positions: it is skinned again when its geometry comes
            const position = geometry.getAttribute('position') as BufferAttribute | undefined;
            this.rest = position === undefined ? undefined : new Float32Array(position.array);
            this.binding = undefined;
        }
        if (signature !== this.signature) {
            this.signature = signature;
            this.bones = readSkin(skin) ?? [];
            this.binding = undefined;
            this.states.clear();
        }
        this.pose = readPose(pose);
        this.springs = readSprings(springs);
        for (const name of [...this.states.keys()]) if (!this.springs.has(name)) this.states.delete(name);
        this.draw(0);
    }

    /** Moves the springs on by `seconds` and draws; false once every spring is at rest */
    step(seconds: number): boolean {
        this.draw(Math.min(seconds, 0.05));
        return this.moving;
    }

    /** Puts every spring where its pose puts it, and the look on its target, at rest, and draws */
    settle(): void {
        this.states.clear();
        this.snap = true;
        this.draw(0);
        this.snap = false;
        this.moving = false;
    }

    /** Puts the rest positions back into the geometry: the mesh without its skin */
    release(): void {
        if (this.geometry !== undefined && this.rest !== undefined && this.bones.length > 0) this.write(this.rest);
        this.bones = [];
        this.signature = '';
        this.states.clear();
        this.moving = false;
    }

    /** The posed bone matrices (springs moved on by `seconds`) and the vertices they put where */
    private draw(seconds: number): void {
        const { geometry, rest, bones } = this;
        if (geometry === undefined || rest === undefined || bones.length === 0) return;
        this.binding ??= skinWeights(rest, bones);
        const worlds: Matrix4[] = [];
        const skins: Matrix4[] = [];
        let moving = false;
        const shares = this.lookShares();
        for (const bone of bones) {
            const parent = bone.parent < 0 ? undefined : bones[bone.parent]!;
            const local = new Matrix4().makeTranslation(...(parent === undefined ? bone.head : ([0, 1, 2].map((k) => bone.head[k]! - parent.head[k]!) as [number, number, number])));
            const angles = this.pose.get(bone.name);
            if (angles !== undefined) local.multiply(new Matrix4().makeRotationFromEuler(new Euler(angles[0] * DEGREES, angles[1] * DEGREES, angles[2] * DEGREES, 'XYZ')));
            const world = parent === undefined ? local : worlds[bone.parent]!.clone().multiply(local);
            const share = shares.get(bone.name);
            if (share !== undefined && this.target !== undefined && this.look !== undefined) {
                // The highest bone of the chain aims the look from its head, then each bone turns its share
                if (share.first) moving = this.follow(world, this.target, this.look.most, seconds) || moving;
                this.turnBy(world, share.part);
            }
            const spring = this.springs.get(bone.name);
            if (spring !== undefined) moving = this.swing(bone, world, spring, seconds) || moving;
            worlds.push(world);
            skins.push(world.clone().multiply(new Matrix4().makeTranslation(-bone.head[0], -bone.head[1], -bone.head[2])));
        }
        this.moving = moving;
        this.matrices = skins;
        const { indices, weights } = this.binding;
        const posed = new Float32Array(rest.length);
        const point = new Vector3();
        const sum = new Vector3();
        for (let vertex = 0; vertex < rest.length / 3; vertex += 1) {
            sum.set(0, 0, 0);
            for (let slot = 0; slot < BONES_PER_VERTEX; slot += 1) {
                const weight = weights[vertex * BONES_PER_VERTEX + slot]!;
                if (weight === 0) continue;
                point.fromArray(rest, vertex * 3).applyMatrix4(skins[indices[vertex * BONES_PER_VERTEX + slot]!]!);
                sum.addScaledVector(point, weight);
            }
            sum.toArray(posed, vertex * 3);
        }
        this.write(posed);
    }

    /**
     * The bones that share the look's turn, by name: the look's bone and up to `chain - 1` bones above it, each with its
     * part of the turn (the nearer the look's bone the larger, summing to 1) and whether it is the highest
     */
    private lookShares(): ReadonlyMap<string, { part: number; first: boolean }> {
        const look = this.look;
        const shares = new Map<string, { part: number; first: boolean }>();
        let index = look === undefined ? -1 : this.bones.findIndex((bone) => bone.name === look.bone);
        if (look === undefined || index < 0) return shares;
        const chain: number[] = [];
        while (index >= 0 && chain.length < look.chain) {
            chain.unshift(index);
            index = this.bones[index]!.parent;
        }
        const total = (chain.length * (chain.length + 1)) / 2;
        chain.forEach((bone, place) => shares.set(this.bones[bone]!.name, { part: (place + 1) / total, first: place === 0 }));
        return shares;
    }

    /**
     * Eases the look toward `target` as seen from the posed bone's head, `seconds` on (critically damped, so it does not
     * overshoot): a turn about y, then up or down, each at most `most` degrees. A target more than `LOOK_GIVE_UP` degrees
     * past `most` (behind the mesh) is given up for the front until it comes back within `most`. True while it turns
     */
    private follow(world: Matrix4, target: Vector3, most: number, seconds: number): boolean {
        const head = new Vector3().setFromMatrixPosition(world);
        const to = target.clone().sub(head);
        const facing = this.facing;
        const limit = most * DEGREES;
        const clamp = (angle: number): number => Math.max(-limit, Math.min(limit, angle));
        let yaw = to.lengthSq() === 0 ? 0 : Math.atan2(to.x, to.z);
        let pitch = to.lengthSq() === 0 ? 0 : Math.atan2(-to.y, Math.hypot(to.x, to.z));
        if (Math.abs(yaw) > limit + LOOK_GIVE_UP * DEGREES) facing.away = true;
        else if (Math.abs(yaw) <= limit) facing.away = false;
        [yaw, pitch] = facing.away ? [0, 0] : [clamp(yaw), clamp(pitch)];
        if (this.snap) {
            Object.assign(facing, { yaw, pitch, yawSpeed: 0, pitchSpeed: 0 });
            return false;
        }
        const parts = Math.ceil(seconds / SPRING_STEP);
        for (let part = 0; part < parts; part += 1) {
            const dt = seconds / parts;
            facing.yawSpeed += (LOOK_RATE * LOOK_RATE * (yaw - facing.yaw) - 2 * LOOK_RATE * facing.yawSpeed) * dt;
            facing.pitchSpeed += (LOOK_RATE * LOOK_RATE * (pitch - facing.pitch) - 2 * LOOK_RATE * facing.pitchSpeed) * dt;
            facing.yaw += facing.yawSpeed * dt;
            facing.pitch += facing.pitchSpeed * dt;
        }
        const left = Math.abs(yaw - facing.yaw) + Math.abs(pitch - facing.pitch);
        const speed = Math.abs(facing.yawSpeed) + Math.abs(facing.pitchSpeed);
        if (left < SPRING_REST && speed < SPRING_REST) {
            Object.assign(facing, { yaw, pitch, yawSpeed: 0, pitchSpeed: 0 });
            return false;
        }
        return true;
    }

    /**
     * Turns a posed bone about its head by `part` of where the look faces now: about y, then up or down, with no roll.
     * The bone's own pose stays under the turn, and its children turn with it
     */
    private turnBy(world: Matrix4, part: number): void {
        const { yaw, pitch } = this.facing;
        if (yaw === 0 && pitch === 0) return;
        const head = new Vector3().setFromMatrixPosition(world);
        const turn = new Matrix4().makeRotationFromEuler(new Euler(pitch * part, yaw * part, 0, 'YXZ'));
        world.premultiply(new Matrix4().makeTranslation(head.x, head.y, head.z).multiply(turn).multiply(new Matrix4().makeTranslation(-head.x, -head.y, -head.z)));
    }

    /**
     * Moves a spring bone's tail toward where its pose puts it (`seconds` 0: no time passes) and turns the bone's world
     * matrix about its head from the posed tail to the swinging one; true while it still moves
     */
    private swing(bone: Bone, world: Matrix4, spring: Spring, seconds: number): boolean {
        const head = new Vector3().setFromMatrixPosition(world);
        const target = new Vector3(bone.tail[0] - bone.head[0], bone.tail[1] - bone.head[1], bone.tail[2] - bone.head[2]).applyMatrix4(world);
        let state = this.states.get(bone.name);
        if (state === undefined) {
            state = { at: target.clone(), speed: new Vector3() };
            this.states.set(bone.name, state);
        }
        // In steps of at most SPRING_STEP, so a stiff spring stays stable through a slow frame
        const parts = Math.ceil(seconds / SPRING_STEP);
        for (let part = 0; part < parts; part += 1) {
            const dt = seconds / parts;
            const pull = target.clone().sub(state.at).multiplyScalar(spring.stiffness);
            state.speed.addScaledVector(pull, dt).multiplyScalar(Math.exp(-spring.damping * dt));
            state.at.addScaledVector(state.speed, dt);
        }
        const from = target.clone().sub(head).normalize();
        const to = state.at.clone().sub(head).normalize();
        if (from.lengthSq() > 0 && to.lengthSq() > 0) {
            const turn = new Matrix4().makeRotationFromQuaternion(new Quaternion().setFromUnitVectors(from, to));
            const about = new Matrix4().makeTranslation(head.x, head.y, head.z).multiply(turn).multiply(new Matrix4().makeTranslation(-head.x, -head.y, -head.z));
            world.premultiply(about);
        }
        return state.at.distanceTo(target) > SPRING_REST || state.speed.length() > SPRING_REST;
    }

    private write(positions: Float32Array): void {
        const geometry = this.geometry!;
        const attribute = geometry.getAttribute('position') as BufferAttribute;
        (attribute.array as Float32Array).set(positions);
        attribute.needsUpdate = true;
        smoothNormals(geometry);
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();
    }
}
