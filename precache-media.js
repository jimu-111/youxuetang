/**
 * 题库 / 培训案例图片预转存（2026-12-14）
 * 在同步脚本里调用：把图片从飞书下载 → 压到 900px JPEG 80%（不降显示清晰度）→ 写 KV qbimg_<token>
 * 页面 photoTag 本来就优先读 qbimg_ KV，所以写进去后所有设备直接读 KV，不再现拉飞书。
 * 只写 qbimg_（不写 thumb_）：页面列表用 qbimg_ KV 兜底，够用；KV 免费版每天写入有限，省一半。
 */
const https = require('https');

const DEFAULT_PAGES = 'https://yxt-feishu.pages.dev';
const DEFAULT_SECRET = 'yxt-feishu-2026';

function requestBuffer(url, opts, maxBytes, timeoutMs) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const req = https.request({
            hostname: u.hostname,
            path: u.pathname + u.search,
            method: (opts && opts.method) || 'GET',
            headers: (opts && opts.headers) || {}
        }, res => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                const next = new URL(res.headers.location, url).toString();
                return requestBuffer(next, opts, maxBytes, timeoutMs).then(resolve, reject);
            }
            if (res.statusCode !== 200) {
                let d = ''; res.on('data', c => d += c);
                res.on('end', () => reject(new Error('HTTP ' + res.statusCode + ' ' + d.slice(0, 120))));
                return;
            }
            const chunks = []; let total = 0;
            res.on('data', c => {
                total += c.length;
                if (maxBytes && total > maxBytes) { req.destroy(new Error('文件超过上限')); return; }
                chunks.push(c);
            });
            res.on('end', () => resolve(Buffer.concat(chunks)));
        });
        req.on('error', reject);
        req.setTimeout(timeoutMs || 60000, () => req.destroy(new Error('下载超时')));
        if (opts && opts.body) req.write(opts.body);
        req.end();
    });
}

async function httpJson(url, opts) {
    const buf = await requestBuffer(url, opts, 0, 30000);
    try { return JSON.parse(buf.toString('utf8')); } catch (e) { throw new Error('返回不是 JSON'); }
}

async function kvList(pages, secret) {
    const j = await httpJson(pages + '/data/list', { headers: { 'x-yxt-secret': secret } });
    return (j && j.keys) || [];
}

