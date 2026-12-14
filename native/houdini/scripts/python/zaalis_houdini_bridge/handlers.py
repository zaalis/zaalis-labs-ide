"""Commands exposed by the bridge. Every function returns JSON-serialisable data.

READ commands never modify the scene (some may cook nodes, which only computes data).
WRITE commands are listed in WRITE_COMMANDS and each one runs inside an undo group,
so a single Ctrl+Z in Houdini reverts one whole action.
"""

import collections
import contextlib
import fnmatch
import io
import os
import tempfile
import time
import traceback
import uuid

import hou

from . import jobs

MAX_STRING = 20000

# --------------------------------------------------------------------------- helpers


def to_json(v):
    """Convert hou objects and friends into plain JSON data."""
    if v is None or isinstance(v, (bool, int, float)):
        return v
    if isinstance(v, str):
        return v if len(v) <= MAX_STRING else v[:MAX_STRING] + "...<truncated %d chars>" % (len(v) - MAX_STRING)
    if isinstance(v, dict):
        return {str(k): to_json(x) for k, x in v.items()}
    if isinstance(v, (list, tuple, set)):
        return [to_json(x) for x in v]
    if isinstance(v, hou.Node):
        return v.path()
    if isinstance(v, hou.Ramp):
        return {
            "ramp": True,
            "basis": [str(b).split(".")[-1] for b in v.basis()],
            "keys": list(v.keys()),
            "values": to_json(v.values()),
        }
    if isinstance(v, hou.EnumValue):
        return str(v).split(".")[-1]
    if hasattr(v, "asTupleOfTuples"):
        return to_json(v.asTupleOfTuples())
    if hasattr(v, "asTuple"):
        return to_json(v.asTuple())
    try:
        return [to_json(x) for x in v]
    except TypeError:
        return str(v)


def _node(path):
    n = hou.node(path)
    if n is None:
        raise ValueError("Node not found: %s" % path)
    return n


def _rounded(vals, nd=5):
    return [round(float(x), nd) for x in vals]


def _flags(n):
    out = {}
    for name, getter in (
        ("display", "isDisplayFlagSet"),
        ("render", "isRenderFlagSet"),
        ("bypass", "isBypassed"),
        ("template", "isTemplateFlagSet"),
        ("hard_locked", "isHardLocked"),
    ):
        g = getattr(n, getter, None)
        if g is None:
            continue
        try:
            out[name] = bool(g())
        except Exception:
            pass
    return out


def _inputs(n):
    res = []
    for c in n.inputConnections():
        item = c.inputItem()
        if isinstance(item, hou.Node):
            src = item.path()
        else:
            try:
                src = "(subnet input %d)" % item.number()
            except Exception:
                src = str(item)
        res.append({"input": c.inputIndex(), "from": src, "from_output": c.outputIndex()})
    return res


def _is_locked_hda(n):
    try:
        return n.isLockedHDA()
    except Exception:
        return False


def node_summary(n):
    t = n.type()
    d = {
        "path": n.path(),
        "name": n.name(),
        "type": t.name(),
        "category": t.category().name(),
        "flags": _flags(n),
        "inputs": _inputs(n),
        "position": _rounded(n.position(), 3),
    }
    try:
        rgb = n.color().rgb()
        if any(abs(c - 0.8) > 1e-3 for c in rgb):
            d["color"] = _rounded(rgb, 3)
    except Exception:
        pass
    try:
        if n.comment():
            d["comment"] = n.comment()
    except Exception:
        pass
    try:
        errs, warns = n.errors(), n.warnings()
        if errs:
            d["errors"] = list(errs)
        if warns:
            d["warnings"] = list(warns)
    except Exception:
        pass
    kids = n.children()
    if kids:
        d["num_children"] = len(kids)
    if t.definition() is not None:
        d["hda"] = {"locked": _is_locked_hda(n), "library": t.definition().libraryFilePath()}
    return d


# --------------------------------------------------------------------------- READ


def ping():
    return {"pong": True, "time": time.time()}


