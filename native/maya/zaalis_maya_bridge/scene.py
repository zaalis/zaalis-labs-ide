"""Objects, attributes, animation and files. Every change is one Ctrl+Z step."""
import contextlib
import functools
import os
import time

import maya.cmds as cmds
import maya.mel as mel

from .ops import CHUNK_PREFIX, OpError, _check_editable, _resolve, _short


@contextlib.contextmanager
def _chunk(label):
    name = "%s_%s_%d" % (CHUNK_PREFIX, label, time.time_ns())
    cmds.undoInfo(openChunk=True, chunkName=name)
    failed = False
    try:
        yield
    except Exception:
        failed = True
        raise
    finally:
        cmds.undoInfo(closeChunk=True)
        if failed and cmds.undoInfo(query=True, undoName=True) == name:
            cmds.undo()


def undoable(function):
    @functools.wraps(function)
    def wrapper(*args, **kwargs):
        with _chunk(function.__name__):
            return function(*args, **kwargs)

    return wrapper


def set_value(node, attribute, value):
    """setAttr for numbers, booleans, strings, enums by name, vectors."""
    plug = "%s.%s" % (node, attribute)
    if not cmds.objExists(plug):
        raise OpError("No attribute %s" % plug)
    kind = cmds.getAttr(plug, type=True)
    if kind == "string":
        cmds.setAttr(plug, str(value), type="string")
    elif isinstance(value, (list, tuple)):
        if len(value) == 3:
            cmds.setAttr(plug, value[0], value[1], value[2], type="double3")
        elif len(value) == 2:
            cmds.setAttr(plug, value[0], value[1], type="double2")
        else:
            raise OpError("%s: give 2 or 3 numbers" % plug)
    elif kind == "enum" and isinstance(value, str):
        names = cmds.attributeQuery(attribute, node=node, listEnum=True)[0].split(":")
        lowered = [n.split("=")[0].lower() for n in names]
        if value.lower() not in lowered:
            raise OpError("%s: choose among %s" % (plug, ", ".join(names)))
        cmds.setAttr(plug, lowered.index(value.lower()))
    else:
        cmds.setAttr(plug, value)


def get_value(node, attribute):
    try:
        value = cmds.getAttr("%s.%s" % (node, attribute))
    except Exception as exc:
        return "<%s>" % exc
    if isinstance(value, list) and len(value) == 1:
        return list(value[0])
    return value


def get_attributes(node, attributes=None, keyable_only=True):
    """Values of the named attributes, or of the node's channel-box attributes."""
    node = _resolve(node)
    names = attributes or cmds.listAttr(node, keyable=True) or []
    if not attributes and not keyable_only:
        names = cmds.listAttr(node, settable=True, scalar=True) or names
    return {"node": node, "type": cmds.nodeType(node),
            "attributes": {n: get_value(node, n) for n in names[:200] if cmds.objExists("%s.%s" % (node, n))}}


@undoable
def set_attributes(node, attributes):
    node = _resolve(node)
    _check_editable(node)
    for name, value in attributes.items():
        set_value(node, name, value)
    return get_attributes(node, list(attributes))


PRIMITIVES = {
    "cube": "polyCube", "sphere": "polySphere", "cylinder": "polyCylinder", "cone": "polyCone",
    "plane": "polyPlane", "torus": "polyTorus", "disc": "polyDisc", "pyramid": "polyPyramid",
}


def _place(node, translate=None, rotate=None, scale=None):
    if translate is not None:
        cmds.xform(node, worldSpace=True, translation=translate)
    if rotate is not None:
        cmds.xform(node, worldSpace=True, rotation=rotate)
    if scale is not None:
        cmds.xform(node, scale=scale)


@undoable
def create_primitive(shape, name=None, translate=None, rotate=None, scale=None, options=None):
    """options: keyword arguments of the Maya command (radius, width, subdivisionsX...)."""
    if shape not in PRIMITIVES:
        raise OpError("shape must be one of %s" % ", ".join(sorted(PRIMITIVES)))
    kwargs = dict(options or {})
    if name:
        kwargs["name"] = name
    node = getattr(cmds, PRIMITIVES[shape])(**kwargs)[0]
    _place(node, translate, rotate, scale)
    cmds.sets(node, edit=True, forceElement="initialShadingGroup")
    return {"node": _resolve(node)}


@undoable
def transform(node, translate=None, rotate=None, scale=None, relative=False):
    node = _resolve(node)
    _check_editable(node)
    if relative:
        if translate is not None:
            cmds.move(*translate, node, relative=True, worldSpace=True)
        if rotate is not None:
            cmds.rotate(*rotate, node, relative=True)
        if scale is not None:
            cmds.scale(*scale, node, relative=True)
    else:
        _place(node, translate, rotate, scale)
    return {"node": node, "translate": get_value(node, "translate"),
            "rotate": get_value(node, "rotate"), "scale": get_value(node, "scale")}


