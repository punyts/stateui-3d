import { AmbientLight, Color, DirectionalLight, Fog, Group, HemisphereLight, MathUtils, Mesh, MeshStandardMaterial, OrthographicCamera, PerspectiveCamera, PointLight, Scene, SpotLight } from 'three';
import type { Box3, BufferGeometry, Light, LightShadow, Material, Object3D, Texture, Vector3 } from 'three';
import { diffTrees, flattenTree } from './diff.js';
import { environmentPreset, fogParams } from './environment.js';
import { followGeometry, furParams, releaseFur, setFur } from './fur.js';
import type { EnvironmentLight, EnvironmentName } from './environment.js';
import { createGeometry, geometryParams } from './geometries.js';
import { applyMaterial, materialParams } from './materials.js';
import type { ReadMaterialToken } from './materials.js';
import { ModelError, disposeModel, parseModel } from './models.js';
import type { ModelImage } from './models.js';
import { RepeatRows } from './instances.js';
import { MapTextures, asksForMaps, releaseMaterialMaps, setMaterialMaps } from './textures.js';
import type { MapTarget } from './textures.js';
import { Labels } from './labels.js';
import { MeshSkin } from './skinning.js';
import type { LabelHooks } from './labels.js';
import { sameValue } from './diff.js';
import type { ColorResolver, JsonValue, Node3dKind, Scene3dSettings, Scene3dTree } from './tree.js';
import { DEFAULT_FOV } from './cameras.js';

/**
 * The factor a node's light `intensity` is multiplied by for three.js: with it, a white surface facing a directional
 * light of intensity 1 (or lit by an ambient light of intensity 1) is drawn white, as an author expects, where
 * three.js's physically based lights would draw it at 1/π
 */
export const LIGHT_SCALE = Math.PI;
/** The width and height in texels of the shadow map of a light with `shadows` */
export const SHADOW_MAP_SIZE = 1024;
/** The near and far planes of a `camera` node */
export const CAMERA_NEAR = 0.05;
export const CAMERA_FAR = 2000;

/** The properties a `label3d` draws from (G3.6b, `labels.ts`) */
const LABEL_PROPERTIES: readonly string[] = ['_text', 'color', 'fontSize'];

/** The properties whose change makes a node's object again: a light or camera of another `kind` is another class */
const REBUILT_BY: Partial<Record<Scene3dTree['kind'], readonly string[]>> = { light: ['kind'], camera: ['kind'] };

/**
 * Something a node cannot draw, told to the feeder (`onIssue` of the scene's options), which reports it: `file` when a
 * `model`'s file cannot be had (its `src` is empty or not a file reference, `no_file`; or the read failed, with the
 * read's code: `not_found`, `offline`, ...), the feeder's `SUI-RUN-FILE`; `model` when the file's bytes cannot be drawn
 * (a `ModelError`: `not_glb`, `draco`, `meshopt`, `ktx2`, `external_uri` or `invalid_glb`, followed by what in the file
 * it is about), the feeder's `SUI-RUN-3D`. A `mesh`'s `material.map` (G3.7c) is a `file` issue too: a value that is not
 * a picture file (`unsupported_type`), a failed read (its code) or bytes that do not decode (`not_an_image`); for a
 * `repeat3d`, whose instances share the first copy's map, at the repeat's path. `geometry` when a `mesh`'s `custom`
 * geometry has a face that cannot be drawn (`bad_face: <index>` of the first) or a `material.map`, which it has no
 * texture coordinates for (`no_uvs`), the feeder's `SUI-RUN-3D`; for a `repeat3d` at the repeat's path. The other nodes draw
 */
export interface Scene3dIssue {
    readonly kind: 'file' | 'model' | 'geometry';
    /** The state path of the node */
    readonly path: string;
    readonly reason: string;
    /**
     * The kind of the node (`model`, or `mesh` and `repeat3d` for a map, G3.7c); unset is a `model`. `scene3d` is the
     * scene's own `backgroundImage`, whose `path` is that property's name
     */
    readonly node?: Node3dKind | 'scene3d';
}

/**
 * Reads a stored file's bytes by its id (the `id` of a file reference, `{ id, name, size, type }`). The `scene3d`
 * component reads them through the host (`ui-file-read`), as the chunk has no access to the store or the host. Rejects
 * with an object whose `code` names the failure (`not_found`, `offline`, ...); the signal aborts a read no longer wanted
 */
export type ReadSceneFile = (id: string, signal: AbortSignal) => Promise<ArrayBuffer>;

/**
 * A `ReadSceneFile` that reads a file once while it is being read: the nodes that ask for a file already on its way
 * share that read (each gets its own copy of the bytes), so a scene of many copies of one model or one texture fetches
 * it once. The read stops only when every node that asked for it has stopped waiting
 */
