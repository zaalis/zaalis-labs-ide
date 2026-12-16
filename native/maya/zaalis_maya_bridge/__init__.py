"""Zaalis Maya bridge: lets zaalis IDE inspect, edit and render the open scene."""
from . import core

VERSION = "1.1.0"
_bridge = None
_scene = {}


def _main_thread(function):
    import maya.utils

    return maya.utils.executeInMainThreadWithResult(function)


def commands():
    """All commands and the names of those that change the scene or write files."""
    from . import extended, ops, render, scene

    methods = dict(ops.METHODS)
    methods.update(scene.METHODS)
    methods.update(render.METHODS)
    methods.pop("ping", None)
    methods["ext"] = extended.call
    writes = {"apply_plan", "undo_last", "execute_python"} | scene.WRITES | render.WRITES
    return methods, writes


def start(dispatch=None):
    """Start the bridge (restarts it if already running). Returns the port."""
    global _bridge
    stop()
    methods, writes = commands()
    from . import extended

    def changes(command, params):
        return command == "ext" and extended.changes(str(params.get("tool", "")))

    # Scene name and version are gathered on Maya's main thread, when it is idle;
    # the bridge thread only reads the last answer.
    def refresh():
        import maya.cmds as cmds

        _scene.update(scene=cmds.file(query=True, sceneName=True) or "", release=str(cmds.about(version=True)))

    try:
        refresh()  # start() runs on the main thread
    except Exception:
        pass

    def describe():
        try:
            import maya.utils

            maya.utils.executeDeferred(refresh)
        except Exception:
            pass
        return dict(_scene)

    _bridge = core.Bridge("maya", VERSION, methods, writes, dispatch or _main_thread,
                          changes=changes, describe=describe)
    port = _bridge.start()
    print("[zaalis] Maya bridge ready on 127.0.0.1:%d" % port)
    return port


def stop():
    global _bridge
    if _bridge is not None:
        _bridge.stop()
        _bridge = None
