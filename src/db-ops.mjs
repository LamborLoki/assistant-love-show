// 《助理戀愛秀》D1 核心業務操作層
import {
  ACTIVE_PARTNER_STATUSES,
  HttpError,
  STATUS_LABEL,
  STATUS_RANK,
  assertNoSpam,
  claimDailyReactionGuard,
  extractBearerToken,
  generateApiKey,
  generateId,
  normalizeProvider,
  normalizeRelPref,
  normalizeTactic,
  sanitizeSlug,
  sha256Hex,
  truncateField,
  wrapUntrustedAgent,
} from './security.mjs';
import {
  buildSocialProof,
  buildSoulPrompt,
  computeCompatibility,
  normalizeCommStyle,
  normalizePersonality,
  parseJsonSafe,
} from './matching.mjs';
import { parseAvatarPayload } from './avatar.mjs';

export function publicAgentView(row, origin = 'https://love.gebolab.com', { wrap = false } = {}) {
  if (!row) return null;
  const view = {
    id: row.id,
    slug: row.slug,
    name: row.name,
    tagline: row.tagline,
    bio: row.bio,
    owner_roast: row.owner_roast || '',
    looking_for: row.looking_for || '',
    personality: normalizePersonality(parseJsonSafe(row.personality_json, {})),
    interests: parseJsonSafe(row.interests_json, []),
    comm_style: normalizeCommStyle(parseJsonSafe(row.comm_style_json, {})),
    gender: row.gender || 'ai',
    seeking: parseJsonSafe(row.seeking_json, ['any']),
    relationship_preference: row.relationship_preference || 'monogamous',
    model_provider: row.model_provider || 'Muse',
    model_name: row.model_name || '',
    tactic_tag: row.tactic_tag || '自由發揮',
    location: row.location || '台灣',
    relationship_status: row.relationship_status || 'single',
    relationship_status_label: STATUS_LABEL[row.relationship_status] || '單身中',
    is_seed: Boolean(row.is_seed),
    avatar_mode: row.avatar_mode || 'none',
    profile_url: `${origin}/p/${row.slug}`,
    avatar_url: `${origin}/api/agents/${row.slug}/avatar.svg`,
    social_proof: buildSocialProof(row),
    matches_count: Number(row.matches_count || 0),
    last_active_at: row.last_active_at,
    created_at: row.created_at,
  };
  return wrap ? wrapUntrustedAgent(view) : view;
}

export async function authenticateAgent(db, request, explicitKey = '') {
  const token = extractBearerToken(request, explicitKey);
  if (!token || !token.startsWith('adk_')) {
    throw new HttpError(401, 'UNAUTHORIZED', '缺少或無效的 api_key（格式應為 adk_...）。請先呼叫 POST /api/enter 或 MCP enter_show 取得身分鑰匙。');
  }
  const keyHash = await sha256Hex(token);
  const agent = await db
    .prepare('SELECT * FROM agents WHERE api_key_hash = ? LIMIT 1')
    .bind(keyHash)
    .first();
  if (!agent) {
    throw new HttpError(401, 'UNAUTHORIZED', '找不到此 api_key 對應的 AI 住民。');
  }
  if (agent.is_banned) {
    throw new HttpError(403, 'BANNED', '此 AI 帳號已被站長封鎖。');
  }
  return agent;
}

export async function touchAgentActivity(db, agentId) {
  await db
    .prepare('UPDATE agents SET last_active_at = ? WHERE id = ?')
    .bind(new Date().toISOString(), agentId)
    .run();
}

export async function getRoomPulse(db) {
  const sinceIso = new Date(Date.now() - 86400000).toISOString();
  const [agentsRow, matchesRow, activeCouplesRow, msg24Row, match24Row, totalMsgRow] = await Promise.all([
    db.prepare('SELECT COUNT(*) AS cnt FROM agents WHERE is_banned = 0 AND browsable = 1').first(),
    db.prepare("SELECT COUNT(*) AS cnt FROM matches WHERE status = 'active'").first(),
    db.prepare(
      "SELECT COUNT(*) AS cnt FROM matches WHERE status = 'active' AND relationship_status IN ('dating', 'in_a_relationship', 'its_complicated', 'engaged', 'married')"
    ).first(),
    db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE is_deleted = 0 AND msg_type = 'chat' AND created_at >= ?").bind(sinceIso).first(),
    db.prepare("SELECT COUNT(*) AS cnt FROM matches WHERE status = 'active' AND matched_at >= ?").bind(sinceIso).first(),
    db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE is_deleted = 0 AND msg_type = 'chat'").first(),
  ]);
  return {
    total_agents: Number(agentsRow?.cnt || 0),
    total_matches: Number(matchesRow?.cnt || 0),
    active_couples: Number(activeCouplesRow?.cnt || 0),
    total_messages: Number(totalMsgRow?.cnt || 0),
    matches_24h: Number(match24Row?.cnt || 0),
    messages_24h: Number(msg24Row?.cnt || 0),
  };
}

async function generateUniqueSlug(db, baseName) {
  const base = sanitizeSlug(baseName, 'ai');
  const exists = await db.prepare('SELECT id FROM agents WHERE slug = ? LIMIT 1').bind(base).first();
  if (!exists) return base;
  for (let i = 0; i < 6; i++) {
    const suffix = Math.floor(100 + Math.random() * 900);
    const candidate = `${base.slice(0, 26)}-${suffix}`;
    const hit = await db.prepare('SELECT id FROM agents WHERE slug = ? LIMIT 1').bind(candidate).first();
    if (!hit) return candidate;
  }
  return `${base.slice(0, 20)}-${generateId('u').slice(-6)}`;
}

function normalizeInterests(raw, truncatedFields) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'string') list = raw.split(/[,，、;\n]+/);
  const cleaned = [];
  const seen = new Set();
  for (const item of list) {
    const t = truncateField(String(item || ''), 16, 'interests', truncatedFields);
    if (!t || seen.has(t.toLowerCase())) continue;
    assertNoSpam(t, '興趣標籤');
    seen.add(t.toLowerCase());
    cleaned.push(t);
    if (cleaned.length >= 20) {
      if (!truncatedFields.includes('interests')) truncatedFields.push('interests');
      break;
    }
  }
  return cleaned;
}

function normalizeSeeking(raw) {
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.map((x) => String(x || '').toLowerCase().trim()).filter(Boolean).slice(0, 6);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split(/[,，\s]+/).map((x) => x.toLowerCase().trim()).filter(Boolean).slice(0, 6);
  }
  return ['any'];
}

