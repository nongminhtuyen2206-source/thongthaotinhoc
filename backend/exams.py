"""
exams.py - Hệ thống Tổ Chức Kì Thi Theo Lớp Học (Quy chế thi học kì tại trường):
- Giáo viên cấu hình giờ bắt đầu, thời lượng làm bài (tự tính giờ kết thúc chung), và thời gian
  mở cổng vào thi (vd: 8h00 thi -> 8h05 tự động khóa cổng, không cho thêm ai vào trừ khi GV duyệt).
- Trộn thứ tự câu hỏi & trộn đáp án A/B/C/D riêng cho từng học sinh.
- Hệ thống chống gian lận 7 lớp (Single-Session token, Heartbeat 5s, Đình chỉ nóng, Fullscreen Lock,
  làm mờ & đo thời gian rời phòng thi, quét 35+ tiện ích AI, chặn copy/in/chụp màn hình/DevTools).
- Xuất Excel (.xlsx) 1 kì thi hoặc tổng hợp nhiều kì thi + AI nhận xét nhiều kì thi.
"""

import io
import json
import os
import random
import re
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

import docx
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

from ai_mentor import _generate_with_failover
from auth import get_current_user
from azota_parser import (
    MCQ_WEIGHT,
    TF_WEIGHT,
    calc_tf_ratio,
    count_question_types,
    get_question_type,
    normalize_question_item,
    parse_bool_choice,
)
from classroom import require_teacher_or_owner, resolve_teacher_class
from database import get_connection, get_setting
from thpt_quiz_data import get_quiz_for_topic
from xlsx_exporter import (
    STYLE_CELL_DANGER,
    STYLE_CELL_GOOD,
    STYLE_CELL_WARN,
    build_xlsx_bytes,
)

exam_router = APIRouter(prefix="/api/classroom", tags=["exams"])


# ============================================================================
# PYDANTIC MODELS
# ============================================================================

class ExamStatementModel(BaseModel):
    text: str
    answer: bool = True


class ExamQuestionModel(BaseModel):
    id: int
    type: Optional[str] = "mcq"
    question: str
    options: List[str] = Field(default_factory=list)
    statements: List[ExamStatementModel] = Field(default_factory=list)
    answer: Optional[int] = 0
    explanation: Optional[str] = ""


class CreateClassExamRequest(BaseModel):
    title: str
    description: Optional[str] = ""
    questions: List[ExamQuestionModel] = Field(default_factory=list)
    duration_minutes: int = 45
    start_time: Optional[str] = None
    end_time: Optional[str] = None
    late_entry_minutes: int = 5
    shuffle_questions: bool = True
    shuffle_options: bool = True
    anti_cheat_enabled: bool = True
    max_violations: int = 3
    require_fullscreen: bool = True
    block_ai_extensions: bool = True
    one_question_per_page: bool = False
    show_result_after_submit: bool = True


class UpdateClassExamRequest(BaseModel):
    title: Optional[str] = None
    description: Optional[str] = None
    duration_minutes: Optional[int] = None
    start_time: Optional[str] = None
    end_time: Optional[str] = None
    late_entry_minutes: Optional[int] = None
    shuffle_questions: Optional[bool] = None
    shuffle_options: Optional[bool] = None
    anti_cheat_enabled: Optional[bool] = None
    max_violations: Optional[int] = None
    require_fullscreen: Optional[bool] = None
    block_ai_extensions: Optional[bool] = None
    one_question_per_page: Optional[bool] = None
    show_result_after_submit: Optional[bool] = None
    is_locked: Optional[bool] = None


class LateEntryRequest(BaseModel):
    reason: Optional[str] = ""


class AllowLateRequest(BaseModel):
    extra_minutes: int = 0


class HeartbeatRequest(BaseModel):
    session_token: Optional[str] = ""
    is_fullscreen: bool = True
    is_focused: bool = True
    away_seconds_delta: int = 0
    answers: Optional[Dict[str, Any]] = None
    time_spent_seconds: Optional[int] = 0


class SaveDraftExamRequest(BaseModel):
    answers: Dict[str, Any] = Field(default_factory=dict)
    time_spent_seconds: Optional[int] = 0
    session_token: Optional[str] = ""


class ReportViolationRequest(BaseModel):
    violation_type: str
    detail: Optional[str] = ""
    answers: Optional[Dict[str, Any]] = None
    time_spent_seconds: Optional[int] = 0
    away_seconds: int = 0
    session_token: Optional[str] = ""


class SubmitClassExamRequest(BaseModel):
    answers: Dict[str, Any] = Field(default_factory=dict)
    is_timeout: bool = False
    time_spent_seconds: Optional[int] = 0
    session_token: Optional[str] = ""


class MultiExamExcelRequest(BaseModel):
    exam_ids: List[int] = Field(default_factory=list)


class MultiExamAiAnalyzeRequest(BaseModel):
    exam_ids: List[int] = Field(default_factory=list)
    student_id: Optional[int] = None
    save_to_students: bool = True
    api_key: Optional[str] = ""
    model_name: Optional[str] = ""


# ============================================================================
# TIME, ENTRY GATE & SHUFFLE HELPERS
# ============================================================================

VN_TZ = timezone(timedelta(hours=7))


def _now_vn() -> datetime:
    """Luôn trả về thời gian hiện tại theo múi giờ Việt Nam (UTC+7, naive) để đồng bộ với <input type='datetime-local'>."""
    return datetime.now(VN_TZ).replace(tzinfo=None)


def _format_countdown_vi(total_seconds: int) -> str:
    rem = max(0, int(total_seconds))
    days, r = divmod(rem, 86400)
    hours, r = divmod(r, 3600)
    mins, secs = divmod(r, 60)
    parts = []
    if days > 0:
        parts.append(f"{days} ngày")
    if hours > 0 or days > 0:
        parts.append(f"{hours} giờ")
    if mins > 0 or hours > 0 or days > 0:
        parts.append(f"{mins} phút")
    parts.append(f"{secs} giây")
    return " ".join(parts)


def _parse_local_dt(raw: Optional[str]) -> Optional[datetime]:
    if not raw:
        return None
    s = str(raw).strip()
    if not s:
        return None
    # Nếu chuỗi mang múi giờ tường minh (Z hoặc +HH:MM / -HH:MM), đổi chuẩn về giờ Việt Nam (UTC+7)
    if re.search(r"([+-]\d{2}:?\d{2}|Z)$", s, re.IGNORECASE):
        try:
            iso_s = re.sub(r"Z$", "+00:00", s, flags=re.IGNORECASE)
            dt_aware = datetime.fromisoformat(iso_s)
            if dt_aware.tzinfo is not None:
                return dt_aware.astimezone(VN_TZ).replace(tzinfo=None)
        except Exception:
            pass
    s = re.sub(r"(\.\d+)?([+-]\d{2}:?\d{2}|Z)$", "", s, flags=re.IGNORECASE)
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"):
        try:
            return datetime.strptime(s, fmt)
        except ValueError:
            continue
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is not None:
            return dt.astimezone(VN_TZ).replace(tzinfo=None)
        return dt
    except Exception:
        return None


