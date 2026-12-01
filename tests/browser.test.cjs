const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const script = fs.readFileSync(path.join(__dirname, '..', 'shuiyuan-like.user.js'), 'utf8');
let browser;

before(async () => {
  const executablePath = process.env.BROWSER_PATH || [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ].find(p => fs.existsSync(p));
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  fs.mkdirSync(path.join(__dirname, '..', 'test-results'), { recursive: true });
});
after(async () => { await browser?.close(); });

async function setup({ mobile = false, quota = 100, rateLimit = false, hiddenProfile = false, searchPosts = false } = {}) {
  const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1360, height: 960 },
    isMobile: mobile, hasTouch: mobile, colorScheme: 'light' });
  const posts = Array.from({ length: 42 }, (_, i) => ({ id: i + 500, topic_id: 123,
    post_number: i + 1, username: i % 2 ? 'alice' : 'bob', post_type: 1, yours: false,
    user_id: i % 2 ? 42 : 43, created_at: new Date(Date.UTC(2026, 9, 30) + i * 1000).toISOString(),
    actions_summary: [{ id: 2, can_act: true }] }));
  const writes = []; const writers = []; const unexpected = []; const errors = []; let wasLimited = false;
  // Catch every request: nothing in this suite can reach a real forum or external host.
  await context.route('**/*', async route => {
    const request = route.request(); const url = new URL(request.url());
    const send = (data, status = 200, headers = {}) => route.fulfill({ status,
      contentType: 'application/json', headers, body: JSON.stringify(data) });
    if (url.origin !== 'https://shuiyuan.sjtu.edu.cn') { unexpected.push(request.url()); return route.abort(); }
    if (url.pathname === '/t/test/123') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="csrf-token" content="local-test"></head>
      <body style="margin:0;font-family:system-ui;background:#f5f6f8;color:#243047"><header style="background:white;padding:18px 35px;border-bottom:1px solid #dbe0e8">水源社区 · 本地模拟页面</header>
      <main style="max-width:800px;margin:40px auto;padding:0 18px"><h1>当前话题的楼层范围点赞</h1><p>这是浏览器测试夹具，所有请求都被本地拦截。</p>
      <article id="post_1" style="padding:25px;background:white;border-radius:12px"><strong>@bob · #1</strong><p>用户脚本的面板应能独立显示和操作。</p><input id="forum-input" placeholder="论坛原有输入框"></article></main></body></html>` });
    if (url.pathname === '/session/current.json') return send({ current_user: { id: 1, username: 'test-account' } });
    if (url.pathname === '/u/alice.json') return send({ user: { id: 42, username: 'alice', profile_hidden: hiddenProfile } });
    if (url.pathname === '/search.json') {
      assert.equal(url.searchParams.get('q'), '@alice in:all-posts order:latest');
      const page = Number(url.searchParams.get('page'));
      const matches = searchPosts ? posts.filter(post => post.user_id === 42).reverse() : [];
      return send({ posts: matches.slice(page - 1, page), grouped_search_result: { more_full_page_results: page < matches.length } });
    }
    if (url.pathname === '/user_actions.json') {
      assert.equal(hiddenProfile, false, '资料明确隐藏时无需再查询动态');
      assert.equal(url.searchParams.get('username'), 'alice');
      assert.equal(url.searchParams.get('filter'), '4,5');
      const all = posts.filter(p => p.user_id === 42).slice().reverse().map(p => ({
        action_type: p.post_number === 1 ? 4 : 5, post_id: p.id, post_number: p.post_number,
        topic_id: p.topic_id, user_id: p.user_id, username: p.username, created_at: p.created_at,
        title: `跨话题 ${p.topic_id}`,
      }));
      const offset = +url.searchParams.get('offset'); const limit = +url.searchParams.get('limit');
      return send({ user_actions: all.slice(offset, offset + limit) });
    }
    if (url.pathname === '/t/123.json') return send({ id: 123, title: '当前话题的楼层范围点赞', highest_post_number: 42,
      post_stream: { stream: posts.map(p => p.id), posts: posts.slice(0, 20) } });
    if (url.pathname === '/t/123/posts.json') return send({ post_stream: {
      posts: url.searchParams.getAll('post_ids[]').map(id => posts.find(p => p.id === +id)).filter(Boolean) } });
    const match = url.pathname.match(/^\/posts\/(\d+)\.json$/);
    if (match) return send(posts.find(p => p.id === +match[1]));
    const byNumber = url.pathname.match(/^\/posts\/by_number\/123\/(\d+)\.json$/);
    if (byNumber) return send(posts.find(p => p.post_number === +byNumber[1]));
    if (url.pathname === '/post_actions.json' && request.method() === 'POST') {
      const body = new URLSearchParams(request.postData());
      assert.equal(body.get('post_action_type_id'), '2');
      assert.equal(request.headers()['x-csrf-token'], 'local-test');
      writes.push(+body.get('id'));
      writers.push(request.frame().page());
      if (rateLimit && !wasLimited) {
        wasLimited = true;
        return send({ errors: ['请求太频繁，请稍后再试。'], error_type: 'rate_limit',
          extras: { wait_seconds: 1 } }, 429, { 'Retry-After': '1' });
      }
      const p = posts.find(p => p.id === +body.get('id'));
      p.actions_summary = [{ id: 2, acted: true, count: 1 }];
      return send(p, 200, { 'Discourse-Actions-Remaining': String(Math.max(0, quota - writes.length)),
        'Discourse-Actions-Max': String(quota) });
    }
    unexpected.push(request.url()); return route.abort();
  });
  async function newPage() {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('https://shuiyuan.sjtu.edu.cn/t/test/123');
    await page.addScriptTag({ content: script });
    return page;
  }
  const page = await newPage();
  return { context, page, posts, writes, writers, unexpected, errors, newPage };
}
const field = (page, id) => page.locator(`#syl-root #${id}`);

