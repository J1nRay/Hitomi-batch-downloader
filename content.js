/* 在 Hitomi 页面右下角放一个入口按钮，点一下直接带着当前地址打开下载面板 */
(function () {
  'use strict';

  if (window.top !== window) return;
  if (!/(^|\.)hitomi\.la$/i.test(location.hostname)) return;
  if (document.getElementById('hb-fab')) return;

  const style = document.createElement('style');
  style.textContent = `
    #hb-fab {
      position: fixed;
      right: 22px;
      bottom: 22px;
      z-index: 2147483000;
      display: flex;
      align-items: center;
      gap: 7px;
      height: 40px;
      padding: 0 16px 0 12px;
      border: none;
      border-radius: 20px;
      background: linear-gradient(135deg, #f7709a, #e0306b);
      color: #fff;
      font: 600 13px/1 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
      cursor: pointer;
      box-shadow: 0 6px 20px rgba(224, 48, 107, 0.4);
      transition: transform .15s ease, box-shadow .15s ease, opacity .15s ease;
      opacity: .92;
    }
    #hb-fab:hover {
      transform: translateY(-2px);
      opacity: 1;
      box-shadow: 0 10px 26px rgba(224, 48, 107, 0.5);
    }
    #hb-fab svg { width: 16px; height: 16px; display: block; }
  `;
  (document.head || document.documentElement).appendChild(style);

  const btn = document.createElement('button');
  btn.id = 'hb-fab';
  btn.type = 'button';
  btn.title = '抓取本页所有作品并批量打包下载';
  btn.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/>' +
    '<path d="M4 20h16"/></svg><span>批量下载</span>';

  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      chrome.runtime.sendMessage({ type: 'hb-open', url: location.href });
    } catch (err) {
      /* 扩展被重载后旧 content script 会失效，忽略 */
    }
  });

  document.documentElement.appendChild(btn);
})();
