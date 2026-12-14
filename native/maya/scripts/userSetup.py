# Zaalis Maya bridge: starts with the Maya interface (never in batch renders).
import maya.cmds as cmds


def _zaalis_start():
    try:
        import zaalis_maya_bridge

        zaalis_maya_bridge.start()
    except Exception as error:  # never break Maya's startup
        print("[zaalis] Maya bridge failed to start: %s" % error)


if not cmds.about(batch=True):
    cmds.evalDeferred(_zaalis_start, lowestPriority=True)
