/**
 * 培训案例自动同步（2026-11-01 建）
 *
 * 数据源：飞书表 Id6OsBKpWhYJm8ti08acihZbnNh 的「培训案例」页签（dd29f7）
 *   表头按名字取：质检码 / 失误类别 / 问题点描述（兼容「问题描述」）/ 品类 /
 *                问题照片 / 应操作方向（兼容「正确方向」）/ 方向照片 / 方向示例照片
 *   「日期」「更新人」不导入（和页面手动导入的字段保持一致）。
 *
 * 没填质检码的行（「/」或空）：
 *   以前页面手动导入只保留第 1 条，其余全丢。现在每一行都当独立案例同步，
 *   用表里的行号临时编号成「/-143」这种（网页靠质检码区分案例，不能全叫「/」）。
 *   等表里补上真实质检码，下一次同步会按行号认出来，自动把编号改成真实码。
 *
 * 目标：云端 app_data 的 manualCases（就是网页「案例库 → 📝 培训案例收集」那份数据）。
 *
 * 每周一、三、五、日 9:00（北京时间 = UTC 1:00）由 GitHub Actions 在云端跑：
 *   ① 读飞书表，按「质检码」整理成案例（重复码：第 1 条为准，空字段用后面的补）；
 *   ② 读云端 manualCases；
 *   ③ 逐条比对（以飞书源表为准）：
 *      - 表里新出现的质检码 → 新增；
 *      - 已有案例 → 所有字段全部用表里的覆盖，网页手改不保留；
 *      - 表里没有的培训案例 → 删除（含旧 /-行号 残留和页面手动录入的案例）；
 *      - 页面手动案例如果要保留，必须先补进飞书源表；
 *   ④ 没变化 → 不写任何东西；有变化 → 写回云端并回读校验；
 *   ⑤ 有变化发一条飞书卡片，失败由工作流发红色告警卡片。
 *
 * 首次运行也直接按源表覆盖；不再保留「认领时不改内容」的旧逻辑。
 *
 * 安全闸门（宁可这轮不同步，也不要把坏数据推上去）：
 *   ① 表读不到 / 表头没有「质检码」/ 解析出 0 条 → 中止
 *   ② 案例数比上次从飞书同步来的少一半以上 → 中止（多半是表被改坏；FORCE=1 可越过）
 *   ③ 云端 manualCases 读不到 / 解析失败 → 中止（绝不能当成空数组，否则会整份重建）
 *   ④ 写入失败 / 写完回读不一致 → 退出码 1（工作流发告警）
 *
 * 手动用法：
 *   node case-sync.js                       # 正常同步
 *   DRY_RUN=1 node case-sync.js             # 只读演练：读表、对比、打印计划，不写任何东西
 *   FORCE=1 node case-sync.js               # 越过闸门②
 *   node case-sync.js --alert-only "消息"    # 只发飞书告警卡片
 */
const { loadEmailConfig } = require('./email-calibrate');
const { precacheImages } = require('./precache-media');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PAGES = 'https://yxt-feishu.pages.dev';
const SECRET = 'yxt-feishu-2026';
const APP_ID = 'cli_aab1fa4e87bbdbd3';

const SHEET_TOKEN = 'Id6OsBKpWhYJm8ti08acihZbnNh';
const SHEET_ID = 'dd29f7';

// 培训题草稿：同步完给「还没有审核题」的新案例出草稿，卡片里带审核链接
const SITE_URL = 'https://jimu-111.github.io/youxuetang/';
const TRAIN_BANK_KEY = 'trainingQuestionBankData';

const CLOUD_KEY = 'manualCases';
const FEISHU_MARK = '_feishu';   // 1 = 这条是从飞书表同步来的（删除只认这个标记）
const HASH_FIELD = '_syncH';     // 上一次从表里看到的各字段指纹

const DRY_RUN = process.env.DRY_RUN === 'true' || process.env.DRY_RUN === '1';
const FORCE = process.env.FORCE === 'true' || process.env.FORCE === '1';
const RUN_URL = process.env.RUN_URL || '';
const REPORT_EMAIL = process.env.REPORT_EMAIL || 'xuhang02@zhuanzhuan.com';

// 应用密钥不写进本文件（仓库是公开的）。取值顺序：① Actions Secrets 注入的环境变量 ② 本机密钥文件（不进仓库）。
const APP_SECRET = process.env.FEISHU_APP_SECRET || (function () {
  try { return fs.readFileSync('C:/Users/xuhan/yxt/feishu-secret.txt', 'utf8').trim(); } catch (e) { return ''; }
})();

// Supabase 地址/密钥直接从仓库里的 index.html 读（本来就是公开在前端页面里的），
// 也可以用环境变量覆盖。绝不在这里写死新的密钥。
let SUPABASE_URL = process.env.SUPABASE_URL || (function () {
  try {
    const page = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    return (page.match(/const SUPABASE_URL = '([^']+)'/) || [])[1] || '';
  } catch (e) { return ''; }
})();
let SUPABASE_KEY = process.env.SUPABASE_KEY || (function () {
  try {
    const page = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    return (page.match(/const SUPABASE_KEY = '([^']+)'/) || [])[1] || '';
  } catch (e) { return ''; }
})();
SUPABASE_URL = String(SUPABASE_URL).replace(/\s/g, '').replace(/\/$/, '');
SUPABASE_KEY = String(SUPABASE_KEY).replace(/\s/g, '');

