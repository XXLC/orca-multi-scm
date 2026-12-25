# Hướng dẫn sử dụng

Ngôn ngữ: [English](../USAGE.md) | **Tiếng Việt** | [Quay lại README](../../README.vi.md)

## 1. Mở panel Multi SCM

Sau khi cài đặt và xác nhận quyền cho plugin, bấm biểu tượng nhánh **Multi SCM** ở thanh hoạt động bên phải của Orca, hoặc chạy lệnh:

```sh
orca plugin open XXLC.multi-scm --panel multi-scm --json
```

Panel được cấu hình giữ trạng thái khi ẩn (`whenHidden: "keep"`), vì vậy khi chuyển sang panel khác rồi quay lại, vị trí cuộn và trạng thái mở rộng vẫn được giữ nguyên.

## 2. Quét kho tự động và ghim kho thủ công

- **Tự động quét**: Khi bạn đang mở một workspace cục bộ trên Orca, Multi SCM tự động quét thư mục gốc và các thư mục con đến độ sâu `scanDepth` (mặc định `3`), nhận diện cả thư mục `.git` thông thường lẫn tệp `.git` của Git worktree và submodule.
- **Thư mục bỏ qua**: Các thư mục khai báo trong `ignoredDirs` (như `node_modules`, `.venv`, `dist`, `build`, `target`, `vendor`, `.orca`) và thư mục ẩn bắt đầu bằng dấu chấm sẽ được bỏ qua để đảm bảo tốc độ quét nhanh.
- **Ghim kho thủ công**: Bấm biểu tượng ghim trên thanh công cụ để thêm đường dẫn của bất kỳ kho Git cục bộ nào (kể cả nằm ngoài workspace hiện tại). Multi SCM tự xác định gốc kho qua `git rev-parse --show-toplevel` và lưu danh sách ghim theo từng workspace. Bấm nút đóng trên tiêu đề thẻ kho đã ghim để bỏ ghim.

## 3. Lọc và điều hướng

- **Ô tìm kiếm**: Lọc trực tiếp các kho theo tên kho, đường dẫn tương đối, tên nhánh hoặc đường dẫn tệp đang thay đổi.
- **Bộ lọc nền tảng**: Chọn nhanh `Tất cả`, `GitLab`, `GitHub` hoặc `Khác`. Kho có đồng thời remote GitLab và GitHub sẽ hiển thị cả hai nhãn và xuất hiện khi lọc theo từng nền tảng tương ứng.
- **Lọc kho có thay đổi**: Ẩn nhanh các kho đang sạch chỉ bằng một lần bấm.
- **Chuyển Danh sách phẳng / Cây thư mục**: Chuyển đổi giữa hiển thị tệp phẳng (tên tệp kèm thư mục cha mờ phía sau) và cây thư mục tự gộp các cấp thư mục đơn.
- **Thao tác toàn cục**: Làm mới tất cả kho (`Làm mới`) hoặc fetch song song tất cả kho (`Fetch tất cả`). Cả hai lệnh cũng có sẵn trong Command Palette của Orca.

## 4. Quản lý thay đổi và xem Diff

Mỗi thẻ kho khi mở rộng có bốn tab: **Thay đổi**, **Nhánh**, **Stash** và **Lịch sử**.

Trong tab **Thay đổi**:

- **Phân nhóm tệp**: Chia rõ thành **Xung đột Merge**, **Đã Stage** và **Thay đổi** (gồm tệp sửa, xóa, đổi tên và tệp mới chưa theo dõi).
- **Thao tác trên từng tệp**:
  - Bấm vào tên tệp để mở **Trình xem Diff** trực tiếp trong panel (hiển thị hai cột số dòng cũ/mới, số dòng thêm/xóa cùng nút Stage/Bỏ Stage và Mở tệp ngay trên tiêu đề).
  - Bấm biểu tượng tệp để mở thẳng trong tab trình soạn thảo của Orca.
  - Bấm `+` để Stage, `-` để Bỏ Stage, hoặc biểu tượng hoàn tác để hủy thay đổi / xóa tệp mới (có thanh xác nhận nội tuyến tránh bấm nhầm).
