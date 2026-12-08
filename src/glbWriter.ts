import { BufferGeometry, Color, Euler, Float32BufferAttribute, Matrix4, Quaternion, Vector3 } from 'three';
import type { BufferAttribute, InstancedMesh, InterleavedBufferAttribute, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { encodeGlb } from './glb.js';
import { BONES_PER_VERTEX, MeshSkin } from './skinning.js';
import { smoothNormals } from './geometries.js';

// A binary glTF 2.0 file of what a scene draws (docs/design/stateui-3d-glb-export.md): the shown meshes and repeat3d
// instances with their world matrices, positions, normals, indices and plain materials. Small on purpose: the runtime
// chunk has little room under its size gate, so three's GLTFExporter is not used. With frames (V7) the meshes that move
// get translation, rotation and scale channels, and a skinned mesh is written as a glTF skin whose joints turn by its pose

type Attribute = BufferAttribute | InterleavedBufferAttribute;

/** The glTF `componentType` of a float, an unsigned 32-bit integer and an unsigned byte; the `target` of vertex data and of indices */
const FLOAT = 5126;
const UINT = 5125;
const UBYTE = 5121;
const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;

/** The frames of an animated export: the scene set to each in turn, `fps` of them a second */
export interface GlbFrames {
    readonly count: number;
    readonly fps: number;
    /** Sets the scene to a frame, from 0 */
    at(frame: number): void;
}

/** A mesh, or one instance of an instanced mesh, and its world matrix in each frame */
interface Placement {
    readonly mesh: Mesh;
    readonly instance: number | undefined;
    readonly color: Color;
    readonly matrices: Matrix4[];
    /** A skinned mesh's pose in each frame */
    readonly poses?: ReadonlyMap<string, readonly [number, number, number]>[];
}

const DEGREES = Math.PI / 180;

/**
 * Writes a GLB of the meshes under `root` that are shown (`visible` up the tree): one node per mesh, and per instance of
 * an instanced mesh whose matrix is not zero, each with its world matrix and no hierarchy. Equal geometry and material
 * pairs share a glTF mesh. With `frames`, one animation: a mesh whose world matrix changes from frame to frame is
 * written by translation, rotation and scale with a channel of each, and a skinned mesh (V7) as a glTF skin at rest with
 * its two bones and weights a vertex, its joints turned by the pose of each frame. Pure apart from the frames it sets
 * and updating the world matrices
 */
export function writeGlb(root: Object3D, frames?: GlbFrames): ArrayBuffer {
    frames?.at(0);
    root.updateWorldMatrix(true, true);
    const nodes: Record<string, unknown>[] = [];
    const rootNodes: number[] = [];
    const meshes: object[] = [];
    const materials: object[] = [];
    const accessors: object[] = [];
    const views: object[] = [];
    const skins: object[] = [];
    const channels: object[] = [];
    const samplers: object[] = [];
    const chunks: Uint8Array[] = [];
    let length = 0;
    const meshIds = new Map<string, number>();
    const materialIds = new Map<string, number>();
    const geometryIds = new Map<BufferGeometry, Record<string, unknown>>();

    /** Adds a typed array to the binary chunk as a buffer view, 4-byte aligned */
    const view = (array: Float32Array | Uint32Array | Uint8Array, target?: number): number => {
        views.push({ buffer: 0, byteOffset: length, byteLength: array.byteLength, ...(target !== undefined && { target }) });
        chunks.push(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
        length += array.byteLength;
        return views.length - 1;
    };

    /** An accessor of floats, with its bounds when asked (positions and times) */
    const floats = (array: Float32Array, type: 'SCALAR' | 'VEC3' | 'VEC4' | 'MAT4', target?: number, bounds = false): number => {
        const size = { SCALAR: 1, VEC3: 3, VEC4: 4, MAT4: 16 }[type];
        const accessor: Record<string, unknown> = { bufferView: view(array, target), componentType: FLOAT, count: array.length / size, type };
        if (bounds) {
            const min = new Array<number>(size).fill(Infinity);
            const max = new Array<number>(size).fill(-Infinity);
            array.forEach((value, at) => {
                min[at % size] = Math.min(min[at % size]!, value);
                max[at % size] = Math.max(max[at % size]!, value);
            });
            Object.assign(accessor, { min, max });
        }
        accessors.push(accessor);
        return accessors.length - 1;
    };

    /** An accessor of `count` vectors read from an attribute (any stored type) */
    const vectors = (attribute: Attribute, bounds: boolean): number => {
        const array = new Float32Array(attribute.count * 3);
        for (let index = 0; index < attribute.count; index += 1) array.set([attribute.getX(index), attribute.getY(index), attribute.getZ(index)], index * 3);
        return floats(array, 'VEC3', ARRAY_BUFFER, bounds);
    };

    /** The primitive of a geometry (written once): its positions, normals and indices */
    const primitive = (geometry: BufferGeometry): Record<string, unknown> | undefined => {
        const known = geometryIds.get(geometry);
        if (known !== undefined) return known;
        const position = geometry.getAttribute('position') as Attribute | undefined;
        if (position === undefined || position.count === 0) return undefined;
        const attributes: Record<string, number> = { POSITION: vectors(position, true) };
        const normal = geometry.getAttribute('normal') as Attribute | undefined;
        if (normal !== undefined) attributes.NORMAL = vectors(normal, false);
        const made: Record<string, unknown> = { attributes };
        const index = geometry.getIndex();
        if (index !== null) {
            const array = new Uint32Array(index.count);
            for (let at = 0; at < index.count; at += 1) array[at] = index.getX(at);
            accessors.push({ bufferView: view(array, ELEMENT_ARRAY_BUFFER), componentType: UINT, count: index.count, type: 'SCALAR' });
            made.indices = accessors.length - 1;
        }
        geometryIds.set(geometry, made);
        return made;
    };

    /** The glTF material of a three material drawn in a colour, shared by equal ones */
    const material = (source: MeshStandardMaterial, color: Color): number => {
        const opacity = source.transparent ? source.opacity : 1;
        const entry: Record<string, unknown> = {
            pbrMetallicRoughness: { baseColorFactor: [...color.toArray(), opacity], metallicFactor: source.metalness ?? 0, roughnessFactor: source.roughness ?? 1 }
        };
        if (source.emissive !== undefined && source.emissive.getHex() !== 0) entry.emissiveFactor = source.emissive.toArray();
        if (opacity < 1) entry.alphaMode = 'BLEND';
        const key = JSON.stringify(entry);
        let id = materialIds.get(key);
        if (id === undefined) {
            materials.push(entry);
            id = materials.length - 1;
            materialIds.set(key, id);
        }
        return id;
    };

    /** The glTF mesh of a primitive in a material, shared by equal pairs */
    const meshOf = (key: string, made: Record<string, unknown>, materialId: number): number => {
        let id = meshIds.get(key);
        if (id === undefined) {
            meshes.push({ primitives: [{ ...made, material: materialId }] });
            id = meshes.length - 1;
            meshIds.set(key, id);
        }
        return id;
    };

    /** The world matrix of a placement now */
    const matrixOf = (mesh: Mesh, instance: number | undefined): Matrix4 => {
        if (instance === undefined) return mesh.matrixWorld.clone();
        const matrix = new Matrix4();
        (mesh as InstancedMesh).getMatrixAt(instance, matrix);
        return matrix.premultiply(mesh.matrixWorld);
    };

    // The meshes in the first frame
    const placements: Placement[] = [];
    const tint = new Color();
    root.traverseVisible((object) => {
        const mesh = object as Mesh;
        // A fur's shells are drawn by the scene's shader, which a GLB cannot carry: the mesh is exported without them
        if (mesh.isMesh !== true || Array.isArray(mesh.material) || mesh.userData.fur !== undefined) return;
        const base = (mesh.material as MeshStandardMaterial).color ?? new Color(1, 1, 1);
        const instanced = mesh as InstancedMesh;
        if (instanced.isInstancedMesh !== true) {
            const skin = mesh.userData.skin instanceof MeshSkin ? mesh.userData.skin.exported : undefined;
            placements.push({ mesh, instance: undefined, color: base.clone(), matrices: [mesh.matrixWorld.clone()], ...(skin !== undefined && { poses: [new Map(skin.pose)] }) });
            return;
        }
        for (let at = 0; at < instanced.count; at += 1) {
            if (instanced.instanceColor !== null) instanced.getColorAt(at, tint);
            else tint.setRGB(1, 1, 1);
            placements.push({ mesh, instance: at, color: tint.clone().multiply(base), matrices: [matrixOf(mesh, at)] });
        }
    });

    // The other frames
    const count = frames === undefined ? 1 : Math.max(1, frames.count);
    for (let frame = 1; frame < count; frame += 1) {
        frames!.at(frame);
        root.updateWorldMatrix(true, true);
        for (const placement of placements) {
            placement.matrices.push(matrixOf(placement.mesh, placement.instance));
            const skin = placement.poses === undefined ? undefined : (placement.mesh.userData.skin as MeshSkin | undefined)?.exported;
            placement.poses?.push(new Map(skin?.pose ?? []));
        }
    }

    /** The times of the frames, written once when a channel needs them */
    let times: number | undefined;
    const timesOf = (): number => (times ??= floats(Float32Array.from({ length: count }, (_, frame) => frame / (frames?.fps ?? 1)), 'SCALAR', undefined, true));

    /** A channel of a node's path with one value of `size` floats a frame */
    const channel = (node: number, path: 'translation' | 'rotation' | 'scale', values: number[][]): void => {
        samplers.push({ input: timesOf(), output: floats(Float32Array.from(values.flat()), path === 'rotation' ? 'VEC4' : 'VEC3'), interpolation: 'LINEAR' });
        channels.push({ sampler: samplers.length - 1, target: { node, path } });
    };

    /** Quaternions a frame, each on the side of the one before, so a turn does not go the long way round */
    const steady = (quaternions: Quaternion[]): number[][] =>
        quaternions.map((quaternion, at) => {
            const before = quaternions[at - 1];
            if (before !== undefined && before.dot(quaternion) < 0) quaternion.set(-quaternion.x, -quaternion.y, -quaternion.z, -quaternion.w);
            return quaternion.toArray();
        });

    /** A node placed by its matrices: one matrix when they are all the same, else translation, rotation and scale with channels */
    const placed = (node: Record<string, unknown>, matrices: readonly Matrix4[]): number => {
        nodes.push(node);
        const id = nodes.length - 1;
        if (matrices.every((matrix) => matrix.equals(matrices[0]!))) {
            node.matrix = matrices[0]!.toArray();
            return id;
        }
        const parts = matrices.map((matrix) => {
            const [position, rotation, scale] = [new Vector3(), new Quaternion(), new Vector3()];
            matrix.decompose(position, rotation, scale);
            return { position, rotation, scale };
        });
        Object.assign(node, { translation: parts[0]!.position.toArray(), rotation: parts[0]!.rotation.toArray(), scale: parts[0]!.scale.toArray() });
        channel(id, 'translation', parts.map(({ position }) => position.toArray()));
        channel(id, 'rotation', steady(parts.map(({ rotation }) => rotation)));
        channel(id, 'scale', parts.map(({ scale }) => scale.toArray()));
        return id;
    };

    /** A skinned mesh: its rest geometry with joints and weights, a node holding its skeleton, and a joint per bone */
    const skinned = (placement: Placement, skin: NonNullable<MeshSkin['exported']>): void => {
        const { bones, rest, indices, weights } = skin;
        const restGeometry = new BufferGeometry();
        restGeometry.setAttribute('position', new Float32BufferAttribute(rest, 3));
        const index = placement.mesh.geometry.getIndex();
        if (index !== null) restGeometry.setIndex(index);
        smoothNormals(restGeometry);
        const made = primitive(restGeometry)!;
        const vertexCount = rest.length / 3;
        const joints = new Uint8Array(vertexCount * 4);
        const weights4 = new Float32Array(vertexCount * 4);
        for (let vertex = 0; vertex < vertexCount; vertex += 1)
            for (let slot = 0; slot < BONES_PER_VERTEX; slot += 1) {
                joints[vertex * 4 + slot] = indices[vertex * BONES_PER_VERTEX + slot]!;
                weights4[vertex * 4 + slot] = weights[vertex * BONES_PER_VERTEX + slot]!;
            }
        accessors.push({ bufferView: view(joints, ARRAY_BUFFER), componentType: UBYTE, count: vertexCount, type: 'VEC4' });
        const attributes = { ...(made.attributes as Record<string, number>), JOINTS_0: accessors.length - 1, WEIGHTS_0: floats(weights4, 'VEC4', ARRAY_BUFFER) };
        const meshId = meshOf(`${restGeometry.uuid}:skin`, { ...made, attributes }, material(placement.mesh.material as MeshStandardMaterial, placement.color));
        // The skeleton's node is where the mesh is; the joints are its children, each at its head from its parent's
        const holder = placed({ children: [] }, placement.matrices);
        rootNodes.push(holder);
        const jointIds: number[] = [];
        const poses = placement.poses ?? [];
        for (const bone of bones) {
            const parent = bone.parent < 0 ? undefined : bones[bone.parent]!;
            const turns = poses.map((pose) => {
                const angles = pose.get(bone.name) ?? [0, 0, 0];
                return new Quaternion().setFromEuler(new Euler(angles[0] * DEGREES, angles[1] * DEGREES, angles[2] * DEGREES, 'XYZ'));
            });
            nodes.push({ name: bone.name, translation: [0, 1, 2].map((k) => bone.head[k]! - (parent?.head[k] ?? 0)), rotation: turns[0]?.toArray() ?? [0, 0, 0, 1] });
            const id = nodes.length - 1;
            jointIds.push(id);
            const owner = parent === undefined ? nodes[holder]! : nodes[jointIds[bone.parent]!]!;
            ((owner.children ??= []) as number[]).push(id);
            if (turns.some((turn) => !turn.equals(turns[0]!))) channel(id, 'rotation', steady(turns));
        }
        const inverse = new Float32Array(bones.length * 16);
        bones.forEach((bone, at) => inverse.set(new Matrix4().makeTranslation(-bone.head[0], -bone.head[1], -bone.head[2]).toArray(), at * 16));
        skins.push({ joints: jointIds, inverseBindMatrices: floats(inverse, 'MAT4'), skeleton: holder });
        nodes.push({ mesh: meshId, skin: skins.length - 1 });
        rootNodes.push(nodes.length - 1);
    };

    for (const placement of placements) {
        const { mesh, matrices } = placement;
        if (matrices[0]!.determinant() === 0) continue;
        const skin = placement.poses === undefined ? undefined : (mesh.userData.skin as MeshSkin).exported;
        if (skin !== undefined) {
            skinned(placement, skin);
            continue;
        }
        const made = primitive(mesh.geometry);
        if (made === undefined) continue;
        const materialId = material(mesh.material as MeshStandardMaterial, placement.color);
        rootNodes.push(placed({ mesh: meshOf(`${mesh.geometry.uuid}:${materialId}`, made, materialId) }, matrices));
    }

    const json: Record<string, unknown> = { asset: { version: '2.0', generator: 'StateUI' }, scene: 0, scenes: [{ nodes: rootNodes }], nodes };
    if (meshes.length > 0) Object.assign(json, { meshes, materials });
    if (skins.length > 0) json.skins = skins;
    if (channels.length > 0) json.animations = [{ name: 'animate', channels, samplers }];
    if (length > 0) Object.assign(json, { accessors, bufferViews: views, buffers: [{ byteLength: length }] });
    if (length === 0) return encodeGlb(json);
    const bin = new Uint8Array(length);
    let at = 0;
    for (const chunk of chunks) {
        bin.set(chunk, at);
        at += chunk.byteLength;
    }
    return encodeGlb(json, bin);
}