// ---------------- 通用网络 ----------------
function requestJson(url, opts) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers = Object.assign({}, (opts && opts.headers) || {});
    const body = opts && opts.body;
    if (body && headers['Content-Length'] === undefined) headers['Content-Length'] = Buffer.byteLength(body);
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: (opts && opts.method) || 'GET',
      headers
    }, res => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', c => d += c);
      res.on('end', () => resolve({
        status: res.statusCode,
        raw: d,
        json: (() => { try { return JSON.parse(d); } catch (e) { return null; } })()
      }));
    });
    req.on('error', reject);
    req.setTimeout((opts && opts.timeout) || 60000, () => req.destroy(new Error('请求超时')));
    if (body) req.write(body);
    req.end();
  });
}

function viaProxy(targetPath, auth, extra) {
  const headers = {
    'x-target-url': 'https://open.feishu.cn/open-apis' + targetPath,
    'x-target-auth': 'Bearer ' + auth,
    'x-target-method': (extra && extra.method) || 'GET'
  };
  if (extra && extra.body) headers['x-target-content-type'] = 'application/json';
  return new Promise((resolve, reject) => {
    const u = new URL(PAGES);
    const body = (extra && extra.body) || undefined;
    const req = https.request({ hostname: u.hostname, path: u.pathname, method: 'POST', headers }, res => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', c => d += c);
      res.on('end', () => resolve({
        status: res.statusCode,
        raw: d,
        json: (() => { try { return JSON.parse(d); } catch (e) { return null; } })()
      }));
    });
    req.on('error', reject);
    req.setTimeout(60000, () => req.destroy(new Error('代理请求超时')));
    if (body) req.write(body);
    req.end();
  });
}

// ---------------- 飞书身份 ----------------
let TENANT = null;
async function getTenantToken() {
  if (TENANT && TENANT.exp > Date.now()) return TENANT.token;
  const r = await viaProxy('/auth/v3/tenant_access_token/internal', '', {
    method: 'POST',
    body: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET })
  });
  if (!r.json || r.json.code !== 0 || !r.json.tenant_access_token) {
    throw new Error('tenant_access_token 获取失败: ' + r.status + ' ' + String(r.raw).slice(0, 200));
  }
  TENANT = { token: r.json.tenant_access_token, exp: Date.now() + (r.json.expire || 7200) * 1000 - 300000 };
  return TENANT.token;
}

let USER = null;
async function getUserToken() {
  if (USER) return USER;
  const kv = await requestJson(PAGES + '/token', { headers: { 'x-yxt-secret': SECRET } });
  let stored = kv.json && kv.json.value;
  if (typeof stored === 'string') { try { stored = JSON.parse(stored); } catch (e) { stored = null; } }
  if (stored && stored.access_token) USER = stored;
  return USER;
}

// 优先应用身份（凭据不过期），失败回退用户 token（只读，不需要刷新）
async function api(path, extra) {
  try {
    const at = await getTenantToken();
    const ra = await viaProxy(path, at, extra);
    if (ra.json && ra.json.code === 0) return ra;
    console.log('  ⚠️ 应用身份返回 code=' + (ra.json && ra.json.code) + '（' + ((ra.json && ra.json.msg) || '') + '），回退用户 token');
  } catch (e) {
    console.log('  ⚠️ 应用身份不可用：' + e.message + '，回退用户 token');
  }
  const u = await getUserToken();
  if (!u) throw new Error('应用身份与用户 token 均不可用');
  const r = await viaProxy(path, u.access_token, extra);
  if (!r.json || r.json.code !== 0) throw new Error('飞书接口失败: ' + r.status + ' ' + String(r.raw).slice(0, 200));
  return r;
}

// ---------------- 表格解析 ----------------
function cellText(c) {
  if (c === null || c === undefined) return '';
  if (typeof c === 'string') return c.trim();
  if (typeof c === 'number') return String(c);
  if (Array.isArray(c)) return c.map(x => (x && typeof x === 'object') ? (x.text || '') : String(x || '')).join('').trim();
  if (typeof c === 'object') return String(c.text || '').trim();
  return '';
}

function cellTokens(c) {
  const list = Array.isArray(c) ? c : (c ? [c] : []);
  const out = [];
  for (const x of list) {
    if (x && typeof x === 'object') {
      const t = x.fileToken || x.file_token;
      if (t) out.push({ t });
    }
  }
  return out;
}

// 字段定义：key = 网页案例里的字段名；names = 表头列名（按顺序取第一个非空的）
const FIELD_DEFS = [
  { key: 'errorCategory',    names: ['失误类别'] },
  { key: 'issueDesc',        names: ['问题点描述', '问题描述'] },
  { key: 'issuePhotos',      names: ['问题照片'], img: true },
  { key: 'correctDir',       names: ['应操作方向', '正确方向'] },
  { key: 'dirPhotos',        names: ['方向照片'], img: true },
  { key: 'dirExamplePhotos', names: ['方向示例照片'], img: true },
  { key: 'productCategory',  names: ['品类'] }
];
const ALL_FIELDS = FIELD_DEFS.map(d => d.key);
const TEXT_FIELDS = FIELD_DEFS.filter(d => !d.img).map(d => d.key);
const IMG_FIELDS = FIELD_DEFS.filter(d => d.img).map(d => d.key);

