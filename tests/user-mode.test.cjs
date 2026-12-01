const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Api, LikeTask, normalizeUserConfig, parseTopicId } = require('../shuiyuan-like.user.js');

function fixture(count = 34, options = {}) {
  const posts = Array.from({ length: count }, (_, i) => ({ id: 900 - i, topic_id: 50 + i,
    post_number: i % 3 + 1, post_type: 1, user_id: 42, username: 'Alice', yours: false,
    created_at: new Date(Date.UTC(2026, 9, 30, 10, 0, 0) - i * 1000).toISOString(),
    actions_summary: [{ id: 2, can_act: true }] }));
  const actions = posts.map((p, i) => ({ action_type: i % 2 ? 4 : 5, post_id: p.id,
    topic_id: p.topic_id, post_number: p.post_number, user_id: 42, acting_user_id: 42,
    username: 'Alice', acting_username: 'Alice', created_at: p.created_at, title: `话题 ${p.topic_id}` }));
  const records = new Map(posts.map(p => [p.id, p]));
  const calls = []; const waits = []; let pageKey = '/latest';
  const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json', ...headers },
  });
  const api = new Api({ csrfToken: () => 'test-csrf', fetch: async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    if (options.handle) {
      const result = await options.handle(url, init, { posts, actions, records, json, calls });
      if (result) return result;
    }
    if (url === '/session/current.json') return json({ current_user: { id: 1, username: 'me' } });
    if (url === '/u/alice.json') return json({ user: { id: 42, username: 'Alice' } });
    if (url.startsWith('/search.json?')) {
      assert.equal(new URL(url, 'https://local.invalid').searchParams.get('q'), '@alice in:all-posts order:latest');
      return json({ posts: [], grouped_search_result: { more_full_page_results: null } });
    }
    if (url.startsWith('/user_actions.json?')) {
      const q = new URL(url, 'https://local.invalid').searchParams;
      assert.equal(q.get('username'), 'Alice'); assert.equal(q.get('filter'), '4,5');
      return json({ user_actions: actions.slice(+q.get('offset'), +q.get('offset') + +q.get('limit')) });
    }
    const byId = url.match(/^\/posts\/(\d+)\.json$/);
    const byNumber = url.match(/^\/posts\/by_number\/(\d+)\/(\d+)\.json$/);
    if (byId || byNumber) {
      const p = byId ? records.get(+byId[1]) : [...records.values()]
        .find(p => p.topic_id === +byNumber[1] && p.post_number === +byNumber[2]);
      return p ? json(p) : json({ errors: ['Not found'] }, 404);
    }
    if (url === '/post_actions.json') {
      const body = new URLSearchParams(init.body); assert.equal(body.get('post_action_type_id'), '2');
      const p = records.get(+body.get('id')); p.actions_summary = [{ id: 2, acted: true, count: 1 }];
      return json(p, 200, options.quota ? { 'Discourse-Actions-Remaining': String(options.quota - writes().length) } : {});
    }
    throw new Error(`Unexpected endpoint: ${url}`);
  } });
  const task = new LikeTask({ api, getTopicId: () => parseTopicId(pageKey),
    sleep: async (ms, signal) => {
      waits.push(ms); if (options.wait) await options.wait(ms, signal, task);
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    } });
  const writes = () => calls.filter(c => c.method === 'POST');
  return { task, posts, actions, records, calls, waits, writes, navigate: value => { pageKey = value; } };
}
const ids = f => f.writes().map(c => +new URLSearchParams(c.body).get('id'));
function config() {
  assert.equal(typeof normalizeUserConfig, 'function', '尚未提供指定用户模式');
  return normalizeUserConfig({ username: '@Alice', interval: '0.1' });
}

test('用户模式只接受一个用户名，沿用 0.1～5 秒间隔', () => {
  assert.deepEqual(config(), { mode: 'user', username: 'alice', interval: 100 });
  for (const username of ['', '@@', 'alice,bob', 'alice bob', 'https://example.org/u/alice']) {
    assert.throws(() => normalizeUserConfig({ username }));
  }
});

