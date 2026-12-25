# Multi SCM cho Orca

Ngôn ngữ: [English](README.md) | **Tiếng Việt**

Panel quản lý mã nguồn đa kho Git theo phong cách Source Control của VS Code dành cho Orca. Plugin giúp bạn quản lý đồng thời nhiều kho GitLab (bao gồm cả GitLab nội bộ / self-hosted), GitHub, Bitbucket, Azure DevOps và kho Git thông thường ngay trong một workspace dạng thư mục hoặc một project trên Orca.

## Lý do cần Multi SCM

Thanh Source Control mặc định của Orca chỉ phục vụ một kho Git duy nhất cho mỗi workspace. Khi bạn mở một thư mục cha chứa nhiều dịch vụ, thư viện hoặc hỗn hợp kho GitLab và GitHub, Multi SCM tự động quét toàn bộ các kho Git bên trong (và cho phép ghim thêm kho bên ngoài) để bạn xem thay đổi, stage, xem diff, commit, quản lý nhánh, stash, đồng bộ remote và gợi ý nội dung commit bằng AI ngay trên một panel thanh bên phải.

## Tính năng chính

- **Tự động quét và ghim kho đa dạng**: Tự động quét thư mục con trong workspace cục bộ hiện tại (cấu hình được độ sâu quét và danh sách thư mục bỏ qua), đồng thời cho phép ghim thêm thủ công bất kỳ kho Git nào trên máy.
- **Nhận diện đa nền tảng**: Tự động nhận diện GitLab (kể cả máy chủ GitLab nội bộ), GitHub, Bitbucket, Azure DevOps và Git thường; hỗ trợ nhiều remote trên cùng một kho và cung cấp nút mở nhanh kho, commit hoặc trang tạo Merge Request / Pull Request trên trình duyệt.
- **Quy trình Git đầy đủ theo từng kho**:
  - Hiển thị Xung đột Merge, Đã Stage, Thay đổi và Tệp chưa theo dõi theo chế độ **Danh sách phẳng** hoặc **Cây thư mục gộp gọn**.
  - Stage, Unstage (từng tệp hoặc tất cả), Hoàn tác thay đổi hoặc xóa tệp mới kèm thanh xác nhận nội tuyến.
  - Commit (`Ctrl+Enter`, tự lưu nháp theo từng kho, chế độ `Amend`), Commit và Push, Pull, Push (tự động thiết lập upstream nếu chưa có), Fetch, Fetch tất cả và Đồng bộ (Sync).
  - Trình xem **Diff thống nhất** tích hợp sẵn (hiển thị hai cột số dòng cũ/mới, tô màu thêm/xóa, bảo vệ tệp nhị phân và diff quá lớn) kèm nút **Mở tệp trong Orca Editor**.
  - Tab **Nhánh** có ô tìm kiếm nhánh theo thời gian thực (lọc theo tên nhánh, remote, mã commit hoặc tiêu đề commit), chuyển nhánh cục bộ/remote, tạo nhánh mới và xóa nhánh cục bộ.
  - Tab **Stash** cho phép lưu, Pop, Apply và xóa stash.
  - Tab **Lịch sử** xem danh sách commit gần đây, xem chi tiết tệp thay đổi và diff của từng commit, hoặc mở commit trên trình duyệt.
  - Tab **MRs / PRs** (GitLab, GitLab self-hosted và GitHub): lọc theo trạng thái, phạm vi, từ khóa, Assignee và Milestone; hiển thị huy hiệu MR/PR của nhánh hiện tại ngay trên thẻ kho; chip **Cần duyệt** gom truy vấn theo từng host; tạo MR/PR với tự nạp template cục bộ, tự động push commit chưa đẩy và **AI soạn tiêu đề & mô tả**; duyệt MR/PR trong overlay tối ưu khung hẹp có thanh chọn tệp, bật/tắt xuống dòng, bình luận inline theo dòng, Resolve/Reopen, **AI Review diff** kèm nút Điền bình luận, **Chép ngữ cảnh sửa**, **Checkout nhánh MR/PR** (an toàn đa worktree và cross-fork), **Mở trên trình duyệt**, Approve/Hủy duyệt, Yêu cầu sửa và Merge có kiểm tra SHA đầu nhánh (`merge`/`squash`/`rebase`).
