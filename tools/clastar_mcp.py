#!/usr/bin/env python3
"""Lightweight MCP stdio bridge for Clastar Studio (Pixel Workshop) assets.

Reads the synced asset index from ~/.clastar-studio/dsh-bridge/index.json
(or CLASTAR_DSH_BRIDGE_DIR) and exposes read/lookup/copy tools so coding
agents & DSH use artist-authored textures and Blockbench models verbatim
instead of hallucinating file paths or regenerating textures.

It also hosts a loopback action queue (default http://127.0.0.1:8765) so the
running workshop page can be asked to do READ-ONLY work: probe its state,
render a block preview PNG, list a card's texture layers, read the active
texture context, or open lightweight recolor candidates in the workshop.
The page polls the queue itself, which keeps the pure-static build working
(no backend). No write operation (pixels / cards / export) is exposed.

Legacy actions keep the CORS-only loopback path. Texture-context and
texture-variant actions additionally require an opt-in pairing key:
CLASTAR_MCP_PAIRING_KEY (32+ chars from [A-Za-z0-9_-]). The paired browser
session sends that key in X-Clastar-MCP-Key and a per-pairing
X-Clastar-MCP-Client id; texture jobs live in a separate in-memory queue and
never touch the audit JSON files. No image bytes are returned to the MCP
client: candidates are opened in the workshop and only lightweight metadata
is passed back.
"""
import base64
import collections
import contextlib
import hmac
import http.server
import json
import os
import pathlib
import queue
import re
import shutil
import stat
import sys
import threading
import time
import urllib.parse
import uuid

SERVER_INFO = {
    'name': 'clastar-studio-assets',
    'version': '0.3.0',
}
PROTOCOL_VERSION = '2024-11-05'
INSTANCE_ID = uuid.uuid4().hex


def bridge_dir():
    raw = os.environ.get('CLASTAR_DSH_BRIDGE_DIR', '').strip()
    if raw:
        return pathlib.Path(raw).expanduser().resolve()
    return (pathlib.Path.home() / '.clastar-studio' / 'dsh-bridge').resolve()


def load_index():
    root = bridge_dir()
    idx_file = root / 'index.json'
    if not idx_file.is_file():
        return None, root
    data = json.loads(idx_file.read_text(encoding='utf-8'))
    return data, root


def _safe_rel(rel):
    if not isinstance(rel, str):
        return None
    norm = rel.replace('\\', '/').strip()
    if not norm or norm.startswith('/') or ':' in norm or '\x00' in norm:
        return None
    parts = [p for p in norm.split('/') if p]
    if not parts or any(p in ('.', '..') for p in parts):
        return None
    return pathlib.PurePosixPath(*parts).as_posix()


def _resolve_entry(data, root, ref='', asset_id='', name=''):
    assets = data.get('assets') or []
    models = data.get('models') or []
    files_root = root / 'files'

    for a in assets:
        if (ref and a.get('ref') == ref) or (asset_id and a.get('id') == asset_id) or (name and a.get('name') == name):
            item = dict(a)
            item['resolvedFiles'] = [
                {
                    'relPath': p,
                    'absPath': str((files_root / _safe_rel(p)).resolve()) if _safe_rel(p) else None,
                    'exists': bool(_safe_rel(p) and (files_root / _safe_rel(p)).is_file()),
                }
                for p in (a.get('paths') or [])
            ]
            return 'asset', item

    for m in models:
        if (ref and m.get('ref') == ref) or (asset_id and m.get('id') == asset_id) or (name and m.get('name') == name):
            item = dict(m)
            item['resolvedParts'] = [
                {
                    'id': p.get('id'),
                    'ref': p.get('ref'),
                    'name': p.get('name'),
                    'role': p.get('role'),
                    'relPath': p.get('path'),
                    'absPath': str((files_root / _safe_rel(p.get('path', ''))).resolve()) if _safe_rel(p.get('path', '')) else None,
                    'exists': bool(_safe_rel(p.get('path', '')) and (files_root / _safe_rel(p.get('path', ''))).is_file()),
                }
                for p in (m.get('parts') or [])
            ]
            return 'model', item

        for p in (m.get('parts') or []):
            if (ref and p.get('ref') == ref) or (asset_id and p.get('id') == asset_id):
                rel = _safe_rel(p.get('path', ''))
                item = dict(p)
                item['absPath'] = str((files_root / rel).resolve()) if rel else None
                item['exists'] = bool(rel and (files_root / rel).is_file())
                return 'model_part', item

    return None, None


def _text_result(payload, is_error=False):
    text = json.dumps(payload, ensure_ascii=False, indent=2) if not isinstance(payload, str) else payload
    return {'content': [{'type': 'text', 'text': text}], 'isError': is_error}

# ═══════════════════════════════════════════════════════════════════════════
# 只读动作通道（MCP ←→ 像素工坊）
# ---------------------------------------------------------------------------
# 纯静态站没有后端，页面自己也开不了 HTTP 服务，所以由 MCP 脚本在回环地址上
# 起一个队列端点（默认 127.0.0.1:8765）：
#     工坊页面  ──GET  /api/dsh/queue/pending ──▶ 取任务
#     工坊页面  ──POST /api/dsh/queue/reply   ──▶ 回结果
# 旧只读任务提交时落盘到 <bridge>/pending/<uuid>.json、回包落盘到
# <bridge>/reply/<uuid>.json，便于人工排查；任务结束（完成 / 超时 / 异常）
# 立刻删掉 pending 文件（RAII，见 ActionQueue.submit 的 finally）。
# 纹理候选任务只在内存队列里流转：不落 pending/reply JSON，日志不记参数。
# 只绑定 127.0.0.1；旧接口继续只接受本机页面 Origin，配对接口额外要求
# X-Clastar-MCP-Key + X-Clastar-MCP-Client + 回环 Host/Origin。
# ═══════════════════════════════════════════════════════════════════════════

ACTION_PROTOCOL = 'clastar.dsh.action/v1'
LEGACY_ACTION_OPS = ('probe', 'render_block', 'get_layers')
TEXTURE_ACTION_OPS = ('get_texture_context', 'preview_texture_variants')
ACTION_OPS = LEGACY_ACTION_OPS + TEXTURE_ACTION_OPS
QUEUE_SERVER_ID = 'clastar-dsh-queue'
PAIRING_KEY_ENV = 'CLASTAR_MCP_PAIRING_KEY'
PAIRING_KEY_HEADER = 'X-Clastar-MCP-Key'
PAIRING_CLIENT_HEADER = 'X-Clastar-MCP-Client'
PAIRING_KEY_RE = re.compile(r'^[A-Za-z0-9_-]{32,128}$')
PAIRING_CLIENT_RE = re.compile(r'^[0-9a-fA-F]{32}$')
TEXTURE_SCOPES = ('texture', 'legacy', 'all')
MAX_TEXTURE_VARIANTS = 4
MAX_TEXTURE_COLORS = 64
MAX_TEXTURE_RESULT_BYTES = 64 * 1024
HEX_COLOR_RE = re.compile(r'^#[0-9a-f]{6}$')


def _env_num(name, default, cast=float):
    raw = str(os.environ.get(name, '') or '').strip()
    if not raw:
        return default
    try:
        value = cast(raw)
    except (TypeError, ValueError):
        return default
    return value if value > 0 else default


ACTION_CAPACITY = int(_env_num('CLASTAR_DSH_QUEUE_CAPACITY', 32, int))
ACTION_TIMEOUT = float(_env_num('CLASTAR_DSH_QUEUE_TIMEOUT', 30.0, float))
POLLER_STALE_SECONDS = float(_env_num('CLASTAR_DSH_QUEUE_STALE', 12.0, float))
QUEUE_BASE_PORT = int(_env_num('CLASTAR_DSH_QUEUE_PORT', 8765, int))
QUEUE_PORT_TRIES = int(_env_num('CLASTAR_DSH_QUEUE_PORTS', 10, int))
PAIRING_LEASE_SECONDS = min(120.0, max(5.0, float(_env_num('CLASTAR_DSH_LEASE_SECONDS', 15.0))))
MAX_REPLY_BODY = 24 * 1024 * 1024
PNG_SIGNATURE = b'\x89PNG\r\n\x1a\n'


def queue_dirs():
    root = bridge_dir()
    return {
        'root': root,
        'pending': root / 'pending',
        'reply': root / 'reply',
        'renders': root / 'renders',
    }


def _ensure_dir(path):
    try:
        path.mkdir(parents=True, exist_ok=True)
        return True
    except OSError:
        return False


def _write_json_file(path, payload):
    _ensure_dir(path.parent)
    tmp = path.with_name(path.name + '.tmp')
    try:
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding='utf-8')
        os.replace(str(tmp), str(path))
        return True
    except OSError:
        return False


def _remove_file(path):
    try:
        path.unlink()
        return True
    except OSError:
        return False


def _queue_log(line):
    log_path = bridge_dir() / 'queue.log'
    try:
        _ensure_dir(log_path.parent)
        if log_path.is_file() and log_path.stat().st_size > 1024 * 1024:
            _remove_file(log_path)
        stamp = time.strftime('%Y-%m-%d %H:%M:%S')
        with log_path.open('a', encoding='utf-8') as fh:
            fh.write(stamp + ' ' + line + '\n')
    except OSError:
        pass


def _slug(text, fallback='asset'):
    clean = re.sub(r'[^a-z0-9_.-]+', '_', str(text or '').strip().lower()).strip('_')
    return clean or fallback


def _clamp_int(raw, low, high):
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        return low
    return max(low, min(high, value))


def pairing_key_state():
    """返回 ('valid'|'missing'|'invalid', key)。key 只在 valid 时非 None。"""
    raw = os.environ.get(PAIRING_KEY_ENV, '')
    if not raw:
        return 'missing', None
    if PAIRING_KEY_RE.fullmatch(raw):
        return 'valid', raw
    return 'invalid', None


def pairing_enabled():
    return pairing_key_state()[0] == 'valid'


def pairing_key_ok(supplied):
    """常量时间校验配对密钥；未配置/配置非法时永远 false（不降级）。"""
    state, key = pairing_key_state()
    if state != 'valid' or not isinstance(supplied, str):
        return False
    supplied = supplied.strip()
    if not supplied:
        return False
    return hmac.compare_digest(supplied, key)


def normalize_client_id(raw):
    if not isinstance(raw, str):
        return None
    raw = raw.strip()
    if not PAIRING_CLIENT_RE.fullmatch(raw):
        return None
    return raw.lower()


class QueueBusy(Exception):
    """并发槽位已满，任务根本没有提交。"""


class ActionJob(object):
    """一次请求/响应：UUID + 一次性结果槽（等价于 BuilderMCP 的 oneshot::Sender）。"""

    __slots__ = (
        'id', 'op', 'args', 'created_at', 'requires_pairing',
        'pairing_epoch', 'delivered_to', 'delivered_at', 'replied', '_slot',
    )

    def __init__(self, op, args):
        self.id = uuid.uuid4().hex
        self.op = op
        self.args = args or {}
        self.created_at = time.time()
        self.requires_pairing = op in TEXTURE_ACTION_OPS
        self.pairing_epoch = 0
        self.delivered_to = None
        self.delivered_at = None
        self.replied = False
        self._slot = queue.Queue(maxsize=1)

    def public(self):
        return {
            'id': self.id,
            'op': self.op,
            'args': self.args,
            'protocol': ACTION_PROTOCOL,
            'instanceId': INSTANCE_ID,
            'requiresPairing': self.requires_pairing,
            'createdAt': self.created_at,
        }

    def deliver(self, payload):
        try:
            self._slot.put_nowait(payload)
            return True
        except queue.Full:
            return False

    def wait(self, timeout):
        try:
            return self._slot.get(timeout=max(0.0, float(timeout)))
        except queue.Empty:
            return None


