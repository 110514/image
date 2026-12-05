import { api, setSession } from './api.js';
import { Jobs } from './jobs.js';
import { $, badge, beginIntent, clearIntent, el, finishRejectedIntent, message, sessionStorageSet } from './ui.js';

const state = {
  session: false,
  epoch: 0,
  provider: null,
  models: [],
  providerReadOnly: true,
  providerBusy: false,
  probePending: false,
  optimizing: false,
  generating: false,
};
const jobs = new Jobs();
const input = $('idea');
const prompt = $('prompt');
const modelSelect = $('image-model');
const sizeSelect = $('size');
const countInputs = [];

for (let count = 1; count <= 4; count++) {
  const label = el('label', 'count-option');
  const radio = el('input');
  radio.type = 'radio';
  radio.name = 'count';
  radio.value = String(count);
  radio.checked = count === 1;
  radio.addEventListener('change', updateActions);
  label.append(radio, el('span', 'button', `${count} 张`));
  $('count-options').append(label);
  countInputs.push(radio);
}

function route() {
  const providerPage = state.session && location.hash === '#provider';
  $('sign-in').hidden = state.session;
  $('workbench').hidden = !state.session || providerPage;
  $('provider').hidden = !providerPage;
  $('logout').hidden = $('provider-link').hidden = $('connection').hidden = !state.session;
  for (const [id, active] of [['studio-link', !providerPage], ['provider-link', providerPage]]) {
    const link = $(id);
    link.classList.toggle('is-active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  document.title = `${providerPage ? '服务商设置' : 'AI 生图工作台'} · iouu.cc`;
}

function expired() {
  setSession('');
  state.epoch++;
  state.session = false;
  state.provider = null;
  state.models = [];
  state.providerReadOnly = true;
  state.providerBusy = state.probePending = state.optimizing = state.generating = false;
  input.value = '';
  prompt.value = '';
  $('password').value = '';
  $('manual-model').value = '';
  $('probe-size').value = '';
  $('probe-size-field').hidden = true;
  $('verify-purpose').value = 'prompt_optimization';
  $('base-url').value = '';
  clearPasswordInput();
  if ($('paid-dialog').open) $('paid-dialog').close('cancel');
  jobs.reset();
  for (const id of ['login-message', 'provider-message', 'defaults-message', 'verify-message', 'optimize-message', 'generate-message']) message(id);
  renderProvider();
  route();
}

async function enter(data) {
  if (!data?.csrfToken) throw new Error('登录接口未返回有效的会话令牌。');
  setSession(data.csrfToken, () => {
    expired();
    message('login-message', '会话已过期，请重新登录。', true);
  });
  state.session = true;
  const epoch = ++state.epoch;
  message('global-message');
  route();
  await Promise.all([loadProvider(epoch), jobs.start()]);
}

async function initialize() {
  message('global-message', '正在检查登录状态…');
  try {
    await enter(await api('/session', { session: true }));
  } catch (error) {
    expired();
    message('global-message', error.status === 401 ? '' : error.message, true);
  }
}

function clearPasswordInput() {
  $('api-key').value = '';
  $('api-key').type = 'password';
  $('show-key').textContent = '显示';
  $('show-key').setAttribute('aria-pressed', 'false');
}

$('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.submitter || $('login-form').querySelector('[type=submit]');
  if (button.disabled) return;
  const password = $('password').value;
  $('password').value = '';
  button.disabled = true;
  message('login-message', '正在登录…');
  try {
    await enter(await api('/session', { method: 'POST', body: { password }, session: true }));
    message('login-message');
  } catch (error) {
    message('login-message', error.status === 401 ? '工作台密码不正确。' : error.message, true);
    $('password').focus();
  } finally {
    button.disabled = false;
  }
});

$('logout').addEventListener('click', async () => {
  if ($('logout').disabled) return;
  $('logout').disabled = true;
  try {
    await api('/session', { method: 'DELETE', session: true });
    expired();
    sessionStorageSet('current-job', null);
    message('global-message', '已退出工作台。');
  } catch (error) {
    if (error.status === 401) { expired(); sessionStorageSet('current-job', null); }
    message('global-message', error.status === 401 ? '会话已结束。' : error.message, error.status !== 401);
  } finally {
    $('logout').disabled = false;
  }
});

window.addEventListener('hashchange', route);

function updateProvider(config, preserveModelCache = false) {
  const previous = state.provider?.providerRevision;
  const provider = config?.providerRevision ? config : config?.provider || null;
  state.provider = provider;
  if (Array.isArray(provider?.models)) state.models = provider.models;
  else if (!preserveModelCache || previous !== provider?.providerRevision) state.models = [];
  $('base-url').value = provider?.baseUrl || '';
  $('adapter').value = provider?.adapter || 'openai-compatible';
  renderProvider();
}

async function loadProvider(epoch) {
  state.providerReadOnly = true;
  renderProvider();
  try {
    const data = await api('/provider');
    if (state.epoch !== epoch) return;
    state.providerReadOnly = false;
    updateProvider(data);
  } catch (error) {
    if (state.epoch === epoch) message('global-message', `无法读取服务商设置。${error.message} 可刷新页面重试。`, true);
  }
}

function discoveryBadge() {
  const provider = state.provider;
  if (!provider?.hasKey) return ['未配置', 'neutral'];
  if (provider.discoveryStatus === 'available') return ['连接成功', 'good'];
  if (provider.discoveryStatus === 'auth_failed') return ['认证失败', 'error'];
  if (provider.discoveryStatus === 'unavailable') return ['模型列表不可用', 'neutral'];
  return ['已保存 · 待测试', 'neutral'];
}

function fillSelect(select, options, placeholder, desired) {
  const first = el('option', '', placeholder);
  first.value = '';
  select.replaceChildren(first, ...options.map(([value, name]) => {
    const option = el('option', '', name);
    option.value = value;
    return option;
  }));
  select.value = options.some(([value]) => value === desired) ? desired : '';
}

function supported(purpose) {
  return state.models.filter(model => model[purpose] === 'supported');
}

function currentModel() {
  return supported('imageGeneration').find(model => model.id === modelSelect.value);
}

function promptModel() {
  return supported('promptOptimization').find(model => model.id === state.provider?.promptModelId);
}

function renderProvider({ useDefault = false } = {}) {
  const provider = state.provider;
  const connected = Boolean(provider?.hasKey);
  const [label, tone] = discoveryBadge();
  $('setup-provider').hidden = state.providerReadOnly || supported('imageGeneration').length > 0;
  badge($('provider-status'), label, tone);
  badge($('connection'), label === '连接成功' ? '服务商已连接' : label, tone);
  $('provider-summary').textContent = connected ? 'OpenAI 兼容 API' : '尚未配置 API 连接';
  $('api-key').placeholder = connected ? '已配置 · 如需替换请填写新密钥' : '输入服务商 API Key';
  $('key-note').textContent = connected ? '密钥已保存在服务端。地址不变时留空可沿用密钥。' : '密钥交给服务端保存，页面只显示配置状态。';
  const imageOptions = supported('imageGeneration').map(model => [model.id, model.id]);
  const textOptions = supported('promptOptimization').map(model => [model.id, model.id]);
  fillSelect($('default-prompt'), textOptions, '无默认提示词模型', provider?.promptModelId);
  fillSelect($('default-image'), imageOptions, '无默认生图模型', provider?.imageModelId);
  const oldModel = useDefault ? '' : modelSelect.value;
  const fallback = imageOptions.length === 1 ? imageOptions[0][0] : '';
  const desired = [oldModel, provider?.imageModelId, fallback].find(choice => imageOptions.some(([id]) => id === choice));
  fillSelect(modelSelect, imageOptions, '请选择已验证的生图模型', desired);
  modelSelect.disabled = imageOptions.length === 0;
  renderSizes(oldModel === modelSelect.value);
  renderModelList();
  renderProviderBusy();
}

function renderSizes(preserve = false) {
  const model = currentModel();
  const oldSize = preserve ? sizeSelect.value : '';
  const options = (model?.sizes || []).map(size => [size, size.replace(/[x×]/i, ' × ')]);
  fillSelect(sizeSelect, options, model ? '使用服务商默认尺寸' : '选择生图模型后可用', options.some(([size]) => size === oldSize) ? oldSize : options[0]?.[0]);
  if (options.length) sizeSelect.options[0].disabled = true;
  sizeSelect.disabled = options.length === 0;
  sizeSelect.required = options.length > 0;
  const maxCount = model ? Math.max(1, Math.min(4, Number(model.maxImagesPerJob) || 4)) : 0;
  countInputs.forEach((radio, index) => { radio.disabled = index >= maxCount; });
  if (!countInputs.some(radio => radio.checked && !radio.disabled)) countInputs[0].checked = true;
  updateActions();
}

function renderModelList() {
  const list = $('model-list');
  if (!state.models.length) {
    list.replaceChildren(el('p', 'sub', state.provider?.hasKey ? '测试连接获取模型，或手动添加模型 ID。' : '保存连接后可获取模型。'));
    return;
  }
  const nodes = state.models.map(model => {
    const row = el('div', 'model-row');
    row.append(el('h3', '', model.id));
    const tags = el('div', 'model-badges');
    const labels = [['promptOptimization', '提示词'], ['imageGeneration', '生图']];
    for (const [key, name] of labels) {
      const verified = model[key];
      const label = verified === 'supported' ? `${name}可用` : verified === 'unsupported' ? `${name}不支持` : `${name}待验证`;
      tags.append(badge(el('span'), label, verified === 'supported' ? 'good' : 'neutral'));
    }
    if (model.id === state.provider?.promptModelId) tags.append(badge(el('span'), '提示词默认', 'active'));
    if (model.id === state.provider?.imageModelId) tags.append(badge(el('span'), '生图默认', 'active'));
    const verify = el('button', 'button', '选择验证');
    verify.type = 'button';
    verify.disabled = state.providerBusy || state.probePending;
    verify.setAttribute('aria-label', `选择验证 ${model.id}`);
    verify.addEventListener('click', () => {
      $('manual-model').value = model.id;
      $('verify-purpose').value = model.promptOptimization === 'supported' && model.imageGeneration !== 'supported' ? 'image_generation' : 'prompt_optimization';
      showProbeSize();
      $('verify-purpose').focus();
    });
    row.append(tags, verify);
    return row;
  });
  list.replaceChildren(...nodes);
}

function renderProviderBusy() {
  const disabled = !state.provider?.hasKey || state.providerBusy;
  $('provider-form').querySelector('[type=submit]').disabled = state.providerReadOnly || state.providerBusy;
  for (const id of ['discover', 'refresh-models', 'save-defaults']) $(id).disabled = disabled;
  $('verify-button').disabled = disabled || state.probePending;
  $('base-url').readOnly = state.providerBusy;
  $('api-key').readOnly = state.providerBusy;
  $('default-prompt').disabled = state.providerBusy;
  $('default-image').disabled = state.providerBusy;
  $('model-list').querySelectorAll('button').forEach(button => { button.disabled = disabled || state.probePending; });
}

async function providerOperation(id, pendingText, operation) {
  if (!state.session || state.providerBusy) return;
  const epoch = state.epoch;
  state.providerBusy = true;
  renderProviderBusy();
  message(id, pendingText);
  try {
    await operation(epoch);
  } catch (error) {
    if (state.epoch === epoch) message(id, error.message, true);
  } finally {
    if (state.epoch === epoch) {
      state.providerBusy = false;
      renderProviderBusy();
    }
  }
}

$('provider-form').addEventListener('submit', event => {
  event.preventDefault();
  if (state.providerReadOnly) return;
  const previous = state.provider;
  const baseUrl = $('base-url').value.trim();
  const apiKey = $('api-key').value.trim();
  if ((!previous?.hasKey || previous.baseUrl !== baseUrl) && !apiKey) {
    message('provider-message', '首次保存或更换 API 地址时，请填写 API Key。', true);
    $('api-key').focus();
    return;
  }
  const body = { expectedRevision: previous?.providerRevision || null, adapter: $('adapter').value, baseUrl };
  if (apiKey) body.apiKey = apiKey;
  clearPasswordInput();
  providerOperation('provider-message', '正在保存连接…', async epoch => {
    try {
      const data = await api('/provider', { method: 'PUT', body });
      if (state.epoch !== epoch) return;
      updateProvider(data, previous?.providerRevision === data.providerRevision);
      message('provider-message', '连接已保存。可测试连接并获取模型。');
    } catch (error) {
      if (error.status === 409 && state.epoch === epoch) await loadProvider(epoch);
      throw error;
    }
  });
});

function discover(id) {
  const provider = state.provider;
  if (!provider?.hasKey) return;
  if ($('base-url').value.trim() !== provider.baseUrl || $('api-key').value.trim()) {
    message(id, '请先保存连接更改，再测试当前连接。', true);
    return;
  }
  providerOperation(id, '正在测试连接并获取模型…', async epoch => {
    const result = await api('/provider/discover', { method: 'POST', body: { providerRevision: provider.providerRevision } });
    if (state.epoch !== epoch) return;
    if (Array.isArray(result.models)) state.models = result.models;
    state.provider = { ...provider, discoveryStatus: result.discoveryStatus, checkedAt: result.checkedAt };
    renderProvider();
    const ok = result.discoveryStatus === 'available';
    const desc = result.issue?.message || (result.discoveryStatus === 'auth_failed' ? 'API Key 未通过服务商验证。' : '模型列表暂不可用，可手动填写模型 ID。');
    message(id, ok ? `连接成功，找到 ${state.models.length} 个模型。` : desc, !ok);
  });
}

$('discover').addEventListener('click', () => discover('provider-message'));
$('refresh-models').addEventListener('click', () => discover('defaults-message'));
$('show-key').addEventListener('click', () => {
  const visible = $('api-key').type === 'password';
  $('api-key').type = visible ? 'text' : 'password';
  $('show-key').textContent = visible ? '隐藏' : '显示';
  $('show-key').setAttribute('aria-pressed', String(visible));
});

$('defaults-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!state.provider?.hasKey) return;
  const body = {
    providerRevision: state.provider.providerRevision,
    promptModelId: $('default-prompt').value || null,
    imageModelId: $('default-image').value || null,
  };
  providerOperation('defaults-message', '正在保存默认模型…', async epoch => {
    const data = await api('/provider/default-models', { method: 'PUT', body });
    if (state.epoch !== epoch) return;
    state.provider = { ...state.provider, ...data };
    if (Array.isArray(data.models)) state.models = data.models;
    renderProvider({ useDefault: true });
    message('defaults-message', '默认模型已保存。');
  });
});

