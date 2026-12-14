"""Operations executed inside Maya. Every function here must run on Maya's main thread.

Safety rules:
- nothing here deletes nodes, opens, or saves a file (see scene.py for that);
- every change goes through apply_plan(): one undo chunk, all or nothing;
- reparenting must not move anything in world space.
"""
import contextlib
import io
import os
import re
import tempfile
import time
import traceback
import uuid

import maya.cmds as cmds
import maya.api.OpenMaya as om

CHUNK_PREFIX = "zaalisMCP"
NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
DEFAULT_CAMERAS = ("|persp", "|top", "|front", "|side")


class OpError(Exception):
    pass


# --------------------------------------------------------------------------- helpers
def _resolve(ref):
    """Return the unique long name for a name, path or UUID."""
    if not ref or not isinstance(ref, str):
        raise OpError("Node reference must be a non-empty string.")
    if any(c in ref for c in "*?"):
        raise OpError("Wildcards are not allowed here: %r" % ref)
    found = cmds.ls(ref, long=True) or []
    if not found:
        raise OpError("Node not found: %r" % ref)
    if len(found) > 1:
        raise OpError("Ambiguous name %r, use a full path: %s" % (ref, ", ".join(found[:8])))
    return found[0]


def _short(path):
    return path.split("|")[-1]


def _is_dag(node):
    return bool(cmds.ls(node, dag=True))


def _check_editable(node):
    if node in DEFAULT_CAMERAS or cmds.ls(node, defaultNodes=True):
        raise OpError("Default Maya node, not editable: %s" % node)
    if cmds.referenceQuery(node, isNodeReferenced=True):
        raise OpError("Node comes from a file reference: %s" % node)
    if cmds.lockNode(node, query=True, lock=True)[0]:
        raise OpError("Node is locked: %s" % node)


def _check_new_name(name, current=None):
    if not isinstance(name, str) or not NAME_RE.match(name):
        raise OpError(
            "Invalid Maya name %r: use letters, digits and _, and do not start with a digit." % name
        )
    clashes = [n for n in (cmds.ls(name, long=True) or []) if n != current]
    if clashes:
        raise OpError("Name %r is already used by %s" % (name, clashes[0]))


def _world_matrix(node):
    if cmds.objectType(node, isAType="transform"):
        return cmds.xform(node, query=True, worldSpace=True, matrix=True)
    return None


def _shapes(node):
    return cmds.listRelatives(node, shapes=True, fullPath=True, noIntermediate=True) or []


def _kind(node):
    node_type = cmds.nodeType(node)
    if node_type != "transform":
        return node_type
    shapes = _shapes(node)
    if shapes:
        return cmds.nodeType(shapes[0])
    return "group" if cmds.listRelatives(node, children=True) else "empty_group"


def _children(node):
    return cmds.listRelatives(node, children=True, fullPath=True, type="transform") or []


def _mesh_shape(node):
    node = _resolve(node)
    if cmds.nodeType(node) == "mesh":
        return node
    for shape in _shapes(node):
        if cmds.nodeType(shape) == "mesh":
            return shape
    raise OpError("No polygon mesh on %s" % node)


def _fn_mesh(shape):
    sel = om.MSelectionList()
    sel.add(shape)
    return om.MFnMesh(sel.getDagPath(0))


# --------------------------------------------------------------------------- read
def ping():
    return {"maya": cmds.about(version=True), "batch": cmds.about(batch=True), "pid": os.getpid()}


def scene_info():
    meshes = cmds.ls(type="mesh", noIntermediate=True, long=True) or []
    return {
        "file": cmds.file(query=True, sceneName=True),
        "unsaved_changes": cmds.file(query=True, modified=True),
        "linear_unit": cmds.currentUnit(query=True, linear=True),
        "up_axis": cmds.upAxis(query=True, axis=True),
        "fps": cmds.currentUnit(query=True, time=True),
        "transforms": len(cmds.ls(type="transform") or []),
        "meshes": len(meshes),
        "image_planes": len(cmds.ls(type="imagePlane") or []),
        "undo_enabled": cmds.undoInfo(query=True, state=True),
    }


