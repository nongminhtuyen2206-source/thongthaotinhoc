"""
ai_mentor.py - Module AI Mentor & Thầy giáo AI chống quá tải cho HSG Python.
Kiến trúc 4 lớp chống 429/503:
1. Bộ nhớ đệm SQLite (trả ngay ~5ms cho câu hỏi/bài nộp lặp lại, không tốn lượt gọi API).
2. Xoay vòng nhiều khóa API (hỗ trợ nhiều key Gemini/Groq/OpenRouter song song).
3. Ngắt mạch tự động + Gọi REST thất bại nhanh (không gọi lặp SDK+REST, tự tạm nghỉ khi gặp 429/503/404).
4. Dự phòng nhiều nhà cung cấp: Gemini -> Groq -> OpenRouter -> OpenAI-Compatible -> Bộ phân tích nội bộ.
"""

import os
import json
import re
import time
import hashlib
import threading
import requests
from requests.adapters import HTTPAdapter

# Tự động nạp file .env nếu có (dành cho local)
_MODULE_DIR = os.path.dirname(os.path.abspath(__file__))
for _env_file in [os.path.join(os.path.dirname(_MODULE_DIR), ".env"), os.path.join(_MODULE_DIR, ".env")]:
    if os.path.exists(_env_file):
        try:
            with open(_env_file, "r", encoding="utf-8") as _f:
                for _line in _f:
                    _line = _line.strip()
                    if _line and not _line.startswith("#") and "=" in _line:
                        _k, _v = _line.split("=", 1)
                        _k = _k.strip()
                        _v = _v.strip().strip("'\"")
                        if _k and _k not in os.environ:
                            os.environ[_k] = _v
        except Exception:
            pass


# ============================================================================
# BỘ ĐIỀU PHỐI AI CHỐNG QUÁ TẢI: XOAY VÒNG KEY + NGẮT MẠCH + DỰ PHÒNG ĐA NGUỒN
# ============================================================================

_HTTP_SESSION = requests.Session()
_HTTP_ADAPTER = HTTPAdapter(pool_connections=16, pool_maxsize=32, max_retries=0)
_HTTP_SESSION.mount("https://", _HTTP_ADAPTER)
_HTTP_SESSION.mount("http://", _HTTP_ADAPTER)

_STATE_LOCK = threading.Lock()
_COOLDOWNS: dict = {}        # nhãn -> thời điểm hết tạm nghỉ (monotonic)
_DEAD_MODELS: set = set()    # (nhà cung cấp, model) trả về 404/không hỗ trợ
_RR_INDEX: dict = {}         # con trỏ xoay vòng key theo từng nhà cung cấp

_MAX_CONCURRENCY = max(1, int(os.environ.get("AI_MAX_CONCURRENCY", "6") or "6"))
_AI_SEMAPHORE = threading.BoundedSemaphore(_MAX_CONCURRENCY)

_STATS = {
    "total_calls": 0,
    "cache_hits": 0,
    "gemini_ok": 0,
    "groq_ok": 0,
    "openrouter_ok": 0,
    "openai_compat_ok": 0,
    "heuristic_fallbacks": 0,
    "errors_429": 0,
    "errors_503": 0,
    "errors_other": 0,
    "last_provider": "",
    "last_error": "",
}

_DEFAULT_GEMINI_MODELS = [
    "gemini-3.5-flash-lite",
    "gemini-2.5-flash-lite",
    "gemini-2.5-flash",
    "gemini-2.0-flash-lite",
    "gemini-2.0-flash",
    "gemini-3.8-flash",
]

_DEFAULT_GROQ_MODELS = [
    "llama-3.3-70b-versatile",
    "llama-3.1-8b-instant",
]

_DEFAULT_OPENROUTER_MODELS = [
    "google/gemini-2.0-flash-exp:free",
    "meta-llama/llama-3.3-70b-instruct:free",
    "qwen/qwen-2.5-coder-32b-instruct:free",
]


def _key_fingerprint(api_key: str) -> str:
    """Tạo mã định danh ngắn ẩn danh của key để theo dõi tạm nghỉ mà không lộ khóa bí mật."""
    if not api_key:
        return "none"
    h = hashlib.sha256(api_key.encode("utf-8")).hexdigest()[:8]
    prefix = api_key[:4] if len(api_key) >= 4 else "key"
    return f"{prefix}..{h}"


def _split_keys(raw: str) -> list:
    """Tách danh sách key ngăn cách bởi dấu phẩy, chấm phẩy hoặc xuống dòng."""
    if not raw:
        return []
    out = []
    for part in re.split(r"[,;\n\r]+", raw):
        k = part.strip().strip("'\"")
        if k and not k.lower().startswith("your_") and k not in out:
            out.append(k)
    return out


def _collect_env_keys(primary_env: str, pool_env: str, numbered_prefix: str = "") -> list:
    """Gom tất cả API key hợp lệ từ biến môi trường (hỗ trợ key đơn, danh sách dấu phẩy và key _2.._10)."""
    keys = []
    for raw in [os.environ.get(pool_env, ""), os.environ.get(primary_env, "")]:
        for k in _split_keys(raw):
            if k not in keys:
                keys.append(k)
    if numbered_prefix:
        for i in range(1, 11):
            k = os.environ.get(f"{numbered_prefix}_{i}", "").strip().strip("'\"")
            if k and not k.lower().startswith("your_") and k not in keys:
                keys.append(k)
    return keys


def _collect_gemini_keys(explicit_key: str = "") -> list:
    """Tạo danh sách Gemini API key xoay vòng + ưu tiên key riêng của học sinh nếu có."""
    server_keys = _collect_env_keys("GEMINI_API_KEY", "GEMINI_API_KEYS", "GEMINI_API_KEY")
    try:
        from database import get_setting
        db_key = (get_setting("api_key", "") or "").strip()
        for k in _split_keys(db_key):
            if k not in server_keys:
                server_keys.append(k)
    except Exception:
        pass

    if len(server_keys) > 1:
        with _STATE_LOCK:
            idx = _RR_INDEX.get("gemini", 0) % len(server_keys)
            _RR_INDEX["gemini"] = idx + 1
        server_keys = server_keys[idx:] + server_keys[:idx]

    explicit = (explicit_key or "").strip()
    if explicit and not explicit.lower().startswith("your_") and explicit not in server_keys:
        return [explicit] + server_keys
    return server_keys


def _rotate_list(provider: str, items: list) -> list:
    if len(items) <= 1:
        return items
    with _STATE_LOCK:
        idx = _RR_INDEX.get(provider, 0) % len(items)
        _RR_INDEX[provider] = idx + 1
    return items[idx:] + items[:idx]


def _is_in_cooldown(tag: str) -> bool:
    now = time.monotonic()
    with _STATE_LOCK:
        exp = _COOLDOWNS.get(tag, 0.0)
        if exp > now:
            return True
        if tag in _COOLDOWNS:
            del _COOLDOWNS[tag]
        return False


def _set_cooldown(tag: str, seconds: float):
    until = time.monotonic() + max(5.0, float(seconds))
    with _STATE_LOCK:
        prev = _COOLDOWNS.get(tag, 0.0)
        if until > prev:
            _COOLDOWNS[tag] = until


def _is_model_dead(provider: str, model_name: str) -> bool:
    with _STATE_LOCK:
        return (provider, model_name) in _DEAD_MODELS


def _mark_model_dead(provider: str, model_name: str):
    with _STATE_LOCK:
        _DEAD_MODELS.add((provider, model_name))


def _record_stat(field: str, last_provider: str = "", last_error: str = ""):
    with _STATE_LOCK:
        if field in _STATS and isinstance(_STATS[field], int):
            _STATS[field] += 1
        if last_provider:
            _STATS["last_provider"] = last_provider
        if last_error:
            _STATS["last_error"] = last_error[:240]


def _parse_retry_after(resp, default_sec: float) -> float:
    try:
        ra = resp.headers.get("Retry-After")
        if ra:
            val = float(ra)
            return min(max(val, 15.0), 120.0)
    except Exception:
        pass
    return default_sec


def _get_clean_models(requested_model: str) -> list:
    """Danh sach model Gemini uu tien thu theo thu tu."""
    valid_models = []
    if requested_model:
        for m in _split_keys(requested_model):
            if m not in valid_models:
                valid_models.append(m)
    env_fallback = _split_keys(os.environ.get("GEMINI_FALLBACK_MODELS", ""))
    for m in env_fallback + _DEFAULT_GEMINI_MODELS:
        if m not in valid_models:
            valid_models.append(m)
    return valid_models


