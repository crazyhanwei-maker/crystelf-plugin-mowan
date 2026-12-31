import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEGACY_IMAGE_MONITOR_PROMPTS, isLegacyImageMonitorPrompt } from './imageMonitorLegacyPrompt.js';

const repoConfigDir = fileURLToPath(new URL('../../config', import.meta.url));

test('旧版默认图片监控提示词在配置初始化时自动升级，自定义提示词保持不变', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-image-monitor-prompt-'));
  const previousDataDir = process.env.CRYSTELF_DATA_DIR;
  process.env.CRYSTELF_DATA_DIR = dir;
  const runtimePath = path.join(dir, 'imageMonitor.json');
  const defaults = JSON.parse(fs.readFileSync(path.join(repoConfigDir, 'imageMonitor.json'), 'utf8'));
  fs.writeFileSync(runtimePath, JSON.stringify({ prompt: LEGACY_IMAGE_MONITOR_PROMPTS[0], enabled: false }), 'utf8');
  const { default: configControl } = await import('./configControl.js');
  try {
    for (const legacyPrompt of LEGACY_IMAGE_MONITOR_PROMPTS) {
      fs.writeFileSync(runtimePath, JSON.stringify({ prompt: legacyPrompt, enabled: false }), 'utf8');
      await configControl.init();
      const upgraded = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
      assert.equal(upgraded.prompt, defaults.prompt);
      assert.notEqual(upgraded.prompt, legacyPrompt);
      assert.equal(upgraded.enabled, false);
      assert.equal(isLegacyImageMonitorPrompt(legacyPrompt), true);
    }

    // 用户自行修改过的提示词不在迁移范围内。
    fs.writeFileSync(
      runtimePath,
      JSON.stringify({ prompt: '我的自定义提示词', enabled: true }),
      'utf8',
    );
    await configControl.init();
    const custom = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
    assert.equal(custom.prompt, '我的自定义提示词');

    assert.equal(isLegacyImageMonitorPrompt('自定义提示词'), false);
  } finally {
    configControl.closeWatchers?.();
    if (previousDataDir === undefined) delete process.env.CRYSTELF_DATA_DIR;
    else process.env.CRYSTELF_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
