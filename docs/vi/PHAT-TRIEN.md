# Phát triển và Kiến trúc

Ngôn ngữ: [English](../DEVELOPMENT.md) | **Tiếng Việt** | [Quay lại README](../../README.vi.md)

## Tổng quan kiến trúc

Multi SCM sử dụng kiến trúc `trusted-worker` kết hợp panel `html` cách ly của Orca và không cần bước biên dịch thủ công (Orca tự dịch các tệp TypeScript của worker khi nạp).

```mermaid
flowchart LR
    Panel["Panel HTML (src/panel/app.js)"] -->|"orca.plugin.request"| Worker["Node Worker (src/worker.ts)"]
    Worker -->|"orca.panels.post"| Panel
    Worker --> Git["Lớp xử lý Git (src/git.ts)"]
    Worker --> AI["Mô-đun AI Commit (src/commit-ai.ts)"]
    Worker --> Host["Orca Host API (workspace, editor, storage, settings, statusBar)"]
    Git -->|"spawn git"| Disk["Các kho Git cục bộ"]
    AI -->|"spawn CLI"| Agents["Các CLI Agent đã cài (claude, codex, agy, codewhale, gemini, opencode)"]
```

## Cấu trúc mã nguồn

```text
orca-multi-scm/
  orca-plugin.json         # Manifest định dạng 2 (panel, worker, lệnh, sự kiện, thanh trạng thái, cài đặt)
  assets/icon.png          # Biểu tượng plugin 256x256
  src/
    protocol.ts            # Khai báo kiểu dùng chung cho RPC và sự kiện panel
    git.ts                 # Quét đa kho, phân tích remote/provider, porcelain v2, diff, nhánh, stash, lịch sử
    commit-ai.ts           # Phát hiện agent, đọc danh sách model agy, tạo prompt, làm sạch đầu ra, chạy CLI
    worker.ts              # Điểm khởi chạy activate(orca), bọc phản hồi JSON chuẩn, cập nhật thanh trạng thái
    panel/
      index.html           # Bố cục panel và các hộp thoại (Ghim kho, Cấu hình AI, Xem Diff)
      styles.css           # Giao diện ăn theo biến CSS --orca-* của theme sáng/tối
      tree.js              # Các hàm trợ giúp thuần (dựng cây thư mục gộp, lọc kho/nhánh, SVG icon)
      app.js               # Mã xử lý tương tác của panel
    git.test.ts            # Kiểm thử đơn vị và tích hợp kho Git thật cho git.ts và tree.js
    commit-ai.test.ts      # Kiểm thử cho commit-ai.ts và getCommitDiffContext
    worker.test.ts         # Kiểm thử worker RPC, JSON chuẩn và Orca mockHost
```

## Quy trình phát triển cục bộ

Sinh hoặc cập nhật tệp định nghĩa kiểu của Orca (lưu tại `.orca/types/`, đã bỏ qua trong `.gitignore`):

```sh
orca plugin types . --json
```

Kiểm tra cú pháp, manifest, kiểm thử tự động và kiểm tra tĩnh:

```sh
node --check src/panel/tree.js
node --check src/panel/app.js
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

Chạy ở chế độ phát triển trực tiếp (tự nạp lại khi lưu và xuất log theo thời gian thực):

```sh
orca plugin dev watch . --json
```

Kiểm tra quyền yêu cầu và mã băm nội dung trước khi cài đặt:

```sh
orca plugin inspect . --json
```

## Phát hành lên Orca Community Marketplace

Danh mục cộng đồng `stablyai/orca-community-plugins` tự động lập chỉ mục các kho GitHub công khai có gắn topic `orca-plugin` và thẻ phiên bản ngữ nghĩa (`vX.Y.Z`). Mỗi thẻ phiên bản sau khi được lập chỉ mục là bất biến (bản ghi đầu tiên được giữ cố định).

1. Tăng trường `"version"` trong `orca-plugin.json`.
2. Chạy `orca plugin validate . --json`, `orca plugin test . --json` và `orca plugin check . --json`.
3. Commit và đẩy lên nhánh `main`:
   ```sh
   git add -A
   git commit -m "chore(release): chuẩn bị phát hành vX.Y.Z"
   git push origin main
   ```
4. Tạo và đẩy thẻ phát hành:
   ```sh
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```
5. Kiểm tra bản ghi phát hành và trạng thái lập chỉ mục:
   ```sh
   orca plugin release-entry . --json
   ```
   Theo dõi trạng thái tại `https://www.onorca.dev/plugins/XXLC/orca-multi-scm`.