def outliner(root=None, max_depth=20, max_nodes=2000, include_default_cameras=False):
    count = [0]
    truncated = [False]

    def walk(node, depth):
        count[0] += 1
        kids = _children(node)
        item = {"name": _short(node), "path": node, "type": _kind(node)}
        if not cmds.getAttr(node + ".visibility"):
            item["hidden"] = True
        if kids:
            if depth >= max_depth:
                item["child_count"] = len(kids)
                truncated[0] = True
            else:
                item["children"] = []
                for kid in kids:
                    if count[0] >= max_nodes:
                        truncated[0] = True
                        break
                    item["children"].append(walk(kid, depth + 1))
        return item

    if root:
        roots = [_resolve(root)]
    else:
        roots = cmds.ls(assemblies=True, long=True) or []
        if not include_default_cameras:
            roots = [r for r in roots if r not in DEFAULT_CAMERAS]
    tree = []
    for node in roots:
        if count[0] >= max_nodes:
            truncated[0] = True
            break
        tree.append(walk(node, 0))
    return {"tree": tree, "listed": count[0], "truncated": truncated[0]}


def node_info(node):
    node = _resolve(node)
    info = {
        "name": _short(node),
        "path": node,
        "type": _kind(node),
        "uuid": cmds.ls(node, uuid=True)[0],
        "locked": cmds.lockNode(node, query=True, lock=True)[0],
        "referenced": cmds.referenceQuery(node, isNodeReferenced=True),
    }
    if not _is_dag(node):
        return info
    info["parent"] = (cmds.listRelatives(node, parent=True, fullPath=True) or [None])[0]
    info["children"] = _children(node)
    if cmds.objectType(node, isAType="transform"):
        info["translate"] = cmds.getAttr(node + ".translate")[0]
        info["rotate"] = cmds.getAttr(node + ".rotate")[0]
        info["scale"] = cmds.getAttr(node + ".scale")[0]
        info["visible"] = cmds.getAttr(node + ".visibility")
        box = cmds.exactWorldBoundingBox(node)
        info["world_bbox"] = {
            "min": box[:3],
            "max": box[3:],
            "size": [box[i + 3] - box[i] for i in range(3)],
            "center": [(box[i + 3] + box[i]) / 2.0 for i in range(3)],
        }
    shapes = _shapes(node) or [node]
    info["shapes"] = shapes
    engines = cmds.listConnections(shapes, type="shadingEngine") or []
    materials = []
    for engine in sorted(set(engines)):
        materials += cmds.listConnections(engine + ".surfaceShader") or []
    info["materials"] = sorted(set(materials))
    planes = [s for s in shapes if cmds.nodeType(s) == "imagePlane"]
    if planes:
        info["image_file"] = cmds.getAttr(planes[0] + ".imageName")
    if any(cmds.nodeType(s) == "mesh" for s in shapes):
        info["mesh"] = mesh_stats(node)
    return info


def mesh_stats(node):
    shape = _mesh_shape(node)
    mesh = _fn_mesh(shape)
    face_sizes, _ = mesh.getVertices()
    tri_counts, _ = mesh.getTriangles()
    return {
        "shape": shape,
        "vertices": mesh.numVertices,
        "edges": mesh.numEdges,
        "faces": mesh.numPolygons,
        "triangles": sum(tri_counts),
        "quads": sum(1 for n in face_sizes if n == 4),
        "tri_faces": sum(1 for n in face_sizes if n == 3),
        "ngons": sum(1 for n in face_sizes if n > 4),
        "non_manifold_edges": len(
            cmds.ls(cmds.polyInfo(shape, nonManifoldEdges=True) or [], flatten=True)
        ),
        "uv_sets": mesh.getUVSetNames(),
        "uv_count": mesh.numUVs(),
    }


