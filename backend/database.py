"""
database.py - Module quản lý cơ sở dữ liệu kép (Dual-Engine: PostgreSQL Cloud / SQLite Local).
Tự động kết nối PostgreSQL qua DATABASE_URL khi chạy trên Render/Cloud để giữ dữ liệu vĩnh viễn
mỗi khi deploy/push GitHub, và tự động dùng SQLite cục bộ khi chạy máy cá nhân.
"""

import sqlite3
import json
import os
import re
from datetime import datetime, timedelta
from decimal import Decimal

try:
    import psycopg2
    import psycopg2.extras
    from psycopg2 import pool as pg_pool
    HAS_PSYCOPG2 = True
except ImportError:
    psycopg2 = None
    pg_pool = None
    HAS_PSYCOPG2 = False

DB_PATH = os.environ.get("SQLITE_DB_PATH", "").strip() or os.path.join(os.path.dirname(__file__), "hsg_python.db")

_SERIAL_TABLES = {
    "submissions",
    "users",
    "classes",
    "class_members",
    "class_assignments",
    "assignment_submissions",
    "class_exams",
    "exam_attempts",
    "exam_violations",
    "exam_ai_reviews",
    "exam_late_permissions",
}

_PG_POOL = None


def _get_database_url() -> str:
    url = (os.environ.get("DATABASE_URL") or os.environ.get("POSTGRES_URL") or "").strip()
    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://"):]
    if url.startswith("postgresql://") and "sslmode=" not in url and "localhost" not in url and "127.0.0.1" not in url:
        sep = "&" if "?" in url else "?"
        url = f"{url}{sep}sslmode=require"
    return url


def is_postgres() -> bool:
    return bool(_get_database_url())


def get_db_engine_info() -> dict:
    """Trả về thông tin loại CSDL đang sử dụng (tuyệt đối không lộ chuỗi kết nối bí mật)."""
    if is_postgres():
        return {"engine": "postgresql", "persistent": True}
    return {"engine": "sqlite", "persistent": False}


def _translate_sql_for_postgres(sql: str, has_params: bool = False) -> str:
    """Chuyển đổi '?' sang '%s' an toàn và escape '%' thành '%%' khi có params (tránh lỗi psycopg2 LIKE '%')."""
    out = []
    in_single = False
    i = 0
    n = len(sql)
    while i < n:
        ch = sql[i]
        if ch == "'":
            out.append(ch)
            if in_single and i + 1 < n and sql[i + 1] == "'":
                out.append("'")
                i += 2
                continue
            in_single = not in_single
        elif ch == "?" and not in_single:
            out.append("%s")
        elif ch == "%" and has_params:
            out.append("%%")
        else:
            out.append(ch)
        i += 1
    return "".join(out)


def _normalize_pg_row(row):
    if row is None:
        return None
    normalized = {}
    for k, v in dict(row).items():
        if isinstance(v, datetime):
            normalized[k] = v.isoformat(sep=" ")
        elif isinstance(v, Decimal):
            normalized[k] = float(v)
        else:
            normalized[k] = v
    return normalized


class PostgresCursorWrapper:
    """Bọc psycopg2 RealDictCursor để giữ giao diện giống hệt sqlite3.Cursor (row[col], dict(row), lastrowid)."""

    def __init__(self, raw_cursor):
        self._cur = raw_cursor
        self.lastrowid = None

    @property
    def rowcount(self):
        return self._cur.rowcount

    def execute(self, sql: str, params=()):
        has_params = bool(params)
        pg_sql = _translate_sql_for_postgres(sql, has_params=has_params).strip()
        need_returning = False
        if re.match(r"^INSERT\s+INTO\s+(\w+)", pg_sql, flags=re.IGNORECASE):
            tbl = re.match(r"^INSERT\s+INTO\s+(\w+)", pg_sql, flags=re.IGNORECASE).group(1).lower()
            if tbl in _SERIAL_TABLES and "RETURNING" not in pg_sql.upper():
                pg_sql = pg_sql.rstrip(";") + " RETURNING id"
                need_returning = True

        if has_params:
            self._cur.execute(pg_sql, params)
        else:
            self._cur.execute(pg_sql)
        if need_returning:
            row = self._cur.fetchone()
            self.lastrowid = row["id"] if row else None
        return self

    def fetchone(self):
        return _normalize_pg_row(self._cur.fetchone())

    def fetchall(self):
        return [_normalize_pg_row(r) for r in self._cur.fetchall()]

    def close(self):
        self._cur.close()


