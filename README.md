# HSG Python — Cổng Ôn Luyện & Học Tập Tin Học Toàn Diện

Nền tảng tự học, luyện thi **Học Sinh Giỏi (HSG) Tin học Python** và ôn thi **Tốt nghiệp THPT Quốc gia (GDPT 2018)**, tích hợp hệ thống chấm bài tự động, trình gỡ lỗi trực quan kiểu Thonny, trợ giảng AI và cổng quản lý đa lớp học toàn trang dành cho Giáo viên.

---

## Tính năng chính

### 1. Luyện thi Học Sinh Giỏi (HSG) Python
- **Lộ trình 8 chặng từ cơ bản đến nâng cao** gồm 24 bài tập có bộ test chuẩn hóa.
- **Góc Vũ Khí Python**: Hướng dẫn sử dụng hàm built-in và cấu trúc dữ liệu tối ưu độ phức tạp thuật toán ($O(N)$, $O(N \log N)$).
- **Chấm bài tự động 10 test cases** (Test mẫu, test biên, test hiệu năng) với các trạng thái `AC`, `WA`, `TLE`, `RE`.
- **Trình gỡ lỗi trực quan kiểu Thonny**: Chạy từng bước (`sys.settrace` & AST), theo dõi biến cục bộ, đầu ra và giải thích từng dòng.
- **Bố cục đọc lý thuyết 2 cột cân đối** với mục lục bài học cố định bên phải, tự mở rộng khi bật Code Editor (CodeMirror 5).

### 2. Ôn thi Tốt nghiệp THPT Quốc gia (GDPT 2018)
- **5 chuyên đề trọng tâm**: Mạng máy tính & Internet, Trí tuệ nhân tạo (AI), Cơ sở dữ liệu & SQL, Lập trình Web HTML/CSS, và An toàn bảo mật.
- **100 câu trắc nghiệm chuyên đề** (5 chuyên đề x 20 câu) kèm đồng hồ đếm ngược 45 phút, chỉ rõ bẫy đề thi hay gặp và lời giải chi tiết.
- **Thực hành SQL trực tiếp** ngay trong giao diện học tập.

### 3. Cổng Giáo viên toàn trang & Quản lý đa lớp học
- **Giao diện toàn trang chuyên biệt** (không dùng popup/modal nổi đè màn hình), tự động mở khi đăng nhập bằng tài khoản `Giáo Viên`.
- **Quản lý nhiều lớp học độc lập**: Một giáo viên có thể tạo không giới hạn số lớp với mã tham gia riêng, bộ chuyển lớp nhanh trên thanh bên và trang Quản lý lớp học tổng hợp.
- **Chế độ Đóng / Mở linh hoạt**: Chế độ Đóng yêu cầu giáo viên phê duyệt học sinh vào lớp; chế độ Mở cho phép học sinh vào ngay bằng mã lớp.
- **Giao bài tập & Đề thi đa dạng**:
  - Tạo bài lập trình Python kèm bộ test cases chấm tự động và xem trước Markdown/KaTeX.
  - Tải đề trắc nghiệm trực tiếp từ file Word (`.docx`) hoặc dán văn bản — tự động nhận diện câu hỏi, đáp án gạch chân/in đậm và lời giải.
- **Theo dõi chi tiết nội tuyến**: Tổng quan KPI & phân bổ tiến độ cả lớp, hồ sơ chi tiết 8 chặng HSG của từng học sinh, cấp lại mật khẩu trực tiếp trên dòng, xem mã nguồn + nhận xét AI Mentor chia 2 cột nội tuyến, bảng xếp hạng lớp, dòng hoạt động nộp bài trực tiếp (tự cập nhật mỗi 4.5 giây) và xuất danh sách CSV.

