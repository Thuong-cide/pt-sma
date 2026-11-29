# PT SMA — quy trình bản thường & bản release (chống bypass)

## Nguyên tắc (đã chốt với chủ studio, 2026-11-15)

- **Code gốc trong thư mục này luôn sạch, dễ đọc** — đây là nguồn duy nhất
  để nâng cấp và cập nhật về sau. Không bao giờ làm rối (obfuscate) trực
  tiếp trên nguồn này.
- **Phần chống bypass chỉ áp dụng khi xuất bản release** để cài cho các
  máy khác, qua `tools/release-build.js`. Bản thường (cho máy của chủ
  studio) build như cũ, không hardening.

## Hai loại bản

| | Bản thường (`dist/`) | Bản release (`dist-release/`) |
|---|---|---|
| Dành cho | Máy của chủ studio | Cài cho máy khác |
| Code | Nguyên bản | Đã làm rối trên bản sao tạm |
| Electron fuses | Mặc định | Mac: đã khoá (tắt run-as-node, NODE_OPTIONS, --inspect; bật kiểm tra toàn vẹn asar + chỉ chạy từ asar). **Windows: KHÔNG lật fuses** — đã kiểm chứng 15/11/2026 trên máy Windows thật: exe bị lật fuses không mở được (qua SmartScreen rồi im lặng), cùng bản đó không lật thì mở bình thường. Bản release Windows dựa vào làm rối code + cấp phép + thư viện mã hoá. |
| Cấp phép (Sheet) | Có, giống hệt | Có, giống hệt |

## Lệnh build release

```
node tools/release-build.js arm64   # Mac Apple Silicon
node tools/release-build.js x64     # Mac Intel
node tools/release-build.js win     # Windows
```

Script tự: sao chép nguồn sang `../ptsma-release-stage/` → làm rối
các file JS của app → đóng gói electron-builder (dir) → lật fuses
trên binary → nén 7z vào `dist-release/`. Thư mục stage được tạo lại
từ đầu mỗi lần chạy, xoá không ảnh hưởng gì. Công cụ release
(javascript-obfuscator, @electron/fuses, electron-builder) nằm ở
prefix riêng `../ptsma-release-tools/` và được gọi bằng đường dẫn
tuyệt đối — KHÔNG cài vào trong stage: package.json của app không
khai electron/electron-builder (bản thường chạy qua npx) nên npm
install trong stage sẽ prune chúng khỏi cây node_modules đã sao chép
(lỗi đã gặp 15/11/2026 khi build 1.9.0).

## Cấp phép (hướng A)

- ID của Sheet danh sách máy được gắn **mã hoá AES-256-GCM** vào
  `src/license.js` bằng `node tools/set-sheet.js <link Sheet>` (khoá
  nằm rải thành các mảnh hex trong cùng file, app tự giải mã khi
  chạy) — ID không xuất hiện dạng chữ thường ở bất cứ đâu trong gói
  cài đặt. Chưa gắn = chế độ chủ sở hữu, không khoá máy nào. Gắn ID
  mới thì build lại; sửa danh sách máy trên Sheet thì **không** cần
  build lại.
- Sheet: tab đầu tiên, hàng 1 là `Mã máy | Tên máy | Trạng thái |
  Hạn dùng | Ghi chú`, chia sẻ "Bất kỳ ai có liên kết đều xem được".
- Máy bị thu hồi/hết hạn → app chuyển chế độ chỉ xem: vẫn mở và lưu
  project, chỉ chặn xuất JPG/PDF và xuất bìa riêng. Mất mạng thì có ân
  hạn theo lần kiểm tra gần nhất (mặc định 10 ngày); máy mới chưa có
  trong Sheet được dùng thử 7 ngày kể từ lần chạy đầu.
