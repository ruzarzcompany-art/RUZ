"""جهاز التحليل المباشر لـ«سِجل».

يعمل على جهاز صغير داخل المطعم موصول بنفس شبكة جهاز التسجيل (NVR):
يقرأ بث الكاميرات محلياً، يكشف الأشخاص باستمرار (YOLO)، ويتابع الطاولات
والطابور والمناطق الممنوعة المرسومة في «سِجل». لا يرسل للخادم إلا عند وقوع
حدث، مع لقطة واحدة دليلاً — الفيديو نفسه لا يغادر المطعم.

التشغيل:
    python agent.py                      الوضع العادي (يقرأ config.json)
    python agent.py --check              يفحص الاتصال بالخادم والكاميرات ثم يخرج
    python agent.py --source clip.mp4 --camera CAM-01 --zones zones.json
                                         تجربة على مقطع مسجَّل بلا خادم (تُطبع الأحداث)
"""

from __future__ import annotations

import argparse
import base64
import json
import logging
import logging.handlers
import os
import queue
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

# ضجيج مفكّك الفيديو عند بداية كل بث (hevc: Could not find ref…) لا يفيد المشغّل
os.environ.setdefault("OPENCV_FFMPEG_LOGLEVEL", "-8")

import cv2  # noqa: E402
import numpy as np  # noqa: E402

from logic import (  # noqa: E402
    DoorCounter,
    DrawerWatcher,
    EvidenceQueue,
    FrameHistory,
    TableConfig,
    TableTracker,
    boxes_at_tables,
    bounds,
    channel_for,
    count_in_polygon,
    extra_channels,
    expand_polygon,
    intrusion_tracker,
    is_off_hours,
    playback_stamp,
    playback_url,
    queue_tracker,
)

HERE = Path(__file__).resolve().parent
log = logging.getLogger("edge")

TABLE_EXPAND = 1.45  # تكبير مضلّع الطاولة ليشمل الجالسين حولها
CONFIG_REFRESH_SECONDS = 60
HEARTBEAT_SECONDS = 20
PREVIEW_SECONDS = 600
LIVE_HEARTBEAT_SECONDS = 4  # حين تكون شاشة المراقبة المباشرة مفتوحة في «سِجل»
LIVE_PREVIEW_SECONDS = 8
LIVE_HOLD_SECONDS = 40
FOOTFALL_SECONDS = 300
EVIDENCE_POLL_SECONDS = 60  # سؤال الخادم عن لقطات «فواتير الخصم» المطلوبة
EVIDENCE_OPEN_TIMEOUT_MS = 10_000
# مقارنة المشهد بآخر لقطة حلّلها الخادم: مشهد لم يتغيّر لا تُصرف عليه لقطة تحليل مدفوعة
SCENE_WIDTH, SCENE_HEIGHT = 160, 90
SCENE_OSD_BAND = 0.1  # نسبة تُقصّ من أعلى الصورة وأسفلها (كتابة الوقت واسم الكاميرا)
SCENE_PIXEL_DELTA = 22  # فرق السطوع الذي يُعدّ به البكسل متغيّراً
SCENE_CHANGED_FRACTION = 0.004  # نسبة البكسلات المتغيّرة التي يُعدّ بها المشهد متغيّراً
# درج الكاشير: حركة داخل منطقة الدرج تُلتقط وتُحفظ في الجهاز حتى تصل فواتير فوديكس، ثم تُعرض على الخادم
DRAWER_PATCH = 48  # ضلع الصورة المصغّرة لمنطقة الدرج
DRAWER_PIXEL_DELTA = 25
DRAWER_MOVING_FRACTION = 0.06
DRAWER_SETTLE_SECONDS = 20 * 60  # مهلة قبل سؤال الخادم (الفاتورة تصل من فوديكس متأخرة)
DRAWER_RETRY_SECONDS = 10 * 60
DRAWER_MAX_TRIES = 8
DRAWER_HOLD_MAX = 80  # أقصى ما يُحفظ في الذاكرة من لقطات الدرج
DRAWER_VERIFY_PER_HOUR = 6  # حد لقطات الدرج التي يتحقق منها النموذج المدفوع في الساعة
LIVE_STREAM_TIMEOUT_MS = 15_000  # مهلة فتح البث المباشر وقراءة الإطار قبل إعادة الاتصال
EVIDENCE_SETTLE_FRAMES = 6  # إطارات تُقرأ قبل اعتماد اللقطة (أول الإطارات قد تكون مشوّهة)


# ── الخادم ───────────────────────────────────────────────────────────


class Server:
    def __init__(self, url: str, key: str, branch_code: str):
        self.url = url.rstrip("/")
        self.key = key
        self.branch_code = branch_code

    def _request(self, method: str, path: str, body: dict | None = None, timeout: float = 30.0) -> dict:
        data = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request(
            f"{self.url}/api{path}",
            data=data,
            method=method,
            headers={"X-Surveillance-Key": self.key, "Content-Type": "application/json", "User-Agent": "sijil-edge/1"},
        )
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return json.loads(response.read().decode())
        except urllib.error.HTTPError as error:
            try:
                return json.loads(error.read().decode())
            except Exception:
                return {"ok": False, "error": f"HTTP {error.code}"}

    def config(self) -> dict:
        # caps: أنواع المناطق الجديدة التي تفهمها هذه النسخة (الخادم لا يرسلها للنسخ الأقدم)
        return self._request("GET", f"/control/edge/config?branchCode={urllib.parse.quote(self.branch_code)}&caps=drawer")

    def events(self, events: list[dict], status: dict | None, evidence: bool = False) -> dict:
        body = {"branchCode": self.branch_code, "events": events, "status": status}
        if evidence:
            body["evidence"] = True  # يطلب مهام لقطات «فواتير الخصم» المعلّقة
        return self._request("POST", "/control/edge/events", body)

    def preview(self, camera_number: str, image_b64: str, changed: bool | None = None) -> dict:
        body = {"branchCode": self.branch_code, "cameraNumber": camera_number, "image": image_b64}
        if changed is not None:
            body["changed"] = changed
        return self._request("POST", "/control/edge/preview", body)


# ── الكاميرا ─────────────────────────────────────────────────────────


