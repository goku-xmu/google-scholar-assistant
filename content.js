// 默认提取10页
let isExtracting = false;
let maxPages = 10; // 默认值为10

// 存储CSV数据的映射
const zkyfqMap = {};
const jcrfqMap = {};
// 宽松别名（忽略 AND 后的键 → 严格键；'' 表示歧义），见 tools/build-journal-data.js
const journalLooseAliases = { xr: {}, jcr: {} };

function lookupJournalData(map, aliases, key) {
  if (!key) return undefined;
  if (Object.prototype.hasOwnProperty.call(map, key)) return map[key];
  const looseKey = key.replace(/AND/g, '');
  if (Object.prototype.hasOwnProperty.call(aliases, looseKey)) {
    const target = aliases[looseKey];
    return target ? map[target] : undefined;
  }
  return Object.prototype.hasOwnProperty.call(map, looseKey) ? map[looseKey] : undefined;
}

function getXrInfo(key) {
  return lookupJournalData(zkyfqMap, journalLooseAliases.xr, key);
}

function getJcrInfo(key) {
  return lookupJournalData(jcrfqMap, journalLooseAliases.jcr, key);
}
const CUSTOM_PARTITION_STORAGE_KEY = 'customPartitionData';
const AUTHOR_ROLE_STORAGE_KEY = 'gsaAuthorRoleCache_v2';
const AUTHOR_ROLE_LEGACY_STORAGE_KEYS = ['gsaAuthorRoleCache'];
const AUTHOR_ROLE_AUTO_KEY = 'gsaAuthorRoleAuto';

let customPartitions = [];
let customPartitionIndex = new Map();
let enabledCustomPartitionIds = new Set();
let xlsxLibraryPromise = null;

const DEFAULT_DISPLAY_PARTITIONS = {
  showIF: true,
  showJCR: true,
  showCAS: true,
  showCustom: false
};

let displayPartitions = { ...DEFAULT_DISPLAY_PARTITIONS };

// 引用解析相关常量
const PUBMED_ESEARCH_URL = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi';
const PUBMED_ESUMMARY_URL = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi';
const PUBMED_EFETCH_URL = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi';
const CROSSREF_API_URL = 'https://api.crossref.org/works';
const AUTHOR_ROLE_STYLES = {
  first: { label: '第一作者', badge: '#fff4cc', text: '#8a6d3b', row: '#fffaf0' },
  corresponding: { label: '通讯作者', badge: '#e0f7fa', text: '#006064', row: '#f1fbfd' },
  'co-corresponding': { label: '共同通讯', badge: '#e8eaf6', text: '#3949ab', row: '#f5f6fb' },
  'co-author': { label: '共同作者', badge: '#f2f2f2', text: '#666', row: '#fafafa' }
};
const authorRoleCache = new Map();
let authorRoleCacheLoaded = false;
let isAuthorRoleRunning = false;
let gsaMIndexController = null;

