# Play Billing API

API nhỏ để xác thực thanh toán Google Play, theo dõi hạn gói và trả trạng thái user.
Node 20+, Fastify, MySQL trên Railway (SQLite vẫn được dùng khi chạy local/test), LRU cache.

## Deploy Railway + MySQL

1. Tạo project trên Railway, thêm service **MySQL**, rồi link MySQL với service API để Railway cung cấp `MYSQL_URL` (hoặc đặt `DATABASE_URL` bằng connection URL tương ứng).
2. Deploy repository này. Railway tự nhận `Dockerfile` và dùng `npm start`; ứng dụng lắng nghe `PORT` do Railway cấp.
3. Thêm các biến `TOKEN_KEY`, `PACKAGE_NAME`, `LIFETIME_PRODUCTS`, `PUBSUB_AUDIENCE`, `PUBSUB_SA_EMAIL`.
4. Với Google service account, tạo base64 bằng `base64 -i service-account.json | tr -d '\\n'` rồi đặt vào `GOOGLE_SERVICE_ACCOUNT_JSON`. Không commit file JSON vào repository.
5. Dùng URL public Railway làm `PUBSUB_AUDIENCE` và push endpoint `/v1/google/rtdn`.

Database MySQL được tạo tự động khi app khởi động. Railway volume không cần thiết khi dùng MySQL.

## Thông báo mua hàng qua Telegram
Trong Railway → service API → Variables, thêm `TELEGRAM_BOT_TOKEN` từ @BotFather và `TELEGRAM_CHAT_ID` của nhóm (giữ dấu âm), rồi redeploy. Bỏ trống cả hai để tắt. API gửi tin khi xác minh giao dịch Google Play mới ở trạng thái ACTIVE, gồm đơn gia hạn có mã đơn mới. Đơn test có nhãn riêng. Tin xác nhận kết quả từ Google, không xác nhận đã cộng credit. Worker gửi lại khi Telegram lỗi. Nếu Telegram đã nhận tin nhưng phản hồi bị mất, tin có thể xuất hiện hai lần.

## Chạy
```bash
npm ci
cp .env.example .env        # điền TOKEN_KEY (openssl rand -base64 32), PACKAGE_NAME, ...
export $(grep -v '^#' .env | xargs)
npm start                   # hoặc: docker build -t billing . && docker run -p 3000:3000 -v $PWD/data:/app/data --env-file .env billing
npm test
```

## Luồng
1. App gọi `POST /v1/auth/device` với `deviceId` → nhận `accessToken` (sống 7 ngày).
2. Khi mua: app đặt `setObfuscatedAccountId(deviceId)` trong BillingFlowParams, mua xong gọi `POST /v1/purchases/verify`.
3. Mở app: `GET /v1/me/status` (hoặc lấy luôn `status` trong response của bước 1).
4. Gia hạn / hủy / hoàn tiền: Google đẩy RTDN về `POST /v1/google/rtdn`, server tự cập nhật.
5. Token hết hạn: API trả 401 `{"error":"token_expired"}` → app gọi lại bước 1.

## Endpoint
| Method | Path | Auth | Mô tả |
|---|---|---|---|
| POST | `/v1/auth/device` | không | `{deviceId}` (8-128 ký tự `A-Za-z0-9._-`) → `{accessToken, tokenType, expiresIn, expiresAt, status}` |
| POST | `/v1/purchases/verify` | Bearer | `{purchaseToken, productId?, kind?: "sub"\|"inapp"}` → status. Xác thực với Google, acknowledge, lưu |
| GET | `/v1/me/status` | Bearer | `{entitled, state, productId, expiresAt, lifetime, autoRenew, inGrace}`; có ETag, 304 |
| POST | `/v1/google/rtdn` | OIDC của Pub/Sub | Nhận thông báo realtime từ Google Play |
| GET | `/healthz` | không | |

`state`: `NONE, ACTIVE, CANCELED (còn hạn, đã tắt gia hạn), GRACE, ON_HOLD, PAUSED, EXPIRED, PENDING, REVOKED`.
`entitled = true` khi state là ACTIVE/CANCELED/GRACE **và** `expiresAt` còn ở tương lai. Server tính lúc đọc nên cache không bao giờ trả "còn hạn" sai sau khi hết hạn.

## Token
- JWE mã hóa (A256GCM), không phải JWT ký thường: client không đọc được nội dung, sửa là bị từ chối.
- Mọi thông tin (device/user id, iat, exp) nằm trong token. Server không lưu token nào, hết hạn thì tự mất.
- Đổi `TOKEN_KEY` sẽ đăng xuất mọi thiết bị.
- `deviceId` không phải bí mật. Dùng UUID ngẫu nhiên sinh lúc cài app và lưu lại. Mua hàng được ràng với `deviceId` qua `obfuscatedAccountId` nên người khác biết id cũng không nhận được quyền lợi của bạn qua verify. Nhưng họ có thể xem trạng thái gói của id đó.
- Gỡ app / xóa dữ liệu làm mất `deviceId`: cần có luồng "khôi phục" riêng nếu muốn (xem Hạn chế).

## Tối ưu chi phí
- Không polling Google. Chỉ gọi Google khi `verify`, khi có RTDN, và job `reconcile` (6 giờ/lần, tối đa 50 dòng, chỉ dòng có khả năng lỗi thời).
- `verify` lặp lại cùng token trong 30 giây trả từ DB, không gọi Google. Các request đồng thời cùng token được gộp thành một (single-flight).
- `/me/status`: LRU trong RAM (tối đa 20k user, TTL 10 phút, cache cả kết quả "không có gói" 60 giây) + ETag/304 + `Cache-Control: max-age` không vượt quá thời điểm hết hạn.
- Xác thực Google Play bằng thư viện chính thức `googleapis`; `google-auth-library` vẫn được dùng để xác thực OIDC của Pub/Sub RTDN.
- SQLite WAL, một dòng nhỏ cho mỗi purchase token, 2 index. Heap giới hạn 192 MB.
- Token không cần DB, kiểm tra bằng giải mã trong RAM.

## Cấu hình Google (một lần)
1. Google Cloud: tạo service account, bật **Google Play Android Developer API**, tải JSON key → `GOOGLE_APPLICATION_CREDENTIALS`.
2. Play Console → Users and permissions: mời email service account, cấp quyền xem thông tin tài chính + quản lý đơn hàng/đăng ký.
3. Play Console → Monetization setup → Real-time developer notifications: tạo topic Pub/Sub, tạo subscription kiểu **Push** tới `https://<domain>/v1/google/rtdn`, bật xác thực OIDC với service account `PUBSUB_SA_EMAIL` và audience `PUBSUB_AUDIENCE` (đặt đúng bằng URL endpoint).

## Hạn chế / việc nên làm tiếp
- SQLite + LRU trong RAM = một instance. Muốn chạy nhiều instance: chuyển bảng sang Postgres và cache sang Redis (đổi `src/db.js`, `src/cache.js`).
- Chưa có luồng khôi phục gói khi đổi máy (cần tài khoản đăng nhập). Hiện một purchase token chỉ gắn với một `deviceId`, thử gắn sang id khác trả 409.
- Thời điểm hết hạn trong grace period lấy theo `expiryTime` Google trả về, hãy kiểm tra với tài khoản test của bạn.
- Mua một lần không phải lifetime (consumable) chỉ được xác thực, ack và lưu, không cấp quyền truy cập.
