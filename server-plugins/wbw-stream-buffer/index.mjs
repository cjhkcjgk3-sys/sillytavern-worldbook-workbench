import http from 'node:http';
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';

export const info = {
    id: 'wbw-stream-buffer',
    name: 'Workbench Stream Buffer',
    description: 'Buffer active streaming chat completions to survive client network drops',
};

export const PROTOCOL_VERSION = 2;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_CONCURRENT_PER_USER = 4;
const MAX_JOBS_PER_USER = 100;
const MAX_AGE = 15 * 60 * 1000;
const IDLE_MS = 3 * 60 * 1000;

export function readChunksFromOffset(chunks, totalSize, offset) {
    if (!Array.isArray(chunks) || offset >= totalSize || offset < 0) return Buffer.alloc(0);
    const parts = [];
    for (const chunk of chunks) {
        const end = chunk.start + chunk.buf.length;
        if (end <= offset) continue;
        const sliceStart = Math.max(0, offset - chunk.start);
        parts.push(sliceStart === 0 ? chunk.buf : chunk.buf.subarray(sliceStart));
    }
    if (!parts.length) return Buffer.alloc(0);
    if (parts.length === 1) return parts[0];
    return Buffer.concat(parts);
}

const jobs = new Map();
const bootId = crypto.randomUUID();
let cleanupTimer = null;

const handleOf = (request) => request.user?.profile?.handle || 'single-user';
const keyOf = (owner, id) => `${owner}:${id}`;
const hashPayload = (payload) => crypto.createHash('sha256').update(payload).digest('hex');

function terminate(job, reason) {
    if (job.state !== 'running') return;
    job.state = reason;
    clearTimeout(job.idleTimer);
    job.source?.destroy();
    job.request?.destroy();
}

function resetIdle(job) {
    clearTimeout(job.idleTimer);
    job.idleTimer = setTimeout(() => terminate(job, 'timeout'), IDLE_MS);
    job.idleTimer.unref?.();
}

function ownedJob(req) {
    return jobs.get(keyOf(handleOf(req), req.params.id));
}