// ---------------- HTML 转义：拼接 innerHTML 时，所有来自页面/接口/用户文件的文本都要经过这里 ----------------
function escapeHtml(value) {
  if (value === undefined || value === null) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 只允许 http(s) 链接，其他协议（如 javascript:）替换为 #
function safeUrl(value) {
  try {
    const url = new URL(String(value || ''), location.href);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '#';
  } catch (error) {
    return '#';
  }
}

// ---------------- 外部接口请求：按主机限速 + 超时 + 429/503 退避重试 ----------------
// NCBI 无 API key 时限 3 次/秒；同一页面内所有 NCBI 请求共用一个节流桶
const API_RATE_LIMITS = {
  'eutils.ncbi.nlm.nih.gov': { bucket: 'ncbi', intervalMs: 350 },
  // 谷歌学术：批量读取引用时放慢请求，降低触发人机验证的概率（提取时补全期刊名不受此限，见 throttle: false）
  'scholar.google.com': { bucket: 'scholar', intervalMs: 800 },
  'api.crossref.org': { bucket: 'crossref', intervalMs: 100 }
};
const apiNextSlot = new Map();

async function waitForApiSlot(hostname) {
  const limit = API_RATE_LIMITS[hostname];
  if (!limit) return;
  const now = Date.now();
  const slot = Math.max(now, apiNextSlot.get(limit.bucket) || 0);
  apiNextSlot.set(limit.bucket, slot + limit.intervalMs);
  if (slot > now) {
    await sleep(slot - now);
  }
}

// throttle: false 时跳过按主机限速（如提取时补全期刊名，需并发以保证速度）
async function apiFetch(url, options = {}, { timeoutMs = 15000, retries = 2, throttle = true } = {}) {
  const hostname = new URL(url, location.href).hostname;
  const externalSignal = options.signal;

  for (let attempt = 0; ; attempt += 1) {
    if (throttle) {
      await waitForApiSlot(hostname);
    }
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      if ((response.status === 429 || response.status === 503) && attempt < retries) {
        const retryAfter = Number(response.headers.get('Retry-After'));
        await sleep(retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      return response;
    } catch (error) {
      if (externalSignal?.aborted || attempt >= retries) {
        throw error;
      }
      await sleep(1000 * 2 ** attempt);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * 统一规范化标题，用于后续相似度比较
 * @param {string} title
 * @returns {string}
 */
function normalizeTitle(title) {
  return title
    .toLowerCase()
    .replace(/\u2026/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 基于 token 的简单相似度打分
 * @param {string} candidateTitle
 * @param {string} targetTitle
 * @returns {number}
 */
function titleSimilarity(candidateTitle, targetTitle) {
  const candidateTokens = new Set(normalizeTitle(candidateTitle).split(' ').filter(Boolean));
  const targetTokens = new Set(normalizeTitle(targetTitle).split(' ').filter(Boolean));

  if (targetTokens.size === 0) {
    return 0;
  }

  let matches = 0;
  for (const token of targetTokens) {
    if (candidateTokens.has(token)) {
      matches += 1;
    }
  }

  return matches / targetTokens.size;
}

// ---------------- 作者角色识别（个人主页高亮） ----------------
function gsaNormalizeName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[,\.]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function gsaNormalizeRoleCacheKey(title, profileName) {
  return `${normalizeTitle(title)}|${gsaNormalizeName(profileName)}`;
}

// 缓存写入做防抖，避免每篇论文都整体重写一次
let gsaPersistTimer = null;
function gsaPersistAuthorRoleCache() {
  clearTimeout(gsaPersistTimer);
  gsaPersistTimer = setTimeout(() => {
    const obj = {};
    authorRoleCache.forEach((v, k) => {
      if (v?.status === 'ok' || v?.status === 'not_found') {
        obj[k] = v;
      }
    });
    chrome.storage.local.set({ [AUTHOR_ROLE_STORAGE_KEY]: obj }, () => {
      const error = chrome.runtime?.lastError;
      if (error) {
        console.warn('[GSA] 作者角色缓存写入失败:', error.message);
      }
    });
  }, 1000);
}

function gsaEnsureAuthorRoleCacheLoaded() {
  if (authorRoleCacheLoaded) return Promise.resolve();
  return new Promise((resolve) => {
    chrome.storage.local.get([AUTHOR_ROLE_STORAGE_KEY], (res) => {
      const raw = res[AUTHOR_ROLE_STORAGE_KEY];
      if (raw && typeof raw === 'object') {
        Object.entries(raw).forEach(([k, v]) => {
          authorRoleCache.set(k, v);
        });
      }
      authorRoleCacheLoaded = true;
      // 清理旧版缓存（判定规则已变化）
      chrome.storage.local.remove(AUTHOR_ROLE_LEGACY_STORAGE_KEYS);
      resolve();
    });
  });
}

// 姓名切分为小写 ASCII token：去重音、去括号内容（如中文名），连字符合并（Xiao-Ming → xiaoming）
function gsaNameTokens(name) {
  return String(name || '')
    .replace(/\(.*?\)|（.*?）/g, ' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/-/g, '')
    .split(/[\s,.]+/)
    .map(token => token.toLowerCase().replace(/[^a-z]/g, ''))
    .filter(Boolean);
}

// 个人主页姓名的两种读法：名在前（Wei Zhang）或姓在前（Zhang Wei）
function gsaProfileNameVariants(profileName) {
  const tokens = gsaNameTokens(profileName);
  if (tokens.length < 2) return [];
  return [
    { last: tokens[tokens.length - 1], given: tokens.slice(0, -1) },
    { last: tokens[0], given: tokens.slice(1) }
  ];
}

// 作者姓名结构：PubMed 提供 last/fore/initials；页面作者串为 "W Zhang" 或 "Zhang, Wei"
function gsaAuthorNameParts(author) {
  if (author && author.last) {
    const foreRaw = String(author.fore || '').split(/[\s.]+/).filter(Boolean);
    return {
      last: gsaNameTokens(author.last).join(''),
      fore: gsaNameTokens(author.fore),
      initialsOnly: foreRaw.length > 0 && foreRaw.every(token => /^[A-Z]{1,3}$/.test(token)),
      initials: String(author.initials || '').toLowerCase()
    };
  }
  const raw = String(author?.name || author || '').trim();
  if (!raw) return null;
  let lastRaw;
  let foreRaw;
  if (raw.includes(',')) {
    [lastRaw, foreRaw] = raw.split(',', 2);
  } else {
    const parts = raw.split(/\s+/);
    lastRaw = parts.pop();
    foreRaw = parts.join(' ');
  }
  const foreTokensRaw = String(foreRaw || '').split(/[\s.]+/).filter(Boolean);
  return {
    last: gsaNameTokens(lastRaw).join(''),
    fore: gsaNameTokens(foreRaw),
    initialsOnly: foreTokensRaw.length > 0 && foreTokensRaw.every(token => /^[A-Z]{1,3}$/.test(token)),
    initials: ''
  };
}

// 判断作者是否为个人主页本人：姓必须一致；名需全拼一致或首词一致，只有缩写时才按首字母比较
function gsaIsSameAuthor(author, profileName) {
  const parts = gsaAuthorNameParts(author);
  if (!parts || !parts.last) return false;
  return gsaProfileNameVariants(profileName).some(({ last, given }) => {
    if (parts.last !== last || given.length === 0) return false;
    const givenJoined = given.join('');
    const givenInitials = given.map(token => token[0]).join('');
    if (parts.initialsOnly || parts.fore.length === 0) {
      const initials = parts.initials || parts.fore.join('');
      return initials === givenInitials || (initials.length === 1 && initials === givenInitials[0]);
    }
    const foreJoined = parts.fore.join('');
    if (foreJoined === givenJoined) return true;
    // 首名一致且其余部分只有中间名缩写（如 "Wei J" 与 "Wei Zhang"）也视为同一人；
    // 但任何一侧还有完整的第二个名字（如 "Wei Ming"）时不算，避免把 Wei Ming Zhang 与 Wei Zhang 混为一人
    const onlyInitials = tokens => tokens.every(token => token.length === 1);
    return parts.fore[0] === given[0] && onlyInitials(parts.fore.slice(1)) && onlyInitials(given.slice(1));
  });
}

function gsaDetermineRole(authors, targetName, options = {}) {
  const { defaultLastAsCorr = false } = options;
  if (!Array.isArray(authors) || authors.length === 0) return null;
  const idx = authors.findIndex((a) => gsaIsSameAuthor(a, targetName));
  if (idx === -1) return null;
  const isFirst = idx === 0;
  const isLast = idx === authors.length - 1;
  const a = authors[idx] || {};
  const isCorr = !!a.corresponding;
  // 身份：第一作者、通讯作者、共同通讯、共同作者（中间作者）
  if (isCorr && isLast) return { type: 'corresponding', label: AUTHOR_ROLE_STYLES.corresponding.label };
  if (isCorr) return { type: 'co-corresponding', label: AUTHOR_ROLE_STYLES['co-corresponding'].label };
  if (isFirst) return { type: 'first', label: AUTHOR_ROLE_STYLES.first.label };
  if (defaultLastAsCorr && isLast && !authors.some((au) => au.corresponding)) {
    return { type: 'corresponding', label: AUTHOR_ROLE_STYLES.corresponding.label };
  }
  if (!isFirst && !isLast) return { type: 'co-author', label: AUTHOR_ROLE_STYLES['co-author'].label };
  return null;
}

// 解析单篇 PubmedArticle 的作者列表
function gsaParsePubmedArticleAuthors(articleNode) {
  const nodes = Array.from(articleNode.querySelectorAll('AuthorList > Author'));
  const authors = nodes.map((node) => {
    const last = node.querySelector('LastName')?.textContent?.trim() || '';
    const fore = node.querySelector('ForeName')?.textContent?.trim() || '';
    const initials = node.querySelector('Initials')?.textContent?.trim() || '';
    const collective = node.querySelector('CollectiveName')?.textContent?.trim() || '';
    const fullName = collective || [last, fore || initials].filter(Boolean).join(', ');
    if (!fullName) return null;
    const affs = Array.from(node.querySelectorAll('AffiliationInfo Affiliation')).map((a) => a.textContent || '');
    return {
      name: fullName,
      last: collective ? '' : last,
      fore: fore || initials,
      initials,
      hasEmail: affs.some((txt) => /@/.test(txt)),
      hasCorrHint: affs.some((txt) => /correspond/i.test(txt))
    };
  }).filter(Boolean);

  // 有的期刊给每位作者都附邮箱：邮箱作者过多（>2 且超过半数）时不再以邮箱判定通讯作者
  const emailCount = authors.filter(a => a.hasEmail).length;
  const emailIsSignal = emailCount > 0 && !(emailCount > 2 && emailCount > authors.length / 2);
  return authors.map(({ hasEmail, hasCorrHint, ...rest }) => ({
    ...rest,
    corresponding: hasCorrHint || (emailIsSignal && hasEmail)
  }));
}

// 按标题检索 PubMed，并核对标题相似度，避免把别的论文的作者当作本篇
// 返回 { status: 'ok', pmid, authors } | { status: 'not_found' } | { status: 'error' }
async function gsaFetchPubmedByTitle(title) {
  const cleanedTitle = String(title || '').replace(/\u2026/g, ' ').trim();
  if (!cleanedTitle) return { status: 'not_found' };

  const words = cleanedTitle.split(/\s+/).filter(Boolean);
  const searchTerms = [
    `"${cleanedTitle}"[Title]`,
    `${cleanedTitle}[Title]`,
    cleanedTitle
  ];
  if (words.length > 5) {
    searchTerms.push(`"${words.slice(0, 12).join(' ')}"[Title]`);
  }

  const MIN_TITLE_SIMILARITY = 0.75;
  const triedIds = new Set();
  let hadError = false;

  for (const term of searchTerms) {
    try {
      const params = new URLSearchParams({ db: 'pubmed', term, retmode: 'json', retmax: '5', sort: 'relevance' });
      const searchRes = await apiFetch(`${PUBMED_ESEARCH_URL}?${params.toString()}`);
      if (!searchRes.ok) {
        hadError = true;
        continue;
      }
      const data = await searchRes.json().catch(() => null);
      const ids = (data?.esearchresult?.idlist || []).filter(id => !triedIds.has(id));
      if (ids.length === 0) continue;
      ids.forEach(id => triedIds.add(id));

      const detailParams = new URLSearchParams({ db: 'pubmed', id: ids.join(','), retmode: 'xml' });
      const detailRes = await apiFetch(`${PUBMED_EFETCH_URL}?${detailParams.toString()}`);
      if (!detailRes.ok) {
        hadError = true;
        continue;
      }
      const xmlDoc = new DOMParser().parseFromString(await detailRes.text(), 'text/xml');
      let best = null;
      xmlDoc.querySelectorAll('PubmedArticle').forEach((article) => {
        const articleTitle = article.querySelector('ArticleTitle')?.textContent || '';
        const score = titleSimilarity(articleTitle, cleanedTitle);
        if (!best || score > best.score) {
          best = { score, article };
        }
      });
      if (best && best.score >= MIN_TITLE_SIMILARITY) {
        return {
          status: 'ok',
          pmid: best.article.querySelector('PMID')?.textContent || '',
          authors: gsaParsePubmedArticleAuthors(best.article)
        };
      }
    } catch (error) {
      console.warn('[GSA][PubMed] 请求异常', error);
      hadError = true;
    }
  }
  return { status: hadError ? 'error' : 'not_found' };
}

function gsaApplyAuthorRoleHighlight(row, role) {
  row.removeAttribute('data-gsa-author-role');
  const old = row.querySelector('.gsa-author-role-badge');
  if (old) old.remove();
  row.style.backgroundColor = '';
  row.style.boxShadow = '';
  if (!role || !role.type || !AUTHOR_ROLE_STYLES[role.type]) return;
  const style = AUTHOR_ROLE_STYLES[role.type];
  row.setAttribute('data-gsa-author-role', role.type);
  const cell = row.querySelector('.gsc_a_t');
  if (!cell) return;
  const badge = document.createElement('span');
  badge.className = `gsa-author-role-badge is-${role.type}`;
  badge.textContent = style.label;
  cell.insertBefore(badge, cell.firstChild);
}

function gsaEnsureAuthorRoleStyle() {
  // 样式由 content.css 提供（manifest 注入），保留此函数以兼容调用处
}

function gsaRenderLegend(container) {
  if (!container) return;
  gsaEnsureAuthorRoleStyle();
  let legend = document.getElementById('gsa-author-role-legend');
  if (!legend) {
    legend = document.createElement('div');
    legend.id = 'gsa-author-role-legend';
    legend.className = 'gsa-author-role-legend';
    container.appendChild(legend);
  }
  legend.innerHTML = Object.entries(AUTHOR_ROLE_STYLES).map(([k, s]) => `
    <span class="gsa-author-role-legend-item">
      <span class="gsa-author-role-legend-swatch is-${k}"></span>${s.label}
    </span>
  `).join('');
}

async function gsaResolveAuthorRole(title, profileName) {
  await gsaEnsureAuthorRoleCacheLoaded();
  const cacheKey = gsaNormalizeRoleCacheKey(title, profileName);
  if (authorRoleCache.has(cacheKey)) return authorRoleCache.get(cacheKey);
  // 只请求 PubMed，避免多源带来的额外延迟
  const data = await gsaFetchPubmedByTitle(title);
  if (data.status !== 'ok' || !data.authors?.length) {
    // not_found（PubMed 无此文）可缓存；error（网络/限流）不缓存，留给重试
    const result = { status: data.status === 'error' ? 'error' : 'not_found' };
    if (result.status === 'not_found') {
      authorRoleCache.set(cacheKey, result);
      gsaPersistAuthorRoleCache();
    }
    return result;
  }
  const hasCorr = data.authors.some((a) => a.corresponding);
  const role = gsaDetermineRole(data.authors, profileName, { defaultLastAsCorr: !hasCorr });
  const result = { status: 'ok', role, pmid: data.pmid };
  authorRoleCache.set(cacheKey, result);
  gsaPersistAuthorRoleCache();
  return result;
}

async function gsaHighlightAuthorRoles() {
  if (isAuthorRoleRunning) return;
  const profileName = document.querySelector('#gsc_prf_in')?.textContent?.trim();
  if (!profileName) {
    showToast('未能识别个人主页作者姓名', true);
    return;
  }
  const AUTHOR_ROLE_CONCURRENCY = 4;
  const toggle = document.getElementById('gsa-author-role-toggle');
  const statusEl = document.getElementById('gsa-author-role-status');
  const setStatus = (text) => {
    if (statusEl) statusEl.textContent = text;
  };
  isAuthorRoleRunning = true;
  if (toggle) toggle.disabled = true;
  setStatus('标注中...');

  try {
    const rows = Array.from(document.querySelectorAll('.gsc_a_tr'));
    let success = 0;
    const tasks = [];
    const retryTargets = [];

    for (const row of rows) {
      const title = row.querySelector('.gsc_a_at')?.textContent?.trim();
      if (!title) continue;
      // 先用页面作者串做快速判定
      const authorText = row.querySelector('.gs_gray')?.textContent || '';
      const hasEllipsis = authorText.includes('...') || authorText.includes('…');
      const localAuthors = authorText.split(/[,;]|、/).map((s) => s.trim()).filter(Boolean).map((n) => ({ name: n }));
      const localRole = gsaDetermineRole(localAuthors, profileName, { defaultLastAsCorr: !hasEllipsis });
      tasks.push(async () => {
        let counted = false;
        if (localRole) {
          gsaApplyAuthorRoleHighlight(row, localRole);
          success += 1;
          counted = true;
        }
        const result = await gsaResolveAuthorRole(title, profileName);
        if (result?.status === 'ok') {
          // 以 PubMed 结果为准：未匹配到本人时清除页面作者串的预判标注
          gsaApplyAuthorRoleHighlight(row, result.role);
          if (result.role && !counted) success += 1;
          if (!result.role && counted) success -= 1;
        } else if (result?.status === 'error') {
          retryTargets.push({ row, title, counted: counted });
        }
      });
    }

    // 并发执行远程判定任务，加速整体标注
    let index = 0;
    const worker = async () => {
      while (index < tasks.length) {
        const current = index++;
        await tasks[current]();
        setStatus(`标注中... (${Math.min(current + 1, tasks.length)}/${tasks.length})`);
      }
    };

    const workerCount = Math.min(AUTHOR_ROLE_CONCURRENCY, tasks.length || 1);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    // 二次重试机制：对第一次未命中的条目串行重试，降低波动
    if (retryTargets.length > 0) {
      for (let i = 0; i < retryTargets.length; i++) {
        const { row, title, counted } = retryTargets[i];
        setStatus(`二次重试 ${i + 1}/${retryTargets.length}...`);
        // 轻微延迟，避免接口限流
        await sleep(800);
        const result = await gsaResolveAuthorRole(title, profileName);
        if (result?.status === 'ok') {
          gsaApplyAuthorRoleHighlight(row, result.role);
          if (result.role && !counted) success += 1;
          if (!result.role && counted) success -= 1;
        }
      }
    }

    setStatus('自动标注');
    gsaRenderLegend(document.querySelector('#gsc_prf'));
    showToast(`作者标注完成，成功 ${success}/${rows.length}`, success === 0);
  } finally {
    setStatus(toggle?.checked ? '自动标注' : '已关闭');
    if (toggle) toggle.disabled = false;
    isAuthorRoleRunning = false;
  }
}

function gsaAddAuthorRoleButton() {
  if (!location.pathname.includes('/citations')) return;
  const nameBlock = document.querySelector('#gsc_prf_in')?.parentElement;
  if (!nameBlock) return;
  if (document.getElementById('gsa-author-role-toggle')) return;
  gsaEnsureAuthorRoleStyle();
  const wrap = document.createElement('div');
  wrap.className = 'gsa-author-toggle';
  const label = document.createElement('span');
  label.textContent = '自动标注作者';
  label.className = 'gsa-author-toggle-label';
  const toggle = document.createElement('input');
  toggle.type = 'checkbox';
  toggle.id = 'gsa-author-role-toggle';
  toggle.className = 'gsa-switch';
  const status = document.createElement('span');
  status.id = 'gsa-author-role-status';
  status.className = 'gsa-author-toggle-status';
  status.textContent = '自动标注';
  wrap.appendChild(label);
  wrap.appendChild(toggle);
  wrap.appendChild(status);
  nameBlock.appendChild(wrap);
  gsaRenderLegend(document.querySelector('#gsc_prf'));

  chrome.storage.local.get([AUTHOR_ROLE_AUTO_KEY], (res) => {
    const enabled = res[AUTHOR_ROLE_AUTO_KEY] !== false; // 默认开启
    toggle.checked = enabled;
    if (enabled) {
      gsaHighlightAuthorRoles();
    } else {
      status.textContent = '已关闭';
    }
  });

  toggle.addEventListener('change', () => {
    chrome.storage.local.set({ [AUTHOR_ROLE_AUTO_KEY]: toggle.checked }, () => {});
    if (toggle.checked) {
      gsaHighlightAuthorRoles();
    } else {
      status.textContent = '已关闭';
    }
  });
}

// ---------------- 个人主页 m-index（引用统计增强） ----------------
function gsaEnsureMIndexStyle() {
  let style = document.getElementById('gsa-m-index-style');
  if (!style) {
    style = document.createElement('style');
  }
  style.id = 'gsa-m-index-style';
  style.textContent = `
    #gsa-m-index-row .gsa-m-index-label{cursor:pointer;text-decoration:none;text-underline-offset:2px;color:inherit;}
    #gsa-m-index-row .gsa-m-index-label:hover{text-decoration:underline;}
    #gsa-m-index-row .gsa-m-index-main,
    #gsa-m-index-row .gsa-m-index-years{font-size:inherit;font-weight:400;line-height:inherit;color:inherit;white-space:nowrap;}
    #gsa-m-index-row[data-gsa-m-index-state="error"] .gsa-m-index-main{color:#777;}
  `;
  if (!style.parentElement) {
    document.head.appendChild(style);
  }
}

function gsaParseMetricNumber(text) {
  const match = String(text || '').replace(/,/g, '').match(/\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : null;
}

function gsaGetCitationStatsTable() {
  return document.querySelector('#gsc_rsb_st') ||
    document.querySelector('#gsc_rsb_cit table') ||
    Array.from(document.querySelectorAll('table')).find((table) => {
      const text = table.textContent || '';
      return /h\s*-?\s*index/i.test(text) || /h\s*指数/.test(text) || /h指数/.test(text);
    });
}

function gsaFindCitationMetricRow(matcher) {
  const table = gsaGetCitationStatsTable();
  if (!table) return null;
  return Array.from(table.querySelectorAll('tr')).find((row) => {
    const firstCell = row.querySelector('td, th');
    const label = String(firstCell?.textContent || '').trim().toLowerCase();
    const compactLabel = label.replace(/\s+/g, '').replace(/[：:]/g, '');
    return matcher(label, compactLabel);
  }) || null;
}

function gsaFindHIndexRow() {
  return gsaFindCitationMetricRow((label, compactLabel) => {
    return /h\s*-?\s*index/.test(label) || compactLabel === 'h指数' || compactLabel === 'h-index';
  });
}

function gsaFindI10IndexRow() {
  return gsaFindCitationMetricRow((label, compactLabel) => {
    return /i10\s*-?\s*index/.test(label) ||
      compactLabel === 'i10指数' ||
      compactLabel === 'i10-index' ||
      compactLabel === 'i10index';
  });
}

function gsaGetAllTimeHIndex() {
  const row = gsaFindHIndexRow();
  if (!row) return null;
  const cells = Array.from(row.querySelectorAll('td, th')).slice(1);
  return gsaParseMetricNumber(cells[0]?.textContent);
}

function gsaExtractPublicationYears(root = document) {
  const currentYear = new Date().getFullYear();
  const years = [];
  const rows = root.matches?.('.gsc_a_tr')
    ? [root]
    : Array.from(root.querySelectorAll('.gsc_a_tr'));
  rows.forEach((row) => {
    const yearText = row.querySelector('.gsc_a_y span, .gsc_a_y')?.textContent || '';
    const match = String(yearText).match(/\b(?:19|20)\d{2}\b/);
    if (!match) return;
    const year = Number(match[0]);
    if (year >= 1900 && year <= currentYear + 1) {
      years.push(year);
    }
  });
  return Array.from(new Set(years)).sort((a, b) => a - b);
}

function gsaBuildProfileWorksUrl(cstart = 0, pagesize = 100) {
  const currentParams = new URLSearchParams(location.search);
  const user = currentParams.get('user');
  if (!user) return '';
  const url = new URL('/citations', location.origin);
  const hl = currentParams.get('hl') || document.documentElement.lang;
  if (hl) url.searchParams.set('hl', hl);
  url.searchParams.set('user', user);
  url.searchParams.set('cstart', String(cstart));
  url.searchParams.set('pagesize', String(pagesize));
  const sortby = currentParams.get('sortby');
  if (sortby) url.searchParams.set('sortby', sortby);
  return url.toString();
}

async function gsaFetchAllPublicationYears(signal) {
  const pagesize = 100;
  const maxProfilePages = 30;
  const years = [];
  const seenWorks = new Set();

  for (let page = 0; page < maxProfilePages; page++) {
    const url = gsaBuildProfileWorksUrl(page * pagesize, pagesize);
    if (!url) break;
    const res = await fetch(url, { credentials: 'include', signal });
    if (!res.ok) {
      throw new Error(`论文列表请求失败: ${res.status}`);
    }
    const html = await res.text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const rows = Array.from(doc.querySelectorAll('.gsc_a_tr'));
    if (rows.length === 0) break;

    let newWorkCount = 0;
    rows.forEach((row) => {
      const titleLink = row.querySelector('.gsc_a_at');
      const title = titleLink?.textContent?.trim() || '';
      const href = titleLink?.getAttribute('href') || '';
      let workKey = title;
      if (href) {
        try {
          const hrefUrl = new URL(href, location.href);
          workKey = hrefUrl.searchParams.get('citation_for_view') || href;
        } catch {
          workKey = href;
        }
      }
      if (workKey && !seenWorks.has(workKey)) {
        seenWorks.add(workKey);
        newWorkCount += 1;
      }
      years.push(...gsaExtractPublicationYears(row));
    });

    if (rows.length < pagesize || (page > 0 && newWorkCount === 0)) break;
  }

  return {
    years: Array.from(new Set(years)).sort((a, b) => a - b),
    publicationCount: seenWorks.size
  };
}

function gsaEnsureMIndexRow() {
  const table = gsaGetCitationStatsTable();
  const hIndexRow = gsaFindHIndexRow();
  const anchorRow = gsaFindI10IndexRow() || hIndexRow;
  if (!table || !hIndexRow) return null;
  gsaEnsureMIndexStyle();

  let row = document.getElementById('gsa-m-index-row');
  if (row) {
    if (anchorRow && row.previousElementSibling !== anchorRow) {
      anchorRow.insertAdjacentElement('afterend', row);
    }
    return row;
  }

  row = document.createElement('tr');
  row.id = 'gsa-m-index-row';
  const referenceCells = Array.from(anchorRow.children);
  const columnCount = Math.max(referenceCells.length, 3);
  for (let i = 0; i < columnCount; i++) {
    const cell = document.createElement('td');
    cell.className = referenceCells[i]?.className || (i === 0 ? 'gsc_rsb_sc1' : 'gsc_rsb_std');
    if (i === 0) {
      const label = document.createElement('span');
      label.className = 'gsa-m-index-label';
      label.textContent = 'm 指数';
      label.title = 'm-index = h-index / 学术年龄；学术年龄按最早发表年至当前年包含首尾年份计算。';
      cell.appendChild(label);
    } else if (i === 1) {
      cell.classList.add('gsa-m-index-value-cell');
      cell.innerHTML = '<span class="gsa-m-index-main">计算中...</span>';
    } else {
      cell.classList.add('gsa-m-index-range-cell');
      cell.textContent = '--';
    }
    row.appendChild(cell);
  }
  anchorRow.insertAdjacentElement('afterend', row);
  return row;
}

function gsaRenderMIndexRow(state) {
  const row = gsaEnsureMIndexRow();
  if (!row) return;
  const labelEl = row.querySelector('.gsa-m-index-label');
  const valueCell = row.querySelector('.gsa-m-index-value-cell') || row.children[1];
  const rangeCell = row.querySelector('.gsa-m-index-range-cell') || row.children[2];
  row.dataset.gsaMIndexState = state.status || '';

  if (state.status === 'success') {
    const explanation = `m-index = h-index / 学术年龄 = ${state.hIndex} / ${state.academicYears}；发表年份范围 ${state.firstYear}-${state.latestYear}；来源: ${state.source === 'full' ? '全部论文列表' : '当前可见论文列表'}`;
    if (labelEl) labelEl.title = explanation;
    valueCell.innerHTML = `<span class="gsa-m-index-main">${state.mIndex.toFixed(2)}</span>`;
    valueCell.title = explanation;
    if (rangeCell) {
      rangeCell.innerHTML = `<span class="gsa-m-index-years">${state.firstYear}-${state.latestYear}</span>`;
      rangeCell.title = explanation;
    }
    return;
  }

  if (state.status === 'loading') {
    if (labelEl) labelEl.title = 'm-index = h-index / 学术年龄；正在读取论文发表年份。';
    valueCell.innerHTML = '<span class="gsa-m-index-main">计算中...</span>';
    valueCell.title = '';
    if (rangeCell) rangeCell.textContent = '--';
    return;
  }

  if (labelEl) labelEl.title = state.message || '未能计算 m-index';
  valueCell.innerHTML = '<span class="gsa-m-index-main">--</span>';
  valueCell.title = state.message || '未能计算 m-index';
  if (rangeCell) {
    rangeCell.textContent = '--';
    rangeCell.title = state.message || '未能计算 m-index';
  }
}

async function gsaAddMIndexMetric() {
  if (!location.pathname.includes('/citations')) return;
  if (!gsaEnsureMIndexRow()) return;

  const hIndex = gsaGetAllTimeHIndex();
  if (!hIndex && hIndex !== 0) {
    gsaRenderMIndexRow({ status: 'error', message: '未能读取 h-index' });
    return;
  }

  gsaRenderMIndexRow({ status: 'loading' });

  const visibleYears = gsaExtractPublicationYears(document);
  let years = visibleYears;
  let source = 'visible';
  const hasProfileWorks = !!gsaBuildProfileWorksUrl(0, 100);

  if (hasProfileWorks) {
    if (gsaMIndexController) {
      gsaMIndexController.abort();
    }
    const controller = new AbortController();
    gsaMIndexController = controller;
    try {
      const fetched = await gsaFetchAllPublicationYears(controller.signal);
      if (fetched.years.length > 0) {
        years = fetched.years;
        source = 'full';
      }
    } catch (error) {
      if (error?.name === 'AbortError') return;
      console.warn('[GSA][m-index] 获取完整论文发表年份失败，退回当前可见列表年份', error);
    } finally {
      if (gsaMIndexController === controller) {
        gsaMIndexController = null;
      }
    }
  }

  if (!years || years.length === 0) {
    gsaRenderMIndexRow({ status: 'error', message: '未能读取论文发表年份' });
    return;
  }

  const firstYear = Math.min(...years);
  const latestYear = Math.max(new Date().getFullYear(), ...years);
  const academicYears = Math.max(1, latestYear - firstYear + 1);
  const mIndex = hIndex / academicYears;
  gsaRenderMIndexRow({
    status: 'success',
    hIndex,
    firstYear,
    latestYear,
    academicYears,
    mIndex,
    source
  });
}

function gsaScheduleMIndexMetric(attempt = 0) {
  if (!location.pathname.includes('/citations')) return;
  const table = gsaGetCitationStatsTable();
  const hIndexRow = gsaFindHIndexRow();
  if (table && hIndexRow) {
    gsaAddMIndexMetric();
    return;
  }
  if (attempt < 5) {
    setTimeout(() => gsaScheduleMIndexMetric(attempt + 1), 500);
  }
}
// 加载期刊分区数据（由 tools/build-journal-data.js 从 data/*.csv 预生成）
async function loadCSVData() {
  try {
    const response = await fetch(chrome.runtime.getURL('data/journal-index.json'));
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const data = await response.json();

    Object.entries(data.xr || {}).forEach(([key, [quartile, isTop]]) => {
      zkyfqMap[key] = {
        大类分区: quartile || '未知',
        Top: isTop ? '是' : '否'
      };
    });

    Object.entries(data.jcr || {}).forEach(([key, [impactFactor, ifQuartile]]) => {
      jcrfqMap[key] = {
        IF_2023: impactFactor || '未知',
        IF_Quartile: ifQuartile || '未知'
      };
    });

    journalLooseAliases.xr = data.xrAlias || {};
    journalLooseAliases.jcr = data.jcrAlias || {};

    console.log(`期刊数据加载完成: 新锐分区=${Object.keys(zkyfqMap).length}, JCR分区=${Object.keys(jcrfqMap).length}`);
  } catch (error) {
    console.error('加载期刊分区数据时出错:', error);
    showToast('期刊分区数据加载失败，分区信息将显示为未知', true);
  }
}

function resetCustomPartitionData() {
  customPartitions = [];
  customPartitionIndex = new Map();
  enabledCustomPartitionIds = new Set();
}

function sanitizeCustomPartitionId(id) {
  return String(id || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '-');
}

function createCustomPartitionId(name) {
  const normalizedName = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '') || 'partition';
  const timestamp = Date.now().toString(36);
  return sanitizeCustomPartitionId(`cp-${normalizedName}-${timestamp}`);
}

function rebuildCustomPartitionIndex() {
  customPartitionIndex = new Map();
  customPartitions.forEach((partition) => {
    customPartitionIndex.set(partition.id, partition);
  });
}

function normalizeCustomPartitionEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    return null;
  }

  const name = String(entry.name || '').trim();
  if (!name) {
    return null;
  }

  // keyScheme：'v2' 为当前规范化规则；未标记的旧数据转换为 'legacy-noand'（键中去掉全部 AND）
  const keyScheme = entry.keyScheme === 'v2' || entry.keyScheme === 'legacy-noand'
    ? entry.keyScheme
    : 'legacy-noand';
  const needsLegacyRekey = !entry.keyScheme;

  const rawMap = entry.map && typeof entry.map === 'object' ? entry.map : {};
  const normalizedMap = {};
  Object.entries(rawMap).forEach(([rawKey, value]) => {
    const key = needsLegacyRekey ? legacyJournalKey(rawKey) : rawKey;
    if (!key) return;
    const partitionValue = value === undefined || value === null ? '' : String(value).trim();
    if (!partitionValue) return;
    normalizedMap[key] = partitionValue;
  });

  const valueSource = Array.isArray(entry.values) ? entry.values : Object.values(normalizedMap);
  const normalizedValues = Array.from(new Set(valueSource
    .map(item => String(item || '').trim())
    .filter(Boolean)))
    .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true }));

  const ensuredId = sanitizeCustomPartitionId(entry.id) || createCustomPartitionId(name);

  return {
    id: ensuredId,
    name,
    keyScheme,
    map: normalizedMap,
    values: normalizedValues
  };
}

function applyCustomPartitionData(rawData) {
  resetCustomPartitionData();
  if (!rawData || typeof rawData !== 'object') {
    return;
  }

  let partitions = [];

  if (Array.isArray(rawData.partitions)) {
    partitions = rawData.partitions
      .map(normalizeCustomPartitionEntry)
      .filter(Boolean);
  } else if (rawData.map && rawData.name) {
    const legacyPartition = normalizeCustomPartitionEntry({
      id: rawData.id,
      name: rawData.name,
      map: rawData.map,
      values: rawData.values
    });
    if (legacyPartition) {
      partitions = [legacyPartition];
    }
  }

  if (partitions.length === 0) {
    return;
  }

  customPartitions = partitions.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  rebuildCustomPartitionIndex();

  const enabledIds = Array.isArray(rawData.enabledPartitionIds)
    ? rawData.enabledPartitionIds
    : Array.isArray(rawData.enabled)
      ? rawData.enabled
      : [];

  enabledIds.forEach((id) => {
    const sanitizedId = sanitizeCustomPartitionId(id);
    if (sanitizedId && customPartitionIndex.has(sanitizedId)) {
      enabledCustomPartitionIds.add(sanitizedId);
    }
  });

  // 只有旧数据（没有保存启用列表）才默认全部启用；用户主动全部关闭后应保持关闭
  const hasSavedEnabledList = Array.isArray(rawData.enabledPartitionIds) || Array.isArray(rawData.enabled);
  if (!hasSavedEnabledList) {
    customPartitions.forEach(partition => enabledCustomPartitionIds.add(partition.id));
  }
}

function hasCustomPartitionData() {
  return customPartitions.length > 0;
}

function getAllCustomPartitions() {
  return customPartitions.slice();
}

function getEnabledCustomPartitions() {
  return customPartitions.filter(partition => enabledCustomPartitionIds.has(partition.id));
}

// 按分区的键规则取某期刊的自定义分区值
function getCustomPartitionValue(partition, processedJournal) {
  if (!partition || !processedJournal) return '';
  const key = partition.keyScheme === 'v2' ? processedJournal : legacyJournalKey(processedJournal);
  return partition.map[key] || '';
}

function getCustomPartitionEntriesForJournal(processedJournal, options = {}) {
  const { enabledOnly = false } = options;
  const partitions = enabledOnly ? getEnabledCustomPartitions() : customPartitions;
  if (!processedJournal || partitions.length === 0) {
    return [];
  }
  return partitions.map(partition => ({
    id: partition.id,
    name: partition.name,
    value: getCustomPartitionValue(partition, processedJournal)
  }));
}

function persistCustomPartitionState() {
  if (customPartitions.length === 0) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.remove([CUSTOM_PARTITION_STORAGE_KEY], () => {
        const error = chrome.runtime?.lastError;
        if (error) {
          reject(new Error(error.message));
        } else {
          resolve();
        }
      });
    });
  }

  const payload = {
    version: 2,
    partitions: customPartitions.map(partition => ({
      id: partition.id,
      name: partition.name,
      keyScheme: partition.keyScheme,
      map: partition.map,
      values: partition.values
    })),
    enabledPartitionIds: Array.from(enabledCustomPartitionIds)
  };

  return new Promise((resolve, reject) => {
    chrome.storage.local.set({ [CUSTOM_PARTITION_STORAGE_KEY]: payload }, () => {
      const error = chrome.runtime?.lastError;
      if (error) {
        reject(new Error(error.message));
      } else {
        resolve();
      }
    });
  });
}

