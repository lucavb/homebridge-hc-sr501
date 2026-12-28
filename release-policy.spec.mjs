import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { URL } from 'node:url';
import { analyzeCommits } from '@semantic-release/commit-analyzer';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const renovateText = await readFile(new URL('./renovate.json5', import.meta.url), 'utf8');
const renovateSource = ts.createSourceFile(
    'renovate.ts',
    `const config = (${renovateText});`,
    ts.ScriptTarget.Latest,
    true,
);
const renovateObject = renovateSource.statements[0].declarationList.declarations[0].initializer.expression;
const getProperty = (object, name) =>
    object.properties.find((property) => property.name?.getText(renovateSource) === name)?.initializer;
const packageRules = getProperty(renovateObject, 'packageRules').elements;
const stringValues = (array) => array?.elements.map((value) => value.text) ?? [];

const config = JSON.parse(await readFile(new URL('./.releaserc.json', import.meta.url), 'utf8'));
const analyzerOptions = config.plugins.find(
    (plugin) => Array.isArray(plugin) && plugin[0] === '@semantic-release/commit-analyzer',
)[1];
const logger = { log() {} };

async function releaseFor(message) {
    return analyzeCommits(analyzerOptions, {
        cwd: process.cwd(),
        logger,
        commits: [{ message, hash: 'test' }],
    });
}

describe('release policy', () => {
    it('marks Renovate runtime dependency updates as fixes', () => {
        const rule = packageRules.find(
            (item) =>
                stringValues(getProperty(item, 'matchDepTypes')).includes('dependencies') &&
                getProperty(item, 'semanticCommitType')?.text === 'fix',
        );
        expect(rule).toBeDefined();
        expect(stringValues(getProperty(rule, 'matchDepTypes'))).toContain('optionalDependencies');
    });

    it('marks Renovate development dependency updates as chores', () => {
        const rule = packageRules.find(
            (item) =>
                stringValues(getProperty(item, 'matchDepTypes')).includes('devDependencies') &&
                getProperty(item, 'semanticCommitType')?.text === 'chore',
        );
        expect(rule).toBeDefined();
    });

    it('groups non-security runtime patch and minor updates', () => {
        const group = packageRules.find((item) => getProperty(item, 'groupName')?.text === 'runtime dependencies');
        expect(group).toBeDefined();
        expect(stringValues(getProperty(group, 'matchDepTypes'))).toEqual(['dependencies', 'optionalDependencies']);
        expect(stringValues(getProperty(group, 'matchUpdateTypes'))).toEqual(['minor', 'patch']);
        expect(stringValues(getProperty(group, 'matchJsonata'))).toContain(
            'isVulnerabilityAlert = true ? false : true',
        );
    });

    it('releases runtime dependency fixes as patches', async () => {
        await expect(releaseFor('fix(deps): update zod')).resolves.toBe('patch');
    });

    it('treats any manually labeled fix(deps) as a patch', async () => {
        await expect(releaseFor('fix(deps): update vite lock to 8.3.7')).resolves.toBe('patch');
    });

    it('treats breaking dependency changes as major releases', async () => {
        await expect(releaseFor('fix(deps): change API\n\nBREAKING CHANGE: API removed')).resolves.toBe('major');
    });

    it.each(['chore(deps): update eslint', 'build(deps): update build tool', 'docs: update readme'])(
        'does not release for %s',
        async (message) => {
            await expect(releaseFor(message)).resolves.toBeNull();
        },
    );

    it.each([
        ['fix: repair sensor', 'patch'],
        ['perf: reduce work', 'patch'],
        ['feat: add feature', 'minor'],
        ['fix(deps)!: remove old support', 'major'],
        ['chore(deps): remove old support\n\nBREAKING CHANGE: old support removed', 'major'],
    ])('analyzes %s as %s', async (message, expected) => {
        await expect(releaseFor(message)).resolves.toBe(expected);
    });
});
