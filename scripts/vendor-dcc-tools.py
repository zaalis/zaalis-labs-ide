"""Brings the extended Maya and Houdini tools into the IDE's bridges.

    python -I scripts/vendor-dcc-tools.py <fxhoudinimcp checkout> <GG_MayaMCP checkout>

Both projects are MIT licensed; their licences travel with the copied files.
Nothing from them is executed here: the files are copied, their imports are
pointed at the vendored location, and the tool catalogues are read from the
source text (ast). Run again to take a newer upstream version.

    https://github.com/healkeiser/fxhoudinimcp
    https://github.com/GimbalGoats/GG_MayaMCP
"""
import ast
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HOUDINI = ROOT / "native" / "houdini" / "scripts" / "python" / "zaalis_houdini_bridge" / "_vendor"
MAYA = ROOT / "native" / "maya" / "zaalis_maya_bridge" / "_vendor"
CATALOGUES = ROOT / "src" / "integrations" / "dcc"

# Session launching and process retargeting are the IDE's job, not a tool's.
HOUDINI_SKIP_MODULES = {"__init__", "session"}
HOUDINI_SKIP_TOOLS = {"reload_plugin"}
# Tools that look for other sessions or need upstream files that are not shipped.
CONNECTION_CALLS = re.compile(r"bridge\.(health_check|list_commands|retarget|base_url|host|port)\b|find_servers|fxhoudinimcp\.prompts")
MAYA_MODULES = ["animation", "attributes", "connections", "curve", "mesh", "modeling", "nodes", "scene",
                "selection", "shading", "skin"]

READ_PREFIX = re.compile(r"^(get|list|find|search|describe|inspect|check|analyze|sample|compare|validate|verify|count|measure)_")
SLOW = re.compile(r"render|cache|cook|simulat|bake|write|export|flipbook|sequence|build|setup|batch")


def revision(source):
    try:
        return subprocess.run(["git", "-C", str(source), "rev-parse", "--short", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return "?"


def copy(source, target, rewrites):
    target.parent.mkdir(parents=True, exist_ok=True)
    if source.suffix != ".py":
        shutil.copyfile(source, target)
        return
    text = source.read_text(encoding="utf-8")
    for pattern, replacement in rewrites:
        text = re.sub(pattern, replacement, text, flags=re.M)
    target.write_text(text, encoding="utf-8", newline="\n")


# ------------------------------------------------------------------ schemas
def names_of(node):
    return node.id if isinstance(node, ast.Name) else node.attr if isinstance(node, ast.Attribute) else None


def literal(node):
    try:
        return ast.literal_eval(node)
    except (ValueError, SyntaxError):
        return None


def schema_of(node):
    """JSON schema of an annotation, and whether None is accepted."""
    if node is None:
        return {}, False
    if isinstance(node, ast.Constant):
        if node.value is None:
            return {}, True
        if isinstance(node.value, str):
            return schema_of(ast.parse(node.value, mode="eval").body)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
        options = [schema_of(node.left), schema_of(node.right)]
        optional = any(o for _, o in options)
        real = [s for s, _ in options if s]
        return (real[0] if len(real) == 1 else {}), optional
    if isinstance(node, ast.Subscript):
        base = names_of(node.value)
        inner = node.slice
        items = inner.elts if isinstance(inner, ast.Tuple) else [inner]
        if base == "Annotated":
            schema, optional = schema_of(items[0])
            description = next((literal(i) for i in items[1:] if isinstance(literal(i), str)), None)
            return ({**schema, "description": description} if description else schema), optional
        if base == "Optional":
            return schema_of(items[0])[0], True
        if base == "Literal":
            values = [literal(i) for i in items]
            if all(isinstance(v, str) for v in values):
                return {"type": "string", "enum": values}, False
            return {}, False
        if base in ("list", "List", "Sequence", "tuple", "Tuple"):
            item = schema_of(items[0])[0] if items else {}
            return {"type": "array", "items": item}, False
        if base in ("dict", "Dict", "Mapping"):
            return {"type": "object"}, False
        if base == "Union":
            options = [schema_of(i) for i in items]
            real = [s for s, _ in options if s]
            return (real[0] if len(real) == 1 else {}), any(o for _, o in options)
        return {}, False
    simple = {"str": "string", "int": "integer", "float": "number", "bool": "boolean", "dict": "object"}
    name = names_of(node)
    if name in simple:
        return {"type": simple[name]}, False
    if name == "list":
        return {"type": "array", "items": {}}, False
    return {}, False


def argument_docs(docstring):
    docs, current, in_args, indent = {}, None, False, None
    for line in (docstring or "").splitlines():
        if re.match(r"^\s*Args:\s*$", line):
            in_args = True
            continue
        if not in_args:
            continue
        if re.match(r"^\s*(Returns|Raises|Yields|Example|Examples|Note|Notes):", line):
            break
        match = re.match(r"^(\s*)(\w+)(?:\s*\([^)]*\))?:\s*(.*)$", line)
        if match and (indent is None or len(match.group(1)) <= indent):
            indent = len(match.group(1))
            current = match.group(2)
            docs[current] = match.group(3).strip()
        elif current and line.strip():
            docs[current] += " " + line.strip()
    return docs


def summary(docstring, limit=420):
    body = re.split(r"\n\s*(?:Args|Returns|Raises):", docstring or "")[0]
    text = " ".join(body.split())
    return text if len(text) <= limit else text[:limit].rsplit(" ", 1)[0] + "…"


def full_help(docstring, short):
    """The whole docstring, for `tool_help`, when the listing had to cut it."""
    text = (docstring or "").strip()[:4000]
    return {"help": text} if text and " ".join(text.split()) != short else {}


def input_schema(function):
    properties, required = {}, []
    docs = argument_docs(ast.get_docstring(function))
    arguments = function.args.args + function.args.kwonlyargs
    defaults = [None] * (len(function.args.args) - len(function.args.defaults)) + list(function.args.defaults) + list(function.args.kw_defaults)
    for argument, default in zip(arguments, defaults):
        if argument.arg == "ctx":
            continue
        schema, optional = schema_of(argument.annotation)
        schema = dict(schema)
        if "description" not in schema and docs.get(argument.arg):
            schema["description"] = docs[argument.arg][:900]
        properties[argument.arg] = schema
        if default is None and not optional:
            required.append(argument.arg)
    return {"type": "object", "properties": properties, "required": required, "additionalProperties": False}


def catalogue(entries, core_file):
    core = set(re.findall(r"^\s*(?:read|write)\('([a-z0-9_]+)'", core_file.read_text(encoding="utf-8"), flags=re.M))
    kept, seen = [], set()
    for entry in entries:
        if entry["name"] in core or entry["name"] in seen:
            continue
        seen.add(entry["name"])
        kept.append(entry)
    return kept


def write_catalogue(path, source, tools):
    payload = {"source": source, "tools": tools}
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=1) + "\n", encoding="utf-8", newline="\n")


