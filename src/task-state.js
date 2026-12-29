/**
 * Per-task persistent state (D1 table: task_state)
 *
 * Sandbox API (injected as `state` / `ctx.state`):
 *   await state.get(key)          -> parsed value, or null when missing
 *   await state.set(key, value)   -> upsert JSON-serializable value
 *   await state.remove(key)       -> delete a key
 *   await state.all()             -> { key: value, ... }
 *
 * createTaskStateApi() is scoped to a single taskId and backed by D1.
 * createMemoryTaskStateApi() keeps values in memory (used by dry-run testing).
 */

import * as db from './db.js';

const MAX_KEY_LENGTH = 256;
const MAX_VALUE_BYTES = 32 * 1024; // 32 KB per value (UTF-8 JSON)

function assertKey(key) {
  if (typeof key !== 'string' || !key.trim()) {
    throw new Error('state key must be a non-empty string');
  }
  if (key.length > MAX_KEY_LENGTH) {
    throw new Error(`state key too long (max ${MAX_KEY_LENGTH} characters)`);
  }
}

function serializeValue(value) {
  if (value === undefined) {
    throw new Error('state value cannot be undefined');
  }
  let json;
  try {
    json = JSON.stringify(value);
  } catch (err) {
    throw new Error('state value is not JSON-serializable: ' + (err && err.message ? err.message : String(err)));
  }
  if (json === undefined) {
    throw new Error('state value is not JSON-serializable');
  }
  const bytes = new TextEncoder().encode(json).length;
  if (bytes > MAX_VALUE_BYTES) {
    throw new Error(`state value too large (${bytes} bytes, max ${MAX_VALUE_BYTES} bytes)`);
  }
  return json;
}

function parseValue(json) {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function createTaskStateApi(database, taskId) {
  if (taskId === undefined || taskId === null || taskId === '') {
    throw new Error('createTaskStateApi requires a taskId');
  }
  return {
    async get(key) {
      assertKey(key);
      const json = await db.getTaskState(database, taskId, key);
      return json === null || json === undefined ? null : parseValue(json);
    },
    async set(key, value) {
      assertKey(key);
      const json = serializeValue(value);
      await db.setTaskState(database, taskId, key, json);
    },
    async remove(key) {
      assertKey(key);
      await db.deleteTaskState(database, taskId, key);
    },
    async all() {
      const rows = await db.getAllTaskState(database, taskId);
      const out = {};
      for (const row of rows || []) {
        out[row.key] = parseValue(row.value);
      }
      return out;
    }
  };
}

export function createMemoryTaskStateApi() {
  const store = new Map();
  return {
    async get(key) {
      assertKey(key);
      if (!store.has(key)) return null;
      return parseValue(store.get(key));
    },
    async set(key, value) {
      assertKey(key);
      store.set(key, serializeValue(value));
    },
    async remove(key) {
      assertKey(key);
      store.delete(key);
    },
    async all() {
      const out = {};
      for (const [key, json] of store.entries()) {
        out[key] = parseValue(json);
      }
      return out;
    }
  };
}
