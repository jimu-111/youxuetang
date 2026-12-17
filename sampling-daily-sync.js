/**
 * 抽检量每日云端同步 + 每周校准（2026-12-17 建）
 *
 * 数据源：飞书表 D6FewOnrhiyLX7kuNFEcdHSZntx
 *   - 抽检数据源【线上】HC6Mm6（当前约 9.4 万行）
 *   - 抽检数据源【实物】HIkyyf（当前约 16.9 万行）
 *   只读 A 列（日期）、B 列（站点）、F 列（初审人）；F 列空的行照样计入抽检量，人名记为 ""（早期数据 F 列为空）。
 *
 * 存到 Supabase app_data：
 *   - 日键 feishu_sampling_YYYY-MM-DD：
 *       { date, online: { 站点: { 初审人原值: 数量 } }, physical: { ... } }
 *   - 轻量索引 feishu_sampling_index：
 *       { updatedAt, firstDate, lastDate, lastRowOnline, lastRowPhysical,
 *         days: [ { date, online, physical, total,
 *                   onlineRowStart, onlineRowEnd, physicalRowStart, physicalRowEnd } ] }
 *
 * 日常（每天 9:30 北京，GitHub Actions + Cloudflare 准点触发器）：
 *   - 有索引：按 lastRowOnline/lastRowPhysical 只读新增的尾部行（增量，几秒）；
 *     把新增行合并进已有日键（同一天可能分多次追加），更新索引后写回。
 *   - 没有索引：自动走一次全量建库（分块读 A/B/F 三列）。
 *
 * 每周校准（每周日 11:00 北京，--verify）：
 *   - 全量重读两张表，逐天对比云端日键与索引；
 *   - 不一致的天数用飞书数据重写（云端多出来的非零数据清成 0），
 *     索引整份重建；写后回读核对；发飞书卡片汇报「一致 / 已校准 N 天」。
 *
 * 手动用法：
 *   node sampling-daily-sync.js                  # 日常增量（等同于定时任务）
 *   node sampling-daily-sync.js --full           # 全量重建（首次建库 / 手动修复）
 *   node sampling-daily-sync.js --verify         # 全量校验 + 校准（每周任务）
 *   DRY_RUN=1 node sampling-daily-sync.js --full # 只读演练，不写云端
 *   node sampling-daily-sync.js --alert-only "消息"  # 只发飞书告警卡片
 */
const https = require('https');
const fs = require('fs');
const path = require('path');

let loadEmailConfig = null;
try { loadEmailConfig = require('./email-calibrate').loadEmailConfig; } catch (e) {}

const PAGES = 'https://yxt-feishu.pages.dev';
const SECRET = 'yxt-feishu-2026';
const APP_ID = 'cli_aab1fa4e87bbdbd3';

const SHEET_TOKEN = 'D6FewOnrhiyLX7kuNFEcdHSZntx';
const SHEETS = [
  { key: 'online', id: 'HC6Mm6', name: '线上' },
  { key: 'physical', id: 'HIkyyf', name: '实物' }
];
const INDEX_KEY = 'feishu_sampling_index';
const DAY_PREFIX = 'feishu_sampling_';
const CHUNK = 20000;   // 全量读取每块行数
const WRITE_CONC = 8;  // 写 Supabase 并发

const ARGV = process.argv.slice(2);
const VERIFY = ARGV.includes('--verify') || process.env.VERIFY === '1';
const FULL = ARGV.includes('--full') || process.env.FULL === '1' || process.env.FULL === 'true' || VERIFY;
const DRY_RUN = ARGV.includes('--dry-run') || process.env.DRY_RUN === '1';
const FORCE = process.env.FORCE === '1' || ARGV.includes('--force');
const RUN_URL = process.env.RUN_URL || '';
const REPORT_EMAIL = process.env.REPORT_EMAIL || 'xuhang02@zhuanzhuan.com';

const APP_SECRET = process.env.FEISHU_APP_SECRET || (function () {
  try { return fs.readFileSync('C:/Users/xuhan/yxt/feishu-secret.txt', 'utf8').trim(); } catch (e) { return ''; }
})();

// Supabase 地址/密钥从 index.html 里取（本来就是公开在前端页面里的），环境变量可覆盖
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
      hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search,
      method: (opts && opts.method) || 'GET', headers
    }, res => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', c => d += c);
      res.on('end', () => resolve({
        status: res.statusCode, raw: d,
        json: (() => { try { return JSON.parse(d); } catch (e) { return null; } })()
      }));
    });
    req.on('error', reject);
    req.setTimeout((opts && opts.timeout) || 60000, () => req.destroy(new Error('请求超时')));
    if (body) req.write(body);
    req.end();
  });
}

