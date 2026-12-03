"""
azota_parser.py - Bộ phân tích đề thi trắc nghiệm chuẩn Azota & GDPT 2018.
Hỗ trợ cả file Word (.docx) và văn bản thuần túy (Text/Paste).
- Phần I: Trắc nghiệm nhiều lựa chọn (A, B, C, D) — nhận diện đáp án gạch chân / in đậm / dòng Đáp án / bảng đáp án cuối đề.
- Phần II: Trắc nghiệm Đúng / Sai (mỗi câu gồm các mệnh đề a), b), c), d)) — nhận diện đáp án inline (Đúng)/(Sai),
  dòng "Đáp án: a-Đ, b-S, c-Đ, d-S" hoặc "Đáp án: Đ-S-Đ-S", gạch chân chữ cái a)/b)/c)/d) trong Word, hoặc bảng đáp án cuối đề.
- Cung cấp hàm chuẩn hóa câu hỏi & chấm điểm thống nhất cho cả Giao Bài Tập và Tổ Chức Kì Thi (thang điểm chuẩn THPT 2025).
"""

import io
import re
from typing import Dict, List, Any, Optional, Tuple

try:
    import docx
except ImportError:
    docx = None


# ============================================================================
# SHARED QUESTION NORMALIZATION & GRADING HELPERS (GDPT 2018)
# ============================================================================

TF_WEIGHT = 1.0     # Trọng số 1 câu Đúng/Sai (chuẩn THPT 2025: 1.0 điểm)
MCQ_WEIGHT = 0.25   # Trọng số 1 câu Trắc nghiệm 4 lựa chọn (chuẩn THPT 2025: 0.25 điểm)

# Thang điểm lũy tiến chuẩn Bộ GD&ĐT cho câu Đúng/Sai 4 ý:
# 0 ý -> 0%, 1 ý -> 10%, 2 ý -> 25%, 3 ý -> 50%, 4 ý -> 100%
TF_4_CURVE = {0: 0.0, 1: 0.10, 2: 0.25, 3: 0.50, 4: 1.00}


def get_question_type(q: Dict[str, Any]) -> str:
    qtype = str(q.get("type") or "").strip().lower()
    if qtype in ("true_false", "tf", "dung_sai", "đúng_sai"):
        return "true_false"
    if isinstance(q.get("statements"), list) and len(q.get("statements") or []) > 0:
        return "true_false"
    return "mcq"


def calc_tf_ratio(matched: int, total_statements: int) -> float:
    """Tính tỷ lệ điểm đạt được của 1 câu Đúng/Sai (theo chuẩn THPT 2025 nếu có 4 ý)."""
    if total_statements <= 0 or matched <= 0:
        return 0.0
    if total_statements == 4:
        return TF_4_CURVE.get(min(4, max(0, matched)), 0.0)
    return round(min(total_statements, max(0, matched)) / float(total_statements), 4)


def normalize_question_item(q: Dict[str, Any], new_id: int) -> Optional[Dict[str, Any]]:
    """Chuẩn hóa 1 câu hỏi (mcq hoặc true_false) về cấu trúc lưu DB thống nhất."""
    qtype = get_question_type(q)
    q_text = str(q.get("question") or "").strip()
    explanation = str(q.get("explanation") or "").strip()

    if qtype == "true_false":
        raw_stmts = q.get("statements") or []
        stmts = []
        for s in raw_stmts:
            if isinstance(s, dict):
                st_text = str(s.get("text") or "").strip()
                if not st_text:
                    continue
                st_ans = bool(s.get("answer", True))
                stmts.append({"text": st_text, "answer": st_ans})
            elif isinstance(s, str) and s.strip():
                stmts.append({"text": s.strip(), "answer": True})
        if len(stmts) < 1:
            return None
        return {
            "id": new_id,
            "type": "true_false",
            "question": q_text,
            "statements": stmts,
            "options": [],
            "answer": 0,
            "explanation": explanation,
        }

    opts = [str(o).strip() for o in (q.get("options") or []) if str(o).strip() != ""]
    if len(opts) < 2:
        return None
    try:
        ans = int(q.get("answer") or 0)
    except (TypeError, ValueError):
        ans = 0
    if ans < 0 or ans >= len(opts):
        ans = 0
    return {
        "id": new_id,
        "type": "mcq",
        "question": q_text,
        "options": opts,
        "statements": [],
        "answer": ans,
        "explanation": explanation,
    }