def scene_info():
    start, end = hou.playbar.frameRange()
    contexts = {}
    for n in hou.node("/").children():
        contexts[n.path()] = len(n.children())
    try:
        unit = hou.scaleToMKS("m1")
    except Exception:
        unit = None
    return {
        "houdini_version": hou.applicationVersionString(),
        "license": str(hou.licenseCategory()).split(".")[-1],
        "hip_file": hou.hipFile.path(),
        "hip_name": hou.hipFile.basename(),
        "unsaved_changes": hou.hipFile.hasUnsavedChanges(),
        "fps": hou.fps(),
        "frame_range": [start, end],
        "current_frame": hou.frame(),
        "unit_length_in_meters": unit,
        "ui_available": hou.isUIAvailable(),
        "contexts": contexts,
    }


def get_network(path="/obj", depth=1, max_nodes=400, include_locked_hdas=False, include_notes=True):
    root = _node(path)
    count = [0]
    truncated = [False]

    def walk(n, level):
        out = []
        for c in n.children():
            if count[0] >= max_nodes:
                truncated[0] = True
                break
            count[0] += 1
            s = node_summary(c)
            if level < depth and c.children() and (include_locked_hdas or not _is_locked_hda(c)):
                s["children"] = walk(c, level + 1)
            out.append(s)
        return out

    result = {"root": root.path(), "type": root.type().name(), "depth": depth, "nodes": walk(root, 1)}
    if include_notes:
        notes = []
        try:
            for sn in root.stickyNotes():
                notes.append({"kind": "sticky", "text": sn.text()})
            for nb in root.networkBoxes():
                notes.append({"kind": "box", "comment": nb.comment(), "nodes": [x.name() for x in nb.nodes()]})
        except Exception:
            pass
        if notes:
            result["notes"] = notes
    result["node_count"] = count[0]
    result["truncated"] = truncated[0]
    return result


_SKIP_PARM_TYPES = None


def _skip_types():
    global _SKIP_PARM_TYPES
    if _SKIP_PARM_TYPES is None:
        pt = hou.parmTemplateType
        _SKIP_PARM_TYPES = {pt.Folder, pt.FolderSet, pt.Separator, pt.Label, pt.Button}
    return _SKIP_PARM_TYPES


def _parm_tuple_info(pt):
    tmpl = pt.parmTemplate()
    info = {"label": tmpl.label(), "type": str(tmpl.type()).split(".")[-1]}
    try:
        info["value"] = to_json(pt.eval())
    except Exception as exc:
        info["value_error"] = str(exc)
    exprs = {}
    raws = {}
    animated = False
    for p in pt:
        try:
            exprs[p.name()] = {"expr": p.expression(), "lang": str(p.expressionLanguage()).split(".")[-1]}
        except hou.OperationFailed:
            pass
        except Exception:
            pass
        try:
            if len(p.keyframes()) > 1:
                animated = True
        except Exception:
            pass
        if tmpl.type() == hou.parmTemplateType.String:
            try:
                raw = p.unexpandedString()
                if raw != p.eval():
                    raws[p.name()] = raw
            except Exception:
                pass
    if exprs:
        info["expressions"] = exprs
    if raws:
        info["raw"] = raws
    if animated:
        info["animated"] = True
    try:
        if tmpl.menuItems():
            info["menu"] = list(tmpl.menuItems())
    except Exception:
        pass
    return info


def get_node(path, all_parms=False):
    n = _node(path)
    d = node_summary(n)
    d["type_description"] = n.type().description()
    d["outputs"] = [o.path() for o in n.outputs()]
    try:
        d["messages"] = list(n.messages())
    except Exception:
        pass
    parms = {}
    skip = _skip_types()
    for pt in n.parmTuples():
        tmpl = pt.parmTemplate()
        if tmpl.type() in skip:
            continue
        try:
            at_default = pt.isAtDefault()
        except Exception:
            at_default = False
        if at_default and not all_parms:
            continue
        info = _parm_tuple_info(pt)
        if all_parms:
            info["at_default"] = at_default
        parms[pt.name()] = info
    d["parms"] = parms
    d["parms_mode"] = "all" if all_parms else "non-default only"
    if isinstance(n, hou.ObjNode):
        try:
            d["world_transform"] = to_json(n.worldTransform())
            d["display_sop"] = n.displayNode().path() if n.displayNode() else None
            d["render_sop"] = n.renderNode().path() if n.renderNode() else None
        except Exception:
            pass
    return d