export function sharedReads(readFile: ReadSceneFile): ReadSceneFile {
    const reading = new Map<string, { readonly bytes: Promise<ArrayBuffer>; readonly abort: AbortController; waiting: number }>();
    return (id, signal) => {
        let read = reading.get(id);
        if (read === undefined) {
            const abort = new AbortController();
            const bytes = new Promise<ArrayBuffer>((resolve) => resolve(readFile(id, abort.signal)));
            const entry = { bytes, abort, waiting: 0 };
            const done = (): void => void (reading.get(id) === entry && reading.delete(id));
            bytes.then(done, done);
            reading.set(id, entry);
            read = entry;
        }
        const shared = read;
        shared.waiting += 1;
        return new Promise<ArrayBuffer>((resolve, reject) => {
            let left = false;
            /** Stops waiting, once; the read stops when it was the last one waiting and the bytes have not come */
            const leave = (stopRead: boolean): void => {
                if (left) return;
                left = true;
                signal.removeEventListener('abort', stop);
                shared.waiting -= 1;
                if (stopRead && shared.waiting === 0 && reading.get(id) === shared) {
                    reading.delete(id);
                    shared.abort.abort();
                }
            };
            const stop = (): void => {
                leave(true);
                reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
            };
            if (signal.aborted) return stop();
            signal.addEventListener('abort', stop, { once: true });
            shared.bytes.then(
                (bytes) => {
                    if (left) return;
                    leave(false);
                    resolve(bytes.slice(0));
                },
                (error: unknown) => {
                    if (left) return;
                    leave(false);
                    reject(error);
                }
            );
        });
    };
}

/** How the graph reads the files of the models and of the meshes' maps (G3.7c), and what it tells about them */
export interface ModelHooks {
    /** Reads a model's or a map's file; without it every model or map with a file is a `file` issue `offline` */
    readonly readFile?: ReadSceneFile;
    readonly onIssue?: (issue: Scene3dIssue) => void;
    /** A model or a map finished loading, or failed: the scene draws again (and stops waiting for it) */
    readonly onSettled?: () => void;
    /**
     * A model was added to its node's group (its parsed object, whose clips are in `userData.animations`), or is about
     * to be freed (`undefined`): the scene plays its clips (G3.9b, `clips.ts`)
     */
    readonly onModel?: (path: string, model: Object3D | undefined) => void;
    /** Reads a theme token by its custom property name: a material's `metalness` or `roughness` may name one */
    readonly readToken?: ReadMaterialToken;
}

/** A model read or drawn: the id of its file, the abort of its read and, once parsed, its object */
interface ModelLoad {
    readonly id: string;
    readonly abort: AbortController;
    content?: Object3D;
    done: boolean;
}

/** The id of a file reference, or undefined when the value is none */
const fileIdOf = (value: JsonValue | undefined): string | undefined =>
    typeof value === 'object' && value !== null && !Array.isArray(value) && typeof value.id === 'string' && value.id !== '' ? value.id : undefined;

/** The code of a failed file read: its own `code` when it has one, else `internal` */
const readCode = (error: unknown): string => {
    const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
    return typeof code === 'string' && code !== '' ? code : 'internal';
};

/** A node drawn in the scene: its tree, its object and, for a directional or spot light, the object it aims at */
interface Entry {
    tree: Scene3dTree;
    readonly object: Object3D;
    readonly aim?: Object3D;
}

const isVector3 = (value: JsonValue | undefined): value is [number, number, number] =>
    Array.isArray(value) && value.length === 3 && value.every((n) => typeof n === 'number' && Number.isFinite(n));

const finite = (value: JsonValue | undefined, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);

/** A light's intensity for three.js: the node's (0 to 100, default 1) times `LIGHT_SCALE` */
export const lightIntensity = (value: JsonValue | undefined): number => Math.min(100, Math.max(0, finite(value, 1))) * LIGHT_SCALE;

/** The position a light stands at when the node sets none (the `light` shape's default) */
const LIGHT_POSITION: [number, number, number] = [5, 10, 5];

/** The owner of the scene's `backgroundImage` among the maps, and the `path` of its issues */
const BACKGROUND_IMAGE = 'backgroundImage';

/**
 * The three.js side of a scene: one object per node, keyed by the node's path, made and changed property by property
 * from the difference between the last tree and the next (`diffTrees`), so a changed `position` touches one object.
 * It draws nothing itself: `createScene3d` renders `scene` through the active camera
 */
