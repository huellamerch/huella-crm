// Huella CRM - almacenamiento en la nube (Upstash Redis vía Vercel Marketplace)
const crypto = require('crypto');
const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const K_DATA = 'huella:crm:data', K_AUTH = 'huella:crm:auth';

async function redis(cmd) {
  const r = await fetch(URL_, { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  if (!r.ok) throw new Error('redis ' + r.status);
  return (await r.json()).result;
}
const hash = (c) => crypto.createHash('sha256').update('huella|' + c).digest('hex');
const safeEq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!URL_ || !TOKEN) return res.status(503).json({ error: 'sin_base' });
  try {
    const stored = await redis(['GET', K_AUTH]);
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    body = body || {};

    if (req.method === 'POST' && body.setup) {            // primera vez: definir clave
      if (stored) return res.status(409).json({ error: 'ya_configurado' });
      if (!body.clave || String(body.clave).length < 6) return res.status(400).json({ error: 'clave_corta' });
      await redis(['SET', K_AUTH, hash(String(body.clave))]);
      return res.status(200).json({ ok: true });
    }
    if (!stored) return res.status(200).json({ setup: true });

    const clave = req.headers['x-clave'] || '';
    if (!clave || !safeEq(hash(String(clave)), stored)) {
      await new Promise(r => setTimeout(r, 800));
      return res.status(401).json({ error: 'clave' });
    }

    const cur = await redis(['GET', K_DATA]);
    const curObj = cur ? JSON.parse(cur) : null;

    if (req.method === 'GET') return res.status(200).json(curObj ? { rev: curObj.rev, data: curObj.data } : { rev: 0, data: null });

    if (req.method === 'PUT') {
      if (curObj && !body.force && Number(body.baseRev) !== curObj.rev) return res.status(409).json({ error: 'conflicto', rev: curObj.rev });
      const rev = Date.now();
      await redis(['SET', K_DATA, JSON.stringify({ rev, data: body.data })]);
      return res.status(200).json({ rev });
    }
    return res.status(405).json({ error: 'metodo' });
  } catch (e) {
    return res.status(500).json({ error: 'servidor' });
  }
};