class Camera(threading.Thread):
    """يقرأ البث في خيط مستقل ويحتفظ بآخر إطار فقط (لا تراكم ولا تأخير)."""

    def __init__(self, number: str, url: str):
        super().__init__(daemon=True, name=f"cam-{number}")
        self.number = number
        self.url = url
        self.frame = None
        self.frame_at = 0.0
        self.ok = False
        self.resting = False  # راحة خارج الدوام: يُغلق البث فلا يُفكّ ولا يُحلَّل
        self.lock = threading.Lock()
        self.stop_flag = threading.Event()

    def run(self) -> None:
        delay = 2.0
        while not self.stop_flag.is_set():
            if self.resting:
                self.stop_flag.wait(5.0)
                continue
            # مهلة للفتح والقراءة: بلا مهلة يعلق read() للأبد حين ينقطع البث بصمت
            # (إعادة تشغيل جهاز التسجيل أو هبّة في الشبكة) فتتجمّد الكاميرا حتى يُعاد تشغيل الجهاز.
            capture = cv2.VideoCapture(
                self.url,
                cv2.CAP_FFMPEG,
                [cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, LIVE_STREAM_TIMEOUT_MS, cv2.CAP_PROP_READ_TIMEOUT_MSEC, LIVE_STREAM_TIMEOUT_MS],
            )
            capture.set(cv2.CAP_PROP_BUFFERSIZE, 1)
            if not capture.isOpened():
                self.ok = False
                log.warning("الكاميرا %s: تعذّر فتح البث — إعادة المحاولة بعد %.0f ث", self.number, delay)
                self.stop_flag.wait(delay)
                delay = min(delay * 2, 60.0)
                continue
            log.info("الكاميرا %s: البث يعمل", self.number)
            delay = 2.0
            failures = 0
            last_good = time.time()
            while not self.stop_flag.is_set() and not self.resting:
                grabbed, frame = capture.read()
                if not grabbed or frame is None:
                    failures += 1
                    # القراءة الفاشلة قد تستغرق المهلة كاملة، فالحكم بالزمن لا بعدد المحاولات وحده
                    if failures > 50 or time.time() - last_good > LIVE_STREAM_TIMEOUT_MS / 1000:
                        break
                    time.sleep(0.05)
                    continue
                failures = 0
                last_good = time.time()
                with self.lock:
                    self.frame = frame
                    self.frame_at = time.time()
                    self.ok = True
            capture.release()
            self.ok = False
            if self.resting:
                log.info("الكاميرا %s: خارج قائمة التحليل الآن — أُغلق بثها", self.number)
            else:
                log.warning("الكاميرا %s: انقطع البث — إعادة الاتصال", self.number)

    def latest(self, max_age: float = 5.0):
        with self.lock:
            if self.frame is None or time.time() - self.frame_at > max_age:
                return None
            return self.frame


def rtsp_url(nvr: dict, channel: int | str) -> str:
    """رابط البث الفرعي لقناة Hikvision. القناة رقماً، أو رابط rtsp كامل (أو مسار مقطع للتجربة)."""
    if isinstance(channel, str) and not channel.strip().isdigit():
        return channel
    user = urllib.parse.quote(str(nvr.get("username", "")), safe="")
    password = urllib.parse.quote(str(nvr.get("password", "")), safe="")
    auth = f"{user}:{password}@" if user else ""
    stream = int(nvr.get("stream", 2))  # 1 = رئيسي، 2 = فرعي (أخف وكافٍ للكشف)
    return f"rtsp://{auth}{nvr['host']}:{int(nvr.get('port', 554))}/Streaming/Channels/{int(channel)}0{stream}"


def recorded_frame(nvr: dict, channel, epoch: float, utc_offset_seconds: int):
    """إطار من **تسجيل** القناة عند لحظة معيّنة (لا من البث المباشر). None إن لم يوجد تسجيل."""
    if isinstance(channel, str) and not channel.strip().isdigit():
        return None  # قناة معرّفة برابط كامل: لا يُعرف مسار تسجيلها
    user = urllib.parse.quote(str(nvr.get("username", "")), safe="")
    password = urllib.parse.quote(str(nvr.get("password", "")), safe="")
    auth = f"{user}:{password}@" if user else ""
    # يبدأ التشغيل قبل اللحظة بثانيتين ليصل إطار مفتاحي قبلها
    stamp = playback_stamp(epoch - 2, utc_offset_seconds, str(nvr.get("playbackTime", "local")))
    capture = cv2.VideoCapture(
        playback_url(nvr, int(channel), stamp, auth),
        cv2.CAP_FFMPEG,
        [cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, EVIDENCE_OPEN_TIMEOUT_MS, cv2.CAP_PROP_READ_TIMEOUT_MSEC, EVIDENCE_OPEN_TIMEOUT_MS],
    )
    frame = None
    try:
        if not capture.isOpened():
            return None
        deadline = time.time() + 12
        good = 0
        while good < EVIDENCE_SETTLE_FRAMES and time.time() < deadline:
            ok, candidate = capture.read()
            if not ok or candidate is None:
                if good:
                    break
                time.sleep(0.05)
                continue
            frame = candidate
            good += 1
    finally:
        capture.release()
    return frame


# ── الكاشف ───────────────────────────────────────────────────────────


class Detector:
    def __init__(self, model_name: str, confidence: float, image_size: int):
        from ultralytics import YOLO  # استيراد متأخر: ثقيل ولا يلزم لـ--help

        self.model = YOLO(model_name)
        self.confidence = confidence
        self.image_size = image_size

    def people(self, frame) -> list[tuple[float, float, float, float]]:
        height, width = frame.shape[:2]
        result = self.model.predict(frame, classes=[0], conf=self.confidence, imgsz=self.image_size, verbose=False)[0]
        return [(x1 / width, y1 / height, x2 / width, y2 / height) for x1, y1, x2, y2 in result.boxes.xyxy.tolist()]


# ── الصور ────────────────────────────────────────────────────────────


def encode_jpeg(frame, max_width: int, quality: int = 80) -> str:
    height, width = frame.shape[:2]
    if width > max_width:
        frame = cv2.resize(frame, (max_width, int(height * max_width / width)))
    ok, buffer = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, quality])
    return base64.b64encode(buffer.tobytes()).decode() if ok else ""


