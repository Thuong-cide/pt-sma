# PT SMA — App dàn trang album của studio

Bản 1.0.0: trình chỉnh sửa đầy đủ theo đặc tả — tạo/mở/lưu project, thêm ảnh
với nhận diện hướng tự động, kéo thả dàn trang, **Auto Design** dàn cả album
tự động, template (có sẵn + tự lưu + nhập từ PSD), xuất JPG/PDF 300 dpi.
Chạy hoàn toàn offline; không có máy chủ cấp quyền xuất.

**Auto Design:** chọn thư mục ảnh của job rồi bấm **Auto Design** — app giữ
nguyên thứ tự ảnh trong thư mục, tự chia ảnh thành các spread, chọn layout
và ghép từng ảnh vào khung theo hướng trước, tỉ lệ gần nhất sau (cắt ít
nhất). Có thể chỉ định số spread hoặc để app tự tính; kết quả dàn xong vẫn
chỉnh tay được từng spread và hoàn tác được. Kiểm chứng trên dữ liệu tổng
hợp: album ảnh chạy dọc/ngang theo cụm đạt cắt trung bình 4–6%, album xen
kẽ khoảng 15%.

## Luồng làm việc chính

1. **Mới** — tạo album (khổ 30×30, 25×35 hoặc tuỳ chỉnh) hoặc **Mở…** một
   project `.ptsma.json` / `.snaplyalbum` cũ.
2. Panel **Ảnh** → **Chọn thư mục ảnh…** (ví dụ thư mục `JPEG` của job trên ổ
   mạng). Ảnh được gắn huy hiệu Ngang/Dọc/Vuông.
3. Kéo ảnh thả vào trang (thả lên khung có sẵn = gán/đổi ảnh; thả ra khoảng
   trống = tạo khung mới), hoặc bấm vào ảnh để đưa vào spread.
4. Chỉnh khung: kéo di chuyển, kéo góc đổi cỡ/xoay; chọn khung ảnh rồi lăn
   chuột để zoom ảnh trong khung, **Alt + kéo** để pan. Panel phải sửa số
   liệu chính xác (cm, độ, %), nội dung chữ, và cảnh báo khi ảnh lệch hướng
   khung (kèm % bị cắt).
5. **Template**: áp layout lưới có sẵn, lưu layout đang dàn thành template,
   hoặc **Nhập PSD** — file PSD có
   layer ảnh đặt tên `PHOTO_1`, `PHOTO_2`… sẽ thành template: các layer đó
   thành khung ảnh chờ gán (giữ mask hình dạng), mọi layer còn lại thành các
   tấm plate trang trí đúng thứ tự chồng lớp; layer chữ tên `CHU_...` thành
   ô chữ sửa được.
6. **Lưu** project (`.ptsma.json`). **Xuất bản…**: JPG từng spread hoặc PDF
   gộp, 300 dpi; bleed 0,3 cm tắt mặc định, bật tay khi nhà in yêu cầu.
7. Phím tắt: Ctrl/Cmd+Z hoàn tác, Ctrl/Cmd+S lưu, Delete xoá layer, phím mũi
   tên dịch layer (Shift = bước lớn).

Giới hạn đã biết:
- Layer họa tiết thuộc pack mã hóa của Snaply (element/typo) không đọc được
  khi nhập project `.snaplyalbum`; app liệt kê rõ số lượng.
- Nhập PSD: blend mode và hiệu ứng layer style của Photoshop (bóng đổ,
  viền…) không được tái tạo — chỉ hình dạng/mask/clipping cơ bản; khe ảnh
  và các plate thường khớp tốt.
- Chữ xuất file dùng font hệ thống theo tên font khai báo, kèm font dự phòng;
  bản thương mại hoá font đóng gói sẽ làm sau.

## Đóng gói

```
npm run dist:mac   # zip cho Mac (theo kiến trúc máy build)
```

