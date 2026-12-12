"""Persistent background queue for music analysis and one-time delivery."""

import argparse
import errno
import hashlib
import json
import math
import os
import re
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import unicodedata
import uuid
from contextlib import closing, contextmanager
from pathlib import Path

from analyze import time_argument
from netease import is_netease_url
from web_source import check_url


SCRIPT = Path(__file__).resolve()
STORE_ENV = "MUSIC_UNDERSTANDING_JOB_STORE"
MAX_REQUEST_BYTES = 32 * 1024
MAX_REPORT_BYTES = 2 * 1024 * 1024
MAX_ACTIVE_JOBS = 8
MAX_RECORDINGS = 3
RECORDING_TIMEOUT = 480
JOB_TIMEOUT = 900
CLAIM_TIMEOUT = 120
WAKE_RETRY_INTERVAL = 3
RESULT_RETENTION_SECONDS = 7 * 24 * 3600
ROUTE_EVENT_METADATA = {"runId", "sourceMessageId", "receivedAt"}
SOURCE_FIELDS = {"file", "url", "netease", "title"}
TERMINAL = {"finished", "failed"}
ANALYSIS_ERROR = "音乐分析暂时失败，请稍后重试或重新上传音频。"


class RequestError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def encode(value):
    return json.dumps(value, ensure_ascii=True, allow_nan=False, sort_keys=True, separators=(",", ":"))


def checked_text(value, limit, label):
    if not isinstance(value, str) or not value.strip() or len(value) > limit or any(
        unicodedata.category(char).startswith("C") for char in value
    ):
        raise RequestError("invalid_request", f"{label}格式无效。")
    return value


def checked_time(value):
    if type(value) in {int, float} and 0 <= value <= 86400:
        return round(value, 6)
    if isinstance(value, str) and len(value) <= 32:
        try:
            return time_argument(value)
        except argparse.ArgumentTypeError:
            pass
    raise RequestError("invalid_request", "时间应为 24 小时内的秒数或 MM:SS。")


def checked_source(source, default_start, default_end):
    if not isinstance(source, dict) or source.keys() - SOURCE_FIELDS - {"artist", "start", "end"}:
        raise RequestError("invalid_request", "音频来源格式无效。")
    fields = SOURCE_FIELDS.intersection(source)
    if len(fields) != 1 or ("artist" in source and "title" not in fields):
        raise RequestError("invalid_request", "每份录音应提供一个文件、链接、网易云单曲 ID 或歌名。")
    kind = fields.pop()
    value = checked_text(source[kind], 160 if kind == "title" else 4096, "音频来源")
    if kind == "file":
        try:
            path = Path(value).expanduser()
        except RuntimeError:
            raise RequestError("invalid_request", "音频附件应使用宿主上的绝对路径。") from None
        if not path.is_absolute():
            raise RequestError("invalid_request", "音频附件应使用宿主上的绝对路径。")
        value = str(path)
    else:
        value = value.strip()
    if kind == "url" or (kind == "netease" and not re.fullmatch(r"[1-9][0-9]{0,15}", value)):
        try:
            check_url(value)
            if kind == "netease" and not is_netease_url(value):
                raise ValueError
        except ValueError:
            raise RequestError("invalid_request", "请提供单条公开音乐链接或有效的网易云单曲 ID。") from None
    start = checked_time(source["start"]) if "start" in source else default_start
    end = checked_time(source["end"]) if "end" in source else default_end
    if end is not None and round(end - start, 6) < 2:
        raise RequestError("invalid_request", "结束时间至少应比开始时间晚 2 秒。")
    recording = {kind: value, "start": start, "end": end}
    if "artist" in source:
        recording["artist"] = checked_text(source["artist"], 160, "歌手").strip()
    return recording


