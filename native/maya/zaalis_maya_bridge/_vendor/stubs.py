"""Everything the upstream tools expect from their server side, inside Maya."""
import ast
import contextlib
import io
from typing import Optional

try:
    from typing import NotRequired, TypedDict  # Python 3.11+
except ImportError:  # older Maya: the annotations are only documentation
    from typing import TypedDict

    NotRequired = Optional


class ToolAnnotations(object):
    def __init__(self, **hints):
        self.hints = hints


class Context(object):
    pass


class FastMCP(object):
    pass


Image = None


class _LocalClient(object):
    """The upstream tools send Python to Maya; here it simply runs in place."""

    def execute(self, command):
        tree = ast.parse(command.strip())
        last = None
        if tree.body and isinstance(tree.body[-1], ast.Expr):
            value = tree.body[-1].value
            if not (isinstance(value, ast.Call) and getattr(value.func, "id", None) == "print"):
                last = tree.body.pop().value
        output = io.StringIO()
        scope = {"__name__": "__zaalis__"}
        with contextlib.redirect_stdout(output):
            exec(compile(tree, "<zaalis>", "exec"), scope)
            if last is not None:
                result = eval(compile(ast.Expression(last), "<zaalis>", "eval"), scope)
                if result is not None:
                    print(result)
        return output.getvalue()


def get_client():
    return _LocalClient()
