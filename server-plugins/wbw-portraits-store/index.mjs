import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const info = {
    id: 'wbw-portraits-store',
    name: 'Workbench Portraits Store',
    description: 'Local disk storage for character portraits and multi-skin sheets used by ephemeral multimodal attachment',
};

export const PROTOCOL_VERSION = 1;
export const DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MiB per portrait

const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,80}$/;
const MIME_EXT = Object.freeze({
    'image/webp': 'webp',
    'image/jpeg': 'jpg',
    'image/png': 'png',
});

function sanitizeSegment(raw) {
    const str = String(raw ?? '').trim();
    if (!SAFE_ID_RE.test(str) || str === '.' || str === '..' || str.includes('..')) {
        throw Object.assign(new Error(`非法标识：${str.slice(0, 40)}`), { status: 400 });
    }
    return str;
}

function ensureInside(baseDir, targetPath) {
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(targetPath);
    if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
        throw Object.assign(new Error('路径越界已拦截'), { status: 403 });
    }
    return resolvedTarget;
}

function sha256Buffer(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function writeFileAtomic(filePath, content, encoding = undefined) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
        if (Buffer.isBuffer(content)) fs.writeFileSync(tmp, content);
        else fs.writeFileSync(tmp, content, encoding ?? 'utf8');
        fs.renameSync(tmp, filePath);
    } catch (err) {
        try {
            if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch {
            // ignore cleanup failure
        }
        throw err;
    }
}

function verifyImageMagicBytes(buf, mimeType) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
    if (mimeType === 'image/png') {
        return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    }
    if (mimeType === 'image/jpeg') {
        return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    }
    if (mimeType === 'image/webp') {
        return buf.subarray(0, 4).toString('ascii') === 'RIFF'
            && buf.subarray(8, 12).toString('ascii') === 'WEBP';
    }
    return false;
}

function emptyManifest() {
    return {
        version: 1,
        updatedAt: Date.now(),
        characters: {},
    };
}

function handle(fn) {
    return async (req, res) => {
        try {
            const result = await fn(req, res);
            if (res.headersSent) return;
            res.json(result);
        } catch (err) {
            if (res.headersSent) return;
            const status = Number.isInteger(err?.status) ? err.status : 500;
            res.status(status).json({
                ok: false,
                error: err?.message || '服务端立绘存储异常',
            });
        }
    };
}

