/**
 * lab.js - 3 Môi trường Thực hành Mô phỏng cho Ôn TN THPT Quốc gia:
 * 1. Python IDE (Code, Chạy thử Stdin, Step-by-step Debugger với Breakpoint, Kiểm tra & Tự sửa lỗi)
 * 2. HTML & CSS Live Preview (Đa tệp HTML/CSS/JS, Preview trực tiếp kế bên, Responsive, Console, Kiểm tra & Tự sửa lỗi)
 * 3. Hệ QTCSDL SQL Studio (Schema Explorer, Visual Table Builder, Data Grid nhập/sửa/xóa, SQL Editor, Kiểm tra & Tự sửa lỗi)
 */

(function () {
    const LAB_STATE = {
        activeEnv: null, // 'python' | 'html' | 'sql'
        sidebarCollapsed: false,

        // Python IDE state
        pyEditor: null,
        pyBreakpoints: new Set(),
        pyActiveLineHandle: null,
        pyErrorLineHandles: [],
        pyRightTab: 'console', // 'console' | 'debugger' | 'diagnostics'
        pyLastRun: null,
        pyDebugSteps: [],
        pyDebugStepIdx: 0,
        pyDebugError: '',
        pyDebugAutoTimer: null,
        pyDiagnostics: [],
        pyFixChanges: [],

        // HTML Studio state
        htmlEditor: null,
        htmlActiveFile: 'html', // 'html' | 'css' | 'js'
        htmlFiles: { html: '', css: '', js: '' },
        htmlAutoRun: true,
        htmlViewport: 'desktop', // 'desktop' | 'tablet' | 'mobile'
        htmlDrawerTab: 'diagnostics', // 'diagnostics' | 'console'
        htmlDrawerCollapsed: false,
        htmlConsoleLogs: [],
        htmlDiagnostics: [],
        htmlFixChanges: [],
        htmlDebounceTimer: null,
        htmlErrorLineHandles: [],

        // SQL Studio state
        sqlEditor: null,
        sqlPreset: 'hoc_sinh',
        sqlPresetsMeta: [],
        sqlSchema: [],
        sqlSampleQueries: [],
        sqlTopTab: 'editor', // 'editor' | 'builder' | 'grid'
        sqlBottomTab: 'results', // 'results' | 'messages' | 'diagnostics'
        sqlSelectedTable: '',
        sqlExpandedTables: new Set(),
        sqlLastExec: null,
        sqlDiagnostics: [],
        sqlFixChanges: [],
        sqlBuilderCols: [
            { name: 'ID', data_type: 'INTEGER', is_pk: true, auto_inc: true, not_null: true, unique: false, default_val: '', fk_table: '', fk_column: '' },
            { name: 'Ten', data_type: 'TEXT', is_pk: false, auto_inc: false, not_null: true, unique: false, default_val: '', fk_table: '', fk_column: '' }
        ],
        sqlBuilderTableName: 'BANG_MOI',
        sqlGridEditingKey: null,
        sqlGridMessage: '',
        sqlResultSetIdx: 0,
    };

    const PY_SAMPLES = {
        loop_func: {
            label: 'Mẫu 1: Hàm & Vòng lặp tính tổng (Thử Debug)',
            code: `# Chương trình tính tổng các số chẵn từ 1 đến n
def tong_chan(n):
    tong = 0
    for i in range(1, n + 1):
        if i % 2 == 0:
            tong += i
    return tong

n = int(input())
kq = tong_chan(n)
print("Tổng các số chẵn là:", kq)
`,
            stdin: '6\n'
        },
        list_sort: {
            label: 'Mẫu 2: Xử lý Danh sách điểm học sinh',
            code: `diem = [7.5, 8.2, 6.0, 9.4, 8.8]
cao_nhat = max(diem)
trung_binh = sum(diem) / len(diem)
gioi = [d for d in diem if d >= 8.0]

print("Điểm cao nhất:", cao_nhat)
print("Trung bình:", round(trung_binh, 2))
print("Số bài >= 8.0:", len(gioi))
`,
            stdin: ''
        },
        string_count: {
            label: 'Mẫu 3: Đếm từ trong xâu ký tự',
            code: `cau = input().strip()
tu = cau.split()
dem = {}
for w in tu:
    w_lower = w.lower()
    dem[w_lower] = dem.get(w_lower, 0) + 1

for k, v in dem.items():
    print(f"{k}: {v}")
`,
            stdin: 'Hoc tin hoc that thu vi va tin hoc rat hay\n'
        },
        buggy_demo: {
            label: 'Mẫu 4: Code chứa nhiều lỗi (Thử Kiểm tra & Tự sửa)',
            code: `# Đoạn code cố tình có lỗi cú pháp, gõ sai tên và nhầm dấu =
def xep_loai(diem)
    if diem = 10:
        pritn(“Xuất sắc tuyệt đối”)
    elif diem >= 8
        print("Giỏi")
    else
    print("Khá")

n = int(iput())
for i in rang(1, n + 1)
    xep_loai(i)
`,
            stdin: '10\n'
        }
    };

    const HTML_SAMPLES = {
        profile: {
            label: 'Mẫu 1: Hồ sơ & Bảng điểm (HTML + CSS)',
            html: `<!DOCTYPE html>
<html lang="vi">
<head>
    <meta charset="UTF-8">
    <title>Hồ sơ học sinh</title>
</head>
<body>
    <header class="banner">
        <h1>HỒ SƠ HỌC SINH LỚP 12A1</h1>
        <p>Môn Tin học — Chuẩn GDPT 2018</p>
    </header>

    <main class="container">
        <section class="card">
            <h2>Thông tin cá nhân</h2>
            <ul>
                <li><strong>Họ và tên:</strong> Đinh Tiến Đạt</li>
                <li><strong>Ngày sinh:</strong> 28/04/2009</li>
                <li><strong>Sở thích:</strong> Lập trình Python, Thiết kế Web</li>
            </ul>
        </section>
    </main>
</body>
</html>`,
            css: `body {
    font-family: 'Segoe UI', sans-serif;
    margin: 0;
    background: #f1f5f9;
    color: #0f172a;
}

.banner {
    background: linear-gradient(135deg, #0284c7, #0ea5e9);
    color: white;
    padding: 24px 20px;
    text-align: center;
}

.banner h1 {
    margin: 0 0 6px;
    font-size: 22px;
}

.container {
    max-width: 780px;
    margin: 20px auto;
    padding: 0 16px;
    display: grid;
    gap: 16px;
}

.card {
    background: white;
    border-radius: 10px;
    padding: 18px 20px;
    box-shadow: 0 2px 10px rgba(15, 23, 42, 0.08);
}

.card h2 {
    margin-top: 0;
    color: #0369a1;
    font-size: 17px;
    border-bottom: 2px solid #e0f2fe;
    padding-bottom: 6px;
}

table {
    width: 100%;
    border-collapse: collapse;
    margin-top: 8px;
}

th, td {
    border: 1px solid #cbd5e1;
    padding: 8px 12px;
    text-align: left;
}

th {
    background: #e0f2fe;
    color: #0c4a6e;
}`,
            js: `console.log("Trang hồ sơ đã sẵn sàng!");`
        },
        form: {
            label: 'Mẫu 2: Biểu mẫu Đăng ký CLB Tin học',
            html: `<!DOCTYPE html>
<html lang="vi">
<head><meta charset="UTF-8"><title>Đăng ký CLB</title></head>
<body>
    <div class="form-box">
        <h2>Đăng Ký Câu Lạc Bộ Tin Học</h2>
        <form id="clb-form">
            <label for="hoten">Họ và tên:</label>
            <input type="text" id="hoten" name="hoten" placeholder="Nhập họ tên..." required>

            <label for="lop">Chọn lớp:</label>
            <select id="lop" name="lop">
                <option value="12A1">12A1</option>
                <option value="12A2">12A2</option>
                <option value="12A3">12A3</option>
            </select>

            <label>Lĩnh vực yêu thích:</label>
            <div class="radio-row">
                <label><input type="radio" name="nhom" value="Python" checked> Thuật toán Python</label>
                <label><input type="radio" name="nhom" value="Web"> Thiết kế Web</label>
            </div>

            <button type="submit">Gửi đăng ký</button>
        </form>
        <div id="thong-bao"></div>
    </div>
</body>
</html>`,
            css: `body {
    font-family: Arial, sans-serif;
    background: #0f172a;
    color: #e2e8f0;
    display: flex;
    justify-content: center;
    padding: 28px 16px;
}
.form-box {
    width: 100%;
    max-width: 420px;
    background: #1e293b;
    padding: 22px;
    border-radius: 12px;
    border: 1px solid #334155;
}
h2 {
    margin-top: 0;
    color: #38bdf8;
    text-align: center;
}
label {
    display: block;
    margin-top: 12px;
    margin-bottom: 5px;
    font-weight: bold;
    font-size: 14px;
}
input[type="text"], select {
    width: 100%;
    padding: 9px 10px;
    border-radius: 6px;
    border: 1px solid #475569;
    background: #0f172a;
    color: white;
    box-sizing: border-box;
}
.radio-row {
    display: flex;
    gap: 14px;
    font-size: 14px;
}
.radio-row label { font-weight: normal; margin-top: 4px; }
button {
    width: 100%;
    margin-top: 18px;
    padding: 10px;
    background: #0ea5e9;
    color: white;
    border: none;
    border-radius: 8px;
    font-weight: bold;
    cursor: pointer;
}
button:hover { background: #0284c7; }
#thong-bao {
    margin-top: 14px;
    color: #34d399;
    font-weight: bold;
}`,
            js: `document.getElementById('clb-form').addEventListener('submit', function(e) {
    e.preventDefault();
    const ten = document.getElementById('hoten').value.trim();
    const lop = document.getElementById('lop').value;
    document.getElementById('thong-bao').textContent = "Đã ghi nhận: " + ten + " (" + lop + ")";
    console.log("Form đã gửi thành công:", ten, lop);
});`
        },
        buggy_html: {
            label: 'Mẫu 3: HTML & CSS có lỗi (Thử Kiểm tra & Tự sửa)',
            html: `<div class=“card”>
    <h2>Chào mừng đến với trang Web
    <p>Hãy bấm <a herf="https://example.com">vào đây</a> để xem chi tiết.
    <from>
        <lable>Họ tên:</lable>
        <intput type="text" placeholder=“Nhập tên”>
    </from>
</div>`,
            css: `.card {
    backgroud-color: #e0f2fe
    colr: #0f172a
    pading: 18px;
    borer-radius: 10px;
`,
            js: `console.log("Đã nạp trang thử nghiệm");`
        }
    };

    const SQL_SNIPPETS = [
        { label: 'SELECT + JOIN', sql: "SELECT hs.MaHS, hs.HoTen, hs.MaLop, d.Toan, d.Tin\nFROM HOC_SINH hs\nJOIN DIEM_THI d ON hs.MaHS = d.MaHS\nWHERE d.Tin >= 8.5\nORDER BY d.Tin DESC;" },
        { label: 'GROUP BY + HAVING', sql: "SELECT MaLop, COUNT(*) AS SiSo\nFROM HOC_SINH\nGROUP BY MaLop\nHAVING COUNT(*) >= 4;" },
        { label: 'CREATE TABLE mới', sql: "CREATE TABLE MON_HOC (\n    MaMon TEXT PRIMARY KEY,\n    TenMon TEXT NOT NULL,\n    SoTiet INTEGER DEFAULT 35\n);\n\nINSERT INTO MON_HOC VALUES ('TIN', 'Tin học', 70), ('TOAN', 'Toán học', 105);\nSELECT * FROM MON_HOC;" },
        { label: 'SQL có lỗi (Test Tự sửa)', sql: "SELETC hs.MaLop, COUNT(*) AS SiSo\nFORM hocsinh hs\nGROPU BY hs.MaLop\nWHERE COUNT(*) >= 3" },
    ];

    function storageKey(suffix) {
        if (typeof getScopedStorageKey === 'function') {
            return getScopedStorageKey(`thpt_lab_${suffix}`);
        }
        return `thpt_lab_${suffix}`;
    }

    function readLS(key, fallback = null) {
        try {
            const v = localStorage.getItem(storageKey(key));
            return v !== null ? v : fallback;
        } catch (e) {
            return fallback;
        }
    }

    function writeLS(key, val) {
        try {
            localStorage.setItem(storageKey(key), val);
        } catch (e) { }
    }

    function clearLineMarks(cm, handles) {
        if (!cm || !Array.isArray(handles)) return;
        handles.forEach(h => cm.removeLineClass(h, 'background', 'lab-err-line'));
        handles.length = 0;
    }

    function highlightErrorLines(cm, diags, handles) {
        if (!cm) return;
        clearLineMarks(cm, handles);
        (diags || []).forEach(d => {
            if (d.severity === 'error' && d.line >= 1 && d.line <= cm.lineCount()) {
                const h = cm.addLineClass(d.line - 1, 'background', 'lab-err-line');
                handles.push(h);
            }
        });
    }

    function jumpToEditorLine(cm, lineNo) {
        if (!cm || !lineNo) return;
        const idx = Math.max(0, Math.min(cm.lineCount() - 1, lineNo - 1));
        cm.focus();
        cm.setCursor({ line: idx, ch: 0 });
        cm.scrollIntoView({ line: idx, ch: 0 }, 80);
    }

    function destroyLabEditors() {
        if (LAB_STATE.pyDebugAutoTimer) {
            clearInterval(LAB_STATE.pyDebugAutoTimer);
            LAB_STATE.pyDebugAutoTimer = null;
        }
        if (LAB_STATE.pyEditor) {
            try { LAB_STATE.pyEditor.toTextArea(); } catch (e) { }
            LAB_STATE.pyEditor = null;
        }
        if (LAB_STATE.htmlEditor) {
            try { LAB_STATE.htmlEditor.toTextArea(); } catch (e) { }
            LAB_STATE.htmlEditor = null;
        }
        if (LAB_STATE.sqlEditor) {
            try { LAB_STATE.sqlEditor.toTextArea(); } catch (e) { }
            LAB_STATE.sqlEditor = null;
        }
        LAB_STATE.pyActiveLineHandle = null;
        LAB_STATE.pyErrorLineHandles = [];
        LAB_STATE.htmlErrorLineHandles = [];
    }

    function buildTopBarHtml(envType) {
        return `
            <div class="lab-topbar">
                <div class="lab-topbar-left">
                    <button type="button" class="lab-btn" id="lab-toggle-sidebar" title="Thu gọn / mở rộng thanh điều hướng">
                        ${LAB_STATE.sidebarCollapsed ? 'Hiện danh mục' : 'Ẩn danh mục'}
                    </button>
                    <div class="lab-env-switcher">
                        <button type="button" class="lab-env-tab ${envType === 'python' ? 'active' : ''}" data-lab-env="python">Python IDE & Debug</button>
                        <button type="button" class="lab-env-tab ${envType === 'html' ? 'active' : ''}" data-lab-env="html">HTML & CSS Live</button>
                        <button type="button" class="lab-env-tab ${envType === 'sql' ? 'active' : ''}" data-lab-env="sql">SQL Studio</button>
                    </div>
                </div>
                <div class="lab-topbar-right" id="lab-topbar-actions"></div>
            </div>
        `;
    }

    function bindTopBarBaseEvents() {
        document.getElementById('lab-toggle-sidebar')?.addEventListener('click', () => {
            LAB_STATE.sidebarCollapsed = !LAB_STATE.sidebarCollapsed;
            const appMain = document.getElementById('app-main');
            if (appMain) appMain.classList.toggle('lab-sidebar-collapsed', LAB_STATE.sidebarCollapsed);
            const btn = document.getElementById('lab-toggle-sidebar');
            if (btn) btn.textContent = LAB_STATE.sidebarCollapsed ? 'Hiện danh mục' : 'Ẩn danh mục';
            setTimeout(() => {
                LAB_STATE.pyEditor?.refresh();
                LAB_STATE.htmlEditor?.refresh();
                LAB_STATE.sqlEditor?.refresh();
            }, 60);
        });

        document.querySelectorAll('.lab-env-tab').forEach(btn => {
            btn.addEventListener('click', () => {
                const targetEnv = btn.dataset.labEnv;
                if (targetEnv && targetEnv !== LAB_STATE.activeEnv) {
                    openTHPTLab(targetEnv);
                }
            });
        });
    }

    function setupSplitter(splitterId, leftPaneId, rightPaneId, iframeId = null) {
        const splitter = document.getElementById(splitterId);
        const leftPane = document.getElementById(leftPaneId);
        const rightPane = document.getElementById(rightPaneId);
        if (!splitter || !leftPane || !rightPane) return;

        let dragging = false;
        let startX = 0;
        let startLeftW = 0;
        let totalW = 0;

        splitter.addEventListener('mousedown', (e) => {
            dragging = true;
            startX = e.clientX;
            startLeftW = leftPane.getBoundingClientRect().width;
            totalW = leftPane.parentElement.getBoundingClientRect().width;
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
            if (iframeId) {
                document.getElementById(iframeId)?.classList.add('dragging-lock');
            }
            e.preventDefault();
        });

        const onMove = (e) => {
            if (!dragging) return;
            const dx = e.clientX - startX;
            const newLeft = Math.max(260, Math.min(totalW - 260, startLeftW + dx));
            leftPane.style.flex = 'none';
            leftPane.style.width = `${newLeft}px`;
            rightPane.style.flex = '1';
        };

        const onUp = () => {
            if (!dragging) return;
            dragging = false;
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            if (iframeId) {
                document.getElementById(iframeId)?.classList.remove('dragging-lock');
            }
            LAB_STATE.pyEditor?.refresh();
            LAB_STATE.htmlEditor?.refresh();
        };

        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    }

    // ========================================================================
    // 1. MÔI TRƯỜNG PYTHON IDE & DEBUGGER
    // ========================================================================

    function renderPythonLab(ws) {
        const savedCode = readLS('py_code', PY_SAMPLES.loop_func.code);
        const savedStdin = readLS('py_stdin', PY_SAMPLES.loop_func.stdin);

        ws.innerHTML = `
            ${buildTopBarHtml('python')}
            <div class="lab-body">
                <div class="lab-split-h">
                    <div class="lab-pane lab-pane-left" id="py-left-pane">
                        <div class="lab-section-head">
                            <span>main.py (Nhấp vào lề trái số dòng để đặt/gỡ Breakpoint ●)</span>
                            <select class="lab-select" id="py-sample-select">
                                <option value="">-- Chọn bài mẫu thực hành --</option>
                                ${Object.entries(PY_SAMPLES).map(([k, v]) => `<option value="${k}">${escapeHtml(v.label)}</option>`).join('')}
                            </select>
                        </div>
                        <div class="lab-editor-wrap">
                            <textarea id="lab-py-textarea"></textarea>
                        </div>
                        <div class="lab-stdin-box">
                            <div class="lab-section-head">
                                <span>Dữ liệu đầu vào (Stdin cho hàm input())</span>
                                <button type="button" class="lab-btn lab-btn-sm" id="py-clear-stdin">Xóa Stdin</button>
                            </div>
                            <textarea id="lab-py-stdin" class="lab-stdin-textarea" placeholder="Nhập các dòng dữ liệu đầu vào tại đây (nếu code có dùng input())..."></textarea>
                        </div>
                    </div>
                    <div class="lab-splitter" id="py-splitter"></div>
                    <div class="lab-pane lab-pane-right" id="py-right-pane">
                        <div class="lab-subtabs">
                            <button type="button" class="lab-subtab active" data-py-tab="console">Kết quả (Console)</button>
                            <button type="button" class="lab-subtab" data-py-tab="debugger">Trình gỡ lỗi (Debug)</button>
                            <button type="button" class="lab-subtab" data-py-tab="diagnostics" id="py-diag-tab-btn">Kiểm tra & Sửa lỗi</button>
                        </div>
                        <div class="lab-panel-scroll" id="py-right-content"></div>
                    </div>
                </div>
            </div>
        `;

        document.getElementById('lab-topbar-actions').innerHTML = `
            <button type="button" class="lab-btn lab-btn-primary" id="lab-py-run">▶ Chạy code</button>
            <button type="button" class="lab-btn lab-btn-debug" id="lab-py-debug">Debug từng bước</button>
            <button type="button" class="lab-btn" id="lab-py-check">Kiểm tra lỗi</button>
            <button type="button" class="lab-btn lab-btn-fix" id="lab-py-fix">Tự sửa lỗi</button>
        `;

        bindTopBarBaseEvents();
        setupSplitter('py-splitter', 'py-left-pane', 'py-right-pane');

        const textarea = document.getElementById('lab-py-textarea');
        textarea.value = savedCode;
        const cm = CodeMirror.fromTextArea(textarea, {
            mode: 'python',
            theme: 'dracula',
            lineNumbers: true,
            styleActiveLine: true,
            matchBrackets: true,
            autoCloseBrackets: true,
            indentUnit: 4,
            tabSize: 4,
            indentWithTabs: false,
            gutters: ['CodeMirror-linenumbers', 'lab-bp-gutter'],
            extraKeys: {
                'Tab': (c) => c.replaceSelection('    ', 'end'),
                'Ctrl-Enter': () => runLabPython(),
                'F6': () => stepDebugPython(1),
            }
        });
        LAB_STATE.pyEditor = cm;

        cm.on('gutterClick', (instance, line) => {
            const info = instance.lineInfo(line);
            const hasBp = info.gutterMarkers && info.gutterMarkers['lab-bp-gutter'];
            if (hasBp) {
                instance.setGutterMarker(line, 'lab-bp-gutter', null);
                LAB_STATE.pyBreakpoints.delete(line + 1);
            } else {
                const marker = document.createElement('div');
                marker.className = 'lab-bp-marker';
                marker.textContent = '●';
                marker.title = `Breakpoint dòng ${line + 1}`;
                instance.setGutterMarker(line, 'lab-bp-gutter', marker);
                LAB_STATE.pyBreakpoints.add(line + 1);
            }
        });

        cm.on('change', () => {
            writeLS('py_code', cm.getValue());
        });

        const stdinEl = document.getElementById('lab-py-stdin');
        stdinEl.value = savedStdin;
        stdinEl.addEventListener('input', () => writeLS('py_stdin', stdinEl.value));

        document.getElementById('py-clear-stdin').addEventListener('click', () => {
            stdinEl.value = '';
            writeLS('py_stdin', '');
        });

        document.getElementById('py-sample-select').addEventListener('change', (e) => {
            const key = e.target.value;
            if (!key || !PY_SAMPLES[key]) return;
            cm.setValue(PY_SAMPLES[key].code);
            stdinEl.value = PY_SAMPLES[key].stdin;
            writeLS('py_code', PY_SAMPLES[key].code);
            writeLS('py_stdin', PY_SAMPLES[key].stdin);
            clearDebugActiveLine();
            clearLineMarks(cm, LAB_STATE.pyErrorLineHandles);
            LAB_STATE.pyLastRun = null;
            LAB_STATE.pyDiagnostics = [];
            LAB_STATE.pyFixChanges = [];
            renderPythonRightPanel();
            e.target.value = '';
        });

        document.querySelectorAll('[data-py-tab]').forEach(btn => {
            btn.addEventListener('click', () => {
                LAB_STATE.pyRightTab = btn.dataset.pyTab;
                renderPythonRightPanel();
            });
        });

        document.getElementById('lab-py-run').addEventListener('click', runLabPython);
        document.getElementById('lab-py-debug').addEventListener('click', startLabPythonDebug);
        document.getElementById('lab-py-check').addEventListener('click', checkLabPython);
        document.getElementById('lab-py-fix').addEventListener('click', autofixLabPython);

        setTimeout(() => cm.refresh(), 50);
        renderPythonRightPanel();
    }

    function clearDebugActiveLine() {
        if (LAB_STATE.pyEditor && LAB_STATE.pyActiveLineHandle !== null) {
            LAB_STATE.pyEditor.removeLineClass(LAB_STATE.pyActiveLineHandle, 'background', 'lab-dbg-active-line');
            LAB_STATE.pyActiveLineHandle = null;
        }
    }

    function setDebugActiveLine(lineNo) {
        clearDebugActiveLine();
        if (LAB_STATE.pyEditor && lineNo >= 1 && lineNo <= LAB_STATE.pyEditor.lineCount()) {
            LAB_STATE.pyActiveLineHandle = LAB_STATE.pyEditor.addLineClass(lineNo - 1, 'background', 'lab-dbg-active-line');
            LAB_STATE.pyEditor.scrollIntoView({ line: lineNo - 1, ch: 0 }, 90);
        }
    }

    function renderPythonRightPanel() {
        document.querySelectorAll('[data-py-tab]').forEach(b => {
            b.classList.toggle('active', b.dataset.pyTab === LAB_STATE.pyRightTab);
        });
        const diagBtn = document.getElementById('py-diag-tab-btn');
        if (diagBtn) {
            const errCnt = LAB_STATE.pyDiagnostics.filter(d => d.severity === 'error').length;
            diagBtn.innerHTML = LAB_STATE.pyDiagnostics.length > 0
                ? `Kiểm tra & Sửa lỗi <span class="lab-subtab-badge ${errCnt === 0 ? 'ok' : ''}">${errCnt || LAB_STATE.pyDiagnostics.length}</span>`
                : 'Kiểm tra & Sửa lỗi';
        }

        const box = document.getElementById('py-right-content');
        if (!box) return;

        if (LAB_STATE.pyRightTab === 'console') {
            const r = LAB_STATE.pyLastRun;
            if (!r) {
                box.innerHTML = `
                    <div class="lab-console-box">
                        <div style="color:var(--text-muted)">Nhấn <strong>▶ Chạy code</strong> (hoặc Ctrl+Enter) để thực thi chương trình Python.<br>Nhấn <strong>Debug từng bước</strong> để theo dõi biến đổi giá trị của từng biến theo từng dòng!</div>
                    </div>
                `;
                return;
            }
            box.innerHTML = `
                <div class="lab-console-box">
                    ${r.output ? `<div class="lab-console-out">${escapeHtml(r.output)}</div>` : (!r.error ? '<div style="color:var(--text-muted)">(Chương trình chạy xong — không có dữ liệu in ra)</div>' : '')}
                    ${r.error ? `<div class="lab-console-err">${escapeHtml(r.error)}</div>` : ''}
                </div>
                ${r.vietnamese_hint ? `
                    <div class="lab-hint-card">
                        <strong>Phân tích lỗi:</strong> ${escapeHtml(r.vietnamese_hint)}
                        <div style="margin-top:8px;">
                            <button type="button" class="lab-btn lab-btn-fix lab-btn-sm" id="py-console-autofix-btn">Thử Tự sửa lỗi ngay</button>
                        </div>
                    </div>
                ` : ''}
                <div class="lab-meta-line">
                    <span>Mã thoát: ${r.return_code}</span>
                    <span>Thời gian thực thi: ${r.time_ms} ms</span>
                </div>
            `;
            document.getElementById('py-console-autofix-btn')?.addEventListener('click', autofixLabPython);
            return;
        }

        if (LAB_STATE.pyRightTab === 'debugger') {
            const steps = LAB_STATE.pyDebugSteps;
            if (!steps || steps.length === 0) {
                box.innerHTML = `
                    <div class="lab-console-box">
                        <div style="color:var(--text-muted)">
                            ${LAB_STATE.pyDebugError ? `<span style="color:#fca5a5">${escapeHtml(LAB_STATE.pyDebugError)}</span>` : 'Nhấn nút <strong>Debug từng bước</strong> trên thanh công cụ để bắt đầu chạy từng dòng và soi biến trong bộ nhớ.'}
                        </div>
                    </div>
                `;
                return;
            }

            const idx = Math.max(0, Math.min(steps.length - 1, LAB_STATE.pyDebugStepIdx));
            const cur = steps[idx];
            const prev = idx > 0 ? steps[idx - 1] : null;
            setDebugActiveLine(cur.line);

            const varEntries = Object.entries(cur.locals || {});
            const varsHtml = varEntries.length === 0
                ? '<tr><td colspan="3" style="text-align:center;color:var(--text-muted)">Chưa có biến cục bộ nào</td></tr>'
                : varEntries.map(([name, meta]) => {
                    const prevVal = prev && prev.locals && prev.locals[name] ? prev.locals[name].value : undefined;
                    const changed = prevVal !== undefined ? prevVal !== meta.value : (idx > 0);
                    return `
                        <tr class="${changed ? 'lab-var-changed' : ''}">
                            <td style="color:#c084fc">${escapeHtml(name)}</td>
                            <td style="color:#7dd3fc">${escapeHtml(meta.type || '')}</td>
                            <td style="color:#a7f3d0">${escapeHtml(meta.value || '')}</td>
                        </tr>
                    `;
                }).join('');

            const stackHtml = (cur.stack || ['<module>']).map(fn => `<span class="lab-stack-pill">${escapeHtml(fn)}</span>`).join('');

            box.innerHTML = `
                <div class="lab-dbg-toolbar">
                    <button type="button" class="lab-btn lab-btn-sm" id="dbg-btn-first" ${idx === 0 ? 'disabled' : ''}>⏮ Đầu</button>
                    <button type="button" class="lab-btn lab-btn-sm" id="dbg-btn-prev" ${idx === 0 ? 'disabled' : ''}>◀ Lùi</button>
                    <button type="button" class="lab-btn lab-btn-primary lab-btn-sm" id="dbg-btn-next" ${idx >= steps.length - 1 ? 'disabled' : ''}>▶ Tiếp (F6)</button>
                    <button type="button" class="lab-btn lab-btn-sm" id="dbg-btn-play">${LAB_STATE.pyDebugAutoTimer ? '⏸ Tạm dừng' : '⏯ Tự chạy'}</button>
                    <button type="button" class="lab-btn lab-btn-debug lab-btn-sm" id="dbg-btn-bp" title="Nhảy tới dòng Breakpoint tiếp theo">⏭ Tới Breakpoint</button>
                </div>
                <div class="lab-dbg-slider-row">
                    <span>Bước ${idx + 1}/${steps.length} (Dòng ${cur.line})</span>
                    <input type="range" class="lab-dbg-slider" id="dbg-step-slider" min="0" max="${steps.length - 1}" value="${idx}">
                </div>
                <div class="lab-dbg-explain">
                    <strong>Dòng ${cur.line}:</strong> ${escapeHtml(cur.explanation || '')}
                </div>
                ${LAB_STATE.pyDebugError ? `<div class="lab-hint-card"><strong>Cảnh báo khi chạy:</strong> ${escapeHtml(LAB_STATE.pyDebugError)}</div>` : ''}
                <div class="lab-dbg-section-title">Ngăn xếp lời gọi hàm (Call Stack)</div>
                <div class="lab-stack-pills">${stackHtml}</div>
                <div class="lab-dbg-section-title">Biến trong bộ nhớ (Tô vàng = vừa thay đổi)</div>
                <table class="lab-var-table">
                    <thead><tr><th>Tên biến</th><th>Kiểu</th><th>Giá trị</th></tr></thead>
                    <tbody>${varsHtml}</tbody>
                </table>
                <div class="lab-dbg-section-title">Màn hình xuất (Stdout tới bước này)</div>
                <div class="lab-console-box" style="min-height:70px;">
                    <div class="lab-console-out">${escapeHtml(cur.stdout || '(chưa in gì)')}</div>
                </div>
            `;

            document.getElementById('dbg-btn-first').onclick = () => { stopPyAutoPlay(); LAB_STATE.pyDebugStepIdx = 0; renderPythonRightPanel(); };
            document.getElementById('dbg-btn-prev').onclick = () => { stopPyAutoPlay(); stepDebugPython(-1); };
            document.getElementById('dbg-btn-next').onclick = () => { stopPyAutoPlay(); stepDebugPython(1); };
            document.getElementById('dbg-btn-play').onclick = togglePyAutoPlay;
            document.getElementById('dbg-btn-bp').onclick = jumpToNextBreakpoint;
            document.getElementById('dbg-step-slider').oninput = (e) => {
                stopPyAutoPlay();
                LAB_STATE.pyDebugStepIdx = parseInt(e.target.value, 10) || 0;
                renderPythonRightPanel();
            };
            return;
        }

        // diagnostics tab
        let html = `
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;flex-wrap:wrap;">
                <span style="font-size:0.82rem;color:var(--text-secondary)">Phân tích cú pháp AST &amp; kiểm tra biến chưa khai báo</span>
                <div style="display:flex;gap:6px;">
                    <button type="button" class="lab-btn lab-btn-sm" id="py-diag-recheck">Quét lại</button>
                    <button type="button" class="lab-btn lab-btn-fix lab-btn-sm" id="py-diag-autofix">Tự sửa lỗi</button>
                </div>
            </div>
        `;

        if (LAB_STATE.pyDiagnostics.length === 0) {
            html += `<div class="lab-fix-log">Không phát hiện lỗi cú pháp hoặc lỗi tên biến nào! Code sẵn sàng chạy.</div>`;
        } else {
            html += `<div class="lab-diag-list">` + LAB_STATE.pyDiagnostics.map(d => `
                <div class="lab-diag-item ${d.severity}" data-jump-line="${d.line}">
                    <div class="lab-diag-head">
                        <span class="lab-diag-line">Dòng ${d.line}</span>
                        <span>${d.severity === 'error' ? 'Lỗi' : 'Cảnh báo'}</span>
                    </div>
                    <div class="lab-diag-msg">${escapeHtml(d.message)}</div>
                    ${d.fix_hint ? `<div class="lab-diag-hint">Gợi ý: ${escapeHtml(d.fix_hint)}</div>` : ''}
                </div>
            `).join('') + `</div>`;
        }

        if (LAB_STATE.pyFixChanges.length > 0) {
            html += `
                <div class="lab-fix-log">
                    <strong>Hệ thống đã tự động sửa các mục sau:</strong>
                    <ul>${LAB_STATE.pyFixChanges.map(c => `<li>${escapeHtml(c)}</li>`).join('')}</ul>
                </div>
            `;
        }

        box.innerHTML = html;
        document.getElementById('py-diag-recheck').onclick = checkLabPython;
        document.getElementById('py-diag-autofix').onclick = autofixLabPython;
        box.querySelectorAll('[data-jump-line]').forEach(el => {
            el.addEventListener('click', () => {
                jumpToEditorLine(LAB_STATE.pyEditor, parseInt(el.dataset.jumpLine, 10));
            });
        });
    }

    function stopPyAutoPlay() {
        if (LAB_STATE.pyDebugAutoTimer) {
            clearInterval(LAB_STATE.pyDebugAutoTimer);
            LAB_STATE.pyDebugAutoTimer = null;
        }
    }

    function stepDebugPython(delta) {
        if (!LAB_STATE.pyDebugSteps.length) return;
        const nextIdx = LAB_STATE.pyDebugStepIdx + delta;
        if (nextIdx >= 0 && nextIdx < LAB_STATE.pyDebugSteps.length) {
            LAB_STATE.pyDebugStepIdx = nextIdx;
            renderPythonRightPanel();
        } else {
            stopPyAutoPlay();
            renderPythonRightPanel();
        }
    }

    function togglePyAutoPlay() {
        if (LAB_STATE.pyDebugAutoTimer) {
            stopPyAutoPlay();
            renderPythonRightPanel();
            return;
        }
        if (LAB_STATE.pyDebugStepIdx >= LAB_STATE.pyDebugSteps.length - 1) {
            LAB_STATE.pyDebugStepIdx = 0;
        }
        LAB_STATE.pyDebugAutoTimer = setInterval(() => {
            if (LAB_STATE.pyDebugStepIdx >= LAB_STATE.pyDebugSteps.length - 1) {
                stopPyAutoPlay();
                renderPythonRightPanel();
                return;
            }
            LAB_STATE.pyDebugStepIdx += 1;
            renderPythonRightPanel();
        }, 480);
        renderPythonRightPanel();
    }

    function jumpToNextBreakpoint() {
        stopPyAutoPlay();
        const steps = LAB_STATE.pyDebugSteps;
        if (!steps.length) return;
        if (LAB_STATE.pyBreakpoints.size === 0) {
            LAB_STATE.pyDebugStepIdx = steps.length - 1;
            renderPythonRightPanel();
            showToast('Chưa đặt Breakpoint (nhấp vào lề trái số dòng để đặt), đã nhảy tới bước cuối.');
            return;
        }
        for (let i = LAB_STATE.pyDebugStepIdx + 1; i < steps.length; i++) {
            if (LAB_STATE.pyBreakpoints.has(steps[i].line)) {
                LAB_STATE.pyDebugStepIdx = i;
                renderPythonRightPanel();
                return;
            }
        }
        LAB_STATE.pyDebugStepIdx = steps.length - 1;
        renderPythonRightPanel();
    }

    async function runLabPython() {
        const cm = LAB_STATE.pyEditor;
        if (!cm) return;
        const btn = document.getElementById('lab-py-run');
        const code = cm.getValue();
        const stdin = document.getElementById('lab-py-stdin')?.value || '';
        clearDebugActiveLine();
        clearLineMarks(cm, LAB_STATE.pyErrorLineHandles);

        btn.disabled = true;
        btn.textContent = 'Đang chạy...';
        try {
            const res = await apiPost('/api/lab/python/run', { code, input_data: stdin });
            LAB_STATE.pyLastRun = res;
            LAB_STATE.pyRightTab = 'console';
            if (res.error_line) {
                highlightErrorLines(cm, [{ severity: 'error', line: res.error_line }], LAB_STATE.pyErrorLineHandles);
            }
            renderPythonRightPanel();
        } catch (e) {
            showToast('Lỗi chạy Python: ' + e.message);
        } finally {
            btn.disabled = false;
            btn.textContent = '▶ Chạy code';
        }
    }

    async function startLabPythonDebug() {
        const cm = LAB_STATE.pyEditor;
        if (!cm) return;
        const btn = document.getElementById('lab-py-debug');
        const code = cm.getValue();
        const stdin = document.getElementById('lab-py-stdin')?.value || '';
        stopPyAutoPlay();
        clearLineMarks(cm, LAB_STATE.pyErrorLineHandles);

        btn.disabled = true;
        btn.textContent = 'Đang trace...';
        try {
            const res = await apiPost('/api/lab/python/debug', { code, input_data: stdin });
            LAB_STATE.pyRightTab = 'debugger';
            if (res.status === 'syntax_error' || (!res.steps || res.steps.length === 0)) {
                LAB_STATE.pyDebugSteps = [];
                LAB_STATE.pyDebugStepIdx = 0;
                LAB_STATE.pyDebugError = res.error || 'Không ghi nhận được bước chạy nào.';
                if (res.error_line) {
                    highlightErrorLines(cm, [{ severity: 'error', line: res.error_line }], LAB_STATE.pyErrorLineHandles);
                }
            } else {
                LAB_STATE.pyDebugSteps = res.steps;
                LAB_STATE.pyDebugStepIdx = 0;
                LAB_STATE.pyDebugError = res.error || '';
            }
            renderPythonRightPanel();
        } catch (e) {
            showToast('Lỗi Debug: ' + e.message);
        } finally {
            btn.disabled = false;
            btn.textContent = 'Debug từng bước';
        }
    }

    async function checkLabPython() {
        const cm = LAB_STATE.pyEditor;
        if (!cm) return;
        const code = cm.getValue();
        const stdin = document.getElementById('lab-py-stdin')?.value || '';
        try {
            const res = await apiPost('/api/lab/python/check', { code, input_data: stdin });
            LAB_STATE.pyDiagnostics = res.diagnostics || [];
            LAB_STATE.pyFixChanges = [];
            LAB_STATE.pyRightTab = 'diagnostics';
            highlightErrorLines(cm, LAB_STATE.pyDiagnostics, LAB_STATE.pyErrorLineHandles);
            renderPythonRightPanel();
        } catch (e) {
            showToast('Lỗi kiểm tra: ' + e.message);
        }
    }

    async function autofixLabPython() {
        const cm = LAB_STATE.pyEditor;
        if (!cm) return;
        const code = cm.getValue();
        try {
            const res = await apiPost('/api/lab/python/autofix', { code });
            if (res.changed) {
                const lastLine = Math.max(0, cm.lineCount() - 1);
                const lastCh = cm.getLine(lastLine).length;
                cm.replaceRange(res.fixed_code, { line: 0, ch: 0 }, { line: lastLine, ch: lastCh });
                writeLS('py_code', res.fixed_code);
                showToast(`Đã tự động sửa ${res.changes.length || 1} lỗi trong code Python!`);
            } else {
                showToast(res.valid ? 'Code Python đã sạch lỗi!' : 'Không có lỗi tự sửa được, hãy xem chi tiết ở bảng Kiểm tra.');
            }
            LAB_STATE.pyFixChanges = res.changes || [];
            LAB_STATE.pyDiagnostics = res.diagnostics || [];
            LAB_STATE.pyRightTab = 'diagnostics';
            highlightErrorLines(cm, LAB_STATE.pyDiagnostics, LAB_STATE.pyErrorLineHandles);
            renderPythonRightPanel();
        } catch (e) {
            showToast('Lỗi tự sửa Python: ' + e.message);
        }
    }

    // ========================================================================
    // 2. MÔI TRƯỜNG HTML & CSS LIVE PREVIEW
    // ========================================================================

    function renderHtmlLab(ws) {
        LAB_STATE.htmlFiles.html = readLS('html_index', HTML_SAMPLES.profile.html);
        LAB_STATE.htmlFiles.css = readLS('html_css', HTML_SAMPLES.profile.css);
        LAB_STATE.htmlFiles.js = readLS('html_js', HTML_SAMPLES.profile.js);

        ws.innerHTML = `
            ${buildTopBarHtml('html')}
            <div class="lab-body">
                <div class="lab-split-h">
                    <div class="lab-pane lab-pane-left" id="html-left-pane">
                        <div class="lab-html-filetabs">
                            <button type="button" class="lab-file-tab active" data-html-file="html">index.html</button>
                            <button type="button" class="lab-file-tab" data-html-file="css">style.css</button>
                            <button type="button" class="lab-file-tab" data-html-file="js">script.js</button>
                            <div style="margin-left:auto;display:flex;align-items:center;gap:6px;">
                                <select class="lab-select" id="html-sample-select">
                                    <option value="">-- Mẫu giao diện Web --</option>
                                    ${Object.entries(HTML_SAMPLES).map(([k, v]) => `<option value="${k}">${escapeHtml(v.label)}</option>`).join('')}
                                </select>
                            </div>
                        </div>
                        <div class="lab-editor-wrap">
                            <textarea id="lab-html-textarea"></textarea>
                        </div>
                        <div class="lab-html-drawer ${LAB_STATE.htmlDrawerCollapsed ? 'collapsed' : ''}" id="html-bottom-drawer">
                            <div class="lab-subtabs" style="padding-top:2px;">
                                <button type="button" class="lab-subtab active" data-html-dtab="diagnostics" id="html-diag-tab-btn">Kiểm tra lỗi</button>
                                <button type="button" class="lab-subtab" data-html-dtab="console" id="html-console-tab-btn">Console Web</button>
                                <button type="button" class="lab-btn lab-btn-sm" id="html-drawer-toggle" style="margin-left:auto;margin-bottom:3px;">
                                    ${LAB_STATE.htmlDrawerCollapsed ? '▲ Mở' : '▼ Thu gọn'}
                                </button>
                            </div>
                            <div class="lab-panel-scroll" id="html-drawer-content"></div>
                        </div>
                    </div>

                    <div class="lab-splitter" id="html-splitter"></div>

                    <div class="lab-pane lab-pane-right" id="html-right-pane">
                        <div class="lab-section-head">
                            <span>Xem trước trực tiếp (Live Preview)</span>
                            <div style="display:flex;gap:5px;align-items:center;">
                                <button type="button" class="lab-btn lab-btn-sm ${LAB_STATE.htmlViewport === 'desktop' ? 'lab-btn-primary' : ''}" data-vp="desktop">Desktop</button>
                                <button type="button" class="lab-btn lab-btn-sm ${LAB_STATE.htmlViewport === 'tablet' ? 'lab-btn-primary' : ''}" data-vp="tablet">Tablet</button>
                                <button type="button" class="lab-btn lab-btn-sm ${LAB_STATE.htmlViewport === 'mobile' ? 'lab-btn-primary' : ''}" data-vp="mobile">Mobile</button>
                                <button type="button" class="lab-btn lab-btn-sm" id="html-refresh-preview">Làm mới</button>
                            </div>
                        </div>
                        <div class="lab-preview-shell">
                            <div class="lab-preview-frame-wrap ${LAB_STATE.htmlViewport}" id="html-preview-wrap">
                                <iframe id="lab-html-iframe" class="lab-preview-iframe" sandbox="allow-scripts allow-forms allow-modals"></iframe>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        `;

        document.getElementById('lab-topbar-actions').innerHTML = `
            <label style="display:inline-flex;align-items:center;gap:5px;font-size:0.78rem;color:var(--text-secondary);cursor:pointer;">
                <input type="checkbox" id="html-autorun-chk" ${LAB_STATE.htmlAutoRun ? 'checked' : ''}> Tự động cập nhật
            </label>
            <button type="button" class="lab-btn lab-btn-primary" id="html-run-btn">▶ Cập nhật Preview</button>
            <button type="button" class="lab-btn" id="html-check-btn">Kiểm tra lỗi</button>
            <button type="button" class="lab-btn lab-btn-fix" id="html-fix-btn">Tự sửa lỗi</button>
        `;

        bindTopBarBaseEvents();
        setupSplitter('html-splitter', 'html-left-pane', 'html-right-pane', 'lab-html-iframe');

        const textarea = document.getElementById('lab-html-textarea');
        textarea.value = LAB_STATE.htmlFiles[LAB_STATE.htmlActiveFile] || '';
        const cm = CodeMirror.fromTextArea(textarea, {
            mode: 'htmlmixed',
            theme: 'dracula',
            lineNumbers: true,
            styleActiveLine: true,
            matchBrackets: true,
            autoCloseBrackets: true,
            autoCloseTags: true,
            indentUnit: 4,
            tabSize: 4,
            extraKeys: {
                'Tab': (c) => c.replaceSelection('    ', 'end'),
                'Ctrl-Enter': () => updateHtmlPreview(true),
            }
        });
        LAB_STATE.htmlEditor = cm;

        cm.on('change', () => {
            const val = cm.getValue();
            LAB_STATE.htmlFiles[LAB_STATE.htmlActiveFile] = val;
            writeLS(LAB_STATE.htmlActiveFile === 'html' ? 'html_index' : (LAB_STATE.htmlActiveFile === 'css' ? 'html_css' : 'html_js'), val);
            if (LAB_STATE.htmlAutoRun) {
                clearTimeout(LAB_STATE.htmlDebounceTimer);
                LAB_STATE.htmlDebounceTimer = setTimeout(() => updateHtmlPreview(false), 260);
            }
        });

        document.querySelectorAll('[data-html-file]').forEach(btn => {
            btn.addEventListener('click', () => {
                const fileKey = btn.dataset.htmlFile;
                if (fileKey === LAB_STATE.htmlActiveFile) return;
                LAB_STATE.htmlFiles[LAB_STATE.htmlActiveFile] = cm.getValue();
                LAB_STATE.htmlActiveFile = fileKey;
                document.querySelectorAll('[data-html-file]').forEach(b => b.classList.toggle('active', b.dataset.htmlFile === fileKey));
                const modeMap = { html: 'htmlmixed', css: 'css', js: 'javascript' };
                cm.setOption('mode', modeMap[fileKey] || 'htmlmixed');
                cm.setValue(LAB_STATE.htmlFiles[fileKey] || '');
                setTimeout(() => cm.refresh(), 30);
            });
        });

        document.getElementById('html-sample-select').addEventListener('change', (e) => {
            const k = e.target.value;
            if (!k || !HTML_SAMPLES[k]) return;
            LAB_STATE.htmlFiles = { ...HTML_SAMPLES[k] };
            writeLS('html_index', LAB_STATE.htmlFiles.html);
            writeLS('html_css', LAB_STATE.htmlFiles.css);
            writeLS('html_js', LAB_STATE.htmlFiles.js);
            cm.setValue(LAB_STATE.htmlFiles[LAB_STATE.htmlActiveFile] || '');
            LAB_STATE.htmlDiagnostics = [];
            LAB_STATE.htmlFixChanges = [];
            LAB_STATE.htmlConsoleLogs = [];
            updateHtmlPreview(true);
            renderHtmlDrawer();
            e.target.value = '';
        });

        document.getElementById('html-autorun-chk').addEventListener('change', (e) => {
            LAB_STATE.htmlAutoRun = e.target.checked;
        });

        document.getElementById('html-run-btn').addEventListener('click', () => updateHtmlPreview(true));
        document.getElementById('html-refresh-preview').addEventListener('click', () => updateHtmlPreview(true));
        document.getElementById('html-check-btn').addEventListener('click', checkLabHtml);
        document.getElementById('html-fix-btn').addEventListener('click', autofixLabHtml);

        document.querySelectorAll('[data-vp]').forEach(btn => {
            btn.addEventListener('click', () => {
                LAB_STATE.htmlViewport = btn.dataset.vp;
                const wrap = document.getElementById('html-preview-wrap');
                if (wrap) wrap.className = `lab-preview-frame-wrap ${LAB_STATE.htmlViewport}`;
                document.querySelectorAll('[data-vp]').forEach(b => b.classList.toggle('lab-btn-primary', b.dataset.vp === LAB_STATE.htmlViewport));
            });
        });

        document.querySelectorAll('[data-html-dtab]').forEach(btn => {
            btn.addEventListener('click', () => {
                LAB_STATE.htmlDrawerTab = btn.dataset.htmlDtab;
                if (LAB_STATE.htmlDrawerCollapsed) {
                    LAB_STATE.htmlDrawerCollapsed = false;
                    document.getElementById('html-bottom-drawer')?.classList.remove('collapsed');
                }
                renderHtmlDrawer();
            });
        });

        document.getElementById('html-drawer-toggle').addEventListener('click', () => {
            LAB_STATE.htmlDrawerCollapsed = !LAB_STATE.htmlDrawerCollapsed;
            document.getElementById('html-bottom-drawer')?.classList.toggle('collapsed', LAB_STATE.htmlDrawerCollapsed);
            document.getElementById('html-drawer-toggle').textContent = LAB_STATE.htmlDrawerCollapsed ? '▲ Mở' : '▼ Thu gọn';
        });

        setTimeout(() => cm.refresh(), 50);
        updateHtmlPreview(true);
        renderHtmlDrawer();
    }

    function composeHtmlDocument(htmlRaw, cssRaw, jsRaw) {
        const bridgeScript = `
<script>
(function(){
    function relay(kind, msg){
        try { parent.postMessage({ source: 'onhsg-html-preview', kind: kind, message: String(msg) }, '*'); } catch(e){}
    }
    var origLog = console.log, origErr = console.error, origWarn = console.warn;
    console.log = function(){ relay('log', Array.from(arguments).join(' ')); origLog.apply(console, arguments); };
    console.warn = function(){ relay('warn', Array.from(arguments).join(' ')); origWarn.apply(console, arguments); };
    console.error = function(){ relay('error', Array.from(arguments).join(' ')); origErr.apply(console, arguments); };
    window.onerror = function(msg, src, line){ relay('error', 'Lỗi JS dòng ' + line + ': ' + msg); };
    document.addEventListener('submit', function(ev){
        if (!ev.defaultPrevented) {
            ev.preventDefault();
            var form = ev.target;
            var data = {};
            if (form && window.FormData) {
                new FormData(form).forEach(function(v, k){ data[k] = v; });
            }
            relay('log', 'Đã gửi biểu mẫu (mô phỏng): ' + JSON.stringify(data));
        }
    });
})();
<\/script>`;
        let doc = htmlRaw || '';
        const styleTag = cssRaw && cssRaw.trim() ? `<style>\n${cssRaw}\n</style>` : '';
        const scriptTag = jsRaw && jsRaw.trim() ? `<script>\n${jsRaw}\n<\/script>` : '';

        if (/<\/head>/i.test(doc)) {
            doc = doc.replace(/<\/head>/i, `${styleTag}\n${bridgeScript}\n</head>`);
        } else {
            doc = `${styleTag}\n${bridgeScript}\n${doc}`;
        }

        if (/<\/body>/i.test(doc)) {
            doc = doc.replace(/<\/body>/i, `${scriptTag}\n</body>`);
        } else {
            doc = `${doc}\n${scriptTag}`;
        }
        return doc;
    }

    function updateHtmlPreview(clearLogs = false) {
        const iframe = document.getElementById('lab-html-iframe');
        if (!iframe) return;
        if (clearLogs) {
            LAB_STATE.htmlConsoleLogs = [];
        }
        iframe.srcdoc = composeHtmlDocument(LAB_STATE.htmlFiles.html, LAB_STATE.htmlFiles.css, LAB_STATE.htmlFiles.js);
        if (clearLogs && LAB_STATE.htmlDrawerTab === 'console') {
            renderHtmlDrawer();
        }
    }

    window.addEventListener('message', (ev) => {
        if (ev.data && ev.data.source === 'onhsg-html-preview') {
            LAB_STATE.htmlConsoleLogs.push({ kind: ev.data.kind, message: ev.data.message });
            if (LAB_STATE.htmlConsoleLogs.length > 50) LAB_STATE.htmlConsoleLogs.shift();
            if (LAB_STATE.activeEnv === 'html') {
                renderHtmlDrawer();
            }
        }
    });

    function renderHtmlDrawer() {
        document.querySelectorAll('[data-html-dtab]').forEach(b => {
            b.classList.toggle('active', b.dataset.htmlDtab === LAB_STATE.htmlDrawerTab);
        });
        const diagBtn = document.getElementById('html-diag-tab-btn');
        if (diagBtn) {
            const cnt = LAB_STATE.htmlDiagnostics.length;
            const errCnt = LAB_STATE.htmlDiagnostics.filter(d => d.severity === 'error').length;
            diagBtn.innerHTML = cnt > 0 ? `Kiểm tra lỗi <span class="lab-subtab-badge ${errCnt === 0 ? 'ok' : ''}">${cnt}</span>` : 'Kiểm tra lỗi';
        }
        const conBtn = document.getElementById('html-console-tab-btn');
        if (conBtn) {
            const cCnt = LAB_STATE.htmlConsoleLogs.length;
            conBtn.innerHTML = cCnt > 0 ? `Console Web <span class="lab-subtab-badge ok">${cCnt}</span>` : 'Console Web';
        }

        const box = document.getElementById('html-drawer-content');
        if (!box) return;

        if (LAB_STATE.htmlDrawerTab === 'console') {
            if (LAB_STATE.htmlConsoleLogs.length === 0) {
                box.innerHTML = `<div style="color:var(--text-muted);font-size:0.8rem;">Chưa có log JavaScript hoặc sự kiện gửi Form nào.</div>`;
                return;
            }
            box.innerHTML = LAB_STATE.htmlConsoleLogs.map(item => `
                <div style="font-family:'JetBrains Mono',monospace;font-size:12px;padding:3px 0;color:${item.kind === 'error' ? '#fca5a5' : (item.kind === 'warn' ? '#fde68a' : '#a7f3d0')}">
                    [${escapeHtml(item.kind.toUpperCase())}] ${escapeHtml(item.message)}
                </div>
            `).join('');
            return;
        }

        let html = '';
        if (LAB_STATE.htmlDiagnostics.length === 0 && LAB_STATE.htmlFixChanges.length === 0) {
            html = `<div style="color:var(--text-muted);font-size:0.8rem;">Nhấn <strong>Kiểm tra lỗi</strong> để kiểm tra thẻ đóng mở HTML &amp; cú pháp CSS, hoặc <strong>Tự sửa lỗi</strong> để hệ thống tự khắc phục.</div>`;
        } else if (LAB_STATE.htmlDiagnostics.length === 0) {
            html = `<div class="lab-fix-log" style="margin-top:0;">Cấu trúc HTML &amp; CSS hợp lệ, không phát hiện lỗi!</div>`;
        } else {
            html = `<div class="lab-diag-list">` + LAB_STATE.htmlDiagnostics.map(d => `
                <div class="lab-diag-item ${d.severity}" data-html-jump-file="${escapeHtml(d.file)}" data-html-jump-line="${d.line}">
                    <div class="lab-diag-head">
                        <span class="lab-diag-line">${escapeHtml(d.file)} : Dòng ${d.line}</span>
                        <span>${d.severity === 'error' ? 'Lỗi' : 'Cảnh báo'}</span>
                    </div>
                    <div class="lab-diag-msg">${escapeHtml(d.message)}</div>
                    ${d.fix_hint ? `<div class="lab-diag-hint">Gợi ý: ${escapeHtml(d.fix_hint)}</div>` : ''}
                </div>
            `).join('') + `</div>`;
        }

        if (LAB_STATE.htmlFixChanges.length > 0) {
            html += `
                <div class="lab-fix-log">
                    <strong>Các điểm đã tự động sửa:</strong>
                    <ul>${LAB_STATE.htmlFixChanges.map(c => `<li>${escapeHtml(c)}</li>`).join('')}</ul>
                </div>
            `;
        }
        box.innerHTML = html;
        box.querySelectorAll('[data-html-jump-line]').forEach(el => {
            el.addEventListener('click', () => {
                const targetFile = (el.dataset.htmlJumpFile || '').includes('style.css') ? 'css' : 'html';
                if (targetFile !== LAB_STATE.htmlActiveFile) {
                    document.querySelector(`[data-html-file="${targetFile}"]`)?.click();
                }
                setTimeout(() => jumpToEditorLine(LAB_STATE.htmlEditor, parseInt(el.dataset.htmlJumpLine, 10)), 50);
            });
        });
    }

    async function checkLabHtml() {
        try {
            const res = await apiPost('/api/lab/html/check', LAB_STATE.htmlFiles);
            LAB_STATE.htmlDiagnostics = res.diagnostics || [];
            LAB_STATE.htmlFixChanges = [];
            LAB_STATE.htmlDrawerTab = 'diagnostics';
            LAB_STATE.htmlDrawerCollapsed = false;
            document.getElementById('html-bottom-drawer')?.classList.remove('collapsed');
            renderHtmlDrawer();
        } catch (e) {
            showToast('Lỗi kiểm tra HTML/CSS: ' + e.message);
        }
    }

    async function autofixLabHtml() {
        try {
            const res = await apiPost('/api/lab/html/autofix', LAB_STATE.htmlFiles);
            if (res.changed) {
                LAB_STATE.htmlFiles = { html: res.html, css: res.css, js: res.js };
                writeLS('html_index', res.html);
                writeLS('html_css', res.css);
                writeLS('html_js', res.js);
                const cm = LAB_STATE.htmlEditor;
                if (cm) {
                    const nextText = LAB_STATE.htmlFiles[LAB_STATE.htmlActiveFile] || '';
                    const lastLine = Math.max(0, cm.lineCount() - 1);
                    const lastCh = cm.getLine(lastLine).length;
                    cm.replaceRange(nextText, { line: 0, ch: 0 }, { line: lastLine, ch: lastCh });
                }
                updateHtmlPreview(true);
                showToast(`Đã tự động sửa ${res.changes.length || 1} lỗi HTML/CSS!`);
            } else {
                showToast(res.valid ? 'Mã HTML & CSS đã chuẩn, không có lỗi cần sửa!' : 'Chưa tự sửa được thêm, hãy kiểm tra thông báo chi tiết.');
            }
            LAB_STATE.htmlFixChanges = res.changes || [];
            LAB_STATE.htmlDiagnostics = res.diagnostics || [];
            LAB_STATE.htmlDrawerTab = 'diagnostics';
            LAB_STATE.htmlDrawerCollapsed = false;
            document.getElementById('html-bottom-drawer')?.classList.remove('collapsed');
            renderHtmlDrawer();
        } catch (e) {
            showToast('Lỗi tự sửa HTML/CSS: ' + e.message);
        }
    }

    // ========================================================================
    // 3. MÔI TRƯỜNG HỆ QTCSDL SQL STUDIO
    // ========================================================================

    async function renderSqlLab(ws) {
        const savedSql = readLS('sql_code', SQL_SNIPPETS[0].sql);
        LAB_STATE.sqlPreset = readLS('sql_preset', 'hoc_sinh');

        ws.innerHTML = `
            ${buildTopBarHtml('sql')}
            <div class="lab-body">
                <div class="lab-sql-layout">
                    <aside class="lab-sql-schema">
                        <div class="lab-section-head">
                            <span>Cấu trúc CSDL</span>
                            <button type="button" class="lab-btn lab-btn-sm lab-btn-primary" id="sql-btn-new-table">+ Tạo bảng</button>
                        </div>
                        <div style="padding:8px;border-bottom:1px solid var(--border-subtle);display:flex;gap:6px;flex-direction:column;">
                            <select class="lab-select" id="sql-preset-select" style="width:100%;">
                                <option value="hoc_sinh">Quản lý Học sinh & Điểm thi</option>
                                <option value="thu_vien">Quản lý Thư viện</option>
                                <option value="ban_hang">Quản lý Bán hàng</option>
                                <option value="empty">CSDL Trống (Tự tạo)</option>
                            </select>
                            <button type="button" class="lab-btn lab-btn-sm" id="sql-btn-reset-db">Đặt lại CSDL mẫu</button>
                        </div>
                        <div class="lab-panel-scroll" id="sql-schema-tree" style="padding:8px;">
                            <div style="color:var(--text-muted);font-size:0.78rem;text-align:center;padding:16px;">Đang khởi tạo CSDL...</div>
                        </div>
                    </aside>

                    <div class="lab-sql-main">
                        <div class="lab-sql-top">
                            <div class="lab-subtabs" style="justify-content:space-between;">
                                <div style="display:flex;gap:2px;">
                                    <button type="button" class="lab-subtab active" data-sql-toptab="editor">Trình soạn lệnh SQL</button>
                                    <button type="button" class="lab-subtab" data-sql-toptab="builder">Thiết kế &amp; Tạo bảng</button>
                                    <button type="button" class="lab-subtab" data-sql-toptab="grid">Nhập &amp; Sửa dữ liệu</button>
                                </div>
                                <div style="display:flex;gap:6px;align-items:center;padding-bottom:4px;">
                                    <select class="lab-select" id="sql-snippet-select">
                                        <option value="">-- Chèn câu lệnh mẫu --</option>
                                        ${SQL_SNIPPETS.map((s, idx) => `<option value="${idx}">${escapeHtml(s.label)}</option>`).join('')}
                                    </select>
                                </div>
                            </div>
                            <div id="sql-top-editor-pane" class="lab-editor-wrap">
                                <textarea id="lab-sql-textarea"></textarea>
                            </div>
                            <div id="sql-top-builder-pane" class="lab-builder-box hidden"></div>
                            <div id="sql-top-grid-pane" class="lab-builder-box hidden"></div>
                        </div>

                        <div class="lab-sql-bottom">
                            <div class="lab-subtabs">
                                <button type="button" class="lab-subtab active" data-sql-btab="results">Kết quả truy vấn</button>
                                <button type="button" class="lab-subtab" data-sql-btab="messages">Nhật ký SQL</button>
                                <button type="button" class="lab-subtab" data-sql-btab="diagnostics" id="sql-diag-tab-btn">Kiểm tra & Sửa lỗi</button>
                            </div>
                            <div class="lab-panel-scroll" id="sql-bottom-content"></div>
                        </div>
                    </div>
                </div>
            </div>
        `;

        document.getElementById('lab-topbar-actions').innerHTML = `
            <button type="button" class="lab-btn lab-btn-primary" id="sql-run-btn" title="Chạy đoạn bôi đen hoặc toàn bộ (Ctrl+Enter)">▶ Chạy SQL</button>
            <button type="button" class="lab-btn" id="sql-check-btn">Kiểm tra lỗi</button>
            <button type="button" class="lab-btn lab-btn-fix" id="sql-fix-btn">Tự sửa lỗi</button>
        `;

        bindTopBarBaseEvents();

        const textarea = document.getElementById('lab-sql-textarea');
        textarea.value = savedSql;
        const cm = CodeMirror.fromTextArea(textarea, {
            mode: 'text/x-sql',
            theme: 'dracula',
            lineNumbers: true,
            styleActiveLine: true,
            matchBrackets: true,
            autoCloseBrackets: true,
            indentUnit: 4,
            tabSize: 4,
            extraKeys: {
                'Ctrl-Enter': () => runLabSql(),
            }
        });
        LAB_STATE.sqlEditor = cm;
        cm.on('change', () => writeLS('sql_code', cm.getValue()));

        const presetSel = document.getElementById('sql-preset-select');
        presetSel.value = LAB_STATE.sqlPreset;
        presetSel.addEventListener('change', async () => {
            LAB_STATE.sqlPreset = presetSel.value;
            writeLS('sql_preset', LAB_STATE.sqlPreset);
            await initSqlDb(true);
        });

        document.getElementById('sql-btn-reset-db').addEventListener('click', () => initSqlDb(true));
        document.getElementById('sql-btn-new-table').addEventListener('click', () => {
            LAB_STATE.sqlTopTab = 'builder';
            syncSqlTopTab();
        });

        document.getElementById('sql-snippet-select').addEventListener('change', (e) => {
            const idx = parseInt(e.target.value, 10);
            if (!Number.isNaN(idx) && SQL_SNIPPETS[idx]) {
                cm.setValue(SQL_SNIPPETS[idx].sql);
                writeLS('sql_code', SQL_SNIPPETS[idx].sql);
                LAB_STATE.sqlTopTab = 'editor';
                syncSqlTopTab();
            }
            e.target.value = '';
        });

        document.querySelectorAll('[data-sql-toptab]').forEach(btn => {
            btn.addEventListener('click', () => {
                LAB_STATE.sqlTopTab = btn.dataset.sqlToptab;
                syncSqlTopTab();
            });
        });

        document.querySelectorAll('[data-sql-btab]').forEach(btn => {
            btn.addEventListener('click', () => {
                LAB_STATE.sqlBottomTab = btn.dataset.sqlBtab;
                renderSqlBottom();
            });
        });

        document.getElementById('sql-run-btn').addEventListener('click', runLabSql);
        document.getElementById('sql-check-btn').addEventListener('click', checkLabSql);
        document.getElementById('sql-fix-btn').addEventListener('click', autofixLabSql);

        setTimeout(() => cm.refresh(), 50);
        await initSqlDb(false);
        syncSqlTopTab();
        renderSqlBottom();
    }

    async function initSqlDb(forceReset = false) {
        const snapshot = forceReset ? null : readLS('sql_snapshot', null);
        try {
            const res = await apiPost('/api/lab/sql/init', {
                preset: LAB_STATE.sqlPreset,
                snapshot_sql: snapshot,
                force_reset: forceReset,
            });
            LAB_STATE.sqlSchema = res.schema || [];
            LAB_STATE.sqlSampleQueries = res.sample_queries || [];
            if (res.snapshot_sql !== undefined) writeLS('sql_snapshot', res.snapshot_sql || '');
            if (!LAB_STATE.sqlSelectedTable || !LAB_STATE.sqlSchema.some(t => t.name === LAB_STATE.sqlSelectedTable)) {
                LAB_STATE.sqlSelectedTable = LAB_STATE.sqlSchema[0]?.name || '';
            }
            if (forceReset && LAB_STATE.sqlSampleQueries.length > 0 && LAB_STATE.sqlEditor) {
                LAB_STATE.sqlEditor.setValue(LAB_STATE.sqlSampleQueries[0].sql);
                writeLS('sql_code', LAB_STATE.sqlSampleQueries[0].sql);
            }
            renderSqlSchemaTree();
            if (LAB_STATE.sqlTopTab === 'builder') renderSqlBuilder();
            if (LAB_STATE.sqlTopTab === 'grid') renderSqlDataGrid();
            if (forceReset) showToast('Đã nạp lại CSDL mẫu thành công!');
        } catch (e) {
            showToast('Lỗi khởi tạo SQL: ' + e.message);
        }
    }

    function renderSqlSchemaTree() {
        const tree = document.getElementById('sql-schema-tree');
        if (!tree) return;
        if (!LAB_STATE.sqlSchema.length) {
            tree.innerHTML = `
                <div style="color:var(--text-muted);font-size:0.78rem;text-align:center;padding:18px 8px;">
                    CSDL hiện chưa có bảng nào.<br><br>
                    Nhấn <strong>+ Tạo bảng</strong> hoặc viết lệnh <code>CREATE TABLE</code> để tạo bảng mới!
                </div>
            `;
            return;
        }

        tree.innerHTML = LAB_STATE.sqlSchema.map(tbl => {
            const expanded = LAB_STATE.sqlExpandedTables.has(tbl.name);
            const colsHtml = (tbl.columns || []).map(c => `
                <div class="lab-schema-col-row">
                    <span>
                        ${c.pk ? '<span class="lab-col-badge pk">PK</span>' : ''}
                        ${c.fk ? `<span class="lab-col-badge fk" title="Tham chiếu ${escapeHtml(c.fk.ref_table)}.${escapeHtml(c.fk.ref_col)}">FK</span>` : ''}
                        <span style="color:var(--text-primary)">${escapeHtml(c.name)}</span>
                    </span>
                    <span style="color:var(--text-muted)">${escapeHtml(c.type)}</span>
                </div>
            `).join('');

            return `
                <div class="lab-schema-table">
                    <div class="lab-schema-table-head" data-toggle-tbl="${escapeHtml(tbl.name)}">
                        <span>${expanded ? '▾' : '▸'} ${escapeHtml(tbl.name)}</span>
                        <span style="font-size:0.7rem;color:var(--text-muted);font-weight:500;">${tbl.row_count} dòng</span>
                    </div>
                    <div class="lab-schema-table-actions">
                        <button type="button" class="lab-btn lab-btn-sm" data-grid-tbl="${escapeHtml(tbl.name)}">Dữ liệu</button>
                        <button type="button" class="lab-btn lab-btn-sm" data-select-tbl="${escapeHtml(tbl.name)}">SELECT *</button>
                        <button type="button" class="lab-btn lab-btn-danger lab-btn-sm" data-drop-tbl="${escapeHtml(tbl.name)}">Xóa</button>
                    </div>
                    ${expanded ? `<div class="lab-schema-cols">${colsHtml}</div>` : ''}
                </div>
            `;
        }).join('');

        tree.querySelectorAll('[data-toggle-tbl]').forEach(el => {
            el.addEventListener('click', () => {
                const nm = el.dataset.toggleTbl;
                if (LAB_STATE.sqlExpandedTables.has(nm)) LAB_STATE.sqlExpandedTables.delete(nm);
                else LAB_STATE.sqlExpandedTables.add(nm);
                renderSqlSchemaTree();
            });
        });

        tree.querySelectorAll('[data-grid-tbl]').forEach(btn => {
            btn.addEventListener('click', () => {
                LAB_STATE.sqlSelectedTable = btn.dataset.gridTbl;
                LAB_STATE.sqlTopTab = 'grid';
                LAB_STATE.sqlGridEditingKey = null;
                syncSqlTopTab();
            });
        });

        tree.querySelectorAll('[data-select-tbl]').forEach(btn => {
            btn.addEventListener('click', () => {
                const nm = btn.dataset.selectTbl;
                if (LAB_STATE.sqlEditor) {
                    const q = `SELECT * FROM ${nm};`;
                    LAB_STATE.sqlEditor.setValue(q);
                    writeLS('sql_code', q);
                    LAB_STATE.sqlTopTab = 'editor';
                    syncSqlTopTab();
                    runLabSql();
                }
            });
        });

        tree.querySelectorAll('[data-drop-tbl]').forEach(btn => {
            btn.addEventListener('click', async () => {
                const nm = btn.dataset.dropTbl;
                const ok = await showModernDialog({
                    title: 'Xác nhận xóa bảng',
                    message: `Em có chắc muốn xóa vĩnh viễn bảng <strong>${escapeHtml(nm)}</strong> và toàn bộ dữ liệu bên trong?`,
                    type: 'warning',
                    showCancel: true,
                    confirmText: 'Xóa bảng',
                    cancelText: 'Hủy'
                });
                if (!ok) return;
                await executeRawSqlDirect(`DROP TABLE IF EXISTS "${nm.replace(/"/g, '""')}";`);
            });
        });
    }

    function syncSqlTopTab() {
        document.querySelectorAll('[data-sql-toptab]').forEach(b => {
            b.classList.toggle('active', b.dataset.sqlToptab === LAB_STATE.sqlTopTab);
        });
        const edPane = document.getElementById('sql-top-editor-pane');
        const bldPane = document.getElementById('sql-top-builder-pane');
        const grdPane = document.getElementById('sql-top-grid-pane');
        edPane?.classList.toggle('hidden', LAB_STATE.sqlTopTab !== 'editor');
        bldPane?.classList.toggle('hidden', LAB_STATE.sqlTopTab !== 'builder');
        grdPane?.classList.toggle('hidden', LAB_STATE.sqlTopTab !== 'grid');

        if (LAB_STATE.sqlTopTab === 'editor') {
            setTimeout(() => LAB_STATE.sqlEditor?.refresh(), 40);
        } else if (LAB_STATE.sqlTopTab === 'builder') {
            renderSqlBuilder();
        } else if (LAB_STATE.sqlTopTab === 'grid') {
            renderSqlDataGrid();
        }
    }

    function generateBuilderPreviewSql() {
        const tbl = (LAB_STATE.sqlBuilderTableName || 'BANG_MOI').trim();
        const cols = LAB_STATE.sqlBuilderCols || [];
        const pkCols = cols.filter(c => c.is_pk && c.name.trim()).map(c => c.name.trim());
        const lines = [];
        const fks = [];
        let inlinePk = false;

        cols.forEach(c => {
            const nm = c.name.trim();
            if (!nm) return;
            const parts = [nm, c.data_type || 'TEXT'];
            if (c.is_pk && c.auto_inc && c.data_type === 'INTEGER' && pkCols.length === 1) {
                parts.push('PRIMARY KEY AUTOINCREMENT');
                inlinePk = true;
            } else {
                if (c.not_null && !c.is_pk) parts.push('NOT NULL');
                if (c.unique && !c.is_pk) parts.push('UNIQUE');
                if (c.default_val && c.default_val.trim()) parts.push(`DEFAULT ${c.default_val.trim()}`);
            }
            lines.push('    ' + parts.join(' '));
            if (c.fk_table && c.fk_column) {
                fks.push(`    FOREIGN KEY (${nm}) REFERENCES ${c.fk_table}(${c.fk_column})`);
            }
        });
        if (pkCols.length > 0 && !inlinePk) {
            lines.push(`    PRIMARY KEY (${pkCols.join(', ')})`);
        }
        lines.push(...fks);
        return `CREATE TABLE ${tbl} (\n${lines.join(',\n')}\n);`;
    }

    function renderSqlBuilder() {
        const box = document.getElementById('sql-top-builder-pane');
        if (!box) return;

        const fkOptions = [];
        LAB_STATE.sqlSchema.forEach(t => {
            (t.columns || []).forEach(c => {
                fkOptions.push(`${t.name}.${c.name}`);
            });
        });

        const rowsHtml = LAB_STATE.sqlBuilderCols.map((col, idx) => {
            const curFk = col.fk_table && col.fk_column ? `${col.fk_table}.${col.fk_column}` : '';
            return `
                <tr>
                    <td><input type="text" class="lab-input" data-bcol-idx="${idx}" data-bcol-field="name" value="${escapeHtml(col.name)}" style="width:120px;"></td>
                    <td>
                        <select class="lab-select" data-bcol-idx="${idx}" data-bcol-field="data_type">
                            ${['TEXT', 'INTEGER', 'REAL', 'DATE'].map(tp => `<option value="${tp}" ${col.data_type === tp ? 'selected' : ''}>${tp}</option>`).join('')}
                        </select>
                    </td>
                    <td style="text-align:center;"><input type="checkbox" data-bcol-idx="${idx}" data-bcol-field="is_pk" ${col.is_pk ? 'checked' : ''}></td>
                    <td style="text-align:center;"><input type="checkbox" data-bcol-idx="${idx}" data-bcol-field="auto_inc" ${col.auto_inc ? 'checked' : ''} ${col.data_type !== 'INTEGER' || !col.is_pk ? 'disabled' : ''}></td>
                    <td style="text-align:center;"><input type="checkbox" data-bcol-idx="${idx}" data-bcol-field="not_null" ${col.not_null ? 'checked' : ''}></td>
                    <td style="text-align:center;"><input type="checkbox" data-bcol-idx="${idx}" data-bcol-field="unique" ${col.unique ? 'checked' : ''}></td>
                    <td><input type="text" class="lab-input" data-bcol-idx="${idx}" data-bcol-field="default_val" value="${escapeHtml(col.default_val)}" placeholder="Tùy chọn" style="width:85px;"></td>
                    <td>
                        <select class="lab-select" data-bcol-idx="${idx}" data-bcol-field="fk_ref">
                            <option value="">-- Không --</option>
                            ${fkOptions.map(opt => `<option value="${escapeHtml(opt)}" ${curFk === opt ? 'selected' : ''}>${escapeHtml(opt)}</option>`).join('')}
                        </select>
                    </td>
                    <td><button type="button" class="lab-btn lab-btn-danger lab-btn-sm" data-bcol-del="${idx}">Xóa</button></td>
                </tr>
            `;
        }).join('');

        box.innerHTML = `
            <div class="lab-form-row">
                <label style="font-size:0.8rem;font-weight:700;">Tên bảng mới:</label>
                <input type="text" class="lab-input" id="sql-builder-tblname" value="${escapeHtml(LAB_STATE.sqlBuilderTableName)}" placeholder="Ví dụ: MON_HOC">
                <button type="button" class="lab-btn lab-btn-sm" id="sql-builder-addcol">+ Thêm cột</button>
                <button type="button" class="lab-btn lab-btn-primary lab-btn-sm" id="sql-builder-create">Tạo bảng vào CSDL</button>
                <button type="button" class="lab-btn lab-btn-sm" id="sql-builder-send-ed">Chèn lệnh sang Editor</button>
            </div>
            <div class="lab-data-table-wrap">
                <table class="lab-data-table">
                    <thead>
                        <tr>
                            <th>Tên cột</th><th>Kiểu</th><th>PK</th><th>Tự tăng</th><th>NOT NULL</th><th>UNIQUE</th><th>Mặc định</th><th>Khóa ngoài (FK)</th><th></th>
                        </tr>
                    </thead>
                    <tbody>${rowsHtml}</tbody>
                </table>
            </div>
            <div class="lab-sql-preview-box" id="sql-builder-preview">${escapeHtml(generateBuilderPreviewSql())}</div>
        `;

        document.getElementById('sql-builder-tblname').addEventListener('input', (e) => {
            LAB_STATE.sqlBuilderTableName = e.target.value;
            const prevEl = document.getElementById('sql-builder-preview');
            if (prevEl) prevEl.textContent = generateBuilderPreviewSql();
        });

        box.querySelectorAll('[data-bcol-idx]').forEach(el => {
            const evName = el.tagName === 'INPUT' && el.type === 'text' ? 'input' : 'change';
            el.addEventListener(evName, () => {
                const i = parseInt(el.dataset.bcolIdx, 10);
                const field = el.dataset.bcolField;
                const col = LAB_STATE.sqlBuilderCols[i];
                if (!col) return;
                if (el.type === 'checkbox') {
                    col[field] = el.checked;
                    if (field === 'is_pk' || field === 'data_type') renderSqlBuilder();
                } else if (field === 'fk_ref') {
                    if (el.value) {
                        const [ft, fc] = el.value.split('.');
                        col.fk_table = ft || '';
                        col.fk_column = fc || '';
                    } else {
                        col.fk_table = '';
                        col.fk_column = '';
                    }
                } else {
                    col[field] = el.value;
                    if (field === 'data_type') renderSqlBuilder();
                }
                const prevEl = document.getElementById('sql-builder-preview');
                if (prevEl) prevEl.textContent = generateBuilderPreviewSql();
            });
        });

        box.querySelectorAll('[data-bcol-del]').forEach(btn => {
            btn.addEventListener('click', () => {
                const i = parseInt(btn.dataset.bcolDel, 10);
                if (LAB_STATE.sqlBuilderCols.length <= 1) {
                    showToast('Bảng cần ít nhất 1 cột!');
                    return;
                }
                LAB_STATE.sqlBuilderCols.splice(i, 1);
                renderSqlBuilder();
            });
        });

        document.getElementById('sql-builder-addcol').addEventListener('click', () => {
            LAB_STATE.sqlBuilderCols.push({
                name: `Cot_${LAB_STATE.sqlBuilderCols.length + 1}`,
                data_type: 'TEXT',
                is_pk: false,
                auto_inc: false,
                not_null: false,
                unique: false,
                default_val: '',
                fk_table: '',
                fk_column: ''
            });
            renderSqlBuilder();
        });

        document.getElementById('sql-builder-send-ed').addEventListener('click', () => {
            if (LAB_STATE.sqlEditor) {
                LAB_STATE.sqlEditor.setValue(generateBuilderPreviewSql());
                writeLS('sql_code', LAB_STATE.sqlEditor.getValue());
                LAB_STATE.sqlTopTab = 'editor';
                syncSqlTopTab();
            }
        });

        document.getElementById('sql-builder-create').addEventListener('click', async () => {
            try {
                const res = await apiPost('/api/lab/sql/create-table', {
                    table_name: LAB_STATE.sqlBuilderTableName,
                    columns: LAB_STATE.sqlBuilderCols,
                    snapshot_sql: readLS('sql_snapshot', null),
                });
                LAB_STATE.sqlSchema = res.schema || [];
                if (res.snapshot_sql !== undefined) writeLS('sql_snapshot', res.snapshot_sql || '');
                LAB_STATE.sqlSelectedTable = LAB_STATE.sqlBuilderTableName.trim();
                LAB_STATE.sqlExpandedTables.add(LAB_STATE.sqlSelectedTable);
                LAB_STATE.sqlGridMessage = res.generated_sql || res.message;
                renderSqlSchemaTree();
                showToast(res.message);
                LAB_STATE.sqlTopTab = 'grid';
                syncSqlTopTab();
            } catch (e) {
                showToast('Lỗi tạo bảng: ' + e.message);
            }
        });
    }

    function buildGridInputControl(col, val, prefix, refRowsMap) {
        const fkInfo = col.fk;
        const curStr = (val === null || val === undefined) ? '' : String(val);
        if (fkInfo && refRowsMap[fkInfo.ref_table]) {
            const refList = refRowsMap[fkInfo.ref_table];
            const opts = refList.map(rv => {
                const v = rv[fkInfo.ref_col];
                return `<option value="${escapeHtml(String(v))}" ${String(v) === curStr ? 'selected' : ''}>${escapeHtml(String(v))}</option>`;
            }).join('');
            return `
                <select class="lab-select" data-grid-input="${prefix}" data-col="${escapeHtml(col.name)}">
                    <option value="">-- Chọn ${escapeHtml(fkInfo.ref_col)} --</option>
                    ${opts}
                </select>
            `;
        }
        const ph = (col.pk && (col.type || '').toUpperCase().includes('INT')) ? 'Tự tăng / Nhập' : col.type;
        return `<input type="text" class="lab-input" data-grid-input="${prefix}" data-col="${escapeHtml(col.name)}" value="${escapeHtml(curStr)}" placeholder="${escapeHtml(ph)}" style="min-width:90px;width:100%;">`;
    }

    function renderSqlDataGrid() {
        const box = document.getElementById('sql-top-grid-pane');
        if (!box) return;
        if (!LAB_STATE.sqlSchema.length) {
            box.innerHTML = `<div style="color:var(--text-muted);font-size:0.82rem;">Chưa có bảng nào để nhập dữ liệu. Hãy tạo bảng trước!</div>`;
            return;
        }

        const tblObj = LAB_STATE.sqlSchema.find(t => t.name === LAB_STATE.sqlSelectedTable) || LAB_STATE.sqlSchema[0];
        LAB_STATE.sqlSelectedTable = tblObj.name;

        const refRowsMap = {};
        LAB_STATE.sqlSchema.forEach(t => {
            refRowsMap[t.name] = t.preview?.rows || [];
        });

        const cols = tblObj.columns || [];
        const preview = tblObj.preview || { has_rowid: false, rows: [] };
        const pkCols = cols.filter(c => c.pk > 0).map(c => c.name);

        const addCells = cols.map(c => `<td>${buildGridInputControl(c, '', 'new', refRowsMap)}</td>`).join('');
        const bodyRows = (preview.rows || []).map((row, rIdx) => {
            const rowKey = preview.has_rowid ? `rid_${row.__rowid__}` : `idx_${rIdx}`;
            const isEditing = LAB_STATE.sqlGridEditingKey === rowKey;
            const cells = cols.map(c => {
                const v = row[c.name];
                if (isEditing) {
                    return `<td>${buildGridInputControl(c, v, 'edit', refRowsMap)}</td>`;
                }
                return v === null || v === undefined
                    ? `<td><span class="lab-null-val">NULL</span></td>`
                    : `<td>${escapeHtml(String(v))}</td>`;
            }).join('');

            const actions = isEditing
                ? `
                    <td style="white-space:nowrap;">
                        <button type="button" class="lab-btn lab-btn-primary lab-btn-sm" data-grid-save="${rIdx}">Lưu</button>
                        <button type="button" class="lab-btn lab-btn-sm" data-grid-cancel>Hủy</button>
                    </td>
                  `
                : `
                    <td style="white-space:nowrap;">
                        <button type="button" class="lab-btn lab-btn-sm" data-grid-edit="${escapeHtml(rowKey)}">Sửa</button>
                        <button type="button" class="lab-btn lab-btn-danger lab-btn-sm" data-grid-del="${rIdx}">Xóa</button>
                    </td>
                  `;
            return `<tr>${cells}${actions}</tr>`;
        }).join('');

        box.innerHTML = `
            <div class="lab-form-row">
                <label style="font-size:0.8rem;font-weight:700;">Bảng đang xem:</label>
                <select class="lab-select" id="sql-grid-tbl-select">
                    ${LAB_STATE.sqlSchema.map(t => `<option value="${escapeHtml(t.name)}" ${t.name === tblObj.name ? 'selected' : ''}>${escapeHtml(t.name)} (${t.row_count} dòng)</option>`).join('')}
                </select>
                <span style="font-size:0.75rem;color:var(--text-muted);">Nhập trực tiếp vào dòng đầu tiên rồi nhấn <strong>+ Thêm dòng</strong></span>
            </div>
            ${LAB_STATE.sqlGridMessage ? `<div class="lab-sql-preview-box" style="margin-top:0;margin-bottom:10px;">SQL vừa thực thi: ${escapeHtml(LAB_STATE.sqlGridMessage)}</div>` : ''}
            <div class="lab-data-table-wrap">
                <table class="lab-data-table">
                    <thead>
                        <tr>
                            ${cols.map(c => `<th>${escapeHtml(c.name)} ${c.pk ? '<span class="lab-col-badge pk">PK</span>' : ''}${c.fk ? '<span class="lab-col-badge fk">FK</span>' : ''}</th>`).join('')}
                            <th>Thao tác</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr style="background:rgba(16,185,129,0.06);">
                            ${addCells}
                            <td><button type="button" class="lab-btn lab-btn-fix lab-btn-sm" id="sql-grid-insert-btn">+ Thêm dòng</button></td>
                        </tr>
                        ${bodyRows || `<tr><td colspan="${cols.length + 1}" style="text-align:center;color:var(--text-muted);padding:14px;">Bảng chưa có dữ liệu. Hãy nhập ở hàng trên!</td></tr>`}
                    </tbody>
                </table>
            </div>
        `;

        document.getElementById('sql-grid-tbl-select').addEventListener('change', (e) => {
            LAB_STATE.sqlSelectedTable = e.target.value;
            LAB_STATE.sqlGridEditingKey = null;
            renderSqlDataGrid();
        });

        document.getElementById('sql-grid-insert-btn').addEventListener('click', async () => {
            const rowData = {};
            box.querySelectorAll('[data-grid-input="new"]').forEach(inp => {
                rowData[inp.dataset.col] = inp.value;
            });
            await submitSqlRowAction('insert', tblObj.name, rowData, null, null);
        });

        box.querySelectorAll('[data-grid-edit]').forEach(btn => {
            btn.addEventListener('click', () => {
                LAB_STATE.sqlGridEditingKey = btn.dataset.gridEdit;
                renderSqlDataGrid();
            });
        });

        box.querySelectorAll('[data-grid-cancel]').forEach(btn => {
            btn.addEventListener('click', () => {
                LAB_STATE.sqlGridEditingKey = null;
                renderSqlDataGrid();
            });
        });

        box.querySelectorAll('[data-grid-save]').forEach(btn => {
            btn.addEventListener('click', async () => {
                const rIdx = parseInt(btn.dataset.gridSave, 10);
                const origRow = preview.rows[rIdx];
                const rowData = {};
                box.querySelectorAll('[data-grid-input="edit"]').forEach(inp => {
                    rowData[inp.dataset.col] = inp.value;
                });
                const pkValues = {};
                pkCols.forEach(pk => { pkValues[pk] = origRow[pk]; });
                await submitSqlRowAction('update', tblObj.name, rowData, preview.has_rowid ? origRow.__rowid__ : null, pkValues);
            });
        });

        box.querySelectorAll('[data-grid-del]').forEach(btn => {
            btn.addEventListener('click', async () => {
                const rIdx = parseInt(btn.dataset.gridDel, 10);
                const origRow = preview.rows[rIdx];
                const pkValues = {};
                pkCols.forEach(pk => { pkValues[pk] = origRow[pk]; });
                await submitSqlRowAction('delete', tblObj.name, {}, preview.has_rowid ? origRow.__rowid__ : null, pkValues);
            });
        });
    }

    async function submitSqlRowAction(action, tableName, rowData, rowId, pkValues) {
        try {
            const res = await apiPost('/api/lab/sql/table-row', {
                action,
                table_name: tableName,
                row_data: rowData,
                row_id: rowId,
                pk_values: pkValues,
                snapshot_sql: readLS('sql_snapshot', null),
            });
            LAB_STATE.sqlSchema = res.schema || [];
            if (res.snapshot_sql !== undefined) writeLS('sql_snapshot', res.snapshot_sql || '');
            LAB_STATE.sqlGridEditingKey = null;
            LAB_STATE.sqlGridMessage = res.generated_sql || res.message;
            renderSqlSchemaTree();
            renderSqlDataGrid();
            showToast(res.message);
        } catch (e) {
            showToast('Lỗi dữ liệu bảng: ' + e.message);
        }
    }

    async function executeRawSqlDirect(sqlText) {
        const res = await apiPost('/api/lab/sql/execute', {
            sql: sqlText,
            snapshot_sql: readLS('sql_snapshot', null),
        });
        LAB_STATE.sqlLastExec = res;
        LAB_STATE.sqlResultSetIdx = 0;
        if (res.schema) LAB_STATE.sqlSchema = res.schema;
        if (res.snapshot_sql !== undefined) writeLS('sql_snapshot', res.snapshot_sql || '');
        renderSqlSchemaTree();
        if (LAB_STATE.sqlTopTab === 'grid') renderSqlDataGrid();
        renderSqlBottom();
        return res;
    }

    async function runLabSql() {
        const cm = LAB_STATE.sqlEditor;
        if (!cm) return;
        const selected = cm.getSelection();
        const sqlText = (selected && selected.trim()) ? selected : cm.getValue();
        if (!sqlText.trim()) {
            showToast('Hãy nhập câu lệnh SQL trước khi chạy!');
            return;
        }
        clearLineMarks(cm, []);
        const btn = document.getElementById('sql-run-btn');
        btn.disabled = true;
        btn.textContent = 'Đang chạy...';
        try {
            const res = await executeRawSqlDirect(sqlText);
            LAB_STATE.sqlBottomTab = (res.result_sets && res.result_sets.length > 0) ? 'results' : 'messages';
            if (res.status === 'error') {
                LAB_STATE.sqlBottomTab = 'results';
            }
            renderSqlBottom();
        } catch (e) {
            showToast('Lỗi chạy SQL: ' + e.message);
        } finally {
            btn.disabled = false;
            btn.textContent = '▶ Chạy SQL';
        }
    }

    async function checkLabSql() {
        const cm = LAB_STATE.sqlEditor;
        if (!cm) return;
        try {
            const res = await apiPost('/api/lab/sql/check', {
                sql: cm.getValue(),
                snapshot_sql: readLS('sql_snapshot', null),
            });
            LAB_STATE.sqlDiagnostics = res.diagnostics || [];
            LAB_STATE.sqlFixChanges = [];
            LAB_STATE.sqlBottomTab = 'diagnostics';
            renderSqlBottom();
        } catch (e) {
            showToast('Lỗi kiểm tra SQL: ' + e.message);
        }
    }

    async function autofixLabSql() {
        const cm = LAB_STATE.sqlEditor;
        if (!cm) return;
        try {
            const res = await apiPost('/api/lab/sql/autofix', {
                sql: cm.getValue(),
                snapshot_sql: readLS('sql_snapshot', null),
            });
            if (res.changed) {
                const lastLine = Math.max(0, cm.lineCount() - 1);
                const lastCh = cm.getLine(lastLine).length;
                cm.replaceRange(res.fixed_sql, { line: 0, ch: 0 }, { line: lastLine, ch: lastCh });
                writeLS('sql_code', res.fixed_sql);
                showToast(`Đã tự sửa ${res.changes.length || 1} lỗi SQL!`);
            } else {
                showToast(res.valid ? 'Câu lệnh SQL đã chuẩn xác!' : 'Không có lỗi tự sửa được, hãy xem thông báo chi tiết.');
            }
            LAB_STATE.sqlFixChanges = res.changes || [];
            LAB_STATE.sqlDiagnostics = res.diagnostics || [];
            LAB_STATE.sqlBottomTab = 'diagnostics';
            renderSqlBottom();
        } catch (e) {
            showToast('Lỗi tự sửa SQL: ' + e.message);
        }
    }

    function exportResultSetToCsv(rs) {
        if (!rs || !rs.columns) return;
        const esc = (v) => {
            if (v === null || v === undefined) return '';
            const s = String(v);
            return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const lines = [rs.columns.map(esc).join(',')];
        (rs.rows || []).forEach(r => lines.push(r.map(esc).join(',')));
        const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `sql_result_${rs.index || 1}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    }

    function renderSqlBottom() {
        document.querySelectorAll('[data-sql-btab]').forEach(b => {
            b.classList.toggle('active', b.dataset.sqlBtab === LAB_STATE.sqlBottomTab);
        });
        const diagBtn = document.getElementById('sql-diag-tab-btn');
        if (diagBtn) {
            const cnt = LAB_STATE.sqlDiagnostics.length;
            diagBtn.innerHTML = cnt > 0 ? `Kiểm tra & Sửa lỗi <span class="lab-subtab-badge">${cnt}</span>` : 'Kiểm tra & Sửa lỗi';
        }

        const box = document.getElementById('sql-bottom-content');
        if (!box) return;

        if (LAB_STATE.sqlBottomTab === 'diagnostics') {
            let html = '';
            if (LAB_STATE.sqlDiagnostics.length === 0 && LAB_STATE.sqlFixChanges.length === 0) {
                html = `<div style="color:var(--text-muted);font-size:0.82rem;">Nhấn <strong>Kiểm tra lỗi</strong> để kiểm tra thử truy vấn trên bản sao CSDL an toàn, hoặc <strong>Tự sửa lỗi</strong> để tự động khắc phục sai từ khóa, tên bảng/cột và bẫy WHERE/HAVING.</div>`;
            } else if (LAB_STATE.sqlDiagnostics.length === 0) {
                html = `<div class="lab-fix-log" style="margin-top:0;">Câu lệnh SQL hợp lệ, sẵn sàng thực thi!</div>`;
            } else {
                html = `<div class="lab-diag-list">` + LAB_STATE.sqlDiagnostics.map(d => `
                    <div class="lab-diag-item ${d.severity}" data-sql-jump="${d.line}">
                        <div class="lab-diag-head">
                            <span class="lab-diag-line">Dòng ${d.line}</span>
                            <span>Lỗi SQL</span>
                        </div>
                        <div class="lab-diag-msg">${escapeHtml(d.message)}</div>
                        ${d.fix_hint ? `<div class="lab-diag-hint">${escapeHtml(d.fix_hint)}</div>` : ''}
                    </div>
                `).join('') + `</div>`;
            }
            if (LAB_STATE.sqlFixChanges.length > 0) {
                html += `
                    <div class="lab-fix-log">
                        <strong>Hệ thống đã tự sửa các lỗi SQL:</strong>
                        <ul>${LAB_STATE.sqlFixChanges.map(c => `<li>${escapeHtml(c)}</li>`).join('')}</ul>
                    </div>
                `;
            }
            box.innerHTML = html;
            box.querySelectorAll('[data-sql-jump]').forEach(el => {
                el.addEventListener('click', () => jumpToEditorLine(LAB_STATE.sqlEditor, parseInt(el.dataset.sqlJump, 10)));
            });
            return;
        }

        const exec = LAB_STATE.sqlLastExec;
        if (!exec) {
            box.innerHTML = `<div style="color:var(--text-muted);font-size:0.82rem;">Kết quả bảng dữ liệu và nhật ký thực thi SQL sẽ hiển thị tại đây.</div>`;
            return;
        }

        if (LAB_STATE.sqlBottomTab === 'messages') {
            box.innerHTML = `
                <div class="lab-console-box">
                    ${(exec.messages || []).map(m => `<div class="lab-console-out">${escapeHtml(m)}</div>`).join('')}
                    ${exec.error ? `<div class="lab-console-err">${escapeHtml(exec.error)}</div>` : ''}
                </div>
                <div class="lab-meta-line"><span>Tổng thời gian: ${exec.total_time_ms} ms</span></div>
            `;
            return;
        }

        // results tab
        let html = '';
        if (exec.error) {
            html += `
                <div class="lab-hint-card" style="margin-top:0;margin-bottom:10px;border-color:rgba(239,68,68,0.5);background:rgba(239,68,68,0.12);color:#fecaca;">
                    <strong>Lỗi SQL:</strong> ${escapeHtml(exec.error)}
                    <div style="margin-top:8px;">
                        <button type="button" class="lab-btn lab-btn-fix lab-btn-sm" id="sql-err-autofix">Thử Tự sửa lỗi SQL</button>
                    </div>
                </div>
            `;
        }

        const sets = exec.result_sets || [];
        if (sets.length === 0) {
            if (!exec.error) {
                html += `
                    <div class="lab-fix-log" style="margin-top:0;">
                        ${(exec.messages || []).map(m => `<div>${escapeHtml(m)}</div>`).join('') || 'Thực thi thành công.'}
                    </div>
                `;
            }
            box.innerHTML = html;
            document.getElementById('sql-err-autofix')?.addEventListener('click', autofixLabSql);
            return;
        }

        const activeIdx = Math.max(0, Math.min(sets.length - 1, LAB_STATE.sqlResultSetIdx));
        const rs = sets[activeIdx];
        const switcher = sets.length > 1
            ? `<div style="display:flex;gap:5px;">` + sets.map((s, i) => `<button type="button" class="lab-btn lab-btn-sm ${i === activeIdx ? 'lab-btn-primary' : ''}" data-rs-idx="${i}">Bảng #${s.index} (${s.row_count})</button>`).join('') + `</div>`
            : `<span>Kết quả: <strong>${rs.row_count}</strong> dòng (${rs.time_ms} ms)${rs.truncated ? ' — giới hạn 500 dòng' : ''}</span>`;

        html += `
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;gap:8px;flex-wrap:wrap;font-size:0.78rem;color:var(--text-secondary);">
                ${switcher}
                <button type="button" class="lab-btn lab-btn-sm" id="sql-export-csv">Xuất CSV</button>
            </div>
            <div class="lab-data-table-wrap">
                <table class="lab-data-table">
                    <thead>
                        <tr>${rs.columns.map(c => `<th>${escapeHtml(c)}</th>`).join('')}</tr>
                    </thead>
                    <tbody>
                        ${rs.rows.length === 0
                ? `<tr><td colspan="${rs.columns.length}" style="text-align:center;color:var(--text-muted);padding:14px;">(0 bản ghi khớp điều kiện)</td></tr>`
                : rs.rows.map(row => `<tr>${row.map(cell => cell === null || cell === undefined ? `<td><span class="lab-null-val">NULL</span></td>` : `<td>${escapeHtml(String(cell))}</td>`).join('')}</tr>`).join('')
            }
                    </tbody>
                </table>
            </div>
        `;
        box.innerHTML = html;
        document.getElementById('sql-err-autofix')?.addEventListener('click', autofixLabSql);
        document.getElementById('sql-export-csv')?.addEventListener('click', () => exportResultSetToCsv(rs));
        box.querySelectorAll('[data-rs-idx]').forEach(btn => {
            btn.addEventListener('click', () => {
                LAB_STATE.sqlResultSetIdx = parseInt(btn.dataset.rsIdx, 10) || 0;
                renderSqlBottom();
            });
        });
    }

    // ========================================================================
    // PUBLIC ENTRY / EXIT API
    // ========================================================================

    async function openTHPTLab(envType = 'python') {
        const validEnv = ['python', 'html', 'sql'].includes(envType) ? envType : 'python';
        const labels = {
            python: 'Mô phỏng IDE Python (Code & Debug)',
            html: 'Mô phỏng HTML & CSS (Live Preview)',
            sql: 'Mô phỏng Hệ QTCSDL SQL Studio',
        };
        if (typeof isUserLoggedIn === 'function' && !isUserLoggedIn()) {
            if (typeof requireLoginForPractice === 'function') {
                requireLoginForPractice(labels[validEnv]);
            }
            return;
        }

        if (typeof hideWelcomeScreen === 'function') hideWelcomeScreen();
        if (typeof switchView === 'function') switchView('learn');

        currentStageId = 'thpt_lab_' + validEnv;
        currentProblemId = null;
        if (typeof setAppRouteHash === 'function') {
            setAppRouteHash(`#thpt-lab/${validEnv}`);
        }

        destroyLabEditors();
        LAB_STATE.activeEnv = validEnv;

        const appMain = document.getElementById('app-main');
        const ws = document.getElementById('lab-workspace');
        if (appMain) {
            appMain.classList.add('lab-mode-active');
            appMain.classList.toggle('lab-sidebar-collapsed', LAB_STATE.sidebarCollapsed);
        }
        if (ws) {
            ws.classList.remove('hidden');
            if (validEnv === 'python') renderPythonLab(ws);
            else if (validEnv === 'html') renderHtmlLab(ws);
            else if (validEnv === 'sql') await renderSqlLab(ws);
        }

        if (typeof renderSidebar === 'function') renderSidebar();
    }

    function exitLabWorkspace() {
        if (!LAB_STATE.activeEnv) return;
        destroyLabEditors();
        LAB_STATE.activeEnv = null;
        LAB_STATE.sidebarCollapsed = false;
        const appMain = document.getElementById('app-main');
        const ws = document.getElementById('lab-workspace');
        if (appMain) {
            appMain.classList.remove('lab-mode-active');
            appMain.classList.remove('lab-sidebar-collapsed');
        }
        if (ws) {
            ws.classList.add('hidden');
            ws.innerHTML = '';
        }
    }

    window.openTHPTLab = openTHPTLab;
    window.exitLabWorkspace = exitLabWorkspace;
})();