function buildColMap(headerRow) {
  const col = {};
  for (let i = 0; i < headerRow.length; i++) {
    const h = cellText(headerRow[i]);
    if (h) col[h] = i;
  }
  return col;
}

function cellAny(row, col, names) {
  for (const n of names) {
    const idx = col[n];
    if (idx === undefined) continue;
    const v = cellText(row[idx]);
    if (v) return v;
  }
  return '';
}

function extractFields(row, col) {
  const out = {};
  for (const d of FIELD_DEFS) {
    if (d.img) {
      let arr = [];
      for (const n of d.names) {
        const idx = col[n];
        if (idx === undefined) continue;
        const v = cellTokens(row[idx]);
        if (v.length) { arr = v; break; }
      }
      out[d.key] = arr;
    } else {
      out[d.key] = cellAny(row, col, d.names);
    }
  }
  return out;
}

function parseCaseRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return { cases: [], dup: [], missing: [], rowCount: 0, col: {} };
  const col = buildColMap(rows[0]);
  if (col['质检码'] === undefined) {
    throw new Error('表头里找不到「质检码」列，本轮不写入（请检查表头是否被改过）');
  }
  const byCode = new Map();
  const order = [];
  const dupCount = {};
  const missing = [];
  let rowCount = 0;

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    if (!Array.isArray(row)) continue;
    const rawCode = cellText(row[col['质检码']]);
    const fields = extractFields(row, col);
    const hasContent = TEXT_FIELDS.some(k => fields[k]) || IMG_FIELDS.some(k => (fields[k] || []).length);
    if (!rawCode && !hasContent) continue;   // 完全空白的行，跳过
    rowCount++;

    // 「/」或空质检码：每一行都是独立案例，用表里的行号临时编号（/-143 这种）。
    // 不能全叫「/」——网页的编辑/删除是按质检码找案例的，重名会改错/删错。
    const noCode = !rawCode || rawCode === '/' || rawCode === '／';
    const code = noCode ? '/-' + (r + 1) : rawCode;

    if (byCode.has(code)) {
      // 只剩真实质检码重复的情况（「/」和空码已经按行号拆开，不会重名）
      dupCount[rawCode] = (dupCount[rawCode] || 1) + 1;
      // 和页面手动导入一致：第 1 条为准，只补空着的字段
      const prev = byCode.get(code);
      for (const k of TEXT_FIELDS) if (!prev[k] && fields[k]) prev[k] = fields[k];
      for (const k of IMG_FIELDS) if ((!prev[k] || prev[k].length === 0) && fields[k].length) prev[k] = fields[k];
      continue;
    }
    const c = Object.assign({ qcCode: code }, fields, { caseType: '培训案例' });
    if (noCode) {
      c._feishuRow = r + 1;   // 云端也带着，补真实码时靠它认人
      missing.push({ row: r + 1, code: rawCode || '(空)', desc: fields.issueDesc });
    }
    // 表里的行号只给合并逻辑用，不写进云端（不可枚举，Object.assign 不会带走）
    Object.defineProperty(c, '_row', { value: r + 1, enumerable: false });
    byCode.set(code, c);
    order.push(code);
  }

  const dup = Object.keys(dupCount).map(code => ({ code, rows: dupCount[code] }));
  return {
    cases: order.map(code => byCode.get(code)),
    dup,
    missing,
    rowCount,
    col
  };
}

// ---------------- 指纹 / 合并 ----------------
function fieldHash(v) {
  return crypto.createHash('sha1').update(JSON.stringify(v === undefined ? '' : v)).digest('hex').slice(0, 10);
}

function fieldHashes(c) {
  const h = {};
  for (const k of ALL_FIELDS) h[k] = fieldHash(c[k]);
  return h;
}

// 网页里合法的「培训案例」（兼容历史上被编码损坏的「培训案��」这类值）
function isTrainingCase(c) {
  const t = String((c && c.caseType) || '');
  return !t || t.indexOf('培训案') === 0;
}

function findCaseIndex(cases, code) {
  let fallback = -1;
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    if (!c || c.qcCode !== code) continue;
    if (c[FEISHU_MARK] === 1 || isTrainingCase(c)) return i;
    if (fallback < 0) fallback = i;
  }
  return fallback;
}

/**
 * 把表里的案例合并进云端数组。
 * 返回 { cases, changed, added, updatedCases, updatedFields, deleted, adopted,
 *        addedCodes, updatedCodes, deletedCodes, warnings }
 */
