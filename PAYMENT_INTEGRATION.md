# Tài liệu tích hợp thanh toán Google Play

Tài liệu này dùng để bàn giao cho người phát triển app Android triển khai phần thanh toán với backend `play-billing-api`.

## 1. Luồng tích hợp tổng thể

```text
App tạo deviceId một lần
        ↓
POST /v1/auth/device
        ↓
Lưu accessToken
        ↓
Khởi tạo Google Play Billing
        ↓
Người dùng mua subscription hoặc in-app product
        ↓
Google Play trả Purchase và purchaseToken
        ↓
POST /v1/purchases/verify
        ↓
Backend xác thực với Google, acknowledge và lưu giao dịch
        ↓
App mở khóa tính năng theo response entitled
```

Khi app mở lại, nên gọi `GET /v1/me/status` để lấy quyền hiện tại. Không nên chỉ dựa vào dữ liệu cục bộ của app.

Backend cũng nhận Google Play Real-time Developer Notifications (RTDN) để cập nhật gia hạn, hủy, hoàn tiền và revoke giao dịch.

## 2. Cấu hình bắt buộc trên app

### Backend URL

Thay bằng domain backend thực tế:

```text
https://<backend-domain>
```

### Product ID

Product ID trên app phải trùng với Product ID đã tạo trong Google Play Console.

Ví dụ:

```text
premium_monthly    # subscription
lifetime           # sản phẩm mua một lần, nếu backend cấu hình là lifetime
```

### Device ID

- Tạo một UUID ngẫu nhiên khi cài app lần đầu.
- Lưu lại trong bộ nhớ cục bộ của app.
- Không tạo lại ở mỗi lần mở app.
- Không dùng advertising ID làm `deviceId`.
- Độ dài hợp lệ: 8–128 ký tự.
- Chỉ dùng ký tự `A-Z`, `a-z`, `0-9`, `.`, `_`, `-`.

Ví dụ:

```text
8f7d2a1c-2d6a-4f54-9f25-0a7e2b8d1234
```

## 3. Đăng nhập device để nhận access token

### Request

```http
POST /v1/auth/device
Content-Type: application/json
```

```json
{
  "deviceId": "8f7d2a1c-2d6a-4f54-9f25-0a7e2b8d1234"
}
```

### Response

```json
{
  "accessToken": "<encrypted-token>",
  "tokenType": "Bearer",
  "expiresIn": 604800,
  "expiresAt": 1795603200000,
  "status": {
    "entitled": false,
    "state": "NONE"
  }
}
```

Lưu `accessToken` an toàn. Token có hiệu lực 7 ngày.

Các request cần xác thực phải gửi:

```http
Authorization: Bearer <accessToken>
```

Nếu nhận:

```json
{
  "error": "token_expired"
}
```

thì gọi lại `/v1/auth/device` để lấy token mới.

## 4. Khởi tạo Google Play Billing

App Android cần dùng thư viện Google Play Billing phù hợp với project hiện tại và:

1. Kết nối `BillingClient`.
2. Query product details từ Google Play.
3. Hiển thị giá và thông tin sản phẩm lấy từ Google Play, không hard-code giá.
4. Khi mua subscription, truyền `obfuscatedAccountId` bằng `deviceId` nếu thư viện Billing đang dùng hỗ trợ trường này.
5. Gọi `launchBillingFlow()`.
6. Trong `PurchasesUpdatedListener`, lấy `purchaseToken` từ `Purchase`.

Backend xác thực bằng purchase token với Google Play. Với Flutter Android, trường `productId` cũng chấp nhận chuỗi JSON `purchase.verificationData.localVerificationData`; đây chỉ là dữ liệu đối chiếu, không phải bằng chứng cấp quyền.

## 5. Xác thực subscription

Sau khi Google Play trả purchase thành công, gọi:

```http
POST /v1/purchases/verify
Authorization: Bearer <accessToken>
Content-Type: application/json
```

```json
{
  "purchaseToken": "<purchase.purchaseToken>",
  "kind": "sub"
}
```

### Payload Flutter Android (VaultVid)