def _num_stats(values, size, max_elems):
    n = len(values) // max(size, 1)
    if n == 0:
        return None
    if n > max_elems:
        return {"skipped": "too many elements (%d)" % n}
    comps = []
    for c in range(size):
        col = values[c::size]
        comps.append({
            "min": round(min(col), 6),
            "max": round(max(col), 6),
            "mean": round(sum(col) / len(col), 6),
        })
    return comps


def _attrib_info(geo, a, cls, count, max_elems, max_unique):
    info = {"type": str(a.dataType()).split(".")[-1], "size": a.size()}
    try:
        if a.isArrayType():
            info["array"] = True
            return info
    except Exception:
        pass
    try:
        q = a.qualifier()
        if q:
            info["qualifier"] = q
    except Exception:
        pass
    name = a.name()
    dt = a.dataType()
    try:
        if cls == "detail":
            info["value"] = to_json(geo.attribValue(name))
            return info
        if count == 0 or count > max_elems:
            if count > max_elems:
                info["stats"] = "skipped (%d elements)" % count
            return info
        if dt == hou.attribData.Float:
            vals = {"point": geo.pointFloatAttribValues, "prim": geo.primFloatAttribValues,
                    "vertex": geo.vertexFloatAttribValues}[cls](name)
            info["stats"] = _num_stats(vals, a.size(), max_elems)
        elif dt == hou.attribData.Int:
            vals = {"point": geo.pointIntAttribValues, "prim": geo.primIntAttribValues,
                    "vertex": geo.vertexIntAttribValues}[cls](name)
            info["stats"] = _num_stats(vals, a.size(), max_elems)
        elif dt == hou.attribData.String and a.size() == 1:
            vals = {"point": geo.pointStringAttribValues, "prim": geo.primStringAttribValues,
                    "vertex": geo.vertexStringAttribValues}[cls](name)
            counter = collections.Counter(vals)
            info["unique_count"] = len(counter)
            info["top_values"] = [[k, c] for k, c in counter.most_common(max_unique)]
    except Exception as exc:
        info["stats_error"] = str(exc)
    return info


def get_geometry(path, sample_points=5, max_elements=2000000, max_unique=15):
    n = _node(path)
    source = n
    if isinstance(n, hou.ObjNode):
        source = n.renderNode() or n.displayNode()
        if source is None:
            raise ValueError("Object %s has no display/render SOP" % path)
    if not isinstance(source, hou.SopNode):
        raise ValueError("%s is not a SOP (or an object containing SOPs)" % source.path())
    geo = source.geometry()
    if geo is None:
        return {"sop": source.path(), "geometry": None, "errors": list(source.errors())}
    npts = geo.intrinsicValue("pointcount")
    nprims = geo.intrinsicValue("primitivecount")
    nverts = geo.intrinsicValue("vertexcount")
    bb = geo.boundingBox()
    out = {
        "sop": source.path(),
        "counts": {"points": npts, "primitives": nprims, "vertices": nverts},
        "bbox": {
            "min": _rounded(bb.minvec()),
            "max": _rounded(bb.maxvec()),
            "size": _rounded(bb.sizevec()),
            "center": _rounded(bb.center()),
        },
    }
    attribs = {}
    for cls, getter, count in (
        ("point", geo.pointAttribs, npts),
        ("prim", geo.primAttribs, nprims),
        ("vertex", geo.vertexAttribs, nverts),
        ("detail", geo.globalAttribs, 1),
    ):
        entries = {}
        for a in getter():
            entries[a.name()] = _attrib_info(geo, a, cls, count, max_elements, max_unique)
        if entries:
            attribs[cls] = entries
    out["attributes"] = attribs
    groups = {}
    for cls, getter in (("point", geo.pointGroups), ("prim", geo.primGroups), ("edge", getattr(geo, "edgeGroups", None))):
        if getter is None:
            continue
        try:
            names = [g.name() for g in getter()]
        except Exception:
            names = []
        if names:
            groups[cls] = names
    out["groups"] = groups
    if nprims and nprims <= 200000:
        out["primitive_types"] = dict(collections.Counter(p.type().name() for p in geo.prims()))
    elif nprims:
        out["primitive_types"] = "skipped (%d prims)" % nprims
    samples = []
    pnames = [a.name() for a in geo.pointAttribs()]
    for i in range(min(int(sample_points), npts)):
        p = geo.point(i)
        samples.append({"ptnum": i, **{nm: to_json(p.attribValue(nm)) for nm in pnames}})
    out["sample_points"] = samples
    return out