export class SceneGraph {
    readonly scene = new Scene();
    /** The nodes' objects hang below this group; the environment's lights hang beside it */
    readonly root = new Group();
    private readonly entries = new Map<string, Entry>();
    private trees: readonly Scene3dTree[] = [];
    /** The lights of the environment preset, beside `root`; made again only when the preset changes */
    readonly environment = new Group();
    private environmentName: EnvironmentName | undefined;
    private settings: Scene3dSettings = {};
    /** One fog object while the scene has fog: a new one would make three.js compile every program again */
    private fog: Fog | undefined;
    /** The model of each `model` node that has a file, by the node's path */
    private readonly models = new Map<string, ModelLoad>();
    /** The instances of each `repeat3d` node (G3.6), by the node's path */
    private readonly repeats = new Map<string, RepeatRows>();
    /** The skeletons of the meshes with a `skin` (V7), by path */
    private readonly skins = new Map<string, MeshSkin>();
    /** The textures of the meshes' and repeats' `material.map`s (G3.7c), by the node's path */
    private readonly maps: MapTextures;
    /** The colour behind the scene, drawn while no `backgroundImage` is */
    private backgroundColor: Color | null = null;
    /** The scene's `backgroundImage`: its texture, once drawn, takes the place of the background colour */
    private readonly backdrop: MapTarget = ((graph: SceneGraph) => {
        let map: Texture | null = null;
        return {
            needsUpdate: false,
            get map() {
                return map;
            },
            set map(texture: Texture | null) {
                map = texture;
                graph.scene.background = texture ?? graph.backgroundColor;
            }
        };
    })(this);
    /** The text sprites of the `label3d` nodes (G3.6b), by the node's path */
    readonly labels: Labels;

    constructor(
        private readonly resolve: ColorResolver,
        private readonly convert: (css: string) => Color | undefined,
        private readonly hooks: ModelHooks = {},
        labelHooks: LabelHooks = {}
    ) {
        this.scene.add(this.root, this.environment);
        this.maps = new MapTextures(hooks);
        // G3.6b: a label with no `color` takes the scene's `labelColor`
        this.labels = new Labels(resolve, { ...labelHooks, defaultColor: () => this.settings.labelColor });
    }

    /**
     * Cuts the `backgroundImage` to the canvas's shape (`width / height`), as CSS's `cover` does: it fills the canvas
     * and its middle shows. Called before each frame is drawn
     */
    fitBackground(aspect: number): void {
        const texture = this.backdrop.map;
        const image = texture?.image as { width?: number; height?: number } | undefined;
        if (texture === null || image?.width === undefined || image.height === undefined || image.height === 0 || !(aspect > 0)) return;
        const ratio = aspect / (image.width / image.height);
        const [x, y] = ratio > 1 ? [1, 1 / ratio] : [ratio, 1];
        texture.repeat.set(x, y);
        texture.offset.set((1 - x) / 2, (1 - y) / 2);
    }

    /** The tree last given to `sync` */
    get tree(): readonly Scene3dTree[] {
        return this.trees;
    }

    /** The object drawn for the node with this path */
    objectOf(path: string): Object3D | undefined {
        return this.entries.get(path)?.object;
    }

    /** True while a mesh's spring bone swings: `stepSprings` has frames to play */
    get springing(): boolean {
        for (const skin of this.skins.values()) if (skin.swinging) return true;
        return false;
    }

    /** Moves the swinging springs on by `seconds`; false once all are at rest */
    stepSprings(seconds: number): boolean {
        let any = false;
        for (const skin of this.skins.values()) if (skin.swinging) any = skin.step(seconds) || any;
        this.follow();
        return any;
    }

    /**
     * Turns the `look` bone of each skinned mesh toward `camera`, a point in world space, and moves the groups that follow
     * bones; true when a skin was drawn again (the camera moved)
     */
    lookAt(camera: Vector3): boolean {
        let any = false;
        for (const [path, skin] of this.skins) {
            const object = this.entries.get(path)?.object;
            if (object === undefined || !skin.looking) continue;
            object.updateWorldMatrix(true, false);
            any = skin.aim(object.worldToLocal(camera.clone())) || any;
        }
        if (any) this.follow();
        return any;
    }

    /** Puts every spring at rest where its pose puts it (reduced motion) */
    settleSprings(): void {
        for (const skin of this.skins.values()) skin.settle();
        this.follow();
    }

