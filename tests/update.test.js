const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const manifest = require('../manifest.json');
global.window = global;
require('../lib/zip');
require('../lib/update');

test('更新检查仅请求固定仓库清单，按数字比较版本且不降级', async (t) => {
  const remote = { ...manifest };
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(url, 'https://raw.githubusercontent.com/J1nRay/Hitomi-batch-downloader/main/manifest.json');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'error');
    return Response.json(remote);
  });
  const local = { ...manifest, version: '1.2.9' };
  for (const [version, newer] of [['1.2.9', false], ['1.2.9.0', false], ['1.2.9.1', true], ['1.2.10', true],
    ['1.10', true], ['2', true], ['1.1.65535', false]]) {
    remote.version = version;
    assert.deepEqual(await HB.checkUpdate(local), { version, newer });
  }
  for (const version of ['1.002', '0', '1.2.3.4.5', '1.65536', '2-beta', 3]) {
    remote.version = version;
    await assert.rejects(HB.checkUpdate(local), /版本号/);
  }
  remote.name = '其他扩展';
  await assert.rejects(HB.checkUpdate(local), /不匹配/);
});

test('GitHub 出错时不能误报已是最新', async (t) => {
  t.mock.method(global, 'fetch', async () => new Response('', { status: 503 }));
  await assert.rejects(HB.checkUpdate(manifest), /503/);
});

test('Windows 更新工具在独立副本上验证取消、备份、回滚和覆盖', { skip: process.platform !== 'win32' }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'HitomiUpdate-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const target = path.join(temp, '测试 安装');
  fs.mkdirSync(target);
  const files = ['content.js', 'sw.js', 'manager.html', 'manager.css', 'manager.js',
    ...['lib', 'icons'].flatMap((dir) => fs.readdirSync(path.join(__dirname, '..', dir)).map((name) => dir + '/' + name))];
  const zip = new HB.ZipWriter();
  const prefix = 'Hitomi-batch-downloader-main/';
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
    fs.writeFileSync(path.join(target, file), 'old');
    zip.add(prefix + file, fs.readFileSync(path.join(__dirname, '..', file)));
  }
  zip.add(prefix + 'manifest.json', Buffer.from(JSON.stringify({ ...manifest, version: '2.0.0' })));
  zip.add(prefix + 'update.ps1', Buffer.from('never install from archive'));
  fs.writeFileSync(path.join(target, 'update.ps1'), 'local helper');
  fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify({ ...manifest, version: '1.2.3' }));
  fs.writeFileSync(path.join(temp, 'update.zip'), Buffer.from(await zip.finish().arrayBuffer()));
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
    . .\update.ps1
    $root = $env:HB_TEST_ROOT
    $zip = [IO.Compression.ZipArchive]::new([IO.File]::OpenRead($env:HB_TEST_ZIP))
    function Read-Host { return $answer }
    $answer = 'N'
    Install-PluginUpdate $root $zip
    if ((Get-Content -LiteralPath "$root/content.js") -ne 'old') { throw 'changed after cancel' }
    $answer = 'Y'
    $lock = [IO.File]::Open("$root/manager.js", 'Open', 'Read', 'Read')
    try {
      Install-PluginUpdate $root $zip
      throw 'expected lock failure'
    } catch {
      if ($_.Exception.Message -eq 'expected lock failure') { throw }
      if ((Get-Content -LiteralPath "$root/content.js") -ne 'old') { throw 'rollback failed' }
    } finally { $lock.Dispose() }
    Install-PluginUpdate $root $zip
    Install-PluginUpdate $root $zip
    $zip.Dispose()
  `], { cwd: path.join(__dirname, '..'), env: { ...process.env, HB_TEST_ROOT: target, HB_TEST_ZIP: path.join(temp, 'update.zip') } });
  assert.equal(result.status, 0, result.stdout.toString() + result.stderr.toString());
  const backups = fs.readdirSync(temp).filter((n) => n.includes('.backup-'));
  assert.equal(backups.length, 2);
  for (const name of backups) assert.equal(fs.readFileSync(path.join(temp, name, 'content.js'), 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(target, 'update.ps1'), 'utf8'), 'local helper');
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'))).version, '2.0.0');
  for (const file of files) assert.deepEqual(fs.readFileSync(path.join(target, file)), fs.readFileSync(path.join(__dirname, '..', file)));
});