def _fmt_dt(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%S")


def _get_entry_close_dt(exam_row: dict) -> Optional[datetime]:
    st = _parse_local_dt(exam_row.get("start_time"))
    if not st:
        return None
    late_mins = max(1, int(exam_row.get("late_entry_minutes") or 5))
    et = _parse_local_dt(exam_row.get("end_time"))
    close_dt = st + timedelta(minutes=late_mins)
    if et and close_dt > et:
        return et
    return close_dt


def _compute_exam_state(exam_row: dict, now: Optional[datetime] = None) -> str:
    now = now or _now_vn()
    if int(exam_row.get("is_locked") or 0) == 1:
        return "locked"
    st = _parse_local_dt(exam_row.get("start_time"))
    et = _parse_local_dt(exam_row.get("end_time"))
    if st and now < st:
        return "upcoming"
    if et and now >= et:
        return "ended"
    entry_close = _get_entry_close_dt(exam_row)
    if entry_close and now >= entry_close:
        return "entry_locked"
    return "entry_open"


def _parse_questions_safe(raw_json: Optional[str]) -> List[dict]:
    if not raw_json:
        return []
    try:
        data = json.loads(raw_json)
        if isinstance(data, list):
            return data
    except Exception:
        pass
    return []


def _parse_json_dict(raw_json: Optional[str]) -> dict:
    if not raw_json:
        return {}
    try:
        data = json.loads(raw_json)
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    return {}


def _build_student_variant(exam_row: dict, student_id: int) -> Tuple[str, dict]:
    questions = _parse_questions_safe(exam_row.get("questions_json"))
    shuffle_q = int(exam_row.get("shuffle_questions") or 0) == 1
    shuffle_o = int(exam_row.get("shuffle_options") or 0) == 1
    exam_id = int(exam_row["id"])

    # Giữ nguyên cấu trúc Phần I (MCQ) trước, Phần II (Đúng/Sai) sau; trộn độc lập trong từng phần
    mcq_ids = [int(q["id"]) for q in questions if get_question_type(q) != "true_false"]
    tf_ids = [int(q["id"]) for q in questions if get_question_type(q) == "true_false"]

    if shuffle_q:
        if len(mcq_ids) > 1:
            rng_mcq = random.Random(f"onhsg-exam-{exam_id}-stu-{student_id}-q-mcq")
            rng_mcq.shuffle(mcq_ids)
        if len(tf_ids) > 1:
            rng_tf = random.Random(f"onhsg-exam-{exam_id}-stu-{student_id}-q-tf")
            rng_tf.shuffle(tf_ids)

    q_order = mcq_ids + tf_ids

    opt_orders: Dict[str, List[int]] = {}
    for q in questions:
        qid = int(q["id"])
        qtype = get_question_type(q)
        if qtype == "true_false":
            n_items = max(1, len(q.get("statements") or []))
        else:
            n_items = max(1, len(q.get("options") or []))
        perm = list(range(n_items))
        if shuffle_o and n_items > 1:
            orng = random.Random(f"onhsg-exam-{exam_id}-stu-{student_id}-opt-{qid}")
            orng.shuffle(perm)
        opt_orders[str(qid)] = perm

    if not shuffle_q and not shuffle_o:
        variant_code = "MD-GOC"
    else:
        vrng = random.Random(f"onhsg-exam-{exam_id}-stu-{student_id}-code")
        variant_code = f"MD-{vrng.randint(101, 999)}"

    return variant_code, {"q_order": q_order, "opt_orders": opt_orders}


def _render_questions_for_student(questions: List[dict], variant_map: dict, include_answers: bool = False) -> List[dict]:
    q_by_id = {int(q["id"]): q for q in questions}
    q_order = variant_map.get("q_order") or [int(q["id"]) for q in questions]
    opt_orders = variant_map.get("opt_orders") or {}

    rendered = []
    for display_idx, qid in enumerate(q_order, start=1):
        orig_q = q_by_id.get(int(qid))
        if not orig_q:
            continue
        qtype = get_question_type(orig_q)

        if qtype == "true_false":
            orig_stmts = orig_q.get("statements") or []
            perm = opt_orders.get(str(qid))
            if not perm or len(perm) != len(orig_stmts):
                perm = list(range(len(orig_stmts)))
            disp_stmts = []
            for orig_i in perm:
                st = orig_stmts[orig_i]
                st_out = {"text": st.get("text", "")}
                if include_answers:
                    st_out["answer"] = bool(st.get("answer", False))
                disp_stmts.append(st_out)
            item = {
                "id": int(orig_q["id"]),
                "display_no": display_idx,
                "type": "true_false",
                "question": orig_q.get("question", ""),
                "statements": disp_stmts,
                "options": [],
            }
            if include_answers:
                item["explanation"] = orig_q.get("explanation") or ""
            rendered.append(item)
        else:
            orig_opts = orig_q.get("options") or []
            perm = opt_orders.get(str(qid))
            if not perm or len(perm) != len(orig_opts):
                perm = list(range(len(orig_opts)))

            disp_opts = [orig_opts[i] for i in perm]
            item = {
                "id": int(orig_q["id"]),
                "display_no": display_idx,
                "type": "mcq",
                "question": orig_q.get("question", ""),
                "options": disp_opts,
                "statements": [],
            }
            if include_answers:
                orig_ans = int(orig_q.get("answer") or 0)
                disp_ans = perm.index(orig_ans) if orig_ans in perm else 0
                item["correct_answer"] = disp_ans
                item["explanation"] = orig_q.get("explanation") or ""
            rendered.append(item)
    return rendered


def _grade_attempt(questions: List[dict], variant_map: dict, disp_answers: Dict[str, Any]) -> Tuple[int, int, float, Dict[str, Any]]:
    q_by_id = {int(q["id"]): q for q in questions}
    opt_orders = variant_map.get("opt_orders") or {}
    total_q = len(questions)
    correct_count = 0
    total_weight = 0.0
    earned_weight = 0.0
    normalized_ans: Dict[str, Any] = {}

    for orig_q in questions:
        qid = int(orig_q["id"])
        qtype = get_question_type(orig_q)
        raw_val = (disp_answers or {}).get(str(qid))

        if qtype == "true_false":
            orig_stmts = orig_q.get("statements") or []
            total_weight += TF_WEIGHT
            perm = opt_orders.get(str(qid))
            if not perm or len(perm) != len(orig_stmts):
                perm = list(range(len(orig_stmts)))

            norm_tf: Dict[str, bool] = {}
            matched = 0
            if isinstance(raw_val, dict):
                for disp_si_str, picked_raw in raw_val.items():
                    try:
                        disp_si = int(disp_si_str)
                    except (TypeError, ValueError):
                        continue
                    if disp_si < 0 or disp_si >= len(perm):
                        continue
                    b = parse_bool_choice(picked_raw)
                    if b is None:
                        continue
                    norm_tf[str(disp_si)] = b
                    orig_si = perm[disp_si]
                    if b == bool(orig_stmts[orig_si].get("answer", False)):
                        matched += 1
            if norm_tf:
                normalized_ans[str(qid)] = norm_tf
            ratio = calc_tf_ratio(matched, len(orig_stmts))
            earned_weight += TF_WEIGHT * ratio
            if len(orig_stmts) > 0 and matched == len(orig_stmts):
                correct_count += 1
        else:
            orig_opts = orig_q.get("options") or []
            total_weight += MCQ_WEIGHT
            if raw_val is None or isinstance(raw_val, (dict, list, bool)):
                continue
            try:
                disp_opt = int(raw_val)
            except (TypeError, ValueError):
                continue
            perm = opt_orders.get(str(qid))
            if not perm or len(perm) != len(orig_opts):
                perm = list(range(len(orig_opts)))
            if disp_opt < 0 or disp_opt >= len(perm):
                continue
            normalized_ans[str(qid)] = disp_opt
            orig_opt_picked = perm[disp_opt]
            if orig_opt_picked == int(orig_q.get("answer") or 0):
                correct_count += 1
                earned_weight += MCQ_WEIGHT

    score_10 = round((earned_weight * 10.0 / total_weight), 2) if total_weight > 0 else 0.0
    return correct_count, total_q, score_10, normalized_ans


def _auto_finalize_expired_attempts(conn, exam_row: dict):
    """Tự động thu bài và khóa mọi lượt thi đang làm dở nếu quá expires_at, quá end_time chung hoặc kì thi bị khóa."""
    now = _now_vn()
    exam_end = _parse_local_dt(exam_row.get("end_time"))
    exam_locked = int(exam_row.get("is_locked") or 0) == 1
    exam_over = exam_locked or (exam_end is not None and now >= exam_end)

    cursor = conn.cursor()
    cursor.execute(
        "SELECT * FROM exam_attempts WHERE exam_id = ? AND status = 'in_progress'",
        (exam_row["id"],),
    )
    in_prog = cursor.fetchall()
    if not in_prog:
        return

    questions = _parse_questions_safe(exam_row.get("questions_json"))
    changed = False
    for att_raw in in_prog:
        att = dict(att_raw)
        exp_dt = _parse_local_dt(att.get("expires_at"))
        if exam_over or (exp_dt is not None and now >= exp_dt):
            vmap = _parse_json_dict(att.get("variant_map_json"))
            draft = _parse_json_dict(att.get("draft_answers_json"))
            correct_cnt, total_q, score_10, norm_ans = _grade_attempt(questions, vmap, draft)
            st_dt = _parse_local_dt(att.get("started_at"))
            spent = int(max(0, (now - st_dt).total_seconds())) if st_dt else 0
            dur_cap = int(exam_row.get("duration_minutes") or 45) * 60
            spent = min(spent, dur_cap) if dur_cap > 0 else spent
            cursor.execute("""
                UPDATE exam_attempts
                SET answers_json = ?, correct_count = ?, total_questions = ?, score_10 = ?,
                    status = 'auto_submitted_timeout', submitted_at = ?, time_spent_seconds = ?
                WHERE id = ?
            """, (json.dumps(norm_ans), correct_cnt, total_q, score_10, _fmt_dt(now), spent, att["id"]))
            changed = True

    if changed:
        conn.commit()


def _status_label_vi(status_val: str) -> str:
    return {
        "in_progress": "Đang làm bài",
        "submitted": "Đã nộp bài",
        "auto_submitted_timeout": "Hết giờ (Tự khóa & thu bài)",
        "locked_cheat": "Bị khóa do gian lận",
        "not_started": "Chưa vào phòng thi",
    }.get(status_val or "not_started", status_val or "")


def _violation_label_vi(vtype: str) -> str:
    return {
        "tab_switch": "Chuyển tab / Ẩn trình duyệt",
        "window_blur": "Rời cửa sổ phòng thi sang web/app khác",
        "exit_fullscreen": "Thoát chế độ toàn màn hình",
        "ai_extension_detected": "Phát hiện tiện ích AI / Extension trên trang",
        "copy_paste_attempt": "Thao tác Copy / Paste / Chuột phải bị cấm",
        "devtools_or_shortcut": "Nhấn phím tắt cấm / Mở DevTools",
        "devtools_detected": "Phát hiện mở bảng kiểm tra DevTools",
        "split_screen": "Thu nhỏ / Chia đôi màn hình bất thường",
        "multi_monitor_detected": "Phát hiện kết nối nhiều màn hình mở rộng",
        "screenshot_attempt": "Thao tác chụp màn hình / In đề thi",
        "multi_device_or_tab": "Đăng nhập đồng thời từ tab/thiết bị thứ 2",
        "duplicate_tab": "Mở song song nhiều tab phòng thi",
        "heartbeat_gap": "Mất tín hiệu giám sát phòng thi quá 25 giây",
        "teacher_force_lock": "Giáo viên đình chỉ & khóa bài thi trực tiếp",
    }.get(vtype, vtype)


def _fetch_teacher_exam_or_404(cursor, exam_id: int, teacher: dict) -> dict:
    if teacher.get("role") == "Owner":
        cursor.execute("""
            SELECT ce.*, c.class_name, c.class_code
            FROM class_exams ce
            JOIN classes c ON ce.class_id = c.id
            WHERE ce.id = ?
        """, (exam_id,))
    else:
        cursor.execute("""
            SELECT ce.*, c.class_name, c.class_code
            FROM class_exams ce
            JOIN classes c ON ce.class_id = c.id
            WHERE ce.id = ? AND c.teacher_id = ?
        """, (exam_id, teacher["id"]))
    row = cursor.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Không tìm thấy kì thi hoặc bạn không có quyền truy cập.")
    return dict(row)


def _serialize_exam_meta(ex: dict, now: Optional[datetime] = None) -> dict:
    now = now or _now_vn()
    questions = _parse_questions_safe(ex.get("questions_json"))
    mcq_cnt, tf_cnt = count_question_types(questions)
    st = _parse_local_dt(ex.get("start_time"))
    et = _parse_local_dt(ex.get("end_time"))
    entry_close = _get_entry_close_dt(ex)
    sec_until_start = max(0, int((st - now).total_seconds())) if (st and now < st) else 0
    sec_until_entry_close = max(0, int((entry_close - now).total_seconds())) if (entry_close and now < entry_close) else 0
    sec_until_end = max(0, int((et - now).total_seconds())) if (et and now < et) else 0
    return {
        "id": ex["id"],
        "class_id": ex["class_id"],
        "title": ex["title"],
        "description": ex.get("description") or "",
        "question_count": len(questions),
        "mcq_count": mcq_cnt,
        "true_false_count": tf_cnt,
        "duration_minutes": int(ex.get("duration_minutes") or 45),
        "late_entry_minutes": max(1, int(ex.get("late_entry_minutes") or 5)),
        "start_time": ex["start_time"],
        "entry_close_time": _fmt_dt(entry_close) if entry_close else ex["end_time"],
        "end_time": ex["end_time"],
        "server_now": _fmt_dt(now),
        "seconds_until_start": sec_until_start,
        "seconds_until_entry_close": sec_until_entry_close,
        "seconds_until_end": sec_until_end,
        "shuffle_questions": int(ex.get("shuffle_questions") or 0) == 1,
        "shuffle_options": int(ex.get("shuffle_options") or 0) == 1,
        "anti_cheat_enabled": int(ex.get("anti_cheat_enabled") or 0) == 1,
        "max_violations": int(ex.get("max_violations") or 3),
        "require_fullscreen": int(ex.get("require_fullscreen") or 0) == 1,
        "block_ai_extensions": int(ex.get("block_ai_extensions") or 0) == 1,
        "one_question_per_page": int(ex.get("one_question_per_page") or 0) == 1,
        "show_result_after_submit": int(ex.get("show_result_after_submit") or 0) == 1,
        "is_locked": int(ex.get("is_locked") or 0) == 1,
        "exam_state": _compute_exam_state(ex, now),
    }


# ============================================================================
# TEACHER EXAM ENDPOINTS
# ============================================================================

def _build_sample_exam_docx_bytes() -> bytes:
    """Tạo file Word (.docx) mẫu chuẩn GDPT 2018 gồm cả Phần I (A/B/C/D) và Phần II (Đúng/Sai a, b, c, d)."""
    document = docx.Document()
    title_p = document.add_paragraph()
    title_r = title_p.add_run("ĐỀ THI MẪU TRẮC NGHIỆM TIN HỌC THPT (CHUẨN GDPT 2018 — PHẦN I & PHẦN II ĐÚNG/SAI)")
    title_r.bold = True

    note_p = document.add_paragraph(
        "Quy ước: Phần I (A. B. C. D.) gạch chân chữ cái đúng hoặc ghi 'Đáp án: A'. "
        "Phần II (Đúng/Sai) dùng a) b) c) d) và ghi (Đúng)/(Sai) cuối mỗi ý hoặc dòng 'Đáp án: a-Đ, b-S, c-Đ, d-S'."
    )
    note_p.runs[0].italic = True

    p1 = document.add_paragraph()
    p1.add_run("PHẦN I. Câu trắc nghiệm nhiều phương án lựa chọn").bold = True

    sample_qs = [
        {
            "num": 1,
            "question": "Thiết bị nào sau đây dùng để kết nối các mạng LAN khác nhau và định tuyến gói tin trên Internet?",
            "options": ["Switch (Bộ chuyển mạch)", "Router (Bộ định tuyến)", "Access Point", "Hub"],
            "ans_idx": 1,
            "mode": "underline",
            "explanation": "Router hoạt động ở tầng mạng, đọc địa chỉ IP để tìm đường đi tốt nhất giữa các mạng.",
        },
        {
            "num": 2,
            "question": "Trong HTML5, cặp thẻ nào dùng để đánh dấu nội dung văn bản in đậm mang ý nghĩa nhấn mạnh quan trọng?",
            "options": ["<strong>...</strong>", "<em>...</em>", "<u>...</u>", "<a>...</a>"],
            "ans_idx": 0,
            "mode": "underline",
            "explanation": "Thẻ <strong> hiển thị chữ in đậm và thể hiện ngữ nghĩa nhấn mạnh nội dung quan trọng.",
        },
        {
            "num": 3,
            "question": "Trong ngôn ngữ SQL, câu lệnh nào dùng để lấy dữ liệu từ một bảng trong cơ sở dữ liệu?",
            "options": ["INSERT INTO", "UPDATE", "DELETE FROM", "SELECT"],
            "ans_idx": 3,
            "mode": "inline",
            "explanation": "SELECT là câu lệnh truy vấn đọc dữ liệu từ bảng; INSERT/UPDATE/DELETE dùng để thêm, sửa, xóa.",
        },
    ]

    letters = ["A", "B", "C", "D"]
    for item in sample_qs:
        qp = document.add_paragraph()
        qr = qp.add_run(f"Câu {item['num']}: ")
        qr.bold = True
        qp.add_run(item["question"])

        for oi, opt_text in enumerate(item["options"]):
            op = document.add_paragraph()
            prefix_r = op.add_run(f"{letters[oi]}.")
            if item["mode"] == "underline" and oi == item["ans_idx"]:
                prefix_r.underline = True
            op.add_run(f" {opt_text}")

        if item["mode"] == "inline":
            document.add_paragraph(f"Đáp án: {letters[item['ans_idx']]}")

        document.add_paragraph(f"Lời giải: {item['explanation']}")

    p2 = document.add_paragraph()
    p2.add_run("PHẦN II. Câu trắc nghiệm đúng sai").bold = True

    sample_tf = [
        {
            "num": 1,
            "question": "Xét các phát biểu sau về giao thức mạng và an toàn thông tin trên Internet:",
            "statements": [
                ("Giao thức HTTPS sử dụng TLS/SSL để mã hóa dữ liệu truyền giữa trình duyệt và máy chủ.", True),
                ("Địa chỉ IPv4 được biểu diễn bằng 128 bit chia thành 8 nhóm số thập lục phân.", False),
                ("Tường lửa (Firewall) giúp kiểm soát và lọc lưu lượng mạng ra vào hệ thống.", True),
                ("Switch dùng địa chỉ tên miền (Domain Name) để chuyển tiếp khung dữ liệu trong mạng LAN.", False),
            ],
            "mode": "inline_tag",
            "explanation": "IPv4 dùng 32 bit (IPv6 mới dùng 128 bit); Switch hoạt động dựa trên địa chỉ MAC.",
        },
        {
            "num": 2,
            "question": "Cho bảng HOCSINH(MaHS, HoTen, Lop, DiemTB) trong cơ sở dữ liệu quan hệ:",
            "statements": [
                ("Thuộc tính MaHS phù hợp làm khóa chính vì xác định duy nhất mỗi học sinh và không rỗng.", True),
                ("Câu lệnh SELECT * FROM HOCSINH WHERE DiemTB >= 8.0 trả về các học sinh có điểm TB từ 8.0 trở lên.", True),
                ("Câu lệnh DELETE FROM HOCSINH dùng để xóa cấu trúc bảng HOCSINH khỏi cơ sở dữ liệu.", False),
                ("Mỗi bảng trong cơ sở dữ liệu quan hệ có thể có nhiều khóa ngoài tham chiếu tới bảng khác.", True),
            ],
            "mode": "ans_line",
            "explanation": "DELETE FROM chỉ xóa dữ liệu bản ghi, muốn xóa cấu trúc bảng phải dùng DROP TABLE.",
        },
    ]

    tf_letters = ["a", "b", "c", "d"]
    for item in sample_tf:
        qp = document.add_paragraph()
        qr = qp.add_run(f"Câu {item['num']}: ")
        qr.bold = True
        qp.add_run(item["question"])

        for si, (st_text, st_ans) in enumerate(item["statements"]):
            suffix = f" ({'Đúng' if st_ans else 'Sai'})" if item["mode"] == "inline_tag" else ""
            document.add_paragraph(f"{tf_letters[si]}) {st_text}{suffix}")

        if item["mode"] == "ans_line":
            ans_line = ", ".join(
                f"{tf_letters[si]}-{'Đ' if st_ans else 'S'}"
                for si, (_, st_ans) in enumerate(item["statements"])
            )
            document.add_paragraph(f"Đáp án: {ans_line}")

        document.add_paragraph(f"Lời giải: {item['explanation']}")

    buf = io.BytesIO()
    document.save(buf)
    return buf.getvalue()


@exam_router.get("/teacher/exam-word-template")
async def download_exam_word_template(teacher: dict = Depends(require_teacher_or_owner)):
    content = _build_sample_exam_docx_bytes()
    fn_utf8 = quote("Mau_De_Thi_Trac_Nghiem_Chuan.docx")
    return Response(
        content=content,
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        headers={
            "Content-Disposition": f'attachment; filename="Mau_De_Thi_Trac_Nghiem_Chuan.docx"; filename*=UTF-8\'\'{fn_utf8}'
        },
    )


@exam_router.get("/teacher/exam-bank/thpt/{topic_id}")
async def get_thpt_bank_for_exam(topic_id: str, teacher: dict = Depends(require_teacher_or_owner)):
    data = get_quiz_for_topic(topic_id)
    if not data:
        raise HTTPException(status_code=404, detail="Không tìm thấy chuyên đề trắc nghiệm này.")
    questions = [
        {
            "id": idx,
            "question": q.get("question", ""),
            "options": list(q.get("options") or []),
            "answer": int(q.get("answer") or 0),
            "explanation": q.get("explanation") or "",
        }
        for idx, q in enumerate(data.get("questions") or [], start=1)
    ]
    return {
        "topic_id": topic_id,
        "topic_title": data.get("topic_title", f"Chuyên đề {topic_id}"),
        "questions": questions,
    }


@exam_router.get("/teacher/exams")
async def list_teacher_exams(class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    conn = get_connection()
    cursor = conn.cursor()
    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        return {"exams": [], "server_now": _fmt_dt(_now_vn())}

    cursor.execute("""
        SELECT * FROM class_exams
        WHERE class_id = ?
        ORDER BY start_time DESC, id DESC
    """, (cls["id"],))
    rows = [dict(r) for r in cursor.fetchall()]

    for ex in rows:
        _auto_finalize_expired_attempts(conn, ex)

    now = _now_vn()
    exams_out = []
    for ex in rows:
        cursor.execute("""
            SELECT
                COUNT(*) AS total_attempts,
                SUM(CASE WHEN status IN ('submitted', 'auto_submitted_timeout', 'locked_cheat') THEN 1 ELSE 0 END) AS submitted_count,
                SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress_count,
                SUM(CASE WHEN status = 'locked_cheat' THEN 1 ELSE 0 END) AS cheat_locked_count,
                AVG(CASE WHEN status IN ('submitted', 'auto_submitted_timeout', 'locked_cheat') THEN score_10 ELSE NULL END) AS avg_score,
                COALESCE(SUM(violation_count), 0) AS total_violations
            FROM exam_attempts
            WHERE exam_id = ?
        """, (ex["id"],))
        stat_row = cursor.fetchone()
        stat = dict(stat_row) if stat_row else {}
        cursor.execute(
            "SELECT COUNT(*) AS cnt FROM exam_late_permissions WHERE exam_id = ? AND status = 'pending'",
            (ex["id"],),
        )
        pending_row = cursor.fetchone()
        pending_late = int(pending_row["cnt"] or 0) if pending_row else 0

        meta = _serialize_exam_meta(ex, now)
        meta.update({
            "submitted_count": int(stat.get("submitted_count") or 0),
            "in_progress_count": int(stat.get("in_progress_count") or 0),
            "cheat_locked_count": int(stat.get("cheat_locked_count") or 0),
            "total_violations": int(stat.get("total_violations") or 0),
            "pending_late_count": pending_late,
            "avg_score": round(float(stat["avg_score"]), 2) if stat.get("avg_score") is not None else None,
            "created_at": ex.get("created_at"),
        })
        exams_out.append(meta)

    conn.close()
    return {"exams": exams_out, "server_now": _fmt_dt(now)}


@exam_router.post("/teacher/exams")
async def create_teacher_exam(
    req: CreateClassExamRequest,
    class_id: Optional[int] = None,
    teacher: dict = Depends(require_teacher_or_owner),
):
    title = (req.title or "").strip()
    if not title:
        raise HTTPException(status_code=400, detail="Vui lòng nhập tên kì thi.")
    if not req.questions or len(req.questions) < 1:
        raise HTTPException(status_code=400, detail="Kì thi phải có ít nhất 1 câu hỏi.")

    dur = max(1, min(int(req.duration_minutes or 45), 300))
    late_mins = max(1, min(int(req.late_entry_minutes or 5), dur))
    now = _now_vn()
    start_dt = _parse_local_dt(req.start_time) or now
    end_dt = _parse_local_dt(req.end_time) or (start_dt + timedelta(minutes=dur))
    if end_dt <= start_dt:
        raise HTTPException(status_code=400, detail="Thời gian kết thúc phải sau thời gian bắt đầu thi.")

    clean_questions = []
    for idx, q in enumerate(req.questions, start=1):
        norm = normalize_question_item(q.dict(), idx)
        if not norm:
            qtype = get_question_type(q.dict())
            if qtype == "true_false":
                raise HTTPException(status_code=400, detail=f"Câu {idx} (Đúng/Sai) phải có ít nhất 1 mệnh đề.")
            raise HTTPException(status_code=400, detail=f"Câu {idx} phải có ít nhất 2 phương án trả lời.")
        clean_questions.append(norm)

    mcq_cnt, tf_cnt = count_question_types(clean_questions)

    conn = get_connection()
    cursor = conn.cursor()
    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        raise HTTPException(status_code=404, detail="Thầy/Cô chưa tạo lớp học nào.")

    cursor.execute("""
        INSERT INTO class_exams (
            class_id, teacher_id, title, description, questions_json,
            duration_minutes, start_time, end_time, late_entry_minutes,
            shuffle_questions, shuffle_options, anti_cheat_enabled,
            max_violations, require_fullscreen, block_ai_extensions,
            one_question_per_page, show_result_after_submit, is_locked
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    """, (
        cls["id"],
        teacher["id"],
        title,
        (req.description or "").strip(),
        json.dumps(clean_questions, ensure_ascii=False),
        dur,
        _fmt_dt(start_dt),
        _fmt_dt(end_dt),
        late_mins,
        1 if req.shuffle_questions else 0,
        1 if req.shuffle_options else 0,
        1 if req.anti_cheat_enabled else 0,
        max(1, min(int(req.max_violations or 3), 20)),
        1 if req.require_fullscreen else 0,
        1 if req.block_ai_extensions else 0,
        1 if req.one_question_per_page else 0,
        1 if req.show_result_after_submit else 0,
    ))
    exam_id = cursor.lastrowid
    conn.commit()
    conn.close()

    summary_q = f"{len(clean_questions)} câu ({mcq_cnt} TN + {tf_cnt} Đ/S)" if tf_cnt > 0 else f"{len(clean_questions)} câu"
    return {
        "message": f"Đã tạo kì thi '{title}' ({summary_q}, khóa cổng vào sau {late_mins} phút)!",
        "exam_id": exam_id,
    }


@exam_router.put("/teacher/exams/{exam_id}")
async def update_teacher_exam(
    exam_id: int,
    req: UpdateClassExamRequest,
    teacher: dict = Depends(require_teacher_or_owner),
):
    conn = get_connection()
    cursor = conn.cursor()
    ex = _fetch_teacher_exam_or_404(cursor, exam_id, teacher)

    new_title = req.title.strip() if (req.title is not None and req.title.strip()) else ex["title"]
    new_desc = req.description.strip() if req.description is not None else (ex.get("description") or "")
    new_dur = max(1, min(int(req.duration_minutes), 300)) if req.duration_minutes is not None else int(ex.get("duration_minutes") or 45)
    new_late = max(1, min(int(req.late_entry_minutes), new_dur)) if req.late_entry_minutes is not None else max(1, min(int(ex.get("late_entry_minutes") or 5), new_dur))
    new_start = _parse_local_dt(req.start_time) if req.start_time is not None else _parse_local_dt(ex["start_time"])
    if req.end_time is not None and req.end_time.strip():
        new_end = _parse_local_dt(req.end_time)
    elif req.start_time is not None or req.duration_minutes is not None:
        new_end = new_start + timedelta(minutes=new_dur)
    else:
        new_end = _parse_local_dt(ex["end_time"])

    if not new_start or not new_end or new_end <= new_start:
        conn.close()
        raise HTTPException(status_code=400, detail="Thời gian bắt đầu và kết thúc không hợp lệ.")

    cursor.execute("""
        UPDATE class_exams
        SET title = ?, description = ?, duration_minutes = ?, start_time = ?, end_time = ?,
            late_entry_minutes = ?, shuffle_questions = ?, shuffle_options = ?, anti_cheat_enabled = ?,
            max_violations = ?, require_fullscreen = ?, block_ai_extensions = ?,
            one_question_per_page = ?, show_result_after_submit = ?, is_locked = ?
        WHERE id = ?
    """, (
        new_title,
        new_desc,
        new_dur,
        _fmt_dt(new_start),
        _fmt_dt(new_end),
        new_late,
        1 if (req.shuffle_questions if req.shuffle_questions is not None else int(ex["shuffle_questions"]) == 1) else 0,
        1 if (req.shuffle_options if req.shuffle_options is not None else int(ex["shuffle_options"]) == 1) else 0,
        1 if (req.anti_cheat_enabled if req.anti_cheat_enabled is not None else int(ex["anti_cheat_enabled"]) == 1) else 0,
        max(1, min(int(req.max_violations if req.max_violations is not None else ex["max_violations"]), 20)),
        1 if (req.require_fullscreen if req.require_fullscreen is not None else int(ex["require_fullscreen"]) == 1) else 0,
        1 if (req.block_ai_extensions if req.block_ai_extensions is not None else int(ex["block_ai_extensions"]) == 1) else 0,
        1 if (req.one_question_per_page if req.one_question_per_page is not None else int(ex.get("one_question_per_page") or 0) == 1) else 0,
        1 if (req.show_result_after_submit if req.show_result_after_submit is not None else int(ex["show_result_after_submit"]) == 1) else 0,
        1 if (req.is_locked if req.is_locked is not None else int(ex["is_locked"]) == 1) else 0,
        exam_id,
    ))
    conn.commit()

    cursor.execute("SELECT * FROM class_exams WHERE id = ?", (exam_id,))
    updated_ex = dict(cursor.fetchone())
    _auto_finalize_expired_attempts(conn, updated_ex)
    conn.close()
    return {"message": f"Đã cập nhật cài đặt kì thi '{new_title}'."}


@exam_router.post("/teacher/exams/{exam_id}/toggle-lock")
async def toggle_lock_teacher_exam(exam_id: int, teacher: dict = Depends(require_teacher_or_owner)):
    conn = get_connection()
    cursor = conn.cursor()
    ex = _fetch_teacher_exam_or_404(cursor, exam_id, teacher)
    next_locked = 0 if int(ex.get("is_locked") or 0) == 1 else 1
    cursor.execute("UPDATE class_exams SET is_locked = ? WHERE id = ?", (next_locked, exam_id))
    conn.commit()
    if next_locked == 1:
        ex["is_locked"] = 1
        _auto_finalize_expired_attempts(conn, ex)
    conn.close()
    return {
        "is_locked": next_locked == 1,
        "message": "Đã khóa kì thi và tự động thu bài các học sinh đang làm." if next_locked == 1 else "Đã mở khóa kì thi.",
    }


@exam_router.post("/teacher/exams/{exam_id}/allow-late/{student_id}")
async def allow_student_late_entry(
    exam_id: int,
    student_id: int,
    req: AllowLateRequest = AllowLateRequest(),
    teacher: dict = Depends(require_teacher_or_owner),
):
    """Giáo viên cho phép học sinh vào thi muộn sau khi cổng đã khóa."""
    conn = get_connection()
    cursor = conn.cursor()
    ex = _fetch_teacher_exam_or_404(cursor, exam_id, teacher)

    cursor.execute("SELECT id, full_name FROM users WHERE id = ?", (student_id,))
    stu = cursor.fetchone()
    if not stu:
        conn.close()
        raise HTTPException(status_code=404, detail="Không tìm thấy học sinh.")

    extra = max(0, min(int(req.extra_minutes or 0), 120))
    now_str = _fmt_dt(_now_vn())
    cursor.execute("SELECT id FROM exam_late_permissions WHERE exam_id = ? AND student_id = ?", (exam_id, student_id))
    existing = cursor.fetchone()
    if existing:
        cursor.execute("""
            UPDATE exam_late_permissions
            SET status = 'approved', extra_minutes = ?, decided_at = ?
            WHERE exam_id = ? AND student_id = ?
        """, (extra, now_str, exam_id, student_id))
    else:
        cursor.execute("""
            INSERT INTO exam_late_permissions (exam_id, student_id, student_name, status, reason, extra_minutes, decided_at)
            VALUES (?, ?, ?, 'approved', 'Giáo viên chủ động cấp phép vào phòng thi', ?, ?)
        """, (exam_id, student_id, stu["full_name"], extra, now_str))
    conn.commit()
    conn.close()
    return {"message": f"Đã cho phép học sinh {stu['full_name']} vào phòng thi '{ex['title']}'."}


@exam_router.post("/teacher/exams/{exam_id}/deny-late/{student_id}")
async def deny_student_late_entry(
    exam_id: int,
    student_id: int,
    teacher: dict = Depends(require_teacher_or_owner),
):
    """Giáo viên từ chối yêu cầu xin vào thi muộn của học sinh."""
    conn = get_connection()
    cursor = conn.cursor()
    _fetch_teacher_exam_or_404(cursor, exam_id, teacher)
    cursor.execute("""
        UPDATE exam_late_permissions
        SET status = 'denied', decided_at = ?
        WHERE exam_id = ? AND student_id = ?
    """, (_fmt_dt(_now_vn()), exam_id, student_id))
    conn.commit()
    conn.close()
    return {"message": "Đã từ chối yêu cầu vào thi muộn."}


@exam_router.post("/teacher/exams/{exam_id}/force-lock/{student_id}")
async def force_lock_student_attempt(
    exam_id: int,
    student_id: int,
    teacher: dict = Depends(require_teacher_or_owner),
):
    """Giáo viên đình chỉ & khóa bài thi ngay lập tức đối với 1 học sinh đang làm bài."""
    conn = get_connection()
    cursor = conn.cursor()
    ex = _fetch_teacher_exam_or_404(cursor, exam_id, teacher)

    cursor.execute(
        "SELECT * FROM exam_attempts WHERE exam_id = ? AND student_id = ?",
        (exam_id, student_id),
    )
    att_row = cursor.fetchone()
    if not att_row:
        conn.close()
        raise HTTPException(status_code=404, detail="Học sinh chưa vào phòng thi.")
    att = dict(att_row)
    if att["status"] != "in_progress":
        conn.close()
        return {"message": "Bài thi của học sinh này đã kết thúc trước đó."}

    now = _now_vn()
    questions = _parse_questions_safe(ex.get("questions_json"))
    vmap = _parse_json_dict(att.get("variant_map_json"))
    draft = _parse_json_dict(att.get("draft_answers_json"))
    correct_cnt, total_q, score_10, norm_ans = _grade_attempt(questions, vmap, draft)
    st_dt = _parse_local_dt(att.get("started_at"))
    spent = int(max(0, (now - st_dt).total_seconds())) if st_dt else 0

    cursor.execute("""
        INSERT INTO exam_violations (attempt_id, exam_id, student_id, violation_type, detail)
        VALUES (?, ?, ?, 'teacher_force_lock', 'Giáo viên giám thị đình chỉ thi trực tiếp')
    """, (att["id"], exam_id, student_id))
    new_v = int(att.get("violation_count") or 0) + 1
    cursor.execute("""
        UPDATE exam_attempts
        SET answers_json = ?, correct_count = ?, total_questions = ?, score_10 = ?,
            status = 'locked_cheat', violation_count = ?, submitted_at = ?, time_spent_seconds = ?
        WHERE id = ?
    """, (json.dumps(norm_ans), correct_cnt, total_q, score_10, new_v, _fmt_dt(now), spent, att["id"]))
    conn.commit()
    conn.close()
    return {"message": f"Đã đình chỉ và khóa bài thi của {att['student_name']} ({score_10}/10đ)."}


@exam_router.delete("/teacher/exams/{exam_id}")
async def delete_teacher_exam(exam_id: int, teacher: dict = Depends(require_teacher_or_owner)):
    conn = get_connection()
    cursor = conn.cursor()
    _fetch_teacher_exam_or_404(cursor, exam_id, teacher)
    cursor.execute("DELETE FROM exam_late_permissions WHERE exam_id = ?", (exam_id,))
    cursor.execute("DELETE FROM exam_violations WHERE exam_id = ?", (exam_id,))
    cursor.execute("DELETE FROM exam_attempts WHERE exam_id = ?", (exam_id,))
    cursor.execute("DELETE FROM class_exams WHERE id = ?", (exam_id,))
    conn.commit()
    conn.close()
    return {"message": "Đã xóa kì thi thành công."}


def _collect_single_exam_report(conn, ex: dict) -> dict:
    _auto_finalize_expired_attempts(conn, ex)
    cursor = conn.cursor()
    questions = _parse_questions_safe(ex.get("questions_json"))
    now = _now_vn()

    cursor.execute("""
        SELECT u.id AS student_id, u.full_name, u.email
        FROM class_members cm
        JOIN users u ON cm.student_id = u.id
        WHERE cm.class_id = ? AND (cm.status = 'approved' OR cm.status IS NULL)
        ORDER BY u.full_name ASC
    """, (ex["class_id"],))
    members = [dict(r) for r in cursor.fetchall()]

    cursor.execute("SELECT * FROM exam_attempts WHERE exam_id = ?", (ex["id"],))
    attempts_by_stu = {int(r["student_id"]): dict(r) for r in cursor.fetchall()}

    cursor.execute("SELECT * FROM exam_late_permissions WHERE exam_id = ? ORDER BY requested_at DESC", (ex["id"],))
    late_by_stu = {int(r["student_id"]): dict(r) for r in cursor.fetchall()}
    late_requests = [
        {**d}
        for d in late_by_stu.values()
        if d.get("status") == "pending" and int(d["student_id"]) not in attempts_by_stu
    ]

    cursor.execute("""
        SELECT * FROM exam_violations
        WHERE exam_id = ?
        ORDER BY occurred_at ASC, id ASC
    """, (ex["id"],))
    viols_by_stu: Dict[int, List[dict]] = {}
    for v in cursor.fetchall():
        vd = dict(v)
        vd["violation_label"] = _violation_label_vi(vd["violation_type"])
        viols_by_stu.setdefault(int(vd["student_id"]), []).append(vd)

    q_correct_counts = {int(q["id"]): 0 for q in questions}
    q_attempt_counts = {int(q["id"]): 0 for q in questions}

    rows = []
    submitted_scores = []
    for m in members:
        sid = int(m["student_id"])
        att = attempts_by_stu.get(sid)
        stu_viols = viols_by_stu.get(sid, [])
        late_perm = late_by_stu.get(sid)
        if att:
            status_val = att["status"]
            score_val = float(att["score_10"] or 0.0)
            is_done = status_val in ("submitted", "auto_submitted_timeout", "locked_cheat")
            hb_dt = _parse_local_dt(att.get("last_heartbeat_at"))
            is_online = bool(status_val == "in_progress" and hb_dt and (now - hb_dt).total_seconds() <= 15)
            if is_done:
                submitted_scores.append(score_val)
                vmap = _parse_json_dict(att.get("variant_map_json"))
                opt_orders = vmap.get("opt_orders") or {}
                ans_dict = _parse_json_dict(att.get("answers_json"))
                for q in questions:
                    qid = int(q["id"])
                    q_attempt_counts[qid] += 1
                    qtype = get_question_type(q)
                    if str(qid) in ans_dict:
                        raw_pick = ans_dict[str(qid)]
                        if qtype == "true_false":
                            orig_stmts = q.get("statements") or []
                            perm = opt_orders.get(str(qid)) or list(range(len(orig_stmts)))
                            if isinstance(raw_pick, dict) and orig_stmts:
                                matched = 0
                                for disp_si_str, picked_raw in raw_pick.items():
                                    try:
                                        disp_si = int(disp_si_str)
                                    except (TypeError, ValueError):
                                        continue
                                    if 0 <= disp_si < len(perm):
                                        b = parse_bool_choice(picked_raw)
                                        if b is not None and b == bool(orig_stmts[perm[disp_si]].get("answer", False)):
                                            matched += 1
                                if matched == len(orig_stmts):
                                    q_correct_counts[qid] += 1
                        else:
                            if not isinstance(raw_pick, (dict, list, bool)):
                                try:
                                    disp_pick = int(raw_pick)
                                except (TypeError, ValueError):
                                    disp_pick = -1
                                perm = opt_orders.get(str(qid)) or list(range(len(q.get("options") or [])))
                                if 0 <= disp_pick < len(perm) and perm[disp_pick] == int(q.get("answer") or 0):
                                    q_correct_counts[qid] += 1
            rows.append({
                "student_id": sid,
                "student_name": m["full_name"],
                "email": m["email"],
                "attempt_id": att["id"],
                "variant_code": att["variant_code"],
                "status": status_val,
                "status_label": _status_label_vi(status_val),
                "is_online_now": is_online,
                "away_seconds_total": int(att.get("away_seconds_total") or 0),
                "last_heartbeat_at": att.get("last_heartbeat_at"),
                "correct_count": int(att["correct_count"] or 0),
                "total_questions": int(att["total_questions"] or len(questions)),
                "score_10": round(score_val, 2),
                "violation_count": int(att["violation_count"] or 0),
                "started_at": att["started_at"],
                "submitted_at": att.get("submitted_at"),
                "time_spent_seconds": int(att.get("time_spent_seconds") or 0),
                "violations": stu_viols,
                "late_permission": late_perm,
            })
        else:
            rows.append({
                "student_id": sid,
                "student_name": m["full_name"],
                "email": m["email"],
                "attempt_id": None,
                "variant_code": "-",
                "status": "not_started",
                "status_label": _status_label_vi("not_started"),
                "is_online_now": False,
                "away_seconds_total": 0,
                "last_heartbeat_at": None,
                "correct_count": 0,
                "total_questions": len(questions),
                "score_10": None,
                "violation_count": 0,
                "started_at": None,
                "submitted_at": None,
                "time_spent_seconds": 0,
                "violations": [],
                "late_permission": late_perm,
            })

    dist = {"gioi": 0, "kha": 0, "trung_binh": 0, "yeu": 0}
    for sc in submitted_scores:
        if sc >= 8.0:
            dist["gioi"] += 1
        elif sc >= 6.5:
            dist["kha"] += 1
        elif sc >= 5.0:
            dist["trung_binh"] += 1
        else:
            dist["yeu"] += 1

    question_stats = []
    for q in questions:
        qid = int(q["id"])
        cnt = q_attempt_counts[qid]
        cor = q_correct_counts[qid]
        qtype = get_question_type(q)
        question_stats.append({
            "id": qid,
            "type": qtype,
            "question": q["question"],
            "correct_count": cor,
            "attempt_count": cnt,
            "correct_rate": round((cor * 100.0 / cnt), 1) if cnt > 0 else 0.0,
        })

    meta = _serialize_exam_meta(ex, now)
    meta["class_name"] = ex.get("class_name", "")
    meta["class_code"] = ex.get("class_code", "")

    return {
        "exam": meta,
        "summary": {
            "total_students": len(members),
            "submitted_count": len(submitted_scores),
            "in_progress_count": sum(1 for r in rows if r["status"] == "in_progress"),
            "avg_score": round(sum(submitted_scores) / len(submitted_scores), 2) if submitted_scores else 0.0,
            "max_score": round(max(submitted_scores), 2) if submitted_scores else 0.0,
            "min_score": round(min(submitted_scores), 2) if submitted_scores else 0.0,
            "distribution": dist,
            "total_violations": sum(r["violation_count"] for r in rows),
            "cheat_locked_count": sum(1 for r in rows if r["status"] == "locked_cheat"),
            "pending_late_count": len(late_requests),
        },
        "late_requests": late_requests,
        "students": rows,
        "question_stats": question_stats,
    }


@exam_router.get("/teacher/exams/{exam_id}/results")
async def get_teacher_exam_results(exam_id: int, teacher: dict = Depends(require_teacher_or_owner)):
    conn = get_connection()
    cursor = conn.cursor()
    ex = _fetch_teacher_exam_or_404(cursor, exam_id, teacher)
    report = _collect_single_exam_report(conn, ex)
    conn.close()
    return report


@exam_router.post("/teacher/exams/{exam_id}/reset-attempt/{student_id}")
async def reset_student_exam_attempt(
    exam_id: int,
    student_id: int,
    teacher: dict = Depends(require_teacher_or_owner),
):
    conn = get_connection()
    cursor = conn.cursor()
    _fetch_teacher_exam_or_404(cursor, exam_id, teacher)
    cursor.execute("DELETE FROM exam_violations WHERE exam_id = ? AND student_id = ?", (exam_id, student_id))
    cursor.execute("DELETE FROM exam_attempts WHERE exam_id = ? AND student_id = ?", (exam_id, student_id))
    # Cho phép vào thi lại kể cả khi cổng đang khóa
    cursor.execute("SELECT id, full_name FROM users WHERE id = ?", (student_id,))
    stu = cursor.fetchone()
    if stu:
        now_str = _fmt_dt(_now_vn())
        cursor.execute("SELECT id FROM exam_late_permissions WHERE exam_id = ? AND student_id = ?", (exam_id, student_id))
        if cursor.fetchone():
            cursor.execute(
                "UPDATE exam_late_permissions SET status = 'approved', decided_at = ? WHERE exam_id = ? AND student_id = ?",
                (now_str, exam_id, student_id),
            )
        else:
            cursor.execute(
                "INSERT INTO exam_late_permissions (exam_id, student_id, student_name, status, reason, decided_at) VALUES (?, ?, ?, 'approved', 'GV cấp quyền thi lại', ?)",
                (exam_id, student_id, stu["full_name"], now_str),
            )
    conn.commit()
    conn.close()
    return {"message": "Đã đặt lại lượt thi và cấp quyền vào thi lại cho học sinh."}


@exam_router.get("/teacher/exams/{exam_id}/export-excel")
async def export_single_exam_excel(exam_id: int, teacher: dict = Depends(require_teacher_or_owner)):
    conn = get_connection()
    cursor = conn.cursor()
    ex = _fetch_teacher_exam_or_404(cursor, exam_id, teacher)
    report = _collect_single_exam_report(conn, ex)
    conn.close()

    exam_info = report["exam"]
    summary = report["summary"]
    students = report["students"]
    q_stats = report["question_stats"]

    headers_1 = [
        "STT", "Họ và tên", "Email", "Mã đề", "Trạng thái",
        "Số câu đúng", "Tổng câu", "Điểm (thang 10)", "Thời gian làm (s)",
        "Rời phòng thi (s)", "Số vi phạm", "Chi tiết vi phạm", "Thời điểm nộp"
    ]
    rows_1 = []
    styles_1 = []
    for idx, s in enumerate(students, start=1):
        viol_txt = "; ".join(
            f"{v.get('violation_label', v.get('violation_type'))} ({v.get('occurred_at', '')})"
            for v in (s.get("violations") or [])
        )
        rows_1.append([
            idx,
            s["student_name"],
            s["email"],
            s["variant_code"],
            s["status_label"],
            s["correct_count"] if s["score_10"] is not None else "",
            s["total_questions"],
            s["score_10"] if s["score_10"] is not None else "Chưa thi",
            s["time_spent_seconds"] if s["score_10"] is not None else "",
            s.get("away_seconds_total", 0),
            s["violation_count"],
            viol_txt or "Không",
            s["submitted_at"] or "",
        ])
        if s["status"] == "locked_cheat" or s["violation_count"] > 0:
            styles_1.append(STYLE_CELL_DANGER if s["status"] == "locked_cheat" else STYLE_CELL_WARN)
        elif s["score_10"] is not None and s["score_10"] >= 8.0:
            styles_1.append(STYLE_CELL_GOOD)
        else:
            styles_1.append(None)

    headers_2 = ["Câu số", "Dạng câu", "Nội dung câu hỏi", "Số lượt làm", "Số lượt đúng trọn vẹn", "Tỷ lệ đúng (%)"]
    rows_2 = [
        [
            q["id"],
            "Đúng / Sai" if q.get("type") == "true_false" else "Trắc nghiệm (A/B/C/D)",
            q["question"],
            q["attempt_count"],
            q["correct_count"],
            q["correct_rate"],
        ]
        for q in q_stats
    ]

    xlsx_bytes = build_xlsx_bytes([
        {
            "name": "Bảng Điểm Kì Thi",
            "title": f"BẢNG ĐIỂM KÌ THI: {exam_info['title'].upper()}",
            "subtitle": (
                f"Lớp: {exam_info['class_name']} ({exam_info['class_code']}) | "
                f"Sĩ số: {summary['total_students']} | Đã nộp: {summary['submitted_count']} | "
                f"Điểm TB: {summary['avg_score']} | Vi phạm: {summary['total_violations']}"
            ),
            "headers": headers_1,
            "rows": rows_1,
            "row_styles": styles_1,
            "col_widths": [6, 26, 28, 12, 24, 13, 10, 15, 16, 16, 12, 42, 22],
        },
        {
            "name": "Thống Kê Câu Hỏi",
            "title": f"THỐNG KÊ TỶ LỆ ĐÚNG TỪNG CÂU — {exam_info['title']}",
            "subtitle": f"Tổng số câu hỏi: {exam_info['question_count']}",
            "headers": headers_2,
            "rows": rows_2,
            "col_widths": [10, 22, 50, 14, 20, 16],
        },
    ])

    safe_slug = re.sub(r"[^A-Za-z0-9_-]+", "_", exam_info["title"])[:40] or f"exam_{exam_id}"
    fname = f"BangDiem_{safe_slug}.xlsx"
    return Response(
        content=xlsx_bytes,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f"attachment; filename=\"{fname}\"; filename*=UTF-8''{quote(fname)}"},
    )


def _build_multi_exam_matrix(conn, class_id: int, exam_ids: List[int]) -> dict:
    cursor = conn.cursor()
    if exam_ids:
        placeholders = ",".join("?" for _ in exam_ids)
        cursor.execute(
            f"SELECT * FROM class_exams WHERE class_id = ? AND id IN ({placeholders}) ORDER BY start_time ASC, id ASC",
            [class_id] + [int(x) for x in exam_ids],
        )
    else:
        cursor.execute("SELECT * FROM class_exams WHERE class_id = ? ORDER BY start_time ASC, id ASC", (class_id,))
    exams = [dict(r) for r in cursor.fetchall()]

    for ex in exams:
        _auto_finalize_expired_attempts(conn, ex)

    cursor.execute("""
        SELECT u.id AS student_id, u.full_name, u.email
        FROM class_members cm
        JOIN users u ON cm.student_id = u.id
        WHERE cm.class_id = ? AND (cm.status = 'approved' OR cm.status IS NULL)
        ORDER BY u.full_name ASC
    """, (class_id,))
    members = [dict(r) for r in cursor.fetchall()]

    exam_ids_actual = [int(ex["id"]) for ex in exams]
    attempts_map: Dict[Tuple[int, int], dict] = {}
    if exam_ids_actual:
        ph = ",".join("?" for _ in exam_ids_actual)
        cursor.execute(f"SELECT * FROM exam_attempts WHERE exam_id IN ({ph})", exam_ids_actual)
        for r in cursor.fetchall():
            d = dict(r)
            attempts_map[(int(d["student_id"]), int(d["exam_id"]))] = d

    cursor.execute("""
        SELECT student_id, ai_comment, created_at
        FROM exam_ai_reviews
        WHERE class_id = ? AND student_id IS NOT NULL
        ORDER BY id DESC
    """, (class_id,))
    latest_ai_by_stu: Dict[int, str] = {}
    for r in cursor.fetchall():
        sid = int(r["student_id"])
        if sid not in latest_ai_by_stu:
            latest_ai_by_stu[sid] = r["ai_comment"]

    student_series = []
    for m in members:
        sid = int(m["student_id"])
        per_exam = []
        valid_scores = []
        total_viols = 0
        locked_cnt = 0
        for ex in exams:
            eid = int(ex["id"])
            att = attempts_map.get((sid, eid))
            if att and att["status"] in ("submitted", "auto_submitted_timeout", "locked_cheat"):
                sc = round(float(att["score_10"] or 0.0), 2)
                valid_scores.append(sc)
                total_viols += int(att.get("violation_count") or 0)
                if att["status"] == "locked_cheat":
                    locked_cnt += 1
                per_exam.append({
                    "exam_id": eid,
                    "exam_title": ex["title"],
                    "score_10": sc,
                    "status": att["status"],
                    "violation_count": int(att.get("violation_count") or 0),
                    "variant_code": att.get("variant_code") or "-",
                })
            else:
                per_exam.append({
                    "exam_id": eid,
                    "exam_title": ex["title"],
                    "score_10": None,
                    "status": att["status"] if att else "not_started",
                    "violation_count": int(att.get("violation_count") or 0) if att else 0,
                    "variant_code": att.get("variant_code") if att else "-",
                })

        avg_sc = round(sum(valid_scores) / len(valid_scores), 2) if valid_scores else None
        delta = round(valid_scores[-1] - valid_scores[0], 2) if len(valid_scores) >= 2 else 0.0
        if len(valid_scores) < 2:
            trend = "Chưa đủ dữ liệu"
        elif delta >= 0.5:
            trend = f"Tiến bộ (+{delta})"
        elif delta <= -0.5:
            trend = f"Giảm sút ({delta})"
        else:
            trend = f"Ổn định ({delta:+.2f})"

        student_series.append({
            "student_id": sid,
            "student_name": m["full_name"],
            "email": m["email"],
            "per_exam": per_exam,
            "completed_exams": len(valid_scores),
            "avg_score": avg_sc,
            "delta": delta,
            "trend": trend,
            "total_violations": total_viols,
            "cheat_locked_count": locked_cnt,
            "latest_ai_comment": latest_ai_by_stu.get(sid, ""),
        })

    return {"exams": exams, "students": student_series}


@exam_router.post("/teacher/exams/export-multi-excel")
async def export_multi_exam_excel(
    req: MultiExamExcelRequest,
    class_id: Optional[int] = None,
    teacher: dict = Depends(require_teacher_or_owner),
):
    conn = get_connection()
    cursor = conn.cursor()
    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        raise HTTPException(status_code=404, detail="Không tìm thấy lớp học.")

    matrix = _build_multi_exam_matrix(conn, cls["id"], req.exam_ids)
    conn.close()

    exams = matrix["exams"]
    if not exams:
        raise HTTPException(status_code=400, detail="Chưa có kì thi nào để xuất Excel.")

    headers_1 = (
        ["STT", "Họ và tên", "Email"]
        + [f"{ex['title']}" for ex in exams]
        + ["Số kì đã thi", "Điểm TB", "Xu hướng tiến bộ", "Tổng vi phạm", "Nhận xét AI gần nhất"]
    )
    rows_1 = []
    styles_1 = []
    for idx, stu in enumerate(matrix["students"], start=1):
        score_cells = [p["score_10"] if p["score_10"] is not None else "Vắng" for p in stu["per_exam"]]
        ai_short = re.sub(r"\s+", " ", (stu["latest_ai_comment"] or "")).strip()[:300]
        rows_1.append(
            [idx, stu["student_name"], stu["email"]]
            + score_cells
            + [
                stu["completed_exams"],
                stu["avg_score"] if stu["avg_score"] is not None else "",
                stu["trend"],
                stu["total_violations"],
                ai_short or "Chưa chạy nhận xét AI",
            ]
        )
        if stu["cheat_locked_count"] > 0 or stu["total_violations"] > 0:
            styles_1.append(STYLE_CELL_DANGER if stu["cheat_locked_count"] > 0 else STYLE_CELL_WARN)
        elif stu["avg_score"] is not None and stu["avg_score"] >= 8.0:
            styles_1.append(STYLE_CELL_GOOD)
        else:
            styles_1.append(None)

    headers_2 = ["STT", "Tên kì thi", "Thời gian mở", "Thời gian đóng", "Thời lượng (phút)", "Số câu hỏi", "Trộn đề"]
    rows_2 = [
        [
            idx,
            ex["title"],
            ex["start_time"],
            ex["end_time"],
            int(ex.get("duration_minutes") or 45),
            len(_parse_questions_safe(ex.get("questions_json"))),
            "Có" if int(ex.get("shuffle_questions") or 0) == 1 else "Không",
        ]
        for idx, ex in enumerate(exams, start=1)
    ]

    xlsx_bytes = build_xlsx_bytes([
        {
            "name": "Tổng Hợp Nhiều Kì Thi",
            "title": f"BẢNG ĐIỂM TỔNG HỢP {len(exams)} KÌ THI — LỚP {cls['class_name'].upper()}",
            "subtitle": f"Mã lớp: {cls['class_code']} | Sĩ số: {len(matrix['students'])} học sinh",
            "headers": headers_1,
            "rows": rows_1,
            "row_styles": styles_1,
        },
        {
            "name": "Danh Sách Kì Thi",
            "title": f"THÔNG TIN CÁC KÌ THI — LỚP {cls['class_name']}",
            "headers": headers_2,
            "rows": rows_2,
            "col_widths": [6, 36, 22, 22, 16, 14, 12],
        },
    ])

    fname = f"TongHopDiem_{cls['class_code']}_{len(exams)}KiThi.xlsx"
    return Response(
        content=xlsx_bytes,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f"attachment; filename=\"{fname}\"; filename*=UTF-8''{quote(fname)}"},
    )