function addOrUpdateCustomPartition(partitionName, parsedData) {
  const sanitizedName = String(partitionName || '').trim();
  if (!sanitizedName) {
    throw new Error('分区名称不能为空');
  }

  const existing = customPartitions.find(partition => partition.name === sanitizedName);
  const normalizedEntry = normalizeCustomPartitionEntry({
    id: existing?.id,
    name: sanitizedName,
    keyScheme: 'v2',
    map: parsedData.map,
    values: parsedData.values
  });

  if (!normalizedEntry) {
    throw new Error('无法保存自定义分区数据');
  }

  if (existing) {
    const index = customPartitions.findIndex(partition => partition.id === existing.id);
    customPartitions[index] = normalizedEntry;
  } else {
    customPartitions.push(normalizedEntry);
  }

  rebuildCustomPartitionIndex();
  enabledCustomPartitionIds.add(normalizedEntry.id);

  // 保持按名称排序，便于展示
  customPartitions.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  rebuildCustomPartitionIndex();

  return persistCustomPartitionState();
}

function setCustomPartitionEnabled(partitionId, enabled) {
  const sanitizedId = sanitizeCustomPartitionId(partitionId);
  if (!sanitizedId || !customPartitionIndex.has(sanitizedId)) {
    return Promise.resolve();
  }

  const alreadyEnabled = enabledCustomPartitionIds.has(sanitizedId);
  if (enabled && alreadyEnabled) {
    return Promise.resolve();
  }

  if (!enabled && !alreadyEnabled) {
    return Promise.resolve();
  }

  if (enabled) {
    enabledCustomPartitionIds.add(sanitizedId);
  } else {
    enabledCustomPartitionIds.delete(sanitizedId);
  }

  return persistCustomPartitionState();
}

function removeCustomPartition(partitionId) {
  const sanitizedId = sanitizeCustomPartitionId(partitionId);
  if (!sanitizedId) {
    return Promise.resolve();
  }

  const index = customPartitions.findIndex(partition => partition.id === sanitizedId);
  if (index === -1) {
    return Promise.resolve();
  }

  customPartitions.splice(index, 1);
  enabledCustomPartitionIds.delete(sanitizedId);
  rebuildCustomPartitionIndex();

  // 保留其余分区原有的启用/关闭状态
  return persistCustomPartitionState();
}

function ensureXlsxLibraryLoaded() {
  if (typeof XLSX !== 'undefined') {
    return Promise.resolve();
  }

  // xlsx 库约 1MB，只在上传自定义分区时由后台按需注入（见 background.js）
  if (!xlsxLibraryPromise) {
    xlsxLibraryPromise = new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ action: 'gsaLoadXlsx' }, (response) => {
        const error = chrome.runtime.lastError;
        if (!error && response?.ok && typeof XLSX !== 'undefined') {
          resolve();
        } else {
          reject(new Error('无法加载XLSX解析库，请重试'));
        }
      });
    }).catch((error) => {
      xlsxLibraryPromise = null; // 失败后允许再次尝试
      throw error;
    });
  }

  return xlsxLibraryPromise;
}

function readFileAsArrayBuffer(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (event) => resolve(event.target.result);
    reader.onerror = () => reject(new Error('读取文件失败，请重试'));
    reader.readAsArrayBuffer(file);
  });
}

async function parseCustomPartitionXlsx(file) {
  if (!file) {
    throw new Error('未选择文件');
  }

  if (!/\.xlsx$/i.test(file.name)) {
    throw new Error('请上传.xlsx格式的文件');
  }

  await ensureXlsxLibraryLoaded();
  const arrayBuffer = await readFileAsArrayBuffer(file);
  const workbook = XLSX.read(arrayBuffer, { type: 'array' });
  const [firstSheetName] = workbook.SheetNames;

  if (!firstSheetName) {
    throw new Error('上传的文件中缺少工作表');
  }

  const worksheet = workbook.Sheets[firstSheetName];
  const rows = XLSX.utils.sheet_to_json(worksheet, { header: 1, blankrows: false });

  if (!Array.isArray(rows) || rows.length < 2) {
    throw new Error('文件中缺少数据，请确认包含表头和至少一行内容');
  }

  const headerRow = rows[0].map(cell => String(cell || '').trim());
  const partitionIndex = headerRow.findIndex(title => title === '分区');
  const journalIndex = headerRow.findIndex(title => title === '期刊');

  if (partitionIndex === -1 || journalIndex === -1) {
    throw new Error('表头需包含“分区”和“期刊”两列');
  }

  const map = {};
  const partitionValues = new Set();
  let validCount = 0;

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const partitionCell = row[partitionIndex];
    const journalCell = row[journalIndex];
    const partition = partitionCell === undefined || partitionCell === null ? '' : String(partitionCell).trim();
    const journalName = journalCell === undefined || journalCell === null ? '' : String(journalCell).trim();
    if (!partition || !journalName) continue;
    const processedJournal = processJournalName(journalName);
    if (!processedJournal) continue;
    map[processedJournal] = partition;
    partitionValues.add(partition);
    validCount += 1;
  }

  if (validCount === 0) {
    throw new Error('未找到有效的分区数据，请检查是否包含正确的期刊名称和分区值');
  }

  return {
    map,
    values: Array.from(partitionValues).sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true })),
    count: validCount
  };
}

function loadCustomPartitionFromStorage() {
  return new Promise((resolve) => {
    chrome.storage.local.get([CUSTOM_PARTITION_STORAGE_KEY], (result) => {
      applyCustomPartitionData(result[CUSTOM_PARTITION_STORAGE_KEY]);
      resolve();
    });
  });
}

// 提取标题、期刊信息和索引
function extractTitlesAndJournals() {
  const papers = [];
  const paperElements = document.querySelectorAll('.gs_r.gs_or.gs_scl');

  paperElements.forEach(element => {
    const titleElement = element.querySelector('.gs_rt a');
    const venueElement = element.querySelector('.gs_a');
    const snippetElement = element.querySelector('.gs_rs'); // 提取摘要或索引内容
    const link = titleElement ? titleElement.href : '';
    const indexHTML = venueElement ? venueElement.innerHTML.trim() : '';
    const snippetHTML = snippetElement ? snippetElement.innerHTML.trim() : ''; // 提取摘要

    if (titleElement && venueElement) {
      const title = titleElement.textContent.trim();
      let journal = extractJournalInfo(venueElement.textContent);
      const elid = titleElement.id;
      const processedJournal = processJournalName(journal); // 添加处理后的期刊名称

      // 获取额外信息
      const zkyInfo = getXrInfo(processedJournal) || { 大类分区: '未知', Top: '否' };
      const jcrInfo = getJcrInfo(processedJournal) || { IF_2023: '未知', IF_Quartile: '未知' };
      papers.push({
        title,
        journal,
        processedJournal,
        elid,
        link,
        indexHTML,
        snippetHTML,
        大类分区: zkyInfo.大类分区,
        Top: zkyInfo.Top,
        IF_2023: jcrInfo.IF_2023,
        IF_Quartile: jcrInfo.IF_Quartile
      }); // 加入摘要和处理后的期称及额外信息
    }
  });

  return papers;
}


// 从 venue 文本中提取期刊信息
function extractJournalInfo(venueText) {
  let r1 = venueText.indexOf(String.fromCharCode(160) + "- ");
  if (r1 === -1) return '未知';
  let journal2 = venueText.substring(r1 + 3);
  let r2 = journal2.indexOf(" - ");
  if (r2 === -1) return '未知';
  let journal = venueText.substring(r1 + 3, r1 + 3 + r2);
  journal = journal.replace(/, \d{4}/, "");
  return journal;
}

// 处理期刊名称（规范化为匹配键）。
// & 统一转为 AND 后再去掉非字母数字，使 "X & Y" 与 "X and Y" 相同，
// 但不再把 "Science Education" 与 "Science & Education" 合并成同一键。
// 注意：tools/build-journal-data.js 会直接读取本函数生成数据索引，修改后需重新构建。
function processJournalName(journal) {
  return String(journal || '').toUpperCase()
    .replace(/&AMP;/g, '&')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' AND ')
    .replace(/^\s*THE\s+/, '')
    .replace(/,\s*THE\s*$/, '')
    .replace(/[^A-Z0-9]/g, '');
}

// 旧版（1.5.2 及以前）自定义分区的键去掉了独立的 AND/&；两侧都删去全部 "AND" 后比较，以兼容旧数据
function legacyJournalKey(processedJournal) {
  return String(processedJournal || '').replace(/AND/g, '');
}

// 延时函数
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 获取期刊信息
async function fetchJournalInfo(papers) {
  const processedPapers = [];

  // 显示"正在匹配期刊信息，请稍等..."提示
  showMatchingStatus('正在匹配期刊信息，请稍等...', true);

  // 分批请求 Scholar 引用页，控制并发以免触发验证码
  const batchSize = 10;
  const batches = [];
  for (let i = 0; i < papers.length; i += batchSize) {
    batches.push(papers.slice(i, i + batchSize));
  }

  for (const batch of batches) {
    const batchPromises = batch.map(async (paper) => {
      let journal = paper.journal;

      if (journal === '未知' || journal.includes('…')) {
        try {
          const full_url = window.location.origin + "/scholar";
          const cite_link = `${full_url}?q=info:${paper.elid}:scholar.google.com/&output=cite&scirp=8&hl=de`;

          // 期刊名补全：按批并发（每批 10 篇），不走谷歌学术的引用限速
          const response = await apiFetch(cite_link, {}, { retries: 0, throttle: false });
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
          }
          const result = await response.text();

          // 引用格式中第一个 <i> 为期刊名；找不到时视为未知（而不是截取到乱码）
          const citeDoc = new DOMParser().parseFromString(result, 'text/html');
          const scholarJournal = (citeDoc.querySelector('i')?.textContent || '').trim();
          journal = scholarJournal || '未知';
        } catch (error) {
          console.error(`获取期刊信息时出错: ${error}`);
          journal = '获取失败';
        }
      }

      // 将期刊名称转换为大写
      journal = journal.toUpperCase();

      const processedJournal = processJournalName(journal);

      // 获取额外信息
      const zkyInfo = getXrInfo(processedJournal) || { 大类分区: '未知', Top: '否' };
      const jcrInfo = getJcrInfo(processedJournal) || { IF_2023: '未知', IF_Quartile: '未知' };

      return {
        ...paper,
        journal: journal,
        processedJournal: processedJournal,
        大类分区: zkyInfo.大类分区,
        Top: zkyInfo.Top,
        IF_2023: jcrInfo.IF_2023,
        IF_Quartile: jcrInfo.IF_Quartile
      };
    });

    const batchResults = await Promise.all(batchPromises);
    processedPapers.push(...batchResults);

    // 每处理完一批次暂停一下
    await sleep(300);
  }

  // 隐藏"正在匹配期刊信息，请稍等..."提示，显示"匹配完成"提示
  showMatchingStatus('匹配完成', false);

  return processedPapers;
}


