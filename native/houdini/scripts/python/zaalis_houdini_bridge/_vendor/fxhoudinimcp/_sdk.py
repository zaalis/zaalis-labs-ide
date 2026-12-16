class Context(object):
    """There is no MCP session inside Houdini: progress reports go nowhere."""

    def __getattr__(self, name):
        async def nothing(*args, **kwargs):
            return None

        return nothing
