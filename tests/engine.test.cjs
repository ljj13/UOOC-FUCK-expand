'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 仅替换面板渲染，在脚本的块作用域内取得操作入口。保留真实初始化和事件处理。
const source = fs.readFileSync(path.join(__dirname, '../content/content.js'), 'utf8')
  .replace('    buildPanel();', `    globalThis.panel = {
    start: startEngine, stop: stopEngine, running: () => engineStarted,
    navigate, discussionTick, logs: logBuf, log, clearLogs
  };`);
const flush = () => new Promise(resolve => setImmediate(resolve));

function storage(initial = {}) {
  const db = { llmEnabled: true, ...initial };
  const listeners = [];
  const writes = [];
  return {
    db, writes,
    onChanged: { addListener(fn) { listeners.push(fn); } },
    local: {
      get: async () => structuredClone(db),
      set: async patch => {
        writes.push(patch);
        const changes = {};
        for (const [key, newValue] of Object.entries(patch)) {
          if (db[key] !== newValue) changes[key] = { oldValue: db[key], newValue };
        }
        Object.assign(db, patch);
        if (Object.keys(changes).length) listeners.forEach(fn => fn(changes, 'local'));
      }
    }
  };
}

async function tab(store, pathname = '/home/learn/index') {
  const messages = [], intervals = [], events = {};
  const window = { addEventListener(name, fn) { events[name] = fn; } };
  window.self = window.top = window;
  const document = {
    body: { innerText: '' }, getElementById: () => null,
    querySelectorAll: () => [], querySelector: () => null,
    addEventListener(name, fn) { events[name] = fn; }
  };
  const runtime = {
    getURL: name => 'chrome-extension://fixture/' + name,
    onMessage: { addListener() {} },
    async sendMessage(msg) {
      messages.push(msg);
      if (msg.fn === 'probe') return { result: { detail: { tid: 'test', title: 'sample', content: 'sample' } } };
      if (msg.type === 'LLM_CHAT') return ctx.reply;
      return { result: null };
    }
  };
  const ctx = {
    console: { log() {}, warn: console.warn, error: console.error },
    window, document, navigator: {}, location: new URL('https://example.invalid' + pathname),
    chrome: { storage: store, runtime }, messages, intervals, events,
    AbortController, setTimeout, clearTimeout,
    setInterval(fn, ms) { fn.ms = ms; intervals.push(fn); return fn; },
    clearInterval(fn) { intervals.splice(intervals.indexOf(fn), 1); },
    MouseEvent: class { constructor(type) { this.type = type; } }
  };
  vm.runInNewContext(source, ctx);
  await flush();
  if (pathname.startsWith('/home/learn') || pathname.startsWith('/exam')) assert.ok(ctx.panel, '初始化应完成');
  return ctx;
}

test('考试页不注册轮询、不启动页面探针、不响应其他页的启动', async () => {
  const store = storage();
  const exam = await tab(store, '/exam/1');
  await store.local.set({ engineRunning: true });
  assert.equal(exam.panel.running(), false);
  assert.equal(exam.intervals.length, 0);
  assert.equal(exam.messages.length, 0);
  assert.equal(exam.events.keydown, undefined);
});

test('学习页之间同步启停，每次操作只写一次存储', async () => {
  const store = storage();
  const a = await tab(store), b = await tab(store);
  await a.panel.start(false);
  assert.equal(b.panel.running(), true);
  b.panel.stop();
  assert.equal(a.panel.running(), false);
  assert.equal(store.db.engineRunning, false);
  assert.equal(store.writes.length, 2);
});

test('自动续跑后，其他标签页停止时本页也停止', async () => {
  const store = storage({ engineRunning: true });
  const a = await tab(store), b = await tab(store);
  assert.equal(b.panel.running(), true);
  a.panel.stop();
  assert.equal(b.panel.running(), false);
  assert.equal(store.db.engineRunning, false);
});

test('等待常亮锁时也能停止，迟到的锁会释放', async () => {
  const store = storage();
  const ctx = await tab(store);
  let resolveLock, released = false;
  ctx.navigator.wakeLock = { request: () => new Promise(resolve => { resolveLock = resolve; }) };
  const start = ctx.panel.start(false);
  ctx.panel.stop();
  resolveLock({ release: async () => { released = true; } });
  await start;
  assert.equal(ctx.panel.running(), false);
  assert.equal(store.db.engineRunning, false);
  assert.equal(released, true);
});

