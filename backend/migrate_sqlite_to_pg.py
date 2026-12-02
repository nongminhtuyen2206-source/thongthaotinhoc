"""
migrate_sqlite_to_pg.py - Đồng bộ toàn bộ dữ liệu từ SQLite cục bộ (hsg_python.db)
lên PostgreSQL Cloud (Neon.tech / Supabase) mà không làm mất tài khoản, lớp học,
kì thi hay bài nộp hiện có.

Cách dùng:
    python backend/migrate_sqlite_to_pg.py --dry-run
    python backend/migrate_sqlite_to_pg.py "postgresql://user:pass@host/db?sslmode=require"
    (Hoặc đặt biến môi trường DATABASE_URL rồi chạy: python backend/migrate_sqlite_to_pg.py)
"""

import argparse
import os
import sqlite3
import sys

BACKEND_DIR = os.path.dirname(os.path.abspath(__file__))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

# Thứ tự bảng tôn trọng khóa ngoại (Foreign Keys)
TABLE_ORDER = [
    "users",
    "otp_codes",
    "settings",
    "sample_code",
    "ai_response_cache",
    "progress",
    "submissions",
    "user_progress",
    "user_learning_state",
    "classes",
    "class_members",
    "class_assignments",
    "assignment_submissions",
    "class_exams",
    "exam_attempts",
    "exam_violations",
    "exam_ai_reviews",
    "exam_late_permissions",
]

SERIAL_TABLES = {
    "users",
    "submissions",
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


def inspect_sqlite(sqlite_path: str) -> dict:
    if not os.path.exists(sqlite_path):
        raise FileNotFoundError(f"Không tìm thấy file SQLite: {sqlite_path}")
    conn = sqlite3.connect(sqlite_path)
    conn.row_factory = sqlite3.Row
    cur = conn.cursor()
    existing = {
        r[0]
        for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    }
    summary = {}
    for table in TABLE_ORDER:
        if table not in existing:
            continue
        rows = cur.execute(f"SELECT * FROM {table}").fetchall()
        cols = [d[0] for d in cur.description] if cur.description else []
        summary[table] = {"columns": cols, "rows": [dict(r) for r in rows]}
    conn.close()
    return summary


def migrate(sqlite_path: str, pg_url: str, dry_run: bool = False) -> None:
    data = inspect_sqlite(sqlite_path)
    print(f"Nguồn SQLite: {sqlite_path}")
    total_rows = 0
    for tbl, info in data.items():
        cnt = len(info["rows"])
        total_rows += cnt
        print(f"  - {tbl}: {cnt} dòng")
    print(f"Tổng cộng: {total_rows} dòng dữ liệu.")

    if dry_run:
        print("[DRY-RUN] Kiểm tra thành công, chưa ghi vào PostgreSQL.")
        return

    if not pg_url:
        raise ValueError("Thiếu DATABASE_URL PostgreSQL.")

    if pg_url.startswith("postgres://"):
        pg_url = "postgresql://" + pg_url[len("postgres://"):]
    if "sslmode=" not in pg_url and "localhost" not in pg_url and "127.0.0.1" not in pg_url:
        sep = "&" if "?" in pg_url else "?"
        pg_url = f"{pg_url}{sep}sslmode=require"

    os.environ["DATABASE_URL"] = pg_url

    import psycopg2
    import database

    print("Đang khởi tạo schema PostgreSQL...")
    database.init_db()

    pg_conn = psycopg2.connect(pg_url)
    pg_cur = pg_conn.cursor()

    try:
        # Nếu DB đích mới khởi tạo (chỉ có 3 user seed mặc định, chưa có lớp/bài thi/bài nộp),
        # dọn sạch seed tạm để giữ nguyên ID chính xác 100% từ SQLite cục bộ.
        pg_cur.execute("SELECT COUNT(*) FROM classes")
        cls_cnt = pg_cur.fetchone()[0]
        pg_cur.execute("SELECT COUNT(*) FROM submissions")
        sub_cnt = pg_cur.fetchone()[0]
        pg_cur.execute("SELECT COUNT(*) FROM users")
        usr_cnt = pg_cur.fetchone()[0]
        if cls_cnt == 0 and sub_cnt == 0 and usr_cnt <= 3:
            print("Phát hiện DB PostgreSQL mới khởi tạo (chỉ có user seed mặc định) -> xóa seed tạm để giữ đúng ID tài khoản cục bộ...")
            trunc_list = ", ".join(f'"{t}"' for t in TABLE_ORDER)
            pg_cur.execute(f"TRUNCATE TABLE {trunc_list} RESTART IDENTITY CASCADE")

        for table in TABLE_ORDER:
            if table not in data:
                continue
            rows = data[table]["rows"]
            if not rows:
                continue

            # Lấy danh sách cột thực sự tồn tại trên PostgreSQL
            pg_cur.execute(
                """
                SELECT column_name
                FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = %s
                """,
                (table,),
            )
            pg_cols = {r[0] for r in pg_cur.fetchall()}
            src_cols = [c for c in data[table]["columns"] if c in pg_cols]
            if not src_cols:
                continue

            col_list = ", ".join(f'"{c}"' for c in src_cols)
            placeholders = ", ".join(["%s"] * len(src_cols))
            sql = f'INSERT INTO "{table}" ({col_list}) VALUES ({placeholders}) ON CONFLICT DO NOTHING'

            inserted = 0
            for row in rows:
                vals = [row[c] for c in src_cols]
                pg_cur.execute(sql, vals)
                if pg_cur.rowcount > 0:
                    inserted += 1

            print(f"  [OK] {table}: đã đồng bộ {inserted}/{len(rows)} dòng mới.")

        # Đồng bộ lại SERIAL sequence cho mọi bảng có cột id tự tăng
        for table in SERIAL_TABLES:
            pg_cur.execute(
                f"""
                SELECT setval(
                    pg_get_serial_sequence('{table}', 'id'),
                    COALESCE((SELECT MAX(id) FROM "{table}"), 1),
                    (SELECT COUNT(*) > 0 FROM "{table}")
                )
                """
            )
        pg_conn.commit()
        print("HOÀN TẤT: Toàn bộ dữ liệu và tài khoản đã được chuyển an toàn lên PostgreSQL!")
    except Exception:
        pg_conn.rollback()
        raise
    finally:
        pg_cur.close()
        pg_conn.close()


def main():
    from dotenv import load_dotenv
    env_path = os.path.join(os.path.dirname(BACKEND_DIR), ".env")
    load_dotenv(dotenv_path=env_path, override=False)

    # Ưu tiên DATABASE_URL_UNPOOLED (kết nối trực tiếp) cho migration theo khuyến nghị Neon
    default_url = (
        os.environ.get("DATABASE_URL_UNPOOLED", "").strip()
        or os.environ.get("DATABASE_URL", "").strip()
    )

    parser = argparse.ArgumentParser(description="Chuyển dữ liệu từ SQLite lên PostgreSQL Cloud.")
    parser.add_argument("database_url", nargs="?", default=default_url)
    parser.add_argument(
        "--sqlite",
        default=os.path.join(BACKEND_DIR, "hsg_python.db"),
        help="Đường dẫn file SQLite nguồn (mặc định: backend/hsg_python.db)",
    )
    parser.add_argument("--dry-run", action="store_true", help="Chỉ kiểm tra dữ liệu nguồn, không ghi DB.")
    args = parser.parse_args()
    migrate(args.sqlite, args.database_url, dry_run=args.dry_run)


if __name__ == "__main__":
    main()
