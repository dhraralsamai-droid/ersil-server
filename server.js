'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8080', 10);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const STORE_FILE = path.join(DATA_DIR, 'store.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- حالة السيرفر ----------
const users = new Map();   // key -> user
const tokens = new Map();  // token -> user
let items = [];
let stories = [];
let nextId = 1;
let groupPin = (process.env.GROUP_PIN || '').trim();

const clean = (s) => (s == null ? '' : String(s).trim());
const keyOf = (s) => clean(s).toLowerCase();
const toInt = (s) => {
  const n = parseInt(clean(s), 10);
  return Number.isFinite(n) ? n : 0;
};
const safeFileName = (raw) => {
  const n = clean(raw).replace(/[\\/:*?"<>|\x00-\x1F]/g, '_');
  return n || 'file';
};
const makeSalt = () => crypto.randomBytes(12).toString('hex');
const hashPass = (pass, salt) =>
  crypto.createHash('sha256').update(`${salt}:${pass}`, 'utf8').digest('hex');

function pruneStories() {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  stories = stories.filter((st) => st.time >= cutoff);
}

function saveStore() {
  pruneStories();
  const tmp = `${STORE_FILE}.tmp`;
  const payload = {
    nextId,
    groupPin,
    users: Array.from(users.values()).map((u) => ({
      name: u.name,
      passHash: u.passHash,
      passSalt: u.passSalt,
      token: u.token || '',
      bio: u.bio || '',
      seen: u.seen || 0,
      isAdmin: !!u.isAdmin,
      kicked: !!u.kicked,
      following: Array.from(u.following),
    })),
    items: items.map((it) => ({
      id: it.id,
      views: it.views || 0,
      from: it.from,
      to: it.to || '',
      text: it.text || '',
      fileId: it.fileId || '',
      fileName: it.fileName || '',
      mime: it.mime || '',
      size: it.size || 0,
      time: it.time,
      isPost: !!it.isPost,
      pinned: !!it.pinned,
      edited: !!it.edited,
      replyTo: it.replyTo || '',
      replyText: it.replyText || '',
      likes: Array.from(it.likes),
      seenBy: Array.from(it.seenBy),
      comments: it.comments || [],
      reactions: reactionsRaw(it),
    })),
    stories,
  };
  fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
  fs.renameSync(tmp, STORE_FILE);
}

function loadStore() {
  if (!fs.existsSync(STORE_FILE)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    nextId = Math.max(1, raw.nextId || 1);
    if (!process.env.GROUP_PIN && typeof raw.groupPin === 'string') {
      groupPin = raw.groupPin;
    }
    for (const uo of raw.users || []) {
      const name = clean(uo.name);
      if (!name) continue;
      const u = {
        name,
        passHash: uo.passHash || '',
        passSalt: uo.passSalt || '',
        token: uo.token || '',
        bio: uo.bio || '',
        seen: uo.seen || 0,
        typingAt: 0,
        isAdmin: !!uo.isAdmin,
        kicked: !!uo.kicked,
        following: new Set((uo.following || []).map(keyOf).filter(Boolean)),
      };
      users.set(keyOf(name), u);
      if (u.token && !u.kicked) tokens.set(u.token, u);
    }
    items = [];
    for (const io of raw.items || []) {
      if (io.fileId && !fs.existsSync(path.join(DATA_DIR, io.fileId))) continue;
      const rx = new Map();
      if (io.reactions && typeof io.reactions === 'object') {
        for (const [em, arr] of Object.entries(io.reactions)) {
          if (Array.isArray(arr) && arr.length) rx.set(em, new Set(arr.map(keyOf)));
        }
      }
      const it = {
        id: io.id || nextId++,
        views: io.views || 0,
        from: io.from || '',
        to: io.to || '',
        text: io.text || '',
        fileId: io.fileId || '',
        fileName: io.fileName || '',
        mime: io.mime || '',
        size: io.size || 0,
        time: io.time || Date.now(),
        isPost: !!io.isPost,
        pinned: !!io.pinned,
        edited: !!io.edited,
        replyTo: io.replyTo || '',
        replyText: io.replyText || '',
        likes: new Set((io.likes || []).map(keyOf).filter(Boolean)),
        seenBy: new Set((io.seenBy || []).map(keyOf).filter(Boolean)),
        comments: Array.isArray(io.comments) ? io.comments : [],
        reactions: rx,
      };
      items.push(it);
      if (it.id >= nextId) nextId = it.id + 1;
    }
    stories = Array.isArray(raw.stories) ? raw.stories : [];
    pruneStories();
  } catch (err) {
    console.error('Failed to load store:', err.message);
  }
}

function reactionsRaw(it) {
  const out = {};
  for (const [em, set] of it.reactions.entries()) {
    if (set.size > 0) out[em] = Array.from(set);
  }
  return out;
}

function reactionCounts(it) {
  const out = {};
  for (const [em, set] of it.reactions.entries()) {
    if (set.size > 0) out[em] = set.size;
  }
  return out;
}

function followersOf(name) {
  const k = keyOf(name);
  let n = 0;
  for (const u of users.values()) if (u.following.has(k)) n++;
  return n;
}

function resolveTo(raw) {
  const k = keyOf(raw);
  if (!k) return '';
  const u = users.get(k);
  return u ? u.name : null;
}

function itemJson(it, me) {
  return {
    id: it.id,
    from: it.from,
    to: it.to || '',
    text: it.text || '',
    fileId: it.fileId || '',
    fileName: it.fileName || '',
    mime: it.mime || '',
    size: it.size || 0,
    time: it.time,
    views: it.views || 0,
    pinned: !!it.pinned,
    edited: !!it.edited,
    replyTo: it.replyTo || '',
    replyText: it.replyText || '',
    seen: it.seenBy.size > 0,
    likes: it.likes.size,
    liked: it.likes.has(keyOf(me.name)),
    reactions: reactionCounts(it),
    commentsCount: it.comments.length,
    comments: it.comments,
  };
}

function addItem(from, to, text, fileId, fileName, mime, size, isPost) {
  const it = {
    id: nextId++,
    views: 0,
    from,
    to: to || '',
    text: text || '',
    fileId: fileId || '',
    fileName: fileName || '',
    mime: mime || '',
    size: size || 0,
    time: Date.now(),
    isPost: !!isPost,
    pinned: false,
    edited: false,
    replyTo: '',
    replyText: '',
    likes: new Set(),
    seenBy: new Set(),
    comments: [],
    reactions: new Map(),
  };
  items.push(it);
  return it;
}

function sendJson(res, obj, code = 200) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function sendErr(res, code, msg) {
  const body = Buffer.from(String(msg), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function readFormBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > 2 * 1024 * 1024) {
        req.destroy();
        return reject(new Error('Body too large'));
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const params = new URLSearchParams(raw);
      const out = {};
      for (const [k, v] of params.entries()) out[k] = v;
      resolve(out);
    });
    req.on('error', reject);
  });
}