// 经 yxt-feishu.pages.dev 代理访问飞书（超时放宽，读大块用）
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
        status: res.statusCode, raw: d,
        json: (() => { try { return JSON.parse(d); } catch (e) { return null; } })()
      }));
    });
    req.on('error', reject);
    req.setTimeout((extra && extra.timeout) || 180000, () => req.destroy(new Error('代理请求超时')));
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
    body: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET || '' })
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

// 优先应用身份（凭据不过期），失败回退用户 token（只读）
async function api(p, extra) {
  try {
    const at = await getTenantToken();
    const ra = await viaProxy(p, at, extra);
    if (ra.json && ra.json.code === 0) return ra;
    console.log('  ⚠️ 应用身份返回 code=' + (ra.json && ra.json.code) + '（' + ((ra.json && ra.json.msg) || '') + '），回退用户 token');
  } catch (e) {
    console.log('  ⚠️ 应用身份不可用：' + e.message + '，回退用户 token');
  }
  const u = await getUserToken();
  if (!u) throw new Error('应用身份与用户 token 均不可用');
  const r = await viaProxy(p, u.access_token, extra);
  if (!r.json || r.json.code !== 0) throw new Error('飞书接口失败: ' + r.status + ' ' + String(r.raw).slice(0, 200));
  return r;
}

// ---------------- Supabase ----------------
function kvUpsert(key, value) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ items: [{ key, v: String(value), t: new Date().toISOString() }] });
    const u = new URL('https://yxt-feishu.pages.dev/data');
    const req = https.request({
      hostname: u.hostname, path: u.pathname, method: 'POST',
      headers: { 'x-yxt-secret': SECRET, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => { res.resume(); res.on('end', () => resolve(res.statusCode < 400)); });
    req.on('error', () => resolve(false));
    req.write(body); req.end();
  });
}

function supabaseUpsert(key, value) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify([{ key, value: typeof value === 'string' ? value : JSON.stringify(value), updated_at: new Date().toISOString() }]);
    const u = new URL(SUPABASE_URL + '/rest/v1/app_data');
    const req = https.request({
      hostname: u.hostname, path: u.pathname, method: 'POST',
      headers: {
        'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY,
        'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates',
        'Content-Length': Buffer.byteLength(body)
      }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        if (res.statusCode >= 400) {
          kvUpsert(key, body ? JSON.parse(body)[0].value : '').then(ok => {
            console.log('  ⚠️ Supabase ' + res.statusCode + '，已转存 KV 兜底（' + (ok ? '成功' : '失败') + '）: ' + key);
            resolve();
          });
        } else resolve();
      });
    });
    req.on('error', err => {
      kvUpsert(key, JSON.parse(body)[0].value).then(ok => {
        console.log('  ⚠️ Supabase 网络错误（' + err.message + '），已转存 KV 兜底（' + (ok ? '成功' : '失败') + '）: ' + key);
        resolve();
      });
    });
    req.write(body); req.end();
  });
}