@undoable
def duplicate(node, name=None, translate=None, instance=False):
    node = _resolve(node)
    kwargs = {"name": name} if name else {}
    made = (cmds.instance if instance else cmds.duplicate)(node, **kwargs)[0]
    if translate is not None:
        cmds.xform(made, worldSpace=True, translation=translate)
    return {"node": _resolve(made)}


def delete(nodes, confirm=False):
    """Without confirm=true, only says what would go."""
    resolved = [_resolve(n) for n in nodes]
    for node in resolved:
        _check_editable(node)
    below = cmds.listRelatives(resolved, allDescendents=True, fullPath=True) or []
    if not confirm:
        return {"dry_run": True, "would_delete": resolved, "with_descendants": len(below)}
    with _chunk("delete"):
        cmds.delete(resolved)
    return {"deleted": resolved}


@undoable
def set_keyframes(node, attribute, keys, tangent="auto"):
    """keys: [[frame, value], ...]"""
    node = _resolve(node)
    _check_editable(node)
    if not cmds.objExists("%s.%s" % (node, attribute)):
        raise OpError("No attribute %s.%s" % (node, attribute))
    for frame, value in keys:
        cmds.setKeyframe(node, attribute=attribute, time=frame, value=value,
                         inTangentType=tangent, outTangentType=tangent)
    return {"node": node, "attribute": attribute, "keys": len(keys)}


@undoable
def set_timeline(current=None, start=None, end=None):
    if start is not None:
        cmds.playbackOptions(minTime=start, animationStartTime=start)
    if end is not None:
        cmds.playbackOptions(maxTime=end, animationEndTime=end)
    if current is not None:
        cmds.currentTime(current)
    return {"current": cmds.currentTime(query=True),
            "start": cmds.playbackOptions(query=True, minTime=True),
            "end": cmds.playbackOptions(query=True, maxTime=True)}


def _output(path, overwrite, extensions):
    if not os.path.isabs(path):
        raise OpError("path must be absolute")
    if extensions and os.path.splitext(path)[1].lower() not in extensions:
        raise OpError("path must end in %s" % " or ".join(extensions))
    if os.path.exists(path) and not overwrite:
        raise OpError("%s exists. Pass overwrite=true only if the user agreed." % path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    return path.replace("\\", "/")


def export_scene(path, format, nodes=None, start=None, end=None, overwrite=False):
    """fbx, obj, alembic or usd; the whole scene or only `nodes`."""
    endings = {"fbx": (".fbx",), "obj": (".obj",), "alembic": (".abc",), "usd": (".usd", ".usda", ".usdc")}
    if format not in endings:
        raise OpError("format must be fbx, obj, alembic or usd")
    path = _output(path, overwrite, endings[format])
    targets = [_resolve(n) for n in nodes] if nodes else []
    plugin = {"fbx": "fbxmaya", "obj": "objExport", "alembic": "AbcExport", "usd": "mayaUsdPlugin"}[format]
    cmds.loadPlugin(plugin, quiet=True)
    previous = cmds.ls(selection=True, long=True) or []
    # Selecting what to export is not a step the user should have to undo.
    cmds.undoInfo(stateWithoutFlush=False)
    try:
        if targets:
            cmds.select(targets, replace=True)
        first = cmds.playbackOptions(query=True, minTime=True) if start is None else start
        last = cmds.playbackOptions(query=True, maxTime=True) if end is None else end
        if format == "alembic":
            roots = " ".join("-root %s" % t for t in targets)
            cmds.AbcExport(j='-frameRange %s %s -uvWrite -worldSpace %s -file "%s"' % (first, last, roots, path))
        elif format == "usd":
            kwargs = {"file": path, "selection": bool(targets)}
            if start is not None or end is not None:
                kwargs["frameRange"] = (first, last)
            cmds.mayaUSDExport(**kwargs)
        else:
            kind = "FBX export" if format == "fbx" else "OBJexport"
            cmds.file(path, force=True, type=kind, exportSelected=bool(targets), exportAll=not targets)
    finally:
        if previous:
            cmds.select(previous, replace=True)
        else:
            cmds.select(clear=True)
        cmds.undoInfo(stateWithoutFlush=True)
    return {"path": path, "bytes": os.path.getsize(path)}


def save_scene(path=None, confirm=False, overwrite=False):
    current = cmds.file(query=True, sceneName=True)
    target = path or current
    if not target:
        raise OpError("The scene has never been saved: give a path.")
    if not confirm:
        return {"dry_run": True, "would_save_to": target}
    if path:
        path = _output(path, overwrite, (".ma", ".mb"))
        cmds.file(rename=path)
    kind = "mayaAscii" if target.lower().endswith(".ma") else "mayaBinary"
    cmds.file(save=True, type=kind)
    return {"saved": cmds.file(query=True, sceneName=True)}


METHODS = {f.__name__: f for f in (
    get_attributes, set_attributes, create_primitive, transform, duplicate, delete,
    set_keyframes, set_timeline, export_scene, save_scene,
)}
WRITES = set(METHODS) - {"get_attributes"}
