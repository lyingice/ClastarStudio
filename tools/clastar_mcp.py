#!/usr/bin/env python3
"""Lightweight MCP stdio bridge for Clastar Studio (Pixel Workshop) assets.

Reads the synced asset index from ~/.clastar-studio/dsh-bridge/index.json
(or CLASTAR_DSH_BRIDGE_DIR) and exposes read/lookup/copy tools so coding
agents & DSH use artist-authored textures and Blockbench models verbatim
instead of hallucinating file paths or regenerating textures.

It also hosts a loopback action queue (default http://127.0.0.1:8765) so the
running workshop page can be asked to do READ-ONLY work: probe its state,
render a block preview PNG, or list a card's texture layers. The page polls
the queue itself, which keeps the pure-static build working (no backend).
No write operation (pixels / cards / export) is exposed through it.
"""
import base64
import contextlib
import http.server
import json
import os
import pathlib
import queue
import re
import shutil
import sys
import threading
import time
import urllib.parse
import uuid

SERVER_INFO = {
    'name': 'clastar-studio-assets',
    'version': '0.2.0',
}
PROTOCOL_VERSION = '2024-11-05'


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
# 每个任务提交时落盘到 <bridge>/pending/<uuid>.json、回包落盘到
# <bridge>/reply/<uuid>.json，便于人工排查；任务结束（完成 / 超时 / 异常）
# 立刻删掉 pending 文件（RAII，见 ActionQueue.submit 的 finally）。
# 只绑定 127.0.0.1，并且只接受本机页面的 Origin。
# ═══════════════════════════════════════════════════════════════════════════

ACTION_PROTOCOL = 'clastar.dsh.action/v1'
ACTION_OPS = ('probe', 'render_block', 'get_layers')
QUEUE_SERVER_ID = 'clastar-dsh-queue'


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


class QueueBusy(Exception):
    """并发槽位已满，任务根本没有提交。"""