function supabaseGet(key) {
  return new Promise((resolve, reject) => {
    const u = new URL(SUPABASE_URL + '/rest/v1/app_data?select=value&key=eq.' + encodeURIComponent(key));
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'GET',
      headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
    }, res => {
      res.setEncoding('utf8');
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        if (res.statusCode >= 400) return reject(new Error('HTTP ' + res.statusCode));
        try { const rows = JSON.parse(d); resolve(rows.length ? rows[0].value : null); }
        catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// 拉取所有 feishu_sampling_YYYY-MM-DD 日键（分页）
async function supabaseGetAllDays() {
  const out = {};
  const PAGE = 500;
  for (let offset = 0; ; offset += PAGE) {
    const url = SUPABASE_URL + '/rest/v1/app_data?select=key,value&key=like.feishu_sampling_*&order=key.asc&limit=' + PAGE + '&offset=' + offset;
    const r = await requestJson(url, { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY } });
    if (!Array.isArray(r.json)) throw new Error('读取云端抽检日键失败: HTTP ' + r.status + ' ' + String(r.raw).slice(0, 120));
    for (const row of r.json) {
      if (!row || !row.key || row.key === INDEX_KEY) continue;
      try { out[row.key] = JSON.parse(row.value); } catch (e) { out[row.key] = null; }
    }
    if (r.json.length < PAGE) break;
  }
  return out;
}

// ---------------- 日期解析（与 index.html 的 parseFeishuDate 保持一致） ----------------
function excelSerialToDate(serial) {
  const d = new Date(Math.round((serial - 25569) * 86400) * 1000);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
function cellText(c) {
  if (c === null || c === undefined) return '';
  if (typeof c === 'string') return c.trim();
  if (typeof c === 'number') return String(c);
  if (Array.isArray(c)) return c.map(x => (x && typeof x === 'object') ? (x.text || '') : String(x || '')).join('').trim();
  if (typeof c === 'object') return String(c.text || '').trim();
  return '';
}
function parseFeishuDate(val) {
  if (!val) return null;
  if (val instanceof Date) {
    if (isNaN(val.getTime())) return null;
    return new Date(val.getFullYear(), val.getMonth(), val.getDate());
  }
  let str = Array.isArray(val) || typeof val === 'object' ? cellText(val) : String(val).trim();
  // 全角数字 / 全角标点归一化（表里可能有全角写法）
  str = str.replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFF10 + 48))
           .replace(/[／]/g, '/').replace(/[－—–]/g, '-').replace(/[．。]/g, '.').replace(/[　\s]+/g, ' ').trim();
  if (!str || str === '日期' || str === '时间') return null;
  if (/^\d+(\.\d+)?$/.test(str)) {
    const num = parseFloat(str);
    if (num > 40000 && num < 100000) return excelSerialToDate(num);
    if (/^\d{8}$/.test(str)) {
      const y8 = parseInt(str.substring(0, 4)), m8 = parseInt(str.substring(4, 6)), d8 = parseInt(str.substring(6, 8));
      if (y8 >= 2000 && m8 >= 1 && m8 <= 12 && d8 >= 1 && d8 <= 31) return new Date(y8, m8 - 1, d8);
    }
    if (str.indexOf('.') < 0) return null;
  }
  // 带年份：2026-07-12 / 2026/7/12 / 2026.7.12 / 2026年7月12日（可带时间后缀）
  const m = str.match(/(\d{4})[年\/\-\.](\d{1,2})[月\/\-\.](\d{1,2})/);
  if (m) {
    const yy = parseInt(m[1]), mm = parseInt(m[2]), dd = parseInt(m[3]);
    if (yy >= 2000 && mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) return new Date(yy, mm - 1, dd);
  }
  // 月/日/年：12/17/2026、12-17-2026、12.17.2026（美式写法）
  const mUS = str.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})/);
  if (mUS) {
    const mmU = parseInt(mUS[1]), ddU = parseInt(mUS[2]), yyU = parseInt(mUS[3]);
    if (yyU >= 2000 && mmU >= 1 && mmU <= 12 && ddU >= 1 && ddU <= 31) return new Date(yyU, mmU - 1, ddU);
  }
  // 两位年：26-12-17 / 26/12/17
  const mY2 = str.match(/^(\d{2})[年\/\-\.](\d{1,2})[月\/\-\.](\d{1,2})/);
  if (mY2) {
    const yy2 = 2000 + parseInt(mY2[1]), mm3 = parseInt(mY2[2]), dd3 = parseInt(mY2[3]);
    if (mm3 >= 1 && mm3 <= 12 && dd3 >= 1 && dd3 <= 31) return new Date(yy2, mm3 - 1, dd3);
  }
  // 无年份：7月12日 / 7-12 / 7/12 / 7.12 → 补当年
  const m2 = str.match(/^(\d{1,2})[月\/\-\.](\d{1,2})/);
  if (m2) {
    const mm2 = parseInt(m2[1]), dd2 = parseInt(m2[2]);
    if (mm2 >= 1 && mm2 <= 12 && dd2 >= 1 && dd2 <= 31) {
      const now = new Date();
      return new Date(now.getFullYear(), mm2 - 1, dd2);
    }
  }
  return null;
}
function fmtDate(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// ---------------- 飞书表读取 ----------------
// 读一个 sheet 某段的 A/B/F 三列，返回 [[A,B,F], ...]（下标 0=日期 1=站点 2=初审人）
async function fetchSheetCols(sheetId, startRow, endRow) {
  const endPart = (endRow === null || endRow === undefined) ? '' : String(endRow);
  // A 日期 / B 站点 / D 业务方 / E 业务线 / F 初审人 / G 抽检人
  const ranges = sheetId + '!A' + startRow + ':A' + endPart + ',' +
                 sheetId + '!B' + startRow + ':B' + endPart + ',' +
                 sheetId + '!D' + startRow + ':D' + endPart + ',' +
                 sheetId + '!E' + startRow + ':E' + endPart + ',' +
                 sheetId + '!F' + startRow + ':F' + endPart + ',' +
                 sheetId + '!G' + startRow + ':G' + endPart;
  const r = await api('/sheets/v2/spreadsheets/' + SHEET_TOKEN + '/values_batch_get?ranges=' + encodeURIComponent(ranges));
  const vrs = (r.json && r.json.data && r.json.data.valueRanges) || [];
  if (vrs.length < 6) throw new Error('多范围返回不完整: ' + JSON.stringify(vrs).slice(0, 200));
  const cols = vrs.map(v => v.values || []);
  const n = Math.max.apply(null, cols.map(c => c.length));
  const rows = [];
  for (let i = 0; i < n; i++) {
    rows.push(cols.map(c => (c[i] && c[i].length) ? c[i][0] : null));
  }
  return rows;
}

function rowEmpty(r) {
  if (!r) return true;
  for (let i = 0; i < 6; i++) if (cellText(r[i]) !== '') return false;
  return true;
}

// ---- D 业务方 / E 业务线 / G 抽检人 维度（按 站点|业务方|业务线|初审人|抽检人 组合计数）----
function dimsFromMap(dimMaps, ds) {
  const out = { online: { combos: [] }, physical: { combos: [] } };
  ['online', 'physical'].forEach(tp => {
    const m = dimMaps && dimMaps[ds + '|' + tp];
    if (!m) return;
    out[tp].combos = Object.keys(m).sort().map(k => m[k].t.concat([m[k].n]));
  });
  return out;
}
function combosToMap(combos) {
  const m = {};
  (combos || []).forEach(x => {
    if (!Array.isArray(x) || x.length < 6) return;
    const t = x.slice(0, 5).map(v => String(v == null ? '' : v));
    const k = t.join('\u0001');
    const cnt = Number(x[5]) || 0;
    if (!cnt) return;
    if (m[k]) m[k].n += cnt; else m[k] = { t: t, n: cnt };
  });
  return m;
}
function mergeDimsArrays(a, b) {
  const out = { online: { combos: [] }, physical: { combos: [] } };
  ['online', 'physical'].forEach(tp => {
    const m = combosToMap((a && a[tp] && a[tp].combos) || []);
    const m2 = combosToMap((b && b[tp] && b[tp].combos) || []);
    Object.keys(m2).forEach(k => { if (m[k]) m[k].n += m2[k].n; else m[k] = m2[k]; });
    out[tp].combos = Object.keys(m).sort().map(k => m[k].t.concat([m[k].n]));
  });
  return out;
}

async function getSheetRowCount(sheetId) {
  try {
    const r = await api('/sheets/v2/spreadsheets/' + SHEET_TOKEN + '/metainfo');
    const s = ((r.json && r.json.data && r.json.data.sheets) || []).find(x => x.sheetId === sheetId);
    if (s && s.rowCount) return s.rowCount;
  } catch (e) { console.log('  ⚠️ 取表元信息失败（改用开放式区间）: ' + e.message); }
  return null;
}

// 从 startRow 读到表尾（分块）；返回去掉尾部空行后的行数组，第 i 行对应表里 startRow+i 行
async function readSheetFrom(sheetId, startRow, rowCount) {
  let all = [];
  let rc = rowCount;
  if (rc === null || rc === undefined) rc = await getSheetRowCount(sheetId);
  if (!rc || rc < startRow) {
    // 不知道总行数：一次开放式区间读完
    all = await fetchSheetCols(sheetId, startRow, null);
  } else {
    for (let s = startRow; s <= rc; s += CHUNK) {
      const e = Math.min(rc, s + CHUNK - 1);
      const rows = await fetchSheetCols(sheetId, s, e);
      all = all.concat(rows);
      if (rows.length === 0) break;
    }
  }
  let last = all.length - 1;
  while (last >= 0 && rowEmpty(all[last])) last--;
  return all.slice(0, last + 1);
}

// ---------------- 聚合 ----------------
function ensureDay(days, ds) {
  if (!days[ds]) days[ds] = { date: ds, online: {}, physical: {} };
  return days[ds];
}

// 把一段行合并进 days 与 indexByDate；startRowNo = 第一行在表里的行号
let unparsedDateCount = 0;
const unparsedDateSamples = [];
function aggregateRows(sheetKey, rows, startRowNo, days, indexByDate, dimMaps) {
  let cnt = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const rawDateTxt = cellText(r[0]);
    const d = parseFeishuDate(rawDateTxt);
    if (!d) {
      if (rawDateTxt && rawDateTxt !== '日期' && rawDateTxt !== '时间') {
        unparsedDateCount++;
        if (unparsedDateSamples.length < 10) unparsedDateSamples.push(rawDateTxt.slice(0, 50));
      }
      continue;
    }
    const ds = fmtDate(d);
    const day = ensureDay(days, ds);
    const site = cellText(r[1]);
    const biz = cellText(r[2]);       // D 业务方
    const line = cellText(r[3]);      // E 业务线
    const name = cellText(r[4]);      // F 初审人（空名照样计数，key 用 ''）
    const sampler = cellText(r[5]);   // G 抽检人
    const bucket = day[sheetKey];
    if (!bucket[site]) bucket[site] = {};
    bucket[site][name] = (bucket[site][name] || 0) + 1;
    if (dimMaps) {
      const dk = ds + '|' + sheetKey;
      if (!dimMaps[dk]) dimMaps[dk] = {};
      const t = [site, biz, line, name, sampler];
      const tk = t.join('\u0001');
      if (dimMaps[dk][tk]) dimMaps[dk][tk].n++;
      else dimMaps[dk][tk] = { t: t, n: 1 };
    }
    cnt++;
    const rowNo = startRowNo + i;
    let e = indexByDate[ds];
    if (!e) e = indexByDate[ds] = { date: ds };
    const sk = sheetKey === 'online' ? 'online' : 'physical';
    if (e[sk + 'RowStart'] == null || rowNo < e[sk + 'RowStart']) e[sk + 'RowStart'] = rowNo;
    if (e[sk + 'RowEnd'] == null || rowNo > e[sk + 'RowEnd']) e[sk + 'RowEnd'] = rowNo;
  }
  return cnt;
}

