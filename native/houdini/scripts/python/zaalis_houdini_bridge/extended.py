"""The extended tools (from fxhoudinimcp), run inside Houdini.

Their wrappers run on the bridge's own thread, because some of them wait for a
render to progress; every call into Houdini is sent to the main thread.
"""
import asyncio
import importlib
import os

from . import handlers

VENDOR = __package__ + "._vendor"
_server = None


def _module(name):
    return importlib.import_module("%s.%s" % (VENDOR, name))


def _load():
    global _server
    if _server is None:
        _module("fxhoudinimcp_server.handlers")  # registers every command
        for name in _module("modules").TOOL_MODULES:
            _module("fxhoudinimcp.tools." + name)
        _server = _module("fxhoudinimcp.server")
    return _server


def _run(command, params):
    dispatcher = _module("fxhoudinimcp_server.dispatcher")
    handler = dispatcher._handler_registry.get(command)
    if handler is None:
        raise ValueError("This Houdini has no command '%s'" % command)
    with dispatcher._undo_group(command):
        return handlers.to_json(handler(**params))


class _Bridge(object):
    """What the upstream wrappers call to reach Houdini."""

    def __init__(self, on_main_thread):
        self._on_main_thread = on_main_thread

    async def execute(self, command, params=None, timeout=None):
        def attempt():
            try:
                return True, _run(command, params or {})
            except Exception as error:
                return False, error

        ok, value = self._on_main_thread(attempt)
        if ok:
            return value
        errors = _module("fxhoudinimcp.errors")
        raise errors.HoudiniCommandError(message=str(value), code=type(value).__name__)


def call(tool, arguments, on_main_thread):
    server = on_main_thread(_load)
    function = server.TOOLS.get(tool)
    if function is None:
        raise ValueError("Unknown tool: %r" % tool)
    context = _module("fxhoudinimcp._sdk").Context()
    server.current.bridge = _Bridge(on_main_thread)
    # A private loop, never Houdini's own event loop.
    loop = asyncio.ProactorEventLoop() if os.name == "nt" else asyncio.SelectorEventLoop()
    try:
        return loop.run_until_complete(function(context, **(arguments or {})))
    finally:
        loop.close()
        server.current.bridge = None
