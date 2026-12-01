import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { Vault } from '../dist/core/store.js';
import { assess, assessmentIsStale, createAssessmentTodo } from '../dist/core/assessment.js';
import { createApp } from '../dist/server/index.js';
import { buildServer } from '../dist/mcp/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { execFileSync, spawnSync } from 'node:child_process';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pigeon-jev-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const v = new Vault(root);
  v.init();
  v.setConfig({ ai: { productContext: 'Scheduling software for small design studios.' } });
  const person = v.createPerson({ name: 'Jane Doe', email: 'private@example.test', description: 'Runs a design studio' });
  const note = v.createNote({ title: 'Discovery call', attendees: [person.id], body: 'Asked for a paid pilot and a pricing proposal. Enthusiastic about less admin.' });
  return { v, person, note };
}
function payload(overrides = {}) {
  const choices = { action: 'follow_up', buyer: 'likely', fit: 'strong', vibe: 'positive', pursuit: 'pursue' };
  return { model: 'jev-test', answers: Object.fromEntries(Object.entries(choices).map(([key, choice]) => [key, { type: 'choice', choice, confidence: 0.9, ...overrides[key] }])) };
}
const options = (data = payload()) => ({ apiKey: 'test-key', fetch: async () => Response.json(data) });

test('Jev assesses linked evidence, persists ratings and creates an idempotent todo without advancing the workflow', async (t) => {
  const { v, person, note } = fixture(t);
  const a = await assess(v, 'person', person.id, { apiKey: 'test-key', fetch: async (url, init) => {
    assert.equal(url, 'https://api.typesafe.ai/v1/systemone');
    assert.equal(init.headers.authorization, 'Bearer test-key');
    const request = JSON.parse(init.body);
    assert.equal(Object.keys(request.questions).length, 5);
    assert.equal(request.state.notes[0].id, note.id);
    assert.match(request.state.productContext, /Scheduling/);
    assert.equal(request.state.person.email, undefined);
    return Response.json(payload());
  } });
  assert.equal(a.buyer.value, 'likely');
  assert.equal(new Vault(v.root).requirePerson(person.id).assessment.model, 'jev-test');
  assert.equal(assessmentIsStale(v, 'person', person.id, a), false);
  const todo = createAssessmentTodo(v, person.id);
  assert.equal(todo.title, 'Follow up with Jane Doe');
  assert.equal(createAssessmentTodo(v, person.id).id, todo.id);
  assert.equal(v.requirePerson(person.id).stage, person.stage);
  v.completeTodo(todo.id);
  assert.equal(createAssessmentTodo(v, person.id).done, true);
  assert.equal(v.todos().filter((t) => t.aiSourceHash).length, 1);
});

test('note ratings roundtrip through markdown and stale ratings cannot create todos', async (t) => {
  const { v, person, note } = fixture(t);
  const originalBody = v.requireNote(note.id).body;
  await assess(v, 'note', note.id, options());
  const saved = new Vault(v.root).requireNote(note.id);
  assert.equal(saved.assessment.fit.value, 'strong');
  assert.equal(saved.body, originalBody);
  assert.equal(assessmentIsStale(v, 'note', note.id, saved.assessment), false);
  await assess(v, 'person', person.id, options());
  v.appendNote(note.id, 'Update: no budget this quarter.');
  assert.equal(assessmentIsStale(v, 'note', note.id, saved.assessment), true);
  assert.throws(() => createAssessmentTodo(v, person.id), { code: 'AI_STALE' });
  await assess(v, 'person', person.id, options());
  v.setConfig({ ai: { productContext: 'A different product' } });
  assert.throws(() => createAssessmentTodo(v, person.id), { code: 'AI_STALE' });
  v.appendNote(note.id, 'x'.repeat(100_001));
  assert.equal(assessmentIsStale(v, 'person', person.id, v.requirePerson(person.id).assessment), true);
  await assert.rejects(assess(v, 'person', person.id, options()), { code: 'BAD_INPUT' });
});

