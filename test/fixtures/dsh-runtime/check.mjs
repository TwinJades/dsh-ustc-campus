import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { defineTool } from '@deepseek-ai/dsh-tools';

const runtime = import.meta.resolve('@deepseek-ai/dsh-tools');
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier === '@deepseek-ai/dsh-tools'
      ? { url: runtime, shortCircuit: true }
      : nextResolve(specifier, context);
  }
});
try {
  assert.throws(() => defineTool({
    name: 'invalid_enum', description: 'invalid schema',
    parameters: { id: { type: 'string', enum: undefined } },
    output: { schema: { type: 'string' }, render: () => [] },
    execute: async () => assert.fail('invalid schema executed')
  }), /enum must be/);
  const { apply } = await import(pathToFileURL(process.argv[2]));
  const registered = new Map(), scopes = [], calls = [];
  let asks = 0;
  const ctx = {
    ustcCampus: {}, ustcLibraryBooking: {}, ustcHsLibrary: {},
    ustcYouthActions: {
      async submitWork(data) { calls.push(data); return { state: 'viewed' }; }
    },
    tools: { register(tool) {
      assert(!registered.has(tool.name), tool.name);
      registered.set(tool.name, tool);
    } },
    inject(deps, callback) { if (deps.includes('userQuestions')) scopes.push(callback); },
    get(key) {
      if (key === 'userQuestions') return { ask() { asks++; assert.fail('unexpected Ask'); } };
      if (key === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write' }) };
    }
  };
  apply(ctx);
  assert.deepEqual([...registered.keys()], ['campus_save_event']);
  for (const scope of scopes) scope(ctx);
  assert.deepEqual([...registered.keys()].sort(), [
    'campus_report_issue', 'campus_save_event', 'campus_submit_hs_library',
    'campus_submit_library_booking', 'campus_submit_youth_action', 'campus_submit_youth_work'
  ]);
  assert(registered.get('campus_report_issue').parameters.properties.kind.enum.includes('timeout'));
  const work = registered.get('campus_submit_youth_work');
  const props = work.parameters.properties;
  for (const key of ['itemId', 'worksName', 'filePaths', 'planId']) {
    assert.equal(props[key].type, 'string');
    assert.equal(Object.hasOwn(props[key], 'enum'), false, key);
  }
  assert.deepEqual(props.mode.enum, ['create', 'view', 'edit']);
  const exec = { agent: { session: { header: { origin: 'main' } } }, signal: new AbortController().signal };
  await assert.rejects(work.execute({ itemId: '123', mode: 'invalid' }, exec), /mode/);
  assert.deepEqual(calls, []);
  const result = await work.execute({ itemId: '123', mode: 'view' }, exec);
  assert.equal(JSON.parse(result).state, 'viewed');
  assert.deepEqual(calls, [{ itemId: '123', mode: 'view' }]);
  assert.equal(asks, 0);
  console.log('DSH runtime: six tools registered; schema and view passed');
} finally {
  hook.deregister();
}