class ActionQueue(object):
    """待办队列 + 并发上限 + 统计。所有状态都在锁里改。

    纹理候选动作与旧只读动作分队列：无 key 的轮询只拿旧队列，带 key 的
    配对轮询只能拿纹理队列（scope=all 时两者都拿）。纹理任务不落盘。
    """

    _EXPIRED_LIMIT = 256

    def __init__(self, capacity=None, timeout=None):
        self.capacity = int(capacity or ACTION_CAPACITY)
        self.timeout = float(timeout or ACTION_TIMEOUT)
        self._lock = threading.Lock()
        self._pending_cond = threading.Condition()
        self._jobs = {}
        self._legacy_pending = collections.deque()
        self._texture_pending = collections.deque()
        self._slots = threading.BoundedSemaphore(self.capacity)
        self._last_poll = 0.0
        self._last_legacy_poll = 0.0
        self._last_paired_poll = 0.0
        self._started_at = time.time()
        self._pairing_epoch = 0
        self._lease = {'clientId': None, 'expiresAt': 0.0, 'claimedAt': 0.0}
        self._expired_texture_jobs = collections.OrderedDict()
        self._stats = {
            'submitted': 0,
            'delivered': 0,
            'replies': 0,
            'timeouts': 0,
            'busy': 0,
            'unknownReplies': 0,
            'textureSubmitted': 0,
            'textureDelivered': 0,
            'pairedReplies': 0,
            'forbiddenReplies': 0,
            'notDeliveredReplies': 0,
            'sessionMismatchReplies': 0,
            'jobExpiredReplies': 0,
            'leaseClaims': 0,
            'leaseConflicts': 0,
            'pairingCancels': 0,
        }

    def _mark_expired_locked(self, job_id):
        self._expired_texture_jobs[job_id] = time.time()
        while len(self._expired_texture_jobs) > self._EXPIRED_LIMIT:
            self._expired_texture_jobs.popitem(last=False)

    def _cancel_stale_texture_jobs(self, reason_code, reason_message):
        """租约释放/换页时立刻取消旧 epoch 的纹理任务，不让 MCP 等到超时。"""
        canceled = []
        with self._lock:
            for job in list(self._jobs.values()):
                if not job.requires_pairing or job.replied:
                    continue
                if job.pairing_epoch == self._pairing_epoch:
                    continue
                job.replied = True
                self._mark_expired_locked(job.id)
                canceled.append(job)
                self._stats['pairingCancels'] += 1
        if not canceled:
            return
        for job in canceled:
            job.deliver({
                'id': job.id,
                'ok': False,
                'code': reason_code,
                'error': reason_message,
                'protocol': ACTION_PROTOCOL,
            })
        with self._pending_cond:
            for job in canceled:
                try:
                    self._texture_pending.remove(job)
                except ValueError:
                    pass
            self._pending_cond.notify_all()

    # -- 提交（RAII：不论成功 / 超时 / 抛异常，离开 with 就释放槽位并删群落盘文件） --
    @contextlib.contextmanager
    def submit(self, op, args):
        if not self._slots.acquire(timeout=5.0):
            with self._lock:
                self._stats['busy'] += 1
            raise QueueBusy('动作队列并发已满（上限 %d），请稍后重试' % self.capacity)
        job = ActionJob(op, args)
        try:
            with self._lock:
                job.pairing_epoch = self._pairing_epoch
                self._jobs[job.id] = job
                self._stats['submitted'] += 1
                if job.requires_pairing:
                    self._stats['textureSubmitted'] += 1
            # 旧任务保留人工审计落盘；纹理任务只走内存，绝不落颜色/元数据。
            if not job.requires_pairing:
                _write_json_file(queue_dirs()['pending'] / (job.id + '.json'), job.public())
            with self._pending_cond:
                if job.requires_pairing:
                    self._texture_pending.append(job)
                else:
                    self._legacy_pending.append(job)
                self._pending_cond.notify_all()
            _queue_log('submit %s %s' % (job.op, job.id))
            yield job
        finally:
            with self._lock:
                self._jobs.pop(job.id, None)
                if job.requires_pairing and not job.replied:
                    self._mark_expired_locked(job.id)
            with self._pending_cond:
                for pending in (self._legacy_pending, self._texture_pending):
                    try:
                        pending.remove(job)
                    except ValueError:
                        pass
            if not job.requires_pairing:
                _remove_file(queue_dirs()['pending'] / (job.id + '.json'))
            self._slots.release()

    def _paired_session_matches_locked(self, client_id):
        return (bool(client_id)
                and self._lease_active_locked()
                and self._lease['clientId'] == client_id)

    def _drain_for_poll_locked(self, scope, limit, client_id):
        """在 _pending_cond + _lock 同时持有时出队。

        先确认本次轮询的 client/epoch 仍有效，再从队首取任务；过期 epoch
        的纹理任务只会被移除/标记超时，绝不会被新窗口的悬挂轮询取走后丢弃。
        调用方必须先确认 session 仍匹配；本函数不碰不匹配会话的队列。
        """
        texture = self._texture_pending if scope in ('texture', 'all') else None
        legacy = self._legacy_pending if scope in ('legacy', 'all') else None
        picked = []
        while len(picked) < limit:
            progressed = False
            if texture and texture:
                job = texture[0]
                if job.requires_pairing and job.pairing_epoch != self._pairing_epoch:
                    texture.popleft()
                    self._mark_expired_locked(job.id)
                    progressed = True
                    continue
                texture.popleft()
                if job.id in self._jobs:
                    if job.requires_pairing:
                        job.delivered_to = client_id
                        job.delivered_at = time.time()
                        self._stats['textureDelivered'] += 1
                    picked.append(job)
                progressed = True
            if len(picked) < limit and legacy and legacy:
                job = legacy.popleft()
                if job.id in self._jobs:
                    picked.append(job)
                progressed = True
            if not progressed:
                break
        if picked:
            self._stats['delivered'] += len(picked)
        return picked

    def next_jobs(self, max_jobs=4, wait_ms=1200, scope='legacy', client_id=None):
        """工坊轮询取任务；长轮询只等待 scope 允许的队列。

        scope='legacy' 只取旧只读动作，'texture' 只取配对纹理动作，
        'all' 交替取两类。未配对请求永远不能被路由到 'texture'。

        出队与 active client/epoch 校验在同一把锁内完成：配对窗口被
        释放/接管后，旧的长轮询不会再 popleft 新窗口的纹理任务。
        """
        if scope not in TEXTURE_SCOPES:
            scope = 'legacy'
        if client_id is None:
            # 队列层兜底：无配对 client 的轮询永远不能触碰纹理队列。
            scope = 'legacy'
        now = time.time()
        with self._lock:
            session_ok = True if client_id is None else self._paired_session_matches_locked(client_id)
            self._last_poll = now
            if scope in ('legacy', 'all') and session_ok:
                self._last_legacy_poll = now
            if scope in ('texture', 'all') and client_id is not None and session_ok:
                self._last_paired_poll = now
        out = []
        deadline = time.monotonic() + max(0, int(wait_ms)) / 1000.0
        while len(out) < max_jobs:
            with self._pending_cond:
                with self._lock:
                    if client_id is not None and not self._paired_session_matches_locked(client_id):
                        # 会话已释放/换页：不要碰任何队列，直接让调用方结束。
                        break
                    picked = self._drain_for_poll_locked(scope, max_jobs - len(out), client_id)
                if not picked:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    self._pending_cond.wait(remaining)
                    continue
            out.extend(picked)
        return out

    def deliver(self, job_id, payload, paired=False, client_id=None):
        """回包。纹理任务必须来自已配对且领取过该任务的同一客户端。"""
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                if paired and job_id in self._expired_texture_jobs:
                    self._stats['jobExpiredReplies'] += 1
                    return 'expired'
                self._stats['unknownReplies'] += 1
                return 'unknown'
            if job.requires_pairing:
                if not paired:
                    self._stats['forbiddenReplies'] += 1
                    return 'forbidden'
                if (not client_id
                        or job.pairing_epoch != self._pairing_epoch
                        or not self._lease_active_locked()
                        or self._lease['clientId'] != client_id):
                    self._stats['sessionMismatchReplies'] += 1
                    return 'session_mismatch'
                if job.delivered_to is None:
                    self._stats['notDeliveredReplies'] += 1
                    return 'not_delivered'
                if client_id != job.delivered_to:
                    self._stats['sessionMismatchReplies'] += 1
                    return 'session_mismatch'
            job.replied = True
            if job.requires_pairing:
                self._stats['pairedReplies'] += 1
            else:
                self._stats['replies'] += 1
        job.deliver(payload)
        if job.requires_pairing:
            # 不落 reply JSON：回包含颜色映射/元数据，只在内存里传递。
            _queue_log('reply-texture %s %s ok=%s' % (job.op, job_id, bool(payload.get('ok'))))
            return 'delivered'
        audit = dict(payload)
        result = audit.get('result')
        if isinstance(result, dict) and 'dataUrl' in result:
            slim = dict(result)
            slim['dataUrlBytes'] = len(str(slim.pop('dataUrl') or ''))
            audit['result'] = slim
        _write_json_file(queue_dirs()['reply'] / (job_id + '.json'), audit)
        _queue_log('reply %s %s ok=%s' % (job.op, job_id, bool(payload.get('ok'))))
        return 'delivered'

    def note_timeout(self):
        with self._lock:
            self._stats['timeouts'] += 1

    # ── 配对会话租约：同一时刻只允许一个页面持有纹理候选会话 ──────────────
    def _lease_active_locked(self, now=None):
        now = time.time() if now is None else now
        return bool(self._lease['clientId']) and self._lease['expiresAt'] > now

    def has_paired_session(self):
        with self._lock:
            return self._lease_active_locked()

    def claim_session(self, client_id):
        """hello 配对：抢占/续租。返回 (status, retry_after_seconds)。"""
        now = time.time()
        changed = False
        with self._lock:
            active = self._lease_active_locked(now)
            if active and self._lease['clientId'] != client_id:
                self._stats['leaseConflicts'] += 1
                return 'conflict', max(0.0, self._lease['expiresAt'] - now)
            changed = self._lease['clientId'] != client_id
            if changed:
                self._pairing_epoch += 1
                self._last_paired_poll = 0.0
            self._lease = {
                'clientId': client_id,
                'expiresAt': now + PAIRING_LEASE_SECONDS,
                'claimedAt': now,
            }
            self._stats['leaseClaims'] += 1
        if changed:
            # 新窗口接管：旧 epoch 的任务立即失败，且不能再被新轮询领取。
            self._cancel_stale_texture_jobs(
                'E_PAIR_SESSION_REPLACED',
                '纹理候选会话已被新窗口接管，旧候选任务已取消',
            )
        return 'ok', 0.0

    def renew_session(self, client_id):
        """pending/reply 续租。返回 (status, retry_after_seconds)。"""
        now = time.time()
        expired = False
        with self._lock:
            if not self._lease['clientId']:
                return 'missing', 0.0
            if self._lease['clientId'] != client_id:
                self._stats['leaseConflicts'] += 1
                return 'conflict', max(0.0, self._lease['expiresAt'] - now)
            if self._lease['expiresAt'] <= now:
                self._lease = {'clientId': None, 'expiresAt': 0.0, 'claimedAt': 0.0}
                self._pairing_epoch += 1
                self._last_paired_poll = 0.0
                expired = True
            else:
                self._lease['expiresAt'] = now + PAIRING_LEASE_SECONDS
        if expired:
            self._cancel_stale_texture_jobs(
                'E_PAIR_SESSION_EXPIRED',
                '纹理候选会话租约已过期，候选任务已取消；请重新 hello 配对',
            )
            return 'expired', 0.0
        return 'ok', 0.0

    def release_session(self, client_id):
        """显式断开纹理候选会话。返回 (status, retry_after_seconds)。"""
        now = time.time()
        with self._lock:
            if self._lease_active_locked(now) and self._lease['clientId'] != client_id:
                self._stats['leaseConflicts'] += 1
                return 'conflict', max(0.0, self._lease['expiresAt'] - now)
            self._lease = {'clientId': None, 'expiresAt': 0.0, 'claimedAt': 0.0}
            self._pairing_epoch += 1
            self._last_paired_poll = 0.0
        self._cancel_stale_texture_jobs(
            'E_PAIR_SESSION_RELEASED',
            '纹理候选会话已断开，候选任务已取消',
        )
        return 'released', 0.0

    def has_legacy_poller(self, stale=None):
        limit = POLLER_STALE_SECONDS if stale is None else float(stale)
        return (time.time() - self._last_legacy_poll) <= limit

    def has_poller(self, stale=None):
        # 兼容旧调用：只代表有页面在轮询旧只读动作。
        return self.has_legacy_poller(stale)

    def has_paired_poller(self, stale=None):
        limit = POLLER_STALE_SECONDS if stale is None else float(stale)
        with self._lock:
            active = self._lease_active_locked()
        return active and (time.time() - self._last_paired_poll) <= limit

    def stats(self):
        with self._lock:
            snap = dict(self._stats)
            inflight = len(self._jobs)
            lease_active = self._lease_active_locked()
            lease_expires = self._lease['expiresAt'] if lease_active else None
        with self._pending_cond:
            legacy_pending = len(self._legacy_pending)
            texture_pending = len(self._texture_pending)
        snap.update({
            'protocol': ACTION_PROTOCOL,
            'instanceId': INSTANCE_ID,
            'capacity': self.capacity,
            'inflight': inflight,
            'pendingLegacy': legacy_pending,
            'pendingTexture': texture_pending,
            'timeoutSeconds': self.timeout,
            'lastPollAt': self._last_poll or None,
            'lastLegacyPollAt': self._last_legacy_poll or None,
            'lastPairedPollAt': self._last_paired_poll or None,
            'pollerAlive': self.has_legacy_poller(),
            'pollerPairedAlive': self.has_paired_poller(),
            'pairedSessionActive': lease_active,
            'leaseExpiresAt': lease_expires,
            'leaseSeconds': PAIRING_LEASE_SECONDS,
            'texturePairing': pairing_enabled(),
            'startedAt': self._started_at,
        })
        return snap


