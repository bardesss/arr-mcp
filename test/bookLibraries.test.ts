import { describe, expect, it } from 'vitest';
import { ServiceError } from '../src/core/errors.ts';
import type { BookLibrary } from '../src/services/types.ts';
import { resolveBookLibrary } from '../src/tools/bookLibraries.ts';

/**
 * Which kind each refusal carries (#38). A missing library is `NotFound`; a
 * request matching more than one existing library is `InvalidRequest`, so it
 * does not render as "grimmory not found" while every library it lists exists.
 */

const lib = (id: string, name: string): BookLibrary => ({ id, name, label: name, watch: false, pathIds: ['1'] });

const refusal = (fn: () => unknown): ServiceError => {
    try {
        fn();
    } catch (err) {
        if (err instanceof ServiceError) return err;
        throw err;
    }
    throw new Error('expected a refusal');
};

describe('resolveBookLibrary refusals', () => {
    it('reports a name shared by two libraries as an invalid request listing both', () => {
        const err = refusal(() => resolveBookLibrary('grimmory', [lib('1', 'Fiction'), lib('2', 'fiction')], 'FICTION'));
        expect(err.kind).toBe('InvalidRequest');
        expect(err.message).toMatch(/^grimmory invalid request: "FICTION" matches 2 libraries in grimmory/);
        expect(err.remedy).toContain('Fiction (id 1), fiction (id 2)');
    });

    it('reports a value matching both one library name and another library id as an invalid request', () => {
        const err = refusal(() => resolveBookLibrary('grimmory', [lib('1', '2'), lib('2', 'Comics')], '2'));
        expect(err.kind).toBe('InvalidRequest');
        expect(err.message).toMatch(/^grimmory invalid request: "2" matches 2 libraries in grimmory/);
        expect(err.remedy).toContain('2 (id 1), Comics (id 2)');
    });

    it('reports an unknown library as not found and lists existing ones', () => {
        const err = refusal(() => resolveBookLibrary('grimmory', [lib('1', 'Fiction'), lib('2', 'Comics')], 'Poetry'));
        expect(err.kind).toBe('NotFound');
        expect(err.message).toMatch(/^grimmory not found: grimmory has no library "Poetry"/);
        expect(err.remedy).toContain('Fiction (id 1), Comics (id 2)');
    });

    it('reports any library name against an empty list as not found', () => {
        const err = refusal(() => resolveBookLibrary('grimmory', [], 'Fiction'));
        expect(err.kind).toBe('NotFound');
        expect(err.message).toMatch(/^grimmory not found: grimmory has no library "Fiction"/);
        expect(err.remedy).toBe('grimmory has no libraries.');
    });

    it('resolves unambiguous matches by id, case-insensitive name, or matching self-id', () => {
        const libs = [lib('1', 'Fiction'), lib('2', 'Comics')];
        expect(resolveBookLibrary('grimmory', libs, '1').id).toBe('1');
        expect(resolveBookLibrary('grimmory', libs, 'comics').id).toBe('2');
        expect(resolveBookLibrary('grimmory', [lib('7', '7')], '7').id).toBe('7');
    });
});