def _call_gemini_rest(api_key: str, model_name: str, prompt: str, timeout=(4, 15)) -> tuple:
    """
    Gọi thẳng Gemini REST API, thất bại nhanh (không tự retry ngầm làm treo web).
    Trả về: (text, status_code, error_msg, retry_after_sec)
    """
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_name}:generateContent"
    headers = {"Content-Type": "application/json", "x-goog-api-key": api_key}
    payload = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {"temperature": 0.65, "maxOutputTokens": 2800},
    }
    try:
        resp = _HTTP_SESSION.post(url, headers=headers, json=payload, timeout=timeout)
    except requests.Timeout:
        return ("", 504, "Gemini quá thời gian phản hồi", 75.0)
    except requests.RequestException as e:
        return ("", 503, f"Lỗi mạng Gemini: {e}", 60.0)

    if resp.status_code == 200:
        try:
            data = resp.json()
            candidates = data.get("candidates") or []
            if candidates:
                parts = (candidates[0].get("content") or {}).get("parts") or []
                text = "".join(p.get("text", "") for p in parts if isinstance(p, dict)).strip()
                if text:
                    return (text, 200, "", 0.0)
            return ("", 502, "Gemini trả về rỗng", 30.0)
        except Exception as e:
            return ("", 502, f"Lỗi đọc JSON Gemini: {e}", 30.0)

    err_snippet = (resp.text or "")[:200]
    retry_sec = _parse_retry_after(resp, 65.0 if resp.status_code == 429 else 90.0)
    return ("", resp.status_code, f"HTTP {resp.status_code}: {err_snippet}", retry_sec)


def _call_openai_compat_rest(base_url: str, api_key: str, model_name: str, prompt: str,
                             extra_headers: dict = None, timeout=(4, 15)) -> tuple:
    """
    Gọi các nhà cung cấp chuẩn OpenAI (Groq, OpenRouter, Cerebras, DeepSeek...).
    Trả về: (text, status_code, error_msg, retry_after_sec)
    """
    url = base_url.rstrip("/")
    if not url.endswith("/chat/completions"):
        url += "/chat/completions"
    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {api_key}",
    }
    if extra_headers:
        headers.update(extra_headers)
    payload = {
        "model": model_name,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0.65,
        "max_tokens": 2800,
    }
    try:
        resp = _HTTP_SESSION.post(url, headers=headers, json=payload, timeout=timeout)
    except requests.Timeout:
        return ("", 504, f"{model_name} quá thời gian phản hồi", 60.0)
    except requests.RequestException as e:
        return ("", 503, f"Lỗi mạng {model_name}: {e}", 60.0)

    if resp.status_code == 200:
        try:
            data = resp.json()
            choices = data.get("choices") or []
            if choices:
                msg = choices[0].get("message") or {}
                text = (msg.get("content") or "").strip()
                if text:
                    return (text, 200, "", 0.0)
            return ("", 502, "Phản hồi rỗng", 30.0)
        except Exception as e:
            return ("", 502, f"Lỗi đọc JSON: {e}", 30.0)

    err_snippet = (resp.text or "")[:200]
    retry_sec = _parse_retry_after(resp, 60.0 if resp.status_code == 429 else 90.0)
    return ("", resp.status_code, f"HTTP {resp.status_code}: {err_snippet}", retry_sec)


def _handle_provider_failure(provider: str, key_fp: str, model_name: str, status: int, err: str, retry_sec: float):
    """Cập nhật trạng thái ngắt mạch theo mã lỗi HTTP để bỏ qua ngay các key/model đang quá tải."""
    if status == 429:
        _record_stat("errors_429", last_error=f"{provider}/{model_name} 429: {err}")
        _set_cooldown(f"{provider}:key_model:{key_fp}:{model_name}", retry_sec)
        _set_cooldown(f"{provider}:key:{key_fp}", min(retry_sec, 45.0))
    elif status in (500, 502, 503, 504):
        _record_stat("errors_503", last_error=f"{provider}/{model_name} {status}: {err}")
        _set_cooldown(f"{provider}:model:{model_name}", retry_sec)
    elif status in (401, 403):
        _record_stat("errors_other", last_error=f"{provider} lỗi xác thực {status}: {err}")
        _set_cooldown(f"{provider}:key:{key_fp}", 1800.0)
    elif status == 404:
        _record_stat("errors_other", last_error=f"{provider}/{model_name} 404 không tồn tại")
        _mark_model_dead(provider, model_name)
    elif status == 400 and ("not found" in err.lower() or "not supported" in err.lower()):
        _record_stat("errors_other", last_error=f"{provider}/{model_name} 400 không hỗ trợ")
        _mark_model_dead(provider, model_name)
    else:
        _record_stat("errors_other", last_error=f"{provider}/{model_name} {status}: {err}")


def _generate_with_failover(prompt: str, explicit_gemini_key: str = "",
                            requested_model: str = "", min_len: int = 30) -> tuple:
    """
    Điều phối gọi AI đa key, đa model, đa nhà cung cấp với cơ chế ngắt mạch tự động.
    Thứ tự: Gemini Pool -> Groq Pool -> OpenRouter Pool -> Custom OpenAI-Compatible.
    Trả về: (nội_dung, tên_nhà_cung_cấp) hoặc ("", "") nếu tất cả đều thất bại.
    """
    _record_stat("total_calls")

    acquired = _AI_SEMAPHORE.acquire(timeout=20)
    if not acquired:
        _record_stat("errors_503", last_error="Hàng đợi AI nội bộ đang đầy")
        return ("", "")

    try:
        # 1. TẦNG 1: GOOGLE GEMINI (XOAY VÒNG KEY x DANH SÁCH MODEL)
        gemini_keys = _collect_gemini_keys(explicit_gemini_key)
        gemini_models = _get_clean_models(requested_model)

        if gemini_keys:
            for target_model in gemini_models:
                if _is_model_dead("gemini", target_model):
                    continue
                if _is_in_cooldown(f"gemini:model:{target_model}"):
                    continue

                for key in gemini_keys:
                    kfp = _key_fingerprint(key)
                    if _is_in_cooldown(f"gemini:key:{kfp}") or _is_in_cooldown(f"gemini:key_model:{kfp}:{target_model}"):
                        continue

                    text, status, err, retry_sec = _call_gemini_rest(key, target_model, prompt)
                    if status == 200 and len(text) >= min_len:
                        label = f"gemini:{target_model}"
                        _record_stat("gemini_ok", last_provider=label)
                        return (text, label)

                    _handle_provider_failure("gemini", kfp, target_model, status, err, retry_sec)
                    if status in (404, 500, 502, 503, 504):
                        break

        # 2. TẦNG 2: GROQ (MIỄN PHÍ, TỐC ĐỘ < 1 GIÂY)
        groq_keys = _rotate_list("groq", _collect_env_keys("GROQ_API_KEY", "GROQ_API_KEYS", "GROQ_API_KEY"))
        if groq_keys:
            groq_models = _split_keys(os.environ.get("GROQ_MODEL", "")) + _DEFAULT_GROQ_MODELS
            groq_models = list(dict.fromkeys(groq_models))
            for g_model in groq_models:
                if _is_model_dead("groq", g_model) or _is_in_cooldown(f"groq:model:{g_model}"):
                    continue
                for g_key in groq_keys:
                    kfp = _key_fingerprint(g_key)
                    if _is_in_cooldown(f"groq:key:{kfp}") or _is_in_cooldown(f"groq:key_model:{kfp}:{g_model}"):
                        continue
                    text, status, err, retry_sec = _call_openai_compat_rest(
                        "https://api.groq.com/openai/v1", g_key, g_model, prompt
                    )
                    if status == 200 and len(text) >= min_len:
                        label = f"groq:{g_model}"
                        _record_stat("groq_ok", last_provider=label)
                        return (text, label)
                    _handle_provider_failure("groq", kfp, g_model, status, err, retry_sec)
                    if status in (404, 500, 502, 503, 504):
                        break

        # 3. TẦNG 3: OPENROUTER
        or_keys = _rotate_list("openrouter", _collect_env_keys("OPENROUTER_API_KEY", "OPENROUTER_API_KEYS", "OPENROUTER_API_KEY"))
        if or_keys:
            or_models = _split_keys(os.environ.get("OPENROUTER_MODEL", "")) + _DEFAULT_OPENROUTER_MODELS
            or_models = list(dict.fromkeys(or_models))
            or_headers = {
                "HTTP-Referer": os.environ.get("RENDER_EXTERNAL_URL", "http://localhost:8000"),
                "X-Title": "HSG Python AI Mentor",
            }
            for or_model in or_models:
                if _is_model_dead("openrouter", or_model) or _is_in_cooldown(f"openrouter:model:{or_model}"):
                    continue
                for or_key in or_keys:
                    kfp = _key_fingerprint(or_key)
                    if _is_in_cooldown(f"openrouter:key:{kfp}") or _is_in_cooldown(f"openrouter:key_model:{kfp}:{or_model}"):
                        continue
                    text, status, err, retry_sec = _call_openai_compat_rest(
                        "https://openrouter.ai/api/v1", or_key, or_model, prompt, extra_headers=or_headers
                    )
                    if status == 200 and len(text) >= min_len:
                        label = f"openrouter:{or_model}"
                        _record_stat("openrouter_ok", last_provider=label)
                        return (text, label)
                    _handle_provider_failure("openrouter", kfp, or_model, status, err, retry_sec)
                    if status in (404, 500, 502, 503, 504):
                        break

        # 4. TẦNG 4: DỊCH VỤ CHUẨN OPENAI TÙY CHỌN (Cerebras / DeepSeek / Mistral / Ollama...)
        compat_url = os.environ.get("OPENAI_COMPAT_BASE_URL", "").strip()
        compat_keys = _collect_env_keys("OPENAI_COMPAT_API_KEY", "OPENAI_COMPAT_API_KEYS")
        compat_models = _split_keys(os.environ.get("OPENAI_COMPAT_MODEL", ""))
        if compat_url and compat_keys and compat_models:
            for c_model in compat_models:
                if _is_model_dead("compat", c_model) or _is_in_cooldown(f"compat:model:{c_model}"):
                    continue
                for c_key in compat_keys:
                    kfp = _key_fingerprint(c_key)
                    if _is_in_cooldown(f"compat:key:{kfp}"):
                        continue
                    text, status, err, retry_sec = _call_openai_compat_rest(
                        compat_url, c_key, c_model, prompt
                    )
                    if status == 200 and len(text) >= min_len:
                        label = f"compat:{c_model}"
                        _record_stat("openai_compat_ok", last_provider=label)
                        return (text, label)
                    _handle_provider_failure("compat", kfp, c_model, status, err, retry_sec)

        return ("", "")
    finally:
        _AI_SEMAPHORE.release()


