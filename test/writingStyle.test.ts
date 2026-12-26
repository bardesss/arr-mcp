import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The project's copy carries no em dashes, and no en dashes used as dashes:
 * see "Writing" in CONTRIBUTING.md. This covers everything a person or a
 * client reads (tool output, descriptions, the config UI, the docs), and the
 * comments in the source, the tests, the scripts and the config files with it.
 * Left out: CHANGELOG.md, which is release-please's, and test/fixtures, which
 * holds what the services really answered.
 */
const root = join(import.meta.dirname, '..');

function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walk(path) : [path];
    });
}

const files = [
    ...walk(join(root, 'src')),
    ...walk(join(root, 'scripts')),
    ...walk(join(root, 'test')).filter(path => !path.startsWith(join(root, 'test', 'fixtures') + sep)),
    ...readdirSync(join(root, 'docs'))
        .filter(name => name.endsWith('.md'))
        .map(name => join(root, 'docs', name)),
    ...['README.md', 'CONTRIBUTING.md', 'RELEASING.md', 'SECURITY.md'].map(name => join(root, name)),
    ...walk(join(root, '.github')),
    ...walk(join(root, 'proxmox')),
    join(root, 'unraid', 'arr-mcp.xml'),
    ...[
        '.gitignore',
        'Dockerfile',
        'docker-compose.example.yml',
        'eslint.config.mjs',
        'tsconfig.json',
        'vitest.config.ts'
    ].map(name => join(root, name))
];

describe('writing style', () => {
    it('uses no em dashes or en dashes in source, tests, scripts, docs or config files', () => {
        const hits = files.flatMap(file =>
            readFileSync(file, 'utf8')
                .split('\n')
                .flatMap((line, i) => (/[\u2013\u2014]/.test(line) ? [`${relative(root, file)}:${i + 1}`] : []))
        );
        expect(hits).toEqual([]);
    });
});