// 显示提取的论文和期刊信息
function displayTitlesWithJournals(papers) {
  let resultsDiv = document.getElementById('extracted-titles');
  if (!resultsDiv) {
    resultsDiv = document.createElement('div');
    resultsDiv.id = 'extracted-titles';
    resultsDiv.setAttribute('data-theme', localStorage.getItem('theme') || 'light');
    resultsDiv.className = 'gsa-results-window';
    document.body.appendChild(resultsDiv);
  }

  const activePartitions = {
    ...DEFAULT_DISPLAY_PARTITIONS,
    ...(displayPartitions || {})
  };
  const { showIF, showJCR, showCAS, showCustom } = activePartitions;
  const enabledCustomPartitions = getEnabledCustomPartitions();
  const hasCustomPartition = showCustom && enabledCustomPartitions.length > 0;

  const hasMeaningfulValue = (value) => {
    if (value === undefined || value === null) return false;
    const normalized = String(value).trim();
    return normalized !== '' && normalized !== '未知';
  };

  function buildCasLabel(zone, topFlag) {
    if (!hasMeaningfulValue(zone)) return '';
    const zoneValue = String(zone).trim();
    const baseLabel = `新锐${zoneValue}区`;
    return topFlag === '是' ? `${baseLabel}TOP` : baseLabel;
  }

  function buildCustomLabel(partitionName, value) {
    if (!hasMeaningfulValue(value)) return '';
    return `${partitionName} ${value}`;
  }

  function escapeAttribute(value) {
    return escapeHtml(value);
  }

  function buildJournalTooltip(paper) {
    const segments = [];
    if (showIF && hasMeaningfulValue(paper.IF_2023)) {
      segments.push(`IF: ${paper.IF_2023}`);
    }
    if (showJCR && hasMeaningfulValue(paper.IF_Quartile)) {
      segments.push(`JCR: ${paper.IF_Quartile}`);
    }
    if (showCAS) {
      const casLabel = buildCasLabel(paper.大类分区, paper.Top);
      if (casLabel) segments.push(casLabel);
    }
    if (hasCustomPartition) {
      enabledCustomPartitions.forEach((partition) => {
        const value = getCustomPartitionValue(partition, paper.processedJournal);
        const label = buildCustomLabel(partition.name, value);
        if (label) segments.push(label);
      });
    }
    return segments.length > 0 ? `${paper.journal} | ${segments.join(' | ')}` : paper.journal;
  }

  function buildJournalInfoTags(journalKey) {
    const tags = [];
    if (showIF) {
      const ifValue = getJcrInfo(journalKey)?.IF_2023;
      if (hasMeaningfulValue(ifValue)) {
        tags.push(`<span class="info-tag if-tag">IF: ${ifValue}</span>`);
      }
    }
    if (showJCR) {
      const quartile = getJcrInfo(journalKey)?.IF_Quartile;
      if (hasMeaningfulValue(quartile)) {
        tags.push(`<span class="info-tag jcr-tag">JCR: ${quartile}</span>`);
      }
    }
    if (showCAS) {
      const casInfo = getXrInfo(journalKey) || {};
      const casLabel = buildCasLabel(casInfo.大类分区, casInfo.Top);
      if (casLabel) {
        tags.push(`<span class="info-tag cas-tag">${casLabel}</span>`);
      }
    }
    if (hasCustomPartition) {
      enabledCustomPartitions.forEach((partition) => {
        const customValue = getCustomPartitionValue(partition, journalKey);
        const customLabel = buildCustomLabel(partition.name, customValue);
        if (customLabel) {
          tags.push(`<span class="info-tag custom-tag">${escapeHtml(customLabel)}</span>`);
        }
      });
    }
    return tags.join('');
  }

  function buildPaperInfoTags(paper) {
    const tags = [];
    if (showIF && hasMeaningfulValue(paper.IF_2023)) {
      tags.push(`<span class="info-tag if-tag">IF: ${paper.IF_2023}</span>`);
    }
    if (showJCR && hasMeaningfulValue(paper.IF_Quartile)) {
      tags.push(`<span class="info-tag jcr-tag">JCR: ${paper.IF_Quartile}</span>`);
    }
    if (showCAS) {
      const casLabel = buildCasLabel(paper.大类分区, paper.Top);
      if (casLabel) {
        tags.push(`<span class="info-tag cas-tag">${casLabel}</span>`);
      }
    }
    if (hasCustomPartition) {
      enabledCustomPartitions.forEach((partition) => {
        const customValue = getCustomPartitionValue(partition, paper.processedJournal);
        const customLabel = buildCustomLabel(partition.name, customValue);
        if (customLabel) {
          tags.push(`<span class="info-tag custom-tag">${escapeHtml(customLabel)}</span>`);
        }
      });
    }
    return tags.join('');
  }

  function buildCustomDataAttributes(paper) {
    if (!hasCustomPartition) {
      return '';
    }
    return enabledCustomPartitions.map((partition) => {
      const customValue = getCustomPartitionValue(partition, paper.processedJournal);
      return ` data-custom-partition-${partition.id}="${escapeAttribute(customValue)}"`;
    }).join('');
  }

  // 统计每个处理后期刊的论文数量
  const journalCountMap = {};
  const processedJournalNameMap = {}; // 存储处理后名称对应的显示名称及额外信息
  papers.forEach(paper => {
    if (journalCountMap[paper.processedJournal]) {
      journalCountMap[paper.processedJournal]++;
    } else {
      journalCountMap[paper.processedJournal] = 1;
      processedJournalNameMap[paper.processedJournal] = buildJournalTooltip(paper);
    }
  });

  // 获取所有唯一的处理后期刊名称
  let uniqueJournals = [...new Set(papers.map(paper => paper.processedJournal))];

  // 认排序：字母序A-Z和论文数量从多到少
  uniqueJournals.sort((a, b) => {
    if (a < b) return -1;
    if (a > b) return 1;
    return journalCountMap[b] - journalCountMap[a];
  });

  // ---- 结果窗口模板（样式见 content.css；id/class/name/data-* 均被脚本使用，勿改名）----
  const chip = (name, value, text) => `
              <label class="gsa-chip">
                <input type="checkbox" name="${name}" value="${value}">
                <span>${text}</span>
              </label>`;

  const ifFilterBlock = showIF ? `
          <div class="gsa-field-row">
            <label for="if-min" class="gsa-field-label">最小 IF</label>
            <input type="number" id="if-min" class="gsa-input" placeholder="不限" step="0.1" min="0">
          </div>` : '';

  const jcrFilterBlock = showJCR ? `
          <div class="gsa-field-group">
            <div class="gsa-field-label">JCR 分区</div>
            <div class="gsa-chip-group gsa-chip-group-4">${['Q1', 'Q2', 'Q3', 'Q4'].map(q => chip('jcr-filter', q, q)).join('')}
            </div>
          </div>` : '';

  const casFilterBlock = showCAS ? `
          <div class="gsa-field-group">
            <div class="gsa-field-label">新锐分区</div>
            <div class="gsa-chip-group gsa-chip-group-4">${['1', '2', '3', '4'].map(q => chip('cas-filter', q, `${q}区`)).join('')}
            </div>
          </div>` : '';

  const customFilterBlocks = hasCustomPartition ? enabledCustomPartitions.map((partition) => {
    const optionHtml = partition.values.length > 0
      ? partition.values.map(value => `
              <label class="gsa-chip">
                <input type="checkbox" name="custom-filter-${partition.id}" value="${escapeAttribute(value)}" data-custom-filter="${partition.id}">
                <span>${escapeHtml(value)}</span>
              </label>`).join('')
      : '<span class="gsa-muted">暂无可选项</span>';

    return `
          <div class="gsa-field-group">
            <div class="gsa-field-label">${escapeHtml(partition.name)}</div>
            <div class="gsa-chip-group">${optionHtml}
            </div>
          </div>`;
  }).join('') : '';

  const topFilterLabel = showCAS ? `
            <label class="gsa-chip gsa-chip-top">
              <input type="checkbox" id="top-filter">
              <span class="top-filter-label">仅 TOP 期刊</span>
            </label>` : '<span></span>';

  const filterFooter = `
          <div class="gsa-filter-footer">
${topFilterLabel}
            <button id="clear-filters" class="action-button gsa-btn gsa-btn-ghost gsa-btn-sm">清除筛选</button>
          </div>`;

  const moonIconSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" class="moon-icon-extraction"><path d="M12 3c.132 0 .263 0 .393 0a7.5 7.5 0 0 0 7.92 12.446a9 9 0 1 1 -8.313 -12.454z"/></svg>';
  const sunIconSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" class="sun-icon-extraction" style="display: none;"><path d="M12 18a6 6 0 1 1 0-12 6 6 0 0 1 0 12zm0-2a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM11 1h2v3h-2V1zm0 19h2v3h-2v-3zM3.515 4.929l1.414-1.414L7.05 5.636 5.636 7.05 3.515 4.93zM16.95 18.364l1.414-1.414 2.121 2.121-1.414 1.414-2.121-2.121zm2.121-14.85l1.414 1.415-2.121 2.121-1.414-1.414 2.121-2.121zM5.636 16.95l1.414 1.414-2.121 2.121-1.414-1.414 2.121-2.121zM23 11v2h-3v-2h3zM4 11v2H1v-2h3z"/></svg>';

  const filterSortHtml = `
    <div class="gsa-win-header">
      <div class="gsa-win-title">
        <h3>提取的论文 <span class="gsa-count-pill" id="gsa-paper-count">共 ${papers.length} 篇</span></h3>
      </div>
      <div class="gsa-win-actions">
        <button id="theme-toggle-extraction" class="gsa-icon-btn" title="切换深色/浅色">${moonIconSvg}${sunIconSvg}</button>
        <button id="close-window" class="action-button gsa-icon-btn" title="关闭">×</button>
      </div>
    </div>
    <div class="filter-sort-container">
      <div class="gsa-filter-col gsa-filter-journals">
        <label for="journal-filter" class="gsa-section-label">筛选期刊</label>
        <div id="journal-filter" class="gsa-scroll-box">
          <label class="gsa-journal-row">
            <input type="checkbox" value="all" checked>
            <span class="journal-option">全部</span>
          </label>
          ${uniqueJournals.map(journal => {
            const journalInfo = papers.find(p => p.processedJournal === journal);
            return `
              <label class="gsa-journal-row" title="${escapeHtml(processedJournalNameMap[journal])}">
                <input type="checkbox" value="${journal}" checked>
                <span class="journal-option">
                  <span class="gsa-journal-title">${escapeHtml(journalInfo.journal)}</span>
                  ${buildJournalInfoTags(journal)}
                  <span class="journal-count">${journalCountMap[journal]} 篇</span>
                </span>
              </label>
            `;
          }).join('')}
        </div>
      </div>
      <div class="gsa-filter-col gsa-filter-options">
        <div class="gsa-section-label">筛选与排序</div>
        <div class="gsa-options-box">
          <div class="gsa-options-scroll">
          <div class="gsa-field-row">
            <label for="sort-options" class="gsa-field-label">排序</label>
            <select id="sort-options" class="gsa-select">
              <option value="alphabet-asc">期刊名 A-Z</option>
              <option value="alphabet-desc">期刊名 Z-A</option>
              <option value="count-desc">论文数 多→少</option>
              <option value="count-asc">论文数 少→多</option>
              <option value="if-desc">IF 高→低</option>
              <option value="if-asc">IF 低→高</option>
            </select>
          </div>
${ifFilterBlock}
${jcrFilterBlock}
${casFilterBlock}
${customFilterBlocks}
          </div>
${filterFooter}
        </div>
      </div>
    </div>
  `;

  resultsDiv.innerHTML = `
    ${filterSortHtml}
    <div class="gsa-toolbar">
      <div class="select-all-container">
        <label class="gsa-select-all">
          <input type="checkbox" id="select-all-papers">
          <span>全选当前视图下的论文</span>
        </label>
      </div>
      <div class="gsa-toolbar-actions">
        <button id="get-abstracts" class="action-button gsa-btn gsa-btn-secondary">获取论文详情</button>
        <button id="open-selected" class="action-button gsa-btn gsa-btn-secondary">打开所选论文</button>
        <button id="cite-selected" class="action-button gsa-btn gsa-btn-primary">引用所选论文</button>
      </div>
    </div>
    <ul id="paper-list">
      ${papers.map(paper => {
        const customDataAttributes = buildCustomDataAttributes(paper);
        return `
        <li class="paper-item" data-journal="${paper.processedJournal}" data-cid="${escapeHtml(paper.elid || '')}"${customDataAttributes}>
          <div class="paper-content">
            <input type="checkbox" class="paper-checkbox" data-title="${encodeURIComponent(paper.title)}">
            <div class="gsa-paper-body">
              <div class="paper-header">
                <a href="${escapeHtml(safeUrl(paper.link))}" target="_blank" class="paper-title-link">${escapeHtml(paper.title)}</a>
              </div>
              <div class="gsa-paper-meta">
                <span class="journal-name">${escapeHtml(paper.journal)}</span>
                <span class="journal-info">${buildPaperInfoTags(paper)}</span>
              </div>
              <div class="index-content">${paper.indexHTML.replace(/<a[^>]*>(.*?)<\/a>/g, '$1')}</div>
              <div class="snippet-content">${paper.snippetHTML}</div>
            </div>
            <button class="cite-button" data-title="${encodeURIComponent(paper.title)}">引用</button>
          </div>
        </li>
      `;
      }).join('')}
    </ul>
  `;

  // 原生下拉框替换为自定义下拉组件（gsa-select.js），取值与 change 事件不变
  window.gsaSelect?.enhanceAll(resultsDiv);

  // 工具栏吸附在固定标题栏下方：按标题栏实际高度设置偏移（字体、缩放不同时高度会变）
  const resultsHeader = resultsDiv.querySelector(':scope > .gsa-win-header');
  if (resultsHeader) {
    const syncHeaderHeight = () => resultsDiv.style.setProperty('--gsa-results-header-h', `${resultsHeader.offsetHeight}px`);
    syncHeaderHeight();
    if (window.ResizeObserver) new ResizeObserver(syncHeaderHeight).observe(resultsHeader);
  }

  // 添加全选功能的事件监听器
  const selectAllCheckbox = document.getElementById('select-all-papers');
  const paperCheckboxes = document.querySelectorAll('.paper-checkbox');

  // 更新全选框状态的函数
  function updateSelectAllState() {
    const visiblePapers = Array.from(paperCheckboxes).filter(checkbox =>
      !checkbox.closest('.paper-item').style.display ||
      checkbox.closest('.paper-item').style.display !== 'none'
    );
    const checkedVisiblePapers = visiblePapers.filter(checkbox => checkbox.checked);

    if (visiblePapers.length === 0) {
      selectAllCheckbox.checked = false;
      selectAllCheckbox.indeterminate = false;
    } else if (checkedVisiblePapers.length === 0) {
      selectAllCheckbox.checked = false;
      selectAllCheckbox.indeterminate = false;
    } else if (checkedVisiblePapers.length === visiblePapers.length) {
      selectAllCheckbox.checked = true;
      selectAllCheckbox.indeterminate = false;
    } else {
      selectAllCheckbox.checked = false;
      selectAllCheckbox.indeterminate = true;
    }
  }

  // 全选框点击事件
  selectAllCheckbox.addEventListener('change', function() {
    const isChecked = this.checked;
    paperCheckboxes.forEach(checkbox => {
      const paperItem = checkbox.closest('.paper-item');
      if (!paperItem.style.display || paperItem.style.display !== 'none') {
        checkbox.checked = isChecked;
      }
    });
    updateSelectAllState();
  });

  // 单个复选框点击事件
  paperCheckboxes.forEach(checkbox => {
    checkbox.addEventListener('change', updateSelectAllState);
  });


  // 结果窗口样式由 content.css 提供（manifest 注入）

  // 添加用按钮事件监听
  // 单篇引用：直接使用谷歌学术自带的引用（格式文本 + BibTeX/EndNote/RefMan/RefWorks 导出）
  document.querySelectorAll('.cite-button').forEach(button => {
    button.addEventListener('click', function() {
      const item = this.closest('.paper-item');
      showScholarCitations([{ cid: item?.dataset.cid || '', title: decodeURIComponent(this.dataset.title) }]);
    });
  });


  // 修改排序功能
  const sortSelect = document.getElementById('sort-options');
  sortSelect.addEventListener('change', function() {
    const sortValue = this.value;
    let sortedJournals = [...uniqueJournals];

    if (sortValue === 'alphabet-asc') {
      sortedJournals.sort((a, b) => a.localeCompare(b));
    } else if (sortValue === 'alphabet-desc') {
      sortedJournals.sort((a, b) => b.localeCompare(a));
    } else if (sortValue === 'count-asc') {
      sortedJournals.sort((a, b) => journalCountMap[a] - journalCountMap[b]);
    } else if (sortValue === 'count-desc') {
      sortedJournals.sort((a, b) => journalCountMap[b] - journalCountMap[a]);
    } else if (sortValue === 'if-desc') {
      sortedJournals.sort((a, b) => {
        const ifA = parseFloat(getJcrInfo(a)?.IF_2023) || 0;
        const ifB = parseFloat(getJcrInfo(b)?.IF_2023) || 0;
        return ifB - ifA;
      });
    } else if (sortValue === 'if-asc') {
      sortedJournals.sort((a, b) => {
        const ifA = parseFloat(getJcrInfo(a)?.IF_2023) || 0;
        const ifB = parseFloat(getJcrInfo(b)?.IF_2023) || 0;
        return ifA - ifB;
      });
    }

    // 重新生成筛选选项（保留当前勾选状态，避免与已筛选的论文列表不一致）
    const journalFilter = document.getElementById('journal-filter');
    const previousAll = journalFilter.querySelector('input[value="all"]');
    const isFirstRender = !previousAll;
    const previousChecked = new Set(
      Array.from(journalFilter.querySelectorAll('input[type="checkbox"]:checked')).map(cb => cb.value)
    );
    const allChecked = isFirstRender || previousChecked.has('all');
    const allIndeterminate = !isFirstRender && previousAll.indeterminate;
    const isJournalChecked = journal => isFirstRender || previousChecked.has(journal);

    journalFilter.innerHTML = `
      <label class="gsa-journal-row">
        <input type="checkbox" value="all" ${allChecked ? 'checked' : ''}>
        <span class="journal-option">全部</span>
      </label>
      ${sortedJournals.map(journal => {
        const journalInfo = papers.find(p => p.processedJournal === journal);
        return `
          <label class="gsa-journal-row" title="${escapeHtml(processedJournalNameMap[journal])}">
            <input type="checkbox" value="${journal}" ${isJournalChecked(journal) ? 'checked' : ''}>
            <span class="journal-option">
              <span class="gsa-journal-title">${escapeHtml(journalInfo.journal)}</span>
              ${buildJournalInfoTags(journal)}
              <span class="journal-count">${journalCountMap[journal]} 篇</span>
            </span>
          </label>
        `;
      }).join('')}
    `;
    journalFilter.querySelector('input[value="all"]').indeterminate = allIndeterminate;
    // 重新生成后恢复“全部”状态与变灰标记（change 监听绑定在容器上，无需重新绑定）
    syncAllJournalCheckbox();
    filterJournals();
  });

  /* 筛选模型：左右两层，互不改写
     - 左侧期刊列表：只表示“想看哪些期刊”，勾选状态只由用户改变（“全部”= 全勾/全不勾）
     - 右侧筛选：JCR/新锐分区、TOP、最小 IF、自定义分区，只由用户改变，“清除筛选”只清这一层
     - 论文显示 = 期刊被勾选 且 符合右侧筛选；不符合右侧筛选的期刊在左侧变灰（勾选保留） */

  // 根据期刊勾选情况同步“全部”的勾选/半选状态
  function syncAllJournalCheckbox() {
    const journalFilter = document.getElementById('journal-filter');
    const allCheckbox = journalFilter.querySelector('input[value="all"]');
    if (!allCheckbox) return;
    const journalCheckboxes = Array.from(journalFilter.querySelectorAll('input[type="checkbox"]')).filter(cb => cb !== allCheckbox);
    const checkedCount = journalCheckboxes.filter(cb => cb.checked).length;
    allCheckbox.checked = journalCheckboxes.length > 0 && checkedCount === journalCheckboxes.length;
    allCheckbox.indeterminate = checkedCount > 0 && checkedCount < journalCheckboxes.length;
  }

  function addFilterEventListener() {
    const journalFilter = document.getElementById('journal-filter');
    journalFilter.addEventListener('change', function(event) {
      if (event.target.type !== 'checkbox') {
        return;
      }
      if (event.target.value === 'all') {
        // 浏览器会先切换“全部”自身：此时 checked 即用户想要的结果（半选状态下点击 → 全勾）
        const shouldCheckAll = event.target.checked;
        journalFilter.querySelectorAll('input[type="checkbox"]').forEach(cb => {
          cb.checked = shouldCheckAll;
        });
      }
      syncAllJournalCheckbox();
      filterJournals();
    });
  }

  // 初始化时添加事件监听器
  addFilterEventListener();

  // 应用默认排序方式
  chrome.storage.sync.get({
    defaultSortMethod: 'alphabet-asc'  // 默认排序方式
  }, function(items) {
    // 设置排序下拉框的值
    sortSelect.value = items.defaultSortMethod;
    
    // 手动触发一次变更事件，应用排序
    const changeEvent = new Event('change');
    sortSelect.dispatchEvent(changeEvent);
  });

  // 初始化隔行底色（按可见序号，筛选后在 filterJournals 中重新计算）
  document.querySelectorAll('.paper-item').forEach((item, index) => {
    item.classList.toggle('gsa-row-alt', index % 2 === 1);
  });

  // 添加清除筛选按钮件监听器
  const clearFiltersButton = document.getElementById('clear-filters');
  clearFiltersButton.addEventListener('click', () => {
    clearAllFilters(); // 只清右侧筛选条件，左侧期刊勾选保持不变
    filterJournals();
  });

  // 添加关闭窗口按钮的事监器
  const closeButton = document.getElementById('close-window');
  closeButton.addEventListener('click', closeResultsWindow);

  // 添加论文提取页面的主题切换功能
  function updateExtractionThemeIcons() {
    const currentTheme = localStorage.getItem('theme') || 'light';
    const moonIcon = document.querySelector('.moon-icon-extraction');
    const sunIcon = document.querySelector('.sun-icon-extraction');
    
    if (moonIcon && sunIcon) {
      if (currentTheme === 'dark') {
        moonIcon.style.display = 'none';
        sunIcon.style.display = 'block';
      } else {
        moonIcon.style.display = 'block';
        sunIcon.style.display = 'none';
      }
    }
  }

  function toggleExtractionTheme() {
    const currentTheme = localStorage.getItem('theme') || 'light';
    const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('theme', newTheme);
    
    // 更新论文提取页面主题
    const extractedTitles = document.getElementById('extracted-titles');
    if (extractedTitles) {
      extractedTitles.setAttribute('data-theme', newTheme);
      applyThemeToElement(extractedTitles, newTheme);
    }
    
    updateExtractionThemeIcons();
  }

  // 初始化论文提取页面的主题图标
  updateExtractionThemeIcons();
  
  // 应用初始主题到论文提取页面
  const currentTheme = localStorage.getItem('theme') || 'light';
  const extractedTitles = document.getElementById('extracted-titles');
  if (extractedTitles) {
    applyThemeToElement(extractedTitles, currentTheme);
  }

  // 添加主题切换按钮事件监听器
  const themeToggleExtraction = document.getElementById('theme-toggle-extraction');
  if (themeToggleExtraction) {
    themeToggleExtraction.addEventListener('click', toggleExtractionTheme);
  }
  // 修改筛选功能
  function filterJournals() {
    const selectedJournalSet = new Set(
      Array.from(document.querySelectorAll('#journal-filter input[type="checkbox"]:checked'))
        .map(cb => cb.value)
        .filter(value => value !== 'all')
    );

    const selectedJCR = showJCR
      ? Array.from(document.querySelectorAll('input[name="jcr-filter"]:checked')).map(cb => cb.value)
      : [];
    const selectedCAS = showCAS
      ? Array.from(document.querySelectorAll('input[name="cas-filter"]:checked')).map(cb => cb.value)
      : [];
    const selectedCustomMap = new Map();
    if (hasCustomPartition) {
      enabledCustomPartitions.forEach((partition) => {
        const selector = `input[name="custom-filter-${partition.id}"]:checked`;
        const selectedValues = Array.from(document.querySelectorAll(selector)).map(cb => cb.value);
        selectedCustomMap.set(partition.id, selectedValues);
      });
    }
    const topFilterElement = document.getElementById('top-filter');
    const isTopSelected = showCAS && topFilterElement ? topFilterElement.checked : false;
    const ifMinElement = document.getElementById('if-min');
    const ifMin = showIF && ifMinElement ? parseFloat(ifMinElement.value) : NaN;

    // 右侧条件的数量（用于“清除筛选”按钮）
    let activeConditionCount = selectedJCR.length + selectedCAS.length + (isTopSelected ? 1 : 0) + (isNaN(ifMin) ? 0 : 1);
    selectedCustomMap.forEach(values => { activeConditionCount += values.length; });

    const paperList = document.getElementById('paper-list');
    const paperItems = paperList.getElementsByTagName('li');

    let visibleIndex = 0;
    let totalPapers = 0;
    const journalsPassingFilters = new Set();

    for (let item of paperItems) {
      if (!item.classList.contains('paper-item')) continue; // 跳过全选项
      totalPapers++;

      const journal = item.getAttribute('data-journal');
      const journalInfo = getJcrInfo(journal) || {};
      const casInfo = getXrInfo(journal) || {};
      const journalIF = parseFloat(journalInfo.IF_2023) || 0;

      const isJCRMatch = !showJCR || selectedJCR.length === 0 || selectedJCR.includes(journalInfo.IF_Quartile);
      const isCASMatch = !showCAS || selectedCAS.length === 0 || selectedCAS.includes(casInfo.大类分区);
      const isCustomMatch = !hasCustomPartition || enabledCustomPartitions.every((partition) => {
        const selectedValues = selectedCustomMap.get(partition.id) || [];
        if (selectedValues.length === 0) {
          return true;
        }
        const attrName = `data-custom-partition-${partition.id}`;
        const customValue = item.getAttribute(attrName) || '';
        return selectedValues.includes(customValue);
      });
      const isTopMatch = !showCAS || !isTopSelected || casInfo.Top === '是';
      const isIFMatch = !showIF || isNaN(ifMin) || journalIF >= ifMin;
      const passesFilters = isJCRMatch && isCASMatch && isCustomMatch && isTopMatch && isIFMatch;
      if (passesFilters) journalsPassingFilters.add(journal);

      if (passesFilters && selectedJournalSet.has(journal)) {
        item.style.display = '';
        item.classList.toggle('gsa-row-alt', visibleIndex % 2 === 1);
        visibleIndex++;
      } else {
        item.style.display = 'none';
      }
    }

    // 左侧：不符合右侧筛选的期刊变灰（勾选状态不动）
    document.querySelectorAll('#journal-filter input[type="checkbox"]').forEach(cb => {
      if (cb.value === 'all') return;
      cb.closest('.gsa-journal-row')?.classList.toggle('is-filtered-out', !journalsPassingFilters.has(cb.value));
    });

    // 标题处显示“显示 X / 共 N 篇”
    const countPill = document.getElementById('gsa-paper-count');
    if (countPill) {
      countPill.textContent = visibleIndex === totalPapers ? `共 ${totalPapers} 篇` : `显示 ${visibleIndex} / ${totalPapers} 篇`;
    }

    // 右侧：“清除筛选”显示生效条件数，没有条件时禁用
    const clearButton = document.getElementById('clear-filters');
    if (clearButton) {
      clearButton.disabled = activeConditionCount === 0;
      clearButton.textContent = activeConditionCount ? `清除筛选（${activeConditionCount}）` : '清除筛选';
    }

    // 更新全选框状态
    updateSelectAllState();
  }

  // 添加筛选事件监听器
  function addFilterEventListeners() {
    const jcrFilters = document.querySelectorAll('input[name="jcr-filter"]');
    const casFilters = document.querySelectorAll('input[name="cas-filter"]');
    const customFilters = document.querySelectorAll('input[data-custom-filter]');
    const topFilter = document.getElementById('top-filter');
    const ifMinInput = document.getElementById('if-min');

    const applyAutoFilter = () => filterJournals();

    Array.from(jcrFilters).forEach(filter => filter.addEventListener('change', applyAutoFilter));
    Array.from(casFilters).forEach(filter => filter.addEventListener('change', applyAutoFilter));
    Array.from(customFilters).forEach(filter => filter.addEventListener('change', applyAutoFilter));
    if (topFilter) {
      topFilter.addEventListener('change', applyAutoFilter);
    }
    if (ifMinInput) {
      ifMinInput.addEventListener('input', applyAutoFilter);
    }
  }

  // 在显示文信息后调用这个函数
  addFilterEventListeners();

  // 修改批引用按钮的事件监听器
  document.getElementById('cite-selected').addEventListener('click', async function() {
    // 只获取当前可见的选中论文
    const visibleSelectedCheckboxes = document.querySelectorAll('.paper-item:not([style*="display: none"]) .paper-checkbox:checked');
    if (visibleSelectedCheckboxes.length === 0) {
      showToast('请至少选择一篇论文', true);
      return;
    }

    // 批量引用：逐篇读取谷歌学术自带的引用
    showScholarCitations(Array.from(visibleSelectedCheckboxes).map(cb => ({
      cid: cb.closest('.paper-item')?.dataset.cid || '',
      title: decodeURIComponent(cb.dataset.title)
    })));
  });

  // 新增批量获取摘要按钮的事件监听器
  document.getElementById('get-abstracts').addEventListener('click', async function() {
    // 只获取当前可见的选中论文
    const visibleSelectedCheckboxes = document.querySelectorAll('.paper-item:not([style*="display: none"]) .paper-checkbox:checked');
    if (visibleSelectedCheckboxes.length === 0) {
      showToast('请至少选择一篇论文', true);
      return;
    }

    const loadingOverlay = showLoadingOverlay(`正在获取 ${visibleSelectedCheckboxes.length} 篇论文的详情...`);
    try {
      const titles = Array.from(visibleSelectedCheckboxes).map(cb => decodeURIComponent(cb.dataset.title));
      const abstractResults = await getBatchAbstracts(titles);
      displayAbstracts(abstractResults);
    } catch (error) {
      console.error('批量获取摘要时出错:', error);
      showToast(`批量获取论文详情失败：${error.message}`, true);
    } finally {
      loadingOverlay.remove();
    }
  });

  // 新增打开所选论文按钮的事件监听器
  document.getElementById('open-selected').addEventListener('click', function() {
    // 只获取当前可见的选中论文
    const visibleSelectedCheckboxes = document.querySelectorAll('.paper-item:not([style*="display: none"]) .paper-checkbox:checked');
    if (visibleSelectedCheckboxes.length === 0) {
      showToast('请至少选择一篇论文', true);
      return;
    }

    // 获取所选论文的链接
    const paperLinks = [];
    visibleSelectedCheckboxes.forEach(checkbox => {
      const paperItem = checkbox.closest('.paper-item');
      const linkElement = paperItem.querySelector('.paper-title-link');
      if (linkElement && linkElement.href) {
        paperLinks.push(linkElement.href);
      }
    });

    if (paperLinks.length === 0) {
      showToast('所选论文没有可用的链接', true);
      return;
    }

    // 使用模拟Cmd+点击的方式在后台打开新标签页
    paperLinks.forEach((link, index) => {
      setTimeout(() => {
        // 创建一个临时的链接元素
        const tempLink = document.createElement('a');
        tempLink.href = link;
        tempLink.target = '_blank';
        tempLink.rel = 'noopener noreferrer';
        
        // 模拟Cmd+点击事件（在Mac上）或Ctrl+点击事件（在PC上）
        const clickEvent = new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          view: window,
          ctrlKey: navigator.platform.indexOf('Mac') === -1, // PC上使用Ctrl
          metaKey: navigator.platform.indexOf('Mac') !== -1, // Mac上使用Cmd
        });
        
        // 将链接添加到DOM中，触发点击事件，然后移除
        document.body.appendChild(tempLink);
        tempLink.dispatchEvent(clickEvent);
        document.body.removeChild(tempLink);
      }, index * 1000); // 每个链接间隔500毫秒，避免浏览器阻止批量打开
    });

    showToast(`已在新标签页中打开 ${paperLinks.length} 篇论文`);
  });

  // 新增获取批量摘要的函数
  async function getBatchAbstracts(titles) {
    const batchSize = 3; // 修改为3篇文章一批，确保即使少量论文也会进行批处理
    const retryAttempts = 5; // 增加最大重试次数
    const retryDelay = 1500; // 增加重试延迟
    const batchDelay = 2500; // 增加批次间延迟

    // 更新加载提示
    const loadingDiv = document.querySelector('.loading-content');
    const updateProgress = (current, total, status) => {
      if (loadingDiv) {
        loadingDiv.innerHTML = `
          <div class="loading-spinner"></div>
          <div class="gsa-loading-title">正在获取论文详情（${current}/${total}）</div>
          <div class="gsa-loading-sub">${escapeHtml(status)}</div>
        `;
      }
    };

    // 添加延迟函数
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

    // 添加增强版重试机制的请求函数
    async function retryFetch(url, attempts = retryAttempts) {
      for (let i = 0; i < attempts; i++) {
        try {
          // 添加随机延迟，避免同时发送过多请求
          const randomDelay = Math.floor(Math.random() * 500) + 200;
          await delay(randomDelay);

          console.log(`尝试第 ${i+1}/${attempts} 次请求: ${url}`);
          // 此处已有外层重试，apiFetch 不再重复重试，避免请求数叠加
          const response = await apiFetch(url, {}, { retries: 0 });

          if (!response.ok) {
            console.warn(`请求失败，状态码: ${response.status}`);
            throw new Error(`HTTP error! status: ${response.status}`);
          }

          // 成功获取响应
          console.log(`请求成功: ${url}`);
          return response;
        } catch (error) {
          console.error(`请求失败 (尝试 ${i+1}/${attempts}): ${error.message}`);
          if (i === attempts - 1) throw error;

          // 使用指数退避策略，每次重试等待时间增加
          const exponentialDelay = retryDelay * Math.pow(1.5, i);
          console.log(`等待 ${exponentialDelay}ms 后重试...`);
          await delay(exponentialDelay);
        }
      }
    }

    // 修改获取PMID的函数，添加重试机制
    async function getPMIDWithRetry(doi) {
      try {
        const searchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${encodeURIComponent(doi)}&format=json`;
        const response = await retryFetch(searchUrl);
        const data = await response.json();
        return data.esearchresult?.idlist?.[0] || null;
      } catch (error) {
        console.error('通过DOI获取PMID时出错:', error);
        return null;
      }
    }

    // 修改获取摘要的函数，添加重试机制，同时获取期刊信息、发表年份和作者信息
    async function getAbstractWithRetry(pmid) {
      try {
        const fetchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&id=${pmid}&retmode=xml`;
        const response = await retryFetch(fetchUrl);
        const text = await response.text();
        const parser = new DOMParser();
        const xmlDoc = parser.parseFromString(text, "text/xml");

        // 创建结果对象
        const result = {
          abstract: null,
          journal: null,
          year: null,
          authors: null
        };

        // 获取所有摘要部分
        const abstractSections = xmlDoc.querySelectorAll("Abstract AbstractText");
        if (abstractSections.length > 0) {
          let abstractParts = [];

          // 处理结构化摘要
          if (abstractSections.length > 1 || abstractSections[0].getAttribute('Label')) {
            abstractSections.forEach(section => {
              const label = section.getAttribute('Label');
              const content = section.textContent.trim();
              if (label) {
                abstractParts.push(`${label}\n${content}`);
              } else {
                abstractParts.push(content);
              }
            });

            // 如果有 "Abstract" 标签，添加到开头
            if (!abstractParts[0].startsWith('Abstract')) {
              abstractParts.unshift('Abstract');
            }

            result.abstract = abstractParts.join('\n\n');
          }
          // 处理非结构化摘要
          else {
            result.abstract = abstractSections[0].textContent.trim();
          }
        }

        // 获取期刊信息
        const journalElement = xmlDoc.querySelector("Journal Title");
        if (journalElement) {
          result.journal = journalElement.textContent.trim().toUpperCase();
        }

        // 获取发表年份
        const yearElement = xmlDoc.querySelector("PubDate Year");
        if (yearElement) {
          result.year = yearElement.textContent.trim();
        }

        // 获取作者信息
        const authorElements = xmlDoc.querySelectorAll("AuthorList Author");
        if (authorElements.length > 0) {
          const authors = [];
          authorElements.forEach(author => {
            const lastName = author.querySelector("LastName")?.textContent.trim() || '';
            const foreName = author.querySelector("ForeName")?.textContent.trim() || '';
            if (lastName || foreName) {
              authors.push(`${lastName}${lastName && foreName ? ', ' : ''}${foreName}`);
            }
          });
          result.authors = authors.join('; ');
        }

        return result;
      } catch (error) {
        console.error('获取摘要和文章信息时出错:', error);
        return null;
      }
    }

    const results = [];
    // 将文章分批处理
    for (let i = 0; i < titles.length; i += batchSize) {
      const batch = titles.slice(i, i + batchSize);
      updateProgress(i, titles.length, '正在获取文章信息...');

      // 在处理批次前添加延迟，即使是第一批
      if (i === 0) {
        console.log('在开始处理前添加初始化延迟...');
        await delay(1000);
      }

      const batchResults = await Promise.all(batch.map(async (title, titleIndex) => {
        // 每个标题处理前添加小延迟，避免同时请求
        await delay(titleIndex * 300);
        try {
          console.log(`开始处理论文: ${title.substring(0, 50)}...`);
          updateProgress(i + titleIndex, titles.length, `正在处理: ${title.substring(0, 50)}...`);

          // 先获取DOI和PMID
          const [crossrefResult, pubmedResult] = await Promise.allSettled([
            getCrossrefData(title),
            getPubMedData(title)
          ]);

          let doi = null;
          let pmid = null;
          let abstract = null;
          let journal = null;
          let year = null;
          let authors = null;

          // 从Crossref获取DOI和基本信息
          if (crossrefResult.status === 'fulfilled' && crossrefResult.value) {
            console.log(`Crossref 返回数据: ${title.substring(0, 30)}...`);
            doi = crossrefResult.value.DOI;
            // 先保存Crossref的其他数据，作为备用
            journal = crossrefResult.value.Journal?.toUpperCase();
            year = crossrefResult.value.Year;
            authors = crossrefResult.value.Authors;
          } else {
            console.log(`Crossref 未返回数据: ${title.substring(0, 30)}...`);
          }

          // 从PubMed获取PMID和摘要
          if (pubmedResult.status === 'fulfilled' && pubmedResult.value) {
            console.log(`PubMed 返回数据: ${title.substring(0, 30)}...`);
            pmid = pubmedResult.value.PMID;
            // 如果PubMed直接返回了摘要，先保存
            if (pubmedResult.value.Abstract) {
              abstract = pubmedResult.value.Abstract;
              journal = pubmedResult.value.Journal || journal;
              year = pubmedResult.value.Year || year;
              authors = pubmedResult.value.Authors || authors;
            }
          } else {
            console.log(`PubMed 未返回数据: ${title.substring(0, 30)}...`);
          }

          // 如果有DOI但没有PMID，尝试通过DOI获取PMID
          if (doi && !pmid) {
            console.log(`尝试通过DOI获取PMID: ${doi}`);
            pmid = await getPMIDWithRetry(doi);
            if (pmid) {
              console.log(`成功通过DOI获取PMID: ${pmid}`);
            }
          }

          // 如果有PMID但没有摘要，使用PubMed API获取详细信息
          if (pmid && !abstract) {
            console.log(`尝试通过PMID获取详细信息: ${pmid}`);
            const articleInfo = await getAbstractWithRetry(pmid);
            if (articleInfo) {
              console.log(`成功获取PMID详细信息: ${pmid}`);
              abstract = articleInfo.abstract;
              // 仅当之前没有获取到时才替换
              journal = journal || articleInfo.journal;
              year = year || articleInfo.year;
              authors = authors || articleInfo.authors;
            }
          }

          return {
            title,
            doi,
            pmid,
            abstract,
            journal,
            year,
            authors,
            status: abstract ? 'success' : 'no_abstract'
          };
        } catch (error) {
          console.error(`获取文章摘要时出错 (${title}):`, error);
          return {
            title,
            error: error.message,
            status: 'error'
          };
        }
      }));

      results.push(...batchResults);

      // 在处理下一批之前等待，无论是否还有下一批
      // 这确保即使只有一批，也会有足够的延迟来完成所有API调用
      const currentProgress = Math.min(i + batchSize, titles.length);
      updateProgress(currentProgress, titles.length, '处理完成当前批次，等待系统响应...');
      console.log(`批次 ${i/batchSize + 1} 处理完成，等待 ${batchDelay}ms...`);
      await delay(batchDelay);

      // 如果还有下一批，显示相应提示
      if (i + batchSize < titles.length) {
        updateProgress(i + batchSize, titles.length, '准备处理下一批...');
      }
    }

    // 统计处理结果
    const successful = results.filter(r => r.status === 'success').length;
    const failed = results.filter(r => r.status === 'error').length;
    const noAbstract = results.filter(r => r.status === 'no_abstract').length;

    updateProgress(titles.length, titles.length,
      `处理完成！成功: ${successful}, 未找到摘要: ${noAbstract}, 失败: ${failed}`
    );

    return results;
  }

  // 修改显示摘要的函数，添加统计信息
  function displayAbstracts(abstractResults) {
    const successful = abstractResults.filter(r => r.status === 'success').length;
    const failed = abstractResults.filter(r => r.status === 'error').length;
    const noAbstract = abstractResults.filter(r => r.status === 'no_abstract').length;

    const abstractsWindow = document.createElement('div');
    abstractsWindow.className = 'abstracts-window';
    abstractsWindow.setAttribute('data-theme', localStorage.getItem('theme') || 'light');

    const overlay = document.createElement('div');
    overlay.className = 'gsa-overlay';

    const content = `
      <div class="gsa-win-header">
        <div class="gsa-win-title">
          <span class="gsa-eyebrow">谷歌学术助手</span>
          <h2>论文详情</h2>
          <div class="gsa-stat-row">
            <span class="gsa-stat">总计 <b>${abstractResults.length}</b></span>
            <span class="gsa-stat gsa-stat-ok">成功 <b>${successful}</b></span>
            <span class="gsa-stat">未找到摘要 <b>${noAbstract}</b></span>
            <span class="gsa-stat gsa-stat-err">失败 <b>${failed}</b></span>
          </div>
        </div>
        <div class="gsa-win-actions">
          <button id="close-abstracts" class="gsa-icon-btn" title="关闭">×</button>
        </div>
      </div>
      <div class="gsa-toolbar">
        <div class="gsa-toolbar-actions gsa-toolbar-left">
          <button id="copy-all-abstracts" class="gsa-btn gsa-btn-primary">复制全部详情</button>
          <button id="retry-failed" class="gsa-btn gsa-btn-secondary"${failed > 0 ? '' : ' disabled'}>重试失败项 (${failed})</button>
        </div>
        <div class="gsa-toolbar-actions">
          <button id="export-txt" class="gsa-btn gsa-btn-ghost">导出 TXT</button>
          <button id="export-json" class="gsa-btn gsa-btn-ghost">导出 JSON</button>
          <button id="export-csv" class="gsa-btn gsa-btn-ghost">导出 CSV</button>
        </div>
      </div>
      <div class="gsa-abstract-list">
        ${abstractResults.map((result, index) => `
          <article class="gsa-abstract-card${result.error ? ' is-error' : ''}">
            <h3><span class="gsa-abstract-index">${index + 1}</span>${escapeHtml(result.title)}</h3>
            ${result.error ?
              `<p class="gsa-abstract-error">获取失败：${escapeHtml(result.error)}</p>` :
              `<dl class="gsa-abstract-meta">
                ${result.journal ? `<div><dt>期刊</dt><dd>${escapeHtml(result.journal)}</dd></div>` : ''}
                ${result.year ? `<div><dt>年份</dt><dd>${escapeHtml(result.year)}</dd></div>` : ''}
                ${result.authors ? `<div class="gsa-abstract-authors"><dt>作者</dt><dd>${escapeHtml(result.authors)}</dd></div>` : ''}
                ${result.doi ? `<div><dt>DOI</dt><dd>${escapeHtml(result.doi)}</dd></div>` : ''}
                ${result.pmid ? `<div><dt>PMID</dt><dd>${escapeHtml(result.pmid)}</dd></div>` : ''}
              </dl>
              <div class="gsa-abstract-text${result.abstract ? '' : ' is-empty'}">${escapeHtml(result.abstract || '未找到摘要')}</div>`
            }
          </article>
        `).join('')}
      </div>
    `;

    abstractsWindow.innerHTML = content;
    document.body.appendChild(overlay);
    document.body.appendChild(abstractsWindow);
    
    // 关闭按钮事件
    document.getElementById('close-abstracts').onclick = function() {
      overlay.remove();
      abstractsWindow.remove();
    };

    // 复制所有摘要按钮事件
    document.getElementById('copy-all-abstracts').onclick = function() {
      const abstractsText = abstractResults.map((result, index) => {
        return `${index + 1}. ${result.title}\n` +
               `${result.journal ? `期刊: ${result.journal}\n` : ''}` +
               `${result.year ? `发表年份: ${result.year}\n` : ''}` +
               `${result.authors ? `作者: ${result.authors}\n` : ''}` +
               `${result.doi ? `DOI: ${result.doi}\n` : ''}` +
               `${result.pmid ? `PMID: ${result.pmid}\n` : ''}` +
               `摘要:\n${result.abstract || '未找到摘要'}\n\n`;
      }).join('---\n\n');

      navigator.clipboard.writeText(abstractsText).then(() => {
        showToast('已复制全部论文详情');
      }).catch(err => {
        console.error('复制失败:', err);
        showToast('复制失败，请手动复制', true);
      });
    };

    // 导出为TXT按钮事件
    document.getElementById('export-txt').onclick = function() {
      const abstractsText = abstractResults.map((result, index) => {
        return `${index + 1}. ${result.title}\n` +
               `${result.journal ? `期刊: ${result.journal}\n` : ''}` +
               `${result.year ? `发表年份: ${result.year}\n` : ''}` +
               `${result.authors ? `作者: ${result.authors}\n` : ''}` +
               `${result.doi ? `DOI: ${result.doi}\n` : ''}` +
               `${result.pmid ? `PMID: ${result.pmid}\n` : ''}` +
               `摘要:\n${result.abstract || '未找到摘要'}\n\n`;
      }).join('---\n\n');

      // 创建TXT文件并下载
      downloadFile(abstractsText, 'paper_abstracts.txt', 'text/plain');
    };

    // 导出为JSON按钮事件
    document.getElementById('export-json').onclick = function() {
      const jsonData = abstractResults.map(result => {
        // 创建干净的JSON对象，去除错误信息和状态信息
        return {
          title: result.title,
          journal: result.journal || null,
          year: result.year || null,
          authors: result.authors || null,
          doi: result.doi || null,
          pmid: result.pmid || null,
          abstract: result.abstract || null
        };
      });

      // 创建JSON文件并下载
      const jsonString = JSON.stringify(jsonData, null, 2); // 美化格式化
      downloadFile(jsonString, 'paper_abstracts.json', 'application/json');
    };

    // 导出为CSV按钮事件
    document.getElementById('export-csv').onclick = function() {
      // CSV头
      let csvContent = '\uFEFF"Title","Journal","Year","Authors","DOI","PMID","Abstract"\n';

      // 添加每一行数据
      abstractResults.forEach(result => {
        // 处理CSV字段，确保引号和逗号正确处理
        const escapeCsvField = (field) => {
          if (field === null || field === undefined) return '';
          let text = String(field);
          // 以 = + - @ 等开头的内容会被 Excel 当作公式执行，前置单引号使其按文本处理
          if (/^[=+\-@\t\r]/.test(text)) {
            text = `'${text}`;
          }
          // 将字段中的双引号替换为两个双引号，并用双引号包裹整个字段
          return `"${text.replace(/"/g, '""')}"`;
        };

        const row = [
          escapeCsvField(result.title),
          escapeCsvField(result.journal),
          escapeCsvField(result.year),
          escapeCsvField(result.authors),
          escapeCsvField(result.doi),
          escapeCsvField(result.pmid),
          escapeCsvField(result.abstract)
        ].join(',');

        csvContent += row + '\n';
      });

      // 创建CSV文件并下载
      downloadFile(csvContent, 'paper_abstracts.csv', 'text/csv;charset=utf-8');
    };

    // 通用的文件下载函数
    function downloadFile(content, fileName, mimeType) {
      const blob = new Blob([content], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      // 显示下载成功的横幅提示
      showToast(`文件 ${fileName} 已成功下载！`);
    }

    // 重试失败项按钮事件
    if (failed > 0) {
      document.getElementById('retry-failed').onclick = async function() {
        const failedItems = abstractResults.filter(r => r.status === 'error');
        const failedTitles = failedItems.map(item => item.title);

        // 移除当前窗口
        overlay.remove();
        abstractsWindow.remove();

        // 重新获取失败项的摘要
        const loadingOverlay = showLoadingOverlay(`正在重试获取 ${failedTitles.length} 篇失败的论文详情...`);
        try {
          const newResults = await getBatchAbstracts(failedTitles);

          // 更新原结果中的失败项
          newResults.forEach(newResult => {
            const index = abstractResults.findIndex(r => r.title === newResult.title);
            if (index !== -1) {
              abstractResults[index] = newResult;
            }
          });

          // 重新显示结果
          displayAbstracts(abstractResults);
        } catch (error) {
          console.error('重试获取摘要时出错:', error);
          showToast(`重试失败：${error.message}`, true);
        } finally {
          loadingOverlay.remove();
        }
      };
    }

    // 点击遮罩层关闭窗口
    overlay.onclick = function() {
      overlay.remove();
      abstractsWindow.remove();
    };
  }

}


