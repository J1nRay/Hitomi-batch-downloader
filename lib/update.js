(function () {
  'use strict';

  const source = 'https://raw.githubusercontent.com/J1nRay/Hitomi-batch-downloader/main/manifest.json';

  function parts(version) {
    if (typeof version !== 'string' || !/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){0,3}$/.test(version)) {
      throw new Error('版本号格式无效');
    }
    const values = version.split('.').map(Number);
    if (!values.some(Boolean) || values.some((v) => v > 65535)) throw new Error('版本号超出范围');
    return values;
  }

  window.HB.checkUpdate = async function (local) {
    const current = parts(local.version);
    const response = await fetch(source, {
      credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error('GitHub 返回 HTTP ' + response.status);
    const remote = await response.json();
    if (remote?.manifest_version !== 3 || remote.name !== local.name || remote.background?.service_worker !== 'sw.js') {
      throw new Error('GitHub 返回的扩展信息不匹配');
    }
    const latest = parts(remote.version);
    for (let i = 0; i < 4; i++) {
      const diff = (latest[i] || 0) - (current[i] || 0);
      if (diff) return { version: remote.version, newer: diff > 0 };
    }
    return { version: remote.version, newer: false };
  };
})();
