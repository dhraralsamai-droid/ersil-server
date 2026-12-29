'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8080', 10);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY || '';
const TURN_URL = (process.env.TURN_URL || '').trim();
const TURN_USER = (process.env.TURN_USER || '').trim();
const TURN_PASS = (process.env.TURN_PASS || '').trim();
const FCM_WEBHOOK_URL = (process.env.FCM_WEBHOOK_URL || '').trim();
let cloudSaveTimer = null;
let lastPayload = null;

function hasSupabase() {
  return !!(SUPABASE_URL && SUPABASE_KEY && typeof fetch === 'function');
}

function buildIceServers() {
  const list = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ];
  if (TURN_URL) {
    const urls = TURN_URL.split(',').map(s => s.trim()).filter(Boolean);
    if (urls.length) {
      const entry = { urls };
      if (TURN_USER) entry.username = TURN_USER;
      if (TURN_PASS) entry.credential = TURN_PASS;
      list.push(entry);
    }
  }
  return list;
}

function scheduleCloudSave(payload) {
  if (!hasSupabase()) return;
  lastPayload = payload;
  if (cloudSaveTimer) return;
  cloudSaveTimer = setTimeout(async () => {
    cloudSaveTimer = null;
    const snap = lastPayload;
    if (!snap) return;
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/ersil_state`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`,
          'Prefer': 'resolution=merge-duplicates,return=minimal'
        },
        body: JSON.stringify({ id: 1, data: snap, updated_at: new Date().toISOString() })
      });
      if (!r.ok) console.warn('Supabase save status:', r.status);
    } catch (e) {
      console.warn('Supabase save error:', e.message);
    }
  }, 1500);
}

async function loadCloudStore() {
  if (!hasSupabase()) return false;
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/ersil_state?id=eq.1&select=data`, {
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`
      }
    });
    if (!r.ok) {
      console.warn('Supabase load status:', r.status);
      return false;
    }
    const rows = await r.json();
    if (Array.isArray(rows) && rows[0] && rows[0].data) {
      applyStoreRaw(rows[0].data);
      console.log('Loaded state from Supabase (users=' + users.size + ', items=' + items.length + ')');
      return true;
    }
  } catch (e) {
    console.warn('Supabase load error:', e.message);
  }
  return false;
}

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- حالة السيرفر ----------
const users = new Map();   // key -> user
const tokens = new Map();
const authFails = new Map(); // key -> { count, resetAt }
const reports = [];
const MODERATION_WEBHOOK_URL = (process.env.MODERATION_WEBHOOK_URL || '').trim();

// AES-256-GCM encryption key (prefer ENC_KEY env var on Render, else generate persistent key in DATA_DIR)
const ENC_KEY_FILE = path.join(DATA_DIR, '.enc_key');
function loadEncKey() {
  if (process.env.ENC_KEY && process.env.ENC_KEY.trim().length >= 8) {
    return crypto.createHash('sha256').update(process.env.ENC_KEY.trim()).digest();
  }
  try {
    if (fs.existsSync(ENC_KEY_FILE)) {
      const hex = fs.readFileSync(ENC_KEY_FILE, 'utf8').trim();
      if (hex.length === 64) return Buffer.from(hex, 'hex');
    }
    const k = crypto.randomBytes(32);
    fs.writeFileSync(ENC_KEY_FILE, k.toString('hex'), { mode: 0o600 });
    return k;
  } catch (_) {
    return crypto.createHash('sha256').update('ersil-fallback-local-key').digest();
  }
}
const ENC_KEY = loadEncKey();