def count_question_types(questions: List[Dict[str, Any]]) -> Tuple[int, int]:
    """Trả về (mcq_count, tf_count)."""
    mcq_cnt = 0
    tf_cnt = 0
    for q in questions or []:
        if get_question_type(q) == "true_false":
            tf_cnt += 1
        else:
            mcq_cnt += 1
    return mcq_cnt, tf_cnt


def parse_bool_choice(val: Any) -> Optional[bool]:
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        if val == 1:
            return True
        if val == 0:
            return False
    if isinstance(val, str):
        s = val.strip().lower()
        if s in ("true", "1", "đ", "d", "đúng", "dung", "t"):
            return True
        if s in ("false", "0", "s", "sai", "f"):
            return False
    return None


def _parse_tf_token(tok: str) -> Optional[bool]:
    t = (tok or "").strip().lower()
    if t in ("đ", "d", "đúng", "dung", "true", "t"):
        return True
    if t in ("s", "sai", "false", "f"):
        return False
    return None


def _extract_tf_answers_from_line(ans_str: str, stmt_labels: List[str]) -> Optional[Dict[int, bool]]:
    """
    Phân tích chuỗi đáp án Đúng/Sai dạng:
    - "a-Đ, b-S, c-Đ, d-S" / "a) Đúng, b) Sai..." / "a: Đ; b: S"
    - "Đ - S - Đ - S" / "Đúng, Sai, Đúng, Sai"
    - "ĐSĐS" / "DSDS"
    """
    if not ans_str:
        return None
    text = ans_str.strip()
    label_to_idx = {lab.lower(): idx for idx, lab in enumerate(stmt_labels)}
    fallback_labels = {"a": 0, "b": 1, "c": 2, "d": 3, "e": 4, "f": 5}

    # Dạng có nhãn: a-Đ, b-S, c-Đ, d-S hoặc a) Đúng b) Sai
    labeled = re.findall(
        r'\b([a-fA-F])\s*[\.\-\:\)\s]+\s*(Đúng|Dung|Sai|True|False|[ĐDSFTđdsft])\b',
        text,
        re.IGNORECASE,
    )
    if labeled:
        out: Dict[int, bool] = {}
        for lab, val in labeled:
            b = _parse_tf_token(val)
            if b is None:
                continue
            key = lab.lower()
            idx = label_to_idx.get(key, fallback_labels.get(key))
            if idx is not None and idx < len(stmt_labels):
                out[idx] = b
        if out:
            return out

    # Dạng chuỗi liền: ĐSĐS hoặc DSDS hoặc TFFT
    compact = re.sub(r'[\s,\-;/\.]+', '', text)
    if len(compact) >= 2 and re.fullmatch(r'[ĐDSFTđdsft]+', compact):
        out = {}
        for idx, ch in enumerate(compact[:len(stmt_labels)]):
            b = _parse_tf_token(ch)
            if b is not None:
                out[idx] = b
        if out:
            return out

    # Dạng tách từ: Đúng, Sai, Đúng, Sai hoặc Đ - S - Đ - S
    tokens = re.findall(r'\b(Đúng|Dung|Sai|True|False|[ĐDSFTđdsft])\b', text, re.IGNORECASE)
    if len(tokens) >= 2:
        out = {}
        for idx, tok in enumerate(tokens[:len(stmt_labels)]):
            b = _parse_tf_token(tok)
            if b is not None:
                out[idx] = b
        if out:
            return out

    return None