# ------------------------------------------------------------------ Houdini
def vendor_houdini(source):
    prefix = "zaalis_houdini_bridge._vendor."
    rewrites = [(r"^(\s*from\s+)(fxhoudinimcp(?:_server)?)\b", r"\g<1>" + prefix + r"\2")]
    server = source / "houdini" / "scripts" / "python" / "fxhoudinimcp_server"
    client = source / "python" / "fxhoudinimcp"
    for folder in ("fxhoudinimcp_server", "fxhoudinimcp/tools", "fxhoudinimcp/data", "fxhoudinimcp/prompts"):
        shutil.rmtree(HOUDINI / folder, ignore_errors=True)
    for file in server.rglob("*.py"):
        if file.name not in ("hwebserver_app.py", "startup.py"):
            copy(file, HOUDINI / "fxhoudinimcp_server" / file.relative_to(server), rewrites)
    for name in ("errors.py", "_types.py", "node_versions.py", "config.py", "compat.py"):
        copy(client / name, HOUDINI / "fxhoudinimcp" / name, rewrites)
    for file in (client / "data").glob("*.json"):
        copy(file, HOUDINI / "fxhoudinimcp" / "data" / file.name, [])

    entries, modules = [], []
    for file in sorted((client / "tools").glob("*.py")):
        if file.stem in HOUDINI_SKIP_MODULES:
            continue
        copy(file, HOUDINI / "fxhoudinimcp" / "tools" / file.name, rewrites)
        modules.append(file.stem)
        text = file.read_text(encoding="utf-8")
        for node in ast.parse(text).body:
            if not isinstance(node, ast.AsyncFunctionDef) or node.name in HOUDINI_SKIP_TOOLS:
                continue
            if not any("mcp.tool" in (ast.get_source_segment(text, d) or "") for d in node.decorator_list):
                continue
            if CONNECTION_CALLS.search(ast.get_source_segment(text, node) or ""):
                continue
            entries.append({
                **full_help(ast.get_docstring(node), summary(ast.get_docstring(node))),
                "name": node.name,
                "group": file.stem,
                "write": not READ_PREFIX.match(node.name),
                "slow": bool(SLOW.search(node.name)),
                "description": summary(ast.get_docstring(node)),
                "inputSchema": input_schema(node),
            })
    (HOUDINI / "fxhoudinimcp" / "tools" / "__init__.py").write_text("", encoding="utf-8")
    (HOUDINI / "modules.py").write_text("TOOL_MODULES = %r\n" % modules, encoding="utf-8", newline="\n")
    for name in ("LICENSE", "NOTICE"):
        shutil.copyfile(source / name, HOUDINI / ("%s.fxhoudinimcp" % name))
    tools = catalogue(entries, CATALOGUES / "houdini-tools.js")
    write_catalogue(CATALOGUES / "houdini-extended.json", "fxhoudinimcp %s (MIT)" % revision(source), tools)
    return tools


