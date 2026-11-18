import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildOpenCodeConfig, buildBundledOpenCodeEnvironment } from './bundledOpenCodeRuntime.js';

const aiConfig = {
  baseApi: 'https://main.example.com/v1',
  apiKey: 'main-key',
  apiProtocol: 'openai',
  modelType: 'main-model',
};

test('OpenCode 配置可以携带项目规则文件', () => {
  const config = buildOpenCodeConfig(aiConfig, 'main-model', {
    instructions: ['/tmp/project-rules.md'],
  });
  assert.deepEqual(config.instructions, ['/tmp/project-rules.md']);
});

test('OpenCode 运行时把项目规则写入私有目录并加入 config.instructions', () => {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-project-rules-'));
  try {
    const runtime = buildBundledOpenCodeEnvironment({
      runtimeRoot,
      aiConfig,
      model: 'main-model',
      projectInstructions: 'PROJECT_RULE_FOR_TEST',
    });
    const config = JSON.parse(runtime.env.OPENCODE_CONFIG_CONTENT);
    assert.equal(config.instructions.length, 1);
    const rulesPath = config.instructions[0];
    assert.ok(rulesPath.startsWith(runtimeRoot) || rulesPath.startsWith(path.dirname(runtimeRoot)));
    assert.match(fs.readFileSync(rulesPath, 'utf8'), /PROJECT_RULE_FOR_TEST/);
  } finally {
    fs.rmSync(runtimeRoot, { recursive: true, force: true });
  }
});