App chưa ký số: lần đầu mở trên macOS, nhấp phải vào app → **Open**.
Đóng gói từ máy Linux cần cài thêm các gói `@img/sharp-<nền tảng đích>` vào
`node_modules` và loại gói sharp của nền tảng khác khỏi từng bản build.

## Kiểm chứng (headless)

```
node tools/convert-cli.js <file.snaplyalbum> <out.ptsma.json>
node tools/export-cli.js <project.ptsma.json> <thư-mục-ảnh> <thư-mục-xuất>
node tools/pdf-cli.js <project.ptsma.json> <thư-mục-ảnh> out.pdf [bleedCm]
node tools/psd-cli.js <file.psd> <thư-mục-template> [TênLayerCũ=PHOTO_1]
```

Kết quả kiểm chứng 14/11/2026:
- JPG: bộ kiểm chứng 10 spread khớp bản tham chiếu (sai lệch trung bình 0,10–0,34/255).
- PDF: 10 trang đúng 1700,79 × 850,39 pt (60×30 cm); bản có bleed 0,3 cm
  đúng 1717,80 × 867,40 pt.
- PSD: mẫu TN-panel-bia147 với `Layer 2 copy` → `PHOTO_1` cho khe ảnh đúng
  bbox 558,698–1902,2588; bản dựng ghép thử (plate + ảnh mới trong khe)
  khớp bản POC đã duyệt với sai lệch trung bình 0,09/255. Quy tắc kèm theo:
  layer nào bị clip vào một khe `PHOTO_` được coi là thuộc ảnh mẫu và bị
  thay cùng khe (đây là cách các file thiết kế thường dựng: ảnh mẫu clip
  vào matte).

## Tương tác nhanh (bản 1.1.0)
- **Đổi mẫu cho spread hiện tại:** khi không chọn layer nào, dùng phím ◀ ▶
  (hoặc nút "◀ Mẫu / Mẫu ▶") để lướt qua các mẫu có cùng số khung ảnh —
  ảnh của spread được giữ nguyên, chỉ thay bố cục (giống SmartAlbums).
  Phím ▲ ▼ chuyển spread. Khi đang chọn layer, phím mũi tên nudge như cũ.
- **Hoán đổi 2 ảnh:** kéo một ảnh thả chồng lên khung của ảnh khác — hai
  ảnh đổi chỗ cho nhau, khung đứng yên.
- **Dàn ngẫu nhiên:** phím R (hoặc nút 🎲) sinh bố cục ngẫu nhiên không
  chồng lấp cho các ảnh trên spread, bấm tiếp để thử kiểu khác.
- **Danh sách spread có thumbnail** xem trước nội dung từng spread.
- **Cắt ảnh trực tiếp:** chọn một ảnh để thấy đường nét đứt màu hổ phách
  là phần ảnh gốc tràn ra ngoài khung; **nhấp đúp** vào ảnh để vào chế độ
  cắt — phần ảnh ngoài khung hiện mờ, kéo trực tiếp để dời vị trí cắt,
  lăn chuột để zoom, Esc để thoát. Alt+kéo vẫn dời nhanh như trước.
- **Chọn layer thông minh:** plate nền phủ gần hết spread không còn chắn
  cú nhấp vào ảnh/chữ nằm trên nó.
- **Kéo mượt:** khi kéo khung, dời ảnh trong khung hoặc zoom bằng bánh
  xe, app hiển thị ảnh trực tiếp theo con trỏ thay vì chờ dựng lại toàn
  bộ spread, nên không còn giật khựng.

Bản 1.1.1: sửa tận gốc thao tác kéo — cú kéo nay bám theo layer được
chọn theo luật ưu tiên (plate trang trí không bao giờ thắng ảnh/chữ tại
cùng điểm bấm, kể cả khi plate nằm trên ảnh), và khi chọn một ảnh, toàn
bộ ảnh gốc hiện mờ quanh khung ngay trên canvas kèm nút "✂ Cắt / dời
ảnh trong khung" trong panel thuộc tính.

