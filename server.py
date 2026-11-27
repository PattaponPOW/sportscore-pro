#!/usr/bin/env python3
"""
Online Sports Tournament & Live Score Management System
Zero-dependency Python backend using ThreadingHTTPServer + SQLite3.
"""

import json
import mimetypes
import os
import secrets
import sqlite3
import string
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.environ.get("DB_PATH", os.path.join(BASE_DIR, "sports.db"))
STATIC_DIR = os.path.join(BASE_DIR, "static")
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "admin1234")


def get_db():
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def generate_school_code(prefix="SCH"):
    chars = string.ascii_uppercase + string.digits
    suffix = "".join(secrets.choice(chars) for _ in range(4))
    return f"{prefix}-{suffix}"


def init_db():
    conn = get_db()
    cur = conn.cursor()

    cur.executescript(
        """
        CREATE TABLE IF NOT EXISTS schools (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE,
            short_name TEXT NOT NULL,
            access_code TEXT NOT NULL UNIQUE,
            coordinator TEXT DEFAULT '',
            phone TEXT DEFAULT ''
        );

        CREATE TABLE IF NOT EXISTS sports (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            category TEXT NOT NULL,
            score_unit TEXT DEFAULT 'คะแนน',
            icon TEXT DEFAULT '🏆'
        );

        CREATE TABLE IF NOT EXISTS referees (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            pin TEXT NOT NULL,
            specialty TEXT DEFAULT 'ทั่วไป'
        );

        CREATE TABLE IF NOT EXISTS athletes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            school_id INTEGER NOT NULL,
            sport_id INTEGER NOT NULL,
            full_name TEXT NOT NULL,
            grade TEXT NOT NULL,
            jersey_no TEXT DEFAULT '',
            position TEXT DEFAULT '',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
            FOREIGN KEY (sport_id) REFERENCES sports(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS matches (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sport_id INTEGER NOT NULL,
            match_date TEXT NOT NULL,
            match_time TEXT NOT NULL,
            venue TEXT NOT NULL,
            stage TEXT NOT NULL,         -- e.g. 'สาย A', 'สาย B', 'รอบรองชนะเลิศ (ไขว้)', 'รอบชิงชนะเลิศ'
            school_a_id INTEGER,
            school_b_id INTEGER,
            placeholder_a TEXT DEFAULT '',
            placeholder_b TEXT DEFAULT '',
            score_a INTEGER DEFAULT 0,
            score_b INTEGER DEFAULT 0,
            period_info TEXT DEFAULT '',
            notes TEXT DEFAULT '',
            status TEXT DEFAULT 'UPCOMING', -- UPCOMING, LIVE, FINISHED
            winner_school_id INTEGER,
            referee_id INTEGER,
            active_referee_id INTEGER,
            FOREIGN KEY (sport_id) REFERENCES sports(id) ON DELETE CASCADE,
            FOREIGN KEY (school_a_id) REFERENCES schools(id) ON DELETE SET NULL,
            FOREIGN KEY (school_b_id) REFERENCES schools(id) ON DELETE SET NULL,
            FOREIGN KEY (referee_id) REFERENCES referees(id) ON DELETE SET NULL,
            FOREIGN KEY (active_referee_id) REFERENCES referees(id) ON DELETE SET NULL
        );

        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS coordinators (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            role_title TEXT DEFAULT '',
            phone TEXT NOT NULL,
            line_id TEXT DEFAULT '',
            note TEXT DEFAULT ''
        );
        """
    )

    match_cols = {r[1] for r in cur.execute("PRAGMA table_info(matches)").fetchall()}
    if "active_referee_id" not in match_cols:
        cur.execute("ALTER TABLE matches ADD COLUMN active_referee_id INTEGER")

    if cur.execute("SELECT COUNT(*) FROM coordinators").fetchone()[0] == 0:
        cur.executemany(
            "INSERT INTO coordinators (name, role_title, phone, line_id, note) VALUES (?, ?, ?, ?, ?)",
            [
                ("อ.สมพร จัดการดี", "ประธานฝ่ายจัดการแข่งขัน", "089-100-0001", "@somporn_sport", "ติดต่อเรื่องตารางแข่งและกฎกติกา"),
                ("อ.ณรงค์ สนามหนึ่ง", "ผู้ประสานงานสนามฟุตบอล", "089-200-0002", "@narong_fb", "ประจำกองอำนวยการสนามฟุตบอล 1"),
                ("พยาบาลสุนิสา ดูแลไว", "ฝ่ายปฐมพยาบาลฉุกเฉิน", "089-300-0003", "@med_sport", "ประจำจุดปฐมพยาบาลกลาง"),
            ],
        )

    # Seed sample data if empty
    if cur.execute("SELECT COUNT(*) FROM schools").fetchone()[0] == 0:
        schools_seed = [
            ("โรงเรียนสวนกุหลาบวิทยาลัย", "สวนกุหลาบ", "SKR-101", "อ.สมชาย ใจดี", "081-111-1001"),
            ("โรงเรียนเทพศิรินทร์", "เทพศิรินทร์", "DSR-202", "อ.วิชัย รักกีฬา", "081-222-2002"),
            ("โรงเรียนอัสสัมชัญ", "อัสสัมชัญ", "AC-303", "อ.มานะ พากเพียร", "081-333-3003"),
            ("โรงเรียนกรุงเทพคริสเตียนวิทยาลัย", "กรุงเทพคริสเตียน", "BCC-404", "อ.สุรศักดิ์ กล้าหาญ", "081-444-4004"),
            ("โรงเรียนบดินทรเดชา", "บดินทรเดชา", "BD-505", "อ.นภา สดใส", "081-555-5005"),
            ("โรงเรียนเตรียมอุดมศึกษา", "เตรียมอุดมฯ", "TU-606", "อ.กิตติ มั่นคง", "081-666-6006"),
        ]
        cur.executemany(
            "INSERT INTO schools (name, short_name, access_code, coordinator, phone) VALUES (?, ?, ?, ?, ?)",
            schools_seed,
        )

        sports_seed = [
            ("ฟุตบอล 7 คน", "ช่วงชั้นที่ 3 (ชาย)", "ประตู", "⚽"),
            ("วอลเลย์บอล", "ช่วงชั้นที่ 3 (หญิง)", "เซ็ต", "🏐"),
            ("บาสเกตบอล 5x5", "ช่วงชั้นที่ 2 (ชาย)", "แต้ม", "🏀"),
            ("เซปักตะกร้อ", "ช่วงชั้นที่ 2 (ชาย)", "เซ็ต", "🥅"),
        ]
        cur.executemany(
            "INSERT INTO sports (name, category, score_unit, icon) VALUES (?, ?, ?, ?)",
            sports_seed,
        )

        referees_seed = [
            ("กรรมการ อนุชา เปานกหวีด", "1234", "ฟุตบอล / ตะกร้อ"),
            ("กรรมการ ปิยะดา แม่นกฎ", "2345", "วอลเลย์บอล"),
            ("กรรมการ ธนากร ชัดเจน", "3456", "บาสเกตบอล"),
        ]
        cur.executemany(
            "INSERT INTO referees (name, pin, specialty) VALUES (?, ?, ?)",
            referees_seed,
        )

        athletes_seed = [
            (1, 1, "ด.ช.ก้องภพ พลังเตะ", "ช่วงชั้นที่ 3", "10", "กองหน้า"),
            (1, 1, "ด.ช.ธีรภัทร ว่องไว", "ช่วงชั้นที่ 3", "7", "กองกลาง"),
            (1, 1, "ด.ช.ณัฐวุฒิ ป้องกัน", "ช่วงชั้นที่ 3", "1", "ผู้รักษาประตู"),
            (2, 1, "ด.ช.ศุภชัย ยิงไกล", "ช่วงชั้นที่ 3", "9", "กองหน้า"),
            (2, 1, "ด.ช.ปิยวัฒน์ แข็งแกร่ง", "ช่วงชั้นที่ 3", "4", "กองหลัง"),
            (3, 1, "ด.ช.ธนดล รวดเร็ว", "ช่วงชั้นที่ 3", "11", "ปีกขวา"),
            (5, 2, "น.ส.พิมพ์ชนก ตบหนัก", "ช่วงชั้นที่ 3", "8", "หัวเสา"),
            (6, 2, "น.ส.กัญญาภัทร รับเหนียว", "ช่วงชั้นที่ 3", "2", "ตัวรับอิสระ"),
        ]
        cur.executemany(
            "INSERT INTO athletes (school_id, sport_id, full_name, grade, jersey_no, position) VALUES (?, ?, ?, ?, ?, ?)",
            athletes_seed,
        )

        # Matches: Group A (Schools 1, 2, 3), Group B (Schools 4, 5, 6) + Crossover Semifinals + Final
        matches_seed = [
            # Day 1 - 2026-12-01
            (1, "2026-12-01", "09:00", "สนามฟุตบอล 1", "สาย A", 1, 2, "", "", 3, 1, "จบครึ่งหลัง (40')", "น.12 ก้องภพ ยิงนำ", "FINISHED", 1, 1),
            (1, "2026-12-01", "10:30", "สนามฟุตบอล 1", "สาย B", 4, 5, "", "", 2, 2, "จบการแข่งขัน", "เสมอกันอย่างสูสี", "FINISHED", None, 1),
            (2, "2026-12-01", "13:00", "โรงยิมเนเซียม A", "สาย A", 1, 3, "", "", 2, 1, "เซ็ต 3 (12-10)", "กำลังแข่งขันเซ็ตตัดสิน", "LIVE", None, 2),
            (3, "2026-12-01", "14:30", "สนามบาสเกตบอล 1", "สาย B", 4, 6, "", "", 48, 42, "Q3 - 04:20", "เกมบุกเร็วทั้งสองทีม", "LIVE", None, 3),
            # Day 2 - 2026-12-02
            (1, "2026-12-02", "09:00", "สนามฟุตบอล 1", "สาย A", 2, 3, "", "", 0, 0, "", "", "UPCOMING", None, 1),
            (1, "2026-12-02", "10:30", "สนามฟุตบอล 1", "สาย B", 5, 6, "", "", 0, 0, "", "", "UPCOMING", None, 1),
            (1, "2026-12-02", "14:00", "สนามฟุตบอล 1", "สาย A", 1, 3, "", "", 0, 0, "", "", "UPCOMING", None, 1),
            (1, "2026-12-02", "15:30", "สนามฟุตบอล 1", "สาย B", 4, 6, "", "", 0, 0, "", "", "UPCOMING", None, 1),
            # Day 3 - 2026-12-03 (Crossover Knockout)
            (1, "2026-12-03", "09:30", "สนามฟุตบอล 1", "รอบรองชนะเลิศ (ไขว้สาย)", None, None, "ที่ 1 สาย A", "ที่ 2 สาย B", 0, 0, "", "ไขว้สาย A1 พบ B2", "UPCOMING", None, 1),
            (1, "2026-12-03", "11:00", "สนามฟุตบอล 1", "รอบรองชนะเลิศ (ไขว้สาย)", None, None, "ที่ 1 สาย B", "ที่ 2 สาย A", 0, 0, "", "ไขว้สาย B1 พบ A2", "UPCOMING", None, 1),
            (1, "2026-12-03", "15:00", "สนามฟุตบอล 1", "รอบชิงชนะเลิศ", None, None, "ผู้ชนะคู่รองฯ 1", "ผู้ชนะคู่รองฯ 2", 0, 0, "", "ชิงถ้วยพระราชทาน", "UPCOMING", None, 1),
        ]
        cur.executemany(
            """
            INSERT INTO matches (
                sport_id, match_date, match_time, venue, stage,
                school_a_id, school_b_id, placeholder_a, placeholder_b,
                score_a, score_b, period_info, notes, status, winner_school_id, referee_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            matches_seed,
        )

    conn.commit()
    conn.close()


def row_to_dict(row):
    return dict(row) if row is not None else None


def compute_standings(conn, sport_id=1):
    """Compute group stage standings for สาย A and สาย B for a given sport."""
    rows = conn.execute(
        """
        SELECT m.*, sa.short_name as school_a_name, sb.short_name as school_b_name
        FROM matches m
        LEFT JOIN schools sa ON m.school_a_id = sa.id
        LEFT JOIN schools sb ON m.school_b_id = sb.id
        WHERE m.sport_id = ? AND m.stage LIKE 'สาย %' AND m.school_a_id IS NOT NULL AND m.school_b_id IS NOT NULL
        """,
        (sport_id,),
    ).fetchall()

    groups = {}
    for r in rows:
        stage = r["stage"]
        if stage not in groups:
            groups[stage] = {}
        for sid, sname in [(r["school_a_id"], r["school_a_name"]), (r["school_b_id"], r["school_b_name"])]:
            if sid not in groups[stage]:
                groups[stage][sid] = {
                    "school_id": sid,
                    "school_name": sname,
                    "played": 0,
                    "won": 0,
                    "drawn": 0,
                    "lost": 0,
                    "gf": 0,
                    "ga": 0,
                    "gd": 0,
                    "points": 0,
                }

        if r["status"] == "FINISHED":
            a = groups[stage][r["school_a_id"]]
            b = groups[stage][r["school_b_id"]]
            sa, sb = r["score_a"], r["score_b"]
            a["played"] += 1
            b["played"] += 1
            a["gf"] += sa
            a["ga"] += sb
            b["gf"] += sb
            b["ga"] += sa
            a["gd"] = a["gf"] - a["ga"]
            b["gd"] = b["gf"] - b["ga"]
            if sa > sb:
                a["won"] += 1
                a["points"] += 3
                b["lost"] += 1
            elif sb > sa:
                b["won"] += 1
                b["points"] += 3
                a["lost"] += 1
            else:
                a["drawn"] += 1
                b["drawn"] += 1
                a["points"] += 1
                b["points"] += 1

    result = {}
    for stage, teams in sorted(groups.items()):
        result[stage] = sorted(
            teams.values(),
            key=lambda x: (x["points"], x["gd"], x["gf"]),
            reverse=True,
        )
    return result


class SportsHandler(BaseHTTPRequestHandler):
    def _send_json(self, data, status=200):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        length = int(self.headers.get("Content-Length", 0))
        if length == 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def log_message(self, format, *args):
        pass  # Keep console clean

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if path.startswith("/api/"):
            self.handle_api_get(path, qs)
            return

        # Serve static files
        if path == "/" or path == "":
            path = "/index.html"
        file_path = os.path.normpath(os.path.join(STATIC_DIR, path.lstrip("/")))
        if not file_path.startswith(STATIC_DIR) or not os.path.isfile(file_path):
            self.send_error(404, "Not Found")
            return

        mime, _ = mimetypes.guess_type(file_path)
        with open(file_path, "rb") as f:
            content = f.read()
        self.send_response(200)
        self.send_header("Content-Type", f"{mime or 'application/octet-stream'}; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def do_POST(self):
        parsed = urlparse(self.path)
        self.handle_api_post(parsed.path)

    def do_PUT(self):
        parsed = urlparse(self.path)
        self.handle_api_put(parsed.path)

    def do_DELETE(self):
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        self.handle_api_delete(parsed.path, qs)

    def handle_api_get(self, path, qs):
        conn = get_db()
        try:
            if path == "/api/public/overview":
                sports = [row_to_dict(r) for r in conn.execute("SELECT * FROM sports ORDER BY id")]
                schools = [
                    {
                        "id": r["id"],
                        "name": r["name"],
                        "short_name": r["short_name"],
                        "coordinator": r["coordinator"],
                        "phone": r["phone"],
                    }
                    for r in conn.execute("SELECT id, name, short_name, coordinator, phone FROM schools ORDER BY id")
                ]
                matches = [
                    row_to_dict(r)
                    for r in conn.execute(
                        """
                        SELECT m.*,
                               sp.name as sport_name, sp.category as sport_category, sp.icon as sport_icon, sp.score_unit,
                               sa.name as school_a_full, sa.short_name as school_a_name,
                               sb.name as school_b_full, sb.short_name as school_b_name,
                               rf.name as referee_name,
                               arf.name as active_referee_name
                        FROM matches m
                        JOIN sports sp ON m.sport_id = sp.id
                        LEFT JOIN schools sa ON m.school_a_id = sa.id
                        LEFT JOIN schools sb ON m.school_b_id = sb.id
                        LEFT JOIN referees rf ON m.referee_id = rf.id
                        LEFT JOIN referees arf ON m.active_referee_id = arf.id
                        ORDER BY m.match_date ASC, m.match_time ASC, m.id ASC
                        """
                    )
                ]
                sport_id = int(qs.get("sport_id", [1])[0])
                standings = compute_standings(conn, sport_id)

                # Detect athletes who are registered in another sport that is currently LIVE
                live_rows = conn.execute(
                    """
                    SELECT m.id as match_id, m.sport_id, m.venue, m.school_a_id, m.school_b_id,
                           sp.name as sport_name, sp.icon as sport_icon
                    FROM matches m
                    JOIN sports sp ON m.sport_id = sp.id
                    WHERE m.status = 'LIVE'
                    """
                ).fetchall()
                all_ath = conn.execute(
                    """
                    SELECT a.school_id, a.sport_id, a.full_name, sc.short_name as school_name
                    FROM athletes a
                    JOIN schools sc ON a.school_id = sc.id
                    """
                ).fetchall()

                # Map (school_id, full_name) -> list of live matches they are registered for
                live_by_athlete = {}
                for a in all_ath:
                    key = (a["school_id"], a["full_name"].strip())
                    for lr in live_rows:
                        if lr["sport_id"] == a["sport_id"] and a["school_id"] in (lr["school_a_id"], lr["school_b_id"]):
                            live_by_athlete.setdefault(key, []).append({
                                "match_id": lr["match_id"],
                                "sport_id": lr["sport_id"],
                                "sport_name": lr["sport_name"],
                                "sport_icon": lr["sport_icon"],
                                "venue": lr["venue"],
                                "school_name": a["school_name"],
                            })

                # Attach conflicts to each UPCOMING or LIVE match
                for m in matches:
                    conflicts = []
                    if m["status"] in ("UPCOMING", "LIVE"):
                        for a in all_ath:
                            if a["sport_id"] == m["sport_id"] and a["school_id"] in (m["school_a_id"], m["school_b_id"]):
                                key = (a["school_id"], a["full_name"].strip())
                                for lm in live_by_athlete.get(key, []):
                                    if lm["match_id"] != m["id"]:
                                        conflicts.append(
                                            f"{a['full_name']} ({lm['school_name']}) กำลังแข่ง {lm['sport_icon']} {lm['sport_name']} ({lm['venue']})"
                                        )
                    m["conflicts"] = list(dict.fromkeys(conflicts))

                cfg_row = conn.execute("SELECT value FROM settings WHERE key = 'cert_config'").fetchone()
                cert_config = json.loads(cfg_row["value"]) if cfg_row else {}
                coordinators = [row_to_dict(r) for r in conn.execute("SELECT * FROM coordinators ORDER BY id")]

                self._send_json({
                    "sports": sports,
                    "schools": schools,
                    "matches": matches,
                    "standings": standings,
                    "cert_config": cert_config,
                    "coordinators": coordinators,
                })
                return

            if path == "/api/school/athletes":
                code = (qs.get("code", [""])[0] or "").strip().upper()
                school = conn.execute("SELECT * FROM schools WHERE UPPER(access_code) = ?", (code,)).fetchone()
                if not school:
                    self._send_json({"error": "รหัสโรงเรียนไม่ถูกต้อง"}, 401)
                    return
                athletes = [
                    row_to_dict(r)
                    for r in conn.execute(
                        """
                        SELECT a.*, sp.name as sport_name, sp.category as sport_category, sp.icon as sport_icon
                        FROM athletes a
                        JOIN sports sp ON a.sport_id = sp.id
                        WHERE a.school_id = ?
                        ORDER BY a.sport_id, a.id DESC
                        """,
                        (school["id"],),
                    )
                ]
                live_school_matches = conn.execute(
                    """
                    SELECT m.sport_id, m.venue, sp.name as sport_name, sp.icon as sport_icon
                    FROM matches m
                    JOIN sports sp ON m.sport_id = sp.id
                    WHERE m.status = 'LIVE' AND (m.school_a_id = ? OR m.school_b_id = ?)
                    """,
                    (school["id"], school["id"]),
                ).fetchall()
                ath_sports_by_name = {}
                for a in athletes:
                    ath_sports_by_name.setdefault(a["full_name"].strip(), set()).add(a["sport_id"])
                for a in athletes:
                    name_key = a["full_name"].strip()
                    reg_sports = ath_sports_by_name.get(name_key, set())
                    active_now = [
                        f"{lm['sport_icon']} {lm['sport_name']} ({lm['venue']})"
                        for lm in live_school_matches
                        if lm["sport_id"] in reg_sports
                    ]
                    a["live_now"] = active_now
                    a["multi_sport_count"] = len(reg_sports)
                self._send_json({
                    "school": {
                        "id": school["id"],
                        "name": school["name"],
                        "short_name": school["short_name"],
                        "coordinator": school["coordinator"],
                    },
                    "athletes": athletes,
                })
                return

            if path == "/api/referees":
                refs = [
                    {"id": r["id"], "name": r["name"], "specialty": r["specialty"]}
                    for r in conn.execute("SELECT id, name, specialty FROM referees ORDER BY id")
                ]
                self._send_json({"referees": refs})
                return

            if path == "/api/admin/data":
                pwd = self.headers.get("X-Admin-Password", "")
                if pwd != ADMIN_PASSWORD:
                    self._send_json({"error": "Unauthorized"}, 401)
                    return
                schools = [row_to_dict(r) for r in conn.execute("SELECT * FROM schools ORDER BY id")]
                sports = [row_to_dict(r) for r in conn.execute("SELECT * FROM sports ORDER BY id")]
                referees = [row_to_dict(r) for r in conn.execute("SELECT * FROM referees ORDER BY id")]
                athletes = [
                    row_to_dict(r)
                    for r in conn.execute(
                        """
                        SELECT a.*, sc.short_name as school_name, sp.name as sport_name, sp.category as sport_category
                        FROM athletes a
                        JOIN schools sc ON a.school_id = sc.id
                        JOIN sports sp ON a.sport_id = sp.id
                        ORDER BY sc.id, sp.id, a.id
                        """
                    )
                ]
                self._send_json({
                    "schools": schools,
                    "sports": sports,
                    "referees": referees,
                    "athletes": athletes,
                })
                return

            self._send_json({"error": "Not found"}, 404)
        finally:
            conn.close()

    def handle_api_post(self, path):
        conn = get_db()
        try:
            data = self._read_json()

            if path == "/api/school/login":
                school_id = data.get("school_id")
                code = (data.get("code") or "").strip().upper()
                if school_id:
                    school = conn.execute(
                        "SELECT * FROM schools WHERE id = ? AND UPPER(access_code) = ?",
                        (int(school_id), code),
                    ).fetchone()
                else:
                    school = conn.execute("SELECT * FROM schools WHERE UPPER(access_code) = ?", (code,)).fetchone()
                if not school:
                    self._send_json({"error": "ชื่อโรงเรียนหรือรหัสผ่านไม่ถูกต้อง"}, 401)
                    return
                self._send_json({
                    "school": {
                        "id": school["id"],
                        "name": school["name"],
                        "short_name": school["short_name"],
                        "access_code": school["access_code"],
                    }
                })
                return

            if path == "/api/school/athletes":
                code = (data.get("code") or "").strip().upper()
                school = conn.execute("SELECT * FROM schools WHERE UPPER(access_code) = ?", (code,)).fetchone()
                if not school:
                    self._send_json({"error": "รหัสโรงเรียนไม่ถูกต้อง ไม่มีสิทธิ์เพิ่มข้อมูล"}, 401)
                    return
                full_name = (data.get("full_name") or "").strip()
                sport_id = data.get("sport_id")
                grade = (data.get("grade") or "").strip()
                jersey_no = (data.get("jersey_no") or "").strip()
                position = (data.get("position") or "").strip()
                if not full_name or not sport_id or not grade:
                    self._send_json({"error": "กรุณากรอกชื่อ-นามสกุล, ชนิดกีฬา และระดับชั้นให้ครบถ้วน"}, 400)
                    return
                cur = conn.execute(
                    "INSERT INTO athletes (school_id, sport_id, full_name, grade, jersey_no, position) VALUES (?, ?, ?, ?, ?, ?)",
                    (school["id"], int(sport_id), full_name, grade, jersey_no, position),
                )
                conn.commit()
                self._send_json({"id": cur.lastrowid, "message": "เพิ่มรายชื่อนักกีฬาเรียบร้อย"}, 201)
                return

            if path == "/api/school/athletes/bulk":
                code = (data.get("code") or "").strip().upper()
                school = conn.execute("SELECT * FROM schools WHERE UPPER(access_code) = ?", (code,)).fetchone()
                if not school:
                    self._send_json({"error": "รหัสโรงเรียนไม่ถูกต้อง ไม่มีสิทธิ์เพิ่มข้อมูล"}, 401)
                    return
                sport_id = data.get("sport_id")
                items = data.get("athletes") or []
                if not sport_id or not isinstance(items, list) or len(items) == 0:
                    self._send_json({"error": "กรุณาเลือกชนิดกีฬาและมีรายชื่ออย่างน้อย 1 คน"}, 400)
                    return
                rows_to_insert = []
                for it in items:
                    fn = (it.get("full_name") or "").strip()
                    gr = (it.get("grade") or "").strip() or "ช่วงชั้นที่ 2"
                    jn = (it.get("jersey_no") or "").strip()
                    pos = (it.get("position") or "").strip()
                    if fn:
                        rows_to_insert.append((school["id"], int(sport_id), fn, gr, jn, pos))
                if not rows_to_insert:
                    self._send_json({"error": "ไม่พบรายชื่อที่ถูกต้อง"}, 400)
                    return
                conn.executemany(
                    "INSERT INTO athletes (school_id, sport_id, full_name, grade, jersey_no, position) VALUES (?, ?, ?, ?, ?, ?)",
                    rows_to_insert,
                )
                conn.commit()
                self._send_json({"inserted": len(rows_to_insert)}, 201)
                return

            if path == "/api/referee/login":
                ref_id = data.get("referee_id")
                pin = (data.get("pin") or "").strip()
                ref = conn.execute("SELECT * FROM referees WHERE id = ? AND pin = ?", (ref_id, pin)).fetchone()
                if not ref:
                    self._send_json({"error": "รหัส PIN กรรมการไม่ถูกต้อง"}, 401)
                    return
                self._send_json({"referee": {"id": ref["id"], "name": ref["name"], "specialty": ref["specialty"]}})
                return

            if path == "/api/referee/takeover":
                ref_id = int(data.get("referee_id"))
                pin = (data.get("pin") or "").strip()
                ref = conn.execute("SELECT * FROM referees WHERE id = ? AND pin = ?", (ref_id, pin)).fetchone()
                if not ref:
                    self._send_json({"error": "ไม่มีสิทธิ์รับช่วงต่อ (PIN ไม่ถูกต้อง)"}, 401)
                    return

                match_id = int(data.get("match_id"))
                match = conn.execute("SELECT * FROM matches WHERE id = ?", (match_id,)).fetchone()
                if not match:
                    self._send_json({"error": "ไม่พบคู่แข่งขัน"}, 404)
                    return

                conn.execute(
                    "UPDATE matches SET active_referee_id = ?, referee_id = ? WHERE id = ?",
                    (ref_id, ref_id, match_id),
                )
                conn.commit()
                self._send_json({"ok": True})
                return

            if path == "/api/referee/score":
                ref_id = int(data.get("referee_id"))
                pin = (data.get("pin") or "").strip()
                ref = conn.execute("SELECT * FROM referees WHERE id = ? AND pin = ?", (ref_id, pin)).fetchone()
                if not ref:
                    self._send_json({"error": "ไม่มีสิทธิ์บันทึกคะแนน (PIN ไม่ถูกต้อง)"}, 401)
                    return

                match_id = int(data.get("match_id"))
                score_a = int(data.get("score_a", 0))
                score_b = int(data.get("score_b", 0))
                status = data.get("status", "LIVE")
                period_info = (data.get("period_info") or "").strip()
                notes = (data.get("notes") or "").strip()
                takeover = bool(data.get("takeover", False))

                match = conn.execute("SELECT * FROM matches WHERE id = ?", (match_id,)).fetchone()
                if not match:
                    self._send_json({"error": "ไม่พบคู่แข่งขัน"}, 404)
                    return

                if (
                    match["status"] == "LIVE"
                    and match["active_referee_id"] is not None
                    and int(match["active_referee_id"]) != ref_id
                    and not takeover
                ):
                    active_ref = conn.execute(
                        "SELECT name FROM referees WHERE id = ?", (match["active_referee_id"],)
                    ).fetchone()
                    active_name = active_ref["name"] if active_ref else "กรรมการท่านอื่น"
                    self._send_json(
                        {"error": f"คู่นี้กำลังถูกตัดสินโดย {active_name} กรุณากดยืนยันรับช่วงต่อ (Takeover)"},
                        409,
                    )
                    return

                winner_id = None
                active_ref_id = match["active_referee_id"]
                assigned_ref_id = match["referee_id"]

                if status == "LIVE":
                    active_ref_id = ref_id
                    if assigned_ref_id is None or takeover:
                        assigned_ref_id = ref_id
                elif status == "FINISHED":
                    active_ref_id = None
                    assigned_ref_id = ref_id
                    if score_a > score_b:
                        winner_id = match["school_a_id"]
                    elif score_b > score_a:
                        winner_id = match["school_b_id"]
                    else:
                        req_winner = data.get("winner_school_id")
                        if req_winner is not None and str(req_winner).isdigit():
                            req_winner_id = int(req_winner)
                            if req_winner_id in (match["school_a_id"], match["school_b_id"]):
                                winner_id = req_winner_id
                elif status == "UPCOMING":
                    score_a = 0
                    score_b = 0
                    period_info = ""
                    notes = ""
                    winner_id = None
                    active_ref_id = None

                conn.execute(
                    """
                    UPDATE matches
                    SET score_a = ?, score_b = ?, status = ?, period_info = ?, notes = ?,
                        winner_school_id = ?, active_referee_id = ?, referee_id = ?
                    WHERE id = ?
                    """,
                    (
                        score_a,
                        score_b,
                        status,
                        period_info,
                        notes,
                        winner_id,
                        active_ref_id,
                        assigned_ref_id,
                        match_id,
                    ),
                )
                conn.commit()
                self._send_json({"ok": True})
                return

            # Admin Endpoints
            if path.startswith("/api/admin/"):
                pwd = self.headers.get("X-Admin-Password", "")
                if path == "/api/admin/login":
                    if (data.get("password") or "") == ADMIN_PASSWORD:
                        self._send_json({"ok": True})
                    else:
                        self._send_json({"error": "รหัสผ่านแอดมินไม่ถูกต้อง"}, 401)
                    return

                if pwd != ADMIN_PASSWORD:
                    self._send_json({"error": "Unauthorized"}, 401)
                    return

                if path == "/api/admin/schools":
                    name = (data.get("name") or "").strip()
                    short_name = (data.get("short_name") or name).strip()
                    coordinator = (data.get("coordinator") or "").strip()
                    phone = (data.get("phone") or "").strip()
                    code = (data.get("access_code") or "").strip().upper() or generate_school_code()
                    if not name:
                        self._send_json({"error": "กรุณาระบุชื่อโรงเรียน"}, 400)
                        return
                    try:
                        conn.execute(
                            "INSERT INTO schools (name, short_name, access_code, coordinator, phone) VALUES (?, ?, ?, ?, ?)",
                            (name, short_name, code, coordinator, phone),
                        )
                        conn.commit()
                    except sqlite3.IntegrityError:
                        self._send_json({"error": "ชื่อโรงเรียนหรือรหัสนี้มีอยู่แล้ว"}, 400)
                        return
                    self._send_json({"ok": True, "access_code": code}, 201)
                    return

                if path == "/api/admin/schools/bulk":
                    items = data.get("schools") or []
                    if not isinstance(items, list) or len(items) == 0:
                        self._send_json({"error": "กรุณาระบุรายชื่อโรงเรียนอย่างน้อย 1 แห่ง"}, 400)
                        return
                    inserted = 0
                    skipped = 0
                    for it in items:
                        name = (it.get("name") or "").strip()
                        if not name:
                            continue
                        short_name = (it.get("short_name") or name).strip()
                        code = (it.get("access_code") or "").strip().upper() or generate_school_code()
                        coordinator = (it.get("coordinator") or "").strip()
                        phone = (it.get("phone") or "").strip()
                        try:
                            conn.execute(
                                "INSERT INTO schools (name, short_name, access_code, coordinator, phone) VALUES (?, ?, ?, ?, ?)",
                                (name, short_name, code, coordinator, phone),
                            )
                            inserted += 1
                        except sqlite3.IntegrityError:
                            skipped += 1
                    conn.commit()
                    self._send_json({"inserted": inserted, "skipped": skipped}, 201)
                    return

                if path == "/api/admin/sports":
                    name = (data.get("name") or "").strip()
                    category = (data.get("category") or "").strip()
                    score_unit = (data.get("score_unit") or "คะแนน").strip()
                    icon = (data.get("icon") or "🏆").strip()
                    if not name or not category:
                        self._send_json({"error": "กรุณาระบุชื่อกีฬาและรุ่น/ประเภท"}, 400)
                        return
                    conn.execute(
                        "INSERT INTO sports (name, category, score_unit, icon) VALUES (?, ?, ?, ?)",
                        (name, category, score_unit, icon),
                    )
                    conn.commit()
                    self._send_json({"ok": True}, 201)
                    return

                if path == "/api/admin/referees":
                    name = (data.get("name") or "").strip()
                    pin = (data.get("pin") or "").strip()
                    specialty = (data.get("specialty") or "ทั่วไป").strip()
                    if not name or not pin:
                        self._send_json({"error": "กรุณาระบุชื่อกรรมการและ PIN"}, 400)
                        return
                    conn.execute(
                        "INSERT INTO referees (name, pin, specialty) VALUES (?, ?, ?)",
                        (name, pin, specialty),
                    )
                    conn.commit()
                    self._send_json({"ok": True}, 201)
                    return

                if path == "/api/admin/referees/bulk":
                    items = data.get("referees") or []
                    if not isinstance(items, list) or len(items) == 0:
                        self._send_json({"error": "กรุณาระบุรายชื่อกรรมการอย่างน้อย 1 คน"}, 400)
                        return
                    rows = []
                    for it in items:
                        name = (it.get("name") or "").strip()
                        pin = (it.get("pin") or "").strip() or "1234"
                        specialty = (it.get("specialty") or "ทั่วไป").strip()
                        if name:
                            rows.append((name, pin, specialty))
                    if not rows:
                        self._send_json({"error": "ไม่พบรายชื่อกรรมการที่ถูกต้อง"}, 400)
                        return
                    conn.executemany(
                        "INSERT INTO referees (name, pin, specialty) VALUES (?, ?, ?)",
                        rows,
                    )
                    conn.commit()
                    self._send_json({"inserted": len(rows)}, 201)
                    return

                if path == "/api/admin/cert-config":
                    cfg_json = json.dumps({
                        "mode": data.get("mode", "DEFAULT"),
                        "bg_data": data.get("bg_data", ""),
                        "offset_y": int(data.get("offset_y", 0)),
                        "hide_header": bool(data.get("hide_header", False)),
                        "event_name": (data.get("event_name") or "").strip(),
                        "cert_date": (data.get("cert_date") or "").strip(),
                        "signer_name": (data.get("signer_name") or "").strip(),
                    }, ensure_ascii=False)
                    conn.execute(
                        "INSERT INTO settings (key, value) VALUES ('cert_config', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (cfg_json,),
                    )
                    conn.commit()
                    self._send_json({"ok": True})
                    return

                if path == "/api/admin/coordinators":
                    name = (data.get("name") or "").strip()
                    role_title = (data.get("role_title") or "").strip()
                    phone = (data.get("phone") or "").strip()
                    line_id = (data.get("line_id") or "").strip()
                    note = (data.get("note") or "").strip()
                    if not name or not phone:
                        self._send_json({"error": "กรุณาระบุชื่อผู้ประสานงานและเบอร์โทร"}, 400)
                        return
                    conn.execute(
                        "INSERT INTO coordinators (name, role_title, phone, line_id, note) VALUES (?, ?, ?, ?, ?)",
                        (name, role_title, phone, line_id, note),
                    )
                    conn.commit()
                    self._send_json({"ok": True}, 201)
                    return

                if path == "/api/admin/matches/unlock":
                    match_id = int(data.get("match_id"))
                    conn.execute("UPDATE matches SET active_referee_id = NULL WHERE id = ?", (match_id,))
                    conn.commit()
                    self._send_json({"ok": True})
                    return

                if path == "/api/admin/matches":
                    sport_id = int(data.get("sport_id"))
                    match_date = data.get("match_date")
                    match_time = data.get("match_time")
                    venue = (data.get("venue") or "").strip()
                    stage = (data.get("stage") or "สาย A").strip()
                    school_a_id = data.get("school_a_id") or None
                    school_b_id = data.get("school_b_id") or None
                    placeholder_a = (data.get("placeholder_a") or "").strip()
                    placeholder_b = (data.get("placeholder_b") or "").strip()
                    referee_id = data.get("referee_id") or None

                    conn.execute(
                        """
                        INSERT INTO matches (
                            sport_id, match_date, match_time, venue, stage,
                            school_a_id, school_b_id, placeholder_a, placeholder_b, referee_id
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            sport_id, match_date, match_time, venue, stage,
                            int(school_a_id) if school_a_id else None,
                            int(school_b_id) if school_b_id else None,
                            placeholder_a, placeholder_b,
                            int(referee_id) if referee_id else None,
                        ),
                    )
                    conn.commit()
                    self._send_json({"ok": True}, 201)
                    return

            self._send_json({"error": "Not found"}, 404)
        finally:
            conn.close()

    def handle_api_delete(self, path, qs):
        conn = get_db()
        try:
            # School deletes ONLY its own athlete
            if path.startswith("/api/school/athletes/"):
                athlete_id = int(path.split("/")[-1])
                code = (qs.get("code", [""])[0] or "").strip().upper()
                school = conn.execute("SELECT id FROM schools WHERE UPPER(access_code) = ?", (code,)).fetchone()
                if not school:
                    self._send_json({"error": "รหัสโรงเรียนไม่ถูกต้อง"}, 401)
                    return
                athlete = conn.execute("SELECT school_id FROM athletes WHERE id = ?", (athlete_id,)).fetchone()
                if not athlete:
                    self._send_json({"error": "ไม่พบข้อมูลนักกีฬา"}, 404)
                    return
                if athlete["school_id"] != school["id"]:
                    self._send_json({"error": "ไม่อนุญาตให้ลบนักกีฬาของโรงเรียนอื่น!"}, 403)
                    return
                conn.execute("DELETE FROM athletes WHERE id = ? AND school_id = ?", (athlete_id, school["id"]))
                conn.commit()
                self._send_json({"ok": True})
                return

                self._send_json({"ok": True})
                return

            if path.startswith("/api/admin/"):
                pwd = self.headers.get("X-Admin-Password", "")
                if pwd != ADMIN_PASSWORD:
                    self._send_json({"error": "Unauthorized"}, 401)
                    return
                parts = path.strip("/").split("/")
                if len(parts) == 4:
                    resource, item_id = parts[2], int(parts[3])
                    table_map = {
                        "schools": "schools",
                        "sports": "sports",
                        "referees": "referees",
                        "matches": "matches",
                        "athletes": "athletes",
                        "coordinators": "coordinators",
                    }
                    if resource in table_map:
                        conn.execute(f"DELETE FROM {table_map[resource]} WHERE id = ?", (item_id,))
                        conn.commit()
                        self._send_json({"ok": True})
                        return

            self._send_json({"error": "Not found"}, 404)
        finally:
            conn.close()

    def handle_api_put(self, path):
        conn = get_db()
        try:
            pwd = self.headers.get("X-Admin-Password", "")
            if pwd != ADMIN_PASSWORD:
                self._send_json({"error": "Unauthorized"}, 401)
                return

            if path.startswith("/api/admin/referees/"):
                ref_id = int(path.split("/")[-1])
                data = self._read_json()
                name = (data.get("name") or "").strip()
                pin = (data.get("pin") or "").strip()
                specialty = (data.get("specialty") or "ทั่วไป").strip()
                if not name:
                    self._send_json({"error": "กรุณาระบุชื่อกรรมการ"}, 400)
                    return
                if pin:
                    conn.execute(
                        "UPDATE referees SET name = ?, pin = ?, specialty = ? WHERE id = ?",
                        (name, pin, specialty, ref_id),
                    )
                else:
                    conn.execute(
                        "UPDATE referees SET name = ?, specialty = ? WHERE id = ?",
                        (name, specialty, ref_id),
                    )
                conn.commit()
                self._send_json({"ok": True})
                return

            if path.startswith("/api/admin/schools/"):
                school_id = int(path.split("/")[-1])
                data = self._read_json()
                name = (data.get("name") or "").strip()
                short_name = (data.get("short_name") or name).strip()
                coordinator = (data.get("coordinator") or "").strip()
                phone = (data.get("phone") or "").strip()
                access_code = (data.get("access_code") or "").strip().upper()
                if not name:
                    self._send_json({"error": "กรุณาระบุชื่อโรงเรียน"}, 400)
                    return
                try:
                    if access_code:
                        conn.execute(
                            "UPDATE schools SET name = ?, short_name = ?, access_code = ?, coordinator = ?, phone = ? WHERE id = ?",
                            (name, short_name, access_code, coordinator, phone, school_id),
                        )
                    else:
                        conn.execute(
                            "UPDATE schools SET name = ?, short_name = ?, coordinator = ?, phone = ? WHERE id = ?",
                            (name, short_name, coordinator, phone, school_id),
                        )
                    conn.commit()
                except sqlite3.IntegrityError:
                    self._send_json({"error": "ชื่อโรงเรียนหรือรหัสนี้ซ้ำกับโรงเรียนอื่น"}, 400)
                    return
                self._send_json({"ok": True})
                return

            if path.startswith("/api/admin/matches/"):
                match_id = int(path.split("/")[-1])
                data = self._read_json()
                sport_id = int(data.get("sport_id"))
                match_date = data.get("match_date")
                match_time = data.get("match_time")
                venue = (data.get("venue") or "").strip()
                stage = (data.get("stage") or "สาย A").strip()
                school_a_id = data.get("school_a_id") or None
                school_b_id = data.get("school_b_id") or None
                referee_id = data.get("referee_id") or None
                conn.execute(
                    """
                    UPDATE matches
                    SET sport_id = ?, match_date = ?, match_time = ?, venue = ?, stage = ?,
                        school_a_id = ?, school_b_id = ?, referee_id = ?
                    WHERE id = ?
                    """,
                    (
                        sport_id,
                        match_date,
                        match_time,
                        venue,
                        stage,
                        int(school_a_id) if school_a_id else None,
                        int(school_b_id) if school_b_id else None,
                        int(referee_id) if referee_id else None,
                        match_id,
                    ),
                )
                conn.commit()
                self._send_json({"ok": True})
                return

            if path.startswith("/api/admin/coordinators/"):
                coord_id = int(path.split("/")[-1])
                data = self._read_json()
                name = (data.get("name") or "").strip()
                role_title = (data.get("role_title") or "").strip()
                phone = (data.get("phone") or "").strip()
                line_id = (data.get("line_id") or "").strip()
                note = (data.get("note") or "").strip()
                if not name or not phone:
                    self._send_json({"error": "กรุณาระบุชื่อและเบอร์โทร"}, 400)
                    return
                conn.execute(
                    "UPDATE coordinators SET name = ?, role_title = ?, phone = ?, line_id = ?, note = ? WHERE id = ?",
                    (name, role_title, phone, line_id, note, coord_id),
                )
                conn.commit()
                self._send_json({"ok": True})
                return

            self._send_json({"error": "Not found"}, 404)
        finally:
            conn.close()


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True


if __name__ == "__main__":
    os.makedirs(STATIC_DIR, exist_ok=True)
    db_dir = os.path.dirname(os.path.abspath(DB_PATH))
    if db_dir:
        os.makedirs(db_dir, exist_ok=True)
    init_db()
    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", 8080))
    server = ReusableThreadingHTTPServer((host, port), SportsHandler)
    print(f"Sports Tournament Server running at http://{host}:{port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    server.server_close()
