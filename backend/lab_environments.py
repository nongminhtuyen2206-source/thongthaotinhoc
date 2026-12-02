"""
lab_environments.py - Backend API cho 3 môi trường thực hành mô phỏng Ôn TN THPT Quốc gia:
1. Python IDE (Run, Step-by-step Debugger cô lập tiến trình, Static Check, Auto-Fix)
2. HTML & CSS Studio (Kiểm tra cú pháp/cấu trúc thẻ/CSS, Tự sửa lỗi)
3. SQL Workbench (CSDL SQLite cô lập theo user, Tạo bảng trực quan, Nhập/sửa/xóa dữ liệu, Chạy truy vấn, Kiểm tra & Tự sửa lỗi)
"""

import ast
import builtins
import difflib
import io
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
import tokenize
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from auth import get_optional_user
from judge import sanitize_traceback_paths

lab_router = APIRouter(prefix="/api/lab", tags=["lab"])


def _require_lab_user(current_user: Optional[dict]) -> dict:
    if not current_user:
        raise HTTPException(
            status_code=401,
            detail="Vui lòng đăng nhập tài khoản để sử dụng môi trường Thực hành."
        )
    return current_user


# ============================================================================
# REQUEST MODELS
# ============================================================================

class PythonRunRequest(BaseModel):
    code: str
    input_data: str = ""


class PythonDebugRequest(BaseModel):
    code: str
    input_data: str = ""
    max_steps: int = 1200


class PythonCheckRequest(BaseModel):
    code: str
    input_data: str = ""


class PythonAutoFixRequest(BaseModel):
    code: str


class HtmlCheckRequest(BaseModel):
    html: str
    css: str = ""
    js: str = ""


class SqlInitRequest(BaseModel):
    preset: str = "hoc_sinh"
    snapshot_sql: Optional[str] = None
    force_reset: bool = False


class SqlColumnDef(BaseModel):
    name: str
    data_type: str = "TEXT"
    is_pk: bool = False
    auto_inc: bool = False
    not_null: bool = False
    unique: bool = False
    default_val: str = ""
    fk_table: str = ""
    fk_column: str = ""


class SqlCreateTableRequest(BaseModel):
    table_name: str
    columns: List[SqlColumnDef] = Field(default_factory=list)
    snapshot_sql: Optional[str] = None


class SqlTableRowRequest(BaseModel):
    action: str  # insert | update | delete
    table_name: str
    row_data: Dict[str, Any] = Field(default_factory=dict)
    row_id: Optional[int] = None
    pk_values: Optional[Dict[str, Any]] = None
    snapshot_sql: Optional[str] = None


class SqlExecuteRequest(BaseModel):
    sql: str
    snapshot_sql: Optional[str] = None


class SqlCheckRequest(BaseModel):
    sql: str
    snapshot_sql: Optional[str] = None


# ============================================================================
# 1. PYTHON IDE (RUN, DEBUGGER, CHECK, AUTOFIX)
# ============================================================================

_PY_BUILTIN_NAMES = set(dir(builtins)) | {
    "True", "False", "None", "print", "input", "len", "range", "int", "float",
    "str", "list", "dict", "set", "tuple", "bool", "sum", "min", "max", "abs",
    "sorted", "enumerate", "zip", "map", "filter", "round", "pow", "divmod",
    "any", "all", "chr", "ord", "bin", "hex", "oct", "type", "isinstance", "open"
}

_PY_SHADOW_WARN = {"list", "dict", "set", "str", "int", "float", "sum", "min", "max", "len", "input", "print", "type"}

_PY_COMMON_TYPOS = {
    "pritn": "print",
    "prnt": "print",
    "pirnt": "print",
    "primt": "print",
    "iput": "input",
    "intput": "input",
    "inpt": "input",
    "rang": "range",
    "rnage": "range",
    "lenght": "len",
    "lengh": "len",
    "flaot": "float",
    "foat": "float",
    "srting": "str",
    "stirng": "str",
    "ture": "True",
    "trur": "True",
    "flase": "False",
    "fasle": "False",
    "noen": "None",
    "apend": "append",
}


def _translate_python_error(err_text: str, code: str = "", input_data: str = "") -> Tuple[str, Optional[int]]:
    """Dịch lỗi Python sang tiếng Việt và trích xuất dòng lỗi cuối cùng trong main.py."""
    if not err_text:
        return "", None

    error_line = None
    line_matches = re.findall(r'File\s+"main\.py",\s+line\s+(\d+)', err_text)
    if line_matches:
        try:
            error_line = int(line_matches[-1])
        except ValueError:
            error_line = None

    last_line = err_text.strip().splitlines()[-1] if err_text.strip() else ""
    hint = ""

    if "SyntaxError:" in err_text or "IndentationError:" in err_text or "TabError:" in err_text:
        if "expected ':'" in err_text:
            hint = "Thiếu dấu hai chấm (:) ở cuối dòng câu lệnh điều kiện, vòng lặp hoặc định nghĩa hàm."
        elif "cannot assign to" in err_text or "Maybe you meant '=='" in err_text:
            hint = "Có thể em đang dùng nhầm dấu '=' (gán) thay vì '==' (so sánh bằng) trong điều kiện."
        elif "was never closed" in err_text or "unexpected EOF" in err_text or "unterminated string" in err_text:
            hint = "Thiếu dấu đóng ngoặc (), [], {} hoặc dấu nháy chuỗi (' / \") chưa được đóng."
        elif "IndentationError" in err_text or "TabError" in err_text:
            hint = "Lỗi thụt lề (Indentation): Hãy dùng đồng nhất 4 dấu cách cho mỗi cấp thụt lề, không trộn Tab và Space."
        else:
            hint = "Lỗi cú pháp Python. Hãy kiểm tra lại dấu hai chấm (:), ngoặc đóng mở và thụt lề ở dòng được báo."
    elif "EOFError" in err_text:
        if "input(" in code and not input_data.strip():
            hint = "Chương trình có gọi hàm input() nhưng ô Dữ liệu đầu vào (Stdin) đang để trống. Hãy nhập dữ liệu vào ô Stdin bên dưới rồi chạy lại!"
        else:
            hint = "Hàm input() đã đọc hết dữ liệu trong ô Stdin nhưng chương trình vẫn yêu cầu nhập thêm dòng mới."
    elif "NameError:" in err_text:
        m = re.search(r"name '([^']+)' is not defined", err_text)
        var = m.group(1) if m else ""
        hint = f"Tên '{var}' chưa được khai báo trước khi dùng hoặc bị gõ sai chính tả (Python phân biệt chữ hoa/thường)."
    elif "ZeroDivisionError" in err_text:
        hint = "Lỗi chia cho số 0 (ZeroDivisionError). Hãy kiểm tra mẫu số trước khi dùng phép chia / hoặc // hoặc %."
    elif "ValueError:" in err_text:
        hint = "Giá trị truyền vào không đúng định dạng (ví dụ: ép kiểu int('abc') khi dữ liệu không phải số)."
    elif "TypeError:" in err_text:
        hint = "Sai kiểu dữ liệu khi thực hiện phép toán hoặc gọi hàm (ví dụ: cộng chuỗi với số mà chưa chuyển đổi bằng str() hoặc int())."
    elif "IndexError:" in err_text:
        hint = "Truy cập vị trí (chỉ số index) vượt quá độ dài của danh sách (list) hoặc chuỗi (str)."
    elif "KeyError:" in err_text:
        hint = "Khóa (key) không tồn tại trong từ điển (dict). Hãy dùng .get(key) hoặc kiểm tra bằng từ khóa 'in'."
    elif "RecursionError" in err_text:
        hint = "Đệ quy quá sâu (vượt giới hạn gọi hàm lồng nhau). Hãy kiểm tra lại điều kiện dừng của hàm đệ quy."
    elif last_line:
        hint = f"Lỗi thực thi: {last_line}"

    if error_line and hint:
        hint = f"Dòng {error_line}: {hint}"
    return hint, error_line


def _code_has_input_call(code: str) -> bool:
    try:
        tree = ast.parse(code)
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "input":
                return True
    except Exception:
        return bool(re.search(r'\binput\s*\(', code))
    return False


@lab_router.post("/python/run")
def lab_python_run(req: PythonRunRequest, current_user: Optional[dict] = Depends(get_optional_user)):
    _require_lab_user(current_user)
    if not req.code.strip():
        raise HTTPException(status_code=400, detail="Code Python không được để trống.")

    tmp_file = None
    try:
        tmp_file = tempfile.NamedTemporaryFile(
            mode="w", suffix=".py", delete=False, encoding="utf-8"
        )
        tmp_file.write(req.code)
        tmp_file.close()

        env = {
            "PATH": os.environ.get("PATH", ""),
            "PYTHONPATH": "",
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONIOENCODING": "utf-8",
            "PYTHONUTF8": "1",
        }
        start = time.perf_counter()
        process = subprocess.run(
            [sys.executable, "-u", tmp_file.name],
            input=req.input_data,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5.0,
            cwd=tempfile.gettempdir(),
            env=env,
        )
        elapsed = time.perf_counter() - start
        cleaned_err = sanitize_traceback_paths(process.stderr, tmp_file.name)
        hint, err_line = _translate_python_error(cleaned_err, req.code, req.input_data)

        return {
            "output": process.stdout,
            "error": cleaned_err,
            "vietnamese_hint": hint,
            "error_line": err_line,
            "time_ms": round(elapsed * 1000, 1),
            "return_code": process.returncode,
        }
    except subprocess.TimeoutExpired:
        return {
            "output": "",
            "error": "TimeoutError: Chương trình chạy vượt quá 5 giây!",
            "vietnamese_hint": "Chương trình chạy quá 5 giây (có thể đang bị vòng lặp vô tận while/for chưa thoát được).",
            "error_line": None,
            "time_ms": 5000.0,
            "return_code": -1,
        }
    except Exception as exc:
        return {
            "output": "",
            "error": str(exc),
            "vietnamese_hint": f"Không thể thực thi mã nguồn: {str(exc)}",
            "error_line": None,
            "time_ms": 0.0,
            "return_code": -1,
        }
    finally:
        if tmp_file and os.path.exists(tmp_file.name):
            try:
                os.unlink(tmp_file.name)
            except OSError:
                pass


def _build_ast_explanations(code: str) -> Dict[int, str]:
    explanations: Dict[int, str] = {}
    try:
        tree = ast.parse(code)
        for node in ast.walk(tree):
            line = getattr(node, "lineno", None)
            if not line or line in explanations:
                continue
            if isinstance(node, ast.Assign):
                names = [t.id for t in node.targets if isinstance(t, ast.Name)]
                if names:
                    explanations[line] = f"Gán giá trị mới cho biến: {', '.join(names)}"
                else:
                    explanations[line] = "Thực hiện phép gán giá trị vào phần tử/thuộc tính."
            elif isinstance(node, ast.AugAssign):
                if isinstance(node.target, ast.Name):
                    explanations[line] = f"Cập nhật trực tiếp giá trị biến '{node.target.id}'."
            elif isinstance(node, ast.For):
                if isinstance(node.target, ast.Name):
                    explanations[line] = f"Vòng lặp for: lần lượt gán từng phần tử cho biến '{node.target.id}'."
                else:
                    explanations[line] = "Vòng lặp for duyệt từng phần tử."
            elif isinstance(node, ast.While):
                explanations[line] = "Vòng lặp while: kiểm tra điều kiện, nếu Đúng thì lặp tiếp."
            elif isinstance(node, ast.If):
                explanations[line] = "Kiểm tra điều kiện rẽ nhánh if/elif."
            elif isinstance(node, ast.FunctionDef):
                args = [a.arg for a in node.args.args]
                explanations[line] = f"Định nghĩa hàm '{node.name}({', '.join(args)})'."
            elif isinstance(node, ast.Return):
                explanations[line] = "Trả kết quả về nơi gọi hàm và thoát khỏi hàm."
            elif isinstance(node, ast.Try):
                explanations[line] = "Bắt đầu khối try xử lý ngoại lệ."
            elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
                func = node.value.func
                if isinstance(func, ast.Name):
                    if func.id == "print":
                        explanations[line] = "In kết quả ra màn hình Console."
                    elif func.id == "input":
                        explanations[line] = "Đọc một dòng dữ liệu từ ô Stdin."
                    else:
                        explanations[line] = f"Gọi hàm '{func.id}(...)'."
                elif isinstance(func, ast.Attribute):
                    explanations[line] = f"Gọi phương thức '.{func.attr}(...)'."
    except Exception:
        pass
    return explanations


