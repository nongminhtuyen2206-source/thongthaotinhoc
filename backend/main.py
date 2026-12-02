"""
main.py - FastAPI Backend chính cho nền tảng luyện thi HSG Tin học Python.
Cung cấp API cho: lộ trình, bài giảng, chấm bài, AI Mentor, tiến độ.
"""

import os
import sys
import json

# Đảm bảo thư mục backend nằm trong sys.path để import an toàn dù chạy từ thư mục gốc hay backend
BACKEND_DIR = os.path.dirname(os.path.abspath(__file__))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from dotenv import load_dotenv
env_path = os.path.join(os.path.dirname(BACKEND_DIR), ".env")
load_dotenv(dotenv_path=env_path, override=True)

from fastapi import FastAPI, HTTPException, Depends, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
from pydantic import BaseModel
from typing import Optional, List, Dict, Any, Union

from seed_data import get_all_stages, get_stage, get_problem, get_test_cases
from judge import judge_submission, sanitize_traceback_paths
from ai_mentor import analyze_student_code
from database import (
    save_submission, get_progress, get_submissions,
    save_setting, get_setting,
    get_sample_code, save_sample_code,
    get_db_engine_info, get_user_learning_state, save_user_learning_state
)
from auth import auth_router, admin_router, get_optional_user
from classroom import classroom_router
from lab_environments import lab_router
from exams import exam_router

# ============================================================================
# KHỞI TẠO APP
# ============================================================================

app = FastAPI(
    title="HSG Python - Luyện thi Học Sinh Giỏi Tin học",
    description="Nền tảng dạy và luyện thi HSG Tin học bằng Python từ con số 0",
    version="1.0.0"
)

# CORS cho phép frontend truy cập
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Serve frontend static files
FRONTEND_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "frontend")
if os.path.exists(FRONTEND_DIR):
    app.mount("/static", StaticFiles(directory=FRONTEND_DIR), name="static")

# Đăng ký các router Auth, Admin, Classroom, Lab Thực hành và Kì thi
app.include_router(auth_router)
app.include_router(admin_router)
app.include_router(classroom_router)
app.include_router(lab_router)
app.include_router(exam_router)


# ============================================================================
# MODELS
# ============================================================================

class SubmitRequest(BaseModel):
    problem_id: str
    code: str
    api_key: Optional[str] = None
    model_name: Optional[str] = None


class RunRequest(BaseModel):
    code: str
    input_data: str = ""


class DebugRequest(BaseModel):
    problem_id: str
    code: str
    test_index: int = 0


class SettingsRequest(BaseModel):
    api_key: str = ""
    model_name: str = "gemini-3.5-flash-lite"


class TheoryAskRequest(BaseModel):
    stage_id: Optional[Union[int, str]] = None
    stage_title: Optional[str] = ""
    theory_context: Optional[str] = ""
    question: str
    history: Optional[List[Dict[str, Any]]] = []
    api_key: Optional[str] = None
    model_name: Optional[str] = None


class LearningStateRequest(BaseModel):
    read_theory: List[str] = []
    thpt_quiz: Dict[str, Any] = {}



# ============================================================================
# API ENDPOINTS
# ============================================================================

@app.get("/health")
async def health_check():
    """Endpoint nhẹ kiểm tra server và trạng thái cơ sở dữ liệu."""
    return {"status": "alive", "database": get_db_engine_info()}


async def keep_alive_background_task():
    """Background task: mỗi 10 phút tự động gửi GET /health tới RENDER_EXTERNAL_URL để giữ server Render luôn thức 24/24."""
    import asyncio
    import httpx

    # Chờ 60 giây sau khi server khởi động
    await asyncio.sleep(60)
    while True:
        render_url = os.environ.get("RENDER_EXTERNAL_URL", "").strip() or os.environ.get("PING_URL", "").strip()
        if render_url:
            health_url = render_url.rstrip("/") + "/health"
            try:
                async with httpx.AsyncClient(timeout=15.0) as client:
                    res = await client.get(health_url)
                    print(f"[Keep-Alive 24/7] Ping thành công {health_url} - Status {res.status_code}")
            except Exception as e:
                print(f"[Keep-Alive 24/7] Ping {health_url} gặp lỗi: {e}")
        # Chờ 10 phút (600 giây)
        await asyncio.sleep(600)