# ── 回环 HTTP 端点（只接受本机页面 Origin，只绑定 127.0.0.1） ───────────────

_ALLOWED_ORIGIN_PREFIXES = (
    'http://127.0.0.1',
    'http://localhost',
    'http://[::1]',
    'https://127.0.0.1',
    'https://localhost',
    'http://tauri.localhost',
    'https://tauri.localhost',
)


def _origin_allowed(origin):
    """旧只读接口兼容：保留既有宽泛行为（包括 file:// 的 null）。"""
    if not origin:
        return True
    raw = str(origin).strip().lower()
    if raw == 'null':
        return True
    for item in str(os.environ.get('CLASTAR_DSH_QUEUE_ORIGINS', '') or '').split(','):
        item = item.strip().lower()
        if not item:
            continue
        if item.endswith('*') and raw.startswith(item[:-1]):
            return True
        if raw == item:
            return True
    for prefix in _ALLOWED_ORIGIN_PREFIXES:
        if raw == prefix or raw.startswith(prefix + ':'):
            return True
    return False


def _parsed_origin(origin):
    raw = str(origin or '').strip()
    if not raw or raw.lower() == 'null':
        return None
    try:
        parts = urllib.parse.urlsplit(raw)
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    if scheme not in ('http', 'https'):
        return None
    if parts.username or parts.password:
        return None
    if parts.path not in ('', '/') or parts.query or parts.fragment:
        return None
    host = (parts.hostname or '').lower()
    if not host:
        return None
    try:
        port = parts.port
    except ValueError:
        return None
    if port is None:
        port = 443 if scheme == 'https' else 80
    return scheme, host, port


def _pairing_origin_allowed(origin):
    """配对请求的严格来源校验：不用宽泛前缀，明确拒绝 Origin: null。

    接受应用现有的 HTTP 回环来源（127.0.0.1 / localhost / [::1] /
    tauri.localhost），以及 CLASTAR_DSH_QUEUE_ORIGINS 里逐字配置的
    exact origin（通配项只保留给旧接口）。
    """
    parsed = _parsed_origin(origin)
    if parsed is None:
        return False
    _, host, _ = parsed
    if host in ('127.0.0.1', 'localhost', '::1', 'tauri.localhost'):
        return True
    for item in str(os.environ.get('CLASTAR_DSH_QUEUE_ORIGINS', '') or '').split(','):
        item = item.strip()
        if not item or item.endswith('*'):
            continue
        if _parsed_origin(item) == parsed:
            return True
    return False


class _ActionHTTPServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, addr, handler, action_queue):
        super().__init__(addr, handler)
        self.action_queue = action_queue

    def handle_error(self, request, client_address):
        """页面刷新 / 关标签会打断长轮询，这类断连不该在 MCP stderr 里刷 traceback。"""
        exc = sys.exc_info()[1]
        _queue_log('http-error %s %r' % (client_address[1] if client_address else '?', exc))


class _ActionHandler(http.server.BaseHTTPRequestHandler):
    server_version = QUEUE_SERVER_ID + '/0.3'
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        return

    def _origin(self):
        return str(self.headers.get('Origin') or '').strip()

    def _origin_ok(self):
        return _origin_allowed(self._origin())

    def _reject_bad_origin(self):
        payload = {'ok': False, 'error': 'origin not allowed'}
        if self.headers.get(PAIRING_KEY_HEADER) is not None:
            # 带配对头的请求即使在外层旧 Origin 闸门失败，也使用配对语义 code。
            payload['code'] = 'E_PAIR_ORIGIN'
        return self._send_json(403, payload, with_cors=False)

    def _host_ok(self):
        """配对请求只认实际监听的 127.0.0.1/localhost authority。"""
        raw = str(self.headers.get('Host') or '').strip().lower()
        if not raw:
            return False
        port = self.server.server_address[1]
        return raw in {
            '127.0.0.1:%d' % port,
            'localhost:%d' % port,
            '[::1]:%d' % port,
        }

    def _cors(self):
        origin = self._origin()
        self.send_header('Access-Control-Allow-Origin', origin or '*')
        if origin:
            self.send_header('Vary', 'Origin')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers',
                         'Content-Type, %s, %s' % (PAIRING_KEY_HEADER, PAIRING_CLIENT_HEADER))
        self.send_header('Access-Control-Max-Age', '600')

    def _send_json(self, code, payload, with_cors=True):
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        try:
            self.send_response(code)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            if with_cors:
                self._cors()
            self.end_headers()
            if self.command != 'HEAD':
                self.wfile.write(body)
        except OSError:
            # 对端已经关掉（刷新页面时打断长轮询）——直接放弃这次响应
            self.close_connection = True

    def _pairing_request(self):
        """校验可选配对头。

        返回 (ctx, error)。没有 key 头 => 旧接口（ctx.paired=False）；
        一旦带 key 头就必须完全匹配，错误 key 直接 403，绝不降级到旧接口。
        配对请求额外要求回环 Host、非空且允许的 Origin、32 位 hex client。
        """
        raw_key = self.headers.get(PAIRING_KEY_HEADER)
        if raw_key is None:
            return {'paired': False, 'clientId': None}, None
        if not pairing_enabled():
            return None, (403, {
                'ok': False,
                'code': 'E_PAIR_DISABLED',
                'error': 'pairing is not configured on this MCP server',
            })
        if not pairing_key_ok(raw_key):
            return None, (403, {
                'ok': False,
                'code': 'E_PAIR_KEY',
                'error': 'invalid pairing key',
            })
        if not self._host_ok():
            return None, (403, {
                'ok': False,
                'code': 'E_PAIR_HOST',
                'error': 'host is not the loopback authority',
            })
        if not _pairing_origin_allowed(self._origin()):
            return None, (403, {
                'ok': False,
                'code': 'E_PAIR_ORIGIN',
                'error': 'origin not allowed',
            })
        client_id = normalize_client_id(self.headers.get(PAIRING_CLIENT_HEADER))
        if not client_id:
            return None, (400, {
                'ok': False,
                'code': 'E_PAIR_CLIENT',
                'error': 'missing or invalid X-Clastar-MCP-Client (32 hex)',
            })
        return {'paired': True, 'clientId': client_id}, None

    def _renew_pairing(self, ctx):
        action_queue = self.server.action_queue
        status, retry = action_queue.renew_session(ctx['clientId'])
        if status == 'ok':
            return None
        if status == 'missing':
            return 409, {
                'ok': False,
                'code': 'E_PAIR_REQUIRED',
                'error': 'texture session is not paired',
                'hint': 'call GET /api/dsh/queue/hello with the same key and client id first',
            }
        if status == 'expired':
            return 409, {
                'ok': False,
                'code': 'E_PAIR_SESSION_EXPIRED',
                'error': 'texture session lease expired',
                'hint': 'call hello again to claim a fresh lease',
            }
        return 409, {
            'ok': False,
            'code': 'E_PAIR_LEASE_CONFLICT',
            'error': 'texture session is held by another client',
            'retryAfterSeconds': round(float(retry), 3),
        }

    def _hello_payload(self, ctx):
        action_queue = self.server.action_queue
        state = _ACTION_SERVER_STATE or {}
        paired = bool(ctx and ctx.get('paired'))
        payload = {
            'ok': True,
            'server': QUEUE_SERVER_ID,
            'protocol': ACTION_PROTOCOL,
            'version': SERVER_INFO['version'],
            'instanceId': INSTANCE_ID,
            'port': state.get('port'),
            'ops': list(ACTION_OPS),
            'legacyOps': list(LEGACY_ACTION_OPS),
            'textureOps': list(TEXTURE_ACTION_OPS),
            'pendingScopes': list(TEXTURE_SCOPES),
            'pairingHeader': PAIRING_KEY_HEADER,
            'clientHeader': PAIRING_CLIENT_HEADER,
            'texturePairing': pairing_enabled(),
            'paired': paired,
            'timeoutSeconds': action_queue.timeout,
            'capacity': action_queue.capacity,
            'bridgeDir': str(bridge_dir()),
        }
        # 无 key 的自动发现 hello 只给能力布尔，不暴露当前配对会话状态。
        if paired:
            lease = action_queue.stats().get('leaseExpiresAt')
            payload['textureSessionActive'] = action_queue.has_paired_session()
            payload['leaseExpiresAt'] = lease
        return payload

    def do_OPTIONS(self):
        if not self._origin_ok():
            self.send_response(403)
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        self.send_response(204)
        self._cors()
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        parts = urllib.parse.urlsplit(self.path)
        path = parts.path
        if not self._origin_ok():
            return self._reject_bad_origin()
        action_queue = self.server.action_queue
        if path == '/api/dsh/queue/hello':
            ctx, error = self._pairing_request()
            if error is not None:
                return self._send_json(*error)
            query = urllib.parse.parse_qs(parts.query)
            release = str((query.get('release') or [''])[0]).strip().lower() in ('1', 'true', 'yes')
            if ctx['paired'] and release:
                status, retry = action_queue.release_session(ctx['clientId'])
                if status == 'conflict':
                    return self._send_json(409, {
                        'ok': False,
                        'code': 'E_PAIR_LEASE_CONFLICT',
                        'error': 'texture session is held by another client',
                        'retryAfterSeconds': round(float(retry), 3),
                    })
                payload = self._hello_payload(None)
                payload['released'] = status == 'released'
                return self._send_json(200, payload)
            if ctx['paired']:
                status, retry = action_queue.claim_session(ctx['clientId'])
                if status != 'ok':
                    return self._send_json(409, {
                        'ok': False,
                        'code': 'E_PAIR_LEASE_CONFLICT',
                        'error': 'texture session is held by another client',
                        'retryAfterSeconds': round(float(retry), 3),
                    })
            return self._send_json(200, self._hello_payload(ctx))
        if path == '/api/dsh/queue/pending':
            query = urllib.parse.parse_qs(parts.query)
            wait_ms = _clamp_int((query.get('wait') or ['0'])[0], 0, 5000)
            max_jobs = _clamp_int((query.get('max') or ['4'])[0], 1, 8)
            scope_raw = str((query.get('scope') or [''])[0]).strip().lower()
            ctx, error = self._pairing_request()
            if error is not None:
                return self._send_json(*error)
            if ctx['paired']:
                error = self._renew_pairing(ctx)
                if error is not None:
                    return self._send_json(*error)
                scope = scope_raw or 'texture'
                if scope not in TEXTURE_SCOPES:
                    return self._send_json(400, {
                        'ok': False,
                        'code': 'E_SCOPE',
                        'error': 'invalid scope: %s' % scope_raw,
                    })
                jobs = action_queue.next_jobs(
                    max_jobs=max_jobs,
                    wait_ms=wait_ms,
                    scope=scope,
                    client_id=ctx['clientId'],
                )
            else:
                if scope_raw in ('texture', 'all'):
                    return self._send_json(403, {
                        'ok': False,
                        'code': 'E_PAIR_REQUIRED',
                        'error': 'scope=%s requires texture pairing' % scope_raw,
                    })
                if scope_raw and scope_raw != 'legacy':
                    return self._send_json(400, {
                        'ok': False,
                        'code': 'E_SCOPE',
                        'error': 'invalid scope: %s' % scope_raw,
                    })
                scope = 'legacy'
                jobs = action_queue.next_jobs(max_jobs=max_jobs, wait_ms=wait_ms, scope=scope)
            return self._send_json(200, {
                'ok': True,
                'server': QUEUE_SERVER_ID,
                'protocol': ACTION_PROTOCOL,
                'instanceId': INSTANCE_ID,
                'scope': scope,
                'paired': ctx['paired'],
                'jobs': [job.public() for job in jobs],
                'serverTime': time.time(),
            })
        if path == '/api/dsh/queue/state':
            return self._send_json(200, {
                'ok': True,
                'server': QUEUE_SERVER_ID,
                'queue': action_queue.stats(),
                'dirs': {k: str(v) for k, v in queue_dirs().items()},
            })
        return self._send_json(404, {'ok': False, 'error': 'not found'})

    def do_POST(self):
        parts = urllib.parse.urlsplit(self.path)
        if parts.path != '/api/dsh/queue/reply':
            return self._send_json(404, {'ok': False, 'error': 'not found'})
        if not self._origin_ok():
            return self._reject_bad_origin()
        ctx, error = self._pairing_request()
        if error is not None:
            return self._send_json(*error)
        if ctx['paired']:
            error = self._renew_pairing(ctx)
            if error is not None:
                return self._send_json(*error)
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except (TypeError, ValueError):
            length = 0
        if length <= 0 or length > MAX_REPLY_BODY:
            return self._send_json(400, {'ok': False, 'error': 'invalid body size'})
        try:
            payload = json.loads(self.rfile.read(length).decode('utf-8'))
        except (UnicodeDecodeError, ValueError):
            return self._send_json(400, {'ok': False, 'error': 'invalid json'})
        if not isinstance(payload, dict):
            return self._send_json(400, {'ok': False, 'error': 'invalid payload'})
        job_id = str(payload.get('id') or '').strip()
        if not job_id:
            return self._send_json(400, {'ok': False, 'error': 'missing id'})
        claimed_instance = payload.get('instanceId')
        if claimed_instance is not None and str(claimed_instance).strip() != INSTANCE_ID:
            return self._send_json(409, {
                'ok': False,
                'code': 'E_INSTANCE_MISMATCH',
                'error': 'reply belongs to another MCP server instance',
                'id': job_id,
            })
        status = self.server.action_queue.deliver(
            job_id,
            payload,
            paired=ctx['paired'],
            client_id=ctx['clientId'],
        )
        if status == 'delivered':
            return self._send_json(200, {'ok': True, 'id': job_id, 'paired': ctx['paired']})
        if status == 'expired':
            return self._send_json(409, {
                'ok': False,
                'code': 'E_JOB_EXPIRED',
                'error': 'job already timed out; ignore this reply and keep the pairing session',
                'keepSession': True,
                'id': job_id,
            })
        if status == 'forbidden':
            return self._send_json(403, {
                'ok': False,
                'code': 'E_PAIR_REQUIRED',
                'error': 'pairing required for this action',
                'id': job_id,
            })
        if status == 'not_delivered':
            return self._send_json(409, {
                'ok': False,
                'code': 'E_JOB_NOT_DELIVERED',
                'error': 'job was not delivered to this paired session',
                'id': job_id,
            })
        if status == 'session_mismatch':
            return self._send_json(409, {
                'ok': False,
                'code': 'E_JOB_SESSION_MISMATCH',
                'error': 'job belongs to another paired session',
                'id': job_id,
            })
        return self._send_json(409, {
            'ok': False,
            'code': 'E_JOB_UNKNOWN',
            'error': 'unknown or expired job',
            'id': job_id,
        })


