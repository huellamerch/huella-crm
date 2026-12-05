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


let MODEL_CACHE = null; const COOL = {};
async function pickModels() {
  if (process.env.GEMINI_MODEL) return [process.env.GEMINI_MODEL];
  if (MODEL_CACHE && Date.now() - MODEL_CACHE.t < 3600e3) return MODEL_CACHE.list;
  let list = [];
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': GKEY }, signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    const ok = (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => m.name.replace('models/', ''))
      .filter(n => /^gemini-[\d.]+-flash(-lite)?(-preview(-[\d-]+)?|-\d+)?$|^gemini-flash(-lite)?-latest$/.test(n) && !/image|tts|live|audio|thinking|exp/.test(n));
    const ver = n => parseFloat((n.match(/gemini-([\d.]+)/) || [0, 0])[1]) || 0;
    const lite = n => /lite/.test(n) ? 1 : 0;
    ok.sort((a, b) => lite(b) - lite(a) || ver(b) - ver(a));       // lite primero (más rápidos y con más cuota gratis), luego el más nuevo
    list = ok.slice(0, 5);
  } catch (e) {}
  if (!list.length) list = ['gemini-flash-latest'];
  MODEL_CACHE = { t: Date.now(), list };
  return list;
}

module.exports = async (req, res) => {
  if (req.method === 'GET') { try { const st = await storedAuth(); if (st && req.headers['x-clave'] && safeEq(hash(String(req.headers['x-clave'])), st)) { MODEL_CACHE = null; return res.status(200).json({ models: await pickModels() }); } } catch (e) {} return res.status(401).json({ error: 'clave' }); }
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
    const models = (await pickModels()).filter(m => !(COOL[m] > Date.now())).concat([]);
    if (!models.length) { for (const k in COOL) delete COOL[k]; models.push(...await pickModels()); }
    let busy = false, quota = false, detail = ''; const tried = []; const t0 = Date.now();
    for (const m of models) {
      for (const thinking of [true, false]) {
        const left = 27000 - (Date.now() - t0);
        if (left < 2500) break;
        const gc = { temperature: 0.3 };
        if (thinking) gc.thinkingConfig = /gemini-3|latest/.test(m) ? { thinkingLevel: 'minimal' } : { thinkingBudget: 0 };
        let r, j = {};
        try {
          r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GKEY }, body: JSON.stringify({ ...payload, generationConfig: gc }), signal: AbortSignal.timeout(Math.min(left, 8000))
          });
          j = await r.json().catch(() => ({}));
        } catch (e) { busy = true; tried.push([m, thinking, 'timeout', Date.now() - t0]); COOL[m] = Date.now() + 30e3; break; }
        tried.push([m, thinking, r.status, Date.now() - t0]);
        if (r.ok) return res.status(200).json({ content: j.candidates && j.candidates[0] && j.candidates[0].content || null, finish: j.candidates && j.candidates[0] && j.candidates[0].finishReason || null, model: m });
        if (r.status === 400 && /API key/i.test(JSON.stringify(j))) return res.status(502).json({ error: 'gemini_key' });
        if (r.status === 400 && thinking) continue;          // ese modelo no acepta thinkingConfig: reintento sin eso
        if (r.status === 429) { quota = true; COOL[m] = Date.now() + 5 * 60e3; break; }
        if (r.status >= 500) { busy = true; break; }
        if (r.status !== 404) detail = (j.error && j.error.message || '').slice(0, 200);
        break;
      }
    }
    if (busy) return res.status(503).json({ error: 'saturado', tried });
    if (quota) return res.status(429).json({ error: 'cuota', tried });
    if (detail) return res.status(502).json({ error: 'gemini', detail, tried });
    return res.status(502).json({ error: 'modelo', tried: [], detail: 'ningún modelo disponible' });
  } catch (e) {
    return res.status(500).json({ error: 'servidor' });
  }
};
