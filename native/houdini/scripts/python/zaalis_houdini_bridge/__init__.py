"""Zaalis Houdini bridge: lets zaalis IDE inspect, edit and render the open scene."""
from . import core

VERSION = "1.1.0"
_bridge = None
# Extended tools that only read: everything else is refused in read-only mode.
READ_PREFIXES = ("get_", "list_", "find_", "search_", "describe_", "inspect_", "check_", "analyze_",
                 "sample_", "compare_", "validate_", "verify_", "count_", "measure_")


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
    from . import extended, handlers

    on_main_thread = dispatch or _main_thread

    def run(function):
        reply = on_main_thread(function)
        if reply.get("ok"):
            reply = dict(reply, result=handlers.to_json(reply.get("result")))
        return reply

    def ext(tool, arguments=None):
        return extended.call(tool, arguments, on_main_thread)

    def changes(command, params):
        return command == "ext" and not str(params.get("tool", "")).startswith(READ_PREFIXES)

    commands = dict(handlers.COMMANDS, ext=ext)
    _bridge = core.Bridge("houdini", VERSION, commands, handlers.WRITE_COMMANDS, run,
                          direct=("ext",), changes=changes, describe=_describe)
    port = _bridge.start()
    print("[zaalis] Houdini bridge ready on 127.0.0.1:%d" % port)
    return port


def _describe():
    """What is open. hou.hipFile is read-only here and safe from another thread."""
    import hou

    return {"scene": hou.hipFile.path(), "release": hou.applicationVersionString()}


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