def _heuristic_student_review(stu: dict, exams: List[dict]) -> str:
    scores = [p["score_10"] for p in stu["per_exam"] if p["score_10"] is not None]
    if not scores:
        return (
            f"**{stu['student_name']}** chưa tham gia kì thi nào trong {len(exams)} kì thi được chọn. "
            "Cần nhắc nhở học sinh hoàn thành đầy đủ các bài kiểm tra."
        )
    avg_s = stu["avg_score"] or 0.0
    max_s = max(scores)
    min_s = min(scores)
    lines = [
        f"### Nhận xét học tập: {stu['student_name']}",
        f"- **Tham gia:** {len(scores)}/{len(exams)} kì thi | **Điểm trung bình:** **{avg_s:.2f}/10** (Cao nhất: {max_s:.2f}, Thấp nhất: {min_s:.2f}).",
        f"- **Xu hướng:** {stu['trend']}.",
    ]
    if avg_s >= 8.0:
        lines.append("- **Đánh giá năng lực:** Nắm chắc kiến thức trọng tâm và giữ phong độ tốt. Nên luyện thêm các câu vận dụng cao để đạt điểm 9.5–10.")
    elif avg_s >= 6.5:
        lines.append("- **Đánh giá năng lực:** Nền tảng ở mức Khá, tuy nhiên còn mất điểm ở một số câu phân hóa hoặc đọc đề chưa kỹ.")
    elif avg_s >= 5.0:
        lines.append("- **Đánh giá năng lực:** Đạt mức Trung bình, cần ôn tập lại hệ thống lý thuyết cốt lõi và làm lại các câu hay sai.")
    else:
        lines.append("- **Đánh giá năng lực:** Kết quả còn thấp (< 5.0), cần kèm cặp sát sao và củng cố kiến thức nền ngay.")

    if stu["total_violations"] > 0:
        lines.append(f"- **Lưu ý kỷ luật phòng thi:** Ghi nhận **{stu['total_violations']}** cảnh báo chống gian lận" + (" (từng bị khóa bài thi)." if stu["cheat_locked_count"] > 0 else "."))
    else:
        lines.append("- **Kỷ luật phòng thi:** Nghiêm túc, không ghi nhận vi phạm chuyển tab/tiện ích.")
    return "\n".join(lines)


