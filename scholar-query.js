/* =========================================================
   谷歌学术检索式：解析与生成（纯函数，popup 使用；可在 node 中单独测试）

   谷歌学术的规则（与"从左到右依次组合"的直觉不同）：
   - 括号不起分组作用；
   - OR 比空格（即 AND）先结合：A B OR C = A 且（B 或 C）；
   - 排除写作 -词、-"短语"、-author:"姓名"。
   因此任何检索式都可以读成：若干"组"相"且"，每组内若干项相"或"，再加若干"不含"项。
   检索框里的文字始终是唯一来源：添加/删除条件时先解析成这个结构，再按规范格式写回。
   ========================================================= */
(function (root) {
  const FIELDS = ['author', 'intitle', 'allintitle', 'source'];
  const FIELD_LABELS = { author: '作者', intitle: '标题含', allintitle: '标题含', source: '期刊' };

  // 去掉会破坏语法的字符：双引号、括号；合并空白
  function cleanValue(value) {
    return String(value || '').replace(/["“”()]/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function termText(term) {
    const value = term.quoted || /\s/.test(term.value) ? `"${term.value}"` : term.value;
    return term.field ? `${term.field}:${value}` : value;
  }

  // 文本 → { groups: Term[][], negatives: Term[] }；Term = { field, value, quoted }
  function parse(text) {
    const groups = [];
    const negatives = [];
    const pattern = /-\(|\(|\)|\||(-?)(?:([A-Za-z]+):)?(?:"([^"]*)"?|([^\s()"|]+))/g;
    let pendingOr = false;
    let negateNext = false; // 兼容旧格式 -( ... )
    let match;
    while ((match = pattern.exec(String(text || '')))) {
      const token = match[0];
      if (token === '-(') {
        negateNext = true;
        continue;
      }
      if (token === '(' || token === ')') continue;
      if (token === '|') {
        pendingOr = true; // 竖线即 OR，两侧可不留空格
        continue;
      }

      const [, minus, rawField, quotedValue, plainValue] = match;
      let field = rawField ? rawField.toLowerCase() : '';
      let value = quotedValue !== undefined ? quotedValue : plainValue;
      let quoted = quotedValue !== undefined;

      if (!field && !quoted && !minus) {
        if (value === 'OR' || value === '|') {
          pendingOr = true;
          continue;
        }
        if (value === 'AND' || value === '&') continue; // 空格本身就是 AND
      }
      if (rawField && !FIELDS.includes(field)) {
        // 不认识的前缀（如 http:）按普通词处理
        value = `${rawField}:${value}`;
        field = '';
      }
      value = cleanValue(value);
      if (!value) continue;

      const term = { field, value, quoted };
      if (minus || negateNext) {
        negatives.push(term);
      } else if (pendingOr && groups.length) {
        groups[groups.length - 1].push(term);
      } else {
        groups.push([term]);
      }
      pendingOr = false;
      negateNext = false;
    }
    return { groups, negatives };
  }

  function serialize(parsed) {
    const parts = parsed.groups
      .filter(group => group.length)
      .map(group => group.map(termText).join(' OR '));
    parsed.negatives.forEach(term => parts.push(`-${termText(term)}`));
    return parts.join(' ');
  }

  // 由输入框内容生成要添加的项。mode: words 关键词（各词都出现）| phrase 精确短语 | author | intitle | source
  function makeTerms(mode, rawValue) {
    const value = cleanValue(rawValue);
    if (!value) return [];
    if (mode === 'words') {
      return value.split(' ').filter(Boolean).map(word => ({ field: '', value: word, quoted: false }));
    }
    if (mode === 'author' || mode === 'intitle' || mode === 'source') {
      return [{ field: mode, value, quoted: true }];
    }
    return [{ field: '', value, quoted: true }];
  }

  // 按操作符把新项并入检索式，返回 { text, warning? } 或 { error }
  // warning：OR 前面是若干个单独的关键词时，OR 只会与最后一个词组合（谷歌学术规则），需提醒用户
  function addTerms(text, terms, operator) {
    if (!terms.length) return { error: '请输入检索词' };
    const parsed = parse(text);
    if (operator === 'NOT') {
      parsed.negatives.push(...terms);
    } else if (operator === 'OR') {
      if (terms.length > 1) {
        return { error: '“关键词”里有多个词时无法整体用 OR 连接。请改选“精确短语”，或一次只输入一个词。' };
      }
      const isPlainWord = group => group.length === 1 && !group[0].field && !group[0].quoted;
      const count = parsed.groups.length;
      let warning = null;
      if (count >= 2 && isPlainWord(parsed.groups[count - 1]) && isPlainWord(parsed.groups[count - 2])) {
        let start = count - 1;
        while (start > 0 && isPlainWord(parsed.groups[start - 1])) start -= 1;
        warning = {
          lastWord: parsed.groups[count - 1][0].value,
          words: parsed.groups.slice(start).map(group => group[0].value).join(' ')
        };
      }
      if (parsed.groups.length) {
        parsed.groups[parsed.groups.length - 1].push(terms[0]);
        return { text: serialize(parsed), warning };
      } else {
        parsed.groups.push([terms[0]]);
      }
    } else {
      terms.forEach(term => parsed.groups.push([term]));
    }
    return { text: serialize(parsed) };
  }

  // 删除某一项：kind 为 group（groupIndex, termIndex）或 negative（termIndex）
  function removeTerm(text, kind, groupIndex, termIndex) {
    const parsed = parse(text);
    if (kind === 'negative') {
      parsed.negatives.splice(termIndex, 1);
    } else if (parsed.groups[groupIndex]) {
      parsed.groups[groupIndex].splice(termIndex, 1);
      if (!parsed.groups[groupIndex].length) parsed.groups.splice(groupIndex, 1);
    }
    return serialize(parsed);
  }

  function termLabel(term) {
    const value = term.quoted ? `“${term.value}”` : term.value;
    return term.field ? `${FIELD_LABELS[term.field] || term.field} ${value}` : value;
  }

  const api = { parse, serialize, makeTerms, addTerms, removeTerm, termLabel, termText, cleanValue };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ScholarQuery = api;
})(typeof window !== 'undefined' ? window : globalThis);
