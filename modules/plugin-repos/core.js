export const DEFAULT_PERSONAL_REPOS = Object.freeze([
    Object.freeze({
        id: 'repo_workbench',
        displayName: '酒馆工作台 (主力)',
        url: 'https://github.com/cjhkcjgk3-sys/sillytavern-worldbook-workbench',
        branch: '',
        description: '世界书协作、自动开关、更新器、体检、审校改写、替换设定与统计',
        isSelf: true,
    }),
    Object.freeze({
        id: 'repo_role_card_batch',
        displayName: '角色卡批量生成 (独立版)',
        url: 'https://github.com/cjhkcjgk3-sys/st-role-card-batch',
        branch: '',
        description: '自动/手动双模式、暂移区、名录跳过；启用时请关工作台同名模块',
        isSelf: false,
    }),
    Object.freeze({
        id: 'repo_red_pen',
        displayName: '红笔标记 (独立版)',
        url: 'https://github.com/cjhkcjgk3-sys/sillytavern-red-pen',
        branch: '',
        description: '跨消息标记并支持总开关控制注入',
        isSelf: false,
    }),
    Object.freeze({
        id: 'repo_endpoint_switcher',
        displayName: 'API 接入点快切',
        url: 'https://github.com/cjhkcjgk3-sys/st-endpoint-switcher',
        branch: '',
        description: '接入点与模型解绑快切',
        isSelf: false,
    }),
    Object.freeze({
        id: 'repo_worldbook_switch',
        displayName: '世界书开关管理 (独立版)',
        url: 'https://github.com/cjhkcjgk3-sys/worldbook-switch-manager',
        branch: '',
        description: '独立版冷却冻结管理；与工作台自动开关二选一',
        isSelf: false,
    }),
    Object.freeze({
        id: 'repo_screen_awake',
        displayName: '屏幕常亮保活 (可选)',
        url: 'https://github.com/cjhkcjgk3-sys/sillydroid-screen-awake',
        branch: '',
        description: '仅在需要切后台跑批量任务时按需安装',
        isSelf: false,
    }),
]);

export function normalizeRepoUrl(raw) {
    const input = String(raw ?? '').trim();
    if (!input) return { ok: false, error: '仓库地址不能为空。' };
    let parsed;
    try {
        parsed = new URL(input);
    } catch {
        return { ok: false, error: '请输入有效的 http/https Git 仓库链接。' };
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
        return { ok: false, error: '仅支持 http:// 或 https:// 协议的仓库链接。' };
    }
    // Strip embedded credentials so tokens/passwords are never stored or displayed.
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    parsed.search = '';
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (!cleanPath || cleanPath === '/') {
        return { ok: false, error: '链接中缺少仓库路径。' };
    }
    parsed.pathname = cleanPath;
    const url = parsed.toString().replace(/\/+$/, '');
    const compareKey = url.replace(/\.git$/i, '').toLowerCase();
    const folderName = deriveFolderName(url);
    if (!folderName) {
        return { ok: false, error: '无法从链接解析出插件目录名。' };
    }
    return { ok: true, url, compareKey, folderName };
}

export function deriveFolderName(rawUrl) {
    try {
        const parsed = new URL(String(rawUrl ?? '').trim());
        const segments = parsed.pathname.split('/').filter(Boolean);
        if (!segments.length) return '';
        const last = segments[segments.length - 1].replace(/\.git$/i, '');
        const clean = last.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim();
        if (!clean || clean === '.' || clean === '..') return '';
        return clean;
    } catch {
        return '';
    }
}

export function normalizeCompareKey(rawUrl) {
    const res = normalizeRepoUrl(rawUrl);
    return res.ok ? res.compareKey : '';
}

export function isSelfRepo(repo) {
    const folder = deriveFolderName(repo?.url || '');
    return Boolean(repo?.isSelf || folder.toLowerCase() === 'sillytavern-worldbook-workbench');
}

export function normalizeRepoEntry(raw, idx = 0) {
    const norm = normalizeRepoUrl(raw?.url);
    if (!norm.ok) return null;
    const displayName = String(raw?.displayName ?? '').trim() || norm.folderName;
    const branch = String(raw?.branch ?? '').trim();
    const description = String(raw?.description ?? '').trim();
    return {
        id: String(raw?.id ?? `repo_${idx}_${norm.folderName}`).trim() || `repo_${idx}`,
        displayName: displayName.slice(0, 80),
        url: norm.url,
        branch: branch.slice(0, 80),
        description: description.slice(0, 160),
        isSelf: norm.folderName.toLowerCase() === 'sillytavern-worldbook-workbench',
    };
}

