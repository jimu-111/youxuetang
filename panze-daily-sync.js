/**
 * 每日判责量自动同步（覆盖式，配合Windows计划任务使用）
 * 只同步最近3天的文件，每次都直接覆盖上传，不检查是否已存在
 */
const https = require('https');
const fs = require('fs');
const path = require('path');

const SUPABASE_URL = 'https://zfxwnixlvdxawoylhgxj.supabase.co';
const SUPABASE_KEY = 'sb_publishable_lCmJ1FGtWbFpqJMCV8IvdQ_DJVRha-I';
const LOCAL_DIR = path.join(require('os').homedir(), 'Desktop', '借出', '判责完成导出', '每日判责完成导出', '每日判责完成导出数据表');

// 扫描目录（2026-09-13）：默认仍是本地同步目录；用 --dir=<path> 可指向归档目录，
// 让「万一数据丢了」时能从 D 盘归档把源文件重新喂回云端。
// 用法：node panze-daily-sync.js full --dir="D:\判责完成数据"
const DIR_ARG = process.argv.find(a => a.startsWith('--dir='));
const SCAN_DIR = DIR_ARG ? DIR_ARG.slice(6).replace(/^"|"$/g, '') : LOCAL_DIR;

const FILE_RE = /^\d{4}-\d{2}-\d{2}判责完成数据\.xlsx$/;

/** 递归收集判责 xlsx，返回相对路径（归档目录是 <周期>\<文件>.xlsx 两层结构） */
function collectFiles(dir, prefix) {
    const out = [];
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
    for (const e of entries) {
        const rel = prefix ? prefix + '/' + e.name : e.name;
        if (e.isDirectory()) out.push(...collectFiles(path.join(dir, e.name), rel));
        else if (FILE_RE.test(e.name)) out.push(rel);   // _归档索引.csv 等非 xlsx 自然被排除
    }
    return out;
}

// KV 兜底暂存（2026-09-04）：Supabase 挂断（402 等）期间数据转存 CF KV，恢复后页面自动回灌 Supabase
function kvUpsert(key, value) {
    return new Promise((resolve) => {
        const body = JSON.stringify({ items: [{ key, v: String(value), t: new Date().toISOString() }] });
        const url = new URL('https://yxt-feishu.pages.dev/data');
        const opts = {
            hostname: url.hostname, path: url.pathname, method: 'POST',
            headers: { 'x-yxt-secret': 'yxt-feishu-2026', 'Content-Type': 'application/json' }
        };
        const req = https.request(opts, res => {
            res.resume();
            res.on('end', () => resolve(res.statusCode < 400));
        });
        req.on('error', () => resolve(false));
        req.write(body);
        req.end();
    });
}

function supabaseUpsert(key, value) {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify([{ key, value, updated_at: new Date().toISOString() }]);
        const url = new URL(SUPABASE_URL + '/rest/v1/app_data');
        const opts = {
            hostname: url.hostname, path: url.pathname, method: 'POST',
            headers: {
                'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY,
                'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates',
            }
        };
        const req = https.request(opts, res => {
            let d = '';
            res.on('data', c => d += c);
            res.on('end', () => {
                if (res.statusCode >= 400) {
                    // Supabase 挂断 → 转存 KV 兜底（页面恢复后自动回灌，数据不丢）
                    kvUpsert(key, value).then(ok => {
                        console.log('  ⚠️ Supabase ' + res.statusCode + '，已转存 KV 兜底（' + (ok ? '成功' : '失败') + '）: ' + key);
                        resolve();
                    });
                } else resolve();
            });
        });
        req.on('error', err => {
            // 网络错误（连不上 Supabase）同样转 KV 兜底
            kvUpsert(key, value).then(ok => {
                console.log('  ⚠️ Supabase 网络错误（' + err.message + '），已转存 KV 兜底（' + (ok ? '成功' : '失败') + '）: ' + key);
                resolve();
            });
        });
        req.write(body);
        req.end();
    });
}

