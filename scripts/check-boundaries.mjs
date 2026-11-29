import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walkJs(dir) {
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkJs(full));
        else if (entry.isFile() && /\.(js|mjs)$/.test(entry.name) && !/\.test\.(js|mjs)$/.test(entry.name)) out.push(full);
    }
    return out;
}

function collectImports(source) {
    const imports = [];
    const staticRe = /\b(?:import|export)\b[^'"]*?\bfrom\s*['"]([^'"]+)['"]/g;
    const bareStaticRe = /^\s*import\s+['"]([^'"]+)['"]/gm;
    const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    for (const re of [staticRe, bareStaticRe]) {
        for (const match of source.matchAll(re)) imports.push({ kind: 'static', spec: match[1] });
    }
    for (const match of source.matchAll(dynamicRe)) imports.push({ kind: 'dynamic', spec: match[1] });
    return imports;
}

const files = [
    path.join(ROOT, 'index.js'),
    ...walkJs(path.join(ROOT, 'core')),
    ...walkJs(path.join(ROOT, 'modules')),
].filter(f => fs.existsSync(f));

const violations = [];

for (const file of files) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    const source = fs.readFileSync(file, 'utf8');
    const imports = collectImports(source);

    for (const imp of imports) {
        if (!imp.spec.startsWith('.')) continue;
        const targetAbs = path.resolve(path.dirname(file), imp.spec);
        const targetRel = path.relative(ROOT, targetAbs).replace(/\\/g, '/');

        if (rel === 'index.js' && imp.kind === 'static' && targetRel.startsWith('modules/')) {
            violations.push(`${rel}: 禁止静态导入模块 (${imp.spec})，必须通过动态 import() 按需加载。`);
        }
        if (rel.startsWith('core/') && targetRel.startsWith('modules/')) {
            violations.push(`${rel}: 基座 core/ 禁止反向导入模块 (${imp.spec})。`);
        }
        if (rel.startsWith('modules/') && targetRel.startsWith('modules/')) {
            const srcModule = rel.split('/')[1];
            const dstModule = targetRel.split('/')[1];
            if (srcModule !== dstModule) {
                violations.push(`${rel}: 模块禁止跨模块互相导入 (${imp.spec})，请通过基座服务通信。`);
            }
        }
    }
}

if (violations.length) {
    console.error('模块边界检查未通过：');
    for (const v of violations) console.error(`- ${v}`);
    process.exit(1);
}

console.log(`PASS: 模块边界检查通过（已扫描 ${files.length} 个源码文件）`);