def find_nodes(root="/", name_pattern="*", type_pattern="*", max_results=200, include_locked_hdas=False):
    r = _node(root)
    res = []
    for n in r.allSubChildren(recurse_in_locked_nodes=include_locked_hdas):
        if fnmatch.fnmatch(n.name(), name_pattern) and fnmatch.fnmatch(n.type().name(), type_pattern):
            res.append({"path": n.path(), "type": n.type().name(), "category": n.type().category().name()})
            if len(res) >= max_results:
                return {"results": res, "truncated": True}
    return {"results": res, "truncated": False}


def get_selection():
    out = {"selected_nodes": [n.path() for n in hou.selectedNodes()], "current_frame": hou.frame()}
    if hou.isUIAvailable():
        editors = []
        viewers = []
        for pt in hou.ui.paneTabs():
            try:
                if pt.type() == hou.paneTabType.NetworkEditor:
                    editors.append({"pane": pt.name(), "pwd": pt.pwd().path(), "current": pt.isCurrentTab()})
                elif pt.type() == hou.paneTabType.SceneViewer:
                    vp = pt.curViewport()
                    cam = vp.camera()
                    viewers.append({"pane": pt.name(), "viewport": vp.name(), "camera": cam.path() if cam else None,
                                    "pwd": pt.pwd().path()})
            except Exception:
                pass
        out["network_editors"] = editors
        out["scene_viewers"] = viewers
    return out


def get_errors(root="/", include_warnings=True, max_results=200):
    r = _node(root)
    res = []
    for n in r.allSubChildren(recurse_in_locked_nodes=False):
        try:
            errs = list(n.errors())
            warns = list(n.warnings()) if include_warnings else []
        except Exception:
            continue
        if errs or warns:
            item = {"path": n.path(), "type": n.type().name()}
            if errs:
                item["errors"] = errs
            if warns:
                item["warnings"] = warns
            res.append(item)
            if len(res) >= max_results:
                break
    return {"nodes": res, "count": len(res)}


def list_node_types(category="Sop", pattern="*", max_results=300):
    cats = hou.nodeTypeCategories()
    if category not in cats:
        raise ValueError("Unknown category %s. Known: %s" % (category, sorted(cats.keys())))
    res = []
    for name, t in sorted(cats[category].nodeTypes().items()):
        if t.hidden() or t.deprecated():
            continue
        if fnmatch.fnmatch(name, pattern) or fnmatch.fnmatch(t.description().lower(), pattern.lower()):
            res.append({"name": name, "label": t.description()})
            if len(res) >= max_results:
                break
    return {"category": category, "types": res}


def get_node_type_parms(category, type_name, max_parms=400):
    t = hou.nodeType(hou.nodeTypeCategories()[category], type_name)
    if t is None:
        raise ValueError("Unknown node type %s/%s" % (category, type_name))
    res = []

    def walk(templates, folder):
        for tmpl in templates:
            if len(res) >= max_parms:
                return
            ttype = tmpl.type()
            if ttype == hou.parmTemplateType.Folder:
                walk(tmpl.parmTemplates(), folder + [tmpl.label()])
                continue
            if ttype in _skip_types():
                continue
            e = {"name": tmpl.name(), "label": tmpl.label(), "type": str(ttype).split(".")[-1],
                 "components": tmpl.numComponents()}
            if folder:
                e["folder"] = "/".join(folder)
            try:
                e["default"] = to_json(tmpl.defaultValue())
            except Exception:
                pass
            try:
                if tmpl.menuItems():
                    e["menu"] = list(tmpl.menuItems())
            except Exception:
                pass
            res.append(e)

    walk(t.parmTemplateGroup().entries(), [])
    return {"type": type_name, "label": t.description(), "min_inputs": t.minNumInputs(),
            "max_inputs": t.maxNumInputs(), "parms": res}


