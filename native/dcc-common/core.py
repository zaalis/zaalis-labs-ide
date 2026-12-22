"""Zaalis bridge core, shared by the Maya and Houdini bridges (standard library only).

One JSON line per connection on 127.0.0.1:
    request  {"token": "...", "command": "...", "params": {...}, "readOnly": false}
    response {"ok": true, "result": ...} or {"ok": false, "error": "..."}

Ports: every application has its own range, and the ranges never overlap, so two
applications cannot end up on the same port. Inside a range the first free port
is taken (exclusive bind), which also covers two instances of one application;
if the whole range is taken, the system hands out any free one.
The port, a token drawn at each start and what is open are written to
~/.zaalis/bridges/<app>/<pid>.json, which zaalis IDE watches. The file is
refreshed every few seconds, so the IDE also follows a scene that is opened or
renamed, and a file that was removed by hand comes back.
"""
import atexit
import hmac
import json
import os
import secrets
import socket
import threading
import time
import traceback

# Blender's bridge keeps 9877 (Blender Lab's own add-on uses 9876).
PORT_RANGES = {"houdini": (47110, 47129), "maya": (47130, 47149)}
MAX_REQUEST = 16 * 1024 * 1024
HEARTBEAT = 2.0


def zaalis_home():
    return os.environ.get("ZAALIS_HOME") or os.path.join(os.path.expanduser("~"), ".zaalis")


def discovery_file(app, pid=None):
    return os.path.join(zaalis_home(), "bridges", app, "%d.json" % (pid or os.getpid()))


class Bridge(object):
    def __init__(self, app, version, commands, write_commands, dispatch, direct=(), changes=None, describe=None):
        """`direct` commands manage the main thread themselves; `changes` tells
        whether such a call modifies anything; `describe` returns what is open
        (it runs on the bridge thread, so it must be safe to call from there)."""
        self.app = app
        self.direct = frozenset(direct)
        self.changes = changes
        self.describe = describe
        self._state = {}
        self._published = None
        self.version = version
        self.commands = commands
        self.write_commands = frozenset(write_commands)
        self.dispatch = dispatch
        self.token = secrets.token_hex(24)
        self.port = 0
        self.started = time.time()
        self._sock = None
        self._running = False
        self._lock = threading.Lock()  # one command at a time

    # ---------------------------------------------------------------- lifecycle
    def start(self):
        first, last = PORT_RANGES[self.app]
        error = None
        for port in range(first, last + 1):
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                # On Windows SO_REUSEADDR would let two programs share a port.
                if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
                sock.bind(("127.0.0.1", port))
                sock.listen(8)
            except OSError as exc:
                sock.close()
                error = exc
                continue
            self._sock, self.port = sock, port
            break
        else:
            # The range is full (or blocked by the system): any free port will do,
            # the IDE reads it from the discovery file.
            try:
                sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                sock.bind(("127.0.0.1", 0))
                sock.listen(8)
            except OSError as exc:
                raise OSError("No free port (%d-%d: %s): %s" % (first, last, error, exc))
            self._sock, self.port = sock, sock.getsockname()[1]
        self._sock.settimeout(1.0)
        self._running = True
        self._describe()
        self._publish()
        threading.Thread(target=self._accept, name="zaalis-%s-bridge" % self.app, daemon=True).start()
        threading.Thread(target=self._heartbeat, name="zaalis-%s-heartbeat" % self.app, daemon=True).start()
        atexit.register(self.stop)
        return self.port

    def stop(self):
        if not self._running:
            return
        self._running = False
        try:
            self._sock.close()
        except OSError:
            pass
        try:
            os.remove(discovery_file(self.app))
        except OSError:
            pass

    def _describe(self):
        if self.describe is not None:
            try:
                self._state = self.describe() or {}
            except Exception:
                pass

    def _heartbeat(self):
        while self._running:
            time.sleep(HEARTBEAT)
            if not self._running:
                return
            self._describe()
            try:
                if self._published != self._state or not os.path.exists(discovery_file(self.app)):
                    self._publish()
            except OSError:
                pass

    def _publish(self):
        path = discovery_file(self.app)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        payload = {"app": self.app, "pid": os.getpid(), "port": self.port, "token": self.token,
                   "bridge": self.version, "started": self.started}
        payload.update(self._state)
        self._published = dict(self._state)
        handle = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            json.dump(payload, stream)
        os.replace(path + ".tmp", path)

    # ---------------------------------------------------------------- requests
    def _accept(self):
        while self._running:
            try:
                connection, _ = self._sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=self._serve, args=(connection,), daemon=True).start()

    def _serve(self, connection):
        with connection:
            try:
                connection.settimeout(30.0)
                data = b""
                while b"\n" not in data:
                    chunk = connection.recv(65536)
                    if not chunk:
                        break
                    data += chunk
                    if len(data) > MAX_REQUEST:
                        raise ValueError("Request too large")
                line = data.split(b"\n", 1)[0]
                if not line.strip():
                    return
                reply = self.handle(json.loads(line.decode("utf-8")), lambda: self._gone(connection))
                if reply is None:
                    return
            except Exception as exc:
                reply = {"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)}
            try:
                connection.sendall((json.dumps(reply, default=str) + "\n").encode("utf-8"))
            except OSError:
                pass

    @staticmethod
    def _gone(connection):
        """The IDE hung up (the user stopped the agent): nobody waits any more."""
        try:
            connection.setblocking(False)
            return connection.recv(1, socket.MSG_PEEK) == b""
        except (BlockingIOError, InterruptedError):
            return False
        except OSError:
            return True
        finally:
            try:
                connection.settimeout(30.0)
            except OSError:
                pass

    def handle(self, request, gone=None):
        if not isinstance(request, dict) or not hmac.compare_digest(str(request.get("token", "")), self.token):
            return {"ok": False, "error": "Bad token"}
        name = request.get("command")
        if name == "ping":
            # Answered without the lock: a long command never makes the bridge look dead.
            result = {"bridge": "zaalis", "app": self.app, "version": self.version, "pid": os.getpid(), "busy": self._lock.locked()}
            result.update(self._state)
            return {"ok": True, "result": result}
        function = self.commands.get(name)
        if function is None:
            return {"ok": False, "error": "Unknown command: %r" % name}
        params = request.get("params") or {}
        if request.get("readOnly") and (name in self.write_commands or (self.changes is not None and self.changes(name, params))):
            return {"ok": False, "error": "Read-only mode: '%s' changes the scene or writes files and was refused." % name}

        def call():
            try:
                return {"ok": True, "result": function(**params)}
            except Exception as exc:
                detail = "%s: %s" % (type(exc).__name__, exc)
                traceback.print_exc()
                return {"ok": False, "error": detail}

        with self._lock:
            # It waited behind another command and was given up meanwhile.
            if gone is not None and gone():
                return None
            if name in self.direct:
                return call()
            return self.dispatch(call)