    /**
     * Places each group with a `bone` where its sibling mesh's bone is posed now: the group's own position, rotation
     * and scale are in the mesh's space at rest, carried by the bone's skin matrix and then the mesh's own transform.
     * Called after every sync and spring frame, so the group moves with the pose, the keyframes and the springs
     */
    private follow(): void {
        for (const [path, { object, tree }] of this.entries) {
            // A group that follows a bone is the one object whose matrix is not made from its own position (`apply`)
            if (object.matrixAutoUpdate) continue;
            const bone = tree.properties.bone as { mesh: string; name: string };
            const meshPath = path.slice(0, path.lastIndexOf('.') + 1) + bone.mesh;
            const skin = this.skins.get(meshPath)?.boneMatrix(bone.name);
            const mesh = this.entries.get(meshPath)?.object;
            object.matrix.compose(object.position, object.quaternion, object.scale);
            if (skin !== undefined) object.matrix.premultiply(skin);
            if (mesh !== undefined) {
                mesh.updateMatrix();
                object.matrix.premultiply(mesh.matrix);
            }
            object.matrixWorldNeedsUpdate = true;
        }
    }

    /** The number of nodes that have an object (a test counts them) */
    get size(): number {
        return this.entries.size;
    }

    /** The environment preset drawn now (undefined before the first settings) */
    get environmentPreset(): EnvironmentName | undefined {
        return this.environmentName;
    }

    /** The models whose file is being read or parsed: the scene's `drawn()` waits for them */
    get loadingModels(): number {
        let loading = 0;
        for (const load of this.models.values()) if (!load.done) loading += 1;
        return loading;
    }

    /** The models drawn */
    get loadedModels(): number {
        let loaded = 0;
        for (const load of this.models.values()) if (load.content !== undefined) loaded += 1;
        return loaded;
    }

    /** The maps whose file is being read or decoded (G3.7c) */
    get loadingMaps(): number {
        return this.maps.loading;
    }

    /** The maps drawn (G3.7c) */
    get loadedMaps(): number {
        return this.maps.loaded;
    }

    /** The models and maps whose file is being read: the scene's `drawn()` waits until none is */
    get loading(): number {
        return this.loadingModels + this.maps.loading;
    }

    /** The instances of the `repeat3d` node with this path (G3.6) */
    repeatOf(path: string): RepeatRows | undefined {
        return this.repeats.get(path);
    }

    /** The number of instances the `repeat3d` nodes draw */
    get instances(): number {
        let count = 0;
        for (const repeat of this.repeats.values()) count += repeat.count;
        return count;
    }

    /**
     * The world bounds of the instances a repeat copy's path names (`<repeat>.rows.<recordKey>`, the path the binder gives
     * a copy, or a node inside it: `….children.<key>`), or undefined when no repeat draws it
     */
    instanceBounds(path: string): Box3 | undefined {
        const at = this.copyAt(path);
        return at?.rows.boundsOf(at.rest);
    }

    /**
     * The repeat that draws a copy's path (`<repeat>.rows.<recordKey>`, or a node inside it), its group and the rest of
     * the path below `.rows.`; undefined when no repeat draws it
     */
    copyAt(path: string): { readonly rows: RepeatRows; readonly group: Object3D; readonly rest: string } | undefined {
        for (const [repeatPath, rows] of this.repeats) {
            const prefix = `${repeatPath}.rows.`;
            const group = this.objectOf(repeatPath);
            if (path.startsWith(prefix) && group !== undefined) return { rows, group, rest: path.slice(prefix.length) };
        }
        return undefined;
    }

    /** True while a `light` node casts shadows: the renderer turns its shadow map on then (once) */
    get wantsShadows(): boolean {
        for (const { object } of this.entries.values()) {
            if (isLight(object) && object.castShadow) return true;
        }
        return false;
    }

    /** Brings the objects in line with a new tree: removes the nodes that went, makes the new ones, changes the rest */
    sync(trees: readonly Scene3dTree[]): void {
        const diff = diffTrees(this.trees, trees);
        const removed = new Set(diff.removed);
        const added = [...diff.added];
        for (const [path, names] of diff.changed) {
            const rebuilt = REBUILT_BY[this.entries.get(path)?.tree.kind ?? 'mesh'] ?? [];
            if (names.some((name) => rebuilt.includes(name))) {
                removed.add(path);
                added.push(path);
            }
        }
        for (const path of removed) this.remove(path);
        const next = flattenTree(trees);
        for (const path of added) {
            const node = next.get(path);
            if (node !== undefined) this.add(node.tree);
        }
        for (const [path, names] of diff.changed) {
            if (removed.has(path)) continue;
            const entry = this.entries.get(path);
            const node = next.get(path);
            if (entry === undefined || node === undefined) continue;
            entry.tree = node.tree;
            for (const name of names) this.apply(entry, name);
        }
        // Each object under its parent's (one made again keeps its children), with the tree it stands for
        for (const [path, { tree, parent }] of next) {
            const entry = this.entries.get(path);
            if (entry === undefined) continue;
            entry.tree = tree;
            entry.object.userData.tree = tree;
            const into = parent === undefined ? this.root : (this.entries.get(parent)?.object ?? this.root);
            if (entry.object.parent !== into) into.add(entry.object);
            if (entry.aim !== undefined && entry.aim.parent !== into) into.add(entry.aim);
        }
        // A repeat's copies are its instances, not nodes (`flattenTree` leaves them out): each repeat compares its own
        for (const [path, { tree }] of next) {
            if (tree.kind === 'repeat3d') this.repeats.get(path)?.sync(tree.children);
        }
        this.trees = trees;
        this.follow();
    }