test('隐藏资料时按站内搜索分页预览，跨话题去重且发帖人 ID 不符时跳过', async () => {
  const f = fixture(5, { handle: (url, init, { posts, json }) => {
    if (url === '/u/alice.json') return json({ user: { id: 42, username: 'Alice', profile_hidden: true } });
    if (!url.startsWith('/search.json?')) return;
    const query = new URL(url, 'https://local.invalid').searchParams;
    assert.equal(query.get('q'), '@alice in:all-posts order:latest');
    const page = Number(query.get('page'));
    const results = page === 1 ? [posts[1], posts[0], posts[2]] : [posts[2], posts[3], posts[4]];
    return json({ posts: results, grouped_search_result: { more_full_page_results: page === 1 } });
  } });
  f.posts[2].user_id = 43;
  f.posts[3].actions_summary = [{ id: 2, acted: true }];
  await f.task.preview(config());
  assert.equal(f.task.state.status, 'ready');
  assert.match(f.task.state.message, /站内搜索/);
  assert.equal(f.calls.filter(c => c.url.startsWith('/search.json?')).length, 1);
  assert.equal(f.calls.some(c => c.url.startsWith('/user_actions.json?')), false);
  assert.deepEqual(ids(f), []);
  await f.task.start();
  assert.equal(f.task.state.status, 'done');
  assert.match(f.task.state.message, /搜索结果/);
  assert.deepEqual(ids(f), [900, 899, 896]);
  assert.equal(f.task.state.skipped, 2);
});

test('动态接口 404 时改走搜索，并在站内搜索第 10 页停止', async () => {
  const f = fixture(11, { handle: (url, init, { posts, json }) => {
    if (url.startsWith('/user_actions.json?')) return json({ errors: ['Not found'] }, 404);
    if (!url.startsWith('/search.json?')) return;
    const page = Number(new URL(url, 'https://local.invalid').searchParams.get('page'));
    assert.ok(page <= 10);
    return json({ posts: [posts[page - 1]], grouped_search_result: { more_full_page_results: true } });
  } });
  await f.task.preview(config());
  assert.equal(f.task.state.status, 'ready');
  await f.task.start();
  assert.equal(f.task.state.status, 'done');
  assert.match(f.task.state.message, /10 页/);
  assert.deepEqual(ids(f), [900, 899, 898, 897, 896, 895, 894, 893, 892, 891]);
});

test('搜索结果在翻页前被删除导致位置前移时暂停，避免静默漏帖', async () => {
  let removed = false;
  const f = fixture(4, { handle: (url, init, { posts, json }) => {
    if (url === '/u/alice.json') return json({ user: { id: 42, username: 'Alice', profile_hidden: true } });
    if (!url.startsWith('/search.json?')) return;
    const page = Number(new URL(url, 'https://local.invalid').searchParams.get('page'));
    if (page === 2) removed = true;
    const list = removed ? posts.slice(1) : posts;
    return json({ posts: list.slice((page - 1) * 2, page * 2),
      grouped_search_result: { more_full_page_results: list.length > page * 2 } });
  } });
  await f.task.preview(config());
  await f.task.start();
  assert.equal(f.task.state.status, 'error');
  assert.match(f.task.state.message, /分页顺序发生变化/);
  assert.deepEqual(ids(f), [900, 899]);
});

test('首页可预览用户首批发言，不写入；跨话题从新到旧分页点赞', async () => {
  const f = fixture(); await f.task.preview(config());
  assert.equal(f.task.state.status, 'ready'); assert.equal(f.writes().length, 0);
  assert.equal(f.calls.filter(c => c.url.startsWith('/user_actions.json?')).length, 1);
  await f.task.start();
  assert.equal(f.task.state.status, 'done'); assert.equal(f.task.state.succeeded, 34);
  assert.deepEqual(ids(f), Array.from({ length: 34 }, (_, i) => 900 - i));
});

test('作者 ID 不符、已赞、已删除会跳过；缺少 post_id 的主楼仍能解析', async () => {
  const f = fixture(5); f.posts[0].user_id = 99;
  f.posts[1].actions_summary = [{ id: 2, acted: true }]; f.records.delete(898);
  f.actions[3].post_id = null;
  await f.task.preview(config()); await f.task.start();
  assert.equal(f.task.state.status, 'done'); assert.equal(f.task.state.skipped, 3);
  assert.deepEqual(ids(f), [897, 896]);
});

test('翻页期间新增、删除较新的动态，恢复定位后不漏掉更旧发言', async () => {
  let changed = false;
  const f = fixture(35, { handle: (url, init, { actions }) => {
    if (url.startsWith('/user_actions.json?') && !url.includes('offset=0&') && !changed) {
      changed = true;
      actions.splice(0, 3);
      actions.unshift({ ...actions[0], post_id: 9999, created_at: '2026-10-30T11:00:00.000Z' });
    }
  } });
  await f.task.preview(config()); await f.task.start();
  assert.equal(f.task.state.status, 'done'); assert.deepEqual(ids(f), Array.from({ length: 35 }, (_, i) => 900 - i));
});

