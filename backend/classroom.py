"""
classroom.py - Module quản lý Lớp Học & Bài Tập Giáo Viên Giao.
Cung cấp API cho Giáo Viên (quản lý học sinh, giao bài, theo dõi tiến độ, xem lịch sử nộp bài)
và Học Sinh (nhập mã lớp, nhận bài tập được giao, nộp bài, nhận phản hồi AI).
"""

import os
import json
import random
import string
from datetime import datetime
from typing import List, Optional, Dict, Any

from fastapi import APIRouter, Depends, HTTPException, status, File, UploadFile
from pydantic import BaseModel

from database import get_connection, get_setting
from auth import get_current_user, get_password_hash
from judge import judge_submission
from ai_mentor import analyze_student_code
from azota_parser import (
    parse_azota_text,
    parse_azota_docx,
    normalize_question_item,
    get_question_type,
    calc_tf_ratio,
    count_question_types,
    parse_bool_choice,
    MCQ_WEIGHT,
    TF_WEIGHT,
)

classroom_router = APIRouter(prefix="/api/classroom", tags=["classroom"])


# ============================================================================
# PYDANTIC MODELS
# ============================================================================

class CreateClassRequest(BaseModel):
    class_name: str
    class_code: Optional[str] = None
    mode: Optional[str] = "closed"  # 'closed' (Đóng - mặc định an toàn) hoặc 'open' (Mở)


class UpdateClassModeRequest(BaseModel):
    mode: str  # 'open' hoặc 'closed'


class RenameClassRequest(BaseModel):
    class_name: str


class UpdateCodeRequest(BaseModel):
    class_code: Optional[str] = None


class ResetPasswordRequest(BaseModel):
    new_password: Optional[str] = "123456"


class JoinClassRequest(BaseModel):
    class_code: str


class TestCaseModel(BaseModel):
    input: str
    expected_output: str


class CreateAssignmentRequest(BaseModel):
    title: str
    description: str
    time_limit: Optional[float] = 1.0
    test_cases: List[TestCaseModel]
    deadline: Optional[str] = None


class ParseTextExamRequest(BaseModel):
    text: str


class QuizStatementModel(BaseModel):
    text: str
    answer: bool = True


class QuizQuestionModel(BaseModel):
    id: int
    type: Optional[str] = "mcq"
    question: str
    options: List[str] = []
    statements: List[QuizStatementModel] = []
    answer: Optional[int] = 0
    explanation: Optional[str] = ""


class CreateQuizAssignmentRequest(BaseModel):
    title: str
    description: Optional[str] = ""
    duration_minutes: Optional[int] = 45
    deadline: Optional[str] = None
    questions: List[QuizQuestionModel]


class SubmitAssignmentRequest(BaseModel):
    code: str
    api_key: Optional[str] = None
    model_name: Optional[str] = None


class SubmitQuizRequest(BaseModel):
    answers: Dict[str, Any]  # MCQ: { "1": 0 } | Đúng/Sai: { "2": { "0": true, "1": false, ... } }
    time_spent_seconds: Optional[int] = 0


# ============================================================================
# HELPERS
# ============================================================================

def generate_random_class_code(length: int = 6) -> str:
    """Tạo mã lớp ngẫu nhiên dễ nhớ, ví dụ: HSG839, TIN12A"""
    prefix = random.choice(["HSG", "TIN", "PY"])
    chars = "".join(random.choices(string.digits, k=3))
    return f"{prefix}{chars}"


def require_teacher_or_owner(current_user: dict = Depends(get_current_user)):
    """Xác thực người dùng là Giáo Viên hoặc Owner."""
    role = current_user.get("role")
    if role not in ["Giáo Viên", "Owner"]:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ tài khoản Giáo Viên hoặc Quản trị viên mới có quyền sử dụng tính năng này."
        )
    return current_user


def resolve_teacher_class(cursor, teacher_id: int, class_id: Optional[int] = None):
    """Lấy lớp học thuộc quyền giáo viên theo class_id (hoặc lớp mặc định đầu tiên nếu không truyền)."""
    if class_id is not None:
        cursor.execute("""
            SELECT c.*,
                (SELECT COUNT(*) FROM class_members WHERE class_id = c.id AND (status = 'approved' OR status IS NULL)) as student_count,
                (SELECT COUNT(*) FROM class_members WHERE class_id = c.id AND status = 'pending') as pending_count,
                (SELECT COUNT(*) FROM class_assignments WHERE class_id = c.id) as assignment_count,
                (SELECT COUNT(*) FROM class_exams WHERE class_id = c.id) as exam_count
            FROM classes c
            WHERE c.id = ? AND c.teacher_id = ?
        """, (class_id, teacher_id))
        return cursor.fetchone()

    cursor.execute("""
        SELECT c.*,
            (SELECT COUNT(*) FROM class_members WHERE class_id = c.id AND (status = 'approved' OR status IS NULL)) as student_count,
            (SELECT COUNT(*) FROM class_members WHERE class_id = c.id AND status = 'pending') as pending_count,
            (SELECT COUNT(*) FROM class_assignments WHERE class_id = c.id) as assignment_count,
            (SELECT COUNT(*) FROM class_exams WHERE class_id = c.id) as exam_count
        FROM classes c
        WHERE c.teacher_id = ?
        ORDER BY c.id ASC
        LIMIT 1
    """, (teacher_id,))
    return cursor.fetchone()


# ============================================================================
# TEACHER ENDPOINTS
# ============================================================================

@classroom_router.get("/teacher/classes")
async def list_teacher_classes(teacher: dict = Depends(require_teacher_or_owner)):
    """Lấy toàn bộ danh sách các lớp học do giáo viên phụ trách kèm số liệu tổng hợp."""
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute("""
        SELECT c.*,
            (SELECT COUNT(*) FROM class_members WHERE class_id = c.id AND (status = 'approved' OR status IS NULL)) as student_count,
            (SELECT COUNT(*) FROM class_members WHERE class_id = c.id AND status = 'pending') as pending_count,
            (SELECT COUNT(*) FROM class_assignments WHERE class_id = c.id) as assignment_count,
            (SELECT COUNT(*) FROM class_exams WHERE class_id = c.id) as exam_count
        FROM classes c
        WHERE c.teacher_id = ?
        ORDER BY c.created_at DESC, c.id DESC
    """, (teacher["id"],))
    rows = cursor.fetchall()
    conn.close()

    classes = []
    for r in rows:
        d = dict(r)
        if not d.get("mode"):
            d["mode"] = "open"
        classes.append(d)

    return {"classes": classes, "total": len(classes)}