_DEBUG_RUNNER_SCRIPT = r'''
import sys, io, json, traceback

payload = json.loads(sys.stdin.read())
code = payload["code"]
input_data = payload.get("input_data", "")
max_steps = int(payload.get("max_steps", 1200))
explanations = {int(k): v for k, v in payload.get("explanations", {}).items()}

mock_stdout = io.StringIO()
mock_stdin = io.StringIO(input_data)
sys.stdout = mock_stdout
sys.stdin = mock_stdin

steps = []
step_count = 0
limit_hit = False
call_stack = []

def serialize_locals(loc_dict):
    out = {}
    for k, v in loc_dict.items():
        if k.startswith("__"):
            continue
        if callable(v) or type(v).__name__ == "module":
            continue
        try:
            r = repr(v)
            if len(r) > 220:
                r = r[:217] + "..."
            out[k] = {"value": r, "type": type(v).__name__}
        except Exception:
            out[k] = {"value": "<không thể hiển thị>", "type": type(v).__name__}
    return out

def tracer(frame, event, arg):
    global step_count, limit_hit
    if frame.f_code.co_filename != "main.py":
        return tracer

    func_name = frame.f_code.co_name
    if event == "call":
        call_stack.append(func_name)
    elif event == "return":
        if call_stack:
            call_stack.pop()
    elif event == "line":
        step_count += 1
        if step_count > max_steps:
            limit_hit = True
            raise RuntimeError(f"Đã vượt quá giới hạn {max_steps} bước gỡ lỗi (có thể do vòng lặp quá dài hoặc vô hạn).")
        out_str = mock_stdout.getvalue()
        if len(out_str) > 10000:
            out_str = out_str[-10000:]
        steps.append({
            "line": frame.f_lineno,
            "func": func_name,
            "stack": list(call_stack) if call_stack else ["<module>"],
            "locals": serialize_locals(frame.f_locals),
            "stdout": out_str,
            "explanation": explanations.get(frame.f_lineno, f"Thực thi dòng {frame.f_lineno}")
        })
    return tracer

status = "success"
error_msg = ""
error_line = None

try:
    compiled = compile(code, "main.py", "exec")
    exec_globals = {"__name__": "__main__"}
    sys.settrace(tracer)
    exec(compiled, exec_globals)
    sys.settrace(None)
    final_out = mock_stdout.getvalue()
    if steps:
        final_locs = serialize_locals(exec_globals)
        if final_out != steps[-1]["stdout"] or (final_locs and final_locs != steps[-1]["locals"]):
            steps.append({
                "line": steps[-1]["line"],
                "func": "<module>",
                "stack": ["<module>"],
                "locals": final_locs if final_locs else steps[-1]["locals"],
                "stdout": final_out[-10000:],
                "explanation": "Hoàn tất thực thi câu lệnh cuối cùng."
            })
except SystemExit as se:
    sys.settrace(None)
    status = "success" if (se.code is None or se.code == 0) else "runtime_error"
    if status != "success":
        error_msg = f"Chương trình thoát với mã {se.code}"
except Exception as exc:
    sys.settrace(None)
    status = "runtime_error"
    tb = traceback.extract_tb(sys.exc_info()[2])
    for fr in reversed(tb):
        if fr.filename == "main.py":
            error_line = fr.lineno
            break
    if limit_hit:
        error_msg = str(exc)
    else:
        err_line_txt = f" tại dòng {error_line}" if error_line else ""
        error_msg = f"{type(exc).__name__}{err_line_txt}: {exc}"
    if error_line:
        steps.append({
            "line": error_line,
            "func": call_stack[-1] if call_stack else "<module>",
            "stack": list(call_stack) if call_stack else ["<module>"],
            "locals": steps[-1]["locals"] if steps else {},
            "stdout": mock_stdout.getvalue()[-10000:],
            "explanation": f"Phát sinh lỗi {error_msg}",
            "is_error": True
        })

result = {
    "status": status,
    "steps": steps,
    "error": error_msg,
    "error_line": error_line,
    "final_stdout": mock_stdout.getvalue()[-10000:]
}
sys.stdout = sys.__stdout__
print(json.dumps(result, ensure_ascii=False))
'''


@lab_router.post("/python/debug")
def lab_python_debug(req: PythonDebugRequest, current_user: Optional[dict] = Depends(get_optional_user)):
    _require_lab_user(current_user)
    if not req.code.strip():
        raise HTTPException(status_code=400, detail="Code Python không được để trống.")

    try:
        compile(req.code, "main.py", "exec")
    except SyntaxError as se:
        err_text = f'File "main.py", line {se.lineno}\nSyntaxError: {se.msg}'
        hint, line_no = _translate_python_error(err_text, req.code, req.input_data)
        return {
            "status": "syntax_error",
            "steps": [],
            "error": hint or f"SyntaxError dòng {se.lineno}: {se.msg}",
            "error_line": line_no or se.lineno,
            "final_stdout": "",
        }

    explanations = _build_ast_explanations(req.code)
    payload_str = json.dumps({
        "code": req.code,
        "input_data": req.input_data,
        "max_steps": max(100, min(req.max_steps, 2500)),
        "explanations": explanations,
    }, ensure_ascii=False)

    env = {
        "PATH": os.environ.get("PATH", ""),
        "PYTHONPATH": "",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONIOENCODING": "utf-8",
        "PYTHONUTF8": "1",
    }

    try:
        proc = subprocess.run(
            [sys.executable, "-u", "-c", _DEBUG_RUNNER_SCRIPT],
            input=payload_str,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5.0,
            cwd=tempfile.gettempdir(),
            env=env,
        )
        if proc.returncode != 0 and not proc.stdout.strip():
            return {
                "status": "runtime_error",
                "steps": [],
                "error": proc.stderr.strip() or "Lỗi khởi chạy Debugger.",
                "error_line": None,
                "final_stdout": "",
            }
        data = json.loads(proc.stdout.strip())
        if data.get("error"):
            hint, err_line = _translate_python_error(
                f'File "main.py", line {data.get("error_line") or 1}\n{data["error"]}',
                req.code,
                req.input_data,
            )
            if hint:
                data["vietnamese_hint"] = hint
            if err_line and not data.get("error_line"):
                data["error_line"] = err_line
        return data
    except subprocess.TimeoutExpired:
        return {
            "status": "runtime_error",
            "steps": [],
            "error": "Debugger vượt quá thời gian 5 giây (có thể do vòng lặp vô hạn).",
            "error_line": None,
            "final_stdout": "",
        }
    except Exception as exc:
        return {
            "status": "runtime_error",
            "steps": [],
            "error": f"Lỗi Debugger: {str(exc)}",
            "error_line": None,
            "final_stdout": "",
        }


def _collect_target_names(node: ast.AST, out: set):
    if isinstance(node, ast.Name):
        out.add(node.id)
    elif isinstance(node, (ast.Tuple, ast.List)):
        for elt in node.elts:
            _collect_target_names(elt, out)
    elif isinstance(node, ast.Starred):
        _collect_target_names(node.value, out)


class _PythonScopeChecker(ast.NodeVisitor):
    """Phát hiện biến/hàm chưa khai báo và đặt tên trùng hàm chuẩn Python."""

    def __init__(self, declared_init: set):
        self.scopes: List[set] = [set(declared_init) | set(_PY_BUILTIN_NAMES)]
        self.user_defined_stack: List[set] = [set(declared_init)]
        self.diagnostics: List[Dict[str, Any]] = []
        self._seen_issues: set = set()

    def _all_known(self) -> set:
        known = set()
        for s in self.scopes:
            known |= s
        return known

    def _all_user_vars(self) -> set:
        known = set()
        for s in self.user_defined_stack:
            known |= s
        return known

    def _add_diag(self, line: int, col: int, severity: str, message: str, fix_hint: str = ""):
        key = (line, severity, message)
        if key in self._seen_issues:
            return
        self._seen_issues.add(key)
        self.diagnostics.append({
            "line": line,
            "col": col,
            "severity": severity,
            "message": message,
            "fix_hint": fix_hint,
        })

    def _register_name(self, name: str, line: int, col: int):
        self.scopes[-1].add(name)
        self.user_defined_stack[-1].add(name)
        if name in _PY_SHADOW_WARN:
            self._add_diag(
                line,
                col,
                "warning",
                f"Đặt tên biến '{name}' trùng với hàm chuẩn của Python.",
                f"Nên đổi tên biến khác (ví dụ '{name}_val' hoặc 'ds') để tránh lỗi khi gọi lại hàm {name}().",
            )

    def _precollect_scope_defs(self, stmts: list, target_scope: set, user_scope: set):
        for st in stmts:
            if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                target_scope.add(st.name)
                user_scope.add(st.name)
            elif isinstance(st, ast.Import):
                for alias in st.names:
                    nm = alias.asname or alias.name.split(".")[0]
                    target_scope.add(nm)
                    user_scope.add(nm)
            elif isinstance(st, ast.ImportFrom):
                for alias in st.names:
                    if alias.name != "*":
                        nm = alias.asname or alias.name
                        target_scope.add(nm)
                        user_scope.add(nm)

    def visit_Module(self, node: ast.Module):
        self._precollect_scope_defs(node.body, self.scopes[-1], self.user_defined_stack[-1])
        self.generic_visit(node)

    def visit_Import(self, node: ast.Import):
        for alias in node.names:
            nm = alias.asname or alias.name.split(".")[0]
            self.scopes[-1].add(nm)
            self.user_defined_stack[-1].add(nm)

    def visit_ImportFrom(self, node: ast.ImportFrom):
        for alias in node.names:
            nm = alias.asname or alias.name
            if nm != "*":
                self.scopes[-1].add(nm)
                self.user_defined_stack[-1].add(nm)

    def visit_FunctionDef(self, node: ast.FunctionDef):
        self.scopes[-1].add(node.name)
        self.user_defined_stack[-1].add(node.name)
        for d in node.decorator_list:
            self.visit(d)
        for d in node.args.defaults:
            self.visit(d)

        fn_scope = set()
        fn_user = set()
        for arg in node.args.posonlyargs + node.args.args + node.args.kwonlyargs:
            fn_scope.add(arg.arg)
            fn_user.add(arg.arg)
        if node.args.vararg:
            fn_scope.add(node.args.vararg.arg)
            fn_user.add(node.args.vararg.arg)
        if node.args.kwarg:
            fn_scope.add(node.args.kwarg.arg)
            fn_user.add(node.args.kwarg.arg)

        # Thu thập biến gán trong thân hàm để tránh báo giả với global/local dùng sau
        for sub in ast.walk(ast.Module(body=node.body, type_ignores=[])):
            if isinstance(sub, (ast.Global, ast.Nonlocal)):
                for nm in sub.names:
                    fn_scope.add(nm)
        self._precollect_scope_defs(node.body, fn_scope, fn_user)

        self.scopes.append(fn_scope)
        self.user_defined_stack.append(fn_user)
        for stmt in node.body:
            self.visit(stmt)
        self.scopes.pop()
        self.user_defined_stack.pop()

    def visit_Lambda(self, node: ast.Lambda):
        for d in node.args.defaults:
            self.visit(d)
        lam_scope = {a.arg for a in (node.args.posonlyargs + node.args.args + node.args.kwonlyargs)}
        self.scopes.append(lam_scope)
        self.visit(node.body)
        self.scopes.pop()

    def _visit_comprehension(self, generators, elts):
        comp_scope = set()
        self.scopes.append(comp_scope)
        for gen in generators:
            self.visit(gen.iter)
            names = set()
            _collect_target_names(gen.target, names)
            comp_scope |= names
            for cond in gen.ifs:
                self.visit(cond)
        for e in elts:
            self.visit(e)
        self.scopes.pop()

    def visit_ListComp(self, node: ast.ListComp):
        self._visit_comprehension(node.generators, [node.elt])

    def visit_SetComp(self, node: ast.SetComp):
        self._visit_comprehension(node.generators, [node.elt])

    def visit_GeneratorExp(self, node: ast.GeneratorExp):
        self._visit_comprehension(node.generators, [node.elt])

    def visit_DictComp(self, node: ast.DictComp):
        self._visit_comprehension(node.generators, [node.key, node.value])

    def visit_Assign(self, node: ast.Assign):
        self.visit(node.value)
        names = set()
        for t in node.targets:
            if isinstance(t, (ast.Subscript, ast.Attribute)):
                self.visit(t)
            else:
                _collect_target_names(t, names)
        for nm in names:
            self._register_name(nm, node.lineno, node.col_offset + 1)

    def visit_AnnAssign(self, node: ast.AnnAssign):
        if node.value:
            self.visit(node.value)
        if isinstance(node.target, ast.Name):
            self._register_name(node.target.id, node.lineno, node.col_offset + 1)

    def visit_AugAssign(self, node: ast.AugAssign):
        self.visit(node.target)
        self.visit(node.value)

    def visit_For(self, node: ast.For):
        self.visit(node.iter)
        names = set()
        _collect_target_names(node.target, names)
        for nm in names:
            self._register_name(nm, node.lineno, node.col_offset + 1)
        for st in node.body:
            self.visit(st)
        for st in node.orelse:
            self.visit(st)

    def visit_With(self, node: ast.With):
        for item in node.items:
            self.visit(item.context_expr)
            if item.optional_vars:
                names = set()
                _collect_target_names(item.optional_vars, names)
                for nm in names:
                    self._register_name(nm, node.lineno, node.col_offset + 1)
        for st in node.body:
            self.visit(st)

    def visit_ExceptHandler(self, node: ast.ExceptHandler):
        if node.type:
            self.visit(node.type)
        if node.name:
            self.scopes[-1].add(node.name)
        for st in node.body:
            self.visit(st)

    def visit_Name(self, node: ast.Name):
        if isinstance(node.ctx, ast.Load):
            known = self._all_known()
            if node.id not in known:
                suggestion = _PY_COMMON_TYPOS.get(node.id.lower())
                if not suggestion:
                    candidates = difflib.get_close_matches(node.id, list(known), n=1, cutoff=0.72)
                    suggestion = candidates[0] if candidates else ""
                hint = f"Có phải em muốn viết '{suggestion}'?" if suggestion else f"Hãy gán giá trị cho '{node.id}' trước khi sử dụng."
                self._add_diag(
                    node.lineno,
                    node.col_offset + 1,
                    "error",
                    f"Biến hoặc hàm '{node.id}' chưa được định nghĩa (NameError).",
                    hint,
                )


