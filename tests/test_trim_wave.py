import struct
import sys
import tempfile
import unittest
from pathlib import Path


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from analyze import _trim_pcm_float_wave


def chunk(tag, data):
    return struct.pack("<4sI", tag, len(data)) + data + b"\0" * (len(data) % 2)


def wave(pcm, *, tail=b"", fact=None, sound_format=3):
    format_chunk = chunk(b"fmt ", struct.pack("<HHIIHHH", sound_format, 2, 22050, 176400, 8, 32, 0))
    fact_chunk = chunk(b"fact", struct.pack("<I", len(pcm) // 8 if fact is None else fact))
    # FFmpeg can add a metadata chunk between the sample count and the PCM.
    content = b"WAVE" + format_chunk + fact_chunk + chunk(b"LIST", b"INFO-test") + chunk(b"data", pcm) + tail
    return struct.pack("<4sI", b"RIFF", len(content)) + content


class TrimWaveTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.source = Path(directory) / "analysis.wav"
        self.pcm = b"".join(struct.pack("<ff", value / 300, -value / 500) for value in range(317))

    def test_trim_preserves_all_kept_pcm_and_writes_consistent_chunk_sizes(self):
        self.source.write_bytes(wave(self.pcm))
        self.assertTrue(_trim_pcm_float_wave(self.source, 317, 211))
        self.assertEqual(self.source.read_bytes(), wave(self.pcm[:211 * 8]))

    def test_unsupported_layouts_are_left_intact_for_the_copy_path(self):
        original = wave(self.pcm)
        candidates = {"truncated": original[:-1], "incorrect fact count": wave(self.pcm, fact=185),
                      "integer PCM": wave(self.pcm, sound_format=1),
                      "data is not final": wave(self.pcm, tail=chunk(b"JUNK", b"metadata"))}
        for name, contents in candidates.items():
            with self.subTest(name):
                self.source.write_bytes(contents)
                self.assertFalse(_trim_pcm_float_wave(self.source, 317, 211))
                self.assertEqual(self.source.read_bytes(), contents)


if __name__ == "__main__":
    unittest.main()