    /**
     * Sets the scene's own properties: the background colour (the preset's when unset), the environment preset's lights
     * (made again only when the preset changes, so the nodes are kept) and the fog. The settings are kept for `restyle`
     */
    applySettings(settings: Scene3dSettings): void {
        // G3.6b: the labels with no `color` of their own are drawn again in another `labelColor`
        const labelColor = !sameValue(this.settings.labelColor, settings.labelColor);
        this.settings = settings;
        if (labelColor) this.labels.restyle();
        const { name, preset } = environmentPreset(settings.environment);
        if (name !== this.environmentName) {
            this.clearEnvironment();
            for (const light of preset.lights) this.environment.add(makeEnvironmentLight(light));
            this.environmentName = name;
        }
        const ambient = isUnset(settings.ambient) ? undefined : this.color(settings.ambient);
        preset.lights.forEach((light, index) => {
            const object = this.environment.children[index] as Light | undefined;
            object?.color.copy((light.sceneAmbient === true ? ambient : undefined) ?? new Color(light.color));
        });
        const background = isUnset(settings.background)
            ? preset.background === undefined
                ? undefined
                : this.convert(preset.background)
            : this.color(settings.background);
        this.backgroundColor = background ?? null;
        this.scene.background = this.backdrop.map ?? this.backgroundColor;
        // Read as a material's map is: `mapSource` takes the `map` of the value
        this.maps.set(BACKGROUND_IMAGE, 'scene3d', settings.backgroundImage === undefined ? undefined : { map: settings.backgroundImage }, this.backdrop);
        const fog = fogParams(settings.fog);
        if (fog === undefined) {
            this.fog = undefined;
            this.scene.fog = null;
            return;
        }
        this.fog ??= new Fog(0xffffff);
        this.fog.color.copy((fog.color === undefined ? undefined : this.color(fog.color)) ?? background ?? new Color(0xffffff));
        this.fog.near = fog.near;
        this.fog.far = fog.far;
        this.scene.fog = this.fog;
    }

    /**
     * Resolves every colour again, the scene's own and the nodes' (a theme or mode change gives the same tokens other
     * values), without making any object again
     */
    restyle(): void {
        this.applySettings(this.settings);
        for (const entry of this.entries.values()) {
            if (entry.object instanceof Mesh) this.apply(entry, 'material');
            else if (isLight(entry.object)) this.apply(entry, 'color');
        }
        for (const repeat of this.repeats.values()) repeat.restyle();
        // G3.6b: a label's font and colour are read again
        this.labels.restyle();
    }

    /** Marks every mesh's material to be compiled again (after the renderer's shadow map was turned on), a model's too */
    recompile(): void {
        this.root.traverse((object) => {
            if (!(object instanceof Mesh)) return;
            for (const material of Array.isArray(object.material) ? (object.material as Material[]) : [object.material as Material]) material.needsUpdate = true;
        });
    }

    /** Frees every node's geometry, material and texture and the environment's lights, and forgets the nodes */
    clear(): void {
        for (const path of [...this.entries.keys()]) this.remove(path);
        this.trees = [];
        this.clearEnvironment();
        this.environmentName = undefined;
        this.scene.fog = null;
        this.fog = undefined;
        this.maps.clear();
        this.labels.clear();
    }

    /** A colour value resolved and converted, or undefined when it names no colour */
    private color(value: JsonValue): Color | undefined {
        const css = this.resolve(value);
        return css === undefined ? undefined : this.convert(css);
    }

    private clearEnvironment(): void {
        for (const light of [...this.environment.children] as Light[]) {
            light.removeFromParent();
            light.dispose();
        }
    }

    private add(tree: Scene3dTree): void {
        const object = this.make(tree);
        if (object === undefined) return;
        const aim = object instanceof DirectionalLight || object instanceof SpotLight ? object.target : undefined;
        const entry: Entry = { tree, object, aim };
        this.entries.set(tree.path, entry);
        object.userData.tree = tree;
        object.userData.path = tree.path;
        const names = new Set([...Object.keys(tree.properties), 'bone', 'position', 'rotation', 'scale', 'visible', 'geometry', 'material', 'color', 'intensity', 'target', 'fov', 'src']);
        for (const name of names) this.apply(entry, name);
    }