def has_any_ai_provider() -> bool:
    """Kiểm tra server có ít nhất 1 nhà cung cấp AI (Gemini / Groq / OpenRouter / Tùy chọn)."""
    if _collect_gemini_keys(""):
        return True
    if _collect_env_keys("GROQ_API_KEY", "GROQ_API_KEYS", "GROQ_API_KEY"):
        return True
    if _collect_env_keys("OPENROUTER_API_KEY", "OPENROUTER_API_KEYS", "OPENROUTER_API_KEY"):
        return True
    if os.environ.get("OPENAI_COMPAT_BASE_URL", "").strip() and _collect_env_keys("OPENAI_COMPAT_API_KEY", "OPENAI_COMPAT_API_KEYS"):
        return True
    return False


def get_ai_engine_status() -> dict:
    """Trả về trạng thái sức khỏe bộ điều phối AI (an toàn, không lộ khóa API)."""
    now = time.monotonic()
    with _STATE_LOCK:
        active_cooldowns = {
            tag: round(exp - now, 1)
            for tag, exp in _COOLDOWNS.items()
            if exp > now
        }
        dead_models = [f"{p}:{m}" for p, m in sorted(_DEAD_MODELS)]
        stats_copy = dict(_STATS)

    cache_stats = {"entries": 0, "db_hits": 0}
    try:
        from database import get_ai_cache_stats
        cache_stats = get_ai_cache_stats()
    except Exception:
        pass

    return {
        "providers": {
            "gemini_keys": len(_collect_gemini_keys("")),
            "groq_keys": len(_collect_env_keys("GROQ_API_KEY", "GROQ_API_KEYS", "GROQ_API_KEY")),
            "openrouter_keys": len(_collect_env_keys("OPENROUTER_API_KEY", "OPENROUTER_API_KEYS", "OPENROUTER_API_KEY")),
            "openai_compat_configured": bool(
                os.environ.get("OPENAI_COMPAT_BASE_URL", "").strip()
                and _collect_env_keys("OPENAI_COMPAT_API_KEY", "OPENAI_COMPAT_API_KEYS")
            ),
        },
        "max_concurrency": _MAX_CONCURRENCY,
        "active_cooldowns": active_cooldowns,
        "dead_models": dead_models,
        "cache": cache_stats,
        "stats": stats_copy,
    }


def _make_cache_key(prefix: str, *parts: str) -> str:
    raw = prefix + "|" + "|".join(str(p or "") for p in parts)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _normalize_code_for_cache(code: str) -> str:
    lines = [line.rstrip() for line in (code or "").replace("\r\n", "\n").split("\n")]
    return "\n".join(lines).strip()


def _normalize_question_for_cache(question: str) -> str:
    return re.sub(r"\s+", " ", (question or "").strip().lower())


def _kiem_tra_code_rong(code: str) -> bool:
    """Kiem tra xem code co thuc su co logic giai bai hay khong."""
    for dong in code.split("\n"):
        stripped = dong.strip()
        if (stripped and
                not stripped.startswith("#") and
                not stripped.startswith("import ") and
                not stripped.startswith("from ") and
                stripped not in ("input = sys.stdin.readline",
                                 "input=sys.stdin.readline",
                                 "# Viet code Python o day",
                                 "# Viết code Python ở đây")):
            return False
    return True


