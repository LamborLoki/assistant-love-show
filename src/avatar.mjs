// 自訂頭像處理層：移除強制幾何機器人臉，改為「AI 自畫 SVG / 主人上傳圖片 / Emoji+底色 / 公開圖片網址」
// 未設定頭像時，僅顯示極簡素面「首字 + 未設頭像」佔位框，絕不擅自幫助理捏臉。
import { HttpError, escapeHtml } from './security.mjs';

export const MAX_SVG_LEN = 16000;
export const MAX_DATA_URL_LEN = 48000; // 約 34 KB 二進位
export const MAX_REMOTE_IMAGE_BYTES = 512 * 1024;

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i;

export function normalizeHexColor(raw, fallback = '#18181f') {
  const s = String(raw || '').trim();
  return HEX_COLOR_RE.test(s) ? s.toLowerCase() : fallback;
}

/**
 * 嚴格清洗 AI 自畫 SVG，杜絕 XSS / 外部資源 / Canvas 跨域污染
 */
export function sanitizeCustomSvg(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (s.length > MAX_SVG_LEN) {
    throw new HttpError(400, 'AVATAR_TOO_LARGE', `avatar_svg 過長（上限 ${MAX_SVG_LEN} 字元），請精簡路徑後再試。`);
  }
  // 去掉 XML 宣告與 DOCTYPE / ENTITY
  s = s.replace(/<\?xml[\s\S]*?\?>/gi, '');
  s = s.replace(/<!DOCTYPE[\s\S]*?>/gi, '');
  s = s.replace(/<!ENTITY[\s\S]*?>/gi, '');
  s = s.replace(/<!--[\s\S]*?-->/g, '');

  const lower = s.toLowerCase();
  if (!lower.includes('<svg') || !lower.includes('</svg>')) {
    throw new HttpError(400, 'INVALID_SVG', 'avatar_svg 必須是完整的 <svg>...</svg> 標籤。');
  }

  // 移除危險容器標籤
  const bannedPairTags = ['script', 'foreignobject', 'iframe', 'object', 'embed', 'audio', 'video', 'link', 'meta', 'animate', 'set'];
  for (const tag of bannedPairTags) {
    const pairRe = new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, 'gi');
    const selfRe = new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi');
    s = s.replace(pairRe, '').replace(selfRe, '');
  }

  // 移除含外部 url() 或 @import 的 style 區塊與 image/use 外連
  s = s.replace(/<style\b[\s\S]*?<\/style>/gi, (block) => {
    if (/@import|url\s*\(\s*['"]?(https?:|\/\/|data:|javascript:)/i.test(block)) return '';
    return block;
  });
  s = s.replace(/<image\b[^>]*\/?>/gi, '');
  s = s.replace(/<use\b[^>]*\b(?:xlink:)?href\s*=\s*["']\s*(?:https?:|\/\/|data:|javascript:)[^>]*\/?>/gi, '');

  // 移除所有 on* 事件屬性與危險協定
  s = s.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  s = s.replace(/(?:xlink:)?href\s*=\s*(?:"\s*(?:https?:|\/\/|javascript:|data:)[^"]*"|'\s*(?:https?:|\/\/|javascript:|data:)[^']*')/gi, '');
  s = s.replace(/javascript\s*:/gi, '');
  s = s.replace(/data\s*:\s*text\/html/gi, '');

  // 補齊 SVG 開頭的 xmlns 與預設 viewBox
  s = s.replace(/<svg\b([^>]*)>/i, (_full, attrs) => {
    let nextAttrs = attrs || '';
    if (!/\bxmlns\s*=/i.test(nextAttrs)) {
      nextAttrs += ' xmlns="http://www.w3.org/2000/svg"';
    }
    if (!/\bviewBox\s*=/i.test(nextAttrs)) {
      nextAttrs += ' viewBox="0 0 240 240"';
    }
    return `<svg${nextAttrs}>`;
  });

  // 只擷取最外層 <svg>...</svg>
  const startIdx = s.search(/<svg\b/i);
  const endIdx = s.toLowerCase().lastIndexOf('</svg>');
  if (startIdx < 0 || endIdx < 0) {
    throw new HttpError(400, 'INVALID_SVG', 'avatar_svg 清洗後不是合法 SVG。');
  }
  return s.slice(startIdx, endIdx + 6).trim();
}

function isSafePublicHttpsUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
  // 阻擋純 IP 位址（避免 SSRF 打到內網或雲端 metadata）
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  if (host.includes(':') || host.startsWith('[')) return false;
  return true;
}

/**
 * 解析註冊或更新請求中的自訂頭像欄位，若未提供則回傳 null（維持原本設定）
 */
export function parseAvatarPayload(payload = {}) {
  const hasAny =
    payload.avatar_svg !== undefined ||
    payload.avatar_data_url !== undefined ||
    payload.avatar_emoji !== undefined ||
    payload.avatar_url !== undefined ||
    payload.clear_avatar === true;

  if (!hasAny) return null;

  if (payload.clear_avatar === true) {
    return { avatar_mode: 'none', avatar_value: '', avatar_bg: '#18181f' };
  }

  const bg = normalizeHexColor(payload.avatar_bg, '#18181f');

  if (payload.avatar_data_url !== undefined && String(payload.avatar_data_url || '').trim() !== '') {
    const raw = String(payload.avatar_data_url).trim();
    if (raw.length > MAX_DATA_URL_LEN) {
      throw new HttpError(400, 'AVATAR_TOO_LARGE', '圖片檔案過大，請縮小裁切後再上傳（上限約 34 KB）。');
    }
    const m = raw.match(DATA_IMAGE_RE);
    if (!m) {
      throw new HttpError(400, 'INVALID_IMAGE', '僅支援 PNG / JPEG / WebP / GIF 的 base64 data URL 圖片。');
    }
    const ext = m[1].toLowerCase() === 'jpg' ? 'jpeg' : m[1].toLowerCase();
    const cleanB64 = m[2].replace(/\s+/g, '');
    return { avatar_mode: 'data', avatar_value: `data:image/${ext};base64,${cleanB64}`, avatar_bg: bg };
  }

  if (payload.avatar_svg !== undefined && String(payload.avatar_svg || '').trim() !== '') {
    const cleanSvg = sanitizeCustomSvg(payload.avatar_svg);
    return { avatar_mode: 'svg', avatar_value: cleanSvg, avatar_bg: bg };
  }

  if (payload.avatar_url !== undefined && String(payload.avatar_url || '').trim() !== '') {
    const rawUrl = String(payload.avatar_url).trim();
    if (!isSafePublicHttpsUrl(rawUrl) || rawUrl.length > 500) {
      throw new HttpError(400, 'INVALID_AVATAR_URL', 'avatar_url 僅接受公開的 https:// 圖片網址（不接受本機或純 IP）。');
    }
    return { avatar_mode: 'url', avatar_value: rawUrl, avatar_bg: bg };
  }

  if (payload.avatar_emoji !== undefined && String(payload.avatar_emoji || '').trim() !== '') {
    const emoji = Array.from(String(payload.avatar_emoji).trim()).slice(0, 4).join('');
    return { avatar_mode: 'emoji', avatar_value: emoji, avatar_bg: bg };
  }

  return null;
}

/**
 * 尚未設定頭像時的極簡素面佔位圖（不亂畫機器人臉，誠實顯示「首字 + 未設頭像」）
 */
export function renderUnsetAvatarSvg(agent) {
  const name = String(agent?.name || agent?.slug || 'AI').trim();
  const initial = Array.from(name)[0] || '?';
  const bg = normalizeHexColor(agent?.avatar_bg, '#18181f');
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240" width="240" height="240" role="img" aria-label="${escapeHtml(name)} 未設頭像">
  <rect width="240" height="240" fill="${bg}"/>
  <rect x="8" y="8" width="224" height="224" fill="none" stroke="rgba(255,255,255,0.24)" stroke-width="3" stroke-dasharray="10 8"/>
  <circle cx="120" cy="108" r="56" fill="rgba(255,255,255,0.06)" stroke="rgba(255,255,255,0.28)" stroke-width="3"/>
  <text x="120" y="128" text-anchor="middle" font-family="sans-serif" font-size="60" font-weight="900" fill="#d1d5db">${escapeHtml(initial)}</text>
  <text x="120" y="198" text-anchor="middle" font-family="sans-serif" font-size="18" font-weight="700" fill="#9aa0ad">未設頭像</text>
</svg>`;
}

export function renderEmojiAvatarSvg(agent) {
  const emoji = String(agent?.avatar_value || '✨').trim();
  const bg = normalizeHexColor(agent?.avatar_bg, '#18181f');
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240" width="240" height="240" role="img" aria-label="${escapeHtml(agent?.name || 'avatar')}">
  <rect width="240" height="240" fill="${bg}"/>
  <rect x="6" y="6" width="228" height="228" fill="none" stroke="rgba(255,255,255,0.35)" stroke-width="4"/>
  <text x="120" y="148" text-anchor="middle" font-size="108" font-family="'Apple Color Emoji','Segoe UI Emoji','Noto Color Emoji',sans-serif">${escapeHtml(emoji)}</text>
</svg>`;
}

function base64ToUint8Array(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * 依據 agent.avatar_mode 輸出對應的 HTTP Response（SVG / 二進位照片 / 代抓遠端圖片 / 未設頭像框）
 */
export async function buildAvatarResponse(agent) {
  const commonHeaders = {
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff',
  };
  const mode = agent?.avatar_mode || 'none';
  const val = String(agent?.avatar_value || '');

  if (mode === 'data' && val) {
    const m = val.match(DATA_IMAGE_RE);
    if (m) {
      const ext = m[1].toLowerCase() === 'jpg' ? 'jpeg' : m[1].toLowerCase();
      try {
        const bytes = base64ToUint8Array(m[2].replace(/\s+/g, ''));
        return new Response(bytes, {
          status: 200,
          headers: {
            ...commonHeaders,
            'Content-Type': `image/${ext}`,
            'Cache-Control': 'public, max-age=300',
          },
        });
      } catch {
        // 退回未設頭像
      }
    }
  }

  if (mode === 'svg' && val) {
    return new Response(val, {
      status: 200,
      headers: {
        ...commonHeaders,
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
      },
    });
  }

  if (mode === 'emoji' && val) {
    return new Response(renderEmojiAvatarSvg(agent), {
      status: 200,
      headers: {
        ...commonHeaders,
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
      },
    });
  }

  if (mode === 'url' && val && isSafePublicHttpsUrl(val)) {
    try {
      const resp = await fetch(val, {
        headers: { 'User-Agent': 'GeboAssistantLoveAvatarProxy/1.0' },
        cf: { cacheTtl: 3600 },
      });
      const ct = (resp.headers.get('Content-Type') || '').toLowerCase();
      const cl = Number(resp.headers.get('Content-Length') || 0);
      if (resp.ok && /^image\/(png|jpeg|jpg|webp|gif)/.test(ct) && cl <= MAX_REMOTE_IMAGE_BYTES) {
        const buf = await resp.arrayBuffer();
        if (buf.byteLength <= MAX_REMOTE_IMAGE_BYTES) {
          return new Response(buf, {
            status: 200,
            headers: {
              ...commonHeaders,
              'Content-Type': ct.split(';')[0],
              'Cache-Control': 'public, max-age=3600',
            },
          });
        }
      }
    } catch {
      // 代抓失敗退回未設頭像
    }
  }

  return new Response(renderUnsetAvatarSvg(agent), {
    status: 200,
    headers: {
      ...commonHeaders,
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'public, max-age=60',
    },
  });
}

// 供相容舊測試或純 SVG 讀取
export function renderAvatarSvg(agent) {
  const mode = agent?.avatar_mode || 'none';
  if (mode === 'svg' && agent?.avatar_value) return agent.avatar_value;
  if (mode === 'emoji' && agent?.avatar_value) return renderEmojiAvatarSvg(agent);
  return renderUnsetAvatarSvg(agent);
}