def _analyze_python_code(code: str, input_data: str = "") -> Dict[str, Any]:
    diagnostics: List[Dict[str, Any]] = []
    lines = code.splitlines()

    for idx, ln in enumerate(lines, start=1):
        if any(ch in ln for ch in ("“", "”", "‘", "’")):
            diagnostics.append({
                "line": idx,
                "col": 1,
                "severity": "error",
                "message": "Phát hiện dấu nháy cong (copy từ Word/web) gây lỗi cú pháp.",
                "fix_hint": "Đổi dấu “ ” ‘ ’ thành dấu nháy thẳng \" hoặc '.",
            })
        if "\u00a0" in ln:
            diagnostics.append({
                "line": idx,
                "col": 1,
                "severity": "error",
                "message": "Phát hiện ký tự khoảng trắng ẩn (non-breaking space).",
                "fix_hint": "Thay bằng dấu cách thông thường.",
            })

    try:
        tree = ast.parse(code)
    except SyntaxError as se:
        err_line = se.lineno or 1
        err_col = se.offset or 1
        err_text = f'File "main.py", line {err_line}\n{type(se).__name__}: {se.msg}'
        hint, _ = _translate_python_error(err_text, code, input_data)
        diagnostics.append({
            "line": err_line,
            "col": err_col,
            "severity": "error",
            "message": f"{type(se).__name__}: {se.msg}",
            "fix_hint": hint,
        })
        return {"valid": False, "diagnostics": diagnostics}

    checker = _PythonScopeChecker(declared_init=set())
    checker.visit(tree)
    diagnostics.extend(checker.diagnostics)

    if _code_has_input_call(code) and not input_data.strip():
        diagnostics.append({
            "line": 1,
            "col": 1,
            "severity": "warning",
            "message": "Code có gọi hàm input() nhưng ô Dữ liệu đầu vào (Stdin) đang trống.",
            "fix_hint": "Nhập dữ liệu đầu vào vào ô Stdin bên dưới trước khi bấm Chạy thử hoặc Debug.",
        })

    has_error = any(d["severity"] == "error" for d in diagnostics)
    return {"valid": not has_error, "diagnostics": diagnostics}


@lab_router.post("/python/check")
def lab_python_check(req: PythonCheckRequest, current_user: Optional[dict] = Depends(get_optional_user)):
    _require_lab_user(current_user)
    return _analyze_python_code(req.code, req.input_data)


def _split_code_and_comment(line: str) -> Tuple[str, str]:
    in_s = False
    in_d = False
    escaped = False
    for i, ch in enumerate(line):
        if escaped:
            escaped = False
            continue
        if ch == "\\" and (in_s or in_d):
            escaped = True
            continue
        if ch == "'" and not in_d:
            in_s = not in_s
        elif ch == '"' and not in_s:
            in_d = not in_d
        elif ch == "#" and not in_s and not in_d:
            return line[:i], line[i:]
    return line, ""


def _fix_single_assign_in_condition(cond: str) -> Tuple[str, bool]:
    """Đổi dấu '=' đơn lẻ thành '==' trong điều kiện if/elif/while (tránh ==, !=, <=, >=, :=)."""
    out = []
    in_s = False
    in_d = False
    escaped = False
    changed = False
    n = len(cond)
    i = 0
    while i < n:
        ch = cond[i]
        if escaped:
            out.append(ch)
            escaped = False
            i += 1
            continue
        if ch == "\\" and (in_s or in_d):
            out.append(ch)
            escaped = True
            i += 1
            continue
        if ch == "'" and not in_d:
            in_s = not in_s
            out.append(ch)
        elif ch == '"' and not in_s:
            in_d = not in_d
            out.append(ch)
        elif ch == "=" and not in_s and not in_d:
            prev_c = cond[i - 1] if i > 0 else ""
            next_c = cond[i + 1] if i + 1 < n else ""
            if prev_c in ("=", "!", "<", ">", ":") or next_c == "=":
                out.append(ch)
            else:
                out.append("==")
                changed = True
        else:
            out.append(ch)
        i += 1
    return "".join(out), changed


def _fix_missing_brackets_on_line(code_part: str) -> Tuple[str, bool]:
    pairs = {"(": ")", "[": "]", "{": "}"}
    closing = {")": "(", "]": "[", "}": "{"}
    stack = []
    in_s = False
    in_d = False
    escaped = False
    for ch in code_part:
        if escaped:
            escaped = False
            continue
        if ch == "\\" and (in_s or in_d):
            escaped = True
            continue
        if ch == "'" and not in_d:
            in_s = not in_s
        elif ch == '"' and not in_s:
            in_d = not in_d
        elif not in_s and not in_d:
            if ch in pairs:
                stack.append(pairs[ch])
            elif ch in closing and stack and stack[-1] == ch:
                stack.pop()
    suffix = ""
    if in_s:
        suffix += "'"
    if in_d:
        suffix += '"'
    if stack:
        suffix += "".join(reversed(stack))
    if suffix:
        return code_part + suffix, True
    return code_part, False


def _replace_python_tokens(code: str, replacements: Dict[str, str]) -> Tuple[str, List[str]]:
    if not replacements:
        return code, []
    applied = []
    try:
        tokens = list(tokenize.generate_tokens(io.StringIO(code).readline))
    except tokenize.TokenError:
        return code, []

    lines = code.splitlines(keepends=True)
    edits_by_line: Dict[int, List[Tuple[int, int, str, str]]] = {}
    for tok in tokens:
        if tok.type == tokenize.NAME and tok.string in replacements:
            ln = tok.start[0]
            edits_by_line.setdefault(ln, []).append((tok.start[1], tok.end[1], tok.string, replacements[tok.string]))

    for ln, items in sorted(edits_by_line.items()):
        line_str = lines[ln - 1]
        for start_c, end_c, old_name, new_name in sorted(items, key=lambda x: x[0], reverse=True):
            line_str = line_str[:start_c] + new_name + line_str[end_c:]
            applied.append(f"Dòng {ln}: Sửa tên '{old_name}' thành '{new_name}'.")
        lines[ln - 1] = line_str

    return "".join(lines), applied


@lab_router.post("/python/autofix")
def lab_python_autofix(req: PythonAutoFixRequest, current_user: Optional[dict] = Depends(get_optional_user)):
    _require_lab_user(current_user)
    original = req.code
    code = original
    changes: List[str] = []

    # 1. Chuẩn hóa ký tự Word & Tab
    if any(ch in code for ch in ("“", "”", "‘", "’", "\u00a0")):
        code = (
            code.replace("“", '"')
            .replace("”", '"')
            .replace("‘", "'")
            .replace("’", "'")
            .replace("\u00a0", " ")
        )
        changes.append("Chuẩn hóa dấu nháy cong/khoảng trắng ẩn về ký tự chuẩn ASCII.")

    raw_lines = code.splitlines()
    fixed_lines: List[str] = []
    block_kw_re = re.compile(r"^(\s*)(if|elif|for|while|def|class|with|except)\b(.+)$")
    simple_block_re = re.compile(r"^(\s*)(else|try|finally)\s*$")
    py2_print_re = re.compile(r"^(\s*)print\s+(?!\()(.+)$")

    for idx, line in enumerate(raw_lines, start=1):
        # Đổi tab đầu dòng thành 4 dấu cách
        m_ws = re.match(r"^([ \t]+)(.*)$", line)
        if m_ws and "\t" in m_ws.group(1):
            new_ws = m_ws.group(1).replace("\t", "    ")
            line = new_ws + m_ws.group(2)
            changes.append(f"Dòng {idx}: Đổi ký tự Tab đầu dòng thành 4 dấu cách.")

        code_part, comment_part = _split_code_and_comment(line)
        stripped_r = code_part.rstrip()
        trailing_ws = code_part[len(stripped_r):]

        # Python 2 print -> print(...)
        m_p2 = py2_print_re.match(stripped_r)
        if m_p2 and not stripped_r.rstrip().endswith(":"):
            stripped_r = f"{m_p2.group(1)}print({m_p2.group(2).strip()})"
            changes.append(f"Dòng {idx}: Chuyển cú pháp print cũ sang print(...).")

        # Sửa '=' thành '==' trong if/elif/while
        m_cond = re.match(r"^(\s*(?:if|elif|while)\b)(.+?)(:?)\s*$", stripped_r)
        if m_cond:
            fixed_cond, cond_changed = _fix_single_assign_in_condition(m_cond.group(2))
            if cond_changed:
                stripped_r = f"{m_cond.group(1)}{fixed_cond}{m_cond.group(3)}"
                changes.append(f"Dòng {idx}: Đổi phép gán '=' thành phép so sánh '==' trong điều kiện.")

        # Thêm ':' thiếu ở else/try/finally hoặc if/elif/for/while/def/class
        if simple_block_re.match(stripped_r):
            stripped_r = stripped_r + ":"
            changes.append(f"Dòng {idx}: Bổ sung dấu hai chấm (:) bị thiếu.")
        else:
            m_blk = block_kw_re.match(stripped_r)
            if m_blk and not stripped_r.endswith((":", "\\", "(", "[", "{", ",")):
                # Chỉ thêm ':' khi dấu ngoặc trên dòng đã cân bằng
                _, has_unclosed = _fix_missing_brackets_on_line(stripped_r)
                if not has_unclosed:
                    stripped_r = stripped_r + ":"
                    changes.append(f"Dòng {idx}: Bổ sung dấu hai chấm (:) cuối câu lệnh '{m_blk.group(2)}'.")

        fixed_lines.append(stripped_r + trailing_ws + comment_part)

    code = "\n".join(fixed_lines)

    # 2. Vòng lặp sửa SyntaxError (thiếu ngoặc / thụt lề sai) tối đa 10 lượt
    for _ in range(10):
        try:
            ast.parse(code)
            break
        except IndentationError as ie:
            ln = ie.lineno or 1
            cur_lines = code.splitlines()
            if 1 <= ln <= len(cur_lines):
                prev_indent = 0
                prev_has_colon = False
                for j in range(ln - 2, -1, -1):
                    t = cur_lines[j].strip()
                    if t and not t.startswith("#"):
                        prev_indent = len(cur_lines[j]) - len(cur_lines[j].lstrip(" "))
                        c_part, _ = _split_code_and_comment(cur_lines[j])
                        prev_has_colon = c_part.rstrip().endswith(":")
                        break
                target_indent = prev_indent + 4 if prev_has_colon else prev_indent
                cur_content = cur_lines[ln - 1].lstrip(" \t")
                cur_lines[ln - 1] = (" " * target_indent) + cur_content
                code = "\n".join(cur_lines)
                changes.append(f"Dòng {ln}: Căn chỉnh lại thụt lề thành {target_indent} dấu cách.")
                continue
            break
        except SyntaxError as se:
            ln = se.lineno or 1
            cur_lines = code.splitlines()
            if 1 <= ln <= len(cur_lines):
                c_part, cmt = _split_code_and_comment(cur_lines[ln - 1])
                fixed_part, did_fix = _fix_missing_brackets_on_line(c_part.rstrip())
                if did_fix:
                    cur_lines[ln - 1] = fixed_part + cmt
                    code = "\n".join(cur_lines)
                    changes.append(f"Dòng {ln}: Tự động đóng ngoặc hoặc dấu nháy còn thiếu.")
                    continue
            break

    # 3. Sửa tên hàm/biến gõ sai chính tả rõ ràng nếu AST đã hợp lệ
    check_res = _analyze_python_code(code)
    replacements: Dict[str, str] = {}
    for diag in check_res["diagnostics"]:
        if diag["severity"] == "error" and "chưa được định nghĩa (NameError)" in diag["message"]:
            m_name = re.search(r"'([^']+)'", diag["message"])
            if not m_name:
                continue
            bad_name = m_name.group(1)
            if bad_name.lower() in _PY_COMMON_TYPOS:
                replacements[bad_name] = _PY_COMMON_TYPOS[bad_name.lower()]
            else:
                m_sug = re.search(r"muốn viết '([^']+)'", diag.get("fix_hint", ""))
                if m_sug:
                    replacements[bad_name] = m_sug.group(1)

    if replacements:
        new_code, tok_changes = _replace_python_tokens(code, replacements)
        if tok_changes:
            try:
                ast.parse(new_code)
                code = new_code
                changes.extend(tok_changes)
            except SyntaxError:
                pass

    final_check = _analyze_python_code(code)
    return {
        "fixed_code": code,
        "changed": code != original,
        "changes": changes,
        "diagnostics": final_check["diagnostics"],
        "valid": final_check["valid"],
    }


# ============================================================================
# 2. HTML & CSS STUDIO (CHECK & AUTOFIX)
# ============================================================================

_HTML_VOID_TAGS = {
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "param", "source", "track", "wbr"
}

_HTML_TAG_TYPOS = {
    "from": "form",
    "intput": "input",
    "inpt": "input",
    "tabel": "table",
    "tabke": "table",
    "lable": "label",
    "imge": "img",
    "titile": "title",
    "hed": "head",
    "bdy": "body",
    "buton": "button",
    "buttom": "button",
    "selct": "select",
    "opton": "option",
    "textara": "textarea",
    "stlye": "style",
    "scirpt": "script",
}

