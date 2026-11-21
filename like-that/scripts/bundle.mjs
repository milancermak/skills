import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const target = `like-that-${process.platform}-${process.arch}`;
const staging = join(root, 'work', 'bundle');
const bundle = join(staging, target);
rmSync(bundle, { recursive: true, force: true });
mkdirSync(bundle, { recursive: true });
for (const file of ['src', 'bin', 'public', 'skills', 'registry', 'tests', 'scripts', 'package.json', 'package-lock.json', 'plugin.json', 'mcp.json', 'mcp_config.json', 'README.md', 'MOTION_DESIGN.md', 'node_modules']) cpSync(join(root, file), join(bundle, file), { recursive: true });
writeFileSync(join(bundle, 'runtime.json'), JSON.stringify({ platform: process.platform, arch: process.arch, nodeRequirement: '>=24', builtWithNode: process.versions.node, version: '0.1.0', prebuiltFrontend: true, dependenciesIncluded: true }, null, 2) + '\n');
mkdirSync(join(root, 'outputs'), { recursive: true });
const output = join(root, 'outputs', `${target}.zip`);
rmSync(output, { force: true });
execFileSync('/usr/bin/zip', ['-qr', output, target], { cwd: staging });
process.stdout.write(`${output}\n`);