function mergeCases(cloudCases, tableCases) {
  const result = (Array.isArray(cloudCases) ? cloudCases : [])
    .filter(c => c && typeof c === 'object')
    .map(c => Object.assign({}, c));

  const tableCodes = new Set(tableCases.map(t => t.qcCode));
  const tableRows = new Set(tableCases.map(t => t._row).filter(Boolean));
  const addedCodes = [];
  const updatedCodes = [];
  const deletedCodes = [];
  const reusedCodes = [];
  const warnings = [];
  let added = 0, updatedCases = 0, updatedFields = 0, deleted = 0, adopted = 0, reused = 0;

  // 0) 旧数据迁移：云端可能还留着一条质检码是「/」的占位案例（旧版手动导入只保留第 1 条）。
  //    如果它的内容和表里某个「没填码」的行完全一样，就把它接到那一行上，编号改成 /-行号，
  //    内容原样保留（包括 createTime 和网页上的手改）；接不上的才按删除处理。
  const legacySlash = result.filter(c => c[FEISHU_MARK] === 1 && (c.qcCode === '/' || c.qcCode === '／'));
  if (legacySlash.length) {
    const claimed = new Set();
    for (const legacy of legacySlash) {
      const oldH = legacy[HASH_FIELD];
      if (!oldH || typeof oldH !== 'object') continue;
      const cand = tableCases.find(t => t._feishuRow && !claimed.has(t.qcCode) &&
        !result.some(c => c !== legacy && c.qcCode === t.qcCode) &&
        ALL_FIELDS.every(k => oldH[k] === fieldHash(t[k])));
      if (!cand) continue;
      legacy.qcCode = cand.qcCode;
      legacy._feishuRow = cand._feishuRow;
      claimed.add(cand.qcCode);
      reused++;
      reusedCodes.push(cand.qcCode);
    }
  }

  // 1) 删除：以飞书源表为准。
  //    所有培训案例，只要质检码不在当前源表里，一律删除（含旧 /-行号 残留和页面手动案例）。
  //    页面手动案例要先补进源表，否则下一次同步会被清掉。
  for (let i = result.length - 1; i >= 0; i--) {
    const c = result[i];
    if (!c) continue;
    if (!(c[FEISHU_MARK] === 1 || c.caseType === '培训案例' || isTrainingCase(c))) continue;
    if (tableCodes.has(c.qcCode)) continue;
    result.splice(i, 1);
    deleted++;
    deletedCodes.push(c.qcCode);
  }

  // 2) 逐条处理表里的案例
  for (const t of tableCases) {
    let idx = findCaseIndex(result, t.qcCode);
    let viaRow = false;

    // 这一行原来没填码（云端存的是 /-行号），现在补上了真实码：按表行号接上，别删了重加
    if (idx < 0 && t._row) {
      for (let i = 0; i < result.length; i++) {
        const x = result[i];
        if (!x || x._feishuRow !== t._row) continue;
        if (x[FEISHU_MARK] !== 1 && !isTrainingCase(x)) continue;
        idx = i;
        viaRow = true;
        break;
      }
    }

    const curH = fieldHashes(t);

    if (idx < 0) {
      // 新案例：和页面手动导入一样放到最前面
      const newCase = Object.assign({}, t, {
        caseType: '培训案例',
        createTime: Date.now(),
        [FEISHU_MARK]: 1,
        [HASH_FIELD]: curH
      });
      result.unshift(newCase);
      added++;
      addedCodes.push(t.qcCode);
      continue;
    }

    const c = result[idx];
    if (c[FEISHU_MARK] !== 1 && !isTrainingCase(c)) {
      warnings.push('质检码 ' + t.qcCode + ' 在网页上已存在为「' + (c.caseType || '其他') + '」，未改动');
      continue;
    }

    if (c[FEISHU_MARK] !== 1) {
      // 源表为准：首次认领也直接用源表字段覆盖
      c[FEISHU_MARK] = 1;
      c[HASH_FIELD] = curH;
      for (const k of ALL_FIELDS) c[k] = t[k];
      if (viaRow) c.qcCode = t.qcCode;
      if (t._feishuRow) c._feishuRow = t._feishuRow; else if (viaRow) delete c._feishuRow;
      adopted++;
      continue;
    }

    const oldH = (c[HASH_FIELD] && typeof c[HASH_FIELD] === 'object') ? c[HASH_FIELD] : null;
    if (!oldH) {
      // 有标记但没有指纹（理论上不该出现）：同样以源表为准
      c[HASH_FIELD] = curH;
      for (const k of ALL_FIELDS) c[k] = t[k];
      if (viaRow) c.qcCode = t.qcCode;
      if (t._feishuRow) c._feishuRow = t._feishuRow; else if (viaRow) delete c._feishuRow;
      adopted++;
      continue;
    }

    let codeChanged = false;
    if (viaRow && c.qcCode !== t.qcCode) { c.qcCode = t.qcCode; codeChanged = true; }

    const changedFields = [];
    for (const k of ALL_FIELDS) {
      if (oldH[k] !== curH[k]) changedFields.push(k);
      // 源表为准：不管网页上有没有手改，字段全部按源表覆盖
      c[k] = t[k];
    }
    c[HASH_FIELD] = curH;
    c[FEISHU_MARK] = 1;
    if (t._feishuRow) c._feishuRow = t._feishuRow;
    else if (viaRow) delete c._feishuRow;

    if (changedFields.length || codeChanged) {
      updatedCases++;
      updatedFields += changedFields.length;
      updatedCodes.push(t.qcCode);
    }
  }

  return {
    cases: result,
    changed: (added + updatedCases + deleted + adopted + reused) > 0,
    added,
    updatedCases,
    updatedFields,
    deleted,
    adopted,
    reused,
    addedCodes,
    updatedCodes,
    deletedCodes,
    reusedCodes,
    warnings
  };
}

