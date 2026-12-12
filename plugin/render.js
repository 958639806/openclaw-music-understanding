const MAX_REPLY_LENGTH = 950;
const RECORDING_LABELS = ["第一份", "第二份", "第三份", "第四份"];

function timeLabel(seconds) {
  const tenths = Math.round(seconds * 10);
  const minutes = String(Math.floor(tenths / 600)).padStart(2, "0");
  const wholeSeconds = String(Math.floor((tenths % 600) / 10)).padStart(2, "0");
  const fraction = tenths % 10;
  return fraction ? `${minutes}:${wholeSeconds}.${fraction}` : `${minutes}:${wholeSeconds}`;
}

function safeLabel(value, limit) {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim();
  // Skip paths, links, mentions and rich-text control syntax in displayed data.
  if (/[\\/:@<>\[\]]|\bwww\./iu.test(cleaned)) return "";
  return [...cleaned].slice(0, limit).join("");
}

function failureText(recording, limit) {
  const candidates = Array.isArray(recording?.candidates) ? recording.candidates : [];
  const choices = candidates.slice(0, 5).flatMap((candidate) => {
    const title = safeLabel(candidate?.title, 25);
    const artist = safeLabel(candidate?.artist, 22);
    const album = safeLabel(candidate?.album, 20);
    const id = String(candidate?.id ?? "");
    const identity = [title && `《${title}》`, artist, album && `专辑《${album}》`].filter(Boolean);
    if (/^[1-9][0-9]{0,15}$/.test(id)) identity.push(`歌曲 ID ${id}`);
    return identity.length ? [identity.join(" ")] : [];
  });
  if (candidates.length) {
    const lines = ["找到多个同名录音，请告诉我歌手或发单曲链接。"];
    for (const [index, choice] of choices.entries()) {
      if (lines.join("\n").length + choice.length + 5 > limit) break;
      lines.push(`${index + 1}. ${choice}`);
    }
    return lines.join("\n");
  }
  const error = safeLabel(recording?.error, 130);
  return /[\p{Script=Han}]/u.test(error) ? error : "这份录音没有分析成功，可以重新发音频文件或公开单曲链接。";
}

function analyzeIntent(question = "") {
  return {
    taste: /好听|难听|耐听|听感|喜[不]?喜欢|喜欢吗|怎么样|如何评价|好不好|主观/iu.test(question),
    measured: /bpm|lufs|dbfs|分贝|多少拍|几拍|什么调|多长|多久|时长|(?:测量|测一下)/iu.test(question),
    beat: /节奏|拍速|拍点|拍子|快慢|多少拍|bpm|速度|几拍|快吗|慢吗|哪版更[快慢]/iu.test(question),
    chord: /和弦|和声进行/iu.test(question),
    key: /调性|调式|什么调|什么[大小]调|[大小]调|移调|升调|降调/iu.test(question),
    bass: /低音|低频|贝斯|鼓|[Bb]ass/u.test(question),
    tone: /音色|高频|明亮|通透|沉闷|暗哑/u.test(question),
    volume: /响度|音量|动态|削波|哪版更响|压缩/u.test(question),
    performance: /唱得|唱的|演唱|音准|跑调|咬字|气息|人声|唱功|演奏|弹得|唱法/u.test(question),
    instrument: /鼓|贝斯|吉他|钢琴|弦乐|乐器|合成器/u.test(question),
    lyrics: /歌词|唱了什么|唱的什么/u.test(question),
    structure: /副歌|主歌|桥段|编曲|开头|结尾/u.test(question),
  };
}

function getScope(recording) {
  const { start_seconds: start, end_seconds: end } = recording.scope ?? {};
  return Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start
    ? { start, end, offset: recording.scope.evidence_times_relative_to_start ? start : 0 }
    : null;
}

function tempoReading(evidence, duration, requested) {
  const { summary, confidence, measurements } = evidence;
  const bpm = summary?.bpm;
  if (!(duration >= 8 && Number.isFinite(bpm) && bpm > 0 &&
      confidence?.fit?.beat >= 0.65 && measurements?.beat_count >= 4)) {
    return { text: requested ? "这段的拍速还估不准。" : "" };
  }
  const alternative = summary.bpm_maybe_double ? summary.bpm_alternative : summary.bpm_layers?.secondary;
  if (Number.isFinite(alternative) && alternative > 0 && Math.round(alternative) !== Math.round(bpm)) {
    return { text: `约 ${Math.round(Math.min(bpm, alternative))} 或 ${Math.round(Math.max(bpm, alternative))} BPM，取决于按哪一层数拍。` };
  }
  if (summary.tempo_stable === false) {
    return { text: requested ? `有一种估计是 ${Math.round(bpm)} BPM，几种拍速估计有分歧。` : "" };
  }
  return { text: `估计拍速约 ${Math.round(bpm)} BPM。`, bpm };
}

