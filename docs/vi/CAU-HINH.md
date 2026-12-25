# Cấu hình và Quyền truy cập

Ngôn ngữ: [English](../CONFIGURATION.md) | **Tiếng Việt** | [Quay lại README](../../README.vi.md)

## Danh sách cài đặt của plugin

Toàn bộ cài đặt nằm trong mục **Settings -> Plugins -> Multi SCM** của Orca và được đồng bộ hai chiều với hộp thoại cấu hình AI ngay trên panel.

| Khóa cài đặt | Kiểu dữ liệu | Mặc định | Mô tả |
| --- | --- | --- | --- |
| `scanDepth` | số nguyên (`0..6`) | `3` | Độ sâu thư mục con tối đa khi tự động tìm kho Git trong workspace hiện tại. |
| `ignoredDirs` | chuỗi | `node_modules,.git,.venv,venv,dist,build,out,target,vendor,__pycache__,.next,.nuxt,.orca,backup` | Danh sách tên thư mục bỏ qua khi quét (phân cách bằng dấu phẩy). |
| `autoRefreshSeconds` | số nguyên (`0..300`) | `0` | Chu kỳ tự động làm mới trạng thái Git theo giây (`0` là tắt). |
| `showCleanRepos` | đúng/sai | `true` | Có hiển thị các kho Git chưa có thay đổi trong danh sách hay không. |
| `defaultViewMode` | lựa chọn (`list`, `tree`) | `list` | Chế độ hiển thị tệp thay đổi mặc định (danh sách phẳng hoặc cây thư mục). |
| `uiLanguage` | lựa chọn (`auto`, `en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`, `vi`) | `auto` | Ngôn ngữ hiển thị của panel Multi SCM. Mặc định tự động theo ngôn ngữ giao diện Orca (`auto`), hoặc tự chọn ngôn ngữ bất kỳ. |
| `commitAgent` | lựa chọn (`auto`, `claude`, `codex`, `agy`, `codewhale`, `gemini`, `opencode`) | `auto` | CLI agent dùng để gợi ý nội dung commit. |
| `commitModel` | chuỗi | `""` | Tên model truyền cho agent; để trống để dùng model mặc định của agent. |
| `commitEffort` | chuỗi | `""` | Mức suy luận (reasoning effort) tự động nạp động từ danh mục Orca và từng provider cài trên máy (`claude --effort`, `codex -c model_reasoning_effort=...`, `agy --effort`, `opencode --variant`). Chấp nhận mọi mã effort hợp lệ của Orca (`/^[a-z][a-z0-9-]{0,31}$/`); để trống để dùng mặc định. |
| `commitLanguage` | lựa chọn (`auto`, `en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`, `vi`) | `auto` | Ngôn ngữ đầu ra của nội dung commit do AI tạo. Mặc định tự động theo ngôn ngữ giao diện Orca (`auto`), hoặc tự chọn độc lập. |
| `commitStyle` | lựa chọn (`conventional`, `concise`, `detailed`) | `conventional` | Định dạng nội dung commit (Conventional Commits, ngắn gọn một dòng hoặc tiêu đề kèm gạch đầu dòng). |
| `commitExtraPrompt` | chuỗi (tối đa 1000 ký tự) | `""` | Hướng dẫn bổ sung gửi kèm cho AI (ví dụ quy ước đặt tiêu đề commit của nhóm). |

## Lệnh và Thanh trạng thái

- `multi-scm.refresh`: Quét lại và cập nhật trạng thái Git cho toàn bộ kho trong workspace hiện tại, đồng thời cập nhật thanh trạng thái.
- `multi-scm.fetchAll`: Chạy `git fetch --all --prune` trên tất cả các kho đã phát hiện và đã ghim (tối đa 4 kho chạy song song).
- Mục thanh trạng thái `multi-scm-status`: Hiển thị số lượng kho và tổng số tệp thay đổi hoặc xung đột. Nhấp vào để chạy `multi-scm.refresh`.

## Hồ sơ thực thi và Quyền truy cập

Multi SCM khai báo `"execution": "trusted-worker"` trong `orca-plugin.json` vì cần tiến trình Node.js để quét thư mục cục bộ và gọi lệnh `git` cùng CLI agent.

| Quyền (Capability) | Mục đích sử dụng |
| --- | --- |
| `workspace:read` | Đọc ngữ cảnh workspace hiện tại, danh sách workspace và lắng nghe sự kiện `workspace.changed`, `workspace.created`, `workspace.removed`. |
| `workspace:write` | Mở tệp thay đổi trực tiếp trong trình soạn thảo của Orca qua `editor.open` và mở worktree sẵn có qua `workspace.open` khi nhánh MR đang mở ở worktree khác. |
| `storage:own` | Lưu danh sách đường dẫn kho ghim thủ công, trạng thái thu gọn thẻ kho, cấu hình host không bí mật, tùy chọn hiển thị và nháp commit/MR trong bộ nhớ riêng của plugin. |
| `settings:own` | Đọc và cập nhật các mục cài đặt riêng của plugin nêu trên. |
| `secrets:own` | Lưu mã hóa Personal Access Token theo từng host GitLab/GitHub qua OS keyring (`orca.secrets`). Token không bao giờ trả về giao diện panel hay ghi log. |

## Lưu ý bảo mật

- **Chống chèn lệnh shell**: Mọi lệnh `git`, `gh`, `glab` đều gọi qua `child_process.spawn` với `shell: false` và mảng tham số tường minh. Nội dung commit và thân JSON gửi API đều truyền qua `stdin`.
- **Cô lập TLS theo từng host**: Chứng chỉ tự ký hoặc tệp Root CA PEM nội bộ của GitLab self-hosted chỉ gắn vào `https.Agent` riêng của đúng host đó; không bao giờ thay đổi biến `NODE_TLS_REJECT_UNAUTHORIZED` toàn cục.
- **Gọi CLI agent an toàn**: Các agent chạy ở chế độ không tương tác, tắt công cụ hoặc chỉ đọc (`claude --tools "" --no-session-persistence`, `codex exec --ephemeral --sandbox read-only`, `agy --disable-slash-commands`, `codewhale exec` không bật `--auto`). Tên model được kiểm tra theo biểu thức `/^[a-zA-Z0-9._:@/-]{1,120}$/`.
- **Bảo vệ thông tin xác thực**: Thông tin đăng nhập nhúng trong URL remote HTTP/HTTPS được lược bỏ trước khi hiển thị hoặc tạo liên kết web; token và header xác thực được lọc sạch khỏi mọi thông báo lỗi và log; biến `GIT_TERMINAL_PROMPT=0`, `GH_PROMPT_DISABLED=1`, `GLAB_NO_PROMPT=1` tránh treo tiến trình.
- **Cách ly panel**: Giao diện HTML chạy trong khung cách ly của Orca, chỉ trao đổi với worker của chính plugin qua `orca.plugin.request` và `orca.plugin.on`. Liên kết web ngoài chỉ mở qua `orca.shell.openExternal` khi người dùng bấm trực tiếp.
