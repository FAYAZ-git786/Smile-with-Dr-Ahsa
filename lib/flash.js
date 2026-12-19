const FLASH_COOKIE = 'smilecare_flash';

function parseCookies(cookieHeader = '') {
  const cookies = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      cookies[key] = decodeURIComponent(val);
    }
  }
  return cookies;
}

function setFlash(res, category, message) {
  const payload = Buffer.from(JSON.stringify({ category, message }), 'utf8').toString('base64url');
  res.setHeader(
    'Set-Cookie',
    `${FLASH_COOKIE}=${encodeURIComponent(payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=60`
  );
}

function flashMiddleware(req, res, next) {
  const cookies = parseCookies(req.headers.cookie || '');
  res.locals.flashMessages = [];

  if (cookies[FLASH_COOKIE]) {
    try {
      const parsed = JSON.parse(Buffer.from(cookies[FLASH_COOKIE], 'base64url').toString('utf8'));
      if (parsed && parsed.message) {
        res.locals.flashMessages.push(parsed);
      }
    } catch {
      // Ignore malformed flash cookie
    }
    res.setHeader('Set-Cookie', `${FLASH_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  }

  req.flash = (category, message) => setFlash(res, category, message);
  next();
}

module.exports = { flashMiddleware };