_ACTION_QUEUE = None
_ACTION_SERVER = None
_ACTION_SERVER_STATE = None
_ACTION_LOCK = threading.Lock()


def start_action_server():
    """起回环队列端点（幂等）。返回状态 dict，永不抛异常。"""
    global _ACTION_QUEUE, _ACTION_SERVER, _ACTION_SERVER_STATE
    with _ACTION_LOCK:
        if _ACTION_SERVER_STATE is not None:
            return _ACTION_SERVER_STATE
        flag = str(os.environ.get('CLASTAR_DSH_QUEUE_ENABLE', '1')).strip().lower()
        if flag in ('0', 'false', 'off', 'no'):
            _ACTION_SERVER_STATE = {'ok': False, 'disabled': True, 'error': 'CLASTAR_DSH_QUEUE_ENABLE 已关闭'}
            return _ACTION_SERVER_STATE
        action_queue = ActionQueue()
        server = None
        port = 0
        last_error = ''
        for offset in range(max(1, QUEUE_PORT_TRIES)):
            candidate = QUEUE_BASE_PORT + offset
            try:
                server = _ActionHTTPServer(('127.0.0.1', candidate), _ActionHandler, action_queue)
            except OSError as exc:
                server = None
                last_error = str(exc)
                continue
            port = candidate
            break
        if server is None:
            _ACTION_SERVER_STATE = {
                'ok': False,
                'error': '端口 %d..%d 全部不可用（%s）' % (QUEUE_BASE_PORT, QUEUE_BASE_PORT + QUEUE_PORT_TRIES - 1, last_error),
            }
            return _ACTION_SERVER_STATE
        thread = threading.Thread(target=server.serve_forever, name='clastar-dsh-queue', daemon=True)
        thread.start()
        _ACTION_QUEUE = action_queue
        _ACTION_SERVER = server
        pairing_state, _ = pairing_key_state()
        state = {
            'ok': True,
            'port': port,
            'url': 'http://127.0.0.1:%d' % port,
            'protocol': ACTION_PROTOCOL,
            'instanceId': INSTANCE_ID,
            'pid': os.getpid(),
            'startedAt': time.time(),
            'ops': list(ACTION_OPS),
            'legacyOps': list(LEGACY_ACTION_OPS),
            'textureOps': list(TEXTURE_ACTION_OPS),
            'texturePairing': pairing_state == 'valid',
            'leaseSeconds': PAIRING_LEASE_SECONDS,
            'dirs': {k: str(v) for k, v in queue_dirs().items()},
        }
        _ACTION_SERVER_STATE = state
        _write_json_file(bridge_dir() / 'queue.json', state)
        try:
            sys.stderr.write('[clastar-mcp] read-only action queue listening on %s (texturePairing=%s)\n' % (
                state['url'], state['texturePairing']))
            if pairing_state == 'invalid':
                sys.stderr.write('[clastar-mcp] CLASTAR_MCP_PAIRING_KEY is invalid; texture tools stay unpaired\n')
            sys.stderr.flush()
        except Exception:
            pass
        return state


def _submit_action(op, args, timeout=None):
    """投递一个只读动作并等回包。返回 (提交信息, 错误结果)。"""
    dirs = queue_dirs()
    action_queue = _ACTION_QUEUE
    state = _ACTION_SERVER_STATE or {}
    requires_pairing = op in TEXTURE_ACTION_OPS
    if action_queue is None:
        payload = {
            'ok': False,
            'online': False,
            'paired': False,
            'error': '只读动作通道未启动',
            'hint': state.get('error') or 'MCP 侧队列端点没有起来，请重启 MCP 服务。',
        }
        if not requires_pairing:
            payload['bridgeDir'] = str(dirs['root'])
        return None, _text_result(payload, is_error=True)
    if op not in ACTION_OPS:
        return None, _text_result({'ok': False, 'error': '未知动作: %s' % op}, is_error=True)
    if requires_pairing:
        pairing_state, _ = pairing_key_state()
        if pairing_state != 'valid':
            if pairing_state == 'missing':
                message = '纹理候选工具未配对：未设置 CLASTAR_MCP_PAIRING_KEY'
            else:
                message = '纹理候选工具未配对：CLASTAR_MCP_PAIRING_KEY 无效（至少 32 位 [A-Za-z0-9_-]）'
            return None, _text_result({
                'ok': False,
                'online': False,
                'paired': False,
                'code': 'E_PAIR_UNCONFIGURED',
                'error': message,
                'hint': '在启动 MCP 前设置 CLASTAR_MCP_PAIRING_KEY，并在像素工坊手动开启纹理候选会话（固定端口，不自动探测）。旧资产只读工具不受影响。',
                'queue': action_queue.stats(),
            }, is_error=True)
        if not action_queue.has_paired_poller():
            return None, _text_result({
                'ok': False,
                'online': False,
                'paired': True,
                'code': 'E_PAIR_SESSION_OFFLINE',
                'error': '工坊的纹理候选会话未连接',
                'hint': '在像素工坊手动开启纹理候选会话：先对固定端口 GET /api/dsh/queue/hello（带 X-Clastar-MCP-Key 与 X-Clastar-MCP-Client），再轮询 scope=texture。旧只读通道可继续独立运行。队列地址 %s' % (state.get('url') or ''),
                'queue': action_queue.stats(),
            }, is_error=True)
    elif not action_queue.has_legacy_poller():
        return None, _text_result({
            'ok': False,
            'online': False,
            'paired': False,
            'error': '像素工坊没有在轮询动作队列，AI 侧暂时联系不上工坊',
            'hint': '在像素工坊打开「DSH 资产索引与 MCP 桥接」弹窗 → 点击「启用 AI 只读动作通道」，并保持页面打开。队列地址 %s' % (state.get('url') or ''),
            'queue': action_queue.stats(),
            'bridgeDir': str(dirs['root']),
        }, is_error=True)

    wait = action_queue.timeout if timeout is None else float(timeout)
    started = time.time()
    job = None
    try:
        with action_queue.submit(op, args) as pending_job:
            job = pending_job
            reply = pending_job.wait(wait)
    except QueueBusy as exc:
        return None, _text_result({
            'ok': False,
            'paired': requires_pairing,
            'error': str(exc),
            'queue': action_queue.stats(),
        }, is_error=True)
    elapsed = int((time.time() - started) * 1000)
    if reply is None:
        action_queue.note_timeout()
        payload = {
            'ok': False,
            'online': True,
            'paired': requires_pairing,
            'code': 'E_TIMEOUT',
            'id': job.id if job else None,
            'error': '等待像素工坊响应超时（%.0f 秒）' % wait,
            'hint': '确认工坊页面仍然打开且对应通道显示「已连接」；纹理候选会话只打开轻量候选，不应等待图像渲染。' if requires_pairing else '确认工坊页面仍然打开且动作通道显示「已连接」；首次加载内嵌渲染器或大尺寸渲染会慢一些，可以重试。',
            'elapsedMs': elapsed,
            'queue': action_queue.stats(),
        }
        if not requires_pairing:
            payload['pendingDir'] = str(dirs['pending'])
        return None, _text_result(payload, is_error=True)
    return {
        'reply': reply,
        'elapsedMs': elapsed,
        'jobId': job.id if job else None,
        'paired': requires_pairing,
    }, None