    /**
     * Whether a mesh's maps go undrawn: a custom geometry without `uvs` has no texture coordinates, and a `map` or
     * `bumpMap` on it is told once as a `geometry` issue `no_uvs` (until the maps or the geometry change)
     */
    private uvless(path: string, object: Object3D, value: JsonValue | undefined): boolean {
        const uvless = object.userData.uvless === true;
        const missing = uvless && asksForMaps(value);
        if (missing && object.userData.noUvs !== true) this.hooks.onIssue?.({ kind: 'geometry', path, node: 'mesh', reason: 'no_uvs' });
        object.userData.noUvs = missing;
        return uvless;
    }

    private make(tree: Scene3dTree): Object3D | undefined {
        switch (tree.kind) {
            case 'group3d':
            case 'model':
                // A model's GLB file (its `src`) is read, parsed and drawn inside this group by `loadModel`
                return new Group();
            case 'mesh':
                // The geometry and the material are set by apply, as every property is
                return new Mesh(undefined, new MeshStandardMaterial());
            case 'light':
                return makeLight(tree.properties.kind);
            case 'camera':
                return tree.properties.kind === 'orthographic' ? new OrthographicCamera(-1, 1, 1, -1, CAMERA_NEAR, CAMERA_FAR) : new PerspectiveCamera(DEFAULT_FOV, 1, CAMERA_NEAR, CAMERA_FAR);
            case 'repeat3d': {
                // The copies are drawn as one instanced mesh per mesh of the row in this group (G3.6, `instances.ts`), synced after the nodes
                const group = new Group();
                const onIssue = (reason: string): void => this.hooks.onIssue?.({ kind: 'geometry', path: tree.path, node: 'repeat3d', reason });
                this.repeats.set(tree.path, new RepeatRows(group, this.resolve, this.convert, { textures: this.maps, path: tree.path, onIssue, readToken: this.hooks.readToken }));
                return group;
            }
            case 'label3d':
                // G3.6b: its text sprite is drawn in this group by `labels` (`labels.ts`), so `scale` scales it
                return new Group();
            default:
                return undefined;
        }
    }

    private remove(path: string): void {
        const entry = this.entries.get(path);
        if (entry === undefined) return;
        this.entries.delete(path);
        const { object } = entry;
        this.unloadModel(path);
        this.repeats.get(path)?.dispose();
        this.repeats.delete(path);
        this.skins.delete(path);
        object.removeFromParent();
        entry.aim?.removeFromParent();
        // A mesh's map (G3.7c) is freed with its texture's bitmap before the material
        releaseMaterialMaps(this.maps, path);
        // G3.6b: a label's texture, material and quad
        this.labels.release(path);
        if (object instanceof Mesh) {
            releaseFur(object);
            (object.geometry as BufferGeometry).dispose();
            disposeMaterial(object.material as Material);
        }
        // A light frees its shadow map
        if (isLight(object)) object.dispose();
    }

    /**
     * Reads and draws the GLB file of a `model` node's `src` (G3.7b): its bytes are read with the feeder's `readFile`,
     * parsed (`parseModel`: no URL, images decoded to `ImageBitmap`s) and the model is added to the node's group as it
     * is, so the node's `position`, `rotation` and `scale` place it. The same file again changes nothing; another file,
     * or none, frees the model drawn before (and aborts a read under way). An empty `src`, a failed read and a model
     * that cannot be drawn are told to `onIssue`, and the node draws nothing. A model asset's `textures` (the GLB's image
     * names to picture files) are read beside it and given to `parseModel`; a texture whose read fails is given no
     * bytes, so the model draws without that image
     */
    private loadModel(entry: Entry): void {
        const { path, properties } = entry.tree;
        const textures = typeof properties.textures === 'object' && properties.textures !== null && !Array.isArray(properties.textures) ? Object.entries(properties.textures).filter(([, file]) => fileIdOf(file) !== undefined) : [];
        const src = fileIdOf(properties.src);
        const id = src && [src, ...textures.map(([name, file]) => `${name}=${fileIdOf(file)}`)].join('|');
        const current = this.models.get(path);
        if (current !== undefined && id !== undefined && current.id === id) return;
        this.unloadModel(path);
        const { readFile, onIssue, onSettled } = this.hooks;
        if (id === undefined || readFile === undefined) {
            onIssue?.({ kind: 'file', path, reason: id === undefined ? 'no_file' : 'offline' });
            return;
        }
        const load: ModelLoad = { id, abort: new AbortController(), done: false };
        this.models.set(path, load);
        const wanted = (): boolean => !load.abort.signal.aborted && this.models.get(path) === load;
        const settle = (issue?: Scene3dIssue): void => {
            if (issue !== undefined) onIssue?.(issue);
            load.done = true;
            onSettled?.();
        };
        const read = (file: string): Promise<ArrayBuffer> => new Promise((resolve) => resolve(readFile(file, load.abort.signal)));
        const images: Record<string, ModelImage> = {};
        const pictures = Promise.all(
            textures.map(([name, file]) => {
                const type = String((file as Record<string, JsonValue>).type ?? '');
                return read(fileIdOf(file) as string).then(
                    (bytes) => void (images[name] = { bytes, type }),
                    () => void (images[name] = { bytes: new ArrayBuffer(0), type })
                );
            })
        );
        read(src as string).then(
            (data) =>
                pictures.then(() => parseModel(data, images)).then(
                    (model) => {
                        if (!wanted()) {
                            disposeModel(model);
                            return;
                        }
                        load.content = model;
                        this.entries.get(path)?.object.add(model);
                        // G3.9b: its clips
                        this.hooks.onModel?.(path, model);
                        settle();
                    },
                    (error: unknown) => {
                        if (!wanted()) return;
                        const reason = error instanceof ModelError ? error.message : `invalid_glb: ${error instanceof Error ? error.message : String(error)}`;
                        settle({ kind: 'model', path, reason });
                    }
                ),
            (error: unknown) => {
                if (wanted()) settle({ kind: 'file', path, reason: readCode(error) });
            }
        );
    }

