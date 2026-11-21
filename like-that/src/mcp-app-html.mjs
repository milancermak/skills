import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const safeInlineScript = source => source.replace(/<\/script/gi, '<\\/script');

function inlineExtAppsSdk() {
  const source = readFileSync(join(root, 'node_modules', '@modelcontextprotocol', 'ext-apps', 'dist', 'src', 'app-with-deps.js'), 'utf8');
  const match = source.match(/export\s*\{([^}]+)\}\s*;?\s*$/);
  if (!match) throw new Error('Unable to inline @modelcontextprotocol/ext-apps bundle.');
  const bindings = match[1].split(',').map(part => {
    const [local, exported] = part.trim().split(/\s+as\s+/);
    return `${exported || local}: ${local}`;
  }).join(', ');
  return `${source.slice(0, match.index)}window.__MCP_EXT_APPS__ = { ${bindings} };`;
}

export function buildMcpAppHtml() {
  const html = readFileSync(join(root, 'public', 'index.html'), 'utf8');
  const css = readFileSync(join(root, 'public', 'styles.css'), 'utf8')
    .replace(/@font-face\s*\{[^}]*\}/g, '');
  const appJs = readFileSync(join(root, 'public', 'app.js'), 'utf8');
  const sdkJs = inlineExtAppsSdk();

  return html
    .replace('<link rel="stylesheet" href="/styles.css">', `<style>\n${css}\n</style>`)
    .replace(
      '<script type="module" src="/app.js"></script>',
      `<script type="module">\nwindow.__LIKE_THAT_MCP_APP__ = true;\n${safeInlineScript(sdkJs)}\n</script>\n<script type="module">\n${safeInlineScript(appJs)}\n</script>`
    );
}