test('跨页出现同一帖子时不会重复点赞', async () => {
  const f = fixture(33); f.actions.splice(31, 0, { ...f.actions[5] });
  await f.task.preview(config()); await f.task.start();
  assert.equal(f.task.state.status, 'done'); assert.equal(f.writes().length, 33);
  assert.equal(new Set(ids(f)).size, 33);
});

test('用户模式额度归零立即停止，不翻完全部历史', async () => {
  const f = fixture(80, { quota: 2 }); await f.task.preview(config()); await f.task.start();
  assert.equal(f.task.state.status, 'quota'); assert.deepEqual(ids(f), [900, 899]);
  assert.equal(f.calls.filter(c => c.url.startsWith('/user_actions.json?')).length, 1);
});

test('用户模式停止后可继续，结果不明的提交恢复时先确认', async () => {
  let dropped = false;
  const f = fixture(3, { handle: (url, init, { records }) => {
    if (url === '/post_actions.json' && !dropped) {
      dropped = true; records.get(900).actions_summary = [{ id: 2, acted: true }]; throw new TypeError('Network lost');
    }
  } });
  await f.task.preview(config()); await f.task.start(); assert.equal(f.task.state.status, 'error');
  await f.task.start(); assert.equal(f.task.state.status, 'done');
  assert.deepEqual(ids(f), [900, 899, 898]); assert.equal(f.task.state.skipped, 1);
});

test('用户模式临时 429 等待后重试同一条发言', async () => {
  let limited = false;
  const f = fixture(1, { handle: (url, init, { json }) => {
    if (url === '/post_actions.json' && !limited) {
      limited = true; return json({ errors: ['Slow down'] }, 429, { 'Retry-After': '1' });
    }
  } });
  await f.task.preview(config()); await f.task.start();
  assert.equal(f.task.state.status, 'done'); assert.deepEqual(ids(f), [900, 900]);
  assert.ok(f.waits.includes(2000));
});

test('用户模式在站内跨话题、用户页和首页切换仍继续处理同一目标', async () => {
  const pages = ['/u/bob/activity', '/t/other/999', '/latest']; let visit = 0;
  const f = fixture(4, { wait: () => f.navigate(pages[visit++ % pages.length]) });
  await f.task.preview(config()); await f.task.start();
  assert.equal(f.task.state.status, 'done'); assert.deepEqual(ids(f), [900, 899, 898, 897]);
  assert.equal(f.task.targetUser.id, 42);
});

test('动态不可见或翻页定位记录被删除时明确暂停，不误报全部完成', async () => {
  const denied = fixture(1, { handle: (url, init, { json }) => url.startsWith('/user_actions.json?')
    ? json({ errors: ['Profile is hidden'] }, 403) : null });
  await denied.task.preview(config()); assert.equal(denied.task.state.status, 'error'); assert.equal(denied.writes().length, 0);
  assert.equal(denied.task.state.historyUnavailable, true);
  assert.match(denied.task.state.message, /楼层范围/);
  let removed = false;
  const f = fixture(35, { handle: (url, init, { actions }) => {
    if (url.startsWith('/user_actions.json?') && url.includes('offset=29&') && !removed) {
      removed = true; actions.splice(29, 1);
    }
  } });
  await f.task.preview(config()); await f.task.start();
  assert.equal(f.task.state.status, 'error'); assert.equal(f.writes().length, 30);
});

test('同时间组跨页重排时明确暂停，不能漏掉未读发言后宣称全部完成', async () => {
  let reordered = false;
  const f = fixture(31, { handle: (url, init, { actions }) => {
    if (url.startsWith('/user_actions.json?') && url.includes('offset=29&') && !reordered) {
      reordered = true; [actions[29], actions[30]] = [actions[30], actions[29]];
    }
  } });
  for (const action of f.actions) action.created_at = '2026-10-30T10:00:00.000Z';
  await f.task.preview(config()); await f.task.start();
  assert.equal(f.task.state.status, 'error');
  assert.match(f.task.state.message, /时间|排序/);
  assert.equal(f.writes().length, 30);
});