- **Khung Commit**:
  - Nội dung đang gõ được tự động lưu nháp riêng theo từng kho.
  - Nhấn `Ctrl+Enter` (hoặc `Cmd+Enter` trên macOS) để commit nhanh.
  - Tích chọn **Amend** để sửa commit gần nhất.
  - Nếu chưa stage tệp nào, bấm **Commit** hoặc **Commit & Push** sẽ tự động stage toàn bộ thay đổi rồi commit (giống hành vi của VS Code).
- **Nút đồng bộ remote** trên tiêu đề từng kho: Làm mới, Fetch (`--all --prune`), Pull, Push (tự động gắn `-u <remote> <branch>` nếu nhánh chưa có upstream), Đồng bộ (Pull rồi Push) và Mở trên Web.

## 5. Nhánh, Stash và Lịch sử

- **Tab Nhánh**:
  - Dùng **ô tìm kiếm nhánh** để lọc nhanh nhánh cục bộ và nhánh remote theo tên nhánh, tên remote, mã commit ngắn hoặc tiêu đề commit (nhấn `Esc` để xóa từ khóa).
  - Tạo nhánh mới từ `HEAD` hiện tại, chuyển sang nhánh cục bộ hoặc nhánh remote (tự tạo nhánh cục bộ theo dõi nhánh remote tương ứng) hoặc xóa nhánh cục bộ không còn dùng.
  - Bấm nút tạo Merge Request / Pull Request để mở thẳng trang so sánh nhánh trên GitLab / GitHub / Bitbucket.
- **Tab Stash**: Lưu stash mới (bao gồm cả tệp mới chưa theo dõi) kèm ghi chú tùy chọn, sau đó Pop, Apply hoặc Xóa stash.
- **Tab Lịch sử**: Xem danh sách commit gần nhất với mã ngắn, tác giả, thời gian tương đối và nhãn nhánh/tag. Bấm vào từng commit để xem danh sách tệp thay đổi cùng diff chi tiết, hoặc mở commit trên trình duyệt.

## 6. Gợi ý nội dung commit bằng AI

Multi SCM có thể tự soạn nội dung commit dựa trên diff thực tế bằng CLI agent cài trên máy:

1. Bấm biểu tượng cấu hình AI trên thanh công cụ hoặc biểu tượng bánh răng cạnh nút **Gợi ý AI** trong từng kho để mở hộp thoại **Cấu hình AI gợi ý commit**.
2. Chọn **Agent thực thi**:
   - `auto`: Tự động chọn CLI agent đầu tiên tìm thấy trong `PATH`.
   - `claude` (Claude Code), `codex` (Codex), `agy` (Antigravity), `codewhale` (CodeWhale / DeepSeek), `gemini` (Gemini CLI) hoặc `opencode` (OpenCode).
3. Chọn **Model** từ danh sách gợi ý (riêng `agy` sẽ tự truy vấn `agy models` để nạp danh sách model hiện có trên máy), để trống nếu muốn dùng model mặc định của agent, hoặc nhập trực tiếp tên model tùy chỉnh.
4. Chọn **Ngôn ngữ** (`auto` để theo ngôn ngữ giao diện đang dùng của Orca, hoặc chọn trực tiếp `en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`, `vi`), **Phong cách** (`Conventional Commits`, `Concise single line`, `Detailed multi-line`) và **Hướng dẫn bổ sung** (nếu cần), rồi bấm **Save Settings**.
5. Trong kho đang có thay đổi, bấm **Gợi ý AI**. Plugin ưu tiên đọc diff các tệp đã stage (nếu chưa stage sẽ đọc thay đổi thư mục làm việc), bỏ qua nội dung các tệp lockfile lớn, kèm theo 5 commit gần nhất để khớp phong cách dự án và điền kết quả vào ô commit để bạn rà soát trước khi commit.