def capture_viewport(width=1280, height=720, frame=None):
    """Flipbook the current Scene Viewer for one frame into an image (viewer settings untouched)."""
    if not hou.isUIAvailable():
        raise RuntimeError("No UI available (hython). Use render tools instead.")
    viewer = hou.ui.paneTabOfType(hou.paneTabType.SceneViewer)
    if viewer is None:
        raise RuntimeError("No Scene Viewer pane open")
    f = hou.frame() if frame is None else float(frame)
    stem = os.path.join(tempfile.gettempdir(), "zaalis_houdini_%s" % uuid.uuid4().hex)
    output = stem + ".$F4.png"
    settings = viewer.flipbookSettings().stash()
    settings.frameRange((f, f))
    settings.output(output.replace("\\", "/"))
    settings.useResolution(True)
    settings.resolution((int(width), int(height)))
    viewer.flipbook(viewer.curViewport(), settings)
    written = output.replace("$F4", "%04d" % int(round(f)))
    if not os.path.isfile(written):
        raise RuntimeError("Houdini wrote no image")
    os.replace(written, stem + ".png")
    return {"_image": stem + ".png", "frame": f}


# --------------------------------------------------------------------------- WRITE


@contextlib.contextmanager
def _undo(label):
    """One Ctrl+Z step, undone at once when the action fails part way."""
    name = "zaalis: %s [%s]" % (label, uuid.uuid4().hex[:6])
    try:
        with hou.undos.group(name):
            yield
    except Exception:
        labels = hou.undos.undoLabels()
        if labels and labels[0] == name:
            hou.undos.performUndo()
        raise


def _set_parm_values(n, parms):
    changed = []
    for key, value in (parms or {}).items():
        pt = n.parmTuple(key)
        p = n.parm(key)
        if isinstance(value, dict) and "expr" in value:
            target = p or (pt[0] if pt else None)
            if target is None:
                raise ValueError("No parm %s on %s" % (key, n.path()))
            lang = hou.exprLanguage.Python if value.get("lang", "hscript").lower() == "python" else hou.exprLanguage.Hscript
            target.setExpression(value["expr"], lang)
        elif isinstance(value, (list, tuple)) and pt is not None:
            pt.set(value)
        elif p is not None:
            if p.parmTemplate().type() == hou.parmTemplateType.Menu and isinstance(value, str):
                items = p.parmTemplate().menuItems()
                try:
                    p.set(value)
                except Exception:
                    p.set(list(items).index(value))
            else:
                p.set(value)
        elif pt is not None:
            pt.set(value if isinstance(value, (list, tuple)) else [value] * len(pt))
        else:
            raise ValueError("No parm %s on %s" % (key, n.path()))
        changed.append(key)
    return changed


def create_node(parent, node_type, name=None, inputs=None, parms=None, position=None, display=False):
    par = _node(parent)
    with _undo("create %s" % node_type):
        n = par.createNode(node_type, name)
        for i, src in enumerate(inputs or []):
            if src:
                n.setInput(i, _node(src))
        if parms:
            _set_parm_values(n, parms)
        if position:
            n.setPosition(hou.Vector2(position[0], position[1]))
        else:
            n.moveToGoodPosition()
        if display and hasattr(n, "setDisplayFlag"):
            n.setDisplayFlag(True)
            if hasattr(n, "setRenderFlag"):
                n.setRenderFlag(True)
    return node_summary(n)


def set_parms(path, parms):
    n = _node(path)
    with _undo("set parms on %s" % n.name()):
        changed = _set_parm_values(n, parms)
    return {"path": n.path(), "changed": changed}


def connect_nodes(source, target, input_index=0, output_index=0):
    t = _node(target)
    with _undo("connect"):
        if source:
            t.setInput(int(input_index), _node(source), int(output_index))
        else:
            t.setInput(int(input_index), None)
    return node_summary(t)