def components(node, kind="vertex", indices=None, limit=200):
    """Detail of vertices, edges or faces (world space)."""
    shape = _mesh_shape(node)
    mesh = _fn_mesh(shape)
    totals = {"vertex": mesh.numVertices, "edge": mesh.numEdges, "face": mesh.numPolygons}
    if kind not in totals:
        raise OpError("kind must be vertex, edge or face")
    total = totals[kind]
    wanted = list(indices) if indices is not None else list(range(min(total, limit)))
    if len(wanted) > limit:
        wanted = wanted[:limit]
    out = []
    for i in wanted:
        if not 0 <= i < total:
            raise OpError("Index %s out of range (0-%s)" % (i, total - 1))
        if kind == "vertex":
            p = mesh.getPoint(i, om.MSpace.kWorld)
            out.append({"index": i, "position": [p.x, p.y, p.z]})
        elif kind == "edge":
            out.append({"index": i, "vertices": list(mesh.getEdgeVertices(i))})
        else:
            n = mesh.getPolygonNormal(i, om.MSpace.kWorld)
            out.append(
                {"index": i, "vertices": list(mesh.getPolygonVertices(i)), "normal": [n.x, n.y, n.z]}
            )
    return {"shape": shape, "kind": kind, "total": total, "items": out}


def reference_images():
    out = []
    for shape in cmds.ls(type="imagePlane", long=True) or []:
        parent = (cmds.listRelatives(shape, parent=True, fullPath=True) or [None])[0]
        path = cmds.getAttr(shape + ".imageName")
        out.append(
            {
                "transform": parent,
                "shape": shape,
                "image_file": path,
                "file_exists": bool(path) and os.path.isfile(path),
            }
        )
    return out


def audit_names():
    """Find default names, duplicated short names and empty groups."""
    default_re = re.compile(
        r"^(p(Cube|Cylinder|Sphere|Plane|Torus|Cone|Pipe|Disc|Prism|Pyramid|Helix|Solid)|"
        r"group|null|nurbs[A-Za-z]+|curve|locator|imagePlane|polySurface|extrudedSurface|"
        r"loftedSurface|revolvedSurface|transform)\d*$"
    )
    defaults, empties, by_name = [], [], {}
    for node in cmds.ls(type="transform", long=True) or []:
        if node in DEFAULT_CAMERAS:
            continue
        name = _short(node)
        by_name.setdefault(name, []).append(node)
        if default_re.match(name):
            defaults.append(node)
        if cmds.nodeType(node) == "transform" and not cmds.listRelatives(node, children=True):
            empties.append(node)
    return {
        "default_names": defaults,
        "duplicate_names": {k: v for k, v in by_name.items() if len(v) > 1},
        "empty_groups": empties,
    }


# --------------------------------------------------------------------------- selection and view
def get_selection():
    return cmds.ls(selection=True, long=True, flatten=True) or []


def select(nodes, add=False):
    resolved = [_resolve(n) for n in nodes]
    if not resolved:
        cmds.select(clear=True)
    else:
        cmds.select(resolved, add=add, replace=not add, noExpand=True)
    return get_selection()


def select_components(node, kind, indices):
    shape = _mesh_shape(node)
    tag = {"vertex": "vtx", "edge": "e", "face": "f"}.get(kind)
    if not tag:
        raise OpError("kind must be vertex, edge or face")
    total = components(node, kind, indices=[], limit=1)["total"]
    for i in indices:
        if not 0 <= i < total:
            raise OpError("Index %s out of range (0-%s)" % (i, total - 1))
    cmds.select(["%s.%s[%d]" % (shape, tag, i) for i in indices], replace=True)
    return get_selection()


def frame(nodes=None):
    """Frame the given nodes (or everything) in the active viewport."""
    _require_gui()
    if nodes:
        cmds.select([_resolve(n) for n in nodes], replace=True)
        cmds.viewFit()
    else:
        cmds.viewFit(allObjects=True)
    cmds.refresh(force=True)
    return True


def _require_gui():
    if cmds.about(batch=True):
        raise OpError("This needs the Maya interface (not available in batch mode).")