def scene_signature(frame):
    """صورة مصغّرة رمادية للمشهد تُقارن بها اللقطات. يُقصّ الشريطان العلوي والسفلي
    لأن فيهما كتابة الوقت واسم الكاميرا، والوقت يتغيّر كل ثانية."""
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY) if frame.ndim == 3 else frame
    small = cv2.GaussianBlur(cv2.resize(gray, (SCENE_WIDTH, SCENE_HEIGHT), interpolation=cv2.INTER_AREA), (5, 5), 0)
    band = max(1, int(SCENE_HEIGHT * SCENE_OSD_BAND))
    return small[band : SCENE_HEIGHT - band]


def scene_changed(reference, current) -> bool:
    """هل تغيّر المشهد عن اللقطة المرجعية؟ الشك يُحسب تغيّراً (التحليل أسلم من التفويت)."""
    if reference is None or reference.shape != current.shape:
        return True
    moved = cv2.absdiff(reference, current) > SCENE_PIXEL_DELTA
    return float(moved.mean()) >= SCENE_CHANGED_FRACTION


def drawer_patch(frame, polygon):
    """صورة مصغّرة رمادية لمنطقة الدرج، تُقارن بين إطار وآخر لرصد الحركة."""
    height, width = frame.shape[:2]
    x1, y1, x2, y2 = bounds(polygon)
    crop = frame[int(y1 * height) : max(int(y2 * height), int(y1 * height) + 2), int(x1 * width) : max(int(x2 * width), int(x1 * width) + 2)]
    if crop.size == 0:
        return None
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY) if crop.ndim == 3 else crop
    return cv2.GaussianBlur(cv2.resize(gray, (DRAWER_PATCH, DRAWER_PATCH), interpolation=cv2.INTER_AREA), (3, 3), 0)


def patch_moving(previous, current) -> bool:
    if previous is None or current is None or previous.shape != current.shape:
        return False
    return float((cv2.absdiff(previous, current) > DRAWER_PIXEL_DELTA).mean()) >= DRAWER_MOVING_FRACTION


MARK_RED = (40, 40, 235)  # BGR
MARK_YELLOW = (0, 220, 255)


def mark_table(frame, polygon, people: list, label: str):
    """نسخة من الإطار عليها إطار أحمر حول الطاولة المتأخرة ورقمها ومدة الانتظار، ومربع
    أصفر حول كل جالس عليها — ليُعرف في صورة التنبيه أي طاولة وأي عميل. الإطار الأصلي
    لا يُمسّ (القصّ الذي يتحقق منه الخادم يبقى بلا رسم)."""
    marked = frame.copy()
    height, width = marked.shape[:2]
    thick = max(2, round(width / 480))
    points = np.array([[int(x * width), int(y * height)] for x, y in polygon], dtype=np.int32)
    cv2.polylines(marked, [points], True, MARK_RED, thick)
    for x1, y1, x2, y2 in people:
        cv2.rectangle(marked, (int(x1 * width), int(y1 * height)), (int(x2 * width), int(y2 * height)), MARK_YELLOW, thick)
    if label:
        scale = max(0.5, width / 1400)
        (text_w, text_h), base = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, scale, thick)
        left = max(0, min(int(points[:, 0].min()), width - text_w - 8))
        top = int(points[:, 1].min()) - text_h - base - 8
        if top < 0:
            top = min(height - text_h - base - 8, int(points[:, 1].max()) + 4)
        cv2.rectangle(marked, (left, top), (left + text_w + 8, top + text_h + base + 8), MARK_RED, -1)
        cv2.putText(marked, label, (left + 4, top + text_h + 4), cv2.FONT_HERSHEY_SIMPLEX, scale, (255, 255, 255), thick, cv2.LINE_AA)
    return marked


def table_mark_label(label: str, seconds: float | None = None) -> str:
    """نص الإطار بأرقام لاتينية (خط الرسم لا يكتب العربية): T8 10 min."""
    name = f"T{label}" if str(label).strip() else "T"
    return name if seconds is None else f"{name}  {int(round(seconds / 60))} min"


def crop_zone(frame, polygon, expand: float = 1.25):
    """يقصّ منطقة الطاولة من الإطار — لقطة الدليل تُظهر الطاولة وحدها."""
    height, width = frame.shape[:2]
    x1, y1, x2, y2 = bounds(expand_polygon(polygon, expand))
    crop = frame[int(y1 * height) : max(int(y2 * height), int(y1 * height) + 1), int(x1 * width) : max(int(x2 * width), int(x1 * width) + 1)]
    return crop if crop.size else frame


# ── تتبّع كاميرا واحدة ───────────────────────────────────────────────


