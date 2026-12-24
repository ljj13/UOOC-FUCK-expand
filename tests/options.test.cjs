'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const old = { baseUrl: 'https://old.invalid', apiKey: 'old-key', model: 'old' };

async function settings(response, loading, db = { llmConfig: { ...old } }) {
  const fields = {};
  for (const [, id] of read('options/options.html').matchAll(/id="([^"]+)"/g)) {
    fields[id] = { classList: { add() {}, remove() {} }, addEventListener() {} };
  }
  const listeners = [], requests = [], writes = [];
  const runtime = {
    getURL: name => 'chrome-extension://fixture/' + name,
    getManifest: () => ({}),
    onInstalled: { addListener() {} },
    onMessage: { addListener(fn) { listeners.push(fn); } },
    sendMessage: msg => new Promise(resolve => {
      const sender = { url: runtime.getURL('options/options.html') };
      listeners.forEach(fn => fn(msg, sender, resolve));
    })
  };
  let preferencesChanged = () => {};
  const chrome = {
    runtime, permissions: { request: async () => true },
    storage: { onChanged: { addListener(fn) { preferencesChanged = fn; } }, local: {
      get: async () => loading || structuredClone(db),
      set: async patch => { writes.push(patch); Object.assign(db, structuredClone(patch)); }
    } }
  };
  const fetch = async (url, init) => { requests.push({ url, init }); return response; };
  vm.runInNewContext(read('background/background.js'), { chrome, fetch, URL, AbortController, AbortSignal, setTimeout, clearTimeout });
  const document = { getElementById: id => fields[id] };
  const navigator = { locks: { request: (_, action) => action() } };
  vm.runInNewContext(read('options/options.js'), { chrome, document, URL, navigator });
  await new Promise(resolve => setImmediate(resolve));
  fields.baseurl.value = 'https://trial.invalid';
  fields.apikey.value = 'trial-key';
  fields.model.value = 'trial';
  return { db, fields, writes, requests, preferencesChanged };
}

for (const [label, response, success] of [
  ['HTTP 500', new Response('error', { status: 500 }), false],
  ['HTTP 200 非 JSON', new Response('<html>error</html>'), false],
  ['HTTP 200 空消息', Response.json({ choices: [{ message: { content: '  ' } }] }), false],
  ['有效回复', Response.json({ choices: [{ message: { content: 'OK' } }] }), true]
]) {
  test('测试连接使用草稿并保留旧配置 / ' + label, async () => {
    const { fields, db, writes, requests } = await settings(response);
    await fields['btn-test'].onclick();
    assert.match(fields.status.textContent, success ? /^✅/ : /^❌/);
    assert.equal(requests[0].url, 'https://trial.invalid/v1/chat/completions');
    assert.equal(requests[0].init.headers.Authorization, 'Bearer trial-key');
    assert.equal(JSON.parse(requests[0].init.body).model, 'trial');
    assert.equal(writes.length, 0);
    assert.deepEqual(db.llmConfig, old);
  });
}

test('保存前校验 URL，错误输入不能覆盖旧配置', async () => {
  const { fields, db } = await settings();
  fields.baseurl.value = 'not a URL';
  await fields['btn-save'].onclick();
  assert.deepEqual(db.llmConfig, old);
  assert.match(fields.status.textContent, /^❌/);
});

test('显式保存有效配置，清空服务字段再保存可移除 AI 配置', async () => {
  const { fields, db } = await settings();
  await fields['btn-save'].onclick();
  assert.equal(db.llmConfig.model, 'trial');
  fields.baseurl.value = fields.apikey.value = fields.model.value = '';
  await fields['btn-save'].onclick();
  assert.equal(db.llmConfig, null);

});

test('旧配置读取完成前禁用保存，避免空表单覆盖', async () => {
  let finish;
  const loading = new Promise(resolve => { finish = resolve; });
  const { fields, db } = await settings(undefined, loading);
  assert.equal(fields['btn-save'].disabled, true);
  finish(db);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fields['btn-save'].disabled, false);
  assert.equal(fields.baseurl.value, 'https://old.invalid');
});

test('两个设置页编辑同一份配置，旧窗口不能覆盖较新的保存', async () => {
  const first = await settings();
  const stale = await settings(undefined, undefined, first.db);
  first.fields.model.value = 'first';
  await first.fields['btn-save'].onclick();
  stale.fields.model.value = 'second';
  await stale.fields['btn-save'].onclick();
  assert.equal(first.db.llmConfig.model, 'first');
  assert.equal(stale.writes.length, 0);
  assert.match(stale.fields.status.textContent, /其他|冲突/);
});

test('已保存的配置在其他窗口移除后，旧窗口不能将它写回', async () => {
  const { db, fields, writes } = await settings();
  db.llmConfig = null;
  await fields['btn-save'].onclick();
  assert.equal(db.llmConfig, null);
  assert.equal(writes.length, 0);
});

test('升级时删除废弃配置并保留个人视频偏好', async () => {
  const db = { appToken: 'unused', apiDirectOn: true, gateOn: true, rateValue: 1.5 };
  let onInstalled;
  const chrome = {
    runtime: {
      onInstalled: { addListener(fn) { onInstalled = fn; } },
      onMessage: { addListener() {} }
    },
    storage: { local: {
      get: async () => structuredClone(db),
      set: async patch => Object.assign(db, patch),
      remove: async keys => { for (const key of keys) delete db[key]; }
    } }
  };
  vm.runInNewContext(read('background/background.js'), { chrome });
  await onInstalled();
  assert.equal(db.rateValue, 1.5);
  for (const key of ['appToken', 'gateOn', 'apiDirectOn']) assert.equal(key in db, false);
});

test('其他页面变更播放偏好时同步控件，不覆盖未保存的 AI 草稿', async () => {
  const { fields, preferencesChanged } = await settings();
  preferencesChanged({ muteOn: { newValue: false }, rateValue: { newValue: 1.25 }, llmConfig: { newValue: null } }, 'local');
  assert.equal(fields['mute-on'].checked, false);
  assert.equal(fields['rate-value'].value, '1.25');
  assert.equal(fields.model.value, 'trial');
});

for (const [type, ms] of [['LLM_TEST', 10000], ['LLM_CHAT', 25000]]) {
  test(type + ' 在等待响应或读取正文时均可超时，且释放定时器', async () => {
    for (const body of [false, true]) {
      const listeners = [];
      const runtime = { getURL: s => s, onInstalled: { addListener() {} },
        onMessage: { addListener(fn) { listeners.push(fn); } } };
      const chrome = { runtime, storage: { local: { get: async () => ({ llmConfig: old }) } } };
      let fired, deadline, cleared, signal;
      const fetch = async (_, init) => {
        signal = init.signal;
        const wait = () => new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        });
        return body ? { ok: true, json: wait } : wait();
      };
      vm.runInNewContext(read('background/background.js'), {
        chrome, fetch, URL, AbortController, AbortSignal,
        setTimeout(fn, delay) { fired = fn; deadline = delay; return 42; },
        clearTimeout(id) { cleared = id; }
      });
      const reply = new Promise(resolve => listeners.forEach(fn => fn(
        { type, config: old, payload: { messages: [] } }, { url: 'options/options.html' }, resolve)));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(deadline, ms);
      fired();
      const result = await reply;
      assert.equal(result.ok, false);
      assert.match(result.error, /超时/);
      assert.equal(signal.aborted, true);
      assert.equal(cleared, 42);
    }
  });
}