test('停止时关闭手动启动的音频上下文', async () => {
  const ctx = await tab(storage());
  let closed = false;
  ctx.window.AudioContext = class {
    createOscillator() { return { connect() {}, start() {}, stop() {}, frequency: { setValueAtTime() {} } }; }
    createGain() { return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
    async close() { closed = true; }
  };
  await ctx.panel.start(false);
  ctx.panel.stop();
  assert.equal(closed, true);
});

for (const action of ['停止', '停止并重启', '切换小节', '关闭讨论开关']) {
  test(action + '后未完成的讨论请求不能发布', async () => {
    const store = storage({ engineRunning: true });
    const ctx = await tab(store);
    let finish;
    ctx.reply = new Promise(resolve => { finish = resolve; });
    const job = ctx.panel.discussionTick({ cid: 'test', domInline: true });
    await flush();
    assert.ok(ctx.messages.some(m => m.type === 'LLM_CHAT'));
    if (action === '切换小节') ctx.events.hashchange();
    else if (action === '关闭讨论开关') await store.local.set({ discussionOn: false });
    else {
      ctx.panel.stop();
      if (action === '停止并重启') await ctx.panel.start(false);
    }
    finish({ ok: true, data: { choices: [{ message: { content: 'sample' } }] } });
    await job;
    assert.equal(ctx.messages.some(m => m.fn === 'submit'), false);
  });
}

function chapter(active, clicks) {
  return {
    offsetHeight: 100, innerText: 'sample', classList: { contains: name => active && name === 'active' },
    querySelector: () => null, scrollIntoView() {}, dispatchEvent(event) { clicks.push(event.type); }
  };
}

test('停止后取消等待中的目录跳转', async () => {
  const ctx = await tab(storage({ engineRunning: true }));
  const clicks = [];
  ctx.document.querySelectorAll = sel => sel.includes('.catalog-item') ? [chapter(true, clicks), chapter(false, clicks)] : [];
  const job = ctx.panel.navigate();
  ctx.panel.stop();
  await job;
  assert.deepEqual(clicks, []);
});

test('确认已在末节时停止并清除续跑状态', async () => {
  const store = storage({ engineRunning: true });
  const ctx = await tab(store);
  ctx.document.querySelectorAll = sel => sel.includes('.catalog-item') ? [chapter(true, [])] : [];
  await ctx.panel.navigate();
  assert.equal(ctx.panel.running(), false);
  assert.equal(store.db.engineRunning, false);
});

test('停止引擎会通知后台中止待处理的模型请求', async () => {
  const store = storage({ engineRunning: true, llmConfig: { baseUrl: 'https://service.invalid', apiKey: 'dummy' } });
  const ctx = await tab(store);
  const runtime = ctx.chrome.runtime;
  const listeners = [];
  runtime.onInstalled = { addListener() {} };
  runtime.onMessage = { addListener(fn) { listeners.push(fn); } };
  const send = runtime.sendMessage;
  runtime.sendMessage = msg => {
    if (msg.type === 'PAGE_EVAL') return send(msg);
    return new Promise(resolve => {
      const sender = { tab: { id: 1 }, documentId: 'fixture' };
      listeners.forEach(fn => fn(msg, sender, resolve));
    });
  };
  let request, finish;
  const fetch = (url, init) => {
    request = init;
    return new Promise(resolve => { finish = resolve; });
  };
  const worker = fs.readFileSync(path.join(__dirname, '../background/background.js'), 'utf8');
  vm.runInNewContext(worker, { chrome: ctx.chrome, fetch, AbortController, AbortSignal, setTimeout, clearTimeout });
  const job = ctx.panel.discussionTick({ cid: 'test', domInline: true });
  await flush();
  ctx.panel.stop();
  assert.ok(request);
  finish(new Response('stopped', { status: 500 }));
  await job;
  assert.equal(request.signal?.aborted, true);
});

function attachVideo(ctx) {
  const video = {
    offsetHeight: 100, paused: false, dataset: {}, playbackRate: 1, muted: false,
    addEventListener() {}, pause() { this.paused = true; }, async play() { this.paused = false; }
  };
  ctx.document.querySelectorAll = sel => sel === 'video' ? [video] : [];
  ctx.events.loadstart({ target: Object.assign(video, { tagName: 'VIDEO' }) });
  return video;
}

test('停止后不再拦截播放器暂停', async () => {
  const ctx = await tab(storage({ engineRunning: true }));
  const video = attachVideo(ctx);
  ctx.panel.stop();
  video.pause();
  assert.equal(video.paused, true);
});

test('手动模式下空格按实际播放状态暂停和继续', async () => {
  const ctx = await tab(storage());
  const video = attachVideo(ctx);
  const space = () => ctx.events.keydown({ key: ' ', preventDefault() {} });
  space();
  assert.equal(video.paused, true);
  space();
  assert.equal(video.paused, false);
});

test('目录为空时保留当前运行状态且不播报完成', async () => {
  const ctx = await tab(storage({ engineRunning: true }));
  await ctx.panel.navigate();
  assert.equal(ctx.panel.running(), true);
  assert.equal(ctx.panel.logs.some(line => line.includes('封顶')), false);
  ctx.panel.stop();
});

test('非课程页面不渲染面板、不接管视频、不监听快捷键', async () => {
  const ctx = await tab(storage({ engineRunning: true }), '/home/profile');
  assert.equal(ctx.events.loadstart, undefined);
  assert.equal(ctx.events.keydown, undefined);
  assert.equal(ctx.document.hidden, undefined);
  assert.equal(ctx.intervals.length, 0);
  assert.equal(ctx.messages.length, 0);
  assert.equal(ctx.panel, undefined);
});

test('停止同步写入失败时立即停止本页，警告其他页面可能仍在运行', async () => {
  const store = storage({ engineRunning: true });
  const a = await tab(store), b = await tab(store);
  store.local.set = async () => { throw Error('存储不可用'); };
  a.console.warn = () => {};
  await a.panel.stop();
  assert.equal(a.panel.running(), false);
  assert.equal(b.panel.running(), true);
  assert.match(a.panel.logs.at(-1), /本页.*其他.*可能/);
  b.panel.stop(false);
});

test('其他入口关闭倍速与静音立即作用于当前视频', async () => {
  const store = storage({ muteOn: true, rateOn: true });
  const ctx = await tab(store);
  const video = attachVideo(ctx);
  assert.equal(video.playbackRate, 2);
  assert.equal(video.muted, true);
  await store.local.set({ muteOn: false, rateOn: false });
  assert.equal(video.playbackRate, 1);
  assert.equal(video.muted, false);
  video.playbackRate = 1.25;
  await store.local.set({ rateValue: 3 });
  assert.equal(video.playbackRate, 1.25);
});

test('停止后手动设置立即生效，且不重启引擎', async () => {
  const store = storage({ engineRunning: true, muteOn: false, rateOn: true });
  const ctx = await tab(store);
  const video = attachVideo(ctx);
  await ctx.panel.stop();
  await store.local.set({ rateValue: 1.5, muteOn: true });
  assert.equal(video.playbackRate, 1.5);
  assert.equal(video.muted, true);
  await store.local.set({ playOn: false });
  assert.equal(video.paused, true);
  await store.local.set({ playOn: true });
  assert.equal(video.paused, false);
  assert.equal(ctx.panel.running(), false);
  assert.equal(store.db.engineRunning, false);
});

test('停止后仍维护手动视频偏好，不执行旧自动任务', async () => {
  const ctx = await tab(storage({ engineRunning: true, rateValue: 1.5 }));
  const video = attachVideo(ctx);
  await ctx.panel.stop();
  video.playbackRate = 1;
  ctx.intervals[0]();
  assert.equal(video.playbackRate, 1.5);
  assert.equal(ctx.panel.running(), false);
});

test('出现视频题目时只提醒，保持弹窗和输入不变', async () => {
  const ctx = await tab(storage({ engineRunning: true }));
  const layer = { offsetHeight: 100, dataset: {}, style: {}, querySelector: () => null, querySelectorAll: () => [] };
  ctx.window.getComputedStyle = () => ({ display: 'block', visibility: 'visible' });
  ctx.document.querySelector = sel => sel.includes('#quizLayer') ? layer : null;
  ctx.intervals[0]();
  ctx.intervals[0]();
  await ctx.panel.stop();
  assert.deepEqual(layer.dataset, {});
  assert.deepEqual(layer.style, {});
  assert.equal(ctx.panel.logs.filter(line => line.includes('请手动完成视频小题')).length, 1);
});

test('用户取消讨论回复时不发送提交请求', async () => {
  const ctx = await tab(storage({ engineRunning: true }));
  ctx.window.confirm = () => false;
  ctx.reply = { ok: true, data: { choices: [{ message: { content: 'sample' } }] } };
  await ctx.panel.discussionTick({ cid: 'test', domInline: true });
  await ctx.panel.stop();
  assert.equal(ctx.messages.some(m => m.fn === 'submit'), false);
});

test('停止状态第一次写入失败后重试一次，其他页收到停止信号', async () => {
  const store = storage({ engineRunning: true });
  const a = await tab(store), b = await tab(store);
  const set = store.local.set;
  a.console.warn = () => {};
  let attempts = 0;
  store.local.set = patch => ++attempts === 1 ? Promise.reject(Error('临时故障')) : set(patch);
  await a.panel.stop();
  assert.equal(b.panel.running(), false);
  assert.equal(attempts, 2);
  assert.equal(store.db.engineRunning, false);
});

test('课程首页、公告和成绩页不加载面板、轮询或控制视频', async () => {
  for (const hash of ['', '#/notice', '#/result', '#/result?week=9']) {
    const ctx = await tab(storage({ engineRunning: true }), '/home/course/1994065504' + hash);
    assert.equal(ctx.panel, undefined);
    assert.equal(ctx.intervals.length, 0);
    assert.equal(ctx.events.play, undefined);
    assert.equal(ctx.messages.length, 0);
  }
});

test('成绩和讨论页之间切换时只启停本页，避免重复轮询', async () => {
  const store = storage({ engineRunning: true });
  const ctx = await tab(store, '/home/course/1#/result');
  for (const hash of ['#/discuss', '#/discusscom', '#/discussdetail/2']) {
    ctx.location.hash = hash;
    ctx.events.hashchange();
    await flush();
    assert.equal(ctx.panel.running(), true);
    assert.equal(ctx.intervals.length, 1);
    ctx.location.hash = '#/result';
    ctx.events.hashchange();
    await flush();
    assert.equal(ctx.panel.running(), false);
    assert.equal(ctx.intervals.length, 0);
    assert.equal(store.db.engineRunning, true);
  }
});

test('手动模式降频，启动后恢复，停止后仅保留一条慢轮询', async () => {
  const ctx = await tab(storage());
  assert.ok(ctx.intervals[0].ms > 800);
  await ctx.panel.start();
  assert.equal(ctx.intervals[0].ms, 800);
  await ctx.panel.stop();
  assert.equal(ctx.intervals.length, 1);
  assert.ok(ctx.intervals[0].ms > 800);
});

test('日志按时间记录，连续相同条目合并，最多保留最近 200 条', async () => {
  const { panel } = await tab(storage());
  for (let n = 0; n <= 200; n++) panel.log('测试 ' + n);
  panel.log('测试 200');
  assert.equal(panel.logs.length, 200);
  assert.match(panel.logs[0], /^\d\d:\d\d:\d\d 测试 1$/);
  assert.match(panel.logs.at(-1), /测试 200 ×2$/);
});

test('运行日志隐藏当前服务密钥，清空后重新计数', async () => {
  const { panel } = await tab(storage({ llmConfig: { apiKey: 'dummy-secret' } }));
  panel.log('异常 dummy-secret');
  assert.doesNotMatch(panel.logs.at(-1), /dummy-secret/);
  panel.clearLogs();
  assert.equal(panel.logs.length, 0);
  panel.log('异常 dummy-secret');
  assert.doesNotMatch(panel.logs.at(-1), /×2/);
});

test('用户确认的讨论发布等待超时，停止引擎并提示核实，避免重复发送', async () => {
  const ctx = await tab(storage({ engineRunning: true }));
  ctx.window.confirm = () => true;
  ctx.reply = { ok: true, data: { choices: [{ message: { content: 'sample' } }] } };
  let deadline, submissions = 0;
  const send = ctx.chrome.runtime.sendMessage;
  ctx.chrome.runtime.sendMessage = msg => {
    if (msg.fn !== 'submit') return send(msg);
    submissions++;
    return new Promise(() => {});
  };
  ctx.setTimeout = (fn, ms) => { if (ms === 15000) deadline = fn; };
  const route = { cid: 'test', domInline: true };
  const job = ctx.panel.discussionTick(route);
  await flush();
  assert.ok(deadline);
  deadline();
  await job;
  await ctx.panel.discussionTick(route);
  assert.equal(ctx.panel.running(), false);
  assert.equal(submissions, 1);
  assert.ok(ctx.panel.logs.some(line => line.includes('超时') && line.includes('核实')));
});

test('视频播放时每轮只查找一次视频和当前章节，不读取整页文本', async () => {
  const ctx = await tab(storage({ engineRunning: true }));
  attachVideo(ctx);
  const select = ctx.document.querySelectorAll;
  const queries = [];
  ctx.document.querySelectorAll = sel => { queries.push(sel); return select(sel); };
  let reads = 0;
  Object.defineProperty(ctx.document.body, 'innerText', { get() { reads++; return ''; } });
  ctx.intervals[0]();
  await ctx.panel.stop();
  assert.equal(reads, 0);
  assert.equal(queries.filter(sel => sel === 'video').length, 1);
  assert.equal(queries.filter(sel => sel === '.oneline.active, .basic.active').length, 1);
});