def _save_render_png(data_url, hint):
    head, _, b64 = str(data_url or '').partition(',')
    if not head.startswith('data:image/png'):
        raise ValueError('工坊返回的渲染结果不是 PNG data URL')
    try:
        raw = base64.b64decode(b64 or '', validate=False)
    except Exception:
        raise ValueError('渲染结果 base64 解码失败')
    if not raw.startswith(PNG_SIGNATURE):
        raise ValueError('渲染结果不是有效 PNG（签名不匹配）')
    dirs = queue_dirs()
    _ensure_dir(dirs['renders'])
    out_path = dirs['renders'] / ('block-%s-%s.png' % (_slug(hint, 'block'), uuid.uuid4().hex[:8]))
    out_path.write_bytes(raw)
    return {'path': str(out_path), 'bytes': len(raw)}


def tool_list_studio_assets(args):
    data, root = load_index()
    if data is None:
        return _text_result({
            'ok': False,
            'error': '未找到 DSH 资产索引。请在像素工坊点击右侧「DSH 资产索引 -> 同步到 DSH 索引」。',
            'bridgeDir': str(root),
        }, is_error=True)

    query = str(args.get('query') or '').strip().lower()
    kind = str(args.get('kind') or '').strip().lower()
    workspace = str(args.get('workspace') or '').strip().lower()

    assets_out = []
    for a in (data.get('assets') or []):
        if kind and kind != 'model' and str(a.get('kind') or '').lower() != kind:
            continue
        if workspace and str(a.get('workspace') or '').lower() != workspace:
            continue
        if query:
            hay = ' '.join([
                str(a.get('name') or ''),
                str(a.get('ref') or ''),
                str(a.get('kind') or ''),
                ' '.join(a.get('paths') or []),
            ]).lower()
            if query not in hay:
                continue
        assets_out.append(a)

    models_out = []
    if not kind or kind == 'model':
        for m in (data.get('models') or []):
            if query:
                hay = ' '.join([
                    str(m.get('name') or ''),
                    str(m.get('ref') or ''),
                    str(m.get('format') or ''),
                ]).lower()
                if query not in hay:
                    continue
            models_out.append(m)

    return _text_result({
        'ok': True,
        'bridgeDir': str(root),
        'namespace': data.get('namespace'),
        'generatedAt': data.get('generatedAt'),
        'assets': assets_out,
        'models': models_out,
    })


def tool_get_asset_spec(args):
    data, root = load_index()
    if data is None:
        return _text_result({'ok': False, 'error': '未找到 DSH 资产索引', 'bridgeDir': str(root)}, is_error=True)

    entry_type, item = _resolve_entry(
        data,
        root,
        ref=str(args.get('ref') or '').strip(),
        asset_id=str(args.get('id') or '').strip(),
        name=str(args.get('name') or '').strip(),
    )
    if not item:
        return _text_result({'ok': False, 'error': '未匹配到指定资产或模型'}, is_error=True)

    if args.get('include_text'):
        targets = item.get('resolvedFiles') or item.get('resolvedParts') or (
            [{'relPath': item.get('path'), 'absPath': item.get('absPath')}] if item.get('absPath') else []
        )
        for rf in targets:
            ap = rf.get('absPath')
            if ap and ap.endswith(('.mcmeta', '.bbmodel', '.json')) and os.path.isfile(ap):
                try:
                    rf['text'] = pathlib.Path(ap).read_text(encoding='utf-8')
                except Exception:
                    pass

    return _text_result({'ok': True, 'type': entry_type, 'bridgeDir': str(root), 'item': item})


# ── copy 导出白名单与安全落盘 ────────────────────────────────────────────────
# 旧版 copy 允许调用方任意指定 target_dir，并默认覆盖已有文件。新版只允许
# 安装/启动者通过 CLASTAR_EXPORT_DIR 配置的绝对导出根（及其子目录），调用参数
# 无法授权新目录；已存在文件永不覆盖。索引里的 absPath 一律不信任，源文件从
# 快照 files/ 下的相对路径重新解析，并拒绝链接/重解析点。

_EXPORT_ROOT_ENV = 'CLASTAR_EXPORT_DIR'

_MOD_RESOURCE_SEQUENCES = (
    ('src', 'main', 'resources'),
    ('src', 'main', 'java'),
    ('src', 'client', 'resources'),
    ('src', 'client', 'java'),
    ('src', 'test', 'resources'),
)


class _CopyPolicyError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def _is_link_or_reparse(st):
    if stat.S_ISLNK(st.st_mode):
        return True
    attrs = getattr(st, 'st_file_attributes', 0)
    return bool(attrs & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0))


def _looks_like_mod_resource_root(p):
    parts = [part.lower() for part in pathlib.Path(p).parts]
    for seq in _MOD_RESOURCE_SEQUENCES:
        n = len(seq)
        for i in range(len(parts) - n + 1):
            if tuple(parts[i:i + n]) == seq:
                return True
    return False


def _path_key(p):
    return os.path.normcase(os.path.normpath(str(p)))


def _is_within(root, target):
    root_key = _path_key(root)
    target_key = _path_key(target)
    try:
        return os.path.commonpath([root_key, target_key]) == root_key
    except ValueError:
        return False


def _assert_no_links(root, target, code):
    root = pathlib.Path(root)
    target = pathlib.Path(target)
    try:
        root_st = os.lstat(str(root))
    except FileNotFoundError:
        root_st = None
    if root_st is not None:
        if _is_link_or_reparse(root_st):
            raise _CopyPolicyError(code, f'拒绝符号链接/重解析点: {root}')
        root_real = pathlib.Path(os.path.realpath(str(root)))
        if _path_key(root_real) != _path_key(root):
            raise _CopyPolicyError(code, f'拒绝重解析路径: {root}')
    try:
        rel = os.path.relpath(str(target), str(root))
    except ValueError:
        raise _CopyPolicyError(code, '路径不在允许的根目录内。')
    if rel == os.curdir:
        return
    if rel == os.pardir or rel.startswith(os.pardir + os.sep) or os.path.isabs(rel):
        raise _CopyPolicyError(code, '路径跳出允许的根目录。')
    cur = root
    for part in rel.split(os.sep):
        if not part or part == '.':
            continue
        cur = cur / part
        try:
            st = os.lstat(str(cur))
        except FileNotFoundError:
            return
        except OSError:
            raise _CopyPolicyError(code, f'路径不可访问: {cur}')
        if _is_link_or_reparse(st):
            raise _CopyPolicyError(code, f'拒绝符号链接/重解析点: {cur}')
        real = pathlib.Path(os.path.realpath(str(cur)))
        if not _is_within(root, real):
            raise _CopyPolicyError(code, f'路径经链接跳出允许目录: {cur}')
        if _path_key(real) != _path_key(cur):
            raise _CopyPolicyError(code, f'拒绝重解析路径: {cur}')
        if cur != target and not stat.S_ISDIR(st.st_mode):
            raise _CopyPolicyError(code, f'路径父级不是目录: {cur}')


def _assert_absolute_path_no_links(p, code):
    p = pathlib.Path(os.path.abspath(str(p)))
    anchor = p.anchor
    if not anchor:
        raise _CopyPolicyError(code, '路径必须是绝对路径。')
    cur = pathlib.Path(anchor)
    try:
        st = os.lstat(str(cur))
    except OSError:
        raise _CopyPolicyError(code, f'路径不存在或不可访问: {cur}')
    if _is_link_or_reparse(st):
        raise _CopyPolicyError(code, f'拒绝符号链接/重解析点: {cur}')
    real = pathlib.Path(os.path.realpath(str(cur)))
    if _path_key(real) != _path_key(cur):
        raise _CopyPolicyError(code, f'拒绝重解析路径: {cur}')
    parts = p.parts
    start = 1 if parts and _path_key(parts[0]) == _path_key(anchor) else 0
    for part in parts[start:]:
        cur = cur / part
        try:
            st = os.lstat(str(cur))
        except OSError:
            raise _CopyPolicyError(code, f'路径不存在或不可访问: {cur}')
        if _is_link_or_reparse(st):
            raise _CopyPolicyError(code, f'拒绝符号链接/重解析点: {cur}')
        real = pathlib.Path(os.path.realpath(str(cur)))
        if _path_key(real) != _path_key(cur):
            raise _CopyPolicyError(code, f'拒绝重解析路径: {cur}')


def _resolve_export_root():
    raw = os.environ.get(_EXPORT_ROOT_ENV, '').strip()
    if not raw:
        return None, _CopyPolicyError(
            'EXPORT_ROOT_NOT_CONFIGURED',
            '未配置导出根。请在启动 MCP 前把 CLASTAR_EXPORT_DIR 设为绝对目录；复制已拒绝。',
        )
    p = pathlib.Path(raw)
    if not p.is_absolute():
        return None, _CopyPolicyError('EXPORT_ROOT_INVALID', 'CLASTAR_EXPORT_DIR 必须是绝对路径。')
    try:
        _assert_absolute_path_no_links(p, 'EXPORT_ROOT_INVALID')
    except _CopyPolicyError as exc:
        return None, exc
    try:
        st = os.lstat(str(p))
    except OSError:
        return None, _CopyPolicyError('EXPORT_ROOT_INVALID', 'CLASTAR_EXPORT_DIR 指向的目录不存在或不可访问。')
    if _is_link_or_reparse(st):
        return None, _CopyPolicyError('EXPORT_ROOT_INVALID', 'CLASTAR_EXPORT_DIR 不能是符号链接/重解析点。')
    if not stat.S_ISDIR(st.st_mode):
        return None, _CopyPolicyError('EXPORT_ROOT_INVALID', 'CLASTAR_EXPORT_DIR 必须是已存在的目录。')
    real = pathlib.Path(os.path.realpath(str(p)))
    if real.parent == real:
        return None, _CopyPolicyError('EXPORT_ROOT_INVALID', 'CLASTAR_EXPORT_DIR 不能是文件系统根目录。')
    if _looks_like_mod_resource_root(real):
        return None, _CopyPolicyError(
            'EXPORT_ROOT_IS_MOD_RESOURCE_ROOT',
            'CLASTAR_EXPORT_DIR 命中典型模组资源根路径（如 src/main/resources），已拒绝。',
        )
    return real, None


def _resolve_target_dir(export_root, raw):
    if not isinstance(raw, str) or not raw.strip():
        raise _CopyPolicyError('TARGET_REQUIRED', '缺少 target_dir 参数。')
    p = pathlib.Path(raw.strip())
    if not p.is_absolute():
        raise _CopyPolicyError('TARGET_NOT_ABSOLUTE', 'target_dir 必须是绝对路径。')
    lexical = pathlib.Path(os.path.abspath(str(p)))
    if not _is_within(export_root, lexical):
        raise _CopyPolicyError('TARGET_OUTSIDE_EXPORT_ROOT', 'target_dir 必须位于 CLASTAR_EXPORT_DIR 内。')
    if _looks_like_mod_resource_root(lexical):
        raise _CopyPolicyError(
            'TARGET_IS_MOD_RESOURCE_ROOT',
            '拒绝写入典型模组资源根路径（如 src/main/resources）。',
        )
    _assert_no_links(export_root, lexical, 'TARGET_LINK_REJECTED')
    real = pathlib.Path(os.path.realpath(str(lexical)))
    if not _is_within(export_root, real):
        raise _CopyPolicyError('TARGET_OUTSIDE_EXPORT_ROOT', 'target_dir 的真实路径跳出导出根。')
    if _looks_like_mod_resource_root(real):
        raise _CopyPolicyError(
            'TARGET_IS_MOD_RESOURCE_ROOT',
            '拒绝写入典型模组资源根路径（如 src/main/resources）。',
        )
    if os.path.lexists(str(lexical)) and not stat.S_ISDIR(os.lstat(str(lexical)).st_mode):
        raise _CopyPolicyError('TARGET_NOT_DIRECTORY', 'target_dir 已存在但不是目录。')
    return real