test('隐藏资料时通过搜索跨话题点赞，到达服务器额度后停止', async () => {
  const f = await setup({ hiddenProfile: true, searchPosts: true, quota: 2 });
  try {
    f.posts.at(-1).topic_id = 124;
    await field(f.page, 'mode').selectOption('user');
    await field(f.page, 'target').fill('alice');
    await field(f.page, 'interval').fill('0.1');
    await field(f.page, 'preview').click();
    await field(f.page, 'status').filter({ hasText: /预览完成.*站内搜索/ }).waitFor({ timeout: 5000 });
    assert.deepEqual(f.writes, []);
    await field(f.page, 'start').click();
    await field(f.page, 'status').filter({ hasText: /额度已用完/ }).waitFor({ timeout: 5000 });
    assert.deepEqual(f.writes, [541, 539]);
    assert.deepEqual(f.errors, []); assert.deepEqual(f.unexpected, []);
  } finally { await f.context.close(); }
});

test('站内搜索无结果时仍可切换到当前话题，确认后仅点赞该作者的可见楼层', async () => {
  const f = await setup({ hiddenProfile: true });
  try {
    await field(f.page, 'mode').selectOption('user');
    await field(f.page, 'target').fill('@Alice');
    await field(f.page, 'preview').click();
    await field(f.page, 'topic-fallback').waitFor({ state: 'visible', timeout: 2000 });
    assert.match(await field(f.page, 'status').textContent(), /站内搜索也未找到/);
    assert.equal(await field(f.page, 'start').isEnabled(), false);
    await field(f.page, 'topic-fallback').click();
    assert.equal(await field(f.page, 'mode').inputValue(), 'topic');
    assert.equal(await field(f.page, 'users').inputValue(), 'alice');
    assert.equal(await field(f.page, 'start').isEnabled(), false);
    assert.deepEqual(f.writes, []);
    await field(f.page, 'interval').fill('0.1');
    await field(f.page, 'from').fill('1');
    await field(f.page, 'to').fill('4');
    await field(f.page, 'preview').click();
    await field(f.page, 'start').click();
    await f.page.waitForFunction(() => document.querySelector('#syl-root').shadowRoot.querySelector('#status').textContent.includes('已处理完毕'));
    assert.deepEqual(f.writes, [501, 503]);
    assert.deepEqual(f.errors, []); assert.deepEqual(f.unexpected, []);
  } finally { await f.context.close(); }
});
async function preview(page, from = '1', to = '6') {
  await field(page, 'from').fill(from); await field(page, 'to').fill(to);
  await field(page, 'interval').fill('1'); await field(page, 'preview').click();
  await page.waitForFunction(() => document.querySelector('#syl-root').shadowRoot.querySelector('#status').textContent.includes('预览完成'));
}