## 7. Tạo và Duyệt Merge Request (GitLab) / Pull Request (GitHub)

### Xác thực theo từng Host

Bấm biểu tượng ổ khóa trên thanh đầu trang để mở **Xác thực Host GitLab / GitHub**:

- **Ưu tiên CLI**: Nếu máy đã cài và đăng nhập `glab` (cho GitLab / self-hosted GitLab) hoặc `gh` (cho GitHub), Multi SCM tự động gọi `glab api` / `gh api` mà không cần nhập token riêng.
- **Dự phòng bằng PAT mã hóa**: Khi không có CLI hoặc muốn dùng token riêng, bạn có thể lưu Personal Access Token cho từng host trong kho bí mật mã hóa bởi OS keyring của Orca (`secrets:own`). Token không bao giờ trả về giao diện panel hay ghi vào log.
- **GitLab nội bộ (self-hosted)**: Cho phép ánh xạ tên miền tùy chỉnh (ví dụ `git.example.org`), ghi đè API Base URL, trỏ tệp Root CA PEM nội bộ hoặc bật chấp nhận chứng chỉ tự ký cô lập riêng cho đúng host đó.

### Danh sách, Bộ lọc và Tạo MR / PR

- Mở tab **MRs** / **PRs** trên thẻ kho GitLab hoặc GitHub (nếu kho có cả `upstream` và `origin`, có thể chọn remote mục tiêu ngay đầu tab).
- Lọc theo trạng thái/phạm vi (`Đang mở`, `Chờ tôi duyệt`, `Giao cho tôi`, `Tôi tạo`, `Đã merge`), ô tìm kiếm, **Người được giao (Assignee)** và **Milestone**, hoặc bấm chip **Cần duyệt** trên thanh đầu trang để lọc nhanh toàn bộ workspace.
- Bấm **+ Tạo MR** / **+ Tạo PR** để chọn nhánh nguồn/đích, tự động push commit chưa đẩy, nạp mẫu `.gitlab/merge_request_templates/` hoặc `.github/pull_request_template.md`, chạy **AI soạn tiêu đề & mô tả**, và chọn người duyệt, người phụ trách, milestone, nhãn, Draft, Squash và xóa nhánh nguồn.

### Duyệt, Bình luận, Checkout và Merge

- Bấm vào một MR/PR (hoặc huy hiệu MR ngay cạnh tên nhánh trên thẻ kho) để mở **Review Overlay**.
- **Tổng quan**: Đọc mô tả, xem trạng thái phê duyệt và CI, chạy **AI Review diff** (bấm **Điền bình luận** trên từng phát hiện để nhảy tới đúng tệp/dòng và điền sẵn nháp bình luận để bạn tự duyệt trước khi gửi), gửi/trả lời/đánh dấu đã xử lý thảo luận, hoặc bấm **Chép ngữ cảnh sửa** để chép nhanh đường dẫn, đoạn diff và nội dung góp ý dán vào agent trong Orca.
- **Tệp**: Chuyển tệp bằng thanh chọn gọn phía trên và nút `<` / `>`, bật/tắt **Xuống dòng**, mở tệp trong Orca Editor và bấm `+` ở đầu dòng diff để bình luận inline.
- **Checkout**: Bấm **Checkout** để fetch và chuyển sang nhánh của MR/PR kiểm thử cục bộ (hỗ trợ cả PR/MR từ fork qua virtual ref, phát hiện xung đột worktree và đề nghị Stash tạm nếu thư mục đang có thay đổi chưa commit).
- **Hành động duyệt**: Hỗ trợ **Mở trên Web**, **Duyệt (Approve)** / **Hủy duyệt**, **Yêu cầu sửa** và **Merge** (có thanh xác nhận chọn chiến lược merge và chốt chặn kiểm tra SHA đầu nhánh chống ghi đè khi có commit mới).