class ActionJob(object):
    """一次请求/响应：UUID + 一次性结果槽（等价于 BuilderMCP 的 oneshot::Sender）。"""

    __slots__ = ('id', 'op', 'args', 'created_at', '_slot')

    def __init__(self, op, args):
        self.id = uuid.uuid4().hex
        self.op = op
        self.args = args or {}
        self.created_at = time.time()
        self._slot = queue.Queue(maxsize=1)

    def public(self):
        return {
            'id': self.id,
            'op': self.op,
            'args': self.args,
            'protocol': ACTION_PROTOCOL,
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
    """待办队列 + 并发上限 + 统计。所有状态都在锁里改。"""

    def __init__(self, capacity=None, timeout=None):
        self.capacity = int(capacity or ACTION_CAPACITY)
        self.timeout = float(timeout or ACTION_TIMEOUT)
        self._lock = threading.Lock()
        self._jobs = {}
        self._pending = queue.Queue()
        self._slots = threading.BoundedSemaphore(self.capacity)
        self._last_poll = 0.0
        self._started_at = time.time()
        self._stats = {
            'submitted': 0,
            'delivered': 0,
            'replies': 0,
            'timeouts': 0,
            'busy': 0,
            'unknownReplies': 0,
        }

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
                self._jobs[job.id] = job
                self._stats['submitted'] += 1
            _write_json_file(queue_dirs()['pending'] / (job.id + '.json'), job.public())
            self._pending.put(job)
            _queue_log('submit %s %s' % (job.op, job.id))
            yield job
        finally:
            with self._lock:
                self._jobs.pop(job.id, None)
            _remove_file(queue_dirs()['pending'] / (job.id + '.json'))
            self._slots.release()

    def next_jobs(self, max_jobs=4, wait_ms=1200):
        """工坊轮询取任务；先等一会儿（长轮询）再返回空列表。"""
        self._last_poll = time.time()
        out = []
        deadline = time.monotonic() + max(0, int(wait_ms)) / 1000.0
        while len(out) < max_jobs:
            if out:
                timeout = 0.02
            else:
                timeout = max(0.0, deadline - time.monotonic())
            try:
                job = self._pending.get(timeout=timeout)
            except queue.Empty:
                break
            with self._lock:
                alive = job.id in self._jobs
            if alive:
                out.append(job)
        if out:
            with self._lock:
                self._stats['delivered'] += len(out)
        return out

    def deliver(self, job_id, payload):
        with self._lock:
            job = self._jobs.get(job_id)
        if job is None:
            with self._lock:
                self._stats['unknownReplies'] += 1
            _queue_log('reply-unknown %s' % job_id)
            return False
        job.deliver(payload)
        with self._lock:
            self._stats['replies'] += 1
        audit = dict(payload)
        result = audit.get('result')
        if isinstance(result, dict) and 'dataUrl' in result:
            slim = dict(result)
            slim['dataUrlBytes'] = len(str(slim.pop('dataUrl') or ''))
            audit['result'] = slim
        _write_json_file(queue_dirs()['reply'] / (job_id + '.json'), audit)
        _queue_log('reply %s %s ok=%s' % (job.op, job_id, bool(payload.get('ok'))))
        return True

    def note_timeout(self):
        with self._lock:
            self._stats['timeouts'] += 1

    def has_poller(self, stale=None):
        limit = POLLER_STALE_SECONDS if stale is None else float(stale)
        return (time.time() - self._last_poll) <= limit

    def stats(self):
        with self._lock:
            snap = dict(self._stats)
            inflight = len(self._jobs)
        snap.update({
            'protocol': ACTION_PROTOCOL,
            'capacity': self.capacity,
            'inflight': inflight,
            'timeoutSeconds': self.timeout,
            'lastPollAt': self._last_poll or None,
            'pollerAlive': self.has_poller(),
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
    server_version = QUEUE_SERVER_ID + '/0.2'
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        return

    def _origin(self):
        return str(self.headers.get('Origin') or '').strip()

    def _origin_ok(self):
        return _origin_allowed(self._origin())

    def _cors(self):
        origin = self._origin()
        self.send_header('Access-Control-Allow-Origin', origin or '*')
        if origin:
            self.send_header('Vary', 'Origin')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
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

    def do_OPTIONS(self):
        if not self._origin_ok():
            self.send_response(403)
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        self.send_response(204)
        self._cors()
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        parts = urllib.parse.urlsplit(self.path)
        path = parts.path
        if not self._origin_ok():
            return self._send_json(403, {'ok': False, 'error': 'origin not allowed'}, with_cors=False)
        action_queue = self.server.action_queue
        if path == '/api/dsh/queue/hello':
            state = _ACTION_SERVER_STATE or {}
            return self._send_json(200, {
                'ok': True,
                'server': QUEUE_SERVER_ID,
                'protocol': ACTION_PROTOCOL,
                'version': SERVER_INFO['version'],
                'port': state.get('port'),
                'ops': list(ACTION_OPS),
                'timeoutSeconds': action_queue.timeout,
                'capacity': action_queue.capacity,
                'bridgeDir': str(bridge_dir()),
            })
        if path == '/api/dsh/queue/pending':
            query = urllib.parse.parse_qs(parts.query)
            wait_ms = _clamp_int((query.get('wait') or ['0'])[0], 0, 5000)
            max_jobs = _clamp_int((query.get('max') or ['4'])[0], 1, 8)
            jobs = action_queue.next_jobs(max_jobs=max_jobs, wait_ms=wait_ms)
            return self._send_json(200, {
                'ok': True,
                'server': QUEUE_SERVER_ID,
                'protocol': ACTION_PROTOCOL,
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
            return self._send_json(403, {'ok': False, 'error': 'origin not allowed'}, with_cors=False)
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
        accepted = self.server.action_queue.deliver(job_id, payload)
        return self._send_json(200 if accepted else 409, {'ok': accepted, 'id': job_id})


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
        state = {
            'ok': True,
            'port': port,
            'url': 'http://127.0.0.1:%d' % port,
            'protocol': ACTION_PROTOCOL,
            'pid': os.getpid(),
            'startedAt': time.time(),
            'ops': list(ACTION_OPS),
            'dirs': {k: str(v) for k, v in queue_dirs().items()},
        }
        _ACTION_SERVER_STATE = state
        _write_json_file(bridge_dir() / 'queue.json', state)
        try:
            sys.stderr.write('[clastar-mcp] read-only action queue listening on %s\n' % state['url'])
            sys.stderr.flush()
        except Exception:
            pass
        return state


def _submit_action(op, args, timeout=None):
    """投递一个只读动作并等回包。返回 (提交信息, 错误结果)。"""
    dirs = queue_dirs()
    action_queue = _ACTION_QUEUE
    if action_queue is None:
        state = _ACTION_SERVER_STATE or {}
        return None, _text_result({
            'ok': False,
            'online': False,
            'error': '只读动作通道未启动',
            'hint': state.get('error') or 'MCP 侧队列端点没有起来，请重启 MCP 服务。',
            'bridgeDir': str(dirs['root']),
        }, is_error=True)
    if op not in ACTION_OPS:
        return None, _text_result({'ok': False, 'error': '未知动作: %s' % op}, is_error=True)
    if not action_queue.has_poller():
        state = _ACTION_SERVER_STATE or {}
        return None, _text_result({
            'ok': False,
            'online': False,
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
        return None, _text_result({'ok': False, 'error': str(exc), 'queue': action_queue.stats()}, is_error=True)
    elapsed = int((time.time() - started) * 1000)
    if reply is None:
        action_queue.note_timeout()
        return None, _text_result({
            'ok': False,
            'online': True,
            'id': job.id if job else None,
            'error': '等待像素工坊响应超时（%.0f 秒）' % wait,
            'hint': '确认工坊页面仍然打开且动作通道显示「已连接」；首次加载内嵌渲染器或大尺寸渲染会慢一些，可以重试。',
            'elapsedMs': elapsed,
            'pendingDir': str(dirs['pending']),
            'queue': action_queue.stats(),
        }, is_error=True)
    return {'reply': reply, 'elapsedMs': elapsed, 'jobId': job.id if job else None}, None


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


def tool_copy_asset_to_mod_dir(args):
    data, root = load_index()
    if data is None:
        return _text_result({'ok': False, 'error': '未找到 DSH 资产索引', 'bridgeDir': str(root)}, is_error=True)

    target_raw = str(args.get('target_dir') or '').strip()
    if not target_raw:
        return _text_result({'ok': False, 'error': '缺少 target_dir 参数'}, is_error=True)
    target_root = pathlib.Path(target_raw).expanduser().resolve()

    entry_type, item = _resolve_entry(
        data,
        root,
        ref=str(args.get('ref') or '').strip(),
        asset_id=str(args.get('id') or '').strip(),
        name=str(args.get('name') or '').strip(),
    )
    if not item:
        return _text_result({'ok': False, 'error': '未匹配到指定资产或模型'}, is_error=True)

    overwrite = bool(args.get('overwrite', True))
    candidates = []
    if entry_type == 'asset':
        candidates = item.get('resolvedFiles') or []
    elif entry_type == 'model':
        candidates = item.get('resolvedParts') or []
    elif item.get('relPath') or item.get('path'):
        candidates = [{'relPath': item.get('relPath') or item.get('path'), 'absPath': item.get('absPath')}]

    copied = []
    for c in candidates:
        rel = _safe_rel(c.get('relPath') or '')
        src = pathlib.Path(c['absPath']) if c.get('absPath') else None
        if not rel or not src or not src.is_file():
            continue
        dest = (target_root / rel).resolve()
        if target_root != dest and target_root not in dest.parents:
            return _text_result({'ok': False, 'error': f'非法目标路径: {rel}'}, is_error=True)
        if dest.exists() and not overwrite:
            copied.append({'relPath': rel, 'destPath': str(dest), 'skipped': True})
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dest)
        copied.append({'relPath': rel, 'destPath': str(dest), 'skipped': False})

    return _text_result({
        'ok': True,
        'ref': item.get('ref'),
        'targetDir': str(target_root),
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
        'description': 'Copy resolved asset files (.png, .png.mcmeta, .bbmodel) from the Clastar bridge store into a target mod or resourcepack directory.',
        'inputSchema': {
            'type': 'object',
            'required': ['target_dir'],
            'properties': {
                'ref': {'type': 'string'},
                'id': {'type': 'string'},
                'name': {'type': 'string'},
                'target_dir': {'type': 'string', 'description': 'Target mod resources or resourcepack root directory'},
                'overwrite': {'type': 'boolean', 'default': True},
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