### 4. Trợ giảng AI & Phân quyền tài khoản
- **Thầy giáo AI**: Hỏi đáp lý thuyết trực tiếp bám sát bài đang mở.
- **AI Mentor**: Nhận xét code, phân tích độ phức tạp và gợi ý tối ưu sau khi nộp bài (Google Gemini SDK kèm bộ điều phối dự phòng và bộ nhớ đệm phía máy chủ).
- **Phân quyền rõ ràng**:
  - **Khách (chưa đăng nhập)**: Đọc toàn bộ lý thuyết và hỏi Thầy giáo AI; phần Thực hành, Bài tập và Code Editor được khóa cho đến khi đăng nhập (bảo vệ cả frontend lẫn HTTP `401` phía backend).
  - **Học Sinh**: Mở khóa toàn bộ thực hành, chấm code, trắc nghiệm, tham gia lớp học và lưu tiến độ cô lập theo từng tài khoản.
  - **Giáo Viên**: Không gian quản lý đa lớp học, giao bài, chấm điểm và xem kho bài giảng.
  - **Owner**: Quản trị tài khoản, phân quyền người dùng và quyền giáo viên đầy đủ.

---

## Cài đặt và Khởi chạy cục bộ

### Yêu cầu
- **Python 3.9+**
- **pip** (trình quản lý gói Python)

### Bước 1: Mở thư mục dự án
```bash
cd Onhsg
```

### Bước 2: Cài đặt thư viện Python
```bash
cd backend
pip install -r requirements.txt
```

### Bước 3: Cấu hình biến môi trường (tùy chọn)
Tạo file `.env` ở thư mục gốc từ `.env.example` và điền:
```env
GEMINI_API_KEY=your_gemini_api_key
GEMINI_MODEL=gemini-3.5-flash-lite
# Tùy chọn: kết nối PostgreSQL nếu không dùng SQLite cục bộ
# DATABASE_URL=postgresql://...
```

### Bước 4: Khởi chạy máy chủ
```bash
cd backend
python -m uvicorn main:app --host 127.0.0.1 --port 8000
```
Hoặc:
```bash
cd backend
python main.py
```

Mở trình duyệt tại **http://127.0.0.1:8000** để sử dụng.

---

## Cấu hình Biến môi trường & Triển khai 24/24

Chi tiết từng bước xem tại [DEPLOY_24_7.md](DEPLOY_24_7.md).