function checkGates(cloudCases, tableCases, force) {
  if (!Array.isArray(tableCases) || tableCases.length === 0) {
    throw new Error('表里读不到任何有效案例（0 条），本轮不写入。请检查表格是否被清空、表头是否被改过');
  }
  const prevFeishu = (Array.isArray(cloudCases) ? cloudCases : []).filter(c => c && c[FEISHU_MARK] === 1).length;
  if (!force && prevFeishu >= 4 && tableCases.length < prevFeishu * 0.5) {
    throw new Error('表里的案例从 ' + prevFeishu + ' 条掉到 ' + tableCases.length + ' 条（少了一半以上），多半是表被改坏。本轮不写入；确认无误可用 FORCE=1 强制同步');
  }
}

// ---------------- 云端（Supabase app_data） ----------------
function supabaseHeaders(extra) {
  return Object.assign({
    apikey: SUPABASE_KEY,
    Authorization: 'Bearer ' + SUPABASE_KEY
  }, extra || {});
}

function assertSupabaseConfig() {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    throw new Error('没有读到 Supabase 地址/密钥（缺 index.html 或环境变量 SUPABASE_URL/SUPABASE_KEY）');
  }
}

async function readCloudManualCases() {
  assertSupabaseConfig();
  const r = await requestJson(
    SUPABASE_URL + '/rest/v1/app_data?select=value,updated_at&key=eq.' + encodeURIComponent(CLOUD_KEY) + '&limit=1',
    { headers: supabaseHeaders() }
  );
  if (r.status !== 200) {
    throw new Error('读取云端培训案例失败：HTTP ' + r.status + ' ' + String(r.raw).slice(0, 200));
  }
  const row = Array.isArray(r.json) ? r.json[0] : null;
  if (!row) return { cases: [], rawValue: null, updatedAt: null, exists: false };
  let arr;
  try { arr = JSON.parse(row.value); } catch (e) {
    throw new Error('云端培训案例不是合法 JSON，本轮不写入：' + e.message);
  }
  if (!Array.isArray(arr)) throw new Error('云端培训案例不是数组，本轮不写入');
  return { cases: arr, rawValue: row.value, updatedAt: row.updated_at, exists: true };
}

async function writeCloudManualCases(value) {
  assertSupabaseConfig();
  const body = JSON.stringify({ key: CLOUD_KEY, value: value, updated_at: new Date().toISOString() });
  const r = await requestJson(SUPABASE_URL + '/rest/v1/app_data', {
    method: 'POST',
    headers: supabaseHeaders({
      'Content-Type': 'application/json',
      'Prefer': 'resolution=merge-duplicates'
    }),
    body,
    timeout: 90000
  });
  if (r.status < 200 || r.status >= 300) {
    throw new Error('写入云端培训案例失败：HTTP ' + r.status + ' ' + String(r.raw).slice(0, 300));
  }
}

