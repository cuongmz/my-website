# Huddle Studio

Web app quản lý nội dung video cho nhiều Fanpage thể thao. Bản hiện tại có đăng ký owner đầu tiên, đăng nhập phiên cookie bảo mật, mời admin dùng một lần, lưu Page/lịch đăng vào SQLite và luồng OAuth Meta có chọn Page. Worker có thể tự đăng bài đến hạn khi API đang chạy; tự đăng bình luận và Muse chưa bật.

## Chạy bản thử nghiệm

Yêu cầu Node.js và npm.

```powershell
npm install
npm run dev
```

Lệnh này chạy cả Vite web và API. Mở `http://localhost:5173`. Lần đầu, tạo tài khoản owner và workspace bằng email cùng mật khẩu ít nhất 12 ký tự. Dữ liệu SQLite được lưu trong `data/huddle.sqlite` (không đưa file này lên Git).

## Deploy giao diện lên GitHub Pages

Repo đã có workflow `.github/workflows/deploy-pages.yml`. Sau khi push nhánh `main`, GitHub Actions sẽ build giao diện tại:

`https://cuongmz.github.io/my-website/`

Trong GitHub repository, bật **Settings → Pages → Source: GitHub Actions**. Thêm repository variable:

- `VITE_API_BASE_URL`: URL HTTPS của backend Node.js, ví dụ `https://api.example.com`

Backend bắt buộc chạy trên HTTPS và phải khai báo `CORS_ORIGIN=https://cuongmz.github.io`. Meta OAuth callback không thể trỏ về GitHub Pages: callback phải trỏ tới backend, ví dụ `https://api.example.com/api/meta/callback`.

Owner có thể vào **Kết nối & cài đặt → Tạo link mời admin**. Link có hạn 7 ngày, dùng một lần; gửi riêng cho admin cần tham gia workspace.

## Cấu hình Meta OAuth local

1. Tạo Meta App trong [Meta for Developers](https://developers.facebook.com/apps/) và bật Facebook Login.
2. Trong cài đặt Facebook Login, bật OAuth login và thêm callback URL đang khai báo ở `META_REDIRECT_URI` vào **Valid OAuth Redirect URIs**. Với cấu hình local mặc định:
   `http://127.0.0.1:5173/api/meta/callback`
3. Sao chép `.env.example` thành `.env.local`. Điền `META_APP_ID` và `META_APP_SECRET` từ Meta App Dashboard. Không commit `.env.local`.
4. Sinh encryption key bằng PowerShell:

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

   Điền kết quả vào `META_TOKEN_ENCRYPTION_KEY`. Key này mã hóa Page token và user token trong SQLite; mất key sẽ không giải mã được token đã lưu.
5. Cấp cho app các quyền `pages_show_list`, `pages_read_engagement` và `pages_manage_posts`. Khởi động lại `npm run dev`, đăng nhập Huddle và vào **Kết nối & cài đặt → Đăng nhập Facebook**. Sau khi đổi quyền, kết nối Facebook lại để cấp token mới; admin chọn các Page cần thêm. Page token không trả về giao diện. Muốn tự đăng bình luận, cần thêm quyền `pages_manage_engagement` và tích hợp riêng.

Trong Development mode, người thử cần được thêm vào App roles. Dùng với admin/Page ngoài vai trò thử nghiệm có thể cần App Review, Advanced Access và Business Verification theo yêu cầu của Meta. Mã kết nối dùng Graph API `v27.0`.

Kiểm tra mã:

```powershell
npm run lint
npm run build
```

## Những gì có trong bản hiện tại

- Dashboard, đăng nhập, tài khoản owner đầu tiên và link mời admin.
- Mật khẩu băm bằng scrypt; session ngẫu nhiên lưu dạng hash, cookie HttpOnly/SameSite.
- Thêm cấu hình Page theo workspace, lịch theo ngày, caption, tên video và bình luận dự kiến.
- Tải MP4 tối đa 5 GB theo luồng ra đĩa; worker gửi bài/video lên Meta khi tới lịch nếu API đang chạy và Page có đủ quyền.
- Worker kiểm tra lịch mỗi 15 giây. Bài quá giờ hơn 5 phút không tự đăng muộn; lỗi đăng được lưu để hiển thị trong lịch.
- Gỡ Page khỏi workspace sẽ thu hồi token lưu trong tool, hủy các nháp/lịch chưa đăng nhưng giữ lịch sử; không xóa Fanpage trên Facebook.
- Trên máy local, worker chỉ chạy khi tiến trình API còn hoạt động. Muốn đăng 24/7 cần máy chủ luôn bật, database và lưu trữ video bền vững.

## Lộ trình triển khai

1. Chốt danh sách Page, đội bóng, admin và quy tắc duyệt bài.
2. Hoàn tất Meta App Review/Advanced Access và thử OAuth với Page thật. Không gửi App Secret, encryption key hay access token qua chat.
3. Hoàn thiện phân quyền workspace, khôi phục mật khẩu và lưu trữ video an toàn.
4. Kết nối Page qua OAuth; mỗi admin chỉ chọn Page Meta cấp quyền cho họ.
5. Xác minh Muse có API/luồng tích hợp chính thức để tạo video. Nếu không có API hỗ trợ, dùng bước tải MP4 từ Muse lên tool thay vì giả lập đăng nhập.
6. Triển khai worker, database và lưu trữ video lên hạ tầng production chạy 24/7.
7. Xin quyền `pages_manage_engagement` nếu cần tự đăng bình luận; xác minh Muse có API chính thức.
8. Thử nghiệm đăng thật với một Page trước khi bật cho toàn bộ hệ thống.

Tự động đăng thật phụ thuộc quyền Meta App Review, cấu hình ứng dụng, hosting và dịch vụ lưu trữ/worker. Không đưa bí mật của tài khoản vào frontend hoặc trình duyệt. Để triển khai production, cần đặt HTTPS và `NODE_ENV=production`.
