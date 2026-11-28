'use strict';
/* tgself — веб-клиент. Без сборки и зависимостей. */

const $ = (s, r = document) => r.querySelector(s);
const CHUNK = 8 * 1024 * 1024;
const Android = window.Android || null;

const S = {
  me: null,
  serverName: 'tgself',
  chats: [],
  chatId: null,
  msgs: new Map(),        // chatId -> массив сообщений
  hasMore: new Map(),     // chatId -> есть ли ещё старые
  uploads: [],            // активные загрузки
  ws: null,
  wsOk: false,
};

/* ------------------------------------------------------------ утилиты */

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function linkify(text) {
  return esc(text).replace(/\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g,
    u => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`);
}
function fmtSize(n) {
  if (n < 1024) return n + ' Б';
  const u = ['КБ', 'МБ', 'ГБ', 'ТБ'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return n.toFixed(n < 10 ? 1 : 0) + ' ' + u[i];
}
const pad = n => String(n).padStart(2, '0');
function fmtTime(ts) { const d = new Date(ts * 1000); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
function fmtDay(ts) {
  const d = new Date(ts * 1000), t = new Date();
  const y = new Date(); y.setDate(t.getDate() - 1);
  if (d.toDateString() === t.toDateString()) return 'Сегодня';
  if (d.toDateString() === y.toDateString()) return 'Вчера';
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: d.getFullYear() === t.getFullYear() ? undefined : 'numeric' });
}
function fmtListTime(ts) {
  const d = new Date(ts * 1000), t = new Date();
  if (d.toDateString() === t.toDateString()) return fmtTime(ts);
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
}
function fmtAgo(ts) {
  const s = Date.now() / 1000 - ts;
  if (s < 90) return 'только что';
  if (s < 3600) return Math.round(s / 60) + ' мин назад';
  if (s < 86400) return Math.round(s / 3600) + ' ч назад';
  return new Date(ts * 1000).toLocaleDateString('ru-RU');
}
function colorFor(id) {
  const c = ['#e17076', '#7bc862', '#65aadd', '#a695e7', '#ee7aae', '#6ec9cb', '#faa774', '#5a8fd6'];
  return c[id % c.length];
}
function fileUrl(f, dl) { return `/api/files/${f.id}/${encodeURIComponent(f.name)}${dl ? '?dl=1' : ''}`; }
function guessDeviceName() {
  const ua = navigator.userAgent;
  if (Android) return 'Телефон';
  const os = /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /Android/.test(ua) ? 'Android' : /Linux/.test(ua) ? 'Linux' : /iPhone|iPad/.test(ua) ? 'iOS' : '';
  const br = /Firefox\//.test(ua) ? 'Firefox' : /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Браузер';
  return os ? `${br} на ${os}` : br;
}
let toastTimer;
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 2600);
}
async function copyText(text) {
  try {
    if (Android && Android.copy) { Android.copy(text); }
    else if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); }
    else {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
    toast('Скопировано');
  } catch { toast('Не удалось скопировать'); }
}

function errText(data, status) {
  let d = data && (data.detail || data.error);
  if (Array.isArray(d)) d = d.map(x => x.msg || JSON.stringify(x)).join('; ');
  return (typeof d === 'string' && d) || ('Ошибка ' + status);
}
class ApiError extends Error {
  constructor(status, msg, data) { super(msg); this.status = status; this.data = data; }
}
async function api(method, path, body) {
  const opts = { method, headers: {}, credentials: 'same-origin' };
  if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  let r;
  try { r = await fetch(path, opts); }
  catch { throw new ApiError(0, 'Нет связи с сервером'); }
  let data = null;
  try { data = await r.json(); } catch { }
  if (r.status === 401 && path !== '/api/join') { showLogin(); throw new ApiError(401, 'Нужно подключить устройство'); }
  if (!r.ok) throw new ApiError(r.status, errText(data, r.status), data);
  return data;
}

/* ------------------------------------------------------------ вход */

function showLogin() {
  S.me = null;
  if (S.ws) { try { S.ws.close(); } catch { } }
  $('#main').classList.add('hidden');
  $('#login').classList.remove('hidden');
  $('#loginName').value ||= guessDeviceName();
}

$('#loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  $('#loginError').textContent = '';
  const btn = e.target.querySelector('button[type=submit]');
  btn.disabled = true;
  try {
    await api('POST', '/api/join', { code: $('#loginCode').value, name: $('#loginName').value });
    $('#loginCode').value = '';
    await start();
  } catch (err) {
    $('#loginError').textContent = err.message;
  } finally { btn.disabled = false; }
});

$('#loginCode').addEventListener('input', e => {
  let v = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (v.length > 4) v = v.slice(0, 4) + '-' + v.slice(4);
  e.target.value = v;
});

/* ------------------------------------------------------------ старт */

async function start() {
  let me;
  try { me = await api('GET', '/api/me'); }
  catch (e) { if (e.status !== 401) { setTimeout(start, 3000); } return; }
  S.me = me.device;
  S.serverName = me.server_name;
  document.body.classList.toggle('admin', S.me.is_admin);
  $('#serverName').textContent = S.serverName;
  $('#loginTitle').textContent = S.serverName;
  $('#login').classList.add('hidden');
  $('#main').classList.remove('hidden');
  await loadChats();
  connectWs();
  const want = Number(location.hash.slice(1)) || Number(localStorage.getItem('lastChat'));
  const wide = matchMedia('(min-width: 761px)').matches;
  if (want && S.chats.some(c => c.id === want) && (wide || location.hash)) openChat(want);
  else if (wide && S.chats.length) openChat(S.chats[0].id);
  checkAndroidShare();
}

/* ------------------------------------------------------------ чаты */

async function loadChats() {
  S.chats = await api('GET', '/api/chats');
  renderChats();
}
let chatsTimer;
function reloadChatsSoon() {
  clearTimeout(chatsTimer);
  chatsTimer = setTimeout(() => loadChats().catch(() => { }), 150);
}

function previewOf(m) {
  if (!m) return 'Нет сообщений';
  if (m.file) return (m.file.mime.startsWith('image/') ? '🖼 ' : m.file.mime.startsWith('video/') ? '🎬 ' : '📎 ') + (m.text || m.file.name);
  return m.text.split('\n')[0];
}

function renderChats() {
  const ul = $('#chatList');
  ul.innerHTML = S.chats.map(c => `
    <li class="chat-item ${c.id === S.chatId ? 'active' : ''}" data-chat="${c.id}">
      <div class="avatar" style="background:${colorFor(c.id)}">${esc((c.title.trim()[0] || '#').toUpperCase())}</div>
      <div class="chat-name">${esc(c.title)}${c.guests ? `<span class="guest-mark" title="В чате есть гостевые устройства">👥 ${c.guests}</span>` : ''}</div>
      <div class="chat-time">${c.last ? fmtListTime(c.last.created_at) : ''}</div>
      <div class="chat-preview">${esc(previewOf(c.last))}</div>
      ${c.unread && c.id !== S.chatId ? `<div class="badge">${c.unread}</div>` : '<div></div>'}
    </li>`).join('') || '<li class="muted" style="padding:16px">Чатов пока нет</li>';
  const total = S.chats.reduce((a, c) => a + (c.id === S.chatId ? 0 : c.unread), 0);
  document.title = (total ? `(${total}) ` : '') + S.serverName;
}

$('#chatList').addEventListener('click', e => {
  const li = e.target.closest('[data-chat]');
  if (li) openChat(Number(li.dataset.chat));
});

async function openChat(id) {
  const chat = S.chats.find(c => c.id === id);
  if (!chat) return;
  S.chatId = id;
  localStorage.setItem('lastChat', id);
  if (location.hash !== '#' + id) history.replaceState(null, '', '#' + id);
  document.body.classList.add('in-chat');
  $('#emptyChat').classList.add('hidden');
  for (const el of ['#chatBar', '#messages', '#composer']) $(el).classList.remove('hidden');
  autoGrow();
  $('#chatTitle').textContent = chat.title;
  $('#chatSub').textContent = '';
  chat.unread = 0;
  renderChats();
  if (!S.msgs.has(id)) {
    $('#messages').innerHTML = '<div class="load-more">Загрузка…</div>';
    try {
      const list = await api('GET', `/api/chats/${id}/messages?limit=60`);
      S.msgs.set(id, list);
      S.hasMore.set(id, list.length >= 60);
    } catch (e) { toast(e.message); return; }
  } else {
    await catchUp(id);
  }
  if (S.chatId !== id) return;
  renderMessages(true);
  autoGrow();
  updateChatSub();
  markRead();
  if (matchMedia('(min-width: 761px)').matches) $('#input').focus();
}

async function updateChatSub() {
  const id = S.chatId;
  try {
    const mem = await api('GET', `/api/chats/${id}/members`);
    if (S.chatId !== id) return;
    const guests = mem.filter(m => !m.is_admin).length;
    $('#chatSub').textContent = `${mem.length} устр.` + (guests ? ` · гостей: ${guests}` : '');
  } catch { }
}

function closeChat() {
  document.body.classList.remove('in-chat');
  history.replaceState(null, '', location.pathname);
  if (!matchMedia('(min-width: 761px)').matches) { S.chatId = null; renderChats(); }
}

/* догрузить пропущенное (после переподключения) */
async function catchUp(id) {
  const list = S.msgs.get(id);
  if (!list) return;
  const last = list.length ? list[list.length - 1].id : 0;
  try {
    const more = await api('GET', `/api/chats/${id}/messages?after=${last}&limit=200`);
    for (const m of more) addMessage(m, false);
  } catch { }
}

let readTimer;
function markRead() {
  clearTimeout(readTimer);
  readTimer = setTimeout(() => {
    const list = S.msgs.get(S.chatId);
    if (!list || !list.length || document.hidden) return;
    api('POST', `/api/chats/${S.chatId}/read`, { last_id: list[list.length - 1].id }).catch(() => { });
  }, 400);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && S.chatId) {
    markRead();
    const c = S.chats.find(c => c.id === S.chatId); if (c) c.unread = 0;
    renderChats();
  }
});

/* ------------------------------------------------------------ сообщения */

function fileHtml(m) {
  const f = m.file;
  const mime = f.mime || '';
  if (mime.startsWith('image/') && !mime.includes('svg')) {
    return `<img class="preview" src="${fileUrl(f)}" alt="${esc(f.name)}" loading="lazy" data-lightbox="${m.id}">`;
  }
  if (mime.startsWith('video/')) {
    return `<video src="${fileUrl(f)}" controls preload="metadata" playsinline></video>
      <a class="file" href="${fileUrl(f, 1)}" download="${esc(f.name)}"><div class="fsize">${esc(f.name)} · ${fmtSize(f.size)} · скачать</div></a>`;
  }
  if (mime.startsWith('audio/')) {
    return `<div class="fsize small">${esc(f.name)}</div><audio src="${fileUrl(f)}" controls preload="none"></audio>`;
  }
  return `<a class="file" href="${fileUrl(f, 1)}" download="${esc(f.name)}">
      <div class="ficon"><svg viewBox="0 0 24 24"><path d="M12 4v12M7 11l5 5 5-5M5 20h14"/></svg></div>
      <div><div class="fname">${esc(f.name)}</div><div class="fsize">${fmtSize(f.size)}</div></div></a>`;
}

function msgHtml(m, showFrom = true) {
  const own = m.device_id === S.me.id;
  return `<div class="msg ${own ? 'own' : ''}" data-id="${m.id}">
    ${!own && showFrom ? `<div class="from" style="color:${colorFor(m.device_id)}">${esc(m.device_name)}</div>` : ''}
    ${m.file ? fileHtml(m) : ''}
    ${m.text ? `<div class="text">${linkify(m.text)}</div>` : ''}
    <div class="meta">${fmtTime(m.created_at)}</div>
  </div>`;
}

function pendingHtml(u) {
  const pct = u.size ? Math.floor(u.sent / u.size * 100) : 100;
  const status = u.error ? `<span style="color:var(--danger)">${esc(u.error)}</span><button data-up="${u.key}" data-act="retry">Повторить</button>`
    : u.waiting ? 'нет связи, повтор…' : u.finishing ? 'завершение…' : `${fmtSize(u.sent)} из ${fmtSize(u.size)} · ${pct}%`;
  return `<div class="msg own pending" data-up="${u.key}">
    <div class="file"><div class="ficon"><svg viewBox="0 0 24 24"><path d="M12 20V8M7 13l5-5 5 5M5 4h14"/></svg></div>
    <div><div class="fname">${esc(u.name)}</div><div class="fsize">${status}</div></div></div>
    <div class="progress"><i style="width:${pct}%"></i></div>
    <div class="meta"><button data-up="${u.key}" data-act="cancel">Отменить</button></div>
  </div>`;
}

function renderMessages(toBottom) {
  const box = $('#messages');
  const list = S.msgs.get(S.chatId) || [];
  let html = '';
  if (S.hasMore.get(S.chatId)) html += '<div class="load-more" id="loadMore">Загрузка старых сообщений…</div>';
  let lastDay = '', lastFrom = null;
  for (const m of list) {
    const day = new Date(m.created_at * 1000).toDateString();
    if (day !== lastDay) { html += `<div class="day">${fmtDay(m.created_at)}</div>`; lastDay = day; lastFrom = null; }
    html += msgHtml(m, m.device_id !== lastFrom);
    lastFrom = m.device_id;
  }
  if (!list.length) html += '<div class="empty">Здесь пока пусто. Отправьте текст или перетащите файлы.</div>';
  for (const u of S.uploads) if (u.chatId === S.chatId) html += pendingHtml(u);
  const wasBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.innerHTML = html;
  if (toBottom || wasBottom) scrollBottom();
}
function scrollBottom() {
  const box = $('#messages');
  box.scrollTop = box.scrollHeight;
  // картинки догружаются — дотягиваем вниз
  box.querySelectorAll('img.preview').forEach(img => { if (!img.complete) img.addEventListener('load', () => { if (box.scrollHeight - box.scrollTop - box.clientHeight < 400) box.scrollTop = box.scrollHeight; }, { once: true }); });
}

function addMessage(m, render = true) {
  const list = S.msgs.get(m.chat_id);
  if (list && !list.some(x => x.id === m.id)) {
    list.push(m);
    list.sort((a, b) => a.id - b.id);
  }
  if (render && m.chat_id === S.chatId) { renderMessages(m.device_id === S.me.id); markRead(); }
}

let loadingOld = false;
$('#messages').addEventListener('scroll', async e => {
  const box = e.target;
  if (box.scrollTop > 200 || loadingOld || !S.hasMore.get(S.chatId)) return;
  const id = S.chatId;
  const list = S.msgs.get(id);
  if (!list || !list.length) return;
  loadingOld = true;
  try {
    const older = await api('GET', `/api/chats/${id}/messages?before=${list[0].id}&limit=60`);
    if (S.chatId !== id) return;
    S.hasMore.set(id, older.length >= 60);
    list.unshift(...older);
    const h = box.scrollHeight, t = box.scrollTop;
    renderMessages(false);
    box.scrollTop = box.scrollHeight - h + t;
  } catch { } finally { loadingOld = false; }
});

$('#messages').addEventListener('click', async e => {
  const img = e.target.closest('[data-lightbox]');
  if (img) { openLightbox(Number(img.dataset.lightbox)); return; }
  const act = e.target.closest('[data-act]');
  if (act) {
    const up = act.dataset.up;
    if (up) {
      const u = S.uploads.find(u => u.key === Number(up));
      if (!u) return;
      if (act.dataset.act === 'cancel') cancelUpload(u);
      if (act.dataset.act === 'retry') { u.error = null; runUpload(u); }
      return;
    }
  }
});

/* ------------------------------------------------------------ контекстное меню сообщения */

let ctxEl = null, ctxOpenedAt = 0;
function closeCtx() { if (ctxEl) { ctxEl.remove(); ctxEl = null; } }

const extraMsgs = new Map(); // сообщения из поиска, которых может не быть в загруженной ленте
function findMessage(id) {
  for (const list of S.msgs.values()) { const m = list.find(m => m.id === id); if (m) return m; }
  return extraMsgs.get(id) || null;
}

async function deleteMessage(m) {
  if (!confirm('Удалить сообщение' + (m.file ? ' и файл' : '') + '?')) return;
  try { await api('DELETE', `/api/messages/${m.id}`); removeMessage(m.chat_id, m.id); }
  catch (err) { toast(err.message); }
}

function openCtx(msgEl, x, y, target) {
  const m = findMessage(Number(msgEl.dataset.id));
  if (!m) return;
  closeCtx();
  const sel = String(getSelection() || '').trim();
  const selInside = sel && msgEl.contains(getSelection().anchorNode);
  const link = target && target.closest('.text a');
  const f = m.file;
  const viewable = f && /^(image|video|audio)\//.test(f.mime) && !f.mime.includes('svg') || (f && f.mime === 'application/pdf');
  const items = [];
  if (selInside) items.push(['Копировать выделенное', () => copyText(sel)]);
  if (m.text) items.push(['Копировать текст', () => copyText(m.text)]);
  if (link) items.push(['Открыть ссылку', () => window.open(link.href, '_blank', 'noopener')], ['Копировать ссылку', () => copyText(link.href)]);
  if (f && f.mime.startsWith('image/') && !f.mime.includes('svg')) items.push(['Открыть', () => openLightbox(m.id)]);
  else if (viewable && !Android) items.push(['Открыть в новой вкладке', () => window.open(fileUrl(f), '_blank', 'noopener')]);
  if (f) items.push(['Скачать', () => { const a = document.createElement('a'); a.href = fileUrl(f, 1); a.download = f.name; document.body.appendChild(a); a.click(); a.remove(); }]);
  if (f) items.push(['Копировать имя файла', () => copyText(f.name)]);
  if (m.device_id === S.me.id || S.me.is_admin) items.push(['Удалить', () => deleteMessage(m), 'danger']);

  const el = document.createElement('div');
  el.className = 'ctx';
  el.setAttribute('role', 'menu');
  items.forEach(([label, fn, cls], i) => {
    const b = document.createElement('button');
    b.textContent = label; b.setAttribute('role', 'menuitem');
    if (cls) b.className = cls;
    b.onclick = () => { closeCtx(); fn(); };
    el.appendChild(b);
  });
  document.body.appendChild(el);
  const r = el.getBoundingClientRect();
  el.style.left = Math.max(6, Math.min(x, innerWidth - r.width - 6)) + 'px';
  el.style.top = Math.max(6, Math.min(y, innerHeight - r.height - 6)) + 'px';
  ctxEl = el; ctxOpenedAt = Date.now();
  el.querySelector('button')?.focus({ preventScroll: true });
}

// ПКМ на компьютере, долгое нажатие на телефоне. Shift+ПКМ — обычное меню браузера.
document.addEventListener('contextmenu', e => {
  const msgEl = e.target.closest('.msg[data-id]');
  if (!msgEl || e.shiftKey) return;
  e.preventDefault();
  if (Date.now() - ctxOpenedAt < 600 && ctxEl) return;
  openCtx(msgEl, e.clientX, e.clientY, e.target);
});
let pressTimer = null, pressStart = null;
document.addEventListener('touchstart', e => {
  const msgEl = e.target.closest('.msg[data-id]');
  if (!msgEl || e.touches.length !== 1) return;
  const t = e.touches[0];
  pressStart = [t.clientX, t.clientY];
  pressTimer = setTimeout(() => { pressTimer = null; if (!ctxEl) openCtx(msgEl, t.clientX, t.clientY, e.target); }, 500);
}, { passive: true });
document.addEventListener('touchmove', e => {
  if (!pressTimer) return;
  const t = e.touches[0];
  if (Math.hypot(t.clientX - pressStart[0], t.clientY - pressStart[1]) > 10) { clearTimeout(pressTimer); pressTimer = null; }
}, { passive: true });
document.addEventListener('touchend', () => { clearTimeout(pressTimer); pressTimer = null; });
document.addEventListener('mousedown', e => { if (ctxEl && !ctxEl.contains(e.target)) closeCtx(); });
document.addEventListener('touchstart', e => { if (ctxEl && !ctxEl.contains(e.target) && Date.now() - ctxOpenedAt > 300) closeCtx(); }, { passive: true });
document.addEventListener('keydown', e => {
  if (!ctxEl) return;
  if (e.key === 'Escape') { e.stopImmediatePropagation(); closeCtx(); }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const bs = [...ctxEl.querySelectorAll('button')];
    const i = bs.indexOf(document.activeElement);
    bs[(i + (e.key === 'ArrowDown' ? 1 : bs.length - 1)) % bs.length].focus();
  }
}, true);
window.addEventListener('blur', closeCtx);
window.addEventListener('resize', closeCtx);
$('#messages').addEventListener('scroll', closeCtx, { passive: true });

function removeMessage(chatId, id) {
  const list = S.msgs.get(chatId);
  if (!list) return;
  const i = list.findIndex(m => m.id === id);
  if (i >= 0) list.splice(i, 1);
  if (chatId === S.chatId) renderMessages(false);
  reloadChatsSoon();
}

function openLightbox(id) {
  const m = (S.msgs.get(S.chatId) || []).find(m => m.id === id);
  if (!m) return;
  const lb = document.createElement('div');
  lb.className = 'lightbox';
  lb.innerHTML = `<div class="lb-bar"><a href="${fileUrl(m.file, 1)}" download="${esc(m.file.name)}">Скачать</a><button>Закрыть</button></div><img src="${fileUrl(m.file)}" alt="">`;
  lb.addEventListener('click', e => { if (!e.target.closest('a')) lb.remove(); });
  document.body.appendChild(lb);
}

/* ------------------------------------------------------------ отправка */

const input = $('#input');
function autoGrow() {
  if (!input.offsetParent) return; // поле скрыто — размер не посчитать, пересчитаем при открытии чата
  input.style.height = 'auto';
  const max = innerHeight * .4;
  input.style.height = Math.min(input.scrollHeight + 2, max) + 'px';
  input.style.overflowY = input.scrollHeight > max ? 'auto' : 'hidden';
}
input.addEventListener('input', autoGrow);
autoGrow();
input.addEventListener('keydown', e => {
  const mobile = matchMedia('(pointer: coarse)').matches;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !mobile) { e.preventDefault(); sendText(); }
});
$('#composer').addEventListener('submit', e => { e.preventDefault(); sendText(); input.focus(); });

async function sendText() {
  const text = input.value.trim();
  if (!text || !S.chatId) return;
  input.value = ''; autoGrow();
  try { addMessage(await api('POST', `/api/chats/${S.chatId}/messages`, { text })); reloadChatsSoon(); }
  catch (e) { input.value = text; autoGrow(); toast(e.message); }
}

function pastedName(f, i) {
  // скриншоты из буфера приходят как «image.png» — даём понятное имя
  if (!/^image\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name)) return f;
  const d = new Date();
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  const ext = f.name.split('.').pop();
  return new File([f], `Снимок ${stamp}${i ? ' (' + (i + 1) + ')' : ''}.${ext}`, { type: f.type, lastModified: f.lastModified });
}
document.addEventListener('paste', e => {
  if (!S.chatId || modalStack.length || $('#main').classList.contains('hidden')) return;
  const dt = e.clipboardData;
  if (!dt) return;
  const files = [...dt.items].filter(it => it.kind === 'file').map(it => it.getAsFile()).filter(Boolean);
  if (files.length) {
    e.preventDefault();
    files.forEach((f, i) => queueUpload(S.chatId, pastedName(f, i)));
    return;
  }
  // скопированные в файловом менеджере файлы браузер прочитать не может — подскажем
  const uris = dt.getData('text/uri-list') || '';
  if (/^file:\/\//m.test(uris)) {
    e.preventDefault();
    toast('Браузер не даёт вставить файлы из файлового менеджера. Перетащите их в окно или нажмите 📎');
    return;
  }
  // обычный текст вне поля ввода — вставляем в поле
  if (document.activeElement !== input && dt.getData('text/plain') && !e.target.closest('input, textarea')) {
    e.preventDefault();
    input.focus();
    input.setRangeText(dt.getData('text/plain'), input.selectionStart, input.selectionEnd, 'end');
    autoGrow();
  }
});

$('#fileInput').addEventListener('change', e => {
  [...e.target.files].forEach(f => queueUpload(S.chatId, f));
  e.target.value = '';
});

let dragDepth = 0;
const chatEl = $('#chat');
chatEl.addEventListener('dragenter', e => { if (S.chatId && e.dataTransfer.types.includes('Files')) { dragDepth++; $('#dropZone').classList.remove('hidden'); } });
chatEl.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#dropZone').classList.add('hidden'); } });
chatEl.addEventListener('dragover', e => { if (S.chatId) e.preventDefault(); });
chatEl.addEventListener('drop', e => {
  e.preventDefault(); dragDepth = 0; $('#dropZone').classList.add('hidden');
  if (!S.chatId) return;
  const items = [...(e.dataTransfer.items || [])];
  const files = [...e.dataTransfer.files];
  const dirs = [];
  files.forEach((f, i) => {
    const entry = items[i] && items[i].webkitGetAsEntry ? items[i].webkitGetAsEntry() : null;
    if (entry && entry.isDirectory) dirs.push(f.name);
    else queueUpload(S.chatId, f);
  });
  if (dirs.length) toast(`Папки отправлять нельзя: ${dirs.join(', ')}. Заархивируйте и отправьте архивом.`);
});

/* ------------------------------------------------------------ загрузки (частями, с докачкой) */

let upKey = 0;
function queueUpload(chatId, src, meta) {
  if (!chatId) { toast('Сначала выберите чат'); return; }
  const u = {
    key: ++upKey, chatId, src,
    name: meta ? meta.name : src.name, size: meta ? meta.size : src.size,
    mime: meta ? meta.mime : (src.type || ''),
    getChunk: meta ? meta.getChunk : (s, e) => Promise.resolve(src.slice(s, e)),
    sent: 0, offset: 0, uploadId: null, xhr: null, cancelled: false, error: null, waiting: false,
  };
  S.uploads.push(u);
  if (chatId === S.chatId) renderMessages(true);
  pump();
}

// не больше двух загрузок одновременно
function pump() {
  let running = S.uploads.filter(u => u.running).length;
  for (const u of S.uploads) {
    if (running >= 2) break;
    if (!u.running && !u.error && !u.cancelled && !u.done) { runUpload(u); running++; }
  }
}

let drawTimer;
function drawUploads() {
  if (drawTimer) return;
  drawTimer = requestAnimationFrame(() => {
    drawTimer = null;
    for (const u of S.uploads) {
      const el = document.querySelector(`.msg.pending[data-up="${u.key}"]`);
      if (el) el.outerHTML = pendingHtml(u);
    }
  });
}

function putChunk(u, blob) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    u.xhr = xhr;
    xhr.open('PUT', `/api/uploads/${u.uploadId}?offset=${u.offset}`);
    xhr.upload.onprogress = e => { u.sent = u.offset + e.loaded; drawUploads(); };
    xhr.onload = () => {
      let data = null; try { data = JSON.parse(xhr.responseText); } catch { }
      if (xhr.status === 200) resolve(data);
      else reject(new ApiError(xhr.status, errText(data, xhr.status), data));
    };
    xhr.onerror = () => reject(new ApiError(0, 'Нет связи'));
    xhr.onabort = () => reject(new ApiError(-1, 'Отменено'));
    xhr.send(blob);
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const UNREADABLE = 'Не удаётся прочитать файл: это папка, или файл удалён либо перемещён';

async function readable(u) {
  if (!u.size) return true; // пустой файл читать нечего
  const at = u.offset < u.size ? u.offset : 0;
  try {
    const b = await u.getChunk(at, at + 1);
    await b.arrayBuffer();
    return true;
  } catch { return false; }
}

async function runUpload(u) {
  if (u.running) return;
  u.running = true; u.error = null;
  drawUploads();
  let delay = 1000;
  try {
    if (!u.uploadId) {
      if (u.src && !(await readable(u))) throw new ApiError(400, UNREADABLE);
      const r = await api('POST', '/api/uploads', { chat_id: u.chatId, name: u.name, size: u.size, mime: u.mime });
      u.uploadId = r.id;
    }
    while (u.offset < u.size) {
      if (u.cancelled) return;
      const end = Math.min(u.offset + CHUNK, u.size);
      try {
        const blob = await u.getChunk(u.offset, end);
        const r = await putChunk(u, blob);
        u.offset = r.offset; u.sent = u.offset; u.waiting = false; delay = 1000;
      } catch (e) {
        if (u.cancelled || e.status === -1) return;
        if (e.status === 409 && e.data && typeof e.data.offset === 'number') { u.offset = e.data.offset; continue; }
        if (e.status === 0 || e.status >= 500) {
          // сеть/VPN пропали — ждём и спрашиваем сервер, сколько уже дошло
          u.waiting = true; drawUploads();
          await sleep(delay); delay = Math.min(delay * 2, 30000);
          let serverOk = false;
          try { const st = await api('GET', `/api/uploads/${u.uploadId}`); u.offset = st.offset; u.sent = u.offset; serverOk = true; } catch { }
          // сервер отвечает, а отправка падает — значит, не читается сам файл
          if (serverOk && !(await readable(u))) throw new ApiError(400, UNREADABLE);
          continue;
        }
        throw e;
      }
      drawUploads();
    }
    u.finishing = true; drawUploads();
    const m = await api('POST', `/api/uploads/${u.uploadId}/finish`, { text: u.caption || '' });
    u.done = true;
    S.uploads = S.uploads.filter(x => x !== u);
    addMessage(m, false);
    if (u.chatId === S.chatId) renderMessages(true);
    reloadChatsSoon();
  } catch (e) {
    if (!u.cancelled) { u.error = e.message; drawUploads(); }
  } finally {
    u.running = false; u.finishing = false;
    pump();
  }
}

async function cancelUpload(u) {
  u.cancelled = true;
  if (u.xhr) try { u.xhr.abort(); } catch { }
  S.uploads = S.uploads.filter(x => x !== u);
  if (u.chatId === S.chatId) renderMessages(false);
  if (u.uploadId) api('DELETE', `/api/uploads/${u.uploadId}`).catch(() => { });
  pump();
}

window.addEventListener('beforeunload', e => {
  if (S.uploads.length) { e.preventDefault(); e.returnValue = ''; }
});

/* ------------------------------------------------------------ realtime */

let wsDelay = 1000, pingTimer, retryTimer, lastPong = 0;
function setConn(on) {
  S.wsOk = on;
  const el = $('#conn');
  el.className = 'conn ' + (on ? 'on' : 'off');
  el.title = on ? 'Подключено' : 'Нет соединения';
}
function connectWs() {
  if (S.ws && S.ws.readyState <= 1) return;
  clearTimeout(retryTimer);
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  S.ws = ws;
  ws.onopen = () => {
    setConn(true); wsDelay = 1000; lastPong = Date.now();
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      // сервер отвечает на каждый ping; тишина — соединение «зависло» (сон телефона, смена сети, переподключение VPN)
      if (Date.now() - lastPong > 45000) { dropWs(); return; }
      try { ws.send('ping'); } catch { }
    }, 15000);
    resync();
  };
  ws.onmessage = e => {
    lastPong = Date.now();
    if (e.data === 'pong') return;
    let ev; try { ev = JSON.parse(e.data); } catch { return; }
    onEvent(ev);
  };
  ws.onclose = e => {
    if (S.ws !== ws) return; // уже заменён новым
    setConn(false);
    clearInterval(pingTimer);
    S.ws = null;
    if (e.code === 4001) { showLogin(); return; }
    if (!S.me) return;
    retryTimer = setTimeout(connectWs, wsDelay);
    wsDelay = Math.min(wsDelay * 2, 15000);
  };
}
/* бросить текущее соединение и сразу открыть новое */
function dropWs() {
  const ws = S.ws;
  S.ws = null;
  clearInterval(pingTimer);
  setConn(false);
  if (ws) { ws.onclose = ws.onmessage = null; try { ws.close(); } catch { } }
  if (S.me) connectWs();
}
/* догрузить всё, что могли пропустить */
function resync() {
  loadChats().catch(() => { });
  const id = S.chatId;
  if (id) catchUp(id).then(() => { if (S.chatId === id) { renderMessages(false); markRead(); } });
}
/* вернулись в приложение: проверить, живо ли соединение, и догрузить пропущенное */
let lastWake = 0;
function wake() {
  if (!S.me || Date.now() - lastWake < 2000) return;
  lastWake = Date.now();
  const ws = S.ws;
  if (!ws || ws.readyState > 1) { connectWs(); return; }
  if (ws.readyState === 1) {
    const sent = Date.now();
    try { ws.send('ping'); } catch { dropWs(); return; }
    setTimeout(() => { if (S.ws === ws && lastPong < sent) dropWs(); }, 4000);
    resync();
  }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
window.addEventListener('focus', wake);
window.addEventListener('pageshow', wake);
window.addEventListener('online', () => { if (S.me) dropWs(); });

function onEvent(ev) {
  if (ev.type === 'message') {
    const m = ev.message;
    addMessage(m);
    const c = S.chats.find(c => c.id === m.chat_id);
    if (c) {
      c.last = m;
      if (m.device_id !== S.me.id && (m.chat_id !== S.chatId || document.hidden)) c.unread++;
      S.chats.sort((a, b) => (b.last ? b.last.created_at : b.created_at) - (a.last ? a.last.created_at : a.created_at));
      renderChats();
      if (m.device_id !== S.me.id && document.hidden && Android && Android.notify) {
        Android.notify(c.title, (m.device_name ? m.device_name + ': ' : '') + previewOf(m));
      }
    } else reloadChatsSoon();
  } else if (ev.type === 'message_deleted') {
    removeMessage(ev.chat_id, ev.id);
  } else if (ev.type === 'chats_changed') {
    if (ev.deleted && ev.deleted === S.chatId) {
      S.msgs.delete(ev.deleted);
      S.chatId = null;
      for (const el of ['#chatBar', '#messages', '#composer']) $(el).classList.add('hidden');
      $('#emptyChat').classList.remove('hidden');
      document.body.classList.remove('in-chat');
    }
    loadChats().then(() => {
      const c = S.chats.find(c => c.id === S.chatId);
      if (c) { $('#chatTitle').textContent = c.title; updateChatSub(); }
    }).catch(() => { });
  } else if (ev.type === 'devices_changed') {
    if (refreshDevices) refreshDevices();
    if (S.chatId) updateChatSub();
    api('GET', '/api/me').then(r => { S.me = r.device; document.body.classList.toggle('admin', S.me.is_admin); }).catch(() => { });
  }
}

/* ------------------------------------------------------------ модальные окна */

let modalStack = [];
function modal(html, cls = '') {
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `<div class="modal ${cls}">${html}</div>`;
  ov.addEventListener('mousedown', e => { if (e.target === ov) closeModal(ov); });
  $('#modalRoot').appendChild(ov);
  modalStack.push(ov);
  const first = ov.querySelector('input');
  if (first) setTimeout(() => first.focus(), 30);
  return ov;
}
function closeModal(ov) {
  ov = ov || modalStack[modalStack.length - 1];
  if (!ov) return;
  if (ov._onClose) ov._onClose();
  ov.remove();
  modalStack = modalStack.filter(x => x !== ov);
}
document.addEventListener('keydown', e => { if (e.key === 'Escape') { const lb = $('.lightbox'); if (lb) lb.remove(); else closeModal(); } });

function prompt2(title, value = '', placeholder = '') {
  return new Promise(resolve => {
    const ov = modal(`<h3>${esc(title)}</h3><form class="col"><input value="${esc(value)}" placeholder="${esc(placeholder)}" maxlength="80"><div class="actions" style="margin-top:14px"><button type="button" class="btn" data-x>Отмена</button><button class="btn primary">OK</button></div></form>`);
    ov._onClose = () => resolve(null);
    ov.querySelector('[data-x]').onclick = () => closeModal(ov);
    ov.querySelector('form').onsubmit = e => { e.preventDefault(); const v = ov.querySelector('input').value.trim(); ov._onClose = null; closeModal(ov); resolve(v || null); };
  });
}

function showCode(title, hint, inv) {
  const ov = modal(`<h3>${esc(title)}</h3><p class="muted" style="margin:0">${hint}</p>
    <div class="code-box">${esc(inv.code)}</div>
    <div class="muted small" id="codeLeft"></div>
    <div class="actions"><button class="btn" data-copy>Копировать</button><button class="btn primary" data-x>Готово</button></div>`);
  const left = ov.querySelector('#codeLeft');
  const tick = () => {
    const s = inv.expires_at - Math.floor(Date.now() / 1000);
    left.textContent = s > 0 ? `Код одноразовый, действует ещё ${Math.floor(s / 60)}:${pad(s % 60)}` : 'Код истёк';
  };
  tick();
  const t = setInterval(tick, 1000);
  ov._onClose = () => clearInterval(t);
  ov.querySelector('[data-copy]').onclick = () => copyText(inv.code);
  ov.querySelector('[data-x]').onclick = () => closeModal(ov);
}

let refreshDevices = null;
async function openSettings() {
  const ov = modal(`<h3>Настройки</h3>
    <h4>Это устройство</h4>
    <div class="row"><input id="myName" maxlength="60" value="${esc(S.me.name)}"><button class="btn" id="saveName">Сохранить</button></div>
    <div class="muted small">${S.me.is_admin ? 'Своё устройство: видит все чаты и управляет сервером.' : 'Гостевое устройство: видит только чаты, в которые его пригласили.'}</div>
    <div class="actions" style="justify-content:flex-start">
      <button class="btn" id="enterCode">Ввести код приглашения</button>
      <button class="btn android-only" data-action="change-server">Сменить сервер</button>
    </div>
    ${S.me.is_admin ? `<h4>Устройства</h4>
      <button class="btn primary" id="addDevice">Подключить своё устройство</button>
      <ul class="dev-list" id="devList"><li class="muted">Загрузка…</li></ul>` : ''}
    <div class="actions" style="justify-content:space-between;margin-top:8px">
      <button class="btn danger" id="logout">Отключить это устройство</button>
      <button class="btn" data-x>Закрыть</button>
    </div>`);
  ov.querySelector('[data-x]').onclick = () => closeModal(ov);
  ov.querySelector('#saveName').onclick = async () => {
    try { await api('PATCH', `/api/devices/${S.me.id}`, { name: ov.querySelector('#myName').value }); S.me.name = ov.querySelector('#myName').value.trim(); toast('Сохранено'); }
    catch (e) { toast(e.message); }
  };
  ov.querySelector('#enterCode').onclick = async () => {
    const code = await prompt2('Код приглашения', '', 'XXXX-XXXX');
    if (!code) return;
    try {
      const r = await api('POST', '/api/join', { code, name: S.me.name });
      S.me = r.device; document.body.classList.toggle('admin', S.me.is_admin);
      await loadChats(); closeModal(ov);
      if (r.chat_id) openChat(r.chat_id);
      toast('Готово');
    } catch (e) { toast(e.message); }
  };
  ov.querySelector('#logout').onclick = async () => {
    if (!confirm('Отключить это устройство? Чтобы подключиться снова, понадобится новый код.')) return;
    try { await api('POST', '/api/logout'); } catch { }
    closeModal(ov); showLogin();
  };
  if (!S.me.is_admin) return;
  ov.querySelector('#addDevice').onclick = async () => {
    try {
      const inv = await api('POST', '/api/invites', { kind: 'device' });
      showCode('Подключить своё устройство', 'Откройте tgself на новом устройстве и введите этот код. Устройство получит доступ ко всем чатам.', inv);
    } catch (e) { toast(e.message); }
  };
  const devList = ov.querySelector('#devList');
  refreshDevices = async () => {
    try {
      const list = await api('GET', '/api/devices');
      const titles = Object.fromEntries(S.chats.map(c => [c.id, c.title]));
      devList.innerHTML = list.map(d => `<li data-dev="${d.id}">
        <span class="dot ${d.online ? 'on' : ''}" title="${d.online ? 'онлайн' : 'офлайн'}"></span>
        <div class="dinfo"><div class="dname">${esc(d.name)}${d.id === S.me.id ? ' <span class="muted">(это)</span>' : ''}</div>
        <div class="muted small">${d.is_admin ? 'своё' : 'гость: ' + esc(d.chats.map(id => titles[id] || '?').join(', ') || 'нет чатов')} · ${d.online ? 'онлайн' : fmtAgo(d.last_seen)}</div></div>
        ${d.id !== S.me.id ? '<button class="icon-btn" data-rs title="Код восстановления сессии"><svg viewBox="0 0 24 24"><circle cx="8" cy="15" r="4"/><path d="M10.8 12.2L20 3M16 7l3 3M14 9l2 2"/></svg></button>' : ''}
        <button class="icon-btn" data-rn title="Переименовать"><svg viewBox="0 0 24 24"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg></button>
        ${d.id !== S.me.id ? '<button class="icon-btn" data-rm title="Отключить"><svg viewBox="0 0 24 24"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg></button>' : ''}
      </li>`).join('');
    } catch { }
  };
  ov._onClose = () => { refreshDevices = null; };
  devList.onclick = async e => {
    const li = e.target.closest('[data-dev]');
    if (!li) return;
    const id = Number(li.dataset.dev);
    if (e.target.closest('[data-rn]')) {
      const name = await prompt2('Название устройства', li.querySelector('.dname').firstChild.textContent);
      if (name) { try { await api('PATCH', `/api/devices/${id}`, { name }); refreshDevices(); } catch (err) { toast(err.message); } }
    }
    if (e.target.closest('[data-rs]')) {
      try {
        const inv = await api('POST', '/api/invites', { kind: 'restore', device_id: id });
        const name = li.querySelector('.dname').firstChild.textContent;
        showCode(`Восстановить «${name}»`, 'Если это устройство потеряло вход (очистились cookies, слетел браузер), введите код на его экране входа. Оно вернётся в ту же сессию с тем же именем и правами, а старая сессия перестанет работать.', inv);
      } catch (err) { toast(err.message); }
    }
    if (e.target.closest('[data-rm]')) {
      if (!confirm('Отключить устройство? Оно потеряет доступ сразу.')) return;
      try { await api('DELETE', `/api/devices/${id}`); refreshDevices(); } catch (err) { toast(err.message); }
    }
  };
  refreshDevices();
}

function chatMenu() {
  const c = S.chats.find(c => c.id === S.chatId);
  if (!c) return;
  const ov = modal(`
    <button data-m="members">Устройства в чате</button>
    ${S.me.is_admin ? `<button data-m="invite">Пригласить устройство в этот чат</button>
    <button data-m="rename">Переименовать</button>
    <button data-m="delete" class="danger">Удалить чат</button>` : ''}`, 'menu');
  ov.onclick = async e => {
    const b = e.target.closest('[data-m]');
    if (!b) return;
    closeModal(ov);
    const m = b.dataset.m;
    try {
      if (m === 'rename') {
        const t = await prompt2('Название чата', c.title);
        if (t) await api('PATCH', `/api/chats/${c.id}`, { title: t });
      } else if (m === 'delete') {
        if (confirm(`Удалить чат «${c.title}» со всеми сообщениями и файлами? Это нельзя отменить.`)) await api('DELETE', `/api/chats/${c.id}`);
      } else if (m === 'invite') {
        const inv = await api('POST', '/api/invites', { kind: 'chat', chat_id: c.id });
        showCode(`Пригласить в «${c.title}»`, 'Новое устройство введёт этот код при подключении и увидит только этот чат. Уже подключённое гостевое устройство вводит код в настройках.', inv);
      } else if (m === 'members') {
        const list = await api('GET', `/api/chats/${c.id}/members`);
        const mo = modal(`<h3>Устройства в «${esc(c.title)}»</h3><ul class="dev-list">${list.map(d => `<li data-dev="${d.id}">
          <span class="dot ${d.online ? 'on' : ''}"></span>
          <div class="dinfo"><div class="dname">${esc(d.name)}</div><div class="muted small">${d.is_admin ? 'своё' : 'гость'} · ${d.online ? 'онлайн' : fmtAgo(d.last_seen)}</div></div>
          ${S.me.is_admin && !d.is_admin ? '<button class="btn" data-kick>Убрать</button>' : ''}</li>`).join('')}</ul>
          <div class="actions"><button class="btn" data-x>Закрыть</button></div>`);
        mo.querySelector('[data-x]').onclick = () => closeModal(mo);
        mo.onclick = async ev => {
          const k = ev.target.closest('[data-kick]');
          if (!k) return;
          const id = Number(k.closest('[data-dev]').dataset.dev);
          try { await api('DELETE', `/api/chats/${c.id}/members/${id}`); k.closest('li').remove(); updateChatSub(); } catch (err) { toast(err.message); }
        };
      }
    } catch (err) { toast(err.message); }
  };
}

function openSearch() {
  const id = S.chatId;
  const ov = modal(`<h3>Поиск</h3><input placeholder="Текст или имя файла"><div class="search-results"></div>`);
  const inp = ov.querySelector('input'), res = ov.querySelector('.search-results');
  let t;
  inp.oninput = () => {
    clearTimeout(t);
    t = setTimeout(async () => {
      const v = inp.value.trim();
      if (!v) { res.innerHTML = ''; return; }
      try {
        const list = await api('GET', `/api/chats/${id}/search?text=${encodeURIComponent(v)}`);
        list.forEach(m => extraMsgs.set(m.id, m));
        res.innerHTML = list.length ? list.map(m => `<div class="muted small">${fmtDay(m.created_at)}, ${fmtTime(m.created_at)} · ${esc(m.device_name)}</div>` + msgHtml(m, false)).join('') : '<div class="muted">Ничего не найдено</div>';
      } catch (e) { res.textContent = e.message; }
    }, 250);
  };
  res.onclick = e => {
    const a = e.target.closest('[data-act="copy"]');
    if (a) { const el = a.closest('.msg'); copyText(el.querySelector('.text')?.innerText || ''); }
  };
}

/* ------------------------------------------------------------ кнопки */

document.addEventListener('click', async e => {
  const b = e.target.closest('[data-action]');
  if (!b) return;
  const a = b.dataset.action;
  if (a === 'settings') openSettings();
  else if (a === 'back') closeChat();
  else if (a === 'attach') {
    $('#fileInput').click();
  }
  else if (a === 'chat-menu') chatMenu();
  else if (a === 'search') openSearch();
  else if (a === 'change-server') { if (Android) Android.changeServer(); }
  else if (a === 'new-chat') {
    const title = await prompt2('Новый чат', '', 'Например, Работа');
    if (!title) return;
    try { const c = await api('POST', '/api/chats', { title }); await loadChats(); openChat(c.id); }
    catch (err) { toast(err.message); }
  }
});

/* ------------------------------------------------------------ Android-клиент */

// Кнопка «Назад» на телефоне: true — обработали сами
window.appBack = function () {
  if ($('.lightbox')) { $('.lightbox').remove(); return true; }
  if (modalStack.length) { closeModal(); return true; }
  if (document.body.classList.contains('in-chat') && !matchMedia('(min-width: 761px)').matches) { closeChat(); return true; }
  return false;
};

// Файлы и текст, присланные через «Поделиться» из других приложений
function checkAndroidShare() {
  if (!Android || !Android.getShare || !S.me) return;
  let share;
  try { share = JSON.parse(Android.getShare() || 'null'); } catch { share = null; }
  if (!share || (!share.text && !(share.files || []).length)) return;
  const files = share.files || [];
  const what = [share.text ? 'текст' : '', files.length ? `файлов: ${files.length}` : ''].filter(Boolean).join(', ');
  const ov = modal(`<h3>Отправить в чат</h3><div class="muted">${esc(what)}</div>
    ${share.text ? `<textarea rows="3">${esc(share.text)}</textarea>` : ''}
    <div class="menu" style="padding:0;width:100%">${S.chats.map(c => `<button data-pick="${c.id}">${esc(c.title)}</button>`).join('')}</div>
    <div class="actions"><button class="btn" data-x>Отмена</button></div>`);
  ov.querySelector('[data-x]').onclick = () => { Android.clearShare(); closeModal(ov); };
  ov.onclick = async e => {
    const b = e.target.closest('[data-pick]');
    if (!b) return;
    const chatId = Number(b.dataset.pick);
    const text = ov.querySelector('textarea')?.value.trim();
    closeModal(ov);
    await openChat(chatId);
    if (text) { try { addMessage(await api('POST', `/api/chats/${chatId}/messages`, { text })); } catch (err) { toast(err.message); } }
    files.forEach((f, i) => queueUpload(chatId, null, {
      name: f.name, size: f.size, mime: f.mime,
      getChunk: (s, e2) => fetch(`/__share/${share.id}/${i}?start=${s}&end=${e2}`).then(r => { if (!r.ok) throw new ApiError(0, 'файл недоступен'); return r.blob(); }),
    }));
    Android.clearShare();
  };
}
window.onAndroidShare = checkAndroidShare;

if (Android) document.body.classList.add('android');
start();