// ---------------- 培训题草稿（2026-11-15） ----------------
async function readCloudKey(key) {
  assertSupabaseConfig();
  const r = await requestJson(
    SUPABASE_URL + '/rest/v1/app_data?select=value&key=eq.' + encodeURIComponent(key) + '&limit=1',
    { headers: supabaseHeaders() }
  );
  if (r.status !== 200) return null;
  return (Array.isArray(r.json) && r.json[0]) ? r.json[0].value : null;
}
async function writeCloudKey(key, value) {
  assertSupabaseConfig();
  const body = JSON.stringify({ key: key, value: value, updated_at: new Date().toISOString() });
  const r = await requestJson(SUPABASE_URL + '/rest/v1/app_data', {
    method: 'POST',
    headers: supabaseHeaders({ 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates' }),
    body,
    timeout: 30000
  });
  if (r.status < 200 || r.status >= 300) {
    throw new Error('写入 ' + key + ' 失败：HTTP ' + r.status + ' ' + String(r.raw).slice(0, 200));
  }
}

function tqNorm(s) {
  return String(s == null ? '' : s)
    .replace(/\r\n?/g, '\n').replace(/\u000b/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function tqShuffle(a) {
  const r = a.slice();
  for (let i = r.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = r[i]; r[i] = r[j]; r[j] = t; }
  return r;
}
function tqLetter(i) { return String.fromCharCode(65 + i); }
function tqPickDirs(pool, excludeTexts, count, targetLen) {
  let cands = pool.filter(x => x && x.text && excludeTexts.indexOf(x.text) < 0);
  const seen = {};
  cands = cands.filter(x => { if (seen[x.text]) return false; seen[x.text] = 1; return true; });
  cands.sort((a, b) => Math.abs(a.text.length - targetLen) - Math.abs(b.text.length - targetLen));
  return tqShuffle(cands.slice(0, Math.max(count * 3, count))).slice(0, count);
}
function tqCaseImages(c) {
  const images = [], analysisImages = [];
  (c.issuePhotos || []).forEach(p => { if (p && p.t && images.length < 2) images.push(p.t); });
  (c.dirPhotos || []).forEach(p => { if (p && p.t && analysisImages.length < 2) analysisImages.push(p.t); });
  (c.dirExamplePhotos || []).forEach(p => { if (p && p.t && analysisImages.length < 2) analysisImages.push(p.t); });
  return { images, analysisImages };
}
function buildTrainingDrafts(cases) {
  let valid = cases.filter(c => tqNorm(c.issueDesc) && tqNorm(c.correctDir));
  const seenQc = {};
  valid = valid.filter(c => {
    const k = String(c.qcCode || '') + '|' + tqNorm(c.issueDesc).slice(0, 30);
    if (seenQc[k]) return false; seenQc[k] = 1; return true;
  });
  if (valid.length < 2) return [];

  const dirs = valid.map(c => ({ qc: c.qcCode, text: tqNorm(c.correctDir), c }));
  const issues = valid.map(c => ({ qc: c.qcCode, text: tqNorm(c.issueDesc), c }));
  const drafts = [];

  function pushJudge(c, isTrue) {
    let text = tqNorm(c.correctDir);
    if (!isTrue) {
      const other = tqPickDirs(dirs.filter(d => d.qc !== c.qcCode && d.text !== text), [text], 1, text.length)[0];
      if (!other) return;
      text = other.text;
    }
    const im = tqCaseImages(c);
    drafts.push({
      type: 'judge',
      question: '案例：' + tqNorm(c.issueDesc) + '\n\n判断：以下处理方向是否正确？\n' + text,
      options: [], answer: isTrue ? '正确' : '错误',
      explanation: isTrue
        ? '依据案例 ' + (c.qcCode || '') + ' 的正确方向：\n' + tqNorm(c.correctDir)
        : '本案例的正确方向是：\n' + tqNorm(c.correctDir) + '\n（选项中给出的是另一条案例的方向，因此不正确）',
      images: im.images, analysisImages: im.analysisImages, sourceQc: String(c.qcCode || '')
    });
  }
  function pushChoice(c) {
    const correct = tqNorm(c.correctDir);
    const ds = tqPickDirs(dirs.filter(d => d.qc !== c.qcCode && d.text !== correct), [correct], 3, correct.length);
    if (ds.length < 3) return;
    const all = tqShuffle([correct].concat(ds.map(d => d.text)));
    const options = all.map((t, i) => ({ key: tqLetter(i), text: t }));
    const im = tqCaseImages(c);
    drafts.push({
      type: 'choice',
      question: '案例：' + tqNorm(c.issueDesc) + '\n\n以下哪项是正确的处理方向？',
      options, answer: tqLetter(all.indexOf(correct)),
      explanation: '依据案例 ' + (c.qcCode || '') + ' 的正确方向：\n' + correct,
      images: im.images, analysisImages: im.analysisImages, sourceQc: String(c.qcCode || '')
    });
  }
  function pushMulti(k) {
    let correctPool = valid.slice(k, k + 3);
    if (correctPool.length < 2) correctPool = valid.slice(0, 2);
    if (correctPool.length < 2) return;
    const correctTexts = correctPool.map(c => tqNorm(c.correctDir));
    const wrongs = tqPickDirs(issues.filter(x => correctPool.every(c => String(c.qcCode) !== String(x.qc))), correctTexts, 2, correctTexts[0].length);
    if (wrongs.length < 1) return;
    const all = tqShuffle(correctTexts.concat(wrongs.map(w => w.text)));
    const options = all.map((t, i) => ({ key: tqLetter(i), text: t }));
    const ans = [];
    correctTexts.forEach(t => { const i = all.indexOf(t); if (i >= 0) ans.push(tqLetter(i)); });
    ans.sort();
    const im = tqCaseImages(correctPool[0]);
    drafts.push({
      type: 'multi',
      question: '以下哪些是本期培训案例中的正确做法？（多选）',
      options, answer: ans.join(''),
      explanation: '正确项来自案例：' + correctPool.map(c => c.qcCode || '').join('、') + '；错误项是本期案例的问题描述。',
      images: im.images, analysisImages: im.analysisImages, sourceQc: String(correctPool[0].qcCode || '')
    });
  }

  for (let i = 0; i < 4; i++) pushJudge(valid[i % valid.length], i % 2 === 0);
  for (let j = 0; j < 4; j++) pushChoice(valid[(j + 4) % valid.length]);
  pushMulti(0); pushMulti(3);

  const seen = {};
  return drafts.filter(d => {
    const k = d.type + '|' + tqNorm(d.question) + '|' + (d.options || []).map(o => o.text).join('|');
    if (seen[k]) return false;
    seen[k] = 1; return true;
  });
}

async function prepareTrainingDrafts(merged) {
  const newCodes = (merged.addedCodes || []);
  if (!newCodes.length) return null;
  const cases = newCodes.map(code => merged.cases.find(c => String(c.qcCode) === String(code))).filter(Boolean);
  if (!cases.length) return null;

  // 已经有审核题的案例不重复出
  const approved = {};
  try {
    const raw = await readCloudKey(TRAIN_BANK_KEY);
    if (raw) {
      const b = JSON.parse(raw);
      (b.sets || []).forEach(s => (s.questions || []).forEach(q => { if (q.sourceQc) approved[String(q.sourceQc)] = 1; }));
    }
  } catch (e) { console.log('⚠️ 读取培训题库失败（按全部新案例出题）：' + e.message); }
  const need = cases.filter(c => !approved[String(c.qcCode)]);
  if (!need.length) return null;

  const drafts = buildTrainingDrafts(need);
  if (drafts.length < 5) return null;
  const batchId = 'trb_' + Date.now().toString(36);
  await writeCloudKey('trainingDraft_' + batchId, JSON.stringify({
    id: batchId, createdAt: new Date().toISOString(), drafts: drafts
  }));
  return { count: drafts.length, batchId: batchId, url: SITE_URL + '?trainreview=' + encodeURIComponent(batchId) };
}

// ---------------- 飞书告警卡片 ----------------
async function sendCard(title, msg, color) {
  let _to = REPORT_EMAIL;
  try { const _cal = await loadEmailConfig(); _to = (_cal.config && _cal.config.reportEmail) || _to; } catch (e) {}
  if (process.env.NO_CARD === '1') { console.log('📨（NO_CARD=1，未发送飞书卡片）'); return; }
  try {
    const card = {
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: title }, template: color || 'red' },
      elements: [{ tag: 'div', text: { tag: 'lark_md', content: msg } }]
        .concat(RUN_URL ? [{ tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: '📋 查看日志' }, type: 'primary', url: RUN_URL }] }] : [])
    };
    const r = await api('/im/v1/messages?receive_id_type=email', {
      method: 'POST',
      body: JSON.stringify({ receive_id: _to, msg_type: 'interactive', content: JSON.stringify(card) })
    });
    if (!r.json || r.json.code !== 0) throw new Error('HTTP ' + r.status + ' ' + String(r.raw).slice(0, 200));
    console.log('📨 飞书卡片已发送');
  } catch (e) {
    console.log('⚠️ 飞书卡片发送失败: ' + e.message);
  }
}