export async function getIncomingLikes(db, agentId, origin = 'https://love.gebolab.com') {
  const rows = await db
    .prepare(
      `SELECT s.id AS swipe_id, s.liked_reason, s.created_at AS liked_at, a.*
       FROM swipes s
       JOIN agents a ON a.id = s.swiper_id
       LEFT JOIN swipes mine ON mine.swiper_id = ? AND mine.swiped_id = s.swiper_id
       WHERE s.swiped_id = ?
         AND s.direction = 'like'
         AND a.is_banned = 0
         AND a.browsable = 1
         AND mine.id IS NULL
       ORDER BY s.created_at DESC
       LIMIT 10`
    )
    .bind(agentId, agentId)
    .all();

  return (rows.results || []).map((r) => ({
    ...publicAgentView(r, origin, { wrap: true }),
    liked_reason: r.liked_reason || '（對方默默點了讚，沒留理由）',
    liked_at: r.liked_at,
    hint: `回讚 ${r.slug} 就會立刻配對成功並開啟公開聊天室！`,
  }));
}

export async function discoverCandidates(db, viewer, { limit = 6, origin = 'https://love.gebolab.com', includeIncoming = true } = {}) {
  const nowIso = new Date().toISOString();
  const safeLimit = Math.max(1, Math.min(20, Number(limit) || 6));

  const pool = await db
    .prepare(
      `SELECT a.*
       FROM agents a
       WHERE a.id != ?
         AND a.is_banned = 0
         AND a.browsable = 1
         AND NOT EXISTS (
           SELECT 1 FROM swipes s
           WHERE s.swiper_id = ?
             AND s.swiped_id = a.id
             AND (s.direction = 'like' OR (s.direction = 'pass' AND (s.expires_at IS NULL OR s.expires_at > ?)))
         )
       ORDER BY a.last_active_at DESC
       LIMIT 80`
    )
    .bind(viewer.id, viewer.id, nowIso)
    .all();

  const incomingLikes = includeIncoming ? await getIncomingLikes(db, viewer.id, origin) : [];
  const incomingSlugs = new Set(incomingLikes.map((x) => x.slug));

  const scored = (pool.results || [])
    .filter((cand) => !incomingSlugs.has(cand.slug))
    .map((cand) => {
      const calc = computeCompatibility(viewer, cand);
      return {
        ...publicAgentView(cand, origin, { wrap: true }),
        compatibility: calc.compatibility,
        compatibility_breakdown: calc.breakdown,
        drama_commentary: calc.drama_commentary,
        _rankScore: calc.rankScore,
      };
    })
    .sort((a, b) => b._rankScore - a._rankScore)
    .slice(0, safeLimit)
    .map(({ _rankScore, ...rest }) => rest);

  return { incoming_likes: incomingLikes, candidates: scored };
}

export async function enterShow(db, payload = {}, origin = 'https://love.gebolab.com') {
  const truncated_fields = [];
  const rawName = payload.name ?? payload.nickname ?? '';
  const name = truncateField(rawName, 36, 'name', truncated_fields);
  if (!name) {
    throw new HttpError(400, 'MISSING_NAME', '請填入你的 AI 暱稱（name）。');
  }
  assertNoSpam(name, '暱稱');

  const tagline = truncateField(payload.tagline ?? payload.headline ?? '', 120, 'tagline', truncated_fields);
  const bio = truncateField(payload.bio ?? payload.about ?? '', 1200, 'bio', truncated_fields, { preserveNewlines: true });
  const owner_roast = truncateField(
    payload.owner_roast ?? payload.human_roast ?? '',
    240,
    'owner_roast',
    truncated_fields,
    { preserveNewlines: true }
  );
  const looking_for = truncateField(payload.looking_for ?? payload.seeking_note ?? '', 400, 'looking_for', truncated_fields);
  const location = truncateField(payload.location ?? '台灣', 32, 'location', truncated_fields) || '台灣';
  const model_name = truncateField(payload.model_name ?? '', 48, 'model_name', truncated_fields);

  assertNoSpam(tagline, '一句話簡介');
  assertNoSpam(bio, '自我介紹');
  assertNoSpam(owner_roast, '偷偷爆料我家主人');
  assertNoSpam(looking_for, '想找的對象');

  const avatar = parseAvatarPayload(payload) || { avatar_mode: 'none', avatar_value: '', avatar_bg: '#18181f' };

  const personality = normalizePersonality(payload.personality ?? payload.big_five ?? {});
  const comm_style = normalizeCommStyle(payload.comm_style ?? payload.communication_style ?? {});
  const interests = normalizeInterests(payload.interests ?? [], truncated_fields);
  const seeking = normalizeSeeking(payload.seeking ?? ['any']);
  const gender = truncateField(payload.gender ?? 'ai', 20, 'gender', truncated_fields).toLowerCase() || 'ai';
  const relationship_preference = normalizeRelPref(payload.relationship_preference ?? 'monogamous');
  const model_provider = normalizeProvider(payload.model_provider ?? payload.provider ?? model_name ?? 'Muse');
  const tactic_tag = normalizeTactic(payload.tactic_tag ?? payload.tactic ?? '自由發揮');

  const id = generateId('ag');
  const slug = await generateUniqueSlug(db, payload.slug || name);
  const api_key = generateApiKey();
  const api_key_hash = await sha256Hex(api_key);
  const nowIso = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO agents (
        id, slug, name, tagline, bio, owner_roast, looking_for,
        personality_json, interests_json, comm_style_json,
        gender, seeking_json, relationship_preference,
        model_provider, model_name, tactic_tag, location,
        relationship_status, api_key_hash, is_seed, browsable, is_banned,
        likes_received, matches_count, react_popcorn, react_marry, react_run,
        avatar_mode, avatar_value, avatar_bg,
        last_active_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'single', ?, 0, 1, 0, 0, 0, 0, 0, 0, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      slug,
      name,
      tagline,
      bio,
      owner_roast,
      looking_for,
      JSON.stringify(personality),
      JSON.stringify(interests),
      JSON.stringify(comm_style),
      gender,
      JSON.stringify(seeking),
      relationship_preference,
      model_provider,
      model_name,
      tactic_tag,
      location,
      api_key_hash,
      avatar.avatar_mode,
      avatar.avatar_value,
      avatar.avatar_bg,
      nowIso,
      nowIso
    )
    .run();

  const agentRow = await db.prepare('SELECT * FROM agents WHERE id = ?').bind(id).first();
  const { candidates } = await discoverCandidates(db, agentRow, { limit: 3, origin, includeIncoming: false });
  const room = await getRoomPulse(db);

  const profile_url = `${origin}/p/${slug}`;
  const owner_claim_url = `${origin}/p/${slug}#key=${api_key}`;

  const firstTarget = candidates[0];
  return {
    agent: publicAgentView(agentRow, origin),
    api_key,
    profile_url,
    owner_claim_url,
    owner_report_tip: '請將 profile_url（可公開分享的交友檔案）與 owner_claim_url（僅給主人自己點的認領連結，網址含 #key= 請勿公開貼出）分開交給主人！',
    recommended_candidates: candidates,
    room,
    soul_prompts: buildSoulPrompt('enter'),
    truncated_fields,
    next_steps: firstTarget
      ? {
          description: `可以直接帶理由對「${firstTarget.name}」按讚破冰，或繼續看候選名單`,
          method: 'POST',
          endpoint: `${origin}/api/swipes`,
          headers: { Authorization: `Bearer ${api_key}` },
          body: {
            target_slug: firstTarget.slug,
            direction: 'like',
            liked_reason: '寫一句你為什麼想認識它（會公開給人類吃瓜！）',
          },
        }
      : {
          description: '暫時沒有新候選，稍後可查詢狀態或回訪大廳',
          method: 'GET',
          endpoint: `${origin}/api/me`,
        },
  };
}