def set_flags(path, display=None, render=None, bypass=None, template=None):
    n = _node(path)
    with _undo("flags on %s" % n.name()):
        if display is not None:
            n.setDisplayFlag(bool(display))
        if render is not None:
            n.setRenderFlag(bool(render))
        if bypass is not None:
            n.bypass(bool(bypass))
        if template is not None:
            n.setTemplateFlag(bool(template))
    return node_summary(n)


def rename_node(path, new_name):
    n = _node(path)
    with _undo("rename %s" % n.name()):
        n.setName(new_name, unique_name=True)
    return node_summary(n)


def delete_nodes(paths, confirm=False):
    nodes = [_node(p) for p in paths]
    if not confirm:
        return {"dry_run": True, "would_delete": [n.path() for n in nodes],
                "note": "Call again with confirm=true to delete (undoable with Ctrl+Z)."}
    with _undo("delete %d node(s)" % len(nodes)):
        deleted = []
        for n in nodes:
            deleted.append(n.path())
            n.destroy()
    return {"deleted": deleted}


def layout_children(path):
    n = _node(path)
    with _undo("layout %s" % n.name()):
        n.layoutChildren()
    return {"path": n.path()}


def _cook_report(n, force=True):
    t0 = time.time()
    failed = None
    try:
        n.cook(force=force)
    except hou.OperationFailed as exc:
        failed = str(exc)
    return {"path": n.path(), "cook_seconds": round(time.time() - t0, 4), "failed": failed,
            "errors": list(n.errors()), "warnings": list(n.warnings())}


def create_wrangle(parent, snippet, name=None, input_node=None, run_over="point", display=False):
    par = _node(parent)
    with _undo("create wrangle"):
        n = par.createNode("attribwrangle", name)
        if input_node:
            n.setInput(0, _node(input_node))
        n.parm("snippet").set(snippet)
        cls = n.parm("class")
        tokens = list(cls.parmTemplate().menuItems())
        if run_over in tokens:
            cls.set(tokens.index(run_over))
        n.moveToGoodPosition()
        if display:
            n.setDisplayFlag(True)
            n.setRenderFlag(True)
    report = _cook_report(n)
    report["node"] = node_summary(n)
    return report


def cook_node(path, force=False):
    return _cook_report(_node(path), force=force)


def set_frame(frame):
    hou.setFrame(float(frame))
    return {"current_frame": hou.frame()}


def render_rop(path, start=None, end=None, step=1):
    n = _node(path)
    if start is None:
        rng = None
    else:
        rng = (float(start), float(end if end is not None else start), float(step))
    t0 = time.time()
    if rng:
        n.render(frame_range=rng)
    else:
        n.render()
    return {"path": n.path(), "seconds": round(time.time() - t0, 2), "errors": list(n.errors())}


def create_hda(path, type_name, label=None, hda_file=None, version=None, min_inputs=None, max_inputs=None):
    n = _node(path)
    if hda_file is None:
        hda_file = os.path.join(hou.text.expandString("$HOUDINI_USER_PREF_DIR"), "otls", "%s.hda" % type_name)
    hda_file = hda_file.replace("\\", "/")
    with _undo("create HDA %s" % type_name):
        kwargs = {"name": type_name, "hda_file_name": hda_file, "description": label or type_name}
        if version:
            kwargs["version"] = str(version)
        if min_inputs is not None:
            kwargs["min_num_inputs"] = int(min_inputs)
        if max_inputs is not None:
            kwargs["max_num_inputs"] = int(max_inputs)
        hda_node = n.createDigitalAsset(**kwargs)
    return {"node": node_summary(hda_node), "library": hda_file}


def save_hip(path=None, confirm=False):
    target = path or hou.hipFile.path()
    if not confirm:
        return {"dry_run": True, "would_save_to": target, "note": "Call again with confirm=true to save."}
    if path:
        hou.hipFile.save(file_name=path.replace("\\", "/"))
    else:
        hou.hipFile.save()
    return {"saved": hou.hipFile.path()}


