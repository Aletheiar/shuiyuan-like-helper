const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const script = path.join(__dirname, '..', 'shuiyuan-like.user.js');

test('提供可直接安装并可测试的单文件脚本', () => {
  assert.ok(fs.existsSync(script), '尚未实现 shuiyuan-like.user.js');
});

if (fs.existsSync(script)) {
  const { parseTopicId, normalizeConfig, Api, LikeTask } = require(script);
  const post = (id, floor, extra = {}) => ({
    id, topic_id: 123, post_number: floor, username: 'alice', yours: false,
    post_type: 1, actions_summary: [{ id: 2, can_act: true }], ...extra,
  });
  // Only the external HTTP boundary is simulated. Api and LikeTask both run unchanged.
  function fixture(posts, options = {}) {
    const calls = [];
    const waits = [];
    const records = new Map(posts.map(p => [p.id, structuredClone(p)]));
    let currentTopic = 123;
    const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
      status, headers: { 'Content-Type': 'application/json', ...headers },
    });
    const api = new Api({
      csrfToken: () => 'test-csrf',
      fetch: async (url, init) => {
        calls.push({ url, method: init.method, body: init.body, headers: init.headers });
        if (options.handle) {
          const result = await options.handle(url, init, { records, json, calls });
          if (result) return result;
        }
        if (url === '/session/current.json') return json({ current_user: { id: 1, username: 'me' } });
        if (url === '/t/123.json') return json({ id: 123, title: '测试话题', highest_post_number: Math.max(0, ...posts.map(p => p.post_number)),
          post_stream: { stream: posts.map(p => p.id), posts: [] } });
        if (url.startsWith('/t/123/posts.json?')) {
          const ids = new URL(url, 'https://test.invalid').searchParams.getAll('post_ids[]').map(Number);
          return json({ post_stream: { posts: ids.map(id => records.get(id)).filter(Boolean) } });
        }
        const match = url.match(/^\/posts\/(\d+)\.json$/);
        if (match) return records.has(+match[1]) ? json(records.get(+match[1])) : json({ errors: ['Not found'] }, 404);
        const byNumber = url.match(/^\/posts\/by_number\/123\/(\d+)\.json$/);
        if (byNumber) {
          const p = [...records.values()].find(p => p.post_number === +byNumber[1]);
          return p ? json(p) : json({ errors: ['Not found'] }, 404);
        }
        if (url === '/post_actions.json') {
          assert.equal(init.headers['X-CSRF-Token'], 'test-csrf');
          const body = new URLSearchParams(init.body);
          assert.equal(body.get('post_action_type_id'), '2');
          const p = records.get(Number(body.get('id')));
          p.actions_summary = [{ id: 2, acted: true, count: 1 }];
          return json(p);
        }
        throw new Error(`Unexpected endpoint ${url}`);
      },
    });
    const task = new LikeTask({ api, getTopicId: () => currentTopic,
      sleep: async (ms, signal) => {
        waits.push(ms);
        if (options.wait) await options.wait(ms, signal, task);
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      }, onChange: options.onChange });
    return { task, calls, waits, records, setTopic: id => { currentTopic = id; },
      writes: () => calls.filter(c => c.method === 'POST') };
  }

  test('话题 ID 解析不会把纯数字链接中的楼层号认成话题号', () => {
    for (const [url, expected] of [['/t/123/45', 123], ['/t/a-title/123/45', 123],
      ['/t/123', 123], ['/latest', null], ['/u/alice', null]]) {
      assert.equal(parseTopicId(url), expected);
    }
  });

  test('校验楼层边界并按真正的 username 匹配', () => {
    assert.deepEqual(normalizeConfig({ from: '2', to: '9', usernames: ' @Alice，bob ', interval: '1.8' }),
      { from: 2, to: 9, usernames: ['alice', 'bob'], interval: 1800 });
    assert.equal(normalizeConfig({ interval: '0.1' }).interval, 100);
    assert.equal(normalizeConfig({ interval: '5' }).interval, 5000);
    for (const config of [{ from: '0' }, { from: '-1' }, { from: '1.5' },
      { from: '9', to: '2' }, { interval: '0.09' }, { interval: '5.1' }, { to: 'abc' }]) {
      assert.throws(() => normalizeConfig(config));
    }
  });

  test('预览确认未渲染楼层的范围，但不下载全部帖子或发送点赞请求', async () => {
    const posts = Array.from({ length: 43 }, (_, i) => post(800 + i, i + 1));
    posts[30].username = 'Alice'; posts[30].display_username = '另一个昵称';
    const f = fixture(posts);
    await f.task.preview(normalizeConfig({ from: 30, to: 35, usernames: 'alice' }));
    assert.equal(f.task.state.status, 'ready');
    assert.deepEqual(f.task.plan, { from: 30, to: 35 });
    assert.equal(f.task.state.total, 6);
    assert.equal(f.writes().length, 0);
    assert.equal(f.calls.length, 2);
  });

  test('一万楼话题的小范围预览只读元数据，执行时只读取指定楼层', async () => {
    const posts = Array.from({ length: 10000 }, (_, i) => post(800 + i, i + 1));
    const f = fixture(posts);
    await f.task.preview(normalizeConfig({ from: 9998, to: 10000 }));
    assert.equal(f.task.state.total, 3);
    assert.equal(f.calls.length, 2);
    assert.equal(f.waits.length, 0);
    await f.task.start();
    assert.equal(f.task.state.succeeded, 3);
    assert.deepEqual(f.writes().map(c => Number(new URLSearchParams(c.body).get('id'))), [10797, 10798, 10799]);
    assert.equal(f.calls.filter(c => c.url.startsWith('/posts/by_number/')).length, 3);
  });

  test('删楼造成编号空缺不会错赞其他楼层，用户名筛选在逐楼检查时生效', async () => {
    const f = fixture([post(90, 1), post(30, 3, { username: 'Bob' }), post(20, 5)]);
    await f.task.preview(normalizeConfig({ from: 2, to: 5, usernames: '@alice' }));
    await f.task.start();
    assert.equal(f.task.state.status, 'done');
    assert.equal(f.task.state.succeeded, 1);
    assert.equal(f.task.state.skipped, 3);
    assert.deepEqual(f.writes().map(c => Number(new URLSearchParams(c.body).get('id'))), [20]);
  });

  test('按楼层而不是帖子 ID 顺序点赞，跳过已赞、本人和无权限帖子', async () => {
    const f = fixture([post(900, 2), post(100, 1),
      post(901, 3, { actions_summary: [{ id: 2, acted: true }] }),
      post(902, 4, { yours: true }), post(903, 5, { actions_summary: [] })]);
    await f.task.preview(normalizeConfig({})); await f.task.start();
    assert.equal(f.task.state.status, 'done');
    assert.equal(f.task.state.succeeded, 2);
    assert.equal(f.task.state.skipped, 3);
    assert.deepEqual(f.writes().map(c => Number(new URLSearchParams(c.body).get('id'))), [100, 900]);
  });

  test('服务器剩余额度为 0 时立即结束，不多发一个点赞', async () => {
    const f = fixture([post(1, 1), post(2, 2)], {
      handle: (url, init, { json }) => url === '/post_actions.json'
        ? json(post(1, 1, { actions_summary: [{ id: 2, acted: true }] }), 200,
          { 'Discourse-Actions-Remaining': '0', 'Discourse-Actions-Max': '100' }) : null,
    });
    await f.task.preview(normalizeConfig({})); await f.task.start();
    assert.equal(f.task.state.status, 'quota');
    assert.equal(f.task.state.succeeded, 1);
    assert.equal(f.task.state.remaining, 0);
    assert.equal(f.writes().length, 1);
  });

  test('点赞额度错误不同于短暂限流，不会睡眠后继续刷请求', async () => {
    const f = fixture([post(1, 1), post(2, 2)], {
      handle: (url, init, { json }) => url === '/post_actions.json' ? json({
        errors: ['You’ve reached the maximum number of likes within a 24 hour period.'],
        error_type: 'rate_limit', extras: { wait_seconds: 30 },
      }, 429) : null,
    });
    await f.task.preview(normalizeConfig({})); await f.task.start();
    assert.equal(f.task.state.status, 'quota');
    assert.equal(f.writes().length, 1);
  });

  test('短暂 429 按 Retry-After 等待，再检查并继续当前楼层', async () => {
    let limited = false;
    const f = fixture([post(1, 1)], {
      handle: (url, init, { json }) => {
        if (url === '/post_actions.json' && !limited) {
          limited = true;
          return json({ errors: ['Slow down'], error_type: 'rate_limit' }, 429, { 'Retry-After': '2' });
        }
      },
    });
    await f.task.preview(normalizeConfig({})); await f.task.start();
    assert.equal(f.task.state.status, 'done');
    assert.equal(f.task.state.succeeded, 1);
    assert.ok(f.waits.some(ms => ms >= 2000));
    assert.equal(f.writes().length, 2);
  });

  test('停止等待后绝不继续发送点赞，重新开始才继续', async () => {
    let stopOnce = true;
    const f = fixture([post(1, 1), post(2, 2)], {
      wait: (ms, signal, task) => { if (stopOnce) { stopOnce = false; task.stop(); } },
    });
    await f.task.preview(normalizeConfig({})); await f.task.start();
    assert.equal(f.task.state.status, 'paused');
    const count = f.writes().length;
    await new Promise(r => setTimeout(r, 10));
    assert.equal(f.writes().length, count);
    await f.task.start();
    assert.equal(f.task.state.status, 'done');
    assert.equal(f.writes().length, 2);
  });

  test('断网前服务器可能已点赞：恢复时读取状态，避免重复提交', async () => {
    let disconnect = true;
    const f = fixture([post(1, 1), post(2, 2)], {
      handle: (url, init, { records }) => {
        if (url === '/post_actions.json' && disconnect) {
          disconnect = false;
          records.get(1).actions_summary = [{ id: 2, acted: true }];
          throw new TypeError('Failed to fetch');
        }
      },
    });
    await f.task.preview(normalizeConfig({})); await f.task.start();
    assert.equal(f.task.state.status, 'error');
    assert.equal(f.task.state.succeeded, 0);
    await f.task.start();
    assert.equal(f.task.state.status, 'done');
    assert.equal(f.writes().length, 2);
    assert.equal(f.task.state.skipped, 1);
    assert.equal(f.task.state.succeeded, 1);
  });

  test('话题变化立即停止，旧队列不能在新话题继续', async () => {
    const f = fixture([post(1, 1), post(2, 2)], { wait: () => f.setTopic(999) });
    await f.task.preview(normalizeConfig({})); await f.task.start();
    assert.notEqual(f.task.state.status, 'done');
    assert.ok(f.writes().length < 2);
    await f.task.start();
    assert.ok(f.writes().length < 2);
  });

  test('登录失效、HTML 错误页和未确认成功均不记为点赞成功', async () => {
    for (const failure of [() => new Response('<html>login</html>', { status: 200,
      headers: { 'Content-Type': 'text/html' } }),
      (json) => json({ errors: ['登录失效'], error_type: 'not_logged_in' }, 403),
      (json) => json(post(1, 1))]) {
      const f = fixture([post(1, 1)], { handle: (url, init, { json }) =>
        url === '/post_actions.json' ? failure(json) : null });
      await f.task.preview(normalizeConfig({})); await f.task.start();
      assert.equal(f.task.state.status, 'error');
      assert.equal(f.task.state.succeeded, 0);
      assert.equal(f.writes().length, 1);
    }
  });
}