def _strip_inline_tf_tag(stmt_text: str) -> Tuple[str, Optional[bool]]:
    """
    Tách nhãn (Đúng)/(Sai)/(Đ)/(S)/[Đúng]/[Sai] hoặc "- Đúng" / "- Sai" ở cuối mệnh đề.
    Gỡ sạch cụm lựa chọn "(Đúng / Sai)" nếu cuối mệnh đề chưa ghi rõ 1 đáp án đơn lẻ.
    """
    s = stmt_text.strip()
    pair_pat = r'\s*[\(\[]\s*(?:Đúng|Dung|True|Đ)\s*[/|\-]\s*(?:Sai|False|S)\s*[\)\]]\s*\.?$'
    m_pair = re.search(pair_pat, s, re.IGNORECASE)
    if m_pair:
        return s[:m_pair.start()].strip(), None

    patterns = [
        r'\s*[\(\[]\s*(Đúng|Dung|Sai|True|False|[ĐDSFT])\s*[\)\]]\s*\.?$',
        r'\s*[-–—:]\s*(Đúng|Dung|Sai|True|False)\s*\.?$',
    ]
    for pat in patterns:
        m = re.search(pat, s, re.IGNORECASE)
        if m:
            b = _parse_tf_token(m.group(1))
            if b is not None:
                cleaned = s[:m.start()].strip()
                return cleaned, b
    return s, None


# ============================================================================
# AZOTA TEXT & DOCX PARSER (MCQ + TRUE/FALSE)
# ============================================================================