def analyze_student_code(api_key: str = "", model_name: str = "",
                          problem_desc: str = "", student_code: str = "",
                          judge_results: dict = None,
                          cached_sample_code: str = "") -> str:
    """
    Nhan xet bai lam hoc sinh dua vao de bai + code + ket qua cham.
    - Tang 0: Phat hien code rong -> tra loi ngay.
    - Tang 1: Bo nho dem SQLite theo hash (de bai + code + diem/trang thai).
    - Tang 2: Bo dieu phoi chong qua tai (Gemini Key Pool -> Groq -> OpenRouter -> Tuy chon).
    - Tang 3: Bo phan tich noi bo doc code that (khong bao gio chet trang).
    """
    req_model = (model_name or "").strip() or os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite").strip()

    diem_dat = (judge_results or {}).get("score", 0)
    tong_test = (judge_results or {}).get("total", 10)
    ty_le_dung = diem_dat / tong_test if tong_test > 0 else 0

    # Uu tien phat hien code rong - khong can goi AI
    if _kiem_tra_code_rong(student_code):
        phan_code_mau = _format_code_mau_block(cached_sample_code)
        return f"""### Lời nhận xét từ AI Mentor

#### 1. Lỗi cần sửa
- **Code chưa có logic giải bài:** Em chỉ có các dòng `import` nhưng chưa viết bất kỳ logic nào để giải quyết yêu cầu đề bài.
- Hãy đọc kỹ **Đề bài** rồi suy nghĩ: *Dữ liệu đầu vào là gì? Kết quả cần in ra là gì? Cần tính toán gì để ra kết quả?*
- Bước tiếp theo: đọc input (`n = int(input())`), xử lý, rồi in output.

#### 2. Loại bỏ chi tiết thừa & Viết code chuẩn
- Chưa có code để nhận xét. Hãy viết logic giải bài trước nhé!

#### 3. Tối ưu bằng hàm có sẵn (Built-in) của Python
- `sum()`, `max()`, `min()`, `sorted()` là các hàm hay gặp trong HSG. Sẽ gợi ý cụ thể sau khi em có code.

#### 4. Phân tích độ phức tạp thuật toán
- Chưa có code để phân tích. Viết solution trước, AI Mentor sẽ nhận xét ngay!
{phan_code_mau}"""

    # Kiem tra bo nho dem SQLite truoc khi goi mang
    statuses_sig = ",".join(
        str(d.get("status", ""))
        for d in ((judge_results or {}).get("details") or [])[:10]
    )
    cache_key = _make_cache_key(
        "code_review_v1",
        (problem_desc or "")[:400],
        _normalize_code_for_cache(student_code),
        f"{diem_dat}/{tong_test}",
        statuses_sig,
        "1" if cached_sample_code else "0",
    )
    save_ai_cache = None
    try:
        from database import get_ai_cache, save_ai_cache as _save_ai_cache
        save_ai_cache = _save_ai_cache
        cached_resp = get_ai_cache(cache_key)
        if cached_resp:
            _record_stat("cache_hits", last_provider="cache:sqlite")
            if ty_le_dung < 0.5 and cached_sample_code and "```python" not in cached_resp:
                cached_resp += "\n" + _format_code_mau_block(cached_sample_code)
            return cached_resp
    except Exception:
        pass

    # Code mau cho prompt (chi yeu cau sinh khi chua co cache)
    yeu_cau_sinh_code_mau = ""
    if ty_le_dung < 0.5 and not cached_sample_code:
        yeu_cau_sinh_code_mau = """
5. **Code Mau Goi Y** (vi bai dat duoi 50%): Viet 1 doan code Python hoan chinh giai bai tren,
   su dung ten bien tieng Viet khong dau (vi du: so_luong, tong_gia_tri, danh_sach_phan_tu)
   de hoc sinh de hieu y nghia tung bien. Them comment tieng Viet giai thich tung buoc.
   Format: dat code trong khoi ```python ... ```.
"""

    prompt = f"""Ban la giao vien boi duong Hoc Sinh Gioi Tin hoc bang Python, dang day hoc sinh lop 8-10 moi bat dau tu can ban.

=== DE BAI ===
{problem_desc}

=== CODE BAI LAM CUA HOC SINH ===
```python
{student_code}
```

=== KET QUA CHAM ({diem_dat}/{tong_test} test dung) ===
{json.dumps(judge_results or {}, ensure_ascii=False, indent=2)}

Hay doc KY ca DE BAI va CODE CUA HOC SINH o tren roi nhan xet theo {4 + (1 if yeu_cau_sinh_code_mau else 0)} muc.
Viet nhan xet bang tieng Viet co dau, chi doc CODE THAT cua hoc sinh - khong doan mo:

1. **Loi can sua** - So sanh truc tiep code hoc sinh voi yeu cau de bai:
   - Dong code nao sai / thieu logic gi so voi yeu cau de bai.
   - Truong hop bien nao bi bo sot (so am, so 0, list rong, gia tri cuc lon...).
   - Neu co test WA/TLE/RE, giai thich nguyen nhan cu the trong code.
   - Neu dung het 10/10, khen ngoi cu the diem hay trong code.

2. **Loai bo chi tiet thua** - Chi ra bien du, vong lap khong can thiet hoac code vong vo.

3. **Toi uu bang ham Built-in Python** - Goi y ham thay the code thu cong (sum, max, sorted, Counter, math.gcd...).

4. **Phan tich do phuc tap** - Neu O(...) hien tai, giai thich vi sao nhanh/cham.
{yeu_cau_sinh_code_mau}
Tra loi bang tieng Viet co dau, dung Markdown formatting."""

    ket_qua, provider_used = _generate_with_failover(
        prompt=prompt,
        explicit_gemini_key=api_key,
        requested_model=req_model,
        min_len=50,
    )
    if ket_qua:
        if save_ai_cache:
            save_ai_cache(cache_key, "code_review", ket_qua, provider=provider_used)
        if ty_le_dung < 0.5 and cached_sample_code and "```python" not in ket_qua:
            ket_qua += "\n" + _format_code_mau_block(cached_sample_code)
        return ket_qua

    # Du phong noi bo: khong luu cache de lan sau khi AI song lai se sinh nhan xet that
    _record_stat("heuristic_fallbacks", last_provider="heuristic:code")
    return generate_heuristic_feedback(
        problem_desc, student_code, judge_results or {},
        cached_sample_code=cached_sample_code
    )


def _format_code_mau_block(cached_sample_code: str) -> str:
    """Dinh dang phan code mau de hien thi."""
    if not cached_sample_code:
        return ""
    return f"""
#### 5. Code Mẫu Gợi Ý (Tham khảo để hiểu hướng giải)

> **Đây là gợi ý tham khảo** - Em hãy đọc hiểu rồi tự viết lại theo cách riêng của mình nhé!

```python
{cached_sample_code}
```"""


def _call_with_sdk(api_key: str, model_name: str, prompt: str) -> str:
    """Giữ tương thích ngược: điều hướng sang REST thất bại nhanh."""
    text, status, _, _ = _call_gemini_rest(api_key, model_name, prompt)
    return text if status == 200 else ""


def _call_with_rest(api_key: str, model_name: str, prompt: str) -> str:
    """Giữ tương thích ngược: điều hướng sang REST thất bại nhanh."""
    text, status, _, _ = _call_gemini_rest(api_key, model_name, prompt)
    return text if status == 200 else ""


# ============================================================================
# HEURISTIC ENGINE - DOC CODE THAT, NHAN XET CU THE
# ============================================================================

def generate_heuristic_feedback(problem_desc: str, student_code: str,
                                 judge_results: dict,
                                 cached_sample_code: str = "") -> str:
    """
    AI Mentor Heuristic: doc code hoc sinh that va de bai de nhan xet cu the.
    Khong doan mo - chi nhan xet nhung gi thuc su co trong code.
    """
    diem_dat = judge_results.get("score", 0)
    tong_test = judge_results.get("total", 10)
    chi_tiet = judge_results.get("details", [])

    test_sai = [d for d in chi_tiet if d.get("status") != "AC"]
    ly_do_sai = set(d.get("status") for d in test_sai)

    # 1. Phan tich loi
    if diem_dat == tong_test:
        muc_1 = (
            "Chúc mừng em! Code vượt qua hoàn hảo 10/10 test cases.\n"
            + _nhan_xet_code_tot(student_code)
        )
    else:
        muc_1 = f"Bài làm đạt {diem_dat}/{tong_test} test. Phân tích lỗi:\n"
        muc_1 += _nhan_xet_loi_cu_the(student_code, problem_desc, ly_do_sai)

    # 2. Chi tiet thua
    muc_2_items = _phat_hien_chi_tiet_thua(student_code)
    muc_2 = "\n".join(f"- {item}" for item in muc_2_items) if muc_2_items else \
        "- Cách khai báo biến rõ ràng, mạch lạc, không có thao tác thừa thãi."

    # 3. Built-in
    muc_3_items = _goi_y_builtin(student_code, problem_desc)
    muc_3 = "\n".join(f"- {item}" for item in muc_3_items)

    # 4. Do phuc tap
    muc_4 = _phan_tich_do_phuc_tap(student_code)

    # 5. Code mau: uu tien dung cached, chi sinh moi neu chua co cache
    ty_le = diem_dat / tong_test if tong_test > 0 else 1
    muc_5 = ""
    if ty_le < 0.5:
        if cached_sample_code:
            # Dung code mau da cache (khong sinh lai)
            muc_5 = _format_code_mau_block(cached_sample_code)
        else:
            # Sinh code mau lan dau (se duoc luu boi main.py)
            code_mau_moi = _sinh_code_mau(problem_desc, student_code)
            if code_mau_moi:
                muc_5 = _format_code_mau_block(code_mau_moi)

    return f"""### Lời nhận xét từ AI Mentor

#### 1. Lỗi cần sửa
{muc_1}

#### 2. Loại bỏ chi tiết thừa & Viết code chuẩn
{muc_2}

#### 3. Tối ưu bằng hàm có sẵn (Built-in) của Python
{muc_3}

#### 4. Phân tích độ phức tạp thuật toán
{muc_4}
{muc_5}"""


def _nhan_xet_code_tot(student_code: str) -> str:
    diem_tot = []
    if "sys.stdin" in student_code:
        diem_tot.append("Em đã dùng `sys.stdin.readline` - tăng tốc nhập dữ liệu chuẩn HSG.")
    if "def " in student_code:
        diem_tot.append("Em đã tách code thành hàm (`def`) - rất chuyên nghiệp và dễ debug.")
    if "sum(" in student_code or "max(" in student_code or "min(" in student_code:
        diem_tot.append("Em đã dùng hàm built-in của Python (`sum/max/min`) - thực hành chuẩn thi HSG.")
    if not diem_tot:
        diem_tot.append("Code chính xác, xử lý đúng yêu cầu đề bài.")
    return "\n".join(f"- {d}" for d in diem_tot)


