/* 后台：负责入口跳转 + 给图片请求补上 Referer */

const MANAGER_PATH = 'manager.html';
const MENU_ID = 'hb-open-manager';
const REFERER_RULE_ID = 1;

function managerUrl(srcUrl) {
  const base = chrome.runtime.getURL(MANAGER_PATH);
  return srcUrl ? base + '?src=' + encodeURIComponent(srcUrl) : base;
}

function sourceUrl(raw) {
  try {
    const u = new URL(raw);
    if (/^https?:$/.test(u.protocol) && !u.username && !u.password && /(^|\.)hitomi\.la$/i.test(u.hostname)) return u.href;
  } catch { /* 非网页标签 */ }
  return '';
}

async function openManager(raw) {
  const srcUrl = sourceUrl(raw);
  // 让面板返回自己的标签 ID，避免读取所有标签的网址或重载下载队列。
  try {
    const tab = await chrome.runtime.sendMessage({ type: 'hb-source', url: srcUrl });
    if (tab?.id != null) {
      await chrome.tabs.update(tab.id, { active: true });
      if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
      return;
    }
  } catch { /* 还没有面板，或者标签已关闭 */ }
  await chrome.tabs.create({ url: managerUrl(srcUrl) });
}

// 只修改由本扩展发起的请求，避免影响用户在其他标签页中的浏览。
async function setupRefererRule() {
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [REFERER_RULE_ID],
      addRules: [
        {
          id: REFERER_RULE_ID,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [{ header: 'Referer', operation: 'set', value: 'https://hitomi.la/' }]
          },
          condition: {
            initiatorDomains: [chrome.runtime.id],
            requestDomains: ['hitomi.la', 'gold-usergeneratedcontent.net'],
            resourceTypes: ['xmlhttprequest']
          }
        }
      ]
    });
    return true;
  } catch (e) {
    console.warn('[Hitomi] 未能设置 Referer 规则，图床会返回 404：', e && e.message);
    return false;
  }
}

const refererReady = setupRefererRule();

chrome.action.onClicked.addListener((tab) => openManager(tab?.url));

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create(
    {
      id: MENU_ID,
      title: '用 Hitomi 批量下载器打开',
      contexts: ['page', 'link', 'selection'],
      documentUrlPatterns: ['*://*.hitomi.la/*']
    },
    () => void chrome.runtime.lastError
  );
});

chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId !== MENU_ID) return;
  openManager(sourceUrl(info.linkUrl) || info.pageUrl);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'hb-open') {
    openManager(msg.url || (sender.tab ? sender.tab.url : '') || '');
    sendResponse({ ok: true });
    return false;
  }
  // 面板打开时会主动确认一次：Referer 规则没装上，图片会全部 404
  if (msg && msg.type === 'hb-ensure-referer') {
    refererReady.then((ok) => ok || setupRefererRule()).then((ok) => sendResponse({ ok }));
    return true; // 异步回复
  }
  return false;
});