@app.on_event("startup")
async def startup_event():
    import asyncio
    asyncio.create_task(keep_alive_background_task())


@app.get("/")
async def serve_frontend():
    """Serve trang chủ frontend."""
    index_path = os.path.join(FRONTEND_DIR, "index.html")
    if os.path.exists(index_path):
        return FileResponse(index_path, headers={"Cache-Control": "no-cache, no-store, must-revalidate"})
    return {"message": "HSG Python API - Frontend chưa được cài đặt"}


@app.get("/api/stages")
async def list_stages():
    """Lấy danh sách tất cả các chặng học tập."""
    stages = get_all_stages()
    # Trả về danh sách rút gọn (không kèm theory dài)
    result = []
    for s in stages:
        result.append({
            "id": s["id"],
            "title": s["title"],
            "icon": s["icon"],
            "problems": [
                {
                    "id": p["id"],
                    "title": p["title"],
                    "difficulty": p["difficulty"],
                    "order": p["order"],
                }
                for p in s["problems"]
            ]
        })
    return {"stages": result}


@app.get("/api/thpt/practice")
async def get_all_thpt_practice_summaries():
    """Lấy danh sách tóm tắt tất cả các chuyên đề trắc nghiệm THPT."""
    from thpt_quiz_data import get_all_quiz_summaries
    return {"quizzes": get_all_quiz_summaries()}


@app.get("/api/thpt/practice/{topic_id}")
async def get_thpt_practice(topic_id: str):
    """Lấy danh sách 20 câu hỏi trắc nghiệm kèm bẫy & giải thích cho chuyên đề THPT."""
    from thpt_quiz_data import get_quiz_for_topic
    data = get_quiz_for_topic(topic_id)
    if not data:
        raise HTTPException(status_code=404, detail="Không tìm thấy bài tập trắc nghiệm cho chuyên đề này")
    return data


@app.get("/api/thpt/{topic_id}")
async def get_thpt_theory(topic_id: str):
    """Lấy nội dung lý thuyết Ôn TN THPT QGia theo từng chuyên đề."""
    # Danh sách các file tương ứng với ID
    file_map = {
        "1": "1_MangMayTinh.md",
        "2": "2_TriTueNhanTao.md",
        "3": "3_CoSoDuLieu.md",
        "4": "4_HTML_CSS.md",
        "5": "5_BaoMatAnToan.md",
        "3_exercises": "3_CoSoDuLieu_Exercises.md"
    }
    
    filename = file_map.get(topic_id)
    if not filename:
        return {"theory": "# Không tìm thấy chuyên đề này!"}
        
    md_path = os.path.join(os.path.dirname(BACKEND_DIR), "Ôn TN THPT QGia", "ChuyenDe", filename)
    if os.path.exists(md_path):
        with open(md_path, 'r', encoding='utf-8') as f:
            return {"theory": f.read()}
    return {"theory": f"# Đang cập nhật nội dung cho chuyên đề {topic_id}..."}


@app.get("/api/stages/{stage_id}")
async def get_stage_detail(stage_id: int):
    """Lấy chi tiết một chặng (lý thuyết + vũ khí + danh sách bài tập)."""
    stage = get_stage(stage_id)
    if not stage:
        raise HTTPException(status_code=404, detail="Không tìm thấy chặng này")
    return {
        "id": stage["id"],
        "title": stage["title"],
        "icon": stage["icon"],
        "theory": stage["theory"],
        "weapon": stage["weapon"],
        "problems": [
            {
                "id": p["id"],
                "title": p["title"],
                "difficulty": p["difficulty"],
                "order": p["order"],
                "description": p["description"],
                "time_limit": p["time_limit"],
            }
            for p in stage["problems"]
        ]
    }


@app.get("/api/problems/{problem_id}")
async def get_problem_detail(problem_id: str):
    """Lấy chi tiết một bài tập."""
    problem = get_problem(problem_id)
    if not problem:
        raise HTTPException(status_code=404, detail="Không tìm thấy bài tập")
    return {
        "id": problem["id"],
        "stage_id": problem["stage_id"],
        "title": problem["title"],
        "difficulty": problem["difficulty"],
        "description": problem["description"],
        "time_limit": problem["time_limit"],
    }