def parse_azota_text(raw_text: str, _keep_meta: bool = False) -> Dict[str, Any]:
    """
    Phân tích đề thi từ chuỗi văn bản thô (paste từ Word hoặc gõ trực tiếp).
    Tự động hỗ trợ cả Phần I (Trắc nghiệm A, B, C, D) và Phần II (Đúng / Sai a), b), c), d)).
    """
    if not raw_text or not raw_text.strip():
        return {"success": False, "total_questions": 0, "questions": [], "error": "Văn bản rỗng."}

    lines = [line.strip() for line in raw_text.splitlines() if line.strip()]

    # 1. Tìm bảng đáp án ở cuối đề (nếu có)
    end_mcq_answers: Dict[int, str] = {}
    end_tf_answers: Dict[int, str] = {}
    end_answers_start_idx = -1

    for i, line in enumerate(lines):
        if re.search(
            r'^(?:B[ẢAảa]NG\s+)?(?:Đ[ÁáaA]|D[ÁáaA])\s*[PPAp]?\s*(?:[ÁáaA]N|[ÀàaA]N)(?:\s*(?:TR[ẮAắa]C\s*NGHI[ỆEệe]M|THAM\s*KH[ẢAảa]O|CHI\s*TI[ẾEếe]T))?\s*(?:[:\-].*)?$',
            line,
            re.IGNORECASE,
        ):
            tail_blob = " ".join(lines[i:])
            has_mcq_key = bool(re.search(r'\b\d+\s*[\.\-:\)]?\s*[A-D]\b', tail_blob, re.IGNORECASE))
            has_tf_table_key = bool(re.search(r'(?:(?:C[ÂâaAuU]{1,3}|B[àaA]i)\s*)?\d+\s*[\.\-:\)]\s*(?:[a-d]\s*[\-\:\)]|[ĐDSđds]{2,4})', tail_blob, re.IGNORECASE))
            # Dòng "Đáp án: A" hoặc "Đáp án: a-Đ, b-S, c-Đ, d-S" (không kèm số thứ tự câu) là đáp án inline của 1 câu hỏi, không phải bảng đáp án cuối đề
            is_single_q_ans = bool(
                re.match(
                    r'^(?:Đ[ÁáaA]P\s*[ÁáaA]N|D[ÁáaA]P\s*[ÁáaA]N|Đ/A)\s*(?:Đ[ÚU]NG)?\s*[:\.\-]\s*(?:[A-D]\.?$|[a-d]\s*[\-\:\)\.]\s*(?:Đ[ÚU]NG|DUNG|SAI|TRUE|FALSE|[ĐDSFT])|[ĐDSđds]{2,4}\b|(?:Đ[ÚU]NG|SAI)\s*[,\-\s])',
                    line,
                    re.IGNORECASE,
                )
            )
            if (has_mcq_key or has_tf_table_key) and not is_single_q_ans:
                end_answers_start_idx = i
                break

    if end_answers_start_idx != -1:
        ans_lines = lines[end_answers_start_idx:]
        ans_section = "mcq"
        for al in ans_lines:
            if re.search(r'PH[ẦA]N\s*(?:II|2)\b|Đ[ÚU]NG\s*[/\-]?\s*SAI', al, re.IGNORECASE):
                ans_section = "tf"
                continue
            if re.search(r'PH[ẦA]N\s*(?:I|1)\b|NHI[ỀE]U\s*L[ỰU]A\s*CH[ỌO]N', al, re.IGNORECASE):
                ans_section = "mcq"
                continue
            # Bắt đáp án Đúng/Sai dạng "Câu 1: a-Đ, b-S, c-Đ, d-S" hoặc "1. ĐSĐS"
            tf_line_m = re.match(
                r'^(?:(?:C[ÂâaAuU]{1,3}|B[àaA]i)\s*)?(\d+)\s*[\.\-:\)]\s*(.+)$',
                al,
                re.IGNORECASE,
            )
            if tf_line_m and (
                ans_section == "tf"
                or re.search(r'[a-d]\s*[\-\:\)]\s*(?:Đúng|Sai|[ĐDS])|^[ĐDS\s,\-;]{4,}$', tf_line_m.group(2), re.IGNORECASE)
            ):
                q_n = int(tf_line_m.group(1))
                end_tf_answers[q_n] = tf_line_m.group(2).strip()
                continue

            if ans_section == "mcq":
                matches = re.findall(r'(?:(?:C[ÂâaAuU]{1,3}|B[àaA]i)\s*)?(\d+)\s*[\.\-:\)]?\s*([A-D])\b', al, re.IGNORECASE)
                for q_num, ans in matches:
                    end_mcq_answers[int(q_num)] = ans.upper()
        lines = lines[:end_answers_start_idx]

    # 2. Gom và tách các câu hỏi (có theo dõi tiêu đề PHẦN I / PHẦN II)
    q_start_regex = re.compile(
        r'^(?:(?:C[ÂâaAuU]{1,3}|B[àaA]i)\s*)?(\d+)[\.:\)\s\-]+(.*)$',
        re.IGNORECASE,
    )
    section_tf_regex = re.compile(
        r'^(?:PH[ẦA]N\s*(?:II|2)\b|(?:II|2)\.\s*(?:C[ÂA]U\s*)?(?:TR[ẮA]C\s*NGHI[ỆE]M\s*)?Đ[ÚU]NG\s*[/\-\s]\s*SAI\b|(?:C[ÂA]U\s*)?TR[ẮA]C\s*NGHI[ỆE]M\s*Đ[ÚU]NG\s*[/\-\s]\s*SAI\b|B[ÀA]I\s*T[ẬA]P\s*Đ[ÚU]NG\s*[/\-\s]\s*SAI\b)',
        re.IGNORECASE,
    )
    section_mcq_regex = re.compile(
        r'^PH[ẦA]N\s*(?:I|1)\b(?!I)',
        re.IGNORECASE,
    )
    end_footer_regex = re.compile(r'^[\-\s_=*—–]*H[ẾE]T[\-\s_=*—–]*$', re.IGNORECASE)

    questions: List[Dict[str, Any]] = []
    current_q: Optional[Dict[str, Any]] = None
    section_mode = "auto"  # 'auto' | 'mcq' | 'true_false'

    def finalize_current_q():
        nonlocal current_q
        if not current_q:
            return

        full_text = "\n".join(current_q["_raw_lines"]).strip()
        if not full_text:
            return

        q_section = current_q.get("_section", "auto")
        q_num = current_q["id"]

        # Tách phần lời giải trước
        explanation = ""
        exp_match = re.search(
            r'(?:Lời\s*giải|Hướng\s*dẫn(?:\s*giải)?|Giải\s*thích|HDG|Loi\s*giai)\s*[:\.\-]\s*([\s\S]*)$',
            full_text,
            re.IGNORECASE,
        )
        if exp_match:
            explanation = exp_match.group(1).strip()
            full_text = full_text[:exp_match.start()].strip()

        # Kiểm tra xem câu này có phải dạng Đúng / Sai (mệnh đề a), b), c), d)) không
        # Phân biệt chữ thường a) b) c) d) vs chữ hoa A. B. C. D.
        lower_stmt_matches = list(re.finditer(
            r'(?:^|[\r\n\t]|\s{2,})([a-d])[\)\.\:]\s+',
            full_text,
            re.MULTILINE,
        ))
        upper_opt_matches = list(re.finditer(
            r'(?:^|[\r\n\t]|\s{2,})([A-D])[\.\:\)]\s*',
            full_text,
            re.MULTILINE,
        ))

        is_tf_question = False
        stmt_matches = []
        if len(lower_stmt_matches) >= 2 and len(upper_opt_matches) < 2:
            is_tf_question = True
            stmt_matches = lower_stmt_matches
        elif q_section == "true_false" and len(lower_stmt_matches) >= 2:
            is_tf_question = True
            stmt_matches = lower_stmt_matches
        elif q_section == "true_false" and len(upper_opt_matches) >= 2:
            is_tf_question = True
            stmt_matches = upper_opt_matches

        if is_tf_question and len(stmt_matches) >= 2:
            # Tách dòng "Đáp án: ..." (hỗ trợ cả trước/sau lời giải)
            tf_inline_ans_str = ""
            tf_ans_pat = r'(?:^|\n)(?:Đáp\s*án(?:\s*đúng)?|Đ/A|Dap\s*an|Answer)\s*[:\.\-]\s*([^\n]+)'
            m_ans = re.search(tf_ans_pat, full_text, re.IGNORECASE)
            if m_ans:
                tf_inline_ans_str = m_ans.group(1).strip()
                full_text = (full_text[:m_ans.start()] + full_text[m_ans.end():]).strip()
            elif explanation:
                m_exp_ans = re.search(tf_ans_pat, explanation, re.IGNORECASE)
                if m_exp_ans:
                    tf_inline_ans_str = m_exp_ans.group(1).strip()
                    explanation = (explanation[:m_exp_ans.start()] + explanation[m_exp_ans.end():]).strip()

            # Tìm lại vị trí mệnh đề sau khi gỡ dòng Đáp án
            if q_section == "true_false" and len(lower_stmt_matches) < 2:
                stmt_matches = list(re.finditer(r'(?:^|[\r\n\t]|\s{2,})([A-D])[\.\:\)]\s*', full_text, re.MULTILINE))
            else:
                stmt_matches = list(re.finditer(r'(?:^|[\r\n\t]|\s{2,})([a-d])[\)\.\:]\s+', full_text, re.MULTILINE))

            if len(stmt_matches) >= 2:
                q_title = full_text[:stmt_matches[0].start()].strip()
                q_title = re.sub(r'^(?:(?:C[ÂâaAuU]{1,3}|B[àaA]i)\s*)?\d+[\.:\)\s\-]+', '', q_title).strip()
                if not q_title:
                    q_title = full_text[:stmt_matches[0].start()].strip()

                stmt_texts: List[str] = []
                stmt_labels: List[str] = []
                inline_bools: Dict[int, bool] = {}

                for j in range(len(stmt_matches)):
                    start = stmt_matches[j].end()
                    end = stmt_matches[j + 1].start() if j + 1 < len(stmt_matches) else len(full_text)
                    raw_st = full_text[start:end].strip()
                    clean_st, tag_bool = _strip_inline_tf_tag(raw_st)
                    stmt_texts.append(clean_st)
                    stmt_labels.append(stmt_matches[j].group(1).lower())
                    if tag_bool is not None:
                        inline_bools[j] = tag_bool

                # Xác định đáp án Đ/S cho từng ý:
                # Ưu tiên 1: Tag (Đúng)/(Sai) ngay trên từng ý
                # Ưu tiên 2: Dòng "Đáp án: a-Đ, b-S..." trong câu
                # Ưu tiên 3: Bảng đáp án cuối đề
                parsed_line_bools = _extract_tf_answers_from_line(tf_inline_ans_str, stmt_labels) or {}
                parsed_end_bools = _extract_tf_answers_from_line(end_tf_answers.get(q_num, ""), stmt_labels) or {}

                has_explicit_ans = bool(inline_bools or parsed_line_bools or parsed_end_bools)
                statements = []
                for j, st_txt in enumerate(stmt_texts):
                    if j in inline_bools:
                        ans_b = inline_bools[j]
                    elif j in parsed_line_bools:
                        ans_b = parsed_line_bools[j]
                    elif j in parsed_end_bools:
                        ans_b = parsed_end_bools[j]
                    else:
                        ans_b = False
                    statements.append({"text": st_txt, "answer": ans_b})

                questions.append({
                    "id": len(questions) + 1,
                    "original_id": q_num,
                    "type": "true_false",
                    "question": q_title,
                    "statements": statements,
                    "options": [],
                    "answer": 0,
                    "_has_explicit_tf_ans": has_explicit_ans,
                    "explanation": explanation,
                })
                return

        # Mặc định: Trắc nghiệm nhiều lựa chọn A, B, C, D
        inline_ans = None
        ans_pattern = r'(?:^|\n|\s)(?:Đáp\s*án(?:\s*đúng)?|Đ/A|Dap\s*an|Chọn|Chon|Answer)\s*[:\.\-]?\s*([A-D])\b\.?'
        inline_ans_match = re.search(ans_pattern, full_text, re.IGNORECASE)
        if inline_ans_match:
            inline_ans = inline_ans_match.group(1).upper()
            full_text = (full_text[:inline_ans_match.start()] + full_text[inline_ans_match.end():]).strip()
        elif explanation:
            exp_ans_match = re.search(ans_pattern, explanation, re.IGNORECASE)
            if exp_ans_match:
                inline_ans = exp_ans_match.group(1).upper()
                explanation = (explanation[:exp_ans_match.start()] + explanation[exp_ans_match.end():]).strip()

        opt_matches = list(re.finditer(
            r'(?:^|[\r\n\t]|\s{2,})([A-D])[\.\:\)]\s*',
            full_text,
            re.MULTILINE,
        ))

        if len(opt_matches) >= 2:
            q_title = full_text[:opt_matches[0].start()].strip()
            q_title = re.sub(r'^(?:(?:C[ÂâaAuU]{1,3}|B[àaA]i)\s*)?\d+[\.:\)\s\-]+', '', q_title).strip()
            if not q_title:
                q_title = full_text[:opt_matches[0].start()].strip()

            options = []
            opt_labels = []
            for j in range(len(opt_matches)):
                start = opt_matches[j].end()
                end = opt_matches[j + 1].start() if j + 1 < len(opt_matches) else len(full_text)
                opt_text = full_text[start:end].strip()
                options.append(opt_text)
                opt_labels.append(opt_matches[j].group(1).upper())

            ans_idx = None
            target_char = inline_ans or end_mcq_answers.get(q_num)
            if not target_char and current_q.get("_detected_char"):
                target_char = current_q["_detected_char"]

            if target_char:
                target_char = target_char.upper()
                if target_char in opt_labels:
                    ans_idx = opt_labels.index(target_char)
                else:
                    ans_map = {'A': 0, 'B': 1, 'C': 2, 'D': 3}
                    ans_idx = ans_map.get(target_char, 0)

            questions.append({
                "id": len(questions) + 1,
                "original_id": q_num,
                "type": "mcq",
                "question": q_title,
                "options": options,
                "statements": [],
                "answer": ans_idx,
                "explanation": explanation,
            })

    for line in lines:
        if end_footer_regex.match(line):
            finalize_current_q()
            current_q = None
            continue

        is_opt_line = bool(re.match(r'^[A-Da-d][\.\:\)]\s*', line))

        # Nhận diện dòng chuyển PHẦN I / PHẦN II (Đúng/Sai)
        if (
            not is_opt_line
            and section_tf_regex.match(line)
            and not re.match(r'^(?:C[ÂâaAuU]{1,3}|B[àaA]i)\s*\d+', line, re.IGNORECASE)
        ):
            finalize_current_q()
            current_q = None
            section_mode = "true_false"
            continue
        if (
            not is_opt_line
            and section_mcq_regex.match(line)
            and not re.match(r'^(?:C[ÂâaAuU]{1,3}|B[àaA]i)\s*\d+', line, re.IGNORECASE)
        ):
            finalize_current_q()
            current_q = None
            section_mode = "mcq"
            continue

        m = q_start_regex.match(line) if not is_opt_line else None

        if m and (
            re.search(r'(?:C[ÂâaAuU]{1,3}|B[àaA]i)', line, re.IGNORECASE)
            or int(m.group(1)) == (len(questions) + 1)
        ):
            finalize_current_q()
            q_num = int(m.group(1))
            current_q = {
                "id": q_num,
                "_section": section_mode,
                "_raw_lines": [line],
                "_detected_char": None,
            }
        else:
            if current_q:
                current_q["_raw_lines"].append(line)

    finalize_current_q()

    if not _keep_meta:
        for q in questions:
            q.pop("_has_explicit_tf_ans", None)

    mcq_cnt, tf_cnt = count_question_types(questions)
    return {
        "success": True,
        "total_questions": len(questions),
        "mcq_count": mcq_cnt,
        "true_false_count": tf_cnt,
        "questions": questions,
    }