function dayTotals(day) {
  let online = 0, physical = 0;
  ['online', 'physical'].forEach(tp => {
    const m = (day && day[tp]) || {};
    Object.keys(m).forEach(site => {
      const pm = m[site] || {};
      Object.keys(pm).forEach(n => { const v = Number(pm[n]) || 0; if (tp === 'online') online += v; else physical += v; });
    });
  });
  return { online, physical, total: online + physical };
}

// 稳定签名（站点/人名排序后再 stringify），用于比较云端与飞书是否一致
function daySig(day) {
  const o = { online: {}, physical: {}, dims: { online: [], physical: [] } };
  ['online', 'physical'].forEach(tp => {
    const m = (day && day[tp]) || {};
    Object.keys(m).sort().forEach(site => {
      const pm = m[site] || {};
      const out = {};
      Object.keys(pm).sort().forEach(n => { const v = Number(pm[n]) || 0; if (v) out[n] = v; });
      if (Object.keys(out).length) o[tp][site] = out;
    });
    const dims = (day && day.dims) || {};
    const combos = (dims[tp] && dims[tp].combos) || [];
    o.dims[tp] = combos.map(x => {
      if (!Array.isArray(x)) return '';
      return x.slice(0, 5).map(v => String(v == null ? '' : v)).join('\u0001') + '=' + (Number(x[5]) || 0);
    }).filter(Boolean).sort();
  });
  return JSON.stringify(o);
}