@classroom_router.get("/teacher/class")
async def get_teacher_class(class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Lấy thông tin lớp học đang chọn của giáo viên (hỗ trợ đa lớp qua ?class_id=)."""
    conn = get_connection()
    cursor = conn.cursor()
    row = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not row and class_id is not None:
        # Nếu class_id cũ đã bị xóa, rơi về lớp đầu tiên nếu còn lớp
        row = resolve_teacher_class(cursor, teacher["id"], None)
    conn.close()

    if not row:
        return {"has_class": False}

    class_dict = dict(row)
    if not class_dict.get("mode"):
        class_dict["mode"] = "open"

    return {
        "has_class": True,
        "class": class_dict
    }


@classroom_router.post("/teacher/class")
async def create_teacher_class(req: CreateClassRequest, teacher: dict = Depends(require_teacher_or_owner)):
    """Tạo lớp học mới (1 giáo viên có thể quản lý nhiều lớp học độc lập)."""
    conn = get_connection()
    cursor = conn.cursor()

    # 1. Xử lý mã lớp
    code = (req.class_code or "").strip().upper().replace(" ", "")
    if not code:
        for _ in range(12):
            candidate = generate_random_class_code()
            cursor.execute("SELECT id FROM classes WHERE class_code = ?", (candidate,))
            if not cursor.fetchone():
                code = candidate
                break
        if not code:
            code = generate_random_class_code()

    # Kiểm tra trùng mã lớp
    cursor.execute("SELECT id FROM classes WHERE class_code = ?", (code,))
    if cursor.fetchone():
        conn.close()
        raise HTTPException(status_code=400, detail=f"Mã lớp '{code}' đã tồn tại, vui lòng chọn mã khác.")

    class_name = req.class_name.strip()
    if not class_name:
        conn.close()
        raise HTTPException(status_code=400, detail="Vui lòng nhập tên lớp học.")

    mode = "open" if (req.mode or "").strip().lower() == "open" else "closed"

    cursor.execute("""
        INSERT INTO classes (teacher_id, class_code, class_name, mode)
        VALUES (?, ?, ?, ?)
    """, (teacher["id"], code, class_name, mode))
    class_id = cursor.lastrowid
    conn.commit()
    conn.close()

    mode_label = "Đóng (Cần giáo viên duyệt)" if mode == "closed" else "Mở (Tự do tham gia)"
    return {
        "message": f"Tạo lớp học '{class_name}' thành công ở chế độ {mode_label}!",
        "class": {
            "id": class_id,
            "class_code": code,
            "class_name": class_name,
            "mode": mode,
            "teacher_id": teacher["id"],
            "student_count": 0,
            "pending_count": 0,
            "assignment_count": 0,
            "exam_count": 0,
            "created_at": datetime.now().isoformat()
        }
    }



@classroom_router.delete("/teacher/class")
async def delete_teacher_class(class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Xoa mot lop hoc cua giao vien (kem hoc sinh, bai tap va bai nop cua lop do)."""
    conn = get_connection()
    cursor = conn.cursor()

    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        raise HTTPException(status_code=404, detail="Khong tim thay lop hoc de xoa.")

    target_class_id = cls["id"]

    cursor.execute("""
        DELETE FROM assignment_submissions 
        WHERE assignment_id IN (SELECT id FROM class_assignments WHERE class_id = ?)
    """, (target_class_id,))

    cursor.execute("DELETE FROM class_assignments WHERE class_id = ?", (target_class_id,))
    cursor.execute("DELETE FROM class_members WHERE class_id = ?", (target_class_id,))
    cursor.execute("DELETE FROM classes WHERE id = ?", (target_class_id,))

    conn.commit()
    conn.close()

    return {"message": f"Da xoa lop hoc '{cls['class_name']}' thanh cong."}


@classroom_router.put("/teacher/class/rename")
async def rename_teacher_class(req: RenameClassRequest, class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Doi ten lop hoc."""
    name = req.class_name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Ten lop khong duoc de trong.")
    
    conn = get_connection()
    cursor = conn.cursor()
    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        raise HTTPException(status_code=404, detail="Khong tim thay lop hoc.")
    
    cursor.execute("UPDATE classes SET class_name = ? WHERE id = ?", (name, cls["id"]))
    conn.commit()
    conn.close()
    return {"message": "Da doi ten lop thanh cong.", "class_name": name}


@classroom_router.post("/teacher/class/regenerate-code")
async def regenerate_class_code(req: UpdateCodeRequest, class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Tao moi hoac doi ma lop hoc."""
    conn = get_connection()
    cursor = conn.cursor()
    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        raise HTTPException(status_code=404, detail="Khong tim thay lop hoc.")

    new_code = (req.class_code or "").strip().upper().replace(" ", "")
    if not new_code:
        new_code = generate_random_class_code()

    cursor.execute("SELECT id FROM classes WHERE class_code = ? AND id != ?", (new_code, cls["id"]))
    if cursor.fetchone():
        conn.close()
        raise HTTPException(status_code=400, detail=f"Ma lop '{new_code}' da ton tai, vui long chon ma khac.")

    cursor.execute("UPDATE classes SET class_code = ? WHERE id = ?", (new_code, cls["id"]))
    conn.commit()
    conn.close()
    return {"message": f"Da cap nhat ma lop moi: {new_code}", "class_code": new_code}


@classroom_router.put("/teacher/class/mode")
async def update_class_mode(req: UpdateClassModeRequest, class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Đổi chế độ lớp học: 'open' (mở) hoặc 'closed' (đóng)."""
    mode = "closed" if (req.mode or "").strip().lower() == "closed" else "open"
    conn = get_connection()
    cursor = conn.cursor()
    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        raise HTTPException(status_code=404, detail="Không tìm thấy lớp học.")

    cursor.execute("UPDATE classes SET mode = ? WHERE id = ?", (mode, cls["id"]))
    conn.commit()
    conn.close()
    mode_label = "Đóng (Cần giáo viên duyệt)" if mode == "closed" else "Mở (Tự do tham gia)"
    return {"message": f"Đã chuyển lớp sang chế độ: {mode_label}", "mode": mode}


@classroom_router.get("/teacher/pending-students")
async def get_pending_students(class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Lấy danh sách học sinh đang chờ duyệt vào lớp."""
    conn = get_connection()
    cursor = conn.cursor()
    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        return {"pending_students": []}

    cursor.execute("""
        SELECT u.id, u.full_name, u.email, cm.joined_at, cm.id as member_id
        FROM class_members cm
        JOIN users u ON cm.student_id = u.id
        WHERE cm.class_id = ? AND cm.status = 'pending'
        ORDER BY cm.joined_at ASC
    """, (cls["id"],))
    rows = cursor.fetchall()
    conn.close()
    return {"pending_students": [dict(r) for r in rows]}


@classroom_router.post("/teacher/student/{student_id}/approve")
async def approve_student(student_id: int, class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Giáo viên duyệt học sinh vào lớp."""
    conn = get_connection()
    cursor = conn.cursor()
    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        raise HTTPException(status_code=404, detail="Không tìm thấy lớp học.")

    cursor.execute("""
        UPDATE class_members SET status = 'approved' 
        WHERE class_id = ? AND student_id = ? AND status = 'pending'
    """, (cls["id"], student_id))
    if cursor.rowcount == 0:
        conn.close()
        raise HTTPException(status_code=404, detail="Không tìm thấy yêu cầu chờ duyệt của học sinh này.")

    cursor.execute("SELECT full_name FROM users WHERE id = ?", (student_id,))
    st = cursor.fetchone()
    name = st["full_name"] if st else f"ID {student_id}"
    conn.commit()
    conn.close()
    return {"message": f"Đã duyệt học sinh '{name}' vào lớp thành công!"}


@classroom_router.post("/teacher/student/{student_id}/reject")
async def reject_student(student_id: int, class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Giáo viên từ chối yêu cầu vào lớp của học sinh."""
    conn = get_connection()
    cursor = conn.cursor()
    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        raise HTTPException(status_code=404, detail="Không tìm thấy lớp học.")

    cursor.execute("""
        DELETE FROM class_members 
        WHERE class_id = ? AND student_id = ? AND status = 'pending'
    """, (cls["id"], student_id))
    if cursor.rowcount == 0:
        conn.close()
        raise HTTPException(status_code=404, detail="Không tìm thấy yêu cầu chờ duyệt của học sinh này.")

    cursor.execute("SELECT full_name FROM users WHERE id = ?", (student_id,))
    st = cursor.fetchone()
    name = st["full_name"] if st else f"ID {student_id}"
    conn.commit()
    conn.close()
    return {"message": f"Đã từ chối yêu cầu vào lớp của '{name}'."}


@classroom_router.post("/teacher/students/approve-all")
async def approve_all_pending_students(class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Giáo viên duyệt tất cả học sinh đang chờ vào lớp cùng lúc."""
    conn = get_connection()
    cursor = conn.cursor()
    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        raise HTTPException(status_code=404, detail="Không tìm thấy lớp học.")

    cursor.execute("""
        UPDATE class_members SET status = 'approved' 
        WHERE class_id = ? AND status = 'pending'
    """, (cls["id"],))
    count = cursor.rowcount
    conn.commit()
    conn.close()
    return {"message": f"Đã duyệt thành công {count} học sinh vào lớp!"}


@classroom_router.delete("/teacher/student/{student_id}")
async def remove_student_from_class(student_id: int, class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Xoa hoc sinh khoi lop hoc."""
    conn = get_connection()
    cursor = conn.cursor()

    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        raise HTTPException(status_code=404, detail="Khong tim thay lop hoc.")

    cursor.execute("SELECT id FROM class_members WHERE class_id = ? AND student_id = ?", (cls["id"], student_id))
    member = cursor.fetchone()
    if not member:
        conn.close()
        raise HTTPException(status_code=404, detail="Hoc sinh nay khong nam trong lop cua ban.")

    cursor.execute("DELETE FROM class_members WHERE class_id = ? AND student_id = ?", (cls["id"], student_id))
    conn.commit()
    conn.close()
    return {"message": "Da xoa hoc sinh khoi lop hoc."}


@classroom_router.post("/teacher/student/{student_id}/reset-password")
async def reset_student_password(student_id: int, req: ResetPasswordRequest, class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Giao vien dat lai mat khau cho hoc sinh trong lop (mac dinh: 123456)."""
    conn = get_connection()
    cursor = conn.cursor()

    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        raise HTTPException(status_code=404, detail="Khong tim thay lop hoc.")

    cursor.execute("SELECT id FROM class_members WHERE class_id = ? AND student_id = ?", (cls["id"], student_id))
    if not cursor.fetchone():
        conn.close()
        raise HTTPException(status_code=404, detail="Hoc sinh nay khong nam trong lop cua ban.")

    cursor.execute("SELECT email, full_name FROM users WHERE id = ?", (student_id,))
    student = cursor.fetchone()
    if not student:
        conn.close()
        raise HTTPException(status_code=404, detail="Khong tim thay tai khoan hoc sinh.")

    new_pwd = (req.new_password or "").strip()
    if len(new_pwd) < 6:
        conn.close()
        raise HTTPException(status_code=400, detail="Mat khau moi phai co toi thieu 6 ky tu.")

    hashed_pwd = get_password_hash(new_pwd)
    cursor.execute("UPDATE users SET password_hash = ? WHERE id = ?", (hashed_pwd, student_id))
    conn.commit()
    conn.close()

    return {
        "message": f"Da dat lai mat khau cho hoc sinh '{student['full_name']}' thanh cong!",
        "new_password": new_pwd
    }


@classroom_router.delete("/teacher/student/{student_id}/assignment/{assignment_id}")
async def reset_student_assignment_submission(student_id: int, assignment_id: int, teacher: dict = Depends(require_teacher_or_owner)):
    """Xoa bai nop cua hoc sinh doi voi mot bai tap cu the de hoc sinh duoc lam lai."""
    conn = get_connection()
    cursor = conn.cursor()

    cursor.execute("""
        SELECT ca.id
        FROM class_assignments ca
        JOIN classes c ON ca.class_id = c.id
        WHERE ca.id = ? AND c.teacher_id = ?
    """, (assignment_id, teacher["id"]))
    if not cursor.fetchone() and teacher.get("role") != "Owner":
        conn.close()
        raise HTTPException(status_code=404, detail="Bai tap khong ton tai hoac khong thuoc lop cua ban.")

    cursor.execute("""
        DELETE FROM assignment_submissions 
        WHERE assignment_id = ? AND student_id = ?
    """, (assignment_id, student_id))
    deleted_count = cursor.rowcount
    conn.commit()
    conn.close()

    return {"message": f"Da xoa bai nop ({deleted_count} luot) de hoc sinh nop lai tu dau."}


@classroom_router.get("/teacher/leaderboard")
async def get_class_leaderboard(class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Bảng xếp hạng và tổng hợp thành tích học sinh trong lớp (đồng bộ 100% số liệu với tab Học sinh)."""
    conn = get_connection()
    cursor = conn.cursor()

    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        return {"class_name": "", "leaderboard": []}

    target_class_id = cls["id"]

    cursor.execute("""
        SELECT * FROM (
            SELECT 
                u.id, u.full_name, u.email, cm.joined_at,
                (
                    SELECT COUNT(DISTINCT up.problem_id)
                    FROM user_progress up
                    WHERE up.user_id = u.id
                      AND up.completed = 1
                      AND CAST(up.stage_id AS TEXT) IN ('1','2','3','4','5','6','7','8')
                      AND up.problem_id NOT LIKE 'thpt_%'
                      AND up.problem_id NOT LIKE 'assignment_%'
                ) as hsg_completed_count,
                (
                    SELECT COUNT(DISTINCT asub.assignment_id)
                    FROM assignment_submissions asub
                    JOIN class_assignments ca ON asub.assignment_id = ca.id
                    WHERE asub.student_id = u.id
                      AND ca.class_id = ?
                      AND (asub.status = 'AC' OR (asub.total_tests > 0 AND asub.score >= asub.total_tests))
                ) as assignments_passed,
                (
                    (SELECT COUNT(*) FROM submissions s WHERE s.user_id = u.id)
                    + (SELECT COUNT(*) FROM assignment_submissions asub2
                       JOIN class_assignments ca2 ON asub2.assignment_id = ca2.id
                       WHERE asub2.student_id = u.id AND ca2.class_id = ?)
                ) as total_submissions,
                (
                    SELECT AVG(
                        CASE
                            WHEN ca.assignment_type = 'quiz' AND asub.total_tests > 0
                                THEN (asub.score * 10.0 / asub.total_tests)
                            WHEN asub.total_tests > 0
                                THEN (asub.score * 10.0 / asub.total_tests)
                            ELSE 0
                        END
                    )
                    FROM assignment_submissions asub
                    JOIN class_assignments ca ON asub.assignment_id = ca.id
                    WHERE asub.student_id = u.id AND ca.class_id = ?
                ) as class_avg_score,
                (
                    SELECT AVG(CASE WHEN s.total_tests > 0 THEN (s.score * 10.0 / s.total_tests) ELSE 0 END)
                    FROM submissions s
                    WHERE s.user_id = u.id
                ) as roadmap_avg_score,
                (
                    SELECT COALESCE(MAX(asub.score * 10.0 / NULLIF(asub.total_tests, 0)), 0)
                    FROM assignment_submissions asub
                    JOIN class_assignments ca ON asub.assignment_id = ca.id
                    WHERE asub.student_id = u.id AND ca.class_id = ?
                ) as max_score
            FROM class_members cm
            JOIN users u ON cm.student_id = u.id
            WHERE cm.class_id = ? AND (cm.status = 'approved' OR cm.status IS NULL)
        ) AS lb
        ORDER BY hsg_completed_count DESC, assignments_passed DESC, COALESCE(class_avg_score, roadmap_avg_score, 0) DESC, total_submissions DESC
    """, (target_class_id, target_class_id, target_class_id, target_class_id, target_class_id))
    rows = cursor.fetchall()
    conn.close()

    leaderboard = []
    for rank, r in enumerate(rows, start=1):
        avg_val = r["class_avg_score"] if r["class_avg_score"] is not None else (r["roadmap_avg_score"] if r["roadmap_avg_score"] is not None else 0.0)
        leaderboard.append({
            "rank": rank,
            "id": r["id"],
            "full_name": r["full_name"],
            "email": r["email"],
            "joined_at": r["joined_at"],
            "hsg_completed_count": r["hsg_completed_count"] or 0,
            "assignments_passed": r["assignments_passed"] or 0,
            "total_submissions": r["total_submissions"] or 0,
            "avg_score": round(float(avg_val), 1),
            "max_score": round(float(r["max_score"] or 0), 1)
        })

    return {"class_name": cls["class_name"], "leaderboard": leaderboard}


@classroom_router.get("/teacher/students")
async def get_teacher_students(class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Lấy danh sách tất cả học sinh trong lớp kèm chỉ số tiến độ HSG & tổng lượt nộp chuẩn xác."""
    conn = get_connection()
    cursor = conn.cursor()

    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        return {"students": []}

    target_class_id = cls["id"]
    cursor.execute("""
        SELECT u.id, u.full_name, u.email, cm.joined_at,
            (
                SELECT COUNT(DISTINCT up.problem_id)
                FROM user_progress up
                WHERE up.user_id = u.id
                  AND up.completed = 1
                  AND CAST(up.stage_id AS TEXT) IN ('1','2','3','4','5','6','7','8')
                  AND up.problem_id NOT LIKE 'thpt_%'
                  AND up.problem_id NOT LIKE 'assignment_%'
            ) as ac_count,
            (SELECT COUNT(*) FROM submissions s WHERE s.user_id = u.id) as hsg_submissions_count,
            (SELECT COUNT(*) FROM assignment_submissions asub
             JOIN class_assignments ca ON asub.assignment_id = ca.id
             WHERE asub.student_id = u.id AND ca.class_id = ?) as assignment_submissions_count,
            (SELECT COUNT(DISTINCT asub2.assignment_id)
             FROM assignment_submissions asub2
             JOIN class_assignments ca2 ON asub2.assignment_id = ca2.id
             WHERE asub2.student_id = u.id AND ca2.class_id = ?) as assignment_done_count,
            COALESCE(
                (SELECT MAX(dt) FROM (
                    SELECT MAX(s.submitted_at) as dt FROM submissions s WHERE s.user_id = u.id
                    UNION ALL
                    SELECT MAX(asub3.submitted_at) as dt FROM assignment_submissions asub3 WHERE asub3.student_id = u.id
                ) AS sub_dt),
                cm.joined_at
            ) as last_active
        FROM class_members cm
        JOIN users u ON cm.student_id = u.id
        WHERE cm.class_id = ? AND (cm.status = 'approved' OR cm.status IS NULL)
        ORDER BY cm.joined_at DESC
    """, (target_class_id, target_class_id, target_class_id))

    rows = cursor.fetchall()
    conn.close()

    students = []
    for r in rows:
        d = dict(r)
        ac_val = int(d.get("ac_count") or 0)
        hsg_subs = int(d.get("hsg_submissions_count") or 0)
        asg_subs = int(d.get("assignment_submissions_count") or 0)
        d["ac_count"] = ac_val
        d["completed_count"] = ac_val
        d["submissions_count"] = hsg_subs
        d["assignment_submissions_count"] = asg_subs
        d["total_submissions"] = hsg_subs + asg_subs
        students.append(d)

    return {"students": students}


@classroom_router.get("/teacher/student/{student_id}")
async def get_student_detail(student_id: int, teacher: dict = Depends(require_teacher_or_owner)):
    """Xem chi tiết lộ trình học tập và lịch sử nộp bài (kèm code & nhận xét AI) của học sinh."""
    conn = get_connection()
    cursor = conn.cursor()

    # Xác thực học sinh này có thuộc lớp của giáo viên không
    cursor.execute("""
        SELECT u.id, u.full_name, u.email, cm.joined_at, c.class_name
        FROM class_members cm
        JOIN classes c ON cm.class_id = c.id
        JOIN users u ON cm.student_id = u.id
        WHERE c.teacher_id = ? AND cm.student_id = ?
    """, (teacher["id"], student_id))
    student_info = cursor.fetchone()

    if not student_info and teacher.get("role") != "Owner":
        conn.close()
        raise HTTPException(status_code=404, detail="Không tìm thấy học sinh này trong lớp của bạn.")

    # 1. Lấy tiến độ các bài tập HSG (user_progress)
    cursor.execute("""
        SELECT problem_id, stage_id, completed, best_score, attempts, completed_at
        FROM user_progress
        WHERE user_id = ?
        ORDER BY stage_id ASC
    """, (student_id,))
    progress_rows = cursor.fetchall()

    # 2. Lấy 30 bài nộp gần nhất (Submissions history)
    cursor.execute("""
        SELECT id, problem_id, stage_id, code, score, total_tests, status, results_json, ai_feedback, submitted_at
        FROM submissions
        WHERE user_id = ?
        ORDER BY submitted_at DESC
        LIMIT 30
    """, (student_id,))
    submission_rows = cursor.fetchall()

    # 3. Lấy các bài tập giáo viên giao trong lớp này mà học sinh đã nộp
    cursor.execute("""
        SELECT sub.id, sub.assignment_id, ca.title as assignment_title, ca.assignment_type,
               COALESCE(NULLIF(sub.student_name, ''), ?) as student_name,
               sub.code, sub.score, sub.total_tests, sub.status, sub.results_json, sub.ai_feedback, sub.submitted_at
        FROM assignment_submissions sub
        JOIN class_assignments ca ON sub.assignment_id = ca.id
        WHERE sub.student_id = ?
        ORDER BY sub.submitted_at DESC
    """, (student_info["full_name"] if student_info else "Học sinh", student_id))
    assign_sub_rows = cursor.fetchall()

    conn.close()

    # 4. Tổng hợp lộ trình 8 chặng
    from seed_data import get_all_stages
    all_stages = get_all_stages()
    progress_map = {r["problem_id"]: dict(r) for r in progress_rows}

    stages_summary = []
    completed_problems_count = 0
    total_problems_count = 0
    completed_stages_count = 0

    for s in all_stages:
        stg_problems = []
        stg_completed = 0
        for p in s["problems"]:
            p_id = p["id"]
            total_problems_count += 1
            prog = progress_map.get(p_id, {})
            is_comp = prog.get("completed", 0) == 1
            if is_comp:
                stg_completed += 1
                completed_problems_count += 1
            stg_problems.append({
                "id": p_id,
                "title": p["title"],
                "completed": is_comp,
                "best_score": prog.get("best_score", 0),
                "attempts": prog.get("attempts", 0)
            })
        
        if stg_completed == len(s["problems"]) and len(s["problems"]) > 0:
            completed_stages_count += 1

        stages_summary.append({
            "id": s["id"],
            "title": s["title"],
            "icon": s["icon"],
            "completed": stg_completed,
            "total": len(s["problems"]),
            "problems": stg_problems
        })

    roadmap_data = {
        "completed_stages": completed_stages_count,
        "total_stages": len(all_stages),
        "completed_problems": completed_problems_count,
        "total_problems": total_problems_count,
        "stages": stages_summary
    }

    return {
        "student": dict(student_info) if student_info else {"id": student_id, "full_name": "Học sinh"},
        "roadmap": roadmap_data,
        "progress": [dict(r) for r in progress_rows],
        "submissions": [dict(r) for r in submission_rows],
        "assignment_submissions": [dict(r) for r in assign_sub_rows]
    }


@classroom_router.post("/teacher/assignments")
async def create_assignment(req: CreateAssignmentRequest, class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Giáo viên giao bài tập mới cho lớp."""
    conn = get_connection()
    cursor = conn.cursor()

    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        raise HTTPException(status_code=400, detail="Bạn chưa tạo lớp học. Hãy tạo lớp trước khi giao bài.")

    target_class_id = cls["id"]
    if not req.title.strip():
        conn.close()
        raise HTTPException(status_code=400, detail="Tiêu đề bài tập không được để trống.")

    if not req.test_cases:
        conn.close()
        raise HTTPException(status_code=400, detail="Cần ít nhất 1 test case mẫu để chấm điểm bài tập.")

    test_cases_json = json.dumps([tc.dict() for tc in req.test_cases], ensure_ascii=False)

    cursor.execute("""
        INSERT INTO class_assignments (class_id, teacher_id, title, description, time_limit, test_cases_json, deadline)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    """, (target_class_id, teacher["id"], req.title.strip(), req.description.strip(),
          req.time_limit or 1.0, test_cases_json, req.deadline))

    assignment_id = cursor.lastrowid
    conn.commit()
    conn.close()

    return {
        "message": "Giao bài tập thành công!",
        "assignment_id": assignment_id
    }


@classroom_router.post("/teacher/parse-exam-text")
async def parse_exam_from_text(req: ParseTextExamRequest, teacher: dict = Depends(require_teacher_or_owner)):
    """Phân tích nội dung đề thi trắc nghiệm từ văn bản paste trực tiếp theo chuẩn Azota."""
    raw_text = req.text.strip()
    if not raw_text:
        raise HTTPException(status_code=400, detail="Nội dung đề thi không được để trống.")
    
    parsed = parse_azota_text(raw_text)
    if not parsed.get("questions"):
        raise HTTPException(
            status_code=400, 
            detail="Không bóc tách được câu hỏi nào từ văn bản. Vui lòng kiểm tra định dạng câu (Ví dụ: Câu 1: ... A. ... B. ... C. ... D. ...)."
        )
    return parsed


@classroom_router.post("/teacher/upload-exam-word")
async def upload_exam_word(file: UploadFile = File(...), teacher: dict = Depends(require_teacher_or_owner)):
    """Tải file Word (.docx) đề thi lên, hệ thống tự động nhận diện câu hỏi và đáp án gạch chân chuẩn Azota."""
    filename = file.filename or ""
    if not filename.lower().endswith(".docx"):
        raise HTTPException(
            status_code=400, 
            detail="Chỉ hỗ trợ file Word định dạng .docx (Microsoft Word 2007 trở lên)."
        )
    
    try:
        content = await file.read()
        parsed = parse_azota_docx(content)
        if not parsed.get("success", True):
            raise HTTPException(status_code=500, detail=parsed.get("error", "Lỗi phân tích file Word."))
            
        if not parsed.get("questions"):
            raise HTTPException(
                status_code=400, 
                detail="Không tìm thấy câu hỏi trắc nghiệm hợp lệ trong file Word. Hãy đảm bảo đề thi có các câu bắt đầu bằng 'Câu 1:' và các lựa chọn A, B, C, D."
            )
        return parsed
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Lỗi khi đọc file Word: {str(e)}")


@classroom_router.post("/teacher/assignments/quiz")
async def create_quiz_assignment(req: CreateQuizAssignmentRequest, class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Giáo viên xuất bản đề thi trắc nghiệm và giao cho cả lớp làm bài."""
    conn = get_connection()
    cursor = conn.cursor()

    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        raise HTTPException(status_code=400, detail="Bạn chưa tạo lớp học. Hãy tạo lớp trước khi giao đề thi.")

    target_class_id = cls["id"]
    if not req.title.strip():
        conn.close()
        raise HTTPException(status_code=400, detail="Tiêu đề đề thi không được để trống.")

    if not req.questions:
        conn.close()
        raise HTTPException(status_code=400, detail="Đề thi cần có ít nhất 1 câu hỏi trắc nghiệm.")

    clean_questions = []
    for idx, q in enumerate(req.questions, start=1):
        norm = normalize_question_item(q.dict(), idx)
        if not norm:
            conn.close()
            qtype = get_question_type(q.dict())
            if qtype == "true_false":
                raise HTTPException(status_code=400, detail=f"Câu {idx} (Đúng/Sai) cần có ít nhất 1 mệnh đề hợp lệ.")
            raise HTTPException(status_code=400, detail=f"Câu {idx} cần có ít nhất 2 phương án trả lời.")
        clean_questions.append(norm)

    mcq_cnt, tf_cnt = count_question_types(clean_questions)
    quiz_json = json.dumps(clean_questions, ensure_ascii=False)

    cursor.execute("""
        INSERT INTO class_assignments 
        (class_id, teacher_id, title, description, time_limit, test_cases_json, deadline, assignment_type, quiz_data_json, duration_minutes)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'quiz', ?, ?)
    """, (target_class_id, teacher["id"], req.title.strip(), (req.description or "").strip(),
          1.0, "[]", req.deadline, quiz_json, req.duration_minutes or 45))

    assignment_id = cursor.lastrowid
    conn.commit()
    conn.close()

    detail_str = f"{len(clean_questions)} câu"
    if tf_cnt > 0:
        detail_str = f"{len(clean_questions)} câu ({mcq_cnt} TN + {tf_cnt} Đ/S)"
    return {
        "message": f"Đã giao đề thi trắc nghiệm '{req.title}' ({detail_str}) thành công cho lớp!",
        "assignment_id": assignment_id,
        "total_questions": len(clean_questions),
        "mcq_count": mcq_cnt,
        "true_false_count": tf_cnt,
    }


@classroom_router.get("/teacher/assignments")
async def get_teacher_assignments(class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Lấy danh sách các bài tập giáo viên đã giao cho lớp."""
    conn = get_connection()
    cursor = conn.cursor()

    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        return {"assignments": []}

    target_class_id = cls["id"]
    cursor.execute("""
        SELECT ca.*,
            (SELECT COUNT(DISTINCT student_id) FROM assignment_submissions WHERE assignment_id = ca.id) as submitted_count,
            (SELECT COUNT(DISTINCT student_id) FROM assignment_submissions WHERE assignment_id = ca.id AND score = total_tests) as ac_count
        FROM class_assignments ca
        WHERE ca.class_id = ?
        ORDER BY ca.created_at DESC
    """, (target_class_id,))

    rows = cursor.fetchall()
    conn.close()

    result = []
    for r in rows:
        d = dict(r)
        d["assignment_type"] = d.get("assignment_type") or "code"
        if d["assignment_type"] == "quiz":
            try:
                q_list = json.loads(d.get("quiz_data_json") or "[]")
                d["question_count"] = len(q_list)
                mcq_c, tf_c = count_question_types(q_list)
                d["mcq_count"] = mcq_c
                d["true_false_count"] = tf_c
            except Exception:
                d["question_count"] = 0
                d["mcq_count"] = 0
                d["true_false_count"] = 0
            d["duration_minutes"] = d.get("duration_minutes") or 45
        else:
            try:
                tcs = json.loads(d.get("test_cases_json") or "[]")
                d["test_cases_count"] = len(tcs)
                d["test_cases"] = [
                    {
                        "input": tc.get("input", ""),
                        "expected_output": tc.get("expected_output", ""),
                    }
                    for tc in tcs
                    if isinstance(tc, dict)
                ]
            except Exception:
                d["test_cases_count"] = 0
                d["test_cases"] = []
        result.append(d)

    return {"assignments": result}


@classroom_router.get("/teacher/assignment/{assignment_id}/submissions")
async def get_assignment_submissions(assignment_id: int, teacher: dict = Depends(require_teacher_or_owner)):
    """Xem danh sách các bài nộp của cả lớp cho một bài tập cụ thể."""
    conn = get_connection()
    cursor = conn.cursor()

    # Kiểm tra assignment có thuộc lớp của giáo viên này không
    cursor.execute("""
        SELECT ca.id, ca.title, ca.class_id, ca.assignment_type, ca.quiz_data_json, ca.duration_minutes,
               (SELECT COUNT(*) FROM class_members WHERE class_id = ca.class_id AND (status = 'approved' OR status IS NULL)) as class_student_count
        FROM class_assignments ca
        JOIN classes c ON ca.class_id = c.id
        WHERE ca.id = ? AND c.teacher_id = ?
    """, (assignment_id, teacher["id"]))
    assign = cursor.fetchone()
    if not assign and teacher.get("role") != "Owner":
        conn.close()
        raise HTTPException(status_code=404, detail="Bài tập không tồn tại hoặc không thuộc quyền quản lý của bạn.")

    cursor.execute("""
        SELECT sub.id, sub.student_id,
               COALESCE(NULLIF(sub.student_name, ''), u.full_name, 'Học sinh') as student_name,
               u.email as student_email,
               sub.code, sub.score, sub.total_tests, sub.status, sub.ai_feedback, 
               sub.answers_json, sub.results_json, sub.submitted_at
        FROM assignment_submissions sub
        JOIN users u ON sub.student_id = u.id
        WHERE sub.assignment_id = ?
        ORDER BY sub.submitted_at DESC
    """, (assignment_id,))

    rows = cursor.fetchall()
    conn.close()

    parsed_quiz = None
    if assign and assign["assignment_type"] == "quiz":
        try:
            parsed_quiz = json.loads(assign["quiz_data_json"] or "[]")
        except Exception:
            parsed_quiz = []

    return {
        "assignment_title": assign["title"] if assign else "Bài tập",
        "assignment_type": assign["assignment_type"] if assign else "code",
        "duration_minutes": assign["duration_minutes"] if assign else 45,
        "class_student_count": int(assign["class_student_count"] or 0) if assign else 0,
        "quiz_data": parsed_quiz,
        "submissions": [dict(r) for r in rows]
    }


@classroom_router.delete("/teacher/assignment/{assignment_id}")
async def delete_assignment(assignment_id: int, teacher: dict = Depends(require_teacher_or_owner)):
    """Xóa một bài tập đã giao."""
    conn = get_connection()
    cursor = conn.cursor()

    cursor.execute("""
        DELETE FROM class_assignments
        WHERE id = ? AND class_id IN (SELECT id FROM classes WHERE teacher_id = ?)
    """, (assignment_id, teacher["id"]))

    if cursor.rowcount == 0 and teacher.get("role") != "Owner":
        conn.close()
        raise HTTPException(status_code=404, detail="Không tìm thấy bài tập để xóa.")

    # Xóa luôn các submission của bài này
    cursor.execute("DELETE FROM assignment_submissions WHERE assignment_id = ?", (assignment_id,))
    conn.commit()
    conn.close()

    return {"message": "Đã xóa bài tập thành công."}


@classroom_router.get("/teacher/live-feed")
async def get_class_live_feed(class_id: Optional[int] = None, teacher: dict = Depends(require_teacher_or_owner)):
    """Xem bảng tin nộp bài thời gian thực của học sinh trong lớp (gồm cả lộ trình HSG và bài tập lớp)."""
    conn = get_connection()
    cursor = conn.cursor()

    cls = resolve_teacher_class(cursor, teacher["id"], class_id)
    if not cls:
        conn.close()
        return {"feed": []}

    target_class_id = cls["id"]
    cursor.execute("""
        SELECT * FROM (
            SELECT
                s.id,
                s.user_id as student_id,
                COALESCE(NULLIF(s.user_name, ''), u.full_name, 'Học sinh') as student_name,
                s.problem_id as problem_id,
                s.problem_id as raw_id,
                s.code,
                s.score,
                s.total_tests,
                s.status,
                s.results_json,
                s.ai_feedback,
                s.submitted_at,
                'roadmap' as source_type,
                NULL as assignment_id
            FROM submissions s
            JOIN class_members cm ON s.user_id = cm.student_id
            JOIN users u ON s.user_id = u.id
            WHERE cm.class_id = ? AND (cm.status = 'approved' OR cm.status IS NULL)

            UNION ALL

            SELECT
                asub.id,
                asub.student_id as student_id,
                COALESCE(NULLIF(asub.student_name, ''), u.full_name, 'Học sinh') as student_name,
                ca.title as problem_id,
                ('assignment_' || CAST(ca.id AS TEXT)) as raw_id,
                asub.code,
                asub.score,
                asub.total_tests,
                asub.status,
                asub.results_json,
                asub.ai_feedback,
                asub.submitted_at,
                COALESCE(ca.assignment_type, 'code') as source_type,
                ca.id as assignment_id
            FROM assignment_submissions asub
            JOIN class_assignments ca ON asub.assignment_id = ca.id
            JOIN class_members cm ON asub.student_id = cm.student_id AND cm.class_id = ca.class_id
            JOIN users u ON asub.student_id = u.id
            WHERE ca.class_id = ? AND (cm.status = 'approved' OR cm.status IS NULL)
        ) AS sub_feed
        ORDER BY submitted_at DESC
        LIMIT 40
    """, (target_class_id, target_class_id))

    rows = cursor.fetchall()
    conn.close()

    from seed_data import get_problem
    feed = []
    for r in rows:
        item = dict(r)
        if item["source_type"] == "roadmap":
            prob = get_problem(item["problem_id"])
            item["problem_title"] = f"{prob['title']} ({item['problem_id']})" if prob else item["problem_id"]
        else:
            item["problem_title"] = item["problem_id"]
        feed.append(item)

    return {"feed": feed}


# ============================================================================
# STUDENT ENDPOINTS
# ============================================================================

@classroom_router.get("/student/my-class")
async def get_student_class(student: dict = Depends(get_current_user)):
    """Học sinh xem thông tin lớp học hiện tại mà mình tham gia."""
    conn = get_connection()
    cursor = conn.cursor()

    cursor.execute("""
        SELECT c.id, c.class_name, c.class_code, c.mode, c.created_at, 
               u.full_name as teacher_name, u.email as teacher_email, 
               cm.joined_at, cm.status as member_status
        FROM class_members cm
        JOIN classes c ON cm.class_id = c.id
        JOIN users u ON c.teacher_id = u.id
        WHERE cm.student_id = ?
    """, (student["id"],))
    row = cursor.fetchone()
    conn.close()

    if not row:
        return {"has_class": False}

    r_dict = dict(row)
    member_status = r_dict.get("member_status") or "approved"
    is_pending = (member_status == "pending")

    return {
        "has_class": True,
        "is_pending": is_pending,
        "member_status": member_status,
        "class": r_dict
    }


@classroom_router.post("/student/join")
async def join_class(req: JoinClassRequest, student: dict = Depends(get_current_user)):
    """Học sinh nhập mã lớp để tham gia lớp học."""
    code = req.class_code.strip().upper()
    if not code:
        raise HTTPException(status_code=400, detail="Vui lòng nhập mã lớp.")

    conn = get_connection()
    cursor = conn.cursor()

    # Tìm lớp theo mã code
    cursor.execute("""
        SELECT c.id, c.class_name, c.class_code, c.mode, u.full_name as teacher_name
        FROM classes c
        JOIN users u ON c.teacher_id = u.id
        WHERE c.class_code = ?
    """, (code,))
    cls = cursor.fetchone()

    if not cls:
        conn.close()
        raise HTTPException(status_code=404, detail="Mã lớp không hợp lệ hoặc không tồn tại. Vui lòng kiểm tra lại với giáo viên.")

    class_id = cls["id"]
    class_mode = cls["mode"] or "open"

    # Kiểm tra học sinh đã tham gia hoặc xin vào lớp này chưa
    cursor.execute("SELECT id, status FROM class_members WHERE class_id = ? AND student_id = ?", (class_id, student["id"]))
    existing = cursor.fetchone()
    if existing:
        conn.close()
        if existing["status"] == "pending":
            return {
                "message": f"Yêu cầu tham gia lớp '{cls['class_name']}' của bạn đang chờ giáo viên phê duyệt!",
                "status": "pending",
                "class": dict(cls)
            }
        else:
            return {
                "message": f"Bạn đã ở trong lớp '{cls['class_name']}' rồi!",
                "status": "approved",
                "class": dict(cls)
            }

    # Nếu đang ở lớp khác hoặc có yêu cầu cũ ở lớp khác, tự động chuyển sang lớp mới
    cursor.execute("DELETE FROM class_members WHERE student_id = ?", (student["id"],))

    new_status = "pending" if class_mode == "closed" else "approved"
    cursor.execute("""
        INSERT INTO class_members (class_id, student_id, status)
        VALUES (?, ?, ?)
    """, (class_id, student["id"], new_status))

    conn.commit()
    conn.close()

    if new_status == "pending":
        return {
            "message": f"Đã gửi yêu cầu tham gia lớp '{cls['class_name']}'. Do lớp ở chế độ Đóng, vui lòng chờ giáo viên phê duyệt nhé!",
            "status": "pending",
            "class": dict(cls)
        }
    else:
        return {
            "message": f" Chúc mừng! Bạn đã tham gia thành công lớp '{cls['class_name']}' của giáo viên {cls['teacher_name']}!",
            "status": "approved",
            "class": dict(cls)
        }


@classroom_router.post("/student/leave")
async def leave_class(student: dict = Depends(get_current_user)):
    """Học sinh rời khỏi lớp học hiện tại."""
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute("DELETE FROM class_members WHERE student_id = ?", (student["id"],))
    conn.commit()
    conn.close()
    return {"message": "Đã rời lớp học."}


@classroom_router.get("/student/assignments")
async def get_student_assignments(student: dict = Depends(get_current_user)):
    """Học sinh lấy danh sách bài tập được giáo viên lớp mình giao."""
    conn = get_connection()
    cursor = conn.cursor()

    # Lấy class_id của học sinh
    cursor.execute("SELECT class_id, status FROM class_members WHERE student_id = ?", (student["id"],))
    cm = cursor.fetchone()
    if not cm:
        conn.close()
        return {"in_class": False, "is_pending": False, "assignments": []}

    if cm["status"] == "pending":
        conn.close()
        return {"in_class": False, "is_pending": True, "assignments": []}

    class_id = cm["class_id"]
    cursor.execute("""
        SELECT ca.id, ca.title, ca.description, ca.time_limit, ca.deadline, ca.created_at,
               ca.assignment_type, ca.duration_minutes, ca.quiz_data_json, ca.test_cases_json,
            (SELECT MAX(score) FROM assignment_submissions WHERE assignment_id = ca.id AND student_id = ?) as best_score,
            (SELECT score FROM assignment_submissions WHERE assignment_id = ca.id AND student_id = ? ORDER BY submitted_at DESC LIMIT 1) as last_score,
            (SELECT total_tests FROM assignment_submissions WHERE assignment_id = ca.id AND student_id = ? ORDER BY submitted_at DESC LIMIT 1) as submission_total_tests,
            (SELECT status FROM assignment_submissions WHERE assignment_id = ca.id AND student_id = ? ORDER BY submitted_at DESC LIMIT 1) as last_status,
            (SELECT COUNT(*) FROM assignment_submissions WHERE assignment_id = ca.id AND student_id = ?) as attempts
        FROM class_assignments ca
        WHERE ca.class_id = ?
        ORDER BY ca.created_at DESC
    """, (student["id"], student["id"], student["id"], student["id"], student["id"], class_id))

    rows = cursor.fetchall()
    conn.close()

    result = []
    for r in rows:
        d = dict(r)
        d["assignment_type"] = d.get("assignment_type") or "code"
        d["has_submitted"] = (d["attempts"] or 0) > 0
        if d["assignment_type"] == "quiz":
            try:
                q_list = json.loads(d.get("quiz_data_json") or "[]")
                d["question_count"] = len(q_list)
                mcq_c, tf_c = count_question_types(q_list)
                d["mcq_count"] = mcq_c
                d["true_false_count"] = tf_c
            except Exception:
                d["question_count"] = 0
                d["mcq_count"] = 0
                d["true_false_count"] = 0
            d["duration_minutes"] = d.get("duration_minutes") or 45
            d["total_tests"] = d.get("submission_total_tests") or d["question_count"]
            d["score"] = d.get("last_score") if d.get("last_score") is not None else (d.get("best_score") or 0)
            d["is_ac"] = d["has_submitted"] and (d["best_score"] is not None)
            d["status"] = d.get("last_status") or "pending"
        else:
            try:
                tcs = json.loads(d.get("test_cases_json") or "[]")
                tc_count = len(tcs)
                sample_tests = tcs[:2]
            except Exception:
                tc_count = 0
                sample_tests = []
            d["test_case_count"] = tc_count
            d["sample_tests"] = sample_tests
            total_tests = int(d.get("submission_total_tests") or tc_count or 1)
            best_score = int(d["best_score"]) if d.get("best_score") is not None else 0
            last_score = int(d["last_score"]) if d.get("last_score") is not None else best_score
            d["total_tests"] = total_tests
            d["score"] = best_score
            d["last_score"] = last_score
            is_ac = d["has_submitted"] and (d.get("last_status") == "AC" or best_score >= total_tests)
            d["is_ac"] = is_ac
            if d["has_submitted"]:
                d["status"] = "AC" if is_ac else (d.get("last_status") or "WA")
            else:
                d["status"] = "pending"
        # Bỏ dữ liệu nhạy cảm / cồng kềnh khỏi danh sách tổng
        d.pop("quiz_data_json", None)
        d.pop("test_cases_json", None)
        result.append(d)

    return {
        "in_class": True,
        "assignments": result
    }


@classroom_router.get("/student/assignment/{assignment_id}")
async def get_assignment_detail(assignment_id: int, student: dict = Depends(get_current_user)):
    """Lấy chi tiết một bài tập giáo viên giao kèm lần nộp gần nhất của học sinh để khôi phục khi reload."""
    conn = get_connection()
    cursor = conn.cursor()

    cursor.execute("""
        SELECT ca.*, c.class_name, u.full_name as teacher_name
        FROM class_assignments ca
        JOIN classes c ON ca.class_id = c.id
        JOIN users u ON ca.teacher_id = u.id
        WHERE ca.id = ?
    """, (assignment_id,))
    row = cursor.fetchone()
    if not row:
        conn.close()
        raise HTTPException(status_code=404, detail="Bài tập không tồn tại.")

    cursor.execute("""
        SELECT code, score, total_tests, status, results_json, ai_feedback, submitted_at
        FROM assignment_submissions
        WHERE assignment_id = ? AND student_id = ?
        ORDER BY submitted_at DESC
        LIMIT 1
    """, (assignment_id, student["id"]))
    last_sub = cursor.fetchone()
    conn.close()

    data = dict(row)
    try:
        tcs = json.loads(data["test_cases_json"])
        data["total_tests"] = len(tcs)
        data["test_case_count"] = len(tcs)
        # Chỉ hiển thị 1-2 test mẫu cho học sinh xem ví dụ
        data["sample_tests"] = tcs[:2]
    except Exception:
        data["total_tests"] = 0
        data["test_case_count"] = 0
        data["sample_tests"] = []
    data.pop("test_cases_json", None)

    if last_sub:
        sub_dict = dict(last_sub)
        try:
            sub_dict["results"] = json.loads(sub_dict.get("results_json") or "[]")
        except Exception:
            sub_dict["results"] = []
        data["last_submission"] = sub_dict
    else:
        data["last_submission"] = None

    return data


@classroom_router.post("/student/assignment/{assignment_id}/submit")
async def submit_assignment_code(assignment_id: int, req: SubmitAssignmentRequest, student: dict = Depends(get_current_user)):
    """Chấm bài tập giáo viên giao: chạy với bộ test của bài tập + AI Mentor nhận xét."""
    conn = get_connection()
    cursor = conn.cursor()

    cursor.execute("SELECT * FROM class_assignments WHERE id = ?", (assignment_id,))
    assignment = cursor.fetchone()

    if not assignment:
        conn.close()
        raise HTTPException(status_code=404, detail="Bài tập không tồn tại.")

    # Kiểm tra học sinh đã vào lớp và được duyệt chưa
    cursor.execute("SELECT status FROM class_members WHERE class_id = ? AND student_id = ?", (assignment["class_id"], student["id"]))
    cm = cursor.fetchone()
    conn.close()

    if not cm:
        raise HTTPException(status_code=403, detail="Bạn chưa tham gia lớp học này.")
    if cm["status"] == "pending":
        raise HTTPException(status_code=403, detail="Yêu cầu tham gia lớp của bạn đang chờ giáo viên phê duyệt.")

    if not req.code.strip():
        raise HTTPException(status_code=400, detail="Code không được rỗng.")

    # 1. Lấy test cases
    try:
        test_cases = json.loads(assignment["test_cases_json"])
    except Exception:
        raise HTTPException(status_code=500, detail="Dữ liệu test cases bị lỗi.")

    if not test_cases:
        raise HTTPException(status_code=400, detail="Bài tập chưa có test cases.")

    # 2. Chấm code
    time_limit = assignment["time_limit"] or 1.0
    judge_result = judge_submission(
        student_code=req.code,
        test_cases=test_cases,
        time_limit=time_limit
    )

    # 3. AI Mentor nhận xét
    api_key = (req.api_key or "").strip() or os.environ.get("GEMINI_API_KEY", "").strip() or get_setting("api_key", "").strip()
    model_name = (req.model_name or "").strip() or os.environ.get("GEMINI_MODEL", "").strip() or get_setting("model_name", "").strip() or "gemini-3.5-flash-lite"

    try:
        ai_feedback = analyze_student_code(
            api_key=api_key,
            model_name=model_name,
            problem_desc=f"# {assignment['title']}\n\n{assignment['description']}",
            student_code=req.code,
            judge_results={
                "score": judge_result["score"],
                "total": judge_result["total"],
                "details": [
                    {
                        "test": r["test"],
                        "status": r["status"],
                        "time_ms": r["time_ms"]
                    }
                    for r in judge_result["results"]
                ]
            }
        )
    except Exception as e:
        ai_feedback = f"AI Mentor phản hồi: {str(e)}"

    # 4. Lưu bài nộp vào DB
    conn = get_connection()
    cursor = conn.cursor()
    status_str = "AC" if judge_result["score"] == judge_result["total"] else "WA"

    cursor.execute("""
        INSERT INTO assignment_submissions 
        (assignment_id, student_id, student_name, code, score, total_tests, status, results_json, ai_feedback)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    """, (
        assignment_id,
        student["id"],
        student.get("full_name", "Học sinh"),
        req.code,
        judge_result["score"],
        judge_result["total"],
        status_str,
        json.dumps(judge_result["results"], ensure_ascii=False),
        ai_feedback
    ))
    conn.commit()
    conn.close()

    return {
        "score": judge_result["score"],
        "total": judge_result["total"],
        "status": status_str,
        "results": judge_result["results"],
        "ai_feedback": ai_feedback
    }


@classroom_router.get("/student/assignment/{assignment_id}/quiz")
async def get_student_quiz(assignment_id: int, student: dict = Depends(get_current_user)):
    """Học sinh lấy nội dung đề thi trắc nghiệm để làm bài (Ẩn đáp án nếu chưa nộp)."""
    conn = get_connection()
    cursor = conn.cursor()

    cursor.execute("""
        SELECT ca.*, c.class_name, u.full_name as teacher_name
        FROM class_assignments ca
        JOIN classes c ON ca.class_id = c.id
        JOIN users u ON ca.teacher_id = u.id
        WHERE ca.id = ? AND ca.assignment_type = 'quiz'
    """, (assignment_id,))
    assignment = cursor.fetchone()

    if not assignment:
        conn.close()
        raise HTTPException(status_code=404, detail="Đề thi trắc nghiệm không tồn tại.")

    # Kiểm tra xem học sinh đã nộp bài này chưa
    cursor.execute("""
        SELECT * FROM assignment_submissions 
        WHERE assignment_id = ? AND student_id = ? 
        ORDER BY submitted_at DESC LIMIT 1
    """, (assignment_id, student["id"]))
    sub = cursor.fetchone()
    conn.close()

    try:
        raw_questions = json.loads(assignment["quiz_data_json"] or "[]")
    except Exception:
        raw_questions = []

    has_submitted = sub is not None
    mcq_cnt, tf_cnt = count_question_types(raw_questions)
    client_questions = []

    if has_submitted:
        # Nếu đã nộp: Trả về đầy đủ đáp án đúng và lời giải để học sinh xem lại
        saved_answers = {}
        saved_results = []
        try:
            saved_answers = json.loads(sub["answers_json"] or sub["code"] or "{}")
        except Exception:
            pass
        try:
            saved_results = json.loads(sub["results_json"] or "[]")
        except Exception:
            saved_results = []

        for q in raw_questions:
            q_copy = dict(q)
            q_copy["type"] = get_question_type(q_copy)
            client_questions.append(q_copy)

        score_10_val = round((float(sub["score"] or 0) * 10.0 / float(sub["total_tests"] or 1)), 2) if (sub["total_tests"] or 0) > 0 else 0.0
        correct_full = sum(1 for r in saved_results if isinstance(r, dict) and r.get("is_correct")) if saved_results else (sub["score"] if tf_cnt == 0 else 0)

        return {
            "has_submitted": True,
            "title": assignment["title"],
            "description": assignment["description"],
            "duration_minutes": assignment["duration_minutes"] or 45,
            "teacher_name": assignment["teacher_name"],
            "class_name": assignment["class_name"],
            "total_questions": len(raw_questions),
            "mcq_count": mcq_cnt,
            "true_false_count": tf_cnt,
            "score": sub["score"],
            "score_10": score_10_val,
            "correct_full_count": correct_full,
            "total_tests": sub["total_tests"],
            "status": sub["status"],
            "submitted_at": sub["submitted_at"],
            "user_answers": saved_answers,
            "results": saved_results,
            "questions": client_questions
        }
    else:
        # Nếu chưa nộp: Ẩn answer và explanation để chống gian lận
        for q in raw_questions:
            qtype = get_question_type(q)
            if qtype == "true_false":
                client_questions.append({
                    "id": q["id"],
                    "type": "true_false",
                    "question": q.get("question", ""),
                    "statements": [{"text": s.get("text", "")} for s in (q.get("statements") or [])],
                })
            else:
                client_questions.append({
                    "id": q["id"],
                    "type": "mcq",
                    "question": q.get("question", ""),
                    "options": q.get("options") or [],
                })

        return {
            "has_submitted": False,
            "title": assignment["title"],
            "description": assignment["description"],
            "duration_minutes": assignment["duration_minutes"] or 45,
            "teacher_name": assignment["teacher_name"],
            "class_name": assignment["class_name"],
            "total_questions": len(raw_questions),
            "mcq_count": mcq_cnt,
            "true_false_count": tf_cnt,
            "questions": client_questions
        }


@classroom_router.post("/student/assignment/{assignment_id}/submit-quiz")
async def submit_student_quiz(assignment_id: int, req: SubmitQuizRequest, student: dict = Depends(get_current_user)):
    """Học sinh nộp bài thi trắc nghiệm (MCQ + Đúng/Sai): Tự động chấm điểm theo chuẩn GDPT 2018 và lưu kết quả."""
    conn = get_connection()
    cursor = conn.cursor()

    cursor.execute("""
        SELECT * FROM class_assignments 
        WHERE id = ? AND assignment_type = 'quiz'
    """, (assignment_id,))
    assignment = cursor.fetchone()

    if not assignment:
        conn.close()
        raise HTTPException(status_code=404, detail="Đề thi không tồn tại.")

    # Kiểm tra học sinh đã vào lớp và được duyệt chưa
    cursor.execute("SELECT status FROM class_members WHERE class_id = ? AND student_id = ?", (assignment["class_id"], student["id"]))
    cm = cursor.fetchone()
    if not cm:
        conn.close()
        raise HTTPException(status_code=403, detail="Bạn chưa tham gia lớp học này.")
    if cm["status"] == "pending":
        conn.close()
        raise HTTPException(status_code=403, detail="Yêu cầu tham gia lớp của bạn đang chờ giáo viên phê duyệt.")

    try:
        questions = json.loads(assignment["quiz_data_json"] or "[]")
    except Exception:
        conn.close()
        raise HTTPException(status_code=500, detail="Dữ liệu câu hỏi bị lỗi.")

    if not questions:
        conn.close()
        raise HTTPException(status_code=400, detail="Đề thi chưa có câu hỏi.")

    # Chấm điểm tự động (hỗ trợ cả Phần I: MCQ và Phần II: Đúng/Sai lũy tiến)
    mcq_cnt, tf_cnt = count_question_types(questions)
    correct_count = 0
    total_q = len(questions)
    total_weight = 0.0
    earned_weight = 0.0
    results_detail = []
    normalized_answers: Dict[str, Any] = {}

    for q in questions:
        q_id_str = str(q["id"])
        qtype = get_question_type(q)

        if qtype == "true_false":
            stmts = q.get("statements") or []
            total_weight += TF_WEIGHT
            raw_chosen = req.answers.get(q_id_str)
            chosen_map: Dict[str, bool] = {}
            if isinstance(raw_chosen, dict):
                for sk, sv in raw_chosen.items():
                    b = parse_bool_choice(sv)
                    if b is not None:
                        chosen_map[str(sk)] = b
            if chosen_map:
                normalized_answers[q_id_str] = chosen_map

            matched = 0
            stmt_results = []
            for si, st in enumerate(stmts):
                expected = bool(st.get("answer", False))
                picked = chosen_map.get(str(si))
                st_ok = (picked is not None and picked == expected)
                if st_ok:
                    matched += 1
                stmt_results.append({
                    "idx": si,
                    "chosen": picked,
                    "correct": expected,
                    "is_correct": st_ok,
                })

            ratio = calc_tf_ratio(matched, len(stmts))
            earned_weight += TF_WEIGHT * ratio
            is_full = (len(stmts) > 0 and matched == len(stmts))
            if is_full:
                correct_count += 1
            results_detail.append({
                "id": q["id"],
                "type": "true_false",
                "chosen": chosen_map,
                "matched_count": matched,
                "total_statements": len(stmts),
                "score_ratio": ratio,
                "is_correct": is_full,
                "statement_results": stmt_results,
                "explanation": q.get("explanation", "")
            })
        else:
            total_weight += MCQ_WEIGHT
            raw_chosen = req.answers.get(q_id_str)
            chosen_opt = None
            if raw_chosen is not None and not isinstance(raw_chosen, (dict, list, bool)):
                try:
                    chosen_opt = int(raw_chosen)
                except (TypeError, ValueError):
                    chosen_opt = None
            if chosen_opt is not None:
                normalized_answers[q_id_str] = chosen_opt
            is_correct = (chosen_opt is not None and chosen_opt == int(q.get("answer") or 0))
            if is_correct:
                correct_count += 1
                earned_weight += MCQ_WEIGHT
            results_detail.append({
                "id": q["id"],
                "type": "mcq",
                "chosen": chosen_opt,
                "correct_answer": int(q.get("answer") or 0),
                "is_correct": is_correct,
                "explanation": q.get("explanation", "")
            })

    score_10 = round((earned_weight * 10.0 / total_weight), 2) if total_weight > 0 else 0.0
    status_str = f"{score_10}/10"

    if tf_cnt > 0:
        db_score = int(round(earned_weight * 100))
        db_total = max(1, int(round(total_weight * 100)))
        feedback_txt = f"Đạt {score_10}/10 điểm ({correct_count}/{total_q} câu trọn vẹn, gồm {mcq_cnt} câu TN & {tf_cnt} câu Đúng/Sai). Hoàn thành sau {req.time_spent_seconds} giây."
    else:
        db_score = correct_count
        db_total = total_q
        feedback_txt = f"Đạt {score_10}/10 điểm ({correct_count}/{total_q} câu đúng). Hoàn thành sau {req.time_spent_seconds} giây."

    # Lưu kết quả nộp bài vào DB
    cursor.execute("""
        INSERT INTO assignment_submissions 
        (assignment_id, student_id, student_name, code, score, total_tests, status, results_json, answers_json, ai_feedback)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    """, (
        assignment_id,
        student["id"],
        student.get("full_name", "Học sinh"),
        json.dumps(normalized_answers),
        db_score,
        db_total,
        status_str,
        json.dumps(results_detail, ensure_ascii=False),
        json.dumps(normalized_answers),
        feedback_txt
    ))
    conn.commit()
    conn.close()

    full_qs_out = [{**q, "type": get_question_type(q)} for q in questions]
    return {
        "success": True,
        "score": db_score,
        "total": db_total,
        "correct_full_count": correct_count,
        "total_questions": total_q,
        "mcq_count": mcq_cnt,
        "true_false_count": tf_cnt,
        "score_10": score_10,
        "status": status_str,
        "results": results_detail,
        "full_questions": full_qs_out
    }