```dart
{
  'productId': purchase.verificationData.localVerificationData,
  'purchaseToken': purchase.verificationData.serverVerificationData,
  'kind': 'sub',
}
```

Server đọc SKU từ JSON, đối chiếu token/package rồi xác thực với Google Play.
`PACKAGE_NAME` trên server phải là `com.proxgame.tool.video_download` (không phải SKU
`com.proxgame.vaultvid.weekly`). `productId` dạng SKU thông thường và request subscription
cũ chỉ có token vẫn được hỗ trợ. Triển khai server mới trước khi phát hành app mới.
Lỗi quyền Google trả `502` kèm `Google Play authentication or permissions failed`;
cần kiểm tra service account và quyền truy cập ứng dụng trong Play Console.

### Response thành công

```json
{
  "entitled": true,
  "state": "ACTIVE",
  "productId": "premium_monthly",
  "expiresAt": 1795603200000,
  "lifetime": false,
  "autoRenew": true,
  "inGrace": false
}
```

Nếu `entitled === true`, mở khóa tính năng subscription.

Các state có quyền truy cập khi chưa hết hạn:

```text
ACTIVE
CANCELED
GRACE
```

`CANCELED` nghĩa là người dùng đã tắt gia hạn nhưng gói vẫn còn hiệu lực đến `expiresAt`.

`GRACE` là thời gian grace period; vẫn có quyền truy cập.

## 6. Xác thực sản phẩm mua một lần

Dùng cho sản phẩm như `lifetime`:

```http
POST /v1/purchases/verify
Authorization: Bearer <accessToken>
Content-Type: application/json
```

```json
{
  "purchaseToken": "<purchase.purchaseToken>",
  "productId": "lifetime",
  "kind": "inapp"
}
```

### Response nếu là lifetime product

```json
{
  "entitled": true,
  "state": "ACTIVE",
  "productId": "lifetime",
  "expiresAt": null,
  "lifetime": true,
  "autoRenew": false,
  "inGrace": false
}
```

`expiresAt: null` và `lifetime: true` nghĩa là quyền sử dụng vĩnh viễn.

Lưu ý: backend chỉ coi product là lifetime nếu `productId` nằm trong biến môi trường `LIFETIME_PRODUCTS`.

## 7. Acknowledge giao dịch

Backend tự gọi Google Play API để acknowledge giao dịch sau khi xác thực thành công.

App không cần tự gọi API acknowledge riêng của backend.

Tuy nhiên phía app vẫn phải xử lý trạng thái `Purchase.PurchaseState.PURCHASED` đúng cách và gửi token lên backend ngay sau khi mua thành công.

Không coi giao dịch là đã mở khóa chỉ vì Google Play trả về object `Purchase`; chỉ mở khóa sau khi backend trả `entitled: true`.

## 8. Lấy trạng thái quyền hiện tại

### Request

```http
GET /v1/me/status
Authorization: Bearer <accessToken>
```

### Chưa có gói

```json
{
  "entitled": false,
  "state": "NONE"
}
```

### Đang có subscription

```json
{
  "entitled": true,
  "state": "ACTIVE",
  "productId": "premium_monthly",
  "expiresAt": 1795603200000,
  "lifetime": false,
  "autoRenew": true,
  "inGrace": false
}
```

### Đã hết hạn

```json
{
  "entitled": false,
  "state": "EXPIRED",
  "productId": "premium_monthly",
  "expiresAt": 1795000000000,
  "lifetime": false,
  "autoRenew": false,
  "inGrace": false
}
```

App nên gọi API này:

- Sau khi đăng nhập hoặc khởi động app.
- Sau khi quay lại app từ background.
- Sau khi hoàn tất luồng mua hàng.
- Khi người dùng bấm Restore purchases.

## 9. Restore purchases

Khi người dùng bấm Restore purchases:

1. Gọi Google Play Billing để query các purchase hiện có của tài khoản Google Play.
2. Với mỗi purchase hợp lệ, gửi `purchaseToken` lên `/v1/purchases/verify`.
3. Gọi `/v1/me/status` để lấy trạng thái cuối cùng.

Không chỉ dựa vào danh sách purchase ở local cache.