Bản 1.2.0: panel thuộc tính của layer ảnh có **trình chỉnh vùng cắt
trực quan** ngay đầu panel — toàn bộ ảnh với cửa sổ khung viền vàng
(phần ngoài khung bị tối đi), kéo để dời vùng cắt, lăn chuột để zoom,
đồng bộ hai chiều với canvas. Các ô toạ độ X/Y/W/H chuyển xuống dưới
phần ảnh.

Bản 1.3.0:
- Khung cắt trong panel: kéo thì ảnh bám theo tay (thả ra mới chốt cửa
  sổ) — hết cảm giác chạy ngược.
- Template PSD: app đọc khổ album thiết kế từ chính file PSD (hiện ở
  danh sách Template), áp vào project khác khổ sẽ cảnh báo và áp nguyên
  tỉ lệ, căn giữa — không méo thiết kế.
- Thêm phông chữ: nút "＋ Thêm phông…" ở thuộc tính layer chữ — nạp
  TTF/OTF, app đọc tên họ phông và cài vào thư mục Fonts của hệ điều
  hành để cả xem trước lẫn xuất bản đều dùng được.
- Thư viện Typo (tab Typo ở panel trái): nạp PNG nền trong suốt của
  studio, bấm để chèn vào spread, kéo/scale như layer thường, xoá khỏi
  thư viện bằng nút ✕.
- Template có gắn sao yêu thích (★) và chia nhóm (mặc định Wedding /
  Kỷ yếu / PSC, thêm nhóm tuỳ ý). Auto Design có tuỳ chọn chỉ dùng mẫu
  yêu thích và lọc theo nhóm.

Bản 1.3.1: zoom ảnh trong khung dùng thanh trượt 50–400% thay cho ô
nhập số; khung review trong panel có 4 tay nắm vàng ở các góc — kéo ra
xa tâm để thu nhỏ cửa sổ (zoom in), kéo vào để mở rộng (zoom out) —
không cần lăn chuột.

Bản 1.4.0:
- Canvas: tay nắm Transformer to, tương phản cao (ô vuông vàng viền
  trắng 14px, viền chọn 2px, tay nắm xoay tròn cách mép 42px) — dễ
  thấy và dễ kéo ở mức zoom vừa khung; xoay nghiêng ảnh khớp bản xuất.
- Nhập PSD cả thư mục một lần (nút trong cửa sổ Template), file lỗi
  được báo riêng, file trùng tên tự thêm hậu tố.
- Typo: nạp cả thư mục PNG một lần.
- Chọn nhóm ngay lúc thêm: sau khi nhập PSD (lẻ/cả thư mục) hoặc nạp
  typo, app hỏi gán nhóm Wedding/Kỷ yếu/PSC/… cho cả loạt vừa thêm.
  Panel Typo có bộ lọc theo nhóm.
- Giao diện: danh sách Spread chuyển thành dải thumbnail ngang ở đáy
  khung chính (kèm các nút + Spread/Nhân đôi/Xoá/đổi Mẫu/Ngẫu nhiên);
  panel dọc bên trái hiển thị Ảnh (tab Ảnh/Typo).

Bản 1.4.1 — sửa mask của khe ảnh PSD (quan trọng):
- PSD: layer PHOTO_ có clipping mask vào một Rectangle/shape ở dưới
  (khung vòm, bo góc…): app giờ lấy chính layer nền đó làm khung —
  kích thước theo layer nền, hình dạng (vector mask) thành mask của
  khe. Trước đây khe lấy theo khung ảnh mẫu nên mất hình dạng.