@app.post("/api/run")
def run_code(req: RunRequest, current_user: Optional[dict] = Depends(get_optional_user)):
    """Chạy thử code với input tùy chọn (yêu cầu đăng nhập)."""
    if not current_user:
        raise HTTPException(
            status_code=401,
            detail="Vui lòng đăng nhập tài khoản để sử dụng khung Code và chạy thử chương trình."
        )
    import subprocess
    import sys
    import tempfile
    import time

    if not req.code.strip():
        raise HTTPException(status_code=400, detail="Code không được rỗng")

    tmp_file = None
    try:
        tmp_file = tempfile.NamedTemporaryFile(
            mode='w', suffix='.py', delete=False, encoding='utf-8'
        )
        tmp_file.write(req.code)
        tmp_file.close()

        start = time.perf_counter()
        process = subprocess.run(
            [sys.executable, "-u", tmp_file.name],
            input=req.input_data,
            capture_output=True,
            text=True,
            timeout=5.0,
            cwd=tempfile.gettempdir(),
        )
        elapsed = time.perf_counter() - start

        return {
            "output": process.stdout,
            "error": sanitize_traceback_paths(process.stderr, tmp_file.name),
            "time_ms": round(elapsed * 1000, 1),
            "return_code": process.returncode,
        }

    except subprocess.TimeoutExpired:
        return {
            "output": "",
            "error": "Chương trình chạy quá 5 giây!",
            "time_ms": 5000,
            "return_code": -1,
        }
    except Exception as e:
        return {
            "output": "",
            "error": str(e),
            "time_ms": 0,
            "return_code": -1,
        }
    finally:
        if tmp_file and os.path.exists(tmp_file.name):
            try:
                os.unlink(tmp_file.name)
            except OSError:
                pass


@app.post("/api/submit")
def submit_code(req: SubmitRequest, current_user: Optional[dict] = Depends(get_optional_user)):
    """Nộp bài chấm 10 test cases + AI Mentor nhận xét (yêu cầu đăng nhập)."""
    if not current_user:
        raise HTTPException(
            status_code=401,
            detail="Vui lòng đăng nhập tài khoản để nộp bài và chấm điểm tự động."
        )
    user_id = current_user["id"]
    user_name = current_user["full_name"]
    
    if req.problem_id == "thpt_3_sql":
        problem = {
            "id": "thpt_3_sql",
            "stage_id": "thpt_3",
            "title": "Bài tập truy vấn SQL THPT",
            "description": "Viết 8 câu lệnh SQL (SELECT) giải quyết 8 yêu cầu truy vấn dữ liệu từ bảng HOC_SINH và DIEM_THI. Hệ thống sẽ dùng AI để đọc hiểu và nhận xét code SQL của em.",
            "time_limit": 1.0
        }
        test_cases = []
        judge_result = {
            "score": 10,
            "total": 10,
            "results": [{"test": i, "status": "AC", "time_ms": 1} for i in range(1, 11)]
        }
    else:
        problem = get_problem(req.problem_id)
        if not problem:
            raise HTTPException(status_code=404, detail="Không tìm thấy bài tập")

        if not req.code.strip():
            raise HTTPException(status_code=400, detail="Code không được rỗng")

        # 1. Sinh 10 test cases
        test_cases = get_test_cases(req.problem_id)
        if not test_cases:
            raise HTTPException(status_code=500, detail="Không sinh được test cases")

        # 2. Chấm bài
        judge_result = judge_submission(
            student_code=req.code,
            test_cases=test_cases,
            time_limit=problem.get("time_limit", 1.0)
        )

    # 3. Gọi AI Mentor: luôn gọi bất kể có API key hay không (fallback heuristic bắt buộc)
    ai_feedback = ""
    api_key = (req.api_key or "").strip() or os.environ.get("GEMINI_API_KEY", "").strip() or get_setting("api_key", "").strip()
    model_name = (req.model_name or "").strip() or os.environ.get("GEMINI_MODEL", "").strip() or get_setting("model_name", "").strip() or "gemini-3.5-flash-lite"

    # Kiểm tra cache code mẫu cho bài này (chỉ sinh 1 lần, lưu mãi)
    cached_sample = get_sample_code(req.problem_id)

    try:
        ai_feedback = analyze_student_code(
            api_key=api_key,
            model_name=model_name,
            problem_desc=problem["description"],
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
            },
            cached_sample_code=cached_sample,  # Truyền code mẫu đã cache (nếu có)
        )
    except Exception as e:
        ai_feedback = f"Lỗi khi gọi AI Mentor: {str(e)}"

    # Nếu AI sinh ra code mẫu mới (lần đầu tiên cho bài này), lưu vào cache
    if not cached_sample:
        from ai_mentor import _sinh_code_mau, _format_code_mau_block
        new_sample = _sinh_code_mau(problem["description"], req.code)
        if new_sample:
            save_sample_code(req.problem_id, new_sample)
            ty_le_dung = judge_result["score"] / judge_result["total"] if judge_result["total"] > 0 else 0
            if ty_le_dung < 0.5 and "```python" not in ai_feedback:
                ai_feedback += "\n" + _format_code_mau_block(new_sample)

    # 4. Lưu kết quả
    save_submission(
        problem_id=req.problem_id,
        stage_id=problem["stage_id"],
        code=req.code,
        score=judge_result["score"],
        total_tests=judge_result["total"],
        status="AC" if judge_result["score"] == judge_result["total"] else "WA",
        results=judge_result["results"],
        ai_feedback=ai_feedback,
        user_id=user_id,
        user_name=user_name,
    )

    # 5. Trả về kết quả đầy đủ cho tất cả 10 test (không ẩn test 6-10)
    sanitized_results = []
    for r in judge_result["results"]:
        entry = {
            "test": r["test"],
            "status": r["status"],
            "time_ms": r["time_ms"],
            "input": r["input"][:2000] if len(r.get("input", "")) > 2000 else r.get("input", ""),
            "student_output": r.get("student_output", "")[:2000],
            "expected_output": r.get("expected_output", "")[:2000],
            "error": r.get("error", "")[:500] if r.get("error") else "",
        }
        sanitized_results.append(entry)

    return {
        "score": judge_result["score"],
        "total": judge_result["total"],
        "results": sanitized_results,
        "ai_feedback": ai_feedback,
    }


