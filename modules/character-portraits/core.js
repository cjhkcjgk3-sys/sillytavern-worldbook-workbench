/**
 * Pure character portrait matching, ephemeral turn tracking, payload injection,
 * tight-crop bounds calculation, and 2-in-1 full-body + face/eye sheet layout.
 * Zero DOM or SillyTavern imports — safe to unit-test directly in Node.
 */

export const ID = 'character_portraits';
export const SETTINGS_STORAGE_KEY = 'wbw_character_portraits_settings_v1';
export const SKIN_PREF_STORAGE_KEY = 'wbw_character_portraits_skin_prefs_v1';

export const DEFAULT_SETTINGS = Object.freeze({
    storageBackend: 'auto', // 'auto' | 'indexeddb' | 'server'
    sendMode: 'first_seen', // 'first_seen' | 'always_mentioned'
    maxImagesPerRequest: 2,
    scanMessageCount: 2,
    detailLevel: 'high', // 'high' | 'low'
    bgColor: '#D8DCE3',
    maxLongSide: 1200,
    quality: 0.9,
    includePromptHint: true,
    trimAlpha: true,
    showSendToast: true,
});

const CJK_RE = /[\u4e00-\u9fff]/;
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_]/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,80}$/;

const BUILTIN_COMPOUNDS = Object.freeze([
    '女仆长', '侍女长', '骑士长', '副团长', '团长', '队长', '舰队长',
    '执行官', '司令官', '副司令', '总指挥', '副会长', '学生会长',
    '热可可', '冰可可', '白百合', '黑百合', '主人公', '女主角', '男主角',
    '大小姐', '大姐头', '小公主', '二小姐', '三小姐',
]);

let _segmenter = null;
function getSegmenter() {
    if (_segmenter !== null) return _segmenter || null;
    try {
        _segmenter = typeof Intl?.Segmenter === 'function'
            ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
            : false;
    } catch {
        _segmenter = false;
    }
    return _segmenter || null;
}

export function normalizeSettings(raw = {}) {
    const clampInt = (val, min, max, fallback) => {
        const n = Math.trunc(Number(val));
        if (!Number.isFinite(n)) return fallback;
        return Math.max(min, Math.min(max, n));
    };
    const clampNum = (val, min, max, fallback) => {
        const n = Number(val);
        if (!Number.isFinite(n)) return fallback;
        return Math.max(min, Math.min(max, n));
    };
    const bgColor = HEX_COLOR_RE.test(String(raw?.bgColor ?? '').trim())
        ? String(raw.bgColor).trim().toUpperCase()
        : DEFAULT_SETTINGS.bgColor;
    return {
        storageBackend: ['auto', 'indexeddb', 'server'].includes(raw?.storageBackend) ? raw.storageBackend : 'auto',
        sendMode: raw?.sendMode === 'always_mentioned' ? 'always_mentioned' : 'first_seen',
        maxImagesPerRequest: clampInt(raw?.maxImagesPerRequest, 1, 6, DEFAULT_SETTINGS.maxImagesPerRequest),
        scanMessageCount: clampInt(raw?.scanMessageCount, 1, 4, DEFAULT_SETTINGS.scanMessageCount),
        detailLevel: raw?.detailLevel === 'low' ? 'low' : 'high',
        bgColor,
        maxLongSide: clampInt(raw?.maxLongSide, 512, 2048, DEFAULT_SETTINGS.maxLongSide),
        quality: Number(clampNum(raw?.quality, 0.6, 0.98, DEFAULT_SETTINGS.quality).toFixed(2)),
        includePromptHint: raw?.includePromptHint !== false,
        trimAlpha: raw?.trimAlpha !== false,
        showSendToast: raw?.showSendToast !== false,
    };
}

export function emptyManifest() {
    return {
        version: 1,
        updatedAt: Date.now(),
        characters: {},
    };
}

export const DEFAULT_PORTRAIT_HINT = '[以下立绘仅作本轮出场角色的整体视觉参考（包括发型发色、五官神态、瞳色细节、体型气质、服饰款式/配色/层叠结构及配饰鞋袜等全部可见特征）。请依据立绘准确还原角色整体形象并自然融入描写，不要在回复中提及“图片”或“参考板”。]';

const DEFAULT_SKIN_LABEL_RE = /^(原皮|默认|立绘|初始|基础|base|default|normal)$/i;
const WORK_PREFIX_RE = /^\[([^\]]+)\]\s*(.+)$/;

/**
 * Strip a single top-level wrapper folder shared by every path in a ZIP/folder batch
 * (e.g., `立绘包/企业_原皮.png`, `立绘包/企业_礼服.png` -> `企业_原皮.png`, `企业_礼服.png`).
 */
