"""Zaalis Maya bridge: lets zaalis IDE inspect, edit and render the open scene."""
from . import core

VERSION = "1.0.0"
_bridge = None


def _main_thread(function):
    import maya.utils

    return maya.utils.executeInMainThreadWithResult(function)


def commands():
    """All commands and the names of those that change the scene or write files."""
    from . import ops, render, scene

    methods = dict(ops.METHODS)
    methods.update(scene.METHODS)
    methods.update(render.METHODS)
    methods.pop("ping", None)
    writes = {"apply_plan", "undo_last", "execute_python"} | scene.WRITES | render.WRITES
    return methods, writes


def start(dispatch=None):
    """Start the bridge (restarts it if already running). Returns the port."""
    global _bridge
    stop()
    methods, writes = commands()
    _bridge = core.Bridge("maya", VERSION, methods, writes, dispatch or _main_thread)
    port = _bridge.start()
    print("[zaalis] Maya bridge ready on 127.0.0.1:%d" % port)
    return port


def stop():
    global _bridge
    if _bridge is not None:
        _bridge.stop()
        _bridge = None
