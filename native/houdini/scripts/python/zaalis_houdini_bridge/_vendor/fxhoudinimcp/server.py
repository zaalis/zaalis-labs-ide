"""Stand-in for the upstream MCP server: it records the tools and hands them a bridge."""
import threading

TOOLS = {}
current = threading.local()


class _Collector(object):
    def tool(self, *args, **kwargs):
        def register(function):
            TOOLS[kwargs.get("name") or function.__name__] = function
            return function

        return register


mcp = _Collector()


def _get_bridge(ctx):
    return current.bridge