class CameraState:
    """متتبّعات مناطق كاميرا واحدة. تبقى حالتها عند تحديث الإعدادات ما لم تتغيّر المنطقة."""

    def __init__(self, number: str):
        self.number = number
        self.zones: dict[int, dict] = {}
        self.trackers: dict[int, object] = {}
        self.signature: dict[int, str] = {}
        # لقطات متابعة الطلب لكل طاولة (الجلوس ثم الوسطى): تبقى في الذاكرة فقط
        # وتُرفق بتنبيه التأخير إن وقع — لا تُرسل ولا تُخزَّن إن وصل الطلب في وقته.
        self.stage_shots: dict[int, list[tuple[float, str]]] = {}
        self.drawer_patches: dict[int, object] = {}  # آخر صورة مصغّرة لكل منطقة درج
        self.table_people: dict[int, list] = {}  # مربعات الجالسين عند كل طاولة في آخر إطار

    def apply(self, zones: list[dict], thresholds: dict) -> None:
        table_config = TableConfig(
            wait_seconds=float(thresholds.get("tableWaitSeconds", 600)),
            clear_seconds=float(thresholds.get("tableClearSeconds", 60)),
        )
        seen = set()
        for zone in zones:
            zone_id = int(zone["id"])
            seen.add(zone_id)
            points = [(float(x), float(y)) for x, y in zone["points"]]
            signature = json.dumps([zone["kind"], points, thresholds], sort_keys=True)
            self.zones[zone_id] = {"kind": zone["kind"], "label": zone.get("label", ""), "points": points}
            if self.signature.get(zone_id) == signature:
                continue
            self.signature[zone_id] = signature
            if zone["kind"] == "table":
                self.trackers[zone_id] = TableTracker(zone_id, zone.get("label", ""), table_config)
            elif zone["kind"] == "queue":
                self.trackers[zone_id] = queue_tracker(zone_id, int(thresholds.get("queueMax", 4)), float(thresholds.get("queueSeconds", 60)))
            elif zone["kind"] == "restricted":
                self.trackers[zone_id] = intrusion_tracker(zone_id)
            elif zone["kind"] == "door":
                self.trackers[zone_id] = DoorCounter(zone_id, points)
            elif zone["kind"] == "drawer":
                self.trackers[zone_id] = DrawerWatcher(zone_id)
                self.drawer_patches.pop(zone_id, None)
        for zone_id in [z for z in self.zones if z not in seen]:
            self.zones.pop(zone_id, None)
            self.trackers.pop(zone_id, None)
            self.signature.pop(zone_id, None)
            self.stage_shots.pop(zone_id, None)
            self.drawer_patches.pop(zone_id, None)

    def has_people_zones(self) -> bool:
        """هل في الكاميرا مناطق تحتاج كشف الأشخاص؟ منطقة الدرج وحدها لا تحتاجه."""
        return any(zone["kind"] != "drawer" for zone in self.zones.values())

    def watch_drawers(self, now: float, frame) -> list[dict]:
        """حركة داخل مناطق الدرج بين هذا الإطار وسابقه — بلا كشف أشخاص ولا تكلفة."""
        events: list[dict] = []
        for zone_id, zone in self.zones.items():
            if zone["kind"] != "drawer":
                continue
            tracker = self.trackers.get(zone_id)
            if not isinstance(tracker, DrawerWatcher):
                continue
            patch = drawer_patch(frame, zone["points"])
            moving = patch_moving(self.drawer_patches.get(zone_id), patch)
            self.drawer_patches[zone_id] = patch
            events += tracker.update(now, moving)
        return events

    def update(self, now: float, boxes: list, off_hours: bool) -> list[dict]:
        events: list[dict] = []
        tables = {zid: expand_polygon(z["points"], TABLE_EXPAND) for zid, z in self.zones.items() if z["kind"] == "table"}
        self.table_people = boxes_at_tables(boxes, tables) if tables else {}
        table_counts = {zone_id: len(found) for zone_id, found in self.table_people.items()}
        for zone_id, zone in self.zones.items():
            tracker = self.trackers[zone_id]
            if zone["kind"] == "table":
                events += tracker.update(now, table_counts.get(zone_id, 0))
            elif zone["kind"] == "queue":
                events += tracker.update(now, count_in_polygon(boxes, zone["points"]))
            elif zone["kind"] == "restricted":
                events += tracker.update(now, count_in_polygon(boxes, zone["points"]), enabled=off_hours)
            elif zone["kind"] == "door":
                tracker.update(now, boxes)
        return events

    def attach_image(self, event: dict, frame, earlier: list | None = None, now: float | None = None) -> bool:
        """يرفق لقطة الحدث. يُرجع False للحدث الذي يبقى في الجهاز ولا يُرسل (لقطة الجلوس)."""
        wants = event.pop("wantImage", False)
        zone = self.zones.get(event["zoneId"])
        kind = event["type"]
        # لقطات الطاولة تُعلَّم: إطار حول الطاولة ومربع حول كل جالس عليها
        marked = frame
        if zone and zone["kind"] == "table" and kind in ("table_seated", "table_order_check"):
            waited = event.get("seconds") if kind == "table_order_check" else None
            marked = mark_table(frame, zone["points"], self.table_people.get(event["zoneId"], []), table_mark_label(zone["label"], waited))
        if kind == "table_seated":
            # أول ما يجلس العميل: لقطة تُحفظ هنا وتبدأ بها سلسلة متابعة الطلب
            self.stage_shots[event["zoneId"]] = [(event["at"], encode_jpeg(marked, 800, 65))] if wants else []
            return False
        if not wants:
            if kind == "table_session":
                self.stage_shots.pop(event["zoneId"], None)
            return True
        if kind == "table_order_check" and zone:
            # لقطة كاملة للدليل + قصّ للطاولة يتحقق منه الخادم: هل وصل الطلب؟
            shots = self.stage_shots.setdefault(event["zoneId"], [])
            event["image"] = encode_jpeg(marked, 1280, 80)
            event["crop"] = encode_jpeg(crop_zone(frame, zone["points"], 1.6), 900, 85)
            if event.get("stage") == "final":
                event["before"] = [
                    {"image": image, "secondsBefore": round(event["at"] - at, 1)} for at, image in shots[-2:] if image
                ]
            else:
                shots.append((event["at"], encode_jpeg(marked, 800, 65)))
        elif kind == "drawer_activity" and zone:
            # لقطة كاملة للدليل + قصّ حول الدرج يتحقق منه الخادم: هل الدرج مفتوح؟
            event["image"] = encode_jpeg(frame, 960, 75)
            event["crop"] = encode_jpeg(crop_zone(frame, zone["points"], 2.6), 900, 85)
            if earlier and now is not None:
                event["before"] = [
                    {"image": encode_jpeg(old, 800, 65), "secondsBefore": round(now - at, 1)} for at, old in earlier
                ]
        elif zone and zone["kind"] == "table" and kind == "table_uncleared":
            event["image"] = encode_jpeg(crop_zone(frame, zone["points"]), 900, 85)
        else:
            event["image"] = encode_jpeg(frame, 960, 75)
            # تسلسل الدليل: لقطات قبل الحدث بثوانٍ (أصغر حجماً) ليُرى ما سبق لحظة التنبيه
            if earlier and now is not None:
                event["before"] = [
                    {"image": encode_jpeg(old, 800, 65), "secondsBefore": round(now - at, 1)} for at, old in earlier
                ]
        return True

    def live(self, now: float) -> list[dict]:
        """حالة كل منطقة الآن — تُرسل مع النبض لشاشة المراقبة المباشرة."""
        out = []
        for zone_id, tracker in self.trackers.items():
            if isinstance(tracker, DoorCounter):
                item = {"state": "ok", "seconds": 0, "people": 0, "alert": False, "entries": tracker.entries, "exits": tracker.exits}
            else:
                item = tracker.live(now)
            out.append({"id": zone_id, **item})
        return out

    def door_totals(self) -> tuple[int, int]:
        doors = [t for t in self.trackers.values() if isinstance(t, DoorCounter)]
        return sum(d.entries for d in doors), sum(d.exits for d in doors)