function mergeDay(dst, src) {
  ['online', 'physical'].forEach(tp => {
    const sm = (src && src[tp]) || {};
    Object.keys(sm).forEach(site => {
      if (!dst[tp][site]) dst[tp][site] = {};
      const pm = sm[site] || {};
      Object.keys(pm).forEach(n => { dst[tp][site][n] = (dst[tp][site][n] || 0) + (Number(pm[n]) || 0); });
    });
  });
  if ((src && src.dims) || dst.dims) dst.dims = mergeDimsArrays(dst.dims, src && src.dims);
  return dst;
}

function buildIndex(days, indexByDate, lastRows, prevIndex) {
  const now = new Date().toISOString();
  const dates = Object.keys(days).sort();
  const list = dates.map(ds => {
    const t = dayTotals(days[ds]);
    const e = indexByDate[ds] || {};
    return {
      date: ds,
      online: t.online,
      physical: t.physical,
      total: t.total,
      onlineRowStart: e.onlineRowStart == null ? null : e.onlineRowStart,
      onlineRowEnd: e.onlineRowEnd == null ? null : e.onlineRowEnd,
      physicalRowStart: e.physicalRowStart == null ? null : e.physicalRowStart,
      physicalRowEnd: e.physicalRowEnd == null ? null : e.physicalRowEnd
    };
  });
  return {
    updatedAt: now,
    firstDate: dates.length ? dates[0] : '',
    lastDate: dates.length ? dates[dates.length - 1] : '',
    lastRowOnline: lastRows.online || 0,
    lastRowPhysical: lastRows.physical || 0,
    days: list
  };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function pool(items, n, worker) {
  let i = 0;
  async function run() {
    while (i < items.length) {
      const idx = i++;
      await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
}

// ---------------- 写云端 ----------------
async function writeDay(ds, day) {
  if (DRY_RUN) return;
  const obj = { date: ds, online: day.online || {}, physical: day.physical || {} };
  if (day.dims) obj.dims = day.dims;
  await supabaseUpsert(DAY_PREFIX + ds, JSON.stringify(obj));
}
async function writeIndex(idx) {
  if (DRY_RUN) return;
  await supabaseUpsert(INDEX_KEY, JSON.stringify(idx));
}

// ---------------- 全量同步 / 每周校准 ----------------
async function runFull(isVerify) {
  console.log('📖 全量读取两张抽检数据源表（A 日期 / B 站点 / D 业务方 / E 业务线 / F 初审人 / G 抽检人）…');
  const t0 = Date.now();
  const days = {};
  const indexByDate = {};
  const dimMaps = {};
  const lastRows = { online: 0, physical: 0 };
  const counts = {};
  for (const sh of SHEETS) {
    const rc = await getSheetRowCount(sh.id);
    console.log('  ⏳ ' + sh.name + '表（表元信息行数 ' + (rc || '未知') + '）…');
    const rows = await readSheetFrom(sh.id, 1, rc);
    lastRows[sh.key] = rows.length;
    counts[sh.key] = aggregateRows(sh.key, rows, 1, days, indexByDate, dimMaps);
    console.log('  ✅ ' + sh.name + '表读取 ' + rows.length + ' 行（最后数据行 ' + rows.length + '），有效抽检记录 ' + counts[sh.key] + ' 条');
  }
  if (unparsedDateCount) console.log('  ⚠️ 有 ' + unparsedDateCount + ' 行日期无法解析（已跳过），样例：' + unparsedDateSamples.join(' | '));
  const dates = Object.keys(days).sort();
  if (!dates.length) throw new Error('两张表都没解析出任何有效日期，中止（不写云端）');
  let comboTotal = 0;
  dates.forEach(ds => { days[ds].dims = dimsFromMap(dimMaps, ds); comboTotal += days[ds].dims.online.combos.length + days[ds].dims.physical.combos.length; });
  console.log('📊 全量汇总：' + dates.length + ' 天（' + dates[0] + ' ~ ' + dates[dates.length - 1] + '），线上 ' + counts.online + ' 条，实物 ' + counts.physical + ' 条；D/E/G 维度组合 ' + comboTotal + ' 条（平均每天 ' + (comboTotal / dates.length).toFixed(1) + ' 条），耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');

  const existingRaw = await supabaseGet(INDEX_KEY);
  let existingIdx = null;
  try { existingIdx = existingRaw ? JSON.parse(existingRaw) : null; } catch (e) {}
  const existingDaysRaw = await supabaseGetAllDays();
  const existingDays = {};
  Object.keys(existingDaysRaw).forEach(k => {
    const row = existingDaysRaw[k];
    const ds = k.slice(DAY_PREFIX.length);
    if (row && row.online !== undefined) existingDays[ds] = row;
  });
  const existingDates = Object.keys(existingDays).sort();

  // 安全闸门：索引天数骤降一半以上（多半是表被改坏/读权限异常）
  if (existingIdx && Array.isArray(existingIdx.days) && existingIdx.days.length >= 20 && dates.length < existingIdx.days.length * 0.5 && !FORCE) {
    throw new Error('飞书汇总天数（' + dates.length + '）不到云端索引天数（' + existingIdx.days.length + '）的一半，疑似表异常，已中止；确认无误可 FORCE=1 重跑');
  }

  // 对比云端日键
  const changed = [];
  const added = [];
  dates.forEach(ds => {
    const cloud = existingDays[ds];
    if (!cloud) { added.push(ds); changed.push(ds); return; }
    if (daySig(cloud) !== daySig(days[ds])) { changed.push(ds); }
  });
  const removed = existingDates.filter(ds => !days[ds] && daySig(existingDays[ds]) !== daySig({ online: {}, physical: {} }));

  const newIndex = buildIndex(days, indexByDate, lastRows, existingIdx);

  if (isVerify) {
    const idxChanged = !existingIdx || JSON.stringify(existingIdx.days || []) !== JSON.stringify(newIndex.days) ||
      existingIdx.lastRowOnline !== newIndex.lastRowOnline || existingIdx.lastRowPhysical !== newIndex.lastRowPhysical;
    const diffs = [];
    added.forEach(ds => diffs.push(ds + '（云端缺，补录）'));
    changed.filter(ds => !added.includes(ds)).forEach(ds => {
      const a = dayTotals(existingDays[ds]), b = dayTotals(days[ds]);
      diffs.push(ds + '（数量不一致：云端 ' + a.online + '/' + a.physical + ' → 飞书 ' + b.online + '/' + b.physical + '）');
    });
    removed.forEach(ds => diffs.push(ds + '（云端多出，清零）'));

    console.log('🔎 校验结果：云端已有 ' + existingDates.length + ' 天，飞书 ' + dates.length + ' 天；数据不一致 ' + changed.length + ' 天（其中补录 ' + added.length + ' 天），云端多出 ' + removed.length + ' 天，索引' + (idxChanged ? '需要重建' : '一致'));
    if (!changed.length && !removed.length && !idxChanged) {
      console.log('✅ 校验通过：云端与飞书完全一致');
      if (!DRY_RUN) await sendCard('✅ 抽检量周校验通过', '云端抽检量与飞书完全一致。\n\n- 共 **' + dates.length + '** 天（' + dates[0] + ' ~ ' + dates[dates.length - 1] + '）\n- 线上 **' + counts.online + '** 条 / 实物 **' + counts.physical + '** 条\n- 校验时间：' + new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }), 'green');
      return { consistent: true, changed: 0 };
    }
    console.log('🔧 开始校准：重写 ' + changed.length + ' 个日键，清零 ' + removed.length + ' 个多余日键，重建索引');
    await pool(changed, WRITE_CONC, async ds => { await writeDay(ds, days[ds]); });
    await pool(removed, WRITE_CONC, async ds => { await writeDay(ds, { date: ds, online: {}, physical: {} }); });
    await writeIndex(newIndex);

    if (!DRY_RUN) {
      // 写后回读核对
      console.log('🔁 回读核对…');
      const checkIdxRaw = await supabaseGet(INDEX_KEY);
      const checkIdx = checkIdxRaw ? JSON.parse(checkIdxRaw) : null;
      if (!checkIdx || checkIdx.days.length !== newIndex.days.length) throw new Error('回读索引不一致，校准未生效');
      const sample = changed.concat(removed).slice(0, 30);
      const verifyKeys = sample.map(ds => DAY_PREFIX + ds);
      // 逐个读（量不大）
      for (const ds of sample) {
        const raw = await supabaseGet(DAY_PREFIX + ds);
        const got = raw ? JSON.parse(raw) : null;
        if (!got || daySig(got) !== daySig(days[ds] || { online: {}, physical: {} })) throw new Error('回读日键不一致：' + ds);
      }
      console.log('✅ 回读核对通过');
      const msgLines = diffs.slice(0, 15).map(x => '- ' + x);
      if (diffs.length > 15) msgLines.push('- …等共 ' + diffs.length + ' 条');
      if (idxChanged && !changed.length && !removed.length) msgLines.push('- 索引（行号/总数）已按飞书重建');
      await sendCard('🔧 抽检量周校验：' + ((changed.length + removed.length) ? '已校准 ' + (changed.length + removed.length) + ' 天' : '索引已重建'), '云端抽检量与飞书**不一致，已按飞书数据校准**：\n\n' + msgLines.join('\n') + '\n\n- 当前共 **' + dates.length + '** 天（' + dates[0] + ' ~ ' + dates[dates.length - 1] + '）\n- 线上 **' + counts.online + '** 条 / 实物 **' + counts.physical + '** 条\n- 校准时间：' + new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }), 'orange');
    }
    return { consistent: false, changed: changed.length, removed: removed.length };
  }

  // 普通全量（首次建库/手动 --full）
  console.log('💾 写云端：新增 ' + added.length + ' 天，更新 ' + (changed.length - added.length) + ' 天，多余清零 ' + removed.length + ' 天' + (DRY_RUN ? '（DRY_RUN，不写）' : ''));
  if (!DRY_RUN) {
    await pool(changed, WRITE_CONC, async ds => { await writeDay(ds, days[ds]); });
    await pool(removed, WRITE_CONC, async ds => { await writeDay(ds, { date: ds, online: {}, physical: {} }); });
    await writeIndex(newIndex);
    console.log('✅ 全量同步完成：索引 ' + newIndex.days.length + ' 天，lastRow 线上=' + newIndex.lastRowOnline + ' 实物=' + newIndex.lastRowPhysical);
  }
  return { changed: changed.length, added: added.length };
}