// استقبال رفع multipart وحفظ الملف مباشرة إلى القرص بدون تحميله كله في الذاكرة
function saveMultipartFile(req, dstPath) {
  return new Promise((resolve, reject) => {
    const ct = req.headers['content-type'] || '';
    const match = ct.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
    if (!match) return reject(new Error('Invalid multipart content-type'));
    const boundary = `--${match[1] || match[2]}`;
    const headerEndBuf = Buffer.from('\r\n\r\n');
    const tailBuf = Buffer.from(`\r\n${boundary}`);

    let started = false;
    let finished = false;
    let buf = Buffer.alloc(0);
    let written = 0;
    const out = fs.createWriteStream(dstPath);

    const fail = (err) => {
      out.destroy();
      try { if (fs.existsSync(dstPath)) fs.unlinkSync(dstPath); } catch (_) {}
      reject(err);
    };

    out.on('error', fail);
    req.on('error', fail);

    req.on('data', (chunk) => {
      if (finished) return;
      buf = Buffer.concat([buf, chunk]);

      if (!started) {
        const idx = buf.indexOf(headerEndBuf);
        if (idx === -1) return;
        buf = buf.subarray(idx + headerEndBuf.length);
        started = true;
      }

      const endIdx = buf.indexOf(tailBuf);
      if (endIdx !== -1) {
        const part = buf.subarray(0, endIdx);
        if (part.length > 0) {
          out.write(part);
          written += part.length;
        }
        finished = true;
        out.end(() => resolve(written));
      } else {
        // نبقي هامشاً بحجم الفاصل تحسباً لتقسيمه بين دفعتين
        const keep = tailBuf.length + 4;
        if (buf.length > keep) {
          const safe = buf.subarray(0, buf.length - keep);
          out.write(safe);
          written += safe.length;
          buf = buf.subarray(buf.length - keep);
        }
      }
    });

    req.on('end', () => {
      if (!finished) {
        if (!started) return fail(new Error('Empty upload'));
        out.end(() => resolve(written));
      }
    });
  });
}

