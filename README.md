# Người Bạn Đồng Hành

Web trò chuyện bằng giọng nói với một người bạn AI có gương mặt (avatar của Anam), dành cho người lớn tuổi. Hỗ trợ tiếng Việt và tiếng Anh.

- Chữ to, nút to, có nút tăng giảm cỡ chữ
- Chọn cách xưng hô: Bác, Ông, Bà, Cô, Chú (AI tự xưng "cháu")
- Nút tắt/bật micro, nút kết thúc, phụ đề lời nói có thể bật tắt
- AI được dặn: lắng nghe, kiên nhẫn, nói câu ngắn, nhắc gọi 115 khi có dấu hiệu nguy hiểm, cảnh báo lừa đảo, nói thật mình là AI
- API key được giữ ở server, không lộ ra trình duyệt

## 1. Cần có

- Node.js phiên bản 20 trở lên (tải ở https://nodejs.org). Bản có avatar không cần cài thêm thư viện; trang `/voice` cần chạy `npm install` một lần.
- Tài khoản Anam (gói Free có 30 phút mỗi tháng): https://lab.anam.ai

## 2. Cài đặt

1. Đổi tên file `.env.example` thành `.env`.
2. Vào Anam Lab, tạo API key, dán vào dòng `ANAM_API_KEY=` trong file `.env`.
3. Tìm giọng tiếng Việt:
   ```
   node list-voices.js
   ```
   Chép ID của giọng Việt (mục VN) vào dòng `VOICE_ID_VI=`.
   Nếu không thấy giọng Việt nào, chạy `node list-voices.js all` hoặc xem Voice Gallery trong Anam Lab. Bạn cũng có thể tự nhân bản (clone) một giọng tiếng Việt trong Anam Lab.
4. (Không bắt buộc) Chọn gương mặt khác:
   ```
   node list-avatars.js
   ```
   Chép ID vào `AVATAR_ID=`. Nên chọn giọng nữ nếu avatar là nữ và ngược lại, và đặt `PERSONA_NAME` cho hợp.

## 3. Chạy

```
node server.js
```

Mở trình duyệt vào http://localhost:3000. Lần đầu trình duyệt sẽ hỏi quyền dùng micro, hãy bấm Cho phép.

## 4. Đưa lên mạng bằng Netlify (miễn phí, không cần thẻ)

1. Đăng ký https://app.netlify.com/signup bằng GitHub.
2. Bấm **Add new project → Import an existing project → GitHub**, chọn repo `nguoi-ban-dong-hanh`. Không cần chỉnh cấu hình build, vì file `netlify.toml` đã có sẵn.
3. Ở mục **Environment variables**, thêm:
   - `ANAM_API_KEY`: API key của Anam
   - `ACCESS_CODE`: mã truy cập tự đặt
4. Bấm **Deploy**. Xong thì gửi người thân đường dẫn dạng `https://ten-trang.netlify.app/?code=MA_TRUY_CAP`.

Sửa biến môi trường xong phải vào **Deploys** và bấm **Trigger deploy** thì thay đổi mới có tác dụng.

## 4b. Hoặc dùng Vercel (cần xác thực số điện thoại)

1. Đăng ký https://vercel.com bằng GitHub (gói Hobby, miễn phí).
2. Bấm **Add New… → Project**, chọn repo `nguoi-ban-dong-hanh`, bấm **Import**. Không cần chỉnh Build Settings, vì file `vercel.json` đã cấu hình sẵn.
3. Mở mục **Environment Variables**, thêm:
   - `ANAM_API_KEY`: API key của Anam
   - `ACCESS_CODE`: mã truy cập tự đặt, ví dụ `ba-lan-7Kq29x`
4. Bấm **Deploy**. Xong thì gửi người thân đường dẫn dạng `https://ten-du-an.vercel.app/?code=ba-lan-7Kq29x`.

Sửa biến môi trường xong phải vào **Deployments** và bấm **Redeploy** thì thay đổi mới có tác dụng.

## 5. Hoặc dùng Render (cần thêm thẻ để xác minh)

Không cần biết dùng git, làm hết trên trình duyệt. Trước khi làm, hãy chuẩn bị sẵn API key của Anam.

**Bước 1: Đưa mã nguồn lên GitHub**
1. Tạo tài khoản ở https://github.com nếu chưa có.
2. Bấm dấu **+** ở góc trên bên phải, chọn **New repository**. Đặt tên `nguoi-ban-dong-hanh`, chọn **Private**, rồi bấm **Create repository**.
3. Trên trang vừa tạo, bấm **uploading an existing file**. Kéo thả **tất cả file bên trong** thư mục `nguoi-ban-dong-hanh`, gồm cả thư mục `public`. **Không** kéo file `.env`.
4. Bấm **Commit changes**.

**Bước 2: Tạo web trên Render**
1. Vào https://render.com, đăng nhập bằng tài khoản GitHub.
2. Bấm **New +** rồi chọn **Blueprint**, chọn repo `nguoi-ban-dong-hanh`. Render tự đọc file `render.yaml`, trong đó đã chọn sẵn máy chủ Singapore, gần Việt Nam.
3. Render sẽ hỏi giá trị cho các biến:
   - `ANAM_API_KEY`: API key của Anam
   - `ACCESS_CODE`: một mã khó đoán do bạn tự đặt, ví dụ `ba-lan-7Kq29x`

   Giọng tiếng Việt được server tự chọn. Muốn đổi giọng thì thêm `VOICE_ID_VI` (hoặc `VOICE_GENDER_VI=MALE`) ở mục **Environment** sau khi tạo xong.
4. Bấm **Apply**. Chờ vài phút, đến khi trạng thái hiện **Live**.

**Bước 3: Gửi đường dẫn cho người thân**

Render cho bạn một địa chỉ dạng `https://nguoi-ban-dong-hanh-xxxx.onrender.com`. Đường dẫn gửi đi phải có thêm mã truy cập ở cuối:

```
https://nguoi-ban-dong-hanh-xxxx.onrender.com/?code=ba-lan-7Kq29x
```

Mở đường dẫn này trên điện thoại hoặc máy tính bảng của ông bà, rồi **thêm vào màn hình chính** để lần sau chỉ cần chạm vào biểu tượng. Trên Chrome Android: nút ⋮ → Thêm vào màn hình chính. Trên Safari iPhone: nút Chia sẻ → Thêm vào MH chính.

**Lưu ý về gói miễn phí của Render**
- Nếu 15 phút không có ai dùng, web sẽ tạm ngủ. Lần mở tiếp theo phải chờ khoảng 1 phút mới hiện trang. Muốn web luôn sẵn sàng thì nâng lên gói trả phí của Render.
- Muốn đổi giọng, mã truy cập hay key: vào Render, chọn web của bạn, mở mục **Environment**, sửa rồi lưu. Render sẽ tự chạy lại.
- Không có ai dùng được nếu không có mã đúng. Ngoài ra web tự giới hạn tối đa 20 phiên mỗi giờ (`MAX_SESSIONS_PER_HOUR`) để không tiêu hết số phút Anam.

## 5b. Bản chỉ có giọng nói (không avatar)

Trang `/voice` (ví dụ `https://nguoi-ban-dong-hanh.netlify.app/voice?code=...`) là bản demo chỉ có giọng. ElevenLabs lo nghe (Speech to Text) và đọc (Text to Speech), còn Claude của Anthropic trả lời, gọi thẳng bằng API key của bạn. Không dùng ElevenLabs Agents.

- Giọng ElevenLabs theo miền Bắc / Trung / Nam, mô hình giọng mặc định là Eleven Flash v2.5, đổi bằng `ELEVEN_TTS_MODEL` (ví dụ `eleven_v4_turbo`).
- Bộ não chọn được: Claude Haiku 5.5 (nhanh) hoặc Claude Sonnet 5.5.
- Đọc ngay từng câu khi Claude viết xong câu đó, vừa nhận âm thanh vừa phát; người dùng có thể ngắt lời AI.
- Có đồng hồ đo độ trễ: từ lúc người dùng ngừng nói đến khi nghe AI trả lời. Khi chạy trên máy mình, thời gian từng lượt được ghi vào `docs/bao-cao/thoi-gian-tung-luot.csv` (không ghi nội dung trò chuyện).

Cách bật:
1. Chạy `npm install` (Netlify, Vercel và Render tự làm bước này).
2. Tạo API key ElevenLabs ở https://elevenlabs.io/app/settings/api-keys với quyền Text to Speech, Speech to Text và Voices (Read), điền vào `ELEVENLABS_API_KEY`.
3. Tạo API key Anthropic ở https://platform.claude.com/settings/keys, điền vào `ANTHROPIC_API_KEY`.
4. Chạy lại server (hoặc deploy lại), mở `/api/voice-diag` để kiểm tra riêng Claude, đọc và nghe.

Lưu ý: gói miễn phí của ElevenLabs không dùng được giọng trong Voice Library qua API, nên các giọng miền có thể cần gói trả phí. Nên đeo tai nghe nếu loa to làm AI nghe nhầm tiếng của chính mình.

## 6. Tùy chỉnh

| Muốn đổi | Sửa ở đâu |
|---|---|
| Tính cách, cách nói chuyện của AI | `prompts.js` |
| Lọc tiếng ồn | Người dùng chọn Vừa / Mạnh trên màn hình chính. Chỉnh độ nhạy trong `public/index.html` (`GATE_DB`). AI chờ nói xong mới đáp: `END_OF_SPEECH_SENSITIVITY` (mặc định 0.4, thấp hơn = chờ lâu hơn) |
| Giọng Bắc / Trung / Nam | Nhập giọng từ ElevenLabs vào Anam Lab (Thảo, Phương, Saigon Lily) là app tự nhận. Muốn chọn giọng khác thì đặt `VOICE_ID_VI_BAC`, `VOICE_ID_VI_TRUNG`, `VOICE_ID_VI_NAM` |
| Tên AI, giọng, gương mặt, mô hình | `.env` (trên Netlify: mục Environment variables). Ví dụ gương mặt châu Á: `AVATAR_NAME=Layla` hoặc `Bella` (nữ), `Kevin` kèm `VOICE_GENDER=MALE` (nam) |
| Màu sắc, chữ trên giao diện | `public/index.html` |

## 7. Gặp sự cố

| Hiện tượng | Cách xử lý |
|---|---|
| Nút bị mờ, có thông báo "Cần cài đặt thêm" | Kiểm tra `ANAM_API_KEY` và `VOICE_ID_VI` trong `.env`, rồi chạy lại `node server.js` |
| "API key không đúng" | Tạo lại key trong Anam Lab |
| "Đã hết số phút miễn phí" | Gói Free có 30 phút/tháng, chờ tháng sau hoặc nâng gói |
| AI nghe tiếng Việt không đúng | Đảm bảo đang bấm nút "Trò chuyện bằng Tiếng Việt"; server gửi `languageCode: "vi"` cho Anam |
| AI nói tiếng Việt bị lơ lớ | Đổi `VOICE_ID_VI` sang giọng Việt khác |
| Không có tiếng hoặc micro | Kiểm tra quyền micro của trình duyệt (biểu tượng ổ khóa cạnh địa chỉ web) và âm lượng máy |

Đây là trợ lý AI, không thay thế bác sĩ, chuyên gia tâm lý hay người thân.