test('桌面浏览器：预览后连续点赞，服务器额度归零即停，重复注入不重建 UI', async () => {
  const f = await setup({ quota: 2 });
  try {
    assert.equal(f.writes.length, 0);
    await f.page.addScriptTag({ content: script });
    assert.equal(await f.page.locator('#syl-root').count(), 1);
    await preview(f.page, '2', '9'); assert.equal(f.writes.length, 0);
    await f.page.screenshot({ path: 'test-results/desktop-preview.png', fullPage: true });
    await field(f.page, 'start').click();
    await f.page.waitForFunction(() => document.querySelector('#syl-root').shadowRoot.querySelector('#status').textContent.includes('额度已用完'));
    assert.deepEqual(f.writes, [501, 502]);
    assert.match(await field(f.page, 'counts').textContent(), /成功 2/);
    assert.match(await field(f.page, 'quota').textContent(), /剩余 0/);
    await f.page.screenshot({ path: 'test-results/desktop-quota.png', fullPage: true });
    assert.deepEqual(f.errors, []); assert.deepEqual(f.unexpected, []);
  } finally { await f.context.close(); }
});

test('手机浏览器：面板在视口内、可折叠，切换话题立即停止旧任务', async () => {
  const f = await setup({ mobile: true });
  try {
    const bounds = await f.page.locator('#syl-root .panel').boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390,
      JSON.stringify({ bounds, viewport: await f.page.evaluate(() => ({ width: innerWidth, height: innerHeight,
        meta: document.querySelector('meta[name="viewport"]')?.content })) }));
    assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 844);
    await field(f.page, 'fold').click(); await field(f.page, 'launcher').click();
    await preview(f.page); await f.page.screenshot({ path: 'test-results/mobile-preview.png', fullPage: true });
    await field(f.page, 'start').click();
    await f.page.waitForFunction(() => document.querySelector('#syl-root').shadowRoot.querySelector('#counts').textContent.includes('成功 1'));
    await f.page.evaluate(() => history.pushState({}, '', '/t/other/999'));
    await f.page.waitForFunction(() => document.querySelector('#syl-root').shadowRoot.querySelector('#status').textContent.includes('话题已切换'));
    await new Promise(r => setTimeout(r, 1200));
    assert.deepEqual(f.writes, [500]);
    assert.equal(await field(f.page, 'start').isDisabled(), true);
    assert.deepEqual(f.errors, []); assert.deepEqual(f.unexpected, []);
  } finally { await f.context.close(); }
});

test('浏览器：限流倒计时可以停止，停止后等待结束也不会再发请求', async () => {
  const f = await setup({ rateLimit: true });
  try {
    await preview(f.page); await field(f.page, 'start').click();
    await f.page.waitForFunction(() => document.querySelector('#syl-root').shadowRoot.querySelector('#status').textContent.includes('临时限流'));
    await field(f.page, 'stop').click();
    await f.page.waitForFunction(() => !document.querySelector('#syl-root').shadowRoot.querySelector('#preview').disabled);
    await new Promise(r => setTimeout(r, 2200));
    assert.equal(f.writes.length, 1);
    assert.match(await field(f.page, 'status').textContent(), /已停止/);
    assert.deepEqual(f.errors, []); assert.deepEqual(f.unexpected, []);
  } finally { await f.context.close(); }
});

test('浏览器：同一站点的另一个标签页不能同时启动点赞任务', async () => {
  const f = await setup();
  try {
    const second = await f.newPage();
    await preview(f.page); await preview(second);
    await field(f.page, 'interval').fill('5'); await field(f.page, 'preview').click();
    await f.page.waitForFunction(() => !document.querySelector('#syl-root').shadowRoot.querySelector('#start').disabled);
    await field(f.page, 'start').click();
    await f.page.waitForFunction(() => document.querySelector('#syl-root').shadowRoot.querySelector('#counts').textContent.includes('成功 1'));
    await field(second, 'start').click();
    await second.waitForFunction(() => document.querySelector('#syl-root').shadowRoot.querySelector('#status').textContent.includes('另一个水源标签页'));
    await field(f.page, 'stop').click();
    assert.ok(f.writes.length >= 1);
    assert.ok(f.writers.every(page => page === f.page), '第二个标签页不得发送点赞请求');
    assert.deepEqual(f.errors, []); assert.deepEqual(f.unexpected, []);
  } finally { await f.context.close(); }
});