export function stripCommonRootFolder(paths = []) {
    const normalized = paths.map(p => String(p ?? '').replace(/\\/g, '/').replace(/^\/+/, ''));
    const withDir = normalized.filter(p => p.includes('/'));
    if (normalized.length < 2 || withDir.length !== normalized.length) return normalized;
    const firstRoot = normalized[0].split('/')[0];
    if (!firstRoot || normalized.some(p => !p.startsWith(`${firstRoot}/`))) return normalized;
    return normalized.map(p => p.slice(firstRoot.length + 1));
}

/**
 * Parse a portrait file path into `{ work, charName, skinLabel, isDefaultHint }`.
 * Examples (`folderMode = 'work'`, default):
 * - `企业.png` -> work '', charName '企业', skinLabel '原皮'
 * - `企业_礼服.png` / `企业-礼服.png` / `企业 礼服.png` / `企业（礼服）.png` -> charName '企业', skinLabel '礼服'
 * - `碧蓝航线/企业_泳装.png` -> work '碧蓝航线', charName '企业', skinLabel '泳装'
 * - `[碧蓝航线] 企业_婚纱.png` -> work '碧蓝航线', charName '企业', skinLabel '婚纱'
 * Examples (`folderMode = 'character'`):
 * - `企业/礼服.png` -> work '', charName '企业', skinLabel '礼服'
 * - `碧蓝航线/企业/礼服.png` -> work '碧蓝航线', charName '企业', skinLabel '礼服'
 */