// ---------------- 日常增量 ----------------
async function runIncremental() {
  const rawIdx = await supabaseGet(INDEX_KEY);
  if (!rawIdx) { console.log('ℹ️ 云端还没有抽检量索引，先执行全量建库'); return runFull(false); }
  let idx;
  try { idx = JSON.parse(rawIdx); } catch (e) { throw new Error('抽检量索引解析失败：' + e.message); }
  if (!idx || !Array.isArray(idx.days)) { console.log('ℹ️ 索引格式不对，先执行全量建库'); return runFull(false); }
  const lastRows = { online: Number(idx.lastRowOnline) || 0, physical: Number(idx.lastRowPhysical) || 0 };

  const tailDays = {};
  const tailIndex = {};
  const dimMaps = {};
  const newLast = { online: lastRows.online, physical: lastRows.physical };
  let totalNewRows = 0;
  for (const sh of SHEETS) {
    const startRow = lastRows[sh.key] + 1;
    console.log('  ⏳ ' + sh.name + '表：从第 ' + startRow + ' 行起增量读取…');
    const rows = await readSheetFrom(sh.id, startRow, null);
    console.log('  ✅ ' + sh.name + '表新增 ' + rows.length + ' 行');
    if (rows.length) {
      const cnt = aggregateRows(sh.key, rows, startRow, tailDays, tailIndex, dimMaps);
      console.log('     有效抽检记录 ' + cnt + ' 条，涉及日期 ' + Object.keys(tailDays).length + ' 天');
    }
    newLast[sh.key] = startRow - 1 + rows.length;
    totalNewRows += rows.length;
  }
  if (unparsedDateCount) console.log('  ⚠️ 有 ' + unparsedDateCount + ' 行日期无法解析（已跳过），样例：' + unparsedDateSamples.join(' | '));
  const touched = Object.keys(tailDays).sort();
  if (!touched.length) {
    console.log('ℹ️ 飞书没有新增行（lastRow 线上=' + lastRows.online + ' 实物=' + lastRows.physical + '），无需写入');
    return { addedRows: totalNewRows, touched: 0 };
  }

  // 读已有的这些日键，合并（同一天可能分多次追加）
  const existingKeys = touched.map(ds => DAY_PREFIX + ds);
  const existing = {};
  for (const ds of touched) {
    try {
      const raw = await supabaseGet(DAY_PREFIX + ds);
      if (raw) existing[ds] = JSON.parse(raw);
    } catch (e) {}
  }
  const mergedDays = {};
  touched.forEach(ds => {
    const src = existing[ds];
    const base = src && src.online !== undefined
      ? { date: ds, online: src.online || {}, physical: src.physical || {}, dims: src.dims || null }
      : { date: ds, online: {}, physical: {}, dims: null };
    mergeDay(base, tailDays[ds]);
    base.dims = mergeDimsArrays(base.dims, dimsFromMap(dimMaps, ds));
    mergedDays[ds] = base;
  });

  // 更新索引：已有日期合并行号区间与总数，新日期追加；lastRow 更新
  const idxByDate = {};
  idx.days.forEach(d => { if (d && d.date) idxByDate[d.date] = d; });
  touched.forEach(ds => {
    const t = dayTotals(mergedDays[ds]);
    const te = tailIndex[ds] || {};
    let e = idxByDate[ds];
    if (!e) e = { date: ds, onlineRowStart: null, onlineRowEnd: null, physicalRowStart: null, physicalRowEnd: null };
    e.online = t.online; e.physical = t.physical; e.total = t.total;
    ['online', 'physical'].forEach(sk => {
      const ts = te[sk + 'RowStart'], tn = te[sk + 'RowEnd'];
      if (ts != null && (e[sk + 'RowStart'] == null || ts < e[sk + 'RowStart'])) e[sk + 'RowStart'] = ts;
      if (tn != null && (e[sk + 'RowEnd'] == null || tn > e[sk + 'RowEnd'])) e[sk + 'RowEnd'] = tn;
    });
    idxByDate[ds] = e;
  });
  const allDates = Object.keys(idxByDate).sort();
  const newIdx = {
    updatedAt: new Date().toISOString(),
    firstDate: allDates[0] || '',
    lastDate: allDates[allDates.length - 1] || '',
    lastRowOnline: newLast.online,
    lastRowPhysical: newLast.physical,
    days: allDates.map(ds => {
      const e = idxByDate[ds];
      return {
        date: ds,
        online: Number(e.online) || 0, physical: Number(e.physical) || 0, total: Number(e.total) || 0,
        onlineRowStart: e.onlineRowStart == null ? null : e.onlineRowStart,
        onlineRowEnd: e.onlineRowEnd == null ? null : e.onlineRowEnd,
        physicalRowStart: e.physicalRowStart == null ? null : e.physicalRowStart,
        physicalRowEnd: e.physicalRowEnd == null ? null : e.physicalRowEnd
      };
    })
  };

  if (DRY_RUN) {
    console.log('💾 DRY_RUN：将更新 ' + touched.length + ' 个日键（' + touched.join('、') + '），新 lastRow 线上=' + newLast.online + ' 实物=' + newLast.physical);
    return { addedRows: totalNewRows, touched: touched.length };
  }
  await pool(touched, WRITE_CONC, async ds => { await writeDay(ds, mergedDays[ds]); });
  await writeIndex(newIdx);
  console.log('✅ 增量同步完成：更新 ' + touched.length + ' 天（' + touched[0] + ' ~ ' + touched[touched.length - 1] + '），新 lastRow 线上=' + newLast.online + ' 实物=' + newLast.physical);
  return { addedRows: totalNewRows, touched: touched.length };
}

