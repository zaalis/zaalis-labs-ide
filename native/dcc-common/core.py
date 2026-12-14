"""Zaalis bridge core, shared by the Maya and Houdini bridges (standard library only).

One JSON line per connection on 127.0.0.1:
    request  {"token": "...", "command": "...", "params": {...}, "readOnly": false}
    response {"ok": true, "result": ...} or {"ok": false, "error": "..."}

Ports: every application has its own range, and the ranges never overlap, so two
applications cannot end up on the same port. Inside a range the first free port
is taken (exclusive bind), which also covers two instances of one application.
The port and a token drawn at each start are written to
~/.zaalis/bridges/<app>/<pid>.json, where zaalis IDE reads them.
"""
import atexit
import hmac
import json
import os
import secrets
import socket
import threading
import traceback

# Blender's bridge keeps 9877 (Blender Lab's own add-on uses 9876).
PORT_RANGES = {"houdini": (47110, 47129), "maya": (47130, 47149)}
MAX_REQUEST = 4 * 1024 * 1024


def zaalis_home():
    return os.environ.get("ZAALIS_HOME") or os.path.join(os.path.expanduser("~"), ".zaalis")


def discovery_file(app, pid=None):
    return os.path.join(zaalis_home(), "bridges", app, "%d.json" % (pid or os.getpid()))


class Bridge(object):
    def __init__(self, app, version, commands, write_commands, dispatch):
        self.app = app
        self.version = version
        self.commands = commands
        self.write_commands = frozenset(write_commands)
        self.dispatch = dispatch
        self.token = secrets.token_hex(24)
        self.port = 0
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
            raise OSError("No free port in %d-%d: %s" % (first, last, error))
        self._sock.settimeout(1.0)
        self._running = True
        threading.Thread(target=self._accept, name="zaalis-%s-bridge" % self.app, daemon=True).start()
        self._publish()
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

    def _publish(self):
        path = discovery_file(self.app)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        payload = {"app": self.app, "pid": os.getpid(), "port": self.port, "token": self.token, "bridge": self.version}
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
                reply = self.handle(json.loads(line.decode("utf-8")))
            except Exception as exc:
                reply = {"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)}
            try:
                connection.sendall((json.dumps(reply, default=str) + "\n").encode("utf-8"))
            except OSError:
                pass

    def handle(self, request):
        if not isinstance(request, dict) or not hmac.compare_digest(str(request.get("token", "")), self.token):
            return {"ok": False, "error": "Bad token"}
        name = request.get("command")
        if name == "ping":
            return {"ok": True, "result": {"bridge": "zaalis", "app": self.app, "version": self.version, "pid": os.getpid()}}
        function = self.commands.get(name)
        if function is None:
            return {"ok": False, "error": "Unknown command: %r" % name}
        if request.get("readOnly") and name in self.write_commands:
            return {"ok": False, "error": "Read-only mode: '%s' changes the scene or writes files and was refused." % name}
        params = request.get("params") or {}

        def call():
            try:
                return {"ok": True, "result": function(**params)}
            except Exception as exc:
                detail = "%s: %s" % (type(exc).__name__, exc)
                traceback.print_exc()
                return {"ok": False, "error": detail}

        with self._lock:
            return self.dispatch(call)
