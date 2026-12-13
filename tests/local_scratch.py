"""Keep synthetic repositories and archive fixtures on a fixed local disk."""
import ctypes
import os
from pathlib import Path
import stat
import tempfile


def local_scratch():
    parent = Path(os.environ["TEMP"])
    if (os.name != "nt" or not parent.is_absolute() or parent.drive.startswith("\\\\")
            or ctypes.windll.kernel32.GetDriveTypeW(parent.anchor) != 3):
        raise ValueError("fixed local scratch directory required")
    for path in (*reversed(parent.parents), parent):
        if path.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError("redirected scratch directory")
    return tempfile.TemporaryDirectory(dir=parent, prefix="offline-")
