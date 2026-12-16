"""The extended tools (from GG_MayaMCP), run inside Maya."""
import asyncio
import importlib
import inspect
import os

from .scene import _chunk

VENDOR = __package__ + "._vendor"
_tools = None
_readers = set()


class _Collector(object):
    def tool(self, name=None, annotations=None, **kwargs):
        def register(function):
            key = name.replace(".", "_")
            _tools[key] = function
            if annotations is not None and annotations.hints.get("readOnlyHint"):
                _readers.add(key)
            return function

        return register


def load():
    global _tools
    if _tools is None:
        _tools = {}
        try:
            collector = _Collector()
            for name in importlib.import_module(VENDOR + ".modules").TOOL_MODULES:
                module = importlib.import_module("%s.maya_mcp.registrars.%s" % (VENDOR, name))
                for attribute in dir(module):
                    if attribute.startswith("register_"):
                        getattr(module, attribute)(collector)
        except Exception:
            _tools = None  # try again, and report the real cause, at the next call
            raise
    return _tools


def _key(tool):
    return str(tool).replace(".", "_")


def changes(tool):
    load()
    return _key(tool) not in _readers


def _finish(value):
    """A few wrappers are coroutines (they report progress): run them to the end."""
    if not inspect.iscoroutine(value):
        return value
    # A private loop, never Maya's own event loop.
    loop = asyncio.ProactorEventLoop() if os.name == "nt" else asyncio.SelectorEventLoop()
    try:
        return loop.run_until_complete(value)
    finally:
        loop.close()


def call(tool, arguments=None):
    function = load().get(_key(tool))
    if function is None:
        raise ValueError("Unknown tool: %r" % tool)
    if not changes(tool):
        return _finish(function(**(arguments or {})))
    with _chunk(_key(tool)):  # one undo step, like the other tools
        return _finish(function(**(arguments or {})))
