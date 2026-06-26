const https = require('https');
const http  = require('http');

// ── Config ─────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
let FH_KEY   = process.env.FINNHUB_KEY   || '';
let TG_TOKEN = process.env.TG_TOKEN      || '';
let TG_CHAT  = process.env.TG_CHAT       || '';

// ── Simple HTTPS fetch ─────────────────────────────────────────────────────
function fetchJSON(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch(e) { reject(new Error('Bad JSON: ' + data.slice(0,100))); }
      });
    }).on('error', reject);
  });
}

// ── Send Telegram message ──────────────────────────────────────────────────
async function sendTg(token, chatId, msg) {
  if (!token || !chatId) return;
  const url = `https://api.telegram.org/bot${token}/sendMessage?chat_id=${chatId}&text=${encodeURIComponent(msg)}&parse_mode=HTML`;
  try { await fetchJSON(url); } catch(e) { console.error('TG error:', e.message); }
}

// ── Get WIB date ───────────────────────────────────────────────────────────
function wibNow() {
  const now = new Date();
  const wib = new Date(now.getTime() + 7 * 3600000);
  return { now, wib, today: wib.toISOString().slice(0,10) };
}

// ── Fetch FinnHub calendar ─────────────────────────────────────────────────
async function getFinnHubCal(from, to) {
  if (!FH_KEY) return null;
  const url = `https://finnhub.io/api/v1/calendar/economic?from=${from}&to=${to}&token=${FH_KEY}`;
  try {
    const data = await fetchJSON(url);
    return data.economicCalendar || [];
  } catch(e) {
    console.error('FinnHub error:', e.message);
    return null;
  }
}

// ── News alert checker (runs every 5 min) ──────────────────────────────────
let lastAlertFired = {};

async function checkNewsAlerts() {
  if (!TG_TOKEN || !TG_CHAT || !FH_KEY) return;
  const { now, today, wib } = wibNow();
  const toDate = new Date(wib.getTime() + 2*86400000).toISOString().slice(0,10);

  try {
    const events = await getFinnHubCal(today, toDate);
    if (!events) return;

    const highImpact = events.filter(e => e.impact === 3 || e.impact === 'high');

    for (const evt of highImpact) {
      // Convert UTC time to WIB
      const utcTime = evt.time || '00:00';
      const [h, m] = (utcTime + ':00').split(':').map(Number);
      const evtDate = new Date(`${evt.date}T${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:00Z`);
      const diffMin = (evtDate - now) / 60000;
      const alertKey = `${evt.date}_${evt.event}`;

      // Fire at 30 min warning, only once
      if (diffMin > 28 && diffMin <= 32 && !lastAlertFired[alertKey]) {
        lastAlertFired[alertKey] = true;
        const wibH = (h + 7) % 24;
        const wibTime = String(wibH).padStart(2,'0') + ':' + String(m).padStart(2,'0');
        const forecast = evt.estimate != null ? ` | Forecast: ${evt.estimate}` : '';
        const msg = `⚡ <b>XAU Tracker — 30 Min Alert!</b>\n\n📌 ${evt.event}\n⏰ ${wibTime} WIB${forecast}\n💥 HIGH IMPACT\n\n⚠️ Check your open positions before this releases!`;
        await sendTg(TG_TOKEN, TG_CHAT, msg);
        console.log(`[${new Date().toISOString()}] Alert sent: ${evt.event}`);
      }
    }

    // Clean up old alert keys (older than 2 hours)
    const cutoff = Date.now() - 2*3600000;
    Object.keys(lastAlertFired).forEach(k => {
      if (lastAlertFired[k] && lastAlertFired[k] < cutoff) delete lastAlertFired[k];
    });
  } catch(e) {
    console.error('News check error:', e.message);
  }
}

// ── HTTP Server ────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  // CORS headers — allow your Netlify app
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Content-Type', 'application/json');

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;

  // ── GET /calendar ────────────────────────────────────────────────────────
  if (path === '/calendar') {
    const { today, wib } = wibNow();
    const from = url.searchParams.get('from') || today;
    const to   = url.searchParams.get('to')   || new Date(wib.getTime()+14*86400000).toISOString().slice(0,10);
    const events = await getFinnHubCal(from, to);
    if (!events) {
      res.writeHead(503);
      res.end(JSON.stringify({ error: 'FinnHub unavailable or no key configured' }));
      return;
    }
    res.writeHead(200);
    res.end(JSON.stringify({ economicCalendar: events, source: 'finnhub', fetched: new Date().toISOString() }));
    return;
  }

  // ── POST /config — save TG creds and FinnHub key from app ───────────────
  if (path === '/config' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      try {
        const cfg = JSON.parse(body);
        if (cfg.fh_key)   FH_KEY   = cfg.fh_key;
        if (cfg.tg_token) TG_TOKEN = cfg.tg_token;
        if (cfg.tg_chat)  TG_CHAT  = cfg.tg_chat;
        console.log('[Config updated]', { hasFH: !!FH_KEY, hasTG: !!TG_TOKEN });
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, message: 'Config saved. Alerts active.' }));
      } catch(e) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Invalid JSON' }));
      }
    });
    return;
  }

  // ── GET /health ──────────────────────────────────────────────────────────
  if (path === '/health') {
    res.writeHead(200);
    res.end(JSON.stringify({
      ok: true,
      fh_key: !!FH_KEY,
      tg_token: !!TG_TOKEN,
      tg_chat: !!TG_CHAT,
      uptime: Math.round(process.uptime()) + 's',
      time_wib: wibNow().wib.toISOString()
    }));
    return;
  }

  // ── GET /test-alert ──────────────────────────────────────────────────────
  if (path === '/test-alert') {
    const msg = '⚡ XAU Tracker — Server test!\n\nYour 24/7 alert server is running.\nTelegram alerts will fire automatically even when the app is closed.';
    await sendTg(TG_TOKEN, TG_CHAT, msg);
    res.writeHead(200);
    res.end(JSON.stringify({ ok: true, message: 'Test alert sent to Telegram' }));
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Not found' }));
});

// ── Start ──────────────────────────────────────────────────────────────────
server.listen(PORT, () => {
  console.log(`XAU Tracker backend running on port ${PORT}`);
  console.log(`FinnHub key: ${FH_KEY ? 'set' : 'not set (configure via /config or env var)'}`);
  console.log(`Telegram: ${TG_TOKEN ? 'set' : 'not set'}`);
});

// Run news check every 5 minutes
setInterval(checkNewsAlerts, 5 * 60 * 1000);
// Run once on startup after 10 seconds
setTimeout(checkNewsAlerts, 10000);
console.log('News alert checker started (every 5 min)');