# ------------------------------------------------------------------ Maya
# Upstream finds holed faces through the selection, which fails in Maya 2027.
# (The text sits inside an f-string: no braces here.)
HOLES_CHECK = '''            # Faces with holes, read from the mesh itself
            if "holes" in checks:
                try:
                    import maya.api.OpenMaya as om

                    picked = om.MSelectionList()
                    picked.add(node)
                    path = picked.getDagPath(0)
                    path.extendToShape()
                    # getHoles() gives one (face, vertices) pair per hole
                    holed = sorted(set(hole[0] for hole in om.MFnMesh(path).getHoles()))
                    if limit and limit > 0:
                        holed = holed[:limit]
                    result["holes"] = [shape + ".f[" + str(i) + "]" for i in holed]
                    result["hole_count"] = len(holed)
                    if holed:
                        result["is_clean"] = False
                except Exception as e:
                    result["errors"]["holes"] = str(e)

'''


def fix_holes(path):
    text = path.read_text(encoding="utf-8")
    start = text.index("            # Holes (")
    end = text.index("            # Border edges", start)
    path.write_text(text[:start] + HOLES_CHECK + text[end:], encoding="utf-8", newline="\n")


def vendor_maya(source):
    prefix = "zaalis_maya_bridge._vendor."
    rewrites = [
        (r"^(\s*from\s+)maya_mcp\b", r"\g<1>" + prefix + "maya_mcp"),
        (r"^(\s*from\s+)fastmcp[\w.]*", r"\g<1>" + prefix + "stubs"),
        (r"^(\s*from\s+)mcp\.types\b", r"\g<1>" + prefix + "stubs"),
        (r"^(\s*from\s+)typing_extensions\b", r"\g<1>" + prefix + "stubs"),
        (r'import_module\("fastmcp"\)', 'import_module("%sstubs")' % prefix),
    ]
    package = source / "src" / "maya_mcp"
    target = MAYA / "maya_mcp"
    shutil.rmtree(target, ignore_errors=True)
    for name in ["errors.py", "types.py"]:
        copy(package / name, target / name, rewrites)
    for file in (package / "utils").glob("*.py"):
        copy(file, target / "utils" / file.name, rewrites)
    entries = []
    for module in MAYA_MODULES:
        copy(package / "tools" / (module + ".py"), target / "tools" / (module + ".py"), rewrites)
        copy(package / "registrars" / (module + ".py"), target / "registrars" / (module + ".py"), rewrites)
        text = (package / "registrars" / (module + ".py")).read_text(encoding="utf-8")
        tree = ast.parse(text)
        functions = {n.name: n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
        for call in ast.walk(tree):
            if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Call) and call.args):
                continue
            register = call.func
            keywords = {k.arg: k.value for k in register.keywords}
            name = literal(keywords.get("name")) if keywords.get("name") is not None else None
            function = functions.get(names_of(call.args[0]))
            if not name or function is None:
                continue
            hints = {k.arg: literal(k.value) for k in getattr(keywords.get("annotations"), "keywords", [])}
            entries.append({
                **full_help(ast.get_docstring(function), literal(keywords["description"]) if "description" in keywords else ""),
                "name": name.replace(".", "_"),
                "upstream": name,
                "group": module,
                "write": not hints.get("readOnlyHint"),
                "slow": False,
                "description": literal(keywords["description"]) if "description" in keywords else summary(ast.get_docstring(function)),
                "inputSchema": input_schema(function),
            })
    fix_holes(target / "tools" / "mesh.py")
    copy(package / "registrars" / "_progress.py", target / "registrars" / "_progress.py", rewrites)
    # The upstream transport talks to Maya over a socket: here the code is already inside.
    (target / "transport.py").write_text("from ..stubs import get_client  # noqa: F401\n", encoding="utf-8", newline="\n")
    for folder in ("", "tools", "registrars"):
        (target / folder / "__init__.py").write_text("", encoding="utf-8")
    if not (target / "utils" / "__init__.py").exists():
        (target / "utils" / "__init__.py").write_text("", encoding="utf-8")
    (MAYA / "modules.py").write_text("TOOL_MODULES = %r\n" % MAYA_MODULES, encoding="utf-8", newline="\n")
    shutil.copyfile(source / "LICENSE", MAYA / "LICENSE.GG_MayaMCP")
    tools = catalogue(entries, CATALOGUES / "maya-tools.js")
    write_catalogue(CATALOGUES / "maya-extended.json", "GG_MayaMCP %s (MIT)" % revision(source), tools)
    return tools


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    for label, run, source in (("Houdini", vendor_houdini, sys.argv[1]), ("Maya", vendor_maya, sys.argv[2])):
        found = run(Path(source))
        print("%s: %d extended tools, %d read-only" % (label, len(found), sum(not t["write"] for t in found)))