@app.post("/api/ai/ask-theory")
def handle_ask_theory(req: TheoryAskRequest):
    """Hỏi đáp thắc mắc lý thuyết với Thầy giáo AI (chạy đa luồng, luôn trả JSON hợp lệ cả khi chưa đăng nhập)."""
    if not req.question or not req.question.strip():
        raise HTTPException(status_code=400, detail="Vui lòng nhập câu hỏi.")

    try:
        from ai_mentor import ask_theory_teacher, _heuristic_theory_answer
        answer = ask_theory_teacher(
            api_key=req.api_key or "",
            model_name=req.model_name or "",
            stage_title=req.stage_title or f"Chặng {req.stage_id}",
            theory_context=req.theory_context or "",
            question=req.question.strip(),
            history=req.history or []
        )
        return {"answer": answer, "stage_title": req.stage_title}
    except Exception as e:
        try:
            from ai_mentor import _heuristic_theory_answer
            fallback = _heuristic_theory_answer(
                stage_title=req.stage_title or "Ôn tập Tin học",
                question=req.question.strip(),
                theory_context=req.theory_context or "",
            )
            return {"answer": fallback, "stage_title": req.stage_title, "fallback": True}
        except Exception:
            return {
                "answer": f"Thầy giáo AI đang bận tạm thời ({str(e)}). Em hãy thử lại sau vài giây nhé!",
                "stage_title": req.stage_title,
                "fallback": True,
            }


@app.get("/api/ai/status")
def get_ai_status():
    """Xem tình trạng các khóa API, bộ nhớ đệm và nhà cung cấp dự phòng (không lộ mật khẩu)."""
    from ai_mentor import get_ai_engine_status
    return get_ai_engine_status()



@app.get("/api/progress")
async def get_student_progress(current_user: Optional[dict] = Depends(get_optional_user)):
    """Lấy tiến độ học tập tổng hợp (cá nhân hóa theo tài khoản)."""
    user_id = current_user["id"] if current_user else None
    progress = get_progress(user_id=user_id)
    return {"progress": progress}


