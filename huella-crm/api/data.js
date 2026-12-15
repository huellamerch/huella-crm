// Huella CRM - almacenamiento en la nube (Upstash Redis vía Vercel Marketplace)
const crypto = require('crypto');
const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const K_DATA = 'huella:crm:data', K_AUTH = 'huella:crm:auth', K_USERS = 'huella:crm:users';

async function redis(cmd) {
  const r = await fetch(URL_, { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  if (!r.ok) throw new Error('redis ' + r.status);
  return (await r.json()).result;
}
const hash = (c) => crypto.createHash('sha256').update('huella|' + c).digest('hex');
const uhash = (u, c) => crypto.createHash('sha256').update('huella|' + String(u).toLowerCase() + '|' + c).digest('hex');
const safeEq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!URL_ || !TOKEN) return res.status(503).json({ error: 'sin_base' });
  try {
    const stored = await redis(['GET', K_AUTH]);
    const uraw = await redis(['GET', K_USERS]);
    const users = uraw ? JSON.parse(uraw) : null;
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    body = body || {};

    if (req.method === 'POST' && body.setup) {            // primera vez: definir clave
      if (stored || users) return res.status(409).json({ error: 'ya_configurado' });
      if (!body.clave || String(body.clave).length < 6) return res.status(400).json({ error: 'clave_corta' });
      await redis(['SET', K_AUTH, hash(String(body.clave))]);
      return res.status(200).json({ ok: true });
    }
    if (!stored && !users) return res.status(200).json({ setup: true });

    // autenticación: con usuarios por socio, cada pedido lleva x-user + x-clave; sin usuarios, rige la clave única anterior
    const clave = String(req.headers['x-clave'] || '');
    const user = String(req.headers['x-user'] || '').toLowerCase();
    let who = null;
    if (users) { const h = users[user]; if (h && clave && safeEq(uhash(user, clave), h)) who = user; }
    else if (clave && safeEq(hash(clave), stored)) who = 'legacy';
    if (!who) {
      await new Promise(r => setTimeout(r, 800));
      return res.status(401).json({ error: 'clave', login: !!users });
    }

    if (req.method === 'POST' && Array.isArray(body.seedUsers)) {   // alta de usuarios (se guardan solo como hash)
      const m = users || {};
      for (const x of body.seedUsers) { if (x && /^[a-z0-9._-]{3,40}$/.test(String(x.u)) && /^[a-f0-9]{64}$/.test(String(x.h))) m[String(x.u)] = String(x.h); }
      await redis(['SET', K_USERS, JSON.stringify(m)]);
      return res.status(200).json({ ok: true, usuarios: Object.keys(m) });
    }

    const adj = req.query && req.query.adj;
    if (adj) {                                           // comprobantes (archivos) - una clave por archivo
      if (!/^[a-z0-9]{4,40}$/i.test(String(adj))) return res.status(400).json({ error: 'id' });
      const k = 'huella:crm:adj:' + adj;
      if (req.method === 'GET') { const v = await redis(['GET', k]); return v ? res.status(200).json(JSON.parse(v)) : res.status(404).json({ error: 'no_existe' }); }
      if (req.method === 'PUT') {
        const d = body.data;
        if (typeof d !== 'string' || !/^data:(image\/[a-z+.-]+|application\/pdf);base64,/.test(d) || d.length > 700000) return res.status(400).json({ error: 'archivo' });
        await redis(['SET', k, JSON.stringify({ nombre: String(body.nombre || '').slice(0, 120), tipo: String(body.tipo || ''), data: d })]);
        return res.status(200).json({ ok: true });
      }
      if (req.method === 'DELETE') { await redis(['DEL', k]); return res.status(200).json({ ok: true }); }
      return res.status(405).json({ error: 'metodo' });
    }

    const cur = await redis(['GET', K_DATA]);
    const curObj = cur ? JSON.parse(cur) : null;

    if (req.method === 'GET') return res.status(200).json(curObj ? { rev: curObj.rev, data: curObj.data, user: who } : { rev: 0, data: null, user: who });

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