class PostgresConnectionWrapper:
    """Bọc psycopg2 connection với close() trả về pool an toàn."""

    def __init__(self, pool_obj, raw_conn):
        self._pool = pool_obj
        self._conn = raw_conn
        self._closed = False

    def cursor(self):
        raw_cur = self._conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor)
        return PostgresCursorWrapper(raw_cur)

    def execute(self, sql: str, params=()):
        cur = self.cursor()
        cur.execute(sql, params)
        return cur

    def commit(self):
        self._conn.commit()

    def rollback(self):
        self._conn.rollback()

    def close(self):
        if self._closed:
            return
        self._closed = True
        try:
            if self._conn.closed:
                self._pool.putconn(self._conn, close=True)
            else:
                self._conn.rollback()
                self._pool.putconn(self._conn)
        except Exception:
            try:
                self._conn.close()
            except Exception:
                pass


def _get_pg_pool():
    global _PG_POOL
    if _PG_POOL is None:
        if not HAS_PSYCOPG2:
            raise RuntimeError("Đã cấu hình DATABASE_URL nhưng thiếu thư viện psycopg2-binary.")
        db_url = _get_database_url()
        _PG_POOL = pg_pool.ThreadedConnectionPool(minconn=1, maxconn=10, dsn=db_url)
    return _PG_POOL