// 关闭结果窗口函数
function closeResultsWindow() {
  const resultsDiv = document.getElementById('extracted-titles');
  if (resultsDiv) {
    resultsDiv.remove();
  }
  console.log('结果窗口已关闭');
}

// 多页提取状态：
// - storage 中的 isExtracting/currentPage/allPapers 跨页面保存；extractionUpdatedAt 用于识别中断残留
// - 每一页只由「新页面加载后的 initialize」或「URL 变化监听」续跑，旧页面点击下一页后不再设定时器
const EXTRACTION_STALE_MS = 3 * 60 * 1000;
let extractionStepRunning = false;
// 已点击“下一页”、正在等待导航；只有这种状态下 URL 变化监听才允许本页继续下一步
let extractionAwaitingNavigation = false;

function storageLocalSet(items) {
  return new Promise(resolve => chrome.storage.local.set(items, resolve));
}

// 判断 storage 中的提取状态是否应续跑；过期的残留状态会被清除
function shouldResumeExtraction(data) {
  if (!data || !data.isExtracting) return false;
  const updatedAt = Number(data.extractionUpdatedAt) || 0;
  if (Date.now() - updatedAt > EXTRACTION_STALE_MS) {
    console.warn('检测到过期的提取状态，已重置。');
    chrome.storage.local.set({ isExtracting: false });
    return false;
  }
  return true;
}

