/**
 * 图片预转存补量（2026-12-14，临时每天跑，补完停）
 * 读云端 questionBankData + manualCases，收集所有图片 token，交给 precache-media 转 KV。
 * 每次最多 PRECACHE_MAX 张（默认 600），已有的跳过；补完那天的日志会显示「还剩 0」。
 */
const https = require('https');
const { precacheImages } = require('./precache-media');

const SUPABASE_URL = 'https://zfxwnixlvdxawoylhgxj.supabase.co';
const SUPABASE_KEY = 'sb_publishable_lCmJ1FGtWbFpqJMCV8IvdQ_DJVRha-I';
const PAGES = 'https://yxt-feishu.pages.dev';
const SECRET = 'yxt-feishu-2026';
const APP_ID = 'cli_aab1fa4e87bbdbd3';
const APP_SECRET = process.env.FEISHU_APP_SECRET || '';

function httpJson(url, opts) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: (opts && opts.method) || 'GET', headers: (opts && opts.headers) || {} }, res => {
            let d = ''; res.setEncoding('utf8'); res.on('data', c => d += c);
            res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('返回不是 JSON: ' + d.slice(0, 120))); } });
        });
        req.on('error', reject);
        if (opts && opts.body) req.write(opts.body);
        req.end();
    });
}

async function supaGet(key) {
    const rows = await httpJson(SUPABASE_URL + '/rest/v1/app_data?select=value&key=eq.' + encodeURIComponent(key), {
        headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + SUPABASE_KEY }
    });
    if (!Array.isArray(rows) || !rows.length) return null;
    try { return JSON.parse(rows[0].value); } catch (e) { return null; }
}

function collectBankTokens(bank) {
    const set = new Set();
    const questions = (bank && (bank.questions || bank)) || [];
    (questions || []).forEach(q => {
        [q.images, q.analysisImages, q.optionImages].forEach(arr => (arr || []).forEach(t => { if (typeof t === 'string') set.add(t); }));
        (q.options || []).forEach(o => (o.images || []).forEach(t => { if (typeof t === 'string') set.add(t); }));
    });
    return [...set];
}

function collectCaseTokens(cases) {
    const set = new Set();
    (cases || []).forEach(c => ['issuePhotos', 'dirPhotos', 'dirExamplePhotos'].forEach(f => (c[f] || []).forEach(p => { if (p && p.t) set.add(p.t); })));
    return [...set];
}

// 培训案例题库（trainingQuestionBankData.sets[].questions[]）：审核生成的题也会带照片
function collectTrainingBankTokens(tb) {
    const set = new Set();
    ((tb && tb.sets) || []).forEach(st => (st.questions || []).forEach(q => {
        [q.images, q.analysisImages, q.optionImages].forEach(arr => (arr || []).forEach(t => { if (typeof t === 'string') set.add(t); }));
        (q.options || []).forEach(o => (o.images || []).forEach(t => { if (typeof t === 'string') set.add(t); }));
    }));
    return [...set];
}

async function getTenantToken() {
    if (!APP_SECRET) throw new Error('缺少 FEISHU_APP_SECRET 环境变量');
    const j = await httpJson('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET })
    });
    if (j.code !== 0) throw new Error('tenant token 失败: ' + (j.msg || j.code));
    return j.tenant_access_token;
}

(async () => {
    console.log('=== 图片预转存补量 ' + new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) + ' ===');
    const bank = await supaGet('questionBankData');
    const cases = await supaGet('manualCases');
    const trainingBank = await supaGet('trainingQuestionBankData');
    const bankTokens = collectBankTokens(bank);
    const caseTokens = collectCaseTokens(cases);
    const trainingTokens = collectTrainingBankTokens(trainingBank);
    const tokens = [...new Set([...bankTokens, ...caseTokens, ...trainingTokens])];
    console.log('题库图片 ' + bankTokens.length + '，案例图片 ' + caseTokens.length + '，培训案例题库图片 ' + trainingTokens.length + '，去重合计 ' + tokens.length);
    if (!tokens.length) { console.log('没有图片 token，结束'); return; }
    const tenant = await getTenantToken();
    const r = await precacheImages(tokens, {
        label: '图片补量',
        max: Number(process.env.PRECACHE_MAX) || 600,
        tenantToken: tenant,
        pages: PAGES,
        secret: SECRET
    });
    console.log('=== 完成：新增 ' + r.ok + '，已有 ' + r.existed + '，失败 ' + r.fail + '，本次后剩余约 ' + r.remaining + ' 张 ===');
})().catch(e => { console.error('❌ ' + e.message); process.exit(1); });
