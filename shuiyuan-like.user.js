// ==UserScript==
// @name         水源顺序点赞助手
// @namespace    shuiyuan-sequential-like
// @version      1.1.3
// @description  按话题楼层或指定用户最新发言顺序点赞，跳过已赞，限流等待，额度用完停止。
// @match        https://shuiyuan.sjtu.edu.cn/*
// @run-at       document-idle
// @grant        none
// @noframes
// @license      MIT
// @homepageURL  https://github.com/Aletheiar/shuiyuan-like-helper
// @supportURL   https://github.com/Aletheiar/shuiyuan-like-helper/issues
// @downloadURL  https://raw.githubusercontent.com/Aletheiar/shuiyuan-like-helper/main/shuiyuan-like.user.js
// @updateURL    https://raw.githubusercontent.com/Aletheiar/shuiyuan-like-helper/main/shuiyuan-like.user.js
// ==/UserScript==

(function () {
  'use strict';

  const LIKE = 2;

  function parseTopicId(pathname) {
    const parts = pathname.split('/').filter(Boolean);
    if (parts[0] !== 't') return null;
    const value = /^\d+$/.test(parts[1] || '') ? parts[1] : parts[2];
    const id = Number(value);
    return /^\d+$/.test(value || '') && Number.isSafeInteger(id) && id > 0 ? id : null;
  }

  function normalizeConfig(raw) {
    function floor(value, fallback, label) {
      if (value === undefined || value === null || String(value).trim() === '') return fallback;
      if (!/^\d+$/.test(String(value).trim()) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
        throw new Error(`${label}必须是大于等于 1 的整数。`);
      }
      return Number(value);
    }
    const from = floor(raw.from, 1, '起始楼层');
    const to = floor(raw.to, null, '结束楼层');
    if (to !== null && from > to) throw new Error('起始楼层不能大于结束楼层。');
    const seconds = raw.interval === undefined || String(raw.interval).trim() === '' ? 1.8 : Number(raw.interval);
    if (!Number.isFinite(seconds) || seconds < 0.1 || seconds > 5) throw new Error('点赞间隔请设为 0.1～5 秒。');
    const usernames = [...new Set(String(raw.usernames || '').split(/[\s,，;；]+/)
      .map(s => s.replace(/^@/, '').toLowerCase()).filter(Boolean))];
    return { from, to, usernames, interval: Math.round(seconds * 1000) };
  }

  function abortError() { return new DOMException('任务已停止', 'AbortError'); }

  function normalizeUserConfig(raw) {
    const username = String(raw.username || '').trim().replace(/^@/, '').toLowerCase();
    if (!username || /[\s,，;；/\\?#@]/u.test(username)) throw new Error('请填写一个账号用户名（username），不要填写昵称、链接或多个用户名。');
    return { mode: 'user', username, interval: normalizeConfig({ interval: raw.interval }).interval };
  }

  const HISTORY_PAGE_SIZE = 30;
  const SEARCH_PAGE_LIMIT = 10;

  // Keep only references, never the cooked post bodies from the activity feed.
  function activityItems(data) {
    if (!Array.isArray(data.user_actions)) throw new ApiError('用户动态数据格式不正确，无法读取发言记录。');
    return data.user_actions.map(row => {
      const time = Date.parse(row.created_at);
      if (![4, 5].includes(row.action_type) || !Number.isSafeInteger(row.topic_id) || row.topic_id < 1 ||
        !Number.isSafeInteger(row.post_number) || row.post_number < 1 || !Number.isFinite(time) ||
        (row.post_id != null && (!Number.isSafeInteger(row.post_id) || row.post_id < 1))) {
        throw new ApiError('用户动态包含无法识别的发言记录，任务已暂停。');
      }
      return { key: `${row.topic_id}/${row.post_number}/${row.action_type}/${row.created_at}`,
        postId: row.post_id ?? null, topicId: row.topic_id, floor: row.post_number,
        time, title: String(row.title || '') };
    });
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(abortError()); return; }
      const abort = () => { clearTimeout(timer); reject(abortError()); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  class ApiError extends Error {
    constructor(message, details = {}) { super(message); Object.assign(this, details); this.name = 'ApiError'; }
  }

  function unavailableUserHistory(reason) {
    return new ApiError(`${reason}打开该用户发言所在的话题后，可用「楼层范围」按作者筛选可见帖子。`,
      { code: 'user_history_unavailable' });
  }

  function classifyError(error) {
    const text = [error.code, error.data?.error_type, error.message].filter(Boolean).join(' ');
    if (/create_like|daily[_ -]?like|too_many_likes|maximum number of likes|likes? within a 24|daily likes|点赞.{0,12}(?:上限|限额)|(?:今日|每天|每日|24\s*小时).{0,30}(?:赞|喜欢)|(?:赞|喜欢).{0,30}(?:今日|每天|每日|24\s*小时)|送出.{0,8}太多.{0,8}赞/i.test(text)) return 'quota';
    if (error.status === 429) return 'rate';
    if (error.status === 401 || /not_logged_in|invalid[_ -]?csrf|csrf|登录失效/i.test(text)) return 'auth';
    return 'error';
  }

  class Api {
    constructor(options = {}) {
      this.fetch = options.fetch || globalThis.fetch.bind(globalThis);
      this.csrfToken = options.csrfToken || (() => document.querySelector('meta[name="csrf-token"]')?.content);
    }

    async request(url, { method = 'GET', body, signal, csrf } = {}) {
      if (signal?.aborted) throw abortError();
      const controller = new AbortController();
      let timedOut = false;
      const relay = () => controller.abort();
      signal?.addEventListener('abort', relay, { once: true });
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 30000);
      try {
        const headers = { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' };
        if (body !== undefined) headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
        if (csrf) headers['X-CSRF-Token'] = csrf;
        const response = await this.fetch(url, { method, body, headers, credentials: 'same-origin',
          redirect: 'error', cache: 'no-store', signal: controller.signal });
        if (!(response.headers.get('Content-Type') || '').toLowerCase().includes('json')) {
          throw new ApiError(`HTTP ${response.status}：服务器返回了非 JSON 页面，可能需要重新登录，或站点暂时不可用。`, { status: response.status });
        }
        let data;
        try { data = await response.json(); }
        catch { throw new ApiError('服务器返回了无法解析的数据，任务已暂停。', { status: response.status }); }
        if (!data || typeof data !== 'object') throw new ApiError('服务器返回的数据格式不正确。');
        if (!response.ok || (Array.isArray(data.errors) && data.errors.length) || data.error) {
          const message = Array.isArray(data.errors) ? data.errors.join('；') : String(data.error || data.message || response.statusText || '请求失败');
          const headerWait = response.headers.get('Retry-After');
          let retrySeconds = Number(data.extras?.wait_seconds ?? data.wait_seconds);
          if (headerWait !== null) {
            const headerSeconds = /^\d+(\.\d+)?$/.test(headerWait) ? Number(headerWait) : (Date.parse(headerWait) - Date.now()) / 1000;
            if (Number.isFinite(headerSeconds)) retrySeconds = Math.max(retrySeconds || 0, headerSeconds);
          }
          throw new ApiError(`HTTP ${response.status}：${message.slice(0, 600)}`, { status: response.status, data,
            retrySeconds: Number.isFinite(retrySeconds) && retrySeconds > 0 ? retrySeconds : null,
            code: response.headers.get('Discourse-Rate-Limit-Error-Code') });
        }
        const count = name => {
          const value = response.headers.get(name);
          return value !== null && /^\d+$/.test(value) ? Number(value) : null;
        };
        return { data, remaining: count('Discourse-Actions-Remaining'), max: count('Discourse-Actions-Max') };
      } catch (error) {
        if (signal?.aborted) throw abortError();
        if (timedOut) throw new ApiError('请求超过 30 秒未响应；本次操作结果待确认，继续时会先检查是否已经点赞。');
        if (error instanceof ApiError) throw error;
        throw new ApiError('网络连接失败或发生登录跳转；本次操作结果待确认。请检查网络和登录状态，再点击继续。');
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', relay);
      }
    }

    async currentUser(signal) {
      const { data } = await this.request('/session/current.json', { signal });
      if (!Number.isSafeInteger(data.current_user?.id)) throw new ApiError('请先登录水源社区，再操作脚本。');
      return data.current_user;
    }

    async like(id, signal, guard) {
      let csrf = await this.csrfToken();
      if (!csrf) csrf = (await this.request('/session/csrf.json', { signal })).data.csrf;
      if (typeof csrf !== 'string' || !csrf) throw new ApiError('无法取得登录校验信息，请刷新页面后重新预览。');
      guard();
      return this.request('/post_actions.json', { method: 'POST', signal, csrf,
        body: new URLSearchParams({ id: String(id), post_action_type_id: String(LIKE) }).toString() });
    }
  }

  function likeAction(post) { return post.actions_summary?.find(a => a.id === LIKE); }
  function canLike(post) {
    return !post.yours && !post.hidden && !post.deleted_at && !post.user_deleted &&
      post.post_type === 1 && !likeAction(post)?.acted && likeAction(post)?.can_act === true;
  }

  class LikeTask {
    constructor({ api, getTopicId = () => null, sleep: wait = sleep, onChange = () => {} }) {
      this.api = api; this.getTopicId = getTopicId; this.wait = wait; this.onChange = onChange;
      this.plan = null; this.busy = false; this.controller = null;
      this.state = { status: 'idle', message: '指定楼层，先预览，再开始。', succeeded: 0, skipped: 0,
        cursor: 0, total: 0, remaining: null, max: null, floor: null,
        retryAt: null, logs: [], loaded: 0, postTopicId: null, activityTime: null, historyUnavailable: false };
    }
    emit() { this.onChange(this.state); }
    log(message) {
      this.state.logs.push(`${new Date().toLocaleTimeString('zh-CN', { hour12: false })} ${message}`);
      if (this.state.logs.length > 80) this.state.logs.shift();
      this.emit();
    }
    status(status, message) { Object.assign(this.state, { status, message }); this.emit(); }
    guard() {
      if (this.controller.signal.aborted) throw abortError();
      if (this.mode !== 'user' && this.getTopicId() !== this.topicId) {
        throw new ApiError('当前话题已变化，旧任务已停止。请重新预览。');
      }
    }
    stop(message = '已停止；点击继续可从未完成处接着处理。') {
      if (!this.busy) return;
      this.stopMessage = message;
      this.controller.abort();
      this.status('stopping', '正在停止；已经发出的请求可能仍会在服务器完成。');
    }
    async execute(work) {
      if (this.busy) return;
      this.busy = true; this.controller = new AbortController(); this.stopMessage = null;
      this.state.historyUnavailable = false;
      this.emit();
      try { await work(); }
      catch (error) {
        const kind = classifyError(error);
        this.state.retryAt = null;
        if (error.name === 'AbortError') this.status('paused', this.stopMessage || '任务已停止。');
        else if (kind === 'quota') {
          this.state.remaining = 0;
          this.status('quota', `服务器提示点赞额度已用完。${error.message}`);
          this.log(error.message);
        } else {
          this.state.historyUnavailable = error.code === 'user_history_unavailable';
          this.status('error', error.message || String(error));
          this.log(error.message || String(error));
        }
      } finally { this.busy = false; this.state.retryAt = null; this.emit(); }
    }
    async read(url) {
      let retries = 0;
      for (;;) {
        this.guard();
        try {
          const result = await this.api.request(url, { signal: this.controller.signal });
          this.guard(); return result.data;
        } catch (error) {
          if (classifyError(error) !== 'rate') throw error;
          await this.cooldown(error, ++retries);
        }
      }
    }
    async cooldown(error, attempts) {
      if (attempts > 5) throw new ApiError('连续遇到限流，已暂停以避免重复请求。请稍后继续。');
      const seconds = error.retrySeconds ?? Math.min(15 * 2 ** (attempts - 1), 240);
      if (seconds > 300) throw new ApiError(`服务器要求等待 ${Math.ceil(seconds)} 秒，已暂停。${error.message}`);
      this.state.retryAt = Date.now() + (seconds + 1) * 1000;
      this.status('waiting', `临时限流，等待 ${Math.ceil(seconds + 1)} 秒后继续。`);
      this.log(this.state.message);
      await this.wait((seconds + 1) * 1000, this.controller.signal);
      this.guard(); this.state.retryAt = null;
    }
    checkPost(post, id, expectedTopic = this.topicId) {
      if (!post || !Number.isSafeInteger(post.id) || post.id < 1 || (id !== undefined && post.id !== id) ||
        post.topic_id !== expectedTopic || !Number.isSafeInteger(post.post_number) || post.post_number < 1) {
        throw new ApiError('帖子数据与当前话题不符，已暂停。请重新预览，避免误操作。');
      }
    }
    async preview(config) {
      if (this.busy) return;
      this.mode = config.mode === 'user' ? 'user' : 'topic';
      this.topicId = this.mode === 'topic' ? this.getTopicId() : null;
      this.config = config; this.plan = null; this.history = null; this.targetUser = null; this.title = null;
      Object.assign(this.state, { succeeded: 0, skipped: 0, cursor: 0, total: 0,
        remaining: null, max: null, floor: null, logs: [], loaded: 0, postTopicId: null, activityTime: null });
      await this.execute(async () => {
        if (this.mode === 'topic' && !this.topicId) throw new ApiError('请先打开一个水源话题。');
        this.status('scanning', this.mode === 'user' ? '正在读取用户和最新发言，预览期间不会点赞。' : '正在确认话题和楼层范围，预览期间不会点赞。');
        this.userId = (await this.api.currentUser(this.controller.signal)).id;
        this.guard();
        if (this.mode === 'user') { await this.previewUser(); return; }
        const topic = await this.read(`/t/${this.topicId}.json`);
        if (topic.id !== this.topicId || !Number.isSafeInteger(topic.highest_post_number) || topic.highest_post_number < 1) {
          throw new ApiError('未取得话题的最后楼层编号，当前站点接口可能不兼容。');
        }
        this.title = String(topic.title || `话题 ${this.topicId}`);
        // Only capture bounds. Never download every post body or allocate one item per floor.
        // by_number resolves the actual post ID lazily and handles deleted-number gaps.
        const to = Math.min(config.to ?? topic.highest_post_number, topic.highest_post_number);
        this.guard();
        this.plan = { from: config.from, to };
        this.state.total = Math.max(0, to - config.from + 1);
        this.status('ready', this.state.total ? `预览完成：#${config.from}～#${to}，最多 ${this.state.total} 个楼层位置。开始后逐楼检查${config.usernames.length ? '用户名及' : ''}点赞状态。` : '预览完成：指定范围超过当前最后一楼，没有可处理的楼层。');
        this.log(`已预览「${this.title}」，尚未发送点赞。`);
      });
    }
    async historyPage(offset) {
      const query = new URLSearchParams({ username: this.targetUser.username, filter: '4,5',
        offset: String(offset), limit: String(HISTORY_PAGE_SIZE) });
      try {
        return activityItems(await this.read(`/user_actions.json?${query}`));
      } catch (error) {
        if ([403, 404].includes(error.status) && classifyError(error) !== 'auth') {
          throw unavailableUserHistory(`当前账号无法读取该用户的发言历史（HTTP ${error.status}）。`);
        }
        throw error;
      }
    }
    async previewUser() {
      const { user } = await this.read(`/u/${encodeURIComponent(this.config.username)}.json`);
      if (!Number.isSafeInteger(user?.id) || user.id < 1 || typeof user.username !== 'string' || !user.username) {
        if (user?.profile_hidden === true) throw unavailableUserHistory('该用户隐藏了个人资料，无法核对账号 ID。');
        throw new ApiError('未取得目标用户的账号信息，请检查用户名或可见权限。');
      }
      if (user.id === this.userId) throw new ApiError('不能给自己点赞，请指定其他用户。');
      this.targetUser = { id: user.id, username: user.username };
      let rows;
      let search = null;
      if (user.profile_hidden !== true) {
        try { rows = await this.historyPage(0); }
        catch (error) { if (error.code !== 'user_history_unavailable') throw error; }
      }
      if (!rows) {
        this.status('scanning', '个人动态不可读取，正在按作者搜索当前账号可见的帖子。');
        search = await this.searchPage(1);
        rows = search.rows;
        if (!rows.length) throw unavailableUserHistory('个人动态不可读取，站内搜索也未找到该作者的发言。');
      }
      this.history = { rows, index: 0, cutoff: rows[0]?.time ?? null, seen: new Set(), posts: new Set(), done: !rows.length };
      if (search) {
        this.history.search = { page: 1, more: search.more, signature: search.signature, oldest: rows.at(-1).time };
      } else {
        Object.assign(this.history, { anchor: rows.at(-1)?.key, anchorOffset: Math.max(0, rows.length - 1),
          tiedBoundary: rows.length >= HISTORY_PAGE_SIZE && rows.at(-1).time === rows.at(-2).time });
      }
      this.title = `@${user.username} · 最新到最旧`;
      this.state.loaded = rows.length; this.state.total = rows.length ? null : 0;
      this.plan = { username: user.username, userId: user.id };
      if (search) this.status('ready', `预览完成：@${user.username}，站内搜索首批 ${rows.length} 条发言。将按时间倒序处理，范围以搜索结果为准。`);
      else this.status('ready', rows.length ? `预览完成：@${user.username}，首批读取 ${rows.length} 条发言。将从最新发言向前点赞，后续历史按需读取。` : `预览完成：@${user.username} 没有当前可读取的发帖或回复。`);
      this.log(rows.length ? `最新发言：${new Date(rows[0].time).toLocaleString('zh-CN')} · ${rows[0].title}` : '未发送点赞请求。');
    }
    async searchPage(page) {
      const username = this.config.username;
      const query = new URLSearchParams({ q: `@${username} in:all-posts order:latest`, page: String(page) });
      const data = await this.read(`/search.json?${query}`);
      const group = data.grouped_search_result ?? data;
      if (group.error || !Array.isArray(data.posts)) throw new ApiError('站内搜索暂不可用或返回的数据格式不符，请稍后重试。');
      const titles = new Map((Array.isArray(data.topics) ? data.topics : []).map(topic => [topic.id, topic.title]));
      const rows = data.posts.filter(post => typeof post?.username === 'string' && post.username.toLowerCase() === username).map(post => {
        const time = Date.parse(post.created_at);
        const topicId = post.topic_id ?? post.topic?.id;
        if (![post.id, topicId, post.post_number].every(n => Number.isSafeInteger(n) && n > 0) || !Number.isFinite(time)) {
          throw new ApiError('站内搜索缺少帖子编号、楼层或发言时间，任务已暂停。');
        }
        return { key: String(post.id), postId: post.id, topicId, floor: post.post_number,
          time, title: post.topic?.title ?? titles.get(topicId) ?? `话题 ${topicId}` };
      });
      rows.sort((a, b) => b.time - a.time);
      const signature = rows.map(row => row.postId).sort((a, b) => a - b).join(',');
      return { rows, signature, more: group.more_full_page_results === true };
    }
    async loadSearchPage() {
      const h = this.history;
      const search = h.search;
      if (!search.more || search.page >= SEARCH_PAGE_LIMIT) { h.done = true; return; }
      const changed = () => new ApiError('站内搜索结果的分页顺序发生变化，请重新预览。已赞发言会自动跳过。');
      // Recheck the old page after fetching the next one, before processing it.
      // Deletions can shift an unread result into the old page despite valid sort order.
      await this.wait(350, this.controller.signal);
      const { rows, more, signature } = await this.searchPage(search.page + 1);
      await this.wait(350, this.controller.signal);
      const previous = await this.searchPage(search.page);
      if (previous.signature !== search.signature || previous.more !== search.more) throw changed();
      const next = rows.filter(row => row.time <= h.cutoff && !h.seen.has(row.key));
      if (next.some(row => row.time > search.oldest)) throw changed();
      search.page++;
      search.more = more;
      search.signature = signature;
      if (next.length) search.oldest = next.at(-1).time;
      h.rows = next;
      h.index = 0;
      this.state.loaded += next.length;
      this.emit();
    }
    async loadHistoryPage() {
      const h = this.history;
      const tiedError = () => new ApiError('分页边界存在时间相同的发言，接口无法保证它们的排序，已暂停以避免遗漏。已处理的点赞保留；请重新预览，若仍出现此提示则该段历史暂不支持可靠遍历。');
      // The upstream query has no stable secondary ordering for equal timestamps.
      // Do not claim a complete traversal when a timestamp group can cross a page.
      if (h.tiedBoundary) throw tiedError();
      let offset = h.anchorOffset; let recovering = false;
      // One overlapping anchor detects offset drift. If it moved, seek it again
      // from the beginning; if deleted or not found within 20 reads, pause safely.
      for (let attempts = 0; attempts < 20; attempts++) {
        await this.wait(350, this.controller.signal);
        const rows = await this.historyPage(offset);
        const anchorIndex = rows.findIndex(row => row.key === h.anchor);
        if (anchorIndex >= 0) {
          const anchorTime = rows[anchorIndex].time;
          const unseen = row => !h.seen.has(row.key) && !(row.postId && h.posts.has(row.postId));
          if (rows.some(row => row.time === anchorTime && unseen(row))) throw tiedError();
          if (rows.slice(0, anchorIndex).some(row => row.time <= h.cutoff && unseen(row))) {
            throw new ApiError('动态记录顺序发生变化，出现定位记录之前的未处理发言，已暂停。请重新预览。');
          }
          if (anchorIndex === 0 && rows.length === 1) { h.done = true; return; }
          const tail = rows.slice(anchorIndex + 1);
          if (!tail.length) { offset += anchorIndex; continue; }
          h.rows = tail; h.index = 0;
          h.anchor = rows.at(-1).key; h.anchorOffset = offset + rows.length - 1;
          h.tiedBoundary = rows.length >= HISTORY_PAGE_SIZE && rows.at(-1).time === rows.at(-2).time;
          this.state.loaded += tail.length; this.emit(); return;
        }
        if (!recovering) { recovering = true; offset = 0; continue; }
        if (rows.length < 2) break;
        offset += rows.length - 1;
      }
      throw new ApiError('用户动态列表发生变化，无法可靠定位下一批旧发言，已暂停。请重新预览后继续，已赞内容会自动跳过。');
    }
    async nextItem() {
      if (this.mode !== 'user') return this.state.cursor < this.state.total ?
        { topicId: this.topicId, floor: this.plan.from + this.state.cursor } : null;
      const h = this.history;
      while (!h.done) {
        this.guard();
        if (h.index >= h.rows.length) {
          if (h.search) await this.loadSearchPage();
          else await this.loadHistoryPage();
          continue;
        }
        const item = h.rows[h.index];
        if (item.time > h.cutoff || h.seen.has(item.key) || (item.postId && h.posts.has(item.postId))) {
          h.index++; continue;
        }
        return item;
      }
      return null;
    }
    advance(item, postId) {
      this.state.cursor++;
      if (this.mode === 'user') {
        this.history.seen.add(item.key); this.history.index++;
        if (postId) this.history.posts.add(postId);
      }
    }
    async start() {
      if (this.busy || !this.plan) return;
      await this.execute(async () => {
        this.guard();
        const user = await this.api.currentUser(this.controller.signal);
        this.guard();
        if (user.id !== this.userId) throw new ApiError('登录账号发生了变化，请重新预览后再操作。');
        const search = this.history?.search;
        const runningMessage = search ? '正在按时间倒序处理站内搜索结果。' :
          this.mode === 'user' ? '正在从最新发言逐条向前处理。' : '正在按楼层顺序处理。';
        this.status('running', runningMessage);
        let rateRetries = 0;
        for (;;) {
          this.guard();
          const item = await this.nextItem();
          if (!item) break;
          const floor = item.floor;
          this.state.floor = floor; this.state.postTopicId = item.topicId; this.state.activityTime = item.time ?? null; this.emit();
          const label = this.mode === 'user' ? `话题 ${item.topicId} #${floor}` : `#${floor}`;
          // Re-read on every attempt, including after a timeout, stop, or 429.
          // A lost HTTP response must never lead to an unchecked repeat click.
          let post;
          try { post = await this.read(item.postId ? `/posts/${item.postId}.json` : `/posts/by_number/${item.topicId}/${floor}.json`); }
          catch (error) {
            if (error.status !== 404 && error.status !== 410) throw error;
            this.state.skipped++; this.advance(item, item.postId); rateRetries = 0; this.log(`${label} 已删除或不可访问，跳过。`);
            if (this.mode === 'user' || this.state.cursor < this.state.total) await this.wait(350, this.controller.signal);
            continue;
          }
          this.checkPost(post, item.postId ?? undefined, item.topicId);
          if (post.post_number !== floor) throw new ApiError('服务器返回的楼层编号与请求不符，请重新预览。');
          if (this.mode === 'user' && !Number.isSafeInteger(post.user_id)) throw new ApiError('无法确认帖子作者的账号 ID，任务已暂停。');
          const matchesUser = this.mode === 'user' ? post.user_id === this.targetUser.id :
            (!this.config.usernames.length || this.config.usernames.includes(String(post.username).toLowerCase()));
          if (!matchesUser || !canLike(post) || (this.mode === 'user' && this.history.posts.has(post.id))) {
            this.state.skipped++; this.advance(item, post.id); rateRetries = 0;
            this.log(`${label} 已赞、不可点赞或不再符合筛选，跳过。`);
            if (this.mode === 'user' || this.state.cursor < this.state.total) await this.wait(350, this.controller.signal);
            continue;
          }
          this.guard();
          let result;
          try { result = await this.api.like(post.id, this.controller.signal, () => this.guard()); }
          catch (error) {
            if (classifyError(error) !== 'rate') throw error;
            await this.cooldown(error, ++rateRetries); continue;
          }
          // Even if stop/navigation happened during the write, count a confirmed response.
          this.checkPost(result.data, post.id, item.topicId);
          if (likeAction(result.data)?.acted !== true) {
            throw new ApiError(`服务器未确认 #${post.post_number} 点赞成功，已暂停；继续时会先核对状态。`);
          }
          rateRetries = 0;
          this.state.succeeded++; this.advance(item, post.id);
          this.state.remaining = result.remaining; this.state.max = result.max;
          this.log(`${label} @${post.username} 点赞已确认。`);
          if (result.remaining === 0) {
            this.status('quota', '服务器确认点赞额度已用完，任务结束。'); return;
          }
          this.guard();
          if (this.mode === 'user' || this.state.cursor < this.state.total) {
            this.status('running', runningMessage);
            await this.wait(this.config.interval, this.controller.signal);
          }
        }
        if (this.mode === 'user') this.state.total = this.state.cursor;
        if (search) {
          const reachedLimit = search.page >= SEARCH_PAGE_LIMIT && search.more;
          this.status('done', reachedLimit ? `已处理站内搜索前 ${SEARCH_PAGE_LIMIT} 页，达到分页上限。` : '本次返回的站内搜索结果已处理完毕。');
        } else this.status('done', this.mode === 'user' ? '该用户当前可读取的历史发言已处理完毕。' : '指定范围已处理完毕。');
      });
    }
  }

  function boot() {
    if (document.getElementById('syl-root')) return;
    const host = document.createElement('div'); host.id = 'syl-root';
    host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:9999;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host{all:initial;font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif;color-scheme:light dark}
        *{box-sizing:border-box}button,input,select{font:inherit}button{cursor:pointer}button:disabled{cursor:default;opacity:.48}
        .panel{width:340px;max-width:calc(100vw - 24px);border:1px solid #cbd5e1;border-radius:14px;background:#fff;color:#172033;box-shadow:0 8px 35px #15213b2b;overflow:hidden;font-size:13px}
        header{display:flex;gap:10px;align-items:center;padding:12px 14px;background:#eef4ff;touch-action:none;cursor:move}
        header strong{font-size:15px;flex:1}button{border:1px solid #cbd5e1;border-radius:8px;padding:8px 10px;background:#fff;color:inherit}
        #fold{padding:3px 9px;font-size:16px}.body{padding:14px;max-height:min(75vh,720px);overflow:auto;overscroll-behavior:contain}
        .topic{font-weight:600;margin-bottom:12px;overflow-wrap:anywhere}.muted,small{color:#627089;font-size:12px;line-height:1.55}
        label{display:block;margin:8px 0 5px}.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
        input,select{width:100%;padding:8px 9px;border:1px solid #bcc8d9;border-radius:7px;background:#fff;color:#172033;min-width:0}
        input:focus-visible,select:focus-visible,button:focus-visible{outline:2px solid #315ce7;outline-offset:2px}
        .actions{display:flex;gap:7px;margin:14px 0 10px}.actions button{flex:1;padding:9px 5px}
        #topic-fallback{margin-top:8px;width:100%}
        #start{background:#315ce7;color:white;border-color:#315ce7}#stop{color:#b42318;border-color:#e6aaa4}
        .status{padding:10px;border-radius:8px;background:#f0f5fa;line-height:1.6;overflow-wrap:anywhere;white-space:pre-wrap}
        .status.error{background:#fff1ef;color:#9c251b}.status.quota,.status.done{background:#edf8ee;color:#24632d}
        progress{display:block;width:100%;height:7px;margin:12px 0 7px;accent-color:#315ce7}.stats{display:flex;justify-content:space-between;gap:8px;font-size:12px}
        details{margin-top:12px}summary{cursor:pointer;color:#526784}pre{font:11px/1.7 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:150px;overflow:auto;margin:8px 0}
        .foot{display:flex;justify-content:space-between;align-items:center;margin-top:12px;gap:8px}.foot button{font-size:11px;padding:5px 8px}
        .launcher{border-radius:24px;background:#315ce7;color:white;border:0;padding:11px 17px;box-shadow:0 4px 18px #15213b30;touch-action:none;user-select:none;cursor:move}
        [hidden]{display:none!important}@media(prefers-color-scheme:dark){.panel{background:#1e2634;color:#e4ebf5;border-color:#445168}header{background:#28364f}input,select,button{background:#293345;color:#e4ebf5;border-color:#52617b}.muted,small{color:#a3b1c9}.status{background:#29384c}.status.error{background:#482b2b;color:#ffb4a9}.status.quota,.status.done{background:#253c2c;color:#b5e2bc}summary{color:#b1c5e3}}
        @media(max-width:480px){.panel{width:calc(100vw - 24px)}input,select{font-size:16px}.body{max-height:70dvh}}
      </style>
      <button class="launcher" id="launcher" type="button" hidden>♡ 点赞助手</button>
      <section class="panel" aria-label="水源顺序点赞助手">
        <header id="drag"><strong>♡ 水源顺序点赞助手</strong><button id="fold" type="button" aria-label="折叠面板">−</button></header>
        <div class="body">
          <label for="mode">点赞模式</label><select id="mode"><option value="topic">楼层范围 · 当前话题</option><option value="user">指定用户 · 最新到最旧</option></select>
          <div class="topic" id="topic"></div>
          <div id="topic-fields">
          <div class="grid"><div><label for="from">起始楼层</label><input id="from" type="number" min="1" step="1" value="1"></div>
          <div><label for="to">结束楼层</label><input id="to" type="number" min="1" step="1" placeholder="留空到最后一楼"></div></div>
          <label for="users">仅点赞这些用户名（可选）</label><input id="users" type="text" placeholder="留空不限；多个用户名用逗号分隔" autocomplete="off">
          </div>
          <div id="user-fields" hidden><label for="target">目标用户名</label><input id="target" type="text" placeholder="填写一个 username，例如 alice" autocomplete="off" spellcheck="false"></div>
          <label for="interval">每次点赞间隔（0.1～5 秒）</label><input id="interval" type="number" min="0.1" max="5" step="0.1" value="1.8">
          <p class="muted" id="hint">按网站实际楼层编号处理，主楼为 1。无需滚动加载；预览以当时已有楼层为准。</p>
          <div class="actions"><button id="preview" type="button">预览范围</button><button id="start" type="button" disabled>开始点赞</button><button id="stop" type="button" disabled>停止</button></div>
          <div id="status" class="status" role="status" aria-live="polite">指定楼层，先预览，再开始。</div>
          <button id="topic-fallback" type="button" hidden>按当前话题筛选该用户</button>
          <progress id="progress" value="0" max="1" aria-label="任务进度"></progress>
          <div class="stats"><span id="counts">成功 0 · 跳过 0</span><span id="quota">剩余额度未知</span></div>
          <details><summary>最近记录</summary><pre id="logs"></pre></details>
          <div class="foot"><small id="where">未开始</small><button id="export" type="button">导出记录</button></div>
          <p class="muted">达到服务器点赞上限即结束。临时限流会等待；断网或登录异常会暂停。刷新页面不会自动开始。</p>
        </div>
      </section>`;
    document.body.appendChild(host);
    const el = id => root.getElementById(id);
    const inputs = ['mode', 'from', 'to', 'users', 'target', 'interval'].map(el);
    const topicId = () => parseTopicId(location.pathname);
    let observedTopic = topicId(); let lockPending = false; let routeChanged = false;
    const storage = {
      get(key) { try { return JSON.parse(localStorage.getItem(`syl:v1:${key}`) || 'null'); } catch { return null; } },
      set(key, value) { try { localStorage.setItem(`syl:v1:${key}`, JSON.stringify(value)); } catch { /* Settings are optional. */ } },
    };
    const task = new LikeTask({ api: new Api(), getTopicId: topicId, onChange: render });
    function rawConfig() { return { mode: el('mode').value, username: el('target').value,
      from: el('from').value, to: el('to').value, usernames: el('users').value, interval: el('interval').value }; }
    function loadTopicSettings() {
      const saved = storage.get(`topic:${observedTopic}`) || {};
      el('from').value = saved.from ?? '1'; el('to').value = saved.to ?? '';
      el('users').value = saved.usernames ?? '';
    }
    function loadSettings() {
      loadTopicSettings();
      const general = storage.get('general') || {};
      el('interval').value = general.interval ?? '1.8';
      el('mode').value = general.mode === 'user' ? 'user' : 'topic'; el('target').value = general.username ?? '';
    }
    function saveSettings() {
      const raw = rawConfig(); storage.set(`topic:${observedTopic}`, { from: raw.from, to: raw.to, usernames: raw.usernames });
      storage.set('general', { interval: raw.interval, mode: raw.mode, username: raw.username });
    }
    function fold(value) {
      root.querySelector('.panel').hidden = value; el('launcher').hidden = !value;
      storage.set('folded', value); clampPosition();
    }
    function render() {
      const s = task.state; const busy = task.busy || lockPending;
      const userMode = el('mode').value === 'user';
      el('topic-fields').hidden = userMode; el('user-fields').hidden = !userMode;
      el('hint').textContent = userMode ? '从最新发帖和回复向前点赞，已赞自动跳过。站内切页可继续；刷新或关闭标签页会停止。' : '按网站实际楼层编号处理，主楼为 1。无需滚动加载；预览以当时已有楼层为准。';
      el('topic').textContent = userMode ? (task.mode === 'user' && task.title ? task.title : '指定用户 · 最新到最旧') :
        observedTopic ? (task.mode !== 'user' && task.topicId === observedTopic && task.title ? task.title : `当前话题 #${observedTopic}`) : '请先打开一个水源话题';
      el('preview').disabled = busy || (!userMode && !observedTopic);
      const contextInvalid = userMode ? task.mode !== 'user' || s.status === 'done' || s.total === 0 :
        task.mode === 'user' || s.cursor >= s.total || task.topicId !== observedTopic;
      el('start').disabled = busy || !task.plan || contextInvalid;
      el('topic-fallback').hidden = busy || !userMode || !s.historyUnavailable || !topicId();
      el('start').textContent = ['paused', 'error', 'quota'].includes(s.status) ? '继续点赞' : '开始点赞';
      el('stop').disabled = !task.busy || s.status === 'stopping';
      inputs.forEach(input => { input.disabled = busy; });
      el('status').className = `status ${s.status}`;
      const countdown = s.retryAt ? `\n约 ${Math.max(0, Math.ceil((s.retryAt - Date.now()) / 1000))} 秒后继续` : '';
      el('status').textContent = s.message + countdown;
      const scanning = s.status === 'scanning' || (!task.plan && task.busy);
      el('progress').hidden = userMode && s.total === null;
      el('progress').max = Math.max(1, s.total ?? 1);
      el('progress').value = scanning ? 0 : s.cursor;
      el('counts').textContent = `成功 ${s.succeeded} · 跳过 ${s.skipped}`;
      el('quota').textContent = s.remaining === null ? '剩余额度未知' : `剩余 ${s.remaining}${s.max === null ? '' : ` / ${s.max}`}`;
      el('where').textContent = scanning ? (userMode ? '正在读取最新发言…' : '正在确认范围…') : userMode ?
        `已处理 ${s.cursor} 条${s.total === null ? ' · 历史按需读取' : ' · 已结束'}${s.postTopicId ? ` · 话题 ${s.postTopicId} #${s.floor}` : ''}` :
        `已处理 ${s.cursor} / ${s.total}${s.floor ? ` · #${s.floor}` : ''}`;
      el('logs').textContent = s.logs.join('\n');
      el('launcher').textContent = task.busy ? `♡ ${s.status === 'waiting' ? '限流等待' : s.status === 'scanning' ? '预览中' : `已赞 ${s.succeeded}`}` : '♡ 点赞助手';
    }
    function showError(error) { task.status('error', error.message || String(error)); }
    function invalidate() {
      if (task.busy) return;
      task.plan = null; task.history = null; task.title = null; task.targetUser = null;
      Object.assign(task.state, { cursor: 0, total: 0, succeeded: 0, skipped: 0, floor: null,
        remaining: null, max: null, postTopicId: null, activityTime: null, loaded: 0, logs: [], historyUnavailable: false });
      task.status('idle', '筛选条件已修改，请重新预览。'); saveSettings();
    }
    inputs.forEach(input => input.addEventListener('input', () => { invalidate(); if (input.id === 'mode') clampPosition(); }));
    el('topic-fallback').addEventListener('click', () => {
      const currentTopic = topicId();
      if (task.busy || lockPending || !task.state.historyUnavailable || !currentTopic) return;
      observedTopic = currentTopic;
      loadTopicSettings();
      el('mode').value = 'topic';
      el('users').value = task.config.username;
      invalidate();
      task.status('idle', '已填入目标用户名。确认楼层范围后，点击「预览范围」。');
      clampPosition();
    });
    el('preview').addEventListener('click', async () => {
      try { const raw = rawConfig(); const config = raw.mode === 'user' ? normalizeUserConfig(raw) : normalizeConfig(raw); saveSettings(); await task.preview(config); }
      catch (error) { showError(error); }
    });
    el('start').addEventListener('click', async () => {
      if (task.busy || lockPending) return;
      lockPending = true; render();
      try {
        if (navigator.locks?.request) {
          await navigator.locks.request('shuiyuan-sequential-like-v1', { ifAvailable: true }, async lock => {
            if (!lock) throw new Error('另一个水源标签页正在运行点赞任务，请先在那个页面停止。');
            await task.start();
          });
        } else await task.start();
      } catch (error) { showError(error); }
      finally { lockPending = false; render(); }
    });
    el('stop').addEventListener('click', () => task.stop());
    el('fold').addEventListener('click', () => fold(true)); el('launcher').addEventListener('click', () => fold(false));
    el('export').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify({ version: '1.1.3', mode: task.mode, targetUser: task.targetUser,
        topicId: task.topicId, title: task.title,
        config: task.config, state: task.state, time: new Date().toISOString() }, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob); const link = document.createElement('a');
      link.href = url; link.download = `shuiyuan-like-${task.targetUser?.username || task.topicId || 'log'}-${Date.now()}.json`;
      link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    function clampPosition() {
      const rect = host.getBoundingClientRect();
      const x = Math.max(8, Math.min(rect.left, Math.max(8, innerWidth - rect.width - 8)));
      const y = Math.max(8, Math.min(rect.top, Math.max(8, innerHeight - rect.height - 8)));
      host.style.left = `${x}px`; host.style.top = `${y}px`; host.style.right = 'auto'; host.style.bottom = 'auto';
    }
    function bindPointerHandle(handle, { canDrag = true, activateTouch = false } = {}) {
      let drag = null; let suppressClick = false;
      handle.addEventListener('pointerdown', event => {
        if (!event.isPrimary || event.button !== 0) return;
        suppressClick = false;
        if (handle.id === 'drag' && event.target.closest('button')) return;
        const rect = host.getBoundingClientRect();
        drag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
          x: event.clientX - rect.left, y: event.clientY - rect.top, moved: false };
        handle.setPointerCapture(event.pointerId);
      });
      handle.addEventListener('pointermove', event => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 6) drag.moved = true;
        if (!drag.moved) return;
        event.preventDefault();
        if (!canDrag) return;
        host.style.left = `${event.clientX - drag.x}px`; host.style.top = `${event.clientY - drag.y}px`;
        host.style.right = 'auto'; host.style.bottom = 'auto'; clampPosition();
      });
      handle.addEventListener('pointerup', event => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        suppressClick = drag.moved; drag = null;
        if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
        // Touch browsers may omit a compatibility click after a drag. Activate
        // a later stationary tap here, and suppress any duplicate native click.
        if (activateTouch && event.pointerType === 'touch' && !suppressClick) {
          suppressClick = true; event.preventDefault(); handle.click();
        }
      });
      const cancelDrag = () => { drag = null; };
      handle.addEventListener('pointercancel', cancelDrag); handle.addEventListener('lostpointercapture', cancelDrag);
      // A real drag may still synthesize a click. Consume it before the launcher
      // click handler, while keeping ordinary taps and keyboard activation intact.
      handle.addEventListener('click', event => {
        if (suppressClick && event.detail > 0) {
          suppressClick = false; event.preventDefault(); event.stopImmediatePropagation();
        }
      }, true);
    }
    bindPointerHandle(el('drag'));
    bindPointerHandle(el('launcher'), { activateTouch: true });
    bindPointerHandle(el('fold'), { canDrag: false, activateTouch: true });
    addEventListener('resize', clampPosition);
    addEventListener('pagehide', () => task.stop('页面已离开，任务停止。'));
    // Discourse changes routes without reloading the userscript.
    // Topic tasks follow their original topic. User tasks follow the chosen account
    // and keep their preview, pending item and progress across same-document routes.
    setInterval(() => {
      const current = topicId();
      const userMode = el('mode').value === 'user';
      if (userMode) routeChanged = false;
      if (current !== observedTopic) {
        observedTopic = current;
        if (userMode) { loadTopicSettings(); render(); }
        else { routeChanged = true; task.stop('话题已切换，旧任务停止。请重新预览。'); }
      }
      if (routeChanged && !task.busy) {
        task.plan = null; task.title = null; task.history = null; task.targetUser = null;
        Object.assign(task.state, { total: 0, cursor: 0, floor: null, succeeded: 0, skipped: 0,
          remaining: null, max: null, postTopicId: null, activityTime: null, loaded: 0, logs: [] });
        loadSettings(); routeChanged = false; task.status('idle', '话题已切换，请重新预览。');
      }
      if (task.state.retryAt || routeChanged) render();
    }, 500);
    loadSettings(); fold(storage.get('folded') === true); render();
  }

  if (typeof module === 'object' && module.exports) {
    module.exports = { parseTopicId, normalizeConfig, normalizeUserConfig, classifyError, ApiError, Api, LikeTask };
  } else if (location.hostname === 'shuiyuan.sjtu.edu.cn' && window.top === window.self) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
    else boot();
  }
})();