_HTML_ATTR_TYPOS = {
    "herf": "href",
    "hre": "href",
    "scr": "src",
    "srec": "src",
    "clss": "class",
    "calss": "class",
    "styl": "style",
    "tpye": "type",
    "valeu": "value",
    "placehoder": "placeholder",
}

_CSS_PROP_TYPOS = {
    "colr": "color",
    "clor": "color",
    "backgroud": "background",
    "backgound": "background",
    "backgroud-color": "background-color",
    "backgound-color": "background-color",
    "background-clor": "background-color",
    "widht": "width",
    "wdith": "width",
    "heigth": "height",
    "hieght": "height",
    "font-szie": "font-size",
    "font-sie": "font-size",
    "font-weigt": "font-weight",
    "margni": "margin",
    "magin": "margin",
    "pading": "padding",
    "paddng": "padding",
    "text-aling": "text-align",
    "text-algin": "text-align",
    "bordre": "border",
    "boader": "border",
    "borer-radius": "border-radius",
    "border-raduis": "border-radius",
    "dislay": "display",
    "dispaly": "display",
    "positon": "position",
    "postion": "position",
    "jusitfy-content": "justify-content",
    "algin-items": "align-items",
}


def _offset_to_line(text: str, pos: int) -> int:
    return text.count("\n", 0, pos) + 1


def _check_css_block(css_text: str, file_label: str, line_offset: int = 0) -> List[Dict[str, Any]]:
    diags: List[Dict[str, Any]] = []
    if not css_text.strip():
        return diags

    # Bỏ comment /* ... */ giữ nguyên số dòng
    cleaned = re.sub(r"/\*[\s\S]*?\*/", lambda m: "\n" * m.group(0).count("\n"), css_text)
    brace_depth = 0
    lines = cleaned.splitlines()

    for idx, line in enumerate(lines, start=1):
        real_line = idx + line_offset
        if any(ch in line for ch in ("“", "”", "‘", "’")):
            diags.append({
                "file": file_label,
                "line": real_line,
                "severity": "error",
                "message": "Dấu nháy cong (Word) trong CSS.",
                "fix_hint": "Thay bằng dấu nháy thẳng \" hoặc '.",
            })

        stripped = line.strip()
        if brace_depth > 0 and stripped and not stripped.startswith(("}", "@", "/*")):
            if "{" not in stripped and ":" not in stripped:
                diags.append({
                    "file": file_label,
                    "line": real_line,
                    "severity": "error",
                    "message": f"Khai báo CSS '{stripped}' thiếu dấu hai chấm (:).",
                    "fix_hint": "Cú pháp chuẩn là: thuoc-tinh: gia-tri;",
                })
            elif ":" in stripped:
                prop_name = stripped.split(":", 1)[0].strip().lower()
                if prop_name in _CSS_PROP_TYPOS:
                    diags.append({
                        "file": file_label,
                        "line": real_line,
                        "severity": "error",
                        "message": f"Thuộc tính CSS '{prop_name}' bị viết sai chính tả.",
                        "fix_hint": f"Đổi thành '{_CSS_PROP_TYPOS[prop_name]}'.",
                    })
                if not stripped.endswith((";", "{", "}", ",")):
                    # Kiểm tra xem dòng tiếp theo không phải } hoặc giá trị nối tiếp
                    next_nonempty = ""
                    for j in range(idx, len(lines)):
                        t = lines[j].strip()
                        if t:
                            next_nonempty = t
                            break
                    if next_nonempty and not next_nonempty.startswith("}") and ":" in next_nonempty:
                        diags.append({
                            "file": file_label,
                            "line": real_line,
                            "severity": "error",
                            "message": "Thiếu dấu chấm phẩy (;) ở cuối dòng khai báo CSS.",
                            "fix_hint": "Thêm dấu ';' vào cuối dòng.",
                        })

        brace_depth += line.count("{") - line.count("}")
        if brace_depth < 0:
            diags.append({
                "file": file_label,
                "line": real_line,
                "severity": "error",
                "message": "Thừa dấu đóng ngoặc nhọn '}' trong CSS.",
                "fix_hint": "Xóa dấu '}' thừa.",
            })
            brace_depth = 0

    if brace_depth > 0:
        diags.append({
            "file": file_label,
            "line": len(lines) + line_offset,
            "severity": "error",
            "message": f"Còn {brace_depth} khối CSS mở '{{' chưa được đóng bằng '}}'.",
            "fix_hint": "Thêm '}' vào cuối quy tắc CSS.",
        })

    return diags


def _analyze_html_bundle(html: str, css: str = "", js: str = "") -> Dict[str, Any]:
    diags: List[Dict[str, Any]] = []
    lines = html.splitlines()

    for idx, ln in enumerate(lines, start=1):
        if any(ch in ln for ch in ("“", "”", "‘", "’")):
            diags.append({
                "file": "index.html",
                "line": idx,
                "severity": "error",
                "message": "Phát hiện dấu nháy cong (copy từ Word) trong HTML.",
                "fix_hint": "Thay bằng dấu nháy thẳng \".",
            })

    # Kiểm tra các khối <style>...</style> bên trong HTML
    for m_style in re.finditer(r"<style\b[^>]*>([\s\S]*?)</style>", html, flags=re.IGNORECASE):
        start_line = _offset_to_line(html, m_style.start(1)) - 1
        diags.extend(_check_css_block(m_style.group(1), "index.html (<style>)", line_offset=start_line))

    # Thay comment, nội dung script và style bằng dòng trống tương ứng để giữ nguyên số dòng
    def _mask_keep_lines(match: re.Match) -> str:
        return "\n" * match.group(0).count("\n")

    masked_html = re.sub(r"<!--[\s\S]*?-->", _mask_keep_lines, html)
    masked_html = re.sub(
        r"(<script\b[^>]*>)([\s\S]*?)(</script>)",
        lambda m: m.group(1) + ("\n" * m.group(2).count("\n")) + m.group(3),
        masked_html,
        flags=re.IGNORECASE,
    )
    masked_html = re.sub(
        r"(<style\b[^>]*>)([\s\S]*?)(</style>)",
        lambda m: m.group(1) + ("\n" * m.group(2).count("\n")) + m.group(3),
        masked_html,
        flags=re.IGNORECASE,
    )

    tag_stack: List[Tuple[str, int]] = []
    tag_re = re.compile(r"<(/?)([a-zA-Z][a-zA-Z0-9-]*)([^<>]*?)(\s*/?)>")

    for m in tag_re.finditer(masked_html):
        is_close = m.group(1) == "/"
        tag_name = m.group(2).lower()
        attrs = m.group(3) or ""
        self_close = m.group(4).strip() == "/"
        line_no = _offset_to_line(masked_html, m.start())

        if tag_name in _HTML_TAG_TYPOS:
            diags.append({
                "file": "index.html",
                "line": line_no,
                "severity": "error",
                "message": f"Tên thẻ <{tag_name}> bị gõ sai chính tả.",
                "fix_hint": f"Sửa thành <{_HTML_TAG_TYPOS[tag_name]}>.",
            })

        if not is_close:
            for bad_attr, good_attr in _HTML_ATTR_TYPOS.items():
                if re.search(rf"\b{bad_attr}\s*=", attrs, flags=re.IGNORECASE):
                    diags.append({
                        "file": "index.html",
                        "line": line_no,
                        "severity": "error",
                        "message": f"Thuộc tính '{bad_attr}=' trong thẻ <{tag_name}> bị gõ sai.",
                        "fix_hint": f"Sửa thành '{good_attr}='.",
                    })
            if tag_name == "img" and not re.search(r"\b(src|scr)\s*=", attrs, flags=re.IGNORECASE):
                diags.append({
                    "file": "index.html",
                    "line": line_no,
                    "severity": "warning",
                    "message": "Thẻ <img> chưa có thuộc tính src=\"...\".",
                    "fix_hint": "Thêm src=\"đường_dẫn_ảnh\" để ảnh hiển thị.",
                })

            if not self_close and tag_name not in _HTML_VOID_TAGS:
                tag_stack.append((tag_name, line_no))
        else:
            if tag_name in _HTML_VOID_TAGS:
                continue
            if not tag_stack:
                diags.append({
                    "file": "index.html",
                    "line": line_no,
                    "severity": "error",
                    "message": f"Thẻ đóng </{tag_name}> bị thừa (không có thẻ mở tương ứng).",
                    "fix_hint": f"Xóa thẻ </{tag_name}> hoặc bổ sung thẻ mở <{tag_name}>.",
                })
            elif tag_stack[-1][0] == tag_name:
                tag_stack.pop()
            else:
                # Kiểm tra xem thẻ đóng này có khớp với thẻ sâu hơn trong stack không
                match_idx = None
                for k in range(len(tag_stack) - 1, -1, -1):
                    if tag_stack[k][0] == tag_name:
                        match_idx = k
                        break
                if match_idx is not None:
                    while len(tag_stack) - 1 > match_idx:
                        unclosed_tag, open_line = tag_stack.pop()
                        diags.append({
                            "file": "index.html",
                            "line": open_line,
                            "severity": "error",
                            "message": f"Thẻ <{unclosed_tag}> (mở ở dòng {open_line}) chưa được đóng trước </{tag_name}> ở dòng {line_no}.",
                            "fix_hint": f"Thêm thẻ đóng </{unclosed_tag}> trước </{tag_name}>.",
                        })
                    tag_stack.pop()
                else:
                    diags.append({
                        "file": "index.html",
                        "line": line_no,
                        "severity": "error",
                        "message": f"Thẻ đóng </{tag_name}> không khớp với thẻ mở <{tag_stack[-1][0]}> (dòng {tag_stack[-1][1]}).",
                        "fix_hint": f"Đổi thành </{tag_stack[-1][0]}> hoặc xóa thẻ đóng thừa.",
                    })

    for unclosed_tag, open_line in reversed(tag_stack):
        diags.append({
            "file": "index.html",
            "line": open_line,
            "severity": "error",
            "message": f"Thẻ <{unclosed_tag}> mở ở dòng {open_line} chưa có thẻ đóng </{unclosed_tag}>.",
            "fix_hint": f"Thêm </{unclosed_tag}> vào vị trí đóng phù hợp.",
        })

    diags.extend(_check_css_block(css, "style.css"))
    has_error = any(d["severity"] == "error" for d in diags)
    return {"valid": not has_error, "diagnostics": diags}


def _autofix_css_text(css_text: str, label: str, changes: List[str]) -> str:
    if not css_text:
        return css_text
    text = css_text.replace("“", '"').replace("”", '"').replace("‘", "'").replace("’", "'")
    lines = text.splitlines()
    brace_depth = 0
    out_lines: List[str] = []

    for idx, line in enumerate(lines, start=1):
        stripped = line.strip()
        if brace_depth > 0 and stripped and not stripped.startswith(("}", "@", "/*")):
            if ":" in stripped:
                prop_raw, rest = line.split(":", 1)
                prop_clean = prop_raw.strip().lower()
                if prop_clean in _CSS_PROP_TYPOS:
                    good_prop = _CSS_PROP_TYPOS[prop_clean]
                    indent = prop_raw[:len(prop_raw) - len(prop_raw.lstrip())]
                    line = f"{indent}{good_prop}:{rest}"
                    changes.append(f"[{label}] Dòng {idx}: Sửa thuộc tính '{prop_clean}' thành '{good_prop}'.")
                stripped_after = line.strip()
                if not stripped_after.endswith((";", "{", "}", ",", "*/")):
                    next_nonempty = ""
                    for j in range(idx, len(lines)):
                        t = lines[j].strip()
                        if t:
                            next_nonempty = t
                            break
                    if not next_nonempty or ":" in next_nonempty or next_nonempty.startswith("}"):
                        line = line.rstrip() + ";"
                        changes.append(f"[{label}] Dòng {idx}: Bổ sung dấu ';' cuối dòng.")

        brace_depth += line.count("{") - line.count("}")
        if brace_depth < 0:
            # Gỡ dấu } thừa
            line = line.replace("}", "", 1)
            brace_depth = 0
            changes.append(f"[{label}] Dòng {idx}: Xóa dấu '}}' bị thừa.")
        out_lines.append(line)

    if brace_depth > 0:
        for _ in range(brace_depth):
            out_lines.append("}")
        changes.append(f"[{label}] Tự động thêm {brace_depth} dấu '}}' đóng khối CSS.")

    return "\n".join(out_lines)


