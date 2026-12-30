# Üçüncü Taraf Bileşenler ve Lisans Bildirimleri

DeXLink, aşağıdaki açık kaynaklı projelerden ve araçlardan yararlanır. Her bileşenin kendi lisans hükümleri saklıdır.

---

## Paket İçine Dahil Edilen İkili (Binary) Bileşenler

### 1. scrcpy (`scrcpy-server-v5.2`)
- **Dosya:** `resources/scrcpy-server-v5.2`
- **Kaynak:** https://github.com/Genymobile/scrcpy
- **Telif Hakkı:** Copyright (C) 2018 Genymobile, Copyright (C) 2018-2026 Romain Vimont
- **Lisans:** Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0)
- **Not:** `scrcpy-server` değiştirilmeden (orijinal resmi sürüm olarak) dahil edilmiştir.

### 2. Android SDK Platform-Tools (`adb`)
- **Dosyalar:**
  - `resources/platform-tools/adb.exe`
  - `resources/platform-tools/AdbWinApi.dll`
  - `resources/platform-tools/AdbWinUsbApi.dll`
- **Kaynak:** https://developer.android.com/tools/releases/platform-tools
- **Telif Hakkı:** Copyright (C) The Android Open Source Project / Google LLC
- **Lisans:** Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

---

## Kullanılan Çerçeveler ve Kütüphaneler

| Bileşen | Kullanım | Lisans | Bağlantı |
| :--- | :--- | :--- | :--- |
| **Tauri v2** | Masaüstü kabuğu & WebView2 köprüsü | Apache-2.0 / MIT | https://tauri.app |
| **React** | Arayüz kütüphanesi | MIT | https://react.dev |
| **Vite** | Frontend derleme aracı | MIT | https://vite.dev |
| **Lucide Icons** | Arayüz ikon seti | ISC | https://lucide.dev |
| **tokio** | Asenkron Rust çalışma zamanı | MIT | https://tokio.rs |
| **tokio-tungstenite** | Yerel WebSocket akış köprüsü | MIT | https://github.com/snapview/tokio-tungstenite |
| **serde / serde_json** | Veri serileştirme | MIT / Apache-2.0 | https://serde.rs |
| **reqwest** | İsteğe bağlı sunucu indirme istemcisi | MIT / Apache-2.0 | https://github.com/seanmonstar/reqwest |
| **arboard** | Çapraz platform pano senkronizasyonu | MIT / Apache-2.0 | https://github.com/1Password/arboard |
| **dirs** | Windows kullanıcı klasör yolları | MIT / Apache-2.0 | https://github.com/dirs-dev/dirs-rs |
| **rand** | Rastgele token ve `scid` üretimi | MIT / Apache-2.0 | https://github.com/rust-random/rand |
| **base64** | Ekran görüntüsü çözme | MIT / Apache-2.0 | https://github.com/marshallpierce/rust-base64 |

---

## Marka ve Bağlantısızlık Bildirimi

DeXLink bağımsız bir açık kaynak projesidir; **Samsung Electronics Co., Ltd.**, **Genymobile** veya **Google LLC** ile herhangi bir resmi bağlantısı, ortaklığı veya sponsorluğu yoktur.

"Samsung" ve "Samsung DeX", Samsung Electronics Co., Ltd.'nin tescilli ticari markalarıdır. "Android", Google LLC'nin ticari markasıdır.