export function normalizeSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const autoSeeded = Boolean(src.autoSeeded);
    if (!autoSeeded && !Array.isArray(src.repos)) {
        return {
            autoSeeded: true,
            repos: DEFAULT_PERSONAL_REPOS.map(r => ({ ...r })),
        };
    }
    const seen = new Set();
    const repos = [];
    for (const [idx, item] of (Array.isArray(src.repos) ? src.repos : []).entries()) {
        const clean = normalizeRepoEntry(item, idx);
        if (!clean) continue;
        const key = normalizeCompareKey(clean.url);
        if (seen.has(key)) continue;
        seen.add(key);
        repos.push(clean);
    }
    return {
        autoSeeded: true,
        repos,
    };
}

export function mergeDefaultRepos(existingRepos) {
    const seen = new Set();
    const out = [];
    for (const item of Array.isArray(existingRepos) ? existingRepos : []) {
        const clean = normalizeRepoEntry(item, out.length);
        if (!clean) continue;
        const key = normalizeCompareKey(clean.url);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(clean);
    }
    let added = 0;
    for (const def of DEFAULT_PERSONAL_REPOS) {
        const key = normalizeCompareKey(def.url);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ ...def });
        added += 1;
    }
    return { repos: out, added };
}

export function indexInstalledExtensions(discoveredList) {
    const map = new Map();
    for (const item of Array.isArray(discoveredList) ? discoveredList : []) {
        if (!item || typeof item.name !== 'string') continue;
        if (!item.name.startsWith('third-party/')) continue;
        const folderName = item.name.slice('third-party/'.length);
        if (!folderName) continue;
        const key = folderName.toLowerCase();
        // Local user extension overrides global extension in SillyTavern.
        if (!map.has(key) || item.type === 'local') {
            map.set(key, {
                folderName,
                type: item.type || 'local',
                global: item.type === 'global',
                apiName: folderName,
            });
        }
    }
    return map;
}

/**
 * Classify a personal repo card against discovered extensions and optional `/api/extensions/version` result.
 * Critically distinguishes SillyTavern's fake "isUpToDate: true" returned for non-git folders (empty commit hash).
 */
export function classifyRepoStatus({ repo, installedEntry = null, versionInfo = null, checkError = '' }) {
    if (!installedEntry) {
        return {
            state: 'not_installed',
            label: '未安装',
            detail: '点击即可从仓库克隆安装，无需手贴链接。',
            tone: 'muted',
            canInstall: true,
            canUpdate: false,
            shortHash: '',
            branch: '',
        };
    }

    if (checkError) {
        return {
            state: 'error',
            label: '检查失败',
            detail: checkError,
            tone: 'warn',
            canInstall: false,
            canUpdate: false,
            shortHash: '',
            branch: '',
        };
    }

    if (!versionInfo) {
        return {
            state: 'unknown',
            label: '已安装（待检查）',
            detail: installedEntry.global ? '全局扩展目录' : '用户扩展目录',
            tone: 'info',
            canInstall: false,
            canUpdate: true,
            shortHash: '',
            branch: '',
        };
    }

    const commit = String(versionInfo.currentCommitHash ?? '').trim();
    const remoteUrl = String(versionInfo.remoteUrl ?? '').trim();
    const branch = String(versionInfo.currentBranchName ?? '').trim();
    const shortHash = commit ? commit.slice(0, 7) : '';

    if (!commit && !remoteUrl) {
        return {
            state: 'no_git',
            label: '缺仓库记录（无 .git）',
            detail: '当前目录是直接拷贝的，无法自动拉取；如需后续一键更新，请备份后删除旧目录再点安装重新克隆。',
            tone: 'warn',
            canInstall: false,
            canUpdate: false,
            shortHash: '',
            branch: '',
        };
    }

    const expectedKey = normalizeCompareKey(repo?.url);
    const actualKey = normalizeCompareKey(remoteUrl);
    if (expectedKey && actualKey && expectedKey !== actualKey) {
        return {
            state: 'remote_mismatch',
            label: '远端地址不一致',
            detail: `当前目录指向 ${remoteUrl}，已阻止误更新。`,
            tone: 'warn',
            canInstall: false,
            canUpdate: false,
            shortHash,
            branch,
        };
    }

    if (versionInfo.isUpToDate === false) {
        return {
            state: 'update_available',
            label: '有新版本可更新',
            detail: `${branch || '默认分支'} · 当前 ${shortHash || '未知'}`,
            tone: 'ok',
            canInstall: false,
            canUpdate: true,
            shortHash,
            branch,
        };
    }

    return {
        state: 'up_to_date',
        label: '已是最新',
        detail: `${branch || '默认分支'} · ${shortHash || '未知'}`,
        tone: 'info',
        canInstall: false,
        canUpdate: false,
        shortHash,
        branch,
    };
}
