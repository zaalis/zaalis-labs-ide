"""Zaalis Houdini bridge: lets zaalis IDE inspect, edit and render the open scene."""
from . import core

VERSION = "1.0.0"
_bridge = None


def _main_thread(function):
    import hou

    if hou.isUIAvailable():
        import hdefereval

        return hdefereval.executeInMainThreadWithResult(function)
    return function()


def start(dispatch=None):
    """Start the bridge (restarts it if already running). Returns the port."""
    global _bridge
    stop()
    from . import handlers

    def run(function):
        reply = (dispatch or _main_thread)(function)
        if reply.get("ok"):
            reply = dict(reply, result=handlers.to_json(reply.get("result")))
        return reply

    _bridge = core.Bridge("houdini", VERSION, handlers.COMMANDS, handlers.WRITE_COMMANDS, run)
    port = _bridge.start()
    print("[zaalis] Houdini bridge ready on 127.0.0.1:%d" % port)
    return port


def stop():
    global _bridge
    if _bridge is not None:
        _bridge.stop()
        _bridge = None


def autostart():
    """Called when Houdini's interface is ready. Batch processes are left alone."""
    import hou

    if not hou.isUIAvailable():
        return
    try:
        start()
    except Exception as error:  # never break Houdini's startup
        print("[zaalis] Houdini bridge failed to start: %s" % error)