test('用户模式：从首页启动，按最新到最旧跨话题点赞，额度归零停止', async () => {
  const f = await setup({ quota: 2 });
  try {
    for (let i = 0; i < f.posts.length; i++) f.posts[i].topic_id = 200 + i;
    await f.page.evaluate(() => history.pushState({}, '', '/latest'));
    await f.page.waitForFunction(() => document.querySelector('#syl-root').shadowRoot.querySelector('#topic').textContent.includes('请先打开'));
    await field(f.page, 'mode').selectOption('user'); await field(f.page, 'target').fill('@Alice');
    await field(f.page, 'interval').fill('0.1'); await field(f.page, 'preview').click();
    await f.page.waitForFunction(() => document.querySelector('#syl-root').shadowRoot.querySelector('#status').textContent.includes('预览完成'));
    assert.equal(f.writes.length, 0);
    await f.page.screenshot({ path: 'test-results/desktop-user-preview.png', fullPage: true });
    await field(f.page, 'start').click();
    await f.page.waitForFunction(() => document.querySelector('#syl-root').shadowRoot.querySelector('#status').textContent.includes('额度已用完'));
    assert.deepEqual(f.writes, [541, 539]);
    assert.equal(await field(f.page, 'from').isVisible(), false);
    assert.deepEqual(f.errors, []); assert.deepEqual(f.unexpected, []);
  } finally { await f.context.close(); }
});

test('手机用户模式：运行中不能切换模式，停止后继续且已赞跳过', async () => {
  const f = await setup({ mobile: true, quota: 2 });
  try {
    await field(f.page, 'mode').selectOption('user'); await field(f.page, 'target').fill('alice');
    await field(f.page, 'interval').fill('5'); await field(f.page, 'preview').click();
    await f.page.waitForFunction(() => !document.querySelector('#syl-root').shadowRoot.querySelector('#start').disabled);
    await f.page.screenshot({ path: 'test-results/mobile-user-preview.png', fullPage: true });
    await field(f.page, 'start').click();
    await f.page.waitForFunction(() => document.querySelector('#syl-root').shadowRoot.querySelector('#counts').textContent.includes('成功 1'));
    assert.equal(await field(f.page, 'mode').isDisabled(), true);
    await field(f.page, 'stop').click();
    await f.page.waitForFunction(() => !document.querySelector('#syl-root').shadowRoot.querySelector('#preview').disabled);
    assert.match(await field(f.page, 'status').textContent(), /已停止/);
    await field(f.page, 'start').click();
    await f.page.waitForFunction(() => document.querySelector('#syl-root').shadowRoot.querySelector('#status').textContent.includes('额度已用完'));
    assert.deepEqual(f.writes, [541, 539]);
    await field(f.page, 'mode').selectOption('topic');
    assert.equal(await field(f.page, 'from').isVisible(), true);
    assert.equal(await field(f.page, 'start').isDisabled(), true);
    assert.deepEqual(f.errors, []); assert.deepEqual(f.unexpected, []);
  } finally { await f.context.close(); }
});

