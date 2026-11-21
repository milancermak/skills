#!/usr/bin/env node
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createApplication } from '../src/application.mjs';
import { createTools } from '../src/tools.mjs';

const args = process.argv.slice(2);
const value = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const dataDir = resolve(value('--data-dir') ?? process.env.LIKE_THAT_DATA_DIR ?? process.env.PLUGIN_DATA ?? join(homedir(), 'Library', 'Application Support', 'Like That'));
const port = Number(value('--port') ?? process.env.LIKE_THAT_PORT ?? 47321);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('LIKE_THAT_PORT must be a valid local port.');
if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Like That requires Node.js 24 or newer.');
const app = createApplication({ dataDir, port });
const serviceHeaders = { Authorization: `Bearer ${app.ownerToken}` };
async function available() {
  const health = await fetch(`${app.origin}/health`, { signal: AbortSignal.timeout(1000) }).then(response => response.json()).catch(() => null);
  if (!health) return false;
  if (health.name !== 'like-that-local' || !(await fetch(`${app.origin}/api/sessions`, { headers: serviceHeaders, signal: AbortSignal.timeout(1000) }).then(response => response.ok))) throw new Error('LOCAL_PORT_IN_USE: Another service owns this port. Select a different LIKE_THAT_PORT.');
  return true;
}
if (args.includes('--service')) {
  try { await app.listen(); }
  catch (error) { if (error.code === 'EADDRINUSE' && await available()) process.exit(0); throw error; }
  app.server.once('shutdown-requested', async () => { await app.close(); process.exit(0); });
} else {
  if (args.includes('--stop')) {
    if (await available()) await fetch(`${app.origin}/api/shutdown`, { method: 'POST', headers: serviceHeaders });
    await app.close();
    process.exit(0);
  }
  if (!await available()) {
    spawn(process.execPath, [fileURLToPath(import.meta.url), '--service', '--data-dir', dataDir, '--port', String(port)], { detached: true, stdio: 'ignore' }).unref();
    const until = Date.now() + 7000;
    while (!await available()) {
      if (Date.now() >= until) throw new Error('LOCAL_SERVICE_START_FAILED: The bundled service did not start. Check Node.js and local storage access.');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  if (args.includes('--mcp')) {
    const handle = serveStdio(() => createTools(app));
    process.stdin.once('end', async () => { await handle.close(); await app.close(); process.exit(0); });
  } else {
    const requested = value('--session');
    const existing = app.store.listSessions();
    const session = requested ? app.store.getSession(requested) : existing[0] ? app.store.getSession(existing[0].id) : app.store.createSession({
      brief: value('--brief') ?? 'Explore a visual direction', platform: value('--platform') ?? 'web',
      binding: value('--thread') ? { threadId: value('--thread'), ...(value('--socket') ? { socketPath: value('--socket') } : {}), ...(args.includes('--draft-handoff') ? { draftHandoff: true } : {}) } : null
    });
    const url = app.urlFor(session.id);
    if (args.includes('--open')) {
      const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
      spawn(command, process.platform === 'win32' ? ['/c', 'start', '', url] : [url], { stdio: 'ignore' }).unref();
      process.stderr.write('Like That opened in your browser. Session data stays local.\n');
    } else process.stdout.write(`${url}\n`);
    await app.close();
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await app.close(); process.exit(0); });