function showProbeSize() {
  const image = $('verify-purpose').value === 'image_generation';
  $('probe-size-field').hidden = !image;
  $('probe-size').disabled = !image;
}

$('verify-purpose').addEventListener('change', showProbeSize);
showProbeSize();

function confirmPaidProbe(modelId) {
  const dialog = $('paid-dialog');
  $('paid-model').textContent = modelId;
  dialog.returnValue = 'cancel';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'accept'), { once: true });
    dialog.showModal();
  });
}

$('verify-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!state.provider?.hasKey || state.providerBusy || state.probePending) return;
  const modelId = $('manual-model').value.trim();
  if (!modelId) { $('manual-model').focus(); return; }
  const epoch = state.epoch;
  const purpose = $('verify-purpose').value;
  const body = { providerRevision: state.provider.providerRevision, modelId, purpose };
  const paid = purpose === 'image_generation';
  if (paid) {
    const size = $('probe-size').value.trim().replace(/[X×]/, 'x');
    if (size) body.size = size;
    state.probePending = true;
    renderProviderBusy();
    const confirmed = await confirmPaidProbe(modelId);
    if (state.epoch !== epoch) return;
    state.probePending = false;
    renderProviderBusy();
    if (!confirmed) return;
    body.confirmPaidProbe = true;
  }
  providerOperation('verify-message', '正在验证模型…', async operationEpoch => {
    const name = 'paid-model-probe';
    const key = paid ? await beginIntent(name, body) : undefined;
    if (state.epoch !== operationEpoch) return;
    try {
      const result = await api('/provider/check-model', { method: 'POST', body, key });
      if (paid) clearIntent(name);
      if (state.epoch !== operationEpoch) return;
      if (!result?.model) throw new Error('API 未返回模型能力。');
      state.models = [...new Map([...state.models, result.model].map(model => [model.id, model])).values()];
      renderProvider();
      const capability = result.model[paid ? 'imageGeneration' : 'promptOptimization'];
      const verified = capability === 'supported';
      message('verify-message', verified ? `模型 ${modelId} 已验证，可设为默认。` : result.issue?.message || `本次未确认模型 ${modelId} 的${paid ? '生图' : '提示词优化'}能力。`, !verified);
    } catch (error) {
      if (paid) finishRejectedIntent(name, error);
      throw error;
    }
  });
});

