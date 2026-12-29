import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskStateApi, createMemoryTaskStateApi } from '../src/task-state.js';
import { executeScript } from '../src/runner.js';
import * as db from '../src/db.js';

function createFakeTaskStateDb() {
  const rows = new Map(); // `${taskId}\u0000${key}` -> { task_id, key, value }
  function prepare(sql) {
    const s = sql.replace(/\s+/g, ' ').trim();
    const stmt = {
      bindings: [],
      bind(...args) { this.bindings = args; return this; },
      async first() {
        if (s.startsWith('SELECT value FROM task_state WHERE task_id = ? AND key = ?')) {
          const row = rows.get(`${this.bindings[0]}\u0000${this.bindings[1]}`);
          return row ? { value: row.value } : null;
        }
        throw new Error('unexpected SQL (first): ' + s);
      },
      async all() {
        if (s.startsWith('SELECT key, value FROM task_state WHERE task_id = ?')) {
          const results = [...rows.values()]
            .filter(r => r.task_id === this.bindings[0])
            .map(r => ({ key: r.key, value: r.value }));
          return { results };
        }
        throw new Error('unexpected SQL (all): ' + s);
      },
      async run() {
        if (s.startsWith('INSERT INTO task_state')) {
          const [taskId, key, value] = this.bindings;
          rows.set(`${taskId}\u0000${key}`, { task_id: taskId, key, value });
          return { meta: { changes: 1 } };
        }
        if (s.startsWith('DELETE FROM task_state WHERE task_id = ? AND key = ?')) {
          const existed = rows.delete(`${this.bindings[0]}\u0000${this.bindings[1]}`);
          return { meta: { changes: existed ? 1 : 0 } };
        }
        if (s === 'DELETE FROM task_state WHERE task_id = ?') {
          let changed = 0;
          for (const [k, v] of rows.entries()) {
            if (v.task_id === this.bindings[0]) { rows.delete(k); changed += 1; }
          }
          return { meta: { changes: changed } };
        }
        if (s.startsWith('DELETE FROM tasks WHERE id = ?') || s.startsWith('DELETE FROM task_logs WHERE task_id = ?')) {
          return { meta: { changes: 0 } };
        }
        throw new Error('unexpected SQL (run): ' + s);
      }
    };
    return stmt;
  }
  return {
    rows,
    prepare,
    async batch(stmts) {
      const out = [];
      for (const stmt of stmts) out.push(await stmt.run());
      return out;
    }
  };
}

test('task-state: D1 API supports get/set/overwrite/remove/all and task isolation', async () => {
  const fake = createFakeTaskStateDb();
  const t1 = createTaskStateApi(fake, 1);
  const t2 = createTaskStateApi(fake, 2);

  assert.equal(await t1.get('missing'), null);

  await t1.set('name', 'alpha');
  await t1.set('meta', { count: 2, tags: ['a', 'b'] });
  assert.equal(await t1.get('name'), 'alpha');
  assert.deepEqual(await t1.get('meta'), { count: 2, tags: ['a', 'b'] });

  // overwrite (upsert)
  await t1.set('name', 'beta');
  assert.equal(await t1.get('name'), 'beta');

  // isolation across tasks
  assert.equal(await t2.get('name'), null);
  await t2.set('name', 'other');
  assert.equal(await t1.get('name'), 'beta');
  assert.equal(await t2.get('name'), 'other');

  assert.deepEqual(await t1.all(), { name: 'beta', meta: { count: 2, tags: ['a', 'b'] } });

  await t1.remove('name');
  assert.equal(await t1.get('name'), null);
  assert.deepEqual(await t1.all(), { meta: { count: 2, tags: ['a', 'b'] } });
  assert.equal(fake.rows.size, 2);

  // validation
  await assert.rejects(() => t1.set('', 1), /non-empty string/);
  await assert.rejects(() => t1.get('x'.repeat(300)), /too long/);
  await assert.rejects(() => t1.set('undef', undefined), /undefined/);
  const circular = {};
  circular.self = circular;
  await assert.rejects(() => t1.set('circular', circular), /JSON-serializable/);
  await assert.rejects(() => t1.set('big', 'x'.repeat(33 * 1024)), /too large/);
});

test('task-state: deleteTask cascades task_state rows', async () => {
  const fake = createFakeTaskStateDb();
  const t1 = createTaskStateApi(fake, 10);
  const t2 = createTaskStateApi(fake, 11);
  await t1.set('a', 1);
  await t2.set('a', 2);

  await db.deleteTask(fake, 10);
  assert.equal(await t1.get('a'), null);
  assert.equal(await t2.get('a'), 2);
});

test('task-state: memory API mirrors D1 API without persistence', async () => {
  const mem = createMemoryTaskStateApi();
  assert.equal(await mem.get('k'), null);
  await mem.set('k', { n: 1 });
  assert.deepEqual(await mem.get('k'), { n: 1 });
  assert.deepEqual(await mem.all(), { k: { n: 1 } });
  await mem.remove('k');
  assert.equal(await mem.get('k'), null);
  await assert.rejects(() => mem.set('k', undefined), /undefined/);
});

test('task-state: executeScript exposes state to JS sandbox and persists across runs', async () => {
  const fake = createFakeTaskStateDb();
  const state = createTaskStateApi(fake, 7);
  const script = `
    const prev = await state.get('count');
    const next = (prev || 0) + 1;
    await state.set('count', next);
    await state.set('info', { last: next });
    log('count=' + next + ' ctxSame=' + (ctx.state === state));
    return next;
  `;

  const r1 = await executeScript(script, {}, {}, { mode: 'js', state });
  assert.equal(r1.success, true, r1.output);
  assert.match(r1.output, /count=1 ctxSame=true/);
  assert.match(r1.output, /执行返回结果: 1/);

  const r2 = await executeScript(script, {}, {}, { mode: 'js', state });
  assert.equal(r2.success, true, r2.output);
  assert.match(r2.output, /count=2 ctxSame=true/);
  assert.equal(await state.get('count'), 2);
  assert.deepEqual(await state.get('info'), { last: 2 });
});

test('task-state: workflow JS step receives shared state', async () => {
  const state = createMemoryTaskStateApi();
  const steps = [
    {
      type: 'js',
      name: 'bump',
      code: `const n = (await state.get('visits') || 0) + 1; await state.set('visits', n); return { visits: n };`
    }
  ];

  const r1 = await executeScript('http', { STEPS: steps }, {}, { mode: 'steps', state });
  assert.equal(r1.success, true, r1.output);
  assert.equal(await state.get('visits'), 1);

  const r2 = await executeScript('http', { STEPS: steps }, {}, { mode: 'steps', state });
  assert.equal(r2.success, true, r2.output);
  assert.equal(await state.get('visits'), 2);
});