export function parsePortraitFilename(rawPath, { folderMode = 'work' } = {}) {
    const clean = String(rawPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
    const parts = clean.split('/').filter(Boolean);
    const filename = parts.pop() || clean;
    const folders = parts;
    const stemRaw = filename.replace(/\.[^.]+$/, '').trim();

    let work = '';
    let stem = stemRaw;
    const workPrefix = stem.match(WORK_PREFIX_RE);
    if (workPrefix) {
        work = workPrefix[1].trim();
        stem = workPrefix[2].trim();
    }

    let charName = stem;
    let skinLabel = '原皮';

    if (folderMode === 'character' && folders.length >= 1) {
        charName = folders[folders.length - 1].trim();
        if (!work && folders.length >= 2) {
            work = folders[folders.length - 2].trim();
        }
        const cw = charName.match(WORK_PREFIX_RE);
        if (cw) {
            if (!work) work = cw[1].trim();
            charName = cw[2].trim();
        }
        skinLabel = stem || '原皮';
        // If user still named file `企业_礼服.png` inside `企业/`, strip duplicate leading charName
        const dupPrefix = stem.match(/^(.+?)[_\-\s]+(.+)$/);
        if (dupPrefix && dupPrefix[1].trim() === charName) {
            skinLabel = dupPrefix[2].trim();
        }
    } else {
        if (!work && folders.length >= 1) {
            work = folders[folders.length - 1].trim();
        }
        const parenMatch = stem.match(/^(.+?)\s*[（(]([^()（）]+)[)）]\s*$/);
        if (parenMatch) {
            charName = parenMatch[1].trim();
            skinLabel = parenMatch[2].trim();
        } else {
            const sepMatch = stem.match(/^(.+?)[_\-\s]+(.+)$/);
            if (sepMatch) {
                charName = sepMatch[1].trim();
                skinLabel = sepMatch[2].trim();
            } else {
                charName = stem;
                skinLabel = '原皮';
            }
        }
    }

    charName = charName || '未命名角色';
    skinLabel = skinLabel || '原皮';
    const isDefaultHint = DEFAULT_SKIN_LABEL_RE.test(skinLabel);
    return { work, charName, skinLabel, isDefaultHint };
}

export function findCharacterForImport(manifest, charName, work = '') {
    const targetName = String(charName ?? '').normalize('NFKC').trim().toLowerCase();
    const targetWork = String(work ?? '').normalize('NFKC').trim().toLowerCase();
    if (!targetName || !manifest?.characters) return null;
    let fallback = null;
    for (const ch of Object.values(manifest.characters)) {
        const cName = String(ch.name ?? '').normalize('NFKC').trim().toLowerCase();
        if (cName !== targetName) continue;
        const cWork = String(ch.work ?? '').normalize('NFKC').trim().toLowerCase();
        if (cWork === targetWork) return ch;
        if (!targetWork || !cWork) fallback ??= ch;
    }
    return fallback;
}

export function normalizeManifest(raw) {
    if (!raw || typeof raw !== 'object') return emptyManifest();
    const characters = {};
    if (raw.characters && typeof raw.characters === 'object') {
        for (const [id, ch] of Object.entries(raw.characters)) {
            if (!SAFE_ID_RE.test(id) || !ch || typeof ch !== 'object') continue;
            const skins = {};
            if (ch.skins && typeof ch.skins === 'object') {
                for (const [sid, s] of Object.entries(ch.skins)) {
                    if (!SAFE_ID_RE.test(sid) || !s || typeof s !== 'object') continue;
                    skins[sid] = {
                        id: sid,
                        label: String(s.label ?? sid).trim() || sid,
                        mimeType: String(s.mimeType ?? 'image/webp'),
                        file: String(s.file ?? ''),
                        bytes: Math.max(0, Math.trunc(Number(s.bytes) || 0)),
                        width: Math.max(0, Math.trunc(Number(s.width) || 0)),
                        height: Math.max(0, Math.trunc(Number(s.height) || 0)),
                        hasFaceInset: Boolean(s.hasFaceInset),
                        sha256: String(s.sha256 ?? ''),
                        updatedAt: Number(s.updatedAt) || 0,
                    };
                }
            }
            const name = String(ch.name ?? '').trim();
            if (!name) continue;
            const aliases = Array.isArray(ch.aliases)
                ? [...new Set(ch.aliases.map(x => String(x ?? '').trim()).filter(a => a && a !== name))]
                : [];
            const defaultSkinId = ch.defaultSkinId && skins[ch.defaultSkinId]
                ? ch.defaultSkinId
                : (Object.keys(skins)[0] || '');
            characters[id] = {
                id,
                name,
                aliases,
                work: String(ch.work ?? '').trim(),
                defaultSkinId,
                skins,
                updatedAt: Number(ch.updatedAt) || 0,
            };
        }
    }
    return {
        version: 1,
        updatedAt: Number(raw.updatedAt) || 0,
        characters,
    };
}

export function makeSafeId(prefix = 'char') {
    const cleanPrefix = String(prefix || 'id').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'id';
    const rand = Math.random().toString(36).slice(2, 8);
    return `${cleanPrefix}_${Date.now().toString(36)}_${rand}`;
}

export function parseAliasesInput(raw) {
    return [...new Set(
        String(raw ?? '')
            .split(/[,，、;；\n]+/)
            .map(s => s.trim())
            .filter(Boolean),
    )];
}

/**
 * Check whether `token` matches in `text` at a real CJK / ASCII word boundary.
 * Prevents short names like 「女仆」 from matching 「女仆长」 or 「米娅」 from matching 「阿米娅」.
 */
export function hasWholeWordMatch(text, token, extraCompounds = []) {
    const hay = String(text ?? '');
    const needle = String(token ?? '').trim();
    if (!hay || !needle) return { matched: false, count: 0, lastIndex: -1 };

    const isCjk = CJK_RE.test(needle);
    const haySearch = isCjk ? hay : hay.toLowerCase();
    const needleSearch = isCjk ? needle : needle.toLowerCase();
    const compounds = [...BUILTIN_COMPOUNDS, ...extraCompounds].filter(w => w.length > needle.length && w.includes(needle));

    // Precompute segment boundaries once per call when CJK segmenter is available.
    const seg = isCjk ? getSegmenter() : null;
    let boundaryStarts = null;
    let boundaryEnds = null;
    if (seg) {
        boundaryStarts = new Set([0]);
        boundaryEnds = new Set([hay.length]);
        for (const part of seg.segment(hay)) {
            boundaryStarts.add(part.index);
            boundaryEnds.add(part.index + part.segment.length);
        }
    }

    let count = 0;
    let lastIndex = -1;
    let from = 0;
    while (from <= haySearch.length - needleSearch.length) {
        const idx = haySearch.indexOf(needleSearch, from);
        if (idx < 0) break;
        const end = idx + needleSearch.length;
        let ok = true;

        if (!isCjk) {
            const leftChar = idx > 0 ? hay[idx - 1] : '';
            const rightChar = end < hay.length ? hay[end] : '';
            if (ASCII_WORD_CHAR_RE.test(needle[0]) && ASCII_WORD_CHAR_RE.test(leftChar)) ok = false;
            if (ASCII_WORD_CHAR_RE.test(needle[needle.length - 1]) && ASCII_WORD_CHAR_RE.test(rightChar)) ok = false;
        } else {
            // 1) Block known longer compounds containing this token at this span.
            for (const comp of compounds) {
                let cPos = 0;
                while (cPos <= hay.length - comp.length) {
                    const hit = hay.indexOf(comp, cPos);
                    if (hit < 0) break;
                    if (hit <= idx && hit + comp.length >= end) {
                        ok = false;
                        break;
                    }
                    cPos = hit + 1;
                }
                if (!ok) break;
            }
            // 2) Respect Intl.Segmenter word boundaries when both sides are CJK characters.
            if (ok && boundaryStarts && boundaryEnds) {
                const leftCjk = idx > 0 && CJK_RE.test(hay[idx - 1]);
                const rightCjk = end < hay.length && CJK_RE.test(hay[end]);
                if ((leftCjk && !boundaryStarts.has(idx)) || (rightCjk && !boundaryEnds.has(end))) {
                    ok = false;
                }
            }
            // 3) Avoid false positives for bare 1-char CJK tokens unless isolated from other CJK chars.
            if (ok && needle.length === 1) {
                const leftCjk = idx > 0 && CJK_RE.test(hay[idx - 1]);
                const rightCjk = end < hay.length && CJK_RE.test(hay[end]);
                if (leftCjk || rightCjk) ok = false;
            }
        }

        if (ok) {
            count += 1;
            lastIndex = idx;
        }
        from = idx + Math.max(1, needleSearch.length);
    }

    return { matched: count > 0, count, lastIndex };
}

/**
 * Scan recent text messages and return matched characters (with at least 1 skin)
 * ordered by recency & mention count.
 */
export function matchCharactersInText(text, manifest, { maxCandidates = 6 } = {}) {
    const source = String(text ?? '');
    if (!source.trim() || !manifest?.characters) return [];

    // Include other registered character names longer than a token as compound guards
    // (e.g., if both "米娅" and "阿米娅" exist, mentioning "阿米娅" won't false-trigger "米娅").
    const allNames = [];
    for (const ch of Object.values(manifest.characters)) {
        if (ch.name) allNames.push(ch.name);
        if (Array.isArray(ch.aliases)) allNames.push(...ch.aliases);
    }

    const hits = [];
    for (const ch of Object.values(manifest.characters)) {
        const skinIds = Object.keys(ch.skins || {});
        if (!skinIds.length) continue;
        const tokens = [ch.name, ...(ch.aliases || [])].filter(Boolean);
        let bestCount = 0;
        let lastIndex = -1;
        const matchedTokens = [];
        for (const tok of tokens) {
            const res = hasWholeWordMatch(source, tok, allNames);
            if (res.matched) {
                bestCount += res.count;
                if (res.lastIndex > lastIndex) lastIndex = res.lastIndex;
                matchedTokens.push(tok);
            }
        }
        if (matchedTokens.length > 0) {
            hits.push({
                charId: ch.id,
                character: ch,
                count: bestCount,
                lastIndex,
                matchedTokens,
            });
        }
    }

    hits.sort((a, b) => b.lastIndex - a.lastIndex || b.count - a.count || a.character.name.localeCompare(b.character.name));
    return hits.slice(0, Math.max(1, maxCandidates));
}

export function buildRecentScanText(chat = [], scanMessageCount = 2) {
    if (!Array.isArray(chat) || !chat.length) return '';
    const n = Math.max(1, Math.min(4, Math.trunc(Number(scanMessageCount) || 2)));
    const slice = chat.slice(Math.max(0, chat.length - n));
    return slice.map(m => String(m?.mes ?? '')).filter(Boolean).join('\n');
}

export function resolveEffectiveSkinId(character, skinOverrideId = '') {
    if (!character?.skins) return '';
    if (skinOverrideId && character.skins[skinOverrideId]) return skinOverrideId;
    if (character.defaultSkinId && character.skins[character.defaultSkinId]) return character.defaultSkinId;
    return Object.keys(character.skins)[0] || '';
}

/**
 * Ephemeral per-chat tracker: tracks which (charId -> skinId) was already sent in this chat,
 * supports one-shot manual resend, and commits sent status only after generation succeeds.
 */
export function createPortraitSessionTracker({ skinPrefs = {}, onSkinPrefsChange = null } = {}) {
    const sentByScope = new Map(); // scope -> Map<charId, skinId>
    const resendByScope = new Map(); // scope -> Set<charId>
    const floorLogByScope = new Map(); // scope -> Map<mesId, AttachmentLogItem[]>
    let pendingCommit = null; // { scope, items: [{ charId, charName, skinId, skinLabel, reason, bytes, width, height, detailLevel }] }
    const prefs = skinPrefs && typeof skinPrefs === 'object' ? { ...skinPrefs } : {};

    function ensureSentMap(scope) {
        const key = String(scope ?? '');
        if (!sentByScope.has(key)) sentByScope.set(key, new Map());
        return sentByScope.get(key);
    }

    function ensureResendSet(scope) {
        const key = String(scope ?? '');
        if (!resendByScope.has(key)) resendByScope.set(key, new Set());
        return resendByScope.get(key);
    }

    function getSkinOverride(scope, charId) {
        const key = String(scope ?? '');
        return prefs[key]?.[charId] || '';
    }

    function setSkinOverride(scope, charId, skinId) {
        const key = String(scope ?? '');
        if (!prefs[key]) prefs[key] = {};
        if (!skinId) delete prefs[key][charId];
        else prefs[key][charId] = skinId;
        // Switching skin automatically clears previous "already sent" record for this character so next turn sends the new skin!
        const sent = sentByScope.get(key);
        if (sent && sent.get(charId) !== skinId) {
            sent.delete(charId);
        }
        onSkinPrefsChange?.(prefs);
    }

    function queueResend(scope, charId) {
        ensureResendSet(scope).add(charId);
    }

    function resetChat(scope) {
        const key = String(scope ?? '');
        sentByScope.delete(key);
        resendByScope.delete(key);
        floorLogByScope.delete(key);
        if (pendingCommit?.scope === key) pendingCommit = null;
    }

    function selectForTurn({
        scope,
        manifest,
        scanText,
        sendMode = 'first_seen',
        maxImages = 2,
    }) {
        const key = String(scope ?? '');
        const sent = ensureSentMap(key);
        const resend = ensureResendSet(key);
        const matched = matchCharactersInText(scanText, manifest, { maxCandidates: Math.max(8, maxImages * 2) });
        const picked = [];
        const usedIds = new Set();

        // 1) Explicit one-shot manual resend items always go first (even if not mentioned in last 2 lines).
        for (const charId of [...resend]) {
            if (picked.length >= maxImages) break;
            const ch = manifest?.characters?.[charId];
            if (!ch) {
                resend.delete(charId);
                continue;
            }
            const skinId = resolveEffectiveSkinId(ch, getSkinOverride(key, charId));
            if (!skinId) {
                resend.delete(charId);
                continue;
            }
            picked.push({
                charId,
                charName: ch.name,
                skinId,
                skinLabel: ch.skins[skinId]?.label || skinId,
                reason: 'manual_resend',
            });
            usedIds.add(charId);
        }

        // 2) Matched characters from recent messages.
        for (const hit of matched) {
            if (picked.length >= maxImages) break;
            if (usedIds.has(hit.charId)) continue;
            const skinId = resolveEffectiveSkinId(hit.character, getSkinOverride(key, hit.charId));
            if (!skinId) continue;

            if (sendMode === 'always_mentioned') {
                picked.push({
                    charId: hit.charId,
                    charName: hit.character.name,
                    skinId,
                    skinLabel: hit.character.skins[skinId]?.label || skinId,
                    reason: 'always_mentioned',
                });
                usedIds.add(hit.charId);
                continue;
            }

            const prevSkin = sent.get(hit.charId);
            if (!prevSkin || prevSkin !== skinId) {
                picked.push({
                    charId: hit.charId,
                    charName: hit.character.name,
                    skinId,
                    skinLabel: hit.character.skins[skinId]?.label || skinId,
                    reason: prevSkin ? 'skin_changed' : 'first_seen',
                });
                usedIds.add(hit.charId);
            }
        }

        return picked;
    }

    function beginPending(scope, items) {
        pendingCommit = {
            scope: String(scope ?? ''),
            items: items.map(it => ({
                charId: it.charId,
                charName: it.charName || '',
                skinId: it.skinId,
                skinLabel: it.skinLabel || '',
                reason: it.reason || '',
                bytes: Math.max(0, Math.trunc(Number(it.bytes) || 0)),
                width: Math.max(0, Math.trunc(Number(it.width) || 0)),
                height: Math.max(0, Math.trunc(Number(it.height) || 0)),
                detailLevel: it.detailLevel === 'low' ? 'low' : 'high',
            })),
        };
    }

    function commitPending(scope, mesId = null) {
        if (!pendingCommit) return false;
        const key = String(scope ?? '');
        if (pendingCommit.scope !== key) {
            pendingCommit = null;
            return false;
        }
        const sent = ensureSentMap(key);
        const resend = ensureResendSet(key);
        for (const it of pendingCommit.items) {
            sent.set(it.charId, it.skinId);
            resend.delete(it.charId);
        }
        const numId = Number(mesId);
        if (mesId !== null && mesId !== undefined && Number.isInteger(numId) && numId >= 0) {
            if (!floorLogByScope.has(key)) floorLogByScope.set(key, new Map());
            floorLogByScope.get(key).set(numId, pendingCommit.items.map(it => ({ ...it })));
        }
        pendingCommit = null;
        return true;
    }

    function getFloorAttachments(scope, mesId) {
        const key = String(scope ?? '');
        return floorLogByScope.get(key)?.get(Number(mesId)) || null;
    }

    function abortPending() {
        const had = Boolean(pendingCommit);
        pendingCommit = null;
        return had;
    }

    function getSentStatus(scope, charId) {
        return ensureSentMap(scope).get(charId) || '';
    }

    function getPendingResendList(scope) {
        return [...ensureResendSet(scope)];
    }

    return {
        get skinPrefs() { return prefs; },
        getSkinOverride,
        setSkinOverride,
        queueResend,
        resetChat,
        selectForTurn,
        beginPending,
        commitPending,
        abortPending,
        getSentStatus,
        getPendingResendList,
        getFloorAttachments,
    };
}

/**
 * Ephemerally attach multimodal portrait parts into `generateData.messages` right before send.
 * Never mutates SillyTavern's persistent chat array or shared nested content objects.
 */
export function injectEphemeralPortraits(generateData, attachments, {
    detailLevel = 'high',
    includePromptHint = true,
    dryRun = false,
} = {}) {
    if (dryRun) return { injected: false, reason: 'dry_run', count: 0 };
    if (!generateData || !Array.isArray(generateData.messages) || !Array.isArray(attachments) || !attachments.length) {
        return { injected: false, reason: 'empty', count: 0 };
    }

    const detail = detailLevel === 'low' ? 'low' : 'high';
    const parts = [];
    if (includePromptHint) {
        parts.push({
            type: 'text',
            text: DEFAULT_PORTRAIT_HINT,
        });
    }
    const labels = [];
    for (const att of attachments) {
        if (!att?.dataUrl || !String(att.dataUrl).startsWith('data:image/')) continue;
        const label = att.skinLabel ? `${att.charName}（${att.skinLabel}）` : att.charName;
        parts.push({ type: 'text', text: `[视觉参考：${label}]` });
        parts.push({
            type: 'image_url',
            image_url: {
                url: att.dataUrl,
                detail,
            },
        });
        labels.push(label);
    }

    if (!labels.length) return { injected: false, reason: 'no_valid_images', count: 0 };

    const msgs = generateData.messages;
    let targetIdx = -1;
    for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i]?.role === 'user') {
            targetIdx = i;
            break;
        }
    }

    if (targetIdx >= 0) {
        const prev = msgs[targetIdx];
        const nextContent = Array.isArray(prev.content)
            ? [...prev.content, ...parts]
            : [{ type: 'text', text: String(prev.content ?? '') }, ...parts];
        msgs[targetIdx] = { ...prev, content: nextContent };
    } else {
        msgs.push({ role: 'user', content: parts });
    }

    return { injected: true, count: labels.length, labels };
}

