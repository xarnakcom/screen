const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const rnd = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname;
    try {
      if (p.startsWith('/api/player/')) return player(env, p.split('/')[3]);
      if (p.startsWith('/api/admin/')) return admin(req, env, url);
      if (p.startsWith('/media/')) return media(req, env, decodeURIComponent(p.slice(7)));
      if (p === '/admin') return env.ASSETS.fetch(new URL('/admin.html', url));
      if (/^\/[a-z0-9]{12}$/.test(p)) return env.ASSETS.fetch(new URL('/player.html', url));
      return env.ASSETS.fetch(req);
    } catch (e) { return J({ error: String(e) }, 500); }
  }
};

async function player(env, token) {
  const s = await env.DB.prepare('SELECT id,name,tz,default_playlist_id AS pl FROM screens WHERE token=?').bind(token).first();
  if (!s) return J({ error: 'not found' }, 404);
  const now = Date.now();
  await env.DB.prepare('UPDATE screens SET last_seen=? WHERE id=? AND (last_seen IS NULL OR last_seen<?)').bind(now, s.id, now - 300000).run();
  const items = s.pl ? (await env.DB.prepare('SELECT m.key,m.type,i.duration FROM playlist_items i JOIN media m ON m.id=i.media_id WHERE i.playlist_id=? ORDER BY i.position').bind(s.pl).all()).results : [];
  return J({ name: s.name, tz: s.tz, items: items.map(x => ({ url: '/media/' + encodeURIComponent(x.key), type: x.type, duration: x.duration })) });
}

async function media(req, env, key) {
  const o = await env.BUCKET.get(key, { range: req.headers });
  if (!o) return new Response('Not found', { status: 404 });
  const h = new Headers();
  o.writeHttpMetadata(h);
  h.set('cache-control', 'public, max-age=31536000, immutable');
  h.set('accept-ranges', 'bytes');
  if (o.range) {
    const st = 'suffix' in o.range ? o.size - o.range.suffix : (o.range.offset ?? 0);
    const en = 'suffix' in o.range ? o.size - 1 : st + (o.range.length ?? o.size - st) - 1;
    h.set('content-range', `bytes ${st}-${en}/${o.size}`);
    h.set('content-length', String(en - st + 1));
    return new Response(o.body, { status: 206, headers: h });
  }
  return new Response(o.body, { headers: h });
}

async function admin(req, env, url) {
  //if (!env.ADMIN_PASSWORD) return J({ error: 'ADMIN_PASSWORD не задан на сервере' }, 401);//
  if (!env.ADMIN_PASSWORD) return J({ error: 'Нет ADMIN_PASSWORD. Видны: ' + Object.keys(env).join(', ') }, 401);
  if (req.headers.get('x-key') !== env.ADMIN_PASSWORD.trim()) return J({ error: 'Неверный пароль' }, 401);
  const [, , , a, b] = url.pathname.split('/'), m = req.method, db = env.DB;
  const q = (s, ...v) => db.prepare(s).bind(...v);

  if (a === 'state') {
    const [s, md, pl, it] = await Promise.all([
      db.prepare('SELECT id,token,name,tz,default_playlist_id AS pl,last_seen FROM screens ORDER BY id').all(),
      db.prepare('SELECT id,key,name,type,size FROM media ORDER BY id').all(),
      db.prepare('SELECT id,name FROM playlists ORDER BY id').all(),
      db.prepare('SELECT playlist_id,media_id,duration FROM playlist_items ORDER BY playlist_id,position').all()]);
    return J({ screens: s.results, media: md.results, playlists: pl.results, items: it.results });
  }
  if (a === 'media' && m === 'POST') {
    const name = url.searchParams.get('name') || 'file', ct = req.headers.get('content-type') || '';
    const key = rnd(12) + '.' + (name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '');
    await env.BUCKET.put(key, req.body, { httpMetadata: { contentType: ct } });
    await q('INSERT INTO media(key,name,type,size) VALUES(?,?,?,?)', key, name, ct.startsWith('video') ? 'video' : 'image', +req.headers.get('content-length') || 0).run();
    return J({ ok: 1 });
  }
  if (a === 'media' && m === 'DELETE') {
    const r = await q('SELECT key FROM media WHERE id=?', b).first();
    if (r) await env.BUCKET.delete(r.key);
    await db.batch([q('DELETE FROM playlist_items WHERE media_id=?', b), q('DELETE FROM media WHERE id=?', b)]);
    return J({ ok: 1 });
  }
  if (a === 'playlists') {
    if (m === 'POST') { const { name } = await req.json(); await q('INSERT INTO playlists(name) VALUES(?)', name || 'Плейлист').run(); }
    if (m === 'DELETE') await db.batch([q('DELETE FROM playlist_items WHERE playlist_id=?', b), q('UPDATE screens SET default_playlist_id=NULL WHERE default_playlist_id=?', b), q('DELETE FROM playlists WHERE id=?', b)]);
    if (m === 'PUT') { const { items } = await req.json(); await db.batch([q('DELETE FROM playlist_items WHERE playlist_id=?', b), ...items.map((x, i) => q('INSERT INTO playlist_items(playlist_id,media_id,position,duration) VALUES(?,?,?,?)', b, x.media_id, i, x.duration || 10))]); }
    return J({ ok: 1 });
  }
  if (a === 'screens') {
    if (m === 'POST') { const { name } = await req.json(); await q('INSERT INTO screens(token,name) VALUES(?,?)', rnd(12), name || 'Экран').run(); }
    if (m === 'PATCH') { const x = await req.json(); await q('UPDATE screens SET name=?,tz=?,default_playlist_id=?,token=COALESCE(?,token) WHERE id=?', x.name, x.tz, x.pl || null, x.rotate ? rnd(12) : null, b).run(); }
    if (m === 'DELETE') await db.batch([q('DELETE FROM schedules WHERE screen_id=?', b), q('DELETE FROM screens WHERE id=?', b)]);
    return J({ ok: 1 });
  }
  return J({ error: 'bad request' }, 400);
}