def iso(seconds: float | None) -> str | None:
    return None if seconds is None else datetime.fromtimestamp(seconds, timezone.utc).isoformat()


def short_number(number: str) -> str:
    """«CAM-01» ← «1»: رقم الكاميرا مجرداً ليطابق ترقيم «سِجل» أياً كانت الصيغة."""
    digits = "".join(ch for ch in str(number) if ch.isdigit())
    return str(int(digits)) if digits else str(number)


def wire_event(event: dict) -> dict:
    """يحوّل أوقات الحدث إلى ISO قبل الإرسال."""
    out = dict(event)
    for key in ("since", "at", "seatedAt", "leftAt"):
        if key in out:
            out[key] = iso(out[key])
    return out


# ── الوضع العادي ─────────────────────────────────────────────────────


class Agent:
    def __init__(self, config: dict):
        self.config = config
        self.server = Server(config["serverUrl"], config["agentKey"], config["branchCode"])
        self.fps = float(config.get("fps", 2))
        self.detector = Detector(config.get("model", "yolo11n.pt"), float(config.get("confidence", 0.35)), int(config.get("imageSize", 640)))
        self.cameras: dict[str, Camera] = {}
        self.states: dict[str, CameraState] = {}
        self.remote: dict = {}
        self.server_numbers: dict[str, str] = {}
        self.outbox: queue.Queue = queue.Queue(maxsize=300)
        self.hour_base: dict[str, tuple[int, int]] = {}
        self.hour_key = ""
        self.started = time.time()
        self.live_until = 0.0
        self.evidence = EvidenceQueue()
        self.evidence_asked = 0.0
        self.analysed_scene: dict[str, object] = {}  # مشهد كل كاميرا عند آخر تحليل في الخادم
        # لقطات الدرج المنتظرة: (موعد الإرسال، رقم الكاميرا، الحدث)
        self.drawer_hold: list[tuple[float, str, dict]] = []
        self.drawer_lock = threading.Lock()
        self.drawer_verified: list[float] = []  # أوقات اللقطات التي تحقق منها النموذج المدفوع

    # الإعدادات من الخادم
    def refresh(self) -> bool:
        try:
            remote = self.server.config()
        except Exception as error:
            log.warning("تعذّر جلب الإعدادات من الخادم: %s", error)
            return False
        if not remote.get("ok"):
            log.warning("الخادم رفض طلب الإعدادات: %s", remote.get("error"))
            return False
        self.remote = remote
        channels = self.config.get("cameras", {})
        zoned = set()
        for camera in remote.get("cameras", []):
            remote_number = camera["cameraNumber"]
            number = remote_number if remote_number in channels else next(
                (key for key in channels if short_number(key) == short_number(remote_number)), None
            )
            if number is None:
                log.warning("الكاميرا %s لها مناطق مرسومة لكنها غير معرّفة في config.json (cameras)", remote_number)
                continue
            self.server_numbers[number] = remote_number
            zoned.add(number)
            self.states.setdefault(number, CameraState(number)).apply(camera["zones"], remote["thresholds"])
        for number in [n for n in self.states if n not in zoned]:
            self.states.pop(number, None)
        # كل كاميرا في config.json تُفتح ولو بلا مناطق: ترفع لقطة معاينة لتُرسم عليها المناطق من «سِجل».
        # وكاميرات أضيفت في «سِجل» بعد التركيب (قناتها = رقمها) تُفتح معاينتها بلا تعديل config.json
        for number, channel in {**extra_channels(channels, remote.get("previewCameras")), **channels}.items():
            if number not in self.cameras:
                self.cameras[number] = Camera(number, rtsp_url(self.config.get("nvr", {}), channel))
                self.cameras[number].start()
        return True

    def resting_cameras(self, off_hours: bool) -> set[str]:
        """الكاميرات التي يتركها الجهاز الآن: كل ما ليس في «كاميرات الدوام» وقت العمل،
        أو ليس في «كاميرات الليل» خارجه. قائمة فارغة من الخادم = كل الكاميرات تعمل كما كانت."""
        wanted = self.remote.get("nightCameras" if off_hours else "dayCameras") or []
        keep = {short_number(str(key)) for key in wanted}
        if not keep:
            return set()
        return {number for number in self.cameras if short_number(self.server_numbers.get(number, number)) not in keep and short_number(number) not in keep}

    def off_hours(self, now: float) -> bool:
        hours = self.remote.get("hours", {})
        zone = ZoneInfo(self.remote.get("branch", {}).get("timezone", "Asia/Riyadh"))
        local = datetime.fromtimestamp(now, zone)
        return is_off_hours(local.hour * 60 + local.minute, hours.get("open", "06:00"), hours.get("close", "02:00"))

    def status(self) -> dict:
        return {
            "version": 4,
            "uptimeMinutes": int((time.time() - self.started) / 60),
            "fps": self.fps,
            # الكاميرا المرتاحة خارج الدوام سليمة لا معطّلة
            "cameras": [
                {"number": number, "ok": camera.ok or camera.resting, "resting": camera.resting}
                for number, camera in sorted(self.cameras.items())
            ],
            "pending": self.outbox.qsize(),
            "zones": [zone for state in list(self.states.values()) for zone in state.live(time.time())],
        }

    def is_live(self) -> bool:
        return time.time() < self.live_until

    def note_reply(self, reply: dict) -> None:
        if reply.get("live"):
            self.live_until = time.time() + LIVE_HOLD_SECONDS
        added = self.evidence.offer(reply.get("evidenceJobs"))
        if added:
            log.info("وصلت %d مهمة لقطات لفواتير خصم", added)

    def utc_offset(self, epoch: float) -> int:
        zone = ZoneInfo(self.remote.get("branch", {}).get("timezone", "Asia/Riyadh"))
        offset = datetime.fromtimestamp(epoch, zone).utcoffset()
        return int(offset.total_seconds()) if offset else 0

    def capture_evidence(self, job: dict) -> dict:
        """لقطات فاتورة خصم من تسجيل الكاميرات المطلوبة عند وقت الفاتورة."""
        nvr = self.config.get("nvr", {})
        at = datetime.fromisoformat(str(job["at"]).replace("Z", "+00:00")).timestamp()
        shots, problems = [], []
        for number in job.get("cameras", []):
            channel = channel_for(self.config.get("cameras", {}), str(number))
            if channel is None and str(number).isdigit():
                channel = int(number)  # الخادم يرسل رقم القناة نفسه: تكفي ولو لم تُعرَّف في config.json
            if channel is None:
                problems.append(f"الكاميرا {number} غير معرّفة في config.json")
                continue
            taken = 0
            for offset in job.get("offsets", [0]):
                moment = at + float(offset)
                try:
                    frame = recorded_frame(nvr, channel, moment, self.utc_offset(moment))
                except Exception as error:
                    frame = None
                    log.warning("تعذّر فتح تسجيل الكاميرا %s: %s", number, error)
                if frame is None:
                    continue
                image = encode_jpeg(frame, 1600, 82)
                if image:
                    shots.append({"cameraNumber": str(number), "image": image, "at": iso(moment)})
                    taken += 1
            if taken == 0:
                problems.append(f"لا تسجيل للكاميرا {number} عند وقت الفاتورة")
        return {"type": "evidence", "jobId": job["id"], "shots": shots, "error": "؛ ".join(problems)}

    def evidence_worker(self) -> None:
        """خيط مستقل: لا يؤخّر التحليل المباشر ولا إرسال التنبيهات."""
        while True:
            job = self.evidence.take()
            if job is None:
                time.sleep(2)
                continue
            try:
                event = self.capture_evidence(job)
                # اللقطات تُرسل كاميرا كاميرا حتى لا يكبر الطلب الواحد
                by_camera: dict[str, list] = {}
                for shot in event["shots"]:
                    by_camera.setdefault(shot["cameraNumber"], []).append(shot)
                batches = list(by_camera.values()) or [[]]
                saved = 0
                for index, batch in enumerate(batches):
                    part = {**event, "shots": batch, "error": event["error"] if index == len(batches) - 1 else ""}
                    reply = self.server.events([part], None)
                    result = (reply.get("results") or [{}])[0]
                    if not reply.get("ok") or not result.get("ok"):
                        raise RuntimeError(result.get("error") or reply.get("error") or "رفض الخادم اللقطات")
                    saved += int(result.get("saved") or 0)
                log.info("فاتورة خصم (مهمة %s): حُفظت %d لقطة%s", job.get("id"), saved, f" — {event['error']}" if event["error"] else "")
                if saved == 0:
                    self.evidence.forget(job.get("id"))
            except Exception as error:
                log.warning("تعذّرت لقطات فاتورة الخصم (مهمة %s): %s", job.get("id"), error)
                self.evidence.forget(job.get("id"))

    def hold_drawer(self, number: str, event: dict, delay: float = DRAWER_SETTLE_SECONDS) -> None:
        """تبقى لقطة الدرج في الجهاز حتى تصل فواتير فوديكس، فلا يُسأل الخادم قبل أوانه."""
        with self.drawer_lock:
            self.drawer_hold.append((time.time() + delay, number, event))
            if len(self.drawer_hold) > DRAWER_HOLD_MAX:
                self.drawer_hold = self.drawer_hold[-DRAWER_HOLD_MAX:]

    def release_drawers(self, now: float) -> None:
        with self.drawer_lock:
            due = [item for item in self.drawer_hold if item[0] <= now]
            self.drawer_hold = [item for item in self.drawer_hold if item[0] > now]
        self.drawer_verified = [at for at in self.drawer_verified if now - at < 3600]
        for _, number, event in due:
            # فوق حد الساعة: يطابق الخادم بالفواتير فقط ولا يصرف لقطة تحليل
            event["verify"] = len(self.drawer_verified) < DRAWER_VERIFY_PER_HOUR
            self.enqueue(number, event)

    def drawer_reply(self, number: str, event: dict, verdict: str | None) -> None:
        if verdict == "retry":
            tries = int(event.get("tries", 0)) + 1
            if tries < DRAWER_MAX_TRIES:
                event["tries"] = tries
                self.hold_drawer(number, event, DRAWER_RETRY_SECONDS)
            else:
                log.warning("لقطة درج لم تُحسم: فواتير فوديكس لم تصل بعد %d محاولات", tries)
        elif verdict in ("open", "closed", "unclear"):
            self.drawer_verified.append(time.time())

    def enqueue(self, number: str, event: dict) -> None:
        try:
            self.outbox.put_nowait((number, event))
        except queue.Full:
            log.error("قائمة الإرسال ممتلئة — أُسقط حدث %s", event.get("type"))

    # خيط الإرسال: يرسل الأحداث ويعيد أحكام لقطات الطاولات للمتتبّعات
    def sender(self) -> None:
        last_beat = 0.0
        while True:
            try:
                number, event = self.outbox.get(timeout=2)
            except queue.Empty:
                number, event = None, None
            if event is None:
                if time.time() - last_beat >= (LIVE_HEARTBEAT_SECONDS if self.is_live() else HEARTBEAT_SECONDS):
                    try:
                        ask = time.time() - self.evidence_asked >= EVIDENCE_POLL_SECONDS
                        if ask:
                            self.evidence_asked = time.time()
                        self.note_reply(self.server.events([], self.status(), evidence=ask))
                        last_beat = time.time()
                    except Exception as error:
                        log.warning("تعذّر إرسال النبض: %s", error)
                continue
            verdict = None
            for attempt in range(4):
                try:
                    reply = self.server.events([wire_event(event)], self.status())
                    self.note_reply(reply)
                    last_beat = time.time()
                    result = (reply.get("results") or [{}])[0]
                    if not reply.get("ok") or not result.get("ok"):
                        log.warning("الخادم رفض الحدث %s: %s", event["type"], result.get("error") or reply.get("error"))
                    else:
                        verdict = result.get("verdict") or ("dirty" if result.get("raised") and event["type"] == "table_uncleared" else None)
                        log.info("أُرسل %s (منطقة %s) ← %s", event["type"], event.get("zoneId"), result)
                    break
                except Exception as error:
                    log.warning("تعذّر إرسال %s (محاولة %d): %s", event["type"], attempt + 1, error)
                    time.sleep(5 * (attempt + 1))
            if event["type"] == "drawer_activity":
                self.drawer_reply(number, event, verdict)
            if event["type"] == "table_uncleared" and number in self.states:
                tracker = self.states[number].trackers.get(event["zoneId"])
                if isinstance(tracker, TableTracker):
                    for follow_up in tracker.on_verdict(time.time(), verdict):
                        self.enqueue(number, follow_up)
            if event["type"] == "table_order_check" and number in self.states:
                tracker = self.states[number].trackers.get(event["zoneId"])
                if isinstance(tracker, TableTracker):
                    tracker.on_order_verdict(event.get("since"), event.get("seconds", 0), verdict)

    def send_footfall(self, now: float) -> None:
        hour = datetime.fromtimestamp(now, timezone.utc).replace(minute=0, second=0, microsecond=0)
        key = hour.isoformat()
        totals = {number: state.door_totals() for number, state in self.states.items()}
        if not any(isinstance(t, DoorCounter) for s in self.states.values() for t in s.trackers.values()):
            return
        if key != self.hour_key:
            self.hour_key = key
            self.hour_base = dict(totals)
        entries = sum(t[0] - self.hour_base.get(n, (0, 0))[0] for n, t in totals.items())
        exits = sum(t[1] - self.hour_base.get(n, (0, 0))[1] for n, t in totals.items())
        self.enqueue("", {"type": "footfall", "hourStart": hour.timestamp(), "entries": max(entries, 0), "exits": max(exits, 0)})

    def run(self) -> None:
        while not self.refresh():
            time.sleep(15)
        threading.Thread(target=self.sender, daemon=True, name="sender").start()
        threading.Thread(target=self.evidence_worker, daemon=True, name="evidence").start()
        log.info("بدأ التحليل: %d كاميرا (%d منها عليها مناطق)، %.1f إطار/ث", len(self.cameras), len(self.states), self.fps)
        last_refresh = time.time()
        last_preview: dict[str, float] = {}
        last_footfall = time.time()
        interval = 1.0 / self.fps
        history: dict[str, FrameHistory] = {}
        while True:
            tick = time.time()
            off_hours = self.off_hours(tick)
            resting = self.resting_cameras(off_hours)
            for number, camera in list(self.cameras.items()):
                camera.resting = number in resting
                if camera.resting:
                    continue
                frame = camera.latest()
                if frame is None:
                    continue
                past = history.setdefault(number, FrameHistory())
                earlier = past.earlier(tick)
                past.push(tick, frame)
                live = self.is_live()
                if tick - last_preview.get(number, 0) >= (LIVE_PREVIEW_SECONDS if live else PREVIEW_SECONDS):
                    last_preview[number] = tick
                    threading.Thread(target=self._preview, args=(number, frame.copy(), live), daemon=True).start()
                state = self.states.get(number)
                if state is None:
                    continue
                for event in state.watch_drawers(tick, frame):
                    if state.attach_image(event, frame, earlier, tick):
                        self.hold_drawer(number, event)
                if not state.has_people_zones():
                    continue
                try:
                    boxes = self.detector.people(frame)
                except Exception as error:
                    log.error("فشل الكشف على الكاميرا %s: %s", number, error)
                    continue
                for event in state.update(tick, boxes, off_hours):
                    if state.attach_image(event, frame, earlier, tick):
                        self.enqueue(number, event)
            self.release_drawers(tick)
            if tick - last_footfall >= FOOTFALL_SECONDS:
                last_footfall = tick
                self.send_footfall(tick)
            if tick - last_refresh >= CONFIG_REFRESH_SECONDS:
                last_refresh = tick
                self.refresh()
            time.sleep(max(0.0, interval - (time.time() - tick)))

    def _preview(self, number: str, frame, live: bool = False) -> None:
        try:
            image = encode_jpeg(frame, 960, 60) if live else encode_jpeg(frame, 1280, 80)
            scene = scene_signature(frame)
            changed = scene_changed(self.analysed_scene.get(number), scene)
            reply = {}
            for candidate in dict.fromkeys([self.server_numbers.get(number, number), number, short_number(number)]):
                reply = self.server.preview(candidate, image, changed)
                if reply.get("ok"):
                    self.server_numbers[number] = candidate
                    break
            # المرجع يتحدّث فقط حين يحلّل الخادم اللقطة فعلاً، فيتراكم التغيّر حتى يُحلَّل
            if reply.get("ok") and reply.get("analysed"):
                self.analysed_scene[number] = scene
            if reply.get("ok"):
                if not live:
                    log.info("رُفعت معاينة الكاميرا %s", number)
            else:
                log.warning("الخادم لم يقبل معاينة الكاميرا %s — تأكد أن رقمها في «سِجل» هو %s: %s", number, number, reply.get("error"))
        except Exception as error:
            log.warning("تعذّر رفع معاينة الكاميرا %s: %s", number, error)

    def check(self) -> int:
        """فحص التركيب: الخادم، ثم كل كاميرا معرّفة في config.json (ولو بلا مناطق)."""
        problems = 0
        try:
            remote = self.server.config()
        except Exception as error:
            remote = {"ok": False, "error": str(error)}
        if remote.get("ok"):
            print(f"✓ الخادم: {remote['branch']['name']} — {len(remote.get('cameras', []))} كاميرا لها مناطق مرسومة")
        else:
            print(f"✗ الخادم: {remote.get('error')}")
            problems += 1
        for number, channel in self.config.get("cameras", {}).items():
            capture = cv2.VideoCapture(rtsp_url(self.config.get("nvr", {}), channel), cv2.CAP_FFMPEG)
            grabbed, frame = False, None
            if capture.isOpened():
                # أول الإطارات قد تكون مشوّهة قبل وصول إطار مفتاحي، فيُؤخذ إطار بعد استقرار البث
                for _ in range(25):
                    ok, candidate = capture.read()
                    if ok and candidate is not None:
                        grabbed, frame = True, candidate
            capture.release()
            if not grabbed:
                print(f"✗ الكاميرا {number} (قناة {channel}): لا بث — راجع عنوان الجهاز واسم المستخدم وكلمة المرور")
                problems += 1
                continue
            people = len(self.detector.people(frame))
            sent = {"ok": False}
            if remote.get("ok"):
                image = encode_jpeg(frame, 1280, 80)
                for candidate in dict.fromkeys([number, short_number(number)]):
                    sent = self.server.preview(candidate, image)
                    if sent.get("ok"):
                        break
            print(f"✓ الكاميرا {number}: {frame.shape[1]}×{frame.shape[0]}، {people} شخص في اللقطة، المعاينة {'رُفعت' if sent.get('ok') else 'لم تُرفع'}")
        # لقطات «فواتير الخصم» تُؤخذ من التسجيل: يُجرَّب تسجيل أول كاميرا قبل 3 دقائق
        first = next(iter(self.config.get("cameras", {}).items()), None)
        if first:
            self.remote = remote if remote.get("ok") else {}
            moment = time.time() - 180
            recorded = recorded_frame(self.config.get("nvr", {}), first[1], moment, self.utc_offset(moment))
            if recorded is None:
                print(f"✗ التسجيل: تعذّر فتح تسجيل الكاميرا {first[0]} قبل 3 دقائق — لقطات فواتير الخصم لن تعمل (راجع أن القناة تسجّل)")
                problems += 1
            else:
                out = HERE / "evidence-test.jpg"
                cv2.imwrite(str(out), recorded)
                print(f"✓ التسجيل: لقطة من تسجيل الكاميرا {first[0]} قبل 3 دقائق حُفظت في {out.name} — طابق الوقت المكتوب عليها")
        return 1 if problems else 0