Lưu ý: backend hiện liên kết purchase với `deviceId`. Nếu người dùng đổi thiết bị và dùng `deviceId` mới, purchase cũ có thể không khôi phục được tự động. Muốn hỗ trợ đổi thiết bị cần bổ sung cơ chế tài khoản người dùng thật.

## 10. Xử lý lỗi API

| HTTP | Error | Cách xử lý |
|---|---|---|
| 400 | `invalid deviceId` | Kiểm tra device ID |
| 400 | `Invalid purchase token` | Không gửi token rỗng hoặc quá dài |
| 400 | `Product ID is required for a one-time purchase` | Gửi productId khi mua một lần |
| 401 | `unauthorized` | Đăng nhập device lại hoặc kiểm tra Bearer token |
| 401 | `token_expired` | Gọi `/v1/auth/device` lại |
| 403 | `Purchase belongs to another account` | Purchase đang gắn với device khác |
| 409 | `Purchase is already linked to another user` | Không dùng purchase token của device khác |
| 422 | `The Google Play purchase token is invalid or no longer available` | Purchase token không hợp lệ hoặc đã bị Google từ chối |
| 502 | `Google Play is temporarily unavailable` | Cho phép retry sau một khoảng thời gian |

Không retry liên tục với lỗi `422`.

## 11. Các trạng thái quyền

| State | `entitled` | Ý nghĩa |
|---|---:|---|
| `NONE` | false | Chưa có purchase |
| `ACTIVE` | true nếu chưa hết hạn | Đang hoạt động |
| `CANCELED` | true nếu chưa hết hạn | Đã hủy gia hạn nhưng còn thời gian |
| `GRACE` | true nếu chưa hết hạn | Đang grace period |
| `ON_HOLD` | false | Đang tạm giữ do vấn đề thanh toán |
| `PAUSED` | false | Subscription bị tạm dừng |
| `PENDING` | false | Giao dịch đang chờ xử lý |
| `EXPIRED` | false | Đã hết hạn |
| `REVOKED` | false | Bị hoàn tiền hoặc thu hồi |

Logic mở khóa chuẩn:

```text
unlock = response.entitled == true
```

Không tự suy luận quyền dựa trên `autoRenew` hoặc việc purchase có tồn tại trong Google Play.

## 12. Checklist bàn giao cho người sửa app

- [ ] Dùng đúng backend base URL.
- [ ] Tạo và lưu ổn định một `deviceId` cho mỗi installation.
- [ ] Gọi `/v1/auth/device` trước các API cần Bearer token.
- [ ] Lưu `accessToken` và xử lý `token_expired`.
- [ ] Kết nối Google Play Billing.
- [ ] Dùng đúng product ID trên Google Play Console.
- [ ] Gửi `obfuscatedAccountId = deviceId` khi mua subscription nếu được hỗ trợ.
- [ ] Lấy `purchaseToken` sau khi purchase thành công.
- [ ] Gửi subscription với `kind: "sub"`.
- [ ] Gửi in-app product với `kind: "inapp"` và `productId`.
- [ ] Chỉ mở khóa khi backend trả `entitled: true`.
- [ ] Gọi `/v1/me/status` khi mở app và sau khi mua.
- [ ] Có nút Restore purchases.
- [ ] Hiển thị thông báo phù hợp khi backend trả lỗi.
- [ ] Không hard-code giá sản phẩm.
- [ ] Không lưu purchase token hoặc access token trong log production.

## 13. API kiểm tra backend

```http
GET /healthz
```

Response:

```json
{
  "ok": true
}
```

## 14. Ghi chú quan trọng

- Backend xác thực giao dịch với Google Play Developer API, không tin dữ liệu quyền do app tự gửi.
- App không được gửi `entitled`, `expiresAt` hoặc `state` để yêu cầu mở khóa.
- Chỉ `purchaseToken` do Google Play trả về mới được gửi lên backend.
- Thời gian `expiresAt` là Unix timestamp tính bằng milliseconds.
- `accessToken` của backend là token mã hóa, không phải purchase token của Google Play.
- Hai loại token này hoàn toàn khác nhau và không được dùng thay thế cho nhau.