test('low confidence creates review tasks and pass or do-not-contact never creates outreach', async (t) => {
  const { v, person } = fixture(t);
  await assess(v, 'person', person.id, options(payload({ action: { confidence: 0.2 } })));
  assert.equal(createAssessmentTodo(v, person.id).title, 'Review prospect: Jane Doe');
  await assess(v, 'person', person.id, options(payload({ pursuit: { choice: 'pass' } })));
  assert.throws(() => createAssessmentTodo(v, person.id), /no outreach/i);
  await assess(v, 'person', person.id, options(payload({ action: { choice: 'do_not_contact', confidence: 0.2 } })));
  assert.throws(() => createAssessmentTodo(v, person.id), /no outreach/i);
});

test('missing product and conversation context stay unknown', async (t) => {
  const { v } = fixture(t);
  v.setConfig({ ai: { productContext: '' } });
  const person = v.createPerson({ name: 'No conversation yet' });
  const result = await assess(v, 'person', person.id, options());
  assert.deepEqual(result.fit, { value: 'unknown', confidence: 0 });
  assert.deepEqual(result.vibe, { value: 'unknown', confidence: 0 });
});

test('provider errors and malformed decisions do not overwrite saved ratings or leak response bodies', async (t) => {
  const { v, person } = fixture(t);
  const original = await assess(v, 'person', person.id, options());
  for (const invalid of [payload({ buyer: { choice: 'invented' } }), payload({ action: { confidence: 2 } }), { answers: {} }]) {
    await assert.rejects(assess(v, 'person', person.id, options(invalid)), { code: 'AI_INVALID_RESPONSE' });
  }
  for (const status of [401, 429, 500]) {
    await assert.rejects(assess(v, 'person', person.id, { apiKey: 'test', fetch: async () => new Response('secret provider diagnostic', { status }) }), (err) => err.code === 'AI_UNAVAILABLE' && !err.message.includes('secret'));
  }
  await assert.rejects(assess(v, 'person', person.id, { apiKey: 'test', fetch: async () => { throw new Error('network secret'); } }), { code: 'AI_UNAVAILABLE' });
  assert.deepEqual(v.requirePerson(person.id).assessment, original);
  assert.equal(v.todos().filter((t) => t.aiSourceHash).length, 0);
});

test('concurrent record edits are preserved and stale responses are rejected', async (t) => {
  const { v, person, note } = fixture(t);
  await assert.rejects(assess(v, 'person', person.id, { apiKey: 'test', fetch: async () => {
    const external = new Vault(v.root);
    external.appendNote(note.id, 'Do not contact us again.');
    return Response.json(payload());
  } }), { code: 'AI_STALE' });
  assert.equal(v.requirePerson(person.id).assessment, undefined);
  assert.match(v.requireNote(note.id).body, /Do not contact/);
  await assess(v, 'person', person.id, { apiKey: 'test', fetch: async () => {
    new Vault(v.root).createPerson({ name: 'Created concurrently' });
    return Response.json(payload());
  } });
  assert.ok(new Vault(v.root).person('created-concurrently'));
});

test('duplicate in-flight requests are rejected and the lock clears', async (t) => {
  const { v, person } = fixture(t);
  let release;
  const request = assess(v, 'person', person.id, { apiKey: 'test', fetch: () => new Promise((resolve) => { release = resolve; }) });
  await assert.rejects(assess(new Vault(v.root), 'person', person.id, options()), { code: 'AI_BUSY' });
  release(Response.json(payload()));
  await request;
  await assess(v, 'person', person.id, options());
});

test('new assessments update an existing open Jev todo instead of adding another', async (t) => {
  const { v, person, note } = fixture(t);
  await assess(v, 'person', person.id, options());
  const first = createAssessmentTodo(v, person.id);
  v.appendNote(note.id, 'Revisit in a few months.');
  await assess(v, 'person', person.id, options(payload({ action: { choice: 'nurture' }, pursuit: { choice: 'nurture' } })));
  const second = createAssessmentTodo(v, person.id);
  assert.equal(second.id, first.id);
  assert.equal(second.title, 'Revisit later: Jane Doe');
  assert.equal(v.todos().filter((t) => t.aiSourceHash).length, 1);
});