def _nhan_xet_loi_cu_the(student_code: str, problem_desc: str, ly_do_sai: set) -> str:
    cac_loi = []

    if "TLE" in ly_do_sai:
        so_vong_lap = student_code.count("for ") + student_code.count("while ")
        if so_vong_lap >= 2:
            cac_loi.append(
                f"**Quá giới hạn thời gian (TLE):** Em đang dùng nhiều vòng lặp lồng nhau "
                f"(phát hiện {so_vong_lap} vòng lặp trong code). "
                "Với dữ liệu lớn, $O(N^2)$ sẽ vượt quá 1 giây. "
                "Hãy thử dùng `sum()`, `Counter`, hoặc sắp xếp một lần rồi dùng hai con trỏ."
            )
        else:
            cac_loi.append(
                "**Quá giới hạn thời gian (TLE):** Phép tính trong vòng lặp đang quá nặng. "
                "Thêm `import sys; input = sys.stdin.readline` và kiểm tra có thể "
                "dùng hàm built-in thay thế không."
            )

    if "WA" in ly_do_sai:
        thieu_bien = []
        if student_code.count("if ") < 2:
            thieu_bien.append("kiểm tra điều kiện biên")
        mo_ta_bien = f" (có thể thiếu xử lý: {', '.join(thieu_bien)})" if thieu_bien else ""
        cac_loi.append(
            f"**Kết quả sai (WA){mo_ta_bien}:** Thuật toán bị sai ở một số trường hợp. "
            "Hãy test thử: n=0, n=1, tất cả phần tử bằng nhau, giá trị tối đa $10^9$."
        )

    if "RE" in ly_do_sai:
        nguyen_nhan = []
        if "/" in student_code:
            nguyen_nhan.append("`ZeroDivisionError` - có thể bị chia cho 0")
        if "[" in student_code and "]" in student_code:
            nguyen_nhan.append("`IndexError` - truy cập phần tử ngoài giới hạn mảng")
        mo_ta = "; ".join(nguyen_nhan) if nguyen_nhan else "chia cho 0 hoặc truy cập mảng ngoài biên"
        cac_loi.append(
            f"**Lỗi thực thi (RE):** Nguyên nhân có thể trong code: {mo_ta}. "
            "Thêm điều kiện kiểm tra trước khi tính toán."
        )

    if not cac_loi:
        cac_loi.append("Chưa xác định được lỗi cụ thể - hãy thử chạy thử từng test nhỏ.")

    return "\n".join(f"- {loi}" for loi in cac_loi)


def _phat_hien_chi_tiet_thua(student_code: str) -> list:
    items = []

    if "while " in student_code and "for " not in student_code:
        items.append(
            "Nếu đã biết trước số vòng lặp, dùng `for i in range(n)` thay `while` "
            "để code ngắn hơn và tránh lặp vô tận."
        )

    cac_dong = student_code.split("\n")
    print_trong_vong_lap = 0
    dang_trong_vong = False
    for dong in cac_dong:
        stripped = dong.strip()
        if stripped.startswith("for ") or stripped.startswith("while "):
            dang_trong_vong = True
        elif len(dong) - len(dong.lstrip()) == 0 and stripped and not stripped.startswith("#"):
            dang_trong_vong = False
        if dang_trong_vong and "print(" in stripped:
            print_trong_vong_lap += 1

    if print_trong_vong_lap >= 3:
        items.append(
            f"Em đang gọi `print()` ~{print_trong_vong_lap} lần trong vòng lặp. "
            "Hãy gom kết quả vào list rồi dùng `print('\\n'.join(ket_qua))` để in một lần - nhanh hơn nhiều."
        )

    if " = list()" in student_code:
        items.append("Dùng `[]` thay `list()` để khởi tạo list - ngắn hơn và chuẩn Pythonic.")

    return items


def _goi_y_builtin(student_code: str, problem_desc: str) -> list:
    items = []
    de_lower = problem_desc.lower()

    if "+=" in student_code and ("for " in student_code or "while " in student_code) and "sum(" not in student_code:
        items.append(
            "**`sum(iterable)`**: Em đang cộng dồn thủ công trong vòng lặp. "
            "Hàm `sum()` viết bằng C, nhanh gấp 3-5 lần: `tong = sum(danh_sach)`"
        )

    if (">" in student_code or "<" in student_code) and "max(" not in student_code and "min(" not in student_code:
        if re.search(r'if .+[><].+:', student_code):
            items.append(
                "**`max()` / `min()`**: Thay vì so sánh thủ công bằng `if`, "
                "dùng `max(a, b)` hoặc `max(danh_sach)` - ngắn gọn hơn rất nhiều."
            )

    if ("uoc" in de_lower or "gcd" in student_code.lower() or "boi" in de_lower) and "math.gcd" not in student_code:
        items.append(
            "**`math.gcd(a, b)`**: Tìm ước chung lớn nhất siêu nhanh: "
            "`import math; ket_qua = math.gcd(so_a, so_b)`."
        )

    if re.search(r'\w+\[.+\]\s*\+=\s*1', student_code) and "Counter" not in student_code:
        items.append(
            "**`Counter(iterable)`** từ `collections`: Đếm tần suất phần tử cực nhanh: "
            "`from collections import Counter; tan_suat = Counter(danh_sach)`."
        )

    if "sys.stdin" not in student_code:
        items.append(
            "**Tăng tốc nhập liệu**: Thêm 2 dòng đầu bài: `import sys` và `input = sys.stdin.readline` "
            "- tăng tốc đọc dữ liệu gấp 5-10 lần khi có nhiều dòng nhập."
        )

    if not items:
        items.append(
            "Em đã dùng khá tốt các cấu trúc chuẩn Python. "
            "Tiếp tục thực hành `list comprehension` và các hàm built-in nhé!"
        )

    return items


def _phan_tich_do_phuc_tap(student_code: str) -> str:
    cac_dong = student_code.split("\n")
    do_sau_max = 0
    stack_indent = []

    for dong in cac_dong:
        stripped = dong.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(dong) - len(dong.lstrip(" "))
        if stripped.startswith("for ") or stripped.startswith("while "):
            while stack_indent and stack_indent[-1] >= indent:
                stack_indent.pop()
            stack_indent.append(indent)
            do_sau_max = max(do_sau_max, len(stack_indent))
        elif indent == 0 and stripped and not stripped.startswith("def ") and not stripped.startswith("class "):
            if not (stripped.startswith("for ") or stripped.startswith("while ")):
                stack_indent = []

    co_sort = "sorted(" in student_code or ".sort(" in student_code

    if do_sau_max >= 3:
        return (
            f"- **Độ phức tạp hiện tại:** Khoảng **$O(N^3)$** (có {do_sau_max} vòng lặp lồng nhau).\n"
            "- Nguy hiểm! Với $N \\ge 1000$, sẽ bị TLE ngay. Cần tái cấu trúc thuật toán."
        )
    elif do_sau_max == 2:
        return (
            "- **Độ phức tạp hiện tại:** Khoảng **$O(N^2)$** (2 vòng lặp lồng nhau).\n"
            "- Chấp nhận được với $N \\le 5000$, nhưng sẽ TLE khi $N \\ge 10^5$. "
            "Hãy thử dùng hai con trỏ hoặc Hashing để đạt $O(N)$."
        )
    elif do_sau_max == 1 and co_sort:
        return (
            "- **Độ phức tạp hiện tại:** Khoảng **$O(N \\log N)$** (1 vòng lặp + sắp xếp).\n"
            "- Rất tốt! Đủ nhanh với $N \\le 10^6$."
        )
    elif do_sau_max == 1:
        return (
            "- **Độ phức tạp hiện tại:** Khoảng **$O(N)$** (chỉ 1 vòng lặp đơn).\n"
            "- Xuất sắc! Xử lý được $N = 10^7$ trong 1 giây."
        )
    else:
        return (
            "- **Độ phức tạp hiện tại:** **$O(1)$** hoặc $O(\\log N)$.\n"
            "- Tối ưu tuyệt đối!"
        )