/**
 * Compute tight non-transparent bounding box from RGBA pixel buffer.
 * Fully opaque images are kept intact without guessing foreground colors.
 */
export function computeTightCropBox(rgbaPixels, width, height, {
    alphaThreshold = 16,
    padRatio = 0.03,
} = {}) {
    const w = Math.trunc(Number(width) || 0);
    const h = Math.trunc(Number(height) || 0);
    if (!rgbaPixels || w <= 0 || h <= 0 || rgbaPixels.length < w * h * 4) {
        return { sx: 0, sy: 0, sw: Math.max(0, w), sh: Math.max(0, h), trimmed: false };
    }

    let minX = w;
    let minY = h;
    let maxX = -1;
    let maxY = -1;
    let hasTransparent = false;

    for (let y = 0; y < h; y++) {
        const rowOff = y * w * 4;
        for (let x = 0; x < w; x++) {
            const a = rgbaPixels[rowOff + x * 4 + 3];
            if (a <= alphaThreshold) {
                hasTransparent = true;
            } else {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
            }
        }
    }

    if (!hasTransparent || maxX < minX || maxY < minY) {
        return { sx: 0, sy: 0, sw: w, sh: h, trimmed: false };
    }

    const contentW = maxX - minX + 1;
    const contentH = maxY - minY + 1;
    const padX = Math.round(contentW * padRatio);
    const padY = Math.round(contentH * padRatio);
    const sx = Math.max(0, minX - padX);
    const sy = Math.max(0, minY - padY);
    const ex = Math.min(w, maxX + 1 + padX);
    const ey = Math.min(h, maxY + 1 + padY);
    const sw = ex - sx;
    const sh = ey - sy;
    const trimmed = sx > 0 || sy > 0 || sw < w || sh < h;
    return { sx, sy, sw, sh, trimmed };
}