# ── تجربة على مقطع مسجَّل ────────────────────────────────────────────


def run_on_file(args, config: dict) -> None:
    """يشغّل المنطق على مقطع بزمن المقطع نفسه (أسرع من الزمن الحقيقي) ويطبع الأحداث."""
    spec = json.loads(Path(args.zones).read_text(encoding="utf-8"))
    thresholds = {"tableWaitSeconds": 600, "tableClearSeconds": 60, "queueMax": 4, "queueSeconds": 60, **spec.get("thresholds", {})}
    state = CameraState(args.camera)
    state.apply(spec["zones"], thresholds)
    detector = Detector(config.get("model", "yolo11n.pt"), float(config.get("confidence", 0.35)), int(config.get("imageSize", 640)))
    capture = cv2.VideoCapture(args.source)
    video_fps = capture.get(cv2.CAP_PROP_FPS) or 25.0
    step = max(1, round(video_fps / float(config.get("fps", 2))))
    index = 0
    out_dir = Path(args.out) if args.out else None
    if out_dir:
        out_dir.mkdir(parents=True, exist_ok=True)
    while True:
        grabbed, frame = capture.read()
        if not grabbed:
            break
        if index % step == 0:
            now = index / video_fps
            boxes = detector.people(frame)
            for event in state.update(now, boxes, off_hours=bool(spec.get("offHours", False))):
                wants = event.get("wantImage")
                if not state.attach_image(event, frame):
                    print(f"[{now:7.1f}s] جلس عملاء على الطاولة (منطقة {event['zoneId']}) — لقطة الجلوس محفوظة")
                    continue
                image = event.pop("image", None)
                event.pop("crop", None)
                event.pop("before", None)
                print(f"[{now:7.1f}s] {json.dumps(event, ensure_ascii=False)}")
                if out_dir and wants and image:
                    (out_dir / f"{event['type']}_{event['zoneId']}_{int(now)}.jpg").write_bytes(base64.b64decode(image))
                # في التجربة لا خادم: تُعدّ لقطة الطاولة «متسخة» لتظهر دورة إعادة التحقق
                if event["type"] == "table_uncleared":
                    state.trackers[event["zoneId"]].on_verdict(now, "dirty")
                # وبلا خادم لا يُعرف هل وصل الطلب: يُعدّ متأخراً لتظهر السلسلة كاملة
                if event["type"] == "table_order_check":
                    state.trackers[event["zoneId"]].on_order_verdict(
                        event["since"], event["seconds"], "late" if event["stage"] == "final" else "waiting"
                    )
            if args.verbose and index % (step * 10) == 0:
                print(f"[{now:7.1f}s] أشخاص: {len(boxes)}")
        index += 1
    entries, exits = state.door_totals()
    print(f"انتهى المقطع ({index / video_fps:.0f} ث). الباب: دخول {entries}، خروج {exits}.")