def _heuristic_class_review(cls: dict, matrix: dict) -> str:
    exams = matrix["exams"]
    students = matrix["students"]
    avgs = [s["avg_score"] for s in students if s["avg_score"] is not None]
    class_avg = round(sum(avgs) / len(avgs), 2) if avgs else 0.0
    improving = [s for s in students if s["delta"] >= 0.5]
    declining = [s for s in students if s["delta"] <= -0.5]
    at_risk = [s for s in students if s["avg_score"] is not None and s["avg_score"] < 5.0]
    violators = [s for s in students if s["total_violations"] > 0]

    exam_avgs_txt = []
    for idx, ex in enumerate(exams):
        sc_list = [s["per_exam"][idx]["score_10"] for s in students if s["per_exam"][idx]["score_10"] is not None]
        ex_avg = round(sum(sc_list) / len(sc_list), 2) if sc_list else 0.0
        exam_avgs_txt.append(f"  - **{ex['title']}**: TB **{ex_avg:.2f}** ({len(sc_list)}/{len(students)} em dự thi)")

    top_names = ", ".join(
        f"{s['student_name']} ({s['avg_score']:.2f})"
        for s in sorted([x for x in students if x["avg_score"] is not None], key=lambda x: x["avg_score"], reverse=True)[:3]
    ) or "Chưa có dữ liệu"

    return "\n".join([
        f"## Báo Cáo Phân Tích AI Tổng Hợp {len(exams)} Kì Thi — Lớp {cls['class_name']}",
        f"- **Điểm trung bình chung toàn lớp:** **{class_avg:.2f}/10** trên tổng số **{len(students)}** học sinh.",
        "- **Diễn biến điểm qua từng kì thi:**",
        *exam_avgs_txt,
        f"- **Nhóm học sinh dẫn đầu:** {top_names}.",
        f"- **Xu hướng tiến bộ:** Có **{len(improving)}** học sinh tăng từ +0.5 điểm trở lên; **{len(declining)}** học sinh có dấu hiệu giảm điểm cần lưu ý.",
        f"- **Nhóm cần phụ đạo (TB < 5.0):** {len(at_risk)} học sinh" + (f" ({', '.join(s['student_name'] for s in at_risk[:5])})" if at_risk else " — không có") + ".",
        f"- **Kỷ luật phòng thi:** {len(violators)} học sinh phát sinh cảnh báo chuyển web/tiện ích." if violators else "- **Kỷ luật phòng thi:** Toàn lớp chấp hành nghiêm túc quy chế thi.",
        "- **Đề xuất cho Giáo viên:** Tổ chức chữa kỹ các câu có tỷ lệ sai cao trong các kì thi vừa qua, đồng thời giao bài ôn bổ sung cho nhóm học sinh giảm điểm hoặc dưới trung bình.",
    ])


