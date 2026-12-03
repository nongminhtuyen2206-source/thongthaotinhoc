/**
 * app.js - Frontend JavaScript cho HSG Python
 * SPA logic: routing, API calls, code editor, test results, roadmap
 */

// ============================================================================
// CONSTANTS & STATE
// ============================================================================

const API_BASE = '';  // Same origin
let editor = null;    // CodeMirror instance
let currentStageId = null;
let currentProblemId = null;
let stagesData = [];
let progressData = {};
let currentView = 'roadmap';  // Default is 'roadmap'
let stagesDetailCache = {};

// Auth State
let authToken = localStorage.getItem('auth_token');
let currentUser = null;

// ============================================================================
// INIT
// ============================================================================

let codeAutoSaveTimer = null;
const STORAGE_PREFIX_CODE = 'hsg_code_';
const STORAGE_PREFIX_RESULT = 'hsg_result_';
const STORAGE_KEY_READ_THEORY = 'hsg_read_theory_v1';
const STORAGE_KEY_CACHED_USER = 'hsg_cached_user_v1';

// Kho lưu trữ tạm các bài nộp cho modal Xem Code & AI (tránh hỏng chuỗi trong HTML onclick)
window._submissionViewerStore = new Map();
let _submissionViewerSeq = 0;

function registerSubmissionForViewer(payload) {
    _submissionViewerSeq += 1;
    const key = `sub_${_submissionViewerSeq}`;
    window._submissionViewerStore.set(key, payload);
    return key;
}

window.openSubmissionViewer = function(subKey) {
    const item = window._submissionViewerStore.get(subKey);
    if (!item) {
        showToast('Không tìm thấy dữ liệu bài nộp. Hãy tải lại bảng và thử lại.');
        return;
    }
    if (item.isQuiz) {
        viewQuizSubmissionDetail(item.studentName, item.title, item.sub, item.quizData || []);
    } else {
        viewSubmissionDetail(
            item.studentName,
            item.title,
            item.code || '',
            item.score,
            item.totalTests,
            item.status,
            item.aiFeedback || '',
            item.submittedAt,
            item.resultsJson || item.results || null
        );
    }
};

function isUserLoggedIn() {
    return Boolean(authToken && currentUser);
}

function isTeacherOnly(user = currentUser) {
    return Boolean(user && user.role === 'Giáo Viên');
}

function canAccessTeacherPortal(user = currentUser) {
    return Boolean(user && (user.role === 'Giáo Viên' || user.role === 'Owner'));
}

function isTeacherPortalOpen() {
    const el = document.getElementById('teacher-view');
    return Boolean(el && !el.classList.contains('hidden'));
}

function isStudentPortalOpen() {
    const el = document.getElementById('student-view');
    return Boolean(el && !el.classList.contains('hidden'));
}
window.isStudentPortalOpen = isStudentPortalOpen;

// Cuộn chính xác bên trong đúng khung cuộn (tuyệt đối không dùng scrollIntoView làm đẩy trôi body/sidebar)
function scrollWithinContainer(container, target, opts = {}) {
    if (!container || !target) return;
    const { block = 'start', offset = 20, behavior = 'smooth' } = opts;
    const cRect = container.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    let nextTop = container.scrollTop + (tRect.top - cRect.top) - offset;
    if (block === 'center') {
        nextTop = container.scrollTop + (tRect.top - cRect.top) - (container.clientHeight / 2) + (tRect.height / 2);
    }
    container.scrollTo({ top: Math.max(0, nextTop), behavior });
}

function resetLeftPanelScroll(behavior = 'auto') {
    const pLeft = document.getElementById('left-content');
    if (pLeft) pLeft.scrollTo({ top: 0, behavior });
    if (window.scrollY > 0) window.scrollTo(0, 0);
}

async function requireLoginForPractice(featureName = 'Thực hành & Viết code') {
    const ok = await showModernDialog({
        title: 'Yêu Cầu Đăng Nhập',
        message: `Bạn đang học ở chế độ Khách (chỉ được đọc Lý thuyết).<br><br>Vui lòng <strong>đăng nhập tài khoản</strong> để mở khóa <strong>${escapeHtml(featureName)}</strong>, chạy thử / chấm code và lưu tiến độ học tập!`,
        type: 'warning',
        showCancel: true,
        confirmText: 'Đăng nhập ngay',
        cancelText: 'Để sau'
    });
    if (ok) {
        openModal('modal-login');
    }
}
window.requireLoginForPractice = requireLoginForPractice;

function syncEditorAuthLockUI() {
    const expandBtn = document.getElementById('editor-expand-btn');
    const panelRight = document.getElementById('panel-right');
    if (!isUserLoggedIn()) {
        if (panelRight && !panelRight.classList.contains('collapsed') && typeof window.collapseEditorPanel === 'function') {
            window.collapseEditorPanel();
        }
        if (expandBtn) {
            expandBtn.classList.add('locked-btn');
            expandBtn.innerHTML = 'Khóa Code';
            expandBtn.title = 'Đăng nhập để mở khung Code Editor';
        }
    } else if (expandBtn) {
        expandBtn.classList.remove('locked-btn');
        if (expandBtn.innerHTML.includes('Khóa')) {
            expandBtn.innerHTML = '▶ Code';
            expandBtn.title = 'Mở Code Editor';
        }
    }
}
window.syncEditorAuthLockUI = syncEditorAuthLockUI;

function getUserStorageScope() {
    if (currentUser && currentUser.id) return `u_${currentUser.id}`;
    if (authToken) {
        try {
            const c = localStorage.getItem(STORAGE_KEY_CACHED_USER);
            if (c) {
                const u = JSON.parse(c);
                if (u && u.id) return `u_${u.id}`;
            }
        } catch (e) {}
    }
    return 'guest';
}

let serverLearningState = { read_theory: [], thpt_quiz: {} };

function getCompletedHSGCount() {
    if (Array.isArray(stagesData) && stagesData.length > 0) {
        let cnt = 0;
        stagesData.forEach(s => {
            (s.problems || []).forEach(p => {
                if (progressData[p.id]?.completed) cnt += 1;
            });
        });
        return cnt;
    }
    return Object.values(progressData).filter(p =>
        p && p.completed && Number(p.stage_id) >= 1 && Number(p.stage_id) <= 8
    ).length;
}

function getScopedStorageKey(baseKey) {
    return `${baseKey}__${getUserStorageScope()}`;
}

function getStoredProblemResult(problemId) {
    if (!problemId) return null;
    try {
        const raw = localStorage.getItem(getScopedStorageKey(`${STORAGE_PREFIX_RESULT}${problemId}`));
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

function saveProblemResultToStorage(problemId, resultObj) {
    if (!problemId || !resultObj) return;
    try {
        localStorage.setItem(getScopedStorageKey(`${STORAGE_PREFIX_RESULT}${problemId}`), JSON.stringify(resultObj));
    } catch (e) {}
}

async function loadLearningState() {
    if (!authToken) {
        serverLearningState = { read_theory: [], thpt_quiz: {} };
        return;
    }
    try {
        const res = await apiGet('/api/learning-state');
        serverLearningState = {
            read_theory: Array.isArray(res.read_theory) ? res.read_theory : [],
            thpt_quiz: (res.thpt_quiz && typeof res.thpt_quiz === 'object') ? res.thpt_quiz : {},
        };
    } catch (e) {
        serverLearningState = { read_theory: [], thpt_quiz: {} };
    }
}

function syncLearningStateToServer() {
    if (!authToken || !currentUser) return;
    apiPut('/api/learning-state', {
        read_theory: Array.isArray(serverLearningState.read_theory) ? serverLearningState.read_theory : [],
        thpt_quiz: (serverLearningState.thpt_quiz && typeof serverLearningState.thpt_quiz === 'object') ? serverLearningState.thpt_quiz : {},
    }).catch(() => {});
}

function getReadTheorySet() {
    if (currentUser && currentUser.id) {
        return new Set(serverLearningState.read_theory || []);
    }
    try {
        const raw = localStorage.getItem(getScopedStorageKey(STORAGE_KEY_READ_THEORY));
        return new Set(raw ? JSON.parse(raw) : []);
    } catch (e) {
        return new Set();
    }
}

function markTheoryAsRead(theoryKey) {
    if (!theoryKey) return;
    if (currentUser && currentUser.id) {
        const s = new Set(serverLearningState.read_theory || []);
        if (!s.has(theoryKey)) {
            s.add(theoryKey);
            serverLearningState.read_theory = Array.from(s);
            syncLearningStateToServer();
        }
        return;
    }
    try {
        const s = getReadTheorySet();
        if (!s.has(theoryKey)) {
            s.add(theoryKey);
            localStorage.setItem(getScopedStorageKey(STORAGE_KEY_READ_THEORY), JSON.stringify(Array.from(s)));
        }
    } catch (e) {}
}

function getTHPTTopicStorage(tid) {
    if (currentUser && currentUser.id) {
        const entry = (serverLearningState.thpt_quiz && serverLearningState.thpt_quiz[tid]) || {};
        return {
            answers: (entry.answers && typeof entry.answers === 'object') ? entry.answers : {},
            meta: (entry.meta && typeof entry.meta === 'object') ? entry.meta : {},
        };
    }
    let answers = {};
    let meta = {};
    try {
        const raw = localStorage.getItem(getScopedStorageKey(`thpt_quiz_answers_${tid}`));
        if (raw) answers = JSON.parse(raw);
    } catch (e) {}
    try {
        const mRaw = localStorage.getItem(getScopedStorageKey(`thpt_quiz_meta_${tid}`));
        if (mRaw) meta = JSON.parse(mRaw);
    } catch (e) {}
    return { answers, meta };
}

function saveTHPTTopicStorage(tid, answers, meta) {
    if (currentUser && currentUser.id) {
        if (!serverLearningState.thpt_quiz || typeof serverLearningState.thpt_quiz !== 'object') {
            serverLearningState.thpt_quiz = {};
        }
        serverLearningState.thpt_quiz[tid] = {
            answers: answers || {},
            meta: meta || {},
        };
        syncLearningStateToServer();
        return;
    }
    try {
        localStorage.setItem(getScopedStorageKey(`thpt_quiz_answers_${tid}`), JSON.stringify(answers || {}));
        localStorage.setItem(getScopedStorageKey(`thpt_quiz_meta_${tid}`), JSON.stringify(meta || {}));
    } catch (e) {}
}

function getTHPTQuizStats() {
    let totalAnswered = 0;
    let totalCorrect = 0;
    const perTopic = {};
    for (let t = 1; t <= 5; t++) {
        const tid = String(t);
        const { answers, meta } = getTHPTTopicStorage(tid);
        const answered = Object.keys(answers).length;
        const correct = meta.correct || 0;
        const submitted = !!meta.submitted;
        perTopic[tid] = { answered, total: 20, correct, submitted };
        totalAnswered += answered;
        totalCorrect += correct;
    }
    return { totalAnswered, totalCorrect, perTopic };
}

function setAppRouteHash(hash) {
    if (!hash) return;
    try {
        if (window.location.hash !== hash) {
            history.replaceState(null, '', hash);
        }
    } catch (e) {}
}

async function restoreRouteFromHash() {
    const raw = (window.location.hash || '').replace(/^#/, '');
    if (!raw || raw === 'welcome') return false;
    const parts = raw.split('/');
    const kind = parts[0];
    if (kind === 'teacher' && canAccessTeacherPortal(currentUser)) {
        const subTab = parts[1] || 'overview';
        await openTeacherPortal(subTab);
        return true;
    }
    if (kind === 'student' && isUserLoggedIn() && !canAccessTeacherPortal(currentUser)) {
        const subTab = parts[1] || 'overview';
        await openStudentPortal(subTab);
        return true;
    }
    if (kind === 'roadmap') {
        switchView('roadmap');
        return true;
    }
    if (kind === 'stage' && parts[1]) {
        const sid = parseInt(parts[1], 10);
        if (!Number.isNaN(sid)) {
            await selectStage(sid);
            return true;
        }
    }
    if (kind === 'problem' && parts[1] && parts[2]) {
        const sid = parseInt(parts[1], 10);
        if (!Number.isNaN(sid)) {
            if (!isUserLoggedIn()) {
                await selectStage(sid);
                return true;
            }
            await selectProblem(sid, decodeURIComponent(parts[2]));
            return true;
        }
    }
    if (kind === 'thpt-theory' && parts[1]) {
        await selectTHPTTheory(decodeURIComponent(parts[1]));
        return true;
    }
    if (kind === 'thpt-quiz' && parts[1]) {
        if (!isUserLoggedIn()) {
            await selectTHPTTheory(decodeURIComponent(parts[1]));
            return true;
        }
        await selectTHPTPractice(decodeURIComponent(parts[1]));
        return true;
    }
    if (kind === 'thpt-sql') {
        if (!isUserLoggedIn()) {
            await selectTHPTTheory('3');
            return true;
        }
        await selectTHPTSQLExercise();
        return true;
    }
    if (kind === 'thpt-lab' && parts[1]) {
        if (!isUserLoggedIn()) {
            await selectTHPTTheory('3');
            return true;
        }
        if (typeof window.openTHPTLab === 'function') {
            await window.openTHPTLab(decodeURIComponent(parts[1]));
            return true;
        }
    }
    if (kind === 'assignment' && parts[1] && authToken) {
        try {
            const detail = await apiGet(`/api/classroom/student/assignment/${encodeURIComponent(parts[1])}`);
            if (detail) {
                await openAssignmentProblem(detail);
                return true;
            }
        } catch (e) {}
    }
    return false;
}

document.addEventListener('DOMContentLoaded', async () => {
    initEditor();
    initEventListeners();
    initMobileNavigation();
    initEditorPanel();
    initSettings();
    await initAuth();
    await loadStages();
    await loadProgress();
    await loadLearningState();
    renderSidebar();

    // Khôi phục đúng vị trí từ URL hash khi tải lại trang (F5) (P1-7)
    const restored = await restoreRouteFromHash();
    if (!restored) {
        if (isTeacherOnly(currentUser)) {
            await openTeacherPortal('overview');
        } else {
            showWelcomeScreen();
        }
    }
});

// ============================================================================
// CODE EDITOR (CodeMirror 5)
// ============================================================================

function initEditor() {
    const textarea = document.getElementById('code-editor');
    editor = CodeMirror.fromTextArea(textarea, {
        mode: 'python',
        theme: 'dracula',
        lineNumbers: true,
        indentUnit: 4,
        tabSize: 4,
        indentWithTabs: false,
        matchBrackets: true,
        autoCloseBrackets: true,
        lineWrapping: false,
        viewportMargin: Infinity,
        extraKeys: {
            'Tab': (cm) => cm.replaceSelection('    ', 'end'),
            'Ctrl-Enter': () => runCode(),
            'Ctrl-Shift-Enter': () => submitCode(),
        },
    });

    editor.setValue('# Viết code Python ở đây\nimport sys\ninput = sys.stdin.readline\n\n');

    // Tự động lưu code đang viết dở của từng bài theo tài khoản
    editor.on('change', () => {
        if (currentProblemId) {
            clearTimeout(codeAutoSaveTimer);
            codeAutoSaveTimer = setTimeout(() => {
                const code = editor.getValue();
                saveProblemCodeToStorage(currentProblemId, code);
            }, 300);
        }
    });
}

function getStoredProblemCode(problemId) {
    if (!problemId) return null;
    try {
        return localStorage.getItem(getScopedStorageKey(`${STORAGE_PREFIX_CODE}${problemId}`));
    } catch (e) {
        return null;
    }
}

function saveProblemCodeToStorage(problemId, code) {
    if (!problemId || code === undefined || code === null) return;
    try {
        localStorage.setItem(getScopedStorageKey(`${STORAGE_PREFIX_CODE}${problemId}`), code);
    } catch (e) {
        console.warn('Lỗi lưu code vào localStorage:', e);
    }
}

// ============================================================================
// EVENT LISTENERS
// ============================================================================

function initEventListeners() {
    // Click nút Trang chủ / Cổng Giáo viên ở góc trên cùng bên trái
    const handleLogoClick = () => {
        if (isTeacherOnly(currentUser)) {
            openTeacherPortal('overview');
            window.scrollTo({ top: 0, behavior: 'smooth' });
            return;
        }
        showWelcomeScreen();
        window.scrollTo({ top: 0, behavior: 'smooth' });
        const pLeft = document.getElementById('left-content');
        if (pLeft) pLeft.scrollTo({ top: 0, behavior: 'smooth' });
    };
    document.getElementById('site-logo')?.addEventListener('click', handleLogoClick);
    document.getElementById('logo-tdat')?.addEventListener('click', handleLogoClick);

    // Navigation
    document.querySelectorAll('.nav-btn').forEach(btn => {
        if (btn.dataset.view) {
            btn.addEventListener('click', () => {
                if (btn.dataset.view === 'teacher') {
                    openTeacherPortal();
                } else {
                    switchView(btn.dataset.view);
                }
            });
        }
    });
    document.getElementById('nav-about')?.addEventListener('click', () => openModal('modal-about-project'));

    // Tabs
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Run, Debug & Submit
    document.getElementById('run-code').addEventListener('click', runCode);
    document.getElementById('debug-code')?.addEventListener('click', startDebug);
    document.getElementById('submit-code').addEventListener('click', submitCode);

    // Start buttons
    document.getElementById('start-learning')?.addEventListener('click', () => {
        if (stagesData.length > 0) {
            selectStage(1);
        }
    });
    document.getElementById('start-thpt')?.addEventListener('click', () => {
        selectTHPTTheory('1');
    });

    // Input toggle
    document.querySelector('.input-header')?.addEventListener('click', toggleInput);

    // Central Modern Dialog listeners
    initModernDialogListeners();

    // Theory Q&A with AI Teacher listeners
    initTheoryQAListeners();
}

// ============================================================================
// THEORY Q&A WITH AI TEACHER (HỎI ĐÁP THẮC MẮC VỚI THẦY GIÁO AI)
// ============================================================================

let currentTheoryTitle = '';
let currentTheoryContext = '';
let currentTheoryQAHistory = [];
let isTheoryQALoading = false;

function initTheoryQA(stageTitle, theoryRawText) {
    currentTheoryTitle = stageTitle || 'Bài Lý Thuyết';
    currentTheoryContext = theoryRawText || '';

    const titleEl = document.getElementById('qa-lesson-title');
    const subEl = document.getElementById('qa-lesson-subtitle');
    if (titleEl) titleEl.textContent = `Thắc Mắc: ${currentTheoryTitle}`;
    if (subEl) subEl.textContent = `Thầy luôn ở đây giải đáp mọi thắc mắc lý thuyết & mách em mẹo thi về "${currentTheoryTitle}"!`;

    // Lời chào mở đầu từ Thầy giáo AI
    currentTheoryQAHistory = [
        {
            role: 'model',
            text: `Chào em! Thầy đang đồng hành cùng em ở bài **${currentTheoryTitle}**.\n\nTrong phần lý thuyết vừa đọc, có chỗ nào em chưa rõ, cần ví dụ minh họa thêm hoặc muốn thử một câu hỏi kiểm tra nhanh không? Em cứ gõ câu hỏi vào ô bên dưới nhé.`
        }
    ];

    renderQAMessages();
}
window.initTheoryQA = initTheoryQA;

function renderQAMessages() {
    const container = document.getElementById('qa-messages-list');
    if (!container) return;

    container.innerHTML = currentTheoryQAHistory.map((msg) => {
        const isBot = msg.role === 'model';
        const avatar = isBot ? 'GV' : 'Em';
        const renderedHtml = isBot ? renderMarkdown(msg.text) : escapeHtml(msg.text).replace(/\n/g, '<br>');

        return `
            <div class="qa-msg-row ${isBot ? 'bot' : 'user'}">
                <div class="qa-msg-avatar" style="font-size:0.74rem;font-weight:700;color:#e0f2fe;" title="${isBot ? 'Thầy giáo AI' : 'Em'}">${avatar}</div>
                <div class="qa-msg-bubble">
                    ${renderedHtml}
                </div>
            </div>
        `;
    }).join('');

    renderMath(container);

    const scrollEl = document.getElementById('qa-chat-scroll');
    if (scrollEl) {
        setTimeout(() => {
            scrollEl.scrollTop = scrollEl.scrollHeight;
        }, 50);
    }
}

async function sendTheoryQuestion(customText) {
    if (isTheoryQALoading) return;

    const input = document.getElementById('qa-user-input');
    const questionText = (customText || (input ? input.value : '')).trim();
    if (!questionText) return;

    if (input) input.value = '';

    // Thêm câu hỏi của học sinh vào lịch sử
    currentTheoryQAHistory.push({
        role: 'user',
        text: questionText
    });
    renderQAMessages();

    // Hiệu ứng đang gõ tin nhắn của Thầy giáo AI
    isTheoryQALoading = true;
    const sendBtn = document.getElementById('qa-btn-send');
    if (sendBtn) sendBtn.disabled = true;

    const container = document.getElementById('qa-messages-list');
    const typingId = 'qa-typing-indicator-row';
    const existingTyping = document.getElementById(typingId);
    if (!existingTyping && container) {
        const typingEl = document.createElement('div');
        typingEl.id = typingId;
        typingEl.className = 'qa-msg-row bot';
        typingEl.innerHTML = `
            <div class="qa-msg-avatar" style="font-size:0.74rem;font-weight:700;color:#e0f2fe;">GV</div>
            <div class="qa-msg-bubble">
                <div class="qa-typing-dots">
                    <span></span><span></span><span></span>
                </div>
                <div style="font-size: 0.82rem; color: var(--text-muted); margin-top: 4px;">Thầy đang đọc bài và viết câu trả lời cho em...</div>
            </div>
        `;
        container.appendChild(typingEl);
        const scrollEl = document.getElementById('qa-chat-scroll');
        if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
    }

    try {
        const payload = {
            stage_title: currentTheoryTitle,
            theory_context: currentTheoryContext,
            question: questionText,
            history: currentTheoryQAHistory.slice(0, -1),
            api_key: localStorage.getItem('hsg_custom_api_key') || '',
            model_name: localStorage.getItem('hsg_custom_model') || 'gemini-3.5-flash-lite'
        };

        const res = await apiPost('/api/ai/ask-theory', payload);
        const answer = res.answer || 'Thầy đã nhận được câu hỏi, em hãy thử hỏi lại chi tiết hơn nhé!';

        // Xóa hiệu ứng loading
        const tEl = document.getElementById(typingId);
        if (tEl) tEl.remove();

        currentTheoryQAHistory.push({
            role: 'model',
            text: answer
        });
        renderQAMessages();
    } catch (e) {
        const tEl = document.getElementById(typingId);
        if (tEl) tEl.remove();

        currentTheoryQAHistory.push({
            role: 'model',
            text: `**Thầy giáo AI:** Có chút trục trặc khi kết nối: ${e.message}. Em hãy thử hỏi lại nhé!`
        });
        renderQAMessages();
    } finally {
        isTheoryQALoading = false;
        if (sendBtn) sendBtn.disabled = false;
        if (input) input.focus();
    }
}
window.sendTheoryQuestion = sendTheoryQuestion;

function handleQAChipClick(promptText) {
    switchTab('theory-qa');
    sendTheoryQuestion(promptText);
}
window.handleQAChipClick = handleQAChipClick;

function initTheoryQAListeners() {
    const sendBtn = document.getElementById('qa-btn-send');
    const input = document.getElementById('qa-user-input');
    const resetBtn = document.getElementById('qa-btn-reset');

    sendBtn?.addEventListener('click', () => sendTheoryQuestion());

    input?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendTheoryQuestion();
        }
    });

    resetBtn?.addEventListener('click', () => {
        initTheoryQA(currentTheoryTitle, currentTheoryContext);
    });
}


function toggleInput() {
    const input = document.getElementById('custom-input');
    const btn = document.getElementById('toggle-input');
    if (input.style.display === 'none') {
        input.style.display = 'block';
        if (btn) btn.textContent = '▲';
    } else {
        input.style.display = 'none';
        if (btn) btn.textContent = '▼';
    }
}

// ============================================================================
// API CALLS
// ============================================================================

async function apiGet(path) {
    const headers = {};
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    const res = await fetch(`${API_BASE}${path}`, { headers });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || `API Error: ${res.status}`);
    return data;
}

async function apiPost(path, data) {
    const headers = { 'Content-Type': 'application/json' };
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    const res = await fetch(`${API_BASE}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(data),
    });
    const resData = await res.json();
    if (!res.ok) throw new Error(resData.detail || `API Error: ${res.status}`);
    return resData;
}

async function apiPut(path, data) {
    const headers = { 'Content-Type': 'application/json' };
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    const res = await fetch(`${API_BASE}${path}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify(data),
    });
    const resData = await res.json();
    if (!res.ok) throw new Error(resData.detail || `API Error: ${res.status}`);
    return resData;
}

async function apiDelete(path) {
    const headers = {};
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    const res = await fetch(`${API_BASE}${path}`, {
        method: 'DELETE',
        headers,
    });
    const resData = await res.json();
    if (!res.ok) throw new Error(resData.detail || `API Error: ${res.status}`);
    return resData;
}

// ============================================================================
// DATA LOADING
// ============================================================================

async function loadStages() {
    try {
        const data = await apiGet('/api/stages');
        stagesData = data.stages;
    } catch (e) {
        console.error('Failed to load stages:', e);
    }
}

// ============================================================================
// TIẾN ĐỘ & LOCALSTORAGE SYNC (CHỐNG MẤT TIẾN ĐỘ TRÊN CLOUD MIỄN PHÍ)
// ============================================================================

const STORAGE_KEY_AC_PROBLEMS = 'hsg_ac_problems';

function getStoredACProblems() {
    try {
        const raw = localStorage.getItem(getScopedStorageKey(STORAGE_KEY_AC_PROBLEMS));
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        console.warn('Lỗi đọc localStorage:', e);
        return [];
    }
}

function saveACProblemToStorage(problemId) {
    if (!problemId) return;
    try {
        const list = getStoredACProblems();
        if (!list.includes(problemId)) {
            list.push(problemId);
            localStorage.setItem(getScopedStorageKey(STORAGE_KEY_AC_PROBLEMS), JSON.stringify(list));
        }
    } catch (e) {
        console.warn('Lỗi ghi localStorage:', e);
    }
}

function syncProgressWithLocalStorage() {
    // Khi đã đăng nhập, nguồn chân lý duy nhất là máy chủ (/api/progress) — không trộn dữ liệu trình duyệt cũ!
    if (currentUser && currentUser.id) {
        return;
    }
    const storedACList = getStoredACProblems();
    storedACList.forEach(pid => {
        if (!progressData[pid]) {
            progressData[pid] = {
                problem_id: pid,
                completed: 1,
                best_score: 10,
                total_tests: 10,
                attempts: 1,
            };
        } else {
            progressData[pid].completed = 1;
            if ((progressData[pid].best_score || 0) < 10) {
                progressData[pid].best_score = 10;
            }
        }
    });
}

async function loadProgress() {
    if (!authToken) {
        progressData = {};
        syncProgressWithLocalStorage();
        return;
    }
    try {
        const data = await apiGet('/api/progress');
        progressData = data.progress || {};
    } catch (e) {
        console.error('Failed to load progress from server:', e);
        progressData = {};
    }
}

async function loadStageDetail(stageId) {
    if (stagesDetailCache[stageId]) return stagesDetailCache[stageId];
    try {
        const data = await apiGet(`/api/stages/${stageId}`);
        stagesDetailCache[stageId] = data;
        return data;
    } catch (e) {
        console.error('Failed to load stage detail:', e);
        return null;
    }
}

// ============================================================================
// NAVIGATION
// ============================================================================

function switchView(view) {
    currentView = view;

    // Update nav buttons
    document.querySelectorAll('.nav-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.view === view);
    });

    // Toggle views
    const main = document.getElementById('app-main');
    const roadmap = document.getElementById('roadmap-view');
    const thptView = document.getElementById('thpt-view');

    if (view === 'learn') {
        main.style.display = 'flex';
        roadmap.classList.add('hidden');
        if (thptView) thptView.classList.add('hidden');
        const welcome = document.getElementById('welcome-screen');
        if (welcome && !welcome.classList.contains('hidden')) {
            document.body.classList.add('welcome-active');
            main.classList.add('welcome-active');
        }
    } else {
        document.body.classList.remove('welcome-active');
        main.classList.remove('welcome-active');
        if (typeof window.collapseEditorPanel === 'function') {
            window.collapseEditorPanel();
        }
        if (view === 'roadmap') {
            main.style.display = 'none';
            roadmap.classList.remove('hidden');
            if (thptView) thptView.classList.add('hidden');
            setAppRouteHash('#roadmap');
            renderRoadmap();
            roadmap.scrollTo({ top: 0, behavior: 'smooth' });
            window.scrollTo({ top: 0, behavior: 'smooth' });
        } else if (view === 'thpt') {
            main.style.display = 'none';
            roadmap.classList.add('hidden');
            if (thptView) {
                thptView.classList.remove('hidden');
                loadTHPTContent();
            }
        }
    }
    if (typeof updateMobileBottomNavActive === 'function') {
        updateMobileBottomNavActive(view === 'roadmap' ? 'roadmap' : 'home');
    }
}

async function loadTHPTContent() {
    try {
        const data = await apiGet('/api/thpt');
        const thptHtml = renderMarkdown(data.theory);
        document.getElementById('thpt-content').innerHTML = thptHtml;
        renderMath(document.getElementById('thpt-content'));
    } catch (e) {
        document.getElementById('thpt-content').innerHTML = `<div style="color:red; text-align:center;">Lỗi tải dữ liệu: ${e.message}</div>`;
    }
}

function setTabsMode(mode) {
    const tabTheory = document.getElementById('tab-theory');
    const tabTheoryQa = document.getElementById('tab-theory-qa');
    const tabProblem = document.getElementById('tab-problem');
    const tabAi = document.getElementById('tab-ai');

    if (mode === 'theory') {
        // Chế độ lý thuyết: Hiện "Lý thuyết" và "Thầy giáo AI"
        if (tabTheory) tabTheory.style.display = '';
        if (tabTheoryQa) tabTheoryQa.style.display = '';
        if (tabProblem) tabProblem.style.display = 'none';
        if (tabAi) tabAi.style.display = 'none';
    } else if (mode === 'problem') {
        // Chế độ giải bài / trắc nghiệm: vẫn giữ "Thầy giáo AI" để học sinh hỏi bất kỳ lúc nào
        const isAssignment = currentProblemId && currentProblemId.startsWith('assignment_');
        if (tabTheory) tabTheory.style.display = isAssignment ? 'none' : '';
        if (tabTheoryQa) tabTheoryQa.style.display = '';
        if (tabProblem) tabProblem.style.display = '';
        if (tabAi) tabAi.style.display = '';
    }
}
window.setTabsMode = setTabsMode;

function switchTab(tab) {
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === tab);
    });

    hideWelcomeScreen();
    if (tab !== 'theory-qa') resetLeftPanelScroll('auto');
    document.getElementById('panel-tabs')?.classList.remove('hidden');
    document.getElementById('theory-content')?.classList.add('hidden');
    document.getElementById('theory-qa-content')?.classList.add('hidden');
    document.getElementById('problem-content')?.classList.add('hidden');
    document.getElementById('ai-content')?.classList.add('hidden');

    if (tab === 'theory' && currentStageId) {
        document.getElementById('theory-content')?.classList.remove('hidden');
    } else if (tab === 'theory-qa') {
        document.getElementById('theory-qa-content')?.classList.remove('hidden');
        const scrollEl = document.getElementById('qa-chat-scroll');
        if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
        const inputEl = document.getElementById('qa-user-input');
        if (inputEl) setTimeout(() => inputEl.focus(), 80);
    } else if (tab === 'problem' && currentProblemId) {
        document.getElementById('problem-content')?.classList.remove('hidden');
    } else if (tab === 'ai-feedback') {
        document.getElementById('ai-content')?.classList.remove('hidden');
    }
}

function showWelcomeScreen() {
    if (typeof window.exitLabWorkspace === 'function') {
        window.exitLabWorkspace();
    }
    switchView('learn');
    document.body.classList.add('welcome-active');
    const main = document.getElementById('app-main');
    if (main) main.classList.add('welcome-active');

    const welcome = document.getElementById('welcome-screen');
    if (welcome) welcome.classList.remove('hidden');

    document.getElementById('panel-tabs')?.classList.add('hidden');
    document.getElementById('theory-content')?.classList.add('hidden');
    document.getElementById('theory-qa-content')?.classList.add('hidden');
    document.getElementById('problem-content')?.classList.add('hidden');
    document.getElementById('ai-content')?.classList.add('hidden');

    // Thu gọn editor panel nếu đang mở
    if (typeof window.collapseEditorPanel === 'function') {
        window.collapseEditorPanel();
    }

    currentStageId = null;
    currentProblemId = null;
    setAppRouteHash('#welcome');
    renderSidebar();

    const pLeft = document.getElementById('left-content');
    if (pLeft) pLeft.scrollTo({ top: 0, behavior: 'smooth' });
    if (typeof updateMobileBottomNavActive === 'function') {
        updateMobileBottomNavActive('home');
    }
}
window.showWelcomeScreen = showWelcomeScreen;

function hideWelcomeScreen() {
    if (typeof window.exitLabWorkspace === 'function') {
        window.exitLabWorkspace();
    }
    document.body.classList.remove('welcome-active');
    const main = document.getElementById('app-main');
    if (main) main.classList.remove('welcome-active');
    const welcome = document.getElementById('welcome-screen');
    if (welcome) welcome.classList.add('hidden');
}
window.hideWelcomeScreen = hideWelcomeScreen;

const STAGE_PRACTICE_TITLES = {
    1: "Bài tập về Nhập xuất & Biến cơ bản",
    2: "Bài tập về Cấu trúc Rẽ nhánh & Toán học",
    3: "Bài tập về Vòng lặp & Khử vòng lặp",
    4: "Bài tập về Xử lý Xâu ký tự (String)",
    5: "Bài tập về Danh sách (List) & Set/Dict",
    6: "Bài tập về Số học & Thuật toán thi HSG",
    7: "Bài tập về Sắp xếp & Tìm kiếm nhị phân",
    8: "Bài tập về Prefix Sum, Hai con trỏ & Đệ quy"
};

function getPracticeTitle(stageId) {
    return STAGE_PRACTICE_TITLES[stageId] || `Bài tập Chặng ${stageId}`;
}

// ============================================================================
// SIDEBAR RENDERING
// ============================================================================

let lastSidebarTrack = null;

function getActiveSidebarTrack() {
    if (currentProblemId && String(currentProblemId).startsWith('assignment_')) {
        return 'classroom';
    }
    if (
        (typeof currentStageId === 'string' && currentStageId.startsWith('thpt_')) ||
        (typeof currentProblemId === 'string' && currentProblemId.startsWith('thpt_'))
    ) {
        return 'thpt';
    }
    if (currentStageId !== null && currentStageId !== undefined) {
        return 'hsg';
    }
    if (currentProblemId && /^\d+_\d+$/.test(String(currentProblemId))) {
        return 'hsg';
    }
    return 'all';
}

function renderSidebar() {
    const container = document.getElementById('sidebar-stages');
    const sidebarTitle = document.querySelector('.sidebar-header h2');
    const track = getActiveSidebarTrack();
    document.body.dataset.track = track;
    const trackChanged = track !== lastSidebarTrack;
    lastSidebarTrack = track;

    // Lưu lại trạng thái các folder mà người dùng đã tự mở trong cùng phân hệ
    const openLabels = new Set();
    if (!trackChanged) {
        container.querySelectorAll('.folder-header.open, .subfolder-header.open').forEach(el => {
            const text = el.dataset.folderKey || el.querySelector('.folder-label, .subfolder-label')?.textContent?.trim();
            if (text) openLabels.add(text);
        });
    }

    container.innerHTML = '';
    const readSet = getReadTheorySet();
    const quizStats = getTHPTQuizStats();

    // ---- Helper: tạo folder Level-1 ----
    function makeFolder({ icon, label, key, defaultOpen = false, locked = false, content }) {
        const group = document.createElement('div');
        group.className = 'folder-group';

        const folderKey = key || label;
        const isOpen = openLabels.has(folderKey) || openLabels.has(label) || (trackChanged && defaultOpen) || (!openLabels.size && defaultOpen);
        const header = document.createElement('button');
        header.dataset.folderKey = folderKey;
        header.className = `folder-header${isOpen ? ' open' : ''}${locked ? ' folder-locked' : ''}`;
        header.innerHTML = `
            <span class="folder-icon">${icon}</span>
            <span class="folder-label">${label}</span>
            ${locked ? '<span class="sidebar-lock-badge">Khóa</span>' : ''}
            <span class="folder-arrow">▶</span>
        `;

        const body = document.createElement('div');
        body.className = `folder-content${isOpen ? ' open' : ''}`;
        if (folderKey === 'folder_classroom') {
            body.dataset.classroomBody = 'sidebar';
        }
        content(body);

        header.addEventListener('click', () => {
            const nowOpen = header.classList.toggle('open');
            body.classList.toggle('open', nowOpen);
            if (nowOpen && folderKey === 'folder_classroom') {
                renderSidebarClassroomFolder(body);
            }
        });

        group.appendChild(header);
        group.appendChild(body);
        container.appendChild(group);
    }

    function appendLockedNotice(parentBody, labelText) {
        const notice = document.createElement('div');
        notice.className = 'sidebar-locked-notice';
        notice.innerHTML = `<b>${escapeHtml(labelText)}</b> yêu cầu đăng nhập. Nhấn vào đây để đăng nhập mở khóa →`;
        notice.addEventListener('click', (e) => {
            e.stopPropagation();
            openModal('modal-login');
        });
        parentBody.appendChild(notice);
    }

    function fillHSGTheory(parentBody) {
        stagesData.forEach(stage => {
            const link = document.createElement('button');
            const isTheoryActive = (currentStageId === stage.id && !document.getElementById('theory-content')?.classList.contains('hidden'));
            const isRead = readSet.has('stage_' + stage.id);
            link.className = `problem-link ${isTheoryActive ? 'active' : ''}`;
            link.innerHTML = `
                <span class="problem-status ${isRead ? 'completed' : ''}"></span>
                <span>Chặng ${stage.id}: ${stage.title}</span>
            `;
            link.addEventListener('click', (e) => {
                e.stopPropagation();
                selectStage(stage.id);
                switchTab('theory');
            });
            parentBody.appendChild(link);
        });
    }

    function fillHSGPractice(parentBody) {
        stagesData.forEach(stage => {
            const group = document.createElement('div');
            group.className = 'stage-group';

            const completedCount = stage.problems.filter(p => progressData[p.id]?.completed).length;
            const totalCount = stage.problems.length;
            const isStageActive = (currentStageId === stage.id && !document.getElementById('problem-content')?.classList.contains('hidden'));

            const header = document.createElement('button');
            header.className = `stage-header ${isStageActive ? 'active' : ''}`;
            header.innerHTML = `
                <span class="stage-icon">${stage.icon}</span>
                <span class="stage-title">${getPracticeTitle(stage.id)}</span>
                <span class="stage-progress">${completedCount}/${totalCount}</span>
            `;

            const problems = document.createElement('div');
            problems.className = `stage-problems${isStageActive ? ' open' : ''}`;

            header.addEventListener('click', (e) => {
                e.stopPropagation();
                header.classList.toggle('active');
                problems.classList.toggle('open');
            });

            stage.problems.forEach(p => {
                const link = document.createElement('button');
                const progress = progressData[p.id];
                const statusClass = progress?.completed ? 'completed' : (progress?.attempts > 0 ? 'attempted' : '');
                const diffClass = p.difficulty === 'Khởi động' ? 'easy' : (p.difficulty === 'Vận dụng' ? 'medium' : 'hard');

                link.className = `problem-link ${currentProblemId === p.id ? 'active' : ''}`;
                link.innerHTML = `
                    <span class="problem-status ${statusClass}"></span>
                    <span>${p.title}</span>
                    <span class="difficulty-badge ${diffClass}">${p.difficulty === 'Khởi động' ? '' : p.difficulty === 'Vận dụng' ? '' : ''}</span>
                `;
                link.addEventListener('click', (e) => {
                    e.stopPropagation();
                    selectProblem(stage.id, p.id);
                });
                problems.appendChild(link);
            });

            group.appendChild(header);
            group.appendChild(problems);
            parentBody.appendChild(group);
        });
    }

    function fillTHPTTheory(parentBody) {
        const topics = [
            { id: "1", title: "1. Mạng máy tính" },
            { id: "2", title: "2. Trí tuệ nhân tạo (AI)" },
            { id: "3", title: "3. Cơ sở dữ liệu (CSDL)" },
            { id: "4", title: "4. HTML & CSS" },
            { id: "5", title: "5. Bảo mật & An toàn" }
        ];
        topics.forEach(topic => {
            const link = document.createElement('button');
            const isTopicActive = (currentStageId === 'thpt_' + topic.id && !document.getElementById('theory-content')?.classList.contains('hidden'));
            const isRead = readSet.has('thpt_' + topic.id);
            link.className = `problem-link ${isTopicActive ? 'active' : ''}`;
            link.innerHTML = `<span class="problem-status ${isRead ? 'completed' : ''}"></span> <span>${topic.title}</span>`;
            link.addEventListener('click', (e) => {
                e.stopPropagation();
                selectTHPTTheory(topic.id);
            });
            parentBody.appendChild(link);
        });
    }

    function fillTHPTHandsOn(parentBody) {
        const labEnvs = [
            { id: 'python', title: 'Mô phỏng IDE Python (Code & Debug)' },
            { id: 'html', title: 'Mô phỏng HTML & CSS (Live Preview)' },
            { id: 'sql', title: 'Mô phỏng Hệ QTCSDL SQL (Tạo bảng & Truy vấn)' }
        ];
        labEnvs.forEach(env => {
            const btn = document.createElement('button');
            const isActive = currentStageId === ('thpt_lab_' + env.id);
            btn.className = `problem-link ${isActive ? 'active' : ''}`;
            btn.innerHTML = `<span class="problem-status ${isActive ? 'attempted' : ''}"></span> <span>${env.title}</span>`;
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (typeof window.openTHPTLab === 'function') {
                    window.openTHPTLab(env.id);
                }
            });
            parentBody.appendChild(btn);
        });

        const sqlBtn = document.createElement('button');
        const isSqlDone = !!progressData['thpt_3_sql']?.completed;
        sqlBtn.className = `problem-link ${currentProblemId === 'thpt_3_sql' ? 'active' : ''}`;
        sqlBtn.innerHTML = `<span class="problem-status ${isSqlDone ? 'completed' : ''}"></span> <span>Thực hành truy vấn SQL (8 câu)</span>`;
        sqlBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            selectTHPTSQLExercise();
        });
        parentBody.appendChild(sqlBtn);
    }

    function fillTHPTQuiz(parentBody) {
        const practiceTopics = [
            { id: "1", title: "1. Trắc nghiệm Mạng máy tính" },
            { id: "2", title: "2. Trắc nghiệm AI & Học máy" },
            { id: "3", title: "3. Trắc nghiệm CSDL & SQL" },
            { id: "4", title: "4. Trắc nghiệm HTML & CSS" },
            { id: "5", title: "5. Trắc nghiệm Bảo mật & An toàn" }
        ];
        practiceTopics.forEach(topic => {
            const link = document.createElement('button');
            const isPracticeActive = (currentStageId === 'thpt_practice_' + topic.id && !document.getElementById('problem-content')?.classList.contains('hidden'));
            const tStat = quizStats.perTopic[topic.id] || { answered: 0, total: 20 };
            const stClass = tStat.answered >= 20 ? 'completed' : (tStat.answered > 0 ? 'attempted' : '');
            link.className = `problem-link ${isPracticeActive ? 'active' : ''}`;
            link.innerHTML = `<span class="problem-status ${stClass}"></span> <span>${topic.title}</span><span class="stage-progress">${tStat.answered}/20</span>`;
            link.addEventListener('click', (e) => {
                e.stopPropagation();
                selectTHPTPractice(topic.id);
            });
            parentBody.appendChild(link);
        });
    }

    // ---- HIỂN THỊ SIDEBAR THEO ĐÚNG PHÂN HỆ ĐANG CHỌN ----
    const loggedIn = isUserLoggedIn();

    if (track === 'hsg') {
        if (sidebarTitle) sidebarTitle.textContent = 'Ôn thi HSG Python';
        const onProblem = loggedIn && !!currentProblemId && !String(currentProblemId).startsWith('assignment_');

        makeFolder({
            icon: '',
            label: 'Lí thuyết',
            key: 'hsg_theory',
            defaultOpen: !onProblem,
            content: fillHSGTheory
        });

        makeFolder({
            icon: '',
            label: 'Thực hành',
            key: 'hsg_practice',
            defaultOpen: onProblem,
            locked: !loggedIn,
            content(body) {
                if (!loggedIn) {
                    appendLockedNotice(body, 'Thực hành & Viết Code HSG');
                    return;
                }
                fillHSGPractice(body);
            }
        });

        makeFolder({
            icon: '',
            label: 'Bài tập',
            key: 'folder_classroom',
            defaultOpen: false,
            locked: !loggedIn,
            content(body) {
                renderSidebarClassroomFolder(body);
            }
        });
        return;
    }

    if (track === 'thpt') {
        if (sidebarTitle) sidebarTitle.textContent = 'Ôn TN THPT Quốc gia';
        const onHandsOn = loggedIn && (
            currentProblemId === 'thpt_3_sql' ||
            (typeof currentStageId === 'string' && currentStageId.startsWith('thpt_lab_'))
        );
        const onQuiz = loggedIn && typeof currentProblemId === 'string' && currentProblemId.startsWith('thpt_quiz_');

        makeFolder({
            icon: '',
            label: 'Lí thuyết',
            key: 'thpt_theory',
            defaultOpen: !onHandsOn && !onQuiz,
            content: fillTHPTTheory
        });

        makeFolder({
            icon: '',
            label: 'Thực hành',
            key: 'thpt_hands_on',
            defaultOpen: onHandsOn,
            locked: !loggedIn,
            content(body) {
                if (!loggedIn) {
                    appendLockedNotice(body, 'Thực hành Python, HTML & SQL');
                    return;
                }
                fillTHPTHandsOn(body);
            }
        });

        makeFolder({
            icon: '',
            label: 'Bài tập',
            key: 'thpt_practice',
            defaultOpen: onQuiz,
            locked: !loggedIn,
            content(body) {
                if (!loggedIn) {
                    appendLockedNotice(body, 'Bài tập Trắc nghiệm THPT');
                    return;
                }
                fillTHPTQuiz(body);
            }
        });
        return;
    }

    if (track === 'classroom') {
        if (sidebarTitle) sidebarTitle.textContent = 'Bài tập lớp học';
        makeFolder({
            icon: '',
            label: 'Bài tập lớp học',
            key: 'folder_classroom',
            defaultOpen: true,
            content(body) {
                renderSidebarClassroomFolder(body);
            }
        });
        return;
    }

    // Mặc định (khi chưa chọn phân hệ cụ thể)
    if (sidebarTitle) sidebarTitle.textContent = 'Lộ trình học';
    makeFolder({
        icon: '',
        label: 'Ôn HSG',
        key: 'folder_hsg',
        defaultOpen: false,
        content(body) {
            fillHSGTheory(body);
        }
    });
    makeFolder({
        icon: '',
        label: 'Ôn TN THPT Quốc gia',
        key: 'folder_thpt',
        defaultOpen: false,
        content(body) {
            fillTHPTTheory(body);
        }
    });
    makeFolder({
        icon: '',
        label: 'Bài tập lớp học',
        key: 'folder_classroom',
        defaultOpen: false,
        content(body) {
            renderSidebarClassroomFolder(body);
        }
    });
}


// ============================================================================
// STAGE & PROBLEM SELECTION
// ============================================================================

function configureEditorForTopic(topicId) {
    const tabProblem = document.getElementById('tab-problem');
    const tabAi = document.getElementById('tab-ai');
    const expandBtn = document.getElementById('editor-expand-btn');
    const panelRight = document.getElementById('panel-right');
    
    const editorTitleText = document.getElementById('editor-title-text');
    const editorLangBadge = document.getElementById('editor-lang-badge');
    const runBtn = document.getElementById('run-code');
    const debugBtn = document.getElementById('debug-code');

    // Reset everything to default first
    if (tabProblem) tabProblem.style.display = '';
    if (tabAi) tabAi.style.display = '';
    if (expandBtn) {
        expandBtn.style.display = '';
        expandBtn.innerHTML = '▶ Code';
    }
    if (editorTitleText) editorTitleText.innerText = 'Code Editor';
    if (editorLangBadge) editorLangBadge.style.display = '';
    if (runBtn) runBtn.style.display = '';
    if (debugBtn) debugBtn.style.display = '';

    const defaultPyCode = '# Viết code Python ở đây\nimport sys\ninput = sys.stdin.readline\n\n';

    if (topicId === 'quiz') {
        if (expandBtn) {
            expandBtn.style.display = '';
            expandBtn.innerHTML = '▶ Nháp / Code';
        }
        if (editorTitleText) editorTitleText.innerText = 'Nháp / Thử nghiệm';
        if (tabProblem) tabProblem.style.display = '';
        if (tabAi) tabAi.style.display = 'none';
        if (panelRight && !panelRight.classList.contains('collapsed')) {
            const toggleBtn = document.getElementById('toggle-editor-panel');
            if (toggleBtn) toggleBtn.click();
        }
    } else if (topicId === "3") {
        if (expandBtn) expandBtn.innerHTML = '▲ Làm Bài';
        if (editorTitleText) editorTitleText.innerText = 'Làm Bài';
        if (editorLangBadge) editorLangBadge.style.display = 'none';
        if (runBtn) runBtn.style.display = 'none';
        if (debugBtn) debugBtn.style.display = 'none';
        if (editor && editor.getValue().trim() === defaultPyCode.trim()) {
            editor.setValue('');
        }
    } else if (topicId === "4") {
        // Keeps defaults for HTML/CSS
    } else if (topicId) { // topicId is 1, 2, 5
        if (tabProblem) tabProblem.style.display = 'none';
        if (tabAi) tabAi.style.display = 'none';
        if (expandBtn) expandBtn.style.display = 'none';
        if (panelRight && !panelRight.classList.contains('collapsed')) {
            const toggleBtn = document.getElementById('toggle-editor-panel');
            if (toggleBtn) toggleBtn.click();
        }
    }

    if (!topicId || topicId === "4") {
         if (editor && editor.getValue().trim() === '') {
             editor.setValue(defaultPyCode);
         }
    }

    syncEditorAuthLockUI();
}

function renderTheoryWithToc(container, theoryHtml, footerHtml, practiceActionHtml = '') {
    if (!container) return;
    container.innerHTML = `
        <div class="theory-layout-grid">
            <article class="theory-main-article">
                ${theoryHtml}
                ${footerHtml || ''}
            </article>
            <aside class="theory-toc-card">
                <div class="theory-toc-title">Nội dung bài học</div>
                <div class="theory-toc-list"></div>
                <div class="theory-toc-actions">
                    ${practiceActionHtml}
                    <button type="button" class="btn-secondary" onclick="switchTab('theory-qa')">Hỏi Thầy giáo AI</button>
                </div>
            </aside>
        </div>
    `;

    const article = container.querySelector('.theory-main-article');
    const tocList = container.querySelector('.theory-toc-list');
    const tocCard = container.querySelector('.theory-toc-card');

    if (article && tocList) {
        let headings = Array.from(article.querySelectorAll('h2'));
        if (headings.length < 2) {
            headings = Array.from(article.querySelectorAll('h2, h3'));
        }
        if (headings.length === 0 && tocCard) {
            tocCard.style.display = 'none';
        } else {
            headings.forEach((h, idx) => {
                const secId = `theory-sec-${idx}`;
                h.id = secId;
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'theory-toc-link';
                btn.textContent = h.textContent.trim();
                btn.addEventListener('click', () => {
                    tocList.querySelectorAll('.theory-toc-link').forEach(b => b.classList.remove('active'));
                    btn.classList.add('active');
                    scrollWithinContainer(document.getElementById('left-content'), h, { block: 'start', offset: 20 });
                });
                tocList.appendChild(btn);
            });
            const firstBtn = tocList.querySelector('.theory-toc-link');
            if (firstBtn) firstBtn.classList.add('active');
        }
    }

    renderMath(container);
    resetLeftPanelScroll('auto');
}

async function selectTHPTTheory(topicId) {
    currentStageId = 'thpt_' + topicId;
    currentProblemId = null;
    setAppRouteHash(`#thpt-theory/${encodeURIComponent(topicId)}`);

    hideWelcomeScreen();
    markTheoryAsRead('thpt_' + topicId);
    setTabsMode('theory');
    document.getElementById('panel-tabs')?.classList.remove('hidden');
    document.getElementById('problem-content')?.classList.add('hidden');
    document.getElementById('ai-content')?.classList.add('hidden');
    document.getElementById('theory-qa-content')?.classList.add('hidden');
    document.getElementById('theory-content')?.classList.remove('hidden');

    document.getElementById('theory-content').innerHTML = '<div style="text-align: center; color: #a6adc8;">Đang tải dữ liệu...</div>';
    
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === 'theory');
    });

    configureEditorForTopic(topicId);
    setTabsMode('theory');

    try {
        const data = await apiGet(`/api/thpt/${topicId}`);
        const thptHtml = renderMarkdown(data.theory);
        const footerHtml = `
            <div class="theory-footer-actions">
                <span class="theory-read-pill">✓ Đã ghi nhận đã đọc Chuyên đề ${escapeHtml(topicId)} THPT Quốc gia</span>
                <button type="button" class="btn-secondary" onclick="selectTHPTPractice('${escapeHtml(topicId)}')">Làm 20 câu Trắc nghiệm CĐ ${escapeHtml(topicId)}</button>
            </div>
        `;
        const quickPracticeBtn = `<button type="button" class="btn-primary" onclick="selectTHPTPractice('${escapeHtml(topicId)}')">Làm trắc nghiệm CĐ ${escapeHtml(topicId)}</button>`;
        renderTheoryWithToc(document.getElementById('theory-content'), thptHtml, footerHtml, quickPracticeBtn);

        initTheoryQA(data.title || `Chuyên đề ${topicId} THPT Quốc gia`, data.theory);
    } catch (e) {
        document.getElementById('theory-content').innerHTML = `<div style="color:red; text-align:center;">Lỗi tải dữ liệu: ${e.message}</div>`;
    }
    
    switchView('learn');
    renderSidebar();
}

async function selectTHPTSQLExercise() {
    if (!isUserLoggedIn()) {
        requireLoginForPractice('Thực hành truy vấn SQL');
        return;
    }
    currentStageId = 'thpt_3';
    currentProblemId = 'thpt_3_sql';
    setAppRouteHash('#thpt-sql');

    hideWelcomeScreen();
    configureEditorForTopic('3');
    setTabsMode('problem');

    document.getElementById('panel-tabs')?.classList.remove('hidden');
    document.getElementById('theory-content')?.classList.add('hidden');
    document.getElementById('theory-qa-content')?.classList.add('hidden');
    document.getElementById('ai-content')?.classList.add('hidden');
    document.getElementById('problem-content')?.classList.remove('hidden');

    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === 'problem');
    });

    if (typeof window.expandEditorPanel === 'function') {
        window.expandEditorPanel();
    }

    document.getElementById('problem-content').innerHTML = '<div style="text-align:center;color:var(--text-muted);padding:32px;">Đang tải bài thực hành SQL...</div>';

    try {
        const [exRes, theoryRes] = await Promise.all([
            apiGet('/api/thpt/3_exercises'),
            apiGet('/api/thpt/3').catch(() => ({ theory: '' }))
        ]);
        document.getElementById('problem-content').innerHTML = renderMarkdown(exRes.theory || '');
        renderMath(document.getElementById('problem-content'));
        if (theoryRes?.theory) {
            renderTheoryWithToc(
                document.getElementById('theory-content'),
                renderMarkdown(theoryRes.theory),
                '',
                `<button type="button" class="btn-primary" onclick="switchTab('problem')">Quay lại Thực hành SQL</button>`
            );
        }
        initTheoryQA('Thực hành SQL — Chuyên đề 3 CSDL', (exRes.theory || '') + '\n\n' + (theoryRes?.theory || ''));
    } catch (e) {
        document.getElementById('problem-content').innerHTML = `<div style="color:#ef4444;text-align:center;padding:32px;">Lỗi tải bài thực hành SQL: ${escapeHtml(e.message)}</div>`;
    }

    const savedCode = getStoredProblemCode('thpt_3_sql');
    if (savedCode && savedCode.trim()) {
        editor.setValue(savedCode);
    } else {
        editor.setValue('-- Viết 8 câu lệnh SQL (SELECT) tại đây rồi bấm Nộp bài\nSELECT MaHS, HoTen, MaLop FROM HOC_SINH;\n');
    }
    setTimeout(() => editor && editor.refresh(), 50);

    switchView('learn');
    renderSidebar();
}
window.selectTHPTSQLExercise = selectTHPTSQLExercise;

// ============================================================================
// THPT MULTIPLE-CHOICE QUIZ PRACTICE (20 CÂU CÓ BẪY + TỔNG KẾT + ĐỒNG HỒ 45 PHÚT)
// ============================================================================

let currentQuizData = null;
let thptTimerInterval = null;
let thptTimerSeconds = 45 * 60;
let thptTimerRunning = false;

function formatCountdown(sec) {
    const m = Math.floor(Math.max(0, sec) / 60);
    const s = Math.max(0, sec) % 60;
    return `${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
}

window.toggleTHPTTimer = function() {
    if (thptTimerRunning) {
        clearInterval(thptTimerInterval);
        thptTimerInterval = null;
        thptTimerRunning = false;
    } else {
        if (thptTimerSeconds <= 0) thptTimerSeconds = 45 * 60;
        thptTimerRunning = true;
        thptTimerInterval = setInterval(() => {
            thptTimerSeconds -= 1;
            const valEl = document.getElementById('thpt-timer-val');
            if (valEl) valEl.textContent = formatCountdown(thptTimerSeconds);
            if (thptTimerSeconds <= 0) {
                clearInterval(thptTimerInterval);
                thptTimerInterval = null;
                thptTimerRunning = false;
                if (currentQuizData) submitTHPTQuizSummary(currentQuizData.topic_id, true);
            }
        }, 1000);
    }
    const btn = document.getElementById('thpt-timer-toggle');
    if (btn) btn.textContent = thptTimerRunning ? 'Tạm dừng' : 'Bắt đầu 45p';
};

window.resetTHPTTimer = function() {
    clearInterval(thptTimerInterval);
    thptTimerInterval = null;
    thptTimerRunning = false;
    thptTimerSeconds = 45 * 60;
    const valEl = document.getElementById('thpt-timer-val');
    if (valEl) valEl.textContent = '45:00';
    const btn = document.getElementById('thpt-timer-toggle');
    if (btn) btn.textContent = 'Bắt đầu 45p';
};

window.submitTHPTQuizSummary = function(topicId, fromTimeout = false) {
    if (!currentQuizData || currentQuizData.topic_id !== topicId) return;
    clearInterval(thptTimerInterval);
    thptTimerInterval = null;
    thptTimerRunning = false;

    const questions = currentQuizData.questions || [];
    const { answers: savedAnswers } = getTHPTTopicStorage(topicId);

    let correctCount = 0;
    let answeredCount = 0;
    questions.forEach(q => {
        if (savedAnswers[q.id] !== undefined) {
            answeredCount++;
            if (savedAnswers[q.id] === q.answer) correctCount++;
        }
    });

    saveTHPTTopicStorage(topicId, savedAnswers, {
        submitted: true,
        answered: answeredCount,
        correct: correctCount,
        total: questions.length,
        submittedAt: new Date().toISOString(),
    });

    renderTHPTQuiz(currentQuizData);
    renderSidebar();
    const sumEl = document.getElementById('thpt-quiz-summary-card');
    if (sumEl) {
        scrollWithinContainer(document.getElementById('left-content'), sumEl, { block: 'start', offset: 16 });
    }
    const score = (correctCount * (10 / (questions.length || 1))).toFixed(1);
    showToast(fromTimeout ? `Hết 45 phút! Điểm tổng kết: ${score}/10 (${correctCount}/${questions.length} câu)` : `Đã nộp bài! Kết quả: ${score}/10 điểm (${correctCount}/${questions.length} câu đúng)`);
};

async function selectTHPTPractice(topicId) {
    if (!isUserLoggedIn()) {
        requireLoginForPractice('Bài tập Trắc nghiệm THPT');
        return;
    }
    currentStageId = 'thpt_practice_' + topicId;
    currentProblemId = 'thpt_quiz_' + topicId;
    setAppRouteHash(`#thpt-quiz/${encodeURIComponent(topicId)}`);

    hideWelcomeScreen();
    setTabsMode('problem');
    document.getElementById('panel-tabs')?.classList.remove('hidden');
    document.getElementById('theory-content')?.classList.add('hidden');
    document.getElementById('theory-qa-content')?.classList.add('hidden');
    document.getElementById('ai-content')?.classList.add('hidden');
    document.getElementById('problem-content')?.classList.remove('hidden');

    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === 'problem');
    });

    configureEditorForTopic('quiz');

    document.getElementById('problem-content').innerHTML = `
        <div style="text-align: center; color: var(--text-secondary); padding: 48px 20px;">
            <div style="font-size: 1.05rem; font-weight: 600; color: var(--text-primary);">Đang tải 20 câu hỏi trắc nghiệm chuyên đề ${escapeHtml(topicId)}...</div>
            <div style="font-size: 0.85rem; color: var(--text-muted); margin-top: 6px;">Hệ thống đang nạp các câu hỏi và phần giải thích chi tiết</div>
        </div>
    `;

    try {
        const [quizData, theoryRes] = await Promise.all([
            apiGet(`/api/thpt/practice/${topicId}`),
            apiGet(`/api/thpt/${topicId}`).catch(() => ({ theory: '' }))
        ]);
        if (theoryRes?.theory) {
            document.getElementById('theory-content').innerHTML = renderMarkdown(theoryRes.theory);
            renderMath(document.getElementById('theory-content'));
        }
        initTheoryQA(quizData.topic_title || `Chuyên đề ${topicId} THPT Quốc gia`, theoryRes?.theory || quizData.description || '');
        renderTHPTQuiz(quizData);
    } catch (e) {
        document.getElementById('problem-content').innerHTML = `
            <div style="color: #ef4444; text-align: center; padding: 48px 20px;">
                <div style="font-weight: 600;">Lỗi tải bài tập trắc nghiệm: ${escapeHtml(e.message)}</div>
            </div>
        `;
    }

    switchView('learn');
    renderSidebar();
}
window.selectTHPTPractice = selectTHPTPractice;

function renderTHPTQuiz(quizData) {
    currentQuizData = quizData;
    const topicId = quizData.topic_id;
    const questions = quizData.questions || [];

    const { answers: savedAnswers, meta: savedMeta } = getTHPTTopicStorage(topicId);
    const isSubmitted = !!savedMeta.submitted;

    const container = document.getElementById('problem-content');
    
    let answeredCount = 0;
    let correctCount = 0;
    const wrongList = [];
    questions.forEach(q => {
        if (savedAnswers[q.id] !== undefined) {
            answeredCount++;
            if (savedAnswers[q.id] === q.answer) correctCount++;
            else wrongList.push(q.id);
        }
    });

    if (savedMeta.answered !== answeredCount || savedMeta.correct !== correctCount) {
        saveTHPTTopicStorage(topicId, savedAnswers, {
            ...savedMeta,
            submitted: isSubmitted,
            answered: answeredCount,
            correct: correctCount,
            total: questions.length,
        });
    }

    const score = (correctCount * (10 / (questions.length || 1))).toFixed(1);
    const pct = questions.length ? Math.round((correctCount / questions.length) * 100) : 0;

    const summaryCardHtml = isSubmitted ? `
        <div class="thpt-summary-card" id="thpt-quiz-summary-card">
            <div class="thpt-summary-main">
                <div>
                    <div class="thpt-summary-kicker">KẾT QUẢ TỔNG KẾT CHUYÊN ĐỀ</div>
                    <h2 class="thpt-summary-score">${score} / 10 điểm <span>(${correctCount}/${questions.length} câu đúng • ${pct}%)</span></h2>
                    <p class="thpt-summary-note">
                        ${correctCount >= 18 ? 'Nắm vững kiến thức chuyên đề! Sẵn sàng bước vào đề thi THPT Quốc gia.' :
                          correctCount >= 12 ? 'Mức khá — hãy rà soát lại các câu bẫy làm sai bên dưới.' :
                          'Cần ôn lại lý thuyết và đọc kỹ giải thích ở từng câu để tránh mất điểm bẫy.'}
                    </p>
                </div>
                <button type="button" class="btn-secondary" onclick="resetTHPTQuiz('${topicId}')">Làm lại bài thi</button>
            </div>
            ${wrongList.length > 0 ? `
                <div class="thpt-summary-wrong">
                    <span>Câu làm sai cần xem lại:</span>
                    ${wrongList.map(qid => `<button type="button" class="thpt-wrong-chip" onclick="scrollToQuizQuestion(${qid})">Câu ${qid}</button>`).join('')}
                </div>
            ` : ''}
        </div>
    ` : '';

    let paletteHtml = '';
    questions.forEach(q => {
        let statusClass = 'unanswered';
        let labelText = `${q.id}`;
        if (savedAnswers[q.id] !== undefined) {
            if (savedAnswers[q.id] === q.answer) {
                statusClass = 'correct';
                labelText = `${q.id} ✓`;
            } else {
                statusClass = 'wrong';
                labelText = `${q.id} ✗`;
            }
        }
        paletteHtml += `
            <button class="quiz-nav-btn ${statusClass}" onclick="scrollToQuizQuestion(${q.id})" id="q-nav-${q.id}" title="Chuyển đến câu ${q.id}">
                ${labelText}
            </button>
        `;
    });

    let questionsHtml = '';
    questions.forEach(q => {
        const userChoice = savedAnswers[q.id];
        const isAnswered = userChoice !== undefined;
        const isCorrect = userChoice === q.answer;

        let optionsHtml = '';
        q.options.forEach((opt, idx) => {
            let optClass = 'quiz-opt';
            let iconBadge = '';
            
            if (isAnswered) {
                if (idx === q.answer) {
                    optClass += ' opt-correct';
                    iconBadge = '<span class="opt-badge correct-badge">Đáp án đúng</span>';
                } else if (idx === userChoice) {
                    optClass += ' opt-wrong';
                    iconBadge = '<span class="opt-badge wrong-badge">Lựa chọn của bạn</span>';
                }
            } else {
                optClass += ' opt-clickable';
            }

            optionsHtml += `
                <button class="${optClass}" onclick="handleQuizAnswer('${topicId}', ${q.id}, ${idx})" ${isAnswered ? 'disabled' : ''}>
                    <span class="opt-text">${escapeHtml(opt)}</span>
                    ${iconBadge}
                </button>
            `;
        });

        let feedbackHtml = '';
        if (isAnswered) {
            feedbackHtml = `
                <div class="quiz-feedback">
                    <div class="quiz-result-header">
                        ${isCorrect ? '<span style="color:#10b981;">Chính xác! Em nắm kiến thức rất chắc.</span>' : '<span style="color:#ef4444;">Chưa chính xác! Hãy đọc kỹ bẫy thi bên dưới để tránh mất điểm.</span>'}
                    </div>
                    ${q.trap ? `
                        <div class="quiz-trap-box">
                            <div class="trap-box-title">BẪY THƯỜNG GẶP & LỖI SAI KINH ĐIỂN:</div>
                            <div class="trap-box-content">${escapeHtml(q.trap)}</div>
                        </div>
                    ` : ''}
                    <div class="quiz-explain-box">
                        <div class="explain-box-title">GIẢI THÍCH CHI TIẾT (CHUẨN GDPT 2018):</div>
                        <div class="explain-box-content">${escapeHtml(q.explanation || 'Đang cập nhật giải thích.')}</div>
                    </div>
                </div>
            `;
        }

        questionsHtml += `
            <div class="quiz-question-card ${isAnswered ? (isCorrect ? 'card-correct' : 'card-wrong') : ''}" id="quiz-q-${q.id}">
                <div class="q-header">
                    <span class="q-badge">Câu ${q.id} / ${questions.length}</span>
                    ${isAnswered ? (isCorrect ? '<span class="q-status-tag tag-success">Đúng (+0.5đ)</span>' : '<span class="q-status-tag tag-danger">Sai (0đ)</span>') : '<span class="q-status-tag tag-pending">Chưa làm</span>'}
                </div>
                <h3 class="q-title">${escapeHtml(q.question)}</h3>
                <div class="q-options-list">
                    ${optionsHtml}
                </div>
                ${feedbackHtml}
            </div>
        `;
    });

    container.innerHTML = `
        <div class="thpt-quiz-container">
            <div class="quiz-header-banner">
                <div class="quiz-badge-strip">
                    <span class="q-strip-badge">THI TỐT NGHIỆP THPT QUỐC GIA</span>
                    <span class="q-strip-tag">20 CÂU HỎI TRỌNG TÂM CÓ BẪY</span>
                    <div class="thpt-timer-pill">
                        <span class="thpt-timer-label">Thi thử 45p:</span>
                        <span class="thpt-timer-val" id="thpt-timer-val">${formatCountdown(thptTimerSeconds)}</span>
                        <button type="button" class="thpt-timer-btn" id="thpt-timer-toggle" onclick="toggleTHPTTimer()">${thptTimerRunning ? 'Tạm dừng' : 'Bắt đầu 45p'}</button>
                        <button type="button" class="thpt-timer-btn" onclick="resetTHPTTimer()" title="Đặt lại 45:00">Đặt lại</button>
                    </div>
                </div>
                <h1 class="quiz-main-title">${escapeHtml(quizData.topic_title)}</h1>
                <p class="quiz-main-desc">${escapeHtml(quizData.description)}</p>

                <div class="quiz-live-stats">
                    <div class="quiz-stat-box">
                        <div class="q-stat-val" id="quiz-answered-count">${answeredCount} / ${questions.length}</div>
                        <div class="q-stat-lbl">Đã trả lời</div>
                    </div>
                    <div class="quiz-stat-box">
                        <div class="q-stat-val" style="color: #10b981;" id="quiz-correct-count">${correctCount}</div>
                        <div class="q-stat-lbl">Số câu đúng</div>
                    </div>
                    <div class="quiz-stat-box">
                        <div class="q-stat-val" style="color: #38bdf8;" id="quiz-score">${score}</div>
                        <div class="q-stat-lbl">Điểm (/10 • 0.5đ/câu)</div>
                    </div>
                    <div class="quiz-actions-group" style="display:flex; gap:8px; flex-wrap:wrap;">
                        <button type="button" class="btn-primary" style="width:auto; margin:0; padding:8px 16px; font-size:0.84rem;" onclick="submitTHPTQuizSummary('${topicId}')">
                            Nộp bài &amp; Tổng kết
                        </button>
                        <button type="button" class="quiz-btn-reset" onclick="resetTHPTQuiz('${topicId}')" title="Xóa toàn bộ kết quả đã chọn để luyện lại">
                            Làm lại từ đầu
                        </button>
                    </div>
                </div>

                ${summaryCardHtml}

                <div class="quiz-palette-wrapper">
                    <div class="palette-label">Bảng câu hỏi nhanh (Bấm số để cuộn ngay tới câu):</div>
                    <div class="quiz-palette">
                        ${paletteHtml}
                    </div>
                </div>
            </div>

            <div class="quiz-questions-list">
                ${questionsHtml}
            </div>

            <div class="quiz-bottom-submit-bar">
                <button type="button" class="btn-primary" style="width:auto; margin:0; padding:11px 28px;" onclick="submitTHPTQuizSummary('${topicId}')">
                    Nộp bài &amp; Xem bảng tổng kết (${answeredCount}/${questions.length} câu)
                </button>
            </div>
        </div>
    `;
}

function handleQuizAnswer(topicId, questionId, optionIdx) {
    const { answers: savedAnswers, meta: savedMeta } = getTHPTTopicStorage(topicId);
    savedAnswers[questionId] = optionIdx;
    let correctCount = 0;
    let answeredCount = 0;
    const questions = currentQuizData?.questions || [];
    questions.forEach(q => {
        if (savedAnswers[q.id] !== undefined) {
            answeredCount++;
            if (savedAnswers[q.id] === q.answer) correctCount++;
        }
    });
    saveTHPTTopicStorage(topicId, savedAnswers, {
        ...savedMeta,
        answered: answeredCount || Object.keys(savedAnswers).length,
        correct: correctCount,
        total: questions.length || 20,
    });

    if (currentQuizData && currentQuizData.topic_id === topicId) {
        renderTHPTQuiz(currentQuizData);
        setTimeout(() => {
            scrollToQuizQuestion(questionId);
        }, 50);
    }
}
window.handleQuizAnswer = handleQuizAnswer;

function scrollToQuizQuestion(qId) {
    const el = document.getElementById(`quiz-q-${qId}`);
    if (el) {
        scrollWithinContainer(document.getElementById('left-content'), el, { block: 'center' });
        el.classList.add('highlight-pulse');
        setTimeout(() => el.classList.remove('highlight-pulse'), 1200);
    }
}
window.scrollToQuizQuestion = scrollToQuizQuestion;

async function resetTHPTQuiz(topicId) {
    const ok = await modernConfirm(
        "Em có chắc chắn muốn xóa toàn bộ kết quả đã chọn của chuyên đề này để làm lại từ đầu không?",
        "Làm Lại Chuyên Đề",
        "warning",
        "Làm Lại",
        "Hủy Bỏ"
    );
    if (ok) {
        saveTHPTTopicStorage(topicId, {}, { submitted: false, answered: 0, correct: 0, total: 20 });
        if (currentQuizData && currentQuizData.topic_id === topicId) {
            renderTHPTQuiz(currentQuizData);
            renderSidebar();
            resetLeftPanelScroll('smooth');
        }
    }
}
window.resetTHPTQuiz = resetTHPTQuiz;

async function selectStage(stageId) {
    currentStageId = stageId;
    currentProblemId = null;
    setAppRouteHash(`#stage/${stageId}`);

    configureEditorForTopic(null);
    markTheoryAsRead('stage_' + stageId);

    // Load stage detail
    const detail = await loadStageDetail(stageId);
    if (!detail) return;

    // Render theory
    const fullTheoryRaw = detail.theory + '\n\n' + (detail.weapon || '');
    const theoryHtml = renderMarkdown(fullTheoryRaw);
    const footerHtml = `
        <div class="theory-footer-actions">
            <span class="theory-read-pill">✓ Đã ghi nhận đã đọc Chặng ${stageId}</span>
            <button type="button" class="btn-secondary" onclick="goToStage(${stageId})">Chuyển sang Bài tập Chặng ${stageId}</button>
        </div>
    `;
    const quickPracticeBtn = `<button type="button" class="btn-primary" onclick="goToStage(${stageId})">Làm bài tập Chặng ${stageId}</button>`;
    renderTheoryWithToc(document.getElementById('theory-content'), theoryHtml, footerHtml, quickPracticeBtn);

    // Khởi tạo mục Hỏi đáp Thầy giáo AI cho bài học này
    initTheoryQA(detail.title || `Chặng ${stageId}`, fullTheoryRaw);

    // Ở mục lý thuyết: hiển thị Lý thuyết + Thầy giáo AI, ẨN Đề bài & AI Mentor
    setTabsMode('theory');
    switchTab('theory');

    renderSidebar();
}

function applyRestoredSubmissionToUI(problemId, sub) {
    if (!sub || currentProblemId !== problemId) return;
    if (sub.code && sub.code.trim()) {
        const currentVal = editor ? editor.getValue() : '';
        const localSaved = getStoredProblemCode(problemId);
        if (!localSaved && (!currentVal || currentVal.includes('# Viết code Python'))) {
            editor.setValue(sub.code);
            saveProblemCodeToStorage(problemId, sub.code);
        }
    }

    const resArr = Array.isArray(sub.results) ? sub.results : [];
    const totalVal = sub.total || sub.total_tests || resArr.length || 10;
    const scoreVal = typeof sub.score === 'number' ? sub.score : 0;

    if (problemId === 'thpt_3_sql') {
        document.getElementById('results-content').innerHTML = `
            <div class="score-summary perfect" style="text-align: center; padding: 20px;">
                <span class="score-number">Hệ thống đã ghi nhận bài làm SQL</span>
                <span class="score-label" style="display: block; margin-top: 10px;">Hãy xem nhận xét chi tiết ở tab <b>AI Mentor</b>.</span>
            </div>
        `;
    } else if (resArr.length > 0) {
        renderTestResults({
            score: scoreVal,
            total: totalVal,
            results: resArr,
        });
    } else if (typeof sub.score === 'number') {
        document.getElementById('results-content').innerHTML = `
            <div class="score-summary ${scoreVal >= totalVal ? 'perfect' : (scoreVal > 0 ? 'partial' : 'failed')}">
                <span class="score-number">${scoreVal}/${totalVal}</span>
                <span class="score-label">${scoreVal >= totalVal ? 'Accepted — Hoàn hảo!' : 'Kết quả lần nộp gần nhất'}</span>
            </div>
        `;
    }

    if (sub.ai_feedback) {
        const aiHtml = renderMarkdown(sub.ai_feedback);
        const aiEl = document.getElementById('ai-content');
        aiEl.innerHTML = `<div class="ai-feedback-content">${aiHtml}</div>`;
        renderMath(aiEl);
    }

    // Cập nhật tem Đã hoàn thành ngay trên thanh thông tin đề bài
    const acBadge = document.getElementById('problem-ac-badge');
    if (acBadge && (sub.status === 'AC' || (totalVal > 0 && scoreVal >= totalVal))) {
        acBadge.classList.remove('hidden');
    }
}

async function selectProblem(stageId, problemId) {
    if (!isUserLoggedIn()) {
        requireLoginForPractice('Thực hành & Làm bài tập Code');
        return;
    }
    currentStageId = stageId;
    currentProblemId = problemId;
    setAppRouteHash(`#problem/${stageId}/${encodeURIComponent(problemId)}`);

    configureEditorForTopic(null);
    setTabsMode('problem');

    try {
        localStorage.setItem(getScopedStorageKey('hsg_last_stage_id'), stageId);
        localStorage.setItem(getScopedStorageKey('hsg_last_problem_id'), problemId);
    } catch (e) {}

    // Load stage detail if needed
    const detail = await loadStageDetail(stageId);
    if (!detail) return;

    // Also ensure theory & Thầy giáo AI context are loaded so tab "Thầy giáo AI" always works
    const fullTheoryRaw = detail.theory + '\n\n' + (detail.weapon || '');
    const theoryHtml = renderMarkdown(fullTheoryRaw);
    renderTheoryWithToc(
        document.getElementById('theory-content'),
        theoryHtml,
        '',
        `<button type="button" class="btn-primary" onclick="switchTab('problem')">Quay lại Đề bài</button>`
    );

    // Find problem
    const problem = detail.problems.find(p => p.id === problemId);
    if (!problem) return;

    initTheoryQA(`${detail.title} — Bài: ${problem.title}`, `${problem.description}\n\n${fullTheoryRaw}`);

    const isCompleted = !!progressData[problemId]?.completed;

    // Render problem description + badge hoàn thành nếu đã AC
    const problemHtml = renderMarkdown(problem.description);
    document.getElementById('problem-content').innerHTML = `
        <div class="problem-meta" style="display:flex;gap:8px;margin-bottom:16px;align-items:center;flex-wrap:wrap;">
            <span class="difficulty-badge ${problem.difficulty === 'Khởi động' ? 'easy' : problem.difficulty === 'Vận dụng' ? 'medium' : 'hard'}"
                style="font-size:0.8rem;padding:3px 10px;">
                ${problem.difficulty}
            </span>
            <span style="color:var(--text-muted);font-size:0.8rem;">
                Giới hạn: ${problem.time_limit}s/test
            </span>
            <span id="problem-ac-badge" class="problem-done-badge ${isCompleted ? '' : 'hidden'}">
                ✓ Đã hoàn thành
            </span>
        </div>
        ${problemHtml}
    `;
    renderMath(document.getElementById('problem-content'));

    // Show problem tab (giữ nguyên tab Thầy giáo AI)
    hideWelcomeScreen();
    setTabsMode('problem');
    document.getElementById('panel-tabs')?.classList.remove('hidden');
    document.getElementById('theory-content')?.classList.add('hidden');
    document.getElementById('theory-qa-content')?.classList.add('hidden');
    document.getElementById('problem-content')?.classList.remove('hidden');
    document.getElementById('ai-content')?.classList.add('hidden');

    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === 'problem');
    });

    const submitBtnEl = document.getElementById('submit-code');
    if (submitBtnEl) {
        submitBtnEl.title = 'Nộp bài chấm 10 test';
    }

    // Đặt placeholder mặc định trước khi khôi phục kết quả gần nhất
    document.getElementById('results-content').innerHTML = `
        <div class="results-placeholder"><p>Nhấn <strong>Nộp bài</strong> để chấm 10 test.</p></div>
    `;
    document.getElementById('ai-content').innerHTML = `
        <div class="ai-placeholder">
            <p>Nhận xét từ AI Mentor sẽ hiển thị ở đây sau khi em nộp bài.</p>
            <button type="button" class="btn-secondary" style="margin-top:12px;" onclick="switchTab('theory-qa')">Hỏi Thầy giáo AI gợi ý cách tư duy trước khi nộp</button>
        </div>
    `;

    // Restore code
    const savedCode = getStoredProblemCode(problemId);
    if (savedCode !== null && savedCode.trim() !== '') {
        editor.setValue(savedCode);
    } else {
        editor.setValue('# Viết code Python ở đây\nimport sys\ninput = sys.stdin.readline\n\n');
    }

    // Khôi phục kết quả chấm + nhận xét AI từ localStorage trước, sau đó đồng bộ từ máy chủ nếu đã đăng nhập
    const cachedResult = getStoredProblemResult(problemId);
    if (cachedResult) {
        applyRestoredSubmissionToUI(problemId, cachedResult);
    }

    if (authToken) {
        apiGet(`/api/submissions/${encodeURIComponent(problemId)}?limit=1`).then(res => {
            const latest = res?.submissions?.[0];
            if (latest) {
                const payload = {
                    score: latest.score,
                    total: latest.total_tests,
                    status: latest.status,
                    results: latest.results || [],
                    ai_feedback: latest.ai_feedback || '',
                    code: latest.code || '',
                };
                saveProblemResultToStorage(problemId, payload);
                applyRestoredSubmissionToUI(problemId, payload);
            }
        }).catch(() => {});
    }

    setTimeout(() => editor && editor.refresh(), 50);

    renderSidebar();
}

// ============================================================================
// CODE EXECUTION
// ============================================================================

async function runCode() {
    if (!isUserLoggedIn()) {
        requireLoginForPractice('Chạy thử Code Python');
        return;
    }
    const code = editor.getValue();
    const inputData = document.getElementById('custom-input').value;
    const btn = document.getElementById('run-code');

    btn.disabled = true;
    btn.innerHTML = 'Đang chạy...';

    try {
        const result = await apiPost('/api/run', { code, input_data: inputData });

        let html = '<div class="run-output">';
        if (result.output) {
            html += `<div class="output-text">${escapeHtml(result.output)}</div>`;
        }
        if (result.error) {
            html += `<div class="error-text">${escapeHtml(result.error)}</div>`;
        }
        if (!result.output && !result.error) {
            html += '<div class="output-text">(Không có output)</div>';
        }
        html += `<div class="time-text">Thời gian: ${result.time_ms}ms</div>`;
        html += '</div>';

        document.getElementById('results-content').innerHTML = html;
    } catch (e) {
        document.getElementById('results-content').innerHTML = `
            <div class="run-output"><div class="error-text">Lỗi: ${e.message}</div></div>
        `;
    } finally {
        btn.disabled = false;
        btn.innerHTML = 'Chạy thử';
    }
}

async function submitCode() {
    if (!isUserLoggedIn()) {
        requireLoginForPractice('Nộp bài & Chấm Code tự động');
        return;
    }
    if (!currentProblemId) {
        showToast('Hãy chọn bài tập trước khi nộp bài!');
        return;
    }

    const code = editor.getValue();
    saveProblemCodeToStorage(currentProblemId, code);

    // Lấy API key riêng nếu học sinh có nhập, hoặc để trống để dùng AI có sẵn của giáo viên
    const customApiKey = (localStorage.getItem('hsg_custom_api_key') || '').trim();
    const customModel = (localStorage.getItem('hsg_custom_model') || 'gemini-3.5-flash-lite').trim();
    const btn = document.getElementById('submit-code');

    const expectedTests = currentProblemId.startsWith('assignment_')
        ? (currentAssignment?.total_tests || currentAssignment?.test_case_count || 1)
        : 10;

    btn.disabled = true;
    btn.innerHTML = 'Đang chấm...';
    showLoading(`Đang chấm ${expectedTests} test cases...`);

    try {
        let result;
        if (currentProblemId.startsWith('assignment_')) {
            const assignmentId = currentProblemId.replace('assignment_', '');
            result = await apiPost(`/api/classroom/student/assignment/${assignmentId}/submit`, {
                code,
                api_key: customApiKey,
                model_name: customModel,
            });
        } else {
            result = await apiPost('/api/submit', {
                problem_id: currentProblemId,
                code,
                api_key: customApiKey,
                model_name: customModel,
            });
        }

        // Lưu kết quả + nhận xét AI vào localStorage để tải lại trang không bị mất
        saveProblemResultToStorage(currentProblemId, {
            score: result.score,
            total: result.total,
            status: result.status || (result.score === result.total ? 'AC' : 'WA'),
            results: result.results || [],
            ai_feedback: result.ai_feedback || '',
            code,
        });

        if (currentProblemId === 'thpt_3_sql') {
            document.getElementById('results-content').innerHTML = `
                <div class="score-summary perfect" style="text-align: center; padding: 20px;">
                    <span class="score-number">Hệ thống đã tiếp nhận SQL</span>
                    <span class="score-label" style="display: block; margin-top: 10px;">AI Mentor đã đọc code và đưa ra nhận xét. Hãy nhấn sang tab <b>AI Mentor</b> để xem nhé!</span>
                </div>
            `;
            // Switch to AI tab automatically for SQL exercises
            switchTab('ai-feedback');
        } else {
            renderTestResults(result);
        }

        // Render AI feedback
        if (result.ai_feedback) {
            const aiHtml = renderMarkdown(result.ai_feedback);
            document.getElementById('ai-content').innerHTML = `
                <div class="ai-feedback-content">${aiHtml}</div>
            `;
            renderMath(document.getElementById('ai-content'));
        }

        // Nếu đạt AC hoàn toàn: Đồng bộ ngay vào localStorage (chỉ khi chưa đăng nhập) + hiện tem Đã hoàn thành
        if (result.total > 0 && result.score === result.total) {
            if (!currentUser) {
                saveACProblemToStorage(currentProblemId);
            }
            const acBadge = document.getElementById('problem-ac-badge');
            if (acBadge) acBadge.classList.remove('hidden');
            if (!progressData[currentProblemId]) {
                progressData[currentProblemId] = {
                    problem_id: currentProblemId,
                    completed: 1,
                    best_score: result.total,
                    attempts: 1,
                };
            } else {
                progressData[currentProblemId].completed = 1;
                progressData[currentProblemId].best_score = result.total;
            }
            showToast(`Tuyệt vời! AC hoàn hảo ${result.score}/${result.total}!`);
        }

        // Cập nhật lại tiến độ và sidebar / roadmap / lớp học
        await loadProgress();
        renderSidebar();
        if (currentView === 'roadmap') {
            renderRoadmap();
        }
        const openClassroomBody = document.querySelector('#modal-classroom:not(.hidden)');
        if (openClassroomBody && typeof refreshTeacherClassSummary === 'function') {
            refreshTeacherClassSummary();
        }

    } catch (e) {
        document.getElementById('results-content').innerHTML = `
            <div class="run-output"><div class="error-text">Lỗi: ${e.message}</div></div>
        `;
    } finally {
        btn.disabled = false;
        btn.innerHTML = 'Nộp bài';
        hideLoading();
    }
}

// ============================================================================
// DEBUGGER LOGIC
// ============================================================================

let debugSteps = [];
let currentDebugStep = 0;

async function startDebug() {
    if (!isUserLoggedIn()) {
        requireLoginForPractice('Trình gỡ lỗi Debug');
        return;
    }
    if (!currentProblemId) {
        showToast('Hãy chọn bài tập trước khi Debug!');
        return;
    }
    const code = editor.getValue();
    const btn = document.getElementById('debug-code');
    
    btn.disabled = true;
    btn.innerHTML = 'Đang nạp...';
    
    // Tìm test_index đầu tiên bị sai, nếu không có thì lấy test 0
    let targetTestIndex = 0;
    if (progressData[currentProblemId] && progressData[currentProblemId].results) {
        const results = progressData[currentProblemId].results;
        const firstFailed = results.findIndex(r => r.status !== 'AC');
        if (firstFailed !== -1) targetTestIndex = firstFailed;
    }

    try {
        const result = await apiPost('/api/debug', {
            problem_id: currentProblemId,
            code: code,
            test_index: targetTestIndex
        });

        if (result.status === 'error') {
            showToast('Lỗi Debug: ' + result.message);
            return;
        }

        debugSteps = result.steps;
        currentDebugStep = 0;
        
        if (debugSteps.length === 0) {
            showToast('Code không có bước chạy nào (có thể là code rỗng).');
            return;
        }

        openDebuggerModal(code);
        renderDebugStep();
    } catch (e) {
        showToast('Lỗi kết nối Debugger: ' + e.message);
    } finally {
        btn.disabled = false;
        btn.innerHTML = 'Debug';
    }
}

function openDebuggerModal(code) {
    document.getElementById('debugger-modal').style.display = 'flex';
    
    // Tách dòng thật theo CR/LF để hiển thị đúng từng dòng code (P1-13)
    const lines = String(code || '').split(/\r?\n/);
    const codeView = document.getElementById('debugger-code-view');
    codeView.innerHTML = lines.map((line, idx) => 
        `<div class="debugger-line" id="dbg-line-${idx + 1}"><div class="debugger-lineno">${idx + 1}</div><div style="white-space:pre">${escapeHtml(line)}</div></div>`
    ).join('');
    
    // Bind events
    document.getElementById('close-debugger').onclick = () => {
        document.getElementById('debugger-modal').style.display = 'none';
    };
    
    document.getElementById('debugger-prev').onclick = () => {
        if (currentDebugStep > 0) {
            currentDebugStep--;
            renderDebugStep();
        }
    };
    
    document.getElementById('debugger-next').onclick = () => {
        if (currentDebugStep < debugSteps.length - 1) {
            currentDebugStep++;
            renderDebugStep();
        }
    };
}

function renderDebugStep() {
    const step = debugSteps[currentDebugStep];
    
    // Highlight line
    document.querySelectorAll('.debugger-line.active').forEach(el => el.classList.remove('active'));
    const lineEl = document.getElementById(`dbg-line-${step.line}`);
    if (lineEl) {
        lineEl.classList.add('active');
        scrollWithinContainer(document.getElementById('debugger-code'), lineEl, { block: 'center' });
    }
    
    // Update vars
    const varsBody = document.getElementById('debugger-vars-body');
    if (Object.keys(step.locals).length === 0) {
        varsBody.innerHTML = '<tr><td colspan="2" style="text-align:center;color:#6c7086;font-style:italic">Chưa có biến nào</td></tr>';
    } else {
        varsBody.innerHTML = Object.entries(step.locals).map(([k, v]) => 
            `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(String(v))}</td></tr>`
        ).join('');
    }
    
    // Update stdout
    document.getElementById('debugger-stdout').textContent = step.stdout || '';
    
    // Update explanation
    document.getElementById('debugger-explanation').textContent = step.explanation || 'Đang thực thi dòng này...';
    
    // Update controls
    document.getElementById('debugger-status').textContent = `Bước ${currentDebugStep + 1} / ${debugSteps.length} (Dòng ${step.line})`;
    document.getElementById('debugger-prev').disabled = currentDebugStep === 0;
    document.getElementById('debugger-next').disabled = currentDebugStep === debugSteps.length - 1;
}

// Support hotkeys for debugger
document.addEventListener('keydown', (e) => {
    if (document.getElementById('debugger-modal').style.display === 'flex') {
        if (e.key === 'F6' || e.key === 'ArrowRight') {
            e.preventDefault();
            document.getElementById('debugger-next').click();
        } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            document.getElementById('debugger-prev').click();
        } else if (e.key === 'Escape') {
            document.getElementById('close-debugger').click();
        }
    }
});

// ============================================================================
// RENDER TEST RESULTS
// ============================================================================

function renderTestResults(result) {
    const { score, total, results } = result;
    const scoreClass = score === total ? 'perfect' : (score > 0 ? 'partial' : 'failed');
    const scoreEmoji = '';

    let html = `
        <div class="score-summary ${scoreClass}">
            <span class="score-number">${score}/${total}</span>
            <span class="score-label">
                ${score === total ? 'Accepted — Hoàn hảo!' :
                  score > 0 ? 'Chưa hoàn hảo — Cố lên!' :
                  'Chưa đúng — Xem lại nhé!'}
            </span>
        </div>
    `;

    // Test badges
    html += '<div class="test-results-grid">';
    results.forEach(r => {
        const timeStr = r.time_ms > 0 ? `${r.time_ms}ms` : '';
        html += `
            <div class="test-badge ${r.status}" onclick="toggleTestDetail('test-${r.test}')" title="Test ${r.test}: ${r.status} ${timeStr}">
                #${r.test} ${r.status} ${timeStr ? `(${timeStr})` : ''}
            </div>
        `;
    });
    html += '</div>';

    // Test details (expandable)
    results.forEach(r => {
        html += `<div class="test-detail" id="test-${r.test}">`;
        html += `<div class="test-detail-label">Test ${r.test} — ${r.status} ${r.time_ms ? `(${r.time_ms}ms)` : ''}</div>`;

        if (r.input && r.input !== '(Ẩn - Test hiệu năng)') {
            html += `<div class="test-detail-label">INPUT:</div>`;
            html += `<div class="test-detail-content">${escapeHtml(r.input)}</div>`;

            html += `<div class="test-detail-label">OUTPUT CỦA EM:</div>`;
            html += `<div class="test-detail-content" style="color:${r.status === 'AC' ? 'var(--success)' : 'var(--error)'}">${escapeHtml(r.student_output || '(trống)')}</div>`;

            html += `<div class="test-detail-label">OUTPUT CHUẨN:</div>`;
            html += `<div class="test-detail-content" style="color:var(--success)">${escapeHtml(r.expected_output || '')}</div>`;
        } else {
            html += `<div class="test-detail-content" style="color:var(--text-muted)">Test hiệu năng — chi tiết được ẩn</div>`;
        }

        if (r.error) {
            html += `<div class="test-detail-label">LỖI:</div>`;
            html += `<div class="test-detail-content" style="color:var(--error)">${escapeHtml(r.error)}</div>`;
        }

        html += '</div>';
    });

    document.getElementById('results-content').innerHTML = html;
}

function toggleTestDetail(id) {
    const el = document.getElementById(id);
    if (el) {
        el.classList.toggle('open');
    }
}

// ============================================================================
// ROADMAP VIEW
// ============================================================================

function renderRoadmap() {
    const container = document.getElementById('roadmap-container');
    container.innerHTML = '';

    const readSet = getReadTheorySet();
    const quizStats = getTHPTQuizStats();

    // Tính chỉ số tiến độ tổng thể (cùng nguồn với Hồ sơ & GV)
    const hsgDone = getCompletedHSGCount();
    let hsgTotal = 0;
    stagesData.forEach(s => {
        hsgTotal += (s.problems || []).length;
    });
    if (hsgTotal === 0) hsgTotal = 24;

    const hsgTheoryRead = stagesData.filter(s => readSet.has('stage_' + s.id)).length;
    let thptTheoryRead = 0;
    for (let t = 1; t <= 5; t++) {
        if (readSet.has('thpt_' + t)) thptTheoryRead += 1;
    }
    const theoryReadCount = hsgTheoryRead + thptTheoryRead;
    const totalUnits = hsgTotal + 100 + 13;
    const doneUnits = hsgDone + quizStats.totalAnswered + theoryReadCount;
    const overallPct = Math.min(100, Math.round((doneUnits / (totalUnits || 1)) * 100));

    function makeRoadmapFolder({ icon, label, key, defaultOpen = false, content }) {
        const wrap = document.createElement('div');
        wrap.className = 'roadmap-folder';

        const header = document.createElement('button');
        header.className = `roadmap-folder-header${defaultOpen ? ' open' : ''}`;
        header.innerHTML = `
            <span class="rf-icon">${icon}</span>
            <span class="rf-label">${label}</span>
            <span class="rf-arrow">▶</span>
        `;

        const body = document.createElement('div');
        body.className = `roadmap-folder-body${defaultOpen ? ' open' : ''}`;
        if (key === 'roadmap_classroom') {
            body.dataset.classroomBody = 'roadmap';
        }
        content(body);

        header.addEventListener('click', () => {
            const nowOpen = header.classList.toggle('open');
            body.classList.toggle('open', nowOpen);
            if (nowOpen && key === 'roadmap_classroom') {
                renderRoadmapClassroomFolder(body);
            }
        });

        wrap.appendChild(header);
        wrap.appendChild(body);
        container.appendChild(wrap);
    }

    const titleEl = document.createElement('div');
    titleEl.innerHTML = `
        <h1 class="roadmap-title">Bản Đồ Lộ Trình Học Tập &amp; Ôn Luyện Tin Học</h1>
        <p class="roadmap-subtitle">Theo dõi trực quan tiến độ 8 chặng thuật toán HSG, 5 chuyên đề THPT Quốc gia và bài tập lớp học</p>

        <div class="roadmap-overview-banner">
            <div class="roadmap-overview-top">
                <div>
                    <div class="roadmap-ov-label">Tiến độ hoàn thành tổng thể</div>
                    <div class="roadmap-ov-sub">Tổng hợp từ bài tập code HSG, lý thuyết đã học và câu trắc nghiệm THPT</div>
                </div>
                <div class="roadmap-ov-percent">${overallPct}%</div>
            </div>
            <div class="roadmap-ov-track">
                <div class="roadmap-ov-fill" style="width:${overallPct}%;"></div>
            </div>
            <div class="roadmap-ov-metrics">
                <div class="roadmap-ov-metric">
                    <span class="rm-val">${hsgDone}/${hsgTotal} bài</span>
                    <span class="rm-lbl">Bài tập HSG Python</span>
                </div>
                <div class="roadmap-ov-metric">
                    <span class="rm-val">${quizStats.totalAnswered}/100 câu</span>
                    <span class="rm-lbl">Trắc nghiệm THPT Quốc gia</span>
                </div>
                <div class="roadmap-ov-metric">
                    <span class="rm-val">${theoryReadCount}/13 bài</span>
                    <span class="rm-lbl">Lý thuyết đã đọc</span>
                </div>
            </div>
        </div>
    `;
    container.appendChild(titleEl);

    // ---- SƠ ĐỒ TRỰC QUAN 8 CHẶNG HSG + 5 CHUYÊN ĐỀ THPT ----
    const thptNodeMeta = [
        { id: "1", short: "Mạng & Internet" },
        { id: "2", short: "Trí tuệ nhân tạo" },
        { id: "3", short: "CSDL & SQL" },
        { id: "4", short: "HTML & CSS" },
        { id: "5", short: "Bảo mật & An toàn" },
    ];

    const hsgNodesHtml = stagesData.map(stage => {
        const done = (stage.problems || []).filter(p => progressData[p.id]?.completed).length;
        const total = (stage.problems || []).length || 3;
        const isTheoryDone = readSet.has('stage_' + stage.id);
        const stateCls = done === total ? 'node-done' : (done > 0 || isTheoryDone ? 'node-progress' : 'node-todo');
        return `
            <button type="button" class="roadmap-map-node ${stateCls}" onclick="goToStage(${stage.id})" title="${escapeHtml(stage.title)}">
                <span class="rm-node-step">Chặng ${stage.id}</span>
                <span class="rm-node-name">${escapeHtml(stage.title)}</span>
                <span class="rm-node-status">${done === total ? '✓ Hoàn thành' : (done > 0 ? `${done}/${total} bài` : (isTheoryDone ? 'Đã đọc LT' : '○ Chưa học'))}</span>
            </button>
        `;
    }).join('');

    const thptNodesHtml = thptNodeMeta.map(t => {
        const isTheoryDone = readSet.has('thpt_' + t.id);
        const qStat = quizStats.perTopic[t.id] || { answered: 0, total: 20 };
        const stateCls = (isTheoryDone && qStat.answered >= 20) ? 'node-done' : (isTheoryDone || qStat.answered > 0 ? 'node-progress' : 'node-todo');
        return `
            <button type="button" class="roadmap-map-node ${stateCls}" onclick="goToTHPTTheory('${t.id}')">
                <span class="rm-node-step">Chuyên đề ${t.id}</span>
                <span class="rm-node-name">${escapeHtml(t.short)}</span>
                <span class="rm-node-status">${isTheoryDone ? '✓ Lý thuyết' : '○ Lý thuyết'} • ${qStat.answered}/20 câu</span>
            </button>
        `;
    }).join('');

    const mapVisualEl = document.createElement('div');
    mapVisualEl.className = 'roadmap-visual-map';
    mapVisualEl.innerHTML = `
        <div class="roadmap-map-track">
            <div class="roadmap-map-track-title">Nhánh 1: Lộ trình 8 Chặng Thuật Toán HSG Python</div>
            <div class="roadmap-map-rail">${hsgNodesHtml}</div>
        </div>
        <div class="roadmap-map-track">
            <div class="roadmap-map-track-title">Nhánh 2: Trọng tâm 5 Chuyên đề Tốt nghiệp THPT Quốc gia</div>
            <div class="roadmap-map-rail roadmap-map-rail-5">${thptNodesHtml}</div>
        </div>
    `;
    container.appendChild(mapVisualEl);

    // ---- Folder 1: Ôn HSG (mở mặc định để màn lộ trình đầy đặn, trực quan) ----
    makeRoadmapFolder({
        icon: '',
        label: 'Ôn HSG (8 Chặng Lý thuyết & 24 Bài tập)',
        defaultOpen: true,
        content(body) {
            const theorySec = document.createElement('div');
            theorySec.className = 'roadmap-subsection';
            theorySec.innerHTML = `
                <div class="roadmap-subsection-header">
                    <span class="rss-icon"></span>
                    <span class="rss-title">Lí Thuyết 8 Chặng</span>
                    <span class="rss-desc">Nền tảng kiến thức &amp; Góc Vũ Khí Python</span>
                </div>
            `;
            const theoryGrid = document.createElement('div');
            stagesData.forEach(stage => {
                const isRead = readSet.has('stage_' + stage.id);
                const stageEl = document.createElement('div');
                stageEl.className = `roadmap-stage ${isRead ? 'completed' : ''}`;
                stageEl.innerHTML = `
                    <div class="stage-number">${stage.id}</div>
                    <div class="stage-card" onclick="goToStageTheory(${stage.id})">
                        <div class="stage-card-header-line">
                            <div class="stage-card-title">Chặng ${stage.id}: ${escapeHtml(stage.title)}</div>
                            <span class="roadmap-state-pill ${isRead ? 'done' : 'todo'}">${isRead ? '✓ Đã đọc' : '○ Chưa đọc'}</span>
                        </div>
                        <div class="stage-card-desc">Đọc lý thuyết chi tiết &amp; kỹ thuật thi HSG</div>
                    </div>
                `;
                theoryGrid.appendChild(stageEl);
            });
            theorySec.appendChild(theoryGrid);
            body.appendChild(theorySec);

            const practiceSec = document.createElement('div');
            practiceSec.className = 'roadmap-subsection';
            practiceSec.style.marginTop = '28px';
            practiceSec.innerHTML = `
                <div class="roadmap-subsection-header">
                    <span class="rss-icon"></span>
                    <span class="rss-title">Bài Tập Thực Hành</span>
                    <span class="rss-desc">24 bài tập chia theo 8 chặng — Chấm 10 test tự động</span>
                </div>
            `;
            const practiceGrid = document.createElement('div');
            stagesData.forEach(stage => {
                const completedCount = stage.problems.filter(p =>
                    progressData[p.id]?.completed
                ).length;
                const totalCount = stage.problems.length;

                let stageClass = '';
                if (completedCount === totalCount) stageClass = 'completed';
                else if (completedCount > 0) stageClass = 'in-progress';

                const stageEl = document.createElement('div');
                stageEl.className = `roadmap-stage ${stageClass}`;
                let problemTags = '';
                stage.problems.forEach(p => {
                    const isCompleted = progressData[p.id]?.completed;
                    problemTags += `<span class="roadmap-problem-tag ${isCompleted ? 'completed' : ''}">${isCompleted ? '✓' : '○'} ${escapeHtml(p.title)}</span>`;
                });
                stageEl.innerHTML = `
                    <div class="stage-number">${stage.id}</div>
                    <div class="stage-card" onclick="goToStage(${stage.id})">
                        <div class="stage-card-title">Chặng ${stage.id}: ${getPracticeTitle(stage.id)}</div>
                        <div class="stage-card-desc">${completedCount}/${totalCount} bài hoàn thành</div>
                        <div class="stage-card-problems">${problemTags}</div>
                    </div>
                `;
                practiceGrid.appendChild(stageEl);
            });
            practiceSec.appendChild(practiceGrid);
            body.appendChild(practiceSec);

            const labSec = document.createElement('div');
            labSec.className = 'roadmap-subsection';
            labSec.style.marginTop = '28px';
            labSec.innerHTML = `
                <div class="roadmap-subsection-header">
                    <span class="rss-icon"></span>
                    <span class="rss-title">Môi Trường Thực Hành Mô Phỏng (IDE Trực Quan)</span>
                    <span class="rss-desc">3 không gian mô phỏng chuyên sâu: Python IDE &amp; Debug, HTML/CSS Live Preview, SQL Studio</span>
                </div>
                <div class="roadmap-lab-grid">
                    <button type="button" class="roadmap-lab-card" onclick="openTHPTLab('python')">
                        <div class="stage-card-title">IDE Python (Code &amp; Debug)</div>
                        <div class="stage-card-desc">Chạy thử Stdin, Debug từng dòng theo dõi biến &amp; Tự động sửa lỗi code</div>
                    </button>
                    <button type="button" class="roadmap-lab-card" onclick="openTHPTLab('html')">
                        <div class="stage-card-title">HTML &amp; CSS (Live Preview)</div>
                        <div class="stage-card-desc">Vừa code HTML/CSS/JS vừa xem trang web trực tiếp kế bên, bắt lỗi thẻ &amp; Tự sửa</div>
                    </button>
                    <button type="button" class="roadmap-lab-card" onclick="openTHPTLab('sql')">
                        <div class="stage-card-title">Hệ QTCSDL SQL Studio</div>
                        <div class="stage-card-desc">Thiết kế tạo bảng PK/FK, nhập dữ liệu bảng tính, chạy truy vấn &amp; Tự sửa lỗi SQL</div>
                    </button>
                </div>
            `;
            body.appendChild(labSec);
        }
    });

    // ---- Folder 2: Ôn TN THPT Quốc gia ----
    makeRoadmapFolder({
        icon: '',
        label: 'Ôn TN THPT Quốc gia (5 Chuyên đề & 100 Câu trắc nghiệm)',
        defaultOpen: false,
        content(body) {
            const theorySec = document.createElement('div');
            theorySec.className = 'roadmap-subsection';
            theorySec.innerHTML = `
                <div class="roadmap-subsection-header">
                    <span class="rss-icon"></span>
                    <span class="rss-title">Lí Thuyết</span>
                    <span class="rss-desc">5 chuyên đề lý thuyết trọng tâm &amp; bẫy trắc nghiệm</span>
                </div>
            `;
            const theoryGrid = document.createElement('div');

            const topics = [
                { id: "1", title: "Mạng máy tính và Internet" },
                { id: "2", title: "Trí tuệ nhân tạo (AI) và Học máy" },
                { id: "3", title: "Cơ sở dữ liệu (CSDL) và SQL" },
                { id: "4", title: "HTML và CSS căn bản" },
                { id: "5", title: "Bảo mật, an toàn hệ thống và khắc phục sự cố" }
            ];
            
            topics.forEach(topic => {
                const isRead = readSet.has('thpt_' + topic.id);
                const stageEl = document.createElement('div');
                stageEl.className = `roadmap-stage ${isRead ? 'completed' : ''}`;
                stageEl.innerHTML = `
                    <div class="stage-number">${topic.id}</div>
                    <div class="stage-card" onclick="goToTHPTTheory('${topic.id}')">
                        <div class="stage-card-header-line">
                            <div class="stage-card-title">Chuyên đề ${topic.id}: ${topic.title}</div>
                            <span class="roadmap-state-pill ${isRead ? 'done' : 'todo'}">${isRead ? '✓ Đã đọc' : '○ Chưa đọc'}</span>
                        </div>
                        <div class="stage-card-desc">Lý thuyết trọng tâm &amp; bẫy trắc nghiệm</div>
                    </div>
                `;
                theoryGrid.appendChild(stageEl);
            });
            theorySec.appendChild(theoryGrid);
            body.appendChild(theorySec);

            const practiceSec = document.createElement('div');
            practiceSec.className = 'roadmap-subsection';
            practiceSec.style.marginTop = '28px';
            practiceSec.innerHTML = `
                <div class="roadmap-subsection-header">
                    <span class="rss-icon"></span>
                    <span class="rss-title">Bài Tập Trắc Nghiệm</span>
                    <span class="rss-desc">100 câu hỏi trọng tâm bám sát ma trận đề thi (20 câu/chuyên đề)</span>
                </div>
            `;
            const practiceGrid = document.createElement('div');
            const practiceTopics = [
                { id: "1", title: "Trắc nghiệm Mạng máy tính" },
                { id: "2", title: "Trắc nghiệm Trí tuệ nhân tạo (AI)" },
                { id: "3", title: "Trắc nghiệm CSDL & SQL" },
                { id: "4", title: "Trắc nghiệm HTML & CSS" },
                { id: "5", title: "Trắc nghiệm Bảo mật & An toàn" }
            ];
            practiceTopics.forEach(topic => {
                const qStat = quizStats.perTopic[topic.id] || { answered: 0, total: 20, correct: 0 };
                const clsState = qStat.answered >= 20 ? 'completed' : (qStat.answered > 0 ? 'in-progress' : '');
                const stageEl = document.createElement('div');
                stageEl.className = `roadmap-stage ${clsState}`;
                stageEl.innerHTML = `
                    <div class="stage-number">${topic.id}</div>
                    <div class="stage-card" onclick="goToTHPTPractice('${topic.id}')">
                        <div class="stage-card-header-line">
                            <div class="stage-card-title">Chuyên đề ${topic.id}: ${topic.title}</div>
                            <span class="roadmap-state-pill ${qStat.answered >= 20 ? 'done' : (qStat.answered > 0 ? 'prog' : 'todo')}">${qStat.answered}/20 câu</span>
                        </div>
                        <div class="stage-card-desc">Đã làm ${qStat.answered}/20 câu (${qStat.correct} câu đúng) • Chấm điểm &amp; Giải thích bẫy thi</div>
                    </div>
                `;
                practiceGrid.appendChild(stageEl);
            });
            practiceSec.appendChild(practiceGrid);
            body.appendChild(practiceSec);

            const labSec = document.createElement('div');
            labSec.className = 'roadmap-subsection';
            labSec.style.marginTop = '28px';
            labSec.innerHTML = `
                <div class="roadmap-subsection-header">
                    <span class="rss-icon"></span>
                    <span class="rss-title">Môi Trường Thực Hành Mô Phỏng (IDE Trực Quan)</span>
                    <span class="rss-desc">3 không gian mô phỏng chuyên sâu: Python IDE &amp; Debug, HTML/CSS Live Preview, SQL Studio</span>
                </div>
                <div class="roadmap-lab-grid">
                    <button type="button" class="roadmap-lab-card" onclick="openTHPTLab('python')">
                        <div class="stage-card-title">IDE Python (Code &amp; Debug)</div>
                        <div class="stage-card-desc">Chạy thử Stdin, Debug từng dòng theo dõi biến &amp; Tự động sửa lỗi code</div>
                    </button>
                    <button type="button" class="roadmap-lab-card" onclick="openTHPTLab('html')">
                        <div class="stage-card-title">HTML &amp; CSS (Live Preview)</div>
                        <div class="stage-card-desc">Vừa code HTML/CSS/JS vừa xem trang web trực tiếp kế bên, bắt lỗi thẻ &amp; Tự sửa</div>
                    </button>
                    <button type="button" class="roadmap-lab-card" onclick="openTHPTLab('sql')">
                        <div class="stage-card-title">Hệ QTCSDL SQL Studio</div>
                        <div class="stage-card-desc">Thiết kế tạo bảng PK/FK, nhập dữ liệu bảng tính, chạy truy vấn &amp; Tự sửa lỗi SQL</div>
                    </button>
                </div>
            `;
            body.appendChild(labSec);
        }
    });

    // ---- Folder 3: Bài tập lớp học ----
    makeRoadmapFolder({
        icon: '',
        label: 'Bài tập lớp học',
        key: 'roadmap_classroom',
        defaultOpen: false,
        content(body) {
            renderRoadmapClassroomFolder(body);
        }
    });

    const roadmapFooter = document.createElement('div');
    roadmapFooter.innerHTML = `
        <footer class="site-footer" style="margin-top: 28px;">
            <div class="footer-grid">
                <div class="footer-brand">
                    <div class="footer-title">HSG Python — Bản Đồ Lộ Trình Ôn Thi</div>
                    <p class="footer-meta">Tác giả: <strong>Đinh Tiến Đạt (TDat)</strong> • Liên hệ: <a href="mailto:dinhdattien48@gmail.com" class="footer-contact-link">dinhdattien48@gmail.com</a> • Minh bạch sử dụng AI theo Thông tư 84/2026/TT-BGDĐT (Điều 15)</p>
                    <p class="footer-copyright">© 2026 Đinh Tiến Đạt (TDat) — Dự án KHKT Cấp Quốc gia. Bảo lưu mọi quyền.</p>
                </div>
                <div class="footer-links">
                    <button type="button" class="footer-link-btn" onclick="openModal('modal-about-project')">Về dự án &amp; Khai báo AI</button>
                    <button type="button" class="footer-link-btn" onclick="openClassroomModal()">Mở Lớp học</button>
                </div>
            </div>
        </footer>
    `;
    container.appendChild(roadmapFooter);
}

function goToStageTheory(stageId) {
    switchView('learn');
    selectStage(stageId);
    switchTab('theory');
}

function goToStage(stageId) {
    if (!isUserLoggedIn()) {
        requireLoginForPractice(`Bài tập thực hành Chặng ${stageId}`);
        return;
    }
    switchView('learn');
    selectStage(stageId);
    const stage = stagesData.find(s => s.id === stageId);
    if (stage && stage.problems.length > 0) {
        selectProblem(stageId, stage.problems[0].id);
    }
}

function goToTHPTTheory(topicId) {
    switchView('learn');
    selectTHPTTheory(topicId);
}

function goToTHPTPractice(topicId) {
    if (!isUserLoggedIn()) {
        requireLoginForPractice(`Trắc nghiệm Chuyên đề ${topicId}`);
        return;
    }
    switchView('learn');
    selectTHPTPractice(topicId);
}

// ============================================================================
// MARKDOWN RENDERING
// ============================================================================

function renderMarkdown(text) {
    if (!text) return '';

    // Bảo toàn khoảng trắng trước/sau thẻ <span ...> và chuẩn hóa thẻ THPT cũ (nếu còn cache)
    let normalized = String(text)
        .replace(/<span\s+style="[^"]*color:\s*blue[^"]*">/gi, '<span class="thpt-kw">')
        .replace(/<span\s+style="[^"]*color:\s*red[^"]*">/gi, '<span class="thpt-trap">')
        .replace(/([0-9A-Za-zÀ-ỹ])(<span\b[^>]*>)/g, '$1 $2')
        .replace(/(<\/span>)([0-9A-Za-zÀ-ỹ])/g, '$1 $2');

    // Configure marked
    marked.setOptions({
        breaks: true,
        gfm: true,
        highlight: function(code, lang) {
            return code;  // Let CSS handle styling
        }
    });

    return marked.parse(normalized);
}

function renderMath(element) {
    if (typeof renderMathInElement === 'function') {
        renderMathInElement(element, {
            delimiters: [
                { left: '$$', right: '$$', display: true },
                { left: '$', right: '$', display: false },
                { left: '\\(', right: '\\)', display: false },
                { left: '\\[', right: '\\]', display: true },
            ],
            throwOnError: false,
        });
    }
}

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

function escapeHtml(text) {
    if (!text) return '';
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

let loadingProgressInterval = null;
let loadingAnimFrame = null;
let currentLoadingPercent = 0;

function showLoading(initialText = 'Đang chấm 10 test cases...') {
    const overlay = document.getElementById('loading-overlay');
    const tdat3d = document.getElementById('tdat-3d-box');
    const tdatFront = document.getElementById('tdat-front');
    const tdatShadow = document.getElementById('tdat-shadow-layer');
    const fillEl = document.getElementById('loading-progress-fill');
    const percentEl = document.getElementById('loading-percent');
    const subtextEl = document.getElementById('loading-subtext');

    if (!overlay) return;

    overlay.style.display = 'flex';
    currentLoadingPercent = 0;
    if (fillEl) fillEl.style.width = '0%';
    if (percentEl) percentEl.textContent = '0%';
    if (subtextEl) subtextEl.textContent = initialText;

    // === ANIMATION 3D TDat (extrusion thật) ===
    if (tdat3d) {
        let cycleStart = null;
        const CYCLE = 5000; // 5 giây mỗi chu kỳ

        function animateTdat(ts) {
            if (!cycleStart) cycleStart = ts;
            const elapsed = (ts - cycleStart) % CYCLE;
            const p = elapsed / CYCLE; // 0..1

            let scale, rotY, rotX, opacity;

            if (p < 0.30) {
                // Bay từ tâm ra + xoay 2 vòng
                const t = p / 0.30;
                const ease = 1 - Math.pow(1 - t, 3);
                scale = 0.01 + ease * 0.99;
                rotY = -720 + ease * 720;
                rotX = 20 - ease * 35; // bắt đầu từ nhìn xuống, rồi về -15 độ
                opacity = ease;
            } else if (p < 0.60) {
                // Đứng yên — nghiêng nhẹ qua lại quanh -15 độ (góc nhìn từ trên như ảnh)
                const t = (p - 0.30) / 0.30;
                const swing = Math.sin(t * Math.PI * 2) * 10; // dao động ±10 độ
                scale = 1;
                rotY = swing;
                rotX = -15 + Math.sin(t * Math.PI) * 4; // dao động nhẹ quanh -15
                opacity = 1;
            } else if (p < 0.90) {
                // Xoay ngược + nhỏ dần về tâm
                const t = (p - 0.60) / 0.30;
                const ease = t * t * t;
                scale = 1 - ease * 0.99;
                rotY = ease * 720;
                rotX = -15 + ease * 35;
                opacity = 1 - ease;
            } else {
                scale = 0.01; rotY = 720; rotX = 20; opacity = 0;
            }

            tdat3d.style.transform = `scale(${scale}) rotateX(${rotX}deg) rotateY(${rotY}deg)`;
            tdat3d.style.opacity = opacity;

            // Gradient mặt trước chạy nhẹ (xanh dương nhạt, không tím)
            if (tdatFront) {
                tdatFront.style.filter = `
                    drop-shadow(0 -2px 1px rgba(255,255,255,.4))
                    drop-shadow(0 0 ${25 + Math.sin(ts/500)*8}px rgba(56,189,248,.8))
                    drop-shadow(0 0 55px rgba(14,165,233,.5))
                `;
            }

            // Đổ bóng extrusion thay đổi theo góc xoay thực tế (tông xanh dương navy)
            if (tdatShadow) {
                const radY = rotY * Math.PI / 180;
                const dxFactor = Math.sin(radY); // -1..1

                const layers = [];
                for (let i = 1; i <= 15; i++) {
                    const dx = dxFactor * i * 1.5;
                    const dy = i * 2;
                    const dark = Math.max(8, 42 - i * 2.2);
                    layers.push(`${dx.toFixed(1)}px ${dy}px 0 hsl(204,78%,${dark.toFixed(0)}%)`);
                }
                layers.push(`${(dxFactor * 18).toFixed(1)}px 36px 8px rgba(0,0,0,.6)`);
                layers.push(`${(dxFactor * 24).toFixed(1)}px 50px 20px rgba(0,0,0,.4)`);
                tdatShadow.style.textShadow = layers.join(',');
            }

            loadingAnimFrame = requestAnimationFrame(animateTdat);
        }

        if (loadingAnimFrame) cancelAnimationFrame(loadingAnimFrame);
        loadingAnimFrame = requestAnimationFrame(animateTdat);
    }

    // === PROGRESS BAR ===
    if (loadingProgressInterval) clearInterval(loadingProgressInterval);

    const milestones = [
        { limit: 25, step: 4, text: 'Đang nạp môi trường Python...' },
        { limit: 60, step: 2.5, text: 'Đang chấm 10 test cases...' },
        { limit: 85, step: 1.5, text: 'Đang đo thời gian thực thi & kiểm tra biên...' },
        { limit: 96, step: 0.8, text: 'AI Mentor đang phân tích và nhận xét code...' }
    ];
    let mi = 0;

    loadingProgressInterval = setInterval(() => {
        if (currentLoadingPercent >= 96) return;
        const stage = milestones[mi];
        if (stage) {
            currentLoadingPercent = Math.min(stage.limit, currentLoadingPercent + stage.step);
            if (subtextEl) subtextEl.textContent = stage.text;
            if (currentLoadingPercent >= stage.limit && mi < milestones.length - 1) mi++;
        } else {
            currentLoadingPercent = Math.min(96, currentLoadingPercent + 0.5);
        }
        const v = Math.floor(currentLoadingPercent);
        if (fillEl) fillEl.style.width = v + '%';
        if (percentEl) percentEl.textContent = v + '%';
    }, 70);
}

function hideLoading() {
    const overlay = document.getElementById('loading-overlay');
    const tdat = document.getElementById('tdat-3d-box');
    const fillEl = document.getElementById('loading-progress-fill');
    const percentEl = document.getElementById('loading-percent');
    const subtextEl = document.getElementById('loading-subtext');

    if (loadingProgressInterval) { clearInterval(loadingProgressInterval); loadingProgressInterval = null; }
    if (loadingAnimFrame) { cancelAnimationFrame(loadingAnimFrame); loadingAnimFrame = null; }

    if (fillEl) fillEl.style.width = '100%';
    if (percentEl) percentEl.textContent = '100%';
    if (subtextEl) subtextEl.textContent = 'Hoàn tất chấm bài!';

    setTimeout(() => {
        if (overlay) overlay.style.display = 'none';
        if (tdat) { tdat.style.transform = ''; tdat.style.opacity = ''; }
    }, 350);
}

// ============================================================================
// CENTRAL MODERN FLOATING ALERT & DIALOG SYSTEM (DYNAMIC DOM — P1-12)
// ============================================================================

let modernDialogResolver = null;

function destroyModernDialogElement() {
    const existing = document.getElementById('app-dialog-overlay');
    if (existing) existing.remove();
}

function showModernDialog({
    title = 'Thông Báo',
    message = '',
    type = 'auto',
    showCancel = false,
    confirmText = 'Đã Hiểu',
    cancelText = 'Hủy Bỏ',
    showInput = false,
    inputValue = '',
    inputPlaceholder = 'Nhập thông tin...',
    isDanger = false
} = {}) {
    return new Promise((resolve) => {
        destroyModernDialogElement();
        modernDialogResolver = resolve;

        const overlay = document.createElement('div');
        overlay.className = 'app-dialog-overlay active';
        overlay.id = 'app-dialog-overlay';
        overlay.setAttribute('aria-hidden', 'false');
        overlay.innerHTML = `
            <div class="app-dialog-box" id="app-dialog-box" role="dialog" aria-modal="true">
                <button type="button" class="app-dialog-close" id="app-dialog-close" aria-label="Đóng" title="Đóng">×</button>
                <div class="app-dialog-icon-ring" id="app-dialog-icon-ring">
                    <span class="app-dialog-icon" id="app-dialog-icon">i</span>
                </div>
                <h3 class="app-dialog-title" id="app-dialog-title"></h3>
                <div class="app-dialog-msg" id="app-dialog-msg"></div>
                <div class="app-dialog-input-wrap hidden" id="app-dialog-input-wrap">
                    <input type="text" class="app-dialog-input" id="app-dialog-input" placeholder="Nhập thông tin...">
                </div>
                <div class="app-dialog-actions" id="app-dialog-actions">
                    <button type="button" class="app-dialog-btn app-dialog-btn-secondary hidden" id="app-dialog-btn-cancel">Hủy</button>
                    <button type="button" class="app-dialog-btn app-dialog-btn-primary" id="app-dialog-btn-ok">Đã Hiểu</button>
                </div>
            </div>
        `;
        const mountRoot = document.fullscreenElement || document.body;
        mountRoot.appendChild(overlay);

        const titleEl = document.getElementById('app-dialog-title');
        const msgEl = document.getElementById('app-dialog-msg');
        const iconRing = document.getElementById('app-dialog-icon-ring');
        const iconEl = document.getElementById('app-dialog-icon');
        const btnOk = document.getElementById('app-dialog-btn-ok');
        const btnCancel = document.getElementById('app-dialog-btn-cancel');
        const btnClose = document.getElementById('app-dialog-close');
        const inputWrap = document.getElementById('app-dialog-input-wrap');
        const inputEl = document.getElementById('app-dialog-input');

        let detectedType = type;
        if (detectedType === 'auto') {
            const lower = (String(message) + ' ' + String(title)).toLowerCase();
            if (lower.includes('thành công') || lower.includes('chúc mừng') || lower.includes('đã lưu') || lower.includes('đã copy') || lower.includes('đã nộp') || lower.includes('hoàn thành')) {
                detectedType = 'success';
            } else if (lower.includes('lỗi') || lower.includes('thất bại') || lower.includes('sai') || lower.includes('không thể') || lower.includes('hạn chế') || lower.includes('vui lòng') || lower.includes('chưa')) {
                detectedType = 'error';
            } else if (lower.includes('cảnh báo') || lower.includes('xác nhận') || lower.includes('xóa') || lower.includes('nguy hiểm') || lower.includes('từ chối')) {
                detectedType = 'warning';
            } else {
                detectedType = 'info';
            }
        }

        iconRing.className = `app-dialog-icon-ring ${detectedType}`;
        if (detectedType === 'success') {
            iconEl.textContent = '✓';
            titleEl.style.color = '#34d399';
            if (title === 'Thông Báo') title = 'Thành Công';
        } else if (detectedType === 'error') {
            iconEl.textContent = '!';
            titleEl.style.color = '#f87171';
            if (title === 'Thông Báo') title = 'Cảnh Báo';
        } else if (detectedType === 'warning') {
            iconEl.textContent = '!';
            titleEl.style.color = '#fbbf24';
            if (title === 'Thông Báo') title = 'Xác Nhận';
        } else {
            iconEl.textContent = 'i';
            titleEl.style.color = '#7dd3fc';
        }

        titleEl.textContent = title;
        msgEl.innerHTML = String(message).includes('<') ? String(message).replace(/\n/g, '<br>') : escapeHtml(String(message)).replace(/\n/g, '<br>');

        if (showInput) {
            inputWrap.classList.remove('hidden');
            inputEl.placeholder = inputPlaceholder;
            inputEl.value = inputValue || '';
            setTimeout(() => {
                inputEl.focus();
                inputEl.select();
            }, 100);
        }

        btnOk.textContent = confirmText;
        if (isDanger || (detectedType === 'error' && showCancel)) {
            btnOk.className = 'app-dialog-btn app-dialog-btn-danger';
        } else {
            btnOk.className = 'app-dialog-btn app-dialog-btn-primary';
        }

        if (showCancel) {
            btnCancel.classList.remove('hidden');
            btnCancel.textContent = cancelText;
        }

        btnOk.addEventListener('click', () => closeModernDialog(true));
        btnCancel.addEventListener('click', () => closeModernDialog(false));
        btnClose.addEventListener('click', () => closeModernDialog(false));
        inputEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                closeModernDialog(true);
            }
        });
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) closeModernDialog(false);
        });

        if (!showInput) {
            setTimeout(() => btnOk.focus(), 80);
        }
    });
}
window.showModernDialog = showModernDialog;

function closeModernDialog(result = false) {
    const overlay = document.getElementById('app-dialog-overlay');
    const inputEl = document.getElementById('app-dialog-input');
    const inputWrap = document.getElementById('app-dialog-input-wrap');
    const isInputVisible = !!(inputWrap && !inputWrap.classList.contains('hidden'));
    const inputVal = inputEl ? inputEl.value : '';

    if (overlay) {
        overlay.remove();
    }
    if (modernDialogResolver) {
        if (result === true && isInputVisible) {
            modernDialogResolver(inputVal);
        } else {
            modernDialogResolver(result);
        }
        modernDialogResolver = null;
    }
}
window.closeModernDialog = closeModernDialog;

function modernAlert(message, title = 'Thông Báo') {
    return showModernDialog({
        title: title,
        message: String(message ?? ''),
        type: 'auto',
        showCancel: false,
        confirmText: 'Đã Hiểu'
    });
}
window.modernAlert = modernAlert;

function modernConfirm(message, title = 'Xác Nhận', type = 'warning', confirmText = 'Đồng Ý', cancelText = 'Hủy Bỏ', isDanger = false) {
    return showModernDialog({
        title: title,
        message: message,
        type: type,
        showCancel: true,
        confirmText: confirmText,
        cancelText: cancelText,
        isDanger: isDanger
    });
}
window.modernConfirm = modernConfirm;

function modernPrompt(message, title = 'Nhập Thông Tin', defaultValue = '', placeholder = '', confirmText = 'Xác Nhận', cancelText = 'Hủy Bỏ') {
    return showModernDialog({
        title: title,
        message: message,
        type: 'info',
        showCancel: true,
        showInput: true,
        inputValue: defaultValue,
        inputPlaceholder: placeholder,
        confirmText: confirmText,
        cancelText: cancelText
    });
}
window.modernPrompt = modernPrompt;

// Global Override for window.alert
window.alert = function(msg) {
    return modernAlert(msg);
};

let modernDialogKeyListenerBound = false;
function initModernDialogListeners() {
    if (modernDialogKeyListenerBound) return;
    modernDialogKeyListenerBound = true;
    document.addEventListener('keydown', (e) => {
        const overlay = document.getElementById('app-dialog-overlay');
        if (!overlay || !overlay.classList.contains('active')) return;
        const inputEl = document.getElementById('app-dialog-input');
        const inputWrap = document.getElementById('app-dialog-input-wrap');
        if (e.key === 'Escape') {
            e.preventDefault();
            closeModernDialog(false);
        } else if (e.key === 'Enter') {
            if (inputWrap && !inputWrap.classList.contains('hidden') && document.activeElement === inputEl) {
                return;
            }
            e.preventDefault();
            closeModernDialog(true);
        }
    });
}

function showToast(message) {
    // Also use the modern dialog if desired or lightweight toast
    const toast = document.createElement('div');
    toast.className = 'app-toast-el';
    toast.style.cssText = `
        position: fixed;
        bottom: 24px;
        left: 50%;
        transform: translateX(-50%);
        background: linear-gradient(135deg, rgba(24, 33, 46, 0.96), rgba(16, 22, 32, 0.96));
        color: #e0f2fe;
        padding: 12px 24px;
        border-radius: 12px;
        border: 1px solid rgba(56, 189, 248, 0.45);
        box-shadow: 0 10px 30px rgba(0,0,0,0.55), 0 0 16px rgba(56, 189, 248, 0.2);
        z-index: 999999;
        font-size: 0.92rem;
        font-weight: 600;
        animation: slideUp 0.3s ease-out;
        backdrop-filter: blur(12px);
    `;
    toast.textContent = message;
    const mountRoot = document.fullscreenElement || document.body;
    mountRoot.appendChild(toast);

    setTimeout(() => {
        toast.style.animation = 'fadeOut 0.3s ease-out';
        setTimeout(() => toast.remove(), 300);
    }, 3000);
}

// Add animations
const style = document.createElement('style');
style.textContent = `
    @keyframes slideUp {
        from { opacity: 0; transform: translateX(-50%) translateY(20px); }
        to { opacity: 1; transform: translateX(-50%) translateY(0); }
    }
    @keyframes fadeOut {
        from { opacity: 1; }
        to { opacity: 0; }
    }
`;
document.head.appendChild(style);

// Make functions globally accessible
window.toggleTestDetail = toggleTestDetail;
window.goToStage = goToStage;
window.goToTHPTTheory = goToTHPTTheory;
window.goToTHPTPractice = goToTHPTPractice;

// ============================================================================
// EDITOR PANEL — COLLAPSE / EXPAND & DRAG RESIZE
// ============================================================================

function initEditorPanel() {
    const panelRight = document.getElementById('panel-right');
    const toggleBtn  = document.getElementById('toggle-editor-panel');
    const resizeHandle = document.getElementById('panel-resize-handle');
    const appMain  = document.getElementById('app-main');

    // ── 1. COLLAPSE / EXPAND ──────────────────────────────────────────────
    // Tạo nút mở lại khi panel bị ẩn
    const expandBtn = document.createElement('button');
    expandBtn.className = 'editor-expand-btn';
    expandBtn.id = 'editor-expand-btn';
    expandBtn.title = 'Mở Code Editor';
    expandBtn.innerHTML = '▶ Code';
    document.body.appendChild(expandBtn);

    let isCollapsed = true;  // mặc định ẩn
    let savedWidth  = null;

    function collapsePanel() {
        savedWidth = panelRight.offsetWidth;
        isCollapsed = true;
        panelRight.classList.add('collapsed');
        document.body.classList.remove('mobile-editor-open');
        resizeHandle.style.display = 'none';
        expandBtn.classList.add('visible');
        toggleBtn.innerHTML = '▶ Mở Code';
    }

    function expandPanel() {
        if (!isUserLoggedIn()) {
            requireLoginForPractice('Khung soạn thảo Code Editor');
            return;
        }
        isCollapsed = false;
        panelRight.classList.remove('collapsed');
        if (window.innerWidth <= 768) {
            panelRight.style.flex = '';
            panelRight.style.width = '';
            document.body.classList.add('mobile-editor-open');
        } else if (savedWidth) {
            panelRight.style.flex = 'none';
            panelRight.style.width = savedWidth + 'px';
        }
        resizeHandle.style.display = '';
        expandBtn.classList.remove('visible');
        toggleBtn.innerHTML = '◀ Ẩn Code';
        // Refresh CodeMirror
        setTimeout(() => editor && editor.refresh(), 60);
    }

    toggleBtn.addEventListener('click', () => {
        if (isCollapsed) expandPanel();
        else collapsePanel();
    });

    // Auto-collapse khi tải trang
    collapsePanel();

    window.collapseEditorPanel = collapsePanel;
    window.expandEditorPanel = expandPanel;

    expandBtn.addEventListener('click', expandPanel);

    // ── 2. DRAG RESIZE ───────────────────────────────────────────────────
    let isDragging = false;
    let startX     = 0;
    let startWidth = 0;

    resizeHandle.addEventListener('mousedown', (e) => {
        if (isCollapsed) return;
        isDragging  = true;
        startX      = e.clientX;
        startWidth  = panelRight.offsetWidth;
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
        if (!isDragging) return;
        // Kéo sang trái = panel phải rộng ra, sang phải = thu lại
        const delta    = startX - e.clientX;
        const newWidth = Math.max(280, Math.min(startWidth + delta, window.innerWidth * 0.75));
        panelRight.style.flex  = 'none';
        panelRight.style.width = newWidth + 'px';
        savedWidth = newWidth;
    });

    document.addEventListener('mouseup', () => {
        if (!isDragging) return;
        isDragging = false;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        setTimeout(() => editor && editor.refresh(), 50);
    });

    // Double-click handle → reset về 50%
    resizeHandle.addEventListener('dblclick', () => {
        panelRight.style.flex  = '1';
        panelRight.style.width = '';
        savedWidth = null;
        setTimeout(() => editor && editor.refresh(), 50);
        showToast('Đặt lại kích thước mặc định');
    });
}

// ============================================================================
// SETTINGS MODAL (AI API KEY & MODEL)
// ============================================================================

function initSettings() {
    const modal = document.getElementById('settings-modal');
    const openBtn = document.getElementById('open-settings-btn');
    const closeBtn = document.getElementById('close-settings-btn');
    const cancelBtn = document.getElementById('cancel-settings-btn');
    const saveBtn = document.getElementById('save-settings-btn');
    const apiKeyInput = document.getElementById('custom-api-key');
    const modelSelect = document.getElementById('custom-model-name');

    if (!modal) return;

    // Nạp cài đặt đã lưu trong localStorage của trình duyệt học sinh
    const customKey = localStorage.getItem('hsg_custom_api_key') || '';
    const customModel = localStorage.getItem('hsg_custom_model') || 'gemini-3.5-flash-lite';
    if (apiKeyInput) apiKeyInput.value = customKey;
    if (modelSelect) modelSelect.value = customModel;

    function openModal() {
        if (apiKeyInput) apiKeyInput.value = localStorage.getItem('hsg_custom_api_key') || '';
        if (modelSelect) modelSelect.value = localStorage.getItem('hsg_custom_model') || 'gemini-3.5-flash-lite';
        modal.classList.remove('hidden');
    }

    function closeModal() {
        modal.classList.add('hidden');
    }

    if (openBtn) openBtn.addEventListener('click', openModal);
    if (closeBtn) closeBtn.addEventListener('click', closeModal);
    if (cancelBtn) cancelBtn.addEventListener('click', closeModal);

    modal.addEventListener('click', (e) => {
        if (e.target === modal) closeModal();
    });

    if (saveBtn) {
        saveBtn.addEventListener('click', () => {
            const key = apiKeyInput ? apiKeyInput.value.trim() : '';
            const model = modelSelect ? modelSelect.value.trim() : 'gemini-3.5-flash-lite';

            localStorage.setItem('hsg_custom_api_key', key);
            localStorage.setItem('hsg_custom_model', model);

            closeModal();
            if (key) {
                showToast('Đã lưu API Key riêng của bạn!');
            } else {
                showToast('Đã kích hoạt AI tích hợp sẵn của giáo viên!');
            }
        });
    }
}

// ============================================================================
// AUTHENTICATION & ADMIN DASHBOARD
// ============================================================================

function renderAuthHeaderState(user) {
    const btnLogin = document.getElementById('btn-show-login');
    const btnProfile = document.getElementById('user-profile-btn');
    const nameDisplay = document.getElementById('display-user-name');
    const avatarDisplay = document.getElementById('display-user-avatar');
    const btnAdmin = document.getElementById('btn-admin-dashboard');
    const btnClassroom = document.getElementById('btn-classroom');
    const navTeacher = document.getElementById('nav-teacher');
    const navLearn = document.getElementById('nav-learn');
    const navRoadmap = document.getElementById('nav-roadmap');
    const logoText = document.getElementById('logo-tdat');
    const siteLogoBtn = document.getElementById('site-logo');

    const isGv = isTeacherOnly(user);
    document.body.classList.toggle('role-teacher', isGv);

    if (user) {
        if (btnLogin) btnLogin.style.display = 'none';
        if (btnProfile) btnProfile.style.display = 'flex';
        if (nameDisplay) nameDisplay.textContent = user.full_name;
        if (avatarDisplay) avatarDisplay.textContent = isGv ? 'GV' : getInitials(user.full_name || 'HS');

        if (isGv) {
            if (logoText) logoText.textContent = 'Cổng Giáo viên';
            if (siteLogoBtn) siteLogoBtn.title = 'Về Bảng điều khiển Giáo viên';
            if (navTeacher) navTeacher.classList.remove('hidden');
            if (navLearn) navLearn.textContent = 'Kho bài giảng';
            if (navRoadmap) navRoadmap.classList.add('hidden');
            if (btnClassroom) btnClassroom.style.display = 'none';
            if (btnAdmin) btnAdmin.style.display = 'none';
        } else {
            if (logoText) logoText.textContent = 'Trang chủ';
            if (siteLogoBtn) siteLogoBtn.title = 'Về trang chủ';
            if (navTeacher) navTeacher.classList.add('hidden');
            if (navLearn) navLearn.textContent = 'Học tập';
            if (navRoadmap) navRoadmap.classList.remove('hidden');
            if (btnClassroom) {
                btnClassroom.style.display = 'inline-block';
                btnClassroom.title = (user.role === 'Owner')
                    ? 'Mở Không gian Lớp học (Giáo viên)'
                    : 'Không gian Lớp học của bạn';
            }
            if (btnAdmin) {
                btnAdmin.style.display = user.role === 'Owner' ? 'inline-block' : 'none';
            }
        }
    } else {
        if (logoText) logoText.textContent = 'Trang chủ';
        if (siteLogoBtn) siteLogoBtn.title = 'Về trang chủ';
        if (navTeacher) navTeacher.classList.add('hidden');
        if (navLearn) navLearn.textContent = 'Học tập';
        if (navRoadmap) navRoadmap.classList.remove('hidden');
        if (btnLogin) btnLogin.style.display = 'inline-block';
        if (btnProfile) btnProfile.style.display = 'none';
        if (btnAdmin) btnAdmin.style.display = 'none';
        if (btnClassroom) {
            btnClassroom.style.display = 'inline-block';
            btnClassroom.title = 'Xem tính năng Lớp học & Đăng nhập';
        }
    }
}

let authListenersBound = false;

async function initAuth() {
    const btnLogin = document.getElementById('btn-show-login');
    const btnProfile = document.getElementById('user-profile-btn');
    const btnAdmin = document.getElementById('btn-admin-dashboard');
    const btnClassroom = document.getElementById('btn-classroom');

    // Khôi phục tức thì tên người dùng đã cache khi reload (tránh nháy nút Đăng nhập)
    if (authToken) {
        try {
            const cachedRaw = localStorage.getItem(STORAGE_KEY_CACHED_USER);
            if (cachedRaw) {
                currentUser = JSON.parse(cachedRaw);
                renderAuthHeaderState(currentUser);
            }
        } catch (e) {}
    } else {
        renderAuthHeaderState(null);
    }

    if (authToken) {
        try {
            currentUser = await apiGet('/api/auth/profile');
            document.documentElement.classList.add('auth-preloaded');
            try {
                localStorage.setItem(STORAGE_KEY_CACHED_USER, JSON.stringify(currentUser));
            } catch (e) {}
            renderAuthHeaderState(currentUser);
            syncEditorAuthLockUI();
            await Promise.all([loadProgress(), loadLearningState()]);
            renderSidebar();
            if (currentView === 'roadmap') renderRoadmap();
            refreshAllClassroomFolders();
        } catch (e) {
            console.warn("Phiên đăng nhập hết hạn hoặc lỗi:", e);
            logout(false);
        }
    } else {
        document.documentElement.classList.remove('auth-preloaded');
        renderAuthHeaderState(null);
        syncEditorAuthLockUI();
    }

    if (authListenersBound) return;
    authListenersBound = true;

    // Xóa mật khẩu autofill cũ khi người dùng đổi email sang tài khoản khác
    const loginEmailEl = document.getElementById('login-email');
    const loginPwdEl = document.getElementById('login-password');
    loginEmailEl?.addEventListener('input', () => {
        const lastEmail = (localStorage.getItem('hsg_last_login_email') || '').trim().toLowerCase();
        const curEmail = loginEmailEl.value.trim().toLowerCase();
        if (lastEmail && curEmail && curEmail !== lastEmail && loginPwdEl && loginPwdEl.dataset.userTyped !== '1') {
            loginPwdEl.value = '';
        }
    });
    loginPwdEl?.addEventListener('input', () => {
        loginPwdEl.dataset.userTyped = '1';
    });

    // Modal toggles
    btnLogin?.addEventListener('click', () => {
        if (loginPwdEl) loginPwdEl.dataset.userTyped = '0';
        openModal('modal-login');
    });
    document.getElementById('link-to-register')?.addEventListener('click', (e) => { e.preventDefault(); closeModals(); openModal('modal-register'); });
    document.getElementById('link-to-login')?.addEventListener('click', (e) => { e.preventDefault(); closeModals(); openModal('modal-login'); });
    btnProfile?.addEventListener('click', showProfileModal);
    document.getElementById('btn-logout')?.addEventListener('click', () => logout(true));
    btnAdmin?.addEventListener('click', showAdminDashboard);
    btnClassroom?.addEventListener('click', openClassroomModal);

    // Form handlers
    document.getElementById('btn-send-otp')?.addEventListener('click', sendOtp);
    document.getElementById('btn-submit-register')?.addEventListener('click', handleRegister);
    document.getElementById('btn-submit-login')?.addEventListener('click', handleLogin);
}

function syncMobileModalBodyClass() {
    const hasOpen = Boolean(document.querySelector('.modal-overlay:not(.hidden)'));
    document.body.classList.toggle('modal-open-mobile', hasOpen);
}
window.syncMobileModalBodyClass = syncMobileModalBodyClass;

function openMobileSidebar() {
    const sb = document.getElementById('sidebar');
    const bd = document.getElementById('mobile-sidebar-backdrop');
    if (sb) sb.classList.add('mobile-open');
    if (bd) bd.classList.remove('hidden');
    if (typeof updateMobileBottomNavActive === 'function') {
        updateMobileBottomNavActive('drawer');
    }
}
window.openMobileSidebar = openMobileSidebar;

function closeMobileSidebar() {
    const sb = document.getElementById('sidebar');
    const bd = document.getElementById('mobile-sidebar-backdrop');
    if (sb) sb.classList.remove('mobile-open');
    if (bd) bd.classList.add('hidden');
}
window.closeMobileSidebar = closeMobileSidebar;

function toggleMobileSidebar() {
    const sb = document.getElementById('sidebar');
    if (sb && sb.classList.contains('mobile-open')) {
        closeMobileSidebar();
    } else {
        openMobileSidebar();
    }
}
window.toggleMobileSidebar = toggleMobileSidebar;

function updateMobileBottomNavActive(tabKey) {
    document.querySelectorAll('#mobile-bottom-nav .mob-nav-item').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.mobNav === tabKey);
    });
}
window.updateMobileBottomNavActive = updateMobileBottomNavActive;

function initMobileNavigation() {
    document.getElementById('mobile-sidebar-toggle')?.addEventListener('click', () => {
        if (isTeacherPortalOpen() || isStudentPortalOpen()) {
            document.getElementById('teacher-view')?.classList.add('hidden');
            document.getElementById('student-view')?.classList.add('hidden');
            switchView('learn');
        }
        toggleMobileSidebar();
    });
    document.getElementById('mobile-sidebar-close')?.addEventListener('click', closeMobileSidebar);
    document.getElementById('mobile-sidebar-backdrop')?.addEventListener('click', closeMobileSidebar);

    // Tự động đóng ngăn kéo lộ trình trên điện thoại khi chọn bài học / bài tập (capture=true vì link gọi stopPropagation)
    document.getElementById('sidebar-stages')?.addEventListener('click', (e) => {
        if (window.innerWidth <= 768 && e.target.closest('.problem-link, .sidebar-assign-btn, .sidebar-locked-notice')) {
            closeMobileSidebar();
        }
    }, true);

    document.getElementById('mob-nav-home')?.addEventListener('click', () => {
        closeModals();
        closeMobileSidebar();
        document.getElementById('teacher-view')?.classList.add('hidden');
        document.getElementById('student-view')?.classList.add('hidden');
        document.getElementById('admin-view')?.classList.add('hidden');
        if (isTeacherOnly(currentUser)) {
            openTeacherPortal('overview');
        } else {
            showWelcomeScreen();
        }
    });

    document.getElementById('mob-nav-drawer')?.addEventListener('click', () => {
        closeModals();
        document.getElementById('teacher-view')?.classList.add('hidden');
        document.getElementById('student-view')?.classList.add('hidden');
        document.getElementById('admin-view')?.classList.add('hidden');
        if (currentView !== 'learn') switchView('learn');
        toggleMobileSidebar();
    });

    document.getElementById('mob-nav-roadmap')?.addEventListener('click', () => {
        closeModals();
        closeMobileSidebar();
        document.getElementById('teacher-view')?.classList.add('hidden');
        document.getElementById('student-view')?.classList.add('hidden');
        document.getElementById('admin-view')?.classList.add('hidden');
        if (typeof window.exitLabWorkspace === 'function') window.exitLabWorkspace();
        switchView('roadmap');
    });

    document.getElementById('mob-nav-classroom')?.addEventListener('click', () => {
        closeMobileSidebar();
        updateMobileBottomNavActive('classroom');
        openClassroomModal();
    });

    document.getElementById('mob-nav-account')?.addEventListener('click', () => {
        closeMobileSidebar();
        updateMobileBottomNavActive('account');
        if (currentUser) {
            showProfileModal();
        } else {
            openModal('modal-login');
        }
    });
}

function openModal(id) {
    if (!id) return;
    const el = document.getElementById(id);
    if (el) el.classList.remove('hidden');
    syncMobileModalBodyClass();
}
window.openModal = openModal;

function closeModal(id) {
    if (id) {
        const el = document.getElementById(id);
        if (el) el.classList.add('hidden');
        syncMobileModalBodyClass();
    } else {
        closeModals();
    }
}
window.closeModal = closeModal;

function closeModals() {
    document.querySelectorAll('.modal-overlay').forEach(el => el.classList.add('hidden'));
    if (typeof stopTeacherClassroomLivePoll === 'function') {
        stopTeacherClassroomLivePoll();
    }
    syncMobileModalBodyClass();
}
window.closeModals = closeModals;

// Global modal overlay click & ESC key handler
document.addEventListener('click', (e) => {
    if (e.target && e.target.classList && e.target.classList.contains('modal-overlay')) {
        if (e.target.id === 'modal-student-quiz') {
            closeStudentQuizModal();
        } else {
            e.target.classList.add('hidden');
            if (e.target.id === 'modal-classroom' && typeof stopTeacherClassroomLivePoll === 'function') {
                stopTeacherClassroomLivePoll();
            }
            syncMobileModalBodyClass();
        }
    }
});

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        const appDialog = document.getElementById('app-dialog-overlay');
        if (appDialog && appDialog.classList.contains('active')) return;
        const openModals = document.querySelectorAll('.modal-overlay:not(.hidden)');
        openModals.forEach(modal => {
            if (modal.id === 'modal-student-quiz') {
                closeStudentQuizModal();
            } else {
                modal.classList.add('hidden');
                if (modal.id === 'modal-classroom' && typeof stopTeacherClassroomLivePoll === 'function') {
                    stopTeacherClassroomLivePoll();
                }
            }
        });
        syncMobileModalBodyClass();
    }
});

// Tạm tắt yêu cầu mã OTP khi đăng ký (đổi thành true và bỏ class otp-disabled ở index.html để bật lại)
const REQUIRE_OTP_ON_REGISTER = false;

async function sendOtp() {
    if (!REQUIRE_OTP_ON_REGISTER) return;
    const email = document.getElementById('reg-email').value.trim();
    const statusLabel = document.getElementById('otp-status');
    if (!email) return alert("Vui lòng nhập Email trước khi gửi mã.");
    
    statusLabel.textContent = "Đang gửi...";
    try {
        const res = await apiPost('/api/auth/send-otp', { email });
        if (res && res.otp_fallback) {
            const regOtpInput = document.getElementById('reg-otp');
            if (regOtpInput) regOtpInput.value = res.otp_fallback;
            statusLabel.textContent = "Máy chủ đám mây hạn chế gửi mail ra ngoài. Hệ thống đã tự điền mã xác thực vào ô bên dưới!";
            statusLabel.style.color = "#38bdf8";
        } else {
            statusLabel.textContent = "Đã gửi mã! Kiểm tra hộp thư (cả mục Spam).";
            statusLabel.style.color = "#10b981";
        }
    } catch (e) {
        statusLabel.textContent = e.message;
        statusLabel.style.color = "#ef4444";
    }
}

async function handleRegister() {
    const full_name = document.getElementById('reg-name').value.trim();
    const email = document.getElementById('reg-email').value.trim();
    const password = document.getElementById('reg-password').value;
    const repassword = document.getElementById('reg-repassword').value;
    const otp_code = REQUIRE_OTP_ON_REGISTER ? (document.getElementById('reg-otp')?.value.trim() || "") : "";

    if (!full_name || !email || !password || (REQUIRE_OTP_ON_REGISTER && !otp_code)) {
        return alert("Vui lòng điền đủ thông tin.");
    }
    if (password !== repassword) return alert("Mật khẩu không khớp.");

    try {
        const res = await apiPost('/api/auth/register', { full_name, email, password, otp_code });
        alert(res.message);
        closeModals();
        openModal('modal-login');
    } catch (e) {
        alert(e.message);
    }
}

async function handleLogin() {
    const email = document.getElementById('login-email').value.trim();
    const password = document.getElementById('login-password').value;
    if (!email || !password) return alert("Vui lòng nhập email và mật khẩu.");

    try {
        const res = await apiPost('/api/auth/login', { email, password });
        // Xóa sạch trạng thái tiến độ tạm trong RAM trước khi nạp tài khoản mới (P0-3)
        progressData = {};
        serverLearningState = { read_theory: [], thpt_quiz: {} };
        teacherClass = null;
        teacherClasses = [];
        selectedTeacherClassId = null;
        studentClass = null;
        authToken = res.access_token;
        localStorage.setItem('auth_token', authToken);
        localStorage.setItem('hsg_last_login_email', email.toLowerCase());
        document.documentElement.classList.add('auth-preloaded');
        const pwdEl = document.getElementById('login-password');
        if (pwdEl) { pwdEl.value = ''; pwdEl.dataset.userTyped = '0'; }
        closeModals();
        await initAuth();
        if (isTeacherOnly(currentUser)) {
            await openTeacherPortal('overview');
            showToast(`Chào mừng Thầy/Cô ${currentUser.full_name} đến với Cổng Giáo viên`);
            return;
        }
        if (currentProblemId && currentStageId) {
            await selectProblem(currentStageId, currentProblemId);
        } else if (currentQuizData && currentQuizData.topic_id) {
            renderTHPTQuiz(currentQuizData);
        }
        alert("Đăng nhập thành công!");
    } catch (e) {
        alert(e.message);
    }
}

function logout(showAlert = true) {
    authToken = null;
    currentUser = null;
    progressData = {};
    serverLearningState = { read_theory: [], thpt_quiz: {} };
    teacherClass = null;
    teacherClasses = [];
    selectedTeacherClassId = null;
    studentClass = null;
    localStorage.removeItem('auth_token');
    localStorage.removeItem(STORAGE_KEY_CACHED_USER);
    document.documentElement.classList.remove('auth-preloaded');
    closeModals();
    stopTeacherClassroomLivePoll();
    document.getElementById('teacher-view')?.classList.add('hidden');
    document.getElementById('student-view')?.classList.add('hidden');
    document.getElementById('admin-view')?.classList.add('hidden');
    renderAuthHeaderState(null);
    syncEditorAuthLockUI();
    if (showAlert) alert("Đã đăng xuất.");
    loadProgress();
    renderSidebar();
    showWelcomeScreen();
}

function showProfileModal() {
    if (!currentUser) return;
    const isGv = isTeacherOnly(currentUser);
    const avatarLg = document.getElementById('prof-avatar-lg');
    if (avatarLg) avatarLg.textContent = isGv ? 'GV' : getInitials(currentUser.full_name);
    document.getElementById('prof-name').textContent = currentUser.full_name;
    document.getElementById('prof-role').textContent = `Vai trò: ${currentUser.role}`;
    document.getElementById('prof-email').textContent = `Email: ${currentUser.email}`;

    const summaryBox = document.getElementById('prof-summary-box');
    if (isGv) {
        if (summaryBox) {
            summaryBox.innerHTML = `
                <div class="profile-stat-item">
                    <span class="profile-stat-lbl">Lớp phụ trách</span>
                    <span class="profile-stat-val">${teacherClass ? escapeHtml(teacherClass.class_name) : 'Chưa tạo lớp'}</span>
                </div>
                <div class="profile-stat-item">
                    <span class="profile-stat-lbl">Sĩ số / Bài đã giao</span>
                    <span class="profile-stat-val">${teacherClass ? `${teacherClass.student_count} HS • ${teacherClass.assignment_count} bài` : '—'}</span>
                </div>
            `;
        }
    } else {
        if (summaryBox) {
            const hsgDone = getCompletedHSGCount();
            const quizStats = getTHPTQuizStats();
            summaryBox.innerHTML = `
                <div class="profile-stat-item">
                    <span class="profile-stat-lbl">Tiến độ HSG</span>
                    <span class="profile-stat-val" id="prof-hsg-progress">${hsgDone}/24 bài</span>
                </div>
                <div class="profile-stat-item">
                    <span class="profile-stat-lbl">Trắc nghiệm THPT</span>
                    <span class="profile-stat-val" id="prof-thpt-progress">${quizStats.totalAnswered}/100 câu</span>
                </div>
            `;
        }
    }

    openModal('modal-profile');
}

// === Admin Dashboard ===
function showAdminDashboard() {
    stopTeacherClassroomLivePoll();
    // Ẩn tất cả views khác
    document.getElementById('app-main').style.display = 'none';
    document.getElementById('roadmap-view').classList.add('hidden');
    document.getElementById('teacher-view')?.classList.add('hidden');
    document.getElementById('student-view')?.classList.add('hidden');
    document.getElementById('admin-view').classList.remove('hidden');

    // Chuyển nav active state
    document.querySelectorAll('.nav-btn').forEach(btn => btn.classList.remove('active'));
    document.getElementById('btn-admin-dashboard').classList.add('active');

    loadAdminUsers();
}

// Ghi đè hàm switchView để hỗ trợ ẩn admin-view và teacher-view
const _originalSwitchView = switchView;
switchView = function(view) {
    if (view === 'teacher' && canAccessTeacherPortal(currentUser)) {
        openTeacherPortal();
        return;
    }
    stopTeacherClassroomLivePoll();
    document.getElementById('admin-view').classList.add('hidden');
    document.getElementById('teacher-view')?.classList.add('hidden');
    document.getElementById('student-view')?.classList.add('hidden');
    document.getElementById('app-main').style.display = 'flex';
    document.getElementById('btn-admin-dashboard').classList.remove('active');
    document.getElementById('btn-classroom')?.classList.remove('active');
    _originalSwitchView(view);
};

async function loadAdminUsers() {
    const tbody = document.getElementById('admin-users-list');
    tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;">Đang tải dữ liệu...</td></tr>';
    try {
        const res = await apiGet('/api/admin/users');
        tbody.innerHTML = '';
        res.users.forEach(u => {
            const tr = document.createElement('tr');
            
            const roleSelect = document.createElement('select');
            roleSelect.className = 'role-select';
            ['Học Sinh', 'Giáo Viên', 'Owner'].forEach(r => {
                const opt = document.createElement('option');
                opt.value = r; opt.textContent = r;
                if (u.role === r) opt.selected = true;
                roleSelect.appendChild(opt);
            });
            roleSelect.addEventListener('change', (e) => changeUserRole(u.id, e.target.value));

            tr.innerHTML = `
                <td>${u.id}</td>
                <td>${u.full_name}</td>
                <td>${u.email}</td>
                <td class="role-cell"></td>
                <td>${new Date(u.created_at).toLocaleString('vi-VN')}</td>
            `;
            tr.querySelector('.role-cell').appendChild(roleSelect);
            tbody.appendChild(tr);
        });
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="5" style="color:red;">Lỗi: ${e.message}</td></tr>`;
    }
}

async function changeUserRole(userId, newRole) {
    const ok = await modernConfirm(
        `Xác nhận đổi vai trò của người dùng ID ${userId} thành "${newRole}"?`,
        "Phân Quyền Người Dùng",
        "warning",
        "Xác Nhận",
        "Hủy Bỏ"
    );
    if (!ok) {
        loadAdminUsers(); // revert
        return;
    }
    try {
        await apiPut(`/api/admin/users/${userId}/role`, { role: newRole });
        modernAlert(`Đã đổi vai trò thành ${newRole}`, "Thành Công");
        // Nếu tự đổi quyền bản thân thì cần tải lại auth
        if (currentUser && currentUser.id === userId) {
            initAuth();
        }
    } catch (e) {
        modernAlert("Lỗi: " + e.message, "Lỗi");
        loadAdminUsers(); // revert
    }
}


// ============================================================================
// CLASSROOM LMS MODULE (QUẢN LÝ LỚP HỌC & BÀI TẬP GIÁO VIÊN GIAO)
// ============================================================================

var teacherClass = null;
var teacherClasses = [];
var selectedTeacherClassId = null;
var studentClass = null;
let currentAssignment = null;

function getSavedTeacherClassId() {
    try {
        const raw = localStorage.getItem(getScopedStorageKey('hsg_teacher_active_class'));
        const id = parseInt(raw, 10);
        return Number.isNaN(id) ? null : id;
    } catch (e) {
        return null;
    }
}

function saveSelectedTeacherClassId(classId) {
    selectedTeacherClassId = classId ? Number(classId) : null;
    try {
        const key = getScopedStorageKey('hsg_teacher_active_class');
        if (selectedTeacherClassId) localStorage.setItem(key, String(selectedTeacherClassId));
        else localStorage.removeItem(key);
    } catch (e) {}
}

function teacherApiUrl(path, overrideClassId = null) {
    const cid = overrideClassId || selectedTeacherClassId || (teacherClass && teacherClass.id) || null;
    if (!cid) return path;
    const sep = path.includes('?') ? '&' : '?';
    return `${path}${sep}class_id=${encodeURIComponent(cid)}`;
}

function setTeacherActiveTab(activeBtn) {
    document.querySelectorAll('.classroom-tab-btn').forEach(b => b.classList.remove('active'));
    activeBtn.classList.add('active');
}

function closeStudentDetailModal() {
    document.getElementById('modal-student-detail').classList.add('hidden');
}

function closeSubmissionDetailModal() {
    document.getElementById('modal-submission-detail').classList.add('hidden');
}

// ---- SIDEBAR & ROADMAP FOLDER 3 (BÀI TẬP LỚP HỌC) ----

function refreshAllClassroomFolders() {
    renderSidebar();
    if (currentView === 'roadmap') {
        renderRoadmap();
    }
    const sbBody = document.querySelector('[data-classroom-body="sidebar"].open');
    if (sbBody) renderSidebarClassroomFolder(sbBody);
    const rmBody = document.querySelector('[data-classroom-body="roadmap"].open');
    if (rmBody) renderRoadmapClassroomFolder(rmBody);
}
window.refreshAllClassroomFolders = refreshAllClassroomFolders;

let teacherLivePollTimer = null;
let teacherLiveLastSignature = '';

function stopTeacherClassroomLivePoll() {
    if (teacherLivePollTimer) {
        clearInterval(teacherLivePollTimer);
        teacherLivePollTimer = null;
    }
}

function startTeacherClassroomLivePoll() {
    stopTeacherClassroomLivePoll();
    teacherLivePollTimer = setInterval(async () => {
        if (!isTeacherPortalOpen()) {
            stopTeacherClassroomLivePoll();
            return;
        }
        if (document.visibilityState === 'hidden') return;
        if (!canAccessTeacherPortal(currentUser)) return;
        const cls = await refreshTeacherClassSummary();
        if (!cls) return;

        // Không ghi đè nếu đang mở sub-view chi tiết hoặc đang gõ form
        if (teacherPortalState.subView) return;

        const activeTab = teacherPortalState.tab;
        if (activeTab === 'students') {
            const searchEl = document.getElementById('teacher-search-students');
            const openPwdRow = document.querySelector('.tp-inline-pwd-row');
            if ((!searchEl || !searchEl.value.trim()) && !openPwdRow) {
                try {
                    const [resSt, resPending] = await Promise.all([
                        apiGet(teacherApiUrl('/api/classroom/teacher/students')),
                        apiGet(teacherApiUrl('/api/classroom/teacher/pending-students'))
                    ]);
                    const newStudents = resSt.students || [];
                    const newPending = resPending.pending_students || [];
                    const sig = JSON.stringify({
                        s: newStudents.map(x => [x.id, x.completed_count, x.total_submissions]),
                        p: newPending.map(x => x.id)
                    });
                    if (sig !== teacherLiveLastSignature) {
                        teacherLiveLastSignature = sig;
                        loadTeacherStudentsPane(true);
                    }
                } catch (e) {}
            }
        } else if (activeTab === 'live') {
            const filterEl = document.getElementById('live-feed-filter-input');
            if (!filterEl || !filterEl.value.trim()) {
                loadTeacherLivePane(true);
            }
        }
    }, 4500);
}

async function openTeacherAssignmentFromFolder(assignment) {
    await openTeacherPortal('assignments');
    await viewAssignmentSubmissions(assignment.id, assignment.title, assignment.assignment_type || 'code');
}

async function renderSidebarClassroomFolder(body) {
    if (!currentUser) {
        body.innerHTML = `
            <div class="folder-placeholder" style="cursor:pointer; color:var(--text-muted);" onclick="openModal('modal-login')">
                Đăng nhập để xem bài tập lớp học
            </div>
        `;
        return;
    }

    if (currentUser.role === 'Giáo Viên' || currentUser.role === 'Owner') {
        body.innerHTML = `<div class="folder-placeholder">Đang tải bài tập đã giao...</div>`;
        try {
            const [clsRes, asgRes] = await Promise.all([
                apiGet(teacherApiUrl('/api/classroom/teacher/class')),
                apiGet(teacherApiUrl('/api/classroom/teacher/assignments'))
            ]);
            body.innerHTML = '';

            if (!clsRes.has_class) {
                body.innerHTML = `
                    <div class="folder-placeholder" style="cursor:pointer; color:var(--accent-secondary); font-weight:600; padding:10px 14px; text-align:left;" onclick="openClassroomModal()">
                        Chưa tạo lớp học — Nhấn để tạo lớp →
                    </div>
                `;
                return;
            }

            const assignments = asgRes.assignments || [];
            if (assignments.length === 0) {
                body.innerHTML = `
                    <div class="folder-placeholder" style="cursor:pointer; color:var(--accent-secondary); font-weight:600; padding:10px 14px; text-align:left;" onclick="openClassroomModal()">
                        Lớp ${escapeHtml(clsRes.class.class_name)} chưa giao bài — Nhấn để giao bài →
                    </div>
                `;
                return;
            }

            assignments.forEach(a => {
                const btn = document.createElement('button');
                btn.className = 'problem-link';
                const tag = a.assignment_type === 'quiz' ? 'Trắc nghiệm' : 'Code';
                btn.innerHTML = `<span class="problem-status completed"></span> <span>${escapeHtml(a.title)}</span><span class="stage-progress">${a.submitted_count || 0} nộp • ${tag}</span>`;
                btn.title = `${a.title} • Đã nộp: ${a.submitted_count || 0} học sinh • ${a.deadline ? 'Hạn: ' + new Date(a.deadline).toLocaleString('vi-VN') : 'Không hạn nộp'}`;
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    openTeacherAssignmentFromFolder(a);
                });
                body.appendChild(btn);
            });

            const manageBtn = document.createElement('button');
            manageBtn.className = 'problem-link';
            manageBtn.style.color = 'var(--accent-secondary)';
            manageBtn.style.fontWeight = '600';
            manageBtn.textContent = 'Quản lý lớp & Giao bài mới →';
            manageBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                openClassroomModal();
            });
            body.appendChild(manageBtn);
        } catch (e) {
            body.innerHTML = `<div class="folder-placeholder" style="color:#ef4444;">Lỗi tải bài tập: ${e.message}</div>`;
        }
        return;
    }

    body.innerHTML = `<div class="folder-placeholder">Đang tải bài tập lớp...</div>`;
    try {
        const myClass = await apiGet('/api/classroom/student/my-class');
        if (!myClass.has_class || myClass.is_pending) {
            body.innerHTML = myClass.is_pending ? `
                <div class="folder-placeholder" style="cursor:pointer; color:#fbbf24; font-weight:600; padding:10px 14px; text-align:left;" onclick="openClassroomModal()">
                    Đang chờ GV duyệt vào lớp... →
                </div>
            ` : `
                <div class="folder-placeholder" style="cursor:pointer; color:var(--accent-primary); font-weight:600; padding:10px 14px; text-align:left;" onclick="openClassroomModal()">
                    Chưa vào lớp. Nhấn để nhập mã lớp →
                </div>
            `;
            return;
        }

        const [data, examData] = await Promise.all([
            apiGet('/api/classroom/student/assignments'),
            apiGet('/api/classroom/student/exams').catch(() => ({ exams: [] }))
        ]);
        const assignments = data.assignments || [];
        const classExams = examData.exams || [];
        if (typeof window.stampExamClientTargets === 'function') {
            window.stampExamClientTargets(classExams);
        }
        if (assignments.length === 0 && classExams.length === 0) {
            body.innerHTML = `<div class="folder-placeholder">Lớp chưa có bài tập hoặc kì thi mới nào!</div>`;
            return;
        }

        body.innerHTML = '';
        if (classExams.length > 0) {
            const exLabel = document.createElement('div');
            exLabel.style.cssText = 'font-size:0.72rem;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#7dd3fc;padding:6px 10px 2px;';
            exLabel.textContent = 'Tổ chức Kì thi';
            body.appendChild(exLabel);

            classExams.forEach(ex => {
                const btn = document.createElement('button');
                const att = ex.attempt;
                const isDone = att && ['submitted', 'auto_submitted_timeout', 'locked_cheat'].includes(att.status);
                btn.className = 'problem-link';
                const statusClass = isDone ? (att.status === 'locked_cheat' ? 'attempted' : 'completed') : ((ex.exam_state === 'entry_open' || ex.exam_state === 'entry_locked') ? 'attempted' : '');
                const statusTxt = isDone ? `${att.score_10}đ` : (ex.exam_state === 'entry_open' ? 'Mở cổng' : (ex.exam_state === 'entry_locked' ? (att ? 'Đang thi' : 'Khóa cổng') : (ex.exam_state === 'upcoming' ? 'Sắp mở' : 'Đã đóng')));
                const openMs = ex._openAtClientMs || (typeof ex.seconds_until_start === 'number' && ex.seconds_until_start > 0 ? (Date.now() + ex.seconds_until_start * 1000) : 0);
                const statusHtml = (!isDone && ex.exam_state === 'upcoming' && openMs)
                    ? `<span class="stage-progress exam-sidebar-cd" data-exam-open-compact="${openMs}">${statusTxt}</span>`
                    : `<span class="stage-progress">${statusTxt}</span>`;
                btn.innerHTML = `<span class="problem-status ${statusClass}"></span> <span>${escapeHtml(ex.title)}</span>${statusHtml}`;
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (typeof window.openClassExamModal === 'function') window.openClassExamModal(ex.id);
                });
                body.appendChild(btn);
            });
            if (typeof window.syncExamCountdownTimers === 'function') {
                window.syncExamCountdownTimers();
            }
        }
        if (assignments.length > 0) {
            const asgLabel = document.createElement('div');
            asgLabel.style.cssText = 'font-size:0.72rem;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:var(--text-muted);padding:8px 10px 2px;';
            asgLabel.textContent = 'Bài tập về nhà';
            body.appendChild(asgLabel);
        }
        assignments.forEach(a => {
            const btn = document.createElement('button');
            const totalTests = a.total_tests || a.test_case_count || a.question_count || 1;
            const scoreVal = a.score ?? a.best_score ?? 0;
            const isQuiz = a.assignment_type === 'quiz';
            const isAc = isQuiz ? !!a.has_submitted : (a.has_submitted && (a.status === 'AC' || a.is_ac || scoreVal >= totalTests));
            const isWa = a.has_submitted && !isAc;
            btn.className = 'problem-link';
            if (currentProblemId === 'assignment_' + a.id) btn.classList.add('active');
            
            let statusClass = isAc ? 'completed' : (isWa ? 'attempted' : '');
            const statusText = a.has_submitted
                ? (isQuiz ? `${a.status || `${scoreVal}/${totalTests}`}` : `${scoreVal}/${totalTests}`)
                : (isQuiz ? 'Thi' : 'Chưa làm');

            btn.innerHTML = `<span class="problem-status ${statusClass}"></span> <span>${escapeHtml(a.title)}</span><span class="stage-progress">${statusText}</span>`;
            btn.title = `Hạn nộp: ${a.deadline || 'Không giới hạn'} | Điểm: ${a.has_submitted ? scoreVal + '/' + totalTests : 'Chưa nộp'}`;
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (isQuiz) openStudentQuizExam(a.id, a.title);
                else openAssignmentProblem(a);
            });
            body.appendChild(btn);
        });
    } catch (e) {
        body.innerHTML = `<div class="folder-placeholder" style="color:#ef4444;">Lỗi: ${e.message}</div>`;
    }
}

async function renderRoadmapClassroomFolder(body) {
    if (!currentUser) {
        body.innerHTML = `
            <div class="roadmap-placeholder" style="cursor:pointer; padding: 24px;" onclick="openModal('modal-login')">
                Vui lòng <b>Đăng nhập</b> để xem các bài tập của lớp học.
            </div>
        `;
        return;
    }

    if (currentUser.role === 'Giáo Viên' || currentUser.role === 'Owner') {
        body.innerHTML = `<div class="roadmap-placeholder">Đang tải danh sách bài tập đã giao...</div>`;
        try {
            const [clsRes, asgRes] = await Promise.all([
                apiGet(teacherApiUrl('/api/classroom/teacher/class')),
                apiGet(teacherApiUrl('/api/classroom/teacher/assignments'))
            ]);
            if (!clsRes.has_class) {
                body.innerHTML = `
                    <div class="roadmap-placeholder" style="cursor:pointer; padding: 24px; color:var(--accent-secondary);" onclick="openClassroomModal()">
                        <b>Tài khoản Giáo viên:</b> Bạn chưa tạo lớp học. Nhấn vào đây để tạo lớp và giao bài →
                    </div>
                `;
                return;
            }
            const assignments = asgRes.assignments || [];
            if (assignments.length === 0) {
                body.innerHTML = `
                    <div class="roadmap-placeholder" style="cursor:pointer; padding: 24px; color:var(--accent-secondary);" onclick="openClassroomModal()">
                        Lớp <b>${escapeHtml(clsRes.class.class_name)}</b> chưa có bài tập nào. Nhấn để giao bài →
                    </div>
                `;
                return;
            }

            body.innerHTML = '';
            const grid = document.createElement('div');
            assignments.forEach((a, idx) => {
                const isQuiz = a.assignment_type === 'quiz';
                const dlText = a.deadline ? `Hạn: ${new Date(a.deadline).toLocaleDateString('vi-VN')}` : 'Không hạn nộp';
                const card = document.createElement('div');
                card.className = 'roadmap-stage';
                card.innerHTML = `
                    <div class="stage-number">${idx + 1}</div>
                    <div class="stage-card">
                        <div class="stage-card-header-line">
                            <div class="stage-card-title">${escapeHtml(a.title)}</div>
                            <span class="roadmap-state-pill prog">${isQuiz ? `Trắc nghiệm (${a.question_count || 0} câu • ${a.duration_minutes || 45} phút)` : `Code (${a.test_cases_count || 0} test • ${Number(a.time_limit || 1.0).toFixed(1)} giây/test)`}</span>
                        </div>
                        <div class="stage-card-desc">Đã có <b>${a.submitted_count || 0}</b> học sinh nộp bài • ${dlText} • Bấm để xem điểm &amp; bài làm</div>
                    </div>
                `;
                card.addEventListener('click', () => openTeacherAssignmentFromFolder(a));
                grid.appendChild(card);
            });
            body.appendChild(grid);
        } catch (e) {
            body.innerHTML = `<div class="roadmap-placeholder" style="color:#ef4444;">Lỗi: ${e.message}</div>`;
        }
        return;
    }

    body.innerHTML = `<div class="roadmap-placeholder">Đang tải bài tập lớp...</div>`;
    try {
        const myClass = await apiGet('/api/classroom/student/my-class');
        if (!myClass.has_class || myClass.is_pending) {
            body.innerHTML = myClass.is_pending ? `
                <div class="roadmap-placeholder" style="cursor:pointer; padding: 24px; color:#fbbf24;" onclick="openClassroomModal()">
                    Yêu cầu tham gia lớp của bạn đang chờ Thầy/Cô duyệt. Nhấn vào đây để xem chi tiết →
                </div>
            ` : `
                <div class="roadmap-placeholder" style="cursor:pointer; padding: 24px; color:var(--accent-primary);" onclick="openClassroomModal()">
                    Bạn chưa tham gia lớp học nào. Nhấn vào đây để <b>nhập mã lớp do Thầy/Cô cung cấp</b> →
                </div>
            `;
            return;
        }

        const data = await apiGet('/api/classroom/student/assignments');
        const assignments = data.assignments || [];
        if (assignments.length === 0) {
            body.innerHTML = `<div class="roadmap-placeholder">Thầy cô chưa giao bài mới nào cho lớp <b>${escapeHtml(myClass.class.class_name)}</b>.</div>`;
            return;
        }

        body.innerHTML = '';
        assignments.forEach((a, idx) => {
            const isQuiz = a.assignment_type === 'quiz';
            const totalTests = a.total_tests || a.test_case_count || a.question_count || 1;
            const scoreVal = a.score ?? a.best_score ?? 0;
            const isAc = isQuiz ? !!a.has_submitted : (a.has_submitted && (a.status === 'AC' || a.is_ac || scoreVal >= totalTests));
            const isWa = a.has_submitted && !isAc;

            const statusBadge = isAc
                ? (isQuiz
                    ? `<span style="color:#10b981;font-weight:700;">✓ Đã nộp: ${escapeHtml(a.status || '')} (${scoreVal}/${totalTests} câu)</span>`
                    : `<span style="color:#10b981;font-weight:700;">✓ Đã nộp: ${scoreVal}/${totalTests} AC</span>`)
                : isWa
                ? `<span style="color:#f59e0b;font-weight:700;">Đã nộp: ${scoreVal}/${totalTests} (Chưa hoàn thành)</span>`
                : '<span style="color:var(--text-muted);">○ Chưa làm</span>';

            const card = document.createElement('div');
            card.className = `roadmap-stage ${isAc ? 'completed' : (isWa ? 'in-progress' : '')}`;
            card.innerHTML = `
                <div class="stage-number">${idx + 1}</div>
                <div class="stage-card">
                    <div class="stage-card-title">${escapeHtml(a.title)}</div>
                    <div class="stage-card-desc">
                        ${statusBadge} • ${isQuiz ? `${a.duration_minutes || 45} phút` : `${Number(a.time_limit || 1.0).toFixed(1)} giây/test • ${totalTests} test`} • ${a.deadline ? 'Hạn: ' + new Date(a.deadline).toLocaleDateString('vi-VN') : 'Không hạn nộp'}
                    </div>
                </div>
            `;
            card.addEventListener('click', () => {
                if (isQuiz) openStudentQuizExam(a.id, a.title);
                else openAssignmentProblem(a);
            });
            body.appendChild(card);
        });
    } catch (e) {
        body.innerHTML = `<div class="roadmap-placeholder" style="color:#ef4444;">Lỗi: ${e.message}</div>`;
    }
}

// ---- OPEN ASSIGNMENT PROBLEM IN EDITOR & PROBLEM PANEL ----

async function openAssignmentProblem(assignment) {
    if (typeof window.exitLabWorkspace === 'function') {
        window.exitLabWorkspace();
    }
    currentProblemId = 'assignment_' + assignment.id;
    currentStageId = null;
    currentAssignment = assignment;
    setAppRouteHash(`#assignment/${assignment.id}`);

    try {
        localStorage.setItem(getScopedStorageKey('hsg_last_stage_id'), '');
        localStorage.setItem(getScopedStorageKey('hsg_last_problem_id'), currentProblemId);
    } catch (e) {}

    closeModals();
    switchView('learn');
    configureEditorForTopic(null);
    setTabsMode('problem');

    const totalTests = assignment.total_tests || assignment.test_case_count || 1;
    const isAc = assignment.has_submitted && (assignment.status === 'AC' || assignment.is_ac || (assignment.score ?? 0) >= totalTests);

    const editorTitleText = document.getElementById('editor-title-text');
    if (editorTitleText) editorTitleText.innerText = `Bài tập lớp: ${assignment.title}`;

    const submitBtnEl = document.getElementById('submit-code');
    if (submitBtnEl) submitBtnEl.title = `Nộp bài chấm ${totalTests} test`;

    const deadlineText = assignment.deadline 
        ? `Hạn: ${new Date(assignment.deadline).toLocaleString('vi-VN')}` 
        : 'Không hạn nộp';

    const sampleTestsHtml = (assignment.sample_tests && assignment.sample_tests.length > 0)
        ? `
            <div style="margin-top: 16px; background: rgba(0,0,0,0.3); border: 1px solid var(--border-subtle); border-radius: 6px; padding: 12px;">
                <h4 style="margin: 0 0 8px; color: var(--accent-secondary); font-size: 0.9rem;">Ví dụ Test mẫu:</h4>
                ${assignment.sample_tests.map((tc, idx) => `
                    <div style="margin-bottom: 8px; font-size: 0.82rem;">
                        <b>Test ${idx + 1}:</b>
                        <div style="background:#0d1117; padding:6px; border-radius:4px; font-family:monospace; margin-top:2px;">
                            Input: ${escapeHtml(tc.input || '(trống)')}<br>
                            Expected: ${escapeHtml(tc.expected_output || '(trống)')}
                        </div>
                    </div>
                `).join('')}
            </div>
        `
        : '';

    document.getElementById('problem-content').innerHTML = `
        <div class="problem-meta" style="display:flex;gap:8px;margin-bottom:16px;align-items:center;flex-wrap:wrap;">
            <span class="difficulty-badge medium" style="font-size:0.8rem;padding:3px 10px;">
                Bài tập lớp học
            </span>
            <span style="color:var(--text-muted);font-size:0.8rem;">
                Giới hạn: ${assignment.time_limit || 1.0}s/test (${totalTests} test)
            </span>
            <span style="color:var(--text-muted);font-size:0.8rem;">
                ${deadlineText}
            </span>
            <span id="problem-ac-badge" class="problem-done-badge ${isAc ? '' : 'hidden'}">
                ✓ Đã hoàn thành
            </span>
        </div>
        <h2 style="margin-bottom: 12px; color: var(--text-primary); font-size: 1.3rem;">${escapeHtml(assignment.title)}</h2>
        <div class="assignment-desc-markdown">
            ${renderMarkdown(assignment.description)}
        </div>
        ${sampleTestsHtml}
    `;
    renderMath(document.getElementById('problem-content'));

    initTheoryQA(`Bài tập lớp: ${assignment.title}`, assignment.description || '');

    // Switch to problem tab
    hideWelcomeScreen();
    resetLeftPanelScroll('auto');
    document.getElementById('panel-tabs')?.classList.remove('hidden');
    document.getElementById('theory-content')?.classList.add('hidden');
    document.getElementById('theory-qa-content')?.classList.add('hidden');
    document.getElementById('problem-content')?.classList.remove('hidden');
    document.getElementById('ai-content')?.classList.add('hidden');

    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === 'problem');
    });

    // Load saved code
    const savedCode = getStoredProblemCode(currentProblemId) || localStorage.getItem('code_problem_' + currentProblemId);
    if (savedCode && savedCode.trim()) {
        editor.setValue(savedCode);
    } else {
        editor.setValue('# Viết code Python giải bài tập lớp học tại đây\nimport sys\ninput = sys.stdin.readline\n\n');
    }

    // Reset results and AI placeholder before restoring latest submission
    document.getElementById('results-content').innerHTML = `
        <div class="results-placeholder"><p>Nhấn <strong>Nộp bài</strong> để chấm ${totalTests} test &amp; nhận xét từ AI Mentor.</p></div>
    `;
    document.getElementById('ai-content').innerHTML = `
        <div class="ai-placeholder">
            <p>Nhận xét từ AI Mentor sẽ hiển thị ở đây sau khi em nộp bài.</p>
            <button type="button" class="btn-secondary" style="margin-top:12px;" onclick="switchTab('theory-qa')">Hỏi Thầy giáo AI gợi ý trước khi nộp</button>
        </div>
    `;

    const cachedResult = getStoredProblemResult(currentProblemId);
    if (cachedResult) {
        applyRestoredSubmissionToUI(currentProblemId, cachedResult);
    }

    if (authToken) {
        apiGet(`/api/classroom/student/assignment/${assignment.id}`).then(detail => {
            if (detail) {
                currentAssignment = detail;
                const sub = detail.last_submission;
                if (sub) {
                    const payload = {
                        score: sub.score,
                        total: sub.total_tests,
                        status: sub.status,
                        results: sub.results || [],
                        ai_feedback: sub.ai_feedback || '',
                        code: sub.code || '',
                    };
                    saveProblemResultToStorage(currentProblemId, payload);
                    applyRestoredSubmissionToUI(currentProblemId, payload);
                }
            }
        }).catch(() => {});
    }

    setTimeout(() => editor && editor.refresh(), 50);
    renderSidebar();
}

// ---- CLASSROOM MAIN CONTROLLER ----

async function openClassroomModal() {
    if (!currentUser) {
        openModal('modal-classroom-preview');
        return;
    }

    // Giáo Viên & Owner sử dụng giao diện Không gian Giáo viên toàn trang (KHÔNG NỔI)
    if (canAccessTeacherPortal(currentUser)) {
        closeModals();
        await openTeacherPortal();
        return;
    }

    // Học sinh sử dụng Không gian Lớp học toàn trang đồng bộ (KHÔNG NỔI)
    closeModals();
    await openStudentPortal();
}

// ============================================================================
// TEACHER PORTAL WORKSPACE (TOÀN TRANG — KHÔNG GIAO DIỆN NỔI)
// ============================================================================

let currentTeacherStudents = [];
let teacherPortalBindingsDone = false;
let teacherPortalState = {
    tab: 'overview',          // overview | students | assignments | leaderboard | live | settings
    subView: null,            // null | { type: 'student' | 'assignment' | 'submission', ... }
    assignmentFilter: 'all',  // all | code | quiz | active | expired
    assignmentSearch: ''
};

function getTeacherWorkspacePane() {
    return document.getElementById('teacher-workspace-body') || document.getElementById('teacher-tab-content');
}

function initTeacherPortalBindings() {
    if (teacherPortalBindingsDone) return;
    teacherPortalBindingsDone = true;

    document.querySelectorAll('#teacher-sidebar-nav .teacher-nav-item').forEach(btn => {
        btn.addEventListener('click', () => {
            if (btn.disabled) return;
            const targetTab = btn.dataset.teacherTab || 'overview';
            openTeacherPortalTab(targetTab);
        });
    });

    document.getElementById('tp-class-switcher')?.addEventListener('change', async (e) => {
        const nextId = parseInt(e.target.value, 10);
        if (Number.isNaN(nextId)) return;
        await selectTeacherClass(nextId, teacherPortalState.tab === 'classes' ? 'overview' : teacherPortalState.tab);
    });

    document.getElementById('tp-btn-quick-new-class')?.addEventListener('click', async () => {
        await openTeacherPortalTab('classes', false);
        const box = document.getElementById('tp-inline-create-class-panel');
        if (box) {
            box.classList.remove('hidden');
            document.getElementById('tp-new-class-name')?.focus();
        }
    });

    document.getElementById('tp-btn-copy-code')?.addEventListener('click', () => {
        if (!teacherClass || !teacherClass.class_code) return;
        navigator.clipboard.writeText(teacherClass.class_code);
        showToast(`Đã sao chép mã lớp: ${teacherClass.class_code}`);
    });

    document.getElementById('tp-btn-open-curriculum')?.addEventListener('click', () => {
        switchView('learn');
        showWelcomeScreen();
    });

    document.getElementById('tp-btn-logout')?.addEventListener('click', () => logout(true));
}

async function selectTeacherClass(classId, targetTab = null) {
    saveSelectedTeacherClassId(classId);
    const matched = teacherClasses.find(c => Number(c.id) === Number(classId));
    if (matched) {
        teacherClass = matched;
        updateTeacherSidebarUI(teacherClass, teacherClasses);
    } else {
        await refreshTeacherClassSummary();
    }
    const nextTab = targetTab || (teacherPortalState.tab === 'classes' ? 'overview' : teacherPortalState.tab) || 'overview';
    await openTeacherPortalTab(nextTab, false);
    refreshAllClassroomFolders();
}
window.selectTeacherClass = selectTeacherClass;

function setTeacherPortalSidebarActive(tabName) {
    document.querySelectorAll('#teacher-sidebar-nav .teacher-nav-item').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.teacherTab === tabName);
    });
}

function updateTeacherSidebarUI(cls, allClasses = teacherClasses) {
    const nameEl = document.getElementById('tp-sidebar-class-name');
    const metaEl = document.getElementById('tp-sidebar-class-meta');
    const codeBox = document.getElementById('tp-sidebar-code-box');
    const codeVal = document.getElementById('tp-sidebar-class-code');
    const modePill = document.getElementById('tp-sidebar-mode-pill');
    const modeDot = document.getElementById('tp-sidebar-mode-dot');
    const modeText = document.getElementById('tp-sidebar-mode-text');
    const switcherWrap = document.getElementById('tp-class-switcher-wrap');
    const switcherSel = document.getElementById('tp-class-switcher');
    const classesCountEl = document.getElementById('tp-nav-classes-count');
    const stCountEl = document.getElementById('tp-nav-students-count');
    const asgCountEl = document.getElementById('tp-nav-assignments-count');
    const exCountEl = document.getElementById('tp-nav-exams-count');

    const navItems = document.querySelectorAll('#teacher-sidebar-nav .teacher-nav-item');
    const list = Array.isArray(allClasses) ? allClasses : [];
    if (classesCountEl) classesCountEl.textContent = String(list.length);

    if (!cls) {
        if (switcherWrap) switcherWrap.classList.add('hidden');
        if (nameEl) nameEl.textContent = 'Chưa khởi tạo lớp học';
        if (metaEl) metaEl.textContent = `GV: ${currentUser ? currentUser.full_name : 'Thầy/Cô'}`;
        if (codeBox) codeBox.classList.add('hidden');
        if (modePill) modePill.classList.add('hidden');
        if (stCountEl) stCountEl.textContent = '0';
        if (asgCountEl) asgCountEl.textContent = '0';
        navItems.forEach(btn => {
            btn.disabled = btn.dataset.teacherTab !== 'classes' && btn.dataset.teacherTab !== 'overview';
        });
        return;
    }

    navItems.forEach(btn => { btn.disabled = false; });

    if (switcherWrap && switcherSel) {
        if (list.length > 0) {
            switcherWrap.classList.remove('hidden');
            switcherSel.innerHTML = list.map(c =>
                `<option value="${c.id}" ${Number(c.id) === Number(cls.id) ? 'selected' : ''}>${escapeHtml(c.class_name)} (${c.class_code})</option>`
            ).join('');
        } else {
            switcherWrap.classList.add('hidden');
        }
    }

    if (nameEl) nameEl.textContent = cls.class_name;
    if (metaEl) metaEl.textContent = `GV: ${currentUser ? currentUser.full_name : 'Thầy/Cô'} • Tạo ${new Date(cls.created_at).toLocaleDateString('vi-VN')}`;
    if (codeBox) codeBox.classList.remove('hidden');
    if (codeVal) codeVal.textContent = cls.class_code;
    if (modePill) modePill.classList.remove('hidden');
    const isClosed = cls.mode === 'closed';
    if (modeDot) modeDot.classList.toggle('is-closed', isClosed);
    if (modeText) modeText.textContent = isClosed ? 'Chế độ Đóng • Cần duyệt' : 'Chế độ Mở • Tự do';

    if (stCountEl) {
        stCountEl.innerHTML = cls.pending_count > 0
            ? `${cls.student_count}<span class="teacher-nav-pending-dot">+${cls.pending_count}</span>`
            : `${cls.student_count}`;
    }
    if (asgCountEl) {
        asgCountEl.textContent = `${cls.assignment_count}`;
    }
    if (exCountEl) {
        exCountEl.textContent = `${cls.exam_count || 0}`;
    }
}

async function openTeacherPortal(initialTab = null) {
    if (!canAccessTeacherPortal(currentUser)) {
        showWelcomeScreen();
        return;
    }

    initTeacherPortalBindings();
    closeModals();

    // Ẩn các view khác, bật #teacher-view toàn trang
    currentView = 'teacher';
    document.body.classList.remove('welcome-active');
    const main = document.getElementById('app-main');
    if (main) {
        main.classList.remove('welcome-active');
        main.style.display = 'none';
    }
    document.getElementById('roadmap-view')?.classList.add('hidden');
    document.getElementById('thpt-view')?.classList.add('hidden');
    document.getElementById('student-view')?.classList.add('hidden');
    document.getElementById('admin-view')?.classList.add('hidden');

    const teacherView = document.getElementById('teacher-view');
    if (teacherView) teacherView.classList.remove('hidden');
    if (typeof window.collapseEditorPanel === 'function') window.collapseEditorPanel();
    closeMobileSidebar();
    updateMobileBottomNavActive('classroom');

    // Cập nhật active trên header
    document.querySelectorAll('.nav-btn').forEach(btn => btn.classList.remove('active'));
    if (isTeacherOnly(currentUser)) {
        document.getElementById('nav-teacher')?.classList.add('active');
    } else {
        document.getElementById('btn-classroom')?.classList.add('active');
    }

    const validTabs = ['classes', 'overview', 'students', 'assignments', 'exams', 'leaderboard', 'live', 'settings'];
    if (initialTab && validTabs.includes(initialTab)) {
        teacherPortalState.tab = initialTab;
    }
    teacherPortalState.subView = null;
    setAppRouteHash(`#teacher/${teacherPortalState.tab}`);

    const pane = getTeacherWorkspacePane();
    if (pane) {
        pane.innerHTML = '<div style="text-align:center; padding: 60px 20px; color: var(--text-muted);">Đang tải không gian làm việc Giáo viên...</div>';
    }

    try {
        const cls = await refreshTeacherClassSummary();
        if (!cls) {
            setTeacherPortalSidebarActive('classes');
            renderTeacherCreateClassFullPage();
            stopTeacherClassroomLivePoll();
            return;
        }

        await openTeacherPortalTab(teacherPortalState.tab, false);
        startTeacherClassroomLivePoll();
    } catch (e) {
        if (pane) {
            pane.innerHTML = `<div class="tp-card" style="color: #fca5a5;">Lỗi tải dữ liệu lớp học: ${escapeHtml(e.message)}</div>`;
        }
    }
}
window.openTeacherPortal = openTeacherPortal;

async function openTeacherPortalTab(tabName, refreshSummary = true) {
    if (!teacherClass && tabName !== 'classes') {
        renderTeacherCreateClassFullPage();
        return;
    }
    teacherPortalState.tab = tabName;
    teacherPortalState.subView = null;
    setTeacherPortalSidebarActive(tabName);
    setAppRouteHash(`#teacher/${tabName}`);

    const teacherMain = document.getElementById('teacher-main');
    if (teacherMain) teacherMain.scrollTo({ top: 0, behavior: 'smooth' });

    if (refreshSummary) {
        await refreshTeacherClassSummary();
    }

    if (tabName === 'classes') {
        await loadTeacherClassesPane(false);
    } else if (!teacherClass) {
        renderTeacherCreateClassFullPage();
    } else if (tabName === 'overview') {
        await loadTeacherOverviewPane();
    } else if (tabName === 'students') {
        await loadTeacherStudentsPane();
    } else if (tabName === 'assignments') {
        await loadTeacherAssignmentsPane(teacherClass);
    } else if (tabName === 'exams') {
        if (typeof window.loadTeacherExamsPane === 'function') {
            await window.loadTeacherExamsPane();
        }
    } else if (tabName === 'leaderboard') {
        await loadTeacherLeaderboardPane();
    } else if (tabName === 'live') {
        await loadTeacherLivePane();
    } else if (tabName === 'settings') {
        loadTeacherSettingsPane(teacherClass);
    }
}
window.openTeacherPortalTab = openTeacherPortalTab;

async function loadTeacherClassesPane(openCreateByDefault = false) {
    const pane = getTeacherWorkspacePane();
    if (!pane) return;

    pane.innerHTML = '<div style="text-align:center; padding: 48px; color: var(--text-muted);">Đang tải danh sách lớp học của Thầy/Cô...</div>';
    await refreshTeacherClassSummary();

    if (!teacherClasses || teacherClasses.length === 0) {
        renderTeacherCreateClassFullPage();
        return;
    }

    const totalClasses = teacherClasses.length;
    const totalStudents = teacherClasses.reduce((acc, c) => acc + Number(c.student_count || 0), 0);
    const totalPending = teacherClasses.reduce((acc, c) => acc + Number(c.pending_count || 0), 0);
    const totalAssignments = teacherClasses.reduce((acc, c) => acc + Number(c.assignment_count || 0), 0);

    pane.innerHTML = `
        <div class="tp-page-header">
            <div>
                <div class="tp-page-kicker">Quản lý đa lớp học</div>
                <h1 class="tp-page-title">Danh Sách Lớp Học (${totalClasses})</h1>
                <p class="tp-page-sub">Tạo và chuyển đổi giữa nhiều lớp học độc lập (ví dụ: Đội tuyển HSG 10, 11, 12, lớp ôn THPT...).</p>
            </div>
            <div class="tp-header-actions">
                <button type="button" class="btn-primary" id="tp-btn-toggle-create-class" style="padding:9px 18px; font-weight:700;">
                    + Tạo Lớp Học Mới
                </button>
            </div>
        </div>

        <!-- 4 KPI tổng toàn bộ các lớp -->
        <div class="tp-kpi-grid">
            <div class="tp-kpi-card">
                <div class="tp-kpi-label">Tổng số lớp đang dạy</div>
                <div class="tp-kpi-value accent-sky">${totalClasses}</div>
                <div class="tp-kpi-foot">Mỗi lớp có mã mời &amp; bài tập riêng</div>
            </div>
            <div class="tp-kpi-card">
                <div class="tp-kpi-label">Tổng học sinh</div>
                <div class="tp-kpi-value">${totalStudents}</div>
                <div class="tp-kpi-foot">Học sinh chính thức trên toàn bộ các lớp</div>
            </div>
            <div class="tp-kpi-card">
                <div class="tp-kpi-label">Đang chờ phê duyệt</div>
                <div class="tp-kpi-value ${totalPending > 0 ? 'accent-amber' : ''}">${totalPending}</div>
                <div class="tp-kpi-foot">${totalPending > 0 ? 'Có yêu cầu cần duyệt vào lớp' : 'Không có yêu cầu tồn đọng'}</div>
            </div>
            <div class="tp-kpi-card">
                <div class="tp-kpi-label">Tổng bài tập &amp; đề thi</div>
                <div class="tp-kpi-value accent-emerald">${totalAssignments}</div>
                <div class="tp-kpi-foot">Bài code Python &amp; đề trắc nghiệm đã giao</div>
            </div>
        </div>

        <!-- FORM TẠO LỚP MỚI NỘI TUYẾN (KHÔNG MODAL NỔI) -->
        <div class="tp-create-class-panel ${openCreateByDefault ? '' : 'hidden'}" id="tp-inline-create-class-panel">
            <div class="tp-card-header" style="margin-bottom:14px;">
                <div>
                    <h3 class="tp-card-title" style="color:#7dd3fc;">Tạo Lớp Học Mới</h3>
                    <div class="tp-card-sub">Lớp mới sẽ được tạo độc lập và tự động chọn làm lớp làm việc hiện tại</div>
                </div>
                <button type="button" class="btn-secondary" id="tp-btn-close-create-class" style="padding:6px 12px; font-size:0.8rem;">Đóng</button>
            </div>
            <div style="display:grid; grid-template-columns: 1.5fr 1fr; gap:14px;">
                <div class="form-group" style="margin:0;">
                    <label style="font-weight:600; color:var(--text-secondary);">Tên lớp học *</label>
                    <input type="text" id="tp-new-class-name" placeholder="Ví dụ: Lớp 12A1 — Ôn TN THPT Quốc gia" style="font-weight:600;">
                </div>
                <div class="form-group" style="margin:0;">
                    <label style="font-weight:600; color:var(--text-secondary);">Mã lớp tùy chỉnh (bỏ trống để tự sinh)</label>
                    <input type="text" id="tp-new-class-code" placeholder="Ví dụ: TIN12A1" maxlength="10" style="font-family:'JetBrains Mono',monospace; letter-spacing:2px; text-transform:uppercase;">
                </div>
            </div>
            <div style="display:grid; grid-template-columns: 1fr 1fr; gap:12px; margin-top:14px;">
                <label style="display:flex; align-items:flex-start; gap:10px; cursor:pointer; padding:12px; border-radius:10px; background:rgba(8,17,31,0.75); border:1px solid rgba(245,158,11,0.35);">
                    <input type="radio" name="tp-new-class-mode" value="closed" checked style="margin-top:3px;">
                    <div>
                        <div style="font-weight:700; color:#fbbf24; font-size:0.9rem;">Chế độ Đóng (Cần duyệt — Khuyên dùng)</div>
                        <div style="font-size:0.78rem; color:var(--text-secondary); margin-top:2px;">Học sinh nhập mã sẽ đợi Thầy/Cô phê duyệt.</div>
                    </div>
                </label>
                <label style="display:flex; align-items:flex-start; gap:10px; cursor:pointer; padding:12px; border-radius:10px; background:rgba(8,17,31,0.75); border:1px solid rgba(56,189,248,0.28);">
                    <input type="radio" name="tp-new-class-mode" value="open" style="margin-top:3px;">
                    <div>
                        <div style="font-weight:700; color:#7dd3fc; font-size:0.9rem;">Chế độ Mở (Tự do tham gia)</div>
                        <div style="font-size:0.78rem; color:var(--text-secondary); margin-top:2px;">Học sinh nhập đúng mã sẽ vào lớp ngay lập tức.</div>
                    </div>
                </label>
            </div>
            <div style="display:flex; gap:10px; justify-content:flex-end; margin-top:16px;">
                <button type="button" class="btn-secondary" id="tp-btn-cancel-inline-class" style="padding:9px 18px;">Hủy</button>
                <button type="button" class="btn-primary" id="tp-btn-submit-inline-class" style="padding:9px 22px; font-weight:700;">Tạo Lớp Học</button>
            </div>
        </div>

        <!-- Bộ lọc & Tìm kiếm lớp -->
        <div class="tp-card" style="padding:14px 18px; display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap;">
            <div class="tp-filter-pills" id="tp-classes-mode-filters">
                <button type="button" class="tp-filter-pill active" data-cls-filter="all">Tất cả (${totalClasses})</button>
                <button type="button" class="tp-filter-pill" data-cls-filter="closed">Chế độ Đóng</button>
                <button type="button" class="tp-filter-pill" data-cls-filter="open">Chế độ Mở</button>
            </div>
            <input type="text" id="tp-classes-search" placeholder="Tìm theo tên lớp hoặc mã lớp..." style="width:240px; max-width:100%; padding:7px 12px; font-size:0.84rem; border-radius:8px; border:1px solid var(--border); background:#08111f; color:var(--text-primary);">
        </div>

        <!-- Lưới thẻ các lớp học -->
        <div class="tp-classes-grid" id="tp-classes-grid">
            ${teacherClasses.map(c => {
                const isActive = teacherClass && Number(c.id) === Number(teacherClass.id);
                const isClosed = c.mode === 'closed';
                return `
                    <div class="tp-class-card ${isActive ? 'is-active' : ''}" data-cls-mode="${isClosed ? 'closed' : 'open'}" data-cls-search="${escapeHtml((c.class_name + ' ' + c.class_code).toLowerCase())}">
                        <div class="tp-class-card-top">
                            <div>
                                <h3 class="tp-class-card-title">${escapeHtml(c.class_name)}</h3>
                                <div class="tp-class-card-date">Ngày tạo: ${new Date(c.created_at).toLocaleDateString('vi-VN')}</div>
                            </div>
                            <div class="tp-class-badges">
                                ${isActive ? '<span class="tp-badge-active">Đang chọn</span>' : ''}
                                <span class="${isClosed ? 'tp-badge-closed' : 'tp-badge-open'}">${isClosed ? 'Đóng' : 'Mở'}</span>
                            </div>
                        </div>

                        <div class="tp-class-card-code">
                            <div>
                                <div style="font-size:0.68rem; color:var(--text-muted); text-transform:uppercase; letter-spacing:0.06em;">Mã tham gia</div>
                                <div style="font-family:'JetBrains Mono',monospace; font-size:1.05rem; font-weight:800; color:#7dd3fc; letter-spacing:0.1em;">${c.class_code}</div>
                            </div>
                            <button type="button" class="teacher-copy-btn" onclick="navigator.clipboard.writeText('${c.class_code}'); showToast('Đã sao chép mã lớp: ${c.class_code}')">Sao chép</button>
                        </div>

                        <div class="tp-class-card-metrics">
                            <div class="tp-class-metric">
                                <div class="tp-class-metric-val">${c.student_count || 0}</div>
                                <div class="tp-class-metric-lbl">Học sinh</div>
                            </div>
                            <div class="tp-class-metric">
                                <div class="tp-class-metric-val" style="color:${(c.pending_count || 0) > 0 ? '#fbbf24' : '#cbd5e1'};">${c.pending_count || 0}</div>
                                <div class="tp-class-metric-lbl">Chờ duyệt</div>
                            </div>
                            <div class="tp-class-metric">
                                <div class="tp-class-metric-val" style="color:#34d399;">${c.assignment_count || 0}</div>
                                <div class="tp-class-metric-lbl">Bài tập</div>
                            </div>
                        </div>

                        <div class="tp-class-card-actions">
                            <button type="button" class="btn-primary" style="flex:1; padding:8px 12px; font-size:0.82rem; font-weight:700;" onclick="selectTeacherClass(${c.id}, 'overview')">
                                ${isActive ? 'Mở tổng quan lớp' : 'Vào quản lý lớp'}
                            </button>
                            <button type="button" class="btn-secondary" style="padding:8px 10px; font-size:0.8rem;" onclick="selectTeacherClass(${c.id}, 'students')">Học sinh</button>
                            <button type="button" class="btn-secondary" style="padding:8px 10px; font-size:0.8rem;" onclick="selectTeacherClass(${c.id}, 'assignments')">Giao bài</button>
                            <button type="button" class="btn-secondary" style="padding:8px 10px; font-size:0.8rem;" onclick="selectTeacherClass(${c.id}, 'settings')">Cài đặt</button>
                        </div>
                    </div>
                `;
            }).join('')}
        </div>
    `;

    // Wire form tạo lớp mới nội tuyến
    const createBox = document.getElementById('tp-inline-create-class-panel');
    document.getElementById('tp-btn-toggle-create-class')?.addEventListener('click', () => {
        createBox?.classList.toggle('hidden');
        if (!createBox?.classList.contains('hidden')) {
            document.getElementById('tp-new-class-name')?.focus();
        }
    });
    const closeCreate = () => createBox?.classList.add('hidden');
    document.getElementById('tp-btn-close-create-class')?.addEventListener('click', closeCreate);
    document.getElementById('tp-btn-cancel-inline-class')?.addEventListener('click', closeCreate);

    document.getElementById('tp-btn-submit-inline-class')?.addEventListener('click', async () => {
        const className = (document.getElementById('tp-new-class-name')?.value || '').trim();
        const classCode = (document.getElementById('tp-new-class-code')?.value || '').trim();
        const modeRadio = document.querySelector('input[name="tp-new-class-mode"]:checked');
        const mode = modeRadio ? modeRadio.value : 'closed';

        if (!className) {
            showToast('Vui lòng nhập tên lớp học.');
            document.getElementById('tp-new-class-name')?.focus();
            return;
        }
        const btn = document.getElementById('tp-btn-submit-inline-class');
        btn.disabled = true;
        btn.textContent = 'Đang tạo lớp...';
        try {
            const payload = { class_name: className, mode };
            if (classCode) payload.class_code = classCode;
            const res = await apiPost('/api/classroom/teacher/class', payload);
            if (res && res.class && res.class.id) {
                saveSelectedTeacherClassId(res.class.id);
            }
            showToast(res.message || `Đã tạo lớp "${className}" thành công!`);
            await loadTeacherClassesPane(false);
            refreshAllClassroomFolders();
        } catch (e) {
            showToast('Lỗi tạo lớp: ' + e.message);
            btn.disabled = false;
            btn.textContent = 'Tạo Lớp Học';
        }
    });

    // Lọc & tìm kiếm danh sách lớp
    let activeClsFilter = 'all';
    const applyClsFilter = () => {
        const q = (document.getElementById('tp-classes-search')?.value || '').trim().toLowerCase();
        document.querySelectorAll('#tp-classes-grid .tp-class-card').forEach(card => {
            const modeVal = card.dataset.clsMode || 'open';
            const hay = card.dataset.clsSearch || '';
            let ok = true;
            if (activeClsFilter === 'closed') ok = modeVal === 'closed';
            else if (activeClsFilter === 'open') ok = modeVal === 'open';
            if (ok && q) ok = hay.includes(q);
            card.style.display = ok ? '' : 'none';
        });
    };
    document.querySelectorAll('#tp-classes-mode-filters .tp-filter-pill').forEach(pill => {
        pill.addEventListener('click', () => {
            document.querySelectorAll('#tp-classes-mode-filters .tp-filter-pill').forEach(p => p.classList.remove('active'));
            pill.classList.add('active');
            activeClsFilter = pill.dataset.clsFilter || 'all';
            applyClsFilter();
        });
    });
    document.getElementById('tp-classes-search')?.addEventListener('input', applyClsFilter);
}

function renderTeacherCreateClassFullPage() {
    const pane = getTeacherWorkspacePane();
    if (!pane) return;

    pane.innerHTML = `
        <div class="tp-page-header">
            <div>
                <div class="tp-page-kicker">Khởi tạo không gian giảng dạy</div>
                <h1 class="tp-page-title">Tạo Lớp Học Chính Thức</h1>
                <p class="tp-page-sub">Mỗi tài khoản Giáo viên quản lý một không gian lớp học độc lập với mã mời, chấm bài tự động và theo dõi tiến độ từng học sinh.</p>
            </div>
        </div>

        <div class="tp-onboarding-grid">
            <div class="tp-onboarding-hero">
                <div>
                    <h2 style="margin:0 0 8px; font-size:1.25rem; color:#f8fafc;">Quy trình vận hành lớp học trong 3 bước</h2>
                    <p style="margin:0; font-size:0.9rem; color:var(--text-secondary); line-height:1.6;">
                        Toàn bộ công cụ quản lý lớp, giao bài lập trình Python, bóc tách đề trắc nghiệm từ file Word và theo dõi bảng điểm đều nằm trọn trong giao diện làm việc này.
                    </p>
                </div>
                <div class="tp-onboarding-steps">
                    <div class="tp-onboarding-step">
                        <span class="tp-step-num">1</span>
                        <div>
                            <div style="font-weight:700; color:#f8fafc; margin-bottom:2px;">Khởi tạo tên lớp &amp; mã tham gia</div>
                            <div style="font-size:0.84rem; color:var(--text-secondary); line-height:1.5;">Chọn chế độ <b>Đóng</b> (phê duyệt từng học sinh) hoặc <b>Mở</b> (vào lớp ngay bằng mã).</div>
                        </div>
                    </div>
                    <div class="tp-onboarding-step">
                        <span class="tp-step-num">2</span>
                        <div>
                            <div style="font-weight:700; color:#f8fafc; margin-bottom:2px;">Giao bài Code Python &amp; Đề Trắc Nghiệm</div>
                            <div style="font-size:0.84rem; color:var(--text-secondary); line-height:1.5;">Tự tạo bộ test case chấm tự động hoặc tải trực tiếp đề trắc nghiệm <code>.docx</code> để hệ thống bóc tách câu hỏi và đáp án.</div>
                        </div>
                    </div>
                    <div class="tp-onboarding-step">
                        <span class="tp-step-num">3</span>
                        <div>
                            <div style="font-weight:700; color:#f8fafc; margin-bottom:2px;">Theo dõi tiến độ &amp; chấm điểm trực tuyến</div>
                            <div style="font-size:0.84rem; color:var(--text-secondary); line-height:1.5;">Xem mã nguồn từng lượt nộp, đọc nhận xét tối ưu của AI Mentor, xem bảng xếp hạng lớp và xuất danh sách CSV.</div>
                        </div>
                    </div>
                </div>
            </div>

            <div class="tp-card">
                <div class="tp-card-header" style="margin-bottom:14px;">
                    <div>
                        <h3 class="tp-card-title">Thông tin lớp học mới</h3>
                        <div class="tp-card-sub">Điền các thông tin bên dưới để kích hoạt lớp học</div>
                    </div>
                </div>

                <div class="form-group">
                    <label style="font-weight: 600; color: var(--text-secondary);">Tên lớp học *</label>
                    <input type="text" id="new-class-name" placeholder="Ví dụ: Đội Tuyển HSG Tin Học 12A" style="font-weight: 600;">
                </div>

                <div class="form-group" style="margin-top: 14px;">
                    <label style="font-weight: 600; color: var(--text-secondary); margin-bottom: 8px; display: block;">Chế độ tham gia lớp *</label>
                    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
                        <label id="label-mode-open" style="cursor: pointer; border: 1px solid var(--border); background: var(--bg-tertiary); border-radius: 10px; padding: 12px; display: block; transition: all 0.15s;">
                            <input type="radio" name="create-class-mode" value="open" style="display:none;">
                            <div style="font-weight: 700; color: #7dd3fc; font-size: 0.92rem; margin-bottom: 4px;">Chế độ Mở</div>
                            <div style="font-size: 0.78rem; color: var(--text-secondary); line-height: 1.45;">Học sinh nhập mã sẽ vào lớp ngay, không cần duyệt.</div>
                        </label>
                        <label id="label-mode-closed" style="cursor: pointer; border: 2px solid #d97706; background: rgba(245, 158, 11, 0.14); border-radius: 10px; padding: 12px; display: block; transition: all 0.15s;">
                            <input type="radio" name="create-class-mode" value="closed" checked style="display:none;">
                            <div style="font-weight: 700; color: #fbbf24; font-size: 0.92rem; margin-bottom: 4px;">Chế độ Đóng (Khuyên dùng)</div>
                            <div style="font-size: 0.78rem; color: var(--text-secondary); line-height: 1.45;">Học sinh cần giáo viên phê duyệt mới được vào lớp.</div>
                        </label>
                    </div>
                </div>

                <div class="form-group" style="margin-top: 14px;">
                    <label style="font-weight: 600; color: var(--text-secondary);">Mã lớp tùy chỉnh (bỏ trống để tự sinh mã)</label>
                    <input type="text" id="new-class-code" placeholder="Ví dụ: TIN12A, HSG839" maxlength="10" style="font-family: 'JetBrains Mono', monospace; letter-spacing: 2px; text-transform: uppercase;">
                </div>

                <button type="button" class="btn-primary" id="btn-create-class" style="margin-top: 20px; width: 100%; padding: 12px; font-weight: 700;">
                    Khởi Tạo Lớp Học Ngay
                </button>
            </div>
        </div>
    `;

    const optOpen = document.getElementById('label-mode-open');
    const optClosed = document.getElementById('label-mode-closed');
    if (optOpen && optClosed) {
        optOpen.addEventListener('click', () => {
            optOpen.querySelector('input').checked = true;
            optOpen.style.border = '2px solid #38bdf8';
            optOpen.style.background = 'rgba(56, 189, 248, 0.14)';
            optClosed.style.border = '1px solid var(--border)';
            optClosed.style.background = 'var(--bg-tertiary)';
        });
        optClosed.addEventListener('click', () => {
            optClosed.querySelector('input').checked = true;
            optClosed.style.border = '2px solid #d97706';
            optClosed.style.background = 'rgba(245, 158, 11, 0.14)';
            optOpen.style.border = '1px solid var(--border)';
            optOpen.style.background = 'var(--bg-tertiary)';
        });
    }
    document.getElementById('btn-create-class')?.addEventListener('click', handleCreateClass);
}

async function loadTeacherOverviewPane() {
    const pane = getTeacherWorkspacePane();
    if (!pane || !teacherClass) return;

    pane.innerHTML = '<div style="text-align:center; padding: 50px; color: var(--text-muted);">Đang tổng hợp số liệu lớp học...</div>';

    try {
        const [resSt, resPending, resAsg, resLb, resFeed] = await Promise.all([
            apiGet(teacherApiUrl('/api/classroom/teacher/students')),
            apiGet(teacherApiUrl('/api/classroom/teacher/pending-students')),
            apiGet(teacherApiUrl('/api/classroom/teacher/assignments')),
            apiGet(teacherApiUrl('/api/classroom/teacher/leaderboard')),
            apiGet(teacherApiUrl('/api/classroom/teacher/live-feed'))
        ]);

        const students = resSt.students || [];
        const pending = resPending.pending_students || [];
        const assignments = resAsg.assignments || [];
        const leaderboard = resLb.leaderboard || [];
        const feed = (resFeed.feed || []).slice(0, 6);

        currentTeacherStudents = students;
        const totalStudents = students.length;
        const codeCount = assignments.filter(a => (a.assignment_type || 'code') !== 'quiz').length;
        const quizCount = assignments.filter(a => a.assignment_type === 'quiz').length;
        const totalSubmissions = students.reduce((acc, s) => acc + Number(s.total_submissions ?? s.submissions_count ?? 0), 0);
        const avgDone = totalStudents > 0
            ? (students.reduce((acc, s) => acc + Number(s.completed_count ?? s.ac_count ?? 0), 0) / totalStudents)
            : 0;
        const avgPct = Math.round((avgDone / 24) * 100);

        // Phân nhóm tiến độ 24 bài HSG
        let tierHigh = 0, tierMid = 0, tierLow = 0, tierZero = 0;
        students.forEach(s => {
            const c = Number(s.completed_count ?? s.ac_count ?? 0);
            const p = (c / 24) * 100;
            if (p >= 75) tierHigh++;
            else if (p >= 40) tierMid++;
            else if (c > 0) tierLow++;
            else tierZero++;
        });
        const pctOf = (n) => totalStudents > 0 ? Math.round((n / totalStudents) * 100) : 0;

        const pendingBlock = pending.length > 0 ? `
            <div class="tp-card" style="border-color: rgba(245, 158, 11, 0.45); background: rgba(245, 158, 11, 0.06);">
                <div class="tp-card-header">
                    <div>
                        <h3 class="tp-card-title" style="color:#fbbf24;">Yêu cầu chờ duyệt vào lớp (${pending.length})</h3>
                        <div class="tp-card-sub">Lớp đang ở chế độ Đóng — phê duyệt nhanh ngay tại đây</div>
                    </div>
                    <div style="display:flex; gap:8px; flex-wrap:wrap;">
                        <button type="button" class="btn-primary" style="padding:7px 14px; font-size:0.82rem; background:#059669; border-color:#10b981;" onclick="handleApproveAllStudents()">
                            Duyệt tất cả (${pending.length})
                        </button>
                        <button type="button" class="tp-link-btn" onclick="openTeacherPortalTab('students')">Xem danh sách</button>
                    </div>
                </div>
                <div style="display:flex; flex-direction:column; gap:8px;">
                    ${pending.slice(0, 4).map(st => `
                        <div style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; padding:10px 14px; border-radius:10px; background:rgba(8,17,31,0.75); border:1px solid rgba(245,158,11,0.25);">
                            <div>
                                <div style="font-weight:700; color:#f8fafc;">${escapeHtml(st.full_name)}</div>
                                <div style="font-size:0.8rem; color:var(--text-muted);">${escapeHtml(st.email)} • ${new Date(st.joined_at).toLocaleString('vi-VN')}</div>
                            </div>
                            <div style="display:flex; gap:8px;">
                                <button type="button" class="btn-primary" style="padding:6px 14px; font-size:0.8rem; background:#15803d; border:none;" onclick="handleApproveStudent(${st.id}, '${escapeHtml(st.full_name)}')">Duyệt</button>
                                <button type="button" class="btn-danger" style="padding:6px 14px; font-size:0.8rem;" onclick="handleRejectStudent(${st.id}, '${escapeHtml(st.full_name)}')">Từ chối</button>
                            </div>
                        </div>
                    `).join('')}
                </div>
            </div>
        ` : '';

        pane.innerHTML = `
            <div class="tp-page-header">
                <div>
                    <div class="tp-page-kicker">Tổng quan lớp học</div>
                    <h1 class="tp-page-title">${escapeHtml(teacherClass.class_name)}</h1>
                    <p class="tp-page-sub">
                        Mã lớp: <strong style="color:#7dd3fc; font-family:'JetBrains Mono',monospace;">${teacherClass.class_code}</strong>
                        • Chế độ: <strong>${teacherClass.mode === 'closed' ? 'Đóng (Cần duyệt)' : 'Mở (Tự do)'}</strong>
                        • Giáo viên phụ trách: <strong>${escapeHtml(currentUser ? currentUser.full_name : 'Thầy/Cô')}</strong>
                    </p>
                </div>
                <div class="tp-header-actions">
                    <button type="button" class="btn-secondary" id="tp-quick-create-quiz" style="padding:9px 16px; border-color:rgba(56,189,248,0.4); color:#7dd3fc;">
                        Tạo đề trắc nghiệm
                    </button>
                    <button type="button" class="btn-primary" id="tp-quick-create-code" style="padding:9px 18px;">
                        Giao bài lập trình
                    </button>
                </div>
            </div>

            <!-- 4 KPI CARDS -->
            <div class="tp-kpi-grid">
                <div class="tp-kpi-card">
                    <div class="tp-kpi-label">Sĩ số chính thức</div>
                    <div class="tp-kpi-value accent-sky">${totalStudents}</div>
                    <div class="tp-kpi-foot">${totalStudents - tierZero} học sinh đã bắt đầu làm bài</div>
                </div>
                <div class="tp-kpi-card">
                    <div class="tp-kpi-label">Chờ phê duyệt</div>
                    <div class="tp-kpi-value ${pending.length > 0 ? 'accent-amber' : ''}">${pending.length}</div>
                    <div class="tp-kpi-foot">${pending.length > 0 ? 'Cần giáo viên xác nhận vào lớp' : 'Không có yêu cầu tồn đọng'}</div>
                </div>
                <div class="tp-kpi-card">
                    <div class="tp-kpi-label">Bài tập &amp; Đề thi</div>
                    <div class="tp-kpi-value">${assignments.length}</div>
                    <div class="tp-kpi-foot">${codeCount} bài Python • ${quizCount} đề trắc nghiệm</div>
                </div>
                <div class="tp-kpi-card">
                    <div class="tp-kpi-label">Tiến độ HSG trung bình</div>
                    <div class="tp-kpi-value accent-emerald">${avgPct}%</div>
                    <div class="tp-kpi-foot">TB ${avgDone.toFixed(1)}/24 bài • ${totalSubmissions} lượt nộp</div>
                </div>
            </div>

            ${pendingBlock}

            <div class="tp-grid-2">
                <!-- Cột trái: Phân bổ tiến độ + Bài tập gần đây -->
                <div style="display:flex; flex-direction:column; gap:20px;">
                    <div class="tp-card">
                        <div class="tp-card-header">
                            <div>
                                <h3 class="tp-card-title">Phân bổ tiến độ lộ trình HSG (24 bài)</h3>
                                <div class="tp-card-sub">Đánh giá nhanh mặt bằng hoàn thành bài tập trong lớp</div>
                            </div>
                            <button type="button" class="tp-link-btn" onclick="openTeacherPortalTab('students')">Chi tiết học sinh</button>
                        </div>
                        ${totalStudents === 0 ? `
                            <p style="margin:0; color:var(--text-muted); font-size:0.88rem;">Chưa có học sinh trong lớp. Hãy chia sẻ mã lớp <b>${teacherClass.class_code}</b> để bắt đầu theo dõi.</p>
                        ` : `
                            <div class="tp-progress-bars">
                                <div class="tp-bar-row">
                                    <div class="tp-bar-head"><span>Xuất sắc (từ 75% trở lên)</span><strong>${tierHigh} HS (${pctOf(tierHigh)}%)</strong></div>
                                    <div class="tp-bar-track"><div class="tp-bar-fill tier-high" style="width:${pctOf(tierHigh)}%;"></div></div>
                                </div>
                                <div class="tp-bar-row">
                                    <div class="tp-bar-head"><span>Khá (40% – 74%)</span><strong>${tierMid} HS (${pctOf(tierMid)}%)</strong></div>
                                    <div class="tp-bar-track"><div class="tp-bar-fill tier-mid" style="width:${pctOf(tierMid)}%;"></div></div>
                                </div>
                                <div class="tp-bar-row">
                                    <div class="tp-bar-head"><span>Đang khởi động (1% – 39%)</span><strong>${tierLow} HS (${pctOf(tierLow)}%)</strong></div>
                                    <div class="tp-bar-track"><div class="tp-bar-fill tier-low" style="width:${pctOf(tierLow)}%;"></div></div>
                                </div>
                                <div class="tp-bar-row">
                                    <div class="tp-bar-head"><span>Chưa nộp bài nào (0%)</span><strong>${tierZero} HS (${pctOf(tierZero)}%)</strong></div>
                                    <div class="tp-bar-track"><div class="tp-bar-fill" style="width:${pctOf(tierZero)}%; background:#475569;"></div></div>
                                </div>
                            </div>
                        `}
                    </div>

                    <div class="tp-card">
                        <div class="tp-card-header">
                            <div>
                                <h3 class="tp-card-title">Bài tập &amp; Đề thi gần đây</h3>
                                <div class="tp-card-sub">Theo dõi tỉ lệ nộp bài theo từng đề đã giao</div>
                            </div>
                            <button type="button" class="tp-link-btn" onclick="openTeacherPortalTab('assignments')">Quản lý tất cả</button>
                        </div>
                        ${assignments.length === 0 ? `
                            <p style="margin:0; color:var(--text-muted); font-size:0.88rem;">Chưa có bài tập nào được giao cho lớp.</p>
                        ` : `
                            <div style="display:flex; flex-direction:column; gap:10px;">
                                ${assignments.slice(0, 5).map(a => {
                                    const isQuiz = a.assignment_type === 'quiz';
                                    const subCount = Number(a.submitted_count || 0);
                                    const ratio = totalStudents > 0 ? `${subCount}/${totalStudents} HS` : `${subCount} HS`;
                                    return `
                                        <div style="display:flex; justify-content:space-between; align-items:center; gap:12px; padding:11px 14px; border-radius:10px; background:rgba(8,17,31,0.65); border:1px solid rgba(148,163,184,0.14); flex-wrap:wrap;">
                                            <div style="min-width:0;">
                                                <div style="font-weight:700; color:#f8fafc; font-size:0.92rem;">${escapeHtml(a.title)}</div>
                                                <div style="font-size:0.78rem; color:var(--text-muted); margin-top:2px;">
                                                    ${isQuiz ? `Trắc nghiệm • ${a.question_count || 0} câu` : `Lập trình Python • ${a.test_cases_count || 0} test`}
                                                    • Đã nộp: <strong style="color:#34d399;">${ratio}</strong>
                                                </div>
                                            </div>
                                            <button type="button" class="btn-secondary" style="padding:6px 12px; font-size:0.8rem;" onclick="viewAssignmentSubmissions(${a.id}, '${escapeHtml(a.title)}', '${a.assignment_type || 'code'}')">
                                                Xem điểm
                                            </button>
                                        </div>
                                    `;
                                }).join('')}
                            </div>
                        `}
                    </div>
                </div>

                <!-- Cột phải: Top 5 dẫn đầu + Hoạt động nộp bài mới nhất -->
                <div style="display:flex; flex-direction:column; gap:20px;">
                    <div class="tp-card">
                        <div class="tp-card-header">
                            <div>
                                <h3 class="tp-card-title">Top học sinh dẫn đầu</h3>
                                <div class="tp-card-sub">Xếp hạng theo tiến độ HSG &amp; điểm bài lớp</div>
                            </div>
                            <button type="button" class="tp-link-btn" onclick="openTeacherPortalTab('leaderboard')">Bảng xếp hạng</button>
                        </div>
                        ${leaderboard.length === 0 ? `
                            <p style="margin:0; color:var(--text-muted); font-size:0.88rem;">Chưa có dữ liệu xếp hạng.</p>
                        ` : `
                            <div style="display:flex; flex-direction:column; gap:8px;">
                                ${leaderboard.slice(0, 5).map(r => `
                                    <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; padding:9px 12px; border-radius:10px; background:rgba(8,17,31,0.65); border:1px solid rgba(148,163,184,0.14);">
                                        <div style="display:flex; align-items:center; gap:10px; min-width:0;">
                                            <span class="rank-badge-num ${r.rank === 1 ? 'gold' : r.rank === 2 ? 'silver' : r.rank === 3 ? 'bronze' : ''}">#${r.rank}</span>
                                            <div style="min-width:0;">
                                                <div style="font-weight:700; font-size:0.88rem; color:#f8fafc; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(r.full_name)}</div>
                                                <div style="font-size:0.76rem; color:var(--text-muted);">${r.hsg_completed_count}/24 HSG • TB ${Number(r.avg_score || 0).toFixed(1)}đ</div>
                                            </div>
                                        </div>
                                        <button type="button" class="btn-ctrl btn-ctrl-view" onclick="viewStudentDetail(${r.id}, '${escapeHtml(r.full_name)}', '${escapeHtml(r.email)}')">Hồ sơ</button>
                                    </div>
                                `).join('')}
                            </div>
                        `}
                    </div>

                    <div class="tp-card">
                        <div class="tp-card-header">
                            <div>
                                <h3 class="tp-card-title">Hoạt động nộp bài mới nhất</h3>
                                <div class="tp-card-sub">Cập nhật theo thời gian thực</div>
                            </div>
                            <button type="button" class="tp-link-btn" onclick="openTeacherPortalTab('live')">Xem trực tiếp</button>
                        </div>
                        ${feed.length === 0 ? `
                            <p style="margin:0; color:var(--text-muted); font-size:0.88rem;">Chưa có lượt nộp bài nào gần đây.</p>
                        ` : `
                            <div style="display:flex; flex-direction:column; gap:8px;">
                                ${feed.map(item => {
                                    const studentLabel = item.student_name || 'Học sinh';
                                    const problemLabel = item.problem_title || item.problem_id || 'Bài tập';
                                    const key = registerSubmissionForViewer({
                                        studentName: studentLabel,
                                        title: problemLabel,
                                        code: item.code || '',
                                        score: item.score,
                                        totalTests: item.total_tests,
                                        status: item.status,
                                        aiFeedback: item.ai_feedback || '',
                                        submittedAt: item.submitted_at,
                                        resultsJson: item.results_json || null,
                                    });
                                    return `
                                        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; padding:9px 12px; border-radius:10px; background:rgba(8,17,31,0.65); border:1px solid rgba(148,163,184,0.14);">
                                            <div style="min-width:0;">
                                                <div style="font-size:0.85rem; color:#f8fafc;"><strong>${escapeHtml(studentLabel)}</strong> — ${escapeHtml(problemLabel)}</div>
                                                <div style="font-size:0.75rem; color:var(--text-muted); margin-top:2px;">
                                                    <span style="color:${item.status === 'AC' ? '#34d399' : '#f87171'}; font-weight:700;">${item.status}</span>
                                                    (${item.score}/${item.total_tests}) • ${new Date(item.submitted_at).toLocaleTimeString('vi-VN')}
                                                </div>
                                            </div>
                                            <button type="button" class="btn-secondary" style="padding:5px 10px; font-size:0.76rem; white-space:nowrap;" onclick="openSubmissionViewer('${key}')">Xem bài</button>
                                        </div>
                                    `;
                                }).join('')}
                            </div>
                        `}
                    </div>
                </div>
            </div>
        `;

        document.getElementById('tp-quick-create-code')?.addEventListener('click', async () => {
            await openTeacherPortalTab('assignments', false);
            document.getElementById('box-create-assignment')?.classList.remove('hidden');
            document.getElementById('box-create-quiz')?.classList.add('hidden');
        });
        document.getElementById('tp-quick-create-quiz')?.addEventListener('click', async () => {
            await openTeacherPortalTab('assignments', false);
            document.getElementById('box-create-quiz')?.classList.remove('hidden');
            document.getElementById('box-create-assignment')?.classList.add('hidden');
        });
    } catch (e) {
        pane.innerHTML = `<div class="tp-card" style="color: #fca5a5;">Lỗi tải tổng quan lớp học: ${escapeHtml(e.message)}</div>`;
    }
}

function getAvatarGradient(name) {
    const gradients = [
        'linear-gradient(135deg, #0284c7, #06b6d4)',
        'linear-gradient(135deg, #0ea5e9, #38bdf8)',
        'linear-gradient(135deg, #10b981, #059669)',
        'linear-gradient(135deg, #d97706, #f59e0b)',
        'linear-gradient(135deg, #0284c7, #10b981)',
        'linear-gradient(135deg, #0369a1, #0ea5e9)'
    ];
    let hash = 0;
    const str = name || 'Student';
    for (let i = 0; i < str.length; i++) {
        hash = str.charCodeAt(i) + ((hash << 5) - hash);
    }
    const idx = Math.abs(hash) % gradients.length;
    return gradients[idx];
}

function getInitials(name) {
    if (!name) return 'HS';
    const parts = name.trim().split(/\s+/);
    if (parts.length === 1) return parts[0].substring(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function exportStudentsToCSV(students, className) {
    if (!students || students.length === 0) {
        showToast('Không có học sinh để xuất danh sách!');
        return;
    }
    const header = ['STT', 'Ho Va Ten', 'Email', 'Ngay Tham Gia', 'Tien Do HSG (So Bai)', 'Phan Tram', 'So Luot Nop'];
    const rows = students.map((st, i) => {
        const percent = Math.min(100, Math.round((st.completed_count / 24) * 100));
        return [
            i + 1,
            `"${(st.full_name || '').replace(/"/g, '""')}"`,
            `"${(st.email || '').replace(/"/g, '""')}"`,
            `"${new Date(st.joined_at).toLocaleDateString('vi-VN')}"`,
            `${st.completed_count}/24`,
            `${percent}%`,
            st.total_submissions || 0
        ];
    });

    const csvContent = '\uFEFF' + [header.join(','), ...rows.map(r => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Danh_Sach_Lop_${(className || 'HSG').replace(/[^a-zA-Z0-9]/g, '_')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Đã tải xuống file danh sách học sinh (CSV)');
}

async function refreshTeacherClassSummary() {
    try {
        const res = await apiGet('/api/classroom/teacher/classes');
        const list = (res && Array.isArray(res.classes)) ? res.classes : [];
        teacherClasses = list;

        if (list.length === 0) {
            teacherClass = null;
            saveSelectedTeacherClassId(null);
            updateTeacherSidebarUI(null, []);
            return null;
        }

        const preferredId = selectedTeacherClassId || getSavedTeacherClassId();
        let active = preferredId ? list.find(c => Number(c.id) === Number(preferredId)) : null;
        if (!active) active = list[0];

        teacherClass = active;
        saveSelectedTeacherClassId(active.id);
        updateTeacherSidebarUI(active, list);
        return active;
    } catch (e) {
        return null;
    }
}

async function renderTeacherClassroom(body) {
    // Tương thích ngược nếu có nơi gọi trực tiếp
    await openTeacherPortal();
}

async function handleCreateClass() {
    const className = document.getElementById('new-class-name').value.trim();
    const classCode = document.getElementById('new-class-code').value.trim();
    const modeRadio = document.querySelector('input[name="create-class-mode"]:checked');
    const mode = modeRadio ? modeRadio.value : 'closed';

    if (!className) {
        alert("Vui lòng nhập tên lớp học.");
        return;
    }

    try {
        const payload = { class_name: className, mode: mode };
        if (classCode) payload.class_code = classCode;
        const res = await apiPost('/api/classroom/teacher/class', payload);
        if (res && res.class && res.class.id) {
            saveSelectedTeacherClassId(res.class.id);
        }
        showToast(res.message || 'Tạo lớp học thành công!');
        await openTeacherPortal('overview');
        refreshAllClassroomFolders();
    } catch (e) {
        alert("Lỗi tạo lớp học: " + e.message);
    }
}

async function loadTeacherStudentsPane(silent = false) {
    const pane = getTeacherWorkspacePane();
    if (!pane) return;
    if (!silent) {
        pane.innerHTML = '<div style="text-align:center; padding: 40px; color: var(--text-muted);">Đang tải danh sách học sinh &amp; tiến độ...</div>';
    }
    try {
        const [resSt, resPending] = await Promise.all([
            apiGet(teacherApiUrl('/api/classroom/teacher/students')),
            apiGet(teacherApiUrl('/api/classroom/teacher/pending-students'))
        ]);
        currentTeacherStudents = resSt.students || [];
        const pendingStudents = resPending.pending_students || [];
        teacherLiveLastSignature = JSON.stringify({
            s: currentTeacherStudents.map(x => [x.id, x.completed_count, x.total_submissions]),
            p: pendingStudents.map(x => x.id)
        });

        const pageHeaderHtml = `
            <div class="tp-page-header">
                <div>
                    <div class="tp-page-kicker">Quản lý thành viên</div>
                    <h1 class="tp-page-title">Danh Sách Học Sinh (${currentTeacherStudents.length})</h1>
                    <p class="tp-page-sub">Theo dõi tiến độ 24 bài HSG, phê duyệt yêu cầu vào lớp, cấp lại mật khẩu và xuất báo cáo CSV.</p>
                </div>
                <div class="tp-header-actions">
                    <button type="button" class="btn-secondary" id="btn-export-students-top" style="padding:8px 14px;">Xuất danh sách CSV</button>
                    <button type="button" class="btn-primary" id="btn-copy-code-students" style="padding:8px 16px;">Sao chép mã lớp (${teacherClass ? teacherClass.class_code : ''})</button>
                </div>
            </div>
        `;

        let pendingHtml = '';
        if (pendingStudents.length > 0) {
            pendingHtml = `
                <div class="tp-card" style="background: rgba(245, 158, 11, 0.07); border: 1.5px solid rgba(245, 158, 11, 0.45);">
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; flex-wrap: wrap; gap: 8px;">
                        <span style="font-weight: 800; font-size: 1.05rem; color: #fbbf24;">Học Sinh Chờ Duyệt Vào Lớp (${pendingStudents.length})</span>
                        <button class="btn-primary" onclick="handleApproveAllStudents()" style="padding: 7px 16px; font-size: 0.85rem; background: linear-gradient(135deg, #10b981, #059669); border: none; font-weight: 700;">
                            Duyệt Tất Cả (${pendingStudents.length})
                        </button>
                    </div>
                    <p style="font-size: 0.83rem; color: var(--text-muted); margin: 0 0 14px;">
                        Lớp học đang ở chế độ <b>Đóng</b>. Học sinh dưới đây đã nhập mã lớp và đang đợi Thầy/Cô phê duyệt để bắt đầu học.
                    </p>
                    <div style="display: flex; flex-direction: column; gap: 8px;">
                        ${pendingStudents.map(st => `
                            <div style="display: flex; justify-content: space-between; align-items: center; padding: 10px 14px; background: rgba(8, 17, 31, 0.82); border: 1px solid rgba(245, 158, 11, 0.28); border-radius: 10px; flex-wrap: wrap; gap: 10px;">
                                <div>
                                    <div style="font-weight: 700; color: var(--text-primary); font-size: 0.95rem;">${escapeHtml(st.full_name)}</div>
                                    <div style="font-size: 0.8rem; color: var(--text-muted);">${escapeHtml(st.email)} • Xin vào lúc: ${new Date(st.joined_at).toLocaleString('vi-VN')}</div>
                                </div>
                                <div style="display: flex; gap: 8px;">
                                    <button class="btn-primary" onclick="handleApproveStudent(${st.id}, '${escapeHtml(st.full_name)}')" style="padding: 6px 14px; font-size: 0.82rem; background: #15803d; border: none; font-weight: 600;">
                                        Duyệt
                                    </button>
                                    <button class="btn-danger" onclick="handleRejectStudent(${st.id}, '${escapeHtml(st.full_name)}')" style="padding: 6px 14px; font-size: 0.82rem;">
                                        Từ chối
                                    </button>
                                </div>
                            </div>
                        `).join('')}
                    </div>
                </div>
            `;
        }

        if (currentTeacherStudents.length === 0) {
            pane.innerHTML = `
                ${pageHeaderHtml}
                ${pendingHtml}
                <div class="tp-card" style="padding: 44px 20px; text-align: center;">
                    <h4 style="font-size: 1.18rem; color: var(--text-primary); margin: 0 0 8px;">Chưa có học sinh chính thức trong lớp</h4>
                    <p style="color: var(--text-muted); font-size: 0.9rem; max-width: 520px; margin: 0 auto 18px; line-height: 1.55;">
                        Hãy gửi mã lớp <b>${teacherClass ? teacherClass.class_code : ''}</b> cho học sinh. Khi các em đăng nhập tài khoản và tham gia lớp, danh sách, tiến độ học tập và bài nộp sẽ tự động hiển thị tại đây.
                    </p>
                    <button class="btn-primary" style="padding: 9px 20px; width: auto;" onclick="navigator.clipboard.writeText('${teacherClass ? teacherClass.class_code : ''}'); showToast('Đã sao chép mã lớp!')">
                        Sao Chép Mã Lớp Gửi Học Sinh
                    </button>
                </div>
            `;
            document.getElementById('btn-copy-code-students')?.addEventListener('click', () => {
                if (teacherClass?.class_code) {
                    navigator.clipboard.writeText(teacherClass.class_code);
                    showToast(`Đã sao chép mã lớp: ${teacherClass.class_code}`);
                }
            });
            document.getElementById('btn-export-students-top')?.addEventListener('click', () => exportStudentsToCSV([], teacherClass?.class_name));
            return;
        }

        pane.innerHTML = `
            ${pageHeaderHtml}
            ${pendingHtml}
            <div class="tp-card" style="padding: 18px 20px;">
                <!-- Toolbar: Search, Sort -->
                <div class="classroom-toolbar" style="margin-bottom: 14px;">
                    <div class="classroom-search-box">
                        <input type="text" id="teacher-search-students" placeholder="Tìm theo tên học sinh hoặc email...">
                    </div>
                    <div class="classroom-filter-group">
                        <select class="classroom-select" id="teacher-sort-students">
                            <option value="name_asc">Sắp xếp: Tên A → Z</option>
                            <option value="hsg_desc">Tiến độ HSG cao nhất</option>
                            <option value="subs_desc">Lượt nộp bài nhiều nhất</option>
                            <option value="date_desc">Mới vào lớp nhất</option>
                        </select>
                        <span style="font-size: 0.85rem; color: var(--text-muted); margin-left: 4px;" id="students-counter-badge">
                            Tổng: <b>${currentTeacherStudents.length}</b> học sinh
                        </span>
                    </div>
                </div>

                <!-- Table -->
                <div class="classroom-table-wrap">
                    <table class="classroom-table">
                        <thead>
                            <tr>
                                <th style="width: 48px;">STT</th>
                                <th>Học sinh</th>
                                <th>Tham gia</th>
                                <th>Tiến độ HSG (24 bài)</th>
                                <th>Lượt nộp</th>
                                <th style="text-align: right; min-width: 240px;">Quản lý</th>
                            </tr>
                        </thead>
                        <tbody id="teacher-students-tbody">
                            <!-- Populated by renderStudentsTableBody -->
                        </tbody>
                    </table>
                </div>
            </div>
        `;

        renderStudentsTableBody(currentTeacherStudents);

        document.getElementById('btn-copy-code-students')?.addEventListener('click', () => {
            if (teacherClass?.class_code) {
                navigator.clipboard.writeText(teacherClass.class_code);
                showToast(`Đã sao chép mã lớp: ${teacherClass.class_code}`);
            }
        });
        document.getElementById('btn-export-students-top')?.addEventListener('click', () => {
            exportStudentsToCSV(currentTeacherStudents, teacherClass ? teacherClass.class_name : 'Lop_Hoc');
        });

        document.getElementById('teacher-search-students')?.addEventListener('input', (e) => {
            const query = e.target.value.trim().toLowerCase();
            const filtered = currentTeacherStudents.filter(st =>
                (st.full_name || '').toLowerCase().includes(query) ||
                (st.email || '').toLowerCase().includes(query)
            );
            renderStudentsTableBody(filtered);
            const badge = document.getElementById('students-counter-badge');
            if (badge) badge.innerHTML = `Hiển thị: <b>${filtered.length}</b> / ${currentTeacherStudents.length}`;
        });

        document.getElementById('teacher-sort-students')?.addEventListener('change', (e) => {
            const val = e.target.value;
            let sorted = [...currentTeacherStudents];
            if (val === 'name_asc') {
                sorted.sort((a, b) => (a.full_name || '').localeCompare(b.full_name || ''));
            } else if (val === 'hsg_desc') {
                sorted.sort((a, b) => (b.completed_count ?? b.ac_count ?? 0) - (a.completed_count ?? a.ac_count ?? 0));
            } else if (val === 'subs_desc') {
                sorted.sort((a, b) => (b.total_submissions ?? b.submissions_count ?? 0) - (a.total_submissions ?? a.submissions_count ?? 0));
            } else if (val === 'date_desc') {
                sorted.sort((a, b) => new Date(b.joined_at) - new Date(a.joined_at));
            }
            renderStudentsTableBody(sorted);
        });
    } catch (e) {
        pane.innerHTML = `<div class="tp-card" style="color: #fca5a5;">Lỗi tải học sinh: ${escapeHtml(e.message)}</div>`;
    }
}

function renderStudentsTableBody(students) {
    const tbody = document.getElementById('teacher-students-tbody');
    if (!tbody) return;

    if (students.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="6" style="text-align: center; padding: 30px; color: var(--text-muted);">
                    Không tìm thấy học sinh nào phù hợp với tìm kiếm.
                </td>
            </tr>
        `;
        return;
    }

    const totalProblems = 24;
    tbody.innerHTML = students.map((st, i) => {
        const doneCount = Number(st.completed_count ?? st.ac_count ?? 0);
        const totalSubs = Number(st.total_submissions ?? st.submissions_count ?? 0);
        const percent = Math.min(100, Math.round((doneCount / totalProblems) * 100));
        const initials = getInitials(st.full_name);
        const grad = getAvatarGradient(st.full_name);

        return `
            <tr id="tp-student-row-${st.id}">
                <td>${i + 1}</td>
                <td>
                    <div class="student-user-cell">
                        <div class="student-avatar" style="background: ${grad};">${initials}</div>
                        <div class="student-user-meta">
                            <span class="student-user-name">${escapeHtml(st.full_name)}</span>
                            <span class="student-user-email">${escapeHtml(st.email)}</span>
                        </div>
                    </div>
                </td>
                <td style="color: var(--text-muted); font-size: 0.85rem; white-space: nowrap;">
                    ${new Date(st.joined_at).toLocaleDateString('vi-VN')}
                </td>
                <td>
                    <div class="student-progress-bar-wrap" title="Hoàn thành ${doneCount}/${totalProblems} bài tập HSG">
                        <div class="student-progress-bar-track">
                            <div class="student-progress-bar-fill" style="width: ${percent}%;"></div>
                        </div>
                        <span class="student-progress-text">${percent}% (${doneCount}/${totalProblems})</span>
                    </div>
                </td>
                <td style="font-weight: 600; white-space: nowrap;">${totalSubs} lần</td>
                <td>
                    <div class="student-actions-cluster" style="justify-content: flex-end; flex-wrap: nowrap;">
                        <button class="btn-ctrl btn-ctrl-view" onclick="viewStudentDetail(${st.id}, '${escapeHtml(st.full_name)}', '${escapeHtml(st.email)}')" title="Xem chi tiết 8 chặng HSG và bài nộp">
                            Lộ trình
                        </button>
                        <button class="btn-ctrl btn-ctrl-key" onclick="promptResetStudentPassword(${st.id}, '${escapeHtml(st.full_name)}')" title="Đặt lại mật khẩu nội tuyến (không bật hộp thoại nổi)">
                            Đổi MK
                        </button>
                        <button class="btn-ctrl btn-ctrl-del" onclick="handleRemoveStudent(${st.id}, '${escapeHtml(st.full_name)}')" title="Xóa học sinh này khỏi lớp">
                            Xóa
                        </button>
                    </div>
                </td>
            </tr>
        `;
    }).join('');
}

// --- TEACHER INLINE ACTIONS (KHÔNG BẬT MODAL NỔI) ---

function promptResetStudentPassword(studentId, studentName) {
    // Mở khung đổi mật khẩu nội tuyến ngay dưới dòng học sinh
    const existingRow = document.getElementById(`tp-inline-pwd-${studentId}`);
    if (existingRow) {
        existingRow.remove();
        return;
    }
    document.querySelectorAll('.tp-inline-pwd-row').forEach(r => r.remove());

    const targetRow = document.getElementById(`tp-student-row-${studentId}`);
    if (targetRow) {
        const tr = document.createElement('tr');
        tr.id = `tp-inline-pwd-${studentId}`;
        tr.className = 'tp-inline-pwd-row';
        tr.innerHTML = `
            <td colspan="6">
                <div class="tp-inline-pwd-bar">
                    <div style="font-size:0.86rem; color:#e0f2fe;">
                        Cấp mật khẩu mới cho học sinh <strong>${escapeHtml(studentName)}</strong> (tối thiểu 6 ký tự):
                    </div>
                    <div class="tp-inline-pwd-controls">
                        <input type="text" id="tp-inline-pwd-val-${studentId}" class="tp-inline-pwd-input" value="123456" placeholder="Nhập mật khẩu mới">
                        <button type="button" class="btn-secondary" style="padding:7px 12px; font-size:0.8rem;" id="tp-inline-pwd-gen-${studentId}">Ngẫu nhiên</button>
                        <button type="button" class="btn-primary" style="padding:7px 14px; font-size:0.8rem;" id="tp-inline-pwd-save-${studentId}">Lưu mật khẩu</button>
                        <button type="button" class="btn-secondary" style="padding:7px 12px; font-size:0.8rem;" onclick="document.getElementById('tp-inline-pwd-${studentId}')?.remove()">Hủy</button>
                    </div>
                </div>
            </td>
        `;
        targetRow.insertAdjacentElement('afterend', tr);

        const inp = document.getElementById(`tp-inline-pwd-val-${studentId}`);
        document.getElementById(`tp-inline-pwd-gen-${studentId}`)?.addEventListener('click', () => {
            if (inp) inp.value = Math.floor(100000 + Math.random() * 900000).toString();
        });
        document.getElementById(`tp-inline-pwd-save-${studentId}`)?.addEventListener('click', async () => {
            const newPwd = (inp?.value || '').trim();
            if (newPwd.length < 6) {
                showToast('Mật khẩu mới phải có tối thiểu 6 ký tự!');
                return;
            }
            const btn = document.getElementById(`tp-inline-pwd-save-${studentId}`);
            btn.disabled = true;
            btn.textContent = 'Đang lưu...';
            try {
                await apiPost(teacherApiUrl(`/api/classroom/teacher/student/${studentId}/reset-password`), { new_password: newPwd });
                tr.remove();
                navigator.clipboard?.writeText(newPwd);
                showToast(`Đã đổi mật khẩu cho ${studentName} thành: ${newPwd} (đã sao chép)`);
            } catch (e) {
                showToast('Lỗi đặt lại mật khẩu: ' + e.message);
                btn.disabled = false;
                btn.textContent = 'Lưu mật khẩu';
            }
        });
        inp?.focus();
        inp?.select();
        return;
    }

    // Fallback nếu gọi ngoài bảng (hiếm khi)
    showToast('Hãy mở mục Quản lý học sinh để đổi mật khẩu trực tiếp.');
}

window.handleApproveStudent = async function(studentId, studentName) {
    try {
        const res = await apiPost(teacherApiUrl(`/api/classroom/teacher/student/${studentId}/approve`), {});
        showToast(res.message || `Đã duyệt học sinh "${studentName}" vào lớp thành công!`);
        await refreshTeacherClassSummary();
        if (teacherPortalState.tab === 'overview') await loadTeacherOverviewPane();
        else await loadTeacherStudentsPane();
    } catch (e) {
        alert('Lỗi duyệt học sinh: ' + e.message);
    }
};

window.handleRejectStudent = async function(studentId, studentName) {
    const ok = await modernConfirm(
        `Bạn có chắc chắn muốn TỪ CHỐI yêu cầu vào lớp của học sinh "${studentName}"?`,
        "Từ Chối Vào Lớp",
        "warning",
        "Từ Chối",
        "Hủy Bỏ",
        true
    );
    if (!ok) return;
    try {
        const res = await apiPost(teacherApiUrl(`/api/classroom/teacher/student/${studentId}/reject`), {});
        showToast(res.message || `Đã từ chối yêu cầu của học sinh "${studentName}".`);
        await refreshTeacherClassSummary();
        if (teacherPortalState.tab === 'overview') await loadTeacherOverviewPane();
        else await loadTeacherStudentsPane();
    } catch (e) {
        alert('Lỗi từ chối học sinh: ' + e.message);
    }
};

window.handleApproveAllStudents = async function() {
    const ok = await modernConfirm(
        'Bạn có chắc chắn muốn DUYỆT TẤT CẢ học sinh đang chờ vào lớp?',
        'Duyệt Tất Cả Học Sinh',
        'info',
        'Duyệt Tất Cả',
        'Hủy Bỏ'
    );
    if (!ok) return;
    try {
        const res = await apiPost(teacherApiUrl('/api/classroom/teacher/students/approve-all'), {});
        showToast(res.message || 'Đã duyệt tất cả học sinh vào lớp!');
        await refreshTeacherClassSummary();
        if (teacherPortalState.tab === 'overview') await loadTeacherOverviewPane();
        else await loadTeacherStudentsPane();
    } catch (e) {
        alert('Lỗi: ' + e.message);
    }
};

async function handleRemoveStudent(studentId, studentName) {
    const ok = await modernConfirm(
        `Bạn có chắc chắn muốn XÓA học sinh "${studentName}" ra khỏi lớp học?\n\nHọc sinh sẽ không còn trong danh sách và không thể làm các bài tập của lớp nữa.`,
        "Xóa Học Sinh Khỏi Lớp",
        "warning",
        "Xóa Học Sinh",
        "Hủy Bỏ",
        true
    );
    if (!ok) return;
    try {
        await apiDelete(teacherApiUrl(`/api/classroom/teacher/student/${studentId}`));
        showToast(`Đã xóa học sinh "${studentName}" khỏi lớp thành công!`);
        await Promise.all([loadTeacherStudentsPane(), refreshTeacherClassSummary()]);
    } catch (e) {
        alert('Lỗi khi xóa học sinh: ' + e.message);
    }
}

function promptRenameClass(currentName) {
    openTeacherPortalTab('settings');
    setTimeout(() => document.getElementById('settings-class-name')?.focus(), 120);
}

function promptChangeClassCode(currentCode) {
    openTeacherPortalTab('settings');
    setTimeout(() => document.getElementById('settings-class-code')?.focus(), 120);
}

async function handleDeleteClass(className) {
    openTeacherPortalTab('settings');
    setTimeout(() => {
        document.getElementById('tp-delete-class-confirm-box')?.classList.remove('hidden');
        document.getElementById('tp-delete-class-input')?.focus();
    }, 120);
}

async function handleResetStudentSubmission(studentId, assignmentId, studentName, assignmentTitle) {
    const ok = await modernConfirm(
        `Cho phép học sinh "${studentName}" LÀM LẠI bài tập "${assignmentTitle}"?\n\nToàn bộ bài nộp và điểm số hiện tại của học sinh đối với bài tập này sẽ được xóa để học sinh nộp lại từ đầu.`,
        "Cho Phép Làm Lại Bài",
        "warning",
        "Đồng Ý Làm Lại",
        "Hủy Bỏ"
    );
    if (!ok) return;
    try {
        await apiDelete(`/api/classroom/teacher/student/${studentId}/assignment/${assignmentId}`);
        showToast(`Đã cho phép ${studentName} làm lại bài "${assignmentTitle}"!`);
        const curSub = teacherPortalState.subView;
        if (curSub && curSub.type === 'student') {
            await viewStudentDetail(curSub.studentId, curSub.name, curSub.email, curSub.backTab);
        } else {
            await viewAssignmentSubmissions(assignmentId, assignmentTitle, curSub?.assignmentType || 'code', curSub?.backTab || null);
        }
    } catch (e) {
        alert('Lỗi khi xóa bài nộp: ' + e.message);
    }
}

async function loadTeacherLeaderboardPane() {
    const pane = getTeacherWorkspacePane();
    if (!pane) return;
    pane.innerHTML = '<div style="text-align:center; padding: 40px; color: var(--text-muted);">Đang tải bảng xếp hạng lớp học...</div>';
    try {
        const res = await apiGet(teacherApiUrl('/api/classroom/teacher/leaderboard'));
        const list = res.leaderboard || [];

        const headerHtml = `
            <div class="tp-page-header">
                <div>
                    <div class="tp-page-kicker">Thi đua &amp; Thành tích</div>
                    <h1 class="tp-page-title">Bảng Xếp Hạng Lớp</h1>
                    <p class="tp-page-sub">Tổng hợp thứ hạng dựa trên tiến độ 8 chặng HSG, số bài tập lớp đạt AC và điểm trung bình.</p>
                </div>
            </div>
        `;

        if (list.length === 0) {
            pane.innerHTML = `
                ${headerHtml}
                <div class="tp-card" style="padding: 44px 20px; text-align: center;">
                    <h4 style="margin:0 0 8px;">Chưa có dữ liệu bảng xếp hạng</h4>
                    <p style="color: var(--text-muted); font-size: 0.9rem; margin:0;">
                        Khi học sinh làm bài tập lộ trình HSG hoặc nộp bài tập lớp, thứ hạng sẽ tự động được cập nhật tại đây.
                    </p>
                </div>
            `;
            return;
        }

        const top1 = list[0] || null;
        const top2 = list[1] || null;
        const top3 = list[2] || null;

        let podiumHtml = '';
        if (list.length >= 1) {
            podiumHtml = `
                <div class="tp-card">
                    <div class="leaderboard-podium-wrap">
                        <!-- 2nd Place -->
                        <div class="podium-col">
                            ${top2 ? `
                                <div class="podium-card podium-second">
                                    <div class="podium-avatar" style="background: ${getAvatarGradient(top2.full_name)};">
                                        ${getInitials(top2.full_name)}
                                    </div>
                                    <div class="podium-name">${escapeHtml(top2.full_name)}</div>
                                    <div class="podium-score">${top2.hsg_completed_count}/24 bài HSG • TB: ${Number(top2.avg_score || 0).toFixed(1)}đ</div>
                                    <div class="podium-badge">Hạng 2</div>
                                </div>
                            ` : ''}
                        </div>

                        <!-- 1st Place (Winner) -->
                        <div class="podium-col">
                            ${top1 ? `
                                <div class="podium-card podium-first">
                                    <div class="podium-avatar" style="background: ${getAvatarGradient(top1.full_name)}; border-color: #eab308;">
                                        ${getInitials(top1.full_name)}
                                    </div>
                                    <div class="podium-name">${escapeHtml(top1.full_name)}</div>
                                    <div class="podium-score">${top1.hsg_completed_count}/24 bài HSG • TB: ${Number(top1.avg_score || 0).toFixed(1)}đ</div>
                                    <div class="podium-badge">Hạng 1 — Quán Quân</div>
                                </div>
                            ` : ''}
                        </div>

                        <!-- 3rd Place -->
                        <div class="podium-col">
                            ${top3 ? `
                                <div class="podium-card podium-third">
                                    <div class="podium-avatar" style="background: ${getAvatarGradient(top3.full_name)};">
                                        ${getInitials(top3.full_name)}
                                    </div>
                                    <div class="podium-name">${escapeHtml(top3.full_name)}</div>
                                    <div class="podium-score">${top3.hsg_completed_count}/24 bài HSG • TB: ${Number(top3.avg_score || 0).toFixed(1)}đ</div>
                                    <div class="podium-badge">Hạng 3</div>
                                </div>
                            ` : ''}
                        </div>
                    </div>
                </div>
            `;
        }

        pane.innerHTML = `
            ${headerHtml}
            ${podiumHtml}

            <div class="tp-card" style="padding: 18px 20px;">
                <div class="classroom-table-wrap">
                    <table class="classroom-table">
                        <thead>
                            <tr>
                                <th style="width: 70px; text-align: center;">Hạng</th>
                                <th>Học sinh</th>
                                <th>Tiến độ 8 chặng HSG</th>
                                <th>Bài tập lớp đạt AC</th>
                                <th>Điểm TB</th>
                                <th>Tổng bài nộp</th>
                                <th style="text-align: right;">Hành động</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${list.map((r) => {
                                let rankBadgeClass = '';
                                let rankIcon = `${r.rank}`;
                                if (r.rank === 1) { rankBadgeClass = 'gold'; rankIcon = '#1'; }
                                else if (r.rank === 2) { rankBadgeClass = 'silver'; rankIcon = '#2'; }
                                else if (r.rank === 3) { rankBadgeClass = 'bronze'; rankIcon = '#3'; }

                                return `
                                    <tr>
                                        <td style="text-align: center;">
                                            <span class="rank-badge-num ${rankBadgeClass}">${rankIcon}</span>
                                        </td>
                                        <td>
                                            <div class="student-user-cell">
                                                <div class="student-avatar" style="background: ${getAvatarGradient(r.full_name)}; width: 32px; height: 32px; font-size: 0.8rem;">
                                                    ${getInitials(r.full_name)}
                                                </div>
                                                <div class="student-user-meta">
                                                    <span class="student-user-name">${escapeHtml(r.full_name)}</span>
                                                    <span class="student-user-email">${escapeHtml(r.email)}</span>
                                                </div>
                                            </div>
                                        </td>
                                        <td style="font-weight: 600; color: #10b981;">
                                            ${r.hsg_completed_count} / 24 bài
                                        </td>
                                        <td style="font-weight: 600; color: #7dd3fc;">
                                            ${r.assignments_passed} bài
                                        </td>
                                        <td>
                                            <b>${Number(r.avg_score || 0).toFixed(1)}</b> / 10
                                        </td>
                                        <td>${r.total_submissions} lần</td>
                                        <td style="text-align: right;">
                                            <button class="btn-ctrl btn-ctrl-view" onclick="viewStudentDetail(${r.id}, '${escapeHtml(r.full_name)}', '${escapeHtml(r.email)}')">
                                                Chi Tiết
                                            </button>
                                        </td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                </div>
            </div>
        `;
    } catch (e) {
        pane.innerHTML = `<div class="tp-card" style="color: #fca5a5;">Lỗi tải bảng xếp hạng: ${escapeHtml(e.message)}</div>`;
    }
}

function loadTeacherSettingsPane(cls) {
    const pane = getTeacherWorkspacePane();
    if (!pane || !cls) return;

    pane.innerHTML = `
        <div class="tp-page-header">
            <div>
                <div class="tp-page-kicker">Cấu hình lớp học</div>
                <h1 class="tp-page-title">Cài Đặt Lớp Học</h1>
                <p class="tp-page-sub">Quản lý tên hiển thị, mã mời tham gia, chế độ phê duyệt và bảo mật lớp học ngay trên trang.</p>
            </div>
        </div>

        <div class="tp-grid-2">
            <div class="tp-card">
                <div class="tp-card-header" style="margin-bottom:14px;">
                    <div>
                        <h3 class="tp-card-title">Thông tin &amp; Chế độ tham gia</h3>
                        <div class="tp-card-sub">Thay đổi áp dụng ngay cho toàn bộ học sinh sau khi nhấn Lưu</div>
                    </div>
                </div>

                <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 14px;">
                    <div class="form-group" style="margin:0;">
                        <label>Tên lớp học</label>
                        <input type="text" id="settings-class-name" value="${escapeHtml(cls.class_name)}" style="font-weight: 600; width: 100%;">
                    </div>
                    <div class="form-group" style="margin:0;">
                        <label>Mã tham gia lớp</label>
                        <div style="display:flex; gap:8px;">
                            <input type="text" id="settings-class-code" value="${cls.class_code}" maxlength="10" style="font-family: 'JetBrains Mono', monospace; letter-spacing: 2px; text-transform: uppercase; font-weight: 700; flex:1; width:100%;">
                            <button type="button" class="btn-secondary" id="btn-gen-rand-code" style="width: auto; padding: 8px 12px; white-space:nowrap;">Tạo mã</button>
                        </div>
                    </div>
                </div>

                <div style="display: flex; flex-direction: column; gap: 10px; margin-top: 18px;">
                    <label style="display: flex; align-items: flex-start; gap: 10px; cursor: pointer; padding: 14px; border-radius: 10px; background: rgba(8, 17, 31, 0.72); border: 1px solid rgba(148,163,184,0.2);">
                        <input type="radio" name="settings-class-mode" value="closed" ${cls.mode === 'closed' ? 'checked' : ''} style="margin-top: 3px;">
                        <div>
                            <div style="font-weight: 700; color: #fbbf24; font-size: 0.94rem;">Chế độ Đóng (Cần giáo viên duyệt)</div>
                            <div style="font-size: 0.82rem; color: var(--text-secondary); line-height: 1.45; margin-top: 3px;">Học sinh nhập mã sẽ ở trạng thái chờ duyệt. Thầy/Cô duyệt trong mục Tổng quan hoặc Quản lý học sinh.</div>
                        </div>
                    </label>
                    <label style="display: flex; align-items: flex-start; gap: 10px; cursor: pointer; padding: 14px; border-radius: 10px; background: rgba(8, 17, 31, 0.72); border: 1px solid rgba(148,163,184,0.2);">
                        <input type="radio" name="settings-class-mode" value="open" ${cls.mode !== 'closed' ? 'checked' : ''} style="margin-top: 3px;">
                        <div>
                            <div style="font-weight: 700; color: #7dd3fc; font-size: 0.94rem;">Chế độ Mở (Tự do tham gia)</div>
                            <div style="font-size: 0.82rem; color: var(--text-secondary); line-height: 1.45; margin-top: 3px;">Học sinh nhập đúng mã lớp sẽ vào lớp và nhận bài tập ngay lập tức.</div>
                        </div>
                    </label>
                </div>

                <div style="margin-top: 20px; display:flex; justify-content:flex-end;">
                    <button type="button" class="btn-primary" id="btn-save-all-class-settings" style="width: auto; padding: 10px 24px; font-weight:700;">
                        Lưu tất cả thay đổi
                    </button>
                </div>
            </div>

            <!-- Cột phải: Vùng nguy hiểm (Xác nhận nội tuyến không bật popup) -->
            <div class="tp-card danger-zone-card" style="border-color: rgba(239, 68, 68, 0.38);">
                <div class="tp-card-header" style="margin-bottom:10px;">
                    <div>
                        <h3 class="tp-card-title" style="color: #f87171;">Vùng Nguy Hiểm: Xóa Lớp Học</h3>
                        <div class="tp-card-sub" style="color: #fca5a5;">Thao tác không thể hoàn tác</div>
                    </div>
                </div>
                <p style="font-size:0.86rem; color:#fecaca; line-height:1.55; margin:0 0 14px;">
                    Xóa lớp <strong>${escapeHtml(cls.class_name)}</strong> sẽ xóa vĩnh viễn toàn bộ danh sách học sinh trong lớp, tất cả bài tập lập trình / đề thi trắc nghiệm đã giao và lịch sử bài nộp của lớp.
                </p>
                <button type="button" class="btn-danger" id="btn-toggle-delete-class-box" style="padding: 9px 18px; font-weight: 700;">
                    Xóa toàn bộ lớp học này
                </button>
                <div class="tp-danger-inline-confirm hidden" id="tp-delete-class-confirm-box">
                    <div style="font-size:0.84rem; color:#fecaca;">
                        Nhập chính xác chữ <strong>XOA</strong> vào ô bên dưới để xác nhận xóa vĩnh viễn lớp học:
                    </div>
                    <input type="text" id="tp-delete-class-input" placeholder="Gõ XOA để xác nhận" style="font-family:'JetBrains Mono',monospace; font-weight:700; text-transform:uppercase;">
                    <div style="display:flex; gap:10px; flex-wrap:wrap;">
                        <button type="button" class="btn-danger" id="btn-confirm-delete-class-inline" style="padding:8px 18px; font-weight:700;">Xác nhận xóa vĩnh viễn</button>
                        <button type="button" class="btn-secondary" id="btn-cancel-delete-class-inline" style="padding:8px 16px;">Hủy</button>
                    </div>
                </div>
            </div>
        </div>
    `;

    document.getElementById('btn-gen-rand-code')?.addEventListener('click', () => {
        const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        let code = "";
        for (let i = 0; i < 6; i++) {
            code += letters.charAt(Math.floor(Math.random() * letters.length));
        }
        document.getElementById('settings-class-code').value = code;
    });

    document.getElementById('btn-save-all-class-settings')?.addEventListener('click', async () => {
        const newName = document.getElementById('settings-class-name').value.trim();
        const newCode = document.getElementById('settings-class-code').value.trim().toUpperCase();
        const modeRadio = document.querySelector('input[name="settings-class-mode"]:checked');
        const newMode = modeRadio ? modeRadio.value : 'closed';

        if (!newName) {
            showToast('Tên lớp học không được để trống.');
            return;
        }
        const btn = document.getElementById('btn-save-all-class-settings');
        btn.disabled = true;
        btn.textContent = 'Đang lưu...';
        try {
            const ops = [];
            if (newName !== cls.class_name) {
                ops.push(apiPut(teacherApiUrl('/api/classroom/teacher/class/rename', cls.id), { class_name: newName }));
            }
            if (newCode !== cls.class_code) {
                ops.push(apiPost(teacherApiUrl('/api/classroom/teacher/class/regenerate-code', cls.id), { class_code: newCode }));
            }
            if (newMode !== (cls.mode || 'open')) {
                ops.push(apiPut(teacherApiUrl('/api/classroom/teacher/class/mode', cls.id), { mode: newMode }));
            }
            if (ops.length === 0) {
                showToast('Không có thay đổi mới nào.');
                return;
            }
            await Promise.all(ops);
            showToast('Đã lưu tất cả thay đổi cài đặt lớp!');
            const updated = await refreshTeacherClassSummary();
            if (updated) loadTeacherSettingsPane(updated);
            refreshAllClassroomFolders();
        } catch (e) {
            showToast('Lỗi lưu cài đặt lớp: ' + e.message);
        } finally {
            btn.disabled = false;
            btn.textContent = 'Lưu tất cả thay đổi';
        }
    });

    const delBox = document.getElementById('tp-delete-class-confirm-box');
    document.getElementById('btn-toggle-delete-class-box')?.addEventListener('click', () => {
        delBox?.classList.toggle('hidden');
        document.getElementById('tp-delete-class-input')?.focus();
    });
    document.getElementById('btn-cancel-delete-class-inline')?.addEventListener('click', () => {
        delBox?.classList.add('hidden');
        const inp = document.getElementById('tp-delete-class-input');
        if (inp) inp.value = '';
    });
    document.getElementById('btn-confirm-delete-class-inline')?.addEventListener('click', async () => {
        const val = (document.getElementById('tp-delete-class-input')?.value || '').trim().toUpperCase();
        if (val !== 'XOA') {
            showToast('Vui lòng gõ chính xác chữ XOA để xác nhận xóa lớp.');
            return;
        }
        try {
            await apiDelete(teacherApiUrl('/api/classroom/teacher/class', cls.id));
            teacherClass = null;
            saveSelectedTeacherClassId(null);
            showToast(`Đã xóa lớp học "${cls.class_name}" thành công!`);
            const remaining = await refreshTeacherClassSummary();
            if (remaining) {
                await openTeacherPortalTab('classes', false);
            } else {
                await openTeacherPortal('classes');
            }
            refreshAllClassroomFolders();
        } catch (e) {
            showToast('Lỗi xóa lớp học: ' + e.message);
        }
    });
}

function goBackFromTeacherSubView() {
    const sub = teacherPortalState.subView;
    if (!sub) {
        openTeacherPortalTab(teacherPortalState.tab || 'overview', false);
        return;
    }
    if (sub.type === 'submission' && sub.backSubView) {
        const prev = sub.backSubView;
        if (prev.type === 'student') {
            viewStudentDetail(prev.studentId, prev.name, prev.email, prev.backTab);
            return;
        }
        if (prev.type === 'assignment') {
            viewAssignmentSubmissions(prev.assignmentId, prev.title, prev.assignmentType, prev.backTab);
            return;
        }
    }
    openTeacherPortalTab(sub.backTab || teacherPortalState.tab || 'overview', false);
}
window.goBackFromTeacherSubView = goBackFromTeacherSubView;

async function viewStudentDetail(studentId, name, email, backTabOverride = null) {
    const backTab = backTabOverride || teacherPortalState.tab || 'students';
    const backLabel = backTab === 'leaderboard' ? 'Bảng xếp hạng lớp' : (backTab === 'overview' ? 'Tổng quan lớp học' : 'Danh sách học sinh');

    const pane = getTeacherWorkspacePane();
    if (!pane) return;

    teacherPortalState.subView = { type: 'student', studentId, name, email, backTab };
    const teacherMain = document.getElementById('teacher-main');
    if (teacherMain) teacherMain.scrollTo({ top: 0, behavior: 'smooth' });

    pane.innerHTML = `
        <div class="tp-breadcrumb-bar">
            <button type="button" class="tp-back-btn" onclick="goBackFromTeacherSubView()">← Quay lại ${backLabel}</button>
            <span class="tp-breadcrumb-trail">${backLabel} / <strong>Hồ sơ: ${escapeHtml(name)}</strong></span>
        </div>
        <div style="text-align:center; padding: 48px; color: var(--text-muted);">Đang tải chi tiết lộ trình học sinh...</div>
    `;

    try {
        const res = await apiGet(`/api/classroom/teacher/student/${studentId}`);
        const roadmap = res.roadmap;
        const submissions = res.submissions || [];
        const assignSubs = res.assignment_submissions || [];
        const pct = roadmap.total_problems > 0 ? Math.round((roadmap.completed_problems / roadmap.total_problems) * 100) : 0;

        const assignTableHtml = assignSubs.length === 0
            ? '<p style="color: var(--text-muted); margin: 0; font-size:0.9rem;">Học sinh chưa nộp bài tập nào của lớp.</p>'
            : `
                <div class="classroom-table-wrap">
                    <table class="classroom-table">
                        <thead>
                            <tr>
                                <th>Thời gian</th>
                                <th>Bài tập lớp</th>
                                <th>Điểm số</th>
                                <th>Trạng thái</th>
                                <th style="text-align:right;">Hành động</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${assignSubs.map(sub => {
                                const key = registerSubmissionForViewer({
                                    studentName: name,
                                    title: sub.assignment_title || 'Bài tập lớp',
                                    code: sub.code || '',
                                    score: sub.score,
                                    totalTests: sub.total_tests,
                                    status: sub.status,
                                    aiFeedback: sub.ai_feedback || '',
                                    submittedAt: sub.submitted_at,
                                    resultsJson: sub.results_json || null,
                                });
                                return `
                                    <tr>
                                        <td>${new Date(sub.submitted_at).toLocaleString('vi-VN')}</td>
                                        <td style="font-weight: 600;">${escapeHtml(sub.assignment_title || 'Bài tập')}</td>
                                        <td><b>${sub.score}</b> / ${sub.total_tests}</td>
                                        <td>
                                            <span class="difficulty-badge ${sub.status === 'AC' ? 'easy' : 'hard'}" style="padding: 2px 8px; font-size: 0.75rem;">
                                                ${sub.status}
                                            </span>
                                        </td>
                                        <td>
                                            <div style="display:flex; gap:10px; align-items:center; justify-content:flex-end;">
                                                <button class="btn-secondary" style="padding: 5px 12px; font-size: 0.8rem;" onclick="openSubmissionViewer('${key}')">
                                                    Xem Code &amp; AI
                                                </button>
                                                <button type="button" class="btn-link-subtle" onclick="handleResetStudentSubmission(${studentId}, ${sub.assignment_id}, '${escapeHtml(name)}', '${escapeHtml(sub.assignment_title)}')" title="Cho phép học sinh làm lại bài này">
                                                    Cho làm lại
                                                </button>
                                            </div>
                                        </td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                </div>
            `;

        const stagesHtml = roadmap.stages.map(stg => {
            const isCompleted = stg.completed === stg.total;
            return `
                <div class="stage-breakdown-card ${isCompleted ? 'completed' : ''}">
                    <div class="stage-breakdown-header">
                        <span>Chặng ${stg.id}: ${escapeHtml(stg.title)}</span>
                        <span style="color: ${isCompleted ? '#10b981' : 'var(--text-muted)'};">${stg.completed}/${stg.total}</span>
                    </div>
                    <div class="stage-breakdown-problems">
                        ${stg.problems.map(p => {
                            let badge = '<span class="prob-badge-empty">Chưa làm</span>';
                            if (p.completed) {
                                badge = `<span class="prob-badge-ac">AC (${p.best_score}/10)</span>`;
                            } else if (p.attempts > 0) {
                                badge = `<span class="prob-badge-wa">WA (${p.best_score}/10)</span>`;
                            }
                            return `
                                <div class="stage-prob-row">
                                    <span>${escapeHtml(p.title)}</span>
                                    ${badge}
                                </div>
                            `;
                        }).join('')}
                    </div>
                </div>
            `;
        }).join('');

        const subsTableHtml = submissions.length === 0
            ? '<p style="color: var(--text-muted); margin: 0; font-size:0.9rem;">Học sinh chưa nộp bài tập lộ trình nào.</p>'
            : `
                <div class="classroom-table-wrap">
                    <table class="classroom-table">
                        <thead>
                            <tr>
                                <th>Thời gian</th>
                                <th>Bài tập / Chặng</th>
                                <th>Điểm số</th>
                                <th>Trạng thái</th>
                                <th style="text-align:right;">Hành động</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${submissions.map(sub => {
                                const key = registerSubmissionForViewer({
                                    studentName: name,
                                    title: sub.problem_id,
                                    code: sub.code || '',
                                    score: sub.score,
                                    totalTests: sub.total_tests,
                                    status: sub.status,
                                    aiFeedback: sub.ai_feedback || '',
                                    submittedAt: sub.submitted_at,
                                    resultsJson: sub.results_json || null,
                                });
                                return `
                                    <tr>
                                        <td>${new Date(sub.submitted_at).toLocaleString('vi-VN')}</td>
                                        <td style="font-weight: 600;">${escapeHtml(sub.problem_id)}</td>
                                        <td><b>${sub.score}</b> / ${sub.total_tests}</td>
                                        <td>
                                            <span class="difficulty-badge ${sub.status === 'AC' ? 'easy' : 'hard'}" style="padding: 2px 8px; font-size: 0.75rem;">
                                                ${sub.status}
                                            </span>
                                        </td>
                                        <td style="text-align:right;">
                                            <button class="btn-secondary" style="padding: 5px 12px; font-size: 0.8rem;" onclick="openSubmissionViewer('${key}')">
                                                Xem Code &amp; AI
                                            </button>
                                        </td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                </div>
            `;

        pane.innerHTML = `
            <div class="tp-breadcrumb-bar">
                <button type="button" class="tp-back-btn" onclick="goBackFromTeacherSubView()">← Quay lại ${backLabel}</button>
                <span class="tp-breadcrumb-trail">${backLabel} / <strong>Hồ sơ: ${escapeHtml(name)}</strong></span>
            </div>

            <div class="tp-page-header">
                <div style="display:flex; align-items:center; gap:14px;">
                    <div class="student-avatar" style="background: ${getAvatarGradient(name)}; width: 48px; height: 48px; font-size: 1.05rem;">${getInitials(name)}</div>
                    <div>
                        <div class="tp-page-kicker">Hồ sơ học sinh</div>
                        <h1 class="tp-page-title" style="font-size:1.45rem;">${escapeHtml(name)}</h1>
                        <p class="tp-page-sub">${escapeHtml(email)} • Hoàn thành ${roadmap.completed_problems}/${roadmap.total_problems} bài HSG (${pct}%)</p>
                    </div>
                </div>
                <div class="tp-header-actions">
                    <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; background:rgba(15,29,52,0.85); border:1px solid rgba(56,189,248,0.25); padding:6px 10px; border-radius:10px;">
                        <span style="font-size:0.78rem; color:var(--text-muted);">Cấp lại MK:</span>
                        <input type="text" id="tp-detail-pwd-input" class="tp-inline-pwd-input" style="width:130px !important;" value="123456" placeholder="Mật khẩu mới">
                        <button type="button" class="btn-secondary" id="tp-detail-pwd-gen" style="padding:6px 10px; font-size:0.78rem;">Ngẫu nhiên</button>
                        <button type="button" class="btn-primary" id="tp-detail-pwd-save" style="padding:6px 12px; font-size:0.78rem;">Lưu MK</button>
                    </div>
                </div>
            </div>

            <div class="tp-kpi-grid">
                <div class="tp-kpi-card">
                    <div class="tp-kpi-label">Bài HSG hoàn thành</div>
                    <div class="tp-kpi-value accent-emerald">${roadmap.completed_problems}/${roadmap.total_problems}</div>
                    <div class="tp-kpi-foot">Đạt ${pct}% lộ trình thuật toán</div>
                </div>
                <div class="tp-kpi-card">
                    <div class="tp-kpi-label">Chặng đã hoàn tất</div>
                    <div class="tp-kpi-value accent-sky">${roadmap.completed_stages}/${roadmap.total_stages}</div>
                    <div class="tp-kpi-foot">Tổng số chặng đạt đủ 100%</div>
                </div>
                <div class="tp-kpi-card">
                    <div class="tp-kpi-label">Bài tập lớp đã nộp</div>
                    <div class="tp-kpi-value">${assignSubs.length}</div>
                    <div class="tp-kpi-foot">Bài tập / Đề thi giáo viên giao</div>
                </div>
                <div class="tp-kpi-card">
                    <div class="tp-kpi-label">Lượt nộp lộ trình</div>
                    <div class="tp-kpi-value">${submissions.length}</div>
                    <div class="tp-kpi-foot">Tổng số lần chấm bài tự động</div>
                </div>
            </div>

            <div class="tp-card">
                <div class="tp-card-header">
                    <div>
                        <h3 class="tp-card-title">Chi tiết 8 chặng lộ trình HSG</h3>
                        <div class="tp-card-sub">Theo dõi trạng thái AC / WA / Chưa làm của từng bài</div>
                    </div>
                </div>
                <div class="stages-grid-breakdown">
                    ${stagesHtml}
                </div>
            </div>

            <div class="tp-card">
                <div class="tp-card-header">
                    <div>
                        <h3 class="tp-card-title">Bài tập lớp học đã nộp (${assignSubs.length})</h3>
                        <div class="tp-card-sub">Bấm Xem Code &amp; AI để đọc mã nguồn và nhận xét trực tiếp trên trang</div>
                    </div>
                </div>
                ${assignTableHtml}
            </div>

            <div class="tp-card">
                <div class="tp-card-header">
                    <div>
                        <h3 class="tp-card-title">Lịch sử nộp bài lộ trình HSG (${submissions.length})</h3>
                    </div>
                </div>
                ${subsTableHtml}
            </div>
        `;

        document.getElementById('tp-detail-pwd-gen')?.addEventListener('click', () => {
            const inp = document.getElementById('tp-detail-pwd-input');
            if (inp) inp.value = Math.floor(100000 + Math.random() * 900000).toString();
        });
        document.getElementById('tp-detail-pwd-save')?.addEventListener('click', async () => {
            const inp = document.getElementById('tp-detail-pwd-input');
            const newPwd = (inp?.value || '').trim();
            if (newPwd.length < 6) {
                showToast('Mật khẩu mới phải có tối thiểu 6 ký tự!');
                return;
            }
            const btn = document.getElementById('tp-detail-pwd-save');
            btn.disabled = true;
            btn.textContent = 'Đang lưu...';
            try {
                await apiPost(teacherApiUrl(`/api/classroom/teacher/student/${studentId}/reset-password`), { new_password: newPwd });
                navigator.clipboard?.writeText(newPwd);
                showToast(`Đã cấp mật khẩu mới cho ${name}: ${newPwd} (đã sao chép)`);
            } catch (e) {
                showToast('Lỗi cấp lại mật khẩu: ' + e.message);
            } finally {
                btn.disabled = false;
                btn.textContent = 'Lưu MK';
            }
        });
    } catch (e) {
        pane.innerHTML = `
            <div class="tp-breadcrumb-bar">
                <button type="button" class="tp-back-btn" onclick="goBackFromTeacherSubView()">← Quay lại ${backLabel}</button>
            </div>
            <div class="tp-card" style="color: #fca5a5;">Lỗi tải hồ sơ học sinh: ${escapeHtml(e.message)}</div>
        `;
    }
}

async function loadTeacherAssignmentsPane(cls) {
    const pane = getTeacherWorkspacePane();
    if (!pane) return;
    pane.innerHTML = '<div style="text-align:center; padding: 40px; color: var(--text-muted);">Đang tải danh sách bài tập đã giao...</div>';

    try {
        const res = await apiGet(teacherApiUrl('/api/classroom/teacher/assignments'));
        const assignments = res.assignments || [];

        pane.innerHTML = `
            <div class="tp-page-header">
                <div>
                    <div class="tp-page-kicker">Bài tập luyện tập hằng ngày</div>
                    <h1 class="tp-page-title">Giao Bài Tập Về Nhà (${assignments.length})</h1>
                    <p class="tp-page-sub">Giao bài lập trình Python chấm test tự động hoặc bài tập trắc nghiệm luyện tập (để tổ chức kì thi có khóa cổng &amp; chống gian lận, hãy sang mục <b>Tổ chức Kì thi</b>).</p>
                </div>
                <div class="tp-header-actions">
                    <button type="button" class="lab-btn lab-btn-debug" onclick="openTeacherPortalTab('exams')">Sang Tổ chức Kì thi →</button>
                    <button class="btn-secondary" id="btn-toggle-create-quiz" style="width:auto; padding:9px 18px; margin:0; border-color:rgba(56,189,248,0.45); color:#7dd3fc;">
                        Giao Bài Tập Trắc Nghiệm
                    </button>
                    <button class="btn-primary" id="btn-toggle-create-assignment" style="width:auto; padding:9px 18px; margin:0;">
                        Giao Bài Tập Code (Python)
                    </button>
                </div>
            </div>

            <!-- Thanh lọc & tìm kiếm bài tập -->
            <div class="tp-card" style="padding: 14px 18px; display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap;">
                <div class="tp-filter-pills" id="tp-assignment-filters">
                    <button type="button" class="tp-filter-pill active" data-asg-filter="all">Tất cả (${assignments.length})</button>
                    <button type="button" class="tp-filter-pill" data-asg-filter="code">Lập trình Python</button>
                    <button type="button" class="tp-filter-pill" data-asg-filter="quiz">Trắc nghiệm</button>
                    <button type="button" class="tp-filter-pill" data-asg-filter="active">Còn hạn</button>
                    <button type="button" class="tp-filter-pill" data-asg-filter="expired">Đã hết hạn</button>
                </div>
                <input type="text" id="tp-assignment-search" placeholder="Tìm theo tên bài tập / đề thi..." style="width:240px; max-width:100%; padding:7px 12px; font-size:0.84rem; border-radius:8px; border:1px solid var(--border); background:#08111f; color:var(--text-primary);">
            </div>

            <!-- FORM 1: TẢI / SOẠN ĐỀ THI TRẮC NGHIỆM (NHIỀU LỰA CHỌN + ĐÚNG/SAI) -->
            <div class="create-assignment-box hidden" id="box-create-quiz" style="border-color:#38bdf8; background:rgba(56,189,248,0.04);">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:8px;">
                    <h3 style="margin:0; color:#7dd3fc; font-size:1.15rem;">Tạo Bài Tập Trắc Nghiệm (Phần I: A/B/C/D &amp; Phần II: Đúng/Sai)</h3>
                    <span style="font-size:0.8rem; background:rgba(56,189,248,0.2); color:#c7d2fe; padding:3px 8px; border-radius:4px;">Hỗ trợ chuẩn GDPT 2018</span>
                </div>

                <!-- Hướng dẫn định dạng đề thi -->
                <div class="azota-guide-card">
                    <div class="azota-guide-header" id="btn-toggle-azota-guide">
                        <span>Hướng dẫn định dạng file Word / Soạn đề Trắc nghiệm &amp; Đúng/Sai (Bấm để thu gọn)</span>
                        <span id="azota-guide-arrow">▲</span>
                    </div>
                    <div class="azota-guide-body" id="azota-guide-body">
                        <p>Hệ thống tự động bóc tách cả <b>Phần I (Nhiều lựa chọn A, B, C, D)</b> và <b>Phần II (Trắc nghiệm Đúng / Sai a, b, c, d)</b> kèm lời giải chi tiết:</p>
                        
                        <div class="azota-guide-rule">
                            <span class="azota-rule-icon">1.</span>
                            <div>
                                <b>Phần I — Trắc nghiệm A, B, C, D:</b> Bắt đầu bằng <code>Câu 1:</code>, các phương án <code>A.</code>, <code>B.</code>, <code>C.</code>, <code>D.</code>. Đánh dấu đáp án bằng cách <u>gạch chân</u> / <b>in đậm</b> chữ cái trong Word, ghi <code>Đáp án: A</code> hoặc đặt bảng đáp án cuối đề.
                            </div>
                        </div>

                        <div class="azota-guide-rule">
                            <span class="azota-rule-icon">2.</span>
                            <div>
                                <b>Phần II — Trắc nghiệm Đúng / Sai (4 ý a, b, c, d):</b> Dùng chữ thường <code>a)</code>, <code>b)</code>, <code>c)</code>, <code>d)</code> cho từng mệnh đề. Nhập đáp án theo 1 trong 3 cách:
                                <ul style="margin:6px 0 0 20px; line-height:1.6;">
                                    <li><b>Cách 1 (Ngay cuối mỗi ý):</b> Ghi <code>(Đúng)</code> hoặc <code>(Sai)</code> (hoặc <code>(Đ)</code> / <code>(S)</code>) ở cuối từng mệnh đề.</li>
                                    <li><b>Cách 2 (Dòng Đáp án dưới câu):</b> Ghi <code>Đáp án: a-Đ, b-S, c-Đ, d-S</code> hoặc <code>Đáp án: Đ-S-Đ-S</code>.</li>
                                    <li><b>Cách 3 (Trong file Word .docx):</b> <u>Gạch chân</u> chữ cái <u>a)</u>, <u>b)</u>... ở các ý <b>Đúng</b> (các ý không gạch chân là Sai).</li>
                                </ul>
                            </div>
                        </div>

                        <div class="azota-guide-rule">
                            <span class="azota-rule-icon">3.</span>
                            <div>
                                <b>Chấm điểm Đúng/Sai chuẩn THPT 2025:</b> Câu 4 ý tính điểm lũy tiến: 1 ý đúng = 10%, 2 ý = 25%, 3 ý = 50%, 4 ý = 100% điểm câu (tỷ lệ trọng số 1 câu Đúng/Sai = 4 câu A/B/C/D, quy đổi thang 10).
                            </div>
                        </div>

                        <div class="azota-sample-box">
                            <button type="button" class="azota-btn-copy-sample" id="btn-copy-azota-sample">Copy mẫu đề</button>
<span style="color:#94a3b8;">/* PHẦN I: TRẮC NGHIỆM NHIỀU LỰA CHỌN */</span>
PHẦN I. Câu trắc nghiệm nhiều phương án lựa chọn
Câu 1: Thiết bị nào sau đây dùng để kết nối mạng cục bộ LAN?
A. Chuột máy tính
B. Switch
C. Bàn phím
D. Tai nghe
Đáp án: B
Lời giải: Switch là thiết bị chuyển mạch đóng vai trò kết nối các thiết bị trong mạng LAN.

<span style="color:#94a3b8;">/* PHẦN II: TRẮC NGHIỆM ĐÚNG / SAI */</span>
PHẦN II. Câu trắc nghiệm đúng sai
Câu 1: Xét các phát biểu về giao thức mạng và an toàn thông tin:
a) HTTPS sử dụng TLS/SSL để mã hóa dữ liệu truyền tải. (Đúng)
b) Địa chỉ IPv4 có độ dài 128 bit. (Sai)
c) Tường lửa (Firewall) giúp kiểm soát lưu lượng mạng ra vào. (Đúng)
d) Switch chuyển tiếp gói tin dựa trên tên miền. (Sai)
Lời giải: IPv4 dùng 32 bit (IPv6 mới là 128 bit); Switch hoạt động theo địa chỉ MAC.
                        </div>
                    </div>
                </div>

                <!-- Chế độ nhập: File Word, Paste Text, hoặc Soạn Trực Tiếp -->
                <div class="azota-mode-tabs">
                    <button type="button" class="azota-tab-btn active" id="tab-btn-azota-word">Tải File Word (.docx)</button>
                    <button type="button" class="azota-tab-btn" id="tab-btn-azota-text">Dán Văn Bản (Paste Text)</button>
                    <button type="button" class="azota-tab-btn" id="tab-btn-azota-manual">Soạn Trực Tiếp (TN &amp; Đúng/Sai)</button>
                </div>

                <!-- Khung 1: Upload File Word -->
                <div id="pane-azota-word">
                    <div class="azota-dropzone" id="azota-dropzone">
                        <div class="dropzone-title">Kéo &amp; thả file Word (.docx) vào đây, hoặc nhấn để chọn file</div>
                        <div class="dropzone-sub">Tự động nhận diện cả Phần I (A/B/C/D) và Phần II (Đúng/Sai a, b, c, d)</div>
                        <input type="file" id="azota-file-input" accept=".docx" style="display:none;">
                    </div>
                    <div id="azota-selected-file-name" style="font-size:0.9rem; color:#34d399; font-weight:600; margin-bottom:12px; display:none;"></div>
                </div>

                <!-- Khung 2: Paste Text -->
                <div id="pane-azota-text" class="hidden">
                    <div class="form-group">
                        <label>Dán toàn bộ nội dung đề thi (hỗ trợ cả Phần I A/B/C/D và Phần II Đúng/Sai):</label>
                        <textarea id="azota-raw-text" style="width:100%; min-height:150px; font-family:'JetBrains Mono', Consolas, monospace; font-size:0.85rem; background:var(--bg-secondary); border:1px solid var(--border-subtle); border-radius:var(--radius-sm); color:var(--text-primary); padding:12px;" placeholder="PHẦN I. Trắc nghiệm nhiều lựa chọn&#10;Câu 1: ...&#10;A. ... B. ... C. ... D. ...&#10;Đáp án: A&#10;&#10;PHẦN II. Trắc nghiệm đúng sai&#10;Câu 1: ...&#10;a) Mệnh đề 1 (Đúng)&#10;b) Mệnh đề 2 (Sai)&#10;c) Mệnh đề 3 (Đúng)&#10;d) Mệnh đề 4 (Sai)"></textarea>
                    </div>
                </div>

                <!-- Khung 3: Soạn trực tiếp -->
                <div id="pane-azota-manual" class="hidden" style="padding:12px 14px; background:rgba(15,23,42,0.55); border:1px dashed rgba(56,189,248,0.45); border-radius:10px; margin-bottom:10px;">
                    <div style="font-size:0.86rem; color:var(--text-secondary); margin-bottom:10px;">
                        Thêm trực tiếp từng câu <b>Trắc nghiệm 4 lựa chọn (A/B/C/D)</b> hoặc câu <b>Đúng / Sai (4 ý a, b, c, d)</b> ngay bên dưới:
                    </div>
                    <div style="display:flex; gap:10px; flex-wrap:wrap;">
                        <button type="button" class="lab-btn lab-btn-primary lab-btn-sm" id="btn-manual-add-mcq">+ Thêm câu Trắc nghiệm (A/B/C/D)</button>
                        <button type="button" class="lab-btn lab-btn-fix lab-btn-sm" id="btn-manual-add-tf">+ Thêm câu Đúng / Sai (a, b, c, d)</button>
                    </div>
                </div>

                <div class="sticky-form-actions" id="azota-parse-actions-row" style="display:flex; gap:10px; margin-top:12px;">
                    <button type="button" class="btn-primary" id="btn-parse-azota-exam" style="background:#0284c7; border-color:#38bdf8;">
                        Phân Tích &amp; Xem Trước Đề Thi
                    </button>
                    <button type="button" class="btn-secondary" id="btn-cancel-create-quiz">Hủy</button>
                </div>

                <!-- Khu vực Xem trước & Chỉnh sửa câu hỏi (MCQ + Đúng/Sai) -->
                <div class="azota-preview-container hidden" id="azota-preview-area">
                    <div class="azota-preview-header" style="flex-wrap:wrap; gap:10px;">
                        <div>
                            <div class="azota-preview-title" id="azota-preview-summary">Danh sách câu hỏi</div>
                            <small style="color:var(--text-muted);">Chỉnh sửa nội dung, chọn đáp án A/B/C/D hoặc bật Đúng/Sai cho từng ý trước khi giao lớp</small>
                        </div>
                        <div style="display:flex; gap:8px; flex-wrap:wrap;">
                            <button type="button" class="lab-btn lab-btn-primary lab-btn-sm" id="btn-preview-add-mcq">+ Thêm câu A/B/C/D</button>
                            <button type="button" class="lab-btn lab-btn-fix lab-btn-sm" id="btn-preview-add-tf">+ Thêm câu Đúng / Sai</button>
                        </div>
                    </div>

                    <div style="display:grid; grid-template-columns:2fr 1fr 1fr; gap:12px; margin-bottom:16px;">
                        <div class="form-group">
                            <label>Tiêu đề đề thi *</label>
                            <input type="text" id="quiz-exam-title-input" placeholder="Ví dụ: Đề khảo sát Tin học 12 - Lần 1">
                        </div>
                        <div class="form-group">
                            <label>Thời gian làm bài (Phút) *</label>
                            <input type="number" id="quiz-exam-duration-input" value="45" min="5" max="180">
                        </div>
                        <div class="form-group">
                            <label>Hạn nộp (Không bắt buộc)</label>
                            <input type="datetime-local" id="quiz-exam-deadline-input">
                        </div>
                    </div>

                    <div id="azota-preview-questions-list">
                        <!-- Danh sách câu hỏi injected via JS -->
                    </div>

                    <div style="margin-top:20px; display:flex; gap:12px;">
                        <button type="button" class="btn-primary" id="btn-publish-quiz-exam" style="flex:1; padding:12px; font-weight:700; font-size:1rem; background:#10b981; border-color:#059669;">
                            Xuất Bản &amp; Giao Đề Thi Cho Cả Lớp
                        </button>
                    </div>
                </div>
            </div>

            <!-- FORM 2: TẠO BÀI TẬP LẬP TRÌNH (PYTHON) -->
            <div class="create-assignment-box hidden" id="box-create-assignment">
                <h3 style="margin:0 0 12px; color:var(--accent-secondary); font-size:1.1rem;">Giao Bài Tập Lập Trình (Python)</h3>
                <div class="form-group">
                    <label>Tiêu đề bài tập *</label>
                    <input type="text" id="asg-title" placeholder="Ví dụ: Tổng hai số a + b">
                </div>
                <div class="form-group">
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
                        <label style="margin:0;">Đề bài chi tiết (Hỗ trợ Markdown &amp; công thức Toán) *</label>
                        <button type="button" class="btn-secondary" id="btn-preview-asg-desc" style="padding:3px 10px; font-size:0.78rem;">Xem trước đề</button>
                    </div>
                    <textarea id="asg-desc" style="width:100%; min-height:92px; background:var(--bg-secondary); border:1px solid var(--border-subtle); border-radius:var(--radius-sm); color:var(--text-primary); padding:10px;" placeholder="Mô tả đề bài, ví dụ Input/Output..."></textarea>
                    <div id="asg-desc-preview-box" class="hidden" style="margin-top:8px; padding:10px 14px; border-radius:8px; border:1px solid var(--border); background:var(--bg-secondary); font-size:0.9rem;"></div>
                </div>
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
                    <div class="form-group">
                        <label>Giới hạn thời gian mỗi test (giây, mặc định 1.0)</label>
                        <input type="number" id="asg-time-limit" value="1.0" step="0.5" min="0.5" max="5.0" lang="en">
                    </div>
                    <div class="form-group">
                        <label>Hạn nộp (để trống = Không hạn nộp)</label>
                        <input type="datetime-local" id="asg-deadline">
                    </div>
                </div>

                <div style="margin: 12px 0;">
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
                        <label style="font-weight:600; color:var(--text-secondary);">Bộ Test Cases Chấm Điểm *</label>
                        <button type="button" class="btn-secondary" id="btn-add-testcase" style="padding:4px 10px; font-size:0.8rem;">+ Thêm Test Case</button>
                    </div>
                    <div style="font-size:0.78rem; color:var(--text-muted); margin-bottom:8px;">
                        Mỗi dòng ở ô Input là dữ liệu nhập từ bàn phím (stdin); nhiều số trên 1 dòng cách nhau bằng dấu cách. Ô Expected Output là kết quả chuẩn cần in ra.
                    </div>
                    <div id="test-cases-container">
                        <div class="test-case-item" data-idx="0">
                            <div class="test-case-grid">
                                <div>
                                    <small style="color:var(--text-muted); display:block; margin-bottom:4px;">Input (Đầu vào):</small>
                                    <textarea class="tc-input" placeholder="Ví dụ: 2 3"></textarea>
                                </div>
                                <div>
                                    <small style="color:var(--text-muted); display:block; margin-bottom:4px;">Expected Output (Đầu ra kỳ vọng):</small>
                                    <textarea class="tc-output" placeholder="Ví dụ: 5"></textarea>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>

                <div class="sticky-form-actions" style="display:flex; gap:10px; margin-top:12px;">
                    <button class="btn-primary" id="btn-submit-create-assignment" style="flex:1;">Giao Cho Cả Lớp</button>
                    <button class="btn-secondary" id="btn-cancel-create-assignment" style="flex:none; padding:10px 20px;">Hủy</button>
                </div>
            </div>

            <!-- Danh sách bài tập đã giao -->
            <div class="assignments-list-container" id="teacher-assignments-list">
                ${assignments.length === 0 ? `
                    <div class="folder-placeholder" style="padding:30px; text-align:center;">
                        Chưa có bài tập nào được giao. Hãy chọn <b>Tải Đề Trắc Nghiệm</b> hoặc <b>Giao Bài Code</b> ở trên để tạo bài!
                    </div>
                ` : assignments.map((a, idx) => {
                    const isQuiz = a.assignment_type === 'quiz';
                    const isExpired = a.deadline && new Date(a.deadline) < new Date();
                    const deadlineBadge = a.deadline 
                        ? `<span class="deadline-badge ${isExpired ? 'deadline-expired' : 'deadline-active'}">
                            ${isExpired ? 'Đã hết hạn' : 'Hạn: ' + new Date(a.deadline).toLocaleString('vi-VN')}
                           </span>`
                        : `<span class="deadline-badge deadline-active">Không hạn nộp</span>`;

                    const tfCnt = Number(a.true_false_count || 0);
                    const mcqCnt = Number(a.mcq_count ?? Math.max(0, (a.question_count || 0) - tfCnt));
                    const quizCountLabel = tfCnt > 0 ? `${mcqCnt} TN + ${tfCnt} Đ/S` : `${a.question_count || 0} câu`;
                    const typeBadge = isQuiz 
                        ? `<span style="background:rgba(56,189,248,0.15); color:#7dd3fc; border:1px solid #38bdf8; padding:2px 8px; border-radius:4px; font-size:0.75rem; font-weight:700;">Trắc nghiệm (${quizCountLabel})</span>`
                        : `<span style="background:rgba(16,185,129,0.15); color:#34d399; border:1px solid #10b981; padding:2px 8px; border-radius:4px; font-size:0.75rem; font-weight:700;">Lập trình Python</span>`;

                    const tcPreviewHtml = (!isQuiz && Array.isArray(a.test_cases) && a.test_cases.length > 0) ? `
                        <div class="hidden" id="teacher-tc-preview-${a.id}" style="margin-top:10px; padding:10px 12px; background:rgba(7,16,31,0.75); border:1px solid var(--border); border-radius:8px; font-size:0.8rem;">
                            <div style="font-weight:700; color:var(--accent-secondary); margin-bottom:6px;">Chi tiết bộ Test Cases (${a.test_cases.length} test):</div>
                            ${a.test_cases.map((tc, tIdx) => `
                                <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:6px; font-family:'JetBrains Mono',monospace;">
                                    <div style="background:#0d1117; padding:6px 8px; border-radius:4px;"><b>Test ${tIdx + 1} Input:</b> ${escapeHtml(tc.input || '(trống)')}</div>
                                    <div style="background:#0d1117; padding:6px 8px; border-radius:4px;"><b>Output:</b> ${escapeHtml(tc.expected_output || '(trống)')}</div>
                                </div>
                            `).join('')}
                        </div>
                    ` : '';

                    return `
                        <div class="assignment-card tp-asg-item" data-asg-type="${isQuiz ? 'quiz' : 'code'}" data-asg-status="${isExpired ? 'expired' : 'active'}" data-asg-title="${escapeHtml((a.title || '').toLowerCase())}" style="flex-direction:column; align-items:stretch;">
                            <div style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap;">
                                <div class="assignment-main-info">
                                    <div class="assignment-card-title">
                                        <span>${escapeHtml(a.title)}</span>
                                        <div style="display:flex; gap:6px; align-items:center;">
                                            ${typeBadge}
                                            ${deadlineBadge}
                                        </div>
                                    </div>
                                    <div class="assignment-meta-row">
                                        ${isQuiz 
                                            ? `<span>Thời gian: ${a.duration_minutes || 45} phút</span><span>${a.question_count || 0} câu hỏi</span>`
                                            : `<span>Giới hạn: ${Number(a.time_limit || 1.0).toFixed(1)} giây/test</span><span>${a.test_cases_count || 0} test</span>`
                                        }
                                        <span style="color:#10b981; font-weight:600;">Đã nộp: ${a.submitted_count || 0} học sinh</span>
                                    </div>
                                </div>
                                <div style="display:flex; gap:8px; align-items:center;">
                                    ${!isQuiz ? `
                                        <button type="button" class="btn-secondary" style="padding:6px 12px; font-size:0.82rem;" onclick="document.getElementById('teacher-tc-preview-${a.id}')?.classList.toggle('hidden')">
                                            Xem bộ test
                                        </button>
                                    ` : ''}
                                    <button class="btn-secondary" style="padding:6px 14px; font-size:0.85rem;" onclick="viewAssignmentSubmissions(${a.id}, '${escapeHtml(a.title)}', '${a.assignment_type || 'code'}')">
                                        Xem Điểm Số
                                    </button>
                                    <button class="btn-danger" style="padding:6px 12px; font-size:0.85rem;" onclick="deleteAssignment(${a.id}, '${escapeHtml(a.title)}')" title="Xóa bài tập">
                                        Xóa
                                    </button>
                                </div>
                            </div>
                            ${tcPreviewHtml}
                        </div>
                    `;
                }).join('')}
            </div>
        `;

        // Lọc & tìm kiếm bài tập
        let activeAsgFilter = 'all';
        const applyAsgFilter = () => {
            const q = (document.getElementById('tp-assignment-search')?.value || '').trim().toLowerCase();
            document.querySelectorAll('#teacher-assignments-list .tp-asg-item').forEach(card => {
                const t = card.dataset.asgType || 'code';
                const st = card.dataset.asgStatus || 'active';
                const titleStr = card.dataset.asgTitle || '';
                let ok = true;
                if (activeAsgFilter === 'code') ok = t === 'code';
                else if (activeAsgFilter === 'quiz') ok = t === 'quiz';
                else if (activeAsgFilter === 'active') ok = st === 'active';
                else if (activeAsgFilter === 'expired') ok = st === 'expired';
                if (ok && q) ok = titleStr.includes(q);
                card.style.display = ok ? '' : 'none';
            });
        };
        document.querySelectorAll('#tp-assignment-filters .tp-filter-pill').forEach(pill => {
            pill.addEventListener('click', () => {
                document.querySelectorAll('#tp-assignment-filters .tp-filter-pill').forEach(p => p.classList.remove('active'));
                pill.classList.add('active');
                activeAsgFilter = pill.dataset.asgFilter || 'all';
                applyAsgFilter();
            });
        });
        document.getElementById('tp-assignment-search')?.addEventListener('input', applyAsgFilter);

        // Wire Code Form Events
        const boxCreateCode = document.getElementById('box-create-assignment');
        const boxCreateQuiz = document.getElementById('box-create-quiz');
        const btnToggleCode = document.getElementById('btn-toggle-create-assignment');
        const btnToggleQuiz = document.getElementById('btn-toggle-create-quiz');
        const btnCancelCode = document.getElementById('btn-cancel-create-assignment');
        const btnAddTc = document.getElementById('btn-add-testcase');
        const btnSubmitCode = document.getElementById('btn-submit-create-assignment');

        btnToggleCode.addEventListener('click', () => {
            boxCreateQuiz.classList.add('hidden');
            boxCreateCode.classList.toggle('hidden');
        });

        btnToggleQuiz.addEventListener('click', () => {
            boxCreateCode.classList.add('hidden');
            boxCreateQuiz.classList.toggle('hidden');
        });

        btnCancelCode.addEventListener('click', () => boxCreateCode.classList.add('hidden'));

        document.getElementById('btn-preview-asg-desc')?.addEventListener('click', () => {
            const box = document.getElementById('asg-desc-preview-box');
            const raw = document.getElementById('asg-desc')?.value || '';
            if (!box) return;
            const nowHidden = box.classList.toggle('hidden');
            if (!nowHidden) {
                box.innerHTML = raw.trim() ? renderMarkdown(raw) : '<span style="color:var(--text-muted);">(Chưa nhập nội dung đề bài)</span>';
                renderMath(box);
            }
        });

        // Wire Azota Exam Events
        initAzotaCreatorEvents(cls);

        btnAddTc.addEventListener('click', () => {
            const container = document.getElementById('test-cases-container');
            const item = document.createElement('div');
            item.className = 'test-case-item';
            item.innerHTML = `
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
                    <span style="font-size:0.8rem; color:var(--text-muted);">Test case tiếp theo:</span>
                    <button type="button" style="background:none; border:none; color:#ef4444; cursor:pointer; font-size:0.8rem;" onclick="this.closest('.test-case-item').remove()">Xóa test</button>
                </div>
                <div class="test-case-grid">
                    <div>
                        <textarea class="tc-input" placeholder="Input..."></textarea>
                    </div>
                    <div>
                        <textarea class="tc-output" placeholder="Expected Output..."></textarea>
                    </div>
                </div>
            `;
            container.appendChild(item);
        });

        btnSubmitCode.addEventListener('click', () => submitCreateAssignment(cls));

    } catch (e) {
        pane.innerHTML = `<div style="color: #ef4444; padding: 20px;">Lỗi: ${e.message}</div>`;
    }
}

// ============================================================================
// AZOTA EXAM CREATOR (WORD, TEXT & MANUAL EDITOR — MCQ + ĐÚNG/SAI)
// ============================================================================

let currentParsedQuizQuestions = [];

window.isTFQuestion = function(q) {
    if (!q) return false;
    const t = String(q.type || '').toLowerCase();
    if (t === 'true_false' || t === 'tf' || t === 'dung_sai') return true;
    return Array.isArray(q.statements) && q.statements.length > 0;
};

window.calcTFRatio = function(matched, total) {
    if (!total || matched <= 0) return 0;
    if (total === 4) {
        const curve = [0, 0.1, 0.25, 0.5, 1.0];
        return curve[Math.min(4, Math.max(0, matched))] || 0;
    }
    return Math.min(total, Math.max(0, matched)) / total;
};

window.isQuizQuestionAnswered = function(q, ansVal) {
    if (window.isTFQuestion(q)) {
        if (!ansVal || typeof ansVal !== 'object') return false;
        const stmts = q.statements || [];
        if (stmts.length === 0) return false;
        let cnt = 0;
        for (let i = 0; i < stmts.length; i++) {
            if (typeof ansVal[String(i)] === 'boolean') cnt++;
        }
        return cnt === stmts.length;
    }
    return ansVal !== undefined && ansVal !== null && ansVal !== '';
};

window.getTFAnsweredCount = function(q, ansVal) {
    if (!ansVal || typeof ansVal !== 'object') return 0;
    const stmts = q.statements || [];
    let cnt = 0;
    for (let i = 0; i < stmts.length; i++) {
        if (typeof ansVal[String(i)] === 'boolean') cnt++;
    }
    return cnt;
};

window.formatTFPaletteText = function(q, ansVal) {
    const stmts = q.statements || [];
    if (!ansVal || typeof ansVal !== 'object') return '-';
    let cnt = 0;
    let compact = '';
    for (let i = 0; i < stmts.length; i++) {
        const v = ansVal[String(i)];
        if (typeof v === 'boolean') {
            cnt++;
            compact += v ? 'Đ' : 'S';
        } else {
            compact += '·';
        }
    }
    if (cnt === 0) return '-';
    return cnt === stmts.length ? compact : `${cnt}/${stmts.length}`;
};

function createEmptyMcqQuestion(nextId) {
    return {
        id: nextId,
        type: 'mcq',
        question: '',
        options: ['', '', '', ''],
        statements: [],
        answer: 0,
        explanation: '',
    };
}

function createEmptyTFQuestion(nextId) {
    return {
        id: nextId,
        type: 'true_false',
        question: '',
        options: [],
        statements: [
            { text: '', answer: true },
            { text: '', answer: false },
            { text: '', answer: true },
            { text: '', answer: false },
        ],
        answer: 0,
        explanation: '',
    };
}

function normalizeDraftQuestionClient(q, idx) {
    if (window.isTFQuestion(q)) {
        const stmts = (q.statements || []).map(s => ({
            text: typeof s === 'string' ? s : String(s?.text || ''),
            answer: typeof s === 'object' ? Boolean(s?.answer) : true,
        }));
        while (stmts.length < 2) stmts.push({ text: '', answer: false });
        return {
            id: idx + 1,
            type: 'true_false',
            question: String(q.question || ''),
            options: [],
            statements: stmts,
            answer: 0,
            explanation: String(q.explanation || ''),
        };
    }
    const opts = Array.isArray(q.options) ? q.options.map(o => String(o || '')) : ['', '', '', ''];
    while (opts.length < 4) opts.push('');
    return {
        id: idx + 1,
        type: 'mcq',
        question: String(q.question || ''),
        options: opts,
        statements: [],
        answer: q.answer !== null && q.answer !== undefined ? Number(q.answer) : 0,
        explanation: String(q.explanation || ''),
    };
}

function initAzotaCreatorEvents(cls) {
    const btnToggleGuide = document.getElementById('btn-toggle-azota-guide');
    const guideBody = document.getElementById('azota-guide-body');
    const guideArrow = document.getElementById('azota-guide-arrow');
    const btnCopySample = document.getElementById('btn-copy-azota-sample');

    btnToggleGuide?.addEventListener('click', () => {
        const isHidden = guideBody.classList.toggle('hidden');
        if (guideArrow) guideArrow.textContent = isHidden ? '▼' : '▲';
    });

    btnCopySample?.addEventListener('click', () => {
        const sampleText = `PHẦN I. Câu trắc nghiệm nhiều phương án lựa chọn
Câu 1: Thiết bị nào sau đây dùng để kết nối mạng cục bộ LAN?
A. Chuột máy tính
B. Switch
C. Bàn phím
D. Tai nghe
Đáp án: B
Lời giải: Switch là thiết bị chuyển mạch đóng vai trò kết nối các thiết bị trong mạng LAN.

Câu 2: Giao thức nào truyền tải siêu văn bản an toàn có mã hóa?
A. HTTP
B. FTP
C. HTTPS
D. SMTP
Đáp án: C
Lời giải: HTTPS (Hypertext Transfer Protocol Secure) sử dụng SSL/TLS để mã hóa dữ liệu.

PHẦN II. Câu trắc nghiệm đúng sai
Câu 1: Xét các phát biểu về giao thức mạng và an toàn thông tin:
a) HTTPS sử dụng TLS/SSL để mã hóa dữ liệu truyền tải. (Đúng)
b) Địa chỉ IPv4 có độ dài 128 bit. (Sai)
c) Tường lửa (Firewall) giúp kiểm soát lưu lượng mạng ra vào. (Đúng)
d) Switch chuyển tiếp gói tin dựa trên tên miền. (Sai)
Lời giải: IPv4 dùng 32 bit (IPv6 mới là 128 bit); Switch hoạt động theo địa chỉ MAC.`;
        navigator.clipboard?.writeText(sampleText).catch(() => {});
        showToast('Đã copy mẫu đề (gồm Trắc nghiệm & Đúng/Sai) vào clipboard!');
        const txtArea = document.getElementById('azota-raw-text');
        if (txtArea) txtArea.value = sampleText;
    });

    // Tab switch (Word vs Text vs Manual)
    const tabWord = document.getElementById('tab-btn-azota-word');
    const tabText = document.getElementById('tab-btn-azota-text');
    const tabManual = document.getElementById('tab-btn-azota-manual');
    const paneWord = document.getElementById('pane-azota-word');
    const paneText = document.getElementById('pane-azota-text');
    const paneManual = document.getElementById('pane-azota-manual');
    const parseBtn = document.getElementById('btn-parse-azota-exam');

    const switchAzotaTab = (mode) => {
        [tabWord, tabText, tabManual].forEach(b => b?.classList.remove('active'));
        [paneWord, paneText, paneManual].forEach(p => p?.classList.add('hidden'));
        if (mode === 'word') {
            tabWord?.classList.add('active');
            paneWord?.classList.remove('hidden');
            if (parseBtn) parseBtn.style.display = '';
        } else if (mode === 'text') {
            tabText?.classList.add('active');
            paneText?.classList.remove('hidden');
            if (parseBtn) parseBtn.style.display = '';
        } else {
            tabManual?.classList.add('active');
            paneManual?.classList.remove('hidden');
            if (parseBtn) parseBtn.style.display = 'none';
            if (!currentParsedQuizQuestions || currentParsedQuizQuestions.length === 0) {
                currentParsedQuizQuestions = [createEmptyMcqQuestion(1), createEmptyTFQuestion(2)];
            }
            renderAzotaQuestionsPreview(currentParsedQuizQuestions, false);
        }
    };

    tabWord?.addEventListener('click', () => switchAzotaTab('word'));
    tabText?.addEventListener('click', () => switchAzotaTab('text'));
    tabManual?.addEventListener('click', () => switchAzotaTab('manual'));

    const addQuestionToAzotaDraft = (kind) => {
        syncAzotaPreviewInputs();
        const nextId = (currentParsedQuizQuestions?.length || 0) + 1;
        const item = kind === 'true_false' ? createEmptyTFQuestion(nextId) : createEmptyMcqQuestion(nextId);
        currentParsedQuizQuestions.push(item);
        renderAzotaQuestionsPreview(currentParsedQuizQuestions, false);
        const lastCard = document.getElementById(`azota-card-${currentParsedQuizQuestions.length - 1}`);
        if (lastCard) {
            scrollWithinContainer(document.getElementById('teacher-main') || document.getElementById('classroom-modal-body'), lastCard, { block: 'center' });
        }
    };

    document.getElementById('btn-manual-add-mcq')?.addEventListener('click', () => addQuestionToAzotaDraft('mcq'));
    document.getElementById('btn-manual-add-tf')?.addEventListener('click', () => addQuestionToAzotaDraft('true_false'));
    document.getElementById('btn-preview-add-mcq')?.addEventListener('click', () => addQuestionToAzotaDraft('mcq'));
    document.getElementById('btn-preview-add-tf')?.addEventListener('click', () => addQuestionToAzotaDraft('true_false'));

    // File input & Dropzone
    const dropzone = document.getElementById('azota-dropzone');
    const fileInput = document.getElementById('azota-file-input');
    const fileNameDisplay = document.getElementById('azota-selected-file-name');
    let selectedWordFile = null;

    dropzone?.addEventListener('click', () => fileInput.click());

    fileInput?.addEventListener('change', (e) => {
        if (e.target.files && e.target.files[0]) {
            selectedWordFile = e.target.files[0];
            if (fileNameDisplay) {
                fileNameDisplay.textContent = `Đã chọn file: ${selectedWordFile.name} (${Math.round(selectedWordFile.size / 1024)} KB)`;
                fileNameDisplay.style.display = 'block';
            }
        }
    });

    dropzone?.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropzone.classList.add('dragover');
    });

    dropzone?.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));

    dropzone?.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('dragover');
        if (e.dataTransfer.files && e.dataTransfer.files[0]) {
            selectedWordFile = e.dataTransfer.files[0];
            if (fileNameDisplay) {
                fileNameDisplay.textContent = `Đã chọn file: ${selectedWordFile.name} (${Math.round(selectedWordFile.size / 1024)} KB)`;
                fileNameDisplay.style.display = 'block';
            }
        }
    });

    // Cancel Button
    document.getElementById('btn-cancel-create-quiz')?.addEventListener('click', () => {
        document.getElementById('box-create-quiz').classList.add('hidden');
    });

    // Parse Button
    document.getElementById('btn-parse-azota-exam')?.addEventListener('click', async () => {
        const isWordTab = tabWord.classList.contains('active');
        const btnParse = document.getElementById('btn-parse-azota-exam');

        try {
            btnParse.disabled = true;
            btnParse.innerHTML = 'Đang phân tích câu hỏi &amp; đáp án...';

            let result = null;
            if (isWordTab) {
                if (!selectedWordFile) {
                    alert("Vui lòng chọn 1 file Word (.docx) đề thi.");
                    return;
                }
                const formData = new FormData();
                formData.append('file', selectedWordFile);

                const headers = {};
                if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

                const res = await fetch(`${API_BASE}/api/classroom/teacher/upload-exam-word`, {
                    method: 'POST',
                    headers,
                    body: formData
                });
                result = await res.json();
                if (!res.ok) throw new Error(result.detail || 'Lỗi đọc file Word');
            } else {
                const text = document.getElementById('azota-raw-text').value.trim();
                if (!text) {
                    alert("Vui lòng dán nội dung đề thi vào khung văn bản.");
                    return;
                }
                result = await apiPost('/api/classroom/teacher/parse-exam-text', { text });
            }

            currentParsedQuizQuestions = (result.questions || []).map((q, idx) => normalizeDraftQuestionClient(q, idx));
            if (currentParsedQuizQuestions.length === 0) {
                alert("Không bóc tách được câu hỏi nào. Vui lòng xem lại hướng dẫn định dạng đề thi.");
                return;
            }

            const mcqCnt = currentParsedQuizQuestions.filter(q => !window.isTFQuestion(q)).length;
            const tfCnt = currentParsedQuizQuestions.filter(q => window.isTFQuestion(q)).length;
            showToast(`Đã nhận diện ${currentParsedQuizQuestions.length} câu (${mcqCnt} A/B/C/D • ${tfCnt} Đúng/Sai)!`);
            renderAzotaQuestionsPreview(currentParsedQuizQuestions, true);

        } catch (err) {
            alert("Lỗi phân tích đề thi: " + err.message);
        } finally {
            btnParse.disabled = false;
            btnParse.innerHTML = 'Phân Tích & Xem Trước Đề Thi';
        }
    });

    // Publish Quiz Button
    document.getElementById('btn-publish-quiz-exam')?.addEventListener('click', () => publishAzotaQuizExam(cls));
}

function syncAzotaPreviewInputs() {
    const list = document.getElementById('azota-preview-questions-list');
    if (!list) return;
    list.querySelectorAll('[data-az-qidx]').forEach(el => {
        const qIdx = parseInt(el.dataset.azQidx, 10);
        const q = currentParsedQuizQuestions[qIdx];
        if (!q) return;
        const field = el.dataset.azField;
        if (field === 'question') q.question = el.value;
        else if (field === 'explanation') q.explanation = el.value;
        else if (field === 'option') {
            const oi = parseInt(el.dataset.azOpt, 10);
            if (!Array.isArray(q.options)) q.options = ['', '', '', ''];
            q.options[oi] = el.value;
        } else if (field === 'statement') {
            const si = parseInt(el.dataset.azStmt, 10);
            if (Array.isArray(q.statements) && q.statements[si]) {
                q.statements[si].text = el.value;
            }
        }
    });
}

function renderAzotaQuestionsPreview(questions, shouldScroll = false) {
    const area = document.getElementById('azota-preview-area');
    const list = document.getElementById('azota-preview-questions-list');
    const summary = document.getElementById('azota-preview-summary');

    area.classList.remove('hidden');
    const mcqCnt = questions.filter(q => !window.isTFQuestion(q)).length;
    const tfCnt = questions.filter(q => window.isTFQuestion(q)).length;
    summary.textContent = tfCnt > 0
        ? `Tổng ${questions.length} câu hỏi (${mcqCnt} Trắc nghiệm A/B/C/D • ${tfCnt} Đúng / Sai)`
        : `Tổng ${questions.length} câu hỏi trắc nghiệm`;

    const optLabels = ['A', 'B', 'C', 'D'];
    const tfLabels = ['a', 'b', 'c', 'd', 'e', 'f'];

    list.innerHTML = questions.map((q, qIdx) => {
        const isTF = window.isTFQuestion(q);
        if (isTF) {
            const stmts = q.statements || [];
            return `
                <div class="azota-q-card tf-q-card" id="azota-card-${qIdx}">
                    <div class="azota-q-card-header" style="flex-wrap:wrap; gap:8px;">
                        <div style="display:flex; align-items:center; gap:8px;">
                            <span class="azota-q-num">Câu ${qIdx + 1}:</span>
                            <span class="q-type-pill q-type-tf">Phần II • Đúng / Sai (${stmts.length} ý)</span>
                        </div>
                        <div style="display:flex; align-items:center; gap:6px;">
                            <button type="button" class="lab-btn lab-btn-sm" onclick="addAzotaTFStatement(${qIdx})">+ Thêm ý</button>
                            <button type="button" class="lab-btn lab-btn-danger lab-btn-sm" onclick="removeAzotaQuestion(${qIdx})">Xóa câu</button>
                        </div>
                    </div>
                    <textarea class="lab-input" data-az-qidx="${qIdx}" data-az-field="question" rows="2" style="width:100%; margin-bottom:10px;" placeholder="Nhập đề dẫn / tình huống chung cho các mệnh đề a, b, c, d...">${escapeHtml(q.question || '')}</textarea>
                    <div class="tf-editor-list">
                        ${stmts.map((st, si) => `
                            <div class="tf-editor-row">
                                <span class="tf-stmt-letter">${tfLabels[si] || (si + 1)})</span>
                                <input type="text" class="lab-input" style="flex:1;" data-az-qidx="${qIdx}" data-az-field="statement" data-az-stmt="${si}" value="${escapeHtml(st.text || '')}" placeholder="Nhập nội dung mệnh đề ${tfLabels[si] || (si + 1)}...">
                                <div class="tf-toggle-group">
                                    <button type="button" class="tf-toggle-btn ${st.answer ? 'active-true' : ''}" onclick="setAzotaTFAnswer(${qIdx}, ${si}, true)">Đúng</button>
                                    <button type="button" class="tf-toggle-btn ${!st.answer ? 'active-false' : ''}" onclick="setAzotaTFAnswer(${qIdx}, ${si}, false)">Sai</button>
                                </div>
                                ${stmts.length > 1 ? `<button type="button" class="tf-del-stmt-btn" onclick="removeAzotaTFStatement(${qIdx}, ${si})" title="Xóa mệnh đề này">×</button>` : ''}
                            </div>
                        `).join('')}
                    </div>
                    <input type="text" class="lab-input" data-az-qidx="${qIdx}" data-az-field="explanation" style="width:100%; margin-top:10px;" value="${escapeHtml(q.explanation || '')}" placeholder="Lời giải chi tiết (tùy chọn)...">
                </div>
            `;
        }

        const correctAns = q.answer !== null && q.answer !== undefined ? Number(q.answer) : 0;
        const opts = q.options || ['', '', '', ''];
        return `
            <div class="azota-q-card" id="azota-card-${qIdx}">
                <div class="azota-q-card-header" style="flex-wrap:wrap; gap:8px;">
                    <div style="display:flex; align-items:center; gap:8px;">
                        <span class="azota-q-num">Câu ${qIdx + 1}:</span>
                        <span class="q-type-pill q-type-mcq">Phần I • A/B/C/D</span>
                    </div>
                    <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
                        <div class="azota-opt-btn-group">
                            <span class="azota-opt-pick-label">Đáp án đúng:</span>
                            ${optLabels.map((lab, optIdx) => `
                                <button type="button" class="azota-opt-pick-btn ${correctAns === optIdx ? 'selected' : ''}" 
                                    onclick="pickAzotaCorrectAnswer(${qIdx}, ${optIdx})" title="Chọn ${lab} làm đáp án đúng">
                                    ${lab}
                                </button>
                            `).join('')}
                        </div>
                        <button type="button" class="lab-btn lab-btn-danger lab-btn-sm" onclick="removeAzotaQuestion(${qIdx})">Xóa câu</button>
                    </div>
                </div>
                <textarea class="lab-input" data-az-qidx="${qIdx}" data-az-field="question" rows="2" style="width:100%; margin-bottom:10px;" placeholder="Nhập nội dung câu hỏi...">${escapeHtml(q.question || '')}</textarea>
                <div class="tp-exam-opts-grid">
                    ${[0, 1, 2, 3].map(optIdx => `
                        <div style="display:flex; align-items:center; gap:6px;">
                            <span style="font-weight:700; color:${correctAns === optIdx ? '#34d399' : '#fbbf24'};">${optLabels[optIdx]}.</span>
                            <input type="text" class="lab-input" style="flex:1; ${correctAns === optIdx ? 'border-color:#10b981;' : ''}" data-az-qidx="${qIdx}" data-az-field="option" data-az-opt="${optIdx}" value="${escapeHtml(opts[optIdx] || '')}" placeholder="Phương án ${optLabels[optIdx]}">
                        </div>
                    `).join('')}
                </div>
                <input type="text" class="lab-input" data-az-qidx="${qIdx}" data-az-field="explanation" style="width:100%; margin-top:10px;" value="${escapeHtml(q.explanation || '')}" placeholder="Lời giải chi tiết (tùy chọn)...">
            </div>
        `;
    }).join('');

    list.querySelectorAll('[data-az-qidx]').forEach(el => {
        el.addEventListener('input', syncAzotaPreviewInputs);
    });

    if (shouldScroll) {
        scrollWithinContainer(document.getElementById('teacher-main') || document.getElementById('classroom-modal-body'), area, { block: 'start', offset: 16 });
    }
}

window.pickAzotaCorrectAnswer = function(qIdx, optIdx) {
    syncAzotaPreviewInputs();
    if (currentParsedQuizQuestions[qIdx]) {
        currentParsedQuizQuestions[qIdx].answer = optIdx;
        renderAzotaQuestionsPreview(currentParsedQuizQuestions, false);
    }
};

window.setAzotaTFAnswer = function(qIdx, stmtIdx, boolVal) {
    syncAzotaPreviewInputs();
    const q = currentParsedQuizQuestions[qIdx];
    if (q && Array.isArray(q.statements) && q.statements[stmtIdx]) {
        q.statements[stmtIdx].answer = Boolean(boolVal);
        renderAzotaQuestionsPreview(currentParsedQuizQuestions, false);
    }
};

window.addAzotaTFStatement = function(qIdx) {
    syncAzotaPreviewInputs();
    const q = currentParsedQuizQuestions[qIdx];
    if (q && Array.isArray(q.statements) && q.statements.length < 6) {
        q.statements.push({ text: '', answer: true });
        renderAzotaQuestionsPreview(currentParsedQuizQuestions, false);
    }
};

window.removeAzotaTFStatement = function(qIdx, stmtIdx) {
    syncAzotaPreviewInputs();
    const q = currentParsedQuizQuestions[qIdx];
    if (q && Array.isArray(q.statements) && q.statements.length > 1) {
        q.statements.splice(stmtIdx, 1);
        renderAzotaQuestionsPreview(currentParsedQuizQuestions, false);
    }
};

window.removeAzotaQuestion = function(qIdx) {
    syncAzotaPreviewInputs();
    currentParsedQuizQuestions.splice(qIdx, 1);
    renderAzotaQuestionsPreview(currentParsedQuizQuestions, false);
};

async function publishAzotaQuizExam(cls) {
    syncAzotaPreviewInputs();
    const title = document.getElementById('quiz-exam-title-input').value.trim();
    const duration = parseInt(document.getElementById('quiz-exam-duration-input').value) || 45;
    const deadline = document.getElementById('quiz-exam-deadline-input').value || null;

    if (!title) {
        alert("Vui lòng nhập tiêu đề cho đề thi trắc nghiệm.");
        document.getElementById('quiz-exam-title-input').focus();
        return;
    }

    const cleanedQuestions = (currentParsedQuizQuestions || [])
        .filter(q => (q.question || '').trim())
        .map((q, idx) => {
            if (window.isTFQuestion(q)) {
                return {
                    id: idx + 1,
                    type: 'true_false',
                    question: q.question.trim(),
                    statements: (q.statements || [])
                        .map(s => ({ text: String(s.text || '').trim(), answer: Boolean(s.answer) }))
                        .filter(s => s.text.length > 0),
                    options: [],
                    answer: 0,
                    explanation: (q.explanation || '').trim(),
                };
            }
            return {
                id: idx + 1,
                type: 'mcq',
                question: q.question.trim(),
                options: (q.options || []).map(o => String(o || '').trim()).filter(Boolean),
                statements: [],
                answer: Number(q.answer || 0),
                explanation: (q.explanation || '').trim(),
            };
        });

    if (cleanedQuestions.length === 0) {
        alert("Đề thi chưa có câu hỏi hợp lệ nào (hãy nhập nội dung câu hỏi).");
        return;
    }

    for (let i = 0; i < cleanedQuestions.length; i++) {
        const q = cleanedQuestions[i];
        if (q.type === 'true_false' && q.statements.length < 1) {
            alert(`Câu ${i + 1} (Đúng/Sai) cần nhập nội dung ít nhất 1 mệnh đề.`);
            return;
        }
        if (q.type === 'mcq' && q.options.length < 2) {
            alert(`Câu ${i + 1} cần nhập ít nhất 2 phương án trả lời.`);
            return;
        }
    }

    const mcqCnt = cleanedQuestions.filter(q => q.type !== 'true_false').length;
    const tfCnt = cleanedQuestions.filter(q => q.type === 'true_false').length;
    const descStr = tfCnt > 0
        ? `Đề thi gồm ${cleanedQuestions.length} câu (${mcqCnt} trắc nghiệm A/B/C/D + ${tfCnt} câu Đúng/Sai). Thời gian làm bài: ${duration} phút.`
        : `Đề thi trắc nghiệm gồm ${cleanedQuestions.length} câu hỏi. Thời gian làm bài: ${duration} phút.`;

    const btn = document.getElementById('btn-publish-quiz-exam');
    try {
        btn.disabled = true;
        btn.innerHTML = 'Đang xuất bản đề thi...';

        await apiPost(teacherApiUrl('/api/classroom/teacher/assignments/quiz', cls?.id), {
            title,
            description: descStr,
            duration_minutes: duration,
            deadline,
            questions: cleanedQuestions
        });

        currentParsedQuizQuestions = [];
        showToast(`Đã giao đề thi "${title}" thành công cho cả lớp!`);
        await Promise.all([loadTeacherAssignmentsPane(cls), refreshTeacherClassSummary()]);
        refreshAllClassroomFolders();
    } catch (e) {
        alert("Lỗi xuất bản đề thi: " + e.message);
    } finally {
        btn.disabled = false;
        btn.innerHTML = 'Xuất Bản & Giao Đề Thi Cho Cả Lớp';
    }
}

async function submitCreateAssignment(cls) {
    const title = document.getElementById('asg-title').value.trim();
    const description = document.getElementById('asg-desc').value.trim();
    const time_limit = parseFloat(document.getElementById('asg-time-limit').value) || 1.0;
    const deadline = document.getElementById('asg-deadline').value || null;

    if (!title || !description) {
        alert("Vui lòng nhập tiêu đề và đề bài.");
        return;
    }

    const test_cases = [];
    document.querySelectorAll('#test-cases-container .test-case-item').forEach(item => {
        const inp = item.querySelector('.tc-input').value;
        const out = item.querySelector('.tc-output').value;
        if (inp.trim() || out.trim()) {
            test_cases.push({ input: inp, expected_output: out });
        }
    });

    if (test_cases.length === 0) {
        alert("Vui lòng nhập ít nhất 1 test case để chấm bài.");
        return;
    }

    try {
        await apiPost(teacherApiUrl('/api/classroom/teacher/assignments', cls?.id), {
            title,
            description,
            time_limit,
            deadline,
            test_cases
        });
        showToast('Đã giao bài tập thành công cho cả lớp!');
        await Promise.all([loadTeacherAssignmentsPane(cls), refreshTeacherClassSummary()]);
        refreshAllClassroomFolders();
    } catch (e) {
        alert("Lỗi giao bài tập: " + e.message);
    }
}

async function viewAssignmentSubmissions(assignmentId, title, type = 'code', backTabOverride = null) {
    const backTab = backTabOverride || teacherPortalState.tab || 'assignments';
    const backLabel = backTab === 'overview' ? 'Tổng quan lớp học' : 'Giao bài & Đề thi';
    const pane = getTeacherWorkspacePane();
    if (!pane) return;

    teacherPortalState.subView = { type: 'assignment', assignmentId, title, assignmentType: type, backTab };
    const teacherMain = document.getElementById('teacher-main');
    if (teacherMain) teacherMain.scrollTo({ top: 0, behavior: 'smooth' });

    pane.innerHTML = `
        <div class="tp-breadcrumb-bar">
            <button type="button" class="tp-back-btn" onclick="goBackFromTeacherSubView()">← Quay lại ${backLabel}</button>
            <span class="tp-breadcrumb-trail">${backLabel} / <strong>Bảng điểm: ${escapeHtml(title)}</strong></span>
        </div>
        <div style="text-align:center; padding: 48px; color: var(--text-muted);">Đang tải danh sách bài nộp của học sinh...</div>
    `;

    try {
        const res = await apiGet(`/api/classroom/teacher/assignment/${assignmentId}/submissions`);
        const submissions = res.submissions || [];
        const isQuiz = res.assignment_type === 'quiz' || type === 'quiz';
        const classSize = Number(res.class_student_count || 0);

        if (submissions.length === 0) {
            pane.innerHTML = `
                <div class="tp-breadcrumb-bar">
                    <button type="button" class="tp-back-btn" onclick="goBackFromTeacherSubView()">← Quay lại ${backLabel}</button>
                    <span class="tp-breadcrumb-trail">${backLabel} / <strong>${escapeHtml(title)}</strong></span>
                </div>
                <div class="tp-page-header">
                    <div>
                        <div class="tp-page-kicker">${isQuiz ? 'Đề thi trắc nghiệm' : 'Bài lập trình Python'}</div>
                        <h1 class="tp-page-title">${escapeHtml(title)}</h1>
                    </div>
                </div>
                <div class="tp-card" style="padding: 44px 20px; text-align: center;">
                    <h4 style="margin:0 0 8px;">Chưa có học sinh nào nộp bài này</h4>
                    <p style="color: var(--text-muted); font-size: 0.9rem; margin:0;">
                        ${classSize > 0 ? `Lớp hiện có 0/${classSize} học sinh đã nộp. ` : ''}Kết quả bài làm kèm điểm số của học sinh sẽ hiển thị tại đây ngay khi các em nộp bài.
                    </p>
                </div>
            `;
            return;
        }

        const uniqueStudents = new Set(submissions.map(s => s.student_id)).size;
        const submitRateText = classSize > 0 ? `${uniqueStudents}/${classSize} HS (${Math.round((uniqueStudents / classSize) * 100)}%)` : `${uniqueStudents} HS`;
        const avg10 = (submissions.reduce((acc, s) => acc + ((s.total_tests > 0) ? (Number(s.score || 0) * 10 / Number(s.total_tests)) : 0), 0) / submissions.length).toFixed(1);

        pane.innerHTML = `
            <div class="tp-breadcrumb-bar">
                <button type="button" class="tp-back-btn" onclick="goBackFromTeacherSubView()">← Quay lại ${backLabel}</button>
                <span class="tp-breadcrumb-trail">${backLabel} / <strong>Bảng điểm: ${escapeHtml(title)}</strong></span>
            </div>

            <div class="tp-page-header">
                <div>
                    <div class="tp-page-kicker">${isQuiz ? 'Bảng điểm đề trắc nghiệm' : 'Bảng điểm lập trình Python'}</div>
                    <h1 class="tp-page-title">${escapeHtml(title)}</h1>
                    <p class="tp-page-sub">Tổng hợp kết quả chấm tự động, xem mã nguồn chi tiết hoặc cho phép học sinh làm lại.</p>
                </div>
            </div>

            <div class="tp-kpi-grid" style="grid-template-columns: repeat(3, minmax(0, 1fr));">
                <div class="tp-kpi-card">
                    <div class="tp-kpi-label">Tỉ lệ nộp bài</div>
                    <div class="tp-kpi-value accent-sky">${submitRateText}</div>
                    <div class="tp-kpi-foot">Số học sinh đã hoàn thành bài</div>
                </div>
                <div class="tp-kpi-card">
                    <div class="tp-kpi-label">Tổng lượt nộp</div>
                    <div class="tp-kpi-value">${submissions.length}</div>
                    <div class="tp-kpi-foot">Lượt nộp được ghi nhận</div>
                </div>
                <div class="tp-kpi-card">
                    <div class="tp-kpi-label">Điểm trung bình</div>
                    <div class="tp-kpi-value accent-emerald">${avg10} / 10</div>
                    <div class="tp-kpi-foot">Quy đổi trên thang điểm 10</div>
                </div>
            </div>

            <div class="tp-card" style="padding: 18px 20px;">
                <div class="classroom-table-wrap">
                    <table class="classroom-table">
                        <thead>
                            <tr>
                                <th style="width:52px;">STT</th>
                                <th>Học sinh</th>
                                <th>Thời gian nộp</th>
                                <th>${isQuiz ? 'Điểm số (/10)' : 'Điểm Tests'}</th>
                                <th>Kết quả</th>
                                <th style="text-align:right;">Hành động</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${submissions.map((sub, i) => {
                                const hasTFQuiz = isQuiz && Array.isArray(res.quiz_data) && res.quiz_data.some(q => window.isTFQuestion(q));
                                let quizBadgeText = `${sub.score}/${sub.total_tests} câu đúng`;
                                if (hasTFQuiz) {
                                    let parsedRes = [];
                                    try { parsedRes = JSON.parse(sub.results_json || '[]'); } catch (e) {}
                                    const fullOk = Array.isArray(parsedRes) ? parsedRes.filter(r => r && r.is_correct).length : 0;
                                    quizBadgeText = `${fullOk}/${(res.quiz_data || []).length} câu trọn vẹn`;
                                }
                                const scoreDisplay = isQuiz
                                    ? `<b style="color:#34d399; font-size:1.05rem;">${sub.status}</b>`
                                    : `<b>${sub.score}</b> / ${sub.total_tests}`;

                                const resultBadge = isQuiz
                                    ? `<span class="difficulty-badge easy" style="padding: 2px 8px; font-size: 0.75rem;">${quizBadgeText}</span>`
                                    : `<span class="difficulty-badge ${sub.status === 'AC' ? 'easy' : 'hard'}" style="padding: 2px 8px; font-size: 0.75rem;">${sub.status}</span>`;

                                const subKey = isQuiz
                                    ? registerSubmissionForViewer({
                                        isQuiz: true,
                                        studentName: sub.student_name,
                                        title,
                                        sub,
                                        quizData: res.quiz_data || [],
                                    })
                                    : registerSubmissionForViewer({
                                        studentName: sub.student_name,
                                        title,
                                        code: sub.code || '',
                                        score: sub.score,
                                        totalTests: sub.total_tests,
                                        status: sub.status,
                                        aiFeedback: sub.ai_feedback || '',
                                        submittedAt: sub.submitted_at,
                                        resultsJson: sub.results_json || null,
                                    });

                                const btnAction = isQuiz
                                    ? `<button class="btn-secondary" style="padding: 5px 12px; font-size: 0.8rem;" onclick="openSubmissionViewer('${subKey}')">Xem Bài Làm</button>`
                                    : `<button class="btn-secondary" style="padding: 5px 12px; font-size: 0.8rem;" onclick="openSubmissionViewer('${subKey}')">Xem Code &amp; AI</button>`;

                                return `
                                    <tr>
                                        <td>${i + 1}</td>
                                        <td style="font-weight: 600; color: var(--text-primary);">${escapeHtml(sub.student_name)}</td>
                                        <td>${new Date(sub.submitted_at).toLocaleString('vi-VN')}</td>
                                        <td>${scoreDisplay}</td>
                                        <td>${resultBadge}</td>
                                        <td>
                                            <div style="display:flex; gap:10px; align-items:center; justify-content:flex-end; flex-wrap:nowrap;">
                                                ${btnAction}
                                                <button type="button" class="btn-link-subtle" onclick="handleResetStudentSubmission(${sub.student_id}, ${assignmentId}, '${escapeHtml(sub.student_name)}', '${escapeHtml(title)}')" title="Xóa bài nộp để học sinh làm lại từ đầu">
                                                    Cho làm lại
                                                </button>
                                            </div>
                                        </td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                </div>
            </div>
        `;
    } catch (e) {
        pane.innerHTML = `
            <div class="tp-breadcrumb-bar">
                <button type="button" class="tp-back-btn" onclick="goBackFromTeacherSubView()">← Quay lại ${backLabel}</button>
            </div>
            <div class="tp-card" style="color: #fca5a5;">Lỗi tải bảng điểm: ${escapeHtml(e.message)}</div>
        `;
    }
}

function viewQuizSubmissionDetail(studentName, examTitle, sub, quizData) {
    let answers = {};
    try {
        answers = JSON.parse(sub.answers_json || sub.code || '{}');
    } catch (e) {}

    const optLabels = ['A', 'B', 'C', 'D'];
    const tfLabels = ['a', 'b', 'c', 'd', 'e', 'f'];
    const hasTF = (quizData || []).some(q => window.isTFQuestion(q));
    let fullOkCnt = 0;
    (quizData || []).forEach(q => {
        const ua = answers[String(q.id)] ?? answers[q.id];
        if (window.isTFQuestion(q)) {
            const stmts = q.statements || [];
            let m = 0;
            stmts.forEach((st, si) => {
                if (ua && typeof ua === 'object' && ua[String(si)] === Boolean(st.answer)) m++;
            });
            if (stmts.length > 0 && m === stmts.length) fullOkCnt++;
        } else if (ua !== undefined && Number(ua) === Number(q.answer)) {
            fullOkCnt++;
        }
    });
    const summaryCountText = hasTF
        ? `Trọn vẹn ${fullOkCnt}/${(quizData || []).length} câu (gồm Đúng/Sai)`
        : `Đúng ${sub.score}/${sub.total_tests} câu`;

    const contentHtml = `
        <div class="tp-score-banner">
            <div>
                <div style="font-size:0.78rem; color:#7dd3fc; font-weight:700; text-transform:uppercase; letter-spacing:0.06em;">Kết quả bài thi trắc nghiệm</div>
                <h2 style="margin:4px 0 2px; font-size:1.3rem; color:#f8fafc;">${escapeHtml(examTitle)}</h2>
                <div style="color:var(--text-muted); font-size:0.86rem;">
                    Học sinh: <strong style="color:#f8fafc;">${escapeHtml(studentName)}</strong> • ${summaryCountText} • Nộp lúc: ${new Date(sub.submitted_at).toLocaleString('vi-VN')}
                </div>
                ${sub.ai_feedback ? `<div style="margin-top:6px; font-size:0.85rem; color:var(--text-secondary);">${escapeHtml(sub.ai_feedback)}</div>` : ''}
            </div>
            <div class="tp-score-big">${sub.status}</div>
        </div>

        <div style="display:flex; flex-direction:column; gap:14px;">
            ${(quizData || []).map((q, idx) => {
                const userChoice = answers[String(q.id)] ?? answers[q.id];
                if (window.isTFQuestion(q)) {
                    const stmts = q.statements || [];
                    let matched = 0;
                    stmts.forEach((st, si) => {
                        if (userChoice && typeof userChoice === 'object' && userChoice[String(si)] === Boolean(st.answer)) matched++;
                    });
                    const ratioPct = Math.round(window.calcTFRatio(matched, stmts.length) * 100);
                    const borderColor = matched === stmts.length ? '#10b981' : (matched > 0 ? '#f59e0b' : '#ef4444');
                    return `
                        <div class="azota-q-card tf-q-card" style="border-left: 4px solid ${borderColor};">
                            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; flex-wrap:wrap; gap:6px;">
                                <div style="display:flex; align-items:center; gap:8px;">
                                    <span class="azota-q-num">Câu ${idx + 1}:</span>
                                    <span class="q-type-pill q-type-tf">Đúng / Sai</span>
                                </div>
                                <span style="font-weight:700; font-size:0.85rem; color:${borderColor};">
                                    ĐÚNG ${matched}/${stmts.length} Ý (${ratioPct}% điểm câu)
                                </span>
                            </div>
                            <div style="font-weight:600; color:#fff; margin-bottom:10px;">
                                ${escapeHtml(q.question)}
                            </div>
                            <div class="tf-review-list">
                                ${stmts.map((st, si) => {
                                    const picked = (userChoice && typeof userChoice === 'object') ? userChoice[String(si)] : undefined;
                                    const expected = Boolean(st.answer);
                                    const ok = picked === expected;
                                    const pickedLabel = picked === true ? 'Đúng' : (picked === false ? 'Sai' : 'Chưa chọn');
                                    const expLabel = expected ? 'Đúng' : 'Sai';
                                    return `
                                        <div class="tf-review-row ${ok ? 'tf-row-correct' : 'tf-row-wrong'}">
                                            <div class="tf-review-text"><b>${tfLabels[si] || (si + 1)})</b> ${escapeHtml(st.text || '')}</div>
                                            <div class="tf-review-meta">
                                                <span class="tf-ans-chip ${ok ? 'chip-ok' : 'chip-err'}">HS chọn: ${pickedLabel}</span>
                                                <span class="tf-ans-chip chip-key">Đáp án: ${expLabel}</span>
                                            </div>
                                        </div>
                                    `;
                                }).join('')}
                            </div>
                            ${q.explanation ? `
                                <div style="background:rgba(255,255,255,0.03); border-radius:4px; padding:8px 12px; margin-top:10px; font-size:0.85rem; color:#cbd5e1;">
                                    <b>Lời giải:</b> ${escapeHtml(q.explanation)}
                                </div>
                            ` : ''}
                        </div>
                    `;
                }

                const isCorrect = userChoice !== undefined && Number(userChoice) === Number(q.answer);
                return `
                    <div class="azota-q-card" style="border-left: 4px solid ${isCorrect ? '#10b981' : '#ef4444'};">
                        <div style="display:flex; justify-content:space-between; margin-bottom:8px;">
                            <span class="azota-q-num">Câu ${idx + 1}:</span>
                            <span style="font-weight:700; font-size:0.85rem; color:${isCorrect ? '#34d399' : '#ef4444'};">
                                ${isCorrect ? 'ĐÚNG' : 'SAI'}
                            </span>
                        </div>
                        <div style="font-weight:600; color:#fff; margin-bottom:10px;">
                            ${escapeHtml(q.question)}
                        </div>
                        <div style="display:flex; flex-direction:column; gap:6px; font-size:0.9rem;">
                            ${(q.options || []).map((opt, optIdx) => {
                                let style = 'color:var(--text-secondary);';
                                let note = '';
                                if (optIdx === Number(q.answer)) {
                                    style = 'color:#34d399; font-weight:700;';
                                    note = ' (Đáp án đúng)';
                                }
                                if (optIdx === Number(userChoice) && !isCorrect) {
                                    style = 'color:#f87171; font-weight:700; text-decoration:line-through;';
                                    note = ' (Học sinh chọn)';
                                } else if (optIdx === Number(userChoice) && isCorrect) {
                                    note = ' (Học sinh chọn đúng)';
                                }
                                return `<div style="${style}"><b>${optLabels[optIdx]}.</b> ${escapeHtml(opt)}${note}</div>`;
                            }).join('')}
                        </div>
                        ${q.explanation ? `
                            <div style="background:rgba(255,255,255,0.03); border-radius:4px; padding:8px 12px; margin-top:10px; font-size:0.85rem; color:#cbd5e1;">
                                <b>Lời giải:</b> ${escapeHtml(q.explanation)}
                            </div>
                        ` : ''}
                    </div>
                `;
            }).join('')}
        </div>
    `;

    // Khi đang ở Cổng Giáo viên -> hiển thị nội tuyến toàn trang (KHÔNG MODAL NỔI)
    if (isTeacherPortalOpen()) {
        const pane = getTeacherWorkspacePane();
        const prevSub = teacherPortalState.subView && teacherPortalState.subView.type !== 'submission'
            ? teacherPortalState.subView
            : null;
        teacherPortalState.subView = { type: 'submission', backSubView: prevSub, backTab: teacherPortalState.tab };
        const teacherMain = document.getElementById('teacher-main');
        if (teacherMain) teacherMain.scrollTo({ top: 0, behavior: 'smooth' });

        pane.innerHTML = `
            <div class="tp-breadcrumb-bar">
                <button type="button" class="tp-back-btn" onclick="goBackFromTeacherSubView()">← Quay lại</button>
                <span class="tp-breadcrumb-trail">Chi tiết bài thi / <strong>${escapeHtml(studentName)} — ${escapeHtml(examTitle)}</strong></span>
            </div>
            ${contentHtml}
        `;
        renderMath(pane);
        return;
    }

    // Fallback cho Học sinh tự xem lại bài thi
    document.getElementById('submission-viewer-title').textContent = `Bài thi: ${examTitle}`;
    document.getElementById('submission-viewer-meta').textContent = `Học sinh: ${studentName} • Điểm: ${sub.status} (${sub.score}/${sub.total_tests} câu đúng) • Nộp lúc: ${new Date(sub.submitted_at).toLocaleString('vi-VN')}`;
    const body = document.getElementById('submission-viewer-body');
    body.innerHTML = contentHtml;
    renderMath(body);
    openModal('modal-submission-detail');
}

async function deleteAssignment(assignmentId, title) {
    const ok = await modernConfirm(
        `Bạn có chắc chắn muốn XÓA bài tập "${title}" không?\n\nToàn bộ bài nộp và điểm số của học sinh cho bài tập này cũng sẽ bị xóa vĩnh viễn.`,
        "Xóa Bài Tập",
        "error",
        "Xóa Bài Tập",
        "Hủy Bỏ",
        true
    );
    if (!ok) return;
    try {
        await apiDelete(`/api/classroom/teacher/assignment/${assignmentId}`);
        showToast('Đã xóa bài tập thành công');
        const cls = await refreshTeacherClassSummary();
        if (cls) {
            loadTeacherAssignmentsPane(cls);
        }
        refreshAllClassroomFolders();
    } catch (e) {
        alert("Lỗi khi xóa bài: " + e.message);
    }
}

async function loadTeacherLivePane(silent = false) {
    const pane = getTeacherWorkspacePane();
    if (!pane) return;
    if (!silent) {
        pane.innerHTML = '<div style="text-align:center; padding: 40px; color: var(--text-muted);">Đang tải hoạt động trực tiếp...</div>';
    }
    try {
        const res = await apiGet(teacherApiUrl('/api/classroom/teacher/live-feed'));
        const feed = res.feed || [];
        const nowTimeStr = new Date().toLocaleTimeString('vi-VN');

        const headerHtml = `
            <div class="tp-page-header">
                <div>
                    <div class="tp-page-kicker">Giám sát thời gian thực</div>
                    <h1 class="tp-page-title">Hoạt Động Trực Tiếp</h1>
                    <p class="tp-page-sub">Tự động cập nhật mỗi 4.5 giây (lần cuối lúc <strong>${nowTimeStr}</strong> • ${feed.length} lượt nộp gần nhất).</p>
                </div>
                <div class="tp-header-actions">
                    <input type="text" id="live-feed-filter-input" placeholder="Lọc theo tên HS / bài..." style="padding:8px 12px; font-size:0.84rem; border-radius:8px; border:1px solid var(--border); background:#08111f; color:var(--text-primary); width:220px;">
                    <button type="button" class="btn-secondary" style="padding:8px 14px; font-size:0.84rem;" onclick="loadTeacherLivePane(false)">Làm mới ngay</button>
                </div>
            </div>
        `;

        if (feed.length === 0) {
            pane.innerHTML = `
                ${headerHtml}
                <div class="tp-card" style="padding: 44px 20px; text-align: center;">
                    <h4 style="margin:0 0 8px;">Chưa có hoạt động mới</h4>
                    <p style="color: var(--text-muted); font-size: 0.9rem; margin:0;">
                        Hoạt động nộp bài lộ trình và bài tập lớp của học sinh trong lớp sẽ xuất hiện tại đây theo thời gian thực.
                    </p>
                </div>
            `;
            return;
        }

        pane.innerHTML = `
            ${headerHtml}
            <div id="live-feed-cards-list" style="display:flex; flex-direction:column; gap:10px;">
                ${feed.map(item => {
                    const studentLabel = item.student_name || 'Học sinh';
                    const problemLabel = item.problem_title || item.problem_id || 'Bài tập';
                    const sourceBadge = item.source_type === 'roadmap'
                        ? '<span style="background:rgba(245,158,11,0.14); color:#fbbf24; padding:2px 8px; border-radius:4px; font-size:0.74rem; font-weight:700;">Lộ trình HSG</span>'
                        : '<span style="background:rgba(56,189,248,0.14); color:#7dd3fc; padding:2px 8px; border-radius:4px; font-size:0.74rem; font-weight:700;">Bài tập lớp</span>';
                    const key = registerSubmissionForViewer({
                        studentName: studentLabel,
                        title: problemLabel,
                        code: item.code || '',
                        score: item.score,
                        totalTests: item.total_tests,
                        status: item.status,
                        aiFeedback: item.ai_feedback || '',
                        submittedAt: item.submitted_at,
                        resultsJson: item.results_json || null,
                    });
                    return `
                        <div class="assignment-card live-feed-item-card" data-search="${escapeHtml((studentLabel + ' ' + problemLabel).toLowerCase())}" style="padding:14px 20px;">
                            <div class="assignment-main-info">
                                <div style="font-weight:600; color:var(--text-primary); font-size:0.95rem;">
                                    <b>${escapeHtml(studentLabel)}</b> vừa nộp bài <b>${escapeHtml(problemLabel)}</b>
                                </div>
                                <div class="assignment-meta-row" style="margin-top:5px;">
                                    ${sourceBadge}
                                    <span>Kết quả: <b>${item.score}/${item.total_tests}</b></span>
                                    <span class="difficulty-badge ${item.status === 'AC' ? 'easy' : 'hard'}" style="padding:1px 7px; font-size:0.75rem;">${item.status}</span>
                                    <span>${new Date(item.submitted_at).toLocaleString('vi-VN')}</span>
                                </div>
                            </div>
                            <button class="btn-secondary" style="padding:6px 14px; font-size:0.82rem;" onclick="openSubmissionViewer('${key}')">
                                Xem Code &amp; AI
                            </button>
                        </div>
                    `;
                }).join('')}
            </div>
        `;

        document.getElementById('live-feed-filter-input')?.addEventListener('input', (e) => {
            const q = e.target.value.trim().toLowerCase();
            document.querySelectorAll('#live-feed-cards-list .live-feed-item-card').forEach(el => {
                const hay = el.dataset.search || '';
                el.style.display = (!q || hay.includes(q)) ? '' : 'none';
            });
        });
    } catch (e) {
        pane.innerHTML = `<div class="tp-card" style="color: #fca5a5;">Lỗi tải hoạt động trực tiếp: ${escapeHtml(e.message)}</div>`;
    }
}

// ---- STUDENT CLASSROOM FULL-PAGE WORKSPACE (ĐỒNG BỘ VỚI TEACHER PORTAL) ----

let studentPortalBindingsDone = false;
const studentPortalState = {
    tab: 'overview',      // overview | exams | homework | reviews | info
    hwFilter: 'all',      // all | python | quiz | todo
    classData: null,      // { has_class, is_pending, class }
    exams: [],
    aiReviews: [],
    assignments: [],
};

function getStudentWorkspacePane() {
    return document.getElementById('student-workspace-body');
}

function initStudentPortalBindings() {
    if (studentPortalBindingsDone) return;
    studentPortalBindingsDone = true;

    document.querySelectorAll('#student-sidebar-nav .teacher-nav-item').forEach(btn => {
        btn.addEventListener('click', () => {
            if (btn.disabled) return;
            openStudentPortalTab(btn.dataset.studentTab || 'overview', false);
        });
    });

    document.getElementById('sp-btn-copy-code')?.addEventListener('click', () => {
        const code = studentPortalState.classData?.class?.class_code || studentClass?.class_code;
        if (!code) return;
        navigator.clipboard?.writeText(code);
        showToast(`Đã sao chép mã lớp: ${code}`);
    });

    document.getElementById('sp-btn-open-curriculum')?.addEventListener('click', () => {
        switchView('learn');
        showWelcomeScreen();
    });

    document.getElementById('sp-btn-logout')?.addEventListener('click', () => logout(true));
}

function setStudentPortalSidebarActive(tabName) {
    document.querySelectorAll('#student-sidebar-nav .teacher-nav-item').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.studentTab === tabName);
    });
}

function updateStudentSidebarUI() {
    const nameEl = document.getElementById('sp-sidebar-class-name');
    const metaEl = document.getElementById('sp-sidebar-class-meta');
    const codeBox = document.getElementById('sp-sidebar-code-box');
    const codeVal = document.getElementById('sp-sidebar-class-code');
    const statusPill = document.getElementById('sp-sidebar-status-pill');
    const statusDot = document.getElementById('sp-sidebar-status-dot');
    const statusText = document.getElementById('sp-sidebar-status-text');
    const exCountEl = document.getElementById('sp-nav-exams-count');
    const hwCountEl = document.getElementById('sp-nav-homework-count');
    const rvCountEl = document.getElementById('sp-nav-reviews-count');
    const navItems = document.querySelectorAll('#student-sidebar-nav .teacher-nav-item');

    const data = studentPortalState.classData;
    const cls = data?.class || null;
    const inApprovedClass = Boolean(data?.has_class && !data?.is_pending && cls);

    if (!data?.has_class) {
        if (nameEl) nameEl.textContent = 'Chưa tham gia lớp học';
        if (metaEl) metaEl.textContent = `HS: ${currentUser ? currentUser.full_name : 'Học sinh'}`;
        if (codeBox) codeBox.classList.add('hidden');
        if (statusPill) statusPill.classList.add('hidden');
        if (exCountEl) exCountEl.textContent = '0';
        if (hwCountEl) hwCountEl.textContent = '0';
        if (rvCountEl) rvCountEl.textContent = '0';
        navItems.forEach(btn => { btn.disabled = btn.dataset.studentTab !== 'overview'; });
        return;
    }

    if (data.is_pending && cls) {
        if (nameEl) nameEl.textContent = cls.class_name;
        if (metaEl) metaEl.textContent = `GV: ${cls.teacher_name}`;
        if (codeBox) codeBox.classList.add('hidden');
        if (statusPill) statusPill.classList.remove('hidden');
        if (statusDot) statusDot.classList.add('is-closed');
        if (statusText) statusText.textContent = 'Chờ giáo viên duyệt';
        if (exCountEl) exCountEl.textContent = '0';
        if (hwCountEl) hwCountEl.textContent = '0';
        if (rvCountEl) rvCountEl.textContent = '0';
        navItems.forEach(btn => { btn.disabled = btn.dataset.studentTab !== 'overview'; });
        return;
    }

    if (inApprovedClass) {
        navItems.forEach(btn => { btn.disabled = false; });
        if (nameEl) nameEl.textContent = cls.class_name;
        if (metaEl) metaEl.textContent = `GV: ${cls.teacher_name} • HS: ${currentUser ? currentUser.full_name : ''}`;
        if (codeBox) codeBox.classList.remove('hidden');
        if (codeVal) codeVal.textContent = cls.class_code || '---';
        if (statusPill) statusPill.classList.remove('hidden');
        if (statusDot) statusDot.classList.remove('is-closed');
        if (statusText) statusText.textContent = 'Đã vào lớp • Hoạt động';
        if (exCountEl) exCountEl.textContent = String((studentPortalState.exams || []).length);
        if (hwCountEl) hwCountEl.textContent = String((studentPortalState.assignments || []).length);
        if (rvCountEl) rvCountEl.textContent = String((studentPortalState.aiReviews || []).length);
    }
}

async function fetchStudentPortalBundle() {
    const classRes = await apiGet('/api/classroom/student/my-class');
    studentPortalState.classData = classRes;
    studentClass = classRes.has_class ? classRes.class : null;

    if (classRes.has_class && !classRes.is_pending) {
        const [exRes, asgRes] = await Promise.all([
            apiGet('/api/classroom/student/exams').catch(() => ({ exams: [], ai_reviews: [] })),
            apiGet('/api/classroom/student/assignments').catch(() => ({ assignments: [] })),
        ]);
        studentPortalState.exams = exRes.exams || [];
        if (typeof window.stampExamClientTargets === 'function') {
            window.stampExamClientTargets(studentPortalState.exams);
        }
        studentPortalState.aiReviews = exRes.ai_reviews || [];
        studentPortalState.assignments = asgRes.assignments || [];
    } else {
        studentPortalState.exams = [];
        studentPortalState.aiReviews = [];
        studentPortalState.assignments = [];
    }
    updateStudentSidebarUI();
    return studentPortalState.classData;
}

async function openStudentPortal(initialTab = null) {
    if (!currentUser) {
        openModal('modal-classroom-preview');
        return;
    }
    if (canAccessTeacherPortal(currentUser)) {
        await openTeacherPortal();
        return;
    }

    initStudentPortalBindings();
    closeModals();
    stopTeacherClassroomLivePoll();

    currentView = 'student';
    document.body.classList.remove('welcome-active');
    const main = document.getElementById('app-main');
    if (main) {
        main.classList.remove('welcome-active');
        main.style.display = 'none';
    }
    document.getElementById('roadmap-view')?.classList.add('hidden');
    document.getElementById('thpt-view')?.classList.add('hidden');
    document.getElementById('teacher-view')?.classList.add('hidden');
    document.getElementById('admin-view')?.classList.add('hidden');
    document.getElementById('student-view')?.classList.remove('hidden');
    if (typeof window.collapseEditorPanel === 'function') window.collapseEditorPanel();
    closeMobileSidebar();
    updateMobileBottomNavActive('classroom');

    document.querySelectorAll('.nav-btn').forEach(btn => btn.classList.remove('active'));
    document.getElementById('btn-classroom')?.classList.add('active');

    const validTabs = ['overview', 'exams', 'homework', 'reviews', 'info'];
    if (initialTab && validTabs.includes(initialTab)) {
        studentPortalState.tab = initialTab;
    }
    setAppRouteHash(`#student/${studentPortalState.tab}`);

    const pane = getStudentWorkspacePane();
    if (pane) {
        pane.innerHTML = '<div style="text-align:center; padding: 60px 20px; color: var(--text-muted);">Đang tải không gian lớp học của bạn...</div>';
    }

    try {
        await fetchStudentPortalBundle();
        renderActiveStudentPortalTab();
    } catch (e) {
        if (pane) {
            pane.innerHTML = `<div class="tp-card" style="color: #fca5a5;">Lỗi tải lớp học: ${escapeHtml(e.message)}</div>`;
        }
    }
}
window.openStudentPortal = openStudentPortal;

async function refreshStudentPortalData() {
    if (!isStudentPortalOpen()) return;
    try {
        await fetchStudentPortalBundle();
        renderActiveStudentPortalTab();
    } catch (e) {}
}
window.refreshStudentPortalData = refreshStudentPortalData;

async function openStudentPortalTab(tabName, refreshData = false) {
    const validTabs = ['overview', 'exams', 'homework', 'reviews', 'info'];
    const nextTab = validTabs.includes(tabName) ? tabName : 'overview';
    studentPortalState.tab = nextTab;
    setStudentPortalSidebarActive(nextTab);
    setAppRouteHash(`#student/${nextTab}`);

    const studentMain = document.getElementById('student-main');
    if (studentMain) studentMain.scrollTo({ top: 0, behavior: 'smooth' });

    if (refreshData) {
        await fetchStudentPortalBundle();
    }
    renderActiveStudentPortalTab();
}
window.openStudentPortalTab = openStudentPortalTab;

function renderActiveStudentPortalTab() {
    const pane = getStudentWorkspacePane();
    if (!pane) return;
    const data = studentPortalState.classData;

    if (!data?.has_class) {
        setStudentPortalSidebarActive('overview');
        renderStudentJoinFullPage(pane);
        return;
    }
    if (data.is_pending) {
        setStudentPortalSidebarActive('overview');
        renderStudentPendingFullPage(pane, data.class);
        return;
    }

    const tab = studentPortalState.tab || 'overview';
    setStudentPortalSidebarActive(tab);
    if (tab === 'exams') {
        renderStudentExamsPane(pane);
    } else if (tab === 'homework') {
        renderStudentHomeworkPane(pane);
    } else if (tab === 'reviews') {
        renderStudentReviewsPane(pane);
    } else if (tab === 'info') {
        renderStudentInfoPane(pane);
    } else {
        renderStudentOverviewPane(pane);
    }
}

function renderStudentJoinFullPage(pane) {
    pane.innerHTML = `
        <div class="tp-page-header">
            <div>
                <div class="tp-page-kicker">Cổng Lớp Học Trực Tuyến</div>
                <h1 class="tp-page-title">Tham Gia Lớp Học Của Thầy / Cô</h1>
                <p class="tp-page-sub">Nhập mã lớp để mở khóa bài tập Python, đề trắc nghiệm và các kì thi tập trung có chống gian lận.</p>
            </div>
        </div>
        <div class="tp-card" style="max-width:560px;margin:24px auto;padding:34px 28px;text-align:center;">
            <h2 style="font-size:1.35rem;color:#f8fafc;margin-bottom:10px;">Nhập Mã Lớp Học</h2>
            <p style="color:var(--text-muted);font-size:0.9rem;margin-bottom:22px;line-height:1.6;">
                Hỏi Thầy/Cô phụ trách để lấy mã lớp (Ví dụ: <code>HSG554</code>, <code>TIN12A</code>).
            </p>
            <div class="form-group">
                <input type="text" id="input-join-class-code" class="class-code-input-lg" placeholder="HSG..." maxlength="10">
            </div>
            <button type="button" class="btn-primary" id="btn-submit-join-class" style="padding:14px;font-size:1rem;">
                Vào Lớp Học Ngay
            </button>
        </div>
    `;
    document.getElementById('btn-submit-join-class')?.addEventListener('click', handleJoinClass);
}

function renderStudentPendingFullPage(pane, cls) {
    pane.innerHTML = `
        <div class="tp-page-header">
            <div>
                <div class="tp-page-kicker">Yêu cầu tham gia lớp</div>
                <h1 class="tp-page-title">${escapeHtml(cls.class_name)}</h1>
                <p class="tp-page-sub">Giáo viên phụ trách: ${escapeHtml(cls.teacher_name)}</p>
            </div>
        </div>
        <div class="tp-card" style="max-width:560px;margin:24px auto;padding:32px 26px;text-align:center;">
            <h2 style="font-size:1.3rem;color:#fbbf24;margin-bottom:10px;">Đang Chờ Giáo Viên Phê Duyệt</h2>
            <p style="color:var(--text-secondary);font-size:0.92rem;margin-bottom:18px;line-height:1.6;">
                Em đã gửi yêu cầu tham gia lớp <strong style="color:#f8fafc;">${escapeHtml(cls.class_name)}</strong> của Thầy/Cô <strong style="color:#7dd3fc;">${escapeHtml(cls.teacher_name)}</strong>.
            </p>
            <div style="background:rgba(245, 158, 11, 0.12);border:1px solid rgba(245, 158, 11, 0.35);border-radius:10px;padding:14px;margin-bottom:22px;font-size:0.86rem;color:#fde68a;line-height:1.5;text-align:left;">
                <b>Lớp học ở chế độ Đóng:</b> Giáo viên cần bấm phê duyệt trong Cổng Giáo viên thì em mới có thể xem kì thi và làm bài tập.
            </div>
            <div style="display:flex;gap:12px;justify-content:center;flex-wrap:wrap;">
                <button type="button" class="btn-primary" id="btn-refresh-pending-status" style="width:auto;padding:10px 22px;">Kiểm tra lại</button>
                <button type="button" class="btn-danger" id="btn-cancel-pending-request" style="width:auto;padding:10px 20px;">Hủy yêu cầu</button>
            </div>
        </div>
    `;
    document.getElementById('btn-refresh-pending-status')?.addEventListener('click', () => refreshStudentPortalData());
    document.getElementById('btn-cancel-pending-request')?.addEventListener('click', handleLeaveClass);
}

function buildStudentAssignmentsHtml(assignments) {
    if (!assignments || assignments.length === 0) {
        return `
            <div class="folder-placeholder" style="padding: 30px; text-align: center;">
                Chưa có bài tập nào phù hợp bộ lọc hiện tại.
            </div>
        `;
    }

    return assignments.map(a => {
        const isQuiz = a.assignment_type === 'quiz';
        const isExpired = a.deadline && new Date(a.deadline) < new Date();
        const totalTests = a.total_tests || a.test_case_count || a.question_count || 1;
        const scoreVal = a.score ?? a.best_score ?? 0;

        const tfCnt = Number(a.true_false_count || 0);
        const mcqCnt = Number(a.mcq_count ?? Math.max(0, (a.question_count || 0) - tfCnt));
        const quizCountLabel = tfCnt > 0 ? `${mcqCnt} TN + ${tfCnt} Đ/S` : `${a.question_count || 0} câu`;

        let statusHtml = '<span style="color:var(--text-muted);">○ Chưa làm</span>';
        if (isQuiz) {
            if (a.has_submitted) {
                const subDetail = tfCnt > 0 ? `${a.question_count || 0} câu` : `${scoreVal}/${totalTests} câu`;
                statusHtml = `<span style="color:#10b981; font-weight:700;">✓ Đã nộp: ${escapeHtml(a.status || '')} (${subDetail})</span>`;
            }
        } else {
            const isAc = a.has_submitted && (a.status === 'AC' || a.is_ac || scoreVal >= totalTests);
            const isWa = a.has_submitted && !isAc;
            if (isAc) {
                statusHtml = `<span style="color:#10b981; font-weight:700;">✓ Đã nộp: ${scoreVal}/${totalTests} AC</span>`;
            } else if (isWa) {
                statusHtml = `<span style="color:#f59e0b; font-weight:700;">Đã nộp: ${scoreVal}/${totalTests} (Chưa hoàn thành)</span>`;
            }
        }

        const deadlineBadge = a.deadline
            ? `<span class="deadline-badge ${isExpired ? 'deadline-expired' : 'deadline-active'}">
                ${isExpired ? 'Đã hết hạn' : 'Hạn: ' + new Date(a.deadline).toLocaleString('vi-VN')}
               </span>`
            : `<span class="deadline-badge deadline-active">Không hạn nộp</span>`;

        const typeBadge = isQuiz
            ? `<span style="background:rgba(56,189,248,0.15); color:#7dd3fc; border:1px solid #38bdf8; padding:2px 8px; border-radius:4px; font-size:0.75rem; font-weight:700;">Trắc nghiệm (${quizCountLabel})</span>`
            : `<span style="background:rgba(16,185,129,0.15); color:#34d399; border:1px solid #10b981; padding:2px 8px; border-radius:4px; font-size:0.75rem; font-weight:700;">Lập trình Python</span>`;

        const actionBtn = isQuiz
            ? (a.has_submitted
                ? `<button class="btn-secondary" style="width:auto; padding:8px 18px; margin:0;" onclick="openStudentQuizExam(${a.id}, '${escapeHtml(a.title)}')">Xem Lại Kết Quả</button>`
                : `<button class="btn-primary" style="background:#0284c7; border-color:#38bdf8; width:auto; padding:8px 18px; margin:0;" onclick="openStudentQuizExam(${a.id}, '${escapeHtml(a.title)}')">Bắt Đầu Thi</button>`)
            : `<button class="btn-primary" style="width:auto; padding:8px 20px; margin:0;" onclick="openAssignmentProblem(${JSON.stringify(a).replace(/"/g, '&quot;')})">${a.has_submitted ? 'Mở &amp; Nộp lại' : 'Làm Bài Code'}</button>`;

        return `
            <div class="assignment-card">
                <div class="assignment-main-info">
                    <div class="assignment-card-title">
                        <span>${escapeHtml(a.title)}</span>
                        <div style="display:flex; gap:6px; align-items:center;">
                            ${typeBadge}
                            ${deadlineBadge}
                        </div>
                    </div>
                    <div class="assignment-meta-row">
                        <span>${statusHtml}</span>
                        ${isQuiz
                            ? `<span>${a.duration_minutes || 45} phút</span><span>${a.question_count || 0} câu trắc nghiệm</span>`
                            : `<span>${a.time_limit || 1.0}s/test</span><span>${a.test_case_count || totalTests} test</span>`
                        }
                    </div>
                </div>
                ${actionBtn}
            </div>
        `;
    }).join('');
}

function renderStudentOverviewPane(pane) {
    const cls = studentPortalState.classData?.class || {};
    const exams = studentPortalState.exams || [];
    const assignments = studentPortalState.assignments || [];
    const doneExams = exams.filter(ex => ex.attempt && ['submitted', 'auto_submitted_timeout', 'locked_cheat'].includes(ex.attempt.status));
    const avgExamScore = doneExams.length > 0
        ? (doneExams.reduce((acc, ex) => acc + Number(ex.attempt.score_10 || 0), 0) / doneExams.length).toFixed(2)
        : '--';
    const submittedHw = assignments.filter(a => a.has_submitted).length;

    pane.innerHTML = `
        <div class="tp-page-header">
            <div>
                <div class="tp-page-kicker">Không gian Học sinh • ${escapeHtml(cls.class_name || '')}</div>
                <h1 class="tp-page-title">Tổng Quan Lớp Học</h1>
                <p class="tp-page-sub">Giáo viên phụ trách: <strong style="color:#f8fafc;">${escapeHtml(cls.teacher_name || '')}</strong> • Mã lớp: <code>${escapeHtml(cls.class_code || '')}</code></p>
            </div>
            <div class="tp-header-actions">
                <button type="button" class="lab-btn" id="sp-btn-refresh-all">Làm mới dữ liệu</button>
                <button type="button" class="lab-btn lab-btn-primary" onclick="openStudentPortalTab('exams')">Vào Kì Thi Chính Thức</button>
            </div>
        </div>

        <div class="tp-kpi-grid">
            <div class="tp-kpi-card">
                <div class="tp-kpi-label">Kì thi chính thức</div>
                <div class="tp-kpi-value">${exams.length}</div>
                <div class="tp-kpi-sub">Đã hoàn thành ${doneExams.length} kì thi</div>
            </div>
            <div class="tp-kpi-card">
                <div class="tp-kpi-label">Điểm TB kì thi</div>
                <div class="tp-kpi-value" style="color:#7dd3fc;">${avgExamScore}${avgExamScore !== '--' ? '/10' : ''}</div>
                <div class="tp-kpi-sub">Tính trên các kì thi đã nộp</div>
            </div>
            <div class="tp-kpi-card">
                <div class="tp-kpi-label">Bài tập về nhà</div>
                <div class="tp-kpi-value" style="color:#34d399;">${submittedHw}/${assignments.length}</div>
                <div class="tp-kpi-sub">Số bài tập đã nộp</div>
            </div>
            <div class="tp-kpi-card">
                <div class="tp-kpi-label">Nhận xét AI tổng hợp</div>
                <div class="tp-kpi-value" style="color:#fbbf24;">${(studentPortalState.aiReviews || []).length}</div>
                <div class="tp-kpi-sub">Đánh giá qua nhiều kì thi</div>
            </div>
        </div>

        <div class="tp-card">
            <div class="tp-card-header">
                <div>
                    <h3 class="tp-card-title">Kì Thi Chính Thức Của Lớp</h3>
                    <div class="tp-card-sub">Theo dõi giờ mở cổng vào phòng thi (khóa sau phút quy định) và kết quả</div>
                </div>
                <button type="button" class="tp-link-btn" onclick="openStudentPortalTab('exams')">Xem tất cả (${exams.length})</button>
            </div>
            <div class="assignments-list-container" id="sp-overview-exams-list"></div>
        </div>

        <div class="tp-card">
            <div class="tp-card-header">
                <div>
                    <h3 class="tp-card-title">Bài Tập Về Nhà Gần Đây</h3>
                    <div class="tp-card-sub">Bài tập lập trình Python &amp; trắc nghiệm luyện tập</div>
                </div>
                <button type="button" class="tp-link-btn" onclick="openStudentPortalTab('homework')">Xem tất cả (${assignments.length})</button>
            </div>
            <div class="assignments-list-container" id="sp-overview-hw-list"></div>
        </div>
    `;

    document.getElementById('sp-btn-refresh-all')?.addEventListener('click', () => refreshStudentPortalData());

    const exBox = document.getElementById('sp-overview-exams-list');
    if (typeof window.renderStudentClassExamsInto === 'function') {
        window.renderStudentClassExamsInto(exBox, exams, studentPortalState.aiReviews, { showReviews: false, limit: 3 });
    }
    const hwBox = document.getElementById('sp-overview-hw-list');
    if (hwBox) {
        hwBox.innerHTML = buildStudentAssignmentsHtml(assignments.slice(0, 4));
    }
}

function renderStudentExamsPane(pane) {
    pane.innerHTML = `
        <div class="tp-page-header">
            <div>
                <div class="tp-page-kicker">Thi học kì / Kiểm tra tập trung</div>
                <h1 class="tp-page-title">Kì Thi Chính Thức (${(studentPortalState.exams || []).length})</h1>
                <p class="tp-page-sub">Phòng thi khóa cổng tự động sau thời gian quy định và bật giám sát chống gian lận 7 lớp.</p>
            </div>
            <div class="tp-header-actions">
                <button type="button" class="lab-btn lab-btn-primary" id="sp-exams-refresh">Làm mới trạng thái cổng thi</button>
            </div>
        </div>

        <div class="tp-card">
            <div class="assignments-list-container" id="student-class-exams-list"></div>
        </div>
    `;

    document.getElementById('sp-exams-refresh')?.addEventListener('click', () => refreshStudentPortalData());
    const box = document.getElementById('student-class-exams-list');
    if (typeof window.renderStudentClassExamsInto === 'function') {
        window.renderStudentClassExamsInto(box, studentPortalState.exams, studentPortalState.aiReviews, { showReviews: false });
    }
}

function renderStudentHomeworkPane(pane) {
    const allHw = studentPortalState.assignments || [];
    const filter = studentPortalState.hwFilter || 'all';
    const filtered = allHw.filter(a => {
        const isQuiz = a.assignment_type === 'quiz';
        if (filter === 'python') return !isQuiz;
        if (filter === 'quiz') return isQuiz;
        if (filter === 'todo') return !a.has_submitted;
        return true;
    });

    pane.innerHTML = `
        <div class="tp-page-header">
            <div>
                <div class="tp-page-kicker">Luyện tập theo lớp</div>
                <h1 class="tp-page-title">Bài Tập Về Nhà (${allHw.length})</h1>
                <p class="tp-page-sub">Bài code Python chấm 10 test kèm AI Mentor và đề trắc nghiệm tự luyện.</p>
            </div>
            <div class="tp-header-actions">
                <button type="button" class="lab-btn" id="sp-hw-refresh">Làm mới danh sách</button>
            </div>
        </div>

        <div class="tp-card">
            <div class="sp-hw-filter-bar">
                <button type="button" class="sp-hw-filter-btn ${filter === 'all' ? 'active' : ''}" data-hw-filter="all">Tất cả (${allHw.length})</button>
                <button type="button" class="sp-hw-filter-btn ${filter === 'python' ? 'active' : ''}" data-hw-filter="python">Lập trình Python</button>
                <button type="button" class="sp-hw-filter-btn ${filter === 'quiz' ? 'active' : ''}" data-hw-filter="quiz">Trắc nghiệm</button>
                <button type="button" class="sp-hw-filter-btn ${filter === 'todo' ? 'active' : ''}" data-hw-filter="todo">Chưa làm</button>
            </div>
            <div class="assignments-list-container" id="student-assignments-list">
                ${buildStudentAssignmentsHtml(filtered)}
            </div>
        </div>
    `;

    document.getElementById('sp-hw-refresh')?.addEventListener('click', () => refreshStudentPortalData());
    pane.querySelectorAll('[data-hw-filter]').forEach(btn => {
        btn.addEventListener('click', () => {
            studentPortalState.hwFilter = btn.dataset.hwFilter || 'all';
            renderStudentHomeworkPane(pane);
        });
    });
}

function renderStudentReviewsPane(pane) {
    const exams = studentPortalState.exams || [];
    const reviews = studentPortalState.aiReviews || [];

    const rowsHtml = exams.map(ex => {
        const att = ex.attempt;
        const statusTxt = att ? escapeHtml(att.status_label) : 'Chưa tham gia';
        const scoreTxt = att && ['submitted', 'auto_submitted_timeout', 'locked_cheat'].includes(att.status)
            ? `<strong style="color:${att.score_10 >= 8 ? '#34d399' : (att.score_10 >= 5 ? '#7dd3fc' : '#fca5a5')};">${att.score_10}/10</strong> (${att.correct_count}/${att.total_questions})`
            : '---';
        const action = att && ['submitted', 'auto_submitted_timeout', 'locked_cheat'].includes(att.status)
            ? `<button type="button" class="lab-btn lab-btn-sm" onclick="openClassExamModal(${ex.id})">Xem bài</button>`
            : '---';
        return `
            <tr>
                <td><strong>${escapeHtml(ex.title)}</strong></td>
                <td>${att ? `<code>${escapeHtml(att.variant_code)}</code>` : '---'}</td>
                <td>${statusTxt}</td>
                <td>${scoreTxt}</td>
                <td>${att ? `${att.violation_count || 0} lần` : '0'}</td>
                <td>${action}</td>
            </tr>
        `;
    }).join('');

    const reviewsHtml = reviews.length
        ? reviews.map(rv => `
            <div class="tp-card" style="border-color:rgba(56,189,248,0.38);">
                <div class="tp-card-header" style="margin-bottom:8px;">
                    <h4 class="tp-card-title" style="color:#7dd3fc;">Nhận Xét AI Tổng Hợp${rv.created_at ? ' • ' + escapeHtml(new Date(rv.created_at).toLocaleString('vi-VN')) : ''}</h4>
                </div>
                <div class="ai-feedback-content" style="padding:12px;">${renderMarkdown(rv.ai_comment || '')}</div>
            </div>
        `).join('')
        : `<div class="tp-card"><div style="color:var(--text-muted);padding:12px 0;">Giáo viên chưa xuất nhận xét AI tổng hợp qua nhiều kì thi cho lớp/cá nhân.</div></div>`;

    pane.innerHTML = `
        <div class="tp-page-header">
            <div>
                <div class="tp-page-kicker">Kết quả &amp; Đánh giá</div>
                <h1 class="tp-page-title">Nhận Xét AI &amp; Bảng Điểm Kì Thi</h1>
                <p class="tp-page-sub">Tổng hợp điểm số các kì thi chính thức và nhận xét AI từ Giáo viên.</p>
            </div>
        </div>

        <div class="tp-card">
            <div class="tp-card-header">
                <h3 class="tp-card-title">Lịch Sử Tham Gia Kì Thi (${exams.length})</h3>
            </div>
            ${exams.length ? `
                <div class="classroom-table-wrap">
                    <table class="classroom-table">
                        <thead>
                            <tr><th>Kì thi</th><th>Mã đề</th><th>Trạng thái</th><th>Điểm số</th><th>Vi phạm</th><th>Chi tiết</th></tr>
                        </thead>
                        <tbody>${rowsHtml}</tbody>
                    </table>
                </div>
            ` : `<div style="color:var(--text-muted);">Chưa có kì thi nào.</div>`}
        </div>

        ${reviewsHtml}
    `;
}

function renderStudentInfoPane(pane) {
    const cls = studentPortalState.classData?.class || {};
    pane.innerHTML = `
        <div class="tp-page-header">
            <div>
                <div class="tp-page-kicker">Cài đặt lớp học</div>
                <h1 class="tp-page-title">Thông Tin Lớp Học</h1>
                <p class="tp-page-sub">Xem thông tin lớp hiện tại, chuyển sang lớp khác hoặc rời lớp.</p>
            </div>
        </div>

        <div class="tp-grid-equal">
            <div class="tp-card">
                <h3 class="tp-card-title" style="margin-bottom:14px;">Lớp Học Hiện Tại</h3>
                <div style="display:flex;flex-direction:column;gap:10px;color:var(--text-secondary);font-size:0.92rem;">
                    <div><strong>Tên lớp:</strong> <span style="color:#f8fafc;">${escapeHtml(cls.class_name || '')}</span></div>
                    <div><strong>Giáo viên:</strong> <span style="color:#7dd3fc;">${escapeHtml(cls.teacher_name || '')}</span></div>
                    <div><strong>Mã lớp:</strong> <code>${escapeHtml(cls.class_code || '')}</code></div>
                    <div><strong>Tài khoản học sinh:</strong> ${escapeHtml(currentUser?.full_name || '')} (${escapeHtml(currentUser?.email || '')})</div>
                </div>
                <div style="margin-top:20px;padding-top:14px;border-top:1px solid rgba(148,163,184,0.16);display:flex;gap:10px;flex-wrap:wrap;">
                    <button type="button" class="btn-secondary" id="sp-info-copy-code" style="width:auto;padding:9px 16px;">Sao chép mã lớp</button>
                    <button type="button" class="btn-danger" id="sp-info-leave-class" style="width:auto;padding:9px 18px;">Rời khỏi lớp học này</button>
                </div>
            </div>

            <div class="tp-card">
                <h3 class="tp-card-title" style="margin-bottom:10px;">Chuyển Sang Lớp Học Khác</h3>
                <p style="color:var(--text-muted);font-size:0.86rem;margin-bottom:14px;">Nhập mã lớp mới do Giáo viên cung cấp để chuyển lớp ngay.</p>
                <div class="form-group">
                    <input type="text" id="input-switch-class-code" class="class-code-input-lg" placeholder="Nhập mã lớp mới..." maxlength="10">
                </div>
                <button type="button" class="btn-primary" id="btn-submit-switch-class">Tham Gia Lớp Mới</button>
            </div>
        </div>
    `;

    document.getElementById('sp-info-copy-code')?.addEventListener('click', () => {
        if (!cls.class_code) return;
        navigator.clipboard?.writeText(cls.class_code);
        showToast(`Đã sao chép mã lớp: ${cls.class_code}`);
    });
    document.getElementById('sp-info-leave-class')?.addEventListener('click', handleLeaveClass);
    document.getElementById('btn-submit-switch-class')?.addEventListener('click', async () => {
        const code = (document.getElementById('input-switch-class-code')?.value || '').trim().toUpperCase();
        if (!code) {
            showToast('Vui lòng nhập mã lớp mới.');
            return;
        }
        try {
            const res = await apiPost('/api/classroom/student/join', { class_code: code });
            showToast(res.message || 'Đã chuyển lớp thành công!');
            studentPortalState.tab = 'overview';
            await openStudentPortal('overview');
            refreshAllClassroomFolders();
        } catch (e) {
            showToast('Lỗi tham gia lớp: ' + e.message);
        }
    });
}

async function renderStudentClassroom(body) {
    if (!body) {
        await openStudentPortal();
        return;
    }
    try {
        await fetchStudentPortalBundle();
        renderActiveStudentPortalTab();
    } catch (e) {
        body.innerHTML = `<div style="color: #ef4444; padding: 20px;">Lỗi tải lớp học: ${e.message}</div>`;
    }
}

async function loadStudentAssignmentsList() {
    if (isStudentPortalOpen()) {
        await refreshStudentPortalData();
        return;
    }
    const container = document.getElementById('student-assignments-list');
    if (!container) return;
    try {
        const res = await apiGet('/api/classroom/student/assignments');
        const assignments = res.assignments || [];
        container.innerHTML = assignments.length === 0
            ? `<div class="folder-placeholder" style="padding: 30px; text-align: center;">Hiện tại Thầy/Cô chưa giao bài tập mới nào. Hãy tiếp tục luyện thi 8 chặng HSG nhé!</div>`
            : buildStudentAssignmentsHtml(assignments);
    } catch (e) {
        container.innerHTML = `<div style="color: #ef4444; padding: 15px;">Lỗi: ${e.message}</div>`;
    }
}

async function handleJoinClass() {
    const input = document.getElementById('input-join-class-code');
    const code = input.value.trim().toUpperCase();
    if (!code) {
        alert("Vui lòng nhập mã lớp.");
        return;
    }

    try {
        const res = await apiPost('/api/classroom/student/join', { class_code: code });
        if (res.status === 'pending') {
            showToast(res.message || 'Đã gửi yêu cầu tham gia lớp! Vui lòng chờ giáo viên duyệt.');
        } else {
            showToast(res.message || 'Đã tham gia lớp học thành công!');
        }
        await openClassroomModal();
        refreshAllClassroomFolders();
    } catch (e) {
        alert("Lỗi tham gia lớp: " + e.message);
    }
}

async function handleLeaveClass() {
    const ok = await modernConfirm(
        "Bạn có chắc chắn muốn rời khỏi lớp học này không?\n\nNếu muốn tham gia lại sau này, bạn sẽ cần nhập lại mã mời của giáo viên.",
        "Rời Khỏi Lớp Học",
        "warning",
        "Rời Lớp",
        "Ở Lại",
        true
    );
    if (!ok) return;
    try {
        await apiPost('/api/classroom/student/leave', {});
        showToast('Đã rời khỏi lớp học.');
        await openClassroomModal();
        refreshAllClassroomFolders();
    } catch (e) {
        alert("Lỗi: " + e.message);
    }
}

// ---- CODE & AI MENTOR INSPECTION MODAL ----

function viewSubmissionDetail(studentName, problemId, code, score, totalTests, status, aiFeedback, submittedAt, resultsRaw = null) {
    const safeName = studentName || 'Học sinh';
    const safeTitle = problemId || 'Bài tập';
    const cleanCode = (code === null || code === undefined) ? '' : String(code);

    document.getElementById('submission-viewer-title').textContent = `Chi tiết bài nộp: ${safeTitle}`;
    document.getElementById('submission-viewer-meta').textContent = `Học sinh: ${safeName} • Điểm: ${score ?? 0}/${totalTests ?? 0} (${status || ''}) • Lúc: ${submittedAt ? new Date(submittedAt).toLocaleString('vi-VN') : 'N/A'}`;
    const body = document.getElementById('submission-viewer-body');

    let parsedResults = [];
    try {
        if (Array.isArray(resultsRaw)) parsedResults = resultsRaw;
        else if (typeof resultsRaw === 'string' && resultsRaw.trim()) parsedResults = JSON.parse(resultsRaw);
    } catch (e) {}

    const codeLines = cleanCode.split(/\r?\n/);
    const codeDisplayHtml = cleanCode.trim()
        ? `<div class="code-viewer-lines" id="submitted-code-content">${codeLines.map((ln, idx) => `
            <div class="code-viewer-line">
                <span class="code-viewer-ln">${idx + 1}</span>
                <span class="code-viewer-txt">${ln === '' ? ' ' : escapeHtml(ln)}</span>
            </div>
        `).join('')}</div>`
        : '<p style="color:var(--text-muted); margin:0; font-style:italic;">(Không có mã nguồn được ghi nhận ở lượt nộp này)</p>';

    const testsHtml = parsedResults.length > 0 ? `
        <h4 style="margin:18px 0 8px; color:var(--text-primary); font-size:0.95rem;">Chi tiết từng Test Case (${parsedResults.length} test — bấm để xem Input/Output):</h4>
        <div class="test-results-grid" style="margin-bottom:8px;">
            ${parsedResults.map((r, rIdx) => `
                <div class="test-badge ${escapeHtml(r.status || 'WA')}" style="cursor:pointer;" onclick="toggleTestDetail('sub-viewer-test-${rIdx}')" title="Bấm để xem Input/Output test #${r.test}">
                    #${r.test} ${escapeHtml(r.status || '')} ${r.time_ms ? `(${r.time_ms}ms)` : ''}
                </div>
            `).join('')}
        </div>
        ${parsedResults.map((r, rIdx) => `
            <div class="test-detail" id="sub-viewer-test-${rIdx}" style="margin-bottom:8px;">
                <div class="test-detail-label">Test ${r.test} — ${escapeHtml(r.status || '')} ${r.time_ms ? `(${r.time_ms}ms)` : ''}</div>
                ${(r.input !== undefined && r.input !== '(Ẩn - Test hiệu năng)') ? `
                    <div class="test-detail-label">INPUT:</div>
                    <div class="test-detail-content">${escapeHtml(String(r.input || '(trống)'))}</div>
                    <div class="test-detail-label">OUTPUT HỌC SINH:</div>
                    <div class="test-detail-content" style="color:${r.status === 'AC' ? 'var(--success)' : 'var(--error)'}">${escapeHtml(String(r.student_output || '(trống)'))}</div>
                    <div class="test-detail-label">OUTPUT CHUẨN:</div>
                    <div class="test-detail-content" style="color:var(--success)">${escapeHtml(String(r.expected_output || ''))}</div>
                ` : `<div class="test-detail-content" style="color:var(--text-muted)">Test hiệu năng — chi tiết Input/Output được ẩn</div>`}
                ${r.error ? `<div class="test-detail-label">LỖI:</div><div class="test-detail-content" style="color:var(--error)">${escapeHtml(String(r.error))}</div>` : ''}
            </div>
        `).join('')}
    ` : '';

    const isTeacherViewing = canAccessTeacherPortal(currentUser);
    const teacherSafeFeedback = isTeacherViewing && aiFeedback
        ? aiFeedback.replace(/^Chào em[!,.]?\s*/i, `Nhận xét bài làm của ${safeName}: `)
        : aiFeedback;

    // Khi đang ở Không gian Giáo viên -> render nội tuyến 2 cột toàn trang (KHÔNG MODAL NỔI)
    if (isTeacherPortalOpen()) {
        const pane = getTeacherWorkspacePane();
        const prevSub = teacherPortalState.subView && teacherPortalState.subView.type !== 'submission'
            ? teacherPortalState.subView
            : null;
        teacherPortalState.subView = { type: 'submission', backSubView: prevSub, backTab: teacherPortalState.tab };
        const teacherMain = document.getElementById('teacher-main');
        if (teacherMain) teacherMain.scrollTo({ top: 0, behavior: 'smooth' });

        pane.innerHTML = `
            <div class="tp-breadcrumb-bar">
                <button type="button" class="tp-back-btn" onclick="goBackFromTeacherSubView()">← Quay lại</button>
                <span class="tp-breadcrumb-trail">Chi tiết bài nộp / <strong>${escapeHtml(safeName)} — ${escapeHtml(safeTitle)}</strong></span>
            </div>

            <div class="tp-score-banner">
                <div>
                    <div style="font-size:0.76rem; color:#7dd3fc; font-weight:700; text-transform:uppercase; letter-spacing:0.06em;">Bài nộp lập trình Python</div>
                    <h2 style="margin:4px 0 2px; font-size:1.3rem; color:#f8fafc;">${escapeHtml(safeTitle)}</h2>
                    <div style="color:var(--text-muted); font-size:0.86rem;">
                        Học sinh: <strong style="color:#f8fafc;">${escapeHtml(safeName)}</strong> • Nộp lúc: ${submittedAt ? new Date(submittedAt).toLocaleString('vi-VN') : 'N/A'}
                    </div>
                </div>
                <div style="text-align:right;">
                    <div class="tp-score-big" style="color:${status === 'AC' ? '#34d399' : '#f87171'};">${score ?? 0} / ${totalTests ?? 0}</div>
                    <span class="difficulty-badge ${status === 'AC' ? 'easy' : 'hard'}" style="padding:2px 10px; font-size:0.78rem;">${escapeHtml(status || '')}</span>
                </div>
            </div>

            <div class="tp-submission-split">
                <div class="tp-card">
                    <div class="tp-card-header">
                        <div>
                            <h3 class="tp-card-title">Mã nguồn học sinh đã nộp (${codeLines.length} dòng)</h3>
                        </div>
                        <button type="button" class="btn-secondary" id="btn-copy-submitted-code" style="padding: 5px 12px; font-size: 0.8rem;">Sao chép code</button>
                    </div>
                    <div class="code-viewer-box">
                        ${codeDisplayHtml}
                    </div>
                    ${testsHtml}
                </div>

                <div class="tp-card">
                    <div class="tp-card-header">
                        <div>
                            <h3 class="tp-card-title" style="color:var(--accent-secondary);">Nhận xét từ AI Mentor</h3>
                            <div class="tp-card-sub">Phân tích độ phức tạp &amp; gợi ý tối ưu</div>
                        </div>
                    </div>
                    <div class="ai-critique-box" style="margin-top:0;">
                        ${teacherSafeFeedback ? renderMarkdown(teacherSafeFeedback) : '<p style="color:var(--text-muted);margin:0;">Chưa có nhận xét từ AI cho bài này.</p>'}
                    </div>
                </div>
            </div>
        `;

        document.getElementById('btn-copy-submitted-code')?.addEventListener('click', () => {
            navigator.clipboard.writeText(cleanCode);
            showToast('Đã sao chép mã nguồn!');
        });
        renderMath(pane);
        return;
    }

    body.innerHTML = `
        <div style="margin-bottom: 10px; display:flex; justify-content:space-between; align-items:center;">
            <h4 style="margin:0; color:var(--text-primary); font-size:0.95rem;">Mã nguồn (Code) học sinh đã nộp (${codeLines.length} dòng):</h4>
            <button type="button" class="btn-secondary" id="btn-copy-submitted-code" style="padding: 4px 12px; font-size: 0.8rem;">Sao chép code</button>
        </div>
        <div class="code-viewer-box">
            ${codeDisplayHtml}
        </div>

        ${testsHtml}

        <div style="margin:20px 0 8px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
            <h4 style="margin:0; color:var(--accent-secondary); font-size:0.95rem;">Nhận xét từ AI Mentor</h4>
            <span class="ai-context-note">${isTeacherViewing ? 'Bản nhận xét tự động gửi cho học sinh' : 'Nhận xét chi tiết từ AI Mentor'}</span>
        </div>
        <div class="ai-critique-box">
            ${teacherSafeFeedback ? renderMarkdown(teacherSafeFeedback) : '<p style="color:var(--text-muted);margin:0;">Chưa có nhận xét từ AI cho bài này.</p>'}
        </div>
    `;

    document.getElementById('btn-copy-submitted-code')?.addEventListener('click', () => {
        navigator.clipboard.writeText(cleanCode);
        showToast('Đã sao chép mã nguồn!');
    });

    renderMath(body);
    openModal('modal-submission-detail');
}

// ============================================================================
// STUDENT ONLINE QUIZ EXAM RUNNER (AZOTA STYLE)
// ============================================================================

let currentStudentExamId = null;
let currentExamData = null;
let studentExamAnswers = {};
let examTimerInterval = null;
let examTimeTotalSeconds = 0;
let examTimeRemaining = 0;

async function openStudentQuizExam(assignmentId, title) {
    currentStudentExamId = assignmentId;
    studentExamAnswers = {};
    clearInterval(examTimerInterval);

    document.getElementById('quiz-exam-title').textContent = title || 'Đề Thi Trắc Nghiệm';
    document.getElementById('quiz-exam-meta').textContent = 'Đang tải đề thi...';
    const body = document.getElementById('quiz-exam-body');
    body.innerHTML = '<div style="text-align:center; padding: 60px; color: var(--text-muted); width:100%;">Đang tải nội dung đề thi...</div>';

    openModal('modal-student-quiz');

    try {
        const res = await apiGet(`/api/classroom/student/assignment/${assignmentId}/quiz`);
        currentExamData = res;

        document.getElementById('quiz-exam-title').textContent = res.title || title;
        document.getElementById('quiz-exam-meta').textContent = `Giáo viên: ${res.teacher_name} • Lớp: ${res.class_name} • ${res.total_questions} câu hỏi (${res.duration_minutes || 45} phút)`;

        if (res.has_submitted) {
            // Đã nộp bài: Xem lại kết quả và lời giải
            document.getElementById('btn-submit-exam-quiz').style.display = 'none';
            document.getElementById('quiz-timer-box').style.display = 'none';
            studentExamAnswers = res.user_answers || {};
            renderExamResultReview(res);
        } else {
            // Bắt đầu làm bài thi
            document.getElementById('btn-submit-exam-quiz').style.display = 'block';
            document.getElementById('quiz-timer-box').style.display = 'flex';
            
            // Cài đặt Timer
            examTimeTotalSeconds = (res.duration_minutes || 45) * 60;
            examTimeRemaining = examTimeTotalSeconds;
            updateExamTimerDisplay();
            startExamTimer();

            renderStudentExamView(res, assignmentId);
        }

    } catch (e) {
        body.innerHTML = `<div style="color: #ef4444; padding: 40px; text-align:center; width:100%;">Lỗi tải đề thi: ${e.message}</div>`;
    }
}
window.openStudentQuizExam = openStudentQuizExam;

async function closeStudentQuizModal() {
    if (examTimerInterval && !currentExamData?.has_submitted) {
        const ok = await modernConfirm(
            "Bạn đang trong phòng thi! Đóng cửa sổ sẽ không dừng thời gian làm bài. Bạn có chắc muốn thoát ra ngoài?",
            "Cảnh Báo Phòng Thi",
            "warning",
            "Thoát Ra",
            "Tiếp Tục Làm Bài",
            true
        );
        if (!ok) return;
    }
    clearInterval(examTimerInterval);
    closeModals();
}
window.closeStudentQuizModal = closeStudentQuizModal;

function startExamTimer() {
    clearInterval(examTimerInterval);
    examTimerInterval = setInterval(() => {
        examTimeRemaining--;
        updateExamTimerDisplay();

        if (examTimeRemaining <= 0) {
            clearInterval(examTimerInterval);
            alert("ĐÃ HẾT GIỜ LÀM BÀI! Hệ thống sẽ tự động nộp bài thi của bạn.");
            submitStudentQuizExam(true);
        }
    }, 1000);
}

function updateExamTimerDisplay() {
    const el = document.getElementById('quiz-timer-val');
    const box = document.getElementById('quiz-timer-box');
    if (!el) return;

    const m = Math.floor(examTimeRemaining / 60);
    const s = examTimeRemaining % 60;
    el.textContent = `${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;

    if (examTimeRemaining <= 300) { // còn dưới 5 phút
        box?.classList.add('timer-warning');
    } else {
        box?.classList.remove('timer-warning');
    }
}

function countStudentQuizAnswered() {
    const questions = currentExamData?.questions || [];
    let cnt = 0;
    questions.forEach(q => {
        const val = studentExamAnswers[String(q.id)] ?? studentExamAnswers[q.id];
        if (window.isQuizQuestionAnswered(q, val)) cnt++;
    });
    return cnt;
}

function renderStudentExamView(exam, assignmentId) {
    const body = document.getElementById('quiz-exam-body');
    const questions = exam.questions || [];
    const optLabels = ['A', 'B', 'C', 'D'];
    const tfLabels = ['a', 'b', 'c', 'd', 'e', 'f'];
    const hasMcq = questions.some(q => !window.isTFQuestion(q));
    const hasTF = questions.some(q => window.isTFQuestion(q));

    let shownMcqHeader = false;
    let shownTFHeader = false;

    body.innerHTML = `
        <!-- Cột trái: Đề thi câu hỏi -->
        <div class="quiz-exam-questions-column">
            ${questions.map((q, idx) => {
                const isTF = window.isTFQuestion(q);
                let sectionBanner = '';
                if (hasMcq && hasTF) {
                    if (!isTF && !shownMcqHeader) {
                        shownMcqHeader = true;
                        sectionBanner = `<div class="exam-section-divider"><span>PHẦN I. Câu trắc nghiệm nhiều phương án lựa chọn</span><small>Chọn 1 phương án đúng A, B, C hoặc D</small></div>`;
                    } else if (isTF && !shownTFHeader) {
                        shownTFHeader = true;
                        sectionBanner = `<div class="exam-section-divider tf-section"><span>PHẦN II. Câu trắc nghiệm Đúng / Sai</span><small>Trong mỗi ý a), b), c), d) ở mỗi câu, chọn Đúng hoặc Sai</small></div>`;
                    }
                }

                if (isTF) {
                    const stmts = q.statements || [];
                    const curObj = (studentExamAnswers[String(q.id)] && typeof studentExamAnswers[String(q.id)] === 'object')
                        ? studentExamAnswers[String(q.id)]
                        : {};
                    return `
                        ${sectionBanner}
                        <div class="quiz-question-card tf-student-card" id="student-q-${q.id}" style="margin-bottom:24px;">
                            <div class="q-header">
                                <span class="q-badge">Câu ${idx + 1} / ${questions.length}</span>
                                <span class="q-type-pill q-type-tf">Đúng / Sai (${stmts.length} ý)</span>
                            </div>
                            <h3 class="q-title" style="margin-bottom:16px;">${escapeHtml(q.question)}</h3>
                            <div class="tf-student-list">
                                ${stmts.map((st, si) => {
                                    const picked = curObj[String(si)];
                                    return `
                                        <div class="tf-student-row">
                                            <div class="tf-student-stmt"><b>${tfLabels[si] || (si + 1)})</b> ${escapeHtml(st.text || '')}</div>
                                            <div class="tf-toggle-group">
                                                <button type="button" class="tf-toggle-btn ${picked === true ? 'active-true' : ''}" id="tf-btn-${q.id}-${si}-true" onclick="handleStudentPickTFStatement(${q.id}, ${si}, true)">Đúng</button>
                                                <button type="button" class="tf-toggle-btn ${picked === false ? 'active-false' : ''}" id="tf-btn-${q.id}-${si}-false" onclick="handleStudentPickTFStatement(${q.id}, ${si}, false)">Sai</button>
                                            </div>
                                        </div>
                                    `;
                                }).join('')}
                            </div>
                        </div>
                    `;
                }

                return `
                    ${sectionBanner}
                    <div class="quiz-question-card" id="student-q-${q.id}" style="margin-bottom:24px;">
                        <div class="q-header">
                            <span class="q-badge">Câu ${idx + 1} / ${questions.length}</span>
                        </div>
                        <h3 class="q-title" style="margin-bottom:18px;">${escapeHtml(q.question)}</h3>
                        <div class="q-options-list">
                            ${(q.options || []).map((opt, optIdx) => `
                                <button type="button" class="quiz-opt opt-clickable" id="opt-btn-${q.id}-${optIdx}" onclick="handleStudentPickExamOption(${q.id}, ${optIdx})">
                                    <span class="opt-text"><b>${optLabels[optIdx]}.</b> ${escapeHtml(opt)}</span>
                                </button>
                            `).join('')}
                        </div>
                    </div>
                `;
            }).join('')}
        </div>

        <!-- Cột phải: Phiếu tô đáp án nhanh (Answer Palette) -->
        <div class="quiz-exam-palette-column ${window.innerWidth <= 900 ? 'mob-collapsed' : ''}" id="quiz-exam-palette-col">
            <h4 style="margin:0; font-size:1rem; color:var(--text-primary); display:flex; justify-content:space-between; align-items:center; gap:8px;">
                <button type="button" class="mobile-palette-toggle-btn" id="quiz-mob-palette-toggle" onclick="toggleStudentQuizPalette()">
                    Phiếu Trả Lời <span id="quiz-mob-palette-arrow">${window.innerWidth <= 900 ? '▲' : '▼'}</span>
                </button>
                <span class="mob-palette-desktop-title">Phiếu Trả Lời</span>
                <span style="font-size:0.8rem; color:#7dd3fc;" id="exam-answered-counter">0 / ${questions.length} câu</span>
            </h4>
            <small class="mob-palette-hint" style="color:var(--text-muted); margin-top:4px; display:block;">Bấm số câu để cuộn nhanh đến câu hỏi</small>

            <div class="quiz-palette-grid">
                ${questions.map((q, idx) => `
                    <div class="quiz-palette-item ${window.isTFQuestion(q) ? 'is-tf-item' : ''}" id="sheet-item-${q.id}" onclick="scrollToExamQuestion(${q.id})">
                        <div class="q-num-label">${idx + 1}${window.isTFQuestion(q) ? '<span class="q-tf-dot" title="Đúng/Sai">Đ/S</span>' : ''}</div>
                        <div class="q-ans-label" id="sheet-ans-${q.id}">-</div>
                    </div>
                `).join('')}
            </div>

            <div class="mob-palette-footer" style="margin-top:auto; padding-top:20px;">
                <button type="button" class="btn-primary" style="width:100%; padding:12px; font-weight:700; font-size:1rem;" onclick="submitStudentQuizExam(false)">
                    Nộp Bài Thi
                </button>
            </div>
        </div>
    `;

    renderMath(body);

    document.getElementById('btn-submit-exam-quiz').onclick = () => submitStudentQuizExam(false);
}

window.handleStudentPickExamOption = function(qId, optIdx) {
    studentExamAnswers[String(qId)] = optIdx;
    const optLabels = ['A', 'B', 'C', 'D'];

    // Update buttons in question card
    for (let i = 0; i < 4; i++) {
        const btn = document.getElementById(`opt-btn-${qId}-${i}`);
        if (btn) {
            btn.classList.toggle('opt-correct', i === optIdx);
        }
    }

    // Update sheet item
    const sheetItem = document.getElementById(`sheet-item-${qId}`);
    const sheetAns = document.getElementById(`sheet-ans-${qId}`);
    if (sheetItem && sheetAns) {
        sheetItem.classList.add('answered');
        sheetItem.classList.remove('answered-partial');
        sheetAns.textContent = optLabels[optIdx];
    }

    const totalQ = currentExamData?.questions?.length || 0;
    const counter = document.getElementById('exam-answered-counter');
    if (counter) counter.textContent = `${countStudentQuizAnswered()} / ${totalQ} câu`;
};

window.handleStudentPickTFStatement = function(qId, stmtIdx, boolVal) {
    const key = String(qId);
    if (!studentExamAnswers[key] || typeof studentExamAnswers[key] !== 'object') {
        studentExamAnswers[key] = {};
    }
    studentExamAnswers[key][String(stmtIdx)] = Boolean(boolVal);

    const btnTrue = document.getElementById(`tf-btn-${qId}-${stmtIdx}-true`);
    const btnFalse = document.getElementById(`tf-btn-${qId}-${stmtIdx}-false`);
    if (btnTrue) btnTrue.classList.toggle('active-true', boolVal === true);
    if (btnFalse) btnFalse.classList.toggle('active-false', boolVal === false);

    const q = (currentExamData?.questions || []).find(item => String(item.id) === key);
    const sheetItem = document.getElementById(`sheet-item-${qId}`);
    const sheetAns = document.getElementById(`sheet-ans-${qId}`);
    if (q && sheetItem && sheetAns) {
        const ansCnt = window.getTFAnsweredCount(q, studentExamAnswers[key]);
        const stTotal = (q.statements || []).length;
        sheetItem.classList.toggle('answered', stTotal > 0 && ansCnt === stTotal);
        sheetItem.classList.toggle('answered-partial', ansCnt > 0 && ansCnt < stTotal);
        sheetAns.textContent = window.formatTFPaletteText(q, studentExamAnswers[key]);
    }

    const totalQ = currentExamData?.questions?.length || 0;
    const counter = document.getElementById('exam-answered-counter');
    if (counter) counter.textContent = `${countStudentQuizAnswered()} / ${totalQ} câu`;
};

window.toggleStudentQuizPalette = function() {
    const col = document.getElementById('quiz-exam-palette-col');
    if (!col) return;
    const isCollapsed = col.classList.toggle('mob-collapsed');
    const arr = document.getElementById('quiz-mob-palette-arrow');
    if (arr) arr.textContent = isCollapsed ? '▲' : '▼';
};

window.scrollToExamQuestion = function(qId) {
    const el = document.getElementById(`student-q-${qId}`);
    if (el) {
        const scroller = el.closest('.quiz-exam-questions-column') || document.getElementById('quiz-exam-body');
        scrollWithinContainer(scroller, el, { block: 'center' });
        el.classList.add('highlight-pulse');
        setTimeout(() => el.classList.remove('highlight-pulse'), 1000);
    }
    if (window.innerWidth <= 900) {
        const col = document.getElementById('quiz-exam-palette-col');
        if (col && !col.classList.contains('mob-collapsed')) {
            col.classList.add('mob-collapsed');
            const arr = document.getElementById('quiz-mob-palette-arrow');
            if (arr) arr.textContent = '▲';
        }
    }
};

async function submitStudentQuizExam(isAutoSubmit = false) {
    const totalQ = currentExamData?.questions?.length || 0;
    const answeredCount = countStudentQuizAnswered();

    if (!isAutoSubmit) {
        if (answeredCount < totalQ) {
            const ok = await modernConfirm(
                `Bạn mới hoàn thành đủ <strong>${answeredCount}/${totalQ}</strong> câu hỏi.<br><br>Bạn có chắc chắn muốn nộp bài thi ngay bây giờ không?`,
                "Xác Nhận Nộp Bài Thi",
                "warning",
                "Vẫn Nộp Bài",
                "Làm Tiếp",
                true
            );
            if (!ok) return;
        } else {
            const ok = await modernConfirm(
                `Bạn đã hoàn thành toàn bộ <strong>${totalQ}/${totalQ}</strong> câu hỏi!<br><br>Xác nhận nộp bài thi để hệ thống chấm điểm?`,
                "Nộp Bài Thi",
                "info",
                "Nộp Bài Ngay",
                "Kiểm Tra Lại"
            );
            if (!ok) return;
        }
    }

    clearInterval(examTimerInterval);
    const timeSpent = examTimeTotalSeconds - examTimeRemaining;

    const btnSubmitTop = document.getElementById('btn-submit-exam-quiz');
    if (btnSubmitTop) {
        btnSubmitTop.disabled = true;
        btnSubmitTop.textContent = 'Đang nộp...';
    }

    try {
        const res = await apiPost(`/api/classroom/student/assignment/${currentStudentExamId}/submit-quiz`, {
            answers: studentExamAnswers,
            time_spent_seconds: timeSpent
        });

        showToast(`Đã nộp bài thành công! Bạn đạt ${res.score_10}/10 điểm.`);
        document.getElementById('btn-submit-exam-quiz').style.display = 'none';
        document.getElementById('quiz-timer-box').style.display = 'none';

        renderExamResultReview({
            ...currentExamData,
            has_submitted: true,
            score: res.score,
            score_10: res.score_10,
            correct_full_count: res.correct_full_count,
            total_tests: res.total,
            total_questions: res.total_questions || totalQ,
            status: res.status,
            submitted_at: new Date().toISOString(),
            user_answers: studentExamAnswers,
            results: res.results || [],
            questions: res.full_questions || currentExamData.questions
        });

        // Tải lại danh sách bài tập lớp học để cập nhật trạng thái
        if (isStudentPortalOpen()) {
            refreshStudentPortalData();
        } else {
            loadStudentAssignmentsList();
        }
        renderSidebar();

    } catch (e) {
        alert("Lỗi nộp bài thi: " + e.message);
        if (btnSubmitTop) {
            btnSubmitTop.disabled = false;
            btnSubmitTop.textContent = 'Nộp Bài';
        }
    }
}
window.submitStudentQuizExam = submitStudentQuizExam;

function renderExamResultReview(data) {
    const body = document.getElementById('quiz-exam-body');
    const questions = data.questions || [];
    const userAnswers = data.user_answers || {};
    const optLabels = ['A', 'B', 'C', 'D'];
    const tfLabels = ['a', 'b', 'c', 'd', 'e', 'f'];
    const hasTF = questions.some(q => window.isTFQuestion(q));

    const totalQ = questions.length || data.total_questions || 1;
    let score10Val = data.score_10;
    if (score10Val === undefined || score10Val === null) {
        const m = String(data.status || '').match(/([\d.]+)\s*\/\s*10/);
        if (m) score10Val = parseFloat(m[1]);
        else score10Val = ((data.score || 0) * (10 / (data.total_tests || totalQ || 1)));
    }
    const score10 = Number(score10Val || 0).toFixed(hasTF ? 2 : 1);

    let fullCorrectCnt = 0;
    questions.forEach(q => {
        const ua = userAnswers[String(q.id)] ?? userAnswers[q.id];
        if (window.isTFQuestion(q)) {
            const stmts = q.statements || [];
            let m = 0;
            stmts.forEach((st, si) => {
                if (ua && typeof ua === 'object' && ua[String(si)] === Boolean(st.answer)) m++;
            });
            if (stmts.length > 0 && m === stmts.length) fullCorrectCnt++;
        } else if (ua !== undefined && Number(ua) === Number(q.answer)) {
            fullCorrectCnt++;
        }
    });

    const summaryLine = hasTF
        ? `Đúng trọn vẹn <b>${fullCorrectCnt} / ${totalQ} câu</b> (tính điểm lũy tiến phần Đúng/Sai) • Đã nộp lúc ${new Date(data.submitted_at || Date.now()).toLocaleString('vi-VN')}`
        : `Đúng <b>${fullCorrectCnt} / ${totalQ} câu</b> (${Math.round((fullCorrectCnt / totalQ) * 100)}%) • Đã nộp lúc ${new Date(data.submitted_at || Date.now()).toLocaleString('vi-VN')}`;

    body.innerHTML = `
        <div style="flex:1; overflow-y:auto; padding:24px 32px;">
            <div class="quiz-result-hero">
                <h2 style="margin:0; color:#fff; font-size:1.6rem;">KẾT QUẢ BÀI THI</h2>
                <div class="quiz-result-score-val">${score10} <span style="font-size:1.4rem; color:var(--text-muted);">/ 10</span></div>
                <div class="quiz-result-sub">${summaryLine}</div>
            </div>

            <h3 style="margin:0 0 16px; color:var(--text-primary); font-size:1.2rem;">Chi tiết từng câu hỏi &amp; Lời giải:</h3>
            
            <div style="display:flex; flex-direction:column; gap:20px;">
                ${questions.map((q, idx) => {
                    const userChoice = userAnswers[String(q.id)] ?? userAnswers[q.id];

                    if (window.isTFQuestion(q)) {
                        const stmts = q.statements || [];
                        let matched = 0;
                        stmts.forEach((st, si) => {
                            if (userChoice && typeof userChoice === 'object' && userChoice[String(si)] === Boolean(st.answer)) matched++;
                        });
                        const ratioPct = Math.round(window.calcTFRatio(matched, stmts.length) * 100);
                        const cardCls = matched === stmts.length ? 'card-correct' : 'card-wrong';
                        const tagCls = matched === stmts.length ? 'tag-success' : (matched > 0 ? 'tag-partial' : 'tag-danger');
                        return `
                            <div class="quiz-question-card ${cardCls}" id="review-q-${q.id}">
                                <div class="q-header">
                                    <div style="display:flex; align-items:center; gap:8px;">
                                        <span class="q-badge">Câu ${idx + 1} / ${questions.length}</span>
                                        <span class="q-type-pill q-type-tf">Đúng / Sai</span>
                                    </div>
                                    <span class="q-status-tag ${tagCls}">
                                        ĐÚNG ${matched}/${stmts.length} Ý (${ratioPct}%)
                                    </span>
                                </div>
                                <h3 class="q-title">${escapeHtml(q.question)}</h3>
                                <div class="tf-review-list">
                                    ${stmts.map((st, si) => {
                                        const picked = (userChoice && typeof userChoice === 'object') ? userChoice[String(si)] : undefined;
                                        const expected = Boolean(st.answer);
                                        const ok = picked === expected;
                                        const pickedLabel = picked === true ? 'Đúng' : (picked === false ? 'Sai' : 'Chưa chọn');
                                        const expLabel = expected ? 'Đúng' : 'Sai';
                                        return `
                                            <div class="tf-review-row ${ok ? 'tf-row-correct' : 'tf-row-wrong'}">
                                                <div class="tf-review-text"><b>${tfLabels[si] || (si + 1)})</b> ${escapeHtml(st.text || '')}</div>
                                                <div class="tf-review-meta">
                                                    <span class="tf-ans-chip ${ok ? 'chip-ok' : 'chip-err'}">Bạn chọn: ${pickedLabel}</span>
                                                    <span class="tf-ans-chip chip-key">Đáp án: ${expLabel}</span>
                                                </div>
                                            </div>
                                        `;
                                    }).join('')}
                                </div>
                                ${q.explanation ? `
                                    <div class="quiz-explain-box" style="margin-top:14px;">
                                        <div class="explain-box-title">LỜI GIẢI CHI TIẾT:</div>
                                        <div class="explain-box-content">${escapeHtml(q.explanation)}</div>
                                    </div>
                                ` : ''}
                            </div>
                        `;
                    }

                    const isCorrect = (userChoice !== undefined && Number(userChoice) === Number(q.answer));
                    const isSkipped = userChoice === undefined;

                    return `
                        <div class="quiz-question-card ${isCorrect ? 'card-correct' : 'card-wrong'}" id="review-q-${q.id}">
                            <div class="q-header">
                                <span class="q-badge">Câu ${idx + 1} / ${questions.length}</span>
                                <span class="q-status-tag ${isCorrect ? 'tag-success' : 'tag-danger'}">
                                    ${isCorrect ? 'ĐÚNG' : (isSkipped ? 'CHƯA TRẢ LỜI' : 'SAI')}
                                </span>
                            </div>
                            <h3 class="q-title">${escapeHtml(q.question)}</h3>
                            <div class="q-options-list">
                                ${(q.options || []).map((opt, optIdx) => {
                                    let optClass = 'quiz-opt';
                                    let badge = '';
                                    if (optIdx === Number(q.answer)) {
                                        optClass += ' opt-correct';
                                        badge = '<span class="opt-badge correct-badge">Đáp án đúng</span>';
                                    } else if (optIdx === Number(userChoice)) {
                                        optClass += ' opt-wrong';
                                        badge = '<span class="opt-badge wrong-badge">Lựa chọn của bạn</span>';
                                    }
                                    return `
                                        <div class="${optClass}">
                                            <span class="opt-text"><b>${optLabels[optIdx]}.</b> ${escapeHtml(opt)}</span>
                                            ${badge}
                                        </div>
                                    `;
                                }).join('')}
                            </div>
                            ${q.explanation ? `
                                <div class="quiz-explain-box" style="margin-top:14px;">
                                    <div class="explain-box-title">LỜI GIẢI CHI TIẾT:</div>
                                    <div class="explain-box-content">${escapeHtml(q.explanation)}</div>
                                </div>
                            ` : ''}
                        </div>
                    `;
                }).join('')}
            </div>
        </div>
    `;

    renderMath(body);
}