def _resolve_bridge_files_root(bridge_root):
    lex = pathlib.Path(bridge_root) / 'files'
    try:
        st = os.lstat(str(lex))
    except OSError:
        raise _CopyPolicyError('SOURCE_STORE_MISSING', 'DSH 快照 files 目录不存在。')
    if _is_link_or_reparse(st):
        raise _CopyPolicyError('SOURCE_LINK_REJECTED', 'DSH 快照 files 目录不能是链接/重解析点。')
    if not stat.S_ISDIR(st.st_mode):
        raise _CopyPolicyError('SOURCE_STORE_MISSING', 'DSH 快照 files 路径不是目录。')
    real = pathlib.Path(os.path.realpath(str(lex)))
    if not _is_within(bridge_root, real):
        raise _CopyPolicyError('SOURCE_OUTSIDE_BRIDGE', 'DSH 快照 files 目录真实路径跳出快照根。')
    return lex, real


def _resolve_source_file(files_lex, files_real, rel):
    src_lex = files_lex.joinpath(*rel.split('/'))
    if not _is_within(files_lex, src_lex):
        raise _CopyPolicyError('ASSET_PATH_REJECTED', '资产源路径跳出快照 files 目录。')
    _assert_no_links(files_lex, src_lex, 'SOURCE_LINK_REJECTED')
    try:
        st = os.lstat(str(src_lex))
    except FileNotFoundError:
        return None
    except OSError:
        raise _CopyPolicyError('SOURCE_REJECTED', '无法读取资产源文件。')
    if _is_link_or_reparse(st):
        raise _CopyPolicyError('SOURCE_LINK_REJECTED', f'资产源不能是链接/重解析点: {rel}')
    if not stat.S_ISREG(st.st_mode):
        return None
    real = pathlib.Path(os.path.realpath(str(src_lex)))
    if not _is_within(files_real, real):
        raise _CopyPolicyError('SOURCE_OUTSIDE_BRIDGE', '资产源真实路径跳出快照 files 目录。')
    return real


def _ensure_dir_no_links(root, directory, code):
    root = pathlib.Path(root)
    directory = pathlib.Path(directory)
    try:
        rel = os.path.relpath(str(directory), str(root))
    except ValueError:
        raise _CopyPolicyError(code, '目录不在允许的根目录内。')
    if rel != os.curdir:
        if rel == os.pardir or rel.startswith(os.pardir + os.sep) or os.path.isabs(rel):
            raise _CopyPolicyError(code, '目录跳出允许的根目录。')
        cur = root
        for part in rel.split(os.sep):
            if not part or part == '.':
                continue
            cur = cur / part
            try:
                st = os.lstat(str(cur))
            except FileNotFoundError:
                os.mkdir(str(cur))
                st = os.lstat(str(cur))
            if _is_link_or_reparse(st):
                raise _CopyPolicyError(code, f'拒绝符号链接/重解析点: {cur}')
            if not stat.S_ISDIR(st.st_mode):
                raise _CopyPolicyError(code, f'路径不是目录: {cur}')
    _assert_no_links(root, directory, code)


def _copy_file_exclusive(src, dest):
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    flags |= getattr(os, 'O_BINARY', 0)
    flags |= getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(str(dest), flags, 0o666)
    try:
        with os.fdopen(fd, 'wb') as out:
            fd = -1
            src_flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0)
            src_fd = os.open(str(src), src_flags)
            with os.fdopen(src_fd, 'rb') as inp:
                shutil.copyfileobj(inp, out)
            out.flush()
            os.fsync(out.fileno())
        try:
            shutil.copystat(str(src), str(dest))
        except OSError:
            pass
    except Exception:
        if fd >= 0:
            os.close(fd)
        try:
            os.unlink(str(dest))
        except OSError:
            pass
        raise


def _copy_error_result(exc, export_root=None, target_dir=None):
    payload = {'ok': False, 'code': exc.code, 'error': exc.message}
    if export_root is not None:
        payload['exportRoot'] = str(export_root)
    if target_dir is not None:
        payload['targetDir'] = str(target_dir)
    return _text_result(payload, is_error=True)


def tool_copy_asset_to_mod_dir(args):
    data, root = load_index()
    if data is None:
        return _text_result({'ok': False, 'error': '未找到 DSH 资产索引', 'bridgeDir': str(root)}, is_error=True)

    export_root, root_error = _resolve_export_root()
    if root_error is not None:
        return _copy_error_result(root_error)

    try:
        target_dir = _resolve_target_dir(export_root, args.get('target_dir'))
    except _CopyPolicyError as exc:
        return _copy_error_result(exc, export_root=export_root)

    entry_type, item = _resolve_entry(
        data,
        root,
        ref=str(args.get('ref') or '').strip(),
        asset_id=str(args.get('id') or '').strip(),
        name=str(args.get('name') or '').strip(),
    )
    if not item:
        return _text_result({'ok': False, 'error': '未匹配到指定资产或模型'}, is_error=True)

    overwrite_requested = args.get('overwrite') is True
    candidates = []
    if entry_type == 'asset':
        candidates = item.get('resolvedFiles') or []
    elif entry_type == 'model':
        candidates = item.get('resolvedParts') or []
    elif item.get('relPath') or item.get('path'):
        candidates = [{'relPath': item.get('relPath') or item.get('path')}]

    try:
        files_lex, files_real = _resolve_bridge_files_root(root)
        plan = []
        copied = []
        for c in candidates:
            rel_dest = _safe_rel(c.get('relPath') or c.get('path') or '')
            rel_src = _safe_rel(c.get('sourceRelPath') or c.get('relPath') or c.get('path') or '')
            if not rel_dest or not rel_src:
                raise _CopyPolicyError('ASSET_PATH_REJECTED', '资产索引包含不安全路径，已拒绝整批复制。')
            src = _resolve_source_file(files_lex, files_real, rel_src)
            dest = target_dir.joinpath(*rel_dest.split('/'))
            if not _is_within(export_root, dest) or not _is_within(target_dir, dest):
                raise _CopyPolicyError('ASSET_PATH_REJECTED', '资产目标路径跳出授权导出目录。')
            if _looks_like_mod_resource_root(dest):
                raise _CopyPolicyError('ASSET_PATH_REJECTED', '资产目标路径命中模组资源根黑名单。')
            _assert_no_links(target_dir, dest, 'TARGET_LINK_REJECTED')
            if src is None:
                copied.append({
                    'relPath': rel_dest,
                    'destPath': str(dest),
                    'skipped': True,
                    'reason': 'source_missing',
                })
            else:
                plan.append((rel_dest, src, dest))
    except _CopyPolicyError as exc:
        return _copy_error_result(exc, export_root=export_root, target_dir=target_dir)

    for rel_dest, src, dest in plan:
        if os.path.lexists(str(dest)):
            copied.append({
                'relPath': rel_dest,
                'destPath': str(dest),
                'skipped': True,
                'reason': 'exists',
            })
            continue
        try:
            parent = dest.parent
            _ensure_dir_no_links(export_root, parent, 'TARGET_LINK_REJECTED')
            _copy_file_exclusive(src, dest)
        except FileExistsError:
            copied.append({
                'relPath': rel_dest,
                'destPath': str(dest),
                'skipped': True,
                'reason': 'exists',
            })
        except _CopyPolicyError as exc:
            return _copy_error_result(exc, export_root=export_root, target_dir=target_dir)
        except OSError as exc:
            return _copy_error_result(
                _CopyPolicyError('COPY_FAILED', f'复制失败: {exc}'),
                export_root=export_root,
                target_dir=target_dir,
            )
        else:
            copied.append({'relPath': rel_dest, 'destPath': str(dest), 'skipped': False})

    return _text_result({
        'ok': True,
        'ref': item.get('ref'),
        'exportRoot': str(export_root),
        'targetDir': str(target_dir),
        'overwriteIgnored': overwrite_requested,
        'copied': copied,
    })


# ── 只读动作通道的三个工具 ──────────────────────────────────────────────────

def tool_clastar_probe(args):
    """问一下工坊现在什么状态：是否在线、当前工作区、版本、能力。"""
    submitted, error_result = _submit_action('probe', {}, timeout=min(ACTION_TIMEOUT, 15.0))
    if error_result is not None:
        return error_result
    reply = submitted['reply'] or {}
    if not reply.get('ok'):
        return _text_result({
            'ok': False,
            'online': True,
            'error': reply.get('error') or '工坊返回失败',
            'code': reply.get('code'),
            'jobId': submitted.get('jobId'),
        }, is_error=True)
    workshop = reply.get('result') or {}
    action_queue = _ACTION_QUEUE
    return _text_result({
        'ok': True,
        'online': True,
        'workshop': workshop,
        'queue': action_queue.stats() if action_queue else None,
        'bridgeDir': str(queue_dirs()['root']),
        'elapsedMs': submitted.get('elapsedMs'),
        'jobId': submitted.get('jobId'),
    })


def tool_clastar_render_block(args):
    """让工坊把某个方块卡片渲染成等轴测 PNG，存到 bridge/renders 下并返回路径。"""
    name = str(args.get('name') or '').strip()
    namespace = str(args.get('namespace') or '').strip()
    if not name:
        return _text_result({'ok': False, 'error': '缺少 name 参数（方块卡片名或 clastar:block:ns:slug 引用）'}, is_error=True)
    raw_size = args.get('size')
    size = 0
    if raw_size not in (None, '', 0):
        try:
            size = int(raw_size)
        except (TypeError, ValueError):
            return _text_result({'ok': False, 'error': 'size 必须是整数（64-2048）'}, is_error=True)
        if size < 64 or size > 2048:
            return _text_result({'ok': False, 'error': 'size 必须在 64..2048 之间'}, is_error=True)

    submitted, error_result = _submit_action('render_block', {
        'namespace': namespace or None,
        'name': name,
        'size': size or None,
    })
    if error_result is not None:
        return error_result
    reply = submitted['reply'] or {}
    if not reply.get('ok'):
        return _text_result({
            'ok': False,
            'error': reply.get('error') or '工坊渲染失败',
            'code': reply.get('code'),
            'jobId': submitted.get('jobId'),
        }, is_error=True)

    result = dict(reply.get('result') or {})
    data_url = str(result.pop('dataUrl', '') or '')
    if not data_url:
        return _text_result({'ok': False, 'error': '工坊没有返回渲染图像数据', 'workshop': result}, is_error=True)
    hint = str(result.get('name') or '')
    if not _slug(hint, ''):
        hint = str(result.get('cardId') or result.get('ref') or 'block')
    try:
        saved = _save_render_png(data_url, hint)
    except ValueError as exc:
        return _text_result({'ok': False, 'error': str(exc)}, is_error=True)

    payload = {
        'ok': True,
        'png': saved['path'],
        'bytes': saved['bytes'],
        'rendersDir': str(queue_dirs()['renders']),
        'elapsedMs': submitted.get('elapsedMs'),
        'jobId': submitted.get('jobId'),
    }
    payload.update({k: v for k, v in result.items() if k not in ('dataUrl',)})
    return _text_result(payload)


def tool_clastar_get_layers(args):
    """读某张卡片的图层元信息（名字 / 混合模式 / 透明度 / 尺寸），不含像素。"""
    card_id = str(args.get('cardId') or args.get('card_id') or args.get('id') or '').strip()
    name = str(args.get('name') or '').strip()
    namespace = str(args.get('namespace') or '').strip()
    if not card_id and not name:
        return _text_result({'ok': False, 'error': '需要 cardId，或 name（可带 namespace）'}, is_error=True)
    submitted, error_result = _submit_action('get_layers', {
        'cardId': card_id or None,
        'name': name or None,
        'namespace': namespace or None,
    })
    if error_result is not None:
        return error_result
    reply = submitted['reply'] or {}
    if not reply.get('ok'):
        return _text_result({
            'ok': False,
            'error': reply.get('error') or '工坊读取图层失败',
            'code': reply.get('code'),
            'jobId': submitted.get('jobId'),
        }, is_error=True)
    payload = dict(reply.get('result') or {})
    payload.update({
        'ok': True,
        'bridgeDir': str(queue_dirs()['root']),
        'elapsedMs': submitted.get('elapsedMs'),
        'jobId': submitted.get('jobId'),
    })
    return _text_result(payload)


