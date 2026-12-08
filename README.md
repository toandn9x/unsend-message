# Tin nhắn đã gỡ — Messenger & Zalo

Extension Chrome giúp **xem lại tin nhắn bị gỡ / thu hồi** trên **Facebook Messenger** và **Zalo Web**.

## Chức năng

- **Tự lưu tin nhắn** trên tab Messenger / Zalo đang mở. Khi có tin bị gỡ hoặc thu hồi, extension giữ lại nội dung gốc.
- **Hiện lại ngay trong khung chat.** Dòng "Tin nhắn đã được thu hồi" được viền đỏ, kèm chữ, ảnh, ghi âm hoặc tệp gốc.
- **Thông báo ở góc màn hình** khi có tin vừa bị gỡ. Có thể tắt trong popup.
- **Popup quản lý:**
  - Danh sách tin đã gỡ, tin Zalo có nhãn **Zalo**.
  - Tìm kiếm, lọc theo đoạn chat, lọc *Người khác / Bạn gỡ / Có ảnh*.
  - Sao lưu và khôi phục bằng file JSON.
- **Số đếm trên icon** cho biết số tin người khác vừa gỡ.
- **Ảnh và ghi âm được lưu sẵn** ngay khi tin đến, nên vẫn xem được sau khi bị gỡ.

## Cài đặt (chế độ nhà phát triển)

1. Đặt thư mục `fb-unsend-viewer-main` ở một chỗ **cố định**. Sau khi cài thì không xóa hay di chuyển thư mục này.
2. Mở Chrome, gõ vào thanh địa chỉ: `chrome://extensions`
3. Bật **Chế độ dành cho nhà phát triển** (*Developer mode*) ở góc trên bên phải.
4. Bấm **Tải tiện ích đã giải nén** (*Load unpacked*), rồi chọn thư mục có file `manifest.json`.
5. Bấm icon 🧩 trên thanh công cụ, rồi **ghim** extension để tiện mở.
6. **F5** các tab Facebook / `chat.zalo.me` đang mở.

> Nếu máy đã có bản cài từ Chrome Web Store, hãy **tắt bản đó** để tránh chạy hai bản cùng lúc.

### Khi sửa code hoặc cập nhật

Vào `chrome://extensions`, bấm **↻ Tải lại** trên thẻ extension, rồi **F5** lại tab Facebook / Zalo.

## Sử dụng

- Đăng nhập Facebook / Zalo Web như bình thường và **để tab mở**.
- Chỉ khôi phục được tin **đến sau khi tab đã mở**. Tin có từ trước đó mà bị thu hồi thì không lấy lại được.
- Đóng tab hoặc tắt Chrome thì extension ngừng ghi. Dữ liệu đã lưu vẫn còn.

## Kiểm tra khi không hoạt động

- **Zalo:** mở popup khi đang ở tab Zalo và xem **dòng trạng thái** ở đầu popup.
  - 🟢 / 🔵 là đang chạy.
  - 🔴 "chưa chạy" nghĩa là cần **Tải lại** extension rồi **F5** tab.
- **Tải log chẩn đoán:** bấm **Tải log** (Zalo) hoặc **Debug** ở cuối popup. Log không chứa nội dung tin nhắn.

## Quyền riêng tư

- Mọi dữ liệu chỉ nằm **trên máy bạn**, trong bộ nhớ của Chrome. Extension **không gửi đi đâu** và không đọc mật khẩu.
- Nội dung được lưu dạng chữ thường, không mã hóa. Nếu dùng máy chung, nên xóa định kỳ bằng nút 🗑 trong popup.