// 开始提取
function startExtraction() {
  if (isExtracting) return;
  isExtracting = true;

  // 添加进度条并初始化
  addProgressBar();
  updateProgressBar(1, maxPages, 0);

  chrome.storage.local.set({
    currentPage: 1,
    allPapers: [],
    isExtracting: true,
    extractionUpdatedAt: Date.now()
  }, () => {
    extractAndNavigate();
  });
}

// 提取当前页并导航到下一页
function extractAndNavigate() {
  if (extractionStepRunning) return;
  extractionStepRunning = true;
  isExtracting = true;

  chrome.storage.local.get(['currentPage', 'allPapers'], async (data) => {
    let allPapers = Array.isArray(data.allPapers) ? data.allPapers : [];
    try {
      const currentPage = Number(data.currentPage) || 1;
      console.log(`开始提取第 ${currentPage} 页`);

      const newPapers = extractTitlesAndJournals();
      // 去重键优先用 Scholar 结果 id，缺失时退回标题
      const paperKey = paper => paper.elid || `title:${(paper.title || '').trim().toLowerCase()}`;
      const existingKeys = new Set(allPapers.map(paperKey));
      const uniqueNewPapers = newPapers.filter(paper => {
        const key = paperKey(paper);
        if (existingKeys.has(key)) return false;
        existingKeys.add(key);
        return true;
      });

      if (uniqueNewPapers.length === 0) {
        console.log('当前页面没有新论文，停止提取。');
        await finalizeExtraction(allPapers);
        return;
      }

      allPapers = allPapers.concat(uniqueNewPapers);
      console.log(`提取到 ${uniqueNewPapers.length} 篇新论文，总计 ${allPapers.length} 篇论文。`);
      updateProgressBar(currentPage, maxPages, allPapers.length);
      displayTitlesWithJournals(allPapers);

      if (currentPage < maxPages) {
        // 先写入下一页页码再点击，避免导航先于写入完成
        await storageLocalSet({
          currentPage: currentPage + 1,
          allPapers,
          isExtracting: true,
          extractionUpdatedAt: Date.now()
        });
        if (nextPage()) {
          // 保持 extractionStepRunning=true，防止旧页面在卸载前被重复触发
          extractionAwaitingNavigation = true;
          return;
        }
      }

      console.log(`达到最大页数限制 (${maxPages} 页) 或没有更多页面可提取。`);
      await finalizeExtraction(allPapers);
    } catch (error) {
      console.error('提取过程中出错:', error);
      showToast('提取过程中出错，已停止提取', true);
      await finalizeExtraction(allPapers);
    }
  });
}

// 完成提取：匹配期刊信息并显示；无论成功与否都清除提取状态
async function finalizeExtraction(allPapers) {
  console.log('开始处理提取到的论文信息。');
  const progressText = document.getElementById('progress-text');
  if (progressText) {
    progressText.textContent = '正在处理...';
  }

  try {
    const papers = Array.isArray(allPapers) ? allPapers : [];
    if (papers.length > 0) {
      const processedPapers = await fetchJournalInfo(papers);
      displayTitlesWithJournals(processedPapers);
    }
  } catch (error) {
    console.error('匹配期刊信息时出错:', error);
    showToast('匹配期刊信息失败，请重试', true);
  } finally {
    isExtracting = false;
    extractionStepRunning = false;
    await storageLocalSet({ isExtracting: false });
    console.log('提取完成，设置 isExtracting 为 false');
    setTimeout(hideProgressBar, 2000);
  }
}

// 定位并点击"下一页"或"Next"按钮
function nextPage() {
  // 使用包含"下一页"或"Next"文本的链接进行定位
  const nextButton = Array.from(document.querySelectorAll('a')).find(a =>
    a.textContent.trim() === '下一页' ||
    a.textContent.trim().toLowerCase() === 'next'
  );

  if (nextButton && !nextButton.classList.contains('gs_btn_disabled')) {
    console.log('找到"下一页"或"Next"按钮，准备点击。');
    nextButton.click();
    return true;
  } else {
    console.log('未找到"下一页"或"Next"按钮，或按钮已禁用。');
    return false;
  }
}

// 添加提取按钮
function addExtractButton() {
  let button = document.getElementById('extract-button');
  if (!button) {
    button = document.createElement('div');
    button.id = 'extract-button';
    button.className = 'gsa-fab gsa-fab-primary';
    button.setAttribute('role', 'button');
    button.title = '提取当前检索结果中的论文信息';

    // 创建图标元素
    const icon = new Image();
    icon.src = chrome.runtime.getURL('icon/icon128.png');
    icon.className = 'gsa-fab-icon';

    // 添加加载错误处理
    icon.onerror = function() {
      console.error('图标加载失败:', this.src);
      this.style.display = 'none';
    };

    // 创建文字元素
    const text = document.createElement('span');
    text.textContent = '提取论文信息';

    // 将图标和文字添加到按钮中
    button.appendChild(icon);
    button.appendChild(text);

    button.addEventListener('click', startExtraction);

    // 将按钮插入到搜索框的左侧靠下位置
    const searchForm = document.querySelector('form[role="search"]');
    if (searchForm) {
      searchForm.style.position = 'relative';
      searchForm.appendChild(button);
    } else {
      // 如果找不到搜索表单，则默认添加到面左下方
      document.body.appendChild(button);
    }
  }
}


// 显示匹配状态
function showMatchingStatus(status, isMatching) {
  let statusDiv = document.getElementById('matching-status');
  if (!statusDiv) {
    const resultsDiv = document.getElementById('extracted-titles');
    if (resultsDiv) {
      statusDiv = document.createElement('div');
      statusDiv.id = 'matching-status';
      statusDiv.className = 'gsa-matching-status';
      resultsDiv.appendChild(statusDiv);
    }
  }
  statusDiv.textContent = status;
  statusDiv.classList.toggle('is-active', Boolean(isMatching));
}

// 添加设置按钮
function addSettingsButton() {
  let button = document.createElement('div');
  button.id = 'settings-button';
  button.className = 'gsa-fab gsa-fab-secondary';
  button.setAttribute('role', 'button');
  button.title = '插件设置';

  const icon = document.createElement('span');
  icon.className = 'gsa-fab-glyph';
  icon.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7Zm7.43-2.53c.04-.32.07-.64.07-.97s-.03-.66-.07-1l2.11-1.63c.19-.15.24-.42.12-.64l-2-3.46a.5.5 0 0 0-.61-.22l-2.49 1a7.3 7.3 0 0 0-1.69-.98l-.38-2.65A.49.49 0 0 0 14 2h-4a.49.49 0 0 0-.49.42l-.38 2.65c-.61.25-1.17.58-1.69.98l-2.49-1a.5.5 0 0 0-.61.22l-2 3.46a.49.49 0 0 0 .12.64L4.57 11c-.04.34-.07.67-.07 1s.03.65.07.97l-2.11 1.66a.49.49 0 0 0-.12.64l2 3.46c.12.22.39.3.61.22l2.49-1.01c.52.4 1.08.73 1.69.98l.38 2.65c.03.24.24.42.49.42h4c.25 0 .46-.18.49-.42l.38-2.65a7.3 7.3 0 0 0 1.69-.98l2.49 1.01c.22.08.49 0 .61-.22l2-3.46a.5.5 0 0 0-.12-.64l-2.11-1.66Z"/></svg>';

  const text = document.createElement('span');
  text.textContent = '设置';

  button.appendChild(icon);
  button.appendChild(text);

  button.addEventListener('click', showSettingsDialog);
  document.body.appendChild(button);
}

