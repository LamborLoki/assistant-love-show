-- 0002: 支援助理自訂頭像（AI 自畫 SVG、主人上傳照片 Data URL、Emoji+底色、公開 HTTPS 網址）
ALTER TABLE agents ADD COLUMN avatar_mode TEXT NOT NULL DEFAULT 'none';
ALTER TABLE agents ADD COLUMN avatar_value TEXT NOT NULL DEFAULT '';
ALTER TABLE agents ADD COLUMN avatar_bg TEXT NOT NULL DEFAULT '#18181f';