def checked_submission(payload):
    if payload.keys() - {"key", "source", "sources", "start", "end", "question", "route"}:
        raise RequestError("invalid_request", "音乐任务参数无效。")
    key = checked_text(payload.get("key"), 256, "任务标识")
    if ("source" in payload) == ("sources" in payload):
        raise RequestError("invalid_request", "请指定一份录音或要比较的多份录音。")
    sources = [payload["source"]] if "source" in payload else payload["sources"]
    if not isinstance(sources, list) or not 1 <= len(sources) <= MAX_RECORDINGS:
        raise RequestError("invalid_request", f"每个任务可分析 1 到 {MAX_RECORDINGS} 份录音。")
    start = checked_time(payload["start"]) if "start" in payload else 0
    end = checked_time(payload["end"]) if "end" in payload else None
    request = {"sources": [checked_source(source, start, end) for source in sources]}
    if "question" in payload:
        question = payload["question"]
        if isinstance(question, str):
            question = " ".join(question.split())
        request["question"] = checked_text(question, 500, "音乐问题")
    route = payload.get("route")
    if "route" in payload and (not isinstance(route, dict) or not route or len(encode(route)) > 4096):
        raise RequestError("invalid_request", "回复位置无效。")
    stable_route = {field: value for field, value in route.items() if field not in ROUTE_EVENT_METADATA} if route else None
    fingerprint = hashlib.sha256(encode([request, stable_route]).encode("ascii")).hexdigest()
    return key, encode(request), encode(route) if route is not None else None, fingerprint