- **Xác thực GitLab / GitHub theo từng host**: ưu tiên dùng `glab` / `gh` CLI sẵn có (`glab api` / `gh api`), dự phòng bằng Personal Access Token theo từng host lưu mã hóa qua OS keyring của Orca (`secrets:own`), ánh xạ tên miền nội bộ, hỗ trợ tệp Root CA PEM và cô lập tùy chọn TLS riêng từng host.
- **Gợi ý nội dung commit bằng AI**: Sinh nội dung commit trực tiếp từ diff đã stage (hoặc thay đổi thư mục làm việc) bằng CLI agent tùy chọn (`auto`, `claude`, `codex`, `agy`, `codewhale`, `gemini`, `opencode`), model và mức reasoning effort nạp động từ Orca và từng provider, hỗ trợ cấu hình ngôn ngữ (`auto` tự theo ngôn ngữ giao diện Orca, đủ 11 ngôn ngữ tích hợp của Orca và Tiếng Việt), phong cách (`conventional`, `concise`, `detailed`) và hướng dẫn bổ sung.
- **Tự động đồng bộ ngôn ngữ theo Orca và cho phép tùy chọn riêng**: Cả ngôn ngữ hiển thị của panel (`uiLanguage`) lẫn ngôn ngữ nội dung commit AI (`commitLanguage`) mặc định tự động theo ngôn ngữ giao diện Orca trên đủ 11 ngôn ngữ tích hợp (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) kèm Tiếng Việt (`vi`), đồng thời cho phép bạn chọn lại từng mục độc lập bất kỳ lúc nào.
- **Lọc kho và thanh trạng thái**: Lọc theo nền tảng (`Tất cả`, `GitLab`, `GitHub`, `Khác`), bật/tắt chế độ chỉ hiện kho có thay đổi, tìm nhanh theo tên kho/nhánh/tệp và theo dõi tổng số thay đổi trên thanh trạng thái của Orca.

## Cài đặt

### Cách 1: Qua Orca Community Marketplace

1. Mở **Settings -> Plugins -> Add marketplace** trên Orca.
2. Thêm địa chỉ `https://github.com/stablyai/orca-community-plugins.git` (nhánh `main`).
3. Tìm **Multi SCM** (`XXLC.multi-scm`) và tiến hành cài đặt.

### Cách 2: Cài trực tiếp qua Orca CLI

```sh
orca plugin install XXLC/orca-multi-scm@v1.5.0 --json
```

Orca sẽ liệt kê đầy đủ mức thực thi, các quyền yêu cầu và lệnh kèm `--approve <fingerprint>`. Kiểm tra kỹ quyền rồi chạy lại lệnh kèm cờ `--approve` để kích hoạt plugin.

## Tổng quan quyền truy cập

Multi SCM sử dụng hồ sơ thực thi `trusted-worker` để gọi lệnh `git` cục bộ, `gh`/`glab` CLI (nếu cài) và CLI agent khi bạn dùng tính năng AI. Plugin yêu cầu 5 quyền:

- `workspace:read`: Đọc đường dẫn workspace hiện tại và lắng nghe sự kiện chuyển workspace.
- `workspace:write`: Mở tệp thay đổi trực tiếp trong trình soạn thảo của Orca (`editor.open`) và mở worktree có sẵn khi checkout nhánh MR (`workspace.open`).
- `storage:own`: Lưu danh sách kho ghim thủ công, trạng thái thu gọn thẻ kho, cấu hình host không bí mật và bản nháp commit/MR.
- `settings:own`: Đọc và lưu cấu hình riêng của plugin.
- `secrets:own`: Lưu mã hóa Personal Access Token theo từng host GitLab/GitHub qua OS keyring (không trả về giao diện và không ghi log).

Xem chi tiết tại [Cấu hình và Quyền truy cập](docs/vi/CAU-HINH.md).

## Tài liệu

| Chủ đề | English | Tiếng Việt |
| --- | --- | --- |
| Hướng dẫn sử dụng | [docs/USAGE.md](docs/USAGE.md) | [docs/vi/HUONG-DAN-SU-DUNG.md](docs/vi/HUONG-DAN-SU-DUNG.md) |
| Cấu hình và Quyền truy cập | [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | [docs/vi/CAU-HINH.md](docs/vi/CAU-HINH.md) |
| Phát triển và Kiến trúc | [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | [docs/vi/PHAT-TRIEN.md](docs/vi/PHAT-TRIEN.md) |

## Yêu cầu hệ thống

- Orca `>= 1.4.291`
- Đã cài `git` trong biến môi trường `PATH`
- Tùy chọn: cài sẵn ít nhất một CLI agent được hỗ trợ trong `PATH` (`claude`, `codex`, `agy`, `codewhale`, `gemini`, `opencode`) nếu muốn dùng tính năng gợi ý nội dung commit bằng AI

## Giấy phép

Giấy phép MIT. Xem chi tiết tại tệp [LICENSE](LICENSE).
