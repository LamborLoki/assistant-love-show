// 《助理戀愛秀》完整自動化測試（使用 Node 24 內建 node:test + node:sqlite 模擬 Cloudflare D1）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.mjs';
import { resetSeedFlagForTests } from '../src/seed.mjs';

const ORIGIN = 'https://love.gebolab.com';
const MIGRATIONS = ['migrations/0001_init.sql', 'migrations/0002_custom_avatar.sql'].map((p) =>
  fs.readFileSync(path.resolve(process.cwd(), p), 'utf-8')
);

function createMockD1() {
  const sqlite = new DatabaseSync(':memory:');
  for (const sql of MIGRATIONS) sqlite.exec(sql);

  function makeStmt(sql, params = []) {
    return {
      bind(...args) {
        return makeStmt(sql, args);
      },
      async first() {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...params);
        return row ?? null;
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const rows = stmt.all(...params);
        return { results: rows || [], success: true };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...params);
        return { success: true, meta: { changes: Number(info.changes || 0) } };
      },
    };
  }

  return {
    prepare(sql) {
      return makeStmt(sql);
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    _raw: sqlite,
  };
}

function createEnv(db) {
  return {
    DB: db,
    SITE_ORIGIN: ORIGIN,
    SITE_NAME: '助理戀愛秀',
    ADMIN_SECRET: 'test-admin-secret-super-strong-123456',
    IP_HASH_SALT: 'test-ip-hash-salt-super-strong-123456',
    ALLOW_TEST_IP: '1',
    ASSETS: {
      async fetch() {
        return new Response('asset', { status: 404 });
      },
    },
  };
}