### Các biến môi trường quan trọng trên Cloud
| Biến môi trường | Bắt buộc | Mô tả |
|---|---|---|
| `GEMINI_API_KEY` | Khuyên dùng | API Key Google Gemini (lấy miễn phí tại [Google AI Studio](https://aistudio.google.com/apikey)), lưu bảo mật trên server |
| `DATABASE_URL` | Khuyên dùng trên Cloud | Chuỗi kết nối PostgreSQL (`postgresql://...` từ Neon.tech / Supabase) để lưu bền vững tài khoản, lớp học và bài nộp khi container deploy lại; nếu bỏ trống hệ thống tự dùng SQLite cục bộ |
| `GEMINI_MODEL` | Tùy chọn | Tên model Gemini (mặc định `gemini-3.5-flash-lite`) |

### Triển khai nhanh lên Render.com (Khuyên dùng)
1. Đẩy mã nguồn lên repository GitHub.
2. Đăng nhập [Render.com](https://dashboard.render.com) -> **New +** -> **Blueprint** (đọc tự động [render.yaml](render.yaml)) hoặc **Web Service** chọn môi trường **Docker**.
3. Khai báo `GEMINI_API_KEY` và `DATABASE_URL` trong **Environment Variables**.
4. Nhấn **Apply** — hệ thống build qua [Dockerfile](Dockerfile) và chạy kèm tác vụ giữ thức `/health` mỗi 10 phút.

### Triển khai lên Hugging Face Spaces (Docker)
1. Tạo Space mới tại [Hugging Face Spaces](https://huggingface.co/spaces) với SDK **Docker** (Blank).
2. Vào **Settings** -> **Variables and secrets** -> thêm `GEMINI_API_KEY` (và `DATABASE_URL` nếu cần lưu bền vững).
3. Push mã nguồn lên Space repo; ứng dụng tự build từ [Dockerfile](Dockerfile) và lắng nghe cổng `7860`.

---

## Cấu trúc dự án

```text
Onhsg/
├── backend/
│   ├── main.py              # FastAPI server chính, static mount, /health & keep-alive
│   ├── auth.py              # Đăng ký, đăng nhập JWT, OTP & phân quyền
│   ├── classroom.py         # API quản lý đa lớp học, duyệt HS, giao bài & chấm điểm
│   ├── azota_parser.py      # Bộ bóc tách đề trắc nghiệm từ file Word (.docx) và văn bản
│   ├── judge.py             # Hệ thống chấm code Python cô lập tiến trình (10 test cases)
│   ├── debugger.py          # Trình gỡ lỗi từng dòng kiểu Thonny (sys.settrace + AST)
│   ├── ai_mentor.py         # Tích hợp Google Gemini (Thầy giáo AI & AI Mentor + cache)
│   ├── database.py          # Hỗ trợ kép PostgreSQL (DATABASE_URL) & SQLite (WAL) + auto-migration
│   ├── seed_data.py         # Dữ liệu 8 chặng HSG Python & 24 bài tập kèm bộ sinh test
│   ├── thpt_quiz_data.py    # 100 câu trắc nghiệm 5 chuyên đề Ôn TN THPT Quốc gia
│   └── requirements.txt     # Danh sách thư viện Python
├── frontend/
│   ├── index.html           # Ứng dụng SPA (Trang chủ, Học tập, Tiến trình, Cổng Giáo viên, Quản trị)
│   ├── styles.css           # Hệ thống giao diện nền tảng (Dark Mode)
│   ├── polish.css           # Tinh chỉnh bố cục 2 cột, Cổng Giáo viên toàn trang & responsive
│   └── app.js               # Toàn bộ logic SPA, CodeMirror, phòng thi & quản lý đa lớp
├── Ôn TN THPT QGia/
│   └── ChuyenDe/            # Tài liệu Markdown 5 chuyên đề trọng tâm THPT Quốc gia
├── Dockerfile               # Đóng gói container chạy Render / Hugging Face Spaces
├── render.yaml              # Cấu hình Render Blueprint
├── DEPLOY_24_7.md           # Hướng dẫn triển khai 24/24 chi tiết
└── README.md                # Tài liệu tổng quan dự án
```

---

## Lộ trình nội dung

### 8 chặng HSG Python
| Chặng | Chủ đề | Trọng tâm / Vũ Khí Python |
|---|---|---|
| 1 | Làm quen Python & Nhập xuất chuẩn thi HSG | `map()`, `sys.stdin.readline` |
| 2 | Rẽ nhánh & Toán học thông minh | `min()`, `max()`, `pow(a, b, mod)` |
| 3 | Vòng lặp & Tư duy khử vòng lặp | `sum()`, công thức $O(1)$ |
| 4 | Xử lý Xâu ký tự (String) | `s[::-1]`, `.split()`, `.join()` |
| 5 | Danh sách (List) & Tập hợp (Set/Dict) | `set`, `dict`, `Counter` |
| 6 | Số học trong đề thi HSG | `math.isqrt()`, `math.gcd()`, sàng nguyên tố |
| 7 | Sắp xếp & Tìm kiếm nhị phân | `sorted(key=lambda)`, `bisect` |
| 8 | Prefix Sum, Hai con trỏ & Đệ quy có nhớ | `accumulate`, `@lru_cache` |

### 5 chuyên đề Ôn TN THPT Quốc gia
1. **Chuyên đề 1**: Mạng máy tính và Internet
2. **Chuyên đề 2**: Trí tuệ nhân tạo (AI)
3. **Chuyên đề 3**: Cơ sở dữ liệu và thực hành SQL
4. **Chuyên đề 4**: Lập trình Web HTML/CSS
5. **Chuyên đề 5**: Đạo đức, pháp luật và An toàn bảo mật thông tin

---

## Công nghệ sử dụng

- **Backend**: Python, FastAPI, Uvicorn, SQLite (WAL) / PostgreSQL (`psycopg2`), `python-docx`, JWT & `bcrypt`
- **Frontend**: HTML5, CSS3, Vanilla JavaScript (SPA)
- **Trình soạn thảo & Hiển thị**: CodeMirror 5, Marked.js, KaTeX
- **Trí tuệ nhân tạo**: Google Gemini (`google-genai` SDK)
- **Triển khai**: Docker, Render Blueprint, Hugging Face Spaces

---

## Ghi chú

Dự án phục vụ mục đích giáo dục và nghiên cứu khoa học kỹ thuật — hỗ trợ học sinh tự ôn luyện HSG Python & Tin học THPT Quốc gia.