// 创建设置对话框
function showSettingsDialog() {
  // 检查是否已存在设置对话框
  if (document.getElementById('settings-dialog')) {
    return;
  }

  const dialog = document.createElement('div');
  dialog.id = 'settings-dialog';
  dialog.setAttribute('data-theme', localStorage.getItem('theme') || 'light');
  dialog.className = 'gsa-dialog';

  const overlay = document.createElement('div');
  overlay.className = 'gsa-overlay';

  // 获取当前设置
  chrome.storage.sync.get({
    maxPages: 10, // 默认值
    defaultSortMethod: 'alphabet-asc', // 默认排序方式
    displayPartitions: DEFAULT_DISPLAY_PARTITIONS
  }, function(items) {
    const partitions = {
      ...DEFAULT_DISPLAY_PARTITIONS,
      ...(items.displayPartitions || {})
    };

    if (getAllCustomPartitions().length === 0) {
      partitions.showCustom = false;
    }

    const getCustomPartitionStatusText = () => {
      const allPartitions = getAllCustomPartitions();
      if (allPartitions.length === 0) {
        return '当前未上传自定义分区。请准备包含“分区”和“期刊”两列的.xlsx文件。';
      }
      const partitionSummaries = allPartitions.map(partition => {
        const journalCount = Object.keys(partition.map).length;
        const valueText = partition.values.join('、') || '无';
        return `${partition.name}（期刊 ${journalCount} 个，分区选项：${valueText}）`;
      });
      const enabledNames = getEnabledCustomPartitions().map(partition => partition.name);
      return `已上传 ${allPartitions.length} 个分区：${partitionSummaries.join('；')}。已启用：${enabledNames.join('、') || '无'}`;
    };

    let customPartitionStatusText = getCustomPartitionStatusText();

    function getPartitionSummaryText(state) {
      const selected = [];
      if (state.showIF) selected.push('影响因子');
      if (state.showJCR) selected.push('JCR分区');
      if (state.showCAS) selected.push('新锐分区');
      if (state.showCustom) {
        const enabledNames = getEnabledCustomPartitions().map(partition => partition.name);
        selected.push(enabledNames.length > 0 ? `自定义分区（${enabledNames.join('、')}）` : '自定义分区');
      }
      if (selected.length === 0) {
        return '当前未启用任何分区信息';
      }
      return `已启用：${selected.join('、')}`;
    }
    dialog.innerHTML = `
      <div class="gsa-win-header">
        <div class="gsa-win-title">
          <span class="gsa-eyebrow">谷歌学术助手</span>
          <h2>设置</h2>
        </div>
        <div class="gsa-win-actions">
          <button id="theme-toggle-settings" class="gsa-icon-btn" title="切换深色/浅色">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" class="moon-icon-settings"><path d="M12 3c.132 0 .263 0 .393 0a7.5 7.5 0 0 0 7.92 12.446a9 9 0 1 1 -8.313 -12.454z"/></svg>
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" class="sun-icon-settings" style="display: none;"><path d="M12 18a6 6 0 1 1 0-12 6 6 0 0 1 0 12zm0-2a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM11 1h2v3h-2V1zm0 19h2v3h-2v-3zM3.515 4.929l1.414-1.414L7.05 5.636 5.636 7.05 3.515 4.93zM16.95 18.364l1.414-1.414 2.121 2.121-1.414 1.414-2.121-2.121zm2.121-14.85l1.414 1.415-2.121 2.121-1.414-1.414 2.121-2.121zM5.636 16.95l1.414 1.414-2.121 2.121-1.414-1.414 2.121-2.121zM23 11v2h-3v-2h3zM4 11v2H1v-2h3z"/></svg>
          </button>
        </div>
      </div>
      <div class="gsa-dialog-body">
        <section class="gsa-settings-section">
          <h3 class="gsa-settings-heading">提取</h3>
          <div class="gsa-setting-row">
            <div class="gsa-setting-text">
              <label for="max-pages-input">提取论文页数</label>
              <small>一次连续提取的检索结果页数，建议 1–50 页</small>
            </div>
            <input type="number" id="max-pages-input" class="gsa-input gsa-input-narrow" value="${items.maxPages}" min="1" max="50">
          </div>
          <div class="gsa-setting-row">
            <div class="gsa-setting-text">
              <label for="default-sort-method">默认排序方式</label>
              <small>提取结果中期刊列表的默认排列顺序</small>
            </div>
            <select id="default-sort-method" class="gsa-select gsa-input-medium">
              <option value="alphabet-asc" ${items.defaultSortMethod === 'alphabet-asc' ? 'selected' : ''}>期刊名 A-Z</option>
              <option value="alphabet-desc" ${items.defaultSortMethod === 'alphabet-desc' ? 'selected' : ''}>期刊名 Z-A</option>
              <option value="count-desc" ${items.defaultSortMethod === 'count-desc' ? 'selected' : ''}>论文数 多→少</option>
              <option value="count-asc" ${items.defaultSortMethod === 'count-asc' ? 'selected' : ''}>论文数 少→多</option>
              <option value="if-desc" ${items.defaultSortMethod === 'if-desc' ? 'selected' : ''}>IF 高→低</option>
              <option value="if-asc" ${items.defaultSortMethod === 'if-asc' ? 'selected' : ''}>IF 低→高</option>
            </select>
          </div>
        </section>
        <section class="gsa-settings-section">
          <h3 class="gsa-settings-heading">分区显示</h3>
          <div class="gsa-setting-row">
            <div class="gsa-setting-text">
              <span class="gsa-setting-label">显示的分区信息</span>
              <div id="partition-selection-summary">${getPartitionSummaryText(partitions)}</div>
              <small>影响提取结果中相应信息和筛选项的显示</small>
            </div>
            <button id="open-partition-settings" class="gsa-btn gsa-btn-secondary gsa-btn-sm">配置</button>
          </div>
          <div style="display: none;">
            <input type="checkbox" id="display-if" ${partitions.showIF ? 'checked' : ''}>
            <input type="checkbox" id="display-jcr" ${partitions.showJCR ? 'checked' : ''}>
            <input type="checkbox" id="display-cas" ${partitions.showCAS ? 'checked' : ''}>
            <input type="checkbox" id="display-custom" ${partitions.showCustom ? 'checked' : ''}>
          </div>
        </section>
        <section class="gsa-settings-section">
          <h3 class="gsa-settings-heading">自定义分区</h3>
          <p class="gsa-help">先填写分区名称，再上传包含“分区”和“期刊”两列的 .xlsx 文件。例如：分区=1，期刊=Nature；分区=2，期刊=Science。</p>
          <div class="gsa-upload-row">
            <input type="text" id="custom-partition-name" class="gsa-input" value="" placeholder="分区名称，例如 ABC分区">
            <label class="gsa-btn gsa-btn-secondary gsa-file-btn">
              选择 .xlsx 文件
              <input type="file" id="custom-partition-upload" accept=".xlsx">
            </label>
          </div>
          <div id="custom-partition-status" class="gsa-status-note">${customPartitionStatusText}</div>
          <div id="custom-partition-list"></div>
        </section>
      </div>
      <div class="gsa-dialog-footer">
        <button id="cancel-settings" class="gsa-btn gsa-btn-secondary">取消</button>
        <button id="save-settings" class="gsa-btn gsa-btn-primary">保存设置</button>
      </div>
    `;

    document.body.appendChild(overlay);
    document.body.appendChild(dialog);
    window.gsaSelect?.enhanceAll(dialog);

    const partitionConfigButton = dialog.querySelector('#open-partition-settings');
    const partitionSummaryElement = dialog.querySelector('#partition-selection-summary');
    const partitionHiddenInputs = {
      if: dialog.querySelector('#display-if'),
      jcr: dialog.querySelector('#display-jcr'),
      cas: dialog.querySelector('#display-cas'),
      custom: dialog.querySelector('#display-custom')
    };
    const customPartitionNameInput = dialog.querySelector('#custom-partition-name');
    const customPartitionUploadInput = dialog.querySelector('#custom-partition-upload');
    const customPartitionStatusElement = dialog.querySelector('#custom-partition-status');
    const customPartitionListElement = dialog.querySelector('#custom-partition-list');

    const renderCustomPartitionStatus = (message) => {
      if (!customPartitionStatusElement) return;
      const baseText = getCustomPartitionStatusText();
      customPartitionStatusElement.textContent = message || baseText;
    };

    const renderCustomPartitionList = () => {
      if (!customPartitionListElement) return;

      const partitionsData = getAllCustomPartitions();
      if (partitionsData.length === 0) {
        customPartitionListElement.innerHTML = '<div class="gsa-empty-note">尚未上传自定义分区</div>';
        if (partitionHiddenInputs.custom) {
          partitionHiddenInputs.custom.checked = false;
          partitionHiddenInputs.custom.disabled = true;
        }
        return;
      }

      if (partitionHiddenInputs.custom) {
        partitionHiddenInputs.custom.disabled = false;
      }

      customPartitionListElement.innerHTML = partitionsData.map(partition => {
        const enabled = enabledCustomPartitionIds.has(partition.id);
        const journalCount = Object.keys(partition.map).length;
        const valuesText = partition.values.join('、') || '无';
        return `
        <div class="custom-partition-item" data-partition-id="${partition.id}">
          <div class="gsa-partition-info">
            <div class="gsa-partition-name">${escapeHtml(partition.name)}</div>
            <div class="gsa-partition-meta">期刊 ${journalCount} 个 · 分区选项：${escapeHtml(valuesText)}</div>
          </div>
          <div class="gsa-partition-actions">
            <label class="gsa-switch-label">
              <input type="checkbox" class="custom-partition-visible" data-partition-id="${partition.id}" ${enabled ? 'checked' : ''}>
              显示
            </label>
            <button type="button" class="custom-partition-remove gsa-btn gsa-btn-danger-ghost gsa-btn-sm" data-partition-id="${partition.id}">删除</button>
          </div>
        </div>`;
      }).join('');

      customPartitionListElement.querySelectorAll('.custom-partition-visible').forEach((input) => {
        input.addEventListener('change', async (event) => {
          const { partitionId } = event.target.dataset;
          const isChecked = event.target.checked;
          try {
            await setCustomPartitionEnabled(partitionId, isChecked);
            if (partitionHiddenInputs.custom && getEnabledCustomPartitions().length === 0) {
              partitionHiddenInputs.custom.checked = false;
            }
            renderCustomPartitionStatus();
            updatePartitionSummary();
          } catch (error) {
            console.error('更新自定义分区显示状态失败:', error);
            showToast(error.message || '更新自定义分区显示状态失败', true);
            event.target.checked = !isChecked;
          }
        });
      });

      customPartitionListElement.querySelectorAll('.custom-partition-remove').forEach((button) => {
        button.addEventListener('click', async (event) => {
          const { partitionId } = event.currentTarget.dataset;
          const partition = customPartitionIndex.get(partitionId);
          const confirmDelete = await gsaConfirm(`确定要删除「${partition ? partition.name : '该分区'}」吗？此操作不可撤销。`, { okText: '删除', danger: true });
          if (!confirmDelete) {
            return;
          }
          try {
            await removeCustomPartition(partitionId);
            if (partitionHiddenInputs.custom && getAllCustomPartitions().length === 0) {
              partitionHiddenInputs.custom.checked = false;
              partitionHiddenInputs.custom.disabled = true;
            }
            renderCustomPartitionStatus();
            renderCustomPartitionList();
            updatePartitionSummary();
            showToast('已删除自定义分区');
          } catch (error) {
            console.error('删除自定义分区失败:', error);
            showToast(error.message || '删除自定义分区失败', true);
          }
        });
      });
    };

    renderCustomPartitionStatus();
    renderCustomPartitionList();

    if (customPartitionUploadInput) {
      customPartitionUploadInput.addEventListener('change', async (event) => {
        const file = event.target.files?.[0];
        if (!file) {
          return;
        }

        const partitionName = customPartitionNameInput?.value.trim();
        if (!partitionName) {
          showToast('请先填写分区名称', true);
          event.target.value = '';
          return;
        }

        try {
          renderCustomPartitionStatus('正在解析上传文件，请稍候...');
          const parsed = await parseCustomPartitionXlsx(file);
          await addOrUpdateCustomPartition(partitionName, parsed);

          if (customPartitionNameInput) {
            customPartitionNameInput.value = '';
          }

          if (partitionHiddenInputs.custom) {
            partitionHiddenInputs.custom.disabled = false;
            partitionHiddenInputs.custom.checked = true;
          }

          renderCustomPartitionStatus();
          renderCustomPartitionList();
          updatePartitionSummary();
          showToast(`已加载自定义分区：${partitionName}`);
        } catch (error) {
          console.error('解析自定义分区失败:', error);
          showToast(error.message || '解析自定义分区失败', true);
          renderCustomPartitionStatus();
        } finally {
          event.target.value = '';
        }
      });
    }

    const closePartitionModals = () => {
      const overlays = document.querySelectorAll('.partition-settings-overlay, .partition-settings-modal');
      overlays.forEach(element => element.remove());
    };

    const buildPartitionStateFromInputs = () => ({
      showIF: partitionHiddenInputs.if?.checked || false,
      showJCR: partitionHiddenInputs.jcr?.checked || false,
      showCAS: partitionHiddenInputs.cas?.checked || false,
      showCustom: partitionHiddenInputs.custom?.checked || false
    });

    const updatePartitionSummary = () => {
      if (partitionSummaryElement) {
        partitionSummaryElement.textContent = getPartitionSummaryText(buildPartitionStateFromInputs());
      }
    };

    const openPartitionSettingsModal = () => {
      closePartitionModals();

      const overlay = document.createElement('div');
      overlay.classList.add('partition-settings-overlay', 'gsa-overlay', 'gsa-overlay-top');

      const modal = document.createElement('div');
      modal.classList.add('partition-settings-modal', 'gsa-dialog', 'gsa-dialog-sm');
      modal.setAttribute('data-theme', localStorage.getItem('theme') || 'light');

      const currentState = buildPartitionStateFromInputs();
      const allCustomPartitionsInModal = getAllCustomPartitions();
      const customPartitionAvailable = allCustomPartitionsInModal.length > 0;
      const enabledCustomCount = getEnabledCustomPartitions().length;
      const customPartitionLabel = customPartitionAvailable
        ? `自定义分区（已启用 ${enabledCustomCount} 个）`
        : '自定义分区（请先上传文件）';

      modal.innerHTML = `
        <div class="gsa-win-header">
          <div class="gsa-win-title"><h2>显示的分区信息</h2></div>
        </div>
        <div class="gsa-option-list">
          <label class="gsa-option-row">
            <input type="checkbox" id="partition-modal-if" ${currentState.showIF ? 'checked' : ''}>
            <span>影响因子</span>
          </label>
          <label class="gsa-option-row">
            <input type="checkbox" id="partition-modal-jcr" ${currentState.showJCR ? 'checked' : ''}>
            <span>JCR 分区</span>
          </label>
          <label class="gsa-option-row">
            <input type="checkbox" id="partition-modal-cas" ${currentState.showCAS ? 'checked' : ''}>
            <span>新锐分区（含 TOP）</span>
          </label>
          <label class="gsa-option-row${customPartitionAvailable ? '' : ' is-disabled'}">
            <input type="checkbox" id="partition-modal-custom" ${currentState.showCustom && customPartitionAvailable ? 'checked' : ''} ${customPartitionAvailable ? '' : 'disabled'}>
            <span>${customPartitionLabel}</span>
          </label>
          ${customPartitionAvailable ? '' : '<small class="gsa-option-hint">上传有效的 .xlsx 文件后即可启用自定义分区显示</small>'}
        </div>
        <p class="gsa-help">保存后将在结果窗口显示或隐藏对应信息，并影响筛选条件。</p>
        <div class="gsa-dialog-footer">
          <button id="partition-modal-cancel" class="gsa-btn gsa-btn-secondary">取消</button>
          <button id="partition-modal-save" class="gsa-btn gsa-btn-primary">确定</button>
        </div>
      `;

      const closeModal = () => {
        closePartitionModals();
      };

      overlay.addEventListener('click', closeModal);
      modal.addEventListener('click', (event) => event.stopPropagation());

      document.body.appendChild(overlay);
      document.body.appendChild(modal);

      const currentTheme = localStorage.getItem('theme') || 'light';
      applyThemeToElement(modal, currentTheme);

      const modalIf = modal.querySelector('#partition-modal-if');
      const modalJcr = modal.querySelector('#partition-modal-jcr');
      const modalCas = modal.querySelector('#partition-modal-cas');
      const modalCustom = modal.querySelector('#partition-modal-custom');

      modal.querySelector('#partition-modal-cancel').addEventListener('click', closeModal);
      modal.querySelector('#partition-modal-save').addEventListener('click', () => {
        if (partitionHiddenInputs.if) partitionHiddenInputs.if.checked = modalIf.checked;
        if (partitionHiddenInputs.jcr) partitionHiddenInputs.jcr.checked = modalJcr.checked;
        if (partitionHiddenInputs.cas) partitionHiddenInputs.cas.checked = modalCas.checked;
        if (partitionHiddenInputs.custom) partitionHiddenInputs.custom.checked = modalCustom && !modalCustom.disabled ? modalCustom.checked : false;
        updatePartitionSummary();
        closeModal();
      });
    };

    if (partitionConfigButton) {
      partitionConfigButton.addEventListener('click', openPartitionSettingsModal);
    }

    updatePartitionSummary();

    // 更新主题图标显示
    function updateSettingsThemeIcons() {
      const currentTheme = localStorage.getItem('theme') || 'light';
      const moonIcon = dialog.querySelector('.moon-icon-settings');
      const sunIcon = dialog.querySelector('.sun-icon-settings');
      
      if (currentTheme === 'dark') {
        moonIcon.style.display = 'none';
        sunIcon.style.display = 'block';
      } else {
        moonIcon.style.display = 'block';
        sunIcon.style.display = 'none';
      }
    }

    // 主题切换函数
    function toggleSettingsTheme() {
      const currentTheme = localStorage.getItem('theme') || 'light';
      const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
      localStorage.setItem('theme', newTheme);
      
      // 更新对话框主题
      dialog.setAttribute('data-theme', newTheme);
      updateSettingsThemeIcons();
      
      // 应用主题样式到对话框
      applyThemeToElement(dialog, newTheme);
      
      // 如果存在论文提取结果窗口，也更新其主题
      const extractedTitles = document.getElementById('extracted-titles');
      if (extractedTitles) {
        extractedTitles.setAttribute('data-theme', newTheme);
        applyThemeToElement(extractedTitles, newTheme);
      }
    }

    // 初始化主题图标
    updateSettingsThemeIcons();
    
    // 应用初始主题
    const currentTheme = localStorage.getItem('theme') || 'light';
    applyThemeToElement(dialog, currentTheme);

    // 主题切换按钮事件
    document.getElementById('theme-toggle-settings').addEventListener('click', toggleSettingsTheme);


    // 添加事件监听器
    document.getElementById('cancel-settings').onclick = function() {
      closePartitionModals();
      overlay.remove();
      dialog.remove();
    };

    document.getElementById('save-settings').onclick = function() {
      const newMaxPages = parseInt(document.getElementById('max-pages-input').value);
      const newDefaultSortMethod = document.getElementById('default-sort-method').value;
      const newDisplayPartitions = {
        showIF: document.getElementById('display-if').checked,
        showJCR: document.getElementById('display-jcr').checked,
        showCAS: document.getElementById('display-cas').checked,
        showCustom: getAllCustomPartitions().length > 0 ? document.getElementById('display-custom').checked : false
      };
      if (newMaxPages >= 1 && newMaxPages <= 50) {
        chrome.storage.sync.set({
          maxPages: newMaxPages,
          defaultSortMethod: newDefaultSortMethod,
          displayPartitions: newDisplayPartitions
        }, function() {
          maxPages = newMaxPages; // 更新当前页面的变量
          displayPartitions = { ...DEFAULT_DISPLAY_PARTITIONS, ...newDisplayPartitions };
          closePartitionModals();
          overlay.remove();
          dialog.remove();
          // 显示保存成功提示
          showToast('设置已保存');
        });
      } else {
        showToast('请输入 1–50 之间的页数', true);
      }
    };

    // 点击遮罩层关闭对话框
    overlay.onclick = function() {
      closePartitionModals();
      overlay.remove();
      dialog.remove();
    };
  });
}

// 添加提示消息功能
function showToast(message, isWarning = false) {
  const toast = document.createElement('div');
  toast.className = `gsa-toast${isWarning ? ' is-warning' : ''}`;
  toast.setAttribute('role', 'status');

  const icon = document.createElement('span');
  icon.className = 'gsa-toast-icon';
  icon.textContent = isWarning ? '!' : '✓';

  const messageText = document.createElement('span');
  messageText.textContent = message;

  toast.appendChild(icon);
  toast.appendChild(messageText);
  document.body.appendChild(toast);

  // 警告/错误信息停留稍久，便于看清
  setTimeout(() => {
    toast.remove();
  }, isWarning ? 3500 : 2000);
}

// 页面内确认框（替代原生 confirm），返回 Promise<boolean>
function gsaConfirm(message, { okText = '确定', cancelText = '取消', danger = false } = {}) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'gsa-confirm-overlay';
    const theme = document.documentElement.getAttribute('data-theme');
    if (theme) overlay.setAttribute('data-theme', theme);

    const box = document.createElement('div');
    box.className = 'gsa-confirm';
    box.setAttribute('role', 'alertdialog');
    box.setAttribute('aria-modal', 'true');

    const icon = document.createElement('img');
    icon.className = 'gsa-confirm-icon';
    icon.alt = '';
    try {
      icon.src = chrome.runtime.getURL('icon/icon64.png');
    } catch (error) {
      icon.hidden = true;
    }

    const text = document.createElement('div');
    text.className = 'gsa-confirm-message';
    text.textContent = message;

    const actions = document.createElement('div');
    actions.className = 'gsa-confirm-actions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'gsa-btn gsa-btn-secondary';
    cancelBtn.textContent = cancelText;
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = `gsa-btn ${danger ? 'gsa-btn-danger' : 'gsa-btn-primary'}`;
    okBtn.textContent = okText;
    actions.appendChild(cancelBtn);
    actions.appendChild(okBtn);

    box.appendChild(icon);
    box.appendChild(text);
    box.appendChild(actions);
    overlay.appendChild(box);

    const finish = (result) => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(result);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(false);
      }
    };
    cancelBtn.addEventListener('click', () => finish(false));
    okBtn.addEventListener('click', () => finish(true));
    overlay.addEventListener('mousedown', (event) => {
      if (event.target === overlay) finish(false);
    });
    document.addEventListener('keydown', onKey, true);

    document.body.appendChild(overlay);
    cancelBtn.focus();
  });
}

// 主题：颜色全部由 content.css 中的 --gsa-* 令牌提供，这里只负责切换 data-theme
function applyThemeToElement(element, theme) {
  const value = theme === 'dark' ? 'dark' : 'light';
  if (element) {
    element.setAttribute('data-theme', value);
  }
  document.documentElement.setAttribute('data-theme', value);
}

// 修改初始化函数，添加设置的加载
async function initialize() {
  // 初始化主题
  const savedTheme = localStorage.getItem('theme') || 'light';
  document.documentElement.setAttribute('data-theme', savedTheme);
  
  await loadCustomPartitionFromStorage();

  // 加载设置
  chrome.storage.sync.get({
    maxPages: 10, // 默认值
    defaultSortMethod: 'alphabet-asc', // 默认排序方式
    displayPartitions: DEFAULT_DISPLAY_PARTITIONS
  }, function(items) {
    maxPages = items.maxPages;
    displayPartitions = {
      ...DEFAULT_DISPLAY_PARTITIONS,
      ...(items.displayPartitions || {})
    };
    if (!hasCustomPartitionData()) {
      displayPartitions.showCustom = false;
    }
  });

  await loadCSVData();
  chrome.storage.local.get(['isExtracting', 'currentPage', 'allPapers', 'extractionUpdatedAt'], (data) => {
    isExtracting = shouldResumeExtraction(data);
    addExtractButton();
    addSettingsButton(); // 添加设置按钮
    addProgressBar(); // 添加进度条
    gsaAddAuthorRoleButton(); // 个人主页作者标注入口
    gsaScheduleMIndexMetric(); // 个人主页 m-index 指标

    if (isExtracting) {
      console.log('检测到正在进行的提取，继续提取。');
      // 如果正在提取，显示进度条
      if (data.currentPage && data.allPapers) {
        updateProgressBar(data.currentPage, maxPages, data.allPapers.length);
      }
      setTimeout(extractAndNavigate, 2000);
    } else {
      // 如果没有正在提取，隐藏进度条
      hideProgressBar();
    }
  });
}

initialize();


// 监听页面变化
let lastUrl = location.href;
new MutationObserver(() => {
  const url = location.href;
  if (url !== lastUrl) {
    console.log('检测到页面URL变化，可能导航到新页面。');
    lastUrl = url;
    setTimeout(() => {
      gsaAddAuthorRoleButton();
      gsaScheduleMIndexMetric();
    }, 500);
    chrome.storage.local.get(['isExtracting', 'extractionUpdatedAt'], (data) => {
      // 仅当本页刚点击过“下一页”且页面未重载（站内导航）时继续；
      // 步骤仍在执行中则不打断，避免两步并发导致重复翻页
      if (extractionAwaitingNavigation && shouldResumeExtraction(data)) {
        console.log('提取正在进行中，继续提取。');
        extractionAwaitingNavigation = false;
        extractionStepRunning = false;
        setTimeout(extractAndNavigate, 2000);
      }
    });
  }
}).observe(document, {subtree: true, childList: true});

// 清除所有筛选器的函数
// 只重置右侧筛选条件（左侧期刊勾选由“全部”管理）；重新筛选由结果窗口内的点击处理器调用局部 filterJournals 完成
function clearAllFilters() {
  // 重置JCR分区筛选
  const jcrFilters = document.querySelectorAll('input[name="jcr-filter"]');
  jcrFilters.forEach(filter => filter.checked = false);

  // 重置新锐分区筛选
  const casFilters = document.querySelectorAll('input[name="cas-filter"]');
  casFilters.forEach(filter => filter.checked = false);

  // 重置自定义分区筛选
  const customFilters = document.querySelectorAll('input[data-custom-filter]');
  customFilters.forEach(filter => filter.checked = false);

  // 重置TOP期刊筛选
  const topFilter = document.getElementById('top-filter');
  if (topFilter) {
    topFilter.checked = false;
  }

  // 重置IF范围
  const ifMinInput = document.getElementById('if-min');
  if (ifMinInput) {
    ifMinInput.value = '';
  }
}


// 修改 getPubMedData 函数
async function getPubMedData(title) {
  try {
    console.log('开始 PubMed 搜索，原始标题:', title);

    // 1. 用标题检索候选（取前 5 条），再按标题相似度挑选，避免取到无关文献
    const cleanedTitle = title.replace(/\u2026/g, ' ').trim();
    const searchParams = new URLSearchParams({
      db: 'pubmed',
      term: `${cleanedTitle.substring(0, 250)}[Title]`,
      retmode: 'json',
      retmax: '5'
    });
    const searchResponse = await apiFetch(`${PUBMED_ESEARCH_URL}?${searchParams.toString()}`);
    if (!searchResponse.ok) {
      throw new Error(`PubMed 搜索请求失败: ${searchResponse.status}`);
    }
    const searchData = await searchResponse.json();
    const ids = searchData?.esearchresult?.idlist || [];
    if (ids.length === 0) {
      console.log('PubMed 未找到匹配文章');
      return null;
    }

    // 2. 获取候选摘要信息并选出标题最相近的一篇
    const detailParams = new URLSearchParams({ db: 'pubmed', id: ids.join(','), retmode: 'json' });
    const detailResponse = await apiFetch(`${PUBMED_ESUMMARY_URL}?${detailParams.toString()}`);
    if (!detailResponse.ok) {
      throw new Error(`PubMed 详情请求失败: ${detailResponse.status}`);
    }
    const detailData = await detailResponse.json();

    let pmid = null;
    let bestScore = 0;
    ids.forEach((id) => {
      const score = titleSimilarity(detailData?.result?.[id]?.title || '', cleanedTitle);
      if (score > bestScore) {
        bestScore = score;
        pmid = id;
      }
    });
    if (!pmid || bestScore < 0.75) {
      console.log('PubMed 候选标题均不匹配，最高相似度:', bestScore);
      return null;
    }

    const article = detailData.result[pmid];

    // 4. 提取所需数据
    const extractedData = {
      Title: article.title || '',
      Authors: article.authors ? article.authors.map(a => a.name).join('; ') : '',
      Year: article.pubdate ? article.pubdate.substring(0, 4) : '',
      Journal: (article.fulljournalname || article.source || '').toUpperCase(),
      Volume: article.volume || '',
      Issue: article.issue || '',
      Pages: article.pages || '',
      DOI: article.elocationid ? article.elocationid.replace('doi: ', '') : '',
      PMID: pmid,
      Abstract: article.abstracttext || ''
    };

    console.log('从 PubMed 提取的数据:', extractedData);

    // 5. 验证数据完整性
    const requiredFields = ['Title', 'Authors', 'Journal'];
    const missingFields = requiredFields.filter(field => !extractedData[field]);

    if (missingFields.length > 0) {
      console.log('缺少必要字段:', missingFields);
      return null;
    }

    return extractedData;

  } catch (error) {
    console.error('从 PubMed 获取数据时出错:', error);
    console.error('错误堆栈:', error.stack);
    return null;
  }
}

