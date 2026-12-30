import {
    classifyRepoStatus,
    deriveFolderName,
    indexInstalledExtensions,
    isSelfRepo,
    mergeDefaultRepos,
    normalizeCompareKey,
    normalizeRepoUrl,
    normalizeSettings,
} from './core.js';
import { createExtensionsApiClient } from './client.js';

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

export async function mount(modCtx) {
    const hasDom = typeof document !== 'undefined';
    if (hasDom) modCtx.loadStyle(new URL('./style.css', import.meta.url).href);

    const rawCfg = modCtx.getModuleSettings();
    const cfg = Object.assign(rawCfg, normalizeSettings(rawCfg));
    const getCtx = () => modCtx.getHostContext();
    const getHeaders = () => {
        const c = getCtx();
        return typeof c?.getRequestHeaders === 'function'
            ? c.getRequestHeaders()
            : { 'Content-Type': 'application/json' };
    };
    const api = createExtensionsApiClient({
        fetchImpl: modCtx.hostApis?.extensionsFetchImpl ?? null,
        getHeaders,
    });

    let panel = null;
    let content, addBtn, pendingDiscovery;
    let statusText = '';
    let busy = false;
    let needsReload = false;
    let installedMap = new Map(); // lowercase folderName -> entry
    const versionCache = new Map(); // repo.id -> { versionInfo, checkError }

    function saveCfg() {
        modCtx.saveSettings?.();
    }

    function setStatus(msg) {
        statusText = msg;
        const node = panel?.querySelector('[data-pr-status]');
        if (node) node.textContent = msg;
    }

    async function refreshDiscovery() {
        const list = await api.discover();
        installedMap = indexInstalledExtensions(list);
    }

    function getInstalled(repo) {
        const folder = deriveFolderName(repo?.url);
        return folder ? (installedMap.get(folder.toLowerCase()) ?? null) : null;
    }

    function statusOf(repo) {
        const cached = versionCache.get(repo.id);
        return classifyRepoStatus({
            repo,
            installedEntry: getInstalled(repo),
            versionInfo: cached?.versionInfo ?? null,
            checkError: cached?.checkError ?? '',
        });
    }

    async function checkAllInstalled() {
        if (busy) return;
        busy = true;
        render();
        setStatus('正在获取已安装扩展列表并检查远端更新…');
        try {
            await refreshDiscovery();
            let checked = 0;
            let updatable = 0;
            let noGit = 0;
            for (const repo of cfg.repos) {
                const inst = getInstalled(repo);
                if (!inst) {
                    versionCache.delete(repo.id);
                    continue;
                }
                checked += 1;
                try {
                    const info = await api.checkVersion(inst.apiName, { global: inst.global });
                    versionCache.set(repo.id, { versionInfo: info, checkError: '' });
                    const st = statusOf(repo);
                    if (st.state === 'update_available') updatable += 1;
                    else if (st.state === 'no_git') noGit += 1;
                } catch (err) {
                    versionCache.set(repo.id, { versionInfo: null, checkError: err?.message || '检查失败' });
                }
            }
            const parts = [`已检查 ${checked} 个已装插件`];
            if (updatable) parts.push(`${updatable} 个有更新`);
            if (noGit) parts.push(`${noGit} 个缺少 .git 无法直接拉取`);
            setStatus(parts.join('，') + '。');
        } catch (err) {
            setStatus(err?.message || '检查扩展列表失败。');
        } finally {
            busy = false;
            render();
        }
    }

    async function handleInstall(repo) {
        if (busy) return;
        busy = true;
        render();
        setStatus(`正在从仓库拉取安装「${repo.displayName}」…`);
        try {
            const res = await api.install(repo.url, { global: false, branch: repo.branch || '' });
            await refreshDiscovery();
            versionCache.delete(repo.id);
            needsReload = true;
            setStatus(`已安装「${res?.display_name || repo.displayName}」${res?.version ? ` v${res.version}` : ''}，刷新页面后生效。`);
        } catch (err) {
            setStatus(`安装「${repo.displayName}」失败：${err?.message || '未知错误'}`);
        } finally {
            busy = false;
            render();
        }
    }

    async function handleUpdateOne(repo, { silentBusy = false } = {}) {
        const inst = getInstalled(repo);
        if (!inst) return { ok: false, error: '尚未安装' };
        if (!silentBusy) {
            if (busy) return { ok: false, error: '忙' };
            busy = true;
            render();
        }
        setStatus(`正在拉取「${repo.displayName}」更新…`);
        try {
            const res = await api.update(inst.apiName, { global: inst.global });
            if (res && !res.isUpToDate) needsReload = true;
            // Re-read version metadata so badge reflects latest commit.
            try {
                const info = await api.checkVersion(inst.apiName, { global: inst.global });
                versionCache.set(repo.id, { versionInfo: info, checkError: '' });
            } catch {
                versionCache.delete(repo.id);
            }
            const selfHint = isSelfRepo(repo) ? '（工作台自身已更新，请点下方刷新页面加载新版）' : '';
            setStatus(res?.isUpToDate
                ? `「${repo.displayName}」已是最新（${res?.shortCommitHash || ''}）。`
                : `已更新「${repo.displayName}」至 ${res?.shortCommitHash || '最新'} ${selfHint}`);
            return { ok: true, updated: !res?.isUpToDate };
        } catch (err) {
            const msg = err?.message || '拉取失败';
            setStatus(`更新「${repo.displayName}」失败：${msg}`);
            return { ok: false, error: msg };
        } finally {
            if (!silentBusy) {
                busy = false;
                render();
            }
        }
    }

    async function handleUpdateAll() {
        if (busy) return;
        const targets = cfg.repos.filter(repo => statusOf(repo).state === 'update_available');
        if (!targets.length) {
            setStatus('当前没有检测到待更新插件，可先点「检查远端更新」。');
            return;
        }
        busy = true;
        render();
        let updated = 0;
        const failed = [];
        for (const repo of targets) {
            const res = await handleUpdateOne(repo, { silentBusy: true });
            if (res.ok && res.updated) updated += 1;
            else if (!res.ok) failed.push(repo.displayName);
        }
        if (failed.length) {
            setStatus(`已更新 ${updated} 个，失败 ${failed.length} 个：${failed.join('、')}`);
        } else {
            setStatus(`全部完成：已更新 ${updated} 个插件${needsReload ? '，请刷新页面生效。' : '。'}`);
        }
        busy = false;
        render();
    }

    async function copyUrl(url) {
        try {
            if (globalThis.navigator?.clipboard?.writeText) {
                await globalThis.navigator.clipboard.writeText(url);
                setStatus('已复制仓库链接。');
                return;
            }
        } catch {}
        setStatus(`请手动复制：${url}`);
    }

    function render() {
        if (!panel) return;
        content.replaceChildren();
        if (addBtn) addBtn.disabled = busy;

        const topBar = el('div', 'wbw-pr-actions');
        const checkBtn = el('button', 'menu_button', busy ? '处理中…' : '检查远端更新');
        checkBtn.type = 'button';
        checkBtn.disabled = busy;
        checkBtn.addEventListener('click', () => { void checkAllInstalled(); });

        const updatableCount = cfg.repos.filter(r => statusOf(r).state === 'update_available').length;
        const updateAllBtn = el('button', 'menu_button', updatableCount ? `一键更新 (${updatableCount})` : '一键更新');
        updateAllBtn.type = 'button';
        updateAllBtn.disabled = busy || updatableCount === 0;
        updateAllBtn.addEventListener('click', () => { void handleUpdateAll(); });

        const restoreBtn = el('button', 'menu_button', '补回默认 6 个');
        restoreBtn.type = 'button';
        restoreBtn.disabled = busy;
        restoreBtn.addEventListener('click', () => {
            const merged = mergeDefaultRepos(cfg.repos);
            cfg.repos = merged.repos;
            cfg.autoSeeded = true;
            saveCfg();
            setStatus(merged.added ? `已补回 ${merged.added} 个默认仓库书签。` : '默认 6 个仓库均已在列表中。');
            render();
        });
        topBar.append(checkBtn, updateAllBtn, restoreBtn);
        content.append(topBar);

        if (needsReload) {
            const reloadBox = el('div', 'wbw-pr-reload');
            reloadBox.append(el('span', '', '插件文件已更新，刷新页面即可加载新版（包含工作台自身）。'));
            const reloadBtn = el('button', 'menu_button', '立即刷新页面');
            reloadBtn.type = 'button';
            reloadBtn.addEventListener('click', () => globalThis.location?.reload?.());
            reloadBox.append(reloadBtn);
            content.append(reloadBox);
        }

        const stNode = el('div', 'wbw-pr-status', statusText);
        stNode.dataset.prStatus = '';
        content.append(stNode);

        const list = el('div', 'wbw-pr-list');
        for (const repo of cfg.repos) {
            const info = statusOf(repo);
            const card = el('div', 'wbw-pr-card');
            const head = el('div', 'wbw-pr-card-head');
            const titleText = isSelfRepo(repo) ? `${repo.displayName} · 可自我更新` : repo.displayName;
            head.append(el('span', 'wbw-pr-name', titleText));
            const badge = el('span', 'wbw-pr-badge', info.label);
            badge.dataset.tone = info.tone;
            head.append(badge);
            card.append(head);

            card.append(el('div', 'wbw-pr-meta', `${repo.url}${repo.branch ? `（分支：${repo.branch}）` : ''}`));
            if (repo.description) card.append(el('div', 'wbw-pr-meta', repo.description));
            card.append(el('div', 'wbw-pr-meta', info.detail));

            const btns = el('div', 'wbw-pr-actions');
            if (info.canInstall) {
                const installBtn = el('button', 'menu_button', '一键安装');
                installBtn.type = 'button';
                installBtn.disabled = busy;
                installBtn.addEventListener('click', () => { void handleInstall(repo); });
                btns.append(installBtn);
            }
            if (info.canUpdate) {
                const updBtn = el('button', 'menu_button', info.state === 'update_available' ? '拉取更新' : '尝试拉取更新');
                updBtn.type = 'button';
                updBtn.disabled = busy;
                updBtn.addEventListener('click', () => { void handleUpdateOne(repo); });
                btns.append(updBtn);
            }
            const copyBtn = el('button', 'menu_button', '复制链接');
            copyBtn.type = 'button';
            copyBtn.addEventListener('click', () => { void copyUrl(repo.url); });
            btns.append(copyBtn);

            const delBtn = el('button', 'menu_button', '移除书签');
            delBtn.type = 'button';
            delBtn.disabled = busy;
            delBtn.title = '只从本清单移除，不会删除已安装的插件文件';
            delBtn.addEventListener('click', () => {
                cfg.repos = cfg.repos.filter(r => r.id !== repo.id);
                versionCache.delete(repo.id);
                saveCfg();
                setStatus(`已移除书签「${repo.displayName}」（未删除磁盘上的插件）。`);
                render();
            });
            btns.append(delBtn);

            card.append(btns);
            list.append(card);
        }
        content.append(list);

    }

    function mountForm() {
        const form = el('div', 'wbw-pr-form');
        const nameInput = el('input', 'text_pole');
        nameInput.type = 'text';
        nameInput.placeholder = '显示名称（可选）';
        const urlInput = el('input', 'text_pole');
        urlInput.type = 'url';
        urlInput.placeholder = 'https://github.com/用户名/仓库名';
        const branchInput = el('input', 'text_pole');
        branchInput.type = 'text';
        branchInput.placeholder = '分支（可选）';
        addBtn = el('button', 'menu_button', '添加仓库');
        addBtn.type = 'button';
        addBtn.disabled = busy;
        addBtn.addEventListener('click', () => {
            const norm = normalizeRepoUrl(urlInput.value);
            if (!norm.ok) {
                setStatus(norm.error);
                return;
            }
            if (cfg.repos.some(r => normalizeCompareKey(r.url) === norm.compareKey)) {
                setStatus('该仓库已在列表中。');
                return;
            }
            cfg.repos.push({
                id: `repo_${Date.now()}_${norm.folderName}`,
                displayName: nameInput.value.trim() || norm.folderName,
                url: norm.url,
                branch: branchInput.value.trim(),
                description: '',
                isSelf: norm.folderName.toLowerCase() === 'sillytavern-worldbook-workbench',
            });
            saveCfg();
            setStatus(`已保存仓库书签「${nameInput.value.trim() || norm.folderName}」。`);
            nameInput.value = urlInput.value = branchInput.value = '';
            render();
        });
        form.append(nameInput, urlInput, branchInput, addBtn);
        panel.append(form);

        panel.append(el('div', 'wbw-pr-meta', '说明：本面板直接调用酒馆原生扩展接口，不自动删除任何旧目录。工作台自身更新要求安装目录保留 .git；移除书签不会卸载已装插件。'));
    }

    if (hasDom) {
        panel = el('div', 'wbw-pr-panel');
        panel.dataset.modulePanel = modCtx.id;
        content = el('div', 'wbw-pr-panel');
        panel.append(content);
        mountForm();
        render();
        modCtx.mountPanel(panel);
    }

    return {
        element: panel,
        onPopupOpen: () => {
            if (busy || pendingDiscovery) return pendingDiscovery;
            busy = true;
            render();
            pendingDiscovery = refreshDiscovery().catch(error => {
                setStatus('扩展清单读取失败，可点“检查远端更新”重试。');
                throw error;
            }).finally(() => {
                pendingDiscovery = undefined;
                busy = false;
                if (panel) render();
            });
            return pendingDiscovery;
        },
        unmount() {
            panel?.remove();
            panel = null;
        },
    };
}