- Engine: mask grayscale trước đây bị áp bằng kênh alpha (toàn 255)
  nên thực tế không cắt gì cả; nay chuyển độ sáng thành alpha trước
  khi áp. Đồng thời mask được cắt đúng vùng con của khung khi ảnh phủ
  tràn khung (trước đây bị ép méo). Mọi template PSD đã nhập có sẵn
  file mask đều hưởng lợi; riêng các PSD dạng clipping-into-shape cần
  NHẬP LẠI để app tạo mask mới.
- PSD có hai layer trùng tên PHOTO_1: app tự đánh số lại (PHOTO_1,
  PHOTO_2) theo thứ tự.

Bản 1.4.2: thêm 4 nút góc lớn (19px, vàng viền trắng, có bóng) trên
canvas cho layer đang chọn — kéo để đổi kích thước khung trực tiếp,
góc đối diện đứng yên, đúng cả khi layer đã xoay nghiêng (đã kiểm
chứng số học ở 0°/±xoay). Transformer cũng được đưa lên trên các hit
rect để tay nắm xoay/cạnh hiện rõ. Đang ở chế độ cắt thì các nút góc
ẩn đi để tránh chồng thao tác.

Bản 1.4.3: (1) Sửa tận gốc nút xoay/tay nắm Transformer không hiện:
bản cũ dùng chung một transformer toàn cục nhưng drawCanvas gọi
destroyChildren() nên nó bị phá huỷ ngay lần vẽ lại đầu tiên — nay
Transformer được tạo mới trong mỗi lần vẽ, nằm trên các hit rect.
(2) Nút góc canvas giảm còn 10px (một nửa) nhưng vùng bắt chuột vẫn
22px để dễ kéo. (3) Đảo phím mũi tên theo ý người dùng: ◀ ▶ =
spread trước/sau, ▲ ▼ = đổi mẫu (khi không chọn layer); các dòng
gợi ý đã cập nhật theo.

Bản 1.4.4: sửa "bẫy template trùng tên" làm mất clipping mask: trước
đây nhập lại một PSD sẽ tạo template thứ hai CÙNG TÊN hiển thị, bản
cũ (nhập từ trước khi có hỗ trợ mask) vẫn nằm đó và bị áp nhầm; app
lại không có nút xoá template. Nay: nhập lại PSD cùng tên sẽ GHI ĐÈ
template cũ tại chỗ; cửa sổ Template có nút ✕ xoá template của
studio/PSD (không xoá được mẫu có sẵn). Đã kiểm chứng luồng app đầy
đủ (import -> lưu template -> áp -> render) với 3.psd: mask vòm cắt
đúng. Lưu ý: spread đã dựng bằng template cũ thì layer đã lưu không
có mask — áp lại template sau khi nhập lại PSD là có mask.

Bản 1.4.5: sửa khung PSD clipping mask khi đổi kích thước/vị trí:
layer nền shape (nơi ảnh clip vào) trước đây bị nướng vào plate nên
khi khung bị thu nhỏ/dời đi, phần fill của shape (vd khối đen) lộ ra
quanh ảnh. Nay nền shape KHÔNG vào plate nữa; màu fill của shape
được lưu thành "matte" của khe và engine lót matte ngay dưới ảnh
trong khung — khung đi đâu matte đi theo đó, phần shape chỉ còn thấy
ở chỗ ảnh không phủ kín (đúng như Photoshop). Template PSD phải
NHẬP LẠI để có matte + plate sạch; spread cũ áp lại template.

Bản 1.4.6: cửa sổ Template thiết kế lại theo yêu cầu: (1) danh sách
template thành lưới Ô VUÔNG có ẢNH XEM TRƯỚC — mẫu PSD hiện đúng
họa tiết thật + khung khe ảnh viền vàng đánh số, mẫu layout hiện sơ
đồ khối màu theo hướng ảnh (vàng = ngang, xanh = dọc, xám = vuông),
ảnh xem trước được cache trên đĩa. (2) Thêm thanh "Thêm ảnh": nhập
số ảnh ngang/dọc/vuông rồi "Tạo & áp vào spread" hoặc "Lưu thành
mẫu" — bộ sinh layout chia spread theo vùng từng nhóm hướng, lưới
trong vùng khớp tỉ lệ 3:2 / 2:3 / 1:1, có nhìn trước (lookahead)
chọn cách chia tối ưu tổng thể (đã kiểm chứng số học trên 15 tổ hợp).