// ---------------- 飞书告警卡片 ----------------
async function sendCard(title, msg, color) {
  let _to = REPORT_EMAIL;
  try { if (loadEmailConfig) { const _cal = await loadEmailConfig(); _to = (_cal.config && _cal.config.reportEmail) || _to; } } catch (e) {}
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
async function main() {
  if (ARGV[0] === '--alert-only') {
    const msg = ARGV[1] || '抽检量同步任务异常退出，请查看运行日志。';
    await sendCard('⚠️ 抽检量云端同步未完成', msg, 'red');
    return;
  }
  const t0 = Date.now();
  console.log('=== 抽检量云端同步 ' + new Date().toISOString() + (VERIFY ? '（周校验/校准）' : FULL ? '（全量）' : '（日常增量）') + (DRY_RUN ? ' [DRY_RUN]' : '') + ' ===');
  if (!SUPABASE_URL || !SUPABASE_KEY) throw new Error('缺少 SUPABASE_URL / SUPABASE_KEY');
  let res;
  if (VERIFY) res = await runFull(true);
  else if (FULL) res = await runFull(false);
  else res = await runIncremental();
  console.log('=== 完成，耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's ===');
}

main().catch(async e => {
  console.error('❌ 抽检量同步失败: ' + (e && e.stack || e));
  process.exit(1);
});