function keyName(value) {
  if (typeof value !== "string") return "";
  const match = /^([A-G][#b]?) (major|minor)$/.exec(value);
  return match ? `${match[1]}${match[2] === "major" ? "大调" : "小调"}` : "";
}

function keyReading(evidence, duration, requested) {
  const key = evidence.summary?.key;
  const best = keyName(key?.best);
  if (!(duration >= 8 && best && key.confidence >= 0.65)) return requested ? "这段的调性证据还不够。" : "";
  const second = keyName(key.candidates?.[1]?.name);
  if (key.gap_to_second >= 0.15 && evidence.confidence?.fit?.tonality >= 0.65) {
    return `调性候选以 ${best} 最突出。`;
  }
  if (!requested) return "";
  return second && second !== best
    ? `调性候选有 ${best} 和 ${second}，还难区分。`
    : `调性可能是 ${best}，证据偏弱。`;
}

function usableRows(rows, scope) {
  if (!Array.isArray(rows) || !scope) return [];
  return rows.filter((row) => Number.isFinite(row?.start_sec) && Number.isFinite(row?.end_sec) &&
    row.start_sec + scope.offset >= scope.start - 0.11 &&
    row.end_sec + scope.offset <= scope.end + 0.11 &&
    row.end_sec - row.start_sec >= 1.5);
}

function strongestChange(rows, metric, minChange) {
  let strongest;
  for (let index = 1; index < rows.length; index++) {
    const before = rows[index - 1];
    const after = rows[index];
    const from = metric(before);
    const to = metric(after);
    if (!Number.isFinite(from) || !Number.isFinite(to) || Math.abs(after.start_sec - before.end_sec) > 0.15) continue;
    const delta = to - from;
    if (Math.abs(delta) >= minChange && Math.abs(delta) > Math.abs(strongest?.delta ?? 0)) {
      strongest = { time: after.start_sec, from, to, delta };
    }
  }
  return strongest;
}

function timeOfChange(change, scope) {
  return `约在 ${timeLabel(Math.max(scope.start, change.time + scope.offset))} 之后`;
}

function energyReading(rows, scope) {
  const change = strongestChange(rows, (row) => row.mean_dbfs, 4);
  if (change) {
    const amount = Math.round(Math.abs(change.delta));
    return `${timeOfChange(change, scope)}，混音音量${change.delta > 0 ? "抬高" : "回落"}约 ${amount} dB。`;
  }
  const levels = rows.map((row) => row.mean_dbfs).filter(Number.isFinite);
  const span = Math.max(...levels) - Math.min(...levels);
  if (levels.length >= 2 && span < 4 && Math.max(...levels) > -65) return "这段整体音量起伏较小。";
  return "";
}

function bandShare(row, bands, low) {
  if (!Array.isArray(row.band_mix) || row.band_mix.length !== bands.length ||
      !row.band_mix.every((share) => Number.isFinite(share) && share >= 0 && share <= 1) ||
      row.band_mix.reduce((sum, share) => sum + share, 0) < 0.95) return NaN;
  return bands.reduce((sum, [start, end], index) => sum +
    ((low ? end <= 300 : start >= 2000) ? row.band_mix[index] : 0), 0);
}

function activityReading(rows, scope, activity, intent) {
  const bands = activity?.band_mix_hz;
  if ((intent.bass || intent.tone) && Array.isArray(bands) && bands.every((band) => Array.isArray(band) && band.length === 2)) {
    const change = strongestChange(rows, (row) => bandShare(row, bands, intent.bass), 0.12);
    if (change) {
      const band = intent.bass ? "低频" : "高频";
      return `${timeOfChange(change, scope)}，${band}在混音里的占比${change.delta > 0 ? "上升" : "下降"}，约从 ${Math.round(change.from * 100)}% 到 ${Math.round(change.to * 100)}%。`;
    }
  }
  const change = strongestChange(rows, (row) => row.onset_rate, 0.8);
  if (!change) return "";
  return `${timeOfChange(change, scope)}，起音${change.delta > 0 ? "更密" : "变疏"}，每秒约从 ${change.from.toFixed(1)} 次变为 ${change.to.toFixed(1)} 次。`;
}

function chordReading(evidence) {
  const chords = evidence.chords;
  const roots = Array.isArray(chords?.skeleton) ? chords.skeleton.flatMap((row) =>
    typeof row?.root === "string" && /^[A-G][#b]?$/.test(row.root) ? [row.root] : []) : [];
  if (!(evidence.confidence?.fit?.chords >= 0.65 && roots.length > 1 && chords.unresolved_ratio <= 0.3)) {
    return "这段混音里的和弦还辨不准。";
  }
  return `根音候选包括 ${[...new Set(roots)].slice(0, 5).join("、")}，仅凭这段混音很难确定完整和弦。`;
}

function listeningImpression(evidence, scope, tempo, energyRows, activityRows) {
  if (!scope) return "这次缺少足够的音频信息，我还拿不准它的听感。";
  if (scope.end - scope.start < 8) return "这段太短，我还拿不准它的整体听感。";
  const level = strongestChange(energyRows, row => row.mean_dbfs, 4);
  const rhythm = strongestChange(activityRows, row => row.onset_rate, 0.8);
  const loudness = evidence.summary?.loudness;
  if (loudness?.clipped === true) {
    return "我对这版的音质有点保留。这段有疑似削波，响起来时可能会有毛刺感。";
  }
  const levels = energyRows.map(row => row.mean_dbfs).filter(Number.isFinite);
  const onsets = activityRows.map(row => row.onset_rate);
  if (loudness?.lufs >= -9 && levels.length >= 2 && Math.max(...levels) - Math.min(...levels) < 4 &&
      onsets.length >= 2 && onsets.every(rate => rate >= 4.5)) {
    return "我觉得这段不太耐听。声音偏满，节奏又很密，少了点呼吸感。";
  }
  if (rhythm) {
    const reason = rhythm.delta > 0 ? "节奏密起来以后，有一股往前推的劲儿" : "节奏松下来时，给耳朵留了点空间";
    return `我觉得这段挺好听。${reason}。`;
  }
  if (level) {
    const reason = level.delta > 0 ? "声音从轻到重，有个挺鲜明的抬升" : "声音从饱满处收下来，有一点留白";
    return `我觉得这段挺好听。${reason}。`;
  }
  const onset = evidence.activity?.summary?.onset_rate_per_sec;
  if (tempo.text && Number.isFinite(onset) && onset >= 1) {
    const reason = onset >= 4.5 ? "节奏紧凑，有推进感" : onset <= 2.5 ? "节奏挺松弛，听着不急" : "节奏有一点往前推的感觉";
    return `就这段来说，我觉得挺顺耳。${reason}。`;
  }
  return "这段暂时听不出足够清楚的节奏或起伏，我还拿不准它合不合我口味。";
}

function successText(recording, intent, subjective) {
  const evidence = recording.evidence ?? {};
  const scope = getScope(recording);
  const duration = scope ? scope.end - scope.start : 0;
  const tempo = tempoReading(evidence, duration, intent.beat);
  const key = keyReading(evidence, duration, intent.key);
  const loudness = evidence.summary?.loudness;
  const lufs = loudness?.lufs;
  const level = loudness?.rms_dbfs;
  const energyRows = usableRows(evidence.timeline?.energy, scope);
  const activityRows = usableRows(evidence.activity?.timeline, scope);
  const points = [];
  if (intent.beat) points.push(tempo.text);
  if (intent.key) points.push(key);
  if (intent.chord) points.push(chordReading(evidence));
  if (intent.volume && Number.isFinite(lufs)) points.push(`这段的整体响度约 ${lufs.toFixed(1)} LUFS。`);
  else if (intent.volume && Number.isFinite(level)) points.push(`这段的平均信号电平约 ${level.toFixed(1)} dBFS。`);
  if (intent.volume && loudness?.clipped === true) points.push("这份录音里检测到疑似削波的波形。");
  if (subjective) {
    points.unshift(listeningImpression(evidence, scope, tempo, energyRows, activityRows));
  } else {
    const energy = energyReading(energyRows, scope);
    const activity = activityReading(activityRows, scope, evidence.activity, intent);
    if (intent.bass || intent.tone || intent.beat) points.push(activity, energy);
    else points.push(energy, activity);
    if (!intent.beat) points.push(tempo.text);
    if (!intent.key) points.push(key);
  }
  const evidenceText = points.filter(Boolean).slice(0, 3).join("") || "这段暂时没有足够稳定的节奏或音色变化可供点评。";
  const extent = scope ? `分析范围 ${timeLabel(scope.start)}–${timeLabel(scope.end)}。` : "分析范围未记录。";
  const limit = recording.scope?.window_limit_reached ? "这次覆盖到单次 5 分钟上限。"
    : recording.scope?.requested_end_not_reached ? "可解码的音频没有达到指定结束点。" : "";
  return { text: `${evidenceText}\n${extent}${limit}`, scope, bpm: tempo.bpm, lufs, level,
    onset: evidence.activity?.summary?.onset_rate_per_sec };
}

function comparisonText(results, intent) {
  if (results.length < 2) return "";
  if (results.every((result) => !result)) return "";
  if (results.some((result) => !result)) return "目前只有部分录音分析成功，暂时无法完成比较。";
  if (results.length !== 2) return "以上数据分别对应各自标出的选段。";
  const [first, second] = results;
  if (!first.scope || !second.scope || Math.abs(first.scope.start - second.scope.start) > 0.5 ||
    Math.abs(first.scope.end - second.scope.end) > 1) return "两份录音覆盖的时间范围不同，可以按各自选段查看结果。";

  const sayDifference = (a, b, min, description, unit) => {
    if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) < min) return "";
    return `${a > b ? "第一份" : "第二份"}${description}约 ${Math.abs(a - b).toFixed(1)} ${unit}。`;
  };
  const hasLufs = Number.isFinite(first.lufs) && Number.isFinite(second.lufs);
  const hasLevel = Number.isFinite(first.level) && Number.isFinite(second.level);
  const bpm = sayDifference(first.bpm, second.bpm, 5, "的估计拍速高", "BPM");
  const level = hasLufs ? sayDifference(first.lufs, second.lufs, 3, "的混音整体响度高", "LU")
    : sayDifference(first.level, second.level, 3, "的平均信号电平高", "dB");
  const onset = sayDifference(first.onset, second.onset, 0.7, "的混音起音更密，每秒多", "次");
  if (intent.beat && !intent.instrument) {
    return bpm || onset || "可比范围内还没有足够清楚的拍速差异。";
  }
  if (intent.volume) return level || (hasLufs || hasLevel
    ? "可比范围内，两份混音的整体响度差异较小。" : "音量数据不全，暂时无法直接比较。");
  return onset || level || bpm || "可比范围内，现有测量没有给出明确的差异。";
}

export function renderJob(job) {
  const recordings = job?.result?.recordings;
  if (!Array.isArray(recordings) || !recordings.length) return failureText(job, MAX_REPLY_LENGTH);
  const intent = analyzeIntent(job.question);
  const { taste, measured, ...topics } = intent;
  const subjective = recordings.length === 1 && !measured && (taste || !Object.values(topics).some(Boolean));
  const results = recordings.map((recording) => recording?.ok === true ? successText(recording, intent, subjective) : null);
  const comparison = comparisonText(results, intent);
  const limits = [];
  if (results.some(Boolean)) {
    if (intent.performance) limits.push("本次测量来自混音，人声的音准、咬字或单独乐器的表现需要结合独立录音判断。");
    else if (intent.instrument) limits.push("这些变化来自混音整体，单独乐器的表现还需要独立音轨判断。");
    if (intent.lyrics) limits.push("本次没有做歌词听写。");
    if (intent.structure) limits.push("上面的时间点来自声音变化，具体段落还要结合旋律或歌词确认。");
  }
  const conclusion = [comparison, ...limits].filter(Boolean).join("\n");
  const perRecording = Math.floor((MAX_REPLY_LENGTH - conclusion.length - 1) / recordings.length) - 6;
  const sections = recordings.map((recording, index) => {
    const detail = results[index]?.text ?? failureText(recording, perRecording);
    if (recordings.length === 1) return detail;
    const label = RECORDING_LABELS[index] ?? `第 ${index + 1} 份`;
    return `${label}录音\n${detail}`;
  });
  const reply = [...sections, conclusion].filter(Boolean).join("\n\n");
  if (reply.length <= MAX_REPLY_LENGTH) return reply;
  // Preserve all earlier complete lines if a future analysis adds more content.
  return reply.slice(0, MAX_REPLY_LENGTH - 2).replace(/[^\n]*$/u, "").trimEnd() + "…";
}