def _autofix_html_text(html: str, changes: List[str]) -> str:
    text = html
    if any(ch in text for ch in ("“", "”", "‘", "’")):
        text = text.replace("“", '"').replace("”", '"').replace("‘", "'").replace("’", "'")
        changes.append("[index.html] Chuẩn hóa dấu nháy cong thành dấu nháy chuẩn.")

    # Sửa các khối <style>...</style> nội tuyến
    def _fix_inline_style(m: re.Match) -> str:
        inner = _autofix_css_text(m.group(2), "index.html <style>", changes)
        return m.group(1) + inner + m.group(3)

    text = re.sub(r"(<style\b[^>]*>)([\s\S]*?)(</style>)", _fix_inline_style, text, flags=re.IGNORECASE)

    # Sửa sai chính tả tên thẻ và thuộc tính HTML
    for bad_tag, good_tag in _HTML_TAG_TYPOS.items():
        new_text = re.sub(rf"<(/?)\b{bad_tag}\b", rf"<\1{good_tag}", text, flags=re.IGNORECASE)
        if new_text != text:
            changes.append(f"[index.html] Đổi thẻ <{bad_tag}> thành <{good_tag}>.")
            text = new_text

    for bad_attr, good_attr in _HTML_ATTR_TYPOS.items():
        new_text = re.sub(rf"\b{bad_attr}(\s*=)", rf"{good_attr}\1", text, flags=re.IGNORECASE)
        if new_text != text:
            changes.append(f"[index.html] Đổi thuộc tính '{bad_attr}=' thành '{good_attr}='.")
            text = new_text

    # Tự động đóng thẻ còn thiếu / bỏ thẻ đóng mồ côi (bỏ qua vùng comment, script, style)
    protected: List[Tuple[int, int]] = []
    for pat in (r"<!--[\s\S]*?-->", r"<script\b[^>]*>[\s\S]*?</script>", r"<style\b[^>]*>[\s\S]*?</style>"):
        for pm in re.finditer(pat, text, flags=re.IGNORECASE):
            protected.append((pm.start(), pm.end()))

    def _in_protected(pos: int) -> bool:
        return any(s <= pos < e for s, e in protected)

    tag_re = re.compile(r"<(/?)([a-zA-Z][a-zA-Z0-9-]*)([^<>]*?)(\s*/?)>")
    stack: List[str] = []
    out_parts: List[str] = []
    last_idx = 0

    for m in tag_re.finditer(text):
        if _in_protected(m.start()):
            continue
        out_parts.append(text[last_idx:m.start()])
        last_idx = m.end()

        is_close = m.group(1) == "/"
        tag_name = m.group(2).lower()
        self_close = m.group(4).strip() == "/"

        if not is_close:
            out_parts.append(m.group(0))
            if not self_close and tag_name not in _HTML_VOID_TAGS:
                stack.append(tag_name)
        else:
            if tag_name in _HTML_VOID_TAGS:
                changes.append(f"[index.html] Gỡ thẻ đóng </{tag_name}> không hợp lệ cho thẻ tự đóng.")
                continue
            if not stack:
                changes.append(f"[index.html] Gỡ thẻ đóng thừa </{tag_name}>.")
                continue
            if stack[-1] == tag_name:
                stack.pop()
                out_parts.append(m.group(0))
            elif tag_name in stack:
                while stack and stack[-1] != tag_name:
                    missing = stack.pop()
                    out_parts.append(f"</{missing}>")
                    changes.append(f"[index.html] Tự động chèn thẻ đóng </{missing}> trước </{tag_name}>.")
                if stack and stack[-1] == tag_name:
                    stack.pop()
                out_parts.append(m.group(0))
            else:
                changes.append(f"[index.html] Gỡ thẻ đóng sai vị trí </{tag_name}>.")

    out_parts.append(text[last_idx:])
    result_html = "".join(out_parts)

    if stack:
        closing_tail = ""
        while stack:
            t = stack.pop()
            closing_tail += f"</{t}>"
            changes.append(f"[index.html] Tự động thêm thẻ đóng </{t}> ở cuối tài liệu.")
        if re.search(r"</body>", result_html, flags=re.IGNORECASE):
            result_html = re.sub(r"</body>", closing_tail + "\n</body>", result_html, count=1, flags=re.IGNORECASE)
        else:
            result_html = result_html.rstrip() + "\n" + closing_tail

    return result_html


@lab_router.post("/html/check")
def lab_html_check(req: HtmlCheckRequest, current_user: Optional[dict] = Depends(get_optional_user)):
    _require_lab_user(current_user)
    return _analyze_html_bundle(req.html, req.css, req.js)


@lab_router.post("/html/autofix")
def lab_html_autofix(req: HtmlCheckRequest, current_user: Optional[dict] = Depends(get_optional_user)):
    _require_lab_user(current_user)
    changes: List[str] = []
    fixed_css = _autofix_css_text(req.css, "style.css", changes)
    fixed_html = _autofix_html_text(req.html, changes)
    fixed_js = req.js.replace("“", '"').replace("”", '"').replace("‘", "'").replace("’", "'")
    if fixed_js != req.js:
        changes.append("[script.js] Chuẩn hóa dấu nháy cong thành dấu nháy chuẩn.")

    check_after = _analyze_html_bundle(fixed_html, fixed_css, fixed_js)
    return {
        "html": fixed_html,
        "css": fixed_css,
        "js": fixed_js,
        "changed": (fixed_html != req.html or fixed_css != req.css or fixed_js != req.js),
        "changes": changes,
        "diagnostics": check_after["diagnostics"],
        "valid": check_after["valid"],
    }


# ============================================================================
# 3. SQL WORKBENCH (ISOLATED SQLITE PER USER, BUILDER, DATA GRID, CHECK/FIX)
# ============================================================================

_SQL_LAB_DIR = os.path.join(tempfile.gettempdir(), "onhsg_sql_labs")

_ALLOWED_PRAGMAS = {
    "foreign_keys", "table_info", "table_xinfo", "index_list", "index_info", "foreign_key_list"
}

_ALLOWED_SQLITE_ACTIONS = {
    sqlite3.SQLITE_SELECT,
    sqlite3.SQLITE_READ,
    sqlite3.SQLITE_INSERT,
    sqlite3.SQLITE_UPDATE,
    sqlite3.SQLITE_DELETE,
    sqlite3.SQLITE_CREATE_TABLE,
    sqlite3.SQLITE_CREATE_INDEX,
    sqlite3.SQLITE_CREATE_VIEW,
    sqlite3.SQLITE_CREATE_TEMP_TABLE,
    sqlite3.SQLITE_CREATE_TEMP_INDEX,
    sqlite3.SQLITE_CREATE_TEMP_VIEW,
    sqlite3.SQLITE_DROP_TABLE,
    sqlite3.SQLITE_DROP_INDEX,
    sqlite3.SQLITE_DROP_VIEW,
    sqlite3.SQLITE_DROP_TEMP_TABLE,
    sqlite3.SQLITE_DROP_TEMP_INDEX,
    sqlite3.SQLITE_DROP_TEMP_VIEW,
    sqlite3.SQLITE_ALTER_TABLE,
    sqlite3.SQLITE_TRANSACTION,
    sqlite3.SQLITE_SAVEPOINT,
    sqlite3.SQLITE_FUNCTION,
    getattr(sqlite3, "SQLITE_RECURSIVE", 33),
}


def _safe_sql_authorizer(action, arg1, arg2, db_name, trigger_name):
    if action in _ALLOWED_SQLITE_ACTIONS:
        return sqlite3.SQLITE_OK
    if action == sqlite3.SQLITE_PRAGMA:
        if arg1 and arg1.lower() in _ALLOWED_PRAGMAS:
            return sqlite3.SQLITE_OK
        return sqlite3.SQLITE_DENY
    return sqlite3.SQLITE_DENY


def _get_sql_lab_db_path(user_id: int) -> str:
    os.makedirs(_SQL_LAB_DIR, exist_ok=True)
    return os.path.join(_SQL_LAB_DIR, f"lab_u_{int(user_id)}.db")


