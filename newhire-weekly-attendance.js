/**
 * 新人正式判责 · 周一出勤补录卡片（2026-12-04）
 *
 * 作用：
 *   1. 读取前一周（周一~周日）的判责量、失误
 *   2. 找出正式判责且进入第 2 周及以后的新人（第 1 周手动，不自动）
 *   3. 按站点把「周判责量 + 失误」写入 newhireWeeklyAutoData
 *   4. 按站点给固定品控发飞书卡片，请其补齐出勤天数
 *
 * 卡片提交由 Pages 代理 /api/newhire-attendance 回调处理。
 */
const fs = require('fs');
const path = require('path');

const APP_ID = 'cli_aab1fa4e87bbdbd3';
const SECRET_FILE = 'C:/Users/xuhan/yxt/feishu-secret.txt';
const CLOUD_KEY = 'newhireWeeklyAutoData';
const TRAINEE_KEY = 'trainee_full_admin_backup';
const APP_SECRET = process.env.FEISHU_APP_SECRET || (function () {
  try { return fs.readFileSync(SECRET_FILE, 'utf8').trim(); } catch (e) { return ''; }
})();

function readIndexVar(name) {
  try {
    const page = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    const m = page.match(new RegExp('const ' + name + " = '([^']+)'"));
    return m ? m[1] : '';
  } catch (e) { return ''; }
}
const SUPABASE_URL = String(process.env.SUPABASE_URL || readIndexVar('SUPABASE_URL')).replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_KEY || readIndexVar('SUPABASE_KEY');

const QC_EMAILS = { '成都': '徐行', '青岛': '孙伟', '深圳': '孙俊', '郑州': '张振珀' };

function log() { console.log.apply(console, arguments); }
function ymd(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function parseDate(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') {
    const d = new Date((v - 25569) * 86400 * 1000);
    return isNaN(d.getTime()) ? null : d;
  }
  const s = String(v).trim().replace(/\./g, '-').replace(/\//g, '-');
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}
function mondayOf(d) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dow = x.getDay();
  x.setDate(x.getDate() - (dow === 0 ? 6 : dow - 1));
  return x;
}
function panzeTotal(entry) {
  if (entry && typeof entry === 'object') {
    let n = 0;
    Object.keys(entry).forEach(function(k){ n += Number(entry[k]) || 0; });
    return n;
  }
  return Number(entry) || 0;
}
async function requestJson(url, opts) {
  const r = await fetch(url, opts || {});
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
  if (!r.ok) throw new Error((data && (data.error || data.msg)) || ('HTTP ' + r.status));
  return data;
}
async function supabaseGet(key) {
  const rows = await requestJson(SUPABASE_URL + '/rest/v1/app_data?select=value&key=eq.' + encodeURIComponent(key), {
    headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + SUPABASE_KEY }
  });
  if (!Array.isArray(rows) || !rows[0]) return null;
  return rows[0].value || null;
}
async function supabasePut(key, value) {
  await requestJson(SUPABASE_URL + '/rest/v1/app_data?on_conflict=key', {
    method: 'POST',
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: 'Bearer ' + SUPABASE_KEY,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates'
    },
    body: JSON.stringify([{ key: key, value: value, updated_at: new Date().toISOString() }])
  });
}
async function tenantToken() {
  const j = await requestJson('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET })
  });
  if (!j || j.code !== 0) throw new Error('飞书 token 失败：' + ((j && j.msg) || ''));
  return j.tenant_access_token;
}
async function fetchSheet(token, sheetId) {
  const j = await requestJson('https://open.feishu.cn/open-apis/sheets/v2/spreadsheets/EdI0sn3qkh7H6wtkhcpcxrTnnDf/values/' + sheetId + '?majorDimension=ROWS', {
    headers: { Authorization: 'Bearer ' + token }
  });
  if (!j || j.code !== 0) throw new Error('读表 ' + sheetId + ' 失败：' + ((j && j.msg) || ''));
  return (j.data && j.data.valueRange && j.data.valueRange.values) || [];
}
async function sendCard(token, email, card) {
  const j = await requestJson('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=email', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ receive_id: email, msg_type: 'interactive', content: JSON.stringify(card) })
  });
  if (!j || j.code !== 0) throw new Error('发送卡片失败：' + ((j && j.msg) || ''));
  return j;
}
function cardForSite(site, weekStart, weekEnd, students, batchId) {
  const lines = students.map(function(s){ return '- **' + s.name + '**（第 ' + s.week + ' 周）'; }).join('\n');
  const inputs = students.map(function(s){
    return {
      tag: 'input',
      name: 'att_' + s.id,
      label: { tag: 'plain_text', content: s.name + ' 出勤（天）' },
      placeholder: { tag: 'plain_text', content: '例如 5 或 5.5' }
    };
  });
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: '📋 新人出勤补录 · ' + site }, template: 'blue' },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: '周期：**' + weekStart + ' ~ ' + weekEnd + '**\n以下人员周判责量和失误已自动录入，请补齐出勤天数。\n\n' + lines } },
      { tag: 'form', name: 'attendance_form', elements: inputs.concat([
        { tag: 'button', name: 'submit', text: { tag: 'plain_text', content: '确定' }, type: 'primary', action_type: 'form_submit', value: { action: 'newhire_attendance', batchId: batchId, site: site } }
      ]) }
    ]
  };
}

