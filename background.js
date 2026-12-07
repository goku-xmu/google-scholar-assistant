// 后台 service worker：
// 1. 按需向页面注入较大的第三方库（xlsx），避免每个谷歌学术页面都加载
// 2. 代页面下载谷歌学术的引用导出文件（位于 scholar.googleusercontent.com，页面脚本直接请求会被跨域拦截）
const SCHOLAR_EXPORT_HOSTS = new Set(['scholar.googleusercontent.com', 'scholar.google.com']);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.tab?.id === undefined) {
    return false;
  }

  if (message?.action === 'gsaLoadXlsx') {
    // 默认注入到扩展的隔离环境（与 content.js 相同），注入后 content.js 可直接使用全局 XLSX
    chrome.scripting.executeScript({
      target: { tabId: sender.tab.id, frameIds: [sender.frameId ?? 0] },
      files: ['libs/xlsx.full.min.js']
    }).then(() => {
      sendResponse({ ok: true });
    }).catch((error) => {
      sendResponse({ ok: false, error: error?.message || String(error) });
    });
    return true; // 异步 sendResponse
  }

  if (message?.action === 'gsaFetchScholarExport') {
    let url;
    try {
      url = new URL(message.url);
    } catch (error) {
      sendResponse({ ok: false, error: '链接无效' });
      return false;
    }
    if (url.protocol !== 'https:' || !SCHOLAR_EXPORT_HOSTS.has(url.hostname)) {
      sendResponse({ ok: false, error: '只允许下载谷歌学术的导出文件' });
      return false;
    }
    fetch(url.href, { credentials: 'include' })
      .then(async (response) => {
        const text = await response.text();
        sendResponse({ ok: response.ok, status: response.status, text });
      })
      .catch((error) => {
        sendResponse({ ok: false, error: error?.message || String(error) });
      });
    return true;
  }

  return false;
});