export function createPortraitsStoreController({
    resolveUserRoot,
    maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
    now = () => Date.now(),
} = {}) {
    if (typeof resolveUserRoot !== 'function') {
        throw new Error('resolveUserRoot is required');
    }

    function storePaths(req) {
        const userRoot = resolveUserRoot(req);
        if (!userRoot || typeof userRoot !== 'string') {
            throw Object.assign(new Error('无法解析用户数据目录'), { status: 500 });
        }
        const root = path.join(path.resolve(userRoot), 'wbw-portraits');
        return {
            root,
            manifestPath: ensureInside(root, path.join(root, 'manifest.json')),
            imagesDir: ensureInside(root, path.join(root, 'images')),
        };
    }

    function readManifest(sp) {
        if (!fs.existsSync(sp.manifestPath)) return emptyManifest();
        try {
            const parsed = JSON.parse(fs.readFileSync(sp.manifestPath, 'utf8'));
            if (!parsed || typeof parsed !== 'object') return emptyManifest();
            return {
                version: 1,
                updatedAt: Number(parsed.updatedAt) || now(),
                characters: parsed.characters && typeof parsed.characters === 'object' ? parsed.characters : {},
            };
        } catch {
            return emptyManifest();
        }
    }

    function saveManifest(sp, manifest) {
        manifest.version = 1;
        manifest.updatedAt = now();
        writeFileAtomic(sp.manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    }

    function skinCountOf(manifest) {
        let count = 0;
        for (const ch of Object.values(manifest.characters || {})) {
            count += Object.keys(ch?.skins || {}).length;
        }
        return count;
    }

    return {
        health(req) {
            const sp = storePaths(req);
            const manifest = readManifest(sp);
            return {
                ok: true,
                id: info.id,
                protocolVersion: PROTOCOL_VERSION,
                storageDirName: 'wbw-portraits',
                characterCount: Object.keys(manifest.characters).length,
                skinCount: skinCountOf(manifest),
                maxImageBytes,
            };
        },
        getManifest(req) {
            const sp = storePaths(req);
            return {
                ok: true,
                manifest: readManifest(sp),
            };
        },
        upsertCharacter(req, body = {}) {
            const sp = storePaths(req);
            const charId = sanitizeSegment(body.id);
            const name = String(body.name ?? '').trim();
            if (!name) throw Object.assign(new Error('角色名不能为空'), { status: 400 });
            const aliases = Array.isArray(body.aliases)
                ? [...new Set(body.aliases.map(x => String(x ?? '').trim()).filter(Boolean))]
                : String(body.aliases ?? '').split(/[,，、;；\n]+/).map(x => x.trim()).filter(Boolean);
            const work = String(body.work ?? '').trim();

            const manifest = readManifest(sp);
            const existing = manifest.characters[charId];
            const skins = existing?.skins && typeof existing.skins === 'object' ? existing.skins : {};
            const requestedDefault = body.defaultSkinId ? String(body.defaultSkinId).trim() : '';
            const defaultSkinId = (requestedDefault && skins[requestedDefault])
                ? requestedDefault
                : (existing?.defaultSkinId && skins[existing.defaultSkinId]
                    ? existing.defaultSkinId
                    : Object.keys(skins)[0] || '');

            manifest.characters[charId] = {
                id: charId,
                name,
                aliases: [...new Set(aliases.filter(a => a !== name))],
                work,
                defaultSkinId,
                skins,
                updatedAt: now(),
            };
            saveManifest(sp, manifest);
            return { ok: true, character: manifest.characters[charId], manifest };
        },
        deleteCharacter(req, rawCharId) {
            const sp = storePaths(req);
            const charId = sanitizeSegment(rawCharId);
            const manifest = readManifest(sp);
            if (!manifest.characters[charId]) {
                return { ok: true, deleted: false, manifest };
            }
            const charDir = ensureInside(sp.imagesDir, path.join(sp.imagesDir, charId));
            if (fs.existsSync(charDir)) {
                fs.rmSync(charDir, { recursive: true, force: true });
            }
            delete manifest.characters[charId];
            saveManifest(sp, manifest);
            return { ok: true, deleted: true, manifest };
        },
        putSkin(req, rawCharId, rawSkinId, body = {}) {
            const sp = storePaths(req);
            const charId = sanitizeSegment(rawCharId);
            const skinId = sanitizeSegment(rawSkinId);
            const rawMime = String(body.mimeType ?? '').trim().toLowerCase();
            const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : (rawMime === 'image/x-png' ? 'image/png' : rawMime);
            const ext = MIME_EXT[mimeType];
            if (!ext) {
                throw Object.assign(new Error(`不支持的图片格式：${mimeType || '未知'}`), { status: 400 });
            }
            const rawB64 = String(body.base64 ?? '').replace(/^data:[^;]+;base64,/i, '').trim();
            if (!rawB64) throw Object.assign(new Error('图片数据为空'), { status: 400 });
            const buf = Buffer.from(rawB64, 'base64');
            if (!buf.length || buf.length > maxImageBytes) {
                throw Object.assign(new Error(`图片体积超出限制（最大 ${Math.round(maxImageBytes / 1048576)} MB）`), { status: 413 });
            }
            if (!verifyImageMagicBytes(buf, mimeType)) {
                throw Object.assign(new Error('图片文件头校验未通过，拒绝写入'), { status: 400 });
            }

            const manifest = readManifest(sp);
            const ch = manifest.characters[charId];
            if (!ch) throw Object.assign(new Error('角色尚未登记'), { status: 404 });

            const relFile = `${charId}/${skinId}.${ext}`;
            const targetPath = ensureInside(sp.imagesDir, path.join(sp.imagesDir, charId, `${skinId}.${ext}`));
            const prev = ch.skins?.[skinId];
            if (prev?.file && prev.file !== relFile) {
                try {
                    const prevPath = ensureInside(sp.imagesDir, path.join(sp.imagesDir, prev.file));
                    if (fs.existsSync(prevPath)) fs.unlinkSync(prevPath);
                } catch {
                    // ignore old extension cleanup error
                }
            }
            writeFileAtomic(targetPath, buf);

            const skinMeta = {
                id: skinId,
                label: String(body.label ?? skinId).trim() || skinId,
                mimeType,
                file: relFile,
                bytes: buf.length,
                width: Math.max(0, Math.trunc(Number(body.width) || 0)),
                height: Math.max(0, Math.trunc(Number(body.height) || 0)),
                hasFaceInset: Boolean(body.hasFaceInset),
                sha256: sha256Buffer(buf),
                updatedAt: now(),
            };
            ch.skins = ch.skins && typeof ch.skins === 'object' ? ch.skins : {};
            ch.skins[skinId] = skinMeta;
            if (body.setDefault || !ch.defaultSkinId || !ch.skins[ch.defaultSkinId]) {
                ch.defaultSkinId = skinId;
            }
            ch.updatedAt = now();
            saveManifest(sp, manifest);
            return { ok: true, skin: skinMeta, character: ch, manifest };
        },
        getSkin(req, rawCharId, rawSkinId) {
            const sp = storePaths(req);
            const charId = sanitizeSegment(rawCharId);
            const skinId = sanitizeSegment(rawSkinId);
            const manifest = readManifest(sp);
            const meta = manifest.characters[charId]?.skins?.[skinId];
            if (!meta?.file) throw Object.assign(new Error('未找到该皮肤立绘'), { status: 404 });
            const filePath = ensureInside(sp.imagesDir, path.join(sp.imagesDir, meta.file));
            if (!fs.existsSync(filePath)) throw Object.assign(new Error('立绘文件缺失'), { status: 404 });
            const buf = fs.readFileSync(filePath);
            const base64 = buf.toString('base64');
            return {
                ok: true,
                meta,
                mimeType: meta.mimeType,
                base64,
                dataUrl: `data:${meta.mimeType};base64,${base64}`,
            };
        },
        sendSkinRaw(req, res, rawCharId, rawSkinId) {
            const sp = storePaths(req);
            const charId = sanitizeSegment(rawCharId);
            const skinId = sanitizeSegment(rawSkinId);
            const manifest = readManifest(sp);
            const meta = manifest.characters[charId]?.skins?.[skinId];
            if (!meta?.file) throw Object.assign(new Error('未找到该皮肤立绘'), { status: 404 });
            const filePath = ensureInside(sp.imagesDir, path.join(sp.imagesDir, meta.file));
            if (!fs.existsSync(filePath)) throw Object.assign(new Error('立绘文件缺失'), { status: 404 });
            res.setHeader('Content-Type', meta.mimeType);
            res.setHeader('Cache-Control', 'no-cache');
            res.send(fs.readFileSync(filePath));
        },
        deleteSkin(req, rawCharId, rawSkinId) {
            const sp = storePaths(req);
            const charId = sanitizeSegment(rawCharId);
            const skinId = sanitizeSegment(rawSkinId);
            const manifest = readManifest(sp);
            const ch = manifest.characters[charId];
            if (!ch?.skins?.[skinId]) return { ok: true, deleted: false, manifest };
            const meta = ch.skins[skinId];
            if (meta.file) {
                try {
                    const filePath = ensureInside(sp.imagesDir, path.join(sp.imagesDir, meta.file));
                    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
                } catch {
                    // ignore missing file
                }
            }
            delete ch.skins[skinId];
            if (ch.defaultSkinId === skinId) {
                ch.defaultSkinId = Object.keys(ch.skins)[0] || '';
            }
            ch.updatedAt = now();
            saveManifest(sp, manifest);
            return { ok: true, deleted: true, character: ch, manifest };
        },
        mount(router) {
            router.get('/health', handle((req) => this.health(req)));
            router.get('/manifest', handle((req) => this.getManifest(req)));
            router.post('/characters', handle((req) => this.upsertCharacter(req, req.body)));
            router.delete('/characters/:charId', handle((req) => this.deleteCharacter(req, req.params.charId)));
            router.put('/characters/:charId/skins/:skinId', handle((req) => this.putSkin(req, req.params.charId, req.params.skinId, req.body)));
            router.get('/characters/:charId/skins/:skinId', handle((req) => this.getSkin(req, req.params.charId, req.params.skinId)));
            router.get('/characters/:charId/skins/:skinId/raw', handle((req, res) => this.sendSkinRaw(req, res, req.params.charId, req.params.skinId)));
            router.delete('/characters/:charId/skins/:skinId', handle((req) => this.deleteSkin(req, req.params.charId, req.params.skinId)));
        },
    };
}

let activeController = null;

function defaultResolveUserRoot(req) {
    if (req?.user?.directories?.root) {
        return req.user.directories.root;
    }
    const handleName = String(req?.user?.profile?.handle || 'default-user').replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.resolve(process.cwd(), 'data', handleName);
}

export function init(router) {
    activeController = createPortraitsStoreController({
        resolveUserRoot: defaultResolveUserRoot,
    });
    activeController.mount(router);
}

export function exit() {
    activeController = null;
}
