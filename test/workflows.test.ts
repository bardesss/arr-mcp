import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = join(import.meta.dirname, '..');
const dir = join(root, '.github/workflows');

interface Step {
    name?: string;
    uses?: string;
    run?: string;
    with?: Record<string, string>;
}
interface Job {
    permissions?: Record<string, string>;
    steps?: Step[];
}
interface Workflow {
    on: Record<string, unknown>;
    permissions?: Record<string, string>;
    jobs: Record<string, Job>;
}

const wf = (f: string): Workflow => parse(readFileSync(join(dir, f), 'utf8')) as Workflow;
const files = readdirSync(dir).filter((f) => f.endsWith('.yml'));
const buildSteps = (f: string): Step[] =>
    Object.values(wf(f).jobs).flatMap((j) => (j.steps ?? []).filter((s) => s.uses?.startsWith('docker/build-push-action@')));

describe('the GitHub workflows', () => {
    it('runs CI on pull requests only', () => {
        expect(Object.keys(wf('ci.yml').on)).toEqual(['pull_request']);
    });

    // A PR opened by the default GITHUB_TOKEN raises no `pull_request` event, so
    // it arrives without its required checks. Dispatching ci.yml does not help:
    // those check runs land on the commit but never count for the PR (#770).
    // The drift PR is opened with a PAT instead, which does raise the event.
    it('opens the drift PR with the DRIFT_PR_TOKEN PAT, not a dispatch', () => {
        const drift = wf('openapi-drift.yml');
        expect(drift.permissions?.actions).toBeUndefined();
        const steps = Object.values(drift.jobs).flatMap((j) => j.steps ?? []);
        const pr = steps.find((s) => s.uses?.startsWith('peter-evans/create-pull-request@'));
        expect(pr?.with?.token).toContain('secrets.DRIFT_PR_TOKEN');
        expect(steps.some((s) => s.run?.includes('gh workflow run'))).toBe(false);
    });

    it('interpolates no expression into a shell script', () => {
        for (const file of files) {
            for (const job of Object.values(wf(file).jobs)) {
                for (const step of job.steps ?? []) {
                    if (step.run === undefined) continue;
                    expect(step.run, `${file} ${step.name ?? step.run.slice(0, 40)}`).not.toContain('${{');
                }
            }
        }
    });

    it('caches every image build under its own scope', () => {
        const scopes: Record<string, string[]> = { 'ci.yml': ['amd64', 'arm64'], 'release.yml': ['release'] };
        for (const [file, expected] of Object.entries(scopes)) {
            const steps = buildSteps(file);
            expect(steps, file).toHaveLength(expected.length);
            steps.forEach((step, i) => {
                expect(step.with?.['cache-from'], file).toMatch(/type=gha,scope=\S+/);
                // #551: a token that cannot write the cache must not fail the build
                expect(step.with?.['cache-to'], file).toMatch(/^type=gha,mode=max,scope=\S+,ignore-error=true$/);
                expect(step.with?.['cache-to'], file).toContain(`scope=${expected[i]},`);
            });
        }
    });

    it('lets a preview build read the release cache and write none', () => {
        // The repo cache is capped at 10 GB, and throwaway preview layers
        // would push out the release cache every other build reads.
        const steps = buildSteps('preview.yml');
        expect(steps).toHaveLength(1);
        expect(steps[0]!.with?.['cache-from']).toMatch(/^type=gha,scope=release\s*$/);
        expect(steps[0]!.with?.['cache-to']).toBeUndefined();
    });

    it('grants release permissions per job', () => {
        const release = wf('release.yml');
        expect(release.permissions).toEqual({});
        for (const [name, job] of Object.entries(release.jobs)) expect(job.permissions, name).toBeTypeOf('object');
        expect(release.jobs['image']!.permissions).toEqual({
            contents: 'read',
            packages: 'write',
            'id-token': 'write',
            attestations: 'write'
        });
        expect(release.jobs['release-please']!.permissions).toEqual({ contents: 'write', 'pull-requests': 'write' });
    });
});