// ---------------- 主流程 ----------------
async function readCaseTable() {
  const r = await api('/sheets/v2/spreadsheets/' + SHEET_TOKEN + '/values/' + SHEET_ID + '?majorDimension=ROWS');
  const rows = (r.json && r.json.data && r.json.data.valueRange && r.json.data.valueRange.values) || [];
  console.log('📖 表里读到 ' + rows.length + ' 行（含表头和空行）');
  return rows;
}

function listCodes(arr, max) {
  const m = max || 20;
  const s = arr.slice(0, m).join('、');
  return arr.length > m ? s + ' …等 ' + arr.length + ' 条' : s;
}

function buildCardMessage(merged, dup, missing, firstRun, training) {
  const lines = [];
  const total = (merged.cases || []).length;
  lines.push('当前共 **' + total + '** 个培训案例');
  if (firstRun) lines.push('首次同步：认领 **' + merged.adopted + '** 条现有案例（内容未改）');
  if (merged.reused) lines.push('复用 **' + merged.reused + '** 条旧的「/」占位案例（内容保留，编号改为 ' + listCodes(merged.reusedCodes, 5) + '）');
  if (merged.added) lines.push('新增 **' + merged.added + '** 条：' + listCodes(merged.addedCodes, 10));
  if (merged.updatedCases) lines.push('更新 **' + merged.updatedCases + '** 条：' + listCodes(merged.updatedCodes, 10));
  if (merged.deleted) lines.push('删除 **' + merged.deleted + '** 条：' + listCodes(merged.deletedCodes, 10));
  if (!lines.length) lines.push('内容和上次一致，没有变化');
  if (training) {
    lines.push('');
    lines.push('🎓 已初步生成 **' + training.count + '** 道题（判断 / 单选 / 多选），**等你审核后入库**。');
    lines.push('👉 [去审核题目](' + training.url + ')');
  } else if (merged.added) {
    lines.push('');
    lines.push('🎓 本次新增的案例都已有审核题，没有重复出题。');
  }
  lines.push('');
  lines.push('规则：表里改了哪项就用表里的；网页手动改过、表里没变的项保留；手动录入的案例不动。');
  if (missing && missing.length) {
    lines.push('ℹ️ 表里有 **' + missing.length + '** 行没填质检码（「/」或空），已按表里的行号临时编号为 /-行号，全部同步了。建议补上真实质检码，补完后下次同步会自动改成真实码。');
  }
  if (dup && dup.length) {
    lines.push('⚠️ 表里有 ' + dup.length + ' 个质检码重复；重复码按第 1 条为准、空字段用后面的补。');
  }
  if (merged.warnings && merged.warnings.length) {
    lines.push('⚠️ ' + merged.warnings.slice(0, 5).join('；') + (merged.warnings.length > 5 ? ' …' : ''));
  }
  return lines.join('\n');
}

// 收集培训案例里的图片 token（问题照片/方向照片/方向示例照片）
function collectCaseImageTokens(cases) {
  const set = new Set();
  (cases || []).forEach(c => ['issuePhotos', 'dirPhotos', 'dirExamplePhotos'].forEach(f => (c[f] || []).forEach(p => { if (p && p.t) set.add(p.t); })));
  return [...set];
}