// 读单个 key（用于维护轻量索引 feishu_panze_index）
function supabaseGet(key) {
    return new Promise((resolve, reject) => {
        const url = new URL(SUPABASE_URL + '/rest/v1/app_data?select=value&key=eq.' + encodeURIComponent(key));
        const opts = {
            hostname: url.hostname, path: url.pathname + url.search, method: 'GET',
            headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
        };
        const req = https.request(opts, res => {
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

// 更新轻量索引：只替换本次同步的日期，其余保留
async function updatePanzeIndex(items) {
    if (!items.length) return;
    try {
        const raw = await supabaseGet('feishu_panze_index');
        if (!raw) { console.log('  ⚠️ 判责量索引不存在，跳过更新（先跑一次建索引）'); return; }
        const idx = JSON.parse(raw);
        if (!idx || !Array.isArray(idx.days)) return;
        const byDate = {};
        idx.days.forEach(d => { if (d && d.date) byDate[d.date] = d; });
        items.forEach(it => { byDate[it.date] = it; });
        idx.days = Object.keys(byDate).sort().map(d => byDate[d]);
        idx.updatedAt = new Date().toISOString();
        await supabaseUpsert('feishu_panze_index', JSON.stringify(idx));
        console.log('  ✅ 判责量索引已更新（' + idx.days.length + ' 天）');
    } catch (e) {
        console.log('  ⚠️ 判责量索引更新失败: ' + e.message);
    }
}

function parsePanZeExcel(filePath) {
    let XLSX;
    try { XLSX = require('xlsx'); } catch (e) {
        require('child_process').execSync('npm install xlsx', { stdio: 'inherit' });
        XLSX = require('xlsx');
    }
    const buf = fs.readFileSync(filePath);
    const workbook = XLSX.read(buf, { type: 'buffer' });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const data = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
    if (!data || data.length < 2) return null;
    const header = data[0];
    let colName = -1, colCat = -1;
    for (let i = 0; i < header.length; i++) {
        const h = String(header[i]).trim();
        if (colName < 0 && (h === '初审人员' || h === '初审' || h.includes('初审') || h === '姓名' || h === '名字')) {
            colName = i;
        }
        if (colCat < 0 && h === '总部质检品类') {
            colCat = i;
        }
    }
    if (colName < 0) return null;
    // 双维度汇总：{ 人名: { 品类: 次数 } }，品类用 Excel 原始值（如「耳机/耳麦」是一个品类，不拆分）
    const panZeMap = {};
    for (let i = 1; i < data.length; i++) {
        const row = data[i];
        if (!row) continue;
        const name = String(row[colName] || '').trim();
        if (!name) continue;
        const cat = colCat >= 0 ? (String(row[colCat] || '').trim() || '未知') : '未知';
        if (!panZeMap[name]) panZeMap[name] = {};
        panZeMap[name][cat] = (panZeMap[name][cat] || 0) + 1;
    }
    return panZeMap;
}

// 新格式总量：人名 → 品类明细求和
function panZeMapTotal(map) {
    let t = 0;
    for (const n in map) {
        const entry = map[n];
        if (entry && typeof entry === 'object') {
            for (const c in entry) t += Number(entry[c]) || 0;
        } else {
            t += Number(entry) || 0;
        }
    }
    return t;
}

async function main() {
    const FULL_MODE = process.argv.includes('full');  // 全量回填模式：覆盖全部历史文件
    console.log('判责量同步任务开始...' + (FULL_MODE ? '（全量回填模式）' : ''));
    if (!fs.existsSync(SCAN_DIR)) {
        console.log('❌ 目录不存在: ' + SCAN_DIR);
        process.exit(1);
    }
    if (SCAN_DIR !== LOCAL_DIR) console.log('  扫描目录: ' + SCAN_DIR + '（--dir 指定）');
    const files = collectFiles(SCAN_DIR).sort();
    if (files.length === 0) {
        console.log('❌ 未找到判责Excel文件');
        process.exit(1);
    }
    console.log('  共 ' + files.length + ' 个文件（' + path.basename(files[0]).slice(0,10) + ' ~ ' + path.basename(files[files.length-1]).slice(0,10) + '）');

    // 默认只覆盖最近3天的文件（每次都直接上传，不检查是否已存在）；全量模式覆盖全部文件
    const recentDates = [];
    for (let d = 0; d < 3; d++) {
        recentDates.push(new Date(Date.now() - d * 86400000).toISOString().slice(0, 10));
    }
    console.log('  覆盖范围: ' + (FULL_MODE ? '全部历史文件' : recentDates.join(', ')));

    let synced = 0, skipped = 0, failed = 0;
    const indexItems = [];   // 本次同步的轻量索引条目
    for (const f of files) {
        // 相对路径可能带周期子目录（归档目录结构），日期一律取文件名部分
        const dateStr = path.basename(f).slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) { skipped++; continue; }

        // 非全量模式只处理最近3天的文件（覆盖式），其余跳过
        if (!FULL_MODE && !recentDates.includes(dateStr)) { skipped++; continue; }

        const panZeMap = parsePanZeExcel(path.join(SCAN_DIR, f));
        if (!panZeMap || Object.keys(panZeMap).length === 0) {
            console.log('  ⚠️ ' + dateStr + ' 解析无数据，跳过');
            skipped++;
            continue;
        }

        const names = Object.keys(panZeMap);
        const total = panZeMapTotal(panZeMap);
        await supabaseUpsert('feishu_panze_' + dateStr, JSON.stringify({
            date: dateStr, map: panZeMap, updatedAt: new Date().toISOString()
        }));
        const people = {};
        for (const n in panZeMap) {
            let c = 0;
            const e = panZeMap[n];
            if (e && typeof e === 'object') { for (const cat in e) c += Number(e[cat]) || 0; }
            else c = Number(e) || 0;
            if (c) people[n] = c;
        }
        indexItems.push({ date: dateStr, total, people });
        console.log('  ✅ ' + dateStr + ' (' + names.length + '人, ' + total + '次)');
        synced++;
    }

    // 维护轻量索引（页面年/月/日树用；只更新本次同步的日期）
    await updatePanzeIndex(indexItems);

    // 更新最新记录
    // ⚠️ 仅在扫描默认目录时更新：用 --dir 指向归档目录做恢复时，扫到的最新文件是历史日期
    // （如 8/26），会把 feishu_panze_latest 指针从当前最新日往回拨，页面就会显示过期数据。
    if (SCAN_DIR === LOCAL_DIR && (synced > 0 || skipped > 0)) {
        const last = files[files.length - 1];
        const lastDate = path.basename(last).slice(0, 10);
        if (lastDate) {
            const lastMap = parsePanZeExcel(path.join(SCAN_DIR, last));
            if (lastMap) {
                const names = Object.keys(lastMap);
                const total = panZeMapTotal(lastMap);
                await supabaseUpsert('feishu_panze_latest', JSON.stringify({
                    date: lastDate, total, count: names.length
                }));
            }
        }
    }

    console.log('📊 完成: ' + synced + ' 个覆盖, ' + skipped + ' 个跳过, ' + failed + ' 个失败');
    process.exit(0);
}

main().catch(e => {
    console.log('❌ 同步失败: ' + e.message);
    process.exit(1);
});
