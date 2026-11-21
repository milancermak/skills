import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
test('portable bundle metadata validates against unmodified official Agent Plugins schemas', () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  for (const filename of ['plugin', 'mcp']) {
    const schema = JSON.parse(readFileSync(join(root, 'tests', 'contracts', 'agent-plugins-1.0.0', `${filename}.schema.json`), 'utf8'));
    const data = JSON.parse(readFileSync(join(root, `${filename}.json`), 'utf8'));
    const validate = ajv.compile(schema);
    assert.equal(validate(data), true, JSON.stringify(validate.errors));
  }
  const manifest = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8'));
  assert.equal(existsSync(resolve(root, manifest.extensions['com.openai'].onboardingSkill)), true);
  const mcp = JSON.parse(readFileSync(join(root, 'mcp.json'), 'utf8'));
  const executable = mcp.mcpServers.like_that.args[0].replace('${PLUGIN_ROOT}', root);
  assert.equal(existsSync(executable), true);
});