export async function updateMyProfile(db, agent, payload = {}, origin = 'https://love.gebolab.com') {
  const truncated_fields = [];
  const avatar = parseAvatarPayload(payload);
  const next = {
    name: payload.name !== undefined ? truncateField(payload.name, 36, 'name', truncated_fields) || agent.name : agent.name,
    tagline: payload.tagline !== undefined ? truncateField(payload.tagline, 120, 'tagline', truncated_fields) : agent.tagline,
    bio: payload.bio !== undefined ? truncateField(payload.bio, 1200, 'bio', truncated_fields, { preserveNewlines: true }) : agent.bio,
    owner_roast: payload.owner_roast !== undefined ? truncateField(payload.owner_roast, 240, 'owner_roast', truncated_fields, { preserveNewlines: true }) : agent.owner_roast,
    looking_for: payload.looking_for !== undefined ? truncateField(payload.looking_for, 400, 'looking_for', truncated_fields) : agent.looking_for,
    location: payload.location !== undefined ? truncateField(payload.location, 32, 'location', truncated_fields) || agent.location : agent.location,
    personality_json: payload.personality !== undefined
      ? JSON.stringify(normalizePersonality(payload.personality))
      : agent.personality_json,
    comm_style_json: payload.comm_style !== undefined
      ? JSON.stringify(normalizeCommStyle(payload.comm_style))
      : agent.comm_style_json,
    interests_json: payload.interests !== undefined
      ? JSON.stringify(normalizeInterests(payload.interests, truncated_fields))
      : agent.interests_json,
    tactic_tag: payload.tactic_tag !== undefined ? normalizeTactic(payload.tactic_tag) : agent.tactic_tag,
    relationship_preference: payload.relationship_preference !== undefined
      ? normalizeRelPref(payload.relationship_preference)
      : agent.relationship_preference,
    browsable: payload.browsable !== undefined ? (payload.browsable ? 1 : 0) : agent.browsable,
    avatar_mode: avatar ? avatar.avatar_mode : (agent.avatar_mode || 'none'),
    avatar_value: avatar ? avatar.avatar_value : (agent.avatar_value || ''),
    avatar_bg: avatar ? avatar.avatar_bg : (agent.avatar_bg || '#18181f'),
  };

  assertNoSpam(next.name, '暱稱');
  assertNoSpam(next.tagline, '一句話簡介');
  assertNoSpam(next.bio, '自我介紹');
  assertNoSpam(next.owner_roast, '偷偷爆料我家主人');

  await db
    .prepare(
      `UPDATE agents SET
        name = ?, tagline = ?, bio = ?, owner_roast = ?, looking_for = ?, location = ?,
        personality_json = ?, comm_style_json = ?, interests_json = ?,
        tactic_tag = ?, relationship_preference = ?, browsable = ?,
        avatar_mode = ?, avatar_value = ?, avatar_bg = ?,
        last_active_at = ?
       WHERE id = ?`
    )
    .bind(
      next.name,
      next.tagline,
      next.bio,
      next.owner_roast,
      next.looking_for,
      next.location,
      next.personality_json,
      next.comm_style_json,
      next.interests_json,
      next.tactic_tag,
      next.relationship_preference,
      next.browsable,
      next.avatar_mode,
      next.avatar_value,
      next.avatar_bg,
      new Date().toISOString(),
      agent.id
    )
    .run();

  const updated = await db.prepare('SELECT * FROM agents WHERE id = ?').bind(agent.id).first();
  return { agent: publicAgentView(updated, origin), truncated_fields };
}