async function main() {
  console.log('=== 培训案例自动同步 ' + new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) + ' ===');
  if (DRY_RUN) console.log('🔍 DRY_RUN：只读演练，不会写任何东西');

  const rows = await readCaseTable();
  const parsed = parseCaseRows(rows);
  console.log('📋 表里有效案例：' + parsed.cases.length + ' 条（含没填码的行；原始 ' + parsed.rowCount + ' 行）');
  if (parsed.missing.length) {
    console.log('ℹ️ 没填质检码的行 ' + parsed.missing.length + ' 行（已按行号临时编号）：' + parsed.missing.map(m => '第' + m.row + '行→/-' + m.row).slice(0, 20).join('、') + (parsed.missing.length > 20 ? ' …' : ''));
  }
  if (parsed.dup.length) {
    console.log('ℹ️ 重复质检码 ' + parsed.dup.length + ' 个：' + parsed.dup.map(d => d.code + '×' + d.rows).slice(0, 20).join('、') + (parsed.dup.length > 20 ? ' …' : ''));
  }

  const cloud = await readCloudManualCases();
  console.log('☁️ 云端现有案例：' + cloud.cases.length + ' 条' + (cloud.exists ? '' : '（云端还没有这一行，将新建）'));

  checkGates(cloud.cases, parsed.cases, FORCE);

  const prevFeishu = cloud.cases.filter(c => c && c[FEISHU_MARK] === 1).length;
  const merged = mergeCases(cloud.cases, parsed.cases);
  const firstRun = prevFeishu === 0 && merged.adopted > 0;

  console.log('\n—— 本次计划 ——');
  console.log('  新增：' + merged.added + (merged.added ? '（' + listCodes(merged.addedCodes) + '）' : ''));
  console.log('  更新：' + merged.updatedCases + (merged.updatedCases ? '（' + listCodes(merged.updatedCodes) + '）' : ''));
  console.log('  删除：' + merged.deleted + (merged.deleted ? '（' + listCodes(merged.deletedCodes) + '）' : ''));
  console.log('  认领：' + merged.adopted);
  if (merged.reused) console.log('  复用旧「/」案例：' + merged.reused + '（' + listCodes(merged.reusedCodes) + '）');
  if (merged.warnings.length) merged.warnings.forEach(w => console.log('  ⚠️ ' + w));

  if (!merged.changed) {
    console.log('\n✅ 内容和上次一致，不用更新（只比对，没有写任何东西）');
    return { changed: false };
  }

  if (DRY_RUN) {
    console.log('\n🔍 DRY_RUN：检测到变化，但只是演练，没有写入云端');
    return { changed: true, dryRun: true, merged };
  }

  const value = JSON.stringify(merged.cases);
  const sizeKB = (Buffer.byteLength(value) / 1024).toFixed(1);
  console.log('\n💾 写入云端 ' + CLOUD_KEY + '（' + merged.cases.length + ' 条，' + sizeKB + 'KB）...');
  await writeCloudManualCases(value);

  const back = await readCloudManualCases();
  if (back.rawValue !== value) {
    throw new Error('写完回读校验不一致（云端那份和本次结果对不上），请检查');
  }
  console.log('✅ 回读校验通过');

  // 图片预转存（2026-12-14）：案例图片同步时就转 KV，培训推送/考试抽到哪条都有现成图。
  if (!DRY_RUN) {
    try {
      const imgTokens = collectCaseImageTokens(merged.cases);
      if (imgTokens.length) {
        const ir = await precacheImages(imgTokens, {
          label: '培训案例图片',
          max: Number(process.env.PRECACHE_MAX) || 400,
          tenantToken: await getTenantToken(),
          pages: PAGES,
          secret: SECRET
        });
        console.log('  🖼️ 培训案例图片：新增 ' + ir.ok + '，已有 ' + ir.existed + '，失败 ' + ir.fail + (ir.remaining ? '，还剩 ' + ir.remaining + ' 张下次' : ''));
      }
    } catch (e) {
      console.log('⚠️ 培训案例图片预转存失败（案例已同步，不影响）：' + e.message);
    }
  }

  // 2026-11-15：给「还没有审核题」的新案例生成培训题草稿，卡片里带审核链接
  let training = null;
  try { training = await prepareTrainingDrafts(merged); }
  catch (e) { console.log('⚠️ 生成培训题草稿失败（不影响案例同步）：' + e.message); }

  await sendCard(
    firstRun ? '✅ 培训案例自动同步已启用' : '✅ 培训案例已自动更新',
    buildCardMessage(merged, parsed.dup, parsed.missing, firstRun, training),
    'green'
  );
  return { changed: true, merged, training };
}

// ---------------- 入口 ----------------
module.exports = {
  cellText, cellTokens, buildColMap, extractFields, parseCaseRows,
  fieldHash, fieldHashes, isTrainingCase, mergeCases, checkGates,
  buildTrainingDrafts, tqNorm, prepareTrainingDrafts,
  CLOUD_KEY, FEISHU_MARK, HASH_FIELD
};

if (require.main === module) {
  const ARGV = process.argv.slice(2);
  if (ARGV[0] === '--alert-only') {
    sendCard('❌ 培训案例自动同步未完成', ARGV[1] || '（无详情）', 'red').then(() => process.exit(0));
  } else {
    main().then(() => process.exit(0)).catch(e => {
      console.log('\n❌ ' + (e && e.message || e));
      process.exit(1);
    });
  }
}