(async function main() {
  if (!SUPABASE_URL || !SUPABASE_KEY) throw new Error('没有读到 Supabase 地址/密钥');
  if (!APP_SECRET) throw new Error('没有读到飞书应用密钥');
  const now = new Date();
  const prevMonday = mondayOf(now);
  prevMonday.setDate(prevMonday.getDate() - 7);
  const prevSunday = new Date(prevMonday); prevSunday.setDate(prevSunday.getDate() + 6);
  const weekStart = ymd(prevMonday), weekEnd = ymd(prevSunday);
  log('📅 周数据窗口：' + weekStart + ' ~ ' + weekEnd);

  const [traineeRaw, emailsRaw, existingRaw, token] = await Promise.all([
    supabaseGet(TRAINEE_KEY),
    supabaseGet('personnelEmails'),
    supabaseGet(CLOUD_KEY),
    tenantToken()
  ]);
  let trainees = [];
  try { trainees = JSON.parse(traineeRaw || '[]'); } catch (e) {}
  let emails = {};
  try { emails = JSON.parse(emailsRaw || '{}'); } catch (e) {}
  let existing = {};
  try { existing = JSON.parse(existingRaw || '{}'); } catch (e) {}
  const batches = Array.isArray(existing.batches) ? existing.batches : [];

  // 判责量
  const volume = {};
  for (let i = 0; i < 7; i++) {
    const d = new Date(prevMonday); d.setDate(d.getDate() + i);
    const key = 'feishu_panze_' + ymd(d);
    try {
      const raw = await supabaseGet(key);
      if (!raw) continue;
      let map = raw;
      try { map = JSON.parse(raw); } catch (e) {}
      if (!map || typeof map !== 'object') continue;
      Object.keys(map).forEach(function(name){ volume[name] = (volume[name] || 0) + panzeTotal(map[name]); });
    } catch (e) { log('⚠️ 判责量读取失败 ' + key + '：' + e.message); }
  }
  log('判责量人数：' + Object.keys(volume).length);

  // 失误（初审/抽检/QA 三表）
  const mistakes = {};
  const sheets = [
    { id: '4054dd', reviewer: 8 },
    { id: 'mEiT35', reviewer: 6 },
    { id: 'LIfICo', reviewer: 5 }
  ];
  for (const sh of sheets) {
    try {
      const rows = await fetchSheet(token, sh.id);
      for (let i = 1; i < rows.length; i++) {
        const row = rows[i]; if (!row) continue;
        const d = parseDate(row[0]); if (!d) continue;
        if (d < prevMonday || d > prevSunday) continue;
        const name = String(row[sh.reviewer] || '').trim();
        if (name) mistakes[name] = (mistakes[name] || 0) + 1;
      }
    } catch (e) { log('⚠️ 失误表 ' + sh.id + ' 读取失败：' + e.message); }
  }
  log('失误人数：' + Object.keys(mistakes).length);

  // 找出正式判责、第 2 周及以后的新人
  const groups = {};
  trainees.forEach(function(s){
    if (!s || s.graduatedToArchive) return;
    const isNewFormal = Number(s.stageVersion) === 7 && Number(s.stage) === 6;
    const isOldFormal = !s.stageVersion && Number(s.stage) === 4;
    if (!isNewFormal && !isOldFormal) return;
    const start = parseDate(s.stageStartDate || s.joinDate);
    if (!start) return;
    const startMonday = mondayOf(start);
    const week = Math.floor((prevMonday.getTime() - startMonday.getTime()) / (7 * 86400000)) + 1;
    if (week < 2 || week > 7) return; // 第1周手动，不自动
    const site = String(s.site || '').trim();
    if (!site) return;
    const rec = {
      id: Number(s.id),
      name: String(s.name || ''),
      week: week,
      volume: Number(volume[s.name] || 0),
      mistakes: Number(mistakes[s.name] || 0),
      attendance: null,
      efficiency: null,
      accuracy: null,
      passed: null
    };
    if (!groups[site]) groups[site] = [];
    groups[site].push(rec);
  });

  const newBatches = [];
  for (const site of Object.keys(groups)) {
    const students = groups[site];
    if (!students.length) continue;
    const batchId = 'newhire_' + weekStart + '_' + site;
    const old = batches.find(function(b){ return b && b.batchId === batchId; });
    if (old && old.status === 'ready') { log('ℹ️ 已回填，跳过 ' + batchId); continue; }
    const batch = { batchId: batchId, weekStart: weekStart, weekEnd: weekEnd, site: site, status: 'pending_attendance', students: students, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    newBatches.push(batch);
    const qcName = QC_EMAILS[site];
    const email = qcName ? emails[qcName] : '';
    if (!email) { log('⚠️ ' + site + ' 没有品控邮箱，跳过发卡'); continue; }
    try {
      await sendCard(token, email, cardForSite(site, weekStart, weekEnd, students, batchId));
      log('✅ 已发卡 ' + site + ' → ' + email + '（' + students.length + '人）');
    } catch (e) { log('❌ 发卡失败 ' + site + '：' + e.message); }
  }

  if (newBatches.length) {
    const keepAfter = new Date(prevMonday); keepAfter.setDate(keepAfter.getDate() - 56);
    const newIds = {};
    newBatches.forEach(function(b){ newIds[b.batchId] = true; });
    const kept = batches.filter(function(b){ return b && b.weekStart && parseDate(b.weekStart) >= keepAfter && !newIds[b.batchId]; });
    const merged = kept.concat(newBatches);
    await supabasePut(CLOUD_KEY, JSON.stringify({ batches: merged, updatedAt: new Date().toISOString() }));
    log('✅ 已写入 ' + CLOUD_KEY + '：' + newBatches.length + ' 个批次');
  } else {
    log('ℹ️ 没有需要新增的批次');
  }
})().catch(function(e){
  console.error('❌ 周数据任务失败：' + e.message);
  process.exit(1);
});
