import os
import uuid
from pathlib import Path


def path(key):
    return Path(os.getenv("UPLOADS_ROOT", "/srv/dockcheck/uploads")) / str(
        uuid.UUID(str(key))
    )


def save(file):
    key = uuid.uuid4()
    target = path(key)
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with target.open("xb") as stream:
        try:
            stream.write(file)
            stream.flush()
            os.fsync(stream.fileno())
        except OSError:
            target.unlink(missing_ok=True)
            raise
    return key


def open_read(storage_key):
    return path(storage_key).open("rb")
