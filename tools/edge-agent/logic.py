"""منطق التتبع لجهاز التحليل — بلا أي مكتبة خارجية حتى يُختبر وحده.

كل الإحداثيات نِسَب من عرض الصورة وارتفاعها (0–1)، وكل الأوقات ثوانٍ (epoch).
الكاشف يعطي في كل لحظة صناديق الأشخاص فقط؛ وهنا تتحول إلى حالات:

    TableTracker      طاولة: فاضية ← جلس عملاء ← (وصل طلبهم؟) ← غادروا ← نُظّفت؟
    QueueTracker      طابور الكاشير فوق الحد لمدة متصلة
    IntrusionTracker  شخص في منطقة ممنوعة خارج ساعات العمل
    DoorCounter       عدّ العابرين لخط الباب في الاتجاهين

العميل في المطعم يطلب من الكاشير ثم يجلس، فالجلوس معناه أن الطلب قيد التجهيز.
لذلك تُتابَع الطاولة بثلاث لقطات: عند الجلوس، وبعد نصف المهلة (5 دقائق)، وعند
نهايتها (10 دقائق). اللقطتان الأخيرتان يتحقق منهما الخادم: هل وصل الطلب للطاولة؟
فإن انتهت المهلة والطلب لم يصل خرج تنبيه واحد بتأخير الطلب مع اللقطات الثلاث.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass

Point = tuple[float, float]
Box = tuple[float, float, float, float]  # x1, y1, x2, y2


# ── هندسة ────────────────────────────────────────────────────────────


def point_in_polygon(x: float, y: float, polygon: list[Point]) -> bool:
    inside = False
    j = len(polygon) - 1
    for i in range(len(polygon)):
        xi, yi = polygon[i]
        xj, yj = polygon[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def centroid(polygon: list[Point]) -> Point:
    return (sum(p[0] for p in polygon) / len(polygon), sum(p[1] for p in polygon) / len(polygon))


def expand_polygon(polygon: list[Point], factor: float) -> list[Point]:
    """يكبّر المضلّع حول مركزه — الجالسون يحيطون بسطح الطاولة لا فوقه."""
    cx, cy = centroid(polygon)
    return [(cx + (x - cx) * factor, cy + (y - cy) * factor) for x, y in polygon]


def bounds(polygon: list[Point]) -> Box:
    xs = [p[0] for p in polygon]
    ys = [p[1] for p in polygon]
    return (max(0.0, min(xs)), max(0.0, min(ys)), min(1.0, max(xs)), min(1.0, max(ys)))


def seat_anchor(box: Box) -> Point:
    """نقطة تمثّل الشخص عند الطاولة: منتصف العرض وعلى 70% من الارتفاع (الخصر)."""
    x1, y1, x2, y2 = box
    return ((x1 + x2) / 2, y1 + (y2 - y1) * 0.7)


def foot_anchor(box: Box) -> Point:
    """موضع القدمين — للواقفين في الطابور وللعابرين من الباب."""
    x1, _, x2, y2 = box
    return ((x1 + x2) / 2, y2)


def boxes_at_tables(boxes: list[Box], tables: dict[int, list[Point]]) -> dict[int, list[Box]]:
    """مربعات الأشخاص عند كل طاولة. الشخص يُحسب لطاولة واحدة فقط: الأقرب مركزاً."""
    seated: dict[int, list[Box]] = {zone_id: [] for zone_id in tables}
    centers = {zone_id: centroid(polygon) for zone_id, polygon in tables.items()}
    for box in boxes:
        x, y = seat_anchor(box)
        best = None
        best_distance = 0.0
        for zone_id, polygon in tables.items():
            if not point_in_polygon(x, y, polygon):
                continue
            cx, cy = centers[zone_id]
            distance = (x - cx) ** 2 + (y - cy) ** 2
            if best is None or distance < best_distance:
                best, best_distance = zone_id, distance
        if best is not None:
            seated[best].append(box)
    return seated


def assign_to_tables(boxes: list[Box], tables: dict[int, list[Point]]) -> dict[int, int]:
    """يعدّ الأشخاص عند كل طاولة."""
    return {zone_id: len(found) for zone_id, found in boxes_at_tables(boxes, tables).items()}


def count_in_polygon(boxes: list[Box], polygon: list[Point]) -> int:
    return sum(1 for box in boxes if point_in_polygon(*foot_anchor(box), polygon))


# ── تنعيم العدد ──────────────────────────────────────────────────────


class Smoother:
    """وسيط العدد خلال نافذة قصيرة — يتجاهل وميض الكاشف لإطار أو إطارين."""

    def __init__(self, window_seconds: float = 3.0):
        self.window = window_seconds
        self.samples: deque[tuple[float, int]] = deque()

    def add(self, now: float, count: int) -> int:
        self.samples.append((now, count))
        while self.samples and now - self.samples[0][0] > self.window:
            self.samples.popleft()
        values = sorted(c for _, c in self.samples)
        return values[len(values) // 2]


# ── الطاولة ──────────────────────────────────────────────────────────


@dataclass
class TableConfig:
    wait_seconds: float = 600.0  # مهلة وصول الطلب بعد جلوس العملاء (ثم تنبيه التأخير)
    mid_seconds: float = 0.0  # موعد لقطة المتابعة الوسطى — 0 = نصف المهلة
    clear_seconds: float = 60.0  # مهلة تنظيف الطاولة بعد مغادرتهم
    occupy_seconds: float = 20.0  # وجود متصل يُعدّ بعده العملاء جالسين
    vacate_seconds: float = 30.0  # خلوّ متصل تُعدّ بعده الطاولة فاضية
    visit_min_seconds: float = 4.0  # أقل وقوف يُحسب زيارة موظف (يستبعد المارّين)
    seat_seconds: float = 45.0  # زيادة تدوم أكثر من ذلك = عميل انضم لا موظف
    settle_seconds: float = 10.0  # انتظار بعد ابتعاد الموظف قبل تصوير الطاولة
    max_checks: int = 3  # أقصى عدد لقطات تحقق لكل جلسة (يضبط التكلفة)
    recheck_seconds: float = 180.0  # إعادة التحقق إن بقيت متسخة ولم يقترب أحد
    order_recheck_seconds: float = 120.0  # إعادة لقطة الطلب إن كانت النهائية غير واضحة
    order_rechecks: int = 2  # أقصى عدد إعادات للقطة الطلب غير الواضحة


class TableTracker:
    """آلة حالات طاولة واحدة. `update` تُرجع قائمة أحداث (قواميس) إن وُجدت."""

    def __init__(self, zone_id: int, label: str, config: TableConfig):
        self.zone_id = zone_id
        self.label = label
        self.config = config
        self.smoother = Smoother()
        self.state = "empty"  # empty | occupied | vacated
        self._reset_session()
        self.presence_since: float | None = None
        self.zero_since: float | None = None
        self.count = 0

    def _reset_session(self) -> None:
        self.seated_at: float | None = None
        self.left_at: float | None = None
        self.baseline = 0
        self.max_people = 0
        self.rise_since: float | None = None
        self.drop_since: float | None = None
        self.first_visit_seconds: int | None = None
        # متابعة الطلب: لقطة وسطى ثم نهائية، وحكم الخادم على كل منهما
        self.served_seconds: int | None = None
        self.mid_sent = False
        self.final_sent = False
        self.late = False
        # اللقطة النهائية غير الواضحة لا تُنبّه: تُعاد بعد قليل حتى يُرى الطعام أو غيابه
        self.order_rechecks = 0
        self.order_recheck_at: float | None = None
        # بعد المغادرة
        self.checks = 0
        self.check_pending = False
        self.next_check_at: float | None = None
        self.cleared_seconds: int | None = None
        self.staff_since: float | None = None

    # ── أدوات ──

    def _session_event(self) -> dict:
        return {
            "type": "table_session",
            "zoneId": self.zone_id,
            "seatedAt": self.seated_at,
            "leftAt": self.left_at,
            "servedSeconds": self.served_seconds,
            "clearedSeconds": self.cleared_seconds,
            "people": self.max_people,
        }

    def _start_session(self, seated_at: float, count: int) -> None:
        self._reset_session()
        self.state = "occupied"
        self.seated_at = seated_at
        self.baseline = max(count, 1)
        self.max_people = self.baseline
        self.zero_since = None

    def _seated_event(self, now: float) -> dict:
        """لقطة الجلوس: تبقى في الجهاز وتُرفق بتنبيه التأخير إن وقع."""
        return {"type": "table_seated", "zoneId": self.zone_id, "since": self.seated_at, "at": now, "people": self.baseline, "wantImage": True}

    def _order_checks(self, now: float) -> list[dict]:
        """لقطة المتابعة الوسطى ثم النهائية ما دام الطلب لم يُرَ على الطاولة."""
        if self.served_seconds is not None or self.seated_at is None:
            return []
        config = self.config
        waited = now - self.seated_at
        mid = config.mid_seconds if 0 < config.mid_seconds < config.wait_seconds else config.wait_seconds / 2
        stage = None
        if not self.final_sent and waited >= config.wait_seconds:
            self.final_sent = True
            self.mid_sent = True
            stage = "final"
        elif not self.mid_sent and waited >= mid:
            self.mid_sent = True
            stage = "mid"
        elif self.final_sent and self.order_recheck_at is not None and now >= self.order_recheck_at:
            self.order_recheck_at = None
            stage = "final"
        if stage is None:
            return []
        return [
            {
                "type": "table_order_check",
                "stage": stage,
                "zoneId": self.zone_id,
                "since": self.seated_at,
                "at": now,
                "seconds": int(waited),
                "people": self.baseline,
                "wantImage": True,
            }
        ]

    def on_order_verdict(self, since: float | None, seconds: int, verdict: str | None) -> None:
        """رد الخادم على لقطة متابعة الطلب: served / waiting / late / unclear / None."""
        if self.state != "occupied" or self.seated_at is None or since != self.seated_at:
            return  # الجلسة تغيّرت قبل وصول الرد
        if verdict == "served":
            if self.served_seconds is None:
                self.served_seconds = int(seconds)
            self.late = False
            self.order_recheck_at = None
        elif verdict == "late":
            self.late = True
            self.order_recheck_at = None
        elif (
            verdict == "unclear"
            and self.final_sent
            and seconds >= self.config.wait_seconds
            and self.order_rechecks < self.config.order_rechecks
        ):
            # لم يتبيّن هل على الطاولة طعام: لا تنبيه، وتُعاد اللقطة بعد دقيقتين
            self.order_rechecks += 1
            self.order_recheck_at = self.seated_at + seconds + self.config.order_recheck_seconds

    # ── التحديث ──

    def live(self, now: float) -> dict:
        """الحالة اللحظية للعرض المباشر: فارغة | waiting (ينتظر الطلب) | served | vacated."""
        if self.state == "occupied" and self.seated_at is not None:
            waiting = self.served_seconds is None
            return {
                "state": "waiting" if waiting else "served",
                "seconds": int(now - self.seated_at),
                "people": self.count,
                "alert": waiting and self.late,
            }
        if self.state == "vacated" and self.left_at is not None:
            seconds = int(now - self.left_at)
            return {"state": "vacated", "seconds": seconds, "people": self.count, "alert": seconds > self.config.clear_seconds}
        return {"state": "empty", "seconds": 0, "people": self.count, "alert": False}

    def update(self, now: float, raw_count: int) -> list[dict]:
        count = self.smoother.add(now, raw_count)
        self.count = count
        events: list[dict] = []
        config = self.config

        if count > 0:
            if self.presence_since is None:
                self.presence_since = now
            self.zero_since = None
        else:
            if self.zero_since is None:
                self.zero_since = now
            if now - self.zero_since >= 2.0:
                self.presence_since = None

        if self.state == "empty":
            if self.presence_since is not None and now - self.presence_since >= config.occupy_seconds:
                self._start_session(self.presence_since, count)
                events.append(self._seated_event(now))
            return events

        if self.state == "occupied":
            self.max_people = max(self.max_people, count)
            if self.zero_since is not None and now - self.zero_since >= config.vacate_seconds:
                # غادروا: يبدأ عدّ مهلة التنظيف من لحظة الخلو
                self.state = "vacated"
                self.left_at = self.zero_since
                self.next_check_at = self.left_at + config.clear_seconds
                self.rise_since = None
                events.append(self._session_event())
                return events
            if count == 0:
                return events

            if count > self.baseline:
                self.drop_since = None
                if self.rise_since is None:
                    self.rise_since = now
                elif now - self.rise_since >= config.seat_seconds:
                    self.baseline = count  # عميل انضم
                    self.rise_since = None
            else:
                if self.rise_since is not None:
                    stayed = now - self.rise_since
                    if stayed >= config.visit_min_seconds and self.first_visit_seconds is None:
                        self.first_visit_seconds = int(self.rise_since - self.seated_at)
                    self.rise_since = None
                if count < self.baseline:
                    if self.drop_since is None:
                        self.drop_since = now
                    elif now - self.drop_since >= config.seat_seconds:
                        self.baseline = count  # عميل غادر وبقي غيره
                        self.drop_since = None
                else:
                    self.drop_since = None

            events += self._order_checks(now)
            return events

        # ── vacated: فضيت وتنتظر التنظيف ──
        if count > 0:
            if self.staff_since is None:
                self.staff_since = self.presence_since or now
            if now - self.staff_since >= config.seat_seconds:
                # بقاء طويل = عملاء جدد جلسوا قبل التحقق من نظافتها
                events.append(self._session_event())
                self._start_session(self.staff_since, count)
                events.append(self._seated_event(now))
            return events

        if self.staff_since is not None:
            # اقترب أحد ثم ابتعد (غالباً موظف ينظّف): تُصوَّر بعد أن يهدأ المشهد
            self.staff_since = None
            if not self.check_pending and self.checks < config.max_checks:
                self.next_check_at = max(now + config.settle_seconds, self.left_at + config.clear_seconds)

        if (
            not self.check_pending
            and self.next_check_at is not None
            and now >= self.next_check_at
            and self.checks < config.max_checks
        ):
            self.checks += 1
            self.check_pending = True
            self.next_check_at = None
            events.append(
                {
                    "type": "table_uncleared",
                    "zoneId": self.zone_id,
                    "since": self.left_at,
                    "at": now,
                    "seconds": int(now - self.left_at),
                    "people": 0,
                    "wantImage": True,
                }
            )
        return events

    def on_verdict(self, now: float, verdict: str | None) -> list[dict]:
        """رد الخادم على لقطة الطاولة: clean / dirty / occupied / unverified / None (تعذّر الاتصال)."""
        if self.state != "vacated" or not self.check_pending:
            return []
        self.check_pending = False
        if verdict == "clean":
            self.cleared_seconds = int(now - self.left_at)
            event = self._session_event()
            self.state = "empty"
            self._reset_session()
            return [event]
        if verdict == "occupied":
            return []  # سيلتقطها `update` كجلسة جديدة
        if self.checks < self.config.max_checks:
            self.next_check_at = now + self.config.recheck_seconds
        return []


# ── الطابور والمنطقة الممنوعة ────────────────────────────────────────


class SustainedTracker:
    """يُطلق حدثاً واحداً حين يتحقق الشرط لمدة متصلة، ثم يتسلّح بعد زواله."""

    def __init__(self, zone_id: int, event_type: str, threshold: int, hold_seconds: float, rearm_seconds: float):
        self.zone_id = zone_id
        self.event_type = event_type
        self.threshold = threshold  # الشرط: العدد > threshold
        self.hold_seconds = hold_seconds
        self.rearm_seconds = rearm_seconds
        self.smoother = Smoother()
        self.since: float | None = None
        self.clear_since: float | None = None
        self.fired = False
        self.peak = 0
        self.count = 0

    def live(self, now: float) -> dict:
        seconds = int(now - self.since) if self.since is not None else 0
        return {"state": "alert" if self.fired else "ok", "seconds": seconds, "people": self.count, "alert": self.fired}

    def update(self, now: float, raw_count: int, enabled: bool = True) -> list[dict]:
        count = self.smoother.add(now, raw_count)
        self.count = count
        if not enabled:
            self.since = None
            self.fired = False
            return []
        if count > self.threshold:
            self.clear_since = None
            if self.since is None:
                self.since = now
                self.peak = count
            self.peak = max(self.peak, count)
            if not self.fired and now - self.since >= self.hold_seconds:
                self.fired = True
                return [
                    {
                        "type": self.event_type,
                        "zoneId": self.zone_id,
                        "since": self.since,
                        "at": now,
                        "seconds": int(now - self.since),
                        "people": self.peak,
                        "wantImage": True,
                    }
                ]
            return []
        if self.since is not None:
            if self.clear_since is None:
                self.clear_since = now
            # انقطاع قصير قبل الإطلاق يُلغي العدّ؛ وبعده يُنتظر زمن إعادة التسليح
            limit = self.rearm_seconds if self.fired else 5.0
            if now - self.clear_since >= limit:
                self.since = None
                self.fired = False
        return []


class DrawerWatcher:
    """حركة عند درج الكاشير: حدث واحد حين تستمر الحركة، ثم مهلة قبل الحدث التالي.

    الجهاز لا يحكم هنا: يلتقط اللحظة فقط، والخادم يطابقها بفواتير فوديكس النقدية
    ومصاريف الدرج، وما لا مبرّر له يُعرض على نموذج الرؤية ليتأكد أن الدرج مفتوح.
    """

    def __init__(self, zone_id: int, hold_seconds: float = 0.9, rearm_seconds: float = 120.0):
        self.zone_id = zone_id
        self.hold_seconds = hold_seconds
        self.rearm_seconds = rearm_seconds
        self.since: float | None = None
        self.last_fired: float | None = None

    def live(self, now: float) -> dict:
        return {"state": "ok", "seconds": 0, "people": 0, "alert": False}

    def update(self, now: float, moving: bool) -> list[dict]:
        if not moving:
            self.since = None
            return []
        if self.since is None:
            self.since = now
        if now - self.since < self.hold_seconds:
            return []
        if self.last_fired is not None and now - self.last_fired < self.rearm_seconds:
            return []
        self.last_fired = now
        return [
            {
                "type": "drawer_activity",
                "zoneId": self.zone_id,
                "since": self.since,
                "at": now,
                "seconds": max(1, int(now - self.since)),
                "people": 0,
                "wantImage": True,
            }
        ]


def queue_tracker(zone_id: int, queue_max: int, queue_seconds: float) -> SustainedTracker:
    return SustainedTracker(zone_id, "queue_long", queue_max, queue_seconds, rearm_seconds=120.0)


def intrusion_tracker(zone_id: int) -> SustainedTracker:
    return SustainedTracker(zone_id, "intrusion", 0, 5.0, rearm_seconds=300.0)


# ── عدّ الباب ────────────────────────────────────────────────────────


def _side(a: Point, b: Point, p: Point) -> float:
    return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])


def _segments_cross(p1: Point, p2: Point, a: Point, b: Point) -> bool:
    d1 = _side(a, b, p1)
    d2 = _side(a, b, p2)
    d3 = _side(p1, p2, a)
    d4 = _side(p1, p2, b)
    return (d1 > 0) != (d2 > 0) and (d3 > 0) != (d4 > 0)


class DoorCounter:
    """يتتبّع الأقدام بين الإطارات ويعدّ من يقطع الخط.

    الخط مرسوم من النقطة الأولى إلى الثانية. «دخول» = العبور إلى الجهة التي
    تقع أسفل الخط حين يُرسم من اليسار إلى اليمين. إن انعكس العدّ يُرسم الخط
    بالاتجاه المعاكس.
    """

    def __init__(self, zone_id: int, line: list[Point], max_jump: float = 0.15, ttl_seconds: float = 1.5):
        self.zone_id = zone_id
        self.a, self.b = line[0], line[1]
        self.max_jump = max_jump
        self.ttl = ttl_seconds
        self.tracks: dict[int, dict] = {}
        self.next_id = 1
        self.entries = 0
        self.exits = 0

    def update(self, now: float, boxes: list[Box]) -> None:
        points = [foot_anchor(box) for box in boxes]
        for track_id in [t for t, track in self.tracks.items() if now - track["seen"] > self.ttl]:
            del self.tracks[track_id]

        pairs = []
        for track_id, track in self.tracks.items():
            for index, point in enumerate(points):
                distance = ((point[0] - track["pos"][0]) ** 2 + (point[1] - track["pos"][1]) ** 2) ** 0.5
                if distance <= self.max_jump:
                    pairs.append((distance, track_id, index))
        pairs.sort()
        used_tracks: set[int] = set()
        used_points: set[int] = set()
        for _, track_id, index in pairs:
            if track_id in used_tracks or index in used_points:
                continue
            used_tracks.add(track_id)
            used_points.add(index)
            track = self.tracks[track_id]
            previous, current = track["pos"], points[index]
            if now - track["counted"] > 3.0 and _segments_cross(previous, current, self.a, self.b):
                if _side(self.a, self.b, current) > 0:
                    self.entries += 1
                else:
                    self.exits += 1
                track["counted"] = now
            track["pos"] = current
            track["seen"] = now
        for index, point in enumerate(points):
            if index not in used_points:
                self.tracks[self.next_id] = {"pos": point, "seen": now, "counted": -1e9}
                self.next_id += 1


# ── ساعات العمل ──────────────────────────────────────────────────────


def is_off_hours(minute_of_day: int, open_time: str, close_time: str) -> bool:
    """هل الدقيقة خارج ساعات العمل؟ (يدعم الإغلاق بعد منتصف الليل)"""

    def minutes(value: str) -> int:
        hour, _, minute = value.partition(":")
        return int(hour or 0) * 60 + int(minute or 0)

    open_m, close_m = minutes(open_time), minutes(close_time)
    if open_m == close_m:
        return False
    if open_m < close_m:
        return minute_of_day < open_m or minute_of_day >= close_m
    return close_m <= minute_of_day < open_m


# ── تسلسل الدليل ─────────────────────────────────────────────────────


class FrameHistory:
    """يحتفظ بإطارات قليلة متباعدة من الثواني الأخيرة لكل كاميرا.

    عند وقوع حدث تُرفق معه لقطات «قبل الحدث» فيصير الدليل تسلسلاً قصيراً
    (ما قبل ← لحظة الحدث) بدل صورة واحدة — بلا تسجيل فيديو ولا تخزين دائم.
    """

    def __init__(self, spacing: float = 3.0, keep: int = 3):
        self.spacing = spacing
        self.items: deque = deque(maxlen=keep)

    def push(self, now: float, frame) -> None:
        if not self.items or now - self.items[-1][0] >= self.spacing:
            self.items.append((now, frame))

    def earlier(self, now: float, count: int = 2, min_age: float = 1.5, max_age: float = 30.0) -> list:
        """أحدث `count` إطارات عمرها بين min_age وmax_age ثانية، الأقدم أولاً."""
        picked = [(at, frame) for at, frame in self.items if min_age <= now - at <= max_age]
        return picked[-count:] if count > 0 else []


# ── لقطات من تسجيل جهاز التسجيل (فواتير الخصم) ───────────────────────


def playback_stamp(epoch: float, utc_offset_seconds: int, mode: str = "local") -> str:
    """وقت البداية بصيغة Hikvision: «YYYYMMDDTHHMMSSZ».

    أغلب أجهزة Hikvision تقرأ هذا الوقت بتوقيت الجهاز المحلي رغم حرف Z (mode=local).
    وإن ظهر في اللقطات فرق بقدر المنطقة الزمنية فاضبط ``nvr.playbackTime`` على ``utc``.
    """
    import time as _time

    shifted = epoch + (utc_offset_seconds if mode != "utc" else 0)
    return _time.strftime("%Y%m%dT%H%M%SZ", _time.gmtime(shifted))


def playback_url(nvr: dict, channel: int, stamp: str, auth: str = "") -> str:
    """رابط تشغيل تسجيل قناة (البث الرئيسي المسجَّل) من لحظة معيّنة."""
    return f"rtsp://{auth}{nvr['host']}:{int(nvr.get('port', 554))}/Streaming/tracks/{int(channel)}01?starttime={stamp}"


def channel_for(cameras: dict, number: str):
    """قناة الكاميرا من config.json برقمها كما يرسله الخادم («12» أو «CAM-12»)."""

    def short(value) -> str:
        digits = "".join(ch for ch in str(value) if ch.isdigit())
        return str(int(digits)) if digits else str(value)

    if number in cameras:
        return cameras[number]
    for key, channel in cameras.items():
        if short(key) == short(number):
            return channel
    return None


def extra_channels(cameras: dict, wanted) -> dict:
    """قنوات يطلب الخادم معاينتها وليست في config.json: رقم الكاميرا الرقمي هو رقم قناتها."""
    known = {str(value) for value in cameras.values()}
    extra = {}
    for number in wanted or []:
        number = str(number).strip()
        if not number.isdigit() or channel_for(cameras, number) is not None or number in known:
            continue
        extra[number] = int(number)
    return extra


class EvidenceQueue:
    """مهام اللقطات الواردة من الخادم — كل مهمة تُنفَّذ مرة واحدة ولو تكرر وصولها."""

    def __init__(self, remember: int = 500):
        self.pending: deque = deque()
        self.seen: deque = deque(maxlen=remember)

    def offer(self, jobs) -> int:
        added = 0
        for job in jobs or []:
            job_id = job.get("id") if isinstance(job, dict) else None
            if job_id is None or job_id in self.seen:
                continue
            self.seen.append(job_id)
            self.pending.append(job)
            added += 1
        return added

    def take(self):
        return self.pending.popleft() if self.pending else None

    def forget(self, job_id) -> None:
        """أخفقت المهمة كلياً: يُسمح للخادم بإعادتها لاحقاً."""
        try:
            self.seen.remove(job_id)
        except ValueError:
            pass