def _sinh_code_mau(problem_desc: str, student_code: str) -> str:
    """Sinh code mau Python dung bien tieng Viet khong dau dua tren de bai."""
    de_lower = problem_desc.lower()

    neu_nguyen_to = "nguyen to" in de_lower or "prime" in de_lower
    neu_uoc = "uoc chung" in de_lower or "gcd" in de_lower or "boi chung" in de_lower
    neu_sap_xep = "sap xep" in de_lower or "sort" in de_lower
    neu_tinh_tong = "tong" in de_lower or "sum" in de_lower
    neu_tim_max = "lon nhat" in de_lower or "maximum" in de_lower
    neu_tim_min = "nho nhat" in de_lower or "minimum" in de_lower
    neu_dem = "dem" in de_lower or "count" in de_lower or "so luong" in de_lower

    if neu_nguyen_to:
        return (
            "import sys\n"
            "input = sys.stdin.readline\n\n"
            "def kiem_tra_nguyen_to(so_can_kiem):\n"
            "    # So nho hon 2 khong phai nguyen to\n"
            "    if so_can_kiem < 2:\n"
            "        return False\n"
            "    # Kiem tra tu 2 den can bac hai\n"
            "    for uoc_chia in range(2, int(so_can_kiem**0.5) + 1):\n"
            "        if so_can_kiem % uoc_chia == 0:\n"
            "            return False\n"
            "    return True\n\n"
            "so_luong_test = int(input())\n"
            "for _ in range(so_luong_test):\n"
            "    so_can_kiem = int(input())\n"
            "    if kiem_tra_nguyen_to(so_can_kiem):\n"
            "        print('YES')\n"
            "    else:\n"
            "        print('NO')\n"
        )
    elif neu_uoc:
        return (
            "import sys\n"
            "import math\n"
            "input = sys.stdin.readline\n\n"
            "so_luong = int(input())\n"
            "danh_sach_so = list(map(int, input().split()))\n\n"
            "# Tim GCD cua toan bo mang\n"
            "uoc_chung_lon_nhat = danh_sach_so[0]\n"
            "for so_hien_tai in danh_sach_so[1:]:\n"
            "    uoc_chung_lon_nhat = math.gcd(uoc_chung_lon_nhat, so_hien_tai)\n\n"
            "print(uoc_chung_lon_nhat)\n"
        )
    elif neu_sap_xep:
        return (
            "import sys\n"
            "input = sys.stdin.readline\n\n"
            "so_luong_phan_tu = int(input())\n"
            "danh_sach_gia_tri = list(map(int, input().split()))\n\n"
            "# Sap xep tang dan (dung reverse=True neu muon giam dan)\n"
            "danh_sach_da_sap_xep = sorted(danh_sach_gia_tri)\n\n"
            "print(*danh_sach_da_sap_xep)\n"
        )
    elif neu_tinh_tong:
        return (
            "import sys\n"
            "input = sys.stdin.readline\n\n"
            "so_luong_phan_tu = int(input())\n"
            "danh_sach_gia_tri = list(map(int, input().split()))\n\n"
            "# Tinh tong bang ham built-in (nhanh nhat)\n"
            "tong_gia_tri = sum(danh_sach_gia_tri)\n\n"
            "print(tong_gia_tri)\n"
        )
    elif neu_tim_max or neu_tim_min:
        ham = "max" if neu_tim_max else "min"
        return (
            "import sys\n"
            "input = sys.stdin.readline\n\n"
            "so_luong_phan_tu = int(input())\n"
            "danh_sach_gia_tri = list(map(int, input().split()))\n\n"
            f"# Tim gia tri {'lon nhat' if neu_tim_max else 'nho nhat'}\n"
            f"gia_tri_can_tim = {ham}(danh_sach_gia_tri)\n"
            "# Neu can vi tri: vi_tri = danh_sach_gia_tri.index(gia_tri_can_tim)\n\n"
            "print(gia_tri_can_tim)\n"
        )
    elif neu_dem:
        return (
            "import sys\n"
            "from collections import Counter\n"
            "input = sys.stdin.readline\n\n"
            "so_luong_phan_tu = int(input())\n"
            "danh_sach_phan_tu = list(map(int, input().split()))\n\n"
            "# Dem tan suat xuat hien tung phan tu\n"
            "tan_suat_xuat_hien = Counter(danh_sach_phan_tu)\n\n"
            "# Vi du: tim phan tu xuat hien nhieu nhat\n"
            "phan_tu_pho_bien, so_lan = tan_suat_xuat_hien.most_common(1)[0]\n"
            "print(phan_tu_pho_bien, so_lan)\n"
        )
    else:
        return (
            "import sys\n"
            "input = sys.stdin.readline\n\n"
            "# === DOC DU LIEU DAU VAO ===\n"
            "so_luong = int(input())\n"
            "danh_sach_gia_tri = list(map(int, input().split()))\n\n"
            "# === XU LY CHINH ===\n"
            "ket_qua = []  # Danh sach luu ket qua\n\n"
            "for chi_so in range(so_luong):\n"
            "    gia_tri_hien_tai = danh_sach_gia_tri[chi_so]\n"
            "    # TODO: Them logic xu ly tai day theo yeu cau de bai\n"
            "    ket_qua.append(gia_tri_hien_tai)\n\n"
            "# === IN KET QUA ===\n"
            "# In tat ca mot lan (nhanh hon print nhieu lan trong vong lap)\n"
            "print('\\n'.join(map(str, ket_qua)))\n"
        )


# ============================================================================
# THẦY GIÁO AI - HỎI ĐÁP THẮC MẮC LÝ THUYẾT CHUYÊN SÂU
# ============================================================================

def _extract_context_highlights(theory_context: str, keywords: list) -> str:
    """Trích xuất các ý trọng tâm hoặc khối code minh họa trực tiếp từ bài lý thuyết đang mở."""
    if not theory_context:
        return ""
    lines = theory_context.splitlines()
    matched = []
    for line in lines:
        s = line.strip()
        if not s or s.startswith("---") or s.startswith("*Chú giải"):
            continue
        low = s.lower()
        if any(kw in low for kw in keywords):
            clean_line = re.sub(r"</?span[^>]*>", "", s)
            clean_line = re.sub(r"\s+", " ", clean_line).strip()
            if len(clean_line) > 220:
                clean_line = clean_line[:217] + "..."
            matched.append(clean_line)
            if len(matched) >= 4:
                break
    return "\n".join(f"- {m}" for m in matched)


def _extract_first_code_block(theory_context: str) -> str:
    """Lấy đoạn code minh họa đầu tiên trong bài lý thuyết đang mở (nếu có)."""
    if not theory_context:
        return ""
    m = re.search(r"```(?:python|sql|html|css)?\n([\s\S]{15,600}?)```", theory_context)
    return m.group(0) if m else ""


