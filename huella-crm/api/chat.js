// Huella CRM - asistente IA (Gemini). La clave de Gemini vive solo en el servidor (variable GEMINI_API_KEY).
const crypto = require('crypto');
const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const GKEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const hash = (c) => crypto.createHash('sha256').update('huella|' + c).digest('hex');
const safeEq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

async function storedAuth() {
  const r = await fetch(URL_, { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(['GET', 'huella:crm:auth']) });
  if (!r.ok) throw new Error('redis');
  return (await r.json()).result;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'metodo' });
  if (!URL_ || !TOKEN) return res.status(503).json({ error: 'sin_base' });
  if (!GKEY) return res.status(503).json({ error: 'sin_gemini' });
  try {
    const stored = await storedAuth();
    const clave = req.headers['x-clave'] || '';
    if (!stored || !clave || !safeEq(hash(String(clave)), stored)) {
      await new Promise(r => setTimeout(r, 800));
      return res.status(401).json({ error: 'clave' });
    }
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    const { contents, system, tools } = body || {};
    if (!Array.isArray(contents) || !contents.length) return res.status(400).json({ error: 'contenido' });

    const payload = {
      systemInstruction: { parts: [{ text: String(system || '').slice(0, 12000) }] },
      contents,
      tools: tools && tools.length ? [{ functionDeclarations: tools }] : undefined,
      generationConfig: { temperature: 0.3 }
    };
    const models = process.env.GEMINI_MODEL ? [process.env.GEMINI_MODEL] : ['gemini-2.5-flash', 'gemini-flash-latest', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];
    let busy = false, quota = false, detail = ''; const tried = []; const t0 = Date.now();
    for (const m of models) {
      let r, j = {};
      try {
        r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GKEY }, body: JSON.stringify(payload), signal: AbortSignal.timeout(Math.max(3000, Math.min(14000, 26000 - (Date.now() - t0))))
        });
        j = await r.json().catch(() => ({}));
      } catch (e) { busy = true; tried.push([m, 'timeout', Date.now() - t0]); continue; }
      tried.push([m, r.status, Date.now() - t0]);
      if (r.ok) return res.status(200).json({ content: j.candidates && j.candidates[0] && j.candidates[0].content || null, finish: j.candidates && j.candidates[0] && j.candidates[0].finishReason || null, model: m });
      if (r.status === 400 && /API key/i.test(JSON.stringify(j))) return res.status(502).json({ error: 'gemini_key' });
      if (r.status === 429) { quota = true; continue; }
      if (r.status === 503 || r.status === 500 || r.status === 504) { busy = true; continue; }
      if (r.status === 404) continue;
      detail = (j.error && j.error.message || '').slice(0, 200);
    }
    if (busy) return res.status(503).json({ error: 'saturado', tried });
    if (quota) return res.status(429).json({ error: 'cuota', tried });
    if (detail) return res.status(502).json({ error: 'gemini', detail });
    return res.status(502).json({ error: 'modelo', detail: 'ningún modelo disponible' });
  } catch (e) {
    return res.status(500).json({ error: 'servidor' });
  }
};