function encField(plain) {
  if (!plain) return '';
  const s = String(plain);
  if (s.startsWith('enc:v1:')) return s;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const ct = Buffer.concat([cipher.update(s, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
}

function decField(val) {
  if (!val) return '';
  const s = String(val);
  if (!s.startsWith('enc:v1:')) return s;
  try {
    const parts = s.split(':');
    if (parts.length !== 5) return '';
    const iv = Buffer.from(parts[2], 'base64');
    const tag = Buffer.from(parts[3], 'base64');
    const ct = Buffer.from(parts[4], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch (_) {
    return '';
  }
}

// Arabic + English NSFW / explicit content filter (normalizes diacritics, tatweel, repeated chars)
const BLOCKED_TERMS = [
  'سكس', 'إباحي', 'اباحي', 'اباحيه', 'إباحية', 'نيك', 'شرموط', 'شرموطة', 'قحبة', 'قحبه',
  'كس ', ' كس', 'زبر', 'طيز', 'دياثه', 'دياثة', 'ممحون', 'عاهرة', 'عاهره', 'افلام اباحية',
  'أفلام إباحية', 'مقاطع سكس', 'صور عارية', 'عاري', 'عارية', 'porn', 'xxx', 'nude', 'nudes',
  'sex', 'hentai', 'nsfw', 'onlyfans', 'xnxx', 'xvideos', 'pornhub', 'fuck', 'boobs', 'pussy', 'dick'
];

function normalizeForFilter(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '') // remove Arabic diacritics & tatweel
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/(.)\1{2,}/g, '$1$1')
    .replace(/[._\-*\/]+/g, '');
}

function isExplicitContent(text) {
  if (!text) return false;
  const raw = ' ' + String(text).toLowerCase() + ' ';
  const norm = ' ' + normalizeForFilter(text) + ' ';
  for (const term of BLOCKED_TERMS) {
    const nt = normalizeForFilter(term).trim();
    if (!nt) continue;
    if (nt.length <= 3) {
      if (norm.includes(' ' + nt + ' ') || raw.includes(' ' + nt + ' ')) return true;
    } else if (norm.includes(nt) || raw.includes(term.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function checkContentOrStrike(res, me, text) {
  if (!isExplicitContent(text)) return true;
  me.violations = (me.violations || 0) + 1;
  if (me.violations >= 3 && !me.isAdmin) {
    me.kicked = true;
    if (Array.isArray(me.tokens)) for (const tk of me.tokens) tokens.delete(tk);
    me.tokens = [];
    if (me.token) tokens.delete(me.token);
    me.token = '';
    saveStore();
    sendErr(res, 403, 'تم حظرك تلقائياً بسبب تكرار نشر محتوى مخالف لسياسة الأمان.');
    return false;
  }
  saveStore();
  sendErr(res, 400, `تم حظر المحتوى لمخالفته سياسة الأمان (تحذير ${me.violations}/3).`);
  return false;
}

function safeEqualHex(a, b) {
  try {
    const ba = Buffer.from(String(a || ''), 'utf8');
    const bb = Buffer.from(String(b || ''), 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  } catch (_) {
    return false;
  }
}

function checkRateLimit(k) {
  const rec = authFails.get(k);
  if (!rec) return true;
  if (Date.now() > rec.resetAt) { authFails.delete(k); return true; }
  return rec.count < 5;
}

function recordAuthFail(k) {
  const now = Date.now();
  const rec = authFails.get(k);
  if (!rec || now > rec.resetAt) authFails.set(k, { count: 1, resetAt: now + 5 * 60 * 1000 });
  else rec.count++;
}

function attachToken(u, tok) {
  if (!Array.isArray(u.tokens)) u.tokens = u.token ? [u.token] : [];
  if (!u.tokens.includes(tok)) u.tokens.push(tok);
  while (u.tokens.length > 5) {
    const old = u.tokens.shift();
    tokens.delete(old);
  }
  u.token = tok;
  tokens.set(tok, u);
}

process.on('uncaughtException', (err) => console.error('uncaughtException:', err && err.message));
process.on('unhandledRejection', (err) => console.error('unhandledRejection:', err && err.message));
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    try { saveStore(); } catch (_) {}
    process.exit(0);
  });
}
const calls = [];
const rtcSignals = new Map();
let nextCallId = 1;
let nextSigId = 1;

function pruneCalls() {
  const cutoff = Date.now() - 120000;
  for (let i = calls.length - 1; i >= 0; i--) {
    if (calls[i].time < cutoff || calls[i].status === 'ended' || calls[i].status === 'rejected') {
      if (calls[i].time < cutoff - 60000) calls.splice(i, 1);
    }
  }
  for (const [rm, arr] of rtcSignals.entries()) {
    const kept = arr.filter(x => Date.now() - x.time < 180000);
    if (kept.length) rtcSignals.set(rm, kept);
    else rtcSignals.delete(rm);
  }
}

const CALL_HTML = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"/>
<title>مكالمة ارسل</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0;font-family:system-ui,-apple-system,sans-serif}
  body{background:#0b1220;color:#f8fafc;height:100vh;display:flex;flex-direction:column;overflow:hidden}
  #stage{position:relative;flex:1;display:flex;align-items:center;justify-content:center;background:#0f172a}
  #remote{width:100%;height:100%;object-fit:cover;background:#0f172a}
  #local{position:absolute;top:14px;left:14px;width:110px;height:155px;object-fit:cover;border-radius:14px;border:2px solid #14b8a6;background:#1e293b;transform:scaleX(-1)}
  #info{position:absolute;top:16px;right:16px;background:rgba(15,23,42,.78);padding:8px 14px;border-radius:20px;font-size:13px;border:1px solid rgba(255,255,255,.12)}
  #avatarBox{position:absolute;display:none;flex-direction:column;align-items:center;gap:10px}
  #avatarBox .circle{width:96px;height:96px;border-radius:50%;background:#0f766e;display:flex;align-items:center;justify-content:center;font-size:40px;box-shadow:0 0 0 12px rgba(20,184,166,.18)}
  #bar{padding:14px 12px 20px;background:#0b1220;display:flex;justify-content:center;gap:12px;border-top:1px solid #1e293b}
  button{border:none;border-radius:999px;padding:12px 16px;font-size:15px;color:#fff;background:#1e293b;cursor:pointer;min-width:54px}
  button.off{background:#475569;opacity:.8}
  button.end{background:#dc2626;padding:12px 22px;font-weight:700}
</style>
</head>
<body>
<div id="stage">
  <video id="remote" autoplay playsinline></video>
  <video id="local" autoplay playsinline muted></video>
  <div id="avatarBox"><div class="circle">📞</div><div id="peerName" style="font-size:18px;font-weight:700"></div><div id="audioStatus" style="font-size:13px;color:#94a3b8">جارٍ الاتصال...</div></div>
  <div id="info"><span id="status">جارٍ تهيئة المكالمة...</span></div>
</div>
<div id="bar">
  <button id="btnMic" title="الميكروفون">🎤</button>
  <button id="btnCam" title="الكاميرا">🎥</button>
  <button id="btnFlip" title="قلب الكاميرا">🔄</button>
  <button id="btnEnd" class="end">إنهاء</button>
</div>
<script>
const qs = new URLSearchParams(location.search);
const token = qs.get('token') || '';
const room = qs.get('room') || 'default';
const callType = qs.get('type') === 'audio' ? 'audio' : 'video';
const peer = qs.get('peer') || 'مستخدم';
const isInit = qs.get('init') === '1';

const statusEl = document.getElementById('status');
const audioStatusEl = document.getElementById('audioStatus');
const remoteV = document.getElementById('remote');
const localV = document.getElementById('local');
const avatarBox = document.getElementById('avatarBox');
document.getElementById('peerName').textContent = peer;
if (callType === 'audio') {
  avatarBox.style.display = 'flex';
  localV.style.display = 'none';
  document.getElementById('btnCam').style.display = 'none';
  document.getElementById('btnFlip').style.display = 'none';
}

let pc = null, localStream = null, since = 0, facing = 'user', micOn = true, camOn = callType === 'video';
let stopped = false, offerSent = false, callTimer = null, callSecs = 0;
function startTimer(){ if(callTimer) return; callTimer = setInterval(()=>{ callSecs++; const m=String(Math.floor(callSecs/60)).padStart(2,'0'), s=String(callSecs%60).padStart(2,'0'); setStatus('متصل الآن ' + m + ':' + s); }, 1000); }

function setStatus(s){ statusEl.textContent = s; audioStatusEl.textContent = s; }

async function postSig(obj){
  const body = new URLSearchParams({ token, room, data: JSON.stringify(obj) });
  await fetch('/rtc_send', { method:'POST', body });
}

async function start(){
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: callType === 'video' ? { facingMode: facing } : false
    });
    localV.srcObject = localStream;
  } catch (e) {
    setStatus('اسمح بصلاحية المايك/الكاميرا');
    return;
  }
  pc = new RTCPeerConnection({
    iceServers: __ERSIL_ICE_SERVERS__
  });
  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
  pc.ontrack = (ev) => {
    if (remoteV.srcObject !== ev.streams[0]) {
      remoteV.srcObject = ev.streams[0];
      startTimer();
    }
  };
  pc.onicecandidate = (ev) => {
    if (ev.candidate) postSig({ kind: 'ice', candidate: ev.candidate });
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') startTimer();
    if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') setStatus('انقطع الاتصال، جارٍ المحاولة...');
  };

  if (isInit && !offerSent) {
    offerSent = true;
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await postSig({ kind: 'offer', sdp: offer });
    setStatus('يرن عند الطرف الآخر...');
  } else {
    setStatus('جارٍ الربط...');
    await postSig({ kind: 'ready' });
  }
  poll();
}

async function poll(){
  if (stopped) return;
  try {
    const r = await fetch('/rtc_poll?token=' + encodeURIComponent(token) + '&room=' + encodeURIComponent(room) + '&since=' + since);
    if (r.ok) {
      const j = await r.json();
      for (const s of (j.signals || [])) {
        since = Math.max(since, s.id);
        const d = JSON.parse(s.data);
        if (d.kind === 'ready' && isInit) {
          const offer = await pc.createOffer({ iceRestart: false });
          await pc.setLocalDescription(offer);
          await postSig({ kind: 'offer', sdp: offer });
        } else if (d.kind === 'offer' && !isInit) {
          await pc.setRemoteDescription(new RTCSessionDescription(d.sdp));
          const ans = await pc.createAnswer();
          await pc.setLocalDescription(ans);
          await postSig({ kind: 'answer', sdp: ans });
          setStatus('تم قبول المكالمة...');
        } else if (d.kind === 'answer' && isInit) {
          await pc.setRemoteDescription(new RTCSessionDescription(d.sdp));
        } else if (d.kind === 'ice' && d.candidate) {
          try { await pc.addIceCandidate(new RTCIceCandidate(d.candidate)); } catch(_){}
        } else if (d.kind === 'bye') {
          setStatus('تم إنهاء المكالمة');
          cleanup();
          return;
        }
      }
    }
  } catch(_){}
  setTimeout(poll, 900);
}

function cleanup(){
  stopped = true;
  if (localStream) localStream.getTracks().forEach(t => t.stop());
  if (callTimer) { clearInterval(callTimer); callTimer = null; }
  if (pc) pc.close();
}

document.getElementById('btnMic').onclick = () => {
  micOn = !micOn;
  if (localStream) localStream.getAudioTracks().forEach(t => t.enabled = micOn);
  document.getElementById('btnMic').classList.toggle('off', !micOn);
  document.getElementById('btnMic').textContent = micOn ? '🎤' : '🔇';
};
document.getElementById('btnCam').onclick = () => {
  camOn = !camOn;
  if (localStream) localStream.getVideoTracks().forEach(t => t.enabled = camOn);
  document.getElementById('btnCam').classList.toggle('off', !camOn);
  document.getElementById('btnCam').textContent = camOn ? '🎥' : '🚫';
};
document.getElementById('btnFlip').onclick = async () => {
  if (!localStream || callType !== 'video') return;
  facing = facing === 'user' ? 'environment' : 'user';
  try {
    const ns = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing }, audio: false });
    const newTrack = ns.getVideoTracks()[0];
    const sender = pc.getSenders().find(s => s.track && s.track.kind === 'video');
    if (sender) await sender.replaceTrack(newTrack);
    localStream.getVideoTracks().forEach(t => { t.stop(); localStream.removeTrack(t); });
    localStream.addTrack(newTrack);
    localV.srcObject = localStream;
  } catch(_){}
};
document.getElementById('btnEnd').onclick = async () => {
  try { await postSig({ kind: 'bye' }); } catch(_){}
  cleanup();
  setStatus('تم إنهاء المكالمة');
};

start();
</script>
</body>
</html>`;  // token -> user
let items = [];
let stories = [];
const DEFAULT_ROOMS = [
  { name: 'general', label: '#العامة', pin: '', creator: 'system' },
  { name: 'videos', label: '#فيديو', pin: '', creator: 'system' },
  { name: 'news', label: '#أخبار', pin: '', creator: 'system' },
  { name: 'study', label: '#دراسة', pin: '', creator: 'system' },
];
let customRooms = [];

function allRoomsList() {
  return [...DEFAULT_ROOMS, ...customRooms].map(r => ({
    name: r.name,
    label: r.label,
    hasPin: !!r.pin,
    creator: r.creator || 'system',
    isDefault: r.creator === 'system',
  }));
}

function pruneExpiredItems() {
  const now = Date.now();
  let changed = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.expiresAt && it.expiresAt > 0 && now >= it.expiresAt) {
      if (it.fileId) {
        try { fs.unlinkSync(path.join(DATA_DIR, it.fileId)); } catch (_) {}
      }
      items.splice(i, 1);
      changed = true;
    }
  }
  if (changed) saveStore();
}
setInterval(pruneExpiredItems, 30000);

function firePushWebhook(toUser, title, body, kind, extra) {
  if (!FCM_WEBHOOK_URL || typeof fetch !== 'function') return;
  const targets = [];
  if (toUser) {
    const u = users.get(keyOf(toUser));
    if (u && u.fcmToken) targets.push({ user: u.name, token: u.fcmToken });
  } else {
    for (const u of users.values()) {
      if (u.fcmToken && !u.kicked) targets.push({ user: u.name, token: u.fcmToken });
    }
  }
  if (!targets.length) return;
  fetch(FCM_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app: 'Ersil', kind, title, body, targets, extra: extra || {} })
  }).catch(() => {});
}
let nextId = 1;
let nextErsilId = 1001;
function makeDefaultHandle(name, eid) {
  const cleaned = String(name || '').toLowerCase().replace(/[^a-z0-9_]/g, '');
  return cleaned.length >= 3 ? cleaned : ('user' + eid);
}
function ensureUserIds(u) {
  if (!u.ersilId || u.ersilId < 1000) u.ersilId = nextErsilId++;
  if (u.ersilId >= nextErsilId) nextErsilId = u.ersilId + 1;
  if (!u.handle) u.handle = makeDefaultHandle(u.name, u.ersilId);
}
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
  const kept = [];
  for (const st of stories) {
    if (st.time >= cutoff) {
      kept.push(st);
    } else if (st.fileId) {
      try { fs.unlinkSync(path.join(DATA_DIR, st.fileId)); } catch (_) {}
    }
  }
  stories = kept;
}

function saveStore() {
  pruneStories();
  const tmp = `${STORE_FILE}.tmp`;
  const payload = {
    nextId,
    nextErsilId,
    groupPin,
    users: Array.from(users.values()).map((u) => ({
      name: u.name,
      passHash: u.passHash,
      passSalt: u.passSalt,
      token: u.token || '',
      tokens: Array.isArray(u.tokens) ? u.tokens : (u.token ? [u.token] : []),
      bio: encField(u.bio || ''),
      ersilId: u.ersilId || 0,
      handle: u.handle || '',
      avatar: u.avatar || '👤',
      statusText: u.statusText || 'متاح',
      fcmToken: u.fcmToken || '',
      seen: u.seen || 0,
      isAdmin: !!u.isAdmin,
      kicked: !!u.kicked,
      violations: u.violations || 0,
      following: Array.from(u.following),
      blocked: Array.from(u.blocked || []),
    })),
    items: items.map((it) => ({
      id: it.id,
      views: it.views || 0,
      from: it.from,
      to: it.to || '',
      text: encField(it.text || ''),
      fileId: it.fileId || '',
      fileName: it.fileName || '',
      mime: it.mime || '',
      size: it.size || 0,
      time: it.time,
      isPost: !!it.isPost,
      pinned: !!it.pinned,
      edited: !!it.edited,
      room: it.room || 'general',
    expiresAt: it.expiresAt || 0,
      expiresAt: it.expiresAt || 0,
      replyTo: it.replyTo || '',
      pollOptions: it.pollOptions || [],
      pollVotes: it.pollVotes || {},
      replyText: encField(it.replyText || ''),
      likes: Array.from(it.likes),
      seenBy: Array.from(it.seenBy),
      comments: it.comments || [],
      reactions: reactionsRaw(it),
    })),
    stories,
    customRooms,
  };
  fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
  fs.renameSync(tmp, STORE_FILE);
  scheduleCloudSave(payload);
}

function applyStoreRaw(raw) {
  if (!raw || typeof raw !== 'object') return;
  users.clear(); tokens.clear(); items.length = 0; stories.length = 0;
    nextId = Math.max(1, raw.nextId || 1);
    nextErsilId = Math.max(1001, raw.nextErsilId || 1001);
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
        bio: decField(uo.bio || ''),
        ersilId: uo.ersilId || 0,
        handle: uo.handle || '',
        avatar: uo.avatar || '👤',
        statusText: uo.statusText || 'متاح',
        fcmToken: uo.fcmToken || '',
        seen: uo.seen || 0,
        typingAt: 0,
        isAdmin: !!uo.isAdmin,
        kicked: !!uo.kicked,
        violations: uo.violations || 0,
        following: new Set((uo.following || []).map(keyOf).filter(Boolean)),
        blocked: new Set((uo.blocked || []).map(keyOf).filter(Boolean)),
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
        text: decField(io.text || ''),
        fileId: io.fileId || '',
        fileName: io.fileName || '',
        mime: io.mime || '',
        size: io.size || 0,
        time: io.time || Date.now(),
        isPost: !!io.isPost,
        pinned: !!io.pinned,
        edited: !!io.edited,
        room: io.room || 'general',
        expiresAt: io.expiresAt || 0,
        replyTo: io.replyTo || '',
        pollOptions: Array.isArray(io.pollOptions) ? io.pollOptions : [],
        pollVotes: (io.pollVotes && typeof io.pollVotes === 'object') ? io.pollVotes : {},
        replyText: decField(io.replyText || ''),
        likes: new Set((io.likes || []).map(keyOf).filter(Boolean)),
        seenBy: new Set((io.seenBy || []).map(keyOf).filter(Boolean)),
        comments: Array.isArray(io.comments) ? io.comments : [],
        reactions: rx,
      };
      items.push(it);
      if (it.id >= nextId) nextId = it.id + 1;
    }
    stories = Array.isArray(raw.stories) ? raw.stories : [];
    customRooms = Array.isArray(raw.customRooms) ? raw.customRooms : [];
    pruneStories();
}

function loadStore() {
  if (!fs.existsSync(STORE_FILE)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    applyStoreRaw(raw);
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
    room: it.room || 'general',
    replyTo: it.replyTo || '',
    replyText: it.replyText || '',
    fromAvatar: (users.get(keyOf(it.from)) || {}).avatar || '👤',
    pollOptions: it.pollOptions || [],
    pollCounts: (it.pollOptions || []).map((_, idx) => Object.values(it.pollVotes || {}).filter((v) => v === idx).length),
    pollTotal: Object.keys(it.pollVotes || {}).length,
    myVote: Object.prototype.hasOwnProperty.call(it.pollVotes || {}, keyOf(me.name)) ? it.pollVotes[keyOf(me.name)] : -1,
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
    room: 'general',
    replyTo: '',
    pollOptions: [],
    pollVotes: {},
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

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const uri = parsedUrl.pathname;
    const p = {};
    for (const [k, v] of parsedUrl.searchParams.entries()) p[k] = v;

    if (uri === '/' || uri === '/health') {
      return sendJson(res, {
        ok: true,
        app: 'Ersil',
        version: '19.0',
        encryption: 'AES-256-GCM',
        moderationEnabled: true,
        uptimeSec: Math.floor(process.uptime()),
        roomsCount: customRooms.length + 4,
        users: users.size,
        dbMode: hasSupabase() ? 'supabase' : 'local',
        turnEnabled: !!TURN_URL,
        fcmEnabled: !!FCM_WEBHOOK_URL
      });
    }

    if (uri === '/call') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(CALL_HTML.replace('__ERSIL_ICE_SERVERS__', JSON.stringify(buildIceServers())));
    }

    // رفع الملفات يُبث مباشرة للقرص قبل قراءة form body
    if (uri === '/upload' && req.method === 'POST') {
      const me = tokens.get(clean(p.token));
      if (!me || me.kicked) return sendErr(res, 401, 'سجّل الدخول أولاً');
      me.seen = Date.now();
      const id = crypto.randomUUID().replace(/-/g, '');
      const dst = path.join(DATA_DIR, id);
      const size = await saveMultipartFile(req, dst);
      if (p.kind === 'story') {
        pruneStories();
        stories.push({
          id: nextId++,
          from: me.name,
          text: clean(p.text).slice(0, 280),
          fileId: id,
          fileName: safeFileName(p.name),
          mime: clean(p.mime) || 'image/jpeg',
          size,
          bg: clean(p.bg) || '',
          views: [],
          time: Date.now()
        });
        saveStore();
        return sendJson(res, { ok: true, fileId: id });
      }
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
      const rlKey = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'ip') + '|' + keyOf(name);
      if (!checkRateLimit(rlKey)) return sendErr(res, 429, 'محاولات دخول كثيرة، انتظر 5 دقائق ثم أعد المحاولة');
      let u = users.get(keyOf(name));
      if (u && u.kicked) return sendErr(res, 403, 'تم طردك من المجموعة');
      if (groupPin && groupPin !== pin) { recordAuthFail(rlKey); return sendErr(res, 403, 'رمز المجموعة (PIN) غير صحيح'); }
      if (!u) {
        if (pass.length < 4) return sendErr(res, 400, 'كلمة السر يجب أن تكون 4 أحرف على الأقل');
        const salt = makeSalt();
        u = {
          name,
          passSalt: salt,
          passHash: hashPass(pass, salt),
          token: '',
          tokens: [],
          bio: '',
          ersilId: 0,
          handle: '',
          avatar: '👤',
          statusText: 'متاح',
          seen: Date.now(),
          typingAt: 0,
          isAdmin: users.size === 0,
          kicked: false,
          following: new Set(),
          blocked: new Set(),
        };
        users.set(keyOf(name), u);
      } else if (!safeEqualHex(u.passHash, hashPass(pass, u.passSalt))) {
        recordAuthFail(rlKey);
        return sendErr(res, 403, 'كلمة السر خاطئة');
      }
      ensureUserIds(u);
      authFails.delete(rlKey);
      const newTok = crypto.randomUUID();
      attachToken(u, newTok);
      u.seen = Date.now();
      saveStore();
      return sendJson(res, { token: newTok, name: u.name, ersilId: u.ersilId, handle: u.handle, avatar: u.avatar || '👤', statusText: u.statusText || 'متاح', isAdmin: u.isAdmin, hasPin: !!groupPin });
    }

    const me = tokens.get(clean(p.token));
    if (!me || me.kicked) return sendErr(res, 401, 'سجّل الدخول أولاً');
    me.seen = Date.now();

    if (uri.startsWith('/file/')) {
      return serveFile(req, res, uri.slice(6), p.dl === '1');
    }

    switch (uri) {
      case '/handle': {
        ensureUserIds(me);
        const h = clean(p.handle).toLowerCase().replace(/^@+/, '').replace(/[^a-z0-9_]/g, '');
        if (h.length < 3 || h.length > 20) return sendErr(res, 400, 'المعرف يجب أن يكون 3-20 حرفاً إنجليزياً أو أرقاماً');
        if (!checkContentOrStrike(res, me, h)) return;
        for (const u of users.values()) {
          if (u !== me && (u.handle || '').toLowerCase() === h) return sendErr(res, 409, 'المعرف محجوز لمستخدم آخر');
        }
        me.handle = h;
        saveStore();
        return sendJson(res, { ok: true, handle: me.handle, ersilId: me.ersilId });
      }
      case '/find_user': {
        const q = clean(p.q).toLowerCase().replace(/^[@#]+/, '');
        if (!q) return sendErr(res, 400, 'أدخل الاسم أو @المعرف أو #الرقم');
        const matches = [];
        for (const x of users.values()) {
          ensureUserIds(x);
          if (
            String(x.ersilId) === q ||
            (x.handle || '').toLowerCase().includes(q) ||
            (x.name || '').toLowerCase().includes(q)
          ) {
            matches.push({ name: x.name, ersilId: x.ersilId, handle: x.handle, avatar: x.avatar || '👤', statusText: x.statusText || 'متاح', online: !x.kicked && Date.now() - x.seen < 25000 });
          }
        }
        return sendJson(res, { users: matches });
      }
      case '/users': {
        const now = Date.now();
        const arr = [];
        for (const x of users.values()) {
          if (x === me) continue;
          arr.push({
            name: x.name,
            ersilId: (ensureUserIds(x), x.ersilId),
            handle: x.handle,
            avatar: x.avatar || '👤',
            statusText: x.statusText || 'متاح',
            online: !x.kicked && now - x.seen < 25000,
            lastSeen: x.seen || 0,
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
          avatar: t.avatar || '👤',
          statusText: t.statusText || 'متاح',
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
      case '/avatar': {
        const av = clean(p.avatar);
        me.avatar = (av && av.length <= 8) ? av : '👤';
        saveStore();
        return sendJson(res, { avatar: me.avatar });
      }
      case '/status': {
        if (!checkContentOrStrike(res, me, clean(p.status))) return;
        me.statusText = clean(p.status).slice(0, 24) || 'متاح';
        saveStore();
        return sendJson(res, { status: me.statusText });
      }
      case '/poll_create': {
        if (!checkContentOrStrike(res, me, clean(p.question) + ' ' + clean(p.options))) return;
        const q = clean(p.question);
        const opts = clean(p.options).split('|').map(clean).filter(Boolean).slice(0, 4);
        if (!q || opts.length < 2) return sendErr(res, 400, 'أدخل السؤال وخيارين على الأقل');
        const it = addItem(me.name, '', q, '', '', '', 0, true);
        it.pollOptions = opts;
        saveStore();
        return sendJson(res, itemJson(it, me));
      }
      case '/vote': {
        const it = items.find((x) => x.id === toInt(p.id));
        const choice = toInt(p.choice);
        if (!it || !it.pollOptions || !it.pollOptions.length) return sendErr(res, 404, 'الاستطلاع غير موجود');
        if (choice < 0 || choice >= it.pollOptions.length) return sendErr(res, 400, 'خيار غير صالح');
        it.pollVotes[keyOf(me.name)] = choice;
        saveStore();
        return sendJson(res, itemJson(it, me));
      }
      case '/bio': {
        if (!checkContentOrStrike(res, me, clean(p.bio))) return;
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
        if (!checkContentOrStrike(res, me, t)) return;
        const to = resolveTo(p.to);
        if (to === null) return sendErr(res, 404, 'المستخدم غير موجود');
        me.typingAt = 0;
        const it = addItem(me.name, to, t, '', '', '', 0, false);
        it.room = clean(p.room) || 'general';
        const ttlSec = toInt(p.ttl);
        if (ttlSec > 0) it.expiresAt = Date.now() + Math.min(ttlSec, 604800) * 1000;
        if (to && keyOf(to) !== keyOf(me.name)) firePushWebhook(to, me.name, t, 'message', { room: it.room });
        it.replyTo = clean(p.replyTo);
        it.replyText = clean(p.replyText).slice(0, 140);
        saveStore();
        return sendJson(res, { ok: true });
      }
      case '/typing': {
        me.typingAt = Date.now();
        return sendJson(res, { ok: true });
      }
      case '/fcm_token': {
        me.fcmToken = clean(p.fcmToken);
        saveStore();
        return sendJson(res, { ok: true, fcmEnabled: !!FCM_WEBHOOK_URL });
      }
      case '/call_start': {
        pruneCalls();
        const to = clean(p.to);
        const type = p.type === 'audio' ? 'audio' : 'video';
        const room = 'ersil_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
        const c = { id: nextCallId++, from: me.name, to, type, room, status: 'ringing', time: Date.now() };
        calls.push(c);
        firePushWebhook(to, me.name, type === 'audio' ? 'مكالمة صوتية واردة' : 'مكالمة فيديو واردة', 'call', { callId: c.id, room: c.room, type });
        return sendJson(res, c);
      }
      case '/call_answer': {
        const id = toInt(p.id);
        const action = clean(p.action);
        const c = calls.find(x => x.id === id);
        if (c) {
          if (action === 'accept') c.status = 'active';
          else if (action === 'reject') c.status = 'rejected';
          else c.status = 'ended';
        }
        return sendJson(res, { ok: true });
      }
      case '/rtc_send': {
        pruneCalls();
        const room = clean(p.room);
        const data = p.data == null ? '' : String(p.data);
        if (!room || !data) return sendErr(res, 400, 'بيانات ناقصة');
        if (!rtcSignals.has(room)) rtcSignals.set(room, []);
        rtcSignals.get(room).push({ id: nextSigId++, from: me.name, data, time: Date.now() });
        return sendJson(res, { ok: true });
      }
      case '/rtc_poll': {
        pruneCalls();
        const room = clean(p.room);
        const since = toInt(p.since);
        const arr = rtcSignals.get(room) || [];
        const signals = arr.filter(x => x.id > since && x.from.toLowerCase() !== keyOf(me.name));
        return sendJson(res, { signals });
      }
      case '/logout': {
        const tok = clean(p.token);
        if (tok) {
          tokens.delete(tok);
          if (Array.isArray(me.tokens)) me.tokens = me.tokens.filter(x => x !== tok);
          if (me.token === tok) me.token = (me.tokens && me.tokens[0]) || '';
          saveStore();
        }
        return sendJson(res, { ok: true });
      }
      case '/session_check': {
        ensureUserIds(me);
        return sendJson(res, { ok: true, name: me.name, ersilId: me.ersilId, handle: me.handle, avatar: me.avatar || '👤', statusText: me.statusText || 'متاح', isAdmin: !!me.isAdmin, hasPin: !!groupPin });
      }
      case '/change_pass': {
        const oldP = p.oldPass == null ? '' : String(p.oldPass);
        const newP = p.newPass == null ? '' : String(p.newPass);
        if (!oldP || !newP) return sendErr(res, 400, 'أدخل كلمة السر القديمة والجديدة');
        if (newP.length < 4) return sendErr(res, 400, 'كلمة السر الجديدة يجب أن تكون 4 أحرف على الأقل');
        if (!safeEqualHex(me.passHash, hashPass(oldP, me.passSalt))) return sendErr(res, 403, 'كلمة السر القديمة غير صحيحة');
        const newSalt = makeSalt();
        me.passSalt = newSalt;
        me.passHash = hashPass(newP, newSalt);
        // Revoke old tokens and issue fresh one
        if (Array.isArray(me.tokens)) for (const tk of me.tokens) tokens.delete(tk);
        me.tokens = [];
        const fresh = crypto.randomUUID();
        attachToken(me, fresh);
        saveStore();
        return sendJson(res, { ok: true, token: fresh });
      }
      case '/block': {
        const t = keyOf(p.user);
        if (!t || t === keyOf(me.name)) return sendErr(res, 400, 'مستخدم غير صالح');
        if (!me.blocked) me.blocked = new Set();
        if (clean(p.on) === '0') me.blocked.delete(t);
        else me.blocked.add(t);
        saveStore();
        return sendJson(res, { ok: true, blocked: Array.from(me.blocked) });
      }
      case '/blocked': {
        return sendJson(res, { blocked: Array.from(me.blocked || []) });
      }
      case '/rooms': {
        return sendJson(res, { rooms: allRoomsList() });
      }
      case '/room_create': {
        if (!checkContentOrStrike(res, me, clean(p.name) + ' ' + clean(p.label))) return;
        const rawName = clean(p.name).replace(/[^a-zA-Z0-9_\u0600-\u06FF-]/g, '').slice(0, 20);
        const label = clean(p.label).slice(0, 22) || ('#' + rawName);
        const pin = clean(p.pin).slice(0, 12);
        if (!rawName) return sendErr(res, 400, 'أدخل اسم الغرفة');
        const exists = [...DEFAULT_ROOMS, ...customRooms].some(r => keyOf(r.name) === keyOf(rawName));
        if (exists) return sendErr(res, 409, 'الغرفة موجودة مسبقاً');
        const nr = { name: rawName, label: label.startsWith('#') ? label : ('#' + label), pin, creator: me.name };
        customRooms.push(nr);
        saveStore();
        return sendJson(res, { ok: true, room: { name: nr.name, label: nr.label, hasPin: !!nr.pin, creator: nr.creator, isDefault: false }, rooms: allRoomsList() });
      }
      case '/room_delete': {
        const rn = keyOf(clean(p.name));
        const idx = customRooms.findIndex(r => keyOf(r.name) === rn);
        if (idx < 0) return sendErr(res, 404, 'الغرفة غير موجودة أو افتراضية');
        if (!me.isAdmin && keyOf(customRooms[idx].creator) !== keyOf(me.name)) return sendErr(res, 403, 'للمشرف أو منشئ الغرفة فقط');
        customRooms.splice(idx, 1);
        saveStore();
        return sendJson(res, { ok: true, rooms: allRoomsList() });
      }
      case '/room_join': {
        const rn = keyOf(clean(p.name));
        const pin = clean(p.pin);
        const rm = [...DEFAULT_ROOMS, ...customRooms].find(r => keyOf(r.name) === rn);
        if (!rm) return sendErr(res, 404, 'الغرفة غير موجودة');
        if (rm.pin && rm.pin !== pin) return sendErr(res, 403, 'رمز الغرفة غير صحيح');
        return sendJson(res, { ok: true, name: rm.name, label: rm.label });
      }
      case '/poll': {
        pruneExpiredItems();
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
          if (me.blocked && me.blocked.has(keyOf(it.from))) continue;
          if (it.pinned) pinned.push(itemJson(it, me));
          if (it.from.toLowerCase() !== myKey) it.seenBy.add(myKey);
          else if (it.seenBy.size > 0) seenIds.push(it.id);
          if (it.id > since) msgs.push(itemJson(it, me));
        }
        pruneCalls();
        let incomingCall = null;
        for (let i = calls.length - 1; i >= 0; i--) {
          const c = calls[i];
          if (c.status !== 'ringing' || now - c.time > 90000) continue;
          if (keyOf(c.from) === myKey) continue;
          if (!c.to || keyOf(c.to) === myKey) { incomingCall = c; break; }
        }
        return sendJson(res, { msgs, typing: typingUsers, seenIds, pinned, incomingCall });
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
        if (!checkContentOrStrike(res, me, clean(p.text))) return;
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
        if (!checkContentOrStrike(res, me, clean(p.text))) return;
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
        if (!checkContentOrStrike(res, me, t)) return;
        pruneStories();
        stories.push({
          id: nextId++,
          from: me.name,
          text: t,
          fileId: '',
          fileName: '',
          mime: '',
          size: 0,
          bg: clean(p.bg) || '#0F766E',
          views: [],
          time: Date.now()
        });
        saveStore();
        return sendJson(res, { ok: true });
      }
      case '/story_view': {
        const sid = toInt(p.id);
        const st = stories.find(x => x.id === sid);
        if (st) {
          if (!Array.isArray(st.views)) st.views = [];
          const mk = keyOf(me.name);
          if (keyOf(st.from) !== mk && !st.views.includes(mk)) {
            st.views.push(mk);
            saveStore();
          }
          return sendJson(res, { ok: true, viewsCount: st.views.length });
        }
        return sendJson(res, { ok: true, viewsCount: 0 });
      }
      case '/stories': {
        pruneStories();
        const out = stories.slice().reverse().map(st => ({
          id: st.id || 0,
          from: st.from,
          text: st.text || '',
          fileId: st.fileId || '',
          fileName: st.fileName || '',
          mime: st.mime || '',
          bg: st.bg || '#0F766E',
          viewsCount: Array.isArray(st.views) ? st.views.length : 0,
          viewers: Array.isArray(st.views) ? st.views : [],
          time: st.time || 0
        }));
        return sendJson(res, { stories: out });
      }
      case '/admin/clear_room': {
        if (!me.isAdmin) return sendErr(res, 403, 'للمضيف فقط');
        const rm = clean(p.room) || 'general';
        let removed = 0;
        for (let i = items.length - 1; i >= 0; i--) {
          if (!items[i].isPost && (items[i].room || 'general') === rm) {
            if (items[i].fileId) {
              try { fs.unlinkSync(path.join(DATA_DIR, items[i].fileId)); } catch (_) {}
            }
            items.splice(i, 1);
            removed++;
          }
        }
        saveStore();
        return sendJson(res, { ok: true, removed });
      }
      case '/report': {
        const rid = toInt(p.id);
        const reason = clean(p.reason).slice(0, 120) || 'محتوى غير لائق';
        reports.push({ id: rid, by: me.name, reason, time: Date.now() });
        if (reports.length > 200) reports.shift();
        return sendJson(res, { ok: true });
      }
      case '/admin/reports': {
        if (!me.isAdmin) return sendErr(res, 403, 'للمضيف فقط');
        return sendJson(res, { reports: reports.slice().reverse() });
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

loadCloudStore().finally(() => server.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Ersil Server v10.0 listening on http://0.0.0.0:${PORT} (data: ${DATA_DIR})`);
}));
