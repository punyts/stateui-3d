import { describe, expect, it } from 'vitest';
import { DEFAULT_METALNESS, DEFAULT_ROUGHNESS, materialParams } from './materials.js';
import type { JsonValue } from './tree.js';

const literal = (value: JsonValue): string | undefined => (typeof value === 'string' && value.startsWith('#') ? value : undefined);

describe('materialParams (docs/design/scene-org.md, materials)', () => {
    it('should read metalness and roughness given as theme tokens through the token reader', () => {
        // Arrange
        const tokens: Record<string, string> = { '--ui-material-wood-roughness': ' 0.8', '--ui-material-wood-metalness': '0' };
        const asked: string[] = [];
        const read = (name: string): string | undefined => {
            asked.push(name);
            return tokens[name];
        };

        // Act
        const params = materialParams({ color: '#884422', roughness: '{material.wood.roughness}', metalness: '{material.wood.metalness}' }, literal, read);

        // Assert
        expect(params.roughness).toBe(0.8);
        expect(params.metalness).toBe(0);
        expect(asked).toEqual(['--ui-material-wood-metalness', '--ui-material-wood-roughness']);
    });

    it('should fall back to the defaults for a token the theme lacks, a value that is no number, or no reader', () => {
        // Arrange
        const read = (name: string): string | undefined => (name === '--ui-material-odd-roughness' ? 'rough' : undefined);

        // Act
        const missing = materialParams({ roughness: '{material.none.roughness}', metalness: '{material.none.metalness}' }, literal, read);
        const odd = materialParams({ roughness: '{material.odd.roughness}' }, literal, read);
        const unread = materialParams({ roughness: '{material.wood.roughness}' }, literal);

        // Assert
        expect([missing.roughness, missing.metalness]).toEqual([DEFAULT_ROUGHNESS, DEFAULT_METALNESS]);
        expect(odd.roughness).toBe(DEFAULT_ROUGHNESS);
        expect(unread.roughness).toBe(DEFAULT_ROUGHNESS);
    });

    it('should keep a token value within 0 to 1', () => {
        // Act
        const params = materialParams({ roughness: '{material.x.roughness}' }, literal, () => '3');

        // Assert
        expect(params.roughness).toBe(1);
    });
});