for (const mobile of [false, true]) {
  test(`${mobile ? '手机触摸' : '桌面鼠标'}：折叠按钮可拖动，拖动不展开，单击仍可展开`, async () => {
    const f = await setup({ mobile });
    try {
      await field(f.page, 'fold').click();
      const before = await field(f.page, 'launcher').boundingBox();
      const start = { x: before.x + before.width / 2, y: before.y + before.height / 2 };
      const end = { x: start.x + (mobile ? 100 : -160), y: start.y - 70 };
      if (mobile) {
        const cdp = await f.context.newCDPSession(f.page);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...start, id: 1 }] });
        for (let step = 1; step <= 5; step++) {
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1,
            x: start.x + (end.x - start.x) * step / 5, y: start.y + (end.y - start.y) * step / 5 }] });
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await cdp.detach();
      } else {
        await f.page.mouse.move(start.x, start.y); await f.page.mouse.down();
        await f.page.mouse.move(end.x, end.y, { steps: 5 }); await f.page.mouse.up();
      }
      assert.equal(await field(f.page, 'launcher').isVisible(), true, '拖动松手后应保持折叠');
      const after = await field(f.page, 'launcher').boundingBox();
      assert.ok(Math.abs(after.x - before.x) > 50 && Math.abs(after.y - before.y) > 30,
        JSON.stringify({ before, after }));
      assert.ok(after.x >= 0 && after.x + after.width <= (mobile ? 390 : 1360));
      if (mobile) await field(f.page, 'launcher').tap(); else await field(f.page, 'launcher').click();
      await f.page.locator('#syl-root .panel').waitFor({ state: 'visible', timeout: 1500 });
      assert.equal(await f.page.locator('#syl-root .panel').isVisible(), true, '拖动后正常点击仍应展开');
      assert.deepEqual(f.errors, []); assert.deepEqual(f.unexpected, []);
    } finally { await f.context.close(); }
  });
}

test('用户模式：预览后、运行中及暂停后切页都保留目标和进度', async () => {
  const f = await setup({ quota: 2 });
  try {
    await field(f.page, 'mode').selectOption('user'); await field(f.page, 'target').fill('alice');
    await field(f.page, 'interval').fill('5'); await field(f.page, 'preview').click();
    await f.page.waitForFunction(() => !document.querySelector('#syl-root').shadowRoot.querySelector('#start').disabled);
    await f.page.evaluate(() => history.pushState({}, '', '/latest'));
    await f.page.waitForTimeout(700);
    assert.equal(await field(f.page, 'start').isEnabled(), true, '切页不应使用户模式的预览失效');
    await field(f.page, 'start').click();
    await f.page.waitForFunction(() => document.querySelector('#syl-root').shadowRoot.querySelector('#counts').textContent.includes('成功 1'));
    await f.page.evaluate(() => history.pushState({}, '', '/t/other/999'));
    await f.page.waitForTimeout(700);
    assert.equal(await field(f.page, 'stop').isEnabled(), true, '用户模式运行中切页不应自动停止');
    assert.equal(await field(f.page, 'target').inputValue(), 'alice');
    await field(f.page, 'stop').click();
    await f.page.waitForFunction(() => !document.querySelector('#syl-root').shadowRoot.querySelector('#preview').disabled);
    await f.page.evaluate(() => history.pushState({}, '', '/u/bob/activity'));
    await f.page.waitForTimeout(700);
    assert.equal(await field(f.page, 'start').isEnabled(), true, '暂停后切页仍可继续原任务');
    assert.match(await field(f.page, 'counts').textContent(), /成功 1/);
    await field(f.page, 'start').click();
    await f.page.waitForFunction(() => document.querySelector('#syl-root').shadowRoot.querySelector('#status').textContent.includes('额度已用完'));
    assert.deepEqual(f.writes, [541, 539]);
    assert.deepEqual(f.errors, []); assert.deepEqual(f.unexpected, []);
  } finally { await f.context.close(); }
});

test('手机触摸：拖动展开标题栏后，轻点折叠按钮立即生效', async () => {
  const f = await setup({ mobile: true });
  try {
    const before = await field(f.page, 'drag').boundingBox();
    const start = { x: before.x + 25, y: before.y + 20 };
    const cdp = await f.context.newCDPSession(f.page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...start, id: 1 }] });
    for (let step = 1; step <= 5; step++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1,
        x: start.x, y: start.y - step * 10 }] });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await cdp.detach();
    const after = await field(f.page, 'drag').boundingBox();
    assert.ok(before.y - after.y > 30, '展开标题栏应仍可触摸拖动');
    await field(f.page, 'fold').tap();
    await field(f.page, 'launcher').waitFor({ state: 'visible', timeout: 1500 });
    assert.deepEqual(f.errors, []); assert.deepEqual(f.unexpected, []);
  } finally { await f.context.close(); }
});
