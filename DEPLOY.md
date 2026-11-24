# Triển khai lên Railway + MySQL

## Railway (khuyến nghị)

1. Tạo project mới trên Railway và thêm một service **MySQL**.
2. Thêm service từ GitHub/repository này. Railway sẽ build `Dockerfile` và chạy `npm start`.
3. Trong service API, tạo các biến:

```text
TOKEN_KEY=<openssl rand -base64 32>
PACKAGE_NAME=com.your.app
LIFETIME_PRODUCTS=lifetime
PUBSUB_SA_EMAIL=pubsub-push@PROJECT_ID.iam.gserviceaccount.com
PUBSUB_AUDIENCE=https://<ten-app>.up.railway.app/v1/google/rtdn
```

Biến `MYSQL_URL` được Railway cung cấp khi MySQL được link với API. Có thể dùng `DATABASE_URL` thay thế. Không đặt `DB_PATH` trên production.

Để cấp Google service account mà không commit file secret:

```bash
base64 -i service-account.json | tr -d '\\n'
```

Đặt kết quả vào `GOOGLE_SERVICE_ACCOUNT_JSON`. Sau khi Railway cấp domain public, cập nhật `PUBSUB_AUDIENCE` và tạo Push subscription tới URL `/v1/google/rtdn`.

Kiểm tra:

```bash
curl https://<ten-app>.up.railway.app/healthz
```

## Google Cloud VM cũ

Làm trên máy bạn (đã cài `gcloud`, đã `gcloud auth login`). Thay `PROJECT_ID`, `com.your.app`.

## 1. Project, API, billing
```bash
gcloud projects create PROJECT_ID            # hoặc dùng project có sẵn
gcloud config set project PROJECT_ID
# Bật billing cho project trong Console (bắt buộc kể cả khi chỉ dùng Free Tier)
gcloud services enable compute.googleapis.com androidpublisher.googleapis.com pubsub.googleapis.com
```
Vào Billing → Budgets & alerts, đặt cảnh báo 1–2 USD để biết sớm nếu có phí phát sinh.

## 2. Tạo VM miễn phí (đúng region/loại/đĩa của Free Tier)
```bash
gcloud compute instances create billing \
  --zone=us-central1-a --machine-type=e2-micro \
  --image-family=debian-12 --image-project=debian-cloud \
  --boot-disk-size=30GB --boot-disk-type=pd-standard \
  --tags=http-server,https-server
gcloud compute firewall-rules create allow-web --allow=tcp:80,tcp:443 --target-tags=http-server,https-server
gcloud compute instances describe billing --zone=us-central1-a --format='get(networkInterfaces[0].accessConfigs[0].natIP)'
```
Lệnh cuối in ra IP, ví dụ `34.1.2.3`. Tên miền tạm miễn phí là **`34-1-2-3.sslip.io`** (đổi dấu chấm thành gạch ngang). Caddy sẽ tự lấy chứng chỉ HTTPS cho tên này.

> IP của VM có thể đổi khi tắt/bật VM. Dùng tên miền riêng thì chỉ cần trỏ A record về IP là xong; muốn IP cố định thì đặt static IP. Google tính phí IPv4 ngoài khá nhỏ, hãy kiểm tra trong Billing xem VM Free Tier của bạn có bị tính không.

## 3. Service account cho Google Play API
```bash
gcloud iam service-accounts create play-billing
gcloud iam service-accounts keys create service-account.json \
  --iam-account=play-billing@PROJECT_ID.iam.gserviceaccount.com
```
Play Console → **Users and permissions** → mời email `play-billing@PROJECT_ID.iam.gserviceaccount.com`, cấp quyền xem dữ liệu tài chính và quản lý đơn hàng/đăng ký. (Quyền có thể mất tới vài giờ mới có hiệu lực.)

Tôi dùng file key thay vì service account gắn vào VM vì token của VM bị giới hạn bởi access scope của máy, nên hay không dùng được scope `androidpublisher`.

## 4. Đưa code lên VM và cài đặt
```bash
tar xzf play-billing-api.tar.gz
gcloud compute scp --zone=us-central1-a --recurse play-billing-api service-account.json billing:~
gcloud compute ssh billing --zone=us-central1-a
```
Trên VM:
```bash
cd ~/play-billing-api
sudo mkdir -p /opt/billing && sudo cp ~/service-account.json /opt/billing/
sudo DOMAIN=34-1-2-3.sslip.io PACKAGE_NAME=com.your.app \
     LIFETIME_PRODUCTS=lifetime \
     PUBSUB_SA_EMAIL=pubsub-push@PROJECT_ID.iam.gserviceaccount.com \
     bash deploy/setup.sh
```
Script cài Node 22, Caddy, swap 1 GB, chạy app bằng systemd (tự khởi động lại), backup SQLite hằng ngày. Kiểm tra:
```bash
curl https://34-1-2-3.sslip.io/healthz        # {"ok":true}
sudo journalctl -u billing -f                  # xem log
```

## 5. Pub/Sub push (RTDN)
```bash
gcloud pubsub topics create play-rtdn
gcloud pubsub topics add-iam-policy-binding play-rtdn \
  --member=serviceAccount:google-play-developer-notifications@system.gserviceaccount.com \
  --role=roles/pubsub.publisher
gcloud iam service-accounts create pubsub-push
gcloud pubsub subscriptions create play-rtdn-push --topic=play-rtdn \
  --push-endpoint=https://34-1-2-3.sslip.io/v1/google/rtdn \
  --push-auth-service-account=pubsub-push@PROJECT_ID.iam.gserviceaccount.com \
  --push-auth-token-audience=https://34-1-2-3.sslip.io/v1/google/rtdn
```
Rồi Play Console → Monetization setup → Real-time developer notifications: nhập topic `projects/PROJECT_ID/topics/play-rtdn` và bấm gửi thông báo thử. `PUBSUB_SA_EMAIL` trong bước 4 phải là `pubsub-push@PROJECT_ID.iam.gserviceaccount.com`.

## Cập nhật bản mới
Chép lại `src/` lên VM, chạy lại `deploy/setup.sh` (giữ nguyên `TOKEN_KEY` và dữ liệu).
Sửa biến môi trường: `sudo nano /etc/billing.env && sudo systemctl restart billing`.