function serveFile(req, res, rawId, download) {
  const id = (rawId || '').replace(/[^a-zA-Z0-9]/g, '');
  const fpath = path.join(DATA_DIR, id);
  if (!id || !fs.existsSync(fpath) || !fs.statSync(fpath).isFile()) {
    return sendErr(res, 404, 'الملف غير موجود');
  }

  const it = items.find((x) => x.fileId === id);
  const mime = (it && it.mime) || 'application/octet-stream';
  const fname = (it && it.fileName) || id;
  const len = fs.statSync(fpath).size;

  const headers = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
  };
  if (download) {
    const encoded = encodeURIComponent(fname);
    const ascii = fname.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
    headers['Content-Disposition'] = `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
  }

  const range = req.headers.range;
  if (range && range.startsWith('bytes=') && len > 0) {
    const parts = range.slice(6).split('-');
    let start = 0;
    let end = len - 1;
    if (parts[0].trim() === '') {
      const suffix = parseInt(parts[1].trim(), 10);
      start = Math.max(0, len - suffix);
    } else {
      start = parseInt(parts[0].trim(), 10);
      if (parts[1] && parts[1].trim() !== '') {
        end = Math.min(parseInt(parts[1].trim(), 10), len - 1);
      }
    }
    if (isNaN(start) || isNaN(end) || start < 0 || start >= len || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${len}` });
      return res.end();
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${len}`;
    headers['Content-Length'] = end - start + 1;
    res.writeHead(206, headers);
    fs.createReadStream(fpath, { start, end }).pipe(res);
  } else {
    headers['Content-Length'] = len;
    res.writeHead(200, headers);
    fs.createReadStream(fpath).pipe(res);
  }
}

loadStore();

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Range',
      });
      return res.end();
    }

    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const uri = parsedUrl.pathname;
    const p = {};
    for (const [k, v] of parsedUrl.searchParams.entries()) p[k] = v;

    if (uri === '/health') {
      return sendJson(res, { ok: true, app: 'Ersil', version: '8.0', users: users.size });
    }

    // رفع الملفات يُبث مباشرة للقرص قبل قراءة form body
    if (uri === '/upload' && req.method === 'POST') {
      const me = tokens.get(clean(p.token));
      if (!me || me.kicked) return sendErr(res, 401, 'سجّل الدخول أولاً');
      me.seen = Date.now();
      const id = crypto.randomUUID().replace(/-/g, '');
      const dst = path.join(DATA_DIR, id);
      const size = await saveMultipartFile(req, dst);
      const isPost = p.kind === 'post';
      const to = isPost ? '' : resolveTo(p.to);
      if (to === null) {
        try { fs.unlinkSync(dst); } catch (_) {}
        return sendErr(res, 404, 'المستخدم غير موجود');
      }
      addItem(me.name, to, clean(p.text), id, safeFileName(p.name), clean(p.mime) || 'application/octet-stream', size, isPost);
      saveStore();
      return sendJson(res, { ok: true, fileId: id });
    }

    if (req.method === 'POST') {
      const bodyParams = await readFormBody(req);
      Object.assign(p, bodyParams);
    }

    if (uri === '/auth') {
      const name = clean(p.u);
      const pass = p.p == null ? '' : String(p.p);
      const pin = clean(p.pin);
      if (!name || !pass) return sendErr(res, 400, 'أدخل الاسم وكلمة السر');
      if (name.length > 20) return sendErr(res, 400, 'الاسم أطول من 20 حرفاً');
      let u = users.get(keyOf(name));
      if (u && u.kicked) return sendErr(res, 403, 'تم طردك من المجموعة');
      if (groupPin && groupPin !== pin) return sendErr(res, 403, 'رمز المجموعة (PIN) غير صحيح');
      if (!u) {
        const salt = makeSalt();
        u = {
          name,
          passSalt: salt,
          passHash: hashPass(pass, salt),
          token: '',
          bio: '',
          seen: Date.now(),
          typingAt: 0,
          isAdmin: users.size === 0,
          kicked: false,
          following: new Set(),
        };
        users.set(keyOf(name), u);
      } else if (u.passHash !== hashPass(pass, u.passSalt)) {
        return sendErr(res, 403, 'كلمة السر خاطئة');
      }
      if (u.token) tokens.delete(u.token);
      u.token = crypto.randomUUID();
      u.seen = Date.now();
      tokens.set(u.token, u);
      saveStore();
      return sendJson(res, { token: u.token, name: u.name, isAdmin: u.isAdmin, hasPin: !!groupPin });
    }

    const me = tokens.get(clean(p.token));
    if (!me || me.kicked) return sendErr(res, 401, 'سجّل الدخول أولاً');
    me.seen = Date.now();

    if (uri.startsWith('/file/')) {
      return serveFile(req, res, uri.slice(6), p.dl === '1');
    }

    switch (uri) {
      case '/users': {
        const now = Date.now();
        const arr = [];
        for (const x of users.values()) {
          if (x === me) continue;
          arr.push({
            name: x.name,
            online: !x.kicked && now - x.seen < 12000,
            kicked: x.kicked,
            isAdmin: x.isAdmin,
            following: me.following.has(keyOf(x.name)),
            followers: followersOf(x.name),
          });
        }
        return sendJson(res, { users: arr });
      }
      case '/profile': {
        const t = users.get(keyOf(p.user));
        if (!t) return sendErr(res, 404, 'المستخدم غير موجود');
        const posts = items
          .filter((it) => it.isPost && it.from.toLowerCase() === t.name.toLowerCase())
          .reverse()
          .map((it) => itemJson(it, me));
        return sendJson(res, {
          name: t.name,
          bio: t.bio,
          isAdmin: t.isAdmin,
          followers: followersOf(t.name),
          following: t.following.size,
          isMe: t === me,
          isFollowing: me.following.has(keyOf(t.name)),
          posts,
        });
      }
      case '/follow': {
        const t = users.get(keyOf(p.user));
        if (!t) return sendErr(res, 404, 'المستخدم غير موجود');
        if (t === me) return sendErr(res, 400, 'لا يمكنك متابعة نفسك');
        if (p.on === '1') me.following.add(keyOf(t.name));
        else me.following.delete(keyOf(t.name));
        saveStore();
        return sendJson(res, { followers: followersOf(t.name) });
      }
      case '/bio': {
        me.bio = clean(p.text).slice(0, 200);
        saveStore();
        return sendJson(res, { ok: true });
      }
      case '/feed': {
        const posts = items.filter((it) => it.isPost).slice(-150).reverse().map((it) => itemJson(it, me));
        return sendJson(res, { posts });
      }
      case '/post': {
        const t = clean(p.text);
        if (!t) return sendErr(res, 400, 'المنشور فارغ');
        addItem(me.name, '', t, '', '', '', 0, true);
        saveStore();
        return sendJson(res, { ok: true });
      }
      case '/send': {
        const t = clean(p.text);
        if (!t) return sendErr(res, 400, 'رسالة فارغة');
        const to = resolveTo(p.to);
        if (to === null) return sendErr(res, 404, 'المستخدم غير موجود');
        me.typingAt = 0;
        const it = addItem(me.name, to, t, '', '', '', 0, false);
        it.replyTo = clean(p.replyTo);
        it.replyText = clean(p.replyText).slice(0, 140);
        saveStore();
        return sendJson(res, { ok: true });
      }
      case '/typing': {
        me.typingAt = Date.now();
        return sendJson(res, { ok: true });
      }
      case '/poll': {
        const since = toInt(p.since);
        const now = Date.now();
        const myKey = keyOf(me.name);
        const msgs = [];
        const typingUsers = [];
        const seenIds = [];
        const pinned = [];
        for (const u of users.values()) {
          if (u !== me && !u.kicked && now - (u.typingAt || 0) < 3500) typingUsers.push(u.name);
        }
        for (const it of items) {
          if (it.isPost) continue;
          const visible = !it.to || it.to.toLowerCase() === myKey || it.from.toLowerCase() === myKey;
          if (!visible) continue;
          if (it.pinned) pinned.push(itemJson(it, me));
          if (it.from.toLowerCase() !== myKey) it.seenBy.add(myKey);
          else if (it.seenBy.size > 0) seenIds.push(it.id);
          if (it.id > since) msgs.push(itemJson(it, me));
        }
        return sendJson(res, { msgs, typing: typingUsers, seenIds, pinned });
      }
      case '/like': {
        const it = items.find((x) => x.id === toInt(p.id));
        if (!it) return sendErr(res, 404, 'المنشور غير موجود');
        const k = keyOf(me.name);
        if (!it.likes.delete(k)) it.likes.add(k);
        saveStore();
        return sendJson(res, { likes: it.likes.size, liked: it.likes.has(k) });
      }
      case '/view': {
        const it = items.find((x) => x.id === toInt(p.id));
        if (!it) return sendErr(res, 404, 'المنشور غير موجود');
        it.views++;
        saveStore();
        return sendJson(res, { views: it.views });
      }
      case '/comment': {
        const t = clean(p.text).slice(0, 500);
        if (!t) return sendErr(res, 400, 'التعليق فارغ');
        const it = items.find((x) => x.id === toInt(p.id));
        if (!it) return sendErr(res, 404, 'المنشور غير موجود');
        it.comments.push({ from: me.name, text: t, time: Date.now() });
        saveStore();
        return sendJson(res, itemJson(it, me));
      }
      case '/react': {
        const em = clean(p.emoji);
        if (!em || em.length > 8) return sendErr(res, 400, 'رمز غير صالح');
        const it = items.find((x) => x.id === toInt(p.id));
        if (!it) return sendErr(res, 404, 'العنصر غير موجود');
        let set = it.reactions.get(em);
        if (!set) { set = new Set(); it.reactions.set(em, set); }
        const k = keyOf(me.name);
        if (!set.delete(k)) set.add(k);
        if (set.size === 0) it.reactions.delete(em);
        saveStore();
        return sendJson(res, itemJson(it, me));
      }
      case '/edit': {
        const t = clean(p.text);
        if (!t) return sendErr(res, 400, 'النص فارغ');
        const it = items.find((x) => x.id === toInt(p.id));
        if (!it) return sendErr(res, 404, 'العنصر غير موجود');
        if (it.from.toLowerCase() !== keyOf(me.name)) return sendErr(res, 403, 'يمكنك تعديل رسائلك فقط');
        it.text = t;
        it.edited = true;
        saveStore();
        return sendJson(res, itemJson(it, me));
      }
      case '/pin': {
        const it = items.find((x) => x.id === toInt(p.id));
        if (!it) return sendErr(res, 404, 'العنصر غير موجود');
        if (!me.isAdmin && it.from.toLowerCase() !== keyOf(me.name)) {
          return sendErr(res, 403, 'التثبيت متاح للمضيف أو صاحب الرسالة فقط');
        }
        it.pinned = !it.pinned;
        saveStore();
        return sendJson(res, { pinned: it.pinned });
      }
      case '/delete': {
        const id = toInt(p.id);
        const idx = items.findIndex((x) => x.id === id);
        if (idx === -1) return sendErr(res, 404, 'العنصر غير موجود');
        const it = items[idx];
        if (!me.isAdmin && it.from.toLowerCase() !== keyOf(me.name)) {
          return sendErr(res, 403, 'لا يمكنك حذف محتوى شخص آخر');
        }
        items.splice(idx, 1);
        if (it.fileId) {
          try { fs.unlinkSync(path.join(DATA_DIR, it.fileId)); } catch (_) {}
        }
        saveStore();
        return sendJson(res, { ok: true, id });
      }
      case '/story': {
        const t = clean(p.text).slice(0, 280);
        if (!t) return sendErr(res, 400, 'الحالة فارغة');
        pruneStories();
        stories.push({ from: me.name, text: t, time: Date.now() });
        saveStore();
        return sendJson(res, { ok: true });
      }
      case '/stories': {
        pruneStories();
        return sendJson(res, { stories: stories.slice().reverse() });
      }
      case '/admin/stats': {
        if (!me.isAdmin) return sendErr(res, 403, 'للمضيف فقط');
        const files = items.filter((it) => it.fileId);
        const bytes = files.reduce((a, b) => a + (b.size || 0), 0);
        return sendJson(res, { users: users.size, items: items.length, files: files.length, bytes, hasPin: !!groupPin });
      }
      case '/admin/kick': {
        if (!me.isAdmin) return sendErr(res, 403, 'للمضيف فقط');
        const t = users.get(keyOf(p.user));
        if (!t) return sendErr(res, 404, 'المستخدم غير موجود');
        if (t === me) return sendErr(res, 400, 'لا يمكنك طرد نفسك');
        t.kicked = p.on === '1';
        if (t.kicked && t.token) { tokens.delete(t.token); t.token = ''; }
        saveStore();
        return sendJson(res, { kicked: t.kicked });
      }
      case '/admin/pin': {
        if (!me.isAdmin) return sendErr(res, 403, 'للمضيف فقط');
        groupPin = clean(p.pin);
        saveStore();
        return sendJson(res, { ok: true, hasPin: !!groupPin });
      }
      case '/admin/clear_files': {
        if (!me.isAdmin) return sendErr(res, 403, 'للمضيف فقط');
        let removed = 0;
        items = items.filter((it) => {
          if (it.fileId) {
            try { fs.unlinkSync(path.join(DATA_DIR, it.fileId)); } catch (_) {}
            removed++;
            return false;
          }
          return true;
        });
        saveStore();
        return sendJson(res, { removed });
      }
      default:
        return sendErr(res, 404, 'غير معروف');
    }
  } catch (err) {
    console.error(err);
    return sendErr(res, 500, `خطأ في السيرفر: ${err.message}`);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Ersil Server v8.0 listening on http://0.0.0.0:${PORT} (data: ${DATA_DIR})`);
});
