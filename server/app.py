"""tgself — минималистичный self-hosted мессенджер для своих устройств.

Устройства подключаются по одноразовым кодам, аккаунтов нет.
Файлы загружаются частями (с докачкой), ограничения по размеру нет.
"""
import asyncio
import hashlib
import logging
import mimetypes
import os
import re
import secrets
import shutil
import sqlite3
import sys
import threading
import time
from pathlib import Path
from typing import Optional

from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

DATA = Path(os.environ.get("DATA_DIR", "./data"))
FILES = DATA / "files"
TMP = DATA / "tmp"
DB_PATH = DATA / "tgself.db"
STATIC = Path(__file__).parent / "static"
# В slim-образе нет /etc/mime.types: без этого .apk отдаётся как text/plain
mimetypes.add_type("application/vnd.android.package-archive", ".apk")
SERVER_NAME = os.environ.get("SERVER_NAME", "tgself")
INVITE_TTL = int(os.environ.get("INVITE_TTL", "900"))  # секунд
COOKIE = "tgs"
# С каких адресов принимать соединения. "auto" — только с адресов самого сервера
# (loopback + адреса его интерфейсов): так пускаем клиентов, пришедших через
# VPN/xray на этом же сервере, и отклоняем всех остальных. "*" — пускать всех.
# Можно перечислить вручную: "127.0.0.1,1.2.3.4".
ALLOW_FROM = os.environ.get("ALLOW_FROM", "auto").strip()
CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

log = logging.getLogger("tgself")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

# ---------------------------------------------------------------- база данных

SCHEMA = """
create table if not exists devices(
  id integer primary key, name text not null, token_hash text unique not null,
  is_admin integer not null default 0, revoked integer not null default 0,
  created_at integer not null, last_seen integer not null);
create table if not exists chats(
  id integer primary key, title text not null, created_at integer not null);
create table if not exists members(
  chat_id integer not null, device_id integer not null,
  primary key(chat_id, device_id));
create table if not exists invites(
  code text primary key, kind text not null, chat_id integer,
  created_by integer, expires_at integer not null);
create table if not exists files(
  id integer primary key, name text not null, size integer not null,
  mime text not null, received integer not null default 0,
  complete integer not null default 0, chat_id integer not null,
  device_id integer not null, created_at integer not null);
create table if not exists messages(
  id integer primary key, chat_id integer not null, device_id integer not null,
  text text not null default '', file_id integer, created_at integer not null);
create index if not exists messages_chat on messages(chat_id, id);
create table if not exists reads(
  device_id integer not null, chat_id integer not null, last_id integer not null,
  primary key(device_id, chat_id));
"""

_db_lock = threading.RLock()
_db: Optional[sqlite3.Connection] = None


def db() -> sqlite3.Connection:
    global _db
    if _db is None:
        DATA.mkdir(parents=True, exist_ok=True)
        FILES.mkdir(exist_ok=True)
        TMP.mkdir(exist_ok=True)
        _db = sqlite3.connect(DB_PATH, check_same_thread=False, isolation_level=None)
        _db.row_factory = sqlite3.Row
        _db.execute("pragma journal_mode=wal")
        _db.execute("pragma foreign_keys=on")
        _db.executescript(SCHEMA)
        cols = {r[1] for r in _db.execute("pragma table_info(invites)")}
        if "used_at" not in cols:
            _db.execute("alter table invites add column used_at integer")
        if "device_id" not in cols:
            _db.execute("alter table invites add column device_id integer")
    return _db


def q(sql, args=()):
    with _db_lock:
        return [dict(r) for r in db().execute(sql, args).fetchall()]


def q1(sql, args=()):
    r = q(sql, args)
    return r[0] if r else None


def x(sql, args=()):
    with _db_lock:
        return db().execute(sql, args).lastrowid


def now() -> int:
    return int(time.time())


def hash_token(t: str) -> str:
    return hashlib.sha256(t.encode()).hexdigest()