Bản 1.4.7: ảnh xem trước của template dùng ẢNH THẬT thay khối màu:
đóng gói sẵn 4 ảnh cưới mẫu (2 ngang, 2 dọc) trong app; khung layout
được lấp ảnh mẫu cover theo đúng hướng khung, khe PSD được lấp ảnh
mẫu và cắt theo mask của khe (vòm/bo góc hiện đúng trong preview),
plate xếp đúng thứ tự lớp. Cache preview phiên bản mới (khóa
'samples-v1') tự thay thế cache cũ.

Bản 1.5.0: (1) Ảnh mẫu xem trước tuỳ biến: trong cửa sổ Template có
nút "Tải ảnh mẫu của tôi" — ảnh user được lưu ở userData/preview-
samples, tự phân loại ngang/dọc theo tỉ lệ thật, khoá cache preview
theo dấu vân tay của bộ ảnh nên mọi preview tự tạo lại; nút "Dùng
ảnh mẫu sẵn" khôi phục bộ 4 ảnh đóng gói. (2) TẠO BÌA: kho mẫu bìa
riêng (userData/covers) nhập từ PSD 1 trang (30x30, 25x35...) gồm
cả thư mục; cửa sổ Tạo bìa hiện lưới preview như template; chọn mẫu
-> gán ảnh từ panel Ảnh theo đúng số khe PHOTO_ (có preview trực
tiếp bìa trước/sau) -> xuất Bia-truoc-<tên>.jpg (thiết kế PSD + ảnh,
đúng px/dpi của PSD, mask+matte đầy đủ) và Bia-sau-<tên>.jpg (trang
trắng cùng khổ + logo studio căn giữa, logo đặt một lần ở userData/
studio-logo.png, rộng 30% trang).

Bản 1.5.1 (gộp 1.5.0, phát hành thay 1.5.0): theo yêu cầu của studio,
nút chính trong cửa sổ Tạo bìa là "Chèn spread BÌA vào album": chèn
một spread tên BÌA ở đầu album — nửa trái là bìa sau (layer nền trắng
+ layer logo căn giữa, đều chỉnh tay được), nửa phải là bìa trước
(thiết kế PSD contain-fit vào trang phải + ảnh đã gán ở các khe,
mask/matte đủ). Đã có spread BÌA thì hỏi thay mới. Xuất file JPG
riêng vẫn còn (nút phụ). Cỡ logo bìa sau chỉnh bằng thanh trượt
10–60% bề rộng trang (mặc định 30%), lưu ở userData/cover-settings
.json, dùng cho cả preview lẫn file xuất; khi chèn bìa, logo được
đóng băng thành asset riêng (cover-assets/logo-<ts>.png) để đổi
logo sau này không làm thay đổi các album đã chèn.

Bản 1.6.0: nút "⟳ Cập nhật" — đồng bộ thư viện từ một thư mục
Google Drive tổng có 3 thư mục con PSD / BIA / TYPO (khớp tên không
phân biệt dấu: BÌA cũng nhận). Thư mục phải chia sẻ "bất kỳ ai có
liên kết đều xem được"; app đọc danh sách qua embeddedfolderview
công khai, tải file qua drive.usercontent.google.com, CHỈ tải file
mới (ghi nhớ bằng sync-manifest.json + đối chiếu tên hiện có), file
đã có không bao giờ bị ghi đè khi đồng bộ (khác với nhập tay, vốn
thay thế theo tên). PSD -> template, BIA -> mẫu bìa, TYPO -> thư
viện typo. Liên kết lưu ở userData/sync-settings.json; tiến trình
báo trực tiếp trong cửa sổ Cập nhật.

