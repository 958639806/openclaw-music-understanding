import assert from "node:assert/strict";
import test from "node:test";
import { renderJob } from "../plugin/render.js";

function render(question, { levels = [], onsets = [], lufs, onsetAverage, beatFit = 0.82 } = {}) {
  const windows = [0, 4, 8, 12].map(start_sec => ({ start_sec, end_sec: start_sec + 4 }));
  return renderJob({
    question,
    result: { recordings: [{
      ok: true,
      scope: { start_seconds: 15, end_seconds: 31, evidence_times_relative_to_start: true },
      evidence: {
        summary: {
          loudness: { lufs }, bpm: 120, tempo_stable: true,
          key: { best: "A minor", confidence: 0.79, gap_to_second: 0.28 },
        },
        confidence: { fit: { beat: beatFit, tonality: 0.8 } },
        measurements: { beat_count: 24 },
        timeline: { energy: levels.map((mean_dbfs, index) => ({ ...windows[index], mean_dbfs })) },
        activity: {
          summary: { onset_rate_per_sec: onsetAverage },
          timeline: onsets.map((onset_rate, index) => ({ ...windows[index], onset_rate })),
        },
      },
    }] },
  });
}

const changingMix = { levels: [-19, -12, -13, -13], onsets: [2.1, 3.7, 3.5, 3.3], lufs: -13.2 };
const personalOpinion = /我(?:觉得|听起来|听着|听感上|个人|更喜欢|更偏爱|挺喜欢)|对我来说|听感上我/u;

test("a share without a question gets a qualitative opinion and the actual listening range", () => {
  const text = render(undefined, changingMix);
  assert.match(text, personalOpinion);
  assert.match(text, /好听|耐听|喜欢|有劲|抓耳|舒服|吸引/u);
  assert.match(text, /起伏|层次|推进|往前推|更密|密起来|紧凑|收紧|动感|张力|抬升|抬起来|抬上去|抬高/u);
  assert.match(text, /00:15–00:31/u);
  assert.doesNotMatch(text, /\b(?:BPM|LUFS|dBFS)\b/u);
});

test("asking how a sustained loud and dense mix sounds can get a less favorable opinion", () => {
  const text = render("这首听起来怎么样？", {
    levels: [-9.4, -9.1, -8.8, -9.2], onsets: [5.3, 5.4, 5.2, 5.5], lufs: -7.1,
  });
  assert.match(text, personalOpinion);
  assert.match(text, /不太耐听|不太喜欢|太满|有点满|偏满|过满|听着累|有点累|疲劳/u);
  assert.match(text, /很满|节奏(?:又)?很密|少了点呼吸感|响|音量|起伏/u);
  assert.doesNotMatch(text, /\b(?:BPM|LUFS|dBFS)\b/u);
});

test("sparse or barely changing evidence does not imply a listening preference", () => {
  const sparse = render("好听吗？", { levels: [-16], onsets: [5.2], lufs: -8, onsetAverage: 5.2, beatFit: 0.2 });
  const steady = render("好听吗？", {
    levels: [-16, -15, -16, -15], onsets: [2.1, 2.2, 2.5, 2.4], lufs: -13, onsetAverage: 2.3, beatFit: 0.4,
  });
  for (const text of [sparse, steady]) {
    assert.match(text, /00:15–00:31/u);
    assert.doesNotMatch(text, /(?:好听|耐听|喜欢|抓耳|太满|有点满|偏满|听着累|有点累|乏味|单调)/u);
  }
});

test("explicit loudness, tempo and key questions keep technical answers", () => {
  const text = render("这段的响度是多少？BPM 多少？调性是什么？", changingMix);
  assert.match(text, /-13\.2 LUFS/u);
  assert.match(text, /120 BPM/u);
  assert.match(text, /A\s*小调/u);
  assert.match(text, /00:15–00:31/u);
  assert.doesNotMatch(text, personalOpinion);
});
