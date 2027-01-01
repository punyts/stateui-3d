import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHUNK_ENTRY, MANIFEST_FILE, buildRuntimeChunk } from './build.ts';

/**
 * The gzipped size G3.1 measured for three.js 0.187.0 with everything the 3D epic uses, `GLTFLoader` and
 * `OrbitControls` included (knowledge-base/design/stateui-graphics.md, Decisions). The chunk may grow to it as later
 * stories add those parts; the build fails when it is more than 15% above it
 */
const G3_1_GZIP_BYTES = 167_830;
/**
 * What the move, rotate and scale gizmo added, measured when it was built: the gate was raised by it, keeping the room
 * left before it (owner, 2026-11-23; docs/design/stateui-3d-gizmo.md)
 */
const GIZMO_GZIP_BYTES = 2_265;
/**
 * What picking a custom mesh's vertices, edges and faces added, measured when it was built: the gate was raised by it
 * (owner, 2026-11-23; docs/design/stateui-mesh-editor.md, V2)
 */
const MESH_PICK_GZIP_BYTES = 1_932;
/**
 * What moving a mesh's pick with the gizmo added, measured when it was built: the gate was raised by it (owner,
 * 2026-11-23; docs/design/stateui-mesh-editor.md, V3)
 */
const MESH_MOVE_GZIP_BYTES = 1_014;
/**
 * What uvs on custom meshes, the bump map, and the keyframes and path animations added, measured when they were built:
 * the gate was raised by it (owner, 2026-12-07; docs/design/stateui-mesh-editor.md, V7)
 */
const MAPS_MOTION_GZIP_BYTES = 1_306;
/**
 * What skinning a mesh by its skeleton and pose, with spring bones, added, measured when it was built: the gate was
 * raised by it (owner, 2026-12-07; docs/design/stateui-mesh-editor.md, V7)
 */
const SKINNING_GZIP_BYTES = 1_763;
/**
 * What the sculpt stroke and the animated GLB export added, measured when they were built: the gate was raised by it
 * (owner, 2026-12-07; docs/design/stateui-mesh-editor.md, V7)
 */
const SCULPT_EXPORT_GZIP_BYTES = 1_964;
/**
 * What repeat3d looks (398) and fur (1,091) added, measured when they were built: the gate was raised by it (owner,
 * 2026-12-07; docs/design/stateui-3d-fur-and-speed.md)
 */
const LOOKS_FUR_GZIP_BYTES = 1_489;
/**
 * What a group3d following a bone of its sibling mesh added, measured when it was built: the gate was raised by it
 * (owner, 2026-12-07; docs/design/stateui-mesh-editor.md)
 */
const BONE_FOLLOW_GZIP_BYTES = 215;
/**
 * What a mesh's `look`, a bone turned toward the camera, added, measured when it was built: the gate was raised by it
 * (owner, 2026-12-07, per piece; docs/design/stateui-mesh-editor.md)
 */
const LOOK_GZIP_BYTES = 366;
/** Fur by bone, droop and tapered strands (docs/design/stateui-3d-fur-and-speed.md), measured: 438 bytes */
const FUR_STRANDS_GZIP_BYTES = 438;
/** An eased look spread over a chain of bones, let go behind (2026-12-08): the measured gzipped bytes */
const LOOK_EASE_GZIP_BYTES = 435;
/** The blend between animations (2026-12-08): measured, the owner's per-piece rule of 2026-12-07 */
const ANIMATION_BLEND_GZIP_BYTES = 411;
/** Animation markers, settle and layers over a bone mask (2026-12-08): measured at 1,241 */
const ANIMATION_EVENTS_GZIP_BYTES = 1_241;
/** A mesh's metalness and roughness as theme tokens (docs/design/scene-org.md, materials): measured at 93 */
const MATERIAL_TOKENS_GZIP_BYTES = 93;
/** A model asset's textures read beside its GLB (docs/design/magnetic-market.md, 2026-12-27): measured at 190 */
const MODEL_TEXTURES_GZIP_BYTES = 190;
/** A model's `moveAnimation` while its body moves, and the blend between its clips (2026-12-30): measured at 104 */
const MOVE_CLIP_GZIP_BYTES = 104;
/** A running game's `moveAnimation` played with reduced motion too, its frames included (2026-12-31): measured at 75 */
const DRIVEN_CLIP_GZIP_BYTES = 75;
/** A model's jump and duck clips by the game's `stance`, and the origin in a node's bounds (2026-12-31): measured at 80 */
const STANCE_CLIPS_GZIP_BYTES = 80;
/** One read of a file the scene's nodes ask for while it is on its way (2026-12-31): measured at 273 */
const SHARED_READS_GZIP_BYTES = 273;
const GZIP_LIMIT =
    Math.floor(G3_1_GZIP_BYTES * 1.15) + GIZMO_GZIP_BYTES + MESH_PICK_GZIP_BYTES + MESH_MOVE_GZIP_BYTES + MAPS_MOTION_GZIP_BYTES + SKINNING_GZIP_BYTES + SCULPT_EXPORT_GZIP_BYTES + LOOKS_FUR_GZIP_BYTES + BONE_FOLLOW_GZIP_BYTES + LOOK_GZIP_BYTES + FUR_STRANDS_GZIP_BYTES + LOOK_EASE_GZIP_BYTES + ANIMATION_BLEND_GZIP_BYTES + ANIMATION_EVENTS_GZIP_BYTES + MATERIAL_TOKENS_GZIP_BYTES + MODEL_TEXTURES_GZIP_BYTES + MOVE_CLIP_GZIP_BYTES + DRIVEN_CLIP_GZIP_BYTES + STANCE_CLIPS_GZIP_BYTES + SHARED_READS_GZIP_BYTES;