Bản 1.7.0: cấp phép theo máy (hướng A — Google Sheet). Mỗi máy có
mã máy riêng suy ra từ UUID phần cứng (SHA-256, dạng SMA-XXXXX-…).
App đọc Sheet danh sách máy (ID gắn trong license-config.json khi
build; trống = chế độ chủ sở hữu không khoá) qua export CSV công
khai, cache phán quyết ở userData/license-cache.json. Thu hồi/hết
hạn → chế độ chỉ xem: chặn xuất JPG/PDF + xuất bìa riêng ở main,
vẫn mở/lưu project. Ân hạn ngoại tuyến 10 ngày từ lần kiểm tra
đạt gần nhất; máy chưa có trong Sheet dùng thử 7 ngày từ lần chạy
đầu. UI: badge "Quyền: …" trên header + cửa sổ mã máy (sao chép /
kiểm tra lại). Bản RELEASE chống bypass build bằng
tools/release-build.js (xem RELEASE.md): code gốc luôn sạch,
hardening (làm rối + Electron fuses) chỉ trên bản sao tạm, sản
phẩm ở dist-release/.

Bản 1.7.1: liên kết thư mục Drive của tính năng Cập nhật được lưu
MÃ HOÁ bằng safeStorage của Electron (Keychain trên macOS / DPAPI
trên Windows) và sau khi lưu thì ẨN hẳn: cửa sổ Cập nhật chỉ còn
báo "Đã cấu hình thư mục thư viện", không hiển thị lại liên kết,
muốn đổi thì bấm "Đổi liên kết" và dán link mới. Cài đặt cũ dạng
thường tự chuyển sang dạng mã hoá ở lần đọc đầu. get-sync-settings
chỉ trả về { configured } — liên kết không bao giờ quay lại UI.

Bản 1.7.2: gắn Sheet cấp phép của studio vào app. ID Sheet được
mã hoá AES-256-GCM và nhúng vào src/license.js bằng
tools/set-sheet.js (không còn để dạng thường trong
license-config.json); app giải mã trong bộ nhớ khi chạy. Endpoint
đọc Sheet đổi thứ tự: gviz CSV trước, export CSV sau (export từng
trả 400 với Sheet tạo từ CSV tải lên, gviz vẫn đọc tốt). Kiểm
chứng trực tiếp với Sheet thật của studio: hàng "Cho phép" ->
allowed, "Thu hồi" -> denied, máy lạ -> dùng thử.

Bản 1.7.3: mã hoá thư viện ngay trên máy người dùng
(src/libcrypto.js). Mọi file ảnh của thư viện trong userData
(plate/mặt nạ của template và bìa, typo, ảnh mẫu xem trước, cache
thumbnail, logo và bản sao logo) được mã hoá AES-256-GCM tại chỗ
bằng khoá riêng của máy, khoá này lại được bọc bằng safeStorage
(Keychain/DPAPI) trong library-key.json. App giải mã trong suốt
qua libPath/libReadBuffer (makeResolver, asset-preview, thumbnail,
logo) vào thư mục tạm .lib-tmp, xoá khi thoát và khi khởi động.
Mở app lần đầu tự mã hoá thư viện cũ; file mới nhập/đồng bộ được
mã hoá ngay khi ghi. template.json/index.json giữ dạng thường
(chỉ chứa tên và toạ độ). Chép thư viện sang máy khác sẽ không
đọc được vì khoá không rời khỏi máy gốc. Kèm theo: đối chiếu mã
máy trên Sheet dễ tính hơn — ô chứa trọn mã (ví dụ dán trùng 2
lần) vẫn tính là khớp, mã cụt vẫn bị từ chối. Kiểm chứng: render
qua thư viện đã mã hoá cho ảnh giống hệt bản gốc (MAE 0).