def main() -> int:
    parser = argparse.ArgumentParser(description="جهاز التحليل المباشر لسِجل")
    parser.add_argument("--config", default=str(HERE / "config.json"))
    parser.add_argument("--check", action="store_true", help="فحص الخادم والكاميرات ثم الخروج")
    parser.add_argument("--source", help="مقطع فيديو للتجربة بدل الكاميرات")
    parser.add_argument("--camera", default="CAM-01")
    parser.add_argument("--zones", help="ملف مناطق محلي للتجربة (JSON)")
    parser.add_argument("--out", help="مجلد تُحفظ فيه لقطات الأحداث أثناء التجربة")
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args()

    handlers: list[logging.Handler] = [logging.StreamHandler(sys.stdout)]
    if not args.source:
        handlers.append(logging.handlers.RotatingFileHandler(HERE / "agent.log", maxBytes=2_000_000, backupCount=3, encoding="utf-8"))
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", handlers=handlers)

    config_path = Path(args.config)
    config = json.loads(config_path.read_text(encoding="utf-8")) if config_path.exists() else {}
    if args.source:
        if not args.zones:
            parser.error("--source يحتاج --zones")
        run_on_file(args, config)
        return 0
    missing = [key for key in ("serverUrl", "agentKey", "branchCode") if not config.get(key)]
    if missing:
        print(f"أكمل config.json أولاً — ناقص: {', '.join(missing)} (انسخ config.example.json)")
        return 2
    agent = Agent(config)
    if args.check:
        return agent.check()
    agent.run()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