/**
 * Compute output canvas dimensions and placement rectangles for either:
 * - Single tight-cropped portrait
 * - 2-in-1 full-body (left) + zoomed face/eye inset (right) reference sheet
 */
export function computeBoardLayout(cropW, cropH, insetBox = null, { maxLongSide = 1200, gap = 14 } = {}) {
    const cap = Math.max(512, Math.min(2048, Math.trunc(Number(maxLongSide) || 1200)));
    const cw = Math.max(1, cropW);
    const ch = Math.max(1, cropH);

    if (!insetBox || insetBox.sw <= 4 || insetBox.sh <= 4) {
        const scale = Math.min(1, cap / Math.max(cw, ch));
        const width = Math.max(1, Math.round(cw * scale));
        const height = Math.max(1, Math.round(ch * scale));
        return {
            hasFaceInset: false,
            canvasW: width,
            canvasH: height,
            bodyRect: { dx: 0, dy: 0, dw: width, dh: height },
            insetRect: null,
        };
    }

    // 2-in-1 sheet: reserve ~40% of canvas width on the right for the zoomed face/eye inset.
    const bodyMaxH = cap;
    const bodyMaxW = Math.round(cap * 0.56);
    const bodyScale = Math.min(1, bodyMaxW / cw, bodyMaxH / ch);
    const bw = Math.max(1, Math.round(cw * bodyScale));
    const bh = Math.max(1, Math.round(ch * bodyScale));

    const insetMaxW = Math.max(240, cap - bw - gap);
    const insetMaxH = Math.max(240, Math.min(cap, bh));
    const insetRatio = insetBox.sw / insetBox.sh;
    let iw = insetMaxW;
    let ih = Math.round(iw / insetRatio);
    if (ih > insetMaxH) {
        ih = insetMaxH;
        iw = Math.round(ih * insetRatio);
    }

    const canvasW = bw + gap + iw;
    const canvasH = Math.max(bh, ih);
    const bodyDy = Math.round((canvasH - bh) / 2);
    const insetDy = Math.round((canvasH - ih) / 2);

    return {
        hasFaceInset: true,
        canvasW,
        canvasH,
        bodyRect: { dx: 0, dy: bodyDy, dw: bw, dh: bh },
        insetRect: { dx: bw + gap, dy: insetDy, dw: iw, dh: ih },
    };
}

