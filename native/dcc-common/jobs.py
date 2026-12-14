"""Long work (renders, simulations, caches) in a separate process.

The open application stays usable: a copy of the scene is rendered by another
program, and these functions only start it, read its progress and stop it.
"""
import os
import subprocess
import tempfile
import time
import uuid

_jobs = {}
IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".exr", ".tif", ".tiff", ".tga", ".bmp", ".iff")


def new_id():
    return uuid.uuid4().hex[:12]


def work_dir(job_id):
    path = os.path.join(tempfile.gettempdir(), "zaalis_jobs", job_id)
    os.makedirs(path, exist_ok=True)
    return path


def start(job_id, command, output_dir, label, expected=0, env=None):
    log = os.path.join(work_dir(job_id), "job.log")
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    with open(log, "wb") as stream:
        process = subprocess.Popen(
            command, stdout=stream, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
            creationflags=flags, env=env,
        )
    _jobs[job_id] = {"process": process, "log": log, "output": output_dir, "label": label,
                     "started": time.time(), "expected": expected, "cancelled": False}
    return {"job_id": job_id, "state": "running", "output_dir": output_dir, "log": log}


def _files(job):
    found = []
    for root, _dirs, names in os.walk(job["output"]):
        for name in names:
            path = os.path.join(root, name)
            if name.lower().endswith(IMAGE_EXTENSIONS + (".bgeo.sc", ".abc", ".usd", ".vdb")):
                try:
                    if os.path.getmtime(path) >= job["started"] - 2:
                        found.append(path)
                except OSError:
                    pass
    return sorted(found)


def _tail(path, lines=30):
    try:
        with open(path, "rb") as stream:
            stream.seek(0, 2)
            stream.seek(max(0, stream.tell() - 6000))
            return "\n".join(stream.read().decode("utf-8", "replace").splitlines()[-lines:])
    except OSError:
        return ""


def status(job_id):
    job = _jobs.get(job_id)
    if job is None:
        raise ValueError("Unknown job: %s" % job_id)
    code = job["process"].poll()
    files = _files(job)
    if code is None:
        state = "running"
    elif job["cancelled"]:
        state = "cancelled"
    else:
        # Some renderers exit cleanly after writing nothing.
        state = "done" if code == 0 and (files or not job["expected"]) else "failed"
    out = {"job_id": job_id, "label": job["label"], "state": state, "exit_code": code,
           "seconds": round(time.time() - job["started"], 1), "files": len(files),
           "expected_files": job["expected"] or None, "output_dir": job["output"],
           "last_files": files[-5:]}
    if state != "done":
        out["log_tail"] = _tail(job["log"])
    return out


def listing():
    return {"jobs": [status(job_id) for job_id in _jobs]}


def cancel(job_id):
    job = _jobs.get(job_id)
    if job is None:
        raise ValueError("Unknown job: %s" % job_id)
    if job["process"].poll() is None:
        job["cancelled"] = True
        job["process"].kill()
        job["process"].wait(10)
    return status(job_id)
