'use strict';

const $ = (id) => document.getElementById(id);
// Status Banner：按消息首字符分级（✅→成功 / ❌→失败 / ⚠️→警告 / 其他→中性）
const status = (t) => {
  const el = $('status');
  el.hidden = false;
  el.classList.add('show');
  el.classList.remove('ok', 'err', 'warn', 'info');
  el.classList.add(
    /^[✅✓]/.test(t) ? 'ok'
      : /^[❌×]/.test(t) ? 'err'
        : /^[⚠]/.test(t) ? 'warn'
          : 'info');
  el.textContent = t;
};

const TOGGLES = {
  'rate-on': 'rateOn',
  'mute-on': 'muteOn',
  'play-on': 'playOn',
  'continue-on': 'continueOn',
  'popup-on': 'popupReminderOn',
  'disc-on': 'discussionOn'
};

// 每个设置窗口记录自己的初始版本，避免用陈旧表单覆盖其他窗口的保存。
let baseline;
function snapshot(config) {
  return JSON.stringify([config?.baseUrl || '', config?.apiKey || '', config?.model || '']);
}

// 即时保存的偏好跟随其他窗口更新，AI 表单保留本窗口的未保存输入。
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const [id, key] of Object.entries(TOGGLES)) {
    if (changes[key]) $(id).checked = changes[key].newValue !== false;
  }
  if (changes.rateValue) $('rate-value').value = String(changes.rateValue.newValue ?? 2);
});

async function load() {
  const items = await chrome.storage.local.get(['llmConfig', ...Object.values(TOGGLES), 'rateValue']);
  const c = items.llmConfig || {};
  baseline = snapshot(c);
  $('baseurl').value = c.baseUrl || '';
  $('apikey').value = c.apiKey || '';
  $('model').value = c.model || '';
  for (const [id, key] of Object.entries(TOGGLES)) $(id).checked = items[key] !== false;
  $('rate-value').value = String(items.rateValue ?? 2);
}

function readConfig(allowClear) {
  const baseUrl = $('baseurl').value.trim();
  const apiKey = $('apikey').value.trim();
  const model = $('model').value.trim();
  if (allowClear && !baseUrl && !apiKey && !model) return null;
  if (!baseUrl || !apiKey) throw new Error('请填写 Base URL 和 API Key');
  let url;
  try { url = new URL(baseUrl); } catch { /* 下面统一提示 */ }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('请输入有效的 HTTP 或 HTTPS 服务地址');
  }
  return { baseUrl, apiKey, model };
}

async function configure(testOnly) {
  const save = $('btn-save');
  const test = $('btn-test');
  save.disabled = test.disabled = true;
  try {
    const config = readConfig(!testOnly);
    if (config) {
      const origin = new URL(config.baseUrl).origin + '/*';
      const granted = await chrome.permissions.request({ origins: [origin] });
      if (!granted) throw new Error('未获得该域名的跨域权限，原配置保持不变');
    }

    if (!testOnly) {
      await navigator.locks.request('uooc-llm-config', async () => {
        const current = await chrome.storage.local.get('llmConfig');
        const latest = snapshot(current.llmConfig);
        const next = snapshot(config);
        if (latest !== baseline && latest !== next) {
          status('⚠️ 其他窗口已更改配置。为避免覆盖，本次未保存。请保留需要的输入，刷新后重试。');
          return;
        }
        if (next !== latest) await chrome.storage.local.set({ llmConfig: config });
        baseline = next;
        status(config ? '✅ 配置已保存' : '✅ AI 配置已清空');
      });
      return;
    }

    status('⏳ 测试中...');
    const res = await chrome.runtime.sendMessage({ type: 'LLM_TEST', config });
    if (!res?.ok) throw new Error(res?.error || '服务无响应');
    status('✅ 连接成功，模型返回：' + res.text.slice(0, 50) + '（测试不会保存配置）');
  } catch (e) {
    status((testOnly ? '❌ 连接失败：' : '❌ 保存失败：') + e.message);
  } finally {
    save.disabled = test.disabled = false;
  }
}

$('btn-save').onclick = () => configure(false);
$('btn-test').onclick = () => configure(true);

for (const [id, key] of Object.entries(TOGGLES)) {
  $(id).addEventListener('change', (e) => chrome.storage.local.set({ [key]: e.target.checked }));
}
$('rate-value').addEventListener('change', (e) =>
  chrome.storage.local.set({ rateValue: Number(e.target.value) || 2 }));

document.getElementById('opt-ver').textContent = 'v' + chrome.runtime.getManifest().version;

$('btn-save').disabled = $('btn-test').disabled = true;
load().then(() => {
  $('btn-save').disabled = $('btn-test').disabled = false;
}).catch(e => status('❌ 读取设置失败，请重新打开设置页。' + e.message));