export function init(router) {
    router.get('/health', (_req, res) => {
        res.json({
            version: PROTOCOL_VERSION,
            bootId,
            maxConcurrentPerUser: MAX_CONCURRENT_PER_USER,
            maxBytes: MAX_BYTES,
        });
    });

    router.post('/start', (req, res) => {
        const owner = handleOf(req);
        const id = req.body?.id;
        const payload = req.body?.payload;
        if (!/^[a-f0-9-]{36}$/i.test(id || '') || !payload || payload.stream !== true) {
            return res.status(400).json({ error: 'unsupported_request' });
        }
        if (req.body?.bootId !== bootId) {
            return res.status(409).json({ error: 'server_restarted' });
        }

        const raw = JSON.stringify(payload);
        const idKey = keyOf(owner, id);
        const payloadHash = hashPayload(raw);
        const existing = jobs.get(idKey);
        if (existing?.state === 'cancelled') {
            return res.status(409).json({ error: 'cancelled' });
        }
        if (existing) {
            return existing.hash === payloadHash
                ? res.status(202).json({ id, bootId })
                : res.status(409).json({ error: 'id_conflict' });
        }

        const userJobs = [...jobs.values()].filter((j) => j.owner === owner);
        if (userJobs.length >= MAX_JOBS_PER_USER) {
            return res.status(429).json({ error: 'too_many_jobs' });
        }
        if (userJobs.filter((j) => j.state === 'running').length >= MAX_CONCURRENT_PER_USER) {
            return res.status(429).json({ error: 'too_many_concurrent' });
        }

        const job = {
            owner,
            id,
            hash: payloadHash,
            state: 'running',
            status: null,
            contentType: 'text/event-stream',
            chunks: [],
            size: 0,
            created: Date.now(),
            request: null,
            source: null,
            idleTimer: null,
        };
        jobs.set(idKey, job);

        const headers = {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(raw),
            'accept-encoding': 'identity',
        };
        for (const header of ['cookie', 'authorization', 'x-csrf-token']) {
            if (req.headers[header]) headers[header] = req.headers[header];
        }

        const localAddress = req.socket?.localAddress || '';
        const hostname = localAddress === '::1' ? '::1' : '127.0.0.1';
        const request = http.request(
            {
                hostname,
                port: req.socket.localPort,
                path: '/api/backends/chat-completions/generate',
                method: 'POST',
                headers,
            },
            (response) => {
                job.source = response;
                job.status = response.statusCode || 200;
                if (typeof response.headers?.['content-type'] === 'string' && response.headers['content-type']) {
                    job.contentType = response.headers['content-type'];
                }
                resetIdle(job);
                response.on('data', (chunk) => {
                    if (job.state !== 'running') return;
                    resetIdle(job);
                    const total = [...jobs.values()].reduce((sum, item) => sum + (item.size || 0), 0);
                    if (job.size + chunk.length > MAX_BYTES || total + chunk.length > MAX_TOTAL_BYTES) {
                        terminate(job, 'overflow');
                        return;
                    }
                    job.chunks.push({ start: job.size, buf: chunk });
                    job.size += chunk.length;
                });
                response.on('end', () => {
                    if (job.state === 'running') {
                        clearTimeout(job.idleTimer);
                        // Network-fluctuation-only mode: normal upstream HTTP completion always marks 'done',
                        // letting SillyTavern & model truncation (e.g. finish_reason: length) pass untouched.
                        job.state = 'done';
                    }
                });
                response.on('error', () => terminate(job, 'error'));
                response.on('close', () => {
                    if (!response.complete) terminate(job, 'error');
                });
            },
        );
        job.request = request;
        request.on('error', () => terminate(job, 'error'));
        resetIdle(job);
        request.end(raw);
        res.status(202).json({ id, bootId });
    });

    router.get('/poll/:id', (req, res) => {
        const job = ownedJob(req);
        if (!job) return res.sendStatus(404);
        const offset = Number(req.query?.offset);
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > job.size) {
            return res.sendStatus(400);
        }
        const delta = readChunksFromOffset(job.chunks, job.size, offset);
        res.json({
            bootId,
            state: job.state,
            status: job.status,
            contentType: job.contentType,
            offset: job.size,
            data: delta.toString('base64'),
        });
    });

    router.post('/cancel/:id', (req, res) => {
        const owner = handleOf(req);
        const id = req.params.id;
        if (!/^[a-f0-9-]{36}$/i.test(id || '')) return res.sendStatus(400);
        const job = ownedJob(req);
        if (job) {
            terminate(job, 'cancelled');
        } else {
            if ([...jobs.values()].filter((j) => j.owner === owner).length >= MAX_JOBS_PER_USER) {
                return res.sendStatus(429);
            }
            jobs.set(keyOf(owner, id), {
                owner,
                id,
                state: 'cancelled',
                status: null,
                contentType: 'text/event-stream',
                chunks: [],
                size: 0,
                created: Date.now(),
            });
        }
        res.sendStatus(204);
    });

    router.post('/ack/:id', (req, res) => {
        const job = ownedJob(req);
        if (!job) return res.sendStatus(404);
        if (job.state === 'running') return res.sendStatus(409);
        jobs.delete(keyOf(job.owner, job.id));
        res.sendStatus(204);
    });

    clearInterval(cleanupTimer);
    cleanupTimer = setInterval(() => {
        const now = Date.now();
        for (const [id, job] of jobs) {
            if (now - job.created > MAX_AGE) {
                terminate(job, 'expired');
                jobs.delete(id);
            }
        }
    }, 60000);
    cleanupTimer.unref?.();
}

export function exit() {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
    for (const job of jobs.values()) terminate(job, 'shutdown');
    jobs.clear();
}