def _heuristic_theory_answer(stage_title: str, question: str, theory_context: str = "") -> str:
    """Câu trả lời sư phạm dự phòng chuẩn xác theo chuyên môn & ngữ cảnh bài đang mở."""
    q_lower = (question or "").lower()
    ctx_lower = (theory_context or "").lower()

    # 1. Kho tri thức chuyên sâu cho các câu hỏi khái niệm cụ thể (kể cả hỏi chéo chuyên đề)
    if any(k in q_lower for k in ["quy hoạch động", "quy hoach dong", "dynamic programming", " dp "]):
        return """### Thầy giáo AI: Quy hoạch động (Dynamic Programming — DP)

**1. Bản chất dễ hiểu:**
**Quy hoạch động** là kỹ thuật giải bài toán lớn bằng cách **chia thành các bài toán con nhỏ hơn có cấu trúc lặp lại**, tính kết quả từng bài toán con rồi **lưu lại vào bảng (`dp`)** để dùng lại, tuyệt đối không tính lặp đi lặp lại một việc.

> **Ẩn dụ cầu thang:** Muốn bước lên bậc thứ $n$, em chỉ cần biết có bao nhiêu cách để đứng ở bậc $n-1$ và bậc $n-2$, rồi cộng lại: $dp[n] = dp[n-1] + dp[n-2]$. Thay vì đệ quy tính lại hàng tỷ lần, ta tính tuần tự từ bậc 1 lên bậc $n$ trong $O(N)$!

**2. Ba bước lập công thức DP chuẩn thi HSG:**
1. **Xác định trạng thái:** $dp[i]$ đại diện cho kết quả tối ưu ở bước thứ $i$.
2. **Công thức truy hồi:** Liên hệ $dp[i]$ qua các trạng thái trước đó ($dp[i-1], dp[i-2]...$).
3. **Bài toán cơ sở (Base case):** Gán sẵn $dp[0], dp[1]$ rồi lặp từ dưới lên (`Bottom-up`).

```python
# Ví dụ DP kinh điển: Số cách leo N bậc thang (mỗi bước đi 1 hoặc 2 bậc)
n = 10
dp = [0] * (n + 1)
dp[0], dp[1] = 1, 1
for i in range(2, n + 1):
    dp[i] = dp[i - 1] + dp[i - 2]
print(f"Số cách leo {n} bậc:", dp[n])  # Kết quả: 89
```

**3. Lưu ý bẫy thi HSG:** Với $N$ lớn, luôn chia dư (`% (10**9 + 7)`) ở từng phép cộng trong vòng lặp; nếu mỗi bước chỉ phụ thuộc 2 giá trị trước đó, có thể rút bộ nhớ từ mảng $O(N)$ xuống 2 biến $O(1)$.

**Câu hỏi kiểm tra nhanh cho em:** Nếu ở bài leo cầu thang, mỗi bước được nhảy 1, 2 **hoặc 3** bậc thì công thức truy hồi cho $dp[i]$ thay đổi như thế nào?"""

    if any(k in q_lower for k in ["đệ quy", "de quy", "recursion", "lru_cache", "có nhớ", "memoization"]):
        return """### Thầy giáo AI: Đệ quy & Đệ quy có nhớ (Memoization)

**1. Định nghĩa:**
**Đệ quy** là kỹ thuật một hàm **tự gọi lại chính nó** trên dữ liệu nhỏ hơn cho tới khi chạm **điểm dừng (Base Case)**. **Đệ quy có nhớ** lưu kết quả đã tính vào từ điển/`@lru_cache` để biến thuật toán $O(2^N)$ thành $O(N)$.

```python
from functools import lru_cache

@lru_cache(maxsize=None)
def fib(n: int) -> int:
    if n <= 1:          # Điểm dừng bắt buộc
        return n
    return fib(n - 1) + fib(n - 2)

print(fib(50))  # Chạy tức thì thay vì treo máy!
```

**Bẫy thường gặp:** Thiếu điều kiện dừng gây `RecursionError`, hoặc vượt quá giới hạn mặc định 1000 tầng gọi hàm của Python (cần `sys.setrecursionlimit(...)` hoặc chuyển sang vòng lặp `for` / DP).

**Kiểm tra nhanh:** Theo em, nếu bỏ dòng `if n <= 1: return n` ở hàm trên thì chuyện gì sẽ xảy ra khi gọi `fib(5)`?"""

    if any(k in q_lower for k in ["prefix sum", "mảng cộng dồn", "cộng dồn"]):
        return r"""### Thầy giáo AI: Mảng cộng dồn (Prefix Sum)

**1. Bản chất:**
Khi đề bài yêu cầu tính **tổng nhiều đoạn $[L, R]$** trên một mảng $A$ gồm $N$ phần tử, nếu mỗi lần truy vấn lại viết vòng `for` cộng từ $L$ đến $R$ thì tổng thời gian lên tới $O(N \times Q)$ (TLE). **Prefix Sum** chuẩn bị trước mảng `pref` ($O(N)$), sau đó mỗi truy vấn trả lời ngay trong **$O(1)$**:

$$\text{Tổng đoạn } [L, R] = pref[R] - pref[L - 1]$$

```python
a = [2, 4, 6, 8, 10]
pref = [0]
for x in a:
    pref.append(pref[-1] + x)

# Tính tổng từ chỉ số 1..3 (gồm 4 + 6 + 8) theo chỉ số 1-based: pref[4] - pref[1]
print(pref[4] - pref[1])  # Kết quả: 18
```

**Bẫy hay gặp:** Quên chèn phần tử `pref[0] = 0` ở đầu gây lệch chỉ số (`off-by-one`) khi truy vấn từ phần tử đầu tiên ($L = 0$ hoặc $L = 1$)."""

    if any(k in q_lower for k in ["hai con trỏ", "two pointer", "2 con trỏ"]):
        return r"""### Thầy giáo AI: Kỹ thuật Hai con trỏ (Two Pointers)

**1. Ý tưởng:** Dùng hai chỉ số `trai` (`l`) và `phai` (`r`) di chuyển đồng thời trên mảng (thường **đã sắp xếp**) để tìm cặp phần tử hoặc đoạn con thỏa điều kiện chỉ trong **$O(N)$** thay vì hai vòng lặp lồng $O(N^2)$.

```python
a = [1, 3, 4, 7, 10]  # Mảng tăng dần
k = 11
l, r = 0, len(a) - 1
while l < r:
    tong = a[l] + a[r]
    if tong == k:
        print(a[l], a[r])  # 1 10
        break
    elif tong < k:
        l += 1  # Cần tổng lớn hơn -> tăng đầu trái
    else:
        r -= 1  # Cần tổng nhỏ hơn -> giảm đầu phải
```"""

    if any(k in q_lower for k in ["tìm kiếm nhị phân", "binary search", "bisect"]):
        return r"""### Thầy giáo AI: Tìm kiếm nhị phân (Binary Search)

**1. Điều kiện tiên quyết:** Dữ liệu phải **có thứ tự** (đơn điệu tăng/giảm). Mỗi bước chia đôi khoảng tìm kiếm nên độ phức tạp chỉ còn **$O(\log N)$** — tìm trong $10^9$ phần tử chỉ mất tối đa ~30 phép so sánh!

```python
from bisect import bisect_left, bisect_right

a = [2, 4, 4, 4, 9, 12]
x = 4
# Đếm số lần xuất hiện của x trong O(log N):
so_lan = bisect_right(a, x) - bisect_left(a, x)
print(so_lan)  # 3
```

**Bẫy hay gặp:** Áp dụng tìm kiếm nhị phân lên mảng **chưa sắp xếp**, hoặc viết sai điều kiện thoát `while left <= right` gây lặp vô tận."""

    if any(k in q_lower for k in ["where", "having", "sql", "select", "join", "khóa chính", "khóa ngoài", "cơ sở dữ liệu", "csdl"]):
        return """### Thầy giáo AI: Trọng tâm CSDL & Truy vấn SQL (THPT Quốc gia)

1. **Phân biệt `WHERE` và `HAVING` (Bẫy thi kinh điển):**
   - `WHERE`: lọc **từng bản ghi (hàng) riêng lẻ TRƯỚC khi gom nhóm (`GROUP BY`)**. Không được chứa hàm tổng hợp (`COUNT`, `SUM`, `AVG`...).
   - `HAVING`: lọc **trên từng nhóm SAU khi đã `GROUP BY`**. Thường đi kèm hàm tổng hợp.
2. **Khóa chính (Primary Key) vs Khóa ngoài (Foreign Key):**
   - **Khóa chính:** Duy nhất (`UNIQUE`) và không rỗng (`NOT NULL`), xác định duy nhất mỗi hàng.
   - **Khóa ngoài:** Trỏ sang Khóa chính của bảng khác để tạo liên kết; **được phép lặp lại** (nhiều học sinh chung 1 `MaLop`).

```sql
SELECT MaLop, COUNT(*) AS SiSo
FROM HOC_SINH
WHERE GioiTinh = 'Nữ'
GROUP BY MaLop
HAVING COUNT(*) >= 15;
```

**Kiểm tra nhanh:** Nếu đề hỏi *"Liệt kê các lớp có điểm trung bình môn Tin >= 8.0"*, điều kiện `AVG(Diem) >= 8.0` đặt ở `WHERE` hay `HAVING`?"""

    if any(k in q_lower for k in ["router", "switch", "lan", "wan", "tcp", "dns", "ipv4", "mạng"]):
        return r"""### Thầy giáo AI: Trọng tâm Mạng máy tính & Giao thức (THPT Quốc gia)

- **Switch (Bộ chuyển mạch):** Kết nối các máy **trong cùng mạng LAN**, gửi khung dữ liệu tới đúng máy đích dựa theo **địa chỉ MAC**.
- **Router (Bộ định tuyến):** Kết nối **các mạng khác nhau (LAN ra Internet)**, tìm đường đi tối ưu (routing) dựa trên **địa chỉ IP**.
- **DNS:** Hệ thống phân giải tên miền (`google.com` $\rightarrow$ địa chỉ IP). *Bẫy:* DNS không giúp tăng tốc độ đường truyền Internet.
- **TCP vs IP:** `IP` chịu trách nhiệm định tuyến/địa chỉ đích; `TCP` đảm bảo dữ liệu tới nơi đầy đủ, đúng thứ tự, không thất lạc."""

    if any(k in q_lower for k in ["<ol>", "<ul>", "html", "css", "margin", "padding", "box model"]):
        return """### Thầy giáo AI: Trọng tâm HTML & CSS (THPT Quốc gia)

- **Danh sách HTML:** `<ol>` (*Ordered List*) đánh số thứ tự `1, 2, 3...`; `<ul>` (*Unordered List*) dùng dấu đầu dòng (bullet); mỗi phần tử bên trong bọc bằng `<li>`.
- **Box Model CSS:** `Padding` là khoảng đệm **bên trong** (giữa nội dung và viền `border`), còn `Margin` là lề **bên ngoài** (tạo khoảng cách giữa phần tử này với phần tử khác).
- **Thứ tự ưu tiên CSS:** Inline CSS (ngay trong thẻ) mạnh nhất $>$ Internal CSS (`<style>`) $>$ External CSS (tệp `.css` rời)."""

    # 2. 4 nút gợi ý nhanh & câu hỏi bám sát trực tiếp theory_context bài đang mở
    if any(k in q_lower for k in ["ví dụ", "vi du", "code", "cú pháp", "cu phap", "mẫu"]):
        code_block = _extract_first_code_block(theory_context)
        if code_block:
            return f"""### Ví dụ minh họa cho "{stage_title}"

Dưới đây là đoạn mã mẫu trọng tâm trích từ bài **"{stage_title}"** để em thực hành ngay:

{code_block}

> **Thử ngay:** Hãy chép đoạn mã trên vào khung Code Editor bên phải, thay đổi dữ liệu đầu vào và bấm **Chạy thử** để quan sát kết quả từng dòng nhé!"""
        return f"""### Ví dụ minh họa — {stage_title}

Đối với bài học **"{stage_title}"**, em hãy thực hành theo khung nhập xuất chuẩn HSG dưới đây:

```python
import sys
input = sys.stdin.readline

n = int(input())
danh_sach = list(map(int, input().split()))
print(f"Tổng = {{sum(danh_sach)}}, Lớn nhất = {{max(danh_sach)}}")
```"""

    if any(k in q_lower for k in ["bẫy", "lỗi", "sai", "chú ý", "lưu ý", "nhược điểm", "tránh"]):
        trap_lines = _extract_context_highlights(
            theory_context,
            ["bẫy", "sai", "lưu ý", "cảnh báo", "không được", "", "", "tle", "quên"],
        )
        extra_traps = f"\n**Trích ngay từ bài đang học:**\n{trap_lines}\n" if trap_lines else ""
        return rf"""### Bẫy & Lỗi hay gặp trong "{stage_title}"
{extra_traps}
**3 lỗi mất điểm phổ biến nhất khi làm bài:**
1. **Quên ép kiểu / tách dữ liệu:** `input()` trả về chuỗi (`str`), phải bọc `int(...)` hoặc `map(int, input().split())` khi xử lý số.
2. **Vượt giới hạn thời gian (TLE):** Với $N \ge 10^5$, thuật toán lồng vòng lặp $O(N^2)$ sẽ vượt quá 1 giây; cần dùng hàm built-in, cấu trúc `set`/`dict`, tìm kiếm nhị phân hoặc công thức $O(1)$.
3. **Bỏ sót trường hợp biên:** Giá trị $N = 0$, số âm, mảng chỉ có 1 phần tử hoặc số rất lớn $10^{{18}}$ (lưu ý dùng phép chia nguyên `//` thay cho `/` để không mất độ chính xác số thực)."""

    if any(k in q_lower for k in ["kiểm tra", "đố", "cau hoi", "câu hỏi", "test"]):
        return f"""### Câu hỏi kiểm tra nhanh — {stage_title}

Để kiểm tra xem em đã nắm chắc bài **"{stage_title}"** chưa, em thử trả lời câu hỏi sau nhé:

> **Câu hỏi:** Với giới hạn $N = 10^6$ dòng đầu vào, đoạn code nào đọc dữ liệu nhanh hơn đáng kể trong Python: dùng `input()` mặc định hay gán `input = sys.stdin.readline`? Và nếu mảng có hai dòng `a = [1, 2, 3]; b = a; b[0] = 99` thì `a[0]` bằng bao nhiêu?

Em hãy gõ câu trả lời của mình gửi lại cho Thầy để Thầy nhận xét nhé!"""

    # 3. Trả lời tổng hợp bám vào ngữ cảnh theory_context đang mở
    highlights = _extract_context_highlights(
        theory_context,
        ["##", "là ", "quy tắc", "độ phức tạp", "lợi thế", "bẫy", "gồm", "đặc điểm", "cú pháp"],
    )
    code_block = _extract_first_code_block(theory_context)
    highlight_sec = f"\n**Những ý cốt lõi rút ra từ bài đang mở:**\n{highlights}\n" if highlights else ""
    code_sec = f"\n**Mã minh họa liên quan:**\n{code_block}\n" if code_block else ""

    return rf"""### Giải đáp cùng Thầy giáo AI — {stage_title}

Thầy đã đọc câu hỏi *"{question}"* trong bối cảnh bài **"{stage_title}"**.
{highlight_sec}{code_sec}
**Gợi ý hướng học hiệu quả cho câu hỏi này:**
- Hãy đối chiếu khái niệm em vừa hỏi với yêu cầu Input/Output và độ phức tạp cho phép ($N \le 10^5$ cần $O(N \log N)$ hoặc $O(N)$).
- Em có thể bấm **Ví dụ minh họa** hoặc viết câu hỏi cụ thể hơn về 1 thuật toán / dòng code / từ khóa SQL bất kỳ để Thầy phân tích sâu hơn cho em nhé!"""


