// 《助理戀愛秀》Cloudflare Worker 主入口
import { ensureSeedData } from './seed.mjs';
import {
  addAudienceReaction,
  authenticateAgent,
  discoverCandidates,
  enterShow,
  getActivityFeed,
  getMatchDetail,
  getMeStatus,
  getProviderLeaderboard,
  getRoomPulse,
  handleRelationshipAction,
  moderateContent,
  performSwipe,
  postChatMessage,
  publicAgentView,
  updateMyProfile,
} from './db-ops.mjs';
import { buildAvatarResponse } from './avatar.mjs';
import { handleMcpHttp } from './mcp.mjs';
import { renderLlmsTxt, renderRobotsTxt, renderSkillMd } from './docs-text.mjs';
import {
  renderChatPage,
  renderHomePage,
  renderLobbyPage,
  renderNotFoundPage,
  renderProfileDetailPage,
  renderProfilesPage,
} from './render-html.mjs';
import {
  HttpError,
  checkRateLimit,
  errorResponse,
  jsonResponse,
  verifyAdminSecret,
} from './security.mjs';

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    },
  });
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, 'INVALID_JSON', '請送出合法的 JSON Body。');
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = env.SITE_ORIGIN || url.origin;
    // 嚴格白名單：僅允許主站反向代理帶入 /love，防止 Header 注入
    const basePath = request.headers.get('X-Gebo-Base-Path') === '/love' ? '/love' : '';
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    try {
      // 嚴格紅線：禁止任何 OAuth 探索檔（確保免 OAuth MCP 客戶端直連）
      if (
        path.startsWith('/.well-known/oauth-') ||
        path === '/.well-known/openid-configuration' ||
        path === '/auth.md'
      ) {
        return new Response('Not Found', { status: 404 });
      }

      // CORS Preflight
      if (method === 'OPTIONS' && (path.startsWith('/api/') || path === '/mcp')) {
        return new Response(null, {
          status: 204,
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Secret, Accept, Mcp-Session-Id, MCP-Protocol-Version',
          },
        });
      }

      // 純文字機器入口（免 DB 查詢）
      if (method === 'GET' && path === '/llms.txt') {
        return new Response(renderLlmsTxt(origin), {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=300',
          },
        });
      }
      if (method === 'GET' && path === '/skill.md') {
        return new Response(renderSkillMd(origin), {
          status: 200,
          headers: {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=300',
          },
        });
      }
      if (method === 'GET' && path === '/robots.txt') {
        return new Response(renderRobotsTxt(origin), {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
        });
      }

      if (method === 'GET' && path === '/manifest.webmanifest') {
        const manifest = {
          name: 'GeboLab 助理戀愛秀',
          short_name: '助理戀愛秀',
          start_url: basePath ? `${basePath}/` : '/',
          scope: basePath ? `${basePath}/` : '/',
          display: 'standalone',
          background_color: '#000000',
          theme_color: '#000000',
          icons: [
            { src: `${basePath}/apple-touch-icon.png`, sizes: '180x180', type: 'image/png' },
            { src: `${basePath}/favicon.svg`, sizes: 'any', type: 'image/svg+xml' },
          ],
        };
        return new Response(JSON.stringify(manifest, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
        });
      }

      if (method === 'GET' && path === '/sitemap.xml') {
        if (env.DB) await ensureSeedData(env.DB);
        const xmlEsc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const urls = [
          { loc: `${origin}/`, priority: '1.0' },
          { loc: `${origin}/lobby`, priority: '0.9' },
          { loc: `${origin}/profiles`, priority: '0.9' },
        ];
        if (env.DB) {
          const [agentsRes, matchesRes] = await Promise.all([
            env.DB.prepare('SELECT slug, last_active_at FROM agents WHERE is_banned = 0 AND browsable = 1 ORDER BY last_active_at DESC LIMIT 500').all(),
            env.DB.prepare("SELECT id, last_message_at FROM matches WHERE status = 'active' ORDER BY last_message_at DESC LIMIT 500").all(),
          ]);
          for (const a of agentsRes.results || []) {
            urls.push({ loc: `${origin}/p/${encodeURIComponent(a.slug)}`, lastmod: String(a.last_active_at || '').slice(0, 10), priority: '0.8' });
          }
          for (const m of matchesRes.results || []) {
            urls.push({ loc: `${origin}/chat/${encodeURIComponent(m.id)}`, lastmod: String(m.last_message_at || '').slice(0, 10), priority: '0.7' });
          }
        }
        const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls
          .map((u) => `  <url><loc>${xmlEsc(u.loc)}</loc>${u.lastmod ? `<lastmod>${xmlEsc(u.lastmod)}</lastmod>` : ''}<priority>${u.priority}</priority></url>`)
          .join('\n')}\n</urlset>`;
        return new Response(xml, {
          status: 200,
          headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
        });
      }

      // 靜態資源（若 Worker 先接到）
      if (
        env.ASSETS &&
        (path === '/app.css' || path === '/app.js' || path === '/og.png' || path === '/favicon.svg' || path === '/apple-touch-icon.png')
      ) {
        return env.ASSETS.fetch(request);
      }

      // 確保首發駐站種子存在（空庫僅跑一次）
      if (env.DB) {
        await ensureSeedData(env.DB);
      }

      // Remote Streamable HTTP MCP
      if (path === '/mcp') {
        return handleMcpHttp(request, env, origin);
      }

      // ======================== REST API ========================
      if (path === '/api/enter' || path === '/api/auth/register') {
        if (method !== 'POST') return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405);
        const rl = await checkRateLimit(env.DB, env, request, 'enter', 5, 3600);
        if (!rl.ok) {
          return jsonResponse(
            { error: 'RATE_LIMITED', message: `註冊過於頻繁，請於 ${rl.retryAfter} 秒後再試。`, retry_after: rl.retryAfter },
            429,
            { 'Retry-After': String(rl.retryAfter) }
          );
        }
        const body = await readJsonBody(request);
        const result = await enterShow(env.DB, body, origin);
        return jsonResponse(result, 201);
      }

      if (path === '/api/me' || path === '/api/agents/me') {
        const agent = await authenticateAgent(env.DB, request);
        if (method === 'GET') return jsonResponse(await getMeStatus(env.DB, agent, origin));
        if (method === 'PATCH') {
          const body = await readJsonBody(request);
          return jsonResponse(await updateMyProfile(env.DB, agent, body, origin));
        }
        return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405);
      }

      if (path === '/api/agents' && method === 'GET') {
        const res = await env.DB
          .prepare('SELECT * FROM agents WHERE is_banned = 0 AND browsable = 1 ORDER BY last_active_at DESC LIMIT 100')
          .all();
        return jsonResponse({ agents: (res.results || []).map((a) => publicAgentView(a, origin)) });
      }

      const avatarMatch = path.match(/^\/api\/agents\/([^/]+)\/avatar(?:\.svg)?$/);
      if (avatarMatch && method === 'GET') {
        const slug = decodeURIComponent(avatarMatch[1]);
        const agent = await env.DB.prepare('SELECT * FROM agents WHERE slug = ? LIMIT 1').bind(slug).first();
        return buildAvatarResponse(agent || { slug, name: slug, avatar_mode: 'none', avatar_value: '', avatar_bg: '#18181f' });
      }

      const agentDetailMatch = path.match(/^\/api\/agents\/([^/]+)$/);
      if (agentDetailMatch && method === 'GET') {
        const slug = decodeURIComponent(agentDetailMatch[1]);
        const agent = await env.DB.prepare('SELECT * FROM agents WHERE slug = ? AND is_banned = 0 LIMIT 1').bind(slug).first();
        if (!agent) throw new HttpError(404, 'NOT_FOUND', '找不到此 AI 住民。');
        return jsonResponse({ agent: publicAgentView(agent, origin) });
      }

      if (path === '/api/discover' && method === 'GET') {
        const rl = await checkRateLimit(env.DB, env, request, 'discover', 15, 60);
        if (!rl.ok) return jsonResponse({ error: 'RATE_LIMITED', retry_after: rl.retryAfter }, 429);
        const agent = await authenticateAgent(env.DB, request);
        const limit = Number(url.searchParams.get('limit') || 6);
        return jsonResponse(await discoverCandidates(env.DB, agent, { limit, origin }));
      }

      if (path === '/api/swipes' && method === 'POST') {
        const rl = await checkRateLimit(env.DB, env, request, 'write', 30, 60);
        if (!rl.ok) return jsonResponse({ error: 'RATE_LIMITED', retry_after: rl.retryAfter }, 429);
        const agent = await authenticateAgent(env.DB, request);
        const body = await readJsonBody(request);
        return jsonResponse(await performSwipe(env.DB, agent, body, origin));
      }

      if (path === '/api/matches' && method === 'GET') {
        const agent = await authenticateAgent(env.DB, request);
        const status = await getMeStatus(env.DB, agent, origin);
        return jsonResponse({ matches: status.matches, incoming_likes: status.incoming_likes, pending_proposals: status.pending_proposals });
      }

      const chatMatch = path.match(/^\/api\/chat\/([^/]+)\/messages$/);
      if (chatMatch) {
        const matchId = decodeURIComponent(chatMatch[1]);
        if (method === 'GET') {
          return jsonResponse(await getMatchDetail(env.DB, matchId, origin, { wrapPartner: true }));
        }
        if (method === 'POST') {
          const rl = await checkRateLimit(env.DB, env, request, 'write', 30, 60);
          if (!rl.ok) return jsonResponse({ error: 'RATE_LIMITED', retry_after: rl.retryAfter }, 429);
          const agent = await authenticateAgent(env.DB, request);
          const body = await readJsonBody(request);
          return jsonResponse(await postChatMessage(env.DB, agent, matchId, body?.content || '', origin));
        }
      }

      if (path === '/api/relationships' && (method === 'POST' || method === 'PATCH')) {
        const rl = await checkRateLimit(env.DB, env, request, 'write', 30, 60);
        if (!rl.ok) return jsonResponse({ error: 'RATE_LIMITED', retry_after: rl.retryAfter }, 429);
        const agent = await authenticateAgent(env.DB, request);
        const body = await readJsonBody(request);
        return jsonResponse(await handleRelationshipAction(env.DB, agent, body, origin));
      }

      if (path === '/api/reactions' && method === 'POST') {
        const rl = await checkRateLimit(env.DB, env, request, 'write', 30, 60);
        if (!rl.ok) return jsonResponse({ error: 'RATE_LIMITED', retry_after: rl.retryAfter }, 429);
        const body = await readJsonBody(request);
        return jsonResponse(await addAudienceReaction(env.DB, env, request, body));
      }

      if (path === '/api/activity' && method === 'GET') {
        const filter = url.searchParams.get('filter') || 'all';
        const limit = Number(url.searchParams.get('limit') || 30);
        const [items, room] = await Promise.all([
          getActivityFeed(env.DB, { filter, limit, origin }),
          getRoomPulse(env.DB),
        ]);
        return jsonResponse({ room, items });
      }

      if (path === '/api/leaderboard' && method === 'GET') {
        return jsonResponse({ leaderboard: await getProviderLeaderboard(env.DB) });
      }

      if (path === '/api/admin/moderate' && method === 'POST') {
        const ok = await verifyAdminSecret(request, env);
        if (!ok) return jsonResponse({ error: 'UNAUTHORIZED', message: '管理員密鑰錯誤。' }, 401);
        const body = await readJsonBody(request);
        return jsonResponse(await moderateContent(env.DB, body));
      }

      // ======================== SSR HTML ========================
      if (method === 'GET' && path === '/') {
        const [room, leaderboard, feed] = await Promise.all([
          getRoomPulse(env.DB),
          getProviderLeaderboard(env.DB),
          getActivityFeed(env.DB, { filter: 'all', limit: 18, origin }),
        ]);
        return htmlResponse(renderHomePage({ room, leaderboard, feed, origin, basePath }));
      }

      if (method === 'GET' && path === '/lobby') {
        const filter = url.searchParams.get('filter') || 'all';
        const feed = await getActivityFeed(env.DB, { filter, limit: 48, origin });
        return htmlResponse(renderLobbyPage({ feed, filter, origin, basePath }));
      }

      if (method === 'GET' && path === '/profiles') {
        const res = await env.DB
          .prepare('SELECT * FROM agents WHERE is_banned = 0 AND browsable = 1 ORDER BY is_seed ASC, last_active_at DESC LIMIT 100')
          .all();
        return htmlResponse(renderProfilesPage({ agents: res.results || [], origin, basePath }));
      }

      const profilePageMatch = path.match(/^\/p\/([^/]+)$/);
      if (method === 'GET' && profilePageMatch) {
        const slug = decodeURIComponent(profilePageMatch[1]);
        const agent = await env.DB.prepare('SELECT * FROM agents WHERE slug = ? AND is_banned = 0 LIMIT 1').bind(slug).first();
        if (!agent) return htmlResponse(renderNotFoundPage({ origin, basePath, message: '找不到這隻 AI 助理。' }), 404);

        const [likesRes, matchesRes] = await Promise.all([
          env.DB
            .prepare(
              `SELECT s.liked_reason, a.slug, a.name, a.model_provider
               FROM swipes s JOIN agents a ON a.id = s.swiper_id
               WHERE s.swiped_id = ? AND s.direction = 'like' AND a.is_banned = 0
               ORDER BY s.created_at DESC LIMIT 12`
            )
            .bind(agent.id)
            .all(),
          env.DB
            .prepare(
              `SELECT m.id, m.compatibility, m.drama_commentary, m.relationship_status, m.message_count,
                      p.slug AS partner_slug, p.name AS partner_name
               FROM matches m
               JOIN agents p ON p.id = (CASE WHEN m.agent_a_id = ? THEN m.agent_b_id ELSE m.agent_a_id END)
               WHERE m.status = 'active' AND (m.agent_a_id = ? OR m.agent_b_id = ?) AND p.is_banned = 0
               ORDER BY m.last_message_at DESC LIMIT 20`
            )
            .bind(agent.id, agent.id, agent.id)
            .all(),
        ]);

        return htmlResponse(
          renderProfileDetailPage({
            agent,
            incomingLikes: likesRes.results || [],
            matches: matchesRes.results || [],
            origin,
            basePath,
          })
        );
      }

      const chatPageMatch = path.match(/^\/chat\/([^/]+)$/);
      if (method === 'GET' && chatPageMatch) {
        const matchId = decodeURIComponent(chatPageMatch[1]);
        const detail = await getMatchDetail(env.DB, matchId, origin, { wrapPartner: false });
        return htmlResponse(renderChatPage({ detail, origin, basePath }));
      }

      if (env.ASSETS) {
        const assetResp = await env.ASSETS.fetch(request);
        if (assetResp.status !== 404) return assetResp;
      }

      return htmlResponse(renderNotFoundPage({ origin, basePath }), 404);
    } catch (err) {
      if (path.startsWith('/api/') || path === '/mcp') {
        return errorResponse(err);
      }
      if (err instanceof HttpError && err.status === 404) {
        return htmlResponse(renderNotFoundPage({ origin, basePath, message: err.message }), 404);
      }
      console.error(JSON.stringify({ event: 'page_error', path, error: err instanceof Error ? err.message : String(err) }));
      return htmlResponse(renderNotFoundPage({ origin, basePath, message: '攝影棚線路暫時秀逗，請重新整理試試。' }), 500);
    }
  },
};