def open_store():
    default = Path.home() / ".local" / "share" / "openclaw-music-jobs"
    directory = Path(os.environ.get(STORE_ENV) or default).expanduser().resolve()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(directory / "jobs.sqlite3", timeout=3, isolation_level=None)
    db.row_factory = sqlite3.Row
    try:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS jobs (
                job_id TEXT PRIMARY KEY, request_key TEXT UNIQUE NOT NULL,
                request TEXT NOT NULL, route TEXT, fingerprint TEXT NOT NULL, state TEXT NOT NULL,
                created_at REAL NOT NULL, finished_at REAL,
                result TEXT, error TEXT, delivery TEXT NOT NULL DEFAULT 'pending',
                claimed_at REAL
            );
            CREATE INDEX IF NOT EXISTS jobs_state_created ON jobs(state, created_at);
            CREATE INDEX IF NOT EXISTS jobs_delivery_finished ON jobs(delivery, finished_at);
            CREATE INDEX IF NOT EXISTS jobs_expiration ON jobs(finished_at) WHERE request != '{}';
            CREATE TABLE IF NOT EXISTS worker_wake (id INTEGER PRIMARY KEY, time REAL NOT NULL);
        """)
    except Exception:
        db.close()
        raise
    return directory, db


@contextmanager
def transaction(db):
    db.execute("BEGIN IMMEDIATE")
    try:
        yield
        db.execute("COMMIT")
    finally:
        if db.in_transaction:
            db.execute("ROLLBACK")


@contextmanager
def worker_lock(directory):
    with (directory / "worker.lock").open("a+b") as handle:
        try:
            if os.name == "nt":
                import msvcrt

                if handle.tell() == 0:
                    handle.write(b"\0")
                    handle.flush()
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno not in {errno.EACCES, errno.EAGAIN, errno.EDEADLK}:
                raise
            yield None
        else:
            yield handle


def wake_worker(directory, db):
    if db.execute("SELECT 1 FROM jobs WHERE state IN ('queued', 'running') LIMIT 1").fetchone() is None:
        return False
    with worker_lock(directory) as lock:
        if lock is None:
            return True
        # A previous submit may have launched Python but it has yet to take the lock.
        with transaction(db):
            now = time.monotonic()
            previous = db.execute("SELECT time FROM worker_wake WHERE id = 1").fetchone()
            if previous is not None and 0 <= now - previous["time"] < WAKE_RETRY_INTERVAL:
                return True
            options = ({"creationflags": subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP}
                       if os.name == "nt" else {"start_new_session": True})
            try:
                subprocess.Popen([sys.executable, str(SCRIPT), "run"], cwd=SCRIPT.parent,
                                 env={**os.environ, STORE_ENV: str(directory)}, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True, **options)
            except OSError:
                # The request is already durable. A later status or notification poll retries the wake.
                return True
            db.execute("INSERT OR REPLACE INTO worker_wake VALUES (1, ?)", (now,))
    return True


def submit(directory, db, payload):
    key, request, route, fingerprint = checked_submission(payload)
    with transaction(db):
        existing = db.execute("SELECT job_id, state, fingerprint FROM jobs WHERE request_key = ?", (key,)).fetchone()
        if existing is not None:
            if existing["fingerprint"] != fingerprint:
                raise RequestError("key_conflict", "该任务标识已用于另一份音乐请求。")
            job_id, state, duplicate = existing["job_id"], existing["state"], True
        else:
            count = db.execute("SELECT COUNT(*) FROM jobs WHERE state IN ('queued', 'running')").fetchone()[0]
            if count >= MAX_ACTIVE_JOBS:
                raise RequestError("queue_full", "音乐分析任务较多，请稍后再试。")
            job_id, state, duplicate = uuid.uuid4().hex, "queued", False
            db.execute("INSERT INTO jobs (job_id, request_key, request, route, fingerprint, state, created_at) "
                       "VALUES (?, ?, ?, ?, ?, ?, ?)", (job_id, key, request, route, fingerprint, state, time.time()))
    wake_worker(directory, db)
    return {"ok": True, "job_id": job_id, "state": state, "duplicate": duplicate}


def checked_job_id(payload, extra=()):
    job_id = payload.get("job_id")
    if payload.keys() - {"job_id", *extra} or not isinstance(job_id, str) or not re.fullmatch(r"[0-9a-f]{32}", job_id):
        raise RequestError("invalid_request", "音乐任务 ID 无效。")
    return job_id


def public_job(row):
    job = {"job_id": row["job_id"], "state": row["state"], "delivery": row["delivery"]}
    if row["delivery"] == "claimed" and time.time() - row["claimed_at"] > CLAIM_TIMEOUT:
        job["delivery"] = "uncertain"
    request = json.loads(row["request"])
    if "question" in request:
        job["question"] = request["question"]
    if row["route"] is not None:
        job["route"] = json.loads(row["route"])
    if row["result"] is not None:
        job["result"] = json.loads(row["result"])
    if row["error"] is not None:
        job["error"] = row["error"]
    return job


def status(directory, db, payload):
    job_id = checked_job_id(payload)
    row = db.execute("SELECT * FROM jobs WHERE job_id = ?", (job_id,)).fetchone()
    if row is None:
        raise RequestError("not_found", "没有找到该音乐任务。")
    if row["state"] not in TERMINAL:
        wake_worker(directory, db)
    return {"ok": True, **public_job(row)}


def notifications(directory, db, payload):
    check_fields = set(payload)
    after = payload.get("after")
    if check_fields and (check_fields != {"after"} or not isinstance(after, str)
                         or not re.fullmatch(r"[0-9a-f]{32}", after)):
        raise RequestError("invalid_request", "通知查询参数无效。")
    active = wake_worker(directory, db)
    floor = db.execute("SELECT finished_at, created_at, job_id FROM jobs WHERE job_id = ?", (after,)).fetchone() if after else None
    query = ("SELECT job_id, route FROM jobs WHERE route IS NOT NULL AND delivery = 'pending' "
             "AND state IN ('finished', 'failed') AND finished_at IS NOT NULL ")
    args = ()
    if floor is not None and floor["finished_at"] is not None:
        query += "AND (finished_at, created_at, job_id) > (?, ?, ?) "
        args = tuple(floor)
    rows = db.execute(query + "ORDER BY finished_at, created_at, job_id LIMIT 9", args).fetchall()
    return {"ok": True, "active": active, "next_after": rows[7]["job_id"] if len(rows) > 8 else None,
            "jobs": [{"job_id": row["job_id"], "route": json.loads(row["route"])} for row in rows[:8]]}


def expire_results(db):
    cutoff = time.time() - RESULT_RETENTION_SECONDS
    if db.execute("SELECT 1 FROM jobs WHERE finished_at < ? AND request != '{}' LIMIT 1", (cutoff,)).fetchone() is None:
        return
    db.execute("UPDATE jobs SET request = '{}', result = NULL, error = ?, "
               "delivery = CASE WHEN delivery = 'pending' THEN 'failed' ELSE delivery END "
               "WHERE finished_at < ? AND request != '{}'",
               ("音乐分析结果已过期，请重新提交。", cutoff))


def claim(db, payload):
    job_id = checked_job_id(payload)
    with transaction(db):
        changed = db.execute("UPDATE jobs SET delivery = 'claimed', claimed_at = ? WHERE job_id = ? "
                             "AND route IS NOT NULL AND delivery = 'pending' AND state IN ('finished', 'failed')",
                             (time.time(), job_id)).rowcount
        if not changed:
            return {"ok": True, "claimed": False}
        row = db.execute("SELECT * FROM jobs WHERE job_id = ?", (job_id,)).fetchone()
    return {"ok": True, "claimed": True, "job": public_job(row)}


def mark(db, payload):
    job_id = checked_job_id(payload, ("delivery",))
    delivery = payload.get("delivery")
    if not isinstance(delivery, str) or delivery not in {"sent", "failed", "uncertain"}:
        raise RequestError("invalid_request", "通知发送状态无效。")
    changed = db.execute("UPDATE jobs SET delivery = ? WHERE job_id = ? AND delivery IN ('claimed', ?)",
                         (delivery, job_id, delivery)).rowcount
    if not changed:
        raise RequestError("invalid_delivery", "该音乐任务没有可更新的发送记录。")
    return {"ok": True, "job_id": job_id, "delivery": delivery}


def clean_text(value, limit=160):
    if not isinstance(value, str):
        return None
    return " ".join("".join(char for char in value[:limit] if not unicodedata.category(char).startswith("C")).split())


def compact_evidence(value, depth=0):
    if depth >= 8:
        return None
    if isinstance(value, dict):
        return {key: compact_evidence(item, depth + 1) for key, item in list(value.items())[:48]
                if re.fullmatch(r"[a-zA-Z0-9_ .+/#()\-]{1,48}", key)}
    if isinstance(value, list):
        return [compact_evidence(item, depth + 1) for item in value[:48]]
    if isinstance(value, str):
        return clean_text(value)
    if type(value) is float and not math.isfinite(value):
        return None
    return value


def sanitize_report(report, recording):
    if not isinstance(report, dict):
        return {"ok": False, "error": ANALYSIS_ERROR}
    if report.get("ok") is True and all(isinstance(report.get(key), dict) for key in ("source", "scope", "evidence")):
        source = {key: report["source"][key] for key in ("type", "title", "artist", "song_id", "preview",
                                                         "source_duration_seconds") if key in report["source"]}
        acquisition = report["source"].get("acquisition")
        if source.get("type") == "netease" and acquisition in ("local_cache", "bridge_relay", "netease_cdn"):
            source["acquisition"] = acquisition
        if "file" not in recording and "title" in recording:
            source.setdefault("title", recording["title"])
            source.setdefault("artist", recording.get("artist"))
        scope = {key: report["scope"][key] for key in ("start_seconds", "end_seconds", "duration_seconds",
                                                       "window_limit_reached", "requested_end_not_reached",
                                                       "evidence_times_relative_to_start") if key in report["scope"]}
        evidence = {key: report["evidence"][key] for key in ("summary", "timeline", "activity", "chords", "sources")
                    if key in report["evidence"]}
        measurements = report["evidence"].get("measurements")
        if isinstance(measurements, dict):
            evidence["measurements"] = {"beat_count": measurements.get("beat_count")}
        confidence = report["evidence"].get("confidence")
        fit = confidence.get("fit") if isinstance(confidence, dict) else None
        if isinstance(fit, dict):
            evidence["confidence"] = {"fit": {key: fit[key] for key in ("beat", "tonality", "chords") if key in fit}}
        return {"ok": True, "source": compact_evidence(source), "scope": compact_evidence(scope),
                "evidence": compact_evidence(evidence)}
    message = clean_text(report.get("error"))
    if not message or not re.match(r"^[\u3400-\u9fff]", message) or re.search(r"https?://|[/\\]", message):
        message = ANALYSIS_ERROR
    result = {"ok": False, "error": message}
    candidates = report.get("candidates")
    if isinstance(candidates, list):
        choices = []
        for candidate in candidates[:5]:
            if isinstance(candidate, dict) and re.fullmatch(r"[1-9][0-9]{0,15}", str(candidate.get("id"))):
                choices.append({"id": str(candidate["id"]), **{
                    key: clean_text(candidate.get(key), 120) for key in ("title", "artist", "album")
                }})
        if choices:
            result["candidates"] = choices
    return result


def stop_analysis(process):
    if os.name == "nt":
        try:
            subprocess.run(["taskkill.exe", "/pid", str(process.pid), "/T", "/F"], timeout=5,
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           creationflags=subprocess.CREATE_NO_WINDOW, check=False)
        except (OSError, subprocess.TimeoutExpired):
            pass
        if process.poll() is None:
            process.kill()
    else:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    process.wait()


def analyze_recording(recording, timeout, directory):
    if timeout <= 0:
        return {"ok": False, "error": "音乐分析已超时。请缩短选段后重试。"}
    kind = next(iter(SOURCE_FIELDS.intersection(recording)))
    command = [sys.executable, str(SCRIPT.with_name("analyze.py")), f"--{kind}={recording[kind]}"]
    for option in ("artist", "start", "end"):
        if recording.get(option) is not None:
            value = f"{recording[option]:.6f}" if option in {"start", "end"} else recording[option]
            command.append(f"--{option}={value}")
    options = ({"creationflags": subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP}
               if os.name == "nt" else {"start_new_session": True})
    try:
        # Use the job store's volume for downloaded recordings and decoded audio.
        with (
            tempfile.TemporaryDirectory(prefix="openclaw-music-job-", dir=directory) as scratch,
            tempfile.TemporaryFile(dir=scratch) as report,
        ):
            env = {**os.environ, "TMPDIR": scratch, "TEMP": scratch, "TMP": scratch, "PYTHONUTF8": "1"}
            with subprocess.Popen(command, cwd=SCRIPT.parent, env=env, stdin=subprocess.DEVNULL,
                                  stdout=report, stderr=subprocess.DEVNULL, close_fds=True, **options) as process:
                try:
                    process.wait(timeout=timeout)
                except subprocess.TimeoutExpired:
                    stop_analysis(process)
                    return {"ok": False, "error": "音乐分析已超时。请缩短选段后重试。"}
            report.seek(0)
            raw = report.read(MAX_REPORT_BYTES + 1)
            if len(raw) <= MAX_REPORT_BYTES:
                report_data = json.loads(raw)
                if process.returncode == 0 or (isinstance(report_data, dict) and report_data.get("ok") is False):
                    return sanitize_report(report_data, recording)
    except (OSError, ValueError, RecursionError):
        pass
    return {"ok": False, "error": ANALYSIS_ERROR}


def signal_delivery(lock):
    # Change only the timestamp on the worker's already locked descriptor.
    # Neither the event nor the timestamp authorizes a send.
    try:
        if os.utime in os.supports_fd:
            os.utime(lock.fileno(), None)
    except (OSError, ValueError, NotImplementedError):
        pass  # the existing bounded sweep is the fallback


def run_locked(directory, db, lock):
    with transaction(db):
        db.execute("DELETE FROM worker_wake")
        db.execute("UPDATE jobs SET state = 'failed', finished_at = ?, error = ? WHERE state = 'running'",
                   (time.time(), "音乐分析进程中断，请重新提交。"))
    while True:
        with transaction(db):
            row = db.execute("SELECT job_id, request FROM jobs WHERE state = 'queued' "
                             "ORDER BY created_at, job_id LIMIT 1").fetchone()
            if row is None:
                # Release while enqueue remains blocked so a concurrent submit either
                # gets picked up here or starts another worker after committing.
                lock.close()
                return
            db.execute("UPDATE jobs SET state = 'running' WHERE job_id = ?", (row["job_id"],))
        deadline = time.monotonic() + JOB_TIMEOUT
        request = json.loads(row["request"])
        recordings = [analyze_recording(source, min(RECORDING_TIMEOUT, deadline - time.monotonic()), directory)
                      for source in request["sources"]]
        state = "finished" if any(recording["ok"] for recording in recordings) else "failed"
        db.execute("UPDATE jobs SET state = ?, finished_at = ?, result = ? WHERE job_id = ?",
                   (state, time.time(), encode({"recordings": recordings}), row["job_id"]))
        signal_delivery(lock)


def run(directory, db):
    # The starter holds the same lock while detaching this process.
    for _ in range(15):
        with worker_lock(directory) as lock:
            if lock is not None:
                run_locked(directory, db, lock)
                return
        time.sleep(0.1)


def read_request():
    raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
    if len(raw) > MAX_REQUEST_BYTES:
        raise RequestError("invalid_request", "音乐任务参数过长。")
    try:
        value = json.loads(raw or b"{}")
        if not isinstance(value, dict):
            raise ValueError
        encode(value)
    except (ValueError, RecursionError):
        raise RequestError("invalid_request", "音乐任务参数须为 JSON 对象。") from None
    return value


def main():
    if os.name != "nt":
        os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("submit", "status", "notifications", "claim", "mark", "run"))
    command = parser.parse_args().command
    try:
        payload = read_request() if command != "run" else None
        directory, db = open_store()
        with closing(db):
            if command == "run":
                run(directory, db)
                return 0
            expire_results(db)
            if command in {"claim", "mark"}:
                output = {"claim": claim, "mark": mark}[command](db, payload)
            else:
                output = {"submit": submit, "status": status, "notifications": notifications}[command](directory, db, payload)
    except RequestError as exc:
        output = {"ok": False, "code": exc.code, "error": str(exc)}
    except (OSError, sqlite3.Error):
        output = {"ok": False, "code": "store_unavailable", "error": "音乐任务存储暂不可用，请稍后重试。"}
    print(encode(output))
    return 0 if output["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
