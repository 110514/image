import { api, imageBlob } from './api.js';
import { $, badge, beginIntent, clearIntent, el, finishRejectedIntent, message, sessionStorageGet, sessionStorageSet } from './ui.js';

const statusNames = { queued: '排队中', running: '生成中', succeeded: '已完成', partial_failed: '部分失败', failed: '失败' };
const inProgress = status => ['queued', 'running'].includes(status);
const statusTone = status => inProgress(status) ? 'active' : status === 'succeeded' ? 'good' : 'error';
const dateFormatter = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

function formatDate(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? dateFormatter.format(date) : '';
}

function timeSpan(seconds) {
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分`;
}

function showEstimate(range, queueAhead) {
  if (!range || !Number.isFinite(range.low) || !Number.isFinite(range.high)) return queueAhead > 0 ? '等待队列' : '估算中';
  const low = Math.max(0, Math.ceil(range.low));
  const high = Math.max(low, Math.ceil(range.high));
  if (low === high) return `约 ${timeSpan(high)}`;
  if (high < 60) return `约 ${low}–${high} 秒`;
  return `约 ${timeSpan(low)}–${timeSpan(high)}`;
}

export class Jobs {
  constructor() {
    this.entries = [];
    this.ideas = new Map();
    this.tiles = new Map();
    this.historyRequest = 0;
    this.selection = 0;
    this.reset();
    $('refresh-jobs').addEventListener('click', () => this.loadHistory());
    $('more-jobs').addEventListener('click', () => this.loadHistory({ more: true }));
    $('new-work').addEventListener('click', () => this.close());
    $('retry-all').addEventListener('click', () => this.retry());
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.selected && !this.timerTerminal && !this.detailRequest) this.schedule(0);
    });
  }

  reset() {
    this.active = false;
    this.historyRequest++;
    this.historyBusy = false;
    this.entries = [];
    this.ideas.clear();
    this.nextCursor = null;
    this.resetRecent();
    this.close(false);
    this.renderHistory();
  }

  async start() {
    this.active = true;
    await this.loadHistory({ restore: true });
  }

  close(forget = true) {
    clearTimeout(this.timer);
    this.selection++;
    this.detailRequest?.abort();
    this.detailRequest = null;
    this.timerTerminal = false;
    this.pollDelay = 2000;
    this.selected = null;
    this.detail = null;
    this.retrying = false;
    this.releaseTiles();
    for (const id of ['results', 'progress-panel', 'job-settings', 'job-idea-panel', 'job-prompt-panel']) $(id).hidden = true;
    $('workbench').querySelector('.studio-layout').classList.remove('is-task');
    if (forget) {
      sessionStorageSet('current-job', null);
      if (this.active) {
        $('idea').focus();
        this.loadRecent();
      }
    }
  }

  releaseTiles() {
    for (const tile of this.tiles.values()) {
      tile.controller?.abort();
      if (tile.url) URL.revokeObjectURL(tile.url);
    }
    this.tiles.clear();
    $('image-grid').replaceChildren();
  }

  async loadHistory({ restore = false, more = false } = {}) {
    if (!this.active || this.historyBusy || (more && !this.nextCursor)) return;
    const request = ++this.historyRequest;
    this.historyBusy = true;
    $('refresh-jobs').disabled = $('more-jobs').disabled = true;
    message('history-message');
    try {
      const params = new URLSearchParams({ limit: '20' });
      if (more) params.set('cursor', this.nextCursor);
      const data = await api(`/jobs?${params}`);
      if (this.historyRequest !== request) return;
      const jobs = Array.isArray(data.jobs) ? data.jobs : [];
      this.entries = more ? [...new Map([...this.entries, ...jobs].map(job => [job.jobId, job])).values()] : jobs;
      this.nextCursor = data.nextCursor || null;
      this.renderHistory();
      if (restore && !this.selected) {
        const last = sessionStorageGet('current-job');
        const job = jobs.find(item => item.jobId === last) || jobs.find(item => inProgress(item.status));
        if (job?.jobId) this.select(job.jobId, job);
        else if (last) this.select(last);
      }
      if (!this.selected) this.loadRecent();
    } catch (error) {
      if (this.historyRequest !== request) return;
      message('history-message', error.message, true);
      if (restore && !this.selected && sessionStorageGet('current-job')) this.select(sessionStorageGet('current-job'));
    } finally {
      if (this.historyRequest === request) {
        this.historyBusy = false;
        $('refresh-jobs').disabled = $('more-jobs').disabled = false;
      }
    }
  }

  renderHistory() {
    const items = this.entries.map(job => {
      const line = el('div', 'row history-row');
      const headline = el('div');
      const prompt = String(job.prompt || job.modelId || '生图任务');
      const snippet = Array.from(prompt).slice(0, 55).join('');
      headline.append(el('p', 'label', snippet === prompt ? snippet : `${snippet}…`));
      const meta = [formatDate(job.createdAt), statusNames[job.status], job.modelId].filter(Boolean).join(' · ');
      if (meta) headline.append(el('p', 'sub', meta));
      const button = el('button', 'button', '查看任务');
      button.type = 'button';
      button.addEventListener('click', () => this.select(job.jobId, job, true));
      line.append(headline, button);
      return line;
    });
    $('history-list').replaceChildren(...(items.length ? items : [el('p', 'sub', '生成的图片和任务会显示在这里。')]));
    $('more-jobs').hidden = !this.nextCursor;
  }

  resetRecent() {
    this.recentController?.abort();
    this.recentController = null;
    this.recentSignature = '';
    for (const url of this.recentUrls || []) URL.revokeObjectURL(url);
    this.recentUrls = [];
    $('recent-images').replaceChildren();
    $('recent-images').hidden = true;
  }

  async loadRecent() {
    const latest = this.entries.find(job => Number(job.succeeded) > 0);
    if (!latest) { this.resetRecent(); return; }
    const signature = `${latest.jobId}:${latest.succeeded}`;
    if (signature === this.recentSignature) return;
    this.resetRecent();
    this.recentSignature = signature;
    const controller = new AbortController();
    this.recentController = controller;
    try {
      const detail = await api(`/jobs/${encodeURIComponent(latest.jobId)}`, { signal: controller.signal });
      const photos = (detail.images || []).filter(image => image.status === 'succeeded').slice(0, 3);
      const tiles = await Promise.all(photos.map(async image => {
        try {
          const blob = await imageBlob(latest.jobId, image.slot, { signal: controller.signal });
          if (controller.signal.aborted) return null;
          const url = URL.createObjectURL(blob);
          this.recentUrls.push(url);
          const tile = el('button', 'image-tile recent-image');
          tile.type = 'button';
          tile.setAttribute('aria-label', `查看最近生成的第 ${image.slot} 张图片及任务`);
          tile.addEventListener('click', () => this.select(latest.jobId, detail, true));
          const cover = el('span', 'image-cover loaded');
          const picture = el('img');
          picture.src = url;
          picture.alt = `最近生成 · 第 ${image.slot} 张`;
          cover.append(picture);
          tile.append(cover, el('span', 'recent-caption', `第 ${image.slot} 张`));
          return tile;
        } catch { return null; }
      }));
      if (controller.signal.aborted) return;
      const previews = tiles.filter(Boolean);
      $('recent-images').replaceChildren(...previews);
      $('recent-images').hidden = previews.length === 0;
      if (!previews.length) this.recentSignature = '';
    } catch {
      if (!controller.signal.aborted) this.resetRecent();
    }
  }

  select(jobId, initial = {}, focus = false, idea = '') {
    if (!this.active || !jobId) return;
    this.close(false);
    this.resetRecent();
    this.selected = jobId;
    if (idea) this.ideas.set(jobId, idea);
    sessionStorageSet('current-job', jobId);
    this.detail = { jobId, ...initial };
    this.render();
    if (focus) {
      $('progress-panel').tabIndex = -1;
      $('progress-panel').focus();
    }
    this.poll(this.selection);
  }

  schedule(delay) {
    clearTimeout(this.timer);
    const sequence = this.selection;
    this.timer = setTimeout(() => this.poll(sequence), Math.max(delay, document.hidden ? 10000 : 0));
  }

  async poll(sequence) {
    if (!this.selected || this.selection !== sequence || this.detailRequest) return;
    const controller = new AbortController();
    this.detailRequest = controller;
    try {
      const detail = await api(`/jobs/${encodeURIComponent(this.selected)}`, { signal: controller.signal });
      if (this.selection !== sequence) return;
      this.detail = { ...this.detail, ...detail };
      this.timerTerminal = !inProgress(this.detail.status);
      this.pollDelay = Math.min(30000, Math.max(750, Number(detail.pollAfterMs) || 2000));
      message('job-message');
      this.render();
      if (!this.timerTerminal) this.schedule(this.pollDelay);
      else this.loadHistory();
    } catch (error) {
      if (this.selection !== sequence || error.name === 'AbortError') return;
      if (error.status === 404) {
        this.timerTerminal = true;
        sessionStorageSet('current-job', null);
        message('job-message', '这个任务已不可用。可返回创作或查看其他任务。', true);
        return;
      }
      message('job-message', '正在重连，页面保留最近一次的任务状态。', true);
      this.pollDelay = Math.min(30000, this.pollDelay * 2);
      this.schedule(Math.max(this.pollDelay, error.retryAfterMs || 0));
    } finally {
      if (this.detailRequest === controller) this.detailRequest = null;
    }
  }

  render() {
    const job = this.detail;
    const requested = Number(job.requested ?? job.count) || 0;
    const complete = Number(job.succeeded) || 0;
    const failed = Number(job.failed) || 0;
    const running = inProgress(job.status);
    const idea = this.ideas.get(job.jobId);
    $('workbench').querySelector('.studio-layout').classList.add('is-task');
    $('job-idea-panel').hidden = !idea;
    $('job-idea').textContent = idea || '';
    $('job-prompt-panel').hidden = !job.prompt;
    $('job-prompt').textContent = job.prompt || '';
    $('progress-panel').hidden = false;
    $('results').hidden = false;
    $('new-work').hidden = false;
    badge($('job-status'), statusNames[job.status] || '读取中', job.status ? statusTone(job.status) : 'neutral');
    $('eta-label').hidden = !running;
    $('eta').textContent = running ? showEstimate(job.estimatedRemainingSeconds, job.queueAhead) : statusNames[job.status] || '读取任务';
    $('eta-description').textContent = running
      ? (job.queueAhead > 0 ? `前方还有 ${job.queueAhead} 个任务` : job.estimatedRemainingSeconds ? '根据近期同模型任务的耗时估算。' : '等待服务商状态或耗时样本。')
      : '';
    $('job-progress').max = requested || 1;
    $('job-progress').value = complete;
    const completedLabel = requested ? `${complete} / ${requested} 张` : '—';
    $('job-completed').textContent = completedLabel;
    const resultLabel = requested ? `已完成 ${completedLabel}${failed ? `，失败 ${failed} 张` : ''}` : '正在读取图片状态。';
    if ($('result-label').textContent !== resultLabel) $('result-label').textContent = resultLabel;
    const details = [['生图模型', job.modelId], ['图片尺寸', job.size || (job.modelId && '服务商默认')], ['生成张数', requested && `${requested} 张`]].filter(([, value]) => value);
    $('job-settings').hidden = !details.length;
    $('job-details').replaceChildren(...details.map(([label, value]) => {
      const row = el('div');
      row.append(el('dt', '', label), el('dd', '', value));
      return row;
    }));
    const images = Array.from({ length: requested }, (_, index) => {
      const slot = index + 1;
      return job.images?.find(item => Number(item.slot) === slot) || { slot, status: 'queued' };
    });
    $('slot-states').replaceChildren(...images.map(image => {
      const row = el('li', 'row');
      row.append(el('span', '', `第 ${image.slot} 张`), badge(el('span'), statusNames[image.status] || '等待中', statusTone(image.status)));
      return row;
    }));
    this.renderImages(images);
    const canRetry = this.retrySlots().length > 0;
    $('retry-all').hidden = !canRetry;
    $('retry-all').disabled = this.retrying;
  }

  renderImages(images) {
    images.forEach(image => {
      const fingerprint = JSON.stringify([image.status, image.imagePath, image.error?.message, image.error?.retryable]);
      const previous = this.tiles.get(image.slot);
      if (previous?.fingerprint === fingerprint) return;
      if (previous) {
        previous.controller?.abort();
        if (previous.url) URL.revokeObjectURL(previous.url);
      }
      const figure = el('figure', 'image-tile');
      const cover = el('div', 'image-cover', image.error?.message || statusNames[image.status] || '等待中');
      const caption = el('figcaption', 'row');
      caption.append(el('span', '', `第 ${image.slot} 张`));
      figure.append(cover, caption);
      if (previous) previous.figure.replaceWith(figure);
      else $('image-grid').append(figure);
      const tile = { fingerprint, figure, controller: null, url: null };
      this.tiles.set(image.slot, tile);
      if (image.status !== 'succeeded') return;
      const jobId = this.selected;
      const download = el('button', 'button', '下载');
      download.type = 'button';
      download.setAttribute('aria-label', `下载第 ${image.slot} 张图片`);
      download.addEventListener('click', () => this.download(jobId, image.slot, download));
      caption.append(download);
      const controller = new AbortController();
      tile.controller = controller;
      cover.textContent = '正在读取图片…';
      imageBlob(jobId, image.slot, { signal: controller.signal }).then(blob => {
        if (controller.signal.aborted) return;
        tile.url = URL.createObjectURL(blob);
        const link = el('a');
        link.href = tile.url;
        link.target = '_blank';
        link.rel = 'noopener';
        const picture = el('img');
        picture.src = tile.url;
        picture.alt = `查看第 ${image.slot} 张原图`;
        link.append(picture);
        cover.classList.add('loaded');
        cover.replaceChildren(link);
      }).catch(error => {
        if (controller.signal.aborted) return;
        cover.textContent = error.status === 410 ? '图片已过期' : '预览载入失败';
        if (error.status === 410) download.disabled = true;
      });
    });
  }

  async download(jobId, slot, button) {
    button.disabled = true;
    message('image-message');
    try {
      const blob = await imageBlob(jobId, slot, { download: true });
      if (this.selected !== jobId) return;
      const type = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif' }[blob.type] || 'png';
      const url = URL.createObjectURL(blob);
      const link = el('a');
      link.href = url;
      link.download = `image-${jobId}-${slot}.${type}`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (error) {
      if (this.selected === jobId) message('image-message', error.status === 410 ? '这张图片已超过保存期限。' : error.message, true);
    } finally {
      if (this.selected === jobId) button.disabled = false;
    }
  }

  retrySlots() {
    if (!this.detail || inProgress(this.detail.status)) return [];
    return (this.detail.images || []).filter(image => image.status === 'failed' && image.error?.retryable).map(image => image.slot);
  }

  async retry() {
    const slots = this.retrySlots();
    if (!slots.length || this.retrying) return;
    const jobId = this.selected;
    const selection = this.selection;
    const intent = `retry-${jobId}`;
    const body = { slots };
    this.retrying = true;
    $('retry-all').disabled = true;
    message('image-message');
    try {
      const key = await beginIntent(intent, body);
      if (this.selection !== selection) return;
      const result = await api(`/jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST', body, key });
      clearIntent(intent);
      if (this.selection !== selection) return;
      this.select(result.jobId, { ...result, prompt: this.detail.prompt, modelId: this.detail.modelId, size: this.detail.size, requested: slots.length }, true, this.ideas.get(jobId));
      this.loadHistory();
    } catch (error) {
      finishRejectedIntent(intent, error);
      if (this.selection === selection) message('image-message', error.message, true);
    } finally {
      if (this.selection === selection) {
        this.retrying = false;
        $('retry-all').disabled = false;
      }
    }
  }
}