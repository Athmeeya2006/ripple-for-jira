// The real entry point, with the real Forge packages: it must load, and every
// function the manifest names must exist. (A broken import here takes down
// every screen, trigger and Rovo action at once.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

test('index.js loads with the real Forge packages and builds the resolver', async () => {
  const m = await import('../src/index.js');
  assert.equal(typeof m.Resolver, 'function');
  assert.ok(m.handler, 'resolver definitions exist');
});

test('every handler named in manifest.yml is exported by index.js', async () => {
  const m = await import('../src/index.js');
  const manifest = parse(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
  for (const fn of manifest.modules.function) {
    const [file, name] = fn.handler.split('.');
    assert.equal(file, 'index');
    assert.ok(m[name], `index.js exports ${name}`);
  }
});

test('every action and trigger points at a declared function', () => {
  const manifest = parse(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
  const fns = new Set(manifest.modules.function.map((f) => f.key));
  for (const a of manifest.modules.action) assert.ok(fns.has(a.function), `${a.key} -> ${a.function}`);
  for (const t of [...manifest.modules.trigger, ...manifest.modules.scheduledTrigger]) assert.ok(fns.has(t.function), `${t.key} -> ${t.function}`);
  const actions = new Set(manifest.modules.action.map((a) => a.key));
  for (const agent of manifest.modules['rovo:agent']) for (const a of agent.actions) assert.ok(actions.has(a), a);
  for (const mcp of manifest.modules['rovo:mcp']) for (const t of mcp.tools) assert.ok(actions.has(t), t);
});

test('tools that write are not exposed to MCP, where nobody confirms them', () => {
  const manifest = parse(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
  const verbs = Object.fromEntries(manifest.modules.action.map((a) => [a.key, a.actionVerb]));
  for (const mcp of manifest.modules['rovo:mcp']) for (const t of mcp.tools) assert.equal(verbs[t], 'GET', `${t} is read-only`);
});