def get_connection():
    """Tạo kết nối tự động tới PostgreSQL (nếu có DATABASE_URL) hoặc SQLite cục bộ."""
    if is_postgres():
        pool_obj = _get_pg_pool()
        raw_conn = pool_obj.getconn()
        # Kiểm tra kết nối còn sống (tránh lỗi SSL EOF khi Neon/Supabase tự ngủ)
        try:
            with raw_conn.cursor() as ping_cur:
                ping_cur.execute("SELECT 1")
            raw_conn.rollback()
        except Exception:
            try:
                pool_obj.putconn(raw_conn, close=True)
            except Exception:
                pass
            raw_conn = pool_obj.getconn()
        return PostgresConnectionWrapper(pool_obj, raw_conn)

    conn = sqlite3.connect(DB_PATH, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    return conn


def _init_db_postgres(conn):
    cursor = conn.cursor()
    ddl_statements = [
        """CREATE TABLE IF NOT EXISTS submissions (
            id SERIAL PRIMARY KEY,
            problem_id TEXT NOT NULL,
            stage_id TEXT NOT NULL,
            code TEXT NOT NULL,
            score INTEGER DEFAULT 0,
            total_tests INTEGER DEFAULT 10,
            status TEXT DEFAULT 'pending',
            results_json TEXT,
            ai_feedback TEXT,
            user_id INTEGER DEFAULT NULL,
            user_name TEXT DEFAULT NULL,
            submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""",
        """CREATE TABLE IF NOT EXISTS progress (
            problem_id TEXT PRIMARY KEY,
            stage_id TEXT NOT NULL,
            completed INTEGER DEFAULT 0,
            best_score INTEGER DEFAULT 0,
            attempts INTEGER DEFAULT 0,
            last_code TEXT,
            completed_at TIMESTAMP
        )""",
        """CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )""",
        """CREATE TABLE IF NOT EXISTS sample_code (
            problem_id TEXT PRIMARY KEY,
            code TEXT NOT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""",
        """CREATE TABLE IF NOT EXISTS ai_response_cache (
            cache_key TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            provider TEXT DEFAULT '',
            response TEXT NOT NULL,
            hit_count INTEGER DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            last_hit_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""",
        """CREATE TABLE IF NOT EXISTS users (
            id SERIAL PRIMARY KEY,
            full_name TEXT NOT NULL,
            email TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT DEFAULT 'Học Sinh',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""",
        """CREATE TABLE IF NOT EXISTS otp_codes (
            email TEXT PRIMARY KEY,
            otp_code TEXT NOT NULL,
            expires_at TEXT NOT NULL
        )""",
        """CREATE TABLE IF NOT EXISTS classes (
            id SERIAL PRIMARY KEY,
            teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            class_code TEXT UNIQUE NOT NULL,
            class_name TEXT NOT NULL,
            mode TEXT DEFAULT 'open',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""",
        """CREATE TABLE IF NOT EXISTS class_members (
            id SERIAL PRIMARY KEY,
            class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
            student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            status TEXT DEFAULT 'approved',
            joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(class_id, student_id)
        )""",
        """CREATE TABLE IF NOT EXISTS class_assignments (
            id SERIAL PRIMARY KEY,
            class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
            teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            description TEXT NOT NULL,
            time_limit DOUBLE PRECISION DEFAULT 1.0,
            test_cases_json TEXT NOT NULL,
            deadline TEXT,
            assignment_type TEXT DEFAULT 'code',
            quiz_data_json TEXT DEFAULT NULL,
            duration_minutes INTEGER DEFAULT 45,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""",
        """CREATE TABLE IF NOT EXISTS assignment_submissions (
            id SERIAL PRIMARY KEY,
            assignment_id INTEGER NOT NULL REFERENCES class_assignments(id) ON DELETE CASCADE,
            student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            student_name TEXT NOT NULL,
            code TEXT NOT NULL,
            score INTEGER DEFAULT 0,
            total_tests INTEGER DEFAULT 0,
            status TEXT DEFAULT 'pending',
            results_json TEXT,
            answers_json TEXT DEFAULT NULL,
            ai_feedback TEXT,
            submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""",
        """CREATE TABLE IF NOT EXISTS user_progress (
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            problem_id TEXT NOT NULL,
            stage_id TEXT NOT NULL,
            completed INTEGER DEFAULT 0,
            best_score INTEGER DEFAULT 0,
            attempts INTEGER DEFAULT 0,
            last_code TEXT,
            completed_at TIMESTAMP,
            PRIMARY KEY (user_id, problem_id)
        )""",
        """CREATE TABLE IF NOT EXISTS user_learning_state (
            user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            read_theory_json TEXT DEFAULT '[]',
            thpt_quiz_json TEXT DEFAULT '{}',
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""",
        """CREATE TABLE IF NOT EXISTS class_exams (
            id SERIAL PRIMARY KEY,
            class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
            teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            description TEXT DEFAULT '',
            questions_json TEXT NOT NULL,
            duration_minutes INTEGER DEFAULT 45,
            start_time TEXT NOT NULL,
            end_time TEXT NOT NULL,
            shuffle_questions INTEGER DEFAULT 1,
            shuffle_options INTEGER DEFAULT 1,
            anti_cheat_enabled INTEGER DEFAULT 1,
            max_violations INTEGER DEFAULT 3,
            require_fullscreen INTEGER DEFAULT 1,
            block_ai_extensions INTEGER DEFAULT 1,
            show_result_after_submit INTEGER DEFAULT 1,
            is_locked INTEGER DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""",
        """CREATE TABLE IF NOT EXISTS exam_attempts (
            id SERIAL PRIMARY KEY,
            exam_id INTEGER NOT NULL REFERENCES class_exams(id) ON DELETE CASCADE,
            student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            student_name TEXT NOT NULL,
            variant_code TEXT NOT NULL,
            variant_map_json TEXT NOT NULL,
            draft_answers_json TEXT DEFAULT '{}',
            answers_json TEXT DEFAULT '{}',
            correct_count INTEGER DEFAULT 0,
            total_questions INTEGER DEFAULT 0,
            score_10 DOUBLE PRECISION DEFAULT 0,
            status TEXT DEFAULT 'in_progress',
            violation_count INTEGER DEFAULT 0,
            started_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            submitted_at TEXT DEFAULT NULL,
            time_spent_seconds INTEGER DEFAULT 0,
            UNIQUE(exam_id, student_id)
        )""",
        """CREATE TABLE IF NOT EXISTS exam_violations (
            id SERIAL PRIMARY KEY,
            attempt_id INTEGER NOT NULL REFERENCES exam_attempts(id) ON DELETE CASCADE,
            exam_id INTEGER NOT NULL REFERENCES class_exams(id) ON DELETE CASCADE,
            student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            violation_type TEXT NOT NULL,
            detail TEXT DEFAULT '',
            occurred_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""",
        """CREATE TABLE IF NOT EXISTS exam_ai_reviews (
            id SERIAL PRIMARY KEY,
            class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
            teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            student_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE CASCADE,
            exam_ids_json TEXT NOT NULL,
            summary_metrics_json TEXT NOT NULL,
            ai_comment TEXT NOT NULL,
            provider TEXT DEFAULT '',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )""",
        """CREATE TABLE IF NOT EXISTS exam_late_permissions (
            id SERIAL PRIMARY KEY,
            exam_id INTEGER NOT NULL REFERENCES class_exams(id) ON DELETE CASCADE,
            student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            student_name TEXT NOT NULL,
            status TEXT DEFAULT 'pending',
            reason TEXT DEFAULT '',
            extra_minutes INTEGER DEFAULT 0,
            requested_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            decided_at TEXT DEFAULT NULL,
            UNIQUE(exam_id, student_id)
        )""",
    ]
    for ddl in ddl_statements:
        cursor.execute(ddl)

    migrations = [
        "ALTER TABLE submissions ADD COLUMN IF NOT EXISTS user_id INTEGER DEFAULT NULL",
        "ALTER TABLE submissions ADD COLUMN IF NOT EXISTS user_name TEXT DEFAULT NULL",
        "ALTER TABLE class_assignments ADD COLUMN IF NOT EXISTS assignment_type TEXT DEFAULT 'code'",
        "ALTER TABLE class_assignments ADD COLUMN IF NOT EXISTS quiz_data_json TEXT DEFAULT NULL",
        "ALTER TABLE class_assignments ADD COLUMN IF NOT EXISTS duration_minutes INTEGER DEFAULT 45",
        "ALTER TABLE assignment_submissions ADD COLUMN IF NOT EXISTS answers_json TEXT DEFAULT NULL",
        "ALTER TABLE classes ADD COLUMN IF NOT EXISTS mode TEXT DEFAULT 'open'",
        "ALTER TABLE class_members ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'approved'",
        "ALTER TABLE classes DROP CONSTRAINT IF EXISTS classes_teacher_id_key",
        "CREATE INDEX IF NOT EXISTS idx_classes_teacher_id ON classes(teacher_id)",
        "ALTER TABLE class_exams ADD COLUMN IF NOT EXISTS late_entry_minutes INTEGER DEFAULT 5",
        "ALTER TABLE class_exams ADD COLUMN IF NOT EXISTS one_question_per_page INTEGER DEFAULT 0",
        "ALTER TABLE exam_attempts ADD COLUMN IF NOT EXISTS active_session_token TEXT DEFAULT ''",
        "ALTER TABLE exam_attempts ADD COLUMN IF NOT EXISTS last_heartbeat_at TEXT DEFAULT NULL",
        "ALTER TABLE exam_attempts ADD COLUMN IF NOT EXISTS away_seconds_total INTEGER DEFAULT 0",
        "ALTER TABLE submissions ALTER COLUMN stage_id TYPE TEXT USING stage_id::TEXT",
        "ALTER TABLE progress ALTER COLUMN stage_id TYPE TEXT USING stage_id::TEXT",
        "ALTER TABLE user_progress ALTER COLUMN stage_id TYPE TEXT USING stage_id::TEXT",
    ]
    for mig in migrations:
        cursor.execute(mig)
    conn.commit()


def init_db():
    """Khởi tạo các bảng trong database (tự chọn PostgreSQL hoặc SQLite)."""
    conn = get_connection()
    if is_postgres():
        try:
            _init_db_postgres(conn)
        finally:
            conn.close()
        return

    cursor = conn.cursor()

    # Bảng lưu tiến độ từng bài tập
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS submissions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            problem_id TEXT NOT NULL,
            stage_id INTEGER NOT NULL,
            code TEXT NOT NULL,
            score INTEGER DEFAULT 0,
            total_tests INTEGER DEFAULT 10,
            status TEXT DEFAULT 'pending',
            results_json TEXT,
            ai_feedback TEXT,
            submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    """)

    # Bảng lưu trạng thái hoàn thành bài tập (AC 10/10)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS progress (
            problem_id TEXT PRIMARY KEY,
            stage_id INTEGER NOT NULL,
            completed INTEGER DEFAULT 0,
            best_score INTEGER DEFAULT 0,
            attempts INTEGER DEFAULT 0,
            last_code TEXT,
            completed_at TIMESTAMP
        )
    """)

    # Bảng lưu cài đặt (API key, model name)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )
    """)

    # Bảng cache code mẫu gợi ý cho từng bài (tạo 1 lần, lưu mãi)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS sample_code (
            problem_id TEXT PRIMARY KEY,
            code TEXT NOT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    """)

    # Bảng cache phản hồi AI (giảm trùng lặp request khi nhiều học sinh hỏi/nộp giống nhau)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS ai_response_cache (
            cache_key TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            provider TEXT DEFAULT '',
            response TEXT NOT NULL,
            hit_count INTEGER DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            last_hit_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    """)

    # Bảng lưu thông tin người dùng (Authentication)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            full_name TEXT NOT NULL,
            email TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT DEFAULT 'Học Sinh',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    """)

    # Bảng lưu mã xác thực OTP (Đăng ký)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS otp_codes (
            email TEXT PRIMARY KEY,
            otp_code TEXT NOT NULL,
            expires_at TIMESTAMP NOT NULL
        )
    """)

    # Bảng lưu thông tin lớp học (1 giáo viên có thể quản lý nhiều lớp)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS classes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            teacher_id INTEGER NOT NULL,
            class_code TEXT UNIQUE NOT NULL,
            class_name TEXT NOT NULL,
            mode TEXT DEFAULT 'open',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(teacher_id) REFERENCES users(id)
        )
    """)

    # Bảng lưu học sinh tham gia lớp học
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS class_members (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            class_id INTEGER NOT NULL,
            student_id INTEGER NOT NULL,
            status TEXT DEFAULT 'approved',
            joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(class_id, student_id),
            FOREIGN KEY(class_id) REFERENCES classes(id),
            FOREIGN KEY(student_id) REFERENCES users(id)
        )
    """)

    # Bảng lưu bài tập do giáo viên giao cho lớp
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS class_assignments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            class_id INTEGER NOT NULL,
            teacher_id INTEGER NOT NULL,
            title TEXT NOT NULL,
            description TEXT NOT NULL,
            time_limit REAL DEFAULT 1.0,
            test_cases_json TEXT NOT NULL,
            deadline TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(class_id) REFERENCES classes(id),
            FOREIGN KEY(teacher_id) REFERENCES users(id)
        )
    """)

    # Bảng lưu bài nộp cho bài tập giáo viên giao
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS assignment_submissions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            assignment_id INTEGER NOT NULL,
            student_id INTEGER NOT NULL,
            student_name TEXT NOT NULL,
            code TEXT NOT NULL,
            score INTEGER DEFAULT 0,
            total_tests INTEGER DEFAULT 0,
            status TEXT DEFAULT 'pending',
            results_json TEXT,
            ai_feedback TEXT,
            submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(assignment_id) REFERENCES class_assignments(id),
            FOREIGN KEY(student_id) REFERENCES users(id)
        )
    """)

    # Bảng lưu tiến độ chi tiết theo từng tài khoản học sinh
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS user_progress (
            user_id INTEGER NOT NULL,
            problem_id TEXT NOT NULL,
            stage_id INTEGER NOT NULL,
            completed INTEGER DEFAULT 0,
            best_score INTEGER DEFAULT 0,
            attempts INTEGER DEFAULT 0,
            last_code TEXT,
            completed_at TIMESTAMP,
            PRIMARY KEY (user_id, problem_id),
            FOREIGN KEY(user_id) REFERENCES users(id)
        )
    """)

    # Bảng lưu trạng thái đọc lý thuyết & làm trắc nghiệm THPT theo từng tài khoản
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS user_learning_state (
            user_id INTEGER PRIMARY KEY,
            read_theory_json TEXT DEFAULT '[]',
            thpt_quiz_json TEXT DEFAULT '{}',
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(user_id) REFERENCES users(id)
        )
    """)

    # Bảng lưu Kì thi theo lớp học
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS class_exams (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            class_id INTEGER NOT NULL,
            teacher_id INTEGER NOT NULL,
            title TEXT NOT NULL,
            description TEXT DEFAULT '',
            questions_json TEXT NOT NULL,
            duration_minutes INTEGER DEFAULT 45,
            start_time TEXT NOT NULL,
            end_time TEXT NOT NULL,
            shuffle_questions INTEGER DEFAULT 1,
            shuffle_options INTEGER DEFAULT 1,
            anti_cheat_enabled INTEGER DEFAULT 1,
            max_violations INTEGER DEFAULT 3,
            require_fullscreen INTEGER DEFAULT 1,
            block_ai_extensions INTEGER DEFAULT 1,
            show_result_after_submit INTEGER DEFAULT 1,
            is_locked INTEGER DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(class_id) REFERENCES classes(id),
            FOREIGN KEY(teacher_id) REFERENCES users(id)
        )
    """)

    # Bảng lưu bài làm & mã đề trộn của từng học sinh trong kì thi
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS exam_attempts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            exam_id INTEGER NOT NULL,
            student_id INTEGER NOT NULL,
            student_name TEXT NOT NULL,
            variant_code TEXT NOT NULL,
            variant_map_json TEXT NOT NULL,
            draft_answers_json TEXT DEFAULT '{}',
            answers_json TEXT DEFAULT '{}',
            correct_count INTEGER DEFAULT 0,
            total_questions INTEGER DEFAULT 0,
            score_10 REAL DEFAULT 0,
            status TEXT DEFAULT 'in_progress',
            violation_count INTEGER DEFAULT 0,
            started_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            submitted_at TEXT DEFAULT NULL,
            time_spent_seconds INTEGER DEFAULT 0,
            UNIQUE(exam_id, student_id),
            FOREIGN KEY(exam_id) REFERENCES class_exams(id),
            FOREIGN KEY(student_id) REFERENCES users(id)
        )
    """)

    # Bảng lưu nhật ký vi phạm chống gian lận trong phòng thi
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS exam_violations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            attempt_id INTEGER NOT NULL,
            exam_id INTEGER NOT NULL,
            student_id INTEGER NOT NULL,
            violation_type TEXT NOT NULL,
            detail TEXT DEFAULT '',
            occurred_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(attempt_id) REFERENCES exam_attempts(id),
            FOREIGN KEY(exam_id) REFERENCES class_exams(id),
            FOREIGN KEY(student_id) REFERENCES users(id)
        )
    """)

    # Bảng lưu nhận xét AI tổng hợp dựa trên nhiều kì thi
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS exam_ai_reviews (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            class_id INTEGER NOT NULL,
            teacher_id INTEGER NOT NULL,
            student_id INTEGER DEFAULT NULL,
            exam_ids_json TEXT NOT NULL,
            summary_metrics_json TEXT NOT NULL,
            ai_comment TEXT NOT NULL,
            provider TEXT DEFAULT '',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(class_id) REFERENCES classes(id),
            FOREIGN KEY(teacher_id) REFERENCES users(id),
            FOREIGN KEY(student_id) REFERENCES users(id)
        )
    """)

    # Bảng lưu yêu cầu và phê duyệt vào thi muộn (sau khi cổng phòng thi đã khóa)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS exam_late_permissions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            exam_id INTEGER NOT NULL,
            student_id INTEGER NOT NULL,
            student_name TEXT NOT NULL,
            status TEXT DEFAULT 'pending',
            reason TEXT DEFAULT '',
            extra_minutes INTEGER DEFAULT 0,
            requested_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            decided_at TEXT DEFAULT NULL,
            UNIQUE(exam_id, student_id),
            FOREIGN KEY(exam_id) REFERENCES class_exams(id),
            FOREIGN KEY(student_id) REFERENCES users(id)
        )
    """)

    # Migration an toàn thêm cột user_id, user_name vào submissions nếu chưa có
    for stmt in [
        "ALTER TABLE submissions ADD COLUMN user_id INTEGER DEFAULT NULL",
        "ALTER TABLE submissions ADD COLUMN user_name TEXT DEFAULT NULL",
        "ALTER TABLE class_assignments ADD COLUMN assignment_type TEXT DEFAULT 'code'",
        "ALTER TABLE class_assignments ADD COLUMN quiz_data_json TEXT DEFAULT NULL",
        "ALTER TABLE class_assignments ADD COLUMN duration_minutes INTEGER DEFAULT 45",
        "ALTER TABLE assignment_submissions ADD COLUMN answers_json TEXT DEFAULT NULL",
        "ALTER TABLE classes ADD COLUMN mode TEXT DEFAULT 'open'",
        "ALTER TABLE class_members ADD COLUMN status TEXT DEFAULT 'approved'",
        "ALTER TABLE class_exams ADD COLUMN late_entry_minutes INTEGER DEFAULT 5",
        "ALTER TABLE class_exams ADD COLUMN one_question_per_page INTEGER DEFAULT 0",
        "ALTER TABLE exam_attempts ADD COLUMN active_session_token TEXT DEFAULT ''",
        "ALTER TABLE exam_attempts ADD COLUMN last_heartbeat_at TEXT DEFAULT NULL",
        "ALTER TABLE exam_attempts ADD COLUMN away_seconds_total INTEGER DEFAULT 0",
    ]:
        try:
            cursor.execute(stmt)
        except Exception:
            pass

    # Migration an toàn: Gỡ ràng buộc UNIQUE trên teacher_id của bảng classes (SQLite) để 1 giáo viên tạo được nhiều lớp
    try:
        ddl_row = cursor.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='classes'").fetchone()
        ddl_text = (ddl_row["sql"] if ddl_row else "") or ""
        if re.search(r"teacher_id\s+INTEGER\s+UNIQUE", ddl_text, re.IGNORECASE):
            conn.commit()
            cursor.execute("PRAGMA foreign_keys = OFF")
            cursor.execute("""
                CREATE TABLE classes_new (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    teacher_id INTEGER NOT NULL,
                    class_code TEXT UNIQUE NOT NULL,
                    class_name TEXT NOT NULL,
                    mode TEXT DEFAULT 'open',
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY(teacher_id) REFERENCES users(id)
                )
            """)
            cursor.execute("""
                INSERT INTO classes_new (id, teacher_id, class_code, class_name, mode, created_at)
                SELECT id, teacher_id, class_code, class_name, COALESCE(mode, 'open'), created_at
                FROM classes
            """)
            cursor.execute("DROP TABLE classes")
            cursor.execute("ALTER TABLE classes_new RENAME TO classes")
            cursor.execute("PRAGMA foreign_keys = ON")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_classes_teacher_id ON classes(teacher_id)")
    except Exception as mig_err:
        print(f"Cảnh báo migration đa lớp classes: {mig_err}")

    conn.commit()
    conn.close()