# ── 纹理候选工具（配对、轻量回包） ─────────────────────────────────────────
# 浏览器只把候选打开在自己的预览界面里；MCP 侧只接收白名单元数据，所有
# 图像/像素/长文本字段都会被丢弃，且最终 JSON 有硬上限。

# 与前端实际回包对齐：context 只放这些字段；preview 只放 {previewId,count}。
_CONTEXT_ALLOWED_FIELDS = {
    'sourceId', 'name', 'width', 'height', 'frameWidth', 'frameHeight',
    'frames', 'mcmeta', 'colors',
}
_PREVIEW_ALLOWED_FIELDS = {'previewId', 'count'}
_HEAVY_RESULT_KEYS = {
    'dataurl', 'image', 'img', 'png', 'base64', 'pixels', 'pixeldata',
    'rgba', 'canvas', 'bitmap', 'blob', 'buffer', 'thumb', 'thumbnail',
    'previewdata', 'raw', 'path', 'paths', 'file', 'files', 'filename',
    'absolutepath', 'relpath', 'bridgedir', 'pendingdir', 'rendersdir',
    'directory', 'dir', 'url', 'src',
}
_MAX_RESULT_STRING = 2048
_MAX_RESULT_LIST = 512
_MAX_RESULT_DICT = 128
_MAX_RESULT_DEPTH = 8


def _texture_arg_error(message):
    return _text_result({
        'ok': False,
        'code': 'E_ARGS',
        'error': message,
    }, is_error=True)


def _short_keys(keys, limit=8):
    items = sorted(str(key) for key in keys)
    shown = [item[:40] for item in items[:limit]]
    if len(items) > limit:
        shown.append('...')
    return ', '.join(shown)


def _texture_result_error(op, message, code='E_RESULT', submitted=None):
    payload = {
        'ok': False,
        'online': True,
        'paired': True,
        'op': op,
        'code': code,
        'error': message,
    }
    if submitted:
        payload['jobId'] = submitted.get('jobId')
    return _text_result(payload, is_error=True)


def _validate_preview_args(args):
    """校验 {sourceId, variants:[{name,colors}]}，返回 (normalized, error)。"""
    if not isinstance(args, dict):
        return None, _texture_arg_error('arguments 必须是对象')
    extra = set(args) - {'sourceId', 'variants'}
    if extra:
        return None, _texture_arg_error('未知参数: %s' % _short_keys(extra))
    raw_source = args.get('sourceId')
    if not isinstance(raw_source, str):
        return None, _texture_arg_error('sourceId 必须是 clastar_get_texture_context 返回的 32 位小写 hex')
    source_id = raw_source
    if not re.fullmatch(r'[a-f0-9]{32}', source_id):
        return None, _texture_arg_error('sourceId 必须是 clastar_get_texture_context 返回的 32 位小写 hex')

    raw_variants = args.get('variants')
    if not isinstance(raw_variants, list):
        return None, _texture_arg_error('variants 必须是数组')
    if not (1 <= len(raw_variants) <= MAX_TEXTURE_VARIANTS):
        return None, _texture_arg_error('variants 必须包含 1..%d 个候选' % MAX_TEXTURE_VARIANTS)

    variants = []
    for index, raw_variant in enumerate(raw_variants):
        label = 'variants[%d]' % index
        if not isinstance(raw_variant, dict):
            return None, _texture_arg_error('%s 必须是对象' % label)
        extra = set(raw_variant) - {'name', 'colors'}
        if extra:
            return None, _texture_arg_error('%s 含未知字段: %s' % (label, _short_keys(extra)))
        raw_name = raw_variant.get('name')
        if not isinstance(raw_name, str):
            return None, _texture_arg_error('%s.name 必须是字符串' % label)
        name = raw_name.strip()
        if not name:
            return None, _texture_arg_error('%s.name 不能为空' % label)
        if len(name) > 80:
            return None, _texture_arg_error('%s.name 过长（最多 80 字符）' % label)
        if any(ord(ch) < 32 for ch in name):
            return None, _texture_arg_error('%s.name 不能包含控制字符' % label)

        raw_colors = raw_variant.get('colors')
        if not isinstance(raw_colors, dict):
            return None, _texture_arg_error('%s.colors 必须是对象 {"#rrggbb":"#rrggbb"}' % label)
        if not raw_colors:
            return None, _texture_arg_error('%s.colors 不能为空' % label)
        if len(raw_colors) > MAX_TEXTURE_COLORS:
            return None, _texture_arg_error('%s.colors 最多 %d 项' % (label, MAX_TEXTURE_COLORS))
        colors = {}
        for raw_from, raw_to in raw_colors.items():
            if not isinstance(raw_from, str) or not isinstance(raw_to, str):
                return None, _texture_arg_error('%s.colors 的键和值都必须是 #rrggbb 字符串' % label)
            src = raw_from.strip().lower()
            dst = raw_to.strip().lower()
            if not HEX_COLOR_RE.fullmatch(src) or not HEX_COLOR_RE.fullmatch(dst):
                return None, _texture_arg_error(
                    '%s.colors 含非法颜色（只接受 #rrggbb）' % label)
            if src in colors:
                return None, _texture_arg_error(
                    '%s.colors 含重复颜色键（忽略大小写）' % label)
            colors[src] = dst
        variants.append({'name': name, 'colors': colors})
    return {'sourceId': source_id, 'variants': variants}, None


def _filter_allowed_fields(data, allowed):
    filtered = {k: v for k, v in data.items() if k in allowed}
    return filtered, len(filtered) != len(data)


def _sanitize_lightweight(value, depth=0):
    """递归丢弃图像/像素/超长字段，返回 (clean, dropped)。"""
    if depth > _MAX_RESULT_DEPTH:
        raise ValueError('工坊返回的嵌套层级过深')
    if isinstance(value, dict):
        if len(value) > _MAX_RESULT_DICT:
            raise ValueError('工坊返回的对象字段过多')
        out = {}
        dropped = False
        for key, item in value.items():
            if not isinstance(key, str):
                dropped = True
                continue
            norm = re.sub(r'[^a-z0-9]+', '', key.lower())
            if norm in _HEAVY_RESULT_KEYS or 'dataurl' in norm or norm.endswith('base64'):
                dropped = True
                continue
            clean, child_dropped = _sanitize_lightweight(item, depth + 1)
            out[key] = clean
            dropped = dropped or child_dropped
        return out, dropped
    if isinstance(value, list):
        if len(value) > _MAX_RESULT_LIST:
            raise ValueError('工坊返回的数组过长')
        out = []
        dropped = False
        for item in value:
            clean, child_dropped = _sanitize_lightweight(item, depth + 1)
            out.append(clean)
            dropped = dropped or child_dropped
        return out, dropped
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered.startswith('data:') or lowered.startswith('blob:'):
            return '[omitted]', True
        if len(value) > _MAX_RESULT_STRING:
            return '[omitted: %d chars]' % len(value), True
        return value, False
    if value is None or isinstance(value, (bool, int, float)):
        return value, False
    raise ValueError('工坊返回了不支持的数据类型')


def _lightweight_texture_result(op, result):
    """按动作白名单裁剪回包；图像、路径和 bridgeDir 都不会进入新工具结果。"""
    if not isinstance(result, dict):
        raise ValueError('工坊返回格式无效（result 不是对象）')
    allowed = _PREVIEW_ALLOWED_FIELDS if op == 'preview_texture_variants' else _CONTEXT_ALLOWED_FIELDS
    filtered, dropped = _filter_allowed_fields(result, allowed)
    if op == 'get_texture_context':
        if isinstance(filtered.get('colors'), list) and len(filtered['colors']) > MAX_TEXTURE_COLORS:
            raise ValueError('colors 超过 %d 项' % MAX_TEXTURE_COLORS)
    clean, child_dropped = _sanitize_lightweight(filtered)
    return clean, dropped or child_dropped


def _finish_texture_action(op, submitted):
    reply = (submitted or {}).get('reply') or {}
    if not reply.get('ok'):
        code = str(reply.get('code') or 'E_WORKSHOP').strip()[:64] or 'E_WORKSHOP'
        message = str(reply.get('error') or '工坊执行纹理动作失败').strip()
        if message.lower().startswith(('data:', 'blob:')):
            message = '[omitted]'
        message = message[:512] or '工坊执行纹理动作失败'
        result = {
            'ok': False,
            'online': True,
            'paired': True,
            'op': op,
            'code': code,
            'error': message,
            'jobId': (submitted or {}).get('jobId'),
        }
        if code == 'E_UNKNOWN_OP':
            result['hint'] = '当前工坊页面尚未实现该纹理候选动作；刷新页面后重试。'
        return _text_result(result, is_error=True)
    raw_result = reply.get('result')
    if not isinstance(raw_result, dict):
        return _texture_result_error(op, '工坊返回格式无效（result 不是对象）', submitted=submitted)
    try:
        light, dropped = _lightweight_texture_result(op, raw_result)
    except ValueError as exc:
        return _texture_result_error(op, str(exc), code='E_RESULT', submitted=submitted)
    output = dict(light)
    output.update({
        'ok': True,
        'online': True,
        'paired': True,
        'op': op,
        'elapsedMs': (submitted or {}).get('elapsedMs'),
        'jobId': (submitted or {}).get('jobId'),
    })
    if dropped:
        output['fieldsOmitted'] = True
    encoded = json.dumps(output, ensure_ascii=False).encode('utf-8')
    if len(encoded) > MAX_TEXTURE_RESULT_BYTES:
        return _texture_result_error(
            op,
            '工坊返回的轻量元数据仍然过大（>%d 字节），已拒绝作为 MCP 结果' % MAX_TEXTURE_RESULT_BYTES,
            code='E_RESULT_TOO_LARGE',
            submitted=submitted,
        )
    return _text_result(output)


def tool_clastar_get_texture_context(args):
    """读当前纹理上下文（只返回轻量元数据，不含任何像素）。"""
    if not isinstance(args, dict):
        return _texture_arg_error('arguments 必须是对象')
    if args:
        return _texture_arg_error('clastar_get_texture_context 不接受参数')
    submitted, error_result = _submit_action(
        'get_texture_context', {}, timeout=min(ACTION_TIMEOUT, 15.0))
    if error_result is not None:
        return error_result
    return _finish_texture_action('get_texture_context', submitted)


def tool_clastar_preview_texture_variants(args):
    """让工坊打开 1..4 个重着色候选；只有轻量元数据回到 MCP。"""
    normalized, error_result = _validate_preview_args(args)
    if error_result is not None:
        return error_result
    submitted, error_result = _submit_action(
        'preview_texture_variants', normalized, timeout=min(ACTION_TIMEOUT, 25.0))
    if error_result is not None:
        return error_result
    return _finish_texture_action('preview_texture_variants', submitted)