    /** Stops the read of a node's model and frees the model it drew */
    private unloadModel(path: string): void {
        const load = this.models.get(path);
        if (load === undefined) return;
        this.models.delete(path);
        load.abort.abort();
        if (load.content === undefined) return;
        // G3.9b: its clips stop before it is freed
        this.hooks.onModel?.(path, undefined);
        disposeModel(load.content);
    }

    /**
     * Draws a mesh's `skin` in its `pose` (V7, `skinning.ts`): its vertices posed on the CPU; without a skin the
     * mesh's own vertices again
     */
    private skin(entry: Entry, object: Mesh): void {
        const { path, properties } = entry.tree;
        const current = this.skins.get(path);
        if (properties.skin === undefined || properties.skin === null) {
            current?.release();
            this.skins.delete(path);
            delete object.userData.skin;
            return;
        }
        const skin = current ?? new MeshSkin();
        this.skins.set(path, skin);
        skin.set(object.geometry as BufferGeometry, properties.skin, properties.pose, properties.springs, properties.look);
        object.userData.skin = skin;
        if (object.children.length > 0) this.fur(entry, object);
    }

    /** Draws a mesh's fur; a skinned mesh's lets `fur.bones` scale its length (docs/design/stateui-3d-fur-and-speed.md) */
    private fur(entry: Entry, object: Mesh): void {
        const params = furParams(entry.tree.properties.material, this.resolve);
        setFur(object, params, (object.material as MeshStandardMaterial).color, this.convert, params?.bones === undefined ? undefined : this.skins.get(entry.tree.path)?.exported);
    }

