/* 后台：负责入口跳转 + 给图片请求补上 Referer */

const MANAGER_PATH = 'manager.html';
const MENU_ID = 'hb-open-manager';
const REFERER_RULE_ID = 1;

function managerUrl(srcUrl) {
  const base = chrome.runtime.getURL(MANAGER_PATH);
  return srcUrl ? base + '?src=' + encodeURIComponent(srcUrl) : base;
}

async function openManager(srcUrl) {
  const base = chrome.runtime.getURL(MANAGER_PATH);
  try {
    const tabs = await chrome.tabs.query({});
    const existing = tabs.find((t) => t.url && t.url.indexOf(base) === 0);
    if (existing) {
      await chrome.tabs.update(existing.id, { url: managerUrl(srcUrl), active: true });
      if (existing.windowId != null) {
        await chrome.windows.update(existing.windowId, { focused: true });
      }
      return;
    }
  } catch (e) {
    /* 查询失败就直接开新标签 */
  }
  await chrome.tabs.create({ url: managerUrl(srcUrl) });
}

/**
 * Hitomi 的图床**强制校验 Referer**：不带 Referer 时，图片地址一律返回 404
 * （实测同一个 avif 地址：无 Referer → 404；带 Referer → 200/206）。
 * 扩展页面发起的 fetch 不会自动带 Referer，所以必须用规则补上——
 * 这也是「所有图片都 404 / 所有候选模板都不可用」的唯一成因。
 *
 * 用动态规则去改，而不是写死在 manifest 里——万一某个 Chrome 版本不允许改这个头，
 * 这里只会静默失败，不影响扩展加载和其余功能。
 * 返回是否装上了，面板会据此给提示。
 */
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
            requestDomains: ['hitomi.la', 'gold-usergeneratedcontent.net'],
            resourceTypes: ['xmlhttprequest', 'image', 'media', 'other']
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

// SW 每次被唤醒都补一次：动态规则虽然会持久化，但重载扩展 / 清配置后可能丢。
// 这一步不能只挂在 onInstalled 上——那个事件在「刷新扩展」时并不总会触发。
setupRefererRule();

chrome.action.onClicked.addListener((tab) => {
  const url = tab && tab.url && /hitomi\.la/i.test(tab.url) ? tab.url : '';
  openManager(url);
});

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
  setupRefererRule();
});

chrome.runtime.onStartup.addListener(setupRefererRule);

chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId !== MENU_ID) return;
  openManager(info.linkUrl || info.pageUrl || '');
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'hb-open') {
    openManager(msg.url || (sender.tab ? sender.tab.url : '') || '');
    sendResponse({ ok: true });
    return false;
  }
  // 面板打开时会主动确认一次：Referer 规则没装上，图片会全部 404
  if (msg && msg.type === 'hb-ensure-referer') {
    setupRefererRule().then((ok) => sendResponse({ ok: ok }));
    return true; // 异步回复
  }
  return false;
});