def screenshot(target="viewport"):
    """Save a PNG of the active 3D view, or of the whole Maya window."""
    _require_gui()
    path = os.path.join(tempfile.gettempdir(), "zaalis_maya_%s.png" % uuid.uuid4().hex)
    if target == "viewport":
        import maya.api.OpenMayaUI as omui

        view = omui.M3dView.active3dView()
        view.refresh(False, True)
        image = om.MImage()
        view.readColorBuffer(image, True)
        image.writeToFile(path, "png")
        size = [view.portWidth(), view.portHeight()]
    elif target == "window":
        import maya.OpenMayaUI as omui1

        try:
            from PySide6 import QtWidgets
            from shiboken6 import wrapInstance
        except ImportError:
            from PySide2 import QtWidgets
            from shiboken2 import wrapInstance
        window = wrapInstance(int(omui1.MQtUtil.mainWindow()), QtWidgets.QWidget)
        pixmap = window.grab()
        pixmap.save(path, "PNG")
        size = [pixmap.width(), pixmap.height()]
    else:
        raise OpError("target must be viewport or window")
    return {"_image": path, "size": size}


def pick_at(x, y):
    """Click-select at pixel (x, y) of the viewport screenshot (origin top-left)."""
    _require_gui()
    import maya.OpenMaya as om1
    import maya.api.OpenMayaUI as omui

    view = omui.M3dView.active3dView()
    width, height = view.portWidth(), view.portHeight()
    if not (0 <= x < width and 0 <= y < height):
        raise OpError("Point outside the viewport (%dx%d)" % (width, height))
    om1.MGlobal.selectFromScreen(
        int(x), int(height - 1 - y), om1.MGlobal.kReplaceList, om1.MGlobal.kSurfaceSelectMethod
    )
    return {"selection": get_selection()}


# --------------------------------------------------------------------------- changes
def _op_create_group(op):
    name = op.get("name")
    _check_new_name(name)
    if op.get("parent"):
        parent = _resolve(op["parent"])
        made = cmds.group(empty=True, name=name, parent=parent)
    else:
        made = cmds.group(empty=True, name=name, world=True)
    if _short(made) != name:
        raise OpError("Maya named the group %r instead of %r" % (made, name))
    return {"op": "create_group", "path": _resolve(name)}


def _op_rename(op):
    node = _resolve(op.get("node"))
    _check_editable(node)
    new_name = op.get("new_name")
    old = _short(node)
    if new_name == old:
        return {"op": "rename", "old": old, "new": old, "skipped": "same name"}
    _check_new_name(new_name, current=node)
    made = cmds.rename(node, new_name)
    if _short(made) != new_name:
        raise OpError("Maya named the node %r instead of %r" % (made, new_name))
    return {"op": "rename", "old": old, "new": new_name}


def _op_move(op):
    refs = op.get("nodes") or []
    if not refs:
        raise OpError("move needs at least one node")
    parent = _resolve(op["parent"]) if op.get("parent") else None
    if parent and not cmds.objectType(parent, isAType="transform"):
        raise OpError("Parent must be a group/transform: %s" % parent)
    uuids = [cmds.ls(_resolve(r), uuid=True)[0] for r in refs]
    parent_uuid = cmds.ls(parent, uuid=True)[0] if parent else None
    moved = []
    for uid in uuids:
        node = cmds.ls(uid, long=True)[0]
        parent = cmds.ls(parent_uuid, long=True)[0] if parent_uuid else None
        _check_editable(node)
        if not cmds.objectType(node, isAType="transform"):
            raise OpError("Only transforms can be moved: %s" % node)
        current = (cmds.listRelatives(node, parent=True, fullPath=True) or [None])[0]
        if current == parent:
            continue
        if parent and (parent == node or parent.startswith(node + "|")):
            raise OpError("Cannot move %s inside itself" % node)
        before = _world_matrix(node)
        if parent:
            cmds.parent(node, parent)
        else:
            cmds.parent(node, world=True)
        after_node = cmds.ls(uid, long=True)[0]
        after = _world_matrix(after_node)
        if any(abs(a - b) > 1e-3 * max(1.0, abs(a)) for a, b in zip(before, after)):
            raise OpError("Moving %s would change its position in the scene" % _short(after_node))
        moved.append(_short(after_node))
    return {"op": "move", "moved": moved, "to": _short(parent) if parent else "(world)"}


