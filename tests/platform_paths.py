"""Program paths for the smoke suites on Windows and POSIX."""
import os
import stat
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WINDOWS = os.name == "nt"
SERVER = os.path.join(ROOT, "graviton-blood" + (".exe" if WINDOWS else ""))
MOCK_AGY = os.path.join(ROOT, "tests", "mock-agy" + (".cmd" if WINDOWS else ".sh"))
MOCK_CLAUDE = os.path.join(ROOT, "tests", "mock-claude" + (".cmd" if WINDOWS else ".sh"))


# Suites need no search tool on PATH when one was built beside the server.
_BGREP = os.path.join(ROOT, "bgrep" + (".exe" if WINDOWS else ""))
if os.path.exists(_BGREP):
    os.environ.setdefault("GRAVITON_RG_BIN", _BGREP)


def tmp_base(name):
    """A folder for one suite's temporary data (created)."""
    path = os.path.join(tempfile.gettempdir(), "graviton-blood-tests", name)
    os.makedirs(path, exist_ok=True)
    return path


def private_file(path):
    """0600 on POSIX; Windows relies on the folder's ACL."""
    return WINDOWS or stat.S_IMODE(os.stat(path).st_mode) == 0o600