    /** Sets one property of a node on its object */
    private apply(entry: Entry, name: string): void {
        const { object, tree } = entry;
        const value = tree.properties[name];
        switch (name) {
            case 'position':
                if (isVector3(value)) object.position.set(...value);
                else if (tree.kind === 'light') object.position.set(...LIGHT_POSITION);
                else object.position.set(0, 0, 0);
                return;
            case 'rotation':
                if (tree.kind === 'camera') return;
                if (isVector3(value)) object.rotation.set(MathUtils.degToRad(value[0]), MathUtils.degToRad(value[1]), MathUtils.degToRad(value[2]));
                else object.rotation.set(0, 0, 0);
                return;
            case 'scale':
                if (isVector3(value)) object.scale.set(...value);
                else object.scale.set(1, 1, 1);
                return;
            case 'bone': {
                // Placed by `follow` while it names a mesh and a bone; by its own position, rotation and scale again without
                // (its fields are checked by the catalog's validator)
                object.matrixAutoUpdate = !(tree.kind === 'group3d' && (value as { name?: string } | null | undefined)?.name);
                return;
            }
            case 'visible':
            case 'hidden':
                // `hidden` is the property every component has: a hidden node is not drawn, as one with `visible: false`
                object.visible = tree.properties.visible !== false && tree.properties.hidden !== true;
                return;
        }
        if (tree.kind === 'model') {
            if (name === 'src' || name === 'textures') this.loadModel(entry);
            return;
        }
        if (tree.kind === 'label3d') {
            // G3.6b: drawn again only when its text, font or colour changed
            if (LABEL_PROPERTIES.includes(name)) this.labels.set(tree.path, object, tree.properties);
            return;
        }
        if (object instanceof Mesh) {
            if (name === 'geometry') {
                const old = object.geometry as BufferGeometry;
                const params = geometryParams(value);
                object.geometry = createGeometry(params);
                followGeometry(object);
                old.dispose();
                if (params.kind === 'custom' && params.bad !== undefined) this.hooks.onIssue?.({ kind: 'geometry', path: tree.path, node: 'mesh', reason: `bad_face: ${params.bad}` });
                // A custom geometry without uvs has no texture coordinates: its material is set again when that changes
                const uvless = params.kind === 'custom' && params.uvs === undefined;
                if (uvless !== (object.userData.uvless === true)) {
                    object.userData.uvless = uvless;
                    this.apply(entry, 'material');
                }
                // V7: a skinned mesh takes the new geometry's vertices as its rest
                if (this.skins.has(tree.path)) this.apply(entry, 'skin');
            } else if (name === 'skin' || name === 'pose' || name === 'springs' || name === 'look') {
                this.skin(entry, object);
            } else if (name === 'material') {
                applyMaterial(object.material as MeshStandardMaterial, materialParams(value, this.resolve, this.hooks.readToken), this.convert);
                // G3.7c: the map's file is read once; the same file again (a colour change, a restyle) keeps its texture
                setMaterialMaps(this.maps, tree.path, tree.kind, value, object.material as MeshStandardMaterial, this.uvless(tree.path, object, value));
                this.fur(entry, object);
            } else if (name === 'castShadow' || name === 'receiveShadow') {
                // Drawn once a light has `shadows` (the renderer's shadow map is turned on then)
                object[name] = value === true;
            }
            return;
        }
        if (isLight(object)) {
            if (name === 'color') {
                const css = value === undefined || value === null || value === '' ? undefined : this.resolve(value);
                object.color.copy((css === undefined ? undefined : this.convert(css)) ?? new Color(0xffffff));
            } else if (name === 'intensity') {
                object.intensity = lightIntensity(value);
            } else if (name === 'target' && entry.aim !== undefined) {
                if (isVector3(value)) entry.aim.position.set(...value);
                else entry.aim.position.set(0, 0, 0);
            } else if (name === 'shadows') {
                // An ambient light casts none; the others get a shadow map of SHADOW_MAP_SIZE texels a side
                const casts = value === true && !(object instanceof AmbientLight);
                const { shadow } = object as Light & { shadow?: LightShadow };
                if (casts && shadow !== undefined) {
                    shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
                    shadow.bias = -0.0005;
                    shadow.normalBias = 0.02;
                }
                object.castShadow = casts;
            }
            return;
        }
        if (object instanceof PerspectiveCamera && name === 'fov') {
            object.fov = Math.min(179, Math.max(1, finite(value, DEFAULT_FOV)));
            object.updateProjectionMatrix();
        }
    }
}

const isLight = (object: Object3D): object is Light => (object as Light).isLight === true;

const isUnset = (value: JsonValue | undefined): value is undefined | null | '' => value === undefined || value === null || value === '';

/** Frees a material and the textures it holds */
function disposeMaterial(material: Material): void {
    for (const value of Object.values(material) as unknown[]) {
        if ((value as Texture | null)?.isTexture === true) (value as Texture).dispose();
    }
    material.dispose();
}

/** The three.js light of one light of an environment preset; its colour is set again by `applySettings` */
function makeEnvironmentLight(light: EnvironmentLight): Light {
    const intensity = light.intensity * LIGHT_SCALE;
    if (light.kind === 'ambient') return new AmbientLight(light.color, intensity);
    if (light.kind === 'hemisphere') return new HemisphereLight(light.color, light.groundColor ?? light.color, intensity);
    const sun = new DirectionalLight(light.color, intensity);
    sun.position.set(...(light.position ?? LIGHT_POSITION));
    return sun;
}

/** The light of a `light` node's `kind` (default `directional`); point and spot lights do not fade with distance */
function makeLight(kind: JsonValue | undefined): Light {
    switch (kind) {
        case 'ambient':
            return new AmbientLight();
        case 'point':
            return new PointLight(0xffffff, 1, 0, 0);
        case 'spot':
            return new SpotLight(0xffffff, 1, 0, Math.PI / 6, 0.2, 0);
        default:
            return new DirectionalLight();
    }
}

/** The pieces of a camera node a renderer needs: its target in the node's parent space and its field of view */
export function cameraTarget(tree: Scene3dTree): [number, number, number] {
    const value = tree.properties.target;
    return isVector3(value) ? value : [0, 0, 0];
}