def ask_theory_teacher(api_key: str = "", model_name: str = "",
                       stage_title: str = "", theory_context: str = "",
                       question: str = "", history: list = None) -> str:
    """
    Hỏi đáp thắc mắc lý thuyết với Thầy giáo AI.
    - Tầng 1: Bộ nhớ đệm SQLite cho các câu hỏi độc lập (đặc biệt là 4 nút gợi ý nhanh).
    - Tầng 2: Bộ điều phối chống quá tải (Gemini Pool -> Groq -> OpenRouter -> Tùy chọn).
    - Tầng 3: Bộ trả lời dự phòng nội bộ có tri thức chuyên môn & bám ngữ cảnh bài học.
    """
    req_model = (model_name or "").strip() or os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite").strip()

    # Rút gọn nội dung lý thuyết tránh tràn token
    max_len = 4000
    trimmed_context = (theory_context or "")[:max_len]
    if len(theory_context or "") > max_len:
        trimmed_context += "\n...(đã lược bớt nội dung dài để tiết kiệm token)..."

    hist_lines = []
    has_prior_user_turn = False
    if history and isinstance(history, list):
        for msg in history[-8:]:
            role_val = msg.get("role", "")
            if role_val == "user":
                has_prior_user_turn = True
            role_name = "Học sinh" if role_val == "user" else "Thầy giáo AI"
            content = msg.get("text", "").strip()
            if content:
                hist_lines.append(f"{role_name}: {content}")
    hist_str = "\n".join(hist_lines)

    # Cache câu hỏi độc lập (chưa có lượt hỏi trước của học sinh)
    cache_key = ""
    save_ai_cache = None
    if not has_prior_user_turn:
        cache_key = _make_cache_key(
            "theory_qa_v1",
            (stage_title or "").strip().lower(),
            _normalize_question_for_cache(question),
        )
        try:
            from database import get_ai_cache, save_ai_cache as _save_ai_cache
            save_ai_cache = _save_ai_cache
            cached_ans = get_ai_cache(cache_key)
            if cached_ans:
                _record_stat("cache_hits", last_provider="cache:sqlite")
                return cached_ans
        except Exception:
            pass

    prompt = f"""Bạn là THẦY GIÁO AI - chuyên gia tâm huyết bồi dưỡng Học Sinh Giỏi (HSG) Tin học và luyện thi Tốt nghiệp THPT môn Tin học (chuẩn GDPT 2018).
Học sinh đang đọc bài học: "{stage_title}".

=== NỘI DUNG BÀI LÝ THUYẾT HỌC SINH ĐANG HỌC ===
{trimmed_context}

=== LỊCH SỬ HỎI ĐÁP VỪA QUA ===
{hist_str if hist_str else "(Chưa có hội thoại trước đó)"}

=== CÂU HỎI MỚI CỦA HỌC SINH ===
{question}

=== YÊU CẦU GIẢNG BÀI CỦA THẦY ===
1. Xưng hô: "Thầy" - "Em". Giọng văn thân thiện, ân cần, kiên nhẫn, truyền cảm hứng và dễ hiểu.
2. Trả lời đúng trọng tâm câu hỏi của học sinh, bám sát nội dung bài học "{stage_title}".
3. Dùng ẩn dụ đời thường dễ nhớ khi giải thích các khái niệm kỹ thuật.
4. Kèm theo ví dụ code Python (hoặc SQL/HTML nếu là bài THPT) ngắn gọn, sạch đẹp, có chú thích tiếng Việt rõ ràng.
5. Chỉ ra mẹo nhớ nhanh hoặc các bẫy hay gặp trong thi cử.
6. Kết thúc bằng một lời khích lệ hoặc một câu hỏi gợi mở kiểm tra độ hiểu bài của học sinh.
7. Trình bày Markdown đẹp mắt với tiêu đề, danh sách gạch đầu dòng, code đặt trong khối ```python ... ```."""

    res, provider_used = _generate_with_failover(
        prompt=prompt,
        explicit_gemini_key=api_key,
        requested_model=req_model,
        min_len=30,
    )
    if res:
        if cache_key and save_ai_cache:
            save_ai_cache(cache_key, "theory_qa", res, provider=provider_used)
        return res

    _record_stat("heuristic_fallbacks", last_provider="heuristic:theory")
    return _heuristic_theory_answer(stage_title, question, theory_context=theory_context)