def init_admin_account():
    """Tự động khởi tạo tài khoản Owner, Giáo viên và Học sinh mặc định nếu chưa tồn tại."""
    seed_users = [
        ("Đinh Tiến Đạt", "dinhdattien48@gmail.com", "@Tiendat123123", "Owner"),
        ("Giáo Viên Mẫu", "giaovien@onhsg.vn", "@Giaovien123", "Giáo Viên"),
        ("Học Sinh Mẫu", "hocsinh@onhsg.vn", "@Hocsinh123", "Học Sinh"),
    ]
    conn = get_connection()
    cursor = conn.cursor()
    try:
        import bcrypt
    except ImportError:
        print("Canh bao: Chua cai bcrypt, bo qua seed tai khoan mac dinh.")
        conn.close()
        return

    for full_name, email, raw_pwd, role in seed_users:
        cursor.execute("SELECT id FROM users WHERE email = ?", (email,))
        if not cursor.fetchone():
            hashed_pwd = bcrypt.hashpw(raw_pwd.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")
            cursor.execute("""
                INSERT INTO users (full_name, email, password_hash, role)
                VALUES (?, ?, ?, ?)
            """, (full_name, email, hashed_pwd, role))
    conn.commit()
    conn.close()


def save_submission(problem_id: str, stage_id, code: str, score: int,
                    total_tests: int, status: str, results: list, ai_feedback: str = "",
                    user_id: int = None, user_name: str = None):
    """Lưu kết quả nộp bài (hỗ trợ cả PostgreSQL và SQLite)."""
    conn = get_connection()
    cursor = conn.cursor()
    now_iso = datetime.now().isoformat()
    is_ac = 1 if score >= total_tests else 0
    comp_at = now_iso if is_ac else None
    stage_id_val = str(stage_id)

    cursor.execute("""
        INSERT INTO submissions (problem_id, stage_id, code, score, total_tests, status, results_json, ai_feedback, user_id, user_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    """, (problem_id, stage_id_val, code, score, total_tests, status,
          json.dumps(results, ensure_ascii=False), ai_feedback, user_id, user_name))

    # Cập nhật progress chung bằng biểu thức CASE chuẩn ANSI SQL (tương thích PostgreSQL & SQLite)
    cursor.execute("""
        INSERT INTO progress (problem_id, stage_id, completed, best_score, attempts, last_code, completed_at)
        VALUES (?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(problem_id) DO UPDATE SET
            best_score = CASE WHEN excluded.best_score > progress.best_score THEN excluded.best_score ELSE progress.best_score END,
            attempts = progress.attempts + 1,
            last_code = excluded.last_code,
            completed = CASE WHEN excluded.completed = 1 THEN 1 ELSE progress.completed END,
            completed_at = CASE WHEN excluded.completed = 1 AND progress.completed = 0 THEN excluded.completed_at ELSE progress.completed_at END
    """, (problem_id, stage_id_val, is_ac, score, code, comp_at))

    # Cập nhật user_progress nếu có user_id
    if user_id:
        cursor.execute("""
            INSERT INTO user_progress (user_id, problem_id, stage_id, completed, best_score, attempts, last_code, completed_at)
            VALUES (?, ?, ?, ?, ?, 1, ?, ?)
            ON CONFLICT(user_id, problem_id) DO UPDATE SET
                best_score = CASE WHEN excluded.best_score > user_progress.best_score THEN excluded.best_score ELSE user_progress.best_score END,
                attempts = user_progress.attempts + 1,
                last_code = excluded.last_code,
                completed = CASE WHEN excluded.completed = 1 THEN 1 ELSE user_progress.completed END,
                completed_at = CASE WHEN excluded.completed = 1 AND user_progress.completed = 0 THEN excluded.completed_at ELSE user_progress.completed_at END
        """, (user_id, problem_id, stage_id_val, is_ac, score, code, comp_at))

    conn.commit()
    conn.close()


def get_progress(user_id: int = None):
    """Lấy tiến độ học tập cô lập hoàn toàn theo tài khoản (khách chưa đăng nhập trả rỗng)."""
    if not user_id:
        return {}
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM user_progress WHERE user_id = ?", (user_id,))
    rows = cursor.fetchall()
    conn.close()
    return {row["problem_id"]: dict(row) for row in rows}


def get_user_learning_state(user_id: int) -> dict:
    """Lấy trạng thái đã đọc lý thuyết và bài làm trắc nghiệm THPT của từng tài khoản."""
    if not user_id:
        return {"read_theory": [], "thpt_quiz": {}}
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute(
        "SELECT read_theory_json, thpt_quiz_json FROM user_learning_state WHERE user_id = ?",
        (user_id,),
    )
    row = cursor.fetchone()
    conn.close()
    if not row:
        return {"read_theory": [], "thpt_quiz": {}}
    try:
        read_theory = json.loads(row["read_theory_json"] or "[]")
        if not isinstance(read_theory, list):
            read_theory = []
    except Exception:
        read_theory = []
    try:
        thpt_quiz = json.loads(row["thpt_quiz_json"] or "{}")
        if not isinstance(thpt_quiz, dict):
            thpt_quiz = {}
    except Exception:
        thpt_quiz = {}
    return {"read_theory": read_theory, "thpt_quiz": thpt_quiz}


def save_user_learning_state(user_id: int, read_theory: list, thpt_quiz: dict):
    """Lưu trạng thái đọc lý thuyết và trắc nghiệm THPT theo từng tài khoản."""
    if not user_id:
        return
    clean_theory = [str(x) for x in (read_theory or []) if x is not None]
    clean_quiz = thpt_quiz if isinstance(thpt_quiz, dict) else {}
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute("""
        INSERT INTO user_learning_state (user_id, read_theory_json, thpt_quiz_json, updated_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(user_id) DO UPDATE SET
            read_theory_json = excluded.read_theory_json,
            thpt_quiz_json = excluded.thpt_quiz_json,
            updated_at = CURRENT_TIMESTAMP
    """, (
        user_id,
        json.dumps(clean_theory, ensure_ascii=False),
        json.dumps(clean_quiz, ensure_ascii=False),
    ))
    conn.commit()
    conn.close()


def get_submissions(problem_id: str, limit: int = 5, user_id: int = None):
    """Lấy lịch sử nộp bài của một bài tập (lọc theo user_id để mỗi học sinh thấy đúng bài của mình)."""
    conn = get_connection()
    cursor = conn.cursor()
    if user_id is not None:
        cursor.execute("""
            SELECT * FROM submissions
            WHERE problem_id = ? AND user_id = ?
            ORDER BY submitted_at DESC
            LIMIT ?
        """, (problem_id, user_id, limit))
    else:
        cursor.execute("""
            SELECT * FROM submissions
            WHERE problem_id = ?
            ORDER BY submitted_at DESC
            LIMIT ?
        """, (problem_id, limit))
    rows = cursor.fetchall()
    conn.close()
    items = []
    for row in rows:
        d = dict(row)
        try:
            d["results"] = json.loads(d.get("results_json") or "[]")
        except Exception:
            d["results"] = []
        items.append(d)
    return items


def save_setting(key: str, value: str):
    """Lưu cài đặt."""
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute("""
        INSERT INTO settings (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = ?
    """, (key, value, value))
    conn.commit()
    conn.close()


def get_setting(key: str, default: str = "") -> str:
    """Lấy cài đặt."""
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT value FROM settings WHERE key = ?", (key,))
    row = cursor.fetchone()
    conn.close()
    return row["value"] if row else default


def get_sample_code(problem_id: str) -> str:
    """Lấy code mẫu đã được cache cho bài tập (trả về '' nếu chưa có)."""
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT code FROM sample_code WHERE problem_id = ?", (problem_id,))
    row = cursor.fetchone()
    conn.close()
    return row["code"] if row else ""


def save_sample_code(problem_id: str, code: str):
    """Lưu code mẫu cho bài tập (chỉ lưu 1 lần, không ghi đè)."""
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute("""
        INSERT INTO sample_code (problem_id, code)
        VALUES (?, ?)
        ON CONFLICT(problem_id) DO NOTHING
    """, (problem_id, code))
    conn.commit()
    conn.close()


def get_ai_cache(cache_key: str, max_age_hours: int = 168) -> str:
    """Lấy phản hồi AI đã cache trong CSDL (mặc định hết hạn sau 7 ngày)."""
    if not cache_key:
        return ""
    conn = None
    try:
        conn = get_connection()
        cursor = conn.cursor()
        cutoff_dt = datetime.utcnow() - timedelta(hours=int(max_age_hours))
        cutoff_param = cutoff_dt if is_postgres() else cutoff_dt.strftime("%Y-%m-%d %H:%M:%S")
        cursor.execute("""
            SELECT response, created_at FROM ai_response_cache
            WHERE cache_key = ?
              AND created_at >= ?
        """, (cache_key, cutoff_param))
        row = cursor.fetchone()
        if not row:
            return ""
        cursor.execute("""
            UPDATE ai_response_cache
            SET hit_count = hit_count + 1, last_hit_at = CURRENT_TIMESTAMP
            WHERE cache_key = ?
        """, (cache_key,))
        conn.commit()
        return row["response"] or ""
    except Exception:
        return ""
    finally:
        if conn:
            conn.close()


def save_ai_cache(cache_key: str, kind: str, response: str, provider: str = ""):
    """Lưu phản hồi AI vào SQLite cache để tái sử dụng cho các yêu cầu trùng lặp."""
    if not cache_key or not response:
        return
    conn = None
    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("""
            INSERT INTO ai_response_cache (cache_key, kind, provider, response, hit_count, created_at, last_hit_at)
            VALUES (?, ?, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            ON CONFLICT(cache_key) DO UPDATE SET
                provider = excluded.provider,
                response = excluded.response,
                created_at = CURRENT_TIMESTAMP,
                last_hit_at = CURRENT_TIMESTAMP
        """, (cache_key, kind, provider, response))
        conn.commit()
    except Exception:
        pass
    finally:
        if conn:
            conn.close()


def get_ai_cache_stats() -> dict:
    """Thống kê số mục và lượt hit trong bảng cache AI."""
    conn = None
    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("SELECT COUNT(*) AS entries, COALESCE(SUM(hit_count), 0) AS hits FROM ai_response_cache")
        row = cursor.fetchone()
        return {
            "entries": int(row["entries"] or 0) if row else 0,
            "db_hits": int(row["hits"] or 0) if row else 0,
        }
    except Exception:
        return {"entries": 0, "db_hits": 0}
    finally:
        if conn:
            conn.close()


# Khởi tạo database và seed dữ liệu khi import module
init_db()
init_admin_account()