@exam_router.post("/teacher/exams/ai-analyze")
async def ai_analyze_multi_exams(
    req: MultiExamAiAnalyzeRequest,
    class_id: Optional[int] = None,
    teacher: dict = Depends(require_teacher_or_owner),
):
    conn = get_connection()
    cursor = conn.cursor()
    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        raise HTTPException(status_code=404, detail="Không tìm thấy lớp học.")

    matrix = _build_multi_exam_matrix(conn, cls["id"], req.exam_ids)
    exams = matrix["exams"]
    if not exams:
        conn.close()
        raise HTTPException(status_code=400, detail="Chưa có kì thi nào để AI phân tích.")

    api_key = (req.api_key or "").strip() or os.environ.get("GEMINI_API_KEY", "").strip() or get_setting("api_key", "").strip()
    model_name = (req.model_name or "").strip() or os.environ.get("GEMINI_MODEL", "").strip() or get_setting("model_name", "").strip() or "gemini-3.5-flash-lite"

    exam_ids_used = [int(ex["id"]) for ex in exams]

    if req.student_id is not None:
        target_stu = next((s for s in matrix["students"] if s["student_id"] == int(req.student_id)), None)
        if not target_stu:
            conn.close()
            raise HTTPException(status_code=404, detail="Không tìm thấy học sinh trong lớp.")

        series_text = "\n".join(
            f"- {p['exam_title']}: " + (f"{p['score_10']}/10 (Vi phạm: {p['violation_count']})" if p["score_10"] is not None else "Vắng thi")
            for p in target_stu["per_exam"]
        )
        prompt = (
            f"Bạn là Giáo viên Tin học giàu kinh nghiệm. Hãy phân tích chi tiết năng lực và xu hướng học tập của học sinh "
            f"'{target_stu['student_name']}' (Lớp {cls['class_name']}) dựa trên chuỗi điểm các kì thi sau:\n"
            f"{series_text}\n"
            f"Điểm trung bình: {target_stu['avg_score']} | Xu hướng: {target_stu['trend']} | Tổng vi phạm: {target_stu['total_violations']}.\n"
            "Hãy viết nhận xét ngắn gọn bằng tiếng Việt (Markdown rõ ràng gồm: Đánh giá tiến bộ, Điểm mạnh/Điểm cần khắc phục, Lời khuyên ôn thi cụ thể)."
        )
        ai_text, provider = _generate_with_failover(prompt, explicit_gemini_key=api_key, requested_model=model_name, min_len=60)
        if not ai_text:
            ai_text = _heuristic_student_review(target_stu, exams)
            provider = "heuristic:internal"

        cursor.execute("""
            INSERT INTO exam_ai_reviews (class_id, teacher_id, student_id, exam_ids_json, summary_metrics_json, ai_comment, provider)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        """, (
            cls["id"],
            teacher["id"],
            target_stu["student_id"],
            json.dumps(exam_ids_used),
            json.dumps({"avg_score": target_stu["avg_score"], "trend": target_stu["trend"]}, ensure_ascii=False),
            ai_text,
            provider,
        ))
        conn.commit()
        conn.close()
        return {
            "scope": "student",
            "student_id": target_stu["student_id"],
            "student_name": target_stu["student_name"],
            "ai_comment": ai_text,
            "provider": provider,
        }

    lines_summary = []
    for stu in matrix["students"]:
        scores_str = ", ".join(
            f"{p['exam_title']}: {p['score_10'] if p['score_10'] is not None else 'Vắng'}"
            for p in stu["per_exam"]
        )
        lines_summary.append(
            f"- {stu['student_name']} | TB: {stu['avg_score']} | {stu['trend']} | Vi phạm: {stu['total_violations']} | Chi tiết: [{scores_str}]"
        )

    prompt = (
        f"Bạn là Giáo viên chủ nhiệm & Tổ trưởng Tin học. Hãy phân tích kết quả của Lớp {cls['class_name']} qua {len(exams)} kì thi:\n"
        + "\n".join(lines_summary[:60])
        + "\nHãy viết báo cáo tổng hợp bằng tiếng Việt (Markdown) gồm:\n"
        "1. Đánh giá chung phong độ & sự tiến bộ của lớp qua từng kì thi.\n"
        "2. Tuyên dương nhóm học sinh dẫn đầu / tiến bộ vượt bậc.\n"
        "3. Cảnh báo nhóm học sinh giảm điểm, điểm thấp hoặc có vi phạm gian lận.\n"
        "4. Đề xuất kế hoạch giảng dạy và ôn tập tiếp theo cho giáo viên."
    )
    class_ai_text, provider = _generate_with_failover(prompt, explicit_gemini_key=api_key, requested_model=model_name, min_len=80)
    if not class_ai_text:
        class_ai_text = _heuristic_class_review(cls, matrix)
        provider = "heuristic:internal"

    cursor.execute("""
        INSERT INTO exam_ai_reviews (class_id, teacher_id, student_id, exam_ids_json, summary_metrics_json, ai_comment, provider)
        VALUES (?, ?, NULL, ?, ?, ?, ?)
    """, (
        cls["id"],
        teacher["id"],
        json.dumps(exam_ids_used),
        json.dumps({"exam_count": len(exams), "student_count": len(matrix["students"])}, ensure_ascii=False),
        class_ai_text,
        provider,
    ))

    student_reviews = []
    if req.save_to_students:
        for stu in matrix["students"]:
            stu_comment = _heuristic_student_review(stu, exams)
            cursor.execute("""
                INSERT INTO exam_ai_reviews (class_id, teacher_id, student_id, exam_ids_json, summary_metrics_json, ai_comment, provider)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            """, (
                cls["id"],
                teacher["id"],
                stu["student_id"],
                json.dumps(exam_ids_used),
                json.dumps({"avg_score": stu["avg_score"], "trend": stu["trend"]}, ensure_ascii=False),
                stu_comment,
                "heuristic:batch",
            ))
            student_reviews.append({
                "student_id": stu["student_id"],
                "student_name": stu["student_name"],
                "avg_score": stu["avg_score"],
                "trend": stu["trend"],
                "ai_comment": stu_comment,
            })

    conn.commit()
    conn.close()
    return {
        "scope": "class",
        "class_comment": class_ai_text,
        "provider": provider,
        "student_reviews": student_reviews,
        "matrix": {
            "exams": [{"id": e["id"], "title": e["title"], "start_time": e["start_time"]} for e in exams],
            "students": matrix["students"],
        },
    }