function normKey(s) {
    return String(s ?? '')
        .normalize('NFKC')
        .replace(/[\s·•・　]+/g, '')
        .toLowerCase();
}

export function listWorksFromManifest(manifest) {
    const works = new Set();
    for (const ch of Object.values(manifest?.characters || {})) {
        const w = String(ch?.work ?? '').trim();
        if (w) works.add(w);
    }
    return [...works].sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

export function filterAndSortCharacters(manifest, { query = '', work = '' } = {}) {
    const needle = String(query ?? '').normalize('NFKC').trim().toLowerCase();
    const compactNeedle = normKey(needle);
    const workFilter = String(work ?? '').trim();
    const out = [];
    for (const ch of Object.values(manifest?.characters || {})) {
        if (workFilter && (ch.work || '') !== workFilter) continue;
        if (needle) {
            const hay = [
                ch.name,
                ch.work,
                ...(Array.isArray(ch.aliases) ? ch.aliases : []),
                ...Object.values(ch.skins || {}).map(s => s.label),
            ]
                .filter(Boolean)
                .join('\n')
                .normalize('NFKC')
                .toLowerCase();
            if (!hay.includes(needle) && (!compactNeedle || !normKey(hay).includes(compactNeedle))) continue;
        }
        out.push(ch);
    }
    out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    return out;
}

/**
 * Option A continuous preview list: every skin of every character in filtered order,
 * putting each character's active/default skin first so browsing lands naturally on it.
 */
export function buildFlatPreviewList(characters = [], { getActiveSkinId = null } = {}) {
    const entries = [];
    for (const ch of characters) {
        const skinsObj = ch?.skins || {};
        const skinIds = Object.keys(skinsObj);
        if (!skinIds.length) continue;
        const preferred = getActiveSkinId?.(ch) || ch.defaultSkinId || skinIds[0];
        const orderedIds = [
            ...(skinsObj[preferred] ? [preferred] : []),
            ...skinIds.filter(id => id !== preferred).sort((a, b) => {
                const sa = skinsObj[a]?.label || a;
                const sb = skinsObj[b]?.label || b;
                return sa.localeCompare(sb, 'zh-CN');
            }),
        ];
        for (const sid of orderedIds) {
            const s = skinsObj[sid];
            entries.push({
                charId: ch.id,
                charName: ch.name,
                work: ch.work || '',
                skinId: sid,
                skinLabel: s.label || sid,
                isDefault: sid === ch.defaultSkinId,
                width: Number(s.width) || 0,
                height: Number(s.height) || 0,
                bytes: Number(s.bytes) || 0,
                hasFaceInset: Boolean(s.hasFaceInset),
            });
        }
    }
    return entries;
}

/**
 * Resolve a roster name from `role_card_batch` against the `wbw-portraits` manifest.
 * Supports: `企业`, `[碧蓝航线] 企业`, `碧蓝航线·企业`, `企业（礼服）`, and aliases.
 */
export function matchCharacterForBatchName(manifest, rawName, { preferredSkinId = '' } = {}) {
    const raw = String(rawName ?? '').normalize('NFKC').trim();
    if (!raw) return { status: 'none', item: null, reason: '角色名为空' };
    const chars = Object.values(manifest?.characters || {});
    if (!chars.length) return { status: 'none', item: null, reason: '立绘图库为空' };

    let workHint = '';
    let body = raw;
    const bracketMatch = body.match(/^\[([^\]]+)\]\s*(.+)$/);
    if (bracketMatch) {
        workHint = bracketMatch[1].trim();
        body = bracketMatch[2].trim();
    } else if (/^[^·•・]+[·•・].+$/.test(body) && !body.includes('·META') && !body.includes('·改')) {
        const parts = body.split(/[·•・]/);
        const maybeWork = parts[0].trim();
        const hasWork = chars.some(c => c.work && normKey(c.work) === normKey(maybeWork));
        if (hasWork) {
            workHint = maybeWork;
            body = parts.slice(1).join('·').trim();
        }
    }

    let skinHint = '';
    const noteMatch = body.match(/^(.+?)[（(]([^()（）]+)[）)]$/);
    let baseName = body;
    if (noteMatch) {
        const candidateNote = noteMatch[2].trim();
        // Keep META/II/etc. part of ship names if an exact character exists with that full name!
        const exactWithNote = chars.some(c => normKey(c.name) === normKey(body) || (c.aliases || []).some(a => normKey(a) === normKey(body)));
        if (!exactWithNote) {
            baseName = noteMatch[1].trim();
            skinHint = candidateNote;
        }
    }

    const fullKey = normKey(body);
    const baseKey = normKey(baseName);
    const workKey = normKey(workHint);

    let matches = chars.filter(c => {
        if (workKey && c.work && normKey(c.work) !== workKey) return false;
        const names = [c.name, ...(Array.isArray(c.aliases) ? c.aliases : [])].map(normKey);
        return names.includes(fullKey) || names.includes(baseKey);
    });

    if (!matches.length && workKey) {
        return { status: 'none', item: null, reason: `立绘图库中无作品「${workHint}」的「${baseName}」` };
    }
    if (matches.length > 1) {
        const exactNameOnly = matches.filter(c => normKey(c.name) === fullKey || normKey(c.name) === baseKey);
        if (exactNameOnly.length === 1) matches = exactNameOnly;
    }
    if (matches.length > 1) {
        return {
            status: 'ambiguous',
            item: null,
            reason: `立绘图库中有 ${matches.length} 个同名角色（${matches.map(c => c.work ? `[${c.work}] ${c.name}` : c.name).join('、')}）`,
        };
    }
    if (!matches.length) {
        return { status: 'none', item: null, reason: '立绘图库未匹配到该角色' };
    }

    const ch = matches[0];
    const skinsObj = ch.skins || {};
    const skinIds = Object.keys(skinsObj);
    if (!skinIds.length) {
        return { status: 'none', item: null, reason: `「${ch.name}」尚无可用皮肤立绘` };
    }

    let chosenSkinId = '';
    if (preferredSkinId && skinsObj[preferredSkinId]) {
        chosenSkinId = preferredSkinId;
    } else if (skinHint) {
        const skKey = normKey(skinHint);
        const exactSkin = skinIds.find(id => normKey(skinsObj[id]?.label) === skKey);
        const subSkin = exactSkin || skinIds.find(id => normKey(skinsObj[id]?.label).includes(skKey));
        if (!subSkin) {
            return { status: 'none', item: null, reason: `「${ch.name}」没有皮肤「${skinHint}」` };
        }
        chosenSkinId = subSkin;
    } else {
        chosenSkinId = (ch.defaultSkinId && skinsObj[ch.defaultSkinId]) ? ch.defaultSkinId : skinIds[0];
    }

    const skin = skinsObj[chosenSkinId];
    return {
        status: 'matched',
        char: ch,
        skin,
        item: {
            charId: ch.id,
            charName: ch.name,
            work: ch.work || '',
            skinId: chosenSkinId,
            skinLabel: skin.label || chosenSkinId,
            name: ch.name,
            fileName: `${ch.name}_${skin.label || chosenSkinId}`,
            width: Number(skin.width) || 0,
            height: Number(skin.height) || 0,
            bytes: Number(skin.bytes) || 0,
            updatedAt: Number(skin.updatedAt) || 0,
            source: 'wbw-portraits',
            skipImageExists: true,
        },
        reason: '',
    };
}

export function formatBatchRosterName(manifest, charObj) {
    if (!charObj) return '';
    const sameNameCount = Object.values(manifest?.characters || {}).filter(
        c => normKey(c.name) === normKey(charObj.name),
    ).length;
    if (sameNameCount > 1 && charObj.work) return `[${charObj.work}] ${charObj.name}`;
    return charObj.name;
}