def _extract_docx_paragraph_text(p) -> str:
    # Gom các run liên tiếp cùng kiểu định dạng (U / B / plain) để Word không cắt vụn "Câu 2:" hoặc "A."
    grouped = []
    for r in p.runs:
        t = r.text
        if not t:
            continue
        tag = "U" if r.underline else ("B" if r.bold else "")
        if grouped and grouped[-1][0] == tag:
            grouped[-1][1] += t
        else:
            grouped.append([tag, t])

    parts = []
    for tag, t in grouped:
        if tag:
            parts.append(f"[{tag}]{t}[/{tag}]")
        else:
            parts.append(t)
    return "".join(parts).strip()


def parse_azota_docx(file_bytes: bytes) -> Dict[str, Any]:
    """
    Phân tích đề thi trực tiếp từ file Word (.docx) của giáo viên.
    Hỗ trợ cả Phần I (A, B, C, D) và Phần II (Đúng/Sai a), b), c), d)).
    Nhận diện đáp án gạch chân / in đậm trong Word và lời giải chi tiết.
    """
    if not docx:
        return {"success": False, "error": "Thư viện python-docx chưa được cài đặt."}

    doc = docx.Document(io.BytesIO(file_bytes))
    processed_paragraphs = []

    for p in doc.paragraphs:
        line = _extract_docx_paragraph_text(p)
        if line:
            processed_paragraphs.append(line)

    for tbl in doc.tables:
        for row in tbl.rows:
            cell_lines = []
            for cell in row.cells:
                for cp in cell.paragraphs:
                    ct = _extract_docx_paragraph_text(cp)
                    if ct:
                        cell_lines.append(ct)
            if cell_lines:
                processed_paragraphs.extend(cell_lines)

    raw_text = "\n".join(processed_paragraphs)

    # Tìm dấu gạch chân/in đậm theo từng câu (phân tách theo section mcq vs tf)
    marked_mcq: Dict[Tuple[str, int], str] = {}
    marked_tf: Dict[Tuple[str, int], set] = {}
    marked_tf_explicit: Dict[Tuple[str, int], Dict[str, bool]] = {}
    lines = raw_text.splitlines()

    current_q_num = None
    cur_sec = "mcq"
    q_start_regex_plain = re.compile(r'^(?:(?:C[ÂâaAuU]{1,3}|B[àaA]i)\s*)?(\d+)[\.:\)\s\-]+', re.IGNORECASE)
    section_tf_regex = re.compile(
        r'^(?:PH[ẦA]N\s*(?:II|2)\b|(?:II|2)\.\s*(?:C[ÂA]U\s*)?(?:TR[ẮA]C\s*NGHI[ỆE]M\s*)?Đ[ÚU]NG\s*[/\-\s]\s*SAI\b|(?:C[ÂA]U\s*)?TR[ẮA]C\s*NGHI[ỆE]M\s*Đ[ÚU]NG\s*[/\-\s]\s*SAI\b|B[ÀA]I\s*T[ẬA]P\s*Đ[ÚU]NG\s*[/\-\s]\s*SAI\b)',
        re.IGNORECASE,
    )
    section_mcq_regex = re.compile(r'^PH[ẦA]N\s*(?:I|1)\b(?!I)', re.IGNORECASE)

    for line in lines:
        plain_line = re.sub(r'\[/?[UB]\]', '', line).strip()
        is_opt = bool(re.match(r'^[A-Da-d]\s*[\.\:\)]', plain_line))

        if (
            not is_opt
            and section_tf_regex.match(plain_line)
            and not re.match(r'^(?:C[ÂâaAuU]{1,3}|B[àaA]i)\s*\d+', plain_line, re.IGNORECASE)
        ):
            cur_sec = "true_false"
            current_q_num = None
            continue
        if (
            not is_opt
            and section_mcq_regex.match(plain_line)
            and not re.match(r'^(?:C[ÂâaAuU]{1,3}|B[àaA]i)\s*\d+', plain_line, re.IGNORECASE)
        ):
            cur_sec = "mcq"
            current_q_num = None
            continue

        qm = q_start_regex_plain.match(plain_line) if not is_opt else None
        if qm and re.search(r'(?:C[ÂâaAuU]{1,3}|B[àaA]i)', plain_line, re.IGNORECASE):
            current_q_num = int(qm.group(1))

        if current_q_num and not re.search(r'Lời\s*giải|Giải\s*thích|Hướng\s*dẫn', plain_line, re.IGNORECASE):
            # Nếu là mệnh đề chữ thường a) b) c) d) hoặc đang trong phần Đúng/Sai -> bắt gạch chân Đúng/Sai hoặc gạch chân chữ cái ý
            m_st = re.match(r'^([a-dA-D])\s*[\)\.\:]', plain_line)
            if m_st and (cur_sec == "true_false" or m_st.group(1).islower()):
                st_letter = m_st.group(1).lower()
                if re.search(r'[\(\[]\s*\[[UB]\]\s*(?:Đúng|Dung|True|Đ)\s*\[/[UB]\]\s*/\s*(?:Sai|False|S)\s*[\)\]]', line, re.IGNORECASE):
                    marked_tf_explicit.setdefault(("true_false", current_q_num), {})[st_letter] = True
                elif re.search(r'[\(\[]\s*(?:Đúng|Dung|True|Đ)\s*/\s*\[[UB]\]\s*(?:Sai|False|S)\s*\[/[UB]\]\s*[\)\]]', line, re.IGNORECASE):
                    marked_tf_explicit.setdefault(("true_false", current_q_num), {})[st_letter] = False

            tf_u = re.findall(r'\[U\]\s*([a-d])\s*[\)\.\:]?\s*\[/U\]', line)
            tf_u_full = re.findall(r'\[U\]\s*([a-d])\s*[\)\.\:]', line)
            for ch in (tf_u + tf_u_full):
                marked_tf.setdefault(("true_false", current_q_num), set()).add(ch.lower())
            if cur_sec == "true_false":
                tf_u_any = re.findall(r'\[U\]\s*([A-Da-d])\s*[\)\.\:]', line)
                for ch in tf_u_any:
                    marked_tf.setdefault(("true_false", current_q_num), set()).add(ch.lower())
                continue

            # MCQ: bắt [U]A.[/U], [U]A., hoặc [B]A.[/B]
            u_match = re.search(r'\[U\]\s*([A-D])\s*[\.\:\)]?\s*\[/U\]', line)
            if u_match:
                marked_mcq[("mcq", current_q_num)] = u_match.group(1).upper()
                continue
            u_full = re.search(r'\[U\]\s*([A-D])\s*[\.\:\)]', line)
            if u_full:
                marked_mcq[("mcq", current_q_num)] = u_full.group(1).upper()
                continue
            b_match = re.search(r'^\[B\]\s*([A-D])\s*[\.\:\)]?\s*\[/B\]', line.strip())
            if b_match and len(plain_line) > len(b_match.group(1)) + 2:
                marked_mcq.setdefault(("mcq", current_q_num), b_match.group(1).upper())

    clean_text = re.sub(r'\[/?[UB]\]', '', raw_text)
    result = parse_azota_text(clean_text, _keep_meta=True)

    letters_tf = ['a', 'b', 'c', 'd', 'e', 'f']
    for q in result.get("questions", []):
        q_id = q.get("original_id") or q.get("id")
        if q.get("type") == "true_false":
            if not q.get("_has_explicit_tf_ans"):
                explicit_map = marked_tf_explicit.get(("true_false", q_id))
                true_set = marked_tf.get(("true_false", q_id))
                if explicit_map:
                    for idx, st in enumerate(q.get("statements") or []):
                        if idx < len(letters_tf) and letters_tf[idx] in explicit_map:
                            st["answer"] = explicit_map[letters_tf[idx]]
                elif true_set:
                    for idx, st in enumerate(q.get("statements") or []):
                        if idx < len(letters_tf):
                            st["answer"] = (letters_tf[idx] in true_set)
        else:
            if q.get("answer") is None:
                char = marked_mcq.get(("mcq", q_id))
                if char:
                    ans_map = {'A': 0, 'B': 1, 'C': 2, 'D': 3}
                    q["answer"] = ans_map.get(char, 0)
        q.pop("_has_explicit_tf_ans", None)

    return result