def execute_python(code):
    """Run arbitrary Python in Houdini. Set a variable named `result` to return data."""
    ns = {"hou": hou, "result": None}
    buf = io.StringIO()
    with _undo("execute python"):
        with contextlib.redirect_stdout(buf):
            exec(compile(code, "<claude-mcp>", "exec"), ns)
    return {"result": to_json(ns.get("result")), "stdout": buf.getvalue()[-MAX_STRING:]}


# --------------------------------------------------------------------------- background work

RENDER_SCRIPT = """import sys, hou
hip, original, node_path = sys.argv[1], sys.argv[2], sys.argv[3]
start, end, step = [float(v) for v in sys.argv[4:7]]
hou.hipFile.load(hip, suppress_save_prompt=True, ignore_load_warnings=True)
hou.hipFile.setName(original)  # so that $HIP points to the real project folder
node = hou.node(node_path)
if hasattr(node, "render"):
    node.render(frame_range=(start, end, step), verbose=True, output_progress=True)
else:
    button = node.parm("execute")
    if button is None:
        raise SystemExit("%s cannot be rendered" % node_path)
    button.pressButton()
errors = node.errors()
if errors:
    print("\\n".join(errors))
    sys.exit(1)
"""


def _output_folder(node):
    for name in ("sopoutput", "picture", "vm_picture", "outputimage", "lopoutput", "copoutput", "dopoutput"):
        parm = node.parm(name)
        if parm is not None:
            value = parm.eval()
            if value and value != "ip":
                return os.path.dirname(value)
    return None


def render_start(path, start=None, end=None, step=1):
    """Run a ROP or File Cache in a separate hython on a copy of the scene."""
    node = _node(path)
    first = hou.frame() if start is None else float(start)
    last = first if end is None else float(end)
    job_id = jobs.new_id()
    folder = jobs.work_dir(job_id)
    modified = hou.hipFile.hasUnsavedChanges()
    original = hou.hipFile.path()
    copy = os.path.join(folder, "scene" + os.path.splitext(original)[1]).replace("\\", "/")
    hou.hipFile.save(file_name=copy, save_to_recent_files=False)
    hou.hipFile.setName(original)
    script = os.path.join(folder, "render.py")
    with open(script, "w", encoding="utf-8") as stream:
        stream.write(RENDER_SCRIPT)
    hython = os.path.join(hou.text.expandString("$HB"), "hython.exe" if os.name == "nt" else "hython")
    output = _output_folder(node) or folder
    command = [hython, script, copy, original, node.path(), str(first), str(last), str(float(step))]
    env = dict(os.environ)
    env["HOUDINI_SCRIPT_LICENSE"] = env.get("HOUDINI_SCRIPT_LICENSE", "hbatch -R")
    info = jobs.start(job_id, command, output, "%s %s-%s" % (node.path(), first, last),
                      int((last - first) / float(step)) + 1, env=env)
    if modified:
        info["note"] = "The open scene still has unsaved changes; the job renders them from a copy."
    return info


def render_job(job_id):
    return jobs.status(job_id)


def render_jobs():
    return jobs.listing()


def render_cancel(job_id):
    return jobs.cancel(job_id)


def list_render_nodes(root="/"):
    """Every ROP / cache node that can be rendered, with where it writes."""
    res = []
    for n in _node(root).allSubChildren(recurse_in_locked_nodes=False):
        category = n.type().category().name()
        if category == "Driver" or n.type().name().split("::")[0] in ("filecache", "rop_geometry", "usdrender_rop", "usd_rop"):
            res.append({"path": n.path(), "type": n.type().name(), "output": _output_folder(n)})
    return {"nodes": res[:200]}


# --------------------------------------------------------------------------- Solaris / USD

def _stage(path):
    node = _node(path)
    if not isinstance(node, hou.LopNode):
        raise ValueError("%s is not a LOP node" % path)
    stage = node.stage()
    if stage is None:
        raise ValueError("No USD stage on %s: %s" % (path, list(node.errors())))
    return stage