def _load_collab_client():
    import importlib.util
    mod_name = '_clastar_collab_client_mod'
    if mod_name in sys.modules:
        return sys.modules[mod_name]
    mod_path = pathlib.Path(__file__).resolve().parent / 'clastar_collab_client.py'
    spec = importlib.util.spec_from_file_location(mod_name, mod_path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    spec.loader.exec_module(mod)
    return mod


def _collab_tool_result(payload, is_error=False):
    out = {
        'content': [{'type': 'text', 'text': json.dumps(payload, ensure_ascii=False, indent=2)}],
    }
    if is_error:
        out['isError'] = True
    return out


def tool_clastar_search_shared_assets(args):
    client = _load_collab_client()
    try:
        res = client.search_shared_assets(
            instance_id=args.get('instanceId'),
            workspace_id=args.get('workspaceId'),
            query=args.get('query'),
            resource_location=args.get('resourceLocation'),
            limit=args.get('limit', 25),
            cursor=args.get('cursor'),
        )
        return _collab_tool_result(res)
    except client.CollabClientError as exc:
        return _collab_tool_result(exc.to_dict(), is_error=True)


def tool_clastar_get_shared_asset(args):
    client = _load_collab_client()
    try:
        res = client.get_shared_asset(args.get('assetRef'))
        return _collab_tool_result(res)
    except client.CollabClientError as exc:
        return _collab_tool_result(exc.to_dict(), is_error=True)


def tool_clastar_stage_shared_asset(args):
    client = _load_collab_client()
    try:
        res = client.stage_shared_asset(args.get('assetRef'))
        return _collab_tool_result(res)
    except client.CollabClientError as exc:
        return _collab_tool_result(exc.to_dict(), is_error=True)


TOOLS = [
    {
        'name': 'list_studio_assets',
        'description': 'List finalized Clastar Studio textures, blocks, animations, armor, and 3D models synced into DSH bridge index.',
        'inputSchema': {
            'type': 'object',
            'properties': {
                'query': {'type': 'string', 'description': 'Optional keyword filter matching name, ref, or path'},
                'kind': {'type': 'string', 'description': 'Optional kind filter: block, item, anim, armor, equip, texture, model'},
                'workspace': {'type': 'string', 'description': 'Optional workspace name filter'},
            },
        },
    },
    {
        'name': 'get_asset_spec',
        'description': 'Resolve an exact asset ref (e.g. clastar:block:ns:slug), id, or name to absolute PNG/mcmeta/bbmodel paths and metadata.',
        'inputSchema': {
            'type': 'object',
            'properties': {
                'ref': {'type': 'string'},
                'id': {'type': 'string'},
                'name': {'type': 'string'},
                'include_text': {'type': 'boolean', 'description': 'Inline .mcmeta/.bbmodel file contents'},
            },
        },
    },
    {
        'name': 'copy_asset_to_mod_dir',
        'description': 'Copy resolved asset files (.png, .png.mcmeta, .bbmodel) from the Clastar bridge store into a caller-supplied absolute directory inside the CLASTAR_EXPORT_DIR export root. Existing files are never overwritten; an unset export root denies the operation.',
        'inputSchema': {
            'type': 'object',
            'required': ['target_dir'],
            'properties': {
                'ref': {'type': 'string'},
                'id': {'type': 'string'},
                'name': {'type': 'string'},
                'target_dir': {'type': 'string', 'description': 'Absolute target directory inside the authorized CLASTAR_EXPORT_DIR root (root itself or a subdirectory)'},
                'overwrite': {'type': 'boolean', 'default': False, 'description': 'Deprecated compatibility flag, ignored: existing files are never overwritten'},
            },
        },
    },
    {
        'name': 'clastar_render_block',
        'description': 'Ask the running Clastar Studio page to render one block card as an isometric PNG (read-only), save it under the DSH bridge renders/ folder and return the absolute path.',
        'inputSchema': {
            'type': 'object',
            'required': ['name'],
            'properties': {
                'name': {'type': 'string', 'description': 'Block card name, or a ref such as clastar:block:ns:slug'},
                'namespace': {'type': 'string', 'description': 'Optional workspace (namespace) filter'},
                'size': {'type': 'integer', 'description': 'Output size in pixels, 64-2048 (default 320)'},
            },
        },
    },
    {
        'name': 'clastar_get_layers',
        'description': 'Read one card layer metadata from the running Clastar Studio page: name, blend mode, opacity, visibility and pixel size. Never returns pixels.',
        'inputSchema': {
            'type': 'object',
            'properties': {
                'cardId': {'type': 'string', 'description': 'Card id (preferred)'},
                'name': {'type': 'string', 'description': 'Card name when the id is unknown'},
                'namespace': {'type': 'string', 'description': 'Optional workspace (namespace) filter'},
            },
        },
    },
    {
        'name': 'clastar_probe',
        'description': 'Probe the running Clastar Studio page: online state, local-endpoint mode, app version, active workspace, workspaces and card counts, and capabilities.',
        'inputSchema': {'type': 'object', 'properties': {}},
    },
    {
        'name': 'clastar_get_texture_context',
        'description': 'Read the active texture snapshot context from the running Clastar Studio page: snapshot ID, dimensions, animation metadata, and representative colors. Requires the opt-in paired texture session; returns lightweight metadata only and never pixels or images.',
        'inputSchema': {
            'type': 'object',
            'properties': {},
            'additionalProperties': False,
        },
    },
    {
        'name': 'clastar_preview_texture_variants',
        'description': 'Ask the running Clastar Studio page to open 1-4 lightweight recolor candidates for a texture source. Each candidate maps source #rrggbb colors to target #rrggbb colors (max 64 mappings). Requires the opt-in paired texture session. Candidates are rendered/opened inside the workshop; this tool returns only candidate metadata, never pixels or images.',
        'inputSchema': {
            'type': 'object',
            'required': ['sourceId', 'variants'],
            'additionalProperties': False,
            'properties': {
                'sourceId': {
                    'type': 'string',
                    'minLength': 32,
                    'maxLength': 32,
                    'pattern': '^[a-f0-9]{32}$',
                    'description': 'Opaque 32-hex snapshot ID returned by clastar_get_texture_context; card ids/refs are not accepted',
                },
                'variants': {
                    'type': 'array',
                    'minItems': 1,
                    'maxItems': 4,
                    'items': {
                        'type': 'object',
                        'required': ['name', 'colors'],
                        'additionalProperties': False,
                        'properties': {
                            'name': {
                                'type': 'string',
                                'minLength': 1,
                                'maxLength': 80,
                                'description': 'Candidate display name opened in the workshop',
                            },
                            'colors': {
                                'type': 'object',
                                'minProperties': 1,
                                'maxProperties': 64,
                                'propertyNames': {'pattern': '^#[0-9a-fA-F]{6}$'},
                                'additionalProperties': {
                                    'type': 'string',
                                    'pattern': '^#[0-9a-fA-F]{6}$',
                                },
                                'description': 'Source #rrggbb -> target #rrggbb recolor map (max 64 entries)',
                            },
                        },
                    },
                },
            },
        },
    },
    {
        'name': 'clastar_search_shared_assets',
        'description': 'Search currently published engineering assets within the authorized ClastarStudio collaboration scope. Works even when the workshop browser tab is closed.',
        'inputSchema': {
            'type': 'object',
            'additionalProperties': False,
            'properties': {
                'instanceId': {'type': 'string', 'description': 'Optional collaboration instance UUID (defaults to configured default instance)'},
                'workspaceId': {'type': 'string', 'description': 'Optional workspace UUID filter'},
                'query': {'type': 'string', 'description': 'Optional search text matching title or resourceLocation'},
                'resourceLocation': {'type': 'string', 'description': 'Optional exact Minecraft resourceLocation filter (namespace:path)'},
                'limit': {'type': 'integer', 'minimum': 1, 'maximum': 100, 'default': 25},
                'cursor': {'type': 'string', 'description': 'Pagination cursor from previous response'},
            },
        },
    },
    {
        'name': 'clastar_get_shared_asset',
        'description': 'Resolve a pinned published assetRef (clastar://asset/{instanceId}/{workspaceId}/{cardId}/{revisionId}) to release metadata, SHA-256 digests, and suggested Minecraft resource paths.',
        'inputSchema': {
            'type': 'object',
            'required': ['assetRef'],
            'additionalProperties': False,
            'properties': {
                'assetRef': {'type': 'string', 'description': 'Pinned asset reference URI: clastar://asset/{instanceId}/{workspaceId}/{cardId}/{revisionId}'},
            },
        },
    },
    {
        'name': 'clastar_stage_shared_asset',
        'description': 'Download and SHA-256 verify published PNG and optional .png.mcmeta for a pinned assetRef into the pre-configured CLASTAR_COLLAB_STAGE_DIR staging root, returning a relative receipt path and digests.',
        'inputSchema': {
            'type': 'object',
            'required': ['assetRef'],
            'additionalProperties': False,
            'properties': {
                'assetRef': {'type': 'string', 'description': 'Pinned asset reference URI: clastar://asset/{instanceId}/{workspaceId}/{cardId}/{revisionId}'},
            },
        },
    },
]


def handle_message(msg):
    method = msg.get('method')
    msg_id = msg.get('id')
    params = msg.get('params') or {}

    if method == 'notifications/initialized':
        return None

    if method == 'initialize':
        res = {
            'protocolVersion': PROTOCOL_VERSION,
            'capabilities': {'tools': {}, 'resources': {}},
            'serverInfo': SERVER_INFO,
        }
    elif method == 'ping':
        res = {}
    elif method == 'tools/list':
        res = {'tools': TOOLS}
    elif method == 'tools/call':
        name = params.get('name')
        args = params.get('arguments') or {}
        if name == 'list_studio_assets':
            res = tool_list_studio_assets(args)
        elif name == 'get_asset_spec':
            res = tool_get_asset_spec(args)
        elif name == 'copy_asset_to_mod_dir':
            res = tool_copy_asset_to_mod_dir(args)
        elif name == 'clastar_render_block':
            res = tool_clastar_render_block(args)
        elif name == 'clastar_get_layers':
            res = tool_clastar_get_layers(args)
        elif name == 'clastar_probe':
            res = tool_clastar_probe(args)
        elif name == 'clastar_get_texture_context':
            res = tool_clastar_get_texture_context(args)
        elif name == 'clastar_preview_texture_variants':
            res = tool_clastar_preview_texture_variants(args)
        elif name == 'clastar_search_shared_assets':
            res = tool_clastar_search_shared_assets(args)
        elif name == 'clastar_get_shared_asset':
            res = tool_clastar_get_shared_asset(args)
        elif name == 'clastar_stage_shared_asset':
            res = tool_clastar_stage_shared_asset(args)
        else:
            return {'jsonrpc': '2.0', 'id': msg_id, 'error': {'code': -32601, 'message': f'Unknown tool: {name}'}}
    elif method == 'resources/list':
        res = {
            'resources': [{
                'uri': 'clastar://index',
                'name': 'Clastar Studio Asset Index',
                'mimeType': 'application/json',
            }]
        }
    elif method == 'resources/read':
        uri = params.get('uri')
        if uri == 'clastar://index':
            data, _ = load_index()
            res = {
                'contents': [{
                    'uri': uri,
                    'mimeType': 'application/json',
                    'text': json.dumps(data or {}, ensure_ascii=False, indent=2),
                }]
            }
        else:
            return {'jsonrpc': '2.0', 'id': msg_id, 'error': {'code': -32002, 'message': f'Unknown resource: {uri}'}}
    else:
        if msg_id is None:
            return None
        return {'jsonrpc': '2.0', 'id': msg_id, 'error': {'code': -32601, 'message': f'Method not found: {method}'}}

    if msg_id is None:
        return None
    return {'jsonrpc': '2.0', 'id': msg_id, 'result': res}


def serve_stdio():
    start_action_server()
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    while True:
        line = stdin.readline()
        if not line:
            break
        if line.lower().startswith(b'content-length:'):
            length = int(line.split(b':', 1)[1].strip())
            while True:
                hdr = stdin.readline()
                if not hdr or hdr in (b'\r\n', b'\n'):
                    break
            body = stdin.read(length)
            framed = True
        else:
            stripped = line.strip()
            if not stripped:
                continue
            body = stripped
            framed = False

        try:
            msg = json.loads(body.decode('utf-8'))
        except Exception:
            continue

        resp = handle_message(msg)
        if resp is None:
            continue
        encoded = json.dumps(resp, ensure_ascii=False).encode('utf-8')
        if framed:
            stdout.write(f'Content-Length: {len(encoded)}\r\n\r\n'.encode('ascii') + encoded)
        else:
            stdout.write(encoded + b'\n')
        stdout.flush()


if __name__ == '__main__':
    start_action_server()
    serve_stdio()
