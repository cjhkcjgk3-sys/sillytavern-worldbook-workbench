import assert from 'node:assert/strict';
import test from 'node:test';
import {
    classifyRepoStatus,
    DEFAULT_PERSONAL_REPOS,
    deriveFolderName,
    indexInstalledExtensions,
    isSelfRepo,
    mergeDefaultRepos,
    normalizeRepoUrl,
    normalizeSettings,
} from './core.js';
import { createExtensionsApiClient } from './client.js';

test('normalizeRepoUrl strips embedded credentials and rejects unsafe schemes', () => {
    const ok = normalizeRepoUrl('https://user:token123@github.com/cjhkcjgk3-sys/sillytavern-worldbook-workbench.git/');
    assert.equal(ok.ok, true);
    assert.equal(ok.url, 'https://github.com/cjhkcjgk3-sys/sillytavern-worldbook-workbench.git');
    assert.equal(ok.compareKey, 'https://github.com/cjhkcjgk3-sys/sillytavern-worldbook-workbench');
    assert.equal(ok.folderName, 'sillytavern-worldbook-workbench');
    assert.ok(!ok.url.includes('token123'));

    assert.equal(normalizeRepoUrl('javascript:alert(1)').ok, false);
    assert.equal(normalizeRepoUrl('file:///C:/foo/bar').ok, false);
    assert.equal(normalizeRepoUrl('https://github.com/').ok, false);
    assert.equal(deriveFolderName('https://github.com/a/my-plugin.git'), 'my-plugin');
});

test('normalizeSettings seeds 6 default repos once and preserves intentional removals', () => {
    const fresh = normalizeSettings({});
    assert.equal(fresh.autoSeeded, true);
    assert.equal(fresh.repos.length, DEFAULT_PERSONAL_REPOS.length);
    assert.equal(fresh.repos.length, 6);
    assert.equal(fresh.repos.filter(isSelfRepo).length, 1);

    // User deleted 5 repos; reload must NOT resurrect them.
    const trimmed = normalizeSettings({ autoSeeded: true, repos: [fresh.repos[0]] });
    assert.equal(trimmed.repos.length, 1);

    // Explicit restore adds only missing defaults without duplicating existing ones.
    const merged = mergeDefaultRepos(trimmed.repos);
    assert.equal(merged.added, 5);
    assert.equal(merged.repos.length, 6);
});

test('indexInstalledExtensions prefers local user extension over global copy', () => {
    const map = indexInstalledExtensions([
        { type: 'system', name: 'expressions' },
        { type: 'global', name: 'third-party/sillytavern-red-pen' },
        { type: 'local', name: 'third-party/sillytavern-red-pen' },
        { type: 'global', name: 'third-party/st-endpoint-switcher' },
    ]);
    assert.equal(map.has('expressions'), false);
    assert.equal(map.get('sillytavern-red-pen').type, 'local');
    assert.equal(map.get('sillytavern-red-pen').global, false);
    assert.equal(map.get('st-endpoint-switcher').global, true);
});

test('classifyRepoStatus handles all states including SillyTavern non-git fake up-to-date trap', () => {
    const repo = DEFAULT_PERSONAL_REPOS[0];
    assert.equal(classifyRepoStatus({ repo, installedEntry: null }).state, 'not_installed');

    const inst = { folderName: 'sillytavern-worldbook-workbench', apiName: 'sillytavern-worldbook-workbench', global: false };
    assert.equal(classifyRepoStatus({ repo, installedEntry: inst }).state, 'unknown');
    assert.equal(classifyRepoStatus({ repo, installedEntry: inst, checkError: '网络超时' }).state, 'error');

    // Crucial SillyTavern trap: missing .git returns isUpToDate: true with empty hash and remoteUrl
    const noGit = classifyRepoStatus({
        repo,
        installedEntry: inst,
        versionInfo: { currentBranchName: '', currentCommitHash: '', isUpToDate: true, remoteUrl: '' },
    });
    assert.equal(noGit.state, 'no_git');
    assert.equal(noGit.canUpdate, false);

    // Remote URL mismatch must block updates
    const mismatch = classifyRepoStatus({
        repo,
        installedEntry: inst,
        versionInfo: {
            currentBranchName: 'main',
            currentCommitHash: 'abcdef123456',
            isUpToDate: false,
            remoteUrl: 'https://github.com/someone-else/fork.git',
        },
    });
    assert.equal(mismatch.state, 'remote_mismatch');
    assert.equal(mismatch.canUpdate, false);

    // Normal update available (.git suffix ignored on compare)
    const upd = classifyRepoStatus({
        repo,
        installedEntry: inst,
        versionInfo: {
            currentBranchName: 'main',
            currentCommitHash: 'abcdef123456',
            isUpToDate: false,
            remoteUrl: `${repo.url}.git`,
        },
    });
    assert.equal(upd.state, 'update_available');
    assert.equal(upd.canUpdate, true);
    assert.equal(upd.shortHash, 'abcdef1');

    const ok = classifyRepoStatus({
        repo,
        installedEntry: inst,
        versionInfo: {
            currentBranchName: 'main',
            currentCommitHash: '1234567890ab',
            isUpToDate: true,
            remoteUrl: repo.url,
        },
    });
    assert.equal(ok.state, 'up_to_date');
    assert.equal(ok.canUpdate, false);
});

test('createExtensionsApiClient wraps SillyTavern endpoints and surfaces plain-text errors', async () => {
    const calls = [];
    const client = createExtensionsApiClient({
        fetchImpl: async (url, init) => {
            calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
            if (url === '/api/extensions/discover') {
                return { ok: true, async json() { return [{ type: 'local', name: 'third-party/st-endpoint-switcher' }]; } };
            }
            if (url === '/api/extensions/install') {
                return { ok: false, status: 409, async text() { return 'Directory already exists'; } };
            }
            if (url === '/api/extensions/update') {
                return { ok: true, async json() { return { shortCommitHash: '1a65250', isUpToDate: false }; } };
            }
            return { ok: true, async json() { return { currentBranchName: 'main', currentCommitHash: 'fa72e5a', isUpToDate: false, remoteUrl: 'https://github.com/u/r' }; } };
        },
    });

    const list = await client.discover();
    assert.equal(list.length, 1);

    await assert.rejects(() => client.install('https://github.com/u/r'), /Directory already exists/);
    const upd = await client.update('st-endpoint-switcher', { global: false });
    assert.equal(upd.shortCommitHash, '1a65250');
    assert.equal(calls[1].body.global, false);
    assert.equal(calls[2].body.extensionName, 'st-endpoint-switcher');
});