function chosenCount() {
  return Number(countInputs.find(radio => radio.checked && !radio.disabled)?.value) || 1;
}

function updateActions() {
  const length = Array.from(input.value).length;
  $('idea-length').textContent = `${length} 字`;
  const model = currentModel();
  const textModel = promptModel();
  const count = chosenCount();
  const hasText = Boolean(prompt.value.trim() || input.value.trim());
  $('optimize').disabled = !textModel || !input.value.trim() || state.optimizing;
  $('optimize').textContent = state.optimizing ? '正在优化…' : '✦ 优化提示词';
  $('use-original').disabled = !input.value.trim();
  $('prompt-model-label').textContent = textModel ? `提示词模型 · ${textModel.id}` : '可在服务商设置中选择默认提示词模型';
  $('generate').disabled = !model || !hasText || state.generating;
  $('generate').textContent = state.generating ? '正在提交…' : `生成 ${count} 张图片 →`;
  $('generate-hint').textContent = model ? '提交任务后将显示当前阶段和预计剩余时间。' : '请先配置并验证生图模型。';
}

input.addEventListener('input', updateActions);
prompt.addEventListener('input', updateActions);
modelSelect.addEventListener('change', () => renderSizes());
$('use-original').addEventListener('click', () => { prompt.value = input.value; updateActions(); prompt.focus(); });

