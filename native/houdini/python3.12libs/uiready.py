# Zaalis Houdini bridge: starts once the interface is ready.
try:
    import zaalis_houdini_bridge

    zaalis_houdini_bridge.autostart()
except Exception as _error:
    print("[zaalis] startup error: %s" % _error)
