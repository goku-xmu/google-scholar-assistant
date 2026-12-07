#!/usr/bin/env node
// 由 data/ 下的源 CSV 生成扩展运行时使用的紧凑 JSON：
//   data/journal-index.json  —— content.js 使用：规范化期刊名 → 新锐分区 / JCR 信息
//   data/xr-categories.json  —— popup.js 使用：新锐分区大类/小类 → 各分区期刊列表
// 更新数据时：替换 CSV 后运行 `node tools/build-journal-data.js`，并提交生成的 JSON。
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const XR_CSV = path.join(ROOT, 'data/XR2026-UTF8.csv');
const JCR_CSV = path.join(ROOT, 'data/jcrfq.csv');
const OUT_INDEX = path.join(ROOT, 'data/journal-index.json');
const OUT_CATEGORIES = path.join(ROOT, 'data/xr-categories.json');

// 直接取 content.js 中的 processJournalName，保证构建与运行时的规范化规则完全一致
function loadProcessJournalName() {
  const source = fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8');
  const match = source.match(/function processJournalName\(journal\) \{[\s\S]*?\n\}/);
  if (!match) throw new Error('content.js 中未找到 processJournalName');
  const sandbox = {};
  vm.runInNewContext(`${match[0]}\nthis.fn = processJournalName;`, sandbox);
  return sandbox.fn;
}

function parseCsvLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function readCsv(file) {
  const lines = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  const headers = parseCsvLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    const values = parseCsvLine(lines[i]);
    const record = { __line: i + 1 };
    headers.forEach((header, index) => {
      record[header] = values[index] || '';
    });
    rows.push(record);
  }
  return rows;
}

function quartileDigits(value) {
  return Array.from(new Set(String(value || '').match(/[1-4]/g) || []));
}

// 同一规范化键对应多条数据且内容不同 → 视为歧义，不写入索引（运行时显示“未知”，避免张冠李戴）
function buildIndex(rows, toEntry, processJournalName, label) {
  const groups = new Map();
  rows.forEach((row) => {
    const key = processJournalName(row.Journal || '');
    if (!key) return;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  });

  const index = {};
  const ambiguous = [];
  groups.forEach((group, key) => {
    const entries = group.map(toEntry);
    const distinct = new Set(entries.map(entry => JSON.stringify(entry)));
    if (distinct.size > 1) {
      ambiguous.push(key);
      console.warn(`[${label}] 歧义期刊名，已跳过 ${key}: ${group.map(r => `${r.Journal}(行${r.__line})`).join(' | ')}`);
      return;
    }
    index[key] = entries[0];
  });
  return { index, ambiguous: ambiguous.sort() };
}

// 宽松别名：忽略全部 "AND" 后的键 → 严格键。仅为含 AND 的组生成；组内数据不一致时记为 ''（歧义，不回退）。
// 运行时严格键未命中时用它回退，兼容 "X and Y" / "X Y" 这类跨数据源写法差异。
function buildLooseAliases(index, ambiguousKeys) {
  const groups = new Map();
  const add = (key) => {
    const loose = key.replace(/AND/g, '');
    if (!groups.has(loose)) groups.set(loose, []);
    groups.get(loose).push(key);
  };
  Object.keys(index).forEach(add);
  ambiguousKeys.forEach(add);

  const aliases = {};
  groups.forEach((keys, loose) => {
    if (keys.every(key => key === loose)) return; // 组内没有含 AND 的键，严格匹配已足够
    const ambiguousGroup = keys.some(key => !index[key]) ||
      new Set(keys.map(key => JSON.stringify(index[key]))).size > 1;
    aliases[loose] = ambiguousGroup ? '' : keys[0];
  });
  return sortObject(aliases);
}

function sortObject(obj) {
  return Object.fromEntries(Object.keys(obj).sort().map(key => [key, obj[key]]));
}

function main() {
  const processJournalName = loadProcessJournalName();
  const xrRows = readCsv(XR_CSV);
  const jcrRows = readCsv(JCR_CSV);

  // 新锐分区：[大类分区 '1'-'4' 或 '', 是否 Top 1/0]
  const xr = buildIndex(xrRows, row => [
    quartileDigits(row['大类新锐分区'])[0] || '',
    /^top$/i.test(String(row.Top || '').trim()) ? 1 : 0
  ], processJournalName, 'XR');

  // JCR：[影响因子, IF 分区]
  const ifColumn = Object.keys(jcrRows[0] || {}).find(h => /^IF\(\d{4}\)$/.test(h));
  if (!ifColumn) throw new Error('jcrfq.csv 中未找到 IF(年份) 列');
  const jcr = buildIndex(jcrRows, row => [
    row[ifColumn] || '',
    row['IF Quartile'] || ''
  ], processJournalName, 'JCR');

  const indexPayload = {
    meta: {
      xrSource: path.basename(XR_CSV),
      jcrSource: path.basename(JCR_CSV),
      jcrIfColumn: ifColumn,
      ambiguous: { xr: xr.ambiguous, jcr: jcr.ambiguous }
    },
    xr: sortObject(xr.index),
    jcr: sortObject(jcr.index),
    xrAlias: buildLooseAliases(xr.index, xr.ambiguous),
    jcrAlias: buildLooseAliases(jcr.index, jcr.ambiguous)
  };
  fs.writeFileSync(OUT_INDEX, JSON.stringify(indexPayload));

  // popup：大类/小类 → { 分区: [期刊序号] }，期刊名只存一次
  const journals = [];
  const journalIds = new Map();
  const idOf = (name) => {
    if (!journalIds.has(name)) {
      journalIds.set(name, journals.length);
      journals.push(name);
    }
    return journalIds.get(name);
  };
  const majors = {};
  const minors = {};
  const addTo = (collection, category, quartiles, journalName) => {
    if (!category || quartiles.length === 0) return;
    collection[category] = collection[category] || {};
    quartiles.forEach((q) => {
      collection[category][q] = collection[category][q] || [];
      collection[category][q].push(idOf(journalName));
    });
  };

  xrRows.forEach((row) => {
    const journalName = String(row.Journal || '').trim();
    if (!journalName) return;
    addTo(majors, (row['大类中文名'] || row['大类英文名'] || '').trim(), quartileDigits(row['大类新锐分区']), journalName);
    for (let idx = 1; idx <= 6; idx += 1) {
      addTo(minors, (row[`小类${idx}中文名`] || row[`小类${idx}英文名`] || '').trim(), quartileDigits(row[`小类${idx}新锐分区`]), journalName);
    }
  });

  fs.writeFileSync(OUT_CATEGORIES, JSON.stringify({ journals, majors, minors }));

  const size = file => `${(fs.statSync(file).size / 1024).toFixed(0)} KB`;
  console.log(`journal-index.json: 新锐 ${Object.keys(xr.index).length} 条，JCR ${Object.keys(jcr.index).length} 条，歧义 ${xr.ambiguous.length}/${jcr.ambiguous.length}，别名 ${Object.keys(indexPayload.xrAlias).length}/${Object.keys(indexPayload.jcrAlias).length}，${size(OUT_INDEX)}`);
  console.log(`xr-categories.json: 期刊 ${journals.length}，大类 ${Object.keys(majors).length}，小类 ${Object.keys(minors).length}，${size(OUT_CATEGORIES)}`);
}

main();