$('optimize').addEventListener('click', async () => {
  const model = promptModel();
  const idea = input.value.trim();
  if (!model || !idea || state.optimizing) return;
  const epoch = state.epoch;
  const originalPrompt = prompt.value;
  const body = { providerRevision: state.provider.providerRevision, modelId: model.id, input: idea };
  if (currentModel()) body.imageModelId = currentModel().id;
  state.optimizing = true;
  updateActions();
  message('optimize-message', '正在整理提示词…');
  try {
    const result = await api('/prompts/optimize', { method: 'POST', body });
    if (state.epoch !== epoch) return;
    if (prompt.value !== originalPrompt || input.value.trim() !== idea) {
      message('optimize-message', '编辑内容已变化，请按当前需求再次优化。');
      return;
    }
    if (!result?.prompt?.trim()) throw new Error('服务商没有返回有效提示词。');
    prompt.value = result.prompt;
    const notes = Array.isArray(result.notes) ? result.notes.filter(note => typeof note === 'string').join(' ') : '';
    message('optimize-message', notes || '提示词已优化，可以继续编辑。');
  } catch (error) {
    if (state.epoch === epoch) message('optimize-message', error.message, true);
  } finally {
    if (state.epoch === epoch) {
      state.optimizing = false;
      updateActions();
    }
  }
});

$('generate-form').addEventListener('submit', async event => {
  event.preventDefault();
  const model = currentModel();
  const idea = input.value.trim();
  const text = prompt.value.trim() || idea;
  if (!model || !text || state.generating) return;
  const epoch = state.epoch;
  const body = { providerRevision: state.provider.providerRevision, modelId: model.id, prompt: text, count: chosenCount() };
  if (sizeSelect.value) body.size = sizeSelect.value;
  state.generating = true;
  updateActions();
  message('generate-message');
  try {
    const key = await beginIntent('generate', body);
    if (state.epoch !== epoch) return;
    const job = await api('/jobs', { method: 'POST', body, key });
    if (!job?.jobId) throw new Error('暂时无法确认任务是否已接收。可用相同参数重试确认。');
    clearIntent('generate');
    if (state.epoch !== epoch) return;
    jobs.select(job.jobId, { ...body, ...job }, true, idea);
    jobs.loadHistory();
  } catch (error) {
    finishRejectedIntent('generate', error);
    if (state.epoch === epoch) message('generate-message', error.message, true);
  } finally {
    if (state.epoch === epoch) {
      state.generating = false;
      updateActions();
    }
  }
});

renderProvider();
initialize();