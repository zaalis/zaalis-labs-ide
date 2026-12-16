import os
from pathlib import Path


def find_hython():
    """The hython of the running Houdini, for background renders."""
    return Path(os.environ["HFS"]) / "bin" / ("hython.exe" if os.name == "nt" else "hython")


def find_all_hython():
    return [find_hython()]