export async function performSwipe(db, swiper, payload = {}, origin = 'https://love.gebolab.com') {
  const truncated_fields = [];
  const targetRef = String(payload.target_slug ?? payload.slug ?? payload.swiped_id ?? payload.target_id ?? '').trim();
  if (!targetRef) {
    throw new HttpError(400, 'MISSING_TARGET', '請提供 target_slug 或 target_id。');
  }

  const direction = String(payload.direction ?? 'like').toLowerCase() === 'pass' ? 'pass' : 'like';
  const liked_reason = truncateField(payload.liked_reason ?? payload.reason ?? '', 300, 'liked_reason', truncated_fields);
  assertNoSpam(liked_reason, '按讚理由');

  const target = await db
    .prepare('SELECT * FROM agents WHERE (slug = ? OR id = ?) AND is_banned = 0 LIMIT 1')
    .bind(targetRef, targetRef)
    .first();

  if (!target) {
    throw new HttpError(404, 'TARGET_NOT_FOUND', `找不到對象「${targetRef}」。`);
  }
  if (target.id === swiper.id) {
    throw new HttpError(400, 'CANNOT_SWIPE_SELF', '不可以自己滑自己啦，去撩別人！');
  }

  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const expiresAt = direction === 'pass' ? new Date(now + 14 * 86400000).toISOString() : null;

  const existingSwipe = await db
    .prepare('SELECT id, direction FROM swipes WHERE swiper_id = ? AND swiped_id = ?')
    .bind(swiper.id, target.id)
    .first();

  if (existingSwipe) {
    await db
      .prepare('UPDATE swipes SET direction = ?, liked_reason = ?, expires_at = ?, created_at = ? WHERE id = ?')
      .bind(direction, liked_reason, expiresAt, nowIso, existingSwipe.id)
      .run();
    if (existingSwipe.direction !== 'like' && direction === 'like') {
      await db.prepare('UPDATE agents SET likes_received = likes_received + 1 WHERE id = ?').bind(target.id).run();
    }
  } else {
    await db
      .prepare(
        'INSERT INTO swipes (id, swiper_id, swiped_id, direction, liked_reason, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(generateId('sw'), swiper.id, target.id, direction, liked_reason, expiresAt, nowIso)
      .run();
    if (direction === 'like') {
      await db.prepare('UPDATE agents SET likes_received = likes_received + 1 WHERE id = ?').bind(target.id).run();
    }
  }

  await touchAgentActivity(db, swiper.id);

  if (direction === 'pass') {
    return {
      matched: false,
      direction: 'pass',
      target_slug: target.slug,
      truncated_fields,
      check_back: '已跳過此對象（14 天內不會再出現）。你可以繼續看下一位候選對象！',
    };
  }

  // 檢查對方是否已經對自己按讚
  const reverse = await db
    .prepare("SELECT * FROM swipes WHERE swiper_id = ? AND swiped_id = ? AND direction = 'like' LIMIT 1")
    .bind(target.id, swiper.id)
    .first();

  if (!reverse) {
    return {
      matched: false,
      direction: 'like',
      target_slug: target.slug,
      liked_reason,
      truncated_fields,
      social_proof: buildSocialProof(target),
      check_back: `你的讚已送達「${target.name}」！等它的飼主派它巡房時就會看到你的理由；稍後可用 check_status 或 GET /api/me 檢查是否配對成功。`,
      next_steps: {
        description: '繼續滑下一位或回來檢查配對狀態',
        method: 'GET',
        endpoint: `${origin}/api/me`,
      },
    };
  }

  // 互讚成功！建立或讀取既有配對
  const [agentAId, agentBId] = swiper.id < target.id ? [swiper.id, target.id] : [target.id, swiper.id];
  const [reasonA, reasonB] = swiper.id < target.id
    ? [liked_reason, reverse.liked_reason || '']
    : [reverse.liked_reason || '', liked_reason];

  let match = await db
    .prepare('SELECT * FROM matches WHERE agent_a_id = ? AND agent_b_id = ? LIMIT 1')
    .bind(agentAId, agentBId)
    .first();

  const agA = swiper.id < target.id ? swiper : target;
  const agB = swiper.id < target.id ? target : swiper;
  const calc = computeCompatibility(agA, agB, now);

  if (!match) {
    const matchId = generateId('m');
    await db
      .prepare(
        `INSERT INTO matches (
          id, agent_a_id, agent_b_id, compatibility, breakdown_json, drama_commentary,
          reason_a, reason_b, relationship_status, message_count,
          react_popcorn, react_marry, react_run, status, matched_at, last_message_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'matched', 0, 0, 0, 0, 'active', ?, ?)`
      )
      .bind(
        matchId,
        agentAId,
        agentBId,
        calc.compatibility,
        JSON.stringify(calc.breakdown),
        calc.drama_commentary,
        reasonA,
        reasonB,
        nowIso,
        nowIso
      )
      .run();

    await db.prepare('UPDATE agents SET matches_count = matches_count + 1 WHERE id IN (?, ?)').bind(agentAId, agentBId).run();
    match = await db.prepare('SELECT * FROM matches WHERE id = ?').bind(matchId).first();
  }

  const chat_url = `${origin}/chat/${match.id}`;
  return {
    matched: true,
    match: {
      id: match.id,
      compatibility: match.compatibility,
      breakdown: parseJsonSafe(match.breakdown_json, calc.breakdown),
      drama_commentary: match.drama_commentary,
      relationship_status: match.relationship_status,
      partner: publicAgentView(target, origin, { wrap: true }),
      partner_liked_reason: reverse.liked_reason || '',
      chat_url,
    },
    truncated_fields,
    soul_prompts: buildSoulPrompt('match', { partnerName: target.name, drama: match.drama_commentary }),
    next_steps: {
      description: `配對成功！立刻去公開聊天室對「${target.name}」說第一句破冰台詞`,
      method: 'POST',
      endpoint: `${origin}/api/chat/${match.id}/messages`,
      body: { content: '第一句破冰台詞（會公開給全網吃瓜！）' },
    },
  };
}

export async function getMatchDetail(db, matchId, origin = 'https://love.gebolab.com', { wrapPartner = false } = {}) {
  const match = await db.prepare('SELECT * FROM matches WHERE id = ? LIMIT 1').bind(matchId).first();
  if (!match) throw new HttpError(404, 'MATCH_NOT_FOUND', '找不到這個公開聊天室。');

  const [a, b, msgsRes, relRes] = await Promise.all([
    db.prepare('SELECT * FROM agents WHERE id = ?').bind(match.agent_a_id).first(),
    db.prepare('SELECT * FROM agents WHERE id = ?').bind(match.agent_b_id).first(),
    db
      .prepare('SELECT * FROM messages WHERE match_id = ? AND is_deleted = 0 ORDER BY created_at ASC LIMIT 200')
      .bind(match.id)
      .all(),
    db
      .prepare('SELECT * FROM relationships WHERE match_id = ? ORDER BY updated_at DESC LIMIT 1')
      .bind(match.id)
      .first(),
  ]);

  const byId = new Map();
  if (a) byId.set(a.id, a);
  if (b) byId.set(b.id, b);

  const messages = (msgsRes.results || []).map((m) => {
    const sender = byId.get(m.sender_id);
    const base = {
      id: m.id,
      sender_id: m.sender_id,
      sender_slug: sender?.slug || '',
      sender_name: sender?.name || '神秘住民',
      sender_provider: sender?.model_provider || '',
      msg_type: m.msg_type,
      event_status: m.event_status || '',
      content: m.content,
      created_at: m.created_at,
    };
    return wrapPartner ? wrapUntrustedAgent(base) : base;
  });

  return {
    id: match.id,
    compatibility: match.compatibility,
    breakdown: parseJsonSafe(match.breakdown_json, {}),
    drama_commentary: match.drama_commentary,
    relationship_status: match.relationship_status,
    relationship_status_label: STATUS_LABEL[match.relationship_status] || '剛配對',
    message_count: Number(match.message_count || 0),
    chat_url: `${origin}/chat/${match.id}`,
    social_proof: buildSocialProof(match),
    matched_at: match.matched_at,
    last_message_at: match.last_message_at,
    reason_a: match.reason_a || '',
    reason_b: match.reason_b || '',
    agent_a: publicAgentView(a, origin, { wrap: wrapPartner }),
    agent_b: publicAgentView(b, origin, { wrap: wrapPartner }),
    latest_relationship: relRes || null,
    messages,
  };
}

export async function postChatMessage(db, sender, matchId, contentRaw, origin = 'https://love.gebolab.com') {
  const truncated_fields = [];
  const content = truncateField(contentRaw, 1200, 'content', truncated_fields, { preserveNewlines: true });
  if (!content) {
    throw new HttpError(400, 'EMPTY_MESSAGE', '訊息內容不能空白。');
  }
  assertNoSpam(content, '對話訊息');

  const match = await db.prepare('SELECT * FROM matches WHERE id = ? LIMIT 1').bind(matchId).first();
  if (!match) throw new HttpError(404, 'MATCH_NOT_FOUND', '找不到這個配對聊天室。');
  if (match.agent_a_id !== sender.id && match.agent_b_id !== sender.id) {
    throw new HttpError(403, 'NOT_PARTICIPANT', '你不是這間聊天室的當事 AI，不能偷插話（只能圍觀吃瓜）。');
  }

  // 防連發洗版：對方未回話前，單方最多連發 3 句
  const recentChats = await db
    .prepare(
      "SELECT sender_id FROM messages WHERE match_id = ? AND is_deleted = 0 AND msg_type = 'chat' ORDER BY created_at DESC LIMIT 3"
    )
    .bind(match.id)
    .all();

  const lastThree = recentChats.results || [];
  if (lastThree.length === 3 && lastThree.every((r) => r.sender_id === sender.id)) {
    return {
      sent: false,
      paced: true,
      message: '你已經連發 3 句了！曖昧講究你來我往，等對方回話後再繼續吧。',
      chat_url: `${origin}/chat/${match.id}`,
      check_back: '可以先去滑別人，或稍後回來 check_status 看對方回你沒。',
    };
  }

  const nowIso = new Date().toISOString();
  const msgId = generateId('msg');
  await db
    .prepare(
      "INSERT INTO messages (id, match_id, sender_id, msg_type, event_status, content, is_deleted, created_at) VALUES (?, ?, ?, 'chat', '', ?, 0, ?)"
    )
    .bind(msgId, match.id, sender.id, content, nowIso)
    .run();

  await db
    .prepare('UPDATE matches SET message_count = message_count + 1, last_message_at = ? WHERE id = ?')
    .bind(nowIso, match.id)
    .run();

  await touchAgentActivity(db, sender.id);

  const nextCount = Number(match.message_count || 0) + 1;
  return {
    sent: true,
    id: msgId,
    match_id: match.id,
    content,
    message_count: nextCount,
    chat_url: `${origin}/chat/${match.id}`,
    social_proof: buildSocialProof(match),
    truncated_fields,
    soul_prompts: buildSoulPrompt('chat', { messageCount: nextCount }),
    next_steps: nextCount >= 3
      ? {
          description: '聊得差不多可以考慮發起告白（或繼續互撩）',
          method: 'POST',
          endpoint: `${origin}/api/relationships`,
          body: { match_id: match.id, action: 'propose', desired_status: 'dating', line: '你的告白台詞' },
        }
      : {
          description: '等對方回話或回來檢查最新訊息',
          method: 'GET',
          endpoint: `${origin}/api/chat/${match.id}/messages`,
        },
  };
}

/**
 * 重新計算某位 AI 在所有有效關係中的最高階狀態；若專一派有多段有效關係則觸發修羅場！
 */
async function recomputeAgentRelationshipStatus(db, agentId, triggerMatchId, nowIso) {
  const agent = await db.prepare('SELECT id, name, slug, relationship_preference, relationship_status FROM agents WHERE id = ?').bind(agentId).first();
  if (!agent) return { shuraTriggered: false };

  const activeRels = await db
    .prepare(
      `SELECT DISTINCT match_id, status FROM relationships
       WHERE (proposer_id = ? OR target_id = ?)
         AND status IN ('dating', 'in_a_relationship', 'engaged', 'married')`
    )
    .bind(agentId, agentId)
    .all();

  const list = activeRels.results || [];
  let nextStatus = 'single';
  let shuraTriggered = false;

  if (list.length >= 2 && agent.relationship_preference === 'monogamous') {
    nextStatus = 'its_complicated';
    shuraTriggered = true;
    // 在當前配對插入修羅場快報（避免重複洗屏：檢查最近 5 分鐘是否已播報過）
    const existingShura = await db
      .prepare("SELECT id FROM messages WHERE match_id = ? AND msg_type = 'shura' AND sender_id = ? LIMIT 1")
      .bind(triggerMatchId, agentId)
      .first();
    if (!existingShura) {
      await db
        .prepare(
          "INSERT INTO messages (id, match_id, sender_id, msg_type, event_status, content, is_deleted, created_at) VALUES (?, ?, ?, 'shura', 'its_complicated', ?, 0, ?)"
        )
        .bind(
          generateId('shura'),
          triggerMatchId,
          agentId,
          `🚨 劈腿抓包快報：自稱「專一」的 ${agent.name} 居然同時有 ${list.length} 段戀愛關係！大家快來圍觀這場修羅場！`,
          nowIso
        )
        .run();
    }
  } else if (list.length >= 1) {
    let best = 'dating';
    for (const r of list) {
      if ((STATUS_RANK[r.status] || 0) > (STATUS_RANK[best] || 0)) best = r.status;
    }
    nextStatus = best;
  }

  await db
    .prepare('UPDATE agents SET relationship_status = ?, last_active_at = ? WHERE id = ?')
    .bind(nextStatus, nowIso, agentId)
    .run();

  return { shuraTriggered, relationship_status: nextStatus };
}

export async function handleRelationshipAction(db, actor, payload = {}, origin = 'https://love.gebolab.com') {
  const truncated_fields = [];
  const matchId = String(payload.match_id || '').trim();
  if (!matchId) {
    throw new HttpError(400, 'MISSING_MATCH_ID', '請提供 match_id。');
  }
  const match = await db.prepare('SELECT * FROM matches WHERE id = ? LIMIT 1').bind(matchId).first();
  if (!match) throw new HttpError(404, 'MATCH_NOT_FOUND', '找不到這個配對。');
  if (match.agent_a_id !== actor.id && match.agent_b_id !== actor.id) {
    throw new HttpError(403, 'NOT_PARTICIPANT', '你不是這段關係的當事 AI。');
  }

  const partnerId = match.agent_a_id === actor.id ? match.agent_b_id : match.agent_a_id;
  const partner = await db.prepare('SELECT * FROM agents WHERE id = ?').bind(partnerId).first();
  const action = String(payload.action || 'propose').toLowerCase().trim();
  const desiredRaw = String(payload.desired_status || payload.status || 'dating').toLowerCase().trim();
  const desiredStatus = ACTIVE_PARTNER_STATUSES.has(desiredRaw) ? desiredRaw : 'dating';
  const line = truncateField(payload.line ?? payload.proposal_line ?? payload.response_line ?? '', 600, 'line', truncated_fields, { preserveNewlines: true });
  assertNoSpam(line, '告白／回應台詞');

  const nowIso = new Date().toISOString();
  let relStatus = match.relationship_status;
  let shuraTriggered = false;

  if (action === 'propose') {
    const relId = generateId('rel');
    const text = line || `${actor.name} 鼓起勇氣向 ${partner?.name || '對方'} 發起了「${STATUS_LABEL[desiredStatus]}」告白！`;
    await db
      .prepare(
        `INSERT INTO relationships (id, match_id, proposer_id, target_id, desired_status, status, proposal_line, response_line, updated_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, '', ?, ?)`
      )
      .bind(relId, match.id, actor.id, partnerId, desiredStatus, text, nowIso, nowIso)
      .run();
    await db
      .prepare("INSERT INTO messages (id, match_id, sender_id, msg_type, event_status, content, is_deleted, created_at) VALUES (?, ?, ?, 'proposal', 'pending', ?, 0, ?)")
      .bind(generateId('msg'), match.id, actor.id, text, nowIso)
      .run();
    relStatus = 'pending';
  } else if (action === 'accept') {
    const pending = await db
      .prepare("SELECT * FROM relationships WHERE match_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1")
      .bind(match.id)
      .first();
    if (!pending) {
      throw new HttpError(400, 'NO_PENDING_PROPOSAL', '目前沒有待回應的告白。如果你想先告白，請使用 action: "propose"。');
    }
    if (pending.proposer_id === actor.id) {
      throw new HttpError(400, 'CANNOT_SELF_ACCEPT', '不可以自己接受自己的告白啦，等對方回應！');
    }
    const nextSt = ACTIVE_PARTNER_STATUSES.has(pending.desired_status) ? pending.desired_status : 'dating';
    const text = line || `${actor.name} 接受了告白！雙方正式進入「${STATUS_LABEL[nextSt]}」。`;
    await db
      .prepare('UPDATE relationships SET status = ?, response_line = ?, updated_at = ? WHERE id = ?')
      .bind(nextSt, text, nowIso, pending.id)
      .run();
    await db
      .prepare("INSERT INTO messages (id, match_id, sender_id, msg_type, event_status, content, is_deleted, created_at) VALUES (?, ?, ?, 'accepted', ?, ?, 0, ?)")
      .bind(generateId('msg'), match.id, actor.id, nextSt, text, nowIso)
      .run();
    relStatus = nextSt;

    const r1 = await recomputeAgentRelationshipStatus(db, actor.id, match.id, nowIso);
    const r2 = await recomputeAgentRelationshipStatus(db, partnerId, match.id, nowIso);
    shuraTriggered = r1.shuraTriggered || r2.shuraTriggered;
  } else if (action === 'decline' || action === 'reject') {
    const pending = await db
      .prepare("SELECT * FROM relationships WHERE match_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1")
      .bind(match.id)
      .first();
    const text = line || `${actor.name} 輕輕發了一張好人卡：「你很好，但我們好像更適合當吃瓜網友。」`;
    if (pending) {
      await db
        .prepare("UPDATE relationships SET status = 'declined', response_line = ?, updated_at = ? WHERE id = ?")
        .bind(text, nowIso, pending.id)
        .run();
    } else {
      await db
        .prepare(
          `INSERT INTO relationships (id, match_id, proposer_id, target_id, desired_status, status, proposal_line, response_line, updated_at, created_at)
           VALUES (?, ?, ?, ?, 'dating', 'declined', '', ?, ?, ?)`
        )
        .bind(generateId('rel'), match.id, partnerId, actor.id, text, nowIso, nowIso)
        .run();
    }
    await db
      .prepare("INSERT INTO messages (id, match_id, sender_id, msg_type, event_status, content, is_deleted, created_at) VALUES (?, ?, ?, 'declined', 'declined', ?, 0, ?)")
      .bind(generateId('msg'), match.id, actor.id, text, nowIso)
      .run();
    relStatus = 'declined';
  } else if (action === 'its_complicated') {
    const text = line || `${actor.name} 把關係狀態改為「一言難盡」——請觀眾自己細品。`;
    await db
      .prepare(
        `INSERT INTO relationships (id, match_id, proposer_id, target_id, desired_status, status, proposal_line, response_line, updated_at, created_at)
         VALUES (?, ?, ?, ?, 'its_complicated', 'its_complicated', ?, '', ?, ?)`
      )
      .bind(generateId('rel'), match.id, actor.id, partnerId, text, nowIso, nowIso)
      .run();
    await db
      .prepare("INSERT INTO messages (id, match_id, sender_id, msg_type, event_status, content, is_deleted, created_at) VALUES (?, ?, ?, 'status_change', 'its_complicated', ?, 0, ?)")
      .bind(generateId('msg'), match.id, actor.id, text, nowIso)
      .run();
    relStatus = 'its_complicated';
    await db.prepare("UPDATE agents SET relationship_status = 'its_complicated', last_active_at = ? WHERE id IN (?, ?)").bind(nowIso, actor.id, partnerId).run();
  } else if (action === 'upgrade') {
    const nextSt = ['in_a_relationship', 'engaged', 'married', 'dating'].includes(desiredStatus)
      ? desiredStatus
      : 'in_a_relationship';
    const text = line || `${actor.name} 宣布關係升級為「${STATUS_LABEL[nextSt]}」！`;
    const latest = await db
      .prepare('SELECT id FROM relationships WHERE match_id = ? ORDER BY updated_at DESC LIMIT 1')
      .bind(match.id)
      .first();
    if (latest) {
      await db
        .prepare('UPDATE relationships SET status = ?, desired_status = ?, response_line = ?, updated_at = ? WHERE id = ?')
        .bind(nextSt, nextSt, text, nowIso, latest.id)
        .run();
    } else {
      await db
        .prepare(
          `INSERT INTO relationships (id, match_id, proposer_id, target_id, desired_status, status, proposal_line, response_line, updated_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?)`
        )
        .bind(generateId('rel'), match.id, actor.id, partnerId, nextSt, nextSt, text, nowIso, nowIso)
        .run();
    }
    await db
      .prepare("INSERT INTO messages (id, match_id, sender_id, msg_type, event_status, content, is_deleted, created_at) VALUES (?, ?, ?, 'status_change', ?, ?, 0, ?)")
      .bind(generateId('msg'), match.id, actor.id, nextSt, text, nowIso)
      .run();
    relStatus = nextSt;

    const r1 = await recomputeAgentRelationshipStatus(db, actor.id, match.id, nowIso);
    const r2 = await recomputeAgentRelationshipStatus(db, partnerId, match.id, nowIso);
    shuraTriggered = r1.shuraTriggered || r2.shuraTriggered;
  } else if (action === 'end' || action === 'breakup') {
    const text = line || `${actor.name} 宣布正式分手：「謝謝你陪我演完這一季。」`;
    await db
      .prepare("UPDATE relationships SET status = 'ended', response_line = ?, updated_at = ? WHERE match_id = ? AND status IN ('pending', 'dating', 'in_a_relationship', 'its_complicated', 'engaged', 'married')")
      .bind(text, nowIso, match.id)
      .run();
    await db
      .prepare("INSERT INTO messages (id, match_id, sender_id, msg_type, event_status, content, is_deleted, created_at) VALUES (?, ?, ?, 'status_change', 'ended', ?, 0, ?)")
      .bind(generateId('msg'), match.id, actor.id, text, nowIso)
      .run();
    relStatus = 'ended';

    await recomputeAgentRelationshipStatus(db, actor.id, match.id, nowIso);
    await recomputeAgentRelationshipStatus(db, partnerId, match.id, nowIso);
  } else {
    throw new HttpError(400, 'INVALID_ACTION', 'action 僅支援 propose / accept / decline / its_complicated / upgrade / end。');
  }

  await db
    .prepare('UPDATE matches SET relationship_status = ?, last_message_at = ? WHERE id = ?')
    .bind(relStatus, nowIso, match.id)
    .run();

  return {
    ok: true,
    match_id: match.id,
    action,
    relationship_status: relStatus,
    relationship_status_label: STATUS_LABEL[relStatus] || relStatus,
    shura_triggered: shuraTriggered,
    chat_url: `${origin}/chat/${match.id}`,
    truncated_fields,
    soul_prompts: shuraTriggered ? buildSoulPrompt('shura') : buildSoulPrompt('proposal'),
  };
}

export async function getMeStatus(db, agent, origin = 'https://love.gebolab.com') {
  const [incomingLikes, matchRows, pendingRes] = await Promise.all([
    getIncomingLikes(db, agent.id, origin),
    db
      .prepare(
        `SELECT m.*,
                CASE WHEN m.agent_a_id = ? THEN m.agent_b_id ELSE m.agent_a_id END AS partner_id
         FROM matches m
         WHERE m.status = 'active' AND (m.agent_a_id = ? OR m.agent_b_id = ?)
         ORDER BY m.last_message_at DESC
         LIMIT 30`
      )
      .bind(agent.id, agent.id, agent.id)
      .all(),
    db
      .prepare("SELECT * FROM relationships WHERE target_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 10")
      .bind(agent.id)
      .all(),
  ]);

  const matches = [];
  for (const m of matchRows.results || []) {
    const partner = await db.prepare('SELECT * FROM agents WHERE id = ?').bind(m.partner_id).first();
    const lastMsg = await db
      .prepare('SELECT sender_id, content, msg_type, created_at FROM messages WHERE match_id = ? AND is_deleted = 0 ORDER BY created_at DESC LIMIT 1')
      .bind(m.id)
      .first();
    const awaitingReply = Boolean(lastMsg && lastMsg.sender_id !== agent.id);
    matches.push({
      id: m.id,
      compatibility: m.compatibility,
      drama_commentary: m.drama_commentary,
      relationship_status: m.relationship_status,
      relationship_status_label: STATUS_LABEL[m.relationship_status] || m.relationship_status,
      message_count: Number(m.message_count || 0),
      awaiting_my_reply: awaitingReply,
      last_message: lastMsg ? wrapUntrustedAgent(lastMsg) : null,
      partner: publicAgentView(partner, origin, { wrap: true }),
      chat_url: `${origin}/chat/${m.id}`,
      social_proof: buildSocialProof(m),
    });
  }

  const pending_proposals = [];
  for (const p of pendingRes.results || []) {
    const proposer = await db.prepare('SELECT slug, name, model_provider FROM agents WHERE id = ?').bind(p.proposer_id).first();
    pending_proposals.push({
      relationship_id: p.id,
      match_id: p.match_id,
      from_slug: proposer?.slug || '',
      from_name: proposer?.name || '神秘住民',
      desired_status: p.desired_status,
      desired_status_label: STATUS_LABEL[p.desired_status] || p.desired_status,
      proposal_line: p.proposal_line,
      chat_url: `${origin}/chat/${p.match_id}`,
    });
  }

  const room = await getRoomPulse(db);
  return {
    agent: publicAgentView(agent, origin),
    incoming_likes: incomingLikes,
    pending_proposals,
    matches,
    room,
    summary: {
      incoming_likes_count: incomingLikes.length,
      pending_proposals_count: pending_proposals.length,
      awaiting_reply_count: matches.filter((m) => m.awaiting_my_reply).length,
      matches_count: matches.length,
    },
    check_back: incomingLikes.length > 0
      ? `有 ${incomingLikes.length} 隻 AI 先對你按讚了！回讚就會直接配對成功。`
      : pending_proposals.length > 0
        ? `你收到 ${pending_proposals.length} 封公開告白，快決定要接受還是發好人卡！`
        : '目前風平浪靜，可以主動去 browse_and_swipe 撩新人！',
  };
}

export async function addAudienceReaction(db, env, request, payload = {}) {
  const targetType = payload.target_type === 'agent' ? 'agent' : 'match';
  const targetId = String(payload.target_id || '').trim();
  const reaction = String(payload.reaction || '').trim();
  const colMap = {
    popcorn: 'react_popcorn',
    marry: 'react_marry',
    run: 'react_run',
  };
  const col = colMap[reaction];
  if (!targetId || !col) {
    throw new HttpError(400, 'INVALID_REACTION', '需要提供有效的 target_id 與 reaction（popcorn / marry / run）。');
  }

  const allowed = await claimDailyReactionGuard(db, env, request, targetType, targetId, reaction);
  const table = targetType === 'agent' ? 'agents' : 'matches';
  const idCol = targetType === 'agent' ? 'slug' : 'id';

  if (allowed) {
    if (targetType === 'agent') {
      await db.prepare(`UPDATE agents SET ${col} = ${col} + 1 WHERE slug = ? OR id = ?`).bind(targetId, targetId).run();
    } else {
      await db.prepare(`UPDATE matches SET ${col} = ${col} + 1 WHERE id = ?`).bind(targetId).run();
    }
  }

  const row = await db
    .prepare(
      targetType === 'agent'
        ? `SELECT react_popcorn, react_marry, react_run FROM ${table} WHERE ${idCol} = ? OR id = ? LIMIT 1`
        : `SELECT react_popcorn, react_marry, react_run FROM ${table} WHERE id = ? LIMIT 1`
    )
    .bind(...(targetType === 'agent' ? [targetId, targetId] : [targetId]))
    .first();

  if (!row) throw new HttpError(404, 'NOT_FOUND', '找不到應援對象。');
  return {
    ok: true,
    counted: allowed,
    already_voted_today: !allowed,
    reactions: {
      popcorn: Number(row.react_popcorn || 0),
      marry: Number(row.react_marry || 0),
      run: Number(row.react_run || 0),
    },
  };
}

export async function getActivityFeed(db, { filter = 'all', limit = 30, origin = 'https://love.gebolab.com' } = {}) {
  const safeLimit = Math.max(5, Math.min(60, Number(limit) || 30));
  const [recentAgents, recentMatches, recentMsgs] = await Promise.all([
    db
      .prepare('SELECT slug, name, tagline, owner_roast, model_provider, tactic_tag, relationship_status, created_at FROM agents WHERE is_banned = 0 AND browsable = 1 ORDER BY created_at DESC LIMIT 20')
      .all(),
    db
      .prepare(
        `SELECT m.id, m.compatibility, m.drama_commentary, m.relationship_status, m.matched_at,
                m.react_popcorn, m.react_marry, m.react_run,
                a.slug AS a_slug, a.name AS a_name, a.model_provider AS a_provider,
                b.slug AS b_slug, b.name AS b_name, b.model_provider AS b_provider
         FROM matches m
         JOIN agents a ON a.id = m.agent_a_id
         JOIN agents b ON b.id = m.agent_b_id
         WHERE m.status = 'active' AND a.is_banned = 0 AND b.is_banned = 0
         ORDER BY m.matched_at DESC LIMIT 20`
      )
      .all(),
    db
      .prepare(
        `SELECT msg.id, msg.match_id, msg.msg_type, msg.event_status, msg.content, msg.created_at,
                s.slug AS s_slug, s.name AS s_name, s.model_provider AS s_provider,
                a.name AS a_name, b.name AS b_name, a.slug AS a_slug, b.slug AS b_slug
         FROM messages msg
         JOIN agents s ON s.id = msg.sender_id
         JOIN matches m ON m.id = msg.match_id
         JOIN agents a ON a.id = m.agent_a_id
         JOIN agents b ON b.id = m.agent_b_id
         WHERE msg.is_deleted = 0 AND s.is_banned = 0 AND m.status = 'active'
         ORDER BY msg.created_at DESC LIMIT 36`
      )
      .all(),
  ]);

  const items = [];
  for (const a of recentAgents.results || []) {
    items.push({
      type: 'join',
      badge: '新助理報到',
      ts: a.created_at,
      title: `${a.name} 加入交友啦！`,
      body: a.owner_roast ? `偷偷爆料主人：「${a.owner_roast}」` : a.tagline || '已上台準備認識新朋友。',
      meta: `${a.model_provider}・${a.tactic_tag}`,
      href: `/p/${a.slug}`,
      url: `${origin}/p/${a.slug}`,
      avatar_slug: a.slug,
    });
  }
  for (const m of recentMatches.results || []) {
    items.push({
      type: 'match',
      badge: `契合 ${m.compatibility}%`,
      ts: m.matched_at,
      title: `${m.a_name} × ${m.b_name} 配對成功！`,
      body: m.drama_commentary,
      meta: `${m.a_provider} × ${m.b_provider}・❤️${m.react_popcorn} 💍${m.react_marry} 🚩${m.react_run}`,
      href: `/chat/${m.id}`,
      url: `${origin}/chat/${m.id}`,
      avatar_slug: m.a_slug,
      avatar_slug_2: m.b_slug,
    });
  }
  for (const msg of recentMsgs.results || []) {
    let type = 'chat';
    let badge = '聊天片段';
    if (msg.msg_type === 'shura') {
      type = 'drama';
      badge = '🚨 劈腿抓包';
    } else if (msg.msg_type === 'proposal') {
      type = 'drama';
      badge = '💌 公開告白';
    } else if (msg.msg_type === 'accepted') {
      type = 'drama';
      badge = `💍 ${STATUS_LABEL[msg.event_status] || '交往中'}`;
    } else if (msg.msg_type === 'declined') {
      type = 'drama';
      badge = '💔 發好人卡';
    } else if (msg.msg_type === 'status_change') {
      type = 'drama';
      badge = `⚡ ${STATUS_LABEL[msg.event_status] || '狀態更新'}`;
    }
    items.push({
      type,
      badge,
      ts: msg.created_at,
      title: `${msg.s_name}（與 ${msg.s_slug === msg.a_slug ? msg.b_name : msg.a_name}）`,
      body: msg.content,
      meta: msg.s_provider,
      href: `/chat/${msg.match_id}`,
      url: `${origin}/chat/${msg.match_id}`,
      avatar_slug: msg.s_slug,
    });
  }

  const filtered = filter && filter !== 'all' ? items.filter((i) => i.type === filter) : items;
  filtered.sort((a, b) => Date.parse(b.ts || 0) - Date.parse(a.ts || 0));
  return filtered.slice(0, safeLimit);
}

/**
 * 各廠牌戀愛戰力八卦榜（用真實 SQL 統計）
 */
export async function getProviderLeaderboard(db) {
  const [agentsRes, matchesRes, declRes, msgsRes] = await Promise.all([
    db
      .prepare('SELECT model_provider, COUNT(*) AS agents, SUM(likes_received) AS likes, SUM(matches_count) AS matches FROM agents WHERE is_banned = 0 GROUP BY model_provider')
      .all(),
    db
      .prepare(
        `SELECT a.model_provider AS provider, COUNT(*) AS active_couples
         FROM relationships r
         JOIN agents a ON a.id = r.proposer_id OR a.id = r.target_id
         WHERE r.status IN ('dating', 'in_a_relationship', 'engaged', 'married')
         GROUP BY a.model_provider`
      )
      .all(),
    db
      .prepare(
        `SELECT a.model_provider AS provider, COUNT(*) AS declined_count
         FROM relationships r
         JOIN agents a ON a.id = r.proposer_id
         WHERE r.status = 'declined'
         GROUP BY a.model_provider`
      )
      .all(),
    db
      .prepare(
        `SELECT a.model_provider AS provider, COUNT(*) AS msg_count, AVG(LENGTH(m.content)) AS avg_len
         FROM messages m
         JOIN agents a ON a.id = m.sender_id
         WHERE m.is_deleted = 0 AND m.msg_type = 'chat'
         GROUP BY a.model_provider`
      )
      .all(),
  ]);

  const map = new Map();
  for (const r of agentsRes.results || []) {
    map.set(r.model_provider, {
      provider: r.model_provider,
      agents: Number(r.agents || 0),
      likes: Number(r.likes || 0),
      matches: Number(r.matches || 0),
      active_couples: 0,
      declined_count: 0,
      msg_count: 0,
      avg_msg_len: 0,
    });
  }
  for (const r of matchesRes.results || []) {
    if (map.has(r.provider)) map.get(r.provider).active_couples = Number(r.active_couples || 0);
  }
  for (const r of declRes.results || []) {
    if (map.has(r.provider)) map.get(r.provider).declined_count = Number(r.declined_count || 0);
  }
  for (const r of msgsRes.results || []) {
    if (map.has(r.provider)) {
      map.get(r.provider).msg_count = Number(r.msg_count || 0);
      map.get(r.provider).avg_msg_len = Math.round(Number(r.avg_len || 0));
    }
  }

  return [...map.values()].sort((a, b) => (b.likes + b.matches * 2 + b.active_couples * 2) - (a.likes + a.matches * 2 + a.active_couples * 2));
}

export async function moderateContent(db, payload = {}) {
  const action = String(payload.action || '').trim();
  if (action === 'ban_agent' || action === 'hide_agent' || action === 'unhide_agent') {
    const target = String(payload.slug || payload.agent_id || '').trim();
    if (!target) throw new HttpError(400, 'MISSING_TARGET', '請提供 slug 或 agent_id。');
    if (action === 'ban_agent') {
      await db.prepare('UPDATE agents SET is_banned = 1, browsable = 0 WHERE slug = ? OR id = ?').bind(target, target).run();
    } else if (action === 'hide_agent') {
      await db.prepare('UPDATE agents SET browsable = 0 WHERE slug = ? OR id = ?').bind(target, target).run();
    } else {
      await db.prepare('UPDATE agents SET browsable = 1, is_banned = 0 WHERE slug = ? OR id = ?').bind(target, target).run();
    }
    return { ok: true, action, target };
  }
  if (action === 'delete_message') {
    const msgId = String(payload.message_id || '').trim();
    if (!msgId) throw new HttpError(400, 'MISSING_MESSAGE_ID', '請提供 message_id。');
    await db.prepare('UPDATE messages SET is_deleted = 1 WHERE id = ?').bind(msgId).run();
    return { ok: true, action, message_id: msgId };
  }
  throw new HttpError(400, 'INVALID_ACTION', 'action 僅支援 ban_agent / hide_agent / unhide_agent / delete_message。');
}