async function kvPut(pages, secret, key, value) {
    const body = JSON.stringify({ items: [{ key, v: value, t: new Date().toISOString() }] });
    const j = await httpJson(pages + '/data', {
        method: 'POST',
        headers: { 'x-yxt-secret': secret, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        body
    });
    if (j && j.failed) throw new Error('KV 写入失败 ' + JSON.stringify(j.failed).slice(0, 160));
    if (j && (j.written || j.skipped)) return j;
    throw new Error('KV 未写入 ' + JSON.stringify(j).slice(0, 160));
}

function loadSharp() {
    try { return require('sharp'); }
    catch (e) {
        console.log('  ⚠️ 未安装 sharp，尝试临时安装…');
        require('child_process').execSync('npm install sharp --no-save', { stdio: 'inherit' });
        return require('sharp');
    }
}
// HEIC 兜底：sharp（预编译 libvips）解不了 iPhone 的 heic 时，用 heic-convert 先转 JPEG 再压
let _heicConvert = null;
function loadHeicConvert() {
    if (_heicConvert) return _heicConvert;
    try { _heicConvert = require('heic-convert'); return _heicConvert; }
    catch (e) {
        console.log('  ⚠️ 未安装 heic-convert，尝试临时安装…');
        require('child_process').execSync('npm install heic-convert --no-save', { stdio: 'inherit' });
        _heicConvert = require('heic-convert');
        return _heicConvert;
    }
}
function isHeicBuffer(buf) {
    if (!buf || buf.length < 12) return false;
    const brand = buf.slice(4, 12).toString('latin1');
    return /ftyp(heic|heix|hevc|hevx|mif1|msf1|heim|heis)/.test(brand);
}

// 找出真正缺 qbimg_ KV 的图片 token。
// ⚠️ 2026-12-18：Cloudflare KV list 单次最多返回 1000 个 key（yxt-feishu.pages.dev 的 /data/list 没做翻页），
//   之前直接拿列表当全集 → 排在 1000 名之后的已有图片被当成「缺失」反复重传（每天 600 张全在重复写），
//   进度永远补不完。现在：列表满 1000 时，未出现的 token 逐个 GET /data?key=... 确认。
async function findMissingImageTokens(all, pages, secret) {
    let keys = [];
    try { keys = await kvList(pages, secret); } catch (e) { keys = []; }
    const have = new Set(keys.map(k => k && k.key));
    const notListed = all.filter(t => !have.has('qbimg_' + t));
    if (!notListed.length) return [];
    if (keys.length < 1000) return notListed;   // 列表完整（没到 1000 上限）→ 没列出的就是真缺
    console.log('  🔎 /data/list 返回 ' + keys.length + ' 个 key（达到 1000 上限，可能被截断），逐个确认 ' + notListed.length + ' 张…');
    const missingSet = new Set();
    let idx = 0;
    const conc = 12;
    async function worker() {
        while (idx < notListed.length) {
            const t = notListed[idx++];
            try {
                const j = await httpJson(pages + '/data?key=' + encodeURIComponent('qbimg_' + t), { headers: { 'x-yxt-secret': secret } });
                if (!j || !j.value) missingSet.add(t);
            } catch (e) { missingSet.add(t); }   // 查询失败当缺失，下次再试
        }
    }
    await Promise.all(Array.from({ length: conc }, worker));
    return all.filter(t => missingSet.has(t));
}

/**
 * @param {string[]} tokens 图片 fileToken 列表
 * @param {object} opts {label, max, tenantToken, pages, secret, concurrency}
 */
async function precacheImages(tokens, opts) {
    opts = opts || {};
    const pages = opts.pages || DEFAULT_PAGES;
    const secret = opts.secret || DEFAULT_SECRET;
    const max = Math.max(0, Number(opts.max) || 400);
    const label = opts.label || '图片';
    const sharp = opts.sharp || loadSharp();
    const all = Array.from(new Set((tokens || []).filter(t => typeof t === 'string' && t)));
    if (!all.length) return { total: 0, existed: 0, todo: 0, ok: 0, fail: 0, remaining: 0 };

    const missing = await findMissingImageTokens(all, pages, secret);
    const todo = missing.slice(0, max);
    const existed = all.length - missing.length;
    console.log('  🖼️ ' + label + '：共 ' + all.length + ' 张，已有 ' + existed + '，本次转存 ' + todo.length + (missing.length > todo.length ? '（还剩 ' + (missing.length - todo.length) + ' 张下次/下批）' : ''));

    let ok = 0, fail = 0;
    const concurrency = Math.max(1, Number(opts.concurrency) || 4);
    let idx = 0;
    async function worker() {
        while (idx < todo.length) {
            const token = todo[idx++];
            try {
                const buf = await requestBuffer('https://open.feishu.cn/open-apis/drive/v1/medias/' + encodeURIComponent(token) + '/download', {
                    headers: { Authorization: 'Bearer ' + opts.tenantToken }
                }, 30 * 1024 * 1024, 90000);
                let full;
                try {
                    full = await sharp(buf).rotate().resize({ width: 900, height: 900, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
                } catch (sharpErr) {
                    if (!isHeicBuffer(buf)) throw sharpErr;
                    // HEIC：heic-convert 转 JPEG 后再交给 sharp 压到 900px
                    const convert = loadHeicConvert();
                    const jpg = await convert({ buffer: buf, format: 'JPEG', quality: 0.85 });
                    full = await sharp(Buffer.from(jpg)).rotate().resize({ width: 900, height: 900, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
                }
                const dataUrl = 'data:image/jpeg;base64,' + full.toString('base64');
                await kvPut(pages, secret, 'qbimg_' + token, dataUrl);
                ok++;
            } catch (e) {
                fail++;
                if (fail <= 8) console.log('    ⚠️ ' + token.slice(0, 10) + '… ' + e.message);
            }
        }
    }
    await Promise.all(Array.from({ length: concurrency }, worker));
    console.log('  🖼️ ' + label + ' 完成：成功 ' + ok + '，失败 ' + fail);
    return { total: all.length, existed, todo: todo.length, ok, fail, remaining: Math.max(0, missing.length - ok) };
}

module.exports = { precacheImages };