_OPS = {"create_group": _op_create_group, "rename": _op_rename, "move": _op_move}


def _undo_if_ours(chunk):
    """Undo only if the top of the undo queue is the given chunk."""
    if cmds.undoInfo(query=True, undoName=True) == chunk:
        cmds.undo()
        return True
    return False


def apply_plan(operations, dry_run=True):
    """Run create_group / rename / move operations atomically.

    dry_run=True runs them for real, records the result, then undoes everything.
    """
    if not isinstance(operations, list) or not operations:
        raise OpError("operations must be a non-empty list")
    for i, op in enumerate(operations):
        if not isinstance(op, dict) or op.get("op") not in _OPS:
            raise OpError("Operation %d: 'op' must be one of %s" % (i + 1, sorted(_OPS)))
    if not cmds.undoInfo(query=True, state=True):
        raise OpError("Undo is disabled in Maya; enable it before making changes.")

    chunk = "%s_%d" % (CHUNK_PREFIX, int(time.time() * 1000000))
    selection = cmds.ls(selection=True, uuid=True) or []
    was_modified = cmds.file(query=True, modified=True)
    results, error, tree = [], None, None
    cmds.undoInfo(openChunk=True, chunkName=chunk)
    try:
        for i, op in enumerate(operations):
            try:
                results.append(_OPS[op["op"]](op))
            except Exception as exc:
                error = "Operation %d (%s) failed: %s" % (i + 1, op["op"], exc)
                break
        if dry_run and not error:
            tree = outliner()["tree"]
    finally:
        cmds.undoInfo(closeChunk=True)

    if error or dry_run:
        undone = _undo_if_ours(chunk)
        if undone:
            cmds.file(modified=was_modified)
    # Restore the selection without adding an entry on top of our chunk in the undo queue.
    cmds.undoInfo(stateWithoutFlush=False)
    try:
        existing = cmds.ls(selection, long=True) if selection else []
        if existing:
            cmds.select(existing, replace=True, noExpand=True)
        else:
            cmds.select(clear=True)
    finally:
        cmds.undoInfo(stateWithoutFlush=True)
    if error:
        raise OpError(error + " -- nothing was changed.")
    out = {"dry_run": dry_run, "count": len(results), "results": results}
    if dry_run:
        out["preview_tree"] = tree
    return out


def undo_last():
    """Undo the last change made through this bridge, only if nothing was done after it."""
    name = cmds.undoInfo(query=True, undoName=True) or ""
    if not name.startswith(CHUNK_PREFIX):
        raise OpError("The last action in Maya was not made by the MCP (%r); not undoing." % name)
    cmds.undo()
    return {"undone": name}


def execute_python(code):
    """Run Python in Maya (cmds, mel, om available). One undo step; rolled back if it raises."""
    import maya.mel as mel

    chunk = "%sexec_%d" % (CHUNK_PREFIX, time.time_ns())
    scope = {"cmds": cmds, "mel": mel, "om": om, "result": None}
    output, error = io.StringIO(), None
    cmds.undoInfo(openChunk=True, chunkName=chunk)
    try:
        with contextlib.redirect_stdout(output):
            exec(compile(code, "<maya-mcp>", "exec"), scope)
    except Exception:
        error = traceback.format_exc(limit=-4)
    finally:
        cmds.undoInfo(closeChunk=True)
    if error:
        rolled_back = bool(_undo_if_ours(chunk))
        raise OpError("%s%s" % (error, "-- changes rolled back." if rolled_back else
                                "-- nothing to roll back, or check the scene."))
    return {"result": scope["result"], "output": output.getvalue()[-20000:]}


METHODS = {
    f.__name__: f
    for f in (
        ping, scene_info, outliner, node_info, mesh_stats, components, reference_images,
        audit_names, get_selection, select, select_components, frame, screenshot, pick_at,
        apply_plan, undo_last, execute_python,
    )
}
