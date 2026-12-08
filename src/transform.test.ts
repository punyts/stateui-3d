import { describe, expect, it, vi } from 'vitest';
import * as geometries from './geometries.js';
import { createColorConverter } from './materials.js';
import { SceneGraph } from './scene.js';
import type { JsonValue, Scene3dTree } from './tree.js';

vi.mock('./geometries.js', async (original) => {
    const actual = await original<typeof import('./geometries.js')>();
    return { ...actual, createGeometry: vi.fn(actual.createGeometry) };
});

const literal = (value: JsonValue): string | undefined => (typeof value === 'string' && value.startsWith('#') ? value : undefined);

/** A custom geometry as `$.data.meshes` holds it: a new object on every read, as the feeder copies each linked value */
const body = (): JsonValue => ({
    kind: 'custom',
    positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1],
    faces: [[0, 1, 2], [0, 2, 3], [0, 3, 1], [1, 3, 2]]
});

function node(kind: Scene3dTree['kind'], path: string, properties: Record<string, JsonValue>, children: Scene3dTree[] = []): Scene3dTree {
    return { kind, key: path.slice(path.lastIndexOf('.') + 1), path, properties, children };
}

/** The dog: a group with a body mesh and four legs, each an upper and a lower group around a mesh, at a step's pose */
function dog(step: number): Scene3dTree {
    const at = '$.app.children.dog';
    const legs = ['fl', 'fr', 'bl', 'br'].map((leg, index) => {
        const swing = ((step + index) % 2 === 0 ? 1 : -1) * 20;
        const lower = node('group3d', `${at}.children.${leg}.children.lower`, { rotation: [-swing / 2, 0, 0], transition: { duration: 260 } }, [
            node('mesh', `${at}.children.${leg}.children.lower.children.shin`, { geometry: body(), material: { color: '#ffffff' } })
        ]);
        return node('group3d', `${at}.children.${leg}`, { rotation: [swing, 0, 0], transition: { duration: 260 } }, [
            node('mesh', `${at}.children.${leg}.children.thigh`, { geometry: body(), material: { color: '#ffffff' } }),
            lower
        ]);
    });
    return node('group3d', at, { position: [step * 0.1, 0, 0] }, [node('mesh', `${at}.children.body`, { geometry: body(), material: { color: '#ffffff' } }), ...legs]);
}

describe('A transform change (docs/design/stateui-3d-fur-and-speed.md)', () => {
    it('should set only the transforms of a walking dog, rebuilding no geometry', () => {
        // Arrange
        const scene = new SceneGraph(literal, createColorConverter(undefined));
        scene.sync([dog(0)]);
        const made = vi.mocked(geometries.createGeometry);
        const before = made.mock.calls.length;
        const leg = scene.objectOf('$.app.children.dog.children.fl');

        // Act: twenty steps, each a new tree with new (equal) geometry objects, a new rotation per leg and a new position
        for (let step = 1; step <= 20; step++) scene.sync([dog(step)]);

        // Assert
        expect(before).toBe(9);
        expect(made.mock.calls.length).toBe(before);
        expect(scene.objectOf('$.app.children.dog')?.position.x).toBeCloseTo(2);
        expect(scene.objectOf('$.app.children.dog.children.fl')).toBe(leg);
    });
});
