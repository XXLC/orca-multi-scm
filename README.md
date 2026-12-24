# Multi SCM for Orca

Extension quản lý mã nguồn đa kho Git (GitLab, self-hosted GitLab, GitHub, Bitbucket, Azure DevOps, Git) theo phong cách Source Control của VS Code dành cho Orca.

Phù hợp cho các workspace/project dạng thư mục chứa đồng thời nhiều kho Git con mà thanh Source Control mặc định của Orca chỉ xử lý một kho duy nhất.

## Tính năng chính

- Tự động quét nhiều kho Git trong workspace hiện tại (hỗ trợ cấu hình độ sâu quét và danh sách thư mục bỏ qua trong Cài đặt plugin).
- Ghim thêm thủ công các kho Git nằm ngoài thư mục quét mặc định.
- Nhận diện nền tảng remote (GitLab, GitLab nội bộ, GitHub, Bitbucket, Azure DevOps, Git), hỗ trợ nhiều remote trên cùng một kho và mở nhanh kho, commit hoặc trang tạo Merge Request / Pull Request trên trình duyệt.
- Thao tác đầy đủ theo từng kho:
  - Stage, Unstage từng tệp hoặc tất cả, Hoàn tác (Discard) có xác nhận nội tuyến.
  - Commit (hỗ trợ `Ctrl+Enter`, tự lưu nháp nội dung commit theo kho, chế độ Amend), Commit & Push, Pull, Push (tự động đặt upstream khi chưa có), Fetch, Sync.
  - Gợi ý nội dung commit bằng AI ngay trong khung nhập commit: cho phép cấu hình chọn Agent (`auto`, `claude`, `codex`, `agy`, `codewhale`, `gemini`, `opencode`), chọn hoặc nhập Model tùy ý, chọn ngôn ngữ (Tiếng Việt / English), phong cách (Conventional Commits / Ngắn gọn / Chi tiết) và hướng dẫn bổ sung.
  - Xem Diff trực tiếp trong panel (hiển thị số dòng cũ/mới, tô màu dòng thêm/xóa) và mở tệp trực tiếp trong Orca Editor.
  - Quản lý nhánh (chuyển nhánh cục bộ/remote, tạo nhánh mới, xóa nhánh), quản lý Stash (lưu, Pop, Apply, xóa), xem lịch sử commit và chi tiết thay đổi của từng commit.
- Chuyển đổi chế độ Danh sách phẳng và Cây thư mục, bộ lọc theo nền tảng (GitLab / GitHub / Khác), lọc kho có thay đổi và tìm kiếm nhanh theo tên kho, nhánh hoặc tệp.
- Thanh trạng thái (Status Bar) hiển thị tổng số kho và số tệp thay đổi.

## Cài đặt trên Orca

### Qua Orca Community Marketplace

1. Mở **Settings -> Plugins -> Add marketplace** và thêm `https://github.com/stablyai/orca-community-plugins.git` (nhánh `main`).
2. Tìm **Multi SCM** (`XXLC.multi-scm`) và cài đặt.

### Hoặc cài trực tiếp từ GitHub qua Orca CLI

```sh
orca plugin install XXLC/orca-multi-scm@v1.0.0 --json
```

Orca sẽ hiển thị danh sách quyền cần xác nhận kèm mã `--approve <fingerprint>`. Kiểm tra quyền rồi chạy lại lệnh kèm mã đó để kích hoạt.

## Phát triển và kiểm thử

```sh
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

## Giấy phép

MIT License. Xem chi tiết tại tệp `LICENSE`.