// 修改 getCitationInfo 函数
async function getCrossrefData(title) {
  try {
    const encodedTitle = encodeURIComponent(title.trim());
    const url = `https://api.crossref.org/works?query.title=${encodedTitle}&filter=type:journal-article&rows=5`;

    const response = await apiFetch(url);
    if (!response.ok) {
      throw new Error(`Crossref API 响应失败: ${response.status}`);
    }

    const data = await response.json();
    const items = data.message?.items;

    if (!items || items.length === 0) {
      return null;
    }

    // 按标题相似度挑选，避免把检索到的第一条无关文献当作命中
    let article = null;
    let bestScore = 0;
    items.forEach((item) => {
      const score = titleSimilarity(item.title?.[0] || '', title);
      if (score > bestScore) {
        bestScore = score;
        article = item;
      }
    });
    if (!article || bestScore < 0.75) {
      return null;
    }

    const authors = article.author?.map(a => {
      const family = a.family || '';
      const given = a.given || '';
      return `${family}${family && given ? ', ' : ''}${given}`;
    }).join('; ') || '';

    return {
      Title: article.title?.[0] || '',
      Authors: authors,
      Year: article['published-print']?.['date-parts']?.[0]?.[0] ||
            article['published-online']?.['date-parts']?.[0]?.[0] || '',
      Journal: (article['container-title']?.[0]?.replace(/&amp;/g, '&') || '').toUpperCase(),
      Volume: article.volume || '',
      Issue: article.issue || '',
      Pages: article.page || '',
      DOI: article.DOI || ''
    };
  } catch (error) {
    console.error('从 Crossref 获取数据时出错:', error);
    return null;
  }
}

// 新增加载提示函数
function showLoadingOverlay(message) {
  const overlay = document.createElement('div');
  overlay.className = 'loading-overlay';
  overlay.innerHTML = `
    <div class="loading-content">
      <div class="loading-spinner"></div>
      <div>${escapeHtml(message)}</div>
    </div>
  `;
  document.body.appendChild(overlay);
  return overlay;
}


function addProgressBar() {
  let progressContainer = document.getElementById('extraction-progress-container');
  if (!progressContainer) {
    progressContainer = document.createElement('div');
    progressContainer.id = 'extraction-progress-container';
    progressContainer.className = 'gsa-floating-card';
    progressContainer.style.display = 'none';

    progressContainer.innerHTML = `
      <div class="gsa-progress-head">
        <span id="progress-text">提取中…</span>
        <span id="progress-percentage">0%</span>
      </div>
      <div class="gsa-progress-track">
        <div id="progress-bar" style="width: 0%;"></div>
      </div>
      <div class="gsa-progress-details">
        <span id="progress-details">第 0/0 页，共 0 篇论文</span>
      </div>
    `;

    document.body.appendChild(progressContainer);
  }
  return progressContainer;
}

function updateProgressBar(currentPage, maxPages, paperCount) {
  const progressContainer = document.getElementById('extraction-progress-container');
  if (!progressContainer) return;

  const progressBar = document.getElementById('progress-bar');
  const progressPercentage = document.getElementById('progress-percentage');
  const progressDetails = document.getElementById('progress-details');

  // 计算进度百分比
  const percentage = Math.min(Math.round((currentPage / maxPages) * 100), 100);

  // 更新进度条
  progressBar.style.width = `${percentage}%`;
  progressPercentage.textContent = `${percentage}%`;
  progressDetails.textContent = `第 ${currentPage}/${maxPages} 页，共 ${paperCount} 篇论文`;

  // 显示进度条容器
  progressContainer.style.display = 'block';
}

function hideProgressBar() {
  const progressContainer = document.getElementById('extraction-progress-container');
  if (progressContainer) {
    progressContainer.style.display = 'none';
  }
}

// 界面样式见 content.css（由 manifest 注入）

// 监听来自background的消息
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log('[CONTENT] 收到消息:', {
    action: message.action,
    timestamp: new Date().toISOString(),
    sender: sender.id,
    hasResults: message.results ? message.results.length : 'N/A'
  });
  
  try {
    switch (message.action) {
      case "ping":
        console.log('[CONTENT] 响应ping消息');
        sendResponse({ 
          pong: true, 
          timestamp: Date.now(),
          ready: true,
          url: window.location.href
        });
        break;
        
      case "showToast":
        console.log('[CONTENT] 显示Toast:', message.message);
        try {
          showToast(message.message, message.isWarning);
          sendResponse({ success: true });
        } catch (error) {
          console.error('[CONTENT] Toast显示失败:', error);
          sendResponse({ success: false, error: error.message });
        }
        break;
        
      default:
        console.warn('[CONTENT] 未知消息类型:', message.action);
        sendResponse({ success: false, error: 'Unknown action: ' + message.action });
    }
  } catch (error) {
    console.error('[CONTENT] 消息处理异常:', error);
    sendResponse({ success: false, error: '消息处理异常: ' + error.message });
  }
  
  return true; // 保持消息通道开放
});

// 通用文件下载函数
function downloadFile(content, fileName, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// ---------------- 引用：全部使用谷歌学术自带的引用 ----------------
// 数据来源只有谷歌学术本身：引用窗口（output=cite）里的格式文本，以及它提供的 BibTeX / EndNote / RefMan / RefWorks 导出文件。
// 插件不再自行匹配 DOI 或拼装引用。

class ScholarBlockedError extends Error {}

function scholarCiteUrl(cid) {
  return `${location.origin}/scholar?q=info:${encodeURIComponent(cid)}:scholar.google.com/&output=cite&scirp=0&hl=zh-CN`;
}

function scholarRecordUrl(item) {
  return item.cid
    ? `${location.origin}/scholar?q=info:${encodeURIComponent(item.cid)}:scholar.google.com/&hl=zh-CN`
    : `${location.origin}/scholar?q=${encodeURIComponent(`"${item.title}"`)}&hl=zh-CN`;
}

function isScholarBlockedPage(status, text) {
  return status === 429 || status === 403 || /gs_captcha|recaptcha|unusual traffic|异常流量/i.test(text || '');
}

// 读取谷歌学术引用窗口：{ formats: [{ name, text }], exports: [{ name, url }] }
async function fetchScholarCitation(cid) {
  if (!cid) {
    throw new Error('该条目缺少谷歌学术编号');
  }
  const response = await apiFetch(scholarCiteUrl(cid), { credentials: 'include' }, { retries: 0 });
  const html = await response.text();
  if (isScholarBlockedPage(response.status, html)) {
    throw new ScholarBlockedError('谷歌学术要求人机验证');
  }
  if (!response.ok) {
    throw new Error(`谷歌学术返回 ${response.status}`);
  }

  const doc = new DOMParser().parseFromString(html, 'text/html');
  const formats = Array.from(doc.querySelectorAll('tr'))
    .map(tr => ({
      name: (tr.querySelector('th')?.textContent || '').trim(),
      text: (tr.querySelector('.gs_citr') || tr.querySelector('td'))?.textContent.replace(/\s+/g, ' ').trim() || ''
    }))
    .filter(format => format.name && format.text);

  const seen = new Set();
  const exports = Array.from(doc.querySelectorAll('#gs_citi a, a.gs_citi'))
    .map(a => ({ name: a.textContent.trim(), url: new URL(a.getAttribute('href') || '', 'https://scholar.google.com').href }))
    .filter(link => link.name && /^https:\/\/scholar\.(google|googleusercontent)\.com\//.test(link.url) && !seen.has(link.name) && seen.add(link.name));

  if (formats.length === 0 && exports.length === 0) {
    throw new Error('未能读取谷歌学术的引用内容');
  }
  return { formats, exports };
}

// 下载谷歌学术导出文件的文本（经后台请求，导出文件位于 scholar.googleusercontent.com）
async function fetchScholarExportText(url) {
  const reply = await chrome.runtime.sendMessage({ action: 'gsaFetchScholarExport', url });
  if (!reply?.ok) {
    if (isScholarBlockedPage(reply?.status, reply?.text)) {
      throw new ScholarBlockedError('谷歌学术要求人机验证');
    }
    throw new Error(reply?.error || `下载失败（${reply?.status || '未知错误'}）`);
  }
  if (/<html[\s>]/i.test(reply.text) && isScholarBlockedPage(200, reply.text)) {
    throw new ScholarBlockedError('谷歌学术要求人机验证');
  }
  return reply.text;
}

const SCHOLAR_MERGE_FORMATS = [
  { name: 'RefMan', label: 'RIS（RefMan）', ext: 'ris', mime: 'application/x-research-info-systems' },
  { name: 'BibTeX', label: 'BibTeX', ext: 'bib', mime: 'application/x-bibtex' },
  { name: 'EndNote', label: 'EndNote', ext: 'enw', mime: 'application/x-endnote-refer' }
];

function showScholarCitations(items) {
  document.querySelector('.gsa-cite-window')?.remove();
  document.querySelector('.gsa-cite-overlay')?.remove();

  const isSingle = items.length === 1;
  const state = items.map(item => ({ ...item, status: 'pending', data: null, error: '' }));
  let blocked = false;
  let running = false;
  let selectedFormat = '';

  const overlay = document.createElement('div');
  overlay.className = 'gsa-overlay gsa-cite-overlay';
  const win = document.createElement('div');
  win.className = 'abstracts-window gsa-cite-window';
  win.setAttribute('data-theme', localStorage.getItem('theme') || 'light');
  win.innerHTML = `
    <div class="gsa-win-header">
      <div class="gsa-win-title">
        <h2>${isSingle ? '引用' : `引用所选论文（${items.length} 篇）`}</h2>
        <div class="gsa-cite-source">引用内容与导出文件均来自谷歌学术</div>
      </div>
      <div class="gsa-win-actions">
        <button class="gsa-icon-btn gsa-cite-close" title="关闭">×</button>
      </div>
    </div>
    ${isSingle ? '' : `
    <div class="gsa-toolbar gsa-cite-toolbar">
      <div class="gsa-toolbar-actions">
        <span class="gsa-field-label">格式</span>
        <select class="gsa-select gsa-cite-format"></select>
        <button class="gsa-btn gsa-btn-primary gsa-cite-copy-all" disabled>复制全部</button>
      </div>
      <div class="gsa-toolbar-actions">
        <span class="gsa-field-label">导入文献管理软件</span>
        <select class="gsa-select gsa-cite-merge">
          ${SCHOLAR_MERGE_FORMATS.map(f => `<option value="${f.name}">${f.label}</option>`).join('')}
        </select>
        <button class="gsa-btn gsa-btn-secondary gsa-cite-download" disabled>下载合并文件</button>
      </div>
    </div>`}
    <div class="gsa-cite-status"></div>
    <div class="gsa-cite-list"></div>
  `;
  document.body.appendChild(overlay);
  document.body.appendChild(win);

  const listEl = win.querySelector('.gsa-cite-list');
  const statusEl = win.querySelector('.gsa-cite-status');
  const formatSelect = win.querySelector('.gsa-cite-format');
  const close = () => {
    overlay.remove();
    win.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (event) => {
    if (event.key === 'Escape' && !document.querySelector('.gsa-sel-menu')) close();
  };
  document.addEventListener('keydown', onKey, true);
  win.querySelector('.gsa-cite-close').addEventListener('click', close);
  overlay.addEventListener('click', close);

  const copyText = (text, message) => {
    navigator.clipboard.writeText(text).then(() => showToast(message)).catch(() => showToast('复制失败，请手动选择文字复制', true));
  };

  const renderStatus = () => {
    const done = state.filter(s => s.status === 'done').length;
    const failed = state.filter(s => s.status === 'error').length;
    const pending = state.filter(s => s.status === 'pending' || s.status === 'loading').length;
    let text = '';
    if (running) text = `正在从谷歌学术读取引用（${done + failed + 1}/${state.length}）…`;
    else if (blocked) text = `谷歌学术暂时要求人机验证，已停止读取（还有 ${pending} 篇未读取）。请在谷歌学术页面完成验证后点“重试”。`;
    else if (failed) text = `已读取 ${done} 篇，${failed} 篇未能读取。`;
    statusEl.textContent = text;
    statusEl.classList.toggle('is-warning', blocked || failed > 0);
    if (!isSingle) {
      const ready = done > 0 && !running;
      win.querySelector('.gsa-cite-copy-all').disabled = !ready;
      win.querySelector('.gsa-cite-download').disabled = !ready;
    }
  };

  const renderFormatOptions = () => {
    if (!formatSelect) return;
    const names = [];
    state.forEach(s => s.data?.formats.forEach(f => { if (!names.includes(f.name)) names.push(f.name); }));
    if (!names.length || formatSelect.options.length === names.length) return;
    if (!selectedFormat) selectedFormat = names.find(n => /GB\/T/.test(n)) || names[0];
    formatSelect.innerHTML = names.map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
    formatSelect.value = selectedFormat;
  };

  const renderList = () => {
    listEl.innerHTML = '';
    state.forEach((item, index) => {
      const card = document.createElement('article');
      card.className = `gsa-cite-card is-${item.status}`;
      const title = document.createElement('h3');
      title.innerHTML = `${isSingle ? '' : `<span class="gsa-abstract-index">${index + 1}</span>`}<span></span>`;
      title.lastChild.textContent = item.title;
      card.appendChild(title);

      if (item.status === 'pending' || item.status === 'loading') {
        const note = document.createElement('div');
        note.className = 'gsa-cite-note';
        note.textContent = item.status === 'loading' ? '正在读取…' : '等待读取';
        card.appendChild(note);
      } else if (item.status === 'error') {
        const note = document.createElement('div');
        note.className = 'gsa-cite-note is-error';
        note.textContent = `未能读取：${item.error}`;
        const link = document.createElement('a');
        link.href = scholarRecordUrl(item);
        link.target = '_blank';
        link.rel = 'noopener';
        link.textContent = '在谷歌学术中打开';
        note.append(' ', link);
        card.appendChild(note);
      } else {
        const formats = isSingle
          ? item.data.formats
          : item.data.formats.filter(f => f.name === selectedFormat);
        formats.forEach(format => {
          const row = document.createElement('div');
          row.className = 'gsa-cite-row';
          row.innerHTML = '<span class="gsa-cite-format-name"></span><div class="gsa-cite-text"></div><button class="gsa-btn gsa-btn-ghost gsa-btn-sm">复制</button>';
          row.children[0].textContent = format.name;
          row.children[1].textContent = format.text;
          row.children[2].addEventListener('click', () => copyText(format.text, `已复制 ${format.name} 格式`));
          card.appendChild(row);
        });
        if (!isSingle && formats.length === 0) {
          const note = document.createElement('div');
          note.className = 'gsa-cite-note';
          note.textContent = '谷歌学术未提供此格式';
          card.appendChild(note);
        }
        if (item.data.exports.length) {
          const exportsRow = document.createElement('div');
          exportsRow.className = 'gsa-cite-exports';
          exportsRow.innerHTML = '<span class="gsa-cite-format-name">导出</span>';
          item.data.exports.forEach(link => {
            const a = document.createElement('a');
            a.className = 'gsa-btn gsa-btn-secondary gsa-btn-sm';
            a.href = link.url;
            a.target = '_blank';
            a.rel = 'noopener';
            a.textContent = link.name;
            exportsRow.appendChild(a);
          });
          card.appendChild(exportsRow);
        }
      }
      listEl.appendChild(card);
    });
  };

  const renderRetry = () => {
    win.querySelector('.gsa-cite-retry')?.remove();
    if (running || !state.some(s => s.status === 'error' || s.status === 'pending')) return;
    const button = document.createElement('button');
    button.className = 'gsa-btn gsa-btn-secondary gsa-btn-sm gsa-cite-retry';
    button.textContent = '重试未读取的条目';
    button.addEventListener('click', () => {
      state.forEach(s => { if (s.status === 'error') { s.status = 'pending'; s.error = ''; } });
      blocked = false;
      run();
    });
    statusEl.appendChild(button);
  };

  const refresh = () => {
    renderFormatOptions();
    renderList();
    renderStatus();
    renderRetry();
    if (formatSelect) window.gsaSelect?.enhance(formatSelect);
    window.gsaSelect?.enhanceAll(win);
  };

  async function run() {
    running = true;
    for (const item of state) {
      if (!win.isConnected) return;
      if (item.status !== 'pending') continue;
      item.status = 'loading';
      refresh();
      try {
        item.data = await fetchScholarCitation(item.cid);
        item.status = 'done';
      } catch (error) {
        if (error instanceof ScholarBlockedError) {
          item.status = 'pending';
          blocked = true;
          break;
        }
        item.status = 'error';
        item.error = error.message || String(error);
      }
    }
    running = false;
    if (win.isConnected) refresh();
  }

  if (formatSelect) {
    formatSelect.addEventListener('change', () => {
      selectedFormat = formatSelect.value;
      renderList();
    });
    win.querySelector('.gsa-cite-copy-all').addEventListener('click', () => {
      const lines = state
        .filter(s => s.status === 'done')
        .map(s => s.data.formats.find(f => f.name === selectedFormat)?.text)
        .filter(Boolean);
      const skipped = state.length - lines.length;
      copyText(lines.join('\n'), `已复制 ${lines.length} 条 ${selectedFormat} 引用${skipped ? `（${skipped} 篇未包含）` : ''}`);
    });
    win.querySelector('.gsa-cite-download').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      const format = SCHOLAR_MERGE_FORMATS.find(f => f.name === win.querySelector('.gsa-cite-merge').value) || SCHOLAR_MERGE_FORMATS[0];
      const targets = state.filter(s => s.status === 'done');
      const parts = [];
      let missing = 0;
      button.disabled = true;
      try {
        for (let i = 0; i < targets.length; i++) {
          button.textContent = `下载中 ${i + 1}/${targets.length}…`;
          const link = targets[i].data.exports.find(e => e.name === format.name);
          if (!link) { missing++; continue; }
          parts.push((await fetchScholarExportText(link.url)).replace(/\r\n/g, '\n').trim());
        }
      } catch (error) {
        showToast(error instanceof ScholarBlockedError
          ? `谷歌学术要求人机验证，已下载 ${parts.length} 篇；请完成验证后再试`
          : `下载失败：${error.message}`, true);
      } finally {
        button.disabled = false;
        button.textContent = '下载合并文件';
      }
      if (parts.length) {
        const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
        downloadFile(parts.join('\n\n') + '\n', `scholar_citations_${stamp}.${format.ext}`, format.mime);
        const notIncluded = state.length - parts.length;
        showToast(`已下载 ${parts.length} 篇（谷歌学术 ${format.label}）${notIncluded ? `，${notIncluded} 篇未包含` : ''}`, notIncluded > 0);
      } else if (missing) {
        showToast(`谷歌学术未提供 ${format.label} 导出`, true);
      }
    });
  }

  refresh();
  run();
}
