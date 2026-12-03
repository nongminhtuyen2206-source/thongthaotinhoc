/**
 * exams.js - Tổ chức Kì thi theo Lớp học (Quy chế thi tập trung tại trường)
 * - Giáo viên: Tạo kì thi chỉ với Thời gian bắt đầu, Thời lượng làm bài, Khóa cổng sau X phút (mặc định 5p).
 *   Giám sát trực tiếp 4s, duyệt/từ chối học sinh xin vào muộn, đình chỉ nóng, xuất Excel (.xlsx),
 *   AI phân tích nhận xét nhiều kì thi.
 * - Học sinh: Khóa cổng sau giờ quy định (nhấn xin phép GV vào muộn), trộn đề riêng từng người,
 *   Chống gian lận 7 lớp (Single-Session token, BroadcastChannel anti-tab, Heartbeat 5s,
 *   Fullscreen Lock 10s, Blur khi mất focus + đo thời gian rời đi, Watermark định danh,
 *   chặn PrintScreen/In/Copy/DevTools, quét 35+ tiện ích AI & Shadow DOM).
 */

(function () {
    const EXAM_STATE = {
        teacherSubTab: 'list', // 'list' | 'create' | 'edit' | 'detail' | 'ai'
        teacherExams: [],
        editingExamId: null,
        detailExamId: null,
        detailReport: null,
        detailPollTimer: null,
        draftQuestions: [],
        draftMeta: null,
        aiSelectedExamIds: new Set(),
        aiMatrixData: null,
        aiLatestClassComment: '',

        // Student exam room state
        activeExam: null,
        sessionToken: '',
        studentAnswers: {},
        currentPageIdx: 0,
        timerInterval: null,
        heartbeatInterval: null,
        fsCountdownTimer: null,
        remainingSec: 0,
        spentSec: 0,
        awayDeltaSec: 0,
        blurStartedAt: 0,
        violationCount: 0,
        maxViolations: 3,
        isLockedOrDone: false,
        isSubmitting: false,
        proctorCleanups: [],
        lastBlurAt: 0,
        lastViolAt: {},
        draftSaveTimer: null,
        broadcastChan: null,
        countdownTickerId: null,
        countdownRefreshTimer: null,
    };

    function isMobileDevice() {
        return window.innerWidth <= 900 || (window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    }

    function pad2(n) {
        return n < 10 ? '0' + n : String(n);
    }

    function toDatetimeLocalValue(d) {
        return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    }

    function parseLocalIsoDt(raw) {
        if (!raw) return null;
        if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
        const s = String(raw).trim();
        if (!s) return null;
        const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
        if (m) {
            const hasExplicitTz = /([+-]\d{2}:?\d{2}|Z)$/i.test(s);
            if (!hasExplicitTz) {
                return new Date(
                    parseInt(m[1], 10),
                    parseInt(m[2], 10) - 1,
                    parseInt(m[3], 10),
                    parseInt(m[4] || '0', 10),
                    parseInt(m[5] || '0', 10),
                    parseInt(m[6] || '0', 10)
                );
            }
        }
        const d = new Date(s);
        return Number.isNaN(d.getTime()) ? null : d;
    }

    function formatDisplayDt(raw) {
        if (!raw) return '---';
        try {
            const d = parseLocalIsoDt(raw);
            if (!d) return raw;
            return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())} ${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
        } catch (e) {
            return raw;
        }
    }

    function formatTimeOnly(raw) {
        if (!raw) return '---';
        try {
            const d = parseLocalIsoDt(raw);
            if (!d) return raw;
            return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
        } catch (e) {
            return raw;
        }
    }

    function formatCountdownParts(totalSec) {
        const rem = Math.max(0, Math.floor(Number(totalSec) || 0));
        const days = Math.floor(rem / 86400);
        const hours = Math.floor((rem % 86400) / 3600);
        const mins = Math.floor((rem % 3600) / 60);
        const secs = rem % 60;
        return { days, hours, mins, secs };
    }

    function formatCountdownText(totalSec, compact = false) {
        const { days, hours, mins, secs } = formatCountdownParts(totalSec);
        if (compact) {
            if (days > 0) return `${days}n ${hours}g ${mins}p`;
            if (hours > 0) return `${hours}g ${pad2(mins)}p`;
            return `${pad2(mins)}:${pad2(secs)}`;
        }
        const parts = [];
        if (days > 0) parts.push(`${days} ngày`);
        parts.push(`${hours} giờ`);
        parts.push(`${mins} phút`);
        parts.push(`${secs} giây`);
        return parts.join(' ');
    }

    function resolveExamOpenAtMs(ex) {
        if (!ex) return 0;
        if (typeof ex._openAtClientMs === 'number' && ex._openAtClientMs > 0) {
            return ex._openAtClientMs;
        }
        if (typeof ex.seconds_until_start === 'number' && ex.seconds_until_start > 0) {
            const ms = Date.now() + ex.seconds_until_start * 1000;
            ex._openAtClientMs = ms;
            return ms;
        }
        const d = parseLocalIsoDt(ex.start_time);
        return d ? d.getTime() : 0;
    }

    function stampExamClientTargets(exams) {
        if (!Array.isArray(exams)) return;
        const nowMs = Date.now();
        exams.forEach(ex => {
            if (!ex) return;
            if (typeof ex.seconds_until_start === 'number' && ex.seconds_until_start > 0) {
                ex._openAtClientMs = nowMs + ex.seconds_until_start * 1000;
            } else {
                const d = parseLocalIsoDt(ex.start_time);
                ex._openAtClientMs = d ? d.getTime() : 0;
            }
        });
    }
    window.stampExamClientTargets = stampExamClientTargets;

    function buildExamCountdownHtml(ex) {
        const openAtMs = resolveExamOpenAtMs(ex);
        if (!openAtMs) return '';
        const remSec = Math.max(0, Math.ceil((openAtMs - Date.now()) / 1000));
        const { days, hours, mins, secs } = formatCountdownParts(remSec);
        return `
            <div class="exam-countdown-box" data-exam-open-ms="${openAtMs}" data-exam-id="${ex.id}">
                <span class="exam-countdown-label">Mở phòng thi sau</span>
                <div class="exam-countdown-units">
                    <span class="exam-cd-unit"><strong data-cd-d>${days}</strong><small>ngày</small></span>
                    <span class="exam-cd-unit"><strong data-cd-h>${pad2(hours)}</strong><small>giờ</small></span>
                    <span class="exam-cd-unit"><strong data-cd-m>${pad2(mins)}</strong><small>phút</small></span>
                    <span class="exam-cd-unit"><strong data-cd-s>${pad2(secs)}</strong><small>giây</small></span>
                </div>
            </div>
        `;
    }

    function triggerCountdownOpenRefresh() {
        if (EXAM_STATE.countdownRefreshTimer) return;
        EXAM_STATE.countdownRefreshTimer = setTimeout(async () => {
            EXAM_STATE.countdownRefreshTimer = null;
            try {
                if (typeof window.isStudentPortalOpen === 'function' && window.isStudentPortalOpen() && typeof window.refreshStudentPortalData === 'function') {
                    await window.refreshStudentPortalData();
                } else if (document.getElementById('student-class-exams-list')) {
                    await loadStudentClassExamsList();
                }
                if (typeof window.refreshAllClassroomFolders === 'function') {
                    window.refreshAllClassroomFolders();
                }
                const tpPane = document.getElementById('teacher-workspace-body');
                if (tpPane && tpPane.querySelector('.tp-exam-grid') && typeof window.loadTeacherExamsPane === 'function') {
                    window.loadTeacherExamsPane('list');
                }
            } catch (e) { }
        }, 900);
    }

    function tickExamCountdowns() {
        const boxNodes = document.querySelectorAll('[data-exam-open-ms]');
        const compactNodes = document.querySelectorAll('[data-exam-open-compact]');
        if (!boxNodes.length && !compactNodes.length) {
            if (EXAM_STATE.countdownTickerId) {
                clearInterval(EXAM_STATE.countdownTickerId);
                EXAM_STATE.countdownTickerId = null;
            }
            return;
        }
        const nowMs = Date.now();
        let anyExpired = false;

        boxNodes.forEach(el => {
            const targetMs = parseInt(el.dataset.examOpenMs || '0', 10);
            if (!targetMs) return;
            const diffSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
            const { days, hours, mins, secs } = formatCountdownParts(diffSec);
            const dEl = el.querySelector('[data-cd-d]');
            const hEl = el.querySelector('[data-cd-h]');
            const mEl = el.querySelector('[data-cd-m]');
            const sEl = el.querySelector('[data-cd-s]');
            if (dEl) dEl.textContent = String(days);
            if (hEl) hEl.textContent = pad2(hours);
            if (mEl) mEl.textContent = pad2(mins);
            if (sEl) sEl.textContent = pad2(secs);
            if (diffSec <= 0 && !el.dataset.cdExpired) {
                el.dataset.cdExpired = '1';
                el.classList.add('is-opening');
                const lbl = el.querySelector('.exam-countdown-label');
                if (lbl) lbl.textContent = 'Đang mở phòng thi...';
                anyExpired = true;
            }
        });

        compactNodes.forEach(el => {
            const targetMs = parseInt(el.dataset.examOpenCompact || '0', 10);
            if (!targetMs) return;
            const diffSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
            if (diffSec <= 0) {
                el.textContent = 'Mở cổng';
                if (!el.dataset.cdExpired) {
                    el.dataset.cdExpired = '1';
                    anyExpired = true;
                }
            } else {
                el.textContent = formatCountdownText(diffSec, true);
            }
        });

        if (anyExpired) {
            triggerCountdownOpenRefresh();
        }
    }

    function syncExamCountdownTimers() {
        tickExamCountdowns();
        const hasNodes = document.querySelector('[data-exam-open-ms], [data-exam-open-compact]');
        if (hasNodes && !EXAM_STATE.countdownTickerId) {
            EXAM_STATE.countdownTickerId = setInterval(tickExamCountdowns, 1000);
        }
    }
    window.syncExamCountdownTimers = syncExamCountdownTimers;

    function stateBadgeHtml(exState) {
        const map = {
            upcoming: { cls: 'exam-badge upcoming', txt: 'Chưa tới giờ mở' },
            entry_open: { cls: 'exam-badge active', txt: 'Đang mở cổng vào thi' },
            entry_locked: { cls: 'exam-badge upcoming', txt: 'Đã khóa cổng (Đang thi)' },
            active: { cls: 'exam-badge active', txt: 'Đang mở thi' },
            ended: { cls: 'exam-badge ended', txt: 'Đã hết giờ' },
            locked: { cls: 'exam-badge locked', txt: 'GV đã khóa' },
        };
        const m = map[exState] || map.ended;
        return `<span class="${m.cls}">${m.txt}</span>`;
    }

    function stopTeacherDetailPoll() {
        if (EXAM_STATE.detailPollTimer) {
            clearInterval(EXAM_STATE.detailPollTimer);
            EXAM_STATE.detailPollTimer = null;
        }
    }

    async function downloadAuthedFile(url, fallbackFilename) {
        const headers = {};
        if (typeof authToken !== 'undefined' && authToken) {
            headers['Authorization'] = `Bearer ${authToken}`;
        }
        const res = await fetch(`${API_BASE}${url}`, { headers });
        if (!res.ok) {
            let msg = `Lỗi tải file (${res.status})`;
            try {
                const j = await res.json();
                if (j.detail) msg = j.detail;
            } catch (e) { }
            throw new Error(msg);
        }
        const blob = await res.blob();
        let filename = fallbackFilename;
        const cd = res.headers.get('Content-Disposition') || '';
        const mUtf = cd.match(/filename\*=UTF-8''([^;]+)/i);
        const mBasic = cd.match(/filename="([^"]+)"/i);
        if (mUtf) filename = decodeURIComponent(mUtf[1]);
        else if (mBasic) filename = mBasic[1];

        const dlUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = dlUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(dlUrl);
    }

    async function postAuthedFile(url, bodyObj, fallbackFilename) {
        const headers = { 'Content-Type': 'application/json' };
        if (typeof authToken !== 'undefined' && authToken) {
            headers['Authorization'] = `Bearer ${authToken}`;
        }
        const res = await fetch(`${API_BASE}${url}`, {
            method: 'POST',
            headers,
            body: JSON.stringify(bodyObj || {}),
        });
        if (!res.ok) {
            let msg = `Lỗi xuất Excel (${res.status})`;
            try {
                const j = await res.json();
                if (j.detail) msg = j.detail;
            } catch (e) { }
            throw new Error(msg);
        }
        const blob = await res.blob();
        let filename = fallbackFilename;
        const cd = res.headers.get('Content-Disposition') || '';
        const mUtf = cd.match(/filename\*=UTF-8''([^;]+)/i);
        const mBasic = cd.match(/filename="([^"]+)"/i);
        if (mUtf) filename = decodeURIComponent(mUtf[1]);
        else if (mBasic) filename = mBasic[1];

        const dlUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = dlUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(dlUrl);
    }

    // ========================================================================
    // 1. PHẦN GIÁO VIÊN — TỔ CHỨC KÌ THI LỚP HỌC
    // ========================================================================

    async function loadTeacherExamsPane(subTabOverride = null) {
        const pane = document.getElementById('teacher-workspace-body');
        if (!pane) return;
        stopTeacherDetailPoll();
        if (subTabOverride) EXAM_STATE.teacherSubTab = subTabOverride;

        pane.innerHTML = `<div style="text-align:center;padding:48px;color:var(--text-muted);">Đang tải dữ liệu Tổ chức Kì thi...</div>`;

        try {
            const res = await apiGet(teacherApiUrl('/api/classroom/teacher/exams'));
            EXAM_STATE.teacherExams = res.exams || [];
            stampExamClientTargets(EXAM_STATE.teacherExams);
            if (EXAM_STATE.aiSelectedExamIds.size === 0) {
                EXAM_STATE.teacherExams.forEach(ex => EXAM_STATE.aiSelectedExamIds.add(ex.id));
            }
            const cntEl = document.getElementById('tp-nav-exams-count');
            if (cntEl) cntEl.textContent = String(EXAM_STATE.teacherExams.length);

            if (EXAM_STATE.teacherSubTab === 'detail' && EXAM_STATE.detailExamId) {
                await renderTeacherExamDetailView(pane, EXAM_STATE.detailExamId);
                return;
            }
            if (EXAM_STATE.teacherSubTab === 'create' || EXAM_STATE.teacherSubTab === 'edit') {
                renderTeacherExamFormView(pane);
                return;
            }
            if (EXAM_STATE.teacherSubTab === 'ai') {
                await renderTeacherExamAiView(pane);
                return;
            }
            renderTeacherExamListView(pane);
        } catch (e) {
            pane.innerHTML = `<div class="tp-card" style="color:#fca5a5;">Lỗi tải kì thi: ${escapeHtml(e.message)}</div>`;
        }
    }
    window.loadTeacherExamsPane = loadTeacherExamsPane;

    function buildTeacherExamSubNav(activeTab) {
        return `
            <div class="tp-page-header">
                <div>
                    <div class="tp-page-kicker">Thi học kì / Kiểm tra tập trung</div>
                    <h1 class="tp-page-title">Tổ Chức Kì Thi Lớp Học</h1>
                    <p class="tp-page-sub">Chỉ cần đặt giờ bắt đầu thi — cổng tự khóa sau thời gian cho phép vào muộn (mặc định 5 phút), trộn đề từng học sinh, giám sát chống gian lận 7 lớp, xuất Excel &amp; AI nhận xét nhiều kì thi.</p>
                </div>
                <div class="tp-header-actions">
                    <button type="button" class="lab-btn ${activeTab === 'list' ? 'lab-btn-primary' : ''}" id="tp-exam-tab-list">Danh sách kì thi (${EXAM_STATE.teacherExams.length})</button>
                    <button type="button" class="lab-btn ${activeTab === 'create' ? 'lab-btn-primary' : ''}" id="tp-exam-tab-create">+ Tổ chức kì thi mới</button>
                    <button type="button" class="lab-btn ${activeTab === 'ai' ? 'lab-btn-primary' : 'lab-btn-debug'}" id="tp-exam-tab-ai">Phân tích AI (Nhiều kì thi) &amp; Xuất Excel</button>
                </div>
            </div>
        `;
    }

    function bindTeacherExamSubNav() {
        document.getElementById('tp-exam-tab-list')?.addEventListener('click', () => {
            EXAM_STATE.editingExamId = null;
            loadTeacherExamsPane('list');
        });
        document.getElementById('tp-exam-tab-create')?.addEventListener('click', () => {
            EXAM_STATE.editingExamId = null;
            EXAM_STATE.draftMeta = null;
            EXAM_STATE.draftQuestions = [
                { id: 1, type: 'mcq', question: '', options: ['', '', '', ''], statements: [], answer: 0, explanation: '' }
            ];
            loadTeacherExamsPane('create');
        });
        document.getElementById('tp-exam-tab-ai')?.addEventListener('click', () => {
            loadTeacherExamsPane('ai');
        });
    }

    function renderTeacherExamListView(pane) {
        const exams = EXAM_STATE.teacherExams;
        let bodyHtml = '';

        if (!exams.length) {
            bodyHtml = `
                <div class="tp-card" style="text-align:center;padding:42px 20px;">
                    <h3 style="margin-bottom:8px;color:#f8fafc;">Lớp học chưa tổ chức kì thi nào</h3>
                    <p style="color:var(--text-muted);margin-bottom:18px;">Thầy/Cô có thể mở kì thi tập trung với quy chế khóa cổng sau 5 phút, trộn đề riêng từng thí sinh và chống gian lận mức cao nhất.</p>
                    <button type="button" class="btn-primary" style="width:auto;padding:10px 22px;" id="tp-empty-create-exam">+ Tổ chức kì thi đầu tiên</button>
                </div>
            `;
        } else {
            bodyHtml = `<div class="tp-exam-grid">` + exams.map(ex => `
                <div class="tp-exam-card">
                    <div class="tp-exam-card-head">
                        <div>
                            <h3 class="tp-exam-card-title">${escapeHtml(ex.title)}</h3>
                            <div class="tp-exam-card-meta">
                                ${ex.question_count} câu${ex.true_false_count > 0 ? ` (${ex.mcq_count} TN + ${ex.true_false_count} Đ/S)` : ''} • ${ex.duration_minutes} phút •
                                Bắt đầu: <strong>${escapeHtml(formatDisplayDt(ex.start_time))}</strong> •
                                Khóa cổng vào muộn: <strong>${escapeHtml(formatTimeOnly(ex.entry_close_time))}</strong> (${ex.late_entry_minutes}p) •
                                Thu bài: <strong>${escapeHtml(formatTimeOnly(ex.end_time))}</strong>
                            </div>
                        </div>
                        ${stateBadgeHtml(ex.exam_state)}
                    </div>

                    ${ex.exam_state === 'upcoming' ? buildExamCountdownHtml(ex) : ''}

                    ${ex.pending_late_count > 0 ? `
                        <div style="background:rgba(245,158,11,0.16);border:1px solid rgba(245,158,11,0.45);border-radius:8px;padding:7px 11px;font-size:0.8rem;color:#fde68a;font-weight:700;">
                            Có ${ex.pending_late_count} học sinh đang xin phép vào thi muộn — Vào Giám sát để duyệt!
                        </div>
                    ` : ''}

                    <div class="tp-exam-flags">
                        <span class="tp-exam-flag ${ex.shuffle_questions ? 'on' : ''}">${ex.shuffle_questions ? 'Trộn câu hỏi' : 'Không trộn câu'}</span>
                        <span class="tp-exam-flag ${ex.shuffle_options ? 'on' : ''}">${ex.shuffle_options ? 'Trộn đáp án' : 'Không trộn đáp án'}</span>
                        <span class="tp-exam-flag ${ex.anti_cheat_enabled ? 'on' : ''}">${ex.anti_cheat_enabled ? `Chống gian lận (${ex.max_violations} lần khóa)` : 'Tắt chống gian lận'}</span>
                        <span class="tp-exam-flag ${ex.block_ai_extensions ? 'on' : ''}">${ex.block_ai_extensions ? 'Chặn 35+ AI Extension' : 'Không chặn AI'}</span>
                        ${ex.one_question_per_page ? '<span class="tp-exam-flag on">Hiển thị 1 câu/trang</span>' : ''}
                    </div>

                    <div class="tp-exam-stats-row">
                        <div class="tp-exam-stat"><span>Đã nộp</span><strong>${ex.submitted_count}</strong></div>
                        <div class="tp-exam-stat"><span>Đang thi</span><strong>${ex.in_progress_count}</strong></div>
                        <div class="tp-exam-stat"><span>Điểm TB</span><strong>${ex.avg_score !== null ? ex.avg_score : '---'}</strong></div>
                        <div class="tp-exam-stat"><span>Vi phạm</span><strong style="color:${ex.total_violations > 0 ? '#fca5a5' : '#34d399'}">${ex.total_violations}</strong></div>
                    </div>

                    <div class="tp-exam-actions">
                        <button type="button" class="lab-btn lab-btn-primary lab-btn-sm" data-exam-detail="${ex.id}">Giám sát &amp; Bảng điểm</button>
                        <button type="button" class="lab-btn lab-btn-fix lab-btn-sm" data-exam-excel="${ex.id}">Xuất Excel (.xlsx)</button>
                        <button type="button" class="lab-btn lab-btn-sm" data-exam-edit="${ex.id}">Cài đặt</button>
                        <button type="button" class="lab-btn lab-btn-debug lab-btn-sm" data-exam-lock="${ex.id}">${ex.is_locked ? 'Mở khóa' : 'Khóa ngay'}</button>
                        <button type="button" class="lab-btn lab-btn-danger lab-btn-sm" data-exam-del="${ex.id}">Xóa</button>
                    </div>
                </div>
            `).join('') + `</div>`;
        }

        pane.innerHTML = buildTeacherExamSubNav('list') + bodyHtml;
        bindTeacherExamSubNav();
        syncExamCountdownTimers();

        document.getElementById('tp-empty-create-exam')?.addEventListener('click', () => {
            document.getElementById('tp-exam-tab-create')?.click();
        });

        pane.querySelectorAll('[data-exam-detail]').forEach(b => {
            b.addEventListener('click', () => {
                EXAM_STATE.detailExamId = parseInt(b.dataset.examDetail, 10);
                loadTeacherExamsPane('detail');
            });
        });

        pane.querySelectorAll('[data-exam-edit]').forEach(b => {
            b.addEventListener('click', () => {
                EXAM_STATE.editingExamId = parseInt(b.dataset.examEdit, 10);
                EXAM_STATE.draftMeta = null;
                loadTeacherExamsPane('edit');
            });
        });

        pane.querySelectorAll('[data-exam-excel]').forEach(b => {
            b.addEventListener('click', async () => {
                const eid = parseInt(b.dataset.examExcel, 10);
                try {
                    b.disabled = true;
                    await downloadAuthedFile(`/api/classroom/teacher/exams/${eid}/export-excel`, `BangDiem_KiThi_${eid}.xlsx`);
                    showToast('Đã xuất file Excel (.xlsx) thành công!');
                } catch (err) {
                    showToast('Lỗi xuất Excel: ' + err.message);
                } finally {
                    b.disabled = false;
                }
            });
        });

        pane.querySelectorAll('[data-exam-lock]').forEach(b => {
            b.addEventListener('click', async () => {
                const eid = parseInt(b.dataset.examLock, 10);
                try {
                    const res = await apiPost(`/api/classroom/teacher/exams/${eid}/toggle-lock`, {});
                    showToast(res.message);
                    await loadTeacherExamsPane('list');
                } catch (err) {
                    showToast('Lỗi khóa kì thi: ' + err.message);
                }
            });
        });

        pane.querySelectorAll('[data-exam-del]').forEach(b => {
            b.addEventListener('click', async () => {
                const eid = parseInt(b.dataset.examDel, 10);
                const ok = await showModernDialog({
                    title: 'Xác nhận xóa kì thi',
                    message: 'Thầy/Cô có chắc chắn muốn xóa kì thi này cùng toàn bộ điểm thi và nhật ký vi phạm?',
                    type: 'warning',
                    showCancel: true,
                    confirmText: 'Xóa vĩnh viễn',
                    cancelText: 'Hủy'
                });
                if (!ok) return;
                try {
                    const res = await apiDelete(`/api/classroom/teacher/exams/${eid}`);
                    showToast(res.message);
                    await loadTeacherExamsPane('list');
                } catch (err) {
                    showToast('Lỗi xóa kì thi: ' + err.message);
                }
            });
        });
    }

    function renderTeacherExamFormView(pane) {
        const isEdit = EXAM_STATE.teacherSubTab === 'edit' && EXAM_STATE.editingExamId;
        const editingEx = isEdit ? EXAM_STATE.teacherExams.find(x => x.id === EXAM_STATE.editingExamId) : null;
        const dm = (!isEdit && EXAM_STATE.draftMeta) ? EXAM_STATE.draftMeta : null;

        const now = new Date();
        const defaultFutureStart = new Date(now.getTime() + 5 * 60000);
        const startVal = editingEx ? editingEx.start_time.slice(0, 16) : (dm?.start_time || toDatetimeLocalValue(defaultFutureStart));
        const durVal = editingEx ? editingEx.duration_minutes : (dm?.duration_minutes ?? 45);
        const lateVal = editingEx ? (editingEx.late_entry_minutes || 5) : (dm?.late_entry_minutes ?? 5);
        const titleVal = editingEx ? editingEx.title : (dm?.title || '');
        const descVal = editingEx ? (editingEx.description || '') : (dm?.description || '');
        const shufQ = editingEx ? Boolean(editingEx.shuffle_questions) : (dm ? dm.shuffle_questions : true);
        const shufO = editingEx ? Boolean(editingEx.shuffle_options) : (dm ? dm.shuffle_options : true);
        const antiCheat = editingEx ? Boolean(editingEx.anti_cheat_enabled) : (dm ? dm.anti_cheat_enabled : true);
        const blockAi = editingEx ? Boolean(editingEx.block_ai_extensions) : (dm ? dm.block_ai_extensions : true);
        const reqFs = editingEx ? Boolean(editingEx.require_fullscreen) : (dm ? dm.require_fullscreen : true);
        const onePage = editingEx ? Boolean(editingEx.one_question_per_page) : (dm ? dm.one_question_per_page : false);
        const showRes = editingEx ? Boolean(editingEx.show_result_after_submit) : (dm ? dm.show_result_after_submit : true);
        const maxVVal = editingEx ? (editingEx.max_violations ?? 3) : (dm?.max_violations ?? 3);

        const qs = EXAM_STATE.draftQuestions;
        const labels = ['A', 'B', 'C', 'D'];
        const tfLabels = ['a', 'b', 'c', 'd', 'e', 'f'];
        const isTFQ = (q) => (typeof window.isTFQuestion === 'function')
            ? window.isTFQuestion(q)
            : (q && (q.type === 'true_false' || (Array.isArray(q.statements) && q.statements.length > 0)));
        const mcqDraftCnt = qs.filter(q => !isTFQ(q)).length;
        const tfDraftCnt = qs.filter(q => isTFQ(q)).length;

        const questionsEditorHtml = isEdit ? '' : `
            <div class="tp-card" style="margin-top:16px;">
                <div class="tp-card-header">
                    <div>
                        <h3 class="tp-card-title">2. Ngân hàng Câu hỏi Đề Thi (<span id="ex-q-count">${qs.length}</span> câu${tfDraftCnt > 0 ? `: ${mcqDraftCnt} TN • ${tfDraftCnt} Đúng/Sai` : ''})</h3>
                        <p class="tp-card-sub">Hỗ trợ cả <strong>Phần I (Trắc nghiệm A/B/C/D)</strong> và <strong>Phần II (Đúng / Sai a, b, c, d chuẩn GDPT 2018)</strong>. Nạp từ file Word (.docx), dán văn bản, kho THPT hoặc tự soạn.</p>
                    </div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                        <select class="lab-select" id="ex-import-thpt">
                            <option value="">+ Nạp 20 câu từ Kho đề THPT...</option>
                            <option value="1">Chuyên đề 1: Mạng máy tính</option>
                            <option value="2">Chuyên đề 2: Trí tuệ nhân tạo (AI)</option>
                            <option value="3">Chuyên đề 3: CSDL &amp; SQL</option>
                            <option value="4">Chuyên đề 4: HTML &amp; CSS</option>
                            <option value="5">Chuyên đề 5: Bảo mật &amp; An toàn</option>
                        </select>
                        <button type="button" class="lab-btn lab-btn-sm" id="ex-download-word-template" title="Tải file Word (.docx) mẫu gồm cả Phần I (A/B/C/D) và Phần II (Đúng/Sai)">Tải file mẫu (.docx)</button>
                        <label class="lab-btn lab-btn-primary lab-btn-sm" style="cursor:pointer;">
                            Tải file Word (.docx)
                            <input type="file" id="ex-docx-file" accept=".docx" style="display:none;">
                        </label>
                        <button type="button" class="lab-btn lab-btn-sm" id="ex-toggle-paste-btn">Dán đề từ văn bản</button>
                        <button type="button" class="lab-btn lab-btn-primary lab-btn-sm" id="ex-add-q-btn">+ Thêm câu A/B/C/D</button>
                        <button type="button" class="lab-btn lab-btn-fix lab-btn-sm" id="ex-add-tf-btn">+ Thêm câu Đúng / Sai</button>
                    </div>
                </div>

                <div id="ex-paste-box" class="hidden" style="margin-bottom:14px;padding:12px;background:rgba(15,23,42,0.7);border:1px solid var(--border);border-radius:10px;">
                    <textarea id="ex-paste-text" class="lab-stdin-textarea" style="height:140px;border:1px solid var(--border);border-radius:6px;" placeholder="PHẦN I. Trắc nghiệm nhiều lựa chọn&#10;Câu 1: ...&#10;A. ... B. ... C. ... D. ...&#10;Đáp án: A&#10;&#10;PHẦN II. Trắc nghiệm đúng sai&#10;Câu 1: ...&#10;a) Mệnh đề a (Đúng)&#10;b) Mệnh đề b (Sai)&#10;c) Mệnh đề c (Đúng)&#10;d) Mệnh đề d (Sai)"></textarea>
                    <div style="margin-top:8px;display:flex;gap:8px;justify-content:flex-end;">
                        <button type="button" class="lab-btn lab-btn-primary lab-btn-sm" id="ex-parse-text-btn">Phân tích &amp; Nạp câu hỏi</button>
                    </div>
                </div>

                <div id="ex-questions-list" class="tp-exam-q-list">
                    ${qs.map((q, idx) => {
            if (isTFQ(q)) {
                const stmts = q.statements || [];
                return `
                                <div class="tp-exam-q-item tf-q-card" data-q-idx="${idx}">
                                    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;flex-wrap:wrap;gap:8px;">
                                        <div style="display:flex;align-items:center;gap:8px;">
                                            <strong style="color:#7dd3fc;">Câu ${idx + 1}</strong>
                                            <span class="q-type-pill q-type-tf">Phần II • Đúng / Sai (${stmts.length} ý)</span>
                                        </div>
                                        <div style="display:flex;gap:6px;">
                                            <button type="button" class="lab-btn lab-btn-sm" data-tf-add-stmt="${idx}">+ Thêm ý</button>
                                            <button type="button" class="lab-btn lab-btn-danger lab-btn-sm" data-del-q="${idx}">Xóa câu</button>
                                        </div>
                                    </div>
                                    <textarea class="lab-input" data-q-field="question" data-q-idx="${idx}" rows="2" style="width:100%;margin-bottom:8px;" placeholder="Nhập đề dẫn / tình huống chung cho các mệnh đề a, b, c, d...">${escapeHtml(q.question || '')}</textarea>
                                    <div class="tf-editor-list">
                                        ${stmts.map((st, si) => `
                                            <div class="tf-editor-row">
                                                <span class="tf-stmt-letter">${tfLabels[si] || (si + 1)})</span>
                                                <input type="text" class="lab-input" style="flex:1;" data-q-stmt="${si}" data-q-idx="${idx}" value="${escapeHtml(st.text || '')}" placeholder="Nội dung mệnh đề ${tfLabels[si] || (si + 1)}...">
                                                <div class="tf-toggle-group">
                                                    <button type="button" class="tf-toggle-btn ${st.answer ? 'active-true' : ''}" data-tf-set="${idx}" data-tf-si="${si}" data-tf-val="true">Đúng</button>
                                                    <button type="button" class="tf-toggle-btn ${!st.answer ? 'active-false' : ''}" data-tf-set="${idx}" data-tf-si="${si}" data-tf-val="false">Sai</button>
                                                </div>
                                                ${stmts.length > 1 ? `<button type="button" class="tf-del-stmt-btn" data-tf-del-stmt="${idx}" data-tf-si="${si}" title="Xóa ý này">×</button>` : ''}
                                            </div>
                                        `).join('')}
                                    </div>
                                    <input type="text" class="lab-input" style="width:100%;margin-top:8px;" data-q-field="explanation" data-q-idx="${idx}" value="${escapeHtml(q.explanation || '')}" placeholder="Giải thích đáp án (tùy chọn)...">
                                </div>
                            `;
            }
            return `
                            <div class="tp-exam-q-item" data-q-idx="${idx}">
                                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;flex-wrap:wrap;gap:8px;">
                                    <div style="display:flex;align-items:center;gap:8px;">
                                        <strong style="color:#7dd3fc;">Câu ${idx + 1}</strong>
                                        <span class="q-type-pill q-type-mcq">Phần I • A/B/C/D</span>
                                    </div>
                                    <button type="button" class="lab-btn lab-btn-danger lab-btn-sm" data-del-q="${idx}">Xóa câu</button>
                                </div>
                                <textarea class="lab-input" data-q-field="question" data-q-idx="${idx}" rows="2" style="width:100%;margin-bottom:8px;" placeholder="Nhập nội dung câu hỏi...">${escapeHtml(q.question || '')}</textarea>
                                <div class="tp-exam-opts-grid">
                                    ${[0, 1, 2, 3].map(oi => `
                                        <div style="display:flex;align-items:center;gap:6px;">
                                            <input type="radio" name="ex-ans-${idx}" value="${oi}" ${Number(q.answer) === oi ? 'checked' : ''} data-q-ans="${idx}" title="Chọn đáp án đúng ${labels[oi]}">
                                            <span style="font-weight:700;color:#fbbf24;">${labels[oi]}.</span>
                                            <input type="text" class="lab-input" style="flex:1;" data-q-opt="${oi}" data-q-idx="${idx}" value="${escapeHtml((q.options || [])[oi] || '')}" placeholder="Phương án ${labels[oi]}">
                                        </div>
                                    `).join('')}
                                </div>
                                <input type="text" class="lab-input" style="width:100%;margin-top:8px;" data-q-field="explanation" data-q-idx="${idx}" value="${escapeHtml(q.explanation || '')}" placeholder="Giải thích đáp án (tùy chọn)...">
                            </div>
                        `;
        }).join('')}
                </div>
            </div>
        `;

        pane.innerHTML = buildTeacherExamSubNav(isEdit ? 'edit' : 'create') + `
            <div class="tp-card">
                <div class="tp-card-header">
                    <div>
                        <h3 class="tp-card-title">${isEdit ? `Cập nhật cài đặt: ${escapeHtml(editingEx.title)}` : '1. Quy chế Phòng thi &amp; Khóa cổng vào muộn'}</h3>
                        <p class="tp-card-sub">Giáo viên chỉ cần chọn <strong>Giờ bắt đầu thi</strong>, <strong>Thời lượng làm bài</strong> và <strong>Thời gian mở cổng vào phòng</strong> (mặc định 5 phút).</p>
                    </div>
                </div>

                <div class="tp-exam-form-grid">
                    <div class="form-group">
                        <label>Tên kì thi *</label>
                        <input type="text" id="ex-f-title" class="lab-input" style="width:100%;" value="${escapeHtml(titleVal)}" placeholder="Ví dụ: Kiểm tra Học kì I — Tin học 12">
                    </div>
                    <div class="form-group">
                        <label>Thời gian bắt đầu thi *</label>
                        <input type="datetime-local" id="ex-f-start" class="lab-input" style="width:100%;" value="${startVal}">
                        <div class="ex-quick-time-row">
                            <button type="button" class="ex-quick-time-btn" data-quick-offset="0">Mở ngay</button>
                            <button type="button" class="ex-quick-time-btn" data-quick-offset="5">+5 phút</button>
                            <button type="button" class="ex-quick-time-btn" data-quick-offset="15">+15 phút</button>
                            <button type="button" class="ex-quick-time-btn" data-quick-offset="30">+30 phút</button>
                            <button type="button" class="ex-quick-time-btn" data-quick-offset="60">+1 giờ</button>
                        </div>
                    </div>
                    <div class="form-group">
                        <label>Thời lượng làm bài (phút) *</label>
                        <input type="number" id="ex-f-duration" class="lab-input" style="width:100%;" min="1" max="300" value="${durVal}">
                    </div>
                    <div class="form-group">
                        <label>Khóa cổng vào thi sau (phút) *</label>
                        <input type="number" id="ex-f-late" class="lab-input" style="width:100%;" min="1" max="60" value="${lateVal}">
                    </div>
                </div>

                <div class="lab-fix-log" id="ex-schedule-preview" style="margin-top:8px;margin-bottom:10px;"></div>

                <div class="form-group" style="margin-top:8px;">
                    <label>Mô tả / Lưu ý quy chế phòng thi</label>
                    <input type="text" id="ex-f-desc" class="lab-input" style="width:100%;" value="${escapeHtml(descVal)}" placeholder="Ví dụ: Vào phòng đúng giờ quy định. Quá 5 phút hệ thống tự khóa cổng!">
                </div>

                <div class="tp-exam-toggles-grid">
                    <label class="tp-exam-toggle">
                        <input type="checkbox" id="ex-f-shuf-q" ${shufQ ? 'checked' : ''}>
                        <span><strong>Trộn thứ tự câu hỏi</strong><small>Mỗi thí sinh nhận một mã đề riêng</small></span>
                    </label>
                    <label class="tp-exam-toggle">
                        <input type="checkbox" id="ex-f-shuf-o" ${shufO ? 'checked' : ''}>
                        <span><strong>Trộn đáp án A/B/C/D &amp; ý a/b/c/d</strong><small>Xáo trộn thứ tự phương án &amp; mệnh đề từng câu</small></span>
                    </label>
                    <label class="tp-exam-toggle">
                        <input type="checkbox" id="ex-f-anticheat" ${antiCheat ? 'checked' : ''}>
                        <span><strong>Chống gian lận 7 lớp</strong><small>Chuyển tab, mờ đề, đơn phiên, phím tắt</small></span>
                    </label>
                    <label class="tp-exam-toggle">
                        <input type="checkbox" id="ex-f-blockai" ${blockAi ? 'checked' : ''}>
                        <span><strong>Chặn 35+ tiện ích AI</strong><small>Monica, Sider, ChatGPT, Merlin, Copilot...</small></span>
                    </label>
                    <label class="tp-exam-toggle">
                        <input type="checkbox" id="ex-f-fullscr" ${reqFs ? 'checked' : ''}>
                        <span><strong>Bắt buộc Toàn màn hình</strong><small>Che đen đề thi nếu thoát Fullscreen</small></span>
                    </label>
                    <label class="tp-exam-toggle">
                        <input type="checkbox" id="ex-f-onepage" ${onePage ? 'checked' : ''}>
                        <span><strong>Hiển thị từng câu 1</strong><small>Chống chụp ảnh toàn bộ đề cùng lúc</small></span>
                    </label>
                    <label class="tp-exam-toggle">
                        <input type="checkbox" id="ex-f-showres" ${showRes ? 'checked' : ''}>
                        <span><strong>Xem đáp án sau khi nộp</strong><small>Cho phép thí sinh đối chiếu bài làm</small></span>
                    </label>
                </div>

                <div style="display:flex;align-items:center;gap:14px;margin-top:12px;flex-wrap:wrap;">
                    <label style="font-size:0.84rem;color:var(--text-secondary);">
                        Số lần vi phạm tối đa trước khi tự động khóa &amp; thu bài:
                        <input type="number" id="ex-f-maxv" class="lab-input" min="1" max="20" style="width:70px;margin-left:6px;" value="${maxVVal}">
                    </label>
                    <div style="margin-left:auto;display:flex;gap:10px;">
                        <button type="button" class="btn-secondary" id="ex-f-cancel">Hủy</button>
                        <button type="button" class="btn-primary" style="width:auto;padding:10px 24px;" id="ex-f-save">
                            ${isEdit ? 'Lưu cài đặt kì thi' : 'Phát hành Kì thi'}
                        </button>
                    </div>
                </div>
            </div>
            ${questionsEditorHtml}
        `;

        bindTeacherExamSubNav();

        const startInput = document.getElementById('ex-f-start');
        const durInput = document.getElementById('ex-f-duration');
        const lateInput = document.getElementById('ex-f-late');
        const prevBox = document.getElementById('ex-schedule-preview');

        const updateSchedulePreview = () => {
            const st = parseLocalIsoDt(startInput.value);
            const dur = Math.max(1, parseInt(durInput.value, 10) || 45);
            const late = Math.max(1, Math.min(dur, parseInt(lateInput.value, 10) || 5));
            if (!st || !prevBox) return;
            const gateClose = new Date(st.getTime() + late * 60000);
            const endAt = new Date(st.getTime() + dur * 60000);
            const nowMs = Date.now();
            const diffSec = Math.floor((st.getTime() - nowMs) / 1000);
            let leadNote = '';
            if (diffSec > 60) {
                leadNote = `<div style="margin-top:4px;color:#fde68a;">⏳ Học sinh sẽ thấy đồng hồ đếm ngược: <strong>Còn ${escapeHtml(formatCountdownText(diffSec))} nữa mở phòng thi</strong>.</div>`;
            } else if (endAt.getTime() <= nowMs) {
                leadNote = `<div style="margin-top:4px;color:#fca5a5;">⚠️ Lưu ý: Giờ thu bài (${pad2(endAt.getHours())}:${pad2(endAt.getMinutes())}) đang nằm trong quá khứ — kì thi sẽ ở trạng thái <strong>Đã hết giờ</strong> ngay khi tạo! Hãy bấm <strong>Mở ngay</strong> hoặc chọn giờ tương lai.</div>`;
            } else if (gateClose.getTime() <= nowMs) {
                leadNote = `<div style="margin-top:4px;color:#fbbf24;">⚠️ Lưu ý: Giờ bắt đầu đã qua hơn ${late} phút — cổng vào phòng sẽ ở trạng thái <strong>Đã khóa cổng</strong> ngay khi tạo. Bấm <strong>Mở ngay</strong> nếu muốn học sinh vào luôn.</div>`;
            }
            prevBox.innerHTML = `<strong>Lịch phòng thi tự động:</strong> Mở cổng lúc <strong>${pad2(st.getHours())}:${pad2(st.getMinutes())} (${pad2(st.getDate())}/${pad2(st.getMonth() + 1)})</strong> • <strong>Khóa cổng vào muộn lúc ${pad2(gateClose.getHours())}:${pad2(gateClose.getMinutes())}</strong> (sau ${late} phút) • Đóng &amp; thu bài toàn lớp lúc <strong>${pad2(endAt.getHours())}:${pad2(endAt.getMinutes())}</strong>.${leadNote}`;
        };
        startInput.addEventListener('input', updateSchedulePreview);
        startInput.addEventListener('change', updateSchedulePreview);
        durInput.addEventListener('input', updateSchedulePreview);
        lateInput.addEventListener('input', updateSchedulePreview);
        pane.querySelectorAll('[data-quick-offset]').forEach(btn => {
            btn.addEventListener('click', () => {
                const mins = parseInt(btn.dataset.quickOffset || '0', 10);
                const d = new Date(Date.now() + mins * 60000);
                startInput.value = toDatetimeLocalValue(d);
                updateSchedulePreview();
            });
        });
        updateSchedulePreview();

        document.getElementById('ex-f-cancel').addEventListener('click', () => {
            EXAM_STATE.editingExamId = null;
            EXAM_STATE.draftMeta = null;
            loadTeacherExamsPane('list');
        });

        if (!isEdit) {
            const captureDraftMeta = () => {
                EXAM_STATE.draftMeta = {
                    title: document.getElementById('ex-f-title')?.value || '',
                    description: document.getElementById('ex-f-desc')?.value || '',
                    start_time: document.getElementById('ex-f-start')?.value || '',
                    duration_minutes: parseInt(document.getElementById('ex-f-duration')?.value, 10) || 45,
                    late_entry_minutes: parseInt(document.getElementById('ex-f-late')?.value, 10) || 5,
                    shuffle_questions: Boolean(document.getElementById('ex-f-shuf-q')?.checked),
                    shuffle_options: Boolean(document.getElementById('ex-f-shuf-o')?.checked),
                    anti_cheat_enabled: Boolean(document.getElementById('ex-f-anticheat')?.checked),
                    block_ai_extensions: Boolean(document.getElementById('ex-f-blockai')?.checked),
                    require_fullscreen: Boolean(document.getElementById('ex-f-fullscr')?.checked),
                    one_question_per_page: Boolean(document.getElementById('ex-f-onepage')?.checked),
                    show_result_after_submit: Boolean(document.getElementById('ex-f-showres')?.checked),
                    max_violations: parseInt(document.getElementById('ex-f-maxv')?.value, 10) || 3,
                };
            };

            const syncDraftDom = () => {
                pane.querySelectorAll('[data-q-idx]').forEach(el => {
                    const idx = parseInt(el.dataset.qIdx, 10);
                    const q = EXAM_STATE.draftQuestions[idx];
                    if (!q) return;
                    if (el.dataset.qField === 'question') q.question = el.value;
                    else if (el.dataset.qField === 'explanation') q.explanation = el.value;
                    else if (el.dataset.qOpt !== undefined) {
                        const oi = parseInt(el.dataset.qOpt, 10);
                        if (!Array.isArray(q.options)) q.options = ['', '', '', ''];
                        q.options[oi] = el.value;
                    } else if (el.dataset.qStmt !== undefined) {
                        const si = parseInt(el.dataset.qStmt, 10);
                        if (Array.isArray(q.statements) && q.statements[si]) {
                            q.statements[si].text = el.value;
                        }
                    }
                });
            };

            const mapParsedQuestionsToDraft = (rawList) => (rawList || []).map((q, i) => {
                if (isTFQ(q)) {
                    const stmts = (q.statements || []).map(s => ({
                        text: typeof s === 'string' ? s : String(s?.text || ''),
                        answer: typeof s === 'object' ? Boolean(s?.answer) : true,
                    }));
                    while (stmts.length < 2) stmts.push({ text: '', answer: false });
                    return {
                        id: i + 1,
                        type: 'true_false',
                        question: q.question || '',
                        options: [],
                        statements: stmts,
                        answer: 0,
                        explanation: q.explanation || '',
                    };
                }
                const opts = Array.isArray(q.options) ? q.options.map(o => String(o || '')) : ['', '', '', ''];
                while (opts.length < 4) opts.push('');
                return {
                    id: i + 1,
                    type: 'mcq',
                    question: q.question || '',
                    options: opts,
                    statements: [],
                    answer: q.answer ?? 0,
                    explanation: q.explanation || '',
                };
            });

            pane.querySelectorAll('[data-q-idx]').forEach(el => el.addEventListener('input', syncDraftDom));
            pane.querySelectorAll('[data-q-ans]').forEach(radio => {
                radio.addEventListener('change', () => {
                    const idx = parseInt(radio.dataset.qAns, 10);
                    if (EXAM_STATE.draftQuestions[idx]) {
                        EXAM_STATE.draftQuestions[idx].answer = parseInt(radio.value, 10) || 0;
                    }
                });
            });
            pane.querySelectorAll('[data-tf-set]').forEach(btn => {
                btn.addEventListener('click', () => {
                    captureDraftMeta();
                    syncDraftDom();
                    const qIdx = parseInt(btn.dataset.tfSet, 10);
                    const si = parseInt(btn.dataset.tfSi, 10);
                    const val = btn.dataset.tfVal === 'true';
                    const q = EXAM_STATE.draftQuestions[qIdx];
                    if (q && Array.isArray(q.statements) && q.statements[si]) {
                        q.statements[si].answer = val;
                        renderTeacherExamFormView(pane);
                    }
                });
            });
            pane.querySelectorAll('[data-tf-add-stmt]').forEach(btn => {
                btn.addEventListener('click', () => {
                    captureDraftMeta();
                    syncDraftDom();
                    const qIdx = parseInt(btn.dataset.tfAddStmt, 10);
                    const q = EXAM_STATE.draftQuestions[qIdx];
                    if (q && Array.isArray(q.statements) && q.statements.length < 6) {
                        q.statements.push({ text: '', answer: true });
                        renderTeacherExamFormView(pane);
                    }
                });
            });
            pane.querySelectorAll('[data-tf-del-stmt]').forEach(btn => {
                btn.addEventListener('click', () => {
                    captureDraftMeta();
                    syncDraftDom();
                    const qIdx = parseInt(btn.dataset.tfDelStmt, 10);
                    const si = parseInt(btn.dataset.tfSi, 10);
                    const q = EXAM_STATE.draftQuestions[qIdx];
                    if (q && Array.isArray(q.statements) && q.statements.length > 1) {
                        q.statements.splice(si, 1);
                        renderTeacherExamFormView(pane);
                    }
                });
            });
            pane.querySelectorAll('[data-del-q]').forEach(btn => {
                btn.addEventListener('click', () => {
                    captureDraftMeta();
                    syncDraftDom();
                    EXAM_STATE.draftQuestions.splice(parseInt(btn.dataset.delQ, 10), 1);
                    renderTeacherExamFormView(pane);
                });
            });
            document.getElementById('ex-add-q-btn').addEventListener('click', () => {
                captureDraftMeta();
                syncDraftDom();
                EXAM_STATE.draftQuestions.push({
                    id: EXAM_STATE.draftQuestions.length + 1,
                    type: 'mcq',
                    question: '',
                    options: ['', '', '', ''],
                    statements: [],
                    answer: 0,
                    explanation: '',
                });
                renderTeacherExamFormView(pane);
            });
            document.getElementById('ex-add-tf-btn').addEventListener('click', () => {
                captureDraftMeta();
                syncDraftDom();
                EXAM_STATE.draftQuestions.push({
                    id: EXAM_STATE.draftQuestions.length + 1,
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
                });
                renderTeacherExamFormView(pane);
            });
            document.getElementById('ex-toggle-paste-btn').addEventListener('click', () => {
                document.getElementById('ex-paste-box')?.classList.toggle('hidden');
            });
            document.getElementById('ex-download-word-template')?.addEventListener('click', async (ev) => {
                const btn = ev.currentTarget;
                try {
                    btn.disabled = true;
                    await downloadAuthedFile('/api/classroom/teacher/exam-word-template', 'Mau_De_Thi_Trac_Nghiem_Chuan.docx');
                    showToast('Đã tải file Word mẫu chuẩn gồm Phần I (A/B/C/D) & Phần II (Đúng/Sai)!');
                } catch (err) {
                    showToast('Lỗi tải file mẫu: ' + err.message);
                } finally {
                    btn.disabled = false;
                }
            });
            document.getElementById('ex-import-thpt').addEventListener('change', async (e) => {
                const tid = e.target.value;
                if (!tid) return;
                captureDraftMeta();
                try {
                    const res = await apiGet(`/api/classroom/teacher/exam-bank/thpt/${tid}`);
                    EXAM_STATE.draftQuestions = mapParsedQuestionsToDraft(res.questions || []);
                    if (EXAM_STATE.draftMeta && !EXAM_STATE.draftMeta.title.trim()) {
                        EXAM_STATE.draftMeta.title = `Kì thi: ${res.topic_title}`;
                    }
                    showToast(`Đã nạp ${EXAM_STATE.draftQuestions.length} câu hỏi từ ${res.topic_title}!`);
                    renderTeacherExamFormView(pane);
                } catch (err) {
                    showToast('Lỗi nạp đề THPT: ' + err.message);
                }
            });
            document.getElementById('ex-parse-text-btn').addEventListener('click', async () => {
                const text = document.getElementById('ex-paste-text')?.value || '';
                if (!text.trim()) return;
                captureDraftMeta();
                try {
                    const res = await apiPost('/api/classroom/teacher/parse-exam-text', { text });
                    const parsed = mapParsedQuestionsToDraft(res.questions || []);
                    if (!parsed.length) {
                        showToast('Không tách được câu hỏi nào từ văn bản.');
                        return;
                    }
                    EXAM_STATE.draftQuestions = parsed;
                    const mc = parsed.filter(x => !isTFQ(x)).length;
                    const tf = parsed.filter(x => isTFQ(x)).length;
                    showToast(`Đã tách thành công ${parsed.length} câu (${mc} A/B/C/D • ${tf} Đúng/Sai)!`);
                    renderTeacherExamFormView(pane);
                } catch (err) {
                    showToast('Lỗi tách đề: ' + err.message);
                }
            });
            document.getElementById('ex-docx-file').addEventListener('change', async (e) => {
                const inputEl = e.target;
                const file = inputEl.files && inputEl.files[0];
                if (!file) return;
                captureDraftMeta();
                try {
                    const fd = new FormData();
                    fd.append('file', file);
                    const headers = {};
                    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
                    const resp = await fetch(`${API_BASE}/api/classroom/teacher/upload-exam-word`, {
                        method: 'POST',
                        headers,
                        body: fd,
                    });
                    const rawText = await resp.text();
                    let res = {};
                    try { res = rawText ? JSON.parse(rawText) : {}; } catch (parseErr) { }
                    if (!resp.ok) throw new Error(res.detail || rawText || `Lỗi đọc file .docx (${resp.status})`);
                    const parsed = mapParsedQuestionsToDraft(res.questions || []);
                    if (!parsed.length) {
                        showToast('Không tìm thấy câu hỏi trắc nghiệm hợp lệ trong file Word.');
                        return;
                    }
                    EXAM_STATE.draftQuestions = parsed;
                    if (EXAM_STATE.draftMeta && !EXAM_STATE.draftMeta.title.trim()) {
                        EXAM_STATE.draftMeta.title = file.name.replace(/\.docx$/i, '');
                    }
                    const mc = parsed.filter(x => !isTFQ(x)).length;
                    const tf = parsed.filter(x => isTFQ(x)).length;
                    showToast(`Đã nạp ${parsed.length} câu từ file Word (${mc} A/B/C/D • ${tf} Đúng/Sai)!`);
                    renderTeacherExamFormView(pane);
                } catch (err) {
                    showToast('Lỗi đọc file Word: ' + err.message);
                } finally {
                    inputEl.value = '';
                }
            });
        }

        document.getElementById('ex-f-save').addEventListener('click', async () => {
            const dur = parseInt(document.getElementById('ex-f-duration').value, 10) || 45;
            const late = parseInt(document.getElementById('ex-f-late').value, 10) || 5;
            let startStr = document.getElementById('ex-f-start').value;

            if (!isEdit) {
                const pickedStart = parseLocalIsoDt(startStr);
                if (pickedStart && Date.now() > pickedStart.getTime() + late * 60000) {
                    const useNow = await showModernDialog({
                        title: 'Thời gian mở phòng đã qua',
                        message: `Giờ bắt đầu (${formatDisplayDt(startStr)}) đã trôi qua quá ${late} phút nên cổng phòng thi sẽ bị khóa ngay khi tạo. Thầy/Cô có muốn tự động đặt giờ mở là NGAY BÂY GIỜ không?`,
                        type: 'warning',
                        showCancel: true,
                        confirmText: 'Mở ngay bây giờ',
                        cancelText: 'Giữ giờ đã chọn',
                    });
                    if (useNow) {
                        startStr = toDatetimeLocalValue(new Date());
                        startInput.value = startStr;
                        updateSchedulePreview();
                    }
                }
            }

            const payload = {
                title: document.getElementById('ex-f-title').value.trim(),
                description: document.getElementById('ex-f-desc').value.trim(),
                duration_minutes: dur,
                late_entry_minutes: late,
                start_time: startStr,
                shuffle_questions: document.getElementById('ex-f-shuf-q').checked,
                shuffle_options: document.getElementById('ex-f-shuf-o').checked,
                anti_cheat_enabled: document.getElementById('ex-f-anticheat').checked,
                block_ai_extensions: document.getElementById('ex-f-blockai').checked,
                require_fullscreen: document.getElementById('ex-f-fullscr').checked,
                one_question_per_page: document.getElementById('ex-f-onepage').checked,
                show_result_after_submit: document.getElementById('ex-f-showres').checked,
                max_violations: parseInt(document.getElementById('ex-f-maxv').value, 10) || 3,
            };

            try {
                if (isEdit) {
                    const res = await apiPut(`/api/classroom/teacher/exams/${editingEx.id}`, payload);
                    showToast(res.message);
                    EXAM_STATE.editingExamId = null;
                } else {
                    const cleanedQs = EXAM_STATE.draftQuestions
                        .filter(q => (q.question || '').trim())
                        .map((q, idx) => {
                            if (isTFQ(q)) {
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
                    payload.questions = cleanedQs;
                    const res = await apiPost(teacherApiUrl('/api/classroom/teacher/exams'), payload);
                    showToast(res.message);
                }
                EXAM_STATE.draftMeta = null;
                await loadTeacherExamsPane('list');
            } catch (err) {
                showToast('Lỗi lưu kì thi: ' + err.message);
            }
        });
    }

    async function renderTeacherExamDetailView(pane, examId, silentRefresh = false) {
        try {
            const report = await apiGet(`/api/classroom/teacher/exams/${examId}/results`);
            // Tránh ghi đè nếu thầy/cô đã chuyển sang tab khác
            if (EXAM_STATE.teacherSubTab !== 'detail' || EXAM_STATE.detailExamId !== examId) return;
            EXAM_STATE.detailReport = report;
            const ex = report.exam;
            const sum = report.summary;
            const students = report.students || [];
            const qStats = report.question_stats || [];
            const lateReqs = report.late_requests || [];

            const lateBoxHtml = lateReqs.length > 0 ? `
                <div class="tp-late-alert-box">
                    <div style="font-weight:800;color:#fde68a;font-size:0.95rem;">
                        Yêu cầu xin vào phòng thi muộn (${lateReqs.length} học sinh đang chờ duyệt)
                    </div>
                    ${lateReqs.map(lr => `
                        <div class="tp-late-req-row">
                            <div>
                                <strong style="color:#f8fafc;">${escapeHtml(lr.student_name)}</strong>
                                <div style="font-size:0.78rem;color:var(--text-secondary);">Lý do: ${escapeHtml(lr.reason || 'Vào muộn')} • Gửi lúc ${escapeHtml(lr.requested_at || '')}</div>
                            </div>
                            <div style="display:flex;gap:8px;">
                                <button type="button" class="lab-btn lab-btn-fix lab-btn-sm" data-allow-late="${lr.student_id}">Cho phép vào thi</button>
                                <button type="button" class="lab-btn lab-btn-danger lab-btn-sm" data-deny-late="${lr.student_id}">Từ chối</button>
                            </div>
                        </div>
                    `).join('')}
                </div>
            ` : '';

            pane.innerHTML = `
                <div class="tp-breadcrumb-bar">
                    <button type="button" class="tp-back-btn" id="tp-exam-back-list">← Quay lại danh sách kì thi</button>
                    <div class="tp-breadcrumb-trail">Kì thi: <strong>${escapeHtml(ex.title)}</strong> ${stateBadgeHtml(ex.exam_state)}</div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;">
                        <button type="button" class="lab-btn lab-btn-fix lab-btn-sm" id="tp-detail-excel">Xuất Excel (.xlsx)</button>
                        <button type="button" class="lab-btn lab-btn-debug lab-btn-sm" id="tp-detail-lock">${ex.is_locked ? 'Mở khóa kì thi' : 'Khóa &amp; Thu bài ngay'}</button>
                        <button type="button" class="lab-btn lab-btn-sm" id="tp-detail-refresh">Làm mới</button>
                    </div>
                </div>

                ${lateBoxHtml}

                <div class="tp-kpi-grid">
                    <div class="tp-kpi-card">
                        <div class="tp-kpi-label">Đã nộp / Đang thi / Sĩ số</div>
                        <div class="tp-kpi-value accent-sky">${sum.submitted_count} / ${sum.in_progress_count} / ${sum.total_students}</div>
                        <div class="tp-kpi-foot">Mở: ${escapeHtml(formatTimeOnly(ex.start_time))} • Khóa cổng: ${escapeHtml(formatTimeOnly(ex.entry_close_time))} • Hết giờ: ${escapeHtml(formatTimeOnly(ex.end_time))}</div>
                    </div>
                    <div class="tp-kpi-card">
                        <div class="tp-kpi-label">Điểm Trung Bình</div>
                        <div class="tp-kpi-value accent-emerald">${sum.avg_score}</div>
                        <div class="tp-kpi-foot">Cao nhất: ${sum.max_score} • Thấp nhất: ${sum.min_score}</div>
                    </div>
                    <div class="tp-kpi-card">
                        <div class="tp-kpi-label">Giỏi / Khá / TB / Yếu</div>
                        <div class="tp-kpi-value" style="font-size:1.3rem;">${sum.distribution.gioi} / ${sum.distribution.kha} / ${sum.distribution.trung_binh} / ${sum.distribution.yeu}</div>
                        <div class="tp-kpi-foot">Thang điểm 10</div>
                    </div>
                    <div class="tp-kpi-card">
                        <div class="tp-kpi-label">Giám sát Gian lận</div>
                        <div class="tp-kpi-value accent-amber">${sum.total_violations} lỗi</div>
                        <div class="tp-kpi-foot">Bị khóa vi phạm: ${sum.cheat_locked_count} HS</div>
                    </div>
                </div>

                <div class="tp-card">
                    <div class="tp-card-header">
                        <h3 class="tp-card-title">Phòng Giám Sát Trực Tiếp &amp; Bảng Điểm (Tự làm mới mỗi 4s)</h3>
                    </div>
                    <div class="classroom-table-wrap">
                        <table class="classroom-table">
                            <thead>
                                <tr>
                                    <th>Học sinh</th>
                                    <th>Mã đề</th>
                                    <th>Trạng thái giám sát</th>
                                    <th>Điểm (10)</th>
                                    <th>Rời phòng</th>
                                    <th>Vi phạm</th>
                                    <th>Thao tác Giám thị</th>
                                </tr>
                            </thead>
                            <tbody>
                                ${students.map(s => {
                let liveCell = escapeHtml(s.status_label);
                if (s.status === 'in_progress') {
                    liveCell = s.is_online_now
                        ? '<span style="color:#34d399;font-weight:700;">● Đang làm bài (Trực tuyến)</span>'
                        : '<span style="color:#fbbf24;font-weight:700;">● Mất tín hiệu / Rời tab</span>';
                } else if (s.status === 'locked_cheat') {
                    liveCell = `<span class="text-danger">${escapeHtml(s.status_label)}</span>`;
                } else if (s.status === 'not_started' && ex.exam_state === 'entry_locked') {
                    const lp = s.late_permission;
                    if (lp && lp.status === 'approved') liveCell = '<span style="color:#7dd3fc;">Đã duyệt vào muộn (Chờ vào)</span>';
                    else if (lp && lp.status === 'pending') liveCell = '<span style="color:#fde68a;font-weight:700;">Đang xin phép vào muộn</span>';
                    else liveCell = '<span style="color:#fca5a5;">Chưa vào (Cổng đã khóa)</span>';
                }

                let actionsHtml = '';
                if (s.status === 'in_progress') {
                    actionsHtml = `<button type="button" class="lab-btn lab-btn-danger lab-btn-sm" data-force-lock="${s.student_id}">Đình chỉ / Thu bài</button>`;
                } else if (s.attempt_id) {
                    actionsHtml = `<button type="button" class="lab-btn lab-btn-sm" data-reset-stu="${s.student_id}">Cho thi lại</button>`;
                } else if (ex.exam_state === 'entry_locked' || ex.exam_state === 'entry_open') {
                    const alreadyApp = s.late_permission && s.late_permission.status === 'approved';
                    actionsHtml = alreadyApp
                        ? '<span style="color:#34d399;font-size:0.78rem;">Đã cấp phép vào</span>'
                        : `<button type="button" class="lab-btn lab-btn-fix lab-btn-sm" data-allow-late="${s.student_id}">Cho phép vào thi</button>`;
                } else {
                    actionsHtml = '<span style="color:var(--text-muted);font-size:0.78rem;">---</span>';
                }

                return `
                                        <tr>
                                            <td><strong>${escapeHtml(s.student_name)}</strong><br><small style="color:var(--text-muted)">${escapeHtml(s.email)}</small></td>
                                            <td><code>${escapeHtml(s.variant_code)}</code></td>
                                            <td>${liveCell}</td>
                                            <td><strong style="color:${s.score_10 >= 8 ? '#34d399' : (s.score_10 !== null && s.score_10 < 5 ? '#fca5a5' : '#e2e8f0')}">${s.score_10 !== null ? `${s.score_10} (${s.correct_count}/${s.total_questions})` : '---'}</strong></td>
                                            <td>${s.away_seconds_total || 0}s</td>
                                            <td>
                                                ${s.violation_count > 0
                        ? `<button type="button" class="lab-btn lab-btn-danger lab-btn-sm" data-view-viols="${s.student_id}">${s.violation_count} lỗi</button>`
                        : '<span style="color:#34d399;">0</span>'
                    }
                                            </td>
                                            <td>${actionsHtml}</td>
                                        </tr>
                                    `;
            }).join('')}
                            </tbody>
                        </table>
                    </div>
                </div>

                <div class="tp-card">
                    <div class="tp-card-header">
                        <h3 class="tp-card-title">Thống Kê Tỷ Lệ Đúng Từng Câu Hỏi</h3>
                    </div>
                    <div class="classroom-table-wrap">
                        <table class="classroom-table">
                            <thead>
                                <tr><th>Câu</th><th>Nội dung</th><th>Đúng / Lượt</th><th>Tỷ lệ đúng</th></tr>
                            </thead>
                            <tbody>
                                ${qStats.map(q => `
                                    <tr>
                                        <td><strong>#${q.id}</strong></td>
                                        <td>${q.type === 'true_false' ? '<span class="q-type-pill q-type-tf" style="margin-right:6px;">Đúng/Sai</span>' : ''}${escapeHtml(q.question)}</td>
                                        <td>${q.correct_count}/${q.attempt_count}</td>
                                        <td><strong style="color:${q.correct_rate < 50 ? '#fca5a5' : '#34d399'}">${q.correct_rate}%</strong></td>
                                    </tr>
                                `).join('')}
                            </tbody>
                        </table>
                    </div>
                </div>
            `;

            document.getElementById('tp-exam-back-list').addEventListener('click', () => {
                stopTeacherDetailPoll();
                EXAM_STATE.detailExamId = null;
                loadTeacherExamsPane('list');
            });
            document.getElementById('tp-detail-refresh').addEventListener('click', () => {
                renderTeacherExamDetailView(pane, examId);
            });
            document.getElementById('tp-detail-excel').addEventListener('click', async () => {
                try {
                    await downloadAuthedFile(`/api/classroom/teacher/exams/${examId}/export-excel`, `BangDiem_${examId}.xlsx`);
                    showToast('Đã xuất Excel thành công!');
                } catch (e) {
                    showToast('Lỗi xuất Excel: ' + e.message);
                }
            });
            document.getElementById('tp-detail-lock').addEventListener('click', async () => {
                const res = await apiPost(`/api/classroom/teacher/exams/${examId}/toggle-lock`, {});
                showToast(res.message);
                renderTeacherExamDetailView(pane, examId);
            });

            pane.querySelectorAll('[data-allow-late]').forEach(btn => {
                btn.addEventListener('click', async () => {
                    const sid = parseInt(btn.dataset.allowLate, 10);
                    const res = await apiPost(`/api/classroom/teacher/exams/${examId}/allow-late/${sid}`, { extra_minutes: 0 });
                    showToast(res.message);
                    renderTeacherExamDetailView(pane, examId);
                });
            });

            pane.querySelectorAll('[data-deny-late]').forEach(btn => {
                btn.addEventListener('click', async () => {
                    const sid = parseInt(btn.dataset.denyLate, 10);
                    const res = await apiPost(`/api/classroom/teacher/exams/${examId}/deny-late/${sid}`, {});
                    showToast(res.message);
                    renderTeacherExamDetailView(pane, examId);
                });
            });

            pane.querySelectorAll('[data-force-lock]').forEach(btn => {
                btn.addEventListener('click', async () => {
                    const sid = parseInt(btn.dataset.forceLock, 10);
                    const ok = await showModernDialog({
                        title: 'Đình chỉ thi học sinh',
                        message: 'Xác nhận đình chỉ và khóa bài thi của học sinh này ngay lập tức?',
                        type: 'warning',
                        showCancel: true,
                        confirmText: 'Đình chỉ ngay',
                        cancelText: 'Hủy'
                    });
                    if (!ok) return;
                    const res = await apiPost(`/api/classroom/teacher/exams/${examId}/force-lock/${sid}`, {});
                    showToast(res.message);
                    renderTeacherExamDetailView(pane, examId);
                });
            });

            pane.querySelectorAll('[data-view-viols]').forEach(btn => {
                btn.addEventListener('click', async () => {
                    const sid = parseInt(btn.dataset.viewViols, 10);
                    const stu = students.find(x => x.student_id === sid);
                    const listHtml = (stu?.violations || []).map((v, i) =>
                        `<li style="margin-bottom:6px;"><strong>#${i + 1} [${escapeHtml(v.occurred_at)}]</strong>: ${escapeHtml(v.violation_label)} ${v.detail ? `<em>(${escapeHtml(v.detail)})</em>` : ''}</li>`
                    ).join('');
                    await showModernDialog({
                        title: `Nhật ký vi phạm — ${stu?.student_name || ''}`,
                        message: `<ul style="text-align:left;padding-left:18px;max-height:280px;overflow:auto;">${listHtml || '<li>Không có chi tiết</li>'}</ul>`,
                        type: 'warning',
                        showCancel: false,
                        confirmText: 'Đóng'
                    });
                });
            });

            pane.querySelectorAll('[data-reset-stu]').forEach(btn => {
                btn.addEventListener('click', async () => {
                    const sid = parseInt(btn.dataset.resetStu, 10);
                    const ok = await showModernDialog({
                        title: 'Cho phép thi lại',
                        message: 'Xóa bài làm và vi phạm cũ để học sinh này có thể làm lại kì thi (với đề trộn mới)?',
                        type: 'warning',
                        showCancel: true,
                        confirmText: 'Xác nhận cho thi lại',
                        cancelText: 'Hủy'
                    });
                    if (!ok) return;
                    const res = await apiPost(`/api/classroom/teacher/exams/${examId}/reset-attempt/${sid}`, {});
                    showToast(res.message);
                    renderTeacherExamDetailView(pane, examId);
                });
            });

            // Tự động làm mới phòng giám sát mỗi 4 giây nếu kì thi đang diễn ra
            if (!silentRefresh) {
                stopTeacherDetailPoll();
                if (ex.exam_state === 'entry_open' || ex.exam_state === 'entry_locked') {
                    EXAM_STATE.detailPollTimer = setInterval(() => {
                        const tView = document.getElementById('teacher-view');
                        if (!tView || tView.classList.contains('hidden') || EXAM_STATE.teacherSubTab !== 'detail' || EXAM_STATE.detailExamId !== examId) {
                            stopTeacherDetailPoll();
                            return;
                        }
                        renderTeacherExamDetailView(pane, examId, true);
                    }, 4000);
                }
            }
        } catch (e) {
            if (!silentRefresh) {
                pane.innerHTML = `<div class="tp-card" style="color:#fca5a5;">Lỗi tải bảng điểm: ${escapeHtml(e.message)}</div>`;
            }
        }
    }

    async function renderTeacherExamAiView(pane) {
        const res = await apiGet(teacherApiUrl('/api/classroom/teacher/exams/ai-reviews'));
        EXAM_STATE.aiMatrixData = res;
        const exams = res.exams || [];
        const students = res.students || [];
        const savedReport = (res.class_reviews && res.class_reviews[0]) ? res.class_reviews[0].ai_comment : '';
        const classReport = EXAM_STATE.aiLatestClassComment || savedReport;

        pane.innerHTML = buildTeacherExamSubNav('ai') + `
            <div class="tp-card">
                <div class="tp-card-header">
                    <div>
                        <h3 class="tp-card-title">Chọn các Kì thi để AI Phân tích &amp; Xuất Excel Tổng hợp</h3>
                        <p class="tp-card-sub">AI sẽ đối chiếu chuỗi điểm qua nhiều kì thi, phát hiện xu hướng tiến bộ/giảm sút và lưu nhận xét cho từng học sinh.</p>
                    </div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;">
                        <button type="button" class="lab-btn lab-btn-fix" id="ai-export-multi-xlsx">Xuất Excel Tổng hợp (.xlsx)</button>
                        <button type="button" class="lab-btn lab-btn-primary" id="ai-run-class-btn">AI Nhận xét Toàn lớp &amp; Từng HS</button>
                    </div>
                </div>

                ${exams.length === 0 ? '<div style="color:var(--text-muted);">Lớp chưa có kì thi nào. Hãy tạo ít nhất 1 kì thi trước.</div>' : `
                    <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px;">
                        ${exams.map(ex => `
                            <label class="tp-exam-toggle" style="padding:7px 12px;">
                                <input type="checkbox" class="ai-exam-chk" value="${ex.id}" ${EXAM_STATE.aiSelectedExamIds.has(ex.id) ? 'checked' : ''}>
                                <span><strong>${escapeHtml(ex.title)}</strong></span>
                            </label>
                        `).join('')}
                    </div>

                    <div class="classroom-table-wrap">
                        <table class="classroom-table">
                            <thead>
                                <tr>
                                    <th>Học sinh</th>
                                    ${exams.map(ex => `<th>${escapeHtml(ex.title)}</th>`).join('')}
                                    <th>Điểm TB</th>
                                    <th>Xu hướng</th>
                                    <th>Vi phạm</th>
                                    <th>Nhận xét AI riêng</th>
                                </tr>
                            </thead>
                            <tbody>
                                ${students.map(s => `
                                    <tr>
                                        <td><strong>${escapeHtml(s.student_name)}</strong></td>
                                        ${(s.per_exam || []).map(p => `<td>${p.score_10 !== null ? `<strong>${p.score_10}</strong>` : '<span style="color:var(--text-muted)">Vắng</span>'}</td>`).join('')}
                                        <td><strong style="color:#38bdf8;">${s.avg_score !== null ? s.avg_score : '---'}</strong></td>
                                        <td>${escapeHtml(s.trend)}</td>
                                        <td style="color:${s.total_violations > 0 ? '#fca5a5' : '#34d399'}">${s.total_violations}</td>
                                        <td>
                                            <button type="button" class="lab-btn lab-btn-sm" data-ai-stu="${s.student_id}">AI Nhận xét</button>
                                        </td>
                                    </tr>
                                `).join('')}
                            </tbody>
                        </table>
                    </div>
                `}
            </div>

            <div class="tp-card" id="ai-class-report-card">
                <div class="tp-card-header">
                    <h3 class="tp-card-title">Báo Cáo Nhận Xét AI Tổng Hợp Nhiều Kì Thi</h3>
                </div>
                <div id="ai-class-report-body" class="ai-feedback-content" style="margin:0;">
                    ${classReport ? renderMarkdown(classReport) : '<p style="color:var(--text-muted)">Nhấn nút <strong>AI Nhận xét Toàn lớp &amp; Từng HS</strong> để AI tổng hợp và đánh giá chuỗi điểm của lớp.</p>'}
                </div>
            </div>
        `;

        bindTeacherExamSubNav();

        pane.querySelectorAll('.ai-exam-chk').forEach(chk => {
            chk.addEventListener('change', () => {
                const eid = parseInt(chk.value, 10);
                if (chk.checked) EXAM_STATE.aiSelectedExamIds.add(eid);
                else EXAM_STATE.aiSelectedExamIds.delete(eid);
            });
        });

        const getSelectedIds = () => Array.from(EXAM_STATE.aiSelectedExamIds);

        document.getElementById('ai-export-multi-xlsx')?.addEventListener('click', async () => {
            const ids = getSelectedIds();
            if (!ids.length) {
                showToast('Hãy tích chọn ít nhất 1 kì thi!');
                return;
            }
            try {
                await postAuthedFile(teacherApiUrl('/api/classroom/teacher/exams/export-multi-excel'), { exam_ids: ids }, 'TongHopDiem_NhieuKiThi.xlsx');
                showToast('Đã xuất Excel tổng hợp nhiều kì thi!');
            } catch (e) {
                showToast('Lỗi xuất Excel: ' + e.message);
            }
        });

        document.getElementById('ai-run-class-btn')?.addEventListener('click', async () => {
            const ids = getSelectedIds();
            if (!ids.length) {
                showToast('Hãy tích chọn ít nhất 1 kì thi!');
                return;
            }
            const btn = document.getElementById('ai-run-class-btn');
            btn.disabled = true;
            btn.textContent = 'AI đang phân tích...';
            try {
                const customKey = localStorage.getItem('hsg_custom_api_key') || '';
                const customModel = localStorage.getItem('hsg_custom_model') || '';
                const res = await apiPost(teacherApiUrl('/api/classroom/teacher/exams/ai-analyze'), {
                    exam_ids: ids,
                    save_to_students: true,
                    api_key: customKey,
                    model_name: customModel,
                });
                EXAM_STATE.aiLatestClassComment = res.class_comment || '';
                document.getElementById('ai-class-report-body').innerHTML = renderMarkdown(EXAM_STATE.aiLatestClassComment);
                showToast('Đã hoàn tất phân tích AI và lưu nhận xét cho từng học sinh!');
            } catch (e) {
                showToast('Lỗi phân tích AI: ' + e.message);
            } finally {
                btn.disabled = false;
                btn.textContent = 'AI Nhận xét Toàn lớp & Từng HS';
            }
        });

        pane.querySelectorAll('[data-ai-stu]').forEach(btn => {
            btn.addEventListener('click', async () => {
                const sid = parseInt(btn.dataset.aiStu, 10);
                const ids = getSelectedIds();
                if (!ids.length) {
                    showToast('Hãy tích chọn ít nhất 1 kì thi!');
                    return;
                }
                btn.disabled = true;
                btn.textContent = 'Đang tạo...';
                try {
                    const customKey = localStorage.getItem('hsg_custom_api_key') || '';
                    const customModel = localStorage.getItem('hsg_custom_model') || '';
                    const res = await apiPost(teacherApiUrl('/api/classroom/teacher/exams/ai-analyze'), {
                        exam_ids: ids,
                        student_id: sid,
                        api_key: customKey,
                        model_name: customModel,
                    });
                    await showModernDialog({
                        title: `Nhận xét AI — ${res.student_name}`,
                        message: `<div style="text-align:left;max-height:360px;overflow:auto;">${renderMarkdown(res.ai_comment || '')}</div>`,
                        type: 'info',
                        showCancel: false,
                        confirmText: 'Đóng'
                    });
                } catch (e) {
                    showToast('Lỗi AI: ' + e.message);
                } finally {
                    btn.disabled = false;
                    btn.textContent = 'AI Nhận xét';
                }
            });
        });
    }

    // ========================================================================
    // 2. PHẦN HỌC SINH — CỔNG PHÒNG THI & CHỐNG GIAN LẬN 7 LỚP
    // ========================================================================

    function renderStudentClassExamsInto(container, exams, reviews, opts = {}) {
        if (!container) return;
        const { showReviews = true, emptyText = 'Lớp hiện chưa tổ chức kì thi chính thức nào.', limit = null } = opts;
        const list = (Array.isArray(exams) && limit) ? exams.slice(0, limit) : (exams || []);

        if (!list.length) {
            container.innerHTML = `<div class="folder-placeholder" style="padding:24px;text-align:center;">${escapeHtml(emptyText)}</div>`;
            return;
        }

        const cid = container.id || 'student-class-exams-list';
        let html = list.map(ex => {
            const att = ex.attempt;
            const lp = ex.late_permission;
            const isDone = att && ['submitted', 'auto_submitted_timeout', 'locked_cheat'].includes(att.status);
            let actionBtn = '';
            let statusLine = '';

            if (isDone) {
                statusLine = `<span style="color:${att.status === 'locked_cheat' ? '#fca5a5' : '#34d399'};font-weight:700;">${escapeHtml(att.status_label)} • Điểm: ${att.score_10}/10 (${att.correct_count}/${att.total_questions} câu)</span>`;
                actionBtn = `<button type="button" class="btn-secondary" style="width:auto;padding:8px 18px;margin:0;" onclick="openClassExamModal(${ex.id})">Xem Kết Quả</button>`;
            } else if (ex.exam_state === 'upcoming') {
                statusLine = `<span style="color:#fbbf24;">Chưa tới giờ mở phòng • Bắt đầu lúc ${escapeHtml(formatDisplayDt(ex.start_time))} (Khóa cổng sau ${ex.late_entry_minutes}p)</span>`;
                actionBtn = `<button type="button" class="btn-secondary" style="width:auto;padding:8px 18px;margin:0;opacity:0.6;" disabled>Chưa tới giờ</button>`;
            } else if (ex.exam_state === 'ended' || ex.exam_state === 'locked') {
                statusLine = `<span style="color:#fca5a5;">Đã đóng kì thi lúc ${escapeHtml(formatDisplayDt(ex.end_time))}</span>`;
                actionBtn = `<button type="button" class="btn-secondary" style="width:auto;padding:8px 18px;margin:0;opacity:0.6;" disabled>Đã đóng</button>`;
            } else if (ex.exam_state === 'entry_locked' && !att) {
                if (lp && lp.status === 'approved') {
                    statusLine = `<span style="color:#34d399;font-weight:700;">Giáo viên đã cho phép vào thi muộn! Hết giờ lúc ${escapeHtml(formatTimeOnly(ex.end_time))}</span>`;
                    actionBtn = `<button type="button" class="btn-primary" style="width:auto;padding:8px 20px;margin:0;" onclick="openClassExamModal(${ex.id})">Vào Phòng Thi Ngay</button>`;
                } else if (lp && lp.status === 'pending') {
                    statusLine = `<span style="color:#fde68a;font-weight:700;">Cổng đã khóa lúc ${escapeHtml(formatTimeOnly(ex.entry_close_time))} — Đang chờ Giáo viên duyệt xin vào muộn...</span>`;
                    actionBtn = `<button type="button" class="btn-secondary" style="width:auto;padding:8px 16px;margin:0;" onclick="loadStudentClassExamsList('${cid}')">Kiểm tra duyệt</button>`;
                } else if (lp && lp.status === 'denied') {
                    statusLine = `<span style="color:#fca5a5;font-weight:700;">Cổng đã khóa lúc ${escapeHtml(formatTimeOnly(ex.entry_close_time))} — Giáo viên không duyệt vào thi muộn.</span>`;
                    actionBtn = `<button type="button" class="btn-secondary" style="width:auto;padding:8px 16px;margin:0;opacity:0.6;" disabled>Từ chối</button>`;
                } else {
                    statusLine = `<span style="color:#fca5a5;font-weight:700;">Cổng vào phòng thi đã khóa lúc ${escapeHtml(formatTimeOnly(ex.entry_close_time))} (quá ${ex.late_entry_minutes} phút)</span>`;
                    actionBtn = `<button type="button" class="lab-btn lab-btn-debug" style="padding:8px 16px;" onclick="requestLateExamEntry(${ex.id})">Xin phép GV vào muộn</button>`;
                }
            } else {
                statusLine = att
                    ? `<span style="color:#38bdf8;font-weight:700;">Đang làm bài (Mã đề ${escapeHtml(att.variant_code)}) • Hết giờ ${escapeHtml(formatTimeOnly(ex.end_time))}</span>`
                    : `<span style="color:#34d399;font-weight:700;">Cổng đang mở tới ${escapeHtml(formatTimeOnly(ex.entry_close_time))} • Kết thúc ${escapeHtml(formatTimeOnly(ex.end_time))}</span>`;
                actionBtn = `<button type="button" class="btn-primary" style="width:auto;padding:8px 20px;margin:0;" onclick="openClassExamModal(${ex.id})">${att ? 'Tiếp Tục Thi' : 'Vào Phòng Thi'}</button>`;
            }

            return `
                <div class="assignment-card">
                    <div class="assignment-main-info">
                        <div class="assignment-card-title">
                            <span>${escapeHtml(ex.title)}</span>
                            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                                ${stateBadgeHtml(ex.exam_state)}
                                ${ex.shuffle_questions ? '<span class="tp-exam-flag on">Trộn đề</span>' : ''}
                                ${ex.anti_cheat_enabled ? '<span class="tp-exam-flag on">Chống gian lận 7 lớp</span>' : ''}
                            </div>
                        </div>
                        <div class="assignment-meta-row">
                            <span>${statusLine}</span>
                            <span>${ex.duration_minutes} phút</span>
                            <span>${ex.question_count} câu${ex.true_false_count > 0 ? ` (${ex.mcq_count} TN + ${ex.true_false_count} Đ/S)` : ' hỏi'}</span>
                        </div>
                        ${(!isDone && ex.exam_state === 'upcoming') ? buildExamCountdownHtml(ex) : ''}
                    </div>
                    ${actionBtn}
                </div>
            `;
        }).join('');

        if (showReviews && Array.isArray(reviews) && reviews.length > 0) {
            html += `
                <div class="tp-card" style="margin-top:14px;border-color:rgba(56,189,248,0.4);">
                    <div class="tp-card-header" style="margin-bottom:8px;">
                        <h4 class="tp-card-title" style="color:#7dd3fc;">Nhận Xét AI Tổng Hợp Qua Các Kì Thi</h4>
                    </div>
                    <div class="ai-feedback-content" style="padding:12px;">${renderMarkdown(reviews[0].ai_comment || '')}</div>
                </div>
            `;
        }

        container.innerHTML = html;
        syncExamCountdownTimers();
    }
    window.renderStudentClassExamsInto = renderStudentClassExamsInto;

    async function loadStudentClassExamsList(containerId = 'student-class-exams-list') {
        const container = document.getElementById(containerId);
        if (!container) {
            if (typeof window.isStudentPortalOpen === 'function' && window.isStudentPortalOpen() && typeof window.refreshStudentPortalData === 'function') {
                await window.refreshStudentPortalData();
            }
            return;
        }
        try {
            const res = await apiGet('/api/classroom/student/exams');
            const exams = res.exams || [];
            stampExamClientTargets(exams);
            const reviews = res.ai_reviews || [];
            const exCnt = document.getElementById('sp-nav-exams-count');
            const rvCnt = document.getElementById('sp-nav-reviews-count');
            if (exCnt) exCnt.textContent = String(exams.length);
            if (rvCnt) rvCnt.textContent = String(reviews.length);
            renderStudentClassExamsInto(container, exams, reviews, { showReviews: true });
        } catch (e) {
            container.innerHTML = `<div style="color:#fca5a5;padding:12px;">Lỗi tải kì thi: ${escapeHtml(e.message)}</div>`;
        }
    }
    window.loadStudentClassExamsList = loadStudentClassExamsList;

    async function requestLateExamEntry(examId) {
        const reason = await showModernDialog({
            title: 'Xin phép Giáo viên vào thi muộn',
            message: 'Nhập lý do gửi Giáo viên để được duyệt mở cổng phòng thi:',
            type: 'warning',
            showCancel: true,
            showInput: true,
            inputValue: 'Em gặp sự cố mạng nên vào muộn vài phút, xin Thầy/Cô duyệt cho em vào thi.',
            inputPlaceholder: 'Nhập lý do của em...',
            confirmText: 'Gửi yêu cầu',
            cancelText: 'Hủy',
        });
        if (reason === false || reason === null) return;
        try {
            const res = await apiPost(`/api/classroom/student/exams/${examId}/request-late-entry`, { reason: String(reason || '').trim() });
            showToast(res.message);
            if (typeof window.isStudentPortalOpen === 'function' && window.isStudentPortalOpen() && typeof window.refreshStudentPortalData === 'function') {
                await window.refreshStudentPortalData();
            } else {
                loadStudentClassExamsList();
            }
        } catch (e) {
            showToast('Không thể gửi yêu cầu: ' + e.message);
        }
    }
    window.requestLateExamEntry = requestLateExamEntry;

    function stopExamProctoring() {
        if (EXAM_STATE.timerInterval) {
            clearInterval(EXAM_STATE.timerInterval);
            EXAM_STATE.timerInterval = null;
        }
        if (EXAM_STATE.heartbeatInterval) {
            clearInterval(EXAM_STATE.heartbeatInterval);
            EXAM_STATE.heartbeatInterval = null;
        }
        if (EXAM_STATE.fsCountdownTimer) {
            clearInterval(EXAM_STATE.fsCountdownTimer);
            EXAM_STATE.fsCountdownTimer = null;
        }
        if (EXAM_STATE.draftSaveTimer) {
            clearTimeout(EXAM_STATE.draftSaveTimer);
            EXAM_STATE.draftSaveTimer = null;
        }
        if (EXAM_STATE.broadcastChan) {
            try { EXAM_STATE.broadcastChan.close(); } catch (e) { }
            EXAM_STATE.broadcastChan = null;
        }
        EXAM_STATE.proctorCleanups.forEach(fn => {
            try { fn(); } catch (e) { }
        });
        EXAM_STATE.proctorCleanups = [];
        document.getElementById('modal-class-exam')?.classList.remove('cexam-blurred');
        document.getElementById('cexam-blur-guard')?.classList.add('hidden');
        try {
            if (document.fullscreenElement && document.exitFullscreen) {
                document.exitFullscreen().catch(() => { });
            }
        } catch (e) { }
    }

    function applyDynamicWatermark(examPayload) {
        const layer = document.getElementById('cexam-watermark-layer');
        if (!layer) return;
        const txt = `${examPayload.student_name || 'Thí sinh'} • ${examPayload.variant_code || ''} • ${examPayload.student_email || ''}`.replace(/[<>&"']/g, '');
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="210"><text x="20" y="110" fill="#7dd3fc" font-size="14" font-family="sans-serif" transform="rotate(-24 180 105)">${txt}</text></svg>`;
        layer.style.backgroundImage = `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}")`;
    }

    function updateExamClockUI() {
        const valEl = document.getElementById('cexam-timer-val');
        const boxEl = document.getElementById('cexam-timer-box');
        if (!valEl) return;
        const sec = Math.max(0, EXAM_STATE.remainingSec);
        const m = Math.floor(sec / 60);
        const s = sec % 60;
        valEl.textContent = `${pad2(m)}:${pad2(s)}`;
        boxEl?.classList.toggle('timer-warning', sec <= 300);
    }

    function lockScreenConflict(msg) {
        EXAM_STATE.isLockedOrDone = true;
        stopExamProctoring();
        const body = document.getElementById('cexam-body');
        document.getElementById('cexam-timer-box').style.display = 'none';
        document.getElementById('cexam-btn-submit').style.display = 'none';
        document.getElementById('cexam-btn-fullscreen').style.display = 'none';
        if (body) {
            body.innerHTML = `<div style="padding:48px;text-align:center;color:#fca5a5;width:100%;"><h3>Phiên phòng thi bị vô hiệu hóa</h3><p style="margin-top:8px;">${escapeHtml(msg)}</p></div>`;
        }
    }

    async function triggerProctorViolation(vType, detail, extraAwaySec = 0) {
        if (EXAM_STATE.isLockedOrDone || !EXAM_STATE.activeExam) return;
        if (!EXAM_STATE.activeExam.anti_cheat_enabled) return;

        const nowMs = Date.now();
        const lastMs = EXAM_STATE.lastViolAt[vType] || 0;
        if (nowMs - lastMs < 1500) return;
        EXAM_STATE.lastViolAt[vType] = nowMs;

        try {
            const res = await apiPost(`/api/classroom/student/exams/${EXAM_STATE.activeExam.exam_id}/violation`, {
                violation_type: vType,
                detail: detail || '',
                answers: EXAM_STATE.studentAnswers,
                time_spent_seconds: EXAM_STATE.spentSec,
                away_seconds: extraAwaySec,
                session_token: EXAM_STATE.sessionToken,
            });
            EXAM_STATE.violationCount = res.violation_count || EXAM_STATE.violationCount + 1;
            const badge = document.getElementById('cexam-shield-badge');
            if (badge) {
                badge.textContent = `Vi phạm: ${EXAM_STATE.violationCount}/${EXAM_STATE.maxViolations}`;
                badge.classList.toggle('danger', EXAM_STATE.violationCount > 0);
            }

            if (res.locked) {
                EXAM_STATE.isLockedOrDone = true;
                stopExamProctoring();
                showToast(res.message || 'Bài thi đã bị khóa do vi phạm quy chế!');
                await renderStudentClassExamResult(EXAM_STATE.activeExam.exam_id);
                loadStudentClassExamsList();
            } else {
                const bar = document.getElementById('cexam-proctor-banner');
                if (bar) {
                    bar.classList.remove('hidden');
                    bar.textContent = res.message;
                }
                showToast(res.message);
            }
        } catch (e) { }
    }

    function scanForAiExtensions(allowEvenBeforeExam = false) {
        if (!allowEvenBeforeExam && (EXAM_STATE.isLockedOrDone || !EXAM_STATE.activeExam?.block_ai_extensions)) return [];
        const aiTokens = [
            'monica', 'sider', 'merlin', 'harpa', 'maxai', 'chatgpt', 'openai',
            'claude', 'anthropic', 'gemini', 'bard', 'liner', 'gauth', 'brainly',
            'perplexity', 'copilot', 'blackbox', 'quizlet', 'grammarly', 'cici',
            'poe', 'phind', 'wiseone', 'glasp', 'quillbot', 'wordtune',
            'ai-sidebar', 'ai-assistant', 'crx-'
        ];
        const found = [];
        document.querySelectorAll('iframe, script, div[id], aside, section, [data-extension]').forEach(el => {
            if (el.id === 'app-dialog-overlay' || el.closest('#app-dialog-overlay') || el.classList?.contains('app-toast-el')) {
                return;
            }
            if (el.closest('#modal-class-exam') && !el.matches('iframe[src^="chrome-extension"], iframe[src^="moz-extension"], iframe[src^="edge-extension"]')) {
                return;
            }
            const src = (el.getAttribute('src') || '').toLowerCase();
            const idStr = (el.id || '').toLowerCase();
            const clsStr = (typeof el.className === 'string' ? el.className : '').toLowerCase();
            const isExtProto = src.startsWith('chrome-extension://') || src.startsWith('moz-extension://') || src.startsWith('edge-extension://');
            const matchedTok = aiTokens.find(tok => idStr.includes(tok) || clsStr.includes(tok) || src.includes(tok));
            const hasShadowExt = Boolean(el.shadowRoot && el.parentElement === document.documentElement);
            if (isExtProto || matchedTok || hasShadowExt) {
                el.style.setProperty('display', 'none', 'important');
                found.push(matchedTok || (isExtProto ? 'browser-extension' : 'shadow-injection'));
            }
        });
        return Array.from(new Set(found));
    }

    function startExamProctoring(examPayload) {
        stopExamProctoring();

        const modalEl = document.getElementById('modal-class-exam');
        const blurGuard = document.getElementById('cexam-blur-guard');

        // Lớp 1: BroadcastChannel chống mở nhiều tab cùng lúc trên 1 trình duyệt
        if (typeof BroadcastChannel !== 'undefined') {
            try {
                const bc = new BroadcastChannel(`onhsg_exam_${examPayload.exam_id}`);
                EXAM_STATE.broadcastChan = bc;
                bc.postMessage({ type: 'HELLO', token: EXAM_STATE.sessionToken });
                bc.onmessage = (ev) => {
                    if (ev.data && ev.data.token && ev.data.token !== EXAM_STATE.sessionToken) {
                        if (ev.data.type === 'HELLO') {
                            bc.postMessage({ type: 'CONFLICT', token: EXAM_STATE.sessionToken });
                            triggerProctorViolation('duplicate_tab', 'Phát hiện mở tab thứ 2 cùng lúc');
                        } else if (ev.data.type === 'CONFLICT') {
                            lockScreenConflict('Phòng thi này đang được mở ở một tab khác.');
                        }
                    }
                };
            } catch (e) { }
        }

        const markBlurAway = () => {
            if (!EXAM_STATE.blurStartedAt) EXAM_STATE.blurStartedAt = Date.now();
            modalEl?.classList.add('cexam-blurred');
            blurGuard?.classList.remove('hidden');
        };
        const markFocusBack = () => {
            modalEl?.classList.remove('cexam-blurred');
            blurGuard?.classList.add('hidden');
            if (EXAM_STATE.blurStartedAt) {
                const sec = Math.max(1, Math.round((Date.now() - EXAM_STATE.blurStartedAt) / 1000));
                EXAM_STATE.awayDeltaSec += sec;
                EXAM_STATE.blurStartedAt = 0;
            }
        };

        const onVis = () => {
            if (document.hidden) {
                markBlurAway();
                triggerProctorViolation('tab_switch', 'Chuyển sang tab khác hoặc thu nhỏ trình duyệt');
            } else {
                markFocusBack();
            }
        };
        const onBlur = () => {
            if (document.hidden) return;
            markBlurAway();
            const nowMs = Date.now();
            if (nowMs - EXAM_STATE.lastBlurAt < 1200) return;
            EXAM_STATE.lastBlurAt = nowMs;
            triggerProctorViolation('window_blur', 'Rời cửa sổ phòng thi sang trang web/ứng dụng khác');
        };
        const onFocus = () => markFocusBack();

        const onCopyPaste = (e) => {
            e.preventDefault();
            triggerProctorViolation('copy_paste_attempt', `Thao tác ${e.type} bị cấm trong phòng thi`);
        };
        const onContext = (e) => e.preventDefault();
        const onKeyDown = (e) => {
            const key = (e.key || '').toLowerCase();
            const ctrl = e.ctrlKey || e.metaKey;
            if (e.key === 'PrintScreen' || (e.metaKey && e.shiftKey && key === 's')) {
                e.preventDefault();
                try { navigator.clipboard?.writeText(''); } catch (err) { }
                triggerProctorViolation('screenshot_attempt', 'Thao tác chụp ảnh màn hình');
                return;
            }
            if (
                e.key === 'F12' ||
                (ctrl && e.shiftKey && ['i', 'j', 'c', 'k'].includes(key)) ||
                (ctrl && ['u', 'c', 'v', 'x', 'a', 'p', 's', 'f', 'm'].includes(key)) ||
                (e.altKey && key === 'm')
            ) {
                e.preventDefault();
                triggerProctorViolation('devtools_or_shortcut', `Nhấn phím tắt cấm (${e.key})`);
            }
        };
        const onFsChange = () => {
            if (!examPayload.require_fullscreen || EXAM_STATE.isLockedOrDone) return;
            const modalElFs = document.getElementById('modal-class-exam');
            if (isMobileDevice() && (!modalElFs || !modalElFs.requestFullscreen)) return;
            const overlay = document.getElementById('cexam-fs-lock-overlay');
            const msgEl = document.getElementById('cexam-fs-countdown-msg');
            if (!document.fullscreenElement) {
                overlay?.classList.remove('hidden');
                triggerProctorViolation('exit_fullscreen', 'Thoát chế độ toàn màn hình');
                let left = 10;
                if (EXAM_STATE.fsCountdownTimer) clearInterval(EXAM_STATE.fsCountdownTimer);
                EXAM_STATE.fsCountdownTimer = setInterval(() => {
                    if (document.fullscreenElement || EXAM_STATE.isLockedOrDone) {
                        clearInterval(EXAM_STATE.fsCountdownTimer);
                        EXAM_STATE.fsCountdownTimer = null;
                        return;
                    }
                    left -= 1;
                    if (msgEl) msgEl.textContent = `Phòng thi yêu cầu Toàn màn hình liên tục. Bật lại trong ${Math.max(0, left)}s nếu không sẽ bị cộng thêm vi phạm!`;
                    if (left <= 0) {
                        left = 10;
                        triggerProctorViolation('exit_fullscreen', 'Cố tình không bật lại toàn màn hình sau 10 giây');
                    }
                }, 1000);
            } else {
                overlay?.classList.add('hidden');
                if (EXAM_STATE.fsCountdownTimer) {
                    clearInterval(EXAM_STATE.fsCountdownTimer);
                    EXAM_STATE.fsCountdownTimer = null;
                }
            }
        };
        const onResize = () => {
            if (EXAM_STATE.isLockedOrDone) return;
            // Bỏ qua sự kiện resize trên điện thoại (tránh báo nhầm khi mở bàn phím ảo hoặc thanh địa chỉ)
            if (isMobileDevice()) return;
            const wDiff = Math.abs((window.outerWidth || window.innerWidth) - window.innerWidth);
            const hDiff = Math.abs((window.outerHeight || window.innerHeight) - window.innerHeight);
            if (wDiff > 190 || hDiff > 210) {
                triggerProctorViolation('devtools_detected', 'Phát hiện mở DevTools hoặc thu hẹp bất thường khung trình duyệt');
            } else if (window.screen && window.screen.availWidth && window.innerWidth < window.screen.availWidth * 0.62) {
                triggerProctorViolation('split_screen', 'Phát hiện chia đôi / thu nhỏ cửa sổ làm bài');
            }
        };

        if (window.screen && window.screen.isExtended) {
            triggerProctorViolation('multi_monitor_detected', 'Phát hiện máy đang kết nối màn hình phụ mở rộng');
        }

        document.addEventListener('visibilitychange', onVis);
        window.addEventListener('blur', onBlur);
        window.addEventListener('focus', onFocus);
        window.addEventListener('resize', onResize);
        document.addEventListener('copy', onCopyPaste);
        document.addEventListener('cut', onCopyPaste);
        document.addEventListener('paste', onCopyPaste);
        document.addEventListener('selectstart', onContext);
        document.addEventListener('dragstart', onContext);
        document.addEventListener('contextmenu', onContext);
        document.addEventListener('keydown', onKeyDown, true);
        document.addEventListener('fullscreenchange', onFsChange);

        const extTimer = setInterval(() => {
            const hits = scanForAiExtensions(false);
            if (hits.length > 0) {
                triggerProctorViolation('ai_extension_detected', `Phát hiện tiện ích AI: ${hits.join(', ')}`);
            }
        }, 1500);

        let moDebounceTimer = null;
        const mo = new MutationObserver((mutations) => {
            const shouldScan = mutations.some((m) => {
                const t = m.target;
                if (t && t.nodeType === 1) {
                    if (t.id === 'app-dialog-overlay' || t.closest('#app-dialog-overlay') || t.classList?.contains('app-toast-el')) {
                        return false;
                    }
                    if (t.closest('#modal-class-exam')) {
                        return Array.from(m.addedNodes || []).some(n =>
                            n.nodeType === 1 && n.tagName === 'IFRAME' &&
                            /^(chrome|moz|edge)-extension:\/\//i.test(n.getAttribute('src') || '')
                        );
                    }
                }
                return true;
            });
            if (!shouldScan) return;
            clearTimeout(moDebounceTimer);
            moDebounceTimer = setTimeout(() => {
                const hits = scanForAiExtensions(false);
                if (hits.length > 0) {
                    triggerProctorViolation('ai_extension_detected', `Tiện ích AI chèn DOM: ${hits.join(', ')}`);
                }
            }, 250);
        });
        mo.observe(document.documentElement, { childList: true, subtree: true });

        // Heartbeat mỗi 5 giây: kiểm tra đơn phiên, khóa nóng từ GV & đồng bộ thời gian từ server
        EXAM_STATE.heartbeatInterval = setInterval(async () => {
            if (EXAM_STATE.isLockedOrDone || !EXAM_STATE.activeExam) return;
            const delta = EXAM_STATE.awayDeltaSec;
            EXAM_STATE.awayDeltaSec = 0;
            try {
                const hb = await apiPost(`/api/classroom/student/exams/${examPayload.exam_id}/heartbeat`, {
                    session_token: EXAM_STATE.sessionToken,
                    is_fullscreen: Boolean(document.fullscreenElement),
                    is_focused: !document.hidden,
                    away_seconds_delta: delta,
                    answers: EXAM_STATE.studentAnswers,
                    time_spent_seconds: EXAM_STATE.spentSec,
                });
                if (hb.session_conflict) {
                    lockScreenConflict(hb.message || 'Phát hiện đăng nhập phòng thi ở thiết bị khác!');
                    return;
                }
                if (hb.locked) {
                    EXAM_STATE.isLockedOrDone = true;
                    stopExamProctoring();
                    showToast(hb.status === 'locked_cheat' ? 'Giáo viên / Hệ thống đã khóa bài thi!' : 'Kì thi đã kết thúc và tự động thu bài!');
                    await renderStudentClassExamResult(examPayload.exam_id);
                    loadStudentClassExamsList();
                    return;
                }
                if (typeof hb.remaining_seconds === 'number') {
                    EXAM_STATE.remainingSec = hb.remaining_seconds;
                    updateExamClockUI();
                }
            } catch (e) { }
        }, 5000);

        EXAM_STATE.proctorCleanups.push(() => {
            document.removeEventListener('visibilitychange', onVis);
            window.removeEventListener('blur', onBlur);
            window.removeEventListener('focus', onFocus);
            window.removeEventListener('resize', onResize);
            document.removeEventListener('copy', onCopyPaste);
            document.removeEventListener('cut', onCopyPaste);
            document.removeEventListener('paste', onCopyPaste);
            document.removeEventListener('selectstart', onContext);
            document.removeEventListener('dragstart', onContext);
            document.removeEventListener('contextmenu', onContext);
            document.removeEventListener('keydown', onKeyDown, true);
            document.removeEventListener('fullscreenchange', onFsChange);
            clearInterval(extTimer);
            clearTimeout(moDebounceTimer);
            mo.disconnect();
        });

        EXAM_STATE.timerInterval = setInterval(() => {
            if (EXAM_STATE.isLockedOrDone) return;
            EXAM_STATE.remainingSec -= 1;
            EXAM_STATE.spentSec += 1;
            updateExamClockUI();
            if (EXAM_STATE.remainingSec <= 0) {
                clearInterval(EXAM_STATE.timerInterval);
                EXAM_STATE.timerInterval = null;
                submitClassExam(true);
            }
        }, 1000);
    }

    async function openClassExamModal(examId) {
        if (!isUserLoggedIn()) {
            requireLoginForPractice('Vào phòng thi lớp học');
            return;
        }
        const modal = document.getElementById('modal-class-exam');
        if (!modal) return;
        modal.classList.remove('hidden');
        if (typeof window.syncMobileModalBodyClass === 'function') window.syncMobileModalBodyClass();
        else document.body.classList.add('modal-open-mobile');

        const body = document.getElementById('cexam-body');
        body.innerHTML = `<div style="text-align:center;padding:60px;color:var(--text-muted);width:100%;">Đang kiểm tra cổng phòng thi &amp; quét bảo mật...</div>`;
        document.getElementById('cexam-proctor-banner')?.classList.add('hidden');
        document.getElementById('cexam-fs-lock-overlay')?.classList.add('hidden');
        document.getElementById('cexam-blur-guard')?.classList.add('hidden');

        // Pre-exam gate: dọn trước tiện ích AI nếu có
        scanForAiExtensions(true);

        try {
            const res = await apiPost(`/api/classroom/student/exams/${examId}/start`, {});
            if (res.already_finished) {
                EXAM_STATE.isLockedOrDone = true;
                EXAM_STATE.activeExam = { exam_id: examId };
                await renderStudentClassExamResult(examId);
                return;
            }

            EXAM_STATE.activeExam = res;
            EXAM_STATE.sessionToken = res.session_token || '';
            EXAM_STATE.isLockedOrDone = false;
            EXAM_STATE.isSubmitting = false;
            EXAM_STATE.studentAnswers = res.draft_answers || {};
            EXAM_STATE.currentPageIdx = 0;
            EXAM_STATE.remainingSec = res.remaining_seconds || 0;
            EXAM_STATE.spentSec = 0;
            EXAM_STATE.awayDeltaSec = 0;
            EXAM_STATE.blurStartedAt = 0;
            EXAM_STATE.violationCount = res.violation_count || 0;
            EXAM_STATE.maxViolations = res.max_violations || 3;

            document.getElementById('cexam-title').textContent = res.title;
            document.getElementById('cexam-meta').textContent = `Mã đề: ${res.variant_code} • Lớp: ${res.class_name} • ${res.total_questions} câu (${res.duration_minutes} phút)`;
            const shield = document.getElementById('cexam-shield-badge');
            if (shield) {
                shield.style.display = res.anti_cheat_enabled ? '' : 'none';
                shield.textContent = `Vi phạm: ${EXAM_STATE.violationCount}/${EXAM_STATE.maxViolations}`;
                shield.classList.toggle('danger', EXAM_STATE.violationCount > 0);
            }
            document.getElementById('cexam-timer-box').style.display = 'flex';
            const topSubmitBtn = document.getElementById('cexam-btn-submit');
            if (topSubmitBtn) {
                topSubmitBtn.style.display = '';
                topSubmitBtn.disabled = false;
                topSubmitBtn.textContent = 'Nộp Bài';
            }
            const fsBtn = document.getElementById('cexam-btn-fullscreen');
            if (fsBtn) {
                fsBtn.style.display = (isMobileDevice() && !modal.requestFullscreen) ? 'none' : '';
            }

            applyDynamicWatermark(res);
            updateExamClockUI();
            renderStudentClassExamQuestions(res);

            if (res.require_fullscreen && modal.requestFullscreen && !isMobileDevice()) {
                modal.requestFullscreen().catch(() => { });
            }
            startExamProctoring(res);
        } catch (e) {
            EXAM_STATE.isLockedOrDone = true;
            document.getElementById('cexam-timer-box').style.display = 'none';
            document.getElementById('cexam-btn-submit').style.display = 'none';
            document.getElementById('cexam-btn-fullscreen').style.display = 'none';
            const rawMsg = String(e.message || '');
            if (rawMsg.startsWith('ENTRY_LOCKED|')) {
                const cleanMsg = rawMsg.split('|', 2)[1];
                body.innerHTML = `
                    <div style="padding:48px;text-align:center;color:#fca5a5;width:100%;">
                        <h3>Cổng Phòng Thi Đã Khóa</h3>
                        <p style="margin:10px auto 18px;max-width:520px;color:#e2e8f0;">${escapeHtml(cleanMsg)}</p>
                        <button type="button" class="lab-btn lab-btn-debug" style="padding:10px 22px;" onclick="closeClassExamModal(); requestLateExamEntry(${examId});">Xin phép Giáo viên vào thi muộn</button>
                    </div>
                `;
            } else {
                body.innerHTML = `<div style="padding:48px;text-align:center;color:#fca5a5;width:100%;"><h3>Không thể vào phòng thi</h3><p style="margin-top:8px;">${escapeHtml(rawMsg)}</p></div>`;
            }
        }
    }
    window.openClassExamModal = openClassExamModal;

    function countClassExamAnswered(questions) {
        let cnt = 0;
        (questions || []).forEach(q => {
            const val = EXAM_STATE.studentAnswers[String(q.id)];
            if (typeof window.isQuizQuestionAnswered === 'function') {
                if (window.isQuizQuestionAnswered(q, val)) cnt++;
            } else if (val !== undefined) {
                cnt++;
            }
        });
        return cnt;
    }

    function scheduleClassExamDraftSave(examId) {
        clearTimeout(EXAM_STATE.draftSaveTimer);
        EXAM_STATE.draftSaveTimer = setTimeout(async () => {
            try {
                const dRes = await apiPost(`/api/classroom/student/exams/${examId}/save-draft`, {
                    answers: EXAM_STATE.studentAnswers,
                    time_spent_seconds: EXAM_STATE.spentSec,
                    session_token: EXAM_STATE.sessionToken,
                });
                if (dRes.session_conflict) {
                    lockScreenConflict(dRes.message);
                } else if (dRes.locked) {
                    EXAM_STATE.isLockedOrDone = true;
                    stopExamProctoring();
                    showToast(dRes.message || 'Bài thi đã hết giờ và được khóa tự động!');
                    await renderStudentClassExamResult(examId);
                }
            } catch (e) { }
        }, 400);
    }

    function renderStudentClassExamQuestions(exam) {
        const body = document.getElementById('cexam-body');
        const questions = exam.questions || [];
        const optLabels = ['A', 'B', 'C', 'D'];
        const tfLabels = ['a', 'b', 'c', 'd', 'e', 'f'];
        const isTFQ = (q) => (typeof window.isTFQuestion === 'function')
            ? window.isTFQuestion(q)
            : (q && (q.type === 'true_false' || (Array.isArray(q.statements) && q.statements.length > 0)));
        const onePerPage = Boolean(exam.one_question_per_page);
        const curIdx = Math.max(0, Math.min(questions.length - 1, EXAM_STATE.currentPageIdx));
        const visibleQs = onePerPage ? [questions[curIdx]] : questions;
        const hasMcq = questions.some(q => !isTFQ(q));
        const hasTF = questions.some(q => isTFQ(q));
        let shownMcqHeader = false;
        let shownTFHeader = false;

        const pagerHtml = onePerPage ? `
            <div style="display:flex;justify-content:space-between;align-items:center;margin-top:14px;">
                <button type="button" class="lab-btn" id="cexam-prev-q" ${curIdx === 0 ? 'disabled' : ''}>← Câu trước</button>
                <span style="color:var(--text-secondary);font-size:0.86rem;">Câu ${curIdx + 1} / ${questions.length}</span>
                <button type="button" class="lab-btn lab-btn-primary" id="cexam-next-q" ${curIdx >= questions.length - 1 ? 'disabled' : ''}>Câu tiếp theo →</button>
            </div>
        ` : '';

        body.innerHTML = `
            <div class="quiz-exam-questions-column">
                ${visibleQs.map((q) => {
            const isTF = isTFQ(q);
            let sectionBanner = '';
            if (!onePerPage && hasMcq && hasTF) {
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
                const curObj = (EXAM_STATE.studentAnswers[String(q.id)] && typeof EXAM_STATE.studentAnswers[String(q.id)] === 'object')
                    ? EXAM_STATE.studentAnswers[String(q.id)]
                    : {};
                return `
                            ${sectionBanner}
                            <div class="quiz-question-card tf-student-card" id="cexam-q-${q.id}" style="margin-bottom:20px;">
                                <div class="q-header">
                                    <span class="q-badge">Câu ${q.display_no} / ${questions.length}</span>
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
                                                    <button type="button" class="tf-toggle-btn ${picked === true ? 'active-true' : ''}" data-cexam-tf-q="${q.id}" data-cexam-tf-si="${si}" data-cexam-tf-val="true">Đúng</button>
                                                    <button type="button" class="tf-toggle-btn ${picked === false ? 'active-false' : ''}" data-cexam-tf-q="${q.id}" data-cexam-tf-si="${si}" data-cexam-tf-val="false">Sai</button>
                                                </div>
                                            </div>
                                        `;
                }).join('')}
                                </div>
                            </div>
                        `;
            }

            const picked = EXAM_STATE.studentAnswers[String(q.id)];
            return `
                        ${sectionBanner}
                        <div class="quiz-question-card" id="cexam-q-${q.id}" style="margin-bottom:20px;">
                            <div class="q-header"><span class="q-badge">Câu ${q.display_no} / ${questions.length}</span></div>
                            <h3 class="q-title" style="margin-bottom:16px;">${escapeHtml(q.question)}</h3>
                            <div class="q-options-list">
                                ${(q.options || []).map((opt, oi) => `
                                    <button type="button" class="quiz-opt opt-clickable ${picked === oi ? 'opt-correct' : ''}" data-cexam-q="${q.id}" data-cexam-opt="${oi}">
                                        <span class="opt-text"><b>${optLabels[oi] || ''}.</b> ${escapeHtml(opt)}</span>
                                    </button>
                                `).join('')}
                            </div>
                        </div>
                    `;
        }).join('')}
                ${pagerHtml}
            </div>

            <div class="quiz-exam-palette-column ${window.innerWidth <= 900 ? 'mob-collapsed' : ''}" id="cexam-palette-col">
                <h4 style="margin:0;font-size:1rem;color:var(--text-primary);display:flex;justify-content:space-between;align-items:center;gap:8px;">
                    <button type="button" class="mobile-palette-toggle-btn" id="cexam-mob-palette-toggle">
                        Phiếu (${escapeHtml(exam.variant_code)}) <span id="cexam-mob-palette-arrow">${window.innerWidth <= 900 ? '▲' : '▼'}</span>
                    </button>
                    <span class="mob-palette-desktop-title">Phiếu Trả Lời (${escapeHtml(exam.variant_code)})</span>
                    <span style="font-size:0.8rem;color:#7dd3fc;" id="cexam-answered-count">${countClassExamAnswered(questions)}/${questions.length}</span>
                </h4>
                <div class="quiz-palette-grid">
                    ${questions.map((q, idx) => {
            const isTF = isTFQ(q);
            const picked = EXAM_STATE.studentAnswers[String(q.id)];
            let cls = 'quiz-palette-item';
            let ansText = '-';
            if (isTF) {
                cls += ' is-tf-item';
                const stTotal = (q.statements || []).length;
                const ansCnt = typeof window.getTFAnsweredCount === 'function' ? window.getTFAnsweredCount(q, picked) : 0;
                if (stTotal > 0 && ansCnt === stTotal) cls += ' answered';
                else if (ansCnt > 0) cls += ' answered-partial';
                ansText = typeof window.formatTFPaletteText === 'function' ? window.formatTFPaletteText(q, picked) : '-';
            } else {
                if (picked !== undefined) cls += ' answered';
                ansText = picked !== undefined ? (optLabels[picked] || '-') : '-';
            }
            return `
                            <div class="${cls}" id="cexam-sheet-${q.id}" data-cexam-jump="${q.id}" data-cexam-qidx="${idx}">
                                <div class="q-num-label">${q.display_no}${isTF ? '<span class="q-tf-dot" title="Đúng/Sai">Đ/S</span>' : ''}</div>
                                <div class="q-ans-label" id="cexam-sheet-ans-${q.id}">${ansText}</div>
                            </div>
                        `;
        }).join('')}
                </div>
                <div class="mob-palette-footer" style="margin-top:auto;padding-top:16px;">
                    <button type="button" class="btn-primary" style="width:100%;padding:12px;font-weight:700;" id="cexam-side-submit">Nộp Bài Thi</button>
                </div>
            </div>
        `;

        if (typeof renderMath === 'function') renderMath(body);

        if (onePerPage) {
            document.getElementById('cexam-prev-q')?.addEventListener('click', () => {
                if (EXAM_STATE.currentPageIdx > 0) {
                    EXAM_STATE.currentPageIdx -= 1;
                    renderStudentClassExamQuestions(exam);
                }
            });
            document.getElementById('cexam-next-q')?.addEventListener('click', () => {
                if (EXAM_STATE.currentPageIdx < questions.length - 1) {
                    EXAM_STATE.currentPageIdx += 1;
                    renderStudentClassExamQuestions(exam);
                }
            });
        }

        body.querySelectorAll('[data-cexam-q]').forEach(btn => {
            btn.addEventListener('click', () => {
                if (EXAM_STATE.isLockedOrDone) return;
                const qid = btn.dataset.cexamQ;
                const oi = parseInt(btn.dataset.cexamOpt, 10);
                EXAM_STATE.studentAnswers[String(qid)] = oi;

                body.querySelectorAll(`[data-cexam-q="${qid}"]`).forEach(ob => {
                    ob.classList.toggle('opt-correct', parseInt(ob.dataset.cexamOpt, 10) === oi);
                });
                const sh = document.getElementById(`cexam-sheet-${qid}`);
                const shAns = document.getElementById(`cexam-sheet-ans-${qid}`);
                if (sh && shAns) {
                    sh.classList.add('answered');
                    sh.classList.remove('answered-partial');
                    shAns.textContent = optLabels[oi] || '-';
                }
                const cntEl = document.getElementById('cexam-answered-count');
                if (cntEl) cntEl.textContent = `${countClassExamAnswered(questions)}/${questions.length}`;

                scheduleClassExamDraftSave(exam.exam_id);
            });
        });

        body.querySelectorAll('[data-cexam-tf-q]').forEach(btn => {
            btn.addEventListener('click', () => {
                if (EXAM_STATE.isLockedOrDone) return;
                const qid = String(btn.dataset.cexamTfQ);
                const si = String(btn.dataset.cexamTfSi);
                const boolVal = btn.dataset.cexamTfVal === 'true';

                if (!EXAM_STATE.studentAnswers[qid] || typeof EXAM_STATE.studentAnswers[qid] !== 'object') {
                    EXAM_STATE.studentAnswers[qid] = {};
                }
                EXAM_STATE.studentAnswers[qid][si] = boolVal;

                body.querySelectorAll(`[data-cexam-tf-q="${qid}"][data-cexam-tf-si="${si}"]`).forEach(tb => {
                    const isTrueBtn = tb.dataset.cexamTfVal === 'true';
                    tb.classList.toggle('active-true', isTrueBtn && boolVal === true);
                    tb.classList.toggle('active-false', !isTrueBtn && boolVal === false);
                });

                const q = questions.find(x => String(x.id) === qid);
                const sh = document.getElementById(`cexam-sheet-${qid}`);
                const shAns = document.getElementById(`cexam-sheet-ans-${qid}`);
                if (q && sh && shAns) {
                    const stTotal = (q.statements || []).length;
                    const ansCnt = typeof window.getTFAnsweredCount === 'function' ? window.getTFAnsweredCount(q, EXAM_STATE.studentAnswers[qid]) : 0;
                    sh.classList.toggle('answered', stTotal > 0 && ansCnt === stTotal);
                    sh.classList.toggle('answered-partial', ansCnt > 0 && ansCnt < stTotal);
                    shAns.textContent = typeof window.formatTFPaletteText === 'function' ? window.formatTFPaletteText(q, EXAM_STATE.studentAnswers[qid]) : '-';
                }
                const cntEl = document.getElementById('cexam-answered-count');
                if (cntEl) cntEl.textContent = `${countClassExamAnswered(questions)}/${questions.length}`;

                scheduleClassExamDraftSave(exam.exam_id);
            });
        });

        document.getElementById('cexam-mob-palette-toggle')?.addEventListener('click', () => {
            const col = document.getElementById('cexam-palette-col');
            if (!col) return;
            const collapsed = col.classList.toggle('mob-collapsed');
            const arr = document.getElementById('cexam-mob-palette-arrow');
            if (arr) arr.textContent = collapsed ? '▲' : '▼';
        });

        body.querySelectorAll('[data-cexam-jump]').forEach(el => {
            el.addEventListener('click', () => {
                if (onePerPage) {
                    EXAM_STATE.currentPageIdx = parseInt(el.dataset.cexamQidx, 10) || 0;
                    renderStudentClassExamQuestions(exam);
                } else {
                    const target = document.getElementById(`cexam-q-${el.dataset.cexamJump}`);
                    if (target && typeof scrollWithinContainer === 'function') {
                        scrollWithinContainer(body.querySelector('.quiz-exam-questions-column'), target, { block: 'center' });
                    }
                    if (window.innerWidth <= 900) {
                        const col = document.getElementById('cexam-palette-col');
                        if (col && !col.classList.contains('mob-collapsed')) {
                            col.classList.add('mob-collapsed');
                            const arr = document.getElementById('cexam-mob-palette-arrow');
                            if (arr) arr.textContent = '▲';
                        }
                    }
                }
            });
        });

        document.getElementById('cexam-side-submit')?.addEventListener('click', () => submitClassExam(false));
    }

    async function submitClassExam(isTimeout = false) {
        if (EXAM_STATE.isLockedOrDone || EXAM_STATE.isSubmitting || !EXAM_STATE.activeExam) return;
        const exam = EXAM_STATE.activeExam;
        EXAM_STATE.isSubmitting = true;

        if (!isTimeout) {
            const answered = countClassExamAnswered(exam.questions || []);
            const total = exam.total_questions || (exam.questions || []).length || 0;
            const ok = await showModernDialog({
                title: 'Xác nhận nộp bài thi',
                message: answered < total
                    ? `Em mới hoàn thành đủ <strong>${answered}/${total}</strong> câu. Em có chắc muốn nộp bài ngay bây giờ?`
                    : `Em đã hoàn thành <strong>${total}/${total}</strong> câu. Nộp bài để hệ thống chấm điểm?`,
                type: answered < total ? 'warning' : 'info',
                showCancel: true,
                confirmText: 'Nộp bài ngay',
                cancelText: 'Kiểm tra lại'
            });
            if (!ok) {
                EXAM_STATE.isSubmitting = false;
                return;
            }
        }

        const topBtn = document.getElementById('cexam-btn-submit');
        const sideBtn = document.getElementById('cexam-side-submit');
        if (topBtn) {
            topBtn.disabled = true;
            topBtn.textContent = 'Đang nộp bài...';
        }
        if (sideBtn) {
            sideBtn.disabled = true;
            sideBtn.textContent = 'Đang nộp bài...';
        }

        EXAM_STATE.isLockedOrDone = true;
        stopExamProctoring();

        try {
            const res = await apiPost(`/api/classroom/student/exams/${exam.exam_id}/submit`, {
                answers: EXAM_STATE.studentAnswers,
                is_timeout: isTimeout,
                time_spent_seconds: EXAM_STATE.spentSec,
                session_token: EXAM_STATE.sessionToken,
            });
            EXAM_STATE.isSubmitting = false;
            showToast(isTimeout ? `Hết giờ! Đã tự động khóa & chấm bài: ${res.score_10}/10 điểm` : `Đã nộp bài thành công: ${res.score_10}/10 điểm`);
            await renderStudentClassExamResult(exam.exam_id);
            if (typeof window.refreshStudentPortalData === 'function' && typeof window.isStudentPortalOpen === 'function' && window.isStudentPortalOpen()) {
                window.refreshStudentPortalData();
            } else {
                loadStudentClassExamsList();
            }
        } catch (e) {
            EXAM_STATE.isLockedOrDone = false;
            EXAM_STATE.isSubmitting = false;
            if (topBtn) {
                topBtn.disabled = false;
                topBtn.textContent = 'Nộp Bài';
            }
            if (sideBtn) {
                sideBtn.disabled = false;
                sideBtn.textContent = 'Nộp Bài Thi';
            }
            showToast('Lỗi nộp bài: ' + e.message);
        }
    }

    async function renderStudentClassExamResult(examId) {
        const body = document.getElementById('cexam-body');
        document.getElementById('cexam-timer-box').style.display = 'none';
        document.getElementById('cexam-btn-submit').style.display = 'none';
        document.getElementById('cexam-btn-fullscreen').style.display = 'none';
        document.getElementById('cexam-fs-lock-overlay')?.classList.add('hidden');
        document.getElementById('cexam-blur-guard')?.classList.add('hidden');
        document.getElementById('cexam-proctor-banner')?.classList.add('hidden');
        const wm = document.getElementById('cexam-watermark-layer');
        if (wm) wm.style.backgroundImage = 'none';

        try {
            const res = await apiGet(`/api/classroom/student/exams/${examId}/result`);
            document.getElementById('cexam-title').textContent = res.title;
            document.getElementById('cexam-meta').textContent = `Mã đề: ${res.variant_code} • ${res.status_label}`;
            const optLabels = ['A', 'B', 'C', 'D'];
            const tfLabels = ['a', 'b', 'c', 'd', 'e', 'f'];
            const isTFQ = (q) => (typeof window.isTFQuestion === 'function')
                ? window.isTFQuestion(q)
                : (q && (q.type === 'true_false' || (Array.isArray(q.statements) && q.statements.length > 0)));
            const uAns = res.user_answers || {};

            let html = `
                <div style="width:100%;padding:20px;overflow-y:auto;">
                    <div class="score-summary ${res.score_10 >= 8 ? 'perfect' : (res.score_10 >= 5 ? 'partial' : 'failed')}" style="margin-bottom:18px;">
                        <span class="score-number">${res.score_10}/10</span>
                        <span class="score-label">
                            ${escapeHtml(res.status_label)} — Đúng trọn vẹn ${res.correct_count}/${res.total_questions} câu • Vi phạm: ${res.violation_count} lần • Rời phòng: ${res.away_seconds_total || 0}s
                        </span>
                    </div>
            `;

            if (!res.can_show_answers) {
                html += `<div class="tp-card">Giáo viên tạm ẩn đáp án chi tiết cho tới khi kết thúc kì thi.</div>`;
            } else {
                html += (res.questions || []).map(q => {
                    const picked = uAns[String(q.id)];
                    if (isTFQ(q)) {
                        const stmts = q.statements || [];
                        let matched = 0;
                        stmts.forEach((st, si) => {
                            if (picked && typeof picked === 'object' && picked[String(si)] === Boolean(st.answer)) matched++;
                        });
                        const ratioPct = typeof window.calcTFRatio === 'function'
                            ? Math.round(window.calcTFRatio(matched, stmts.length) * 100)
                            : Math.round((matched / Math.max(1, stmts.length)) * 100);
                        const col = matched === stmts.length ? '#34d399' : (matched > 0 ? '#fbbf24' : '#fca5a5');
                        return `
                            <div class="quiz-question-card" style="margin-bottom:16px;">
                                <div class="q-header">
                                    <div style="display:flex;align-items:center;gap:8px;">
                                        <span class="q-badge">Câu ${q.display_no}</span>
                                        <span class="q-type-pill q-type-tf">Đúng / Sai</span>
                                    </div>
                                    <span style="font-weight:700;color:${col}">Đúng ${matched}/${stmts.length} ý (${ratioPct}%)</span>
                                </div>
                                <h4 class="q-title" style="margin-bottom:12px;">${escapeHtml(q.question)}</h4>
                                <div class="tf-review-list">
                                    ${stmts.map((st, si) => {
                            const stPicked = (picked && typeof picked === 'object') ? picked[String(si)] : undefined;
                            const expected = Boolean(st.answer);
                            const ok = stPicked === expected;
                            const pickedLabel = stPicked === true ? 'Đúng' : (stPicked === false ? 'Sai' : 'Chưa chọn');
                            const expLabel = expected ? 'Đúng' : 'Sai';
                            return `
                                            <div class="tf-review-row ${ok ? 'tf-row-correct' : 'tf-row-wrong'}">
                                                <div class="tf-review-text"><b>${tfLabels[si] || (si + 1)})</b> ${escapeHtml(st.text || '')}</div>
                                                <div class="tf-review-meta">
                                                    <span class="tf-ans-chip ${ok ? 'chip-ok' : 'chip-err'}">Em chọn: ${pickedLabel}</span>
                                                    <span class="tf-ans-chip chip-key">Đáp án: ${expLabel}</span>
                                                </div>
                                            </div>
                                        `;
                        }).join('')}
                                </div>
                                ${q.explanation ? `<div class="lab-fix-log" style="margin-top:10px;"><strong>Giải thích:</strong> ${escapeHtml(q.explanation)}</div>` : ''}
                            </div>
                        `;
                    }

                    const isRight = picked !== undefined && Number(picked) === Number(q.correct_answer);
                    return `
                        <div class="quiz-question-card" style="margin-bottom:16px;">
                            <div class="q-header">
                                <span class="q-badge">Câu ${q.display_no}</span>
                                <span style="font-weight:700;color:${isRight ? '#34d399' : '#fca5a5'}">${isRight ? '✓ Đúng' : '✕ Sai'}</span>
                            </div>
                            <h4 class="q-title" style="margin-bottom:12px;">${escapeHtml(q.question)}</h4>
                            <div class="q-options-list">
                                ${(q.options || []).map((opt, oi) => {
                        let cls = 'quiz-opt';
                        if (oi === q.correct_answer) cls += ' opt-correct';
                        else if (picked === oi && oi !== q.correct_answer) cls += ' opt-wrong';
                        return `<div class="${cls}"><span class="opt-text"><b>${optLabels[oi] || ''}.</b> ${escapeHtml(opt)}</span></div>`;
                    }).join('')}
                            </div>
                            ${q.explanation ? `<div class="lab-fix-log" style="margin-top:10px;"><strong>Giải thích:</strong> ${escapeHtml(q.explanation)}</div>` : ''}
                        </div>
                    `;
                }).join('');
            }
            html += `</div>`;
            body.innerHTML = html;
            if (typeof renderMath === 'function') renderMath(body);
        } catch (e) {
            body.innerHTML = `<div style="padding:40px;color:#fca5a5;">Lỗi tải kết quả: ${escapeHtml(e.message)}</div>`;
        }
    }

    async function closeClassExamModal() {
        if (EXAM_STATE.isSubmitting) return;
        if (!EXAM_STATE.isLockedOrDone && EXAM_STATE.activeExam) {
            const ok = await showModernDialog({
                title: 'Cảnh báo rời phòng thi',
                message: 'Em đang trong thời gian làm bài thi chính thức. Đóng phòng thi sẽ tự động nộp bài hiện tại!',
                type: 'warning',
                showCancel: true,
                confirmText: 'Nộp bài & Thoát',
                cancelText: 'Ở lại làm tiếp'
            });
            if (!ok) return;
            await submitClassExam(false);
        }
        stopExamProctoring();
        EXAM_STATE.activeExam = null;
        document.getElementById('modal-class-exam')?.classList.add('hidden');
        if (typeof window.syncMobileModalBodyClass === 'function') window.syncMobileModalBodyClass();
        else document.body.classList.remove('modal-open-mobile');
    }
    window.closeClassExamModal = closeClassExamModal;

    document.addEventListener('DOMContentLoaded', () => {
        document.getElementById('cexam-btn-submit')?.addEventListener('click', () => submitClassExam(false));
        document.getElementById('cexam-btn-fullscreen')?.addEventListener('click', () => {
            const modal = document.getElementById('modal-class-exam');
            if (modal && modal.requestFullscreen) modal.requestFullscreen().catch(() => { });
        });
        document.getElementById('cexam-btn-reenter-fs')?.addEventListener('click', () => {
            const modal = document.getElementById('modal-class-exam');
            if (modal && modal.requestFullscreen) modal.requestFullscreen().catch(() => { });
            document.getElementById('cexam-fs-lock-overlay')?.classList.add('hidden');
        });
    });
})();