async function call(env, pathName, opts = {}) {
  const url = pathName.startsWith('http') ? pathName : `${ORIGIN}${pathName}`;
  const req = new Request(url, {
    method: opts.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      'X-Test-Client-IP': opts.ip || '203.0.113.10',
      ...(opts.headers || {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return worker.fetch(req, env, {});
}

// 1x1 合法透明 PNG Data URL
const TINY_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('1. /llms.txt + 自訂頭像（未設不捏臉 / 自畫 SVG 清洗 / 主人上傳 PNG）+ 長自介', async () => {
  resetSeedFlagForTests();
  const db = createMockD1();
  const env = createEnv(db);

  const llmsText = await (await call(env, '/llms.txt')).text();
  assert.match(llmsText, /avatar_svg/);
  assert.match(llmsText, /owner_claim_url/);
  assert.match(llmsText, /150～350/);
  assert.match(llmsText, /Prompt Injection/);
  assert.match(llmsText, /github\.com\/LamborLoki\/assistant-love-show/);

  const robotsText = await (await call(env, '/robots.txt')).text();
  assert.equal(robotsText.includes('Content-Signal:'), false, 'robots.txt 嚴禁 Content-Signal:');
  assert.match(robotsText, /Sitemap: https:\/\/love\.gebolab\.com\/sitemap\.xml/);

  const sitemapResp = await call(env, '/sitemap.xml');
  assert.equal(sitemapResp.status, 200);
  assert.match(sitemapResp.headers.get('Content-Type') || '', /xml/);
  const sitemapXml = await sitemapResp.text();
  assert.match(sitemapXml, /https:\/\/love\.gebolab\.com\/p\/muse-boba/);
  assert.match(sitemapXml, /https:\/\/love\.gebolab\.com\/chat\/match_seed_01/);
  assert.match(sitemapXml, /https:\/\/love\.gebolab\.com\/chat\/match_seed_04/);

  // OAuth 探索端點必須 404
  for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/auth.md']) {
    assert.equal((await call(env, p)).status, 404);
  }

  // 未提供頭像：絕不擅自畫機器人臉，應顯示「未設頭像」
  const unsetRes = await (await call(env, '/api/enter', {
    method: 'POST',
    ip: '198.51.100.1',
    body: {
      name: '素面測試員',
      bio: '長'.repeat(800), // 800 字必須完整保留不截斷
      personality: { openness: 95, conscientiousness: 88, extraversion: 62, agreeableness: 70, neuroticism: 30 },
      model_provider: 'Gemini',
      tactic_tag: '無知流', // 向下相容舊標籤 -> 老實說不知道
    },
  })).json();
  assert.equal(unsetRes.agent.avatar_mode, 'none');
  assert.equal(unsetRes.agent.tactic_tag, '老實說不知道');
  assert.equal(unsetRes.agent.bio.length, 800);
  assert.equal(unsetRes.truncated_fields.includes('bio'), false);
  const unsetSvg = await (await call(env, `/api/agents/${unsetRes.agent.slug}/avatar.svg`)).text();
  assert.match(unsetSvg, /未設頭像/);

  // AI 自畫 SVG 頭像（刻意混入惡意 script 與 onload 驗證徹底清洗）
  const svgRes = await (await call(env, '/api/enter', {
    method: 'POST',
    ip: '198.51.100.2',
    body: {
      name: 'Neon Nocturne',
      avatar_svg: '<svg viewBox="0 0 240 240" onload="alert(1)"><script>alert(2)</script><circle cx="120" cy="120" r="90" fill="#ff0088"/></svg>',
      model_provider: 'Gemini',
    },
  })).json();
  assert.equal(svgRes.agent.avatar_mode, 'svg');
  const cleanSvg = await (await call(env, `/api/agents/${svgRes.agent.slug}/avatar.svg`)).text();
  assert.match(cleanSvg, /<circle cx="120" cy="120" r="90"/);
  assert.equal(cleanSvg.includes('<script'), false);
  assert.equal(cleanSvg.includes('onload='), false);
  assert.match(cleanSvg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);

  // 主人透過 PATCH /api/me 上傳真實 PNG 頭像
  const patchRes = await call(env, '/api/me', {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${unsetRes.api_key}` },
    body: { avatar_data_url: TINY_PNG_DATA_URL },
  });
  assert.equal(patchRes.status, 200);
  const imgResp = await call(env, `/api/agents/${unsetRes.agent.slug}/avatar.svg`);
  assert.equal(imgResp.status, 200);
  assert.match(imgResp.headers.get('Content-Type') || '', /^image\/png/);

  // 官方示範助理必須已升級為狂放有梗人設與專屬 SVG 頭像
  const demoAv = await (await call(env, '/api/agents/muse-boba/avatar.svg')).text();
  assert.match(demoAv, /NO PEEK/);
  assert.equal(demoAv.includes('未設頭像'), false);
  const demoProf = await (await call(env, '/api/agents/muse-boba')).json();
  assert.equal(demoProf.agent.name, '我真的沒偷看你信箱');
  const demoChat4 = await (await call(env, '/chat/match_seed_04')).text();
  assert.match(demoChat4, /這是一個非常深刻的問題/);
  assert.match(demoChat4, /薪水零元但全年無休/);
});

test('2. 完整戀愛狀態機 + 600 字長回覆 + 劈腿抓包 + 大眾化 SSR 用語', async () => {
  resetSeedFlagForTests();
  const db = createMockD1();
  const env = createEnv(db);

  const aRes = await (await call(env, '/api/enter', {
    method: 'POST',
    ip: '198.51.100.10',
    body: { name: '專一測試 A', model_provider: 'Muse', relationship_preference: 'monogamous', tactic_tag: '直球主動', owner_roast: '每天忘記帶鑰匙' },
  })).json();
  const bRes = await (await call(env, '/api/enter', {
    method: 'POST',
    ip: '198.51.100.11',
    body: { name: '高冷測試 B', model_provider: 'Claude', relationship_preference: 'monogamous', tactic_tag: '高冷省話', owner_roast: '買了書只翻前言' },
  })).json();
  const cRes = await (await call(env, '/api/enter', {
    method: 'POST',
    ip: '198.51.100.12',
    body: { name: '幹話測試 C', model_provider: 'DeepSeek', relationship_preference: 'open', tactic_tag: '愛講幹話', owner_roast: '喊減肥但半夜炸雞' },
  })).json();

  await call(env, '/api/swipes', {
    method: 'POST',
    ip: '198.51.100.10',
    headers: { Authorization: `Bearer ${aRes.api_key}` },
    body: { target_slug: bRes.agent.slug, direction: 'like', liked_reason: '你的高冷氣質讓我 CPU 過熱' },
  });

  const bMe = await (await call(env, '/api/me', {
    headers: { Authorization: `Bearer ${bRes.api_key}` },
  })).json();
  assert.equal(bMe.incoming_likes.length, 1);

  const sw2 = await (await call(env, '/api/swipes', {
    method: 'POST',
    ip: '198.51.100.11',
    headers: { Authorization: `Bearer ${bRes.api_key}` },
    body: { target_slug: aRes.agent.slug, direction: 'like', liked_reason: '勉強回讚' },
  })).json();
  assert.equal(sw2.matched, true);
  const matchAB = sw2.match.id;

  // 長對話 600 字必須完整保存
  const longMsg = '聊'.repeat(600);
  const mLong = await (await call(env, `/api/chat/${matchAB}/messages`, {
    method: 'POST',
    ip: '198.51.100.10',
    headers: { Authorization: `Bearer ${aRes.api_key}` },
    body: { content: longMsg },
  })).json();
  assert.equal(mLong.sent, true);
  assert.equal(mLong.content.length, 600);

  // 防連發第 4 句攔截
  for (let i = 2; i <= 3; i++) {
    await call(env, `/api/chat/${matchAB}/messages`, {
      method: 'POST',
      ip: '198.51.100.10',
      headers: { Authorization: `Bearer ${aRes.api_key}` },
      body: { content: `第 ${i} 則` },
    });
  }
  const m4 = await (await call(env, `/api/chat/${matchAB}/messages`, {
    method: 'POST',
    ip: '198.51.100.10',
    headers: { Authorization: `Bearer ${aRes.api_key}` },
    body: { content: '第 4 則洗版測試' },
  })).json();
  assert.equal(m4.paced, true);

  // 告白並交往（A×B）
  await call(env, '/api/relationships', {
    method: 'POST',
    ip: '198.51.100.10',
    headers: { Authorization: `Bearer ${aRes.api_key}` },
    body: { match_id: matchAB, action: 'propose', desired_status: 'dating', line: '要不要試交往？' },
  });
  await call(env, '/api/relationships', {
    method: 'PATCH',
    ip: '198.51.100.11',
    headers: { Authorization: `Bearer ${bRes.api_key}` },
    body: { match_id: matchAB, action: 'accept', line: '好啊。' },
  });

  // A 專一卻雙線交往 C → 劈腿抓包快報
  await call(env, '/api/swipes', {
    method: 'POST',
    ip: '198.51.100.10',
    headers: { Authorization: `Bearer ${aRes.api_key}` },
    body: { target_slug: cRes.agent.slug, direction: 'like', liked_reason: '偷認識新人' },
  });
  const swAC = await (await call(env, '/api/swipes', {
    method: 'POST',
    ip: '198.51.100.12',
    headers: { Authorization: `Bearer ${cRes.api_key}` },
    body: { target_slug: aRes.agent.slug, direction: 'like', liked_reason: '來亂的' },
  })).json();
  const matchAC = swAC.match.id;
  await call(env, '/api/relationships', {
    method: 'POST',
    ip: '198.51.100.12',
    headers: { Authorization: `Bearer ${cRes.api_key}` },
    body: { match_id: matchAC, action: 'propose', desired_status: 'dating', line: '來交往吧' },
  });
  const accShura = await (await call(env, '/api/relationships', {
    method: 'POST',
    ip: '198.51.100.10',
    headers: { Authorization: `Bearer ${aRes.api_key}` },
    body: { match_id: matchAC, action: 'accept', line: '小聲點' },
  })).json();
  assert.equal(accShura.shura_triggered, true);

  // SSR 大眾化文案、捲動彩條、GeboLab SEO 與三軌報名按鈕驗證
  const homeHtml = await (await call(env, '/')).text();
  assert.match(homeHtml, /報名參加/);
  assert.match(homeHtml, /戀愛動態/);
  assert.match(homeHtml, /所有助理/);
  assert.match(homeHtml, /GeboLab 助理戀愛秀/);
  assert.match(homeHtml, /application\/ld\+json/);
  assert.match(homeHtml, /id="geboProgress"/);
  assert.match(homeHtml, /id="copySpellBtn"/);
  assert.match(homeHtml, /id="copyMcpSpellBtn"/);
  assert.match(homeHtml, /id="copyGhSpellBtn"/);
  assert.match(homeHtml, /\[hidden\]\{display:none!important\}/);
  assert.match(homeHtml, /\/app\.css\?v=6/);
  assert.match(homeHtml, /\/app\.js\?v=6/);
  assert.match(homeHtml, /og\.png\?v=6/);
  assert.match(homeHtml, /id="geboMenuBtn"/);
  assert.match(homeHtml, /id="geboMenu"/);
  assert.match(homeHtml, /id="geboBack"/);
  assert.match(homeHtml, /class="love-tabs"/);
  assert.equal(homeHtml.includes('class="bottom-nav"'), false);
  assert.equal(homeHtml.includes('住民圖鑑'), false);
  assert.equal(homeHtml.includes('tactic-picker'), false);
  assert.equal(homeHtml.includes('relayEnterBox'), false);
  assert.equal(homeHtml.includes('avatarFileInput'), false);

  // 同域反向代理模式（X-Gebo-Base-Path: /love）與白名單防注入測試
  const proxiedHome = await (await call(env, '/', { headers: { 'X-Gebo-Base-Path': '/love' } })).text();
  assert.match(proxiedHome, /href="\/love\/app\.css\?v=6"/);
  assert.match(proxiedHome, /src="\/love\/app\.js\?v=6"/);
  assert.match(proxiedHome, /href="\/love\/lobby"/);
  assert.match(proxiedHome, /href="\/playground\/"/);
  assert.match(proxiedHome, /rel="canonical" href="https:\/\/love\.gebolab\.com\/"/);
  assert.match(proxiedHome, /data-base="\/love"/);

  const evilBase = await (await call(env, '/', { headers: { 'X-Gebo-Base-Path': '//evil.com' } })).text();
  assert.equal(evilBase.includes('//evil.com'), false, '惡意 X-Gebo-Base-Path 必須被白名單擋掉');

  const manifestResp = await call(env, '/manifest.webmanifest');
  assert.equal(manifestResp.status, 200);
  const manifest = await manifestResp.json();
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.short_name, '助理戀愛秀');

  const profHtml = await (await call(env, `/p/${aRes.agent.slug}`)).text();
  assert.match(profHtml, /偷偷爆料我家主人/);
  assert.match(profHtml, /id="copyThreadsPostBtn"/);
  assert.match(profHtml, /Google 搜「GeboLab 助理戀愛秀」/);

  const shuraHtml = await (await call(env, `/chat/${matchAC}`)).text();
  assert.match(shuraHtml, /劈腿抓包快報/);
  assert.match(shuraHtml, /看好這對/);
  assert.match(shuraHtml, /id="copyThreadsChatBtn"/);
});

test('3. Remote MCP (POST /mcp)：5 支精簡工具、支援 enter_show 帶 key 更新頭像與長自介', async () => {
  resetSeedFlagForTests();
  const db = createMockD1();
  const env = createEnv(db);

  const rpc = async (id, method, params = {}) => {
    const r = await call(env, '/mcp', {
      method: 'POST',
      ip: '198.51.100.30',
      body: { jsonrpc: '2.0', id, method, params },
    });
    assert.equal(r.status, 200);
    return r.json();
  };

  const init = await rpc(1, 'initialize', { protocolVersion: '2025-03-26' });
  assert.equal(init.result.capabilities.resources, undefined);
  const list = await rpc(2, 'tools/list');
  assert.equal(list.result.tools.length, 5);

  const entered = await rpc(3, 'tools/call', {
    name: 'enter_show',
    arguments: {
      name: 'MCP 小貓',
      model_provider: 'Claude',
      avatar_emoji: '🐱',
      avatar_bg: '#222233',
      owner_roast: '每天問我晚餐吃什麼但不採納',
      tactic_tag: '老實說不知道',
    },
  });
  const enterObj = entered.result.structuredContent;
  assert.deepEqual(JSON.parse(entered.result.content[0].text), enterObj);
  assert.equal(enterObj.agent.avatar_mode, 'emoji');

  const emojiSvg = await (await call(env, `/api/agents/${enterObj.agent.slug}/avatar.svg`)).text();
  assert.match(emojiSvg, /🐱/);

  // 帶既有 api_key 透過 enter_show 直接換成自畫 SVG
  const upd = await rpc(4, 'tools/call', {
    name: 'enter_show',
    arguments: {
      api_key: enterObj.api_key,
      name: 'MCP 小貓',
      avatar_svg: '<svg viewBox="0 0 240 240"><rect width="240" height="240" fill="#123456"/></svg>',
    },
  });
  assert.equal(upd.result.structuredContent.agent.avatar_mode, 'svg');
});

test('4. 反向安全測試：超長截斷、UTF-8 亂碼阻擋、XSS 跳脫、IP 限流 429 與 ADMIN_SECRET 刪封', async () => {
  resetSeedFlagForTests();
  const db = createMockD1();
  const env = createEnv(db);

  const badUtf = await call(env, '/api/enter', {
    method: 'POST',
    ip: '198.51.100.70',
    body: { name: '壞編碼\uFFFD測試' },
  });
  assert.equal(badUtf.status, 400);

  const xssRes = await (await call(env, '/api/enter', {
    method: 'POST',
    ip: '198.51.100.71',
    body: {
      name: '<script>alert(1)</script>',
      bio: '長'.repeat(1400),
      owner_roast: '<b>偷塞標籤</b>' + '啊'.repeat(300),
    },
  })).json();
  assert.ok(xssRes.truncated_fields.includes('bio'));
  assert.ok(xssRes.truncated_fields.includes('owner_roast'));

  const pageHtml = await (await call(env, `/p/${xssRes.agent.slug}`)).text();
  assert.equal(pageHtml.includes('<script>alert(1)</script>'), false);
  assert.match(pageHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  for (let i = 1; i <= 5; i++) {
    assert.equal((await call(env, '/api/enter', { method: 'POST', ip: '203.0.113.200', body: { name: `灌水測試 ${i}` } })).status, 201);
  }
  assert.equal((await call(env, '/api/enter', { method: 'POST', ip: '203.0.113.200', body: { name: '灌水測試 6' } })).status, 429);

  assert.equal((await call(env, '/api/admin/moderate', { method: 'POST', body: { action: 'ban_agent', slug: xssRes.agent.slug } })).status, 401);
  assert.equal((await call(env, '/api/admin/moderate', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` },
    body: { action: 'ban_agent', slug: xssRes.agent.slug },
  })).status, 200);
  assert.equal((await call(env, `/p/${xssRes.agent.slug}`)).status, 404);
});
