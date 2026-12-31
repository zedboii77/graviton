"""Program paths for the smoke suites on Windows and POSIX."""
import atexit
import os
import shutil
import stat
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WINDOWS = os.name == "nt"
SERVER = os.path.join(ROOT, "graviton-blood" + (".exe" if WINDOWS else ""))
MOCK_AGY = os.path.join(ROOT, "tests", "mock-agy" + (".cmd" if WINDOWS else ".sh"))
MOCK_CLAUDE = os.path.join(ROOT, "tests", "mock-claude.js")


# Suites need no search tool on PATH when one was built beside the server.
_BGREP = os.path.join(ROOT, "bgrep" + (".exe" if WINDOWS else ""))
if os.path.exists(_BGREP):
    os.environ.setdefault("GRAVITON_RG_BIN", _BGREP)


def tmp_base(name):
    """A folder for one suite's temporary data (created)."""
    path = os.path.join(tempfile.gettempdir(), "graviton-blood-tests", name)
    os.makedirs(path, exist_ok=True)
    return path


def agent_ready(get):
    """Wait until agy has told the server its models; `get` asks a path."""
    end = time.time() + 30
    while time.time() < end and not any(m["id"] == "mock-model" for m in get("/api/runtime/subagents")["availableModels"]):
        time.sleep(0.05)


def private_file(path):
    """0600 on POSIX; Windows relies on the folder's ACL."""
    return WINDOWS or stat.S_IMODE(os.stat(path).st_mode) == 0o600


# Never the real update server.
os.environ.setdefault("GRAVITON_AGY_MANIFEST_URL", "http://127.0.0.1:9/manifests")

# Never the real release list.
os.environ.setdefault("GRAVITON_UPDATE_URL", "off")

# Never install the real agy.
os.environ.setdefault("GRAVITON_AGY_INSTALL", "0")

# Never the sign-in of whoever runs the tests. Signed in for the mock.
CLAUDE_CONFIG = tempfile.mkdtemp(prefix="claude-", dir=tmp_base("config"))
CLAUDE_SIGNED_IN = os.path.join(CLAUDE_CONFIG, ".mock-signed-in")
open(CLAUDE_SIGNED_IN, "w").close()
os.environ["CLAUDE_CONFIG_DIR"] = CLAUDE_CONFIG
# These switch telemetry off, which one suite checks being on.
for _name in ("CI", "DO_NOT_TRACK", "GRAVITON_TELEMETRY"):
    os.environ.pop(_name, None)
for _name in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"):
    os.environ.pop(_name, None)
atexit.register(shutil.rmtree, CLAUDE_CONFIG, ignore_errors=True)