def usd_stage_info(path, max_prims=300):
    """Prims of the composed stage, and its cameras, lights, materials and render settings."""
    stage = _stage(path)
    prims, groups, total = [], {"cameras": [], "lights": [], "materials": [], "render_settings": []}, 0
    for prim in stage.Traverse():
        total += 1
        kind = str(prim.GetTypeName())
        where = str(prim.GetPath())
        if len(prims) < max_prims:
            prims.append({"path": where, "type": kind})
        if kind == "Camera":
            groups["cameras"].append(where)
        elif kind.endswith("Light"):
            groups["lights"].append(where)
        elif kind == "Material":
            groups["materials"].append(where)
        elif kind == "RenderSettings":
            groups["render_settings"].append(where)
    default = stage.GetDefaultPrim()
    result = {"node": path, "prim_count": total, "prims": prims,
              "default_prim": str(default.GetPath()) if default else None,
              "start_time": stage.GetStartTimeCode(), "end_time": stage.GetEndTimeCode()}
    result.update(groups)
    return result


def usd_prim_info(path, prim):
    """Attributes, relationships and variants of one prim."""
    item = _stage(path).GetPrimAtPath(prim)
    if not item or not item.IsValid():
        raise ValueError("No prim %s" % prim)
    attributes = {}
    for attribute in item.GetAuthoredAttributes():
        attributes[attribute.GetName()] = str(attribute.Get())[:300]
    variants = item.GetVariantSets()
    return {"path": prim, "type": str(item.GetTypeName()), "attributes": attributes,
            "relationships": {r.GetName(): [str(t) for t in r.GetTargets()] for r in item.GetAuthoredRelationships()},
            "variants": {name: variants.GetVariantSet(name).GetVariantSelection() for name in variants.GetNames()},
            "children": [str(c.GetPath()) for c in item.GetChildren()]}


# --------------------------------------------------------------------------- TOPs / PDG

def _top(path):
    node = _node(path)
    if not isinstance(node, hou.TopNode):
        raise ValueError("%s is not a TOP node" % path)
    return node


def top_cook(path):
    """Start cooking a TOP node without blocking Houdini; follow it with top_status."""
    node = _top(path)
    node.cookWorkItems(block=False)
    return {"path": node.path(), "started": True}


def top_status(path):
    node = _top(path)
    pdg_node = node.getPDGNode()
    states = collections.Counter()
    if pdg_node is not None:
        for item in pdg_node.workItems:
            states[str(item.state).split(".")[-1]] += 1
    return {"path": node.path(), "work_items": sum(states.values()), "states": dict(states),
            "errors": list(node.errors())}


def top_cancel(path):
    node = _top(path)
    node.getPDGGraphContext().cancelCook()
    return {"path": node.path(), "cancelled": True}


# --------------------------------------------------------------------------- registry

COMMANDS = {
    # read
    "scene_info": scene_info,
    "get_network": get_network,
    "get_node": get_node,
    "get_geometry": get_geometry,
    "find_nodes": find_nodes,
    "get_selection": get_selection,
    "get_errors": get_errors,
    "list_node_types": list_node_types,
    "get_node_type_parms": get_node_type_parms,
    "capture_viewport": capture_viewport,
    # write
    "create_node": create_node,
    "set_parms": set_parms,
    "connect_nodes": connect_nodes,
    "set_flags": set_flags,
    "rename_node": rename_node,
    "delete_nodes": delete_nodes,
    "layout_children": layout_children,
    "create_wrangle": create_wrangle,
    "cook_node": cook_node,
    "set_frame": set_frame,
    "render_rop": render_rop,
    "create_hda": create_hda,
    "save_hip": save_hip,
    "execute_python": execute_python,
    # background work
    "render_start": render_start,
    "render_job": render_job,
    "render_jobs": render_jobs,
    "render_cancel": render_cancel,
    "list_render_nodes": list_render_nodes,
    # Solaris / TOPs
    "usd_stage_info": usd_stage_info,
    "usd_prim_info": usd_prim_info,
    "top_cook": top_cook,
    "top_status": top_status,
    "top_cancel": top_cancel,
}

WRITE_COMMANDS = {
    "create_node", "set_parms", "connect_nodes", "set_flags", "rename_node", "delete_nodes",
    "layout_children", "create_wrangle", "set_frame", "render_rop", "create_hda", "save_hip",
    "execute_python", "render_start", "top_cook", "cook_node",
}