@app.get("/api/learning-state")
async def api_get_learning_state(current_user: Optional[dict] = Depends(get_optional_user)):
    """Lấy trạng thái đã đọc lý thuyết và trắc nghiệm THPT theo từng tài khoản."""
    if not current_user:
        return {"authenticated": False, "read_theory": [], "thpt_quiz": {}}
    state = get_user_learning_state(current_user["id"])
    return {"authenticated": True, **state}


@app.put("/api/learning-state")
async def api_save_learning_state(
    req: LearningStateRequest,
    current_user: Optional[dict] = Depends(get_optional_user),
):
    """Lưu trạng thái đã đọc lý thuyết và trắc nghiệm THPT cho tài khoản đang đăng nhập."""
    if not current_user:
        return {"status": "ignored", "authenticated": False}
    save_user_learning_state(current_user["id"], req.read_theory, req.thpt_quiz)
    return {"status": "ok", "authenticated": True}


@app.get("/api/submissions/{problem_id}")
async def get_problem_submissions(
    problem_id: str,
    limit: int = 5,
    current_user: Optional[dict] = Depends(get_optional_user),
):
    """Lấy lịch sử nộp bài của người dùng hiện tại cho bài tập này."""
    if not current_user:
        return {"submissions": []}
    subs = get_submissions(problem_id, limit, user_id=current_user["id"])
    return {"submissions": subs}


@app.post("/api/settings")
async def update_settings(req: SettingsRequest):
    """Cập nhật cài đặt API key và model name."""
    if req.api_key:
        save_setting("api_key", req.api_key)
    if req.model_name:
        save_setting("model_name", req.model_name)
    return {"status": "ok", "message": "Đã lưu cài đặt"}


@app.get("/api/settings")
async def get_settings():
    """Lấy cài đặt hiện tại (bảo mật: không gửi API Key của giáo viên về trình duyệt)."""
    from ai_mentor import has_any_ai_provider
    has_server_key = has_any_ai_provider()
    default_model = os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite").strip()
    return {
        "api_key": "",  # Bảo mật: không để lộ API key giáo viên cho học sinh
        "model_name": os.environ.get("GEMINI_MODEL", "").strip() or get_setting("model_name", default_model),
        "has_server_key": has_server_key,
    }


@app.post("/api/debug")
def debug_code(req: DebugRequest, current_user: Optional[dict] = Depends(get_optional_user)):
    """API dùng để chạy debugger từng bước trên test case cụ thể (yêu cầu đăng nhập)."""
    if not current_user:
        raise HTTPException(
            status_code=401,
            detail="Vui lòng đăng nhập tài khoản để sử dụng trình gỡ lỗi Debug."
        )
    problem = get_problem(req.problem_id)
    if not problem:
        raise HTTPException(status_code=404, detail="Không tìm thấy bài tập")

    test_cases = get_test_cases(req.problem_id)
    if not test_cases or req.test_index >= len(test_cases) or req.test_index < 0:
        raise HTTPException(status_code=404, detail="Không tìm thấy test case hợp lệ")

    input_data = test_cases[req.test_index]["input"]
    
    # Import debugger function (tránh circular/circular-like imports if any)
    try:
        from debugger import run_debug_trace
    except ImportError:
        raise HTTPException(status_code=500, detail="Tính năng Debugger chưa được kích hoạt")

    result = run_debug_trace(req.code, input_data)
    
    if result["status"] == "error":
        return {"status": "error", "message": result["error"]}
        
    return {
        "status": "success",
        "steps": result["steps"],
        "final_stdout": result["final_stdout"]
    }

# ============================================================================
# CHẠY SERVER
# ============================================================================

if __name__ == "__main__":
    import uvicorn
    import sys
    import io
    # Fix Unicode output on Windows console
    if sys.platform == "win32":
        try:
            sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
            sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace')
        except Exception:
            pass

    # Đọc cổng từ biến môi trường PORT (tương thích Render, Hugging Face Spaces hoặc mặc định 8000/7860)
    port = int(os.environ.get("PORT", 8000))
    print("=" * 60)
    print("HSG Python - Luyen thi Hoc Sinh Gioi Tin hoc")
    print("=" * 60)
    print(f"Truy cap: http://0.0.0.0:{port}")
    print(f"API Docs: http://0.0.0.0:{port}/docs")
    print("=" * 60)
    uvicorn.run("main:app", host="0.0.0.0", port=port, reload=True, app_dir=BACKEND_DIR)