def new_code() -> str:
    return "".join(secrets.choice(CODE_ALPHABET) for _ in range(8))


def norm_code(c: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", c.upper())


def create_invite(kind: str, chat_id: Optional[int], by: Optional[int], ttl: int = INVITE_TTL,
                  device_id: Optional[int] = None):
    """kind: device — своё устройство, chat — гость в чат, restore — вернуть сессию device_id."""
    code = new_code()
    exp = now() + ttl
    x("insert into invites(code,kind,chat_id,created_by,expires_at,device_id) values(?,?,?,?,?,?)",
      (code, kind, chat_id, by, exp, device_id))
    return {"code": code[:4] + "-" + code[4:], "expires_at": exp, "kind": kind, "chat_id": chat_id}


NEW_CODE_HINT = ("Новый код можно создать на подключённом устройстве (⚙ → «Подключить своё устройство») "
                 "или на сервере: docker compose exec tgself python app.py invite")


def bootstrap():
    """Если нет ни одного админского устройства — печатаем код первого подключения."""
    x("delete from invites where expires_at<?", (now(),))
    # незавершённые загрузки старше 7 дней
    for f in q("select id from files where complete=0 and created_at<?", (now() - 7 * 86400,)):
        (TMP / str(f["id"])).unlink(missing_ok=True)
        x("delete from files where id=?", (f["id"],))
    if not q1("select id from devices where is_admin=1 and revoked=0"):
        inv = create_invite("device", None, None, ttl=86400)
        banner = "=" * 56
        log.warning("\n%s\n  Нет подключённых устройств.\n  Код первого подключения: %s\n"
                    "  Одноразовый, действует 24 часа. Следующие устройства подключайте\n"
                    "  кодом из настроек (⚙ → «Подключить своё устройство»).\n%s",
                    banner, inv["code"], banner)
    if not q1("select id from chats"):
        x("insert into chats(title,created_at) values(?,?)", ("Избранное", now()))


# ---------------------------------------------------------------- приложение

@asynccontextmanager
async def lifespan(_app):
    db()
    bootstrap()
    yield


app = FastAPI(title="tgself", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)


# ---------------------------------------------------------------- фильтр по IP источника

def host_addresses() -> set[str]:
    """Все локальные IPv4/IPv6 адреса машины (из /proc, без внешних утилит)."""
    addrs = {"127.0.0.1", "::1"}
    try:
        lines = Path("/proc/net/fib_trie").read_text().splitlines()
        for i, line in enumerate(lines):
            if "/32 host LOCAL" in line and i > 0:
                addrs.add(lines[i - 1].split()[-1])
    except OSError:
        pass
    try:
        for line in Path("/proc/net/if_inet6").read_text().splitlines():
            h = line.split()[0]
            addrs.add(":".join(h[k:k + 4] for k in range(0, 32, 4)))
    except OSError:
        pass
    return addrs


class SourceFilter:
    """ASGI-фильтр: отклоняет HTTP и WebSocket с чужих адресов."""

    def __init__(self, inner):
        self.inner = inner
        self.static = None if ALLOW_FROM in ("auto", "*") else {a.strip() for a in ALLOW_FROM.split(",") if a.strip()}
        self.cache: set[str] = set()
        self.cache_at = 0.0

    def allowed(self, ip: str) -> bool:
        if ALLOW_FROM == "*":
            return True
        if ip.startswith("::ffff:"):
            ip = ip[7:]
        if self.static is not None:
            return ip in self.static
        if time.time() - self.cache_at > 60:
            self.cache, self.cache_at = host_addresses(), time.time()
        if ip in self.cache:
            return True
        if ip.startswith("::") or ":" in ip:
            ip = ip.lower()
            return any(ip == a.lower() for a in self.cache) or ip == "::1"
        return False

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket"):
            ip = (scope.get("client") or ("", 0))[0]
            if not self.allowed(ip):
                if scope["type"] == "websocket":
                    await send({"type": "websocket.close", "code": 4003})
                    return
                await send({"type": "http.response.start", "status": 403,
                            "headers": [(b"content-type", b"text/plain; charset=utf-8")]})
                await send({"type": "http.response.body",
                            "body": "Доступ только через VPN\n".encode()})
                return
        await self.inner(scope, receive, send)


def get_token(cookies, headers) -> Optional[str]:
    t = cookies.get(COOKIE)
    if not t:
        a = headers.get("authorization", "")
        if a.lower().startswith("bearer "):
            t = a[7:].strip()
    return t or None


def device_by_token(t: Optional[str]):
    if not t:
        return None
    d = q1("select * from devices where token_hash=? and revoked=0", (hash_token(t),))
    if d and now() - d["last_seen"] > 60:
        x("update devices set last_seen=? where id=?", (now(), d["id"]))
    return d


def auth(request: Request):
    d = device_by_token(get_token(request.cookies, request.headers))
    if not d:
        raise HTTPException(401, "not authorized")
    return d


def need_admin(d):
    if not d["is_admin"]:
        raise HTTPException(403, "только для своих устройств")


def can_access(d, chat_id: int) -> bool:
    if not q1("select id from chats where id=?", (chat_id,)):
        return False
    if d["is_admin"]:
        return True
    return bool(q1("select 1 from members where chat_id=? and device_id=?", (chat_id, d["id"])))


def need_chat(d, chat_id: int):
    if not can_access(d, chat_id):
        raise HTTPException(404, "чат не найден")


def public_device(d):
    return {"id": d["id"], "name": d["name"], "is_admin": bool(d["is_admin"]),
            "created_at": d["created_at"], "last_seen": d["last_seen"]}


def message_json(m):
    out = {"id": m["id"], "chat_id": m["chat_id"], "device_id": m["device_id"],
           "device_name": m.get("device_name") or "?", "text": m["text"],
           "created_at": m["created_at"], "file": None}
    if m.get("file_id"):
        out["file"] = {"id": m["file_id"], "name": m["f_name"], "size": m["f_size"], "mime": m["f_mime"]}
    return out


MSG_SELECT = """select m.*, d.name device_name, f.name f_name, f.size f_size, f.mime f_mime
from messages m left join devices d on d.id=m.device_id left join files f on f.id=m.file_id"""


def load_message(mid: int):
    m = q1(MSG_SELECT + " where m.id=?", (mid,))
    return message_json(m) if m else None


# ---------------------------------------------------------------- realtime

class Hub:
    def __init__(self):
        self.conns: dict[int, set[WebSocket]] = {}

    def add(self, dev_id, ws):
        self.conns.setdefault(dev_id, set()).add(ws)

    def remove(self, dev_id, ws):
        s = self.conns.get(dev_id)
        if s:
            s.discard(ws)
            if not s:
                self.conns.pop(dev_id, None)

    def recipients(self, chat_id: Optional[int]):
        if chat_id is None:
            rows = q("select id from devices where revoked=0")
        else:
            rows = q("""select id from devices where revoked=0 and (is_admin=1 or id in
                        (select device_id from members where chat_id=?))""", (chat_id,))
        return {r["id"] for r in rows}

    async def send(self, event: dict, chat_id: Optional[int] = None, devices=None):
        targets = devices if devices is not None else self.recipients(chat_id)
        for dev_id in targets:
            for ws in list(self.conns.get(dev_id, ())):
                try:
                    await ws.send_json(event)
                except Exception:
                    self.remove(dev_id, ws)

    async def kick(self, dev_id):
        for ws in list(self.conns.get(dev_id, ())):
            try:
                await ws.close(4001)
            except Exception:
                pass
        self.conns.pop(dev_id, None)


hub = Hub()


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    d = device_by_token(get_token(ws.cookies, ws.headers) or ws.query_params.get("token"))
    if not d:
        await ws.close(4001)
        return
    await ws.accept()
    hub.add(d["id"], ws)
    try:
        while True:
            msg = await ws.receive_text()
            if msg == "ping":
                await ws.send_text("pong")
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        hub.remove(d["id"], ws)


# ---------------------------------------------------------------- вход

_fails: dict[str, list[float]] = {}


def check_rate(ip: str):
    t = time.time()
    lst = [v for v in _fails.get(ip, []) if t - v < 60]
    _fails[ip] = lst
    if len(lst) >= 30:
        raise HTTPException(429, "слишком много попыток, подождите минуту")


class JoinIn(BaseModel):
    code: str
    name: str = ""


@app.post("/api/join")
async def join(body: JoinIn, request: Request):
    ip = request.client.host if request.client else "?"
    check_rate(ip)
    code = norm_code(body.code)
    inv = q1("select * from invites where code=?", (code,))
    if not inv or inv["used_at"] or inv["expires_at"] < now():
        _fails.setdefault(ip, []).append(time.time())
        if not inv:
            msg = "Неверный код. Проверьте, что он введён без ошибок."
        elif inv["used_at"]:
            msg = "Этот код уже использован: каждый код подключает только одно устройство. " + NEW_CODE_HINT
        else:
            msg = "Срок действия кода истёк. " + NEW_CODE_HINT
        raise HTTPException(400, msg)
    x("update invites set used_at=? where code=?", (now(), code))

    cur = device_by_token(get_token(request.cookies, request.headers))
    token = None
    if inv["kind"] == "restore":
        # вернуть существующую сессию: новый токен для того же устройства
        target = q1("select * from devices where id=?", (inv["device_id"],))
        if not target:
            raise HTTPException(400, "Устройство для восстановления не найдено")
        token = secrets.token_urlsafe(32)
        await hub.kick(target["id"])
        x("update devices set token_hash=?, revoked=0, last_seen=? where id=?",
          (hash_token(token), now(), target["id"]))
        dev = q1("select * from devices where id=?", (target["id"],))
        log.info("восстановлена сессия устройства #%s «%s»", dev["id"], dev["name"])
    elif cur:
        dev = cur
    else:
        name = (body.name or "").strip()[:60] or "Устройство"
        token = secrets.token_urlsafe(32)
        did = x("insert into devices(name,token_hash,is_admin,created_at,last_seen) values(?,?,?,?,?)",
                (name, hash_token(token), 1 if inv["kind"] == "device" else 0, now(), now()))
        dev = q1("select * from devices where id=?", (did,))
        log.info("подключено устройство #%s «%s» (%s)", did, name, inv["kind"])

    chat_id = None
    if inv["kind"] == "chat" and inv["chat_id"]:
        chat_id = inv["chat_id"]
        if q1("select id from chats where id=?", (chat_id,)):
            x("insert or ignore into members(chat_id,device_id) values(?,?)", (chat_id, dev["id"]))
            await hub.send({"type": "chats_changed"}, chat_id=chat_id)
    elif inv["kind"] == "device" and cur and not cur["is_admin"]:
        x("update devices set is_admin=1 where id=?", (cur["id"],))
        dev = q1("select * from devices where id=?", (cur["id"],))

    resp = JSONResponse({"device": public_device(dev), "chat_id": chat_id})
    if token:
        resp.set_cookie(COOKIE, token, max_age=10 * 365 * 86400, httponly=True, samesite="lax")
    await hub.send({"type": "devices_changed"}, devices=hub.recipients(None))
    return resp


@app.get("/api/me")
async def me(request: Request):
    d = auth(request)
    return {"device": public_device(d), "server_name": SERVER_NAME}


@app.post("/api/logout")
async def logout(request: Request):
    d = auth(request)
    x("update devices set revoked=1 where id=?", (d["id"],))
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(COOKIE)
    await hub.kick(d["id"])
    return resp


# ---------------------------------------------------------------- устройства

class NameIn(BaseModel):
    name: str


@app.get("/api/devices")
async def devices(request: Request):
    d = auth(request)
    need_admin(d)
    rows = q("select * from devices where revoked=0 order by is_admin desc, id")
    out = []
    for r in rows:
        pd = public_device(r)
        pd["online"] = r["id"] in hub.conns
        pd["chats"] = [c["chat_id"] for c in q("select chat_id from members where device_id=?", (r["id"],))]
        out.append(pd)
    return out


@app.patch("/api/devices/{dev_id}")
async def rename_device(dev_id: int, body: NameIn, request: Request):
    d = auth(request)
    if dev_id != d["id"]:
        need_admin(d)
    name = body.name.strip()[:60]
    if not name:
        raise HTTPException(400, "пустое имя")
    x("update devices set name=? where id=? and revoked=0", (name, dev_id))
    await hub.send({"type": "devices_changed"}, devices=hub.recipients(None))
    return {"ok": True}


@app.delete("/api/devices/{dev_id}")
async def revoke_device(dev_id: int, request: Request):
    d = auth(request)
    if dev_id != d["id"]:
        need_admin(d)
    x("update devices set revoked=1 where id=?", (dev_id,))
    x("delete from members where device_id=?", (dev_id,))
    await hub.kick(dev_id)
    await hub.send({"type": "devices_changed"}, devices=hub.recipients(None))
    return {"ok": True}


# ---------------------------------------------------------------- приглашения

class InviteIn(BaseModel):
    kind: str  # device | chat | restore
    chat_id: Optional[int] = None
    device_id: Optional[int] = None


@app.post("/api/invites")
async def make_invite(body: InviteIn, request: Request):
    d = auth(request)
    need_admin(d)
    if body.kind == "device":
        return create_invite("device", None, d["id"])
    if body.kind == "chat":
        if body.chat_id is None:
            raise HTTPException(400, "нужен chat_id")
        need_chat(d, body.chat_id)
        return create_invite("chat", body.chat_id, d["id"])
    if body.kind == "restore":
        if not body.device_id or not q1("select id from devices where id=?", (body.device_id,)):
            raise HTTPException(404, "устройство не найдено")
        return create_invite("restore", None, d["id"], device_id=body.device_id)
    raise HTTPException(400, "неизвестный тип")


# ---------------------------------------------------------------- чаты

class ChatIn(BaseModel):
    title: str


@app.get("/api/chats")
async def chats(request: Request):
    d = auth(request)
    if d["is_admin"]:
        rows = q("select * from chats")
    else:
        rows = q("select c.* from chats c join members m on m.chat_id=c.id where m.device_id=?", (d["id"],))
    out = []
    for c in rows:
        last = q1(MSG_SELECT + " where m.chat_id=? order by m.id desc limit 1", (c["id"],))
        rd = q1("select last_id from reads where device_id=? and chat_id=?", (d["id"], c["id"]))
        last_read = rd["last_id"] if rd else 0
        unread = q1("select count(*) n from messages where chat_id=? and id>? and device_id!=?",
                    (c["id"], last_read, d["id"]))["n"]
        guests = q1("select count(*) n from members m join devices d on d.id=m.device_id "
                    "where m.chat_id=? and d.revoked=0 and d.is_admin=0", (c["id"],))["n"]
        out.append({"id": c["id"], "title": c["title"], "created_at": c["created_at"],
                    "last": message_json(last) if last else None, "unread": unread,
                    "guests": guests})
    out.sort(key=lambda c: -(c["last"]["created_at"] if c["last"] else c["created_at"]))
    return out


@app.post("/api/chats")
async def create_chat(body: ChatIn, request: Request):
    d = auth(request)
    need_admin(d)
    title = body.title.strip()[:80]
    if not title:
        raise HTTPException(400, "пустое название")
    cid = x("insert into chats(title,created_at) values(?,?)", (title, now()))
    await hub.send({"type": "chats_changed"}, chat_id=cid)
    return {"id": cid, "title": title}


@app.patch("/api/chats/{chat_id}")
async def rename_chat(chat_id: int, body: ChatIn, request: Request):
    d = auth(request)
    need_admin(d)
    need_chat(d, chat_id)
    title = body.title.strip()[:80]
    if not title:
        raise HTTPException(400, "пустое название")
    x("update chats set title=? where id=?", (title, chat_id))
    await hub.send({"type": "chats_changed"}, chat_id=chat_id)
    return {"ok": True}


@app.delete("/api/chats/{chat_id}")
async def delete_chat(chat_id: int, request: Request):
    d = auth(request)
    need_admin(d)
    need_chat(d, chat_id)
    targets = hub.recipients(chat_id)
    for f in q("select id, complete from files where chat_id=?", (chat_id,)):
        (FILES / str(f["id"])).unlink(missing_ok=True)
        (TMP / str(f["id"])).unlink(missing_ok=True)
    for sql in ("delete from files where chat_id=?", "delete from messages where chat_id=?",
                "delete from members where chat_id=?", "delete from reads where chat_id=?",
                "delete from invites where chat_id=?", "delete from chats where id=?"):
        x(sql, (chat_id,))
    await hub.send({"type": "chats_changed", "deleted": chat_id}, devices=targets)
    return {"ok": True}


@app.get("/api/chats/{chat_id}/members")
async def chat_members(chat_id: int, request: Request):
    d = auth(request)
    need_chat(d, chat_id)
    rows = q("""select * from devices where revoked=0 and (is_admin=1 or id in
               (select device_id from members where chat_id=?)) order by is_admin desc, id""", (chat_id,))
    return [dict(public_device(r), online=r["id"] in hub.conns) for r in rows]


@app.delete("/api/chats/{chat_id}/members/{dev_id}")
async def kick_member(chat_id: int, dev_id: int, request: Request):
    d = auth(request)
    need_admin(d)
    x("delete from members where chat_id=? and device_id=?", (chat_id, dev_id))
    await hub.send({"type": "chats_changed", "deleted": chat_id}, devices={dev_id})
    await hub.send({"type": "chats_changed"}, chat_id=chat_id)
    return {"ok": True}


@app.get("/api/chats/{chat_id}/messages")
async def messages(chat_id: int, request: Request, before: Optional[int] = None,
                   after: Optional[int] = None, limit: int = 50):
    d = auth(request)
    need_chat(d, chat_id)
    limit = max(1, min(limit, 200))
    if after is not None:
        rows = q(MSG_SELECT + " where m.chat_id=? and m.id>? order by m.id limit ?", (chat_id, after, limit))
    else:
        rows = q(MSG_SELECT + " where m.chat_id=? and m.id<? order by m.id desc limit ?",
                 (chat_id, before or 2 ** 62, limit))
        rows.reverse()
    return [message_json(r) for r in rows]


@app.get("/api/chats/{chat_id}/search")
async def search(chat_id: int, request: Request, text: str):
    d = auth(request)
    need_chat(d, chat_id)
    like = "%" + text.replace("%", "").replace("_", "") + "%"
    rows = q(MSG_SELECT + " where m.chat_id=? and (m.text like ? or f.name like ?) order by m.id desc limit 100",
             (chat_id, like, like))
    return [message_json(r) for r in rows]


class TextIn(BaseModel):
    text: str


@app.post("/api/chats/{chat_id}/messages")
async def post_message(chat_id: int, body: TextIn, request: Request):
    d = auth(request)
    need_chat(d, chat_id)
    text = body.text.strip()
    if not text:
        raise HTTPException(400, "пустое сообщение")
    if len(text) > 100_000:
        raise HTTPException(400, "слишком длинное сообщение — отправьте файлом")
    mid = x("insert into messages(chat_id,device_id,text,created_at) values(?,?,?,?)",
            (chat_id, d["id"], text, now()))
    x("insert or replace into reads(device_id,chat_id,last_id) values(?,?,?)", (d["id"], chat_id, mid))
    m = load_message(mid)
    await hub.send({"type": "message", "message": m}, chat_id=chat_id)
    return m


class ReadIn(BaseModel):
    last_id: int


@app.post("/api/chats/{chat_id}/read")
async def mark_read(chat_id: int, body: ReadIn, request: Request):
    d = auth(request)
    need_chat(d, chat_id)
    x("""insert into reads(device_id,chat_id,last_id) values(?,?,?)
         on conflict(device_id,chat_id) do update set last_id=max(last_id, excluded.last_id)""",
      (d["id"], chat_id, body.last_id))
    return {"ok": True}


@app.delete("/api/messages/{mid}")
async def delete_message(mid: int, request: Request):
    d = auth(request)
    m = q1("select * from messages where id=?", (mid,))
    if not m or not can_access(d, m["chat_id"]):
        raise HTTPException(404, "нет такого сообщения")
    if m["device_id"] != d["id"] and not d["is_admin"]:
        raise HTTPException(403, "можно удалять только свои сообщения")
    x("delete from messages where id=?", (mid,))
    if m["file_id"]:
        (FILES / str(m["file_id"])).unlink(missing_ok=True)
        x("delete from files where id=?", (m["file_id"],))
    await hub.send({"type": "message_deleted", "chat_id": m["chat_id"], "id": mid}, chat_id=m["chat_id"])
    return {"ok": True}


# ---------------------------------------------------------------- загрузки

class UploadIn(BaseModel):
    chat_id: int
    name: str
    size: int
    mime: str = ""


def clean_name(n: str) -> str:
    n = n.replace("\\", "/").split("/")[-1]
    n = re.sub(r"[\x00-\x1f]", "", n).strip() or "file"
    return n[:200]


def get_upload(d, uid: int):
    f = q1("select * from files where id=? and complete=0", (uid,))
    if not f or f["device_id"] != d["id"]:
        raise HTTPException(404, "загрузка не найдена")
    return f


@app.post("/api/uploads")
async def start_upload(body: UploadIn, request: Request):
    d = auth(request)
    need_chat(d, body.chat_id)
    if body.size < 0:
        raise HTTPException(400, "неверный размер")
    free = shutil.disk_usage(DATA).free
    if body.size > free - 256 * 1024 * 1024:
        raise HTTPException(507, "на сервере недостаточно места")
    name = clean_name(body.name)
    mime = (body.mime or "").strip()[:100] or "application/octet-stream"
    fid = x("insert into files(name,size,mime,chat_id,device_id,created_at) values(?,?,?,?,?,?)",
            (name, body.size, mime, body.chat_id, d["id"], now()))
    (TMP / str(fid)).touch()
    return {"id": fid, "offset": 0}


@app.get("/api/uploads/{uid}")
async def upload_status(uid: int, request: Request):
    d = auth(request)
    f = get_upload(d, uid)
    p = TMP / str(uid)
    return {"id": uid, "offset": p.stat().st_size if p.exists() else 0, "size": f["size"]}


@app.put("/api/uploads/{uid}")
async def upload_chunk(uid: int, offset: int, request: Request):
    d = auth(request)
    f = get_upload(d, uid)
    p = TMP / str(uid)
    cur = p.stat().st_size if p.exists() else 0
    if offset != cur:
        return JSONResponse({"error": "offset mismatch", "offset": cur}, status_code=409)
    written = cur
    with open(p, "r+b" if p.exists() else "wb") as fh:
        fh.seek(cur)
        try:
            async for chunk in request.stream():
                if written + len(chunk) > f["size"]:
                    fh.truncate(cur)
                    raise HTTPException(400, "данных больше, чем заявлено")
                fh.write(chunk)
                written += len(chunk)
        except HTTPException:
            raise
        except Exception:
            # обрыв соединения — сохраняем то, что успело прийти
            pass
    return {"offset": written}


@app.post("/api/uploads/{uid}/finish")
async def finish_upload(uid: int, body: TextIn, request: Request):
    d = auth(request)
    f = get_upload(d, uid)
    p = TMP / str(uid)
    size = p.stat().st_size if p.exists() else -1
    if size != f["size"]:
        raise HTTPException(409, f"загружено {size} из {f['size']} байт")
    if not can_access(d, f["chat_id"]):
        raise HTTPException(404, "чат не найден")
    os.replace(p, FILES / str(uid))
    x("update files set complete=1, received=size where id=?", (uid,))
    mid = x("insert into messages(chat_id,device_id,text,file_id,created_at) values(?,?,?,?,?)",
            (f["chat_id"], d["id"], body.text.strip()[:100_000], uid, now()))
    x("insert or replace into reads(device_id,chat_id,last_id) values(?,?,?)", (d["id"], f["chat_id"], mid))
    m = load_message(mid)
    await hub.send({"type": "message", "message": m}, chat_id=f["chat_id"])
    return m


@app.delete("/api/uploads/{uid}")
async def cancel_upload(uid: int, request: Request):
    d = auth(request)
    get_upload(d, uid)
    (TMP / str(uid)).unlink(missing_ok=True)
    x("delete from files where id=?", (uid,))
    return {"ok": True}


@app.get("/api/files/{fid}/{name}")
async def get_file(fid: int, name: str, request: Request, dl: int = 0):
    d = auth(request)
    f = q1("select * from files where id=? and complete=1", (fid,))
    if not f or not can_access(d, f["chat_id"]):
        raise HTTPException(404, "файл не найден")
    mime = f["mime"]
    # активное содержимое (html/svg/js) никогда не показываем на нашем домене
    risky = any(k in mime for k in ("html", "svg", "xml", "javascript", "ecmascript"))
    if risky:
        mime = "application/octet-stream"
    resp = FileResponse(FILES / str(fid), media_type=mime, filename=f["name"],
                        content_disposition_type="attachment" if (dl or risky) else "inline")
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["Content-Security-Policy"] = "sandbox; default-src 'none'; img-src 'self'; media-src 'self'"
    resp.headers["Cache-Control"] = "private, max-age=31536000, immutable"
    return resp


@app.get("/api/health")
async def health():
    return {"ok": True}


app.mount("/", StaticFiles(directory=STATIC, html=True), name="static")


asgi = SourceFilter(app)
log.info("фильтр источников: %s", ALLOW_FROM)


# ---------------------------------------------------------------- CLI

USAGE = """Команды:
  python app.py invite         — код подключения нового своего устройства (1 час)
  python app.py devices        — список устройств
  python app.py restore <id>   — код восстановления сессии устройства <id> (1 час)"""

if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    db()
    if cmd == "invite":
        inv = create_invite("device", None, None, ttl=3600)
        print(f"Код подключения своего устройства: {inv['code']} (одноразовый, действует 1 час)")
    elif cmd == "devices":
        for d in q("select * from devices order by id"):
            state = "отключено" if d["revoked"] else ("своё" if d["is_admin"] else "гость")
            seen = time.strftime("%Y-%m-%d %H:%M", time.localtime(d["last_seen"]))
            print(f"#{d['id']:<4} {d['name']:<30} {state:<10} был в сети {seen}")
    elif cmd == "restore" and len(sys.argv) > 2 and sys.argv[2].isdigit():
        d = q1("select * from devices where id=?", (int(sys.argv[2]),))
        if not d:
            sys.exit("нет такого устройства, см. python app.py devices")
        inv = create_invite("restore", None, None, ttl=3600, device_id=d["id"])
        print(f"Код восстановления «{d['name']}»: {inv['code']} (одноразовый, действует 1 час)")
        print("Введите его на экране входа. Старая сессия этого устройства перестанет работать.")
    else:
        print(USAGE)