describe('buildRuntimeChunk', () => {
    let dir: string;

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'runtime-chunk-'));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    async function chunkOf(source: string, outName: string) {
        const entry = join(dir, 'entry.ts');
        await writeFile(entry, source);
        return buildRuntimeChunk({ entry, outDir: join(dir, outName) });
    }

    it('should change the file name when the source changes', async () => {
        // Act
        const first = await chunkOf('window.name = "one";', 'out');
        const second = await chunkOf('window.name = "two";', 'out');

        // Assert
        expect(second.script).not.toBe(first.script);
        expect(second.hash).not.toBe(first.hash);
    });

    it('should keep the file name when the source does not change', async () => {
        // Act
        const first = await chunkOf('window.name = "same";', 'one');
        const second = await chunkOf('window.name = "same";', 'two');

        // Assert
        expect(second.script).toBe(first.script);
    });

    it('should remove its own earlier script and manifest but no other file', async () => {
        // Arrange
        const first = await chunkOf('window.name = "one";', 'out');
        await writeFile(join(dir, 'out', 'notes.txt'), 'kept');
        await writeFile(join(dir, 'out', 'other.js'), 'kept');

        // Act
        const second = await chunkOf('window.name = "two";', 'out');

        // Assert
        const files = (await readdir(join(dir, 'out'))).sort();
        expect(files).toEqual([MANIFEST_FILE, second.script, 'notes.txt', 'other.js'].sort());
        expect(files).not.toContain(first.script);
        const manifest: unknown = JSON.parse(await readFile(join(dir, 'out', MANIFEST_FILE), 'utf8'));
        expect(manifest).toEqual(second);
    });

    it('should name the script after the sha256 of its content, first 16 hex characters', async () => {
        // Act
        const manifest = await chunkOf('window.name = "one";', 'out');

        // Assert
        const { createHash } = await import('node:crypto');
        const contents = await readFile(join(dir, 'out', manifest.script));
        expect(manifest.hash).toMatch(/^[0-9a-f]{16}$/);
        expect(manifest.hash).toBe(createHash('sha256').update(contents).digest('hex').slice(0, 16));
        expect(manifest.script).toBe(`${manifest.hash}.js`);
    });

    it('should build the package chunk as one classic script within the size gate', async () => {
        // Act
        const manifest = await buildRuntimeChunk({ entry: CHUNK_ENTRY, outDir: join(dir, 'chunk') });

        // Assert
        expect((await readdir(join(dir, 'chunk'))).sort()).toEqual([MANIFEST_FILE, manifest.script].sort());
        expect(manifest.hash).toMatch(/^[0-9a-f]{16}$/);
        const script = await readFile(join(dir, 'chunk', manifest.script));
        const text = script.toString('utf8');
        // A classic script: no module syntax at the top level
        expect(text).not.toMatch(/^\s*(import|export)\b/m);
        // The frame's policy refuses workers, and the chunk needs no eval (G3.1)
        expect(text).not.toMatch(/\beval\(|new Function\(|new Worker\(/);
        const gzipped = gzipSync(script, { level: 9 }).length;
        expect(gzipped, `the chunk is ${gzipped} bytes gzipped, the gate is ${GZIP_LIMIT}`).toBeLessThanOrEqual(GZIP_LIMIT);
    }, 60_000);
});