def _open_lab_sqlite(user_id: int) -> sqlite3.Connection:
    db_path = _get_sql_lab_db_path(user_id)
    conn = sqlite3.connect(db_path, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.set_authorizer(_safe_sql_authorizer)
    return conn


_SQL_PRESETS: Dict[str, Dict[str, Any]] = {
    "hoc_sinh": {
        "label": "Quản lý Học sinh & Điểm thi (Chuẩn THPT)",
        "script": """
DROP TABLE IF EXISTS DIEM_THI;
DROP TABLE IF EXISTS HOC_SINH;
DROP TABLE IF EXISTS LOP;

CREATE TABLE LOP (
    MaLop TEXT PRIMARY KEY,
    TenLop TEXT NOT NULL,
    GVCN TEXT
);

CREATE TABLE HOC_SINH (
    MaHS TEXT PRIMARY KEY,
    HoTen TEXT NOT NULL,
    GioiTinh TEXT CHECK (GioiTinh IN ('Nam', 'Nữ')),
    NgaySinh DATE,
    MaLop TEXT,
    FOREIGN KEY (MaLop) REFERENCES LOP(MaLop) ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE DIEM_THI (
    MaHS TEXT PRIMARY KEY,
    Toan REAL CHECK (Toan >= 0 AND Toan <= 10),
    Van REAL CHECK (Van >= 0 AND Van <= 10),
    Tin REAL CHECK (Tin >= 0 AND Tin <= 10),
    Anh REAL CHECK (Anh >= 0 AND Anh <= 10),
    FOREIGN KEY (MaHS) REFERENCES HOC_SINH(MaHS) ON DELETE CASCADE ON UPDATE CASCADE
);

INSERT INTO LOP VALUES
('12A1', 'Lớp 12A1 - Chuyên Tin', 'Cô Nguyễn Thu Hà'),
('12A2', 'Lớp 12A2 - Tự nhiên', 'Thầy Trần Văn Minh'),
('12A3', 'Lớp 12A3 - Xã hội', 'Cô Lê Thị Lan');

INSERT INTO HOC_SINH VALUES
('HS01', 'Nguyễn Minh Anh', 'Nữ', '2008-03-14', '12A1'),
('HS02', 'Trần Quốc Bảo', 'Nam', '2008-07-22', '12A1'),
('HS03', 'Nguyễn Hoàng Long', 'Nam', '2008-01-09', '12A1'),
('HS04', 'Phạm Thảo Vy', 'Nữ', '2008-11-05', '12A1'),
('HS05', 'Lê Gia Huy', 'Nam', '2008-05-19', '12A2'),
('HS06', 'Nguyễn Ngọc Linh', 'Nữ', '2008-09-28', '12A2'),
('HS07', 'Vũ Đức Mạnh', 'Nam', '2008-12-02', '12A2'),
('HS08', 'Đỗ Khánh Huyền', 'Nữ', '2008-04-17', '12A2'),
('HS09', 'Bùi Tuấn Kiệt', 'Nam', '2008-06-30', '12A3'),
('HS10', 'Hoàng Mai Phương', 'Nữ', '2008-08-12', '12A3'),
('HS11', 'Nguyễn Hải Đăng', 'Nam', '2008-02-25', '12A3'),
('HS12', 'Trương Thanh Trúc', 'Nữ', '2008-10-10', '12A1');

INSERT INTO DIEM_THI VALUES
('HS01', 9.2, 8.5, 9.8, 9.0),
('HS02', 8.6, 7.2, 9.1, 8.0),
('HS03', 8.0, 6.8, 8.4, 7.5),
('HS04', 7.8, 8.8, 8.0, 8.5),
('HS05', 9.0, 7.0, 7.6, 8.2),
('HS06', 8.4, 8.2, 8.5, 8.8),
('HS07', 7.2, 6.5, 6.9, 7.0),
('HS08', 8.9, 8.0, 9.4, 8.6),
('HS09', 6.8, 7.8, 7.1, 7.4),
('HS10', 7.4, 9.0, 7.8, 8.9),
('HS11', 6.5, 7.5, 8.2, 7.2),
('HS12', 9.4, 8.4, 9.6, 9.2);
""",
        "sample_queries": [
            {
                "title": "JOIN 2 bảng + Lọc điểm Tin >= 8.5",
                "sql": "SELECT hs.MaHS, hs.HoTen, hs.MaLop, d.Toan, d.Tin\nFROM HOC_SINH hs\nJOIN DIEM_THI d ON hs.MaHS = d.MaHS\nWHERE d.Tin >= 8.5\nORDER BY d.Tin DESC;"
            },
            {
                "title": "Thống kê sĩ số & Điểm TB theo lớp (GROUP BY + HAVING)",
                "sql": "SELECT hs.MaLop, COUNT(*) AS SiSo, ROUND(AVG(d.Tin), 2) AS TBTin\nFROM HOC_SINH hs\nJOIN DIEM_THI d ON hs.MaHS = d.MaHS\nGROUP BY hs.MaLop\nHAVING COUNT(*) >= 4;"
            },
            {
                "title": "Tìm học sinh họ Nguyễn (LIKE)",
                "sql": "SELECT MaHS, HoTen, GioiTinh, NgaySinh, MaLop\nFROM HOC_SINH\nWHERE HoTen LIKE 'Nguyễn%'\nORDER BY NgaySinh DESC;"
            },
        ],
    },
    "thu_vien": {
        "label": "Quản lý Thư viện Trường học",
        "script": """
DROP TABLE IF EXISTS MUON_TRA;
DROP TABLE IF EXISTS BAN_DOC;
DROP TABLE IF EXISTS SACH;

CREATE TABLE SACH (
    MaSach TEXT PRIMARY KEY,
    TenSach TEXT NOT NULL,
    TacGia TEXT NOT NULL,
    NamXB INTEGER,
    SoLuong INTEGER DEFAULT 1
);

CREATE TABLE BAN_DOC (
    MaThe TEXT PRIMARY KEY,
    HoTen TEXT NOT NULL,
    Lop TEXT NOT NULL
);

CREATE TABLE MUON_TRA (
    MaPhieu INTEGER PRIMARY KEY AUTOINCREMENT,
    MaThe TEXT NOT NULL,
    MaSach TEXT NOT NULL,
    NgayMuon DATE NOT NULL,
    NgayTra DATE,
    FOREIGN KEY (MaThe) REFERENCES BAN_DOC(MaThe) ON DELETE CASCADE,
    FOREIGN KEY (MaSach) REFERENCES SACH(MaSach) ON DELETE CASCADE
);

INSERT INTO SACH VALUES
('S01', 'Giải thuật và Lập trình Python', 'Lê Minh Hoàng', 2024, 5),
('S02', 'Cơ sở dữ liệu quan hệ SQL', 'Nguyễn Văn An', 2023, 3),
('S03', 'Thiết kế Web HTML5 & CSS3', 'Trần Thị Bình', 2025, 4),
('S04', 'Trí tuệ nhân tạo căn bản', 'Phạm Quốc Hưng', 2024, 2);

INSERT INTO BAN_DOC VALUES
('BD01', 'Nguyễn Minh Anh', '12A1'),
('BD02', 'Trần Quốc Bảo', '12A1'),
('BD03', 'Lê Gia Huy', '12A2');

INSERT INTO MUON_TRA (MaThe, MaSach, NgayMuon, NgayTra) VALUES
('BD01', 'S01', '2026-10-01', '2026-10-10'),
('BD01', 'S02', '2026-10-12', NULL),
('BD02', 'S03', '2026-10-15', NULL),
('BD03', 'S01', '2026-10-18', '2026-10-25');
""",
        "sample_queries": [
            {
                "title": "Sách đang được mượn (chưa trả)",
                "sql": "SELECT mt.MaPhieu, bd.HoTen, bd.Lop, s.TenSach, mt.NgayMuon\nFROM MUON_TRA mt\nJOIN BAN_DOC bd ON mt.MaThe = bd.MaThe\nJOIN SACH s ON mt.MaSach = s.MaSach\nWHERE mt.NgayTra IS NULL;"
            },
        ],
    },
    "ban_hang": {
        "label": "Quản lý Bán hàng Cửa hàng",
        "script": """
DROP TABLE IF EXISTS HOA_DON;
DROP TABLE IF EXISTS SAN_PHAM;
DROP TABLE IF EXISTS KHACH_HANG;

CREATE TABLE KHACH_HANG (
    MaKH TEXT PRIMARY KEY,
    TenKH TEXT NOT NULL,
    SoDT TEXT
);

CREATE TABLE SAN_PHAM (
    MaSP TEXT PRIMARY KEY,
    TenSP TEXT NOT NULL,
    DonGia INTEGER NOT NULL
);

CREATE TABLE HOA_DON (
    MaHD INTEGER PRIMARY KEY AUTOINCREMENT,
    MaKH TEXT NOT NULL,
    MaSP TEXT NOT NULL,
    SoLuong INTEGER NOT NULL CHECK (SoLuong > 0),
    NgayMua DATE NOT NULL,
    FOREIGN KEY (MaKH) REFERENCES KHACH_HANG(MaKH),
    FOREIGN KEY (MaSP) REFERENCES SAN_PHAM(MaSP)
);

INSERT INTO KHACH_HANG VALUES
('KH01', 'Nguyễn Văn Hùng', '0901234567'),
('KH02', 'Trần Thị Mai', '0912345678');

INSERT INTO SAN_PHAM VALUES
('SP01', 'Bàn phím cơ', 850000),
('SP02', 'Chuột không dây', 320000),
('SP03', 'Tai nghe học trực tuyến', 450000);

INSERT INTO HOA_DON (MaKH, MaSP, SoLuong, NgayMua) VALUES
('KH01', 'SP01', 1, '2026-11-01'),
('KH01', 'SP02', 2, '2026-11-02'),
('KH02', 'SP03', 1, '2026-11-05');
""",
        "sample_queries": [
            {
                "title": "Doanh thu từng hóa đơn",
                "sql": "SELECT hd.MaHD, kh.TenKH, sp.TenSP, hd.SoLuong, sp.DonGia, (hd.SoLuong * sp.DonGia) AS ThanhTien\nFROM HOA_DON hd\nJOIN KHACH_HANG kh ON hd.MaKH = kh.MaKH\nJOIN SAN_PHAM sp ON hd.MaSP = sp.MaSP;"
            },
        ],
    },
    "empty": {
        "label": "CSDL Trống (Tự thiết kế bảng từ đầu)",
        "script": "",
        "sample_queries": [
            {
                "title": "Ví dụ tạo bảng & nhập dữ liệu mới",
                "sql": "CREATE TABLE MON_HOC (\n    MaMon TEXT PRIMARY KEY,\n    TenMon TEXT NOT NULL,\n    SoTiet INTEGER DEFAULT 30\n);\n\nINSERT INTO MON_HOC VALUES ('TIN', 'Tin học 12', 70), ('TOAN', 'Toán 12', 105);\nSELECT * FROM MON_HOC;"
            }
        ],
    },
}


def _quote_ident(name: str) -> str:
    clean = str(name).replace('"', '""')
    return f'"{clean}"'


def _is_valid_ident(name: str) -> bool:
    return bool(re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", name or ""))


def _drop_all_user_objects(conn: sqlite3.Connection):
    conn.execute("PRAGMA foreign_keys = OFF;")
    rows = conn.execute(
        "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'"
    ).fetchall()
    for r in rows:
        t, nm = r["type"], r["name"]
        if t == "view":
            conn.execute(f"DROP VIEW IF EXISTS {_quote_ident(nm)}")
        elif t == "table":
            conn.execute(f"DROP TABLE IF EXISTS {_quote_ident(nm)}")
    conn.commit()
    conn.execute("PRAGMA foreign_keys = ON;")


def _restore_snapshot_into_conn(conn: sqlite3.Connection, snapshot_sql: str):
    if not snapshot_sql or not snapshot_sql.strip():
        return
    _drop_all_user_objects(conn)
    conn.execute("PRAGMA foreign_keys = OFF;")
    conn.executescript(snapshot_sql)
    conn.commit()
    conn.execute("PRAGMA foreign_keys = ON;")


def _export_snapshot_sql(conn: sqlite3.Connection) -> str:
    try:
        dump = "\n".join(conn.iterdump())
        if len(dump) > 350000:
            return ""
        return dump
    except Exception:
        return ""


def _read_table_preview(conn: sqlite3.Connection, table_name: str, limit: int = 100) -> Dict[str, Any]:
    q_tbl = _quote_ident(table_name)
    try:
        cur = conn.execute(f"SELECT rowid AS __rowid__, * FROM {q_tbl} LIMIT ?", (limit,))
        has_rowid = True
    except sqlite3.OperationalError:
        cur = conn.execute(f"SELECT * FROM {q_tbl} LIMIT ?", (limit,))
        has_rowid = False
    cols = [d[0] for d in (cur.description or [])]
    rows = [dict(r) for r in cur.fetchall()]
    return {"has_rowid": has_rowid, "columns": cols, "rows": rows}


def _inspect_schema(conn: sqlite3.Connection) -> List[Dict[str, Any]]:
    tables = conn.execute(
        "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    ).fetchall()
    schema = []
    for t in tables:
        t_name = t["name"]
        q_tbl = _quote_ident(t_name)
        cols_raw = conn.execute(f"PRAGMA table_info({q_tbl})").fetchall()
        fks_raw = conn.execute(f"PRAGMA foreign_key_list({q_tbl})").fetchall()
        fk_map = {fk["from"]: {"ref_table": fk["table"], "ref_col": fk["to"]} for fk in fks_raw}

        columns = []
        for c in cols_raw:
            fk_info = fk_map.get(c["name"])
            columns.append({
                "name": c["name"],
                "type": c["type"] or "TEXT",
                "notnull": bool(c["notnull"]),
                "default_value": c["dflt_value"],
                "pk": int(c["pk"] or 0),
                "fk": fk_info,
            })

        try:
            row_count = conn.execute(f"SELECT COUNT(*) FROM {q_tbl}").fetchone()[0]
        except Exception:
            row_count = 0

        preview = _read_table_preview(conn, t_name, limit=100)
        schema.append({
            "name": t_name,
            "create_sql": t["sql"] or "",
            "row_count": row_count,
            "columns": columns,
            "foreign_keys": [{"from_col": fk["from"], "ref_table": fk["table"], "ref_col": fk["to"]} for fk in fks_raw],
            "preview": preview,
        })
    return schema


def _ensure_sql_lab_ready(user_id: int, snapshot_sql: Optional[str] = None, default_preset: str = "hoc_sinh") -> sqlite3.Connection:
    db_path = _get_sql_lab_db_path(user_id)
    existed = os.path.exists(db_path) and os.path.getsize(db_path) > 0
    conn = _open_lab_sqlite(user_id)
    if not existed:
        if snapshot_sql and snapshot_sql.strip():
            try:
                _restore_snapshot_into_conn(conn, snapshot_sql)
                return conn
            except Exception:
                pass
        preset = _SQL_PRESETS.get(default_preset, _SQL_PRESETS["hoc_sinh"])
        if preset["script"].strip():
            conn.executescript(preset["script"])
            conn.commit()
    return conn


def _split_sql_statements(sql_text: str) -> List[Tuple[str, int]]:
    """Tách câu lệnh SQL theo dấu ';', bỏ qua ';' trong chuỗi nháy đơn/kép và comment."""
    statements: List[Tuple[str, int]] = []
    buf: List[str] = []
    in_s = False
    in_d = False
    in_line_cmt = False
    in_block_cmt = False
    stmt_start_line = 1
    cur_line = 1
    has_code = False

    i = 0
    n = len(sql_text)
    while i < n:
        ch = sql_text[i]
        nxt = sql_text[i + 1] if i + 1 < n else ""

        if ch == "\n":
            cur_line += 1
            if in_line_cmt:
                in_line_cmt = False
            buf.append(ch)
            i += 1
            continue

        if in_line_cmt:
            buf.append(ch)
            i += 1
            continue

        if in_block_cmt:
            buf.append(ch)
            if ch == "*" and nxt == "/":
                buf.append("/")
                in_block_cmt = False
                i += 2
                continue
            i += 1
            continue

        if not in_s and not in_d:
            if ch == "-" and nxt == "-":
                in_line_cmt = True
                buf.append("--")
                i += 2
                continue
            if ch == "/" and nxt == "*":
                in_block_cmt = True
                buf.append("/*")
                i += 2
                continue

        if ch == "'" and not in_d:
            if not has_code:
                stmt_start_line = cur_line
                has_code = True
            buf.append(ch)
            if in_s and nxt == "'":
                buf.append("'")
                i += 2
                continue
            in_s = not in_s
            i += 1
            continue

        if ch == '"' and not in_s:
            if not has_code:
                stmt_start_line = cur_line
                has_code = True
            buf.append(ch)
            if in_d and nxt == '"':
                buf.append('"')
                i += 2
                continue
            in_d = not in_d
            i += 1
            continue

        if ch == ";" and not in_s and not in_d:
            stmt_str = "".join(buf).strip()
            # Kiểm tra xem có phần thực thi ngoài comment không
            no_cmt = re.sub(r"--[^\n]*", "", re.sub(r"/\*[\s\S]*?\*/", "", stmt_str)).strip()
            if no_cmt:
                statements.append((stmt_str, stmt_start_line))
            buf = []
            has_code = False
            i += 1
            continue

        if not ch.isspace() and not has_code:
            stmt_start_line = cur_line
            has_code = True
        buf.append(ch)
        i += 1

    tail = "".join(buf).strip()
    tail_no_cmt = re.sub(r"--[^\n]*", "", re.sub(r"/\*[\s\S]*?\*/", "", tail)).strip()
    if tail_no_cmt:
        statements.append((tail, stmt_start_line))
    return statements


def _translate_sql_error(err_msg: str, conn: sqlite3.Connection) -> str:
    msg = str(err_msg)
    tables = [r["name"] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall()]
    all_cols = set()
    for t in tables:
        for c in conn.execute(f"PRAGMA table_info({_quote_ident(t)})").fetchall():
            all_cols.add(c["name"])

    if "no such table:" in msg:
        bad = msg.split("no such table:", 1)[1].strip()
        sug = difflib.get_close_matches(bad, tables, n=1, cutoff=0.5)
        hint = f" Có phải em muốn dùng bảng '{sug[0]}'?" if sug else f" Các bảng hiện có: {', '.join(tables) or '(chưa có bảng nào)'}."
        return f"Không tìm thấy bảng '{bad}'.{hint}"
    if "no such column:" in msg:
        bad = msg.split("no such column:", 1)[1].strip()
        bare = bad.split(".")[-1]
        sug = difflib.get_close_matches(bare, list(all_cols), n=1, cutoff=0.5)
        hint = f" Có phải em muốn dùng cột '{sug[0]}'?" if sug else ""
        return f"Không tìm thấy cột '{bad}'.{hint} (Lưu ý: Chuỗi ký tự phải đặt trong dấu nháy đơn '...')."
    if "FOREIGN KEY constraint failed" in msg:
        return "Vi phạm Khóa ngoại (FOREIGN KEY): Giá trị tham chiếu không tồn tại ở bảng cha, hoặc bản ghi đang được bảng con sử dụng."
    if "UNIQUE constraint failed" in msg:
        col = msg.split("UNIQUE constraint failed:", 1)[1].strip()
        return f"Vi phạm Khóa chính / Duy nhất (UNIQUE) tại cột {col}: Giá trị này đã tồn tại."
    if "NOT NULL constraint failed" in msg:
        col = msg.split("NOT NULL constraint failed:", 1)[1].strip()
        return f"Cột {col} có ràng buộc NOT NULL, không được để trống."
    if "CHECK constraint failed" in msg:
        return "Dữ liệu không thỏa mãn điều kiện ràng buộc CHECK của bảng."
    if "syntax error" in msg:
        return f"Lỗi cú pháp SQL ({msg}). Hãy kiểm tra lại từ khóa (SELECT/FROM/WHERE/GROUP BY/HAVING), dấu phẩy và dấu nháy đơn."
    if "misuse of aggregate" in msg:
        return "Lỗi dùng hàm gộp (COUNT/SUM/AVG/MAX/MIN) sai chỗ: Không được dùng hàm gộp trong WHERE, hãy chuyển sang HAVING sau GROUP BY."
    if "not authorized" in msg:
        return "Lệnh này bị chặn trong môi trường thực hành mô phỏng để bảo vệ hệ thống."
    return msg


@lab_router.post("/sql/init")
def lab_sql_init(req: SqlInitRequest, current_user: Optional[dict] = Depends(get_optional_user)):
    user = _require_lab_user(current_user)
    preset_key = req.preset if req.preset in _SQL_PRESETS else "hoc_sinh"
    db_path = _get_sql_lab_db_path(user["id"])

    conn = _open_lab_sqlite(user["id"])
    try:
        need_seed = req.force_reset or (not os.path.exists(db_path)) or os.path.getsize(db_path) == 0
        if not req.force_reset and req.snapshot_sql and req.snapshot_sql.strip():
            # Nếu client có snapshot và db hiện trống (chưa có bảng nào) thì khôi phục
            existing_tbls = conn.execute("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchone()[0]
            if existing_tbls == 0:
                try:
                    _restore_snapshot_into_conn(conn, req.snapshot_sql)
                    need_seed = False
                except Exception:
                    need_seed = True

        if need_seed:
            _drop_all_user_objects(conn)
            script = _SQL_PRESETS[preset_key]["script"]
            if script.strip():
                conn.executescript(script)
                conn.commit()
            else:
                # Chạm file để SQLite tạo file db trống rõ ràng
                conn.execute("CREATE TABLE IF NOT EXISTS _temp_init(x INT); DROP TABLE IF EXISTS _temp_init;")
                conn.commit()

        schema = _inspect_schema(conn)
        snapshot = _export_snapshot_sql(conn)
        return {
            "preset": preset_key,
            "presets": [{"id": k, "label": v["label"]} for k, v in _SQL_PRESETS.items()],
            "schema": schema,
            "snapshot_sql": snapshot,
            "sample_queries": _SQL_PRESETS[preset_key]["sample_queries"],
        }
    finally:
        conn.close()


@lab_router.get("/sql/schema")
def lab_sql_schema(current_user: Optional[dict] = Depends(get_optional_user)):
    user = _require_lab_user(current_user)
    conn = _ensure_sql_lab_ready(user["id"])
    try:
        return {"schema": _inspect_schema(conn), "snapshot_sql": _export_snapshot_sql(conn)}
    finally:
        conn.close()


@lab_router.post("/sql/create-table")
def lab_sql_create_table(req: SqlCreateTableRequest, current_user: Optional[dict] = Depends(get_optional_user)):
    user = _require_lab_user(current_user)
    tbl = req.table_name.strip()
    if not _is_valid_ident(tbl):
        raise HTTPException(status_code=400, detail="Tên bảng không hợp lệ (chỉ gồm chữ cái, số, gạch dưới và bắt đầu bằng chữ cái).")
    if not req.columns:
        raise HTTPException(status_code=400, detail="Bảng phải có ít nhất 1 cột.")

    allowed_types = {"TEXT", "INTEGER", "REAL", "DATE", "BLOB", "NUMERIC"}
    col_defs: List[str] = []
    pk_cols: List[str] = []
    fk_clauses: List[str] = []

    for col in req.columns:
        cname = col.name.strip()
        if not _is_valid_ident(cname):
            raise HTTPException(status_code=400, detail=f"Tên cột '{col.name}' không hợp lệ.")
        dtype = col.data_type.strip().upper()
        if dtype not in allowed_types:
            dtype = "TEXT"

        if col.is_pk:
            pk_cols.append(cname)

        parts = [f"{_quote_ident(cname)} {dtype}"]
        if col.is_pk and col.auto_inc and dtype == "INTEGER" and sum(1 for c in req.columns if c.is_pk) == 1:
            parts.append("PRIMARY KEY AUTOINCREMENT")
            pk_cols = []  # Đã gắn inline
        else:
            if col.not_null and not col.is_pk:
                parts.append("NOT NULL")
            if col.unique and not col.is_pk:
                parts.append("UNIQUE")
            if col.default_val.strip():
                dv = col.default_val.strip()
                if dtype in ("INTEGER", "REAL", "NUMERIC") and re.match(r"^-?\d+(\.\d+)?$", dv):
                    parts.append(f"DEFAULT {dv}")
                elif dv.upper() in ("CURRENT_DATE", "CURRENT_TIMESTAMP", "NULL"):
                    parts.append(f"DEFAULT {dv.upper()}")
                else:
                    esc_dv = dv.replace("'", "''")
                    parts.append(f"DEFAULT '{esc_dv}'")

        col_defs.append("    " + " ".join(parts))

        if col.fk_table.strip() and col.fk_column.strip():
            fkt = col.fk_table.strip()
            fkc = col.fk_column.strip()
            if not _is_valid_ident(fkt) or not _is_valid_ident(fkc):
                raise HTTPException(status_code=400, detail="Tên bảng/cột khóa ngoài không hợp lệ.")
            fk_clauses.append(
                f"    FOREIGN KEY ({_quote_ident(cname)}) REFERENCES {_quote_ident(fkt)}({_quote_ident(fkc)}) ON DELETE CASCADE ON UPDATE CASCADE"
            )

    if pk_cols:
        pk_list = ", ".join(_quote_ident(c) for c in pk_cols)
        col_defs.append(f"    PRIMARY KEY ({pk_list})")
    col_defs.extend(fk_clauses)

    create_sql = f"CREATE TABLE {_quote_ident(tbl)} (\n" + ",\n".join(col_defs) + "\n);"

    conn = _ensure_sql_lab_ready(user["id"], req.snapshot_sql)
    try:
        conn.execute(create_sql)
        conn.commit()
        return {
            "generated_sql": create_sql,
            "message": f"Đã tạo thành công bảng {tbl}.",
            "schema": _inspect_schema(conn),
            "snapshot_sql": _export_snapshot_sql(conn),
        }
    except sqlite3.Error as se:
        raise HTTPException(status_code=400, detail=_translate_sql_error(str(se), conn))
    finally:
        conn.close()


@lab_router.post("/sql/table-row")
def lab_sql_table_row(req: SqlTableRowRequest, current_user: Optional[dict] = Depends(get_optional_user)):
    user = _require_lab_user(current_user)
    tbl = req.table_name.strip()
    if not _is_valid_ident(tbl):
        raise HTTPException(status_code=400, detail="Tên bảng không hợp lệ.")

    conn = _ensure_sql_lab_ready(user["id"], req.snapshot_sql)
    try:
        cols_info = conn.execute(f"PRAGMA table_info({_quote_ident(tbl)})").fetchall()
        if not cols_info:
            raise HTTPException(status_code=404, detail=f"Không tìm thấy bảng '{tbl}'.")

        valid_cols = {c["name"]: c for c in cols_info}
        pk_cols = [c["name"] for c in sorted(cols_info, key=lambda x: x["pk"]) if c["pk"] > 0]
        q_tbl = _quote_ident(tbl)

        def _cast_val(col_name: str, raw_val: Any):
            if raw_val is None or raw_val == "":
                return None
            ctype = (valid_cols[col_name]["type"] or "").upper()
            if isinstance(raw_val, str):
                s = raw_val.strip()
                if s == "":
                    return None
                if "INT" in ctype:
                    try:
                        return int(s)
                    except ValueError:
                        return s
                if any(k in ctype for k in ("REAL", "FLOA", "DOUB")):
                    try:
                        return float(s)
                    except ValueError:
                        return s
                return raw_val
            return raw_val

        def _fmt_sql_literal(v: Any) -> str:
            if v is None:
                return "NULL"
            if isinstance(v, (int, float)):
                return str(v)
            return "'" + str(v).replace("'", "''") + "'"

        generated_sql = ""
        msg = ""

        if req.action == "insert":
            insert_cols = []
            insert_vals = []
            for k, v in req.row_data.items():
                if k in valid_cols:
                    val = _cast_val(k, v)
                    if val is None and valid_cols[k]["pk"] and "INT" in (valid_cols[k]["type"] or "").upper():
                        continue  # Cho phép AUTOINCREMENT tự tăng
                    insert_cols.append(k)
                    insert_vals.append(val)
            if not insert_cols:
                raise HTTPException(status_code=400, detail="Vui lòng nhập ít nhất 1 giá trị cho bản ghi mới.")
            col_sql = ", ".join(_quote_ident(c) for c in insert_cols)
            qmarks = ", ".join("?" for _ in insert_cols)
            conn.execute(f"INSERT INTO {q_tbl} ({col_sql}) VALUES ({qmarks})", insert_vals)
            conn.commit()
            vals_disp = ", ".join(_fmt_sql_literal(v) for v in insert_vals)
            generated_sql = f"INSERT INTO {tbl} ({', '.join(insert_cols)}) VALUES ({vals_disp});"
            msg = f"Đã thêm 1 bản ghi vào bảng {tbl}."

        elif req.action == "update":
            upd_cols = [k for k in req.row_data.keys() if k in valid_cols]
            if not upd_cols:
                raise HTTPException(status_code=400, detail="Không có cột hợp lệ để cập nhật.")
            upd_vals = [_cast_val(k, req.row_data[k]) for k in upd_cols]
            set_clause = ", ".join(f"{_quote_ident(c)} = ?" for c in upd_cols)

            if req.row_id is not None:
                where_clause = "rowid = ?"
                where_params = [req.row_id]
                where_disp = f"rowid = {req.row_id}"
            elif req.pk_values:
                pk_keys = [k for k in req.pk_values.keys() if k in valid_cols]
                if not pk_keys:
                    raise HTTPException(status_code=400, detail="Thiếu điều kiện khóa chính để cập nhật.")
                where_clause = " AND ".join(f"{_quote_ident(k)} = ?" for k in pk_keys)
                where_params = [req.pk_values[k] for k in pk_keys]
                where_disp = " AND ".join(f"{k} = {_fmt_sql_literal(req.pk_values[k])}" for k in pk_keys)
            else:
                raise HTTPException(status_code=400, detail="Thiếu định danh dòng cần sửa.")

            conn.execute(f"UPDATE {q_tbl} SET {set_clause} WHERE {where_clause}", upd_vals + where_params)
            conn.commit()
            set_disp = ", ".join(f"{c} = {_fmt_sql_literal(v)}" for c, v in zip(upd_cols, upd_vals))
            generated_sql = f"UPDATE {tbl} SET {set_disp} WHERE {where_disp};"
            msg = f"Đã cập nhật bản ghi trong bảng {tbl}."

        elif req.action == "delete":
            if req.row_id is not None:
                where_clause = "rowid = ?"
                where_params = [req.row_id]
                where_disp = f"rowid = {req.row_id}"
            elif req.pk_values:
                pk_keys = [k for k in req.pk_values.keys() if k in valid_cols]
                if not pk_keys:
                    raise HTTPException(status_code=400, detail="Thiếu điều kiện khóa chính để xóa.")
                where_clause = " AND ".join(f"{_quote_ident(k)} = ?" for k in pk_keys)
                where_params = [req.pk_values[k] for k in pk_keys]
                where_disp = " AND ".join(f"{k} = {_fmt_sql_literal(req.pk_values[k])}" for k in pk_keys)
            else:
                raise HTTPException(status_code=400, detail="Thiếu định danh dòng cần xóa.")

            conn.execute(f"DELETE FROM {q_tbl} WHERE {where_clause}", where_params)
            conn.commit()
            generated_sql = f"DELETE FROM {tbl} WHERE {where_disp};"
            msg = f"Đã xóa bản ghi khỏi bảng {tbl}."
        else:
            raise HTTPException(status_code=400, detail="Hành động không hợp lệ.")

        return {
            "generated_sql": generated_sql,
            "message": msg,
            "table_preview": _read_table_preview(conn, tbl, limit=100),
            "schema": _inspect_schema(conn),
            "snapshot_sql": _export_snapshot_sql(conn),
        }
    except sqlite3.Error as se:
        raise HTTPException(status_code=400, detail=_translate_sql_error(str(se), conn))
    finally:
        conn.close()


@lab_router.post("/sql/execute")
def lab_sql_execute(req: SqlExecuteRequest, current_user: Optional[dict] = Depends(get_optional_user)):
    user = _require_lab_user(current_user)
    if not req.sql.strip():
        raise HTTPException(status_code=400, detail="Vui lòng nhập câu lệnh SQL cần chạy.")

    conn = _ensure_sql_lab_ready(user["id"], req.snapshot_sql)
    statements = _split_sql_statements(req.sql)
    if not statements:
        conn.close()
        return {
            "status": "success",
            "result_sets": [],
            "messages": ["Không có câu lệnh SQL thực thi (chỉ có ghi chú)."],
            "error": "",
            "error_line": None,
            "schema": _inspect_schema(conn),
            "snapshot_sql": _export_snapshot_sql(conn),
            "total_time_ms": 0.0,
        }

    result_sets: List[Dict[str, Any]] = []
    messages: List[str] = []
    total_start = time.perf_counter()

    try:
        for idx, (stmt, line_no) in enumerate(statements, start=1):
            t0 = time.perf_counter()
            cur = conn.execute(stmt)
            elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)

            if cur.description:
                cols = [d[0] for d in cur.description]
                raw_rows = cur.fetchmany(501)
                truncated = len(raw_rows) > 500
                rows_list = [[r[i] for i in range(len(cols))] for r in raw_rows[:500]]
                result_sets.append({
                    "index": idx,
                    "line": line_no,
                    "sql": stmt,
                    "columns": cols,
                    "rows": rows_list,
                    "row_count": len(rows_list),
                    "truncated": truncated,
                    "time_ms": elapsed_ms,
                })
                messages.append(f"Lệnh #{idx} (Dòng {line_no}): Trả về {len(rows_list)} dòng ({elapsed_ms}ms).")
            else:
                conn.commit()
                aff = cur.rowcount if cur.rowcount >= 0 else 0
                first_kw = stmt.lstrip().split(None, 1)[0].upper() if stmt.strip() else "SQL"
                messages.append(f"Lệnh #{idx} ({first_kw}, Dòng {line_no}): Thành công — ảnh hưởng {aff} dòng ({elapsed_ms}ms).")

        total_ms = round((time.perf_counter() - total_start) * 1000, 2)
        return {
            "status": "success",
            "result_sets": result_sets,
            "messages": messages,
            "error": "",
            "error_line": None,
            "schema": _inspect_schema(conn),
            "snapshot_sql": _export_snapshot_sql(conn),
            "total_time_ms": total_ms,
        }
    except sqlite3.Error as se:
        err_vi = _translate_sql_error(str(se), conn)
        err_line = statements[len(messages)][1] if len(messages) < len(statements) else 1
        return {
            "status": "error",
            "result_sets": result_sets,
            "messages": messages,
            "error": f"Dòng {err_line}: {err_vi}",
            "error_line": err_line,
            "schema": _inspect_schema(conn),
            "snapshot_sql": _export_snapshot_sql(conn),
            "total_time_ms": round((time.perf_counter() - total_start) * 1000, 2),
        }
    finally:
        conn.close()


_SQL_KEYWORD_TYPOS = {
    "SELETC": "SELECT",
    "SELCT": "SELECT",
    "SLECT": "SELECT",
    "SELEC": "SELECT",
    "FORM": "FROM",
    "FRMO": "FROM",
    "FRON": "FROM",
    "WHRE": "WHERE",
    "WHER": "WHERE",
    "WEHRE": "WHERE",
    "GROPU": "GROUP",
    "GORUP": "GROUP",
    "ODER": "ORDER",
    "OREDR": "ORDER",
    "HAVNG": "HAVING",
    "HAVIN": "HAVING",
    "INSRET": "INSERT",
    "INSRT": "INSERT",
    "VALUSE": "VALUES",
    "VAULES": "VALUES",
    "CREAT": "CREATE",
    "CRATE": "CREATE",
    "TABEL": "TABLE",
    "TABL": "TABLE",
    "PRIMAY": "PRIMARY",
    "PRIAMRY": "PRIMARY",
    "FOREING": "FOREIGN",
    "FORIEGN": "FOREIGN",
    "REFERNCES": "REFERENCES",
    "REFRENCES": "REFERENCES",
    "UPADTE": "UPDATE",
    "UPDAE": "UPDATE",
    "DELTE": "DELETE",
    "DELET": "DELETE",
    "DISTINT": "DISTINCT",
    "DISTINC": "DISTINCT",
    "BETWEN": "BETWEEN",
    "JOI": "JOIN",
    "JION": "JOIN",
    "INNNER": "INNER",
    "LIKEY": "LIKE",
    "LIMTI": "LIMIT",
}

_SQL_START_KEYWORDS = {
    "SELECT", "INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "ALTER", "WITH", "PRAGMA"
}


def _check_sql_on_clone(conn: sqlite3.Connection, sql_text: str) -> Dict[str, Any]:
    diags: List[Dict[str, Any]] = []
    lines = sql_text.splitlines()
    for idx, ln in enumerate(lines, start=1):
        if any(ch in ln for ch in ("“", "”", "‘", "’")):
            diags.append({
                "line": idx,
                "severity": "error",
                "message": "Phát hiện dấu nháy cong (copy từ Word).",
                "fix_hint": "Đổi thành dấu nháy đơn chuẩn '.",
            })

    statements = _split_sql_statements(sql_text)
    if not statements:
        return {"valid": True, "diagnostics": diags}

    mem = sqlite3.connect(":memory:")
    mem.row_factory = sqlite3.Row
    conn.backup(mem)
    mem.execute("PRAGMA foreign_keys = ON;")
    mem.set_authorizer(_safe_sql_authorizer)

    try:
        for stmt, line_no in statements:
            try:
                mem.execute(stmt)
                if not stmt.lstrip().upper().startswith("SELECT"):
                    mem.commit()
            except sqlite3.Error as se:
                err_vi = _translate_sql_error(str(se), mem)
                diags.append({
                    "line": line_no,
                    "severity": "error",
                    "message": err_vi,
                    "fix_hint": "Nhấn 'Tự sửa lỗi SQL' hoặc kiểm tra lại từ khóa / tên bảng / tên cột.",
                })
    finally:
        mem.close()

    return {"valid": not any(d["severity"] == "error" for d in diags), "diagnostics": diags}


@lab_router.post("/sql/check")
def lab_sql_check(req: SqlCheckRequest, current_user: Optional[dict] = Depends(get_optional_user)):
    user = _require_lab_user(current_user)
    conn = _ensure_sql_lab_ready(user["id"], req.snapshot_sql)
    try:
        return _check_sql_on_clone(conn, req.sql)
    finally:
        conn.close()


def _autofix_sql_outside_strings(sql_text: str, transform_fn) -> str:
    """Áp dụng transform_fn chỉ lên phần SQL ngoài chuỗi '...' và comment."""
    out: List[str] = []
    buf: List[str] = []
    in_s = False
    in_line = False
    in_block = False
    i = 0
    n = len(sql_text)

    def flush_buf():
        if buf:
            out.append(transform_fn("".join(buf)))
            buf.clear()

    while i < n:
        ch = sql_text[i]
        nxt = sql_text[i + 1] if i + 1 < n else ""
        if in_line:
            out.append(ch)
            if ch == "\n":
                in_line = False
            i += 1
            continue
        if in_block:
            out.append(ch)
            if ch == "*" and nxt == "/":
                out.append("/")
                in_block = False
                i += 2
                continue
            i += 1
            continue
        if in_s:
            out.append(ch)
            if ch == "'" and nxt == "'":
                out.append("'")
                i += 2
                continue
            if ch == "'":
                in_s = False
            i += 1
            continue

        if ch == "-" and nxt == "-":
            flush_buf()
            in_line = True
            out.append("--")
            i += 2
            continue
        if ch == "/" and nxt == "*":
            flush_buf()
            in_block = True
            out.append("/*")
            i += 2
            continue
        if ch == "'":
            flush_buf()
            in_s = True
            out.append("'")
            i += 1
            continue

        buf.append(ch)
        i += 1

    flush_buf()
    return "".join(out)


@lab_router.post("/sql/autofix")
def lab_sql_autofix(req: SqlCheckRequest, current_user: Optional[dict] = Depends(get_optional_user)):
    user = _require_lab_user(current_user)
    conn = _ensure_sql_lab_ready(user["id"], req.snapshot_sql)
    try:
        original = req.sql
        sql = original
        changes: List[str] = []

        if any(ch in sql for ch in ("“", "”", "‘", "’", "\u00a0")):
            sql = sql.replace("“", "'").replace("”", "'").replace("‘", "'").replace("’", "'").replace("\u00a0", " ")
            changes.append("Chuẩn hóa dấu nháy cong thành dấu nháy đơn chuẩn (').")

        # Lấy danh sách bảng và cột thật từ schema
        tables = [r["name"] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall()]
        col_names: List[str] = []
        for t in tables:
            for c in conn.execute(f"PRAGMA table_info({_quote_ident(t)})").fetchall():
                if c["name"] not in col_names:
                    col_names.append(c["name"])

        table_norm_map = {re.sub(r"_+", "", t).lower(): t for t in tables}
        col_norm_map = {re.sub(r"_+", "", c).lower(): c for c in col_names}

        def _fix_keywords_and_idents(chunk: str) -> str:
            # Sửa dấu phẩy thừa trước dấu đóng ngoặc ) trong CREATE TABLE / VALUES
            new_chunk = re.sub(r",\s*\)", ")", chunk)
            if new_chunk != chunk:
                changes.append("Xóa dấu phẩy thừa ngay trước dấu đóng ngoặc ')'.")
                chunk = new_chunk

            # Sửa INSERT INTO ... VALUE (...) -> VALUES (...)
            new_chunk = re.sub(r"\bVALUE\s*\(", "VALUES (", chunk, flags=re.IGNORECASE)
            if new_chunk != chunk:
                changes.append("Sửa từ khóa 'VALUE (' thành 'VALUES ('.")
                chunk = new_chunk

            # Sửa từ khóa SQL & tên bảng/cột trước khi bắt mẫu GROUP BY ... WHERE
            def _repl_word(m: re.Match) -> str:
                w = m.group(0)
                up = w.upper()
                if up in _SQL_KEYWORD_TYPOS:
                    fixed_kw = _SQL_KEYWORD_TYPOS[up]
                    changes.append(f"Sửa từ khóa '{w}' thành '{fixed_kw}'.")
                    return fixed_kw
                # Sửa tên bảng/cột khớp chuẩn không gạch dưới (vd hocsinh -> HOC_SINH, hoten -> HoTen)
                norm = re.sub(r"_+", "", w).lower()
                if norm in table_norm_map and w != table_norm_map[norm]:
                    real_t = table_norm_map[norm]
                    changes.append(f"Chuẩn hóa tên bảng '{w}' thành '{real_t}'.")
                    return real_t
                if norm in col_norm_map and w != col_norm_map[norm]:
                    real_c = col_norm_map[norm]
                    changes.append(f"Chuẩn hóa tên cột '{w}' thành '{real_c}'.")
                    return real_c
                return w

            chunk = re.sub(r"\b[A-Za-z_][A-Za-z0-9_]*\b", _repl_word, chunk)

            # Sửa bẫy THPT: GROUP BY ... WHERE <aggregate> -> GROUP BY ... HAVING <aggregate>
            new_chunk = re.sub(
                r"(\bGROUP\s+BY\b[\s\S]+?)\bWHERE\b(?=[^;]*\b(?:COUNT|SUM|AVG|MIN|MAX)\s*\()",
                r"\1HAVING",
                chunk,
                flags=re.IGNORECASE,
            )
            if new_chunk != chunk:
                changes.append("Sửa bẫy GROUP BY: Chuyển 'WHERE' dùng hàm gộp thành 'HAVING'.")
                chunk = new_chunk

            return chunk

        sql = _autofix_sql_outside_strings(sql, _fix_keywords_and_idents)

        # Thêm dấu ';' bị thiếu giữa 2 câu lệnh SQL liên tiếp trên 2 dòng
        lines = sql.splitlines()
        for i in range(len(lines) - 1):
            cur = lines[i].rstrip()
            nxt = lines[i + 1].strip()
            if not cur or cur.lstrip().startswith("--") or not nxt or nxt.lstrip().startswith("--"):
                continue
            nxt_first = nxt.split(None, 1)[0].upper()
            if nxt_first in _SQL_START_KEYWORDS and not cur.endswith((";", "(", ",", "AS", "UNION", "ALL")):
                lines[i] = cur + ";"
                changes.append(f"Dòng {i + 1}: Bổ sung dấu chấm phẩy (;) ngăn cách giữa hai câu lệnh SQL.")
        sql = "\n".join(lines)

        # Chạy kiểm tra lần cuối và nếu còn 'no such table' / 'no such column' thì thử fuzzy match
        check_res = _check_sql_on_clone(conn, sql)
        fuzzy_fixes: Dict[str, str] = {}
        for d in check_res["diagnostics"]:
            m_tbl = re.search(r"Không tìm thấy bảng '([^']+)'.*muốn dùng bảng '([^']+)'", d["message"])
            if m_tbl:
                fuzzy_fixes[m_tbl.group(1)] = m_tbl.group(2)
            m_col = re.search(r"Không tìm thấy cột '([^']+)'.*muốn dùng cột '([^']+)'", d["message"])
            if m_col:
                bad_col = m_col.group(1).split(".")[-1]
                fuzzy_fixes[bad_col] = m_col.group(2)

        if fuzzy_fixes:
            def _apply_fuzzy(chunk: str) -> str:
                def _sub_f(m: re.Match) -> str:
                    w = m.group(0)
                    if w in fuzzy_fixes:
                        changes.append(f"Sửa tên '{w}' thành '{fuzzy_fixes[w]}'.")
                        return fuzzy_fixes[w]
                    return w
                return re.sub(r"\b[A-Za-z_][A-Za-z0-9_]*\b", _sub_f, chunk)
            sql = _autofix_sql_outside_strings(sql, _apply_fuzzy)
            check_res = _check_sql_on_clone(conn, sql)

        # Khử trùng lặp thông báo thay đổi mà giữ nguyên thứ tự
        unique_changes = list(dict.fromkeys(changes))
        return {
            "fixed_sql": sql,
            "changed": sql != original,
            "changes": unique_changes,
            "diagnostics": check_res["diagnostics"],
            "valid": check_res["valid"],
        }
    finally:
        conn.close()