@exam_router.get("/teacher/exams/ai-reviews")
async def get_teacher_exam_ai_reviews(class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    conn = get_connection()
    cursor = conn.cursor()
    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        return {"exams": [], "students": [], "class_reviews": []}

    matrix = _build_multi_exam_matrix(conn, cls["id"], [])
    cursor.execute("""
        SELECT id, exam_ids_json, ai_comment, provider, created_at
        FROM exam_ai_reviews
        WHERE class_id = ? AND student_id IS NULL
        ORDER BY id DESC
        LIMIT 5
    """, (cls["id"],))
    class_reviews = [dict(r) for r in cursor.fetchall()]
    conn.close()
    return {
        "exams": [{"id": e["id"], "title": e["title"], "start_time": e["start_time"]} for e in matrix["exams"]],
        "students": matrix["students"],
        "class_reviews": class_reviews,
    }


# ============================================================================
# STUDENT EXAM ENDPOINTS (KHÓA CỔNG VÀO THI + TRỘN ĐỀ + CHỐNG GIAN LẬN 7 LỚP)
# ============================================================================

def _verify_student_in_exam_class(cursor, exam_id: int, student_id: int) -> dict:
    cursor.execute("""
        SELECT ce.*, c.class_name, c.class_code, u.full_name AS teacher_name
        FROM class_exams ce
        JOIN classes c ON ce.class_id = c.id
        JOIN users u ON c.teacher_id = u.id
        JOIN class_members cm ON cm.class_id = c.id
        WHERE ce.id = ? AND cm.student_id = ? AND (cm.status = 'approved' OR cm.status IS NULL)
    """, (exam_id, student_id))
    row = cursor.fetchone()
    if not row:
        raise HTTPException(status_code=403, detail="Bạn không có quyền truy cập kì thi này.")
    return dict(row)


@exam_router.get("/student/exams")
async def list_student_exams(student: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute("""
        SELECT class_id FROM class_members
        WHERE student_id = ? AND (status = 'approved' OR status IS NULL)
    """, (student["id"],))
    mem = cursor.fetchone()
    if not mem:
        conn.close()
        return {"exams": [], "ai_reviews": [], "server_now": _fmt_dt(_now_vn())}

    class_id = mem["class_id"]
    cursor.execute("""
        SELECT ce.*, c.class_name, u.full_name AS teacher_name
        FROM class_exams ce
        JOIN classes c ON ce.class_id = c.id
        JOIN users u ON c.teacher_id = u.id
        WHERE ce.class_id = ?
        ORDER BY ce.start_time DESC, ce.id DESC
    """, (class_id,))
    exams = [dict(r) for r in cursor.fetchall()]

    for ex in exams:
        _auto_finalize_expired_attempts(conn, ex)

    now = _now_vn()
    out = []
    for ex in exams:
        cursor.execute(
            "SELECT * FROM exam_attempts WHERE exam_id = ? AND student_id = ?",
            (ex["id"], student["id"]),
        )
        att_row = cursor.fetchone()
        att = dict(att_row) if att_row else None

        cursor.execute(
            "SELECT status, reason, extra_minutes, requested_at, decided_at FROM exam_late_permissions WHERE exam_id = ? AND student_id = ?",
            (ex["id"], student["id"]),
        )
        lp_row = cursor.fetchone()
        late_perm = dict(lp_row) if lp_row else None

        meta = _serialize_exam_meta(ex, now)
        meta.update({
            "teacher_name": ex["teacher_name"],
            "class_name": ex["class_name"],
            "late_permission": late_perm,
            "attempt": {
                "status": att["status"],
                "status_label": _status_label_vi(att["status"]),
                "variant_code": att["variant_code"],
                "score_10": att["score_10"],
                "correct_count": att["correct_count"],
                "total_questions": att["total_questions"],
                "violation_count": att["violation_count"],
                "started_at": att["started_at"],
                "expires_at": att["expires_at"],
                "submitted_at": att.get("submitted_at"),
            } if att else None,
        })
        out.append(meta)

    cursor.execute("""
        SELECT id, ai_comment, provider, created_at
        FROM exam_ai_reviews
        WHERE class_id = ? AND student_id = ?
        ORDER BY id DESC
        LIMIT 3
    """, (class_id, student["id"]))
    ai_reviews = [dict(r) for r in cursor.fetchall()]

    conn.close()
    return {"exams": out, "ai_reviews": ai_reviews, "server_now": _fmt_dt(now)}


@exam_router.post("/student/exams/{exam_id}/request-late-entry")
async def request_student_late_entry(
    exam_id: int,
    req: LateEntryRequest,
    student: dict = Depends(get_current_user),
):
    """Học sinh xin phép Giáo viên vào phòng thi sau khi cổng đã khóa."""
    conn = get_connection()
    cursor = conn.cursor()
    ex = _verify_student_in_exam_class(cursor, exam_id, student["id"])

    now = _now_vn()
    ex_state = _compute_exam_state(ex, now)
    if ex_state in ("ended", "locked"):
        conn.close()
        raise HTTPException(status_code=400, detail="Kì thi đã kết thúc hoặc bị khóa, không thể xin vào muộn.")

    reason = (req.reason or "").strip() or "Em vào muộn, xin phép Thầy/Cô cho em vào phòng thi."
    now_str = _fmt_dt(now)
    cursor.execute("SELECT id, status FROM exam_late_permissions WHERE exam_id = ? AND student_id = ?", (exam_id, student["id"]))
    existing = cursor.fetchone()
    if existing:
        if existing["status"] == "approved":
            conn.close()
            return {"status": "approved", "message": "Giáo viên đã cho phép em vào thi rồi! Hãy bấm Vào Phòng Thi ngay."}
        cursor.execute("""
            UPDATE exam_late_permissions
            SET status = 'pending', reason = ?, requested_at = ?
            WHERE exam_id = ? AND student_id = ?
        """, (reason[:300], now_str, exam_id, student["id"]))
    else:
        cursor.execute("""
            INSERT INTO exam_late_permissions (exam_id, student_id, student_name, status, reason, requested_at)
            VALUES (?, ?, ?, 'pending', ?, ?)
        """, (exam_id, student["id"], student["full_name"], reason[:300], now_str))
    conn.commit()
    conn.close()
    return {"status": "pending", "message": "Đã gửi yêu cầu xin vào thi muộn tới Giáo viên!"}


@exam_router.post("/student/exams/{exam_id}/start")
async def start_student_exam(exam_id: int, student: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor()
    ex = _verify_student_in_exam_class(cursor, exam_id, student["id"])
    _auto_finalize_expired_attempts(conn, ex)

    now = _now_vn()
    questions = _parse_questions_safe(ex.get("questions_json"))

    cursor.execute(
        "SELECT * FROM exam_attempts WHERE exam_id = ? AND student_id = ?",
        (exam_id, student["id"]),
    )
    att_row = cursor.fetchone()
    if att_row:
        att = dict(att_row)
        if att["status"] in ("submitted", "auto_submitted_timeout", "locked_cheat"):
            conn.close()
            return {
                "already_finished": True,
                "status": att["status"],
                "status_label": _status_label_vi(att["status"]),
                "score_10": att["score_10"],
                "correct_count": att["correct_count"],
                "total_questions": att["total_questions"],
                "variant_code": att["variant_code"],
                "violation_count": att["violation_count"],
            }

        # Kiểm tra xem có tab/thiết bị khác đang chạy song song không
        new_token = secrets.token_hex(16)
        new_viol_cnt = int(att.get("violation_count") or 0)
        hb_dt = _parse_local_dt(att.get("last_heartbeat_at"))
        old_tok = (att.get("active_session_token") or "").strip()
        if old_tok and hb_dt and (now - hb_dt).total_seconds() <= 12:
            cursor.execute("""
                INSERT INTO exam_violations (attempt_id, exam_id, student_id, violation_type, detail)
                VALUES (?, ?, ?, 'multi_device_or_tab', 'Phát hiện mở thêm phiên thi thứ 2 khi phiên cũ đang hoạt động')
            """, (att["id"], exam_id, student["id"]))
            new_viol_cnt += 1

        cursor.execute("""
            UPDATE exam_attempts
            SET active_session_token = ?, last_heartbeat_at = ?, violation_count = ?
            WHERE id = ?
        """, (new_token, _fmt_dt(now), new_viol_cnt, att["id"]))
        conn.commit()

        exp_dt = _parse_local_dt(att["expires_at"]) or now
        rem_sec = max(0, int((exp_dt - now).total_seconds()))
        vmap = _parse_json_dict(att["variant_map_json"])
        draft = _parse_json_dict(att.get("draft_answers_json"))
        rendered_qs = _render_questions_for_student(questions, vmap, include_answers=False)
        conn.close()
        return {
            "already_finished": False,
            "exam_id": exam_id,
            "session_token": new_token,
            "student_name": student["full_name"],
            "student_email": student.get("email", ""),
            "title": ex["title"],
            "teacher_name": ex["teacher_name"],
            "class_name": ex["class_name"],
            "variant_code": att["variant_code"],
            "duration_minutes": int(ex.get("duration_minutes") or 45),
            "remaining_seconds": rem_sec,
            "expires_at": att["expires_at"],
            "anti_cheat_enabled": int(ex.get("anti_cheat_enabled") or 0) == 1,
            "max_violations": int(ex.get("max_violations") or 3),
            "require_fullscreen": int(ex.get("require_fullscreen") or 0) == 1,
            "block_ai_extensions": int(ex.get("block_ai_extensions") or 0) == 1,
            "one_question_per_page": int(ex.get("one_question_per_page") or 0) == 1,
            "violation_count": new_viol_cnt,
            "draft_answers": draft,
            "questions": rendered_qs,
            "total_questions": len(rendered_qs),
        }

    ex_state = _compute_exam_state(ex, now)
    if ex_state == "upcoming":
        st_dt = _parse_local_dt(ex.get("start_time"))
        rem_sec = max(1, int((st_dt - now).total_seconds())) if st_dt else 0
        start_txt = st_dt.strftime("%H:%M ngày %d/%m/%Y") if st_dt else ex["start_time"]
        rem_txt = f" (còn {_format_countdown_vi(rem_sec)})" if rem_sec > 0 else ""
        conn.close()
        raise HTTPException(
            status_code=403,
            detail=f"Chưa tới giờ mở đề! Kì thi sẽ bắt đầu lúc {start_txt}{rem_txt}.",
        )
    if ex_state in ("ended", "locked"):
        conn.close()
        raise HTTPException(
            status_code=403,
            detail="Kì thi đã hết thời gian hoặc đã bị giáo viên khóa, không thể làm bài.",
        )

    extra_minutes = 0
    if ex_state == "entry_locked":
        cursor.execute(
            "SELECT status, extra_minutes FROM exam_late_permissions WHERE exam_id = ? AND student_id = ?",
            (exam_id, student["id"]),
        )
        lp = cursor.fetchone()
        if not lp or lp["status"] != "approved":
            entry_close = _get_entry_close_dt(ex)
            close_txt = entry_close.strftime("%H:%M") if entry_close else ex["end_time"]
            conn.close()
            raise HTTPException(
                status_code=403,
                detail=f"ENTRY_LOCKED|Cổng vào phòng thi đã khóa lúc {close_txt} (quá {int(ex.get('late_entry_minutes') or 5)} phút sau giờ bắt đầu). Không thể tự vào thi trừ khi Giáo viên cho phép!",
            )
        extra_minutes = int(lp["extra_minutes"] or 0)

    variant_code, vmap = _build_student_variant(ex, student["id"])
    dur_min = int(ex.get("duration_minutes") or 45)
    end_dt = _parse_local_dt(ex["end_time"]) or (now + timedelta(minutes=dur_min))
    exp_dt = min(now + timedelta(minutes=dur_min), end_dt + timedelta(minutes=extra_minutes))
    rem_sec = max(1, int((exp_dt - now).total_seconds()))
    session_token = secrets.token_hex(16)

    cursor.execute("""
        INSERT INTO exam_attempts (
            exam_id, student_id, student_name, variant_code, variant_map_json,
            draft_answers_json, answers_json, correct_count, total_questions,
            score_10, status, violation_count, started_at, expires_at,
            active_session_token, last_heartbeat_at, away_seconds_total
        )
        VALUES (?, ?, ?, ?, ?, '{}', '{}', 0, ?, 0, 'in_progress', 0, ?, ?, ?, ?, 0)
    """, (
        exam_id,
        student["id"],
        student["full_name"],
        variant_code,
        json.dumps(vmap),
        len(questions),
        _fmt_dt(now),
        _fmt_dt(exp_dt),
        session_token,
        _fmt_dt(now),
    ))
    conn.commit()
    conn.close()

    rendered_qs = _render_questions_for_student(questions, vmap, include_answers=False)
    return {
        "already_finished": False,
        "exam_id": exam_id,
        "session_token": session_token,
        "student_name": student["full_name"],
        "student_email": student.get("email", ""),
        "title": ex["title"],
        "teacher_name": ex["teacher_name"],
        "class_name": ex["class_name"],
        "variant_code": variant_code,
        "duration_minutes": dur_min,
        "remaining_seconds": rem_sec,
        "expires_at": _fmt_dt(exp_dt),
        "anti_cheat_enabled": int(ex.get("anti_cheat_enabled") or 0) == 1,
        "max_violations": int(ex.get("max_violations") or 3),
        "require_fullscreen": int(ex.get("require_fullscreen") or 0) == 1,
        "block_ai_extensions": int(ex.get("block_ai_extensions") or 0) == 1,
        "one_question_per_page": int(ex.get("one_question_per_page") or 0) == 1,
        "violation_count": 0,
        "draft_answers": {},
        "questions": rendered_qs,
        "total_questions": len(rendered_qs),
    }


@exam_router.post("/student/exams/{exam_id}/heartbeat")
async def heartbeat_student_exam(
    exam_id: int,
    req: HeartbeatRequest,
    student: dict = Depends(get_current_user),
):
    """Nhịp tim giám sát 5 giây: kiểm tra đơn phiên (chống 2 máy/2 tab), mất tín hiệu và khóa nóng từ GV."""
    conn = get_connection()
    cursor = conn.cursor()
    ex = _verify_student_in_exam_class(cursor, exam_id, student["id"])
    _auto_finalize_expired_attempts(conn, ex)

    cursor.execute(
        "SELECT * FROM exam_attempts WHERE exam_id = ? AND student_id = ?",
        (exam_id, student["id"]),
    )
    att_row = cursor.fetchone()
    if not att_row:
        conn.close()
        raise HTTPException(status_code=404, detail="Không tìm thấy phiên thi.")
    att = dict(att_row)

    if att["status"] != "in_progress":
        conn.close()
        return {
            "locked": True,
            "session_conflict": False,
            "status": att["status"],
            "status_label": _status_label_vi(att["status"]),
            "score_10": att["score_10"],
            "violation_count": att["violation_count"],
        }

    stored_tok = (att.get("active_session_token") or "").strip()
    req_tok = (req.session_token or "").strip()
    if stored_tok and req_tok and stored_tok != req_tok:
        conn.close()
        return {
            "locked": True,
            "session_conflict": True,
            "status": "in_progress",
            "message": "Phát hiện tài khoản vừa mở phòng thi ở tab hoặc thiết bị khác. Phiên làm bài này bị vô hiệu hóa!",
        }

    now = _now_vn()
    last_hb = _parse_local_dt(att.get("last_heartbeat_at"))
    new_viol_cnt = int(att.get("violation_count") or 0)
    if last_hb and (now - last_hb).total_seconds() > 25:
        cursor.execute("""
            INSERT INTO exam_violations (attempt_id, exam_id, student_id, violation_type, detail)
            VALUES (?, ?, ?, 'heartbeat_gap', ?)
        """, (att["id"], exam_id, student["id"], f"Mất tín hiệu phòng thi {int((now - last_hb).total_seconds())} giây"))
        new_viol_cnt += 1

    new_away = int(att.get("away_seconds_total") or 0) + max(0, int(req.away_seconds_delta or 0))
    draft_json = json.dumps(req.answers) if req.answers is not None else att.get("draft_answers_json", "{}")
    spent = max(int(att.get("time_spent_seconds") or 0), int(req.time_spent_seconds or 0))

    cursor.execute("""
        UPDATE exam_attempts
        SET last_heartbeat_at = ?, away_seconds_total = ?, violation_count = ?,
            draft_answers_json = ?, time_spent_seconds = ?
        WHERE id = ?
    """, (_fmt_dt(now), new_away, new_viol_cnt, draft_json, spent, att["id"]))
    conn.commit()

    exp_dt = _parse_local_dt(att["expires_at"]) or now
    rem_sec = max(0, int((exp_dt - now).total_seconds()))
    conn.close()
    return {
        "locked": False,
        "session_conflict": False,
        "remaining_seconds": rem_sec,
        "status": "in_progress",
        "violation_count": new_viol_cnt,
    }


@exam_router.post("/student/exams/{exam_id}/save-draft")
async def save_student_exam_draft(
    exam_id: int,
    req: SaveDraftExamRequest,
    student: dict = Depends(get_current_user),
):
    conn = get_connection()
    cursor = conn.cursor()
    ex = _verify_student_in_exam_class(cursor, exam_id, student["id"])
    _auto_finalize_expired_attempts(conn, ex)

    cursor.execute(
        "SELECT * FROM exam_attempts WHERE exam_id = ? AND student_id = ?",
        (exam_id, student["id"]),
    )
    att_row = cursor.fetchone()
    if not att_row:
        conn.close()
        raise HTTPException(status_code=404, detail="Chưa bắt đầu lượt thi.")
    att = dict(att_row)

    if att["status"] != "in_progress":
        conn.close()
        return {
            "locked": True,
            "status": att["status"],
            "score_10": att["score_10"],
            "message": "Bài thi đã được khóa hoặc đã nộp trước đó.",
        }

    stored_tok = (att.get("active_session_token") or "").strip()
    req_tok = (req.session_token or "").strip()
    if stored_tok and req_tok and stored_tok != req_tok:
        conn.close()
        return {"locked": True, "session_conflict": True, "message": "Phiên làm bài đã bị thay thế bởi thiết bị/tab khác."}

    cursor.execute(
        "UPDATE exam_attempts SET draft_answers_json = ?, time_spent_seconds = ?, last_heartbeat_at = ? WHERE id = ?",
        (json.dumps(req.answers or {}), int(req.time_spent_seconds or 0), _fmt_dt(_now_vn()), att["id"]),
    )
    conn.commit()
    conn.close()
    return {"locked": False, "saved": True}


@exam_router.post("/student/exams/{exam_id}/violation")
async def report_student_exam_violation(
    exam_id: int,
    req: ReportViolationRequest,
    student: dict = Depends(get_current_user),
):
    conn = get_connection()
    cursor = conn.cursor()
    ex = _verify_student_in_exam_class(cursor, exam_id, student["id"])
    _auto_finalize_expired_attempts(conn, ex)

    cursor.execute(
        "SELECT * FROM exam_attempts WHERE exam_id = ? AND student_id = ?",
        (exam_id, student["id"]),
    )
    att_row = cursor.fetchone()
    if not att_row:
        conn.close()
        raise HTTPException(status_code=404, detail="Không tìm thấy phiên thi.")
    att = dict(att_row)

    if att["status"] != "in_progress":
        conn.close()
        return {
            "locked": True,
            "status": att["status"],
            "violation_count": att["violation_count"],
            "score_10": att["score_10"],
        }

    if req.answers is not None:
        cursor.execute(
            "UPDATE exam_attempts SET draft_answers_json = ? WHERE id = ?",
            (json.dumps(req.answers), att["id"]),
        )
        att["draft_answers_json"] = json.dumps(req.answers)

    cursor.execute("""
        INSERT INTO exam_violations (attempt_id, exam_id, student_id, violation_type, detail)
        VALUES (?, ?, ?, ?, ?)
    """, (att["id"], exam_id, student["id"], req.violation_type, (req.detail or "")[:400]))

    new_count = int(att.get("violation_count") or 0) + 1
    new_away = int(att.get("away_seconds_total") or 0) + max(0, int(req.away_seconds or 0))
    cursor.execute(
        "UPDATE exam_attempts SET violation_count = ?, away_seconds_total = ?, last_heartbeat_at = ? WHERE id = ?",
        (new_count, new_away, _fmt_dt(_now_vn()), att["id"]),
    )

    anti_on = int(ex.get("anti_cheat_enabled") or 0) == 1
    max_v = int(ex.get("max_violations") or 3)
    should_lock = anti_on and max_v > 0 and new_count >= max_v

    if should_lock:
        now = _now_vn()
        questions = _parse_questions_safe(ex.get("questions_json"))
        vmap = _parse_json_dict(att.get("variant_map_json"))
        draft = req.answers if req.answers is not None else _parse_json_dict(att.get("draft_answers_json"))
        correct_cnt, total_q, score_10, norm_ans = _grade_attempt(questions, vmap, draft)
        st_dt = _parse_local_dt(att.get("started_at"))
        spent = int(req.time_spent_seconds or (max(0, (now - st_dt).total_seconds()) if st_dt else 0))

        cursor.execute("""
            UPDATE exam_attempts
            SET answers_json = ?, correct_count = ?, total_questions = ?, score_10 = ?,
                status = 'locked_cheat', submitted_at = ?, time_spent_seconds = ?
            WHERE id = ?
        """, (json.dumps(norm_ans), correct_cnt, total_q, score_10, _fmt_dt(now), spent, att["id"]))
        conn.commit()
        conn.close()
        return {
            "locked": True,
            "status": "locked_cheat",
            "violation_count": new_count,
            "max_violations": max_v,
            "score_10": score_10,
            "correct_count": correct_cnt,
            "total_questions": total_q,
            "message": f"Bài thi đã bị KHÓA tự động do vi phạm quy chế {new_count}/{max_v} lần!",
        }

    conn.commit()
    conn.close()
    return {
        "locked": False,
        "status": "in_progress",
        "violation_count": new_count,
        "max_violations": max_v,
        "message": f"Cảnh báo vi phạm lần {new_count}/{max_v}: {_violation_label_vi(req.violation_type)}.",
    }


@exam_router.post("/student/exams/{exam_id}/submit")
async def submit_student_exam(
    exam_id: int,
    req: SubmitClassExamRequest,
    student: dict = Depends(get_current_user),
):
    conn = get_connection()
    cursor = conn.cursor()
    ex = _verify_student_in_exam_class(cursor, exam_id, student["id"])

    cursor.execute(
        "SELECT * FROM exam_attempts WHERE exam_id = ? AND student_id = ?",
        (exam_id, student["id"]),
    )
    att_row = cursor.fetchone()
    if not att_row:
        conn.close()
        raise HTTPException(status_code=404, detail="Chưa khởi tạo lượt thi.")
    att = dict(att_row)

    if att["status"] != "in_progress":
        conn.close()
        return {
            "status": att["status"],
            "status_label": _status_label_vi(att["status"]),
            "score_10": att["score_10"],
            "correct_count": att["correct_count"],
            "total_questions": att["total_questions"],
            "violation_count": att["violation_count"],
            "variant_code": att["variant_code"],
            "already_submitted": True,
        }

    now = _now_vn()
    exp_dt = _parse_local_dt(att.get("expires_at"))
    end_dt = _parse_local_dt(ex.get("end_time"))
    exam_locked = int(ex.get("is_locked") or 0) == 1

    too_late = exam_locked or (exp_dt is not None and now > exp_dt + timedelta(seconds=15)) or (end_dt is not None and now > end_dt + timedelta(seconds=15))
    answers_to_grade = _parse_json_dict(att.get("draft_answers_json")) if too_late else (req.answers or {})
    final_status = "auto_submitted_timeout" if (req.is_timeout or too_late) else "submitted"

    questions = _parse_questions_safe(ex.get("questions_json"))
    vmap = _parse_json_dict(att.get("variant_map_json"))
    correct_cnt, total_q, score_10, norm_ans = _grade_attempt(questions, vmap, answers_to_grade)

    st_dt = _parse_local_dt(att.get("started_at"))
    spent = int(req.time_spent_seconds or (max(0, (now - st_dt).total_seconds()) if st_dt else 0))

    cursor.execute("""
        UPDATE exam_attempts
        SET answers_json = ?, draft_answers_json = ?, correct_count = ?, total_questions = ?,
            score_10 = ?, status = ?, submitted_at = ?, time_spent_seconds = ?
        WHERE id = ?
    """, (
        json.dumps(norm_ans),
        json.dumps(norm_ans),
        correct_cnt,
        total_q,
        score_10,
        final_status,
        _fmt_dt(now),
        spent,
        att["id"],
    ))
    conn.commit()
    conn.close()

    return {
        "status": final_status,
        "status_label": _status_label_vi(final_status),
        "score_10": score_10,
        "correct_count": correct_cnt,
        "total_questions": total_q,
        "violation_count": int(att.get("violation_count") or 0),
        "variant_code": att["variant_code"],
        "already_submitted": False,
    }


@exam_router.get("/student/exams/{exam_id}/result")
async def get_student_exam_result(exam_id: int, student: dict = Depends(get_current_user)):
    conn = get_connection()
    cursor = conn.cursor()
    ex = _verify_student_in_exam_class(cursor, exam_id, student["id"])
    _auto_finalize_expired_attempts(conn, ex)

    cursor.execute(
        "SELECT * FROM exam_attempts WHERE exam_id = ? AND student_id = ?",
        (exam_id, student["id"]),
    )
    att_row = cursor.fetchone()
    if not att_row:
        conn.close()
        raise HTTPException(status_code=404, detail="Bạn chưa tham gia kì thi này.")
    att = dict(att_row)

    cursor.execute("""
        SELECT violation_type, detail, occurred_at
        FROM exam_violations
        WHERE attempt_id = ?
        ORDER BY occurred_at ASC, id ASC
    """, (att["id"],))
    viols = [
        {**dict(v), "violation_label": _violation_label_vi(v["violation_type"])}
        for v in cursor.fetchall()
    ]
    conn.close()

    now = _now_vn()
    end_dt = _parse_local_dt(ex.get("end_time"))
    can_show_detail = int(ex.get("show_result_after_submit") or 0) == 1 or (end_dt is not None and now >= end_dt)

    questions = _parse_questions_safe(ex.get("questions_json"))
    vmap = _parse_json_dict(att.get("variant_map_json"))
    rendered_qs = _render_questions_for_student(questions, vmap, include_answers=can_show_detail)

    return {
        "exam_id": exam_id,
        "title": ex["title"],
        "teacher_name": ex["teacher_name"],
        "class_name": ex["class_name"],
        "variant_code": att["variant_code"],
        "status": att["status"],
        "status_label": _status_label_vi(att["status"]),
        "score_10": att["score_10"],
        "correct_count": att["correct_count"],
        "total_questions": att["total_questions"],
        "violation_count": att["violation_count"],
        "away_seconds_total": int(att.get("away_seconds_total") or 0),
        "violations": viols,
        "submitted_at": att.get("submitted_at"),
        "can_show_answers": can_show_detail,
        "user_answers": _parse_json_dict(att.get("answers_json")),
        "questions": rendered_qs,
    }