test('REST settings, assessments and todos work; keys stay server-side', async (t) => {
  const { v, person, note } = fixture(t);
  const server = createServer(createApp(v.root, { persistVaultSelection: false, jev: options() }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const send = (path, body = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const settings = await (await fetch(base + '/ai/settings')).json();
  assert.equal(settings.configured, true);
  assert.equal(JSON.stringify(settings).includes('test-key'), false);
  const invalid = await fetch(base + '/ai/settings', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ productContext: 123 }) });
  assert.equal(invalid.status, 400);
  for (const path of [`/people/${person.id}/assess`, `/notes/${note.id}/assess`, `/people/${person.id}/assessment-todo`]) {
    const res = await send(path);
    assert.equal(res.status, 200, await res.text());
  }
  const detail = await (await fetch(base + `/people/${person.id}`)).json();
  assert.equal(detail.assessmentStale, false);
  assert.equal(detail.assessment.action.value, 'follow_up');
  assert.equal((await send('/people/missing/assess')).status, 404);
});

test('missing API keys produce a useful REST error without sending CRM data', async (t) => {
  const { v, person } = fixture(t);
  let called = false;
  const server = createServer(createApp(v.root, { persistVaultSelection: false, jev: { apiKey: '', fetch: async () => { called = true; return Response.json(payload()); } } }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/people/${person.id}/assess`, { method: 'POST' });
  assert.equal((await res.json()).code, 'AI_NOT_CONFIGURED');
  assert.equal(called, false);
});

test('CLI exposes setup status and handles a missing key without a network request', (t) => {
  const { v, person } = fixture(t);
  const env = { ...process.env, TYPESAFE_API_KEY: '' };
  const status = execFileSync(process.execPath, ['dist/cli/index.js', '--vault', v.root, 'ai', 'status'], { env, encoding: 'utf8' });
  assert.equal(JSON.parse(status).configured, false);
  const result = spawnSync(process.execPath, ['dist/cli/index.js', '--vault', v.root, '--json', 'ai', 'assess', 'person', person.id], { env, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr + result.stdout, /AI_NOT_CONFIGURED/);
});

test('Jev loads a local .env silently and preserves exported environment variables', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pigeon-env-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, '.env'), 'TYPESAFE_API_KEY="fixture-key"\nTYPESAFE_MODEL=jev-env-test\n');
  const env = { ...process.env };
  delete env.TYPESAFE_API_KEY;
  delete env.TYPESAFE_MODEL;
  const assessmentUrl = new URL('../dist/core/assessment.js', import.meta.url).href;
  const code = `import {aiStatus} from ${JSON.stringify(assessmentUrl)}; console.log(JSON.stringify(aiStatus({config:{}})));`;
  const run = (overrides = {}) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: root, env: { ...env, ...overrides }, encoding: 'utf8',
  }));
  assert.deepEqual(run(), { configured: true, model: 'jev-env-test', productContext: '' });
  assert.deepEqual(run({ TYPESAFE_API_KEY: '', TYPESAFE_MODEL: 'jev-exported' }), { configured: false, model: 'jev-exported', productContext: '' });
});

test('MCP awaits and persists assessments and reports async provider failures', async (t) => {
  const { v, person } = fixture(t);
  const previous = process.env.TYPESAFE_API_KEY;
  process.env.TYPESAFE_API_KEY = 'mock-key';
  t.after(() => { if (previous === undefined) delete process.env.TYPESAFE_API_KEY; else process.env.TYPESAFE_API_KEY = previous; });
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json(payload()));
  const server = buildServer(v.root);
  const client = new Client({ name: 'test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  const result = await client.callTool({ name: 'pigeon_assess', arguments: { kind: 'person', id: person.id } });
  assert.equal(JSON.parse(result.content[0].text).buyer.value, 'likely');
  fetchMock.mock.mockImplementation(async () => { throw new Error('offline'); });
  const error = await client.callTool({ name: 'pigeon_assess', arguments: { kind: 'person', id: person.id } });
  assert.equal(error.isError, true);
  assert.equal(JSON.parse(error.content[0].text).code, 'AI_UNAVAILABLE');
});
