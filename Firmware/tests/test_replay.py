"""Exercise production profile parsing and worker against a deterministic GATT device."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
IDF = Path(os.environ.get("IDF_PATH", "/opt/esp/idf"))

@unittest.skipUnless(shutil.which("cc") and (IDF / "components/json/cJSON/cJSON.c").exists(),
                     "requires host C compiler and IDF cJSON source")
class ReplayTest(unittest.TestCase):
    def test_worker(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            source = (ROOT / "main/replay/replay.c").read_text()
            source = source.replace('#include "ble/ble.h"', '#include "replay_host.h"')
            for header in ("ble/GattAttackApp.h", "esp_random.h", "esp_timer.h"):
                source = source.replace(f'#include "{header}"', '')
            (folder / "replay.c").write_text(source)
            (folder / "esp_http_server.h").write_text('#include "replay_host.h"\n')
            for name in ("replay.h", "replay_profile.h", "replay_profile.c"):
                shutil.copy2(ROOT / "main/replay" / name, folder / name)
            for name in ("replay_host.h", "replay_engine_test.c"):
                shutil.copy2(ROOT / "tests" / name, folder / name)
            cjson = IDF / "components/json/cJSON"
            command = ["cc", "-std=c17", "-D_POSIX_C_SOURCE=200809L", "-Wall", "-Wextra",
                       "-Werror", "-Wno-misleading-indentation", "-fsanitize=address,undefined",
                       "-g", "-pthread", f"-I{folder}", f"-I{cjson}",
                       str(folder / "replay_engine_test.c"), str(folder / "replay_profile.c"),
                       str(cjson / "cJSON.c"), "-lm", "-o", str(folder / "replay-test")]
            subprocess.run(command, check=True)
            subprocess.run([str(folder / "replay-test")], check=True,
                           env={**os.environ, "ASAN_OPTIONS": "detect_leaks=0"}, timeout=15)
