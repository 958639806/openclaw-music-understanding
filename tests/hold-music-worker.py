"""Keep the real music worker queued until the test has observed the ordinary reply."""

import math
import os
import struct
import sys
import wave
from pathlib import Path

skill, media = map(Path, sys.argv[1:])
sys.path.insert(0, str(skill / "scripts"))
from music_jobs import worker_lock


def tone(name, seconds, pitch):
    rate = 16000
    with wave.open(str(media / name), "wb") as audio:
        audio.setparams((1, 2, rate, 0, "NONE", "not compressed"))
        audio.writeframes(b"".join(
            struct.pack("<h", round(7000 * math.sin(2 * math.pi * pitch * i / rate)))
            for i in range(rate * seconds)
        ))


tone("song.wav", 7, 440)
tone("voice.wav", 3, 660)
store = Path(os.environ["MUSIC_UNDERSTANDING_JOB_STORE"])
store.mkdir()
with worker_lock(store) as lock:
    assert lock is not None
    print("ready", flush=True)
    sys.stdin.read(1)
