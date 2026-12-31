# DeXLink

Samsung telefon ve tabletlerin **DeX / Masaüstü Modu** deneyimini **Windows** bilgisayarlarda kablolu (USB) ve kablosuz (Wi-Fi / Miracast) olarak, düşük gecikmeyle ve sade bir arayüzle kullanmanızı sağlayan açık kaynaklı masaüstü uygulaması.

**Tauri v2 + Rust (`tokio`)** ve donanım hızlandırmalı **WebCodecs** ile geliştirilmiştir.

---

## Özellikler

- **Kablolu (USB) & Kablosuz (Wi-Fi) Modları**
  - **USB:** Tak-çalıştır düşük gecikmeli bağlantı, çoklu cihaz seçici (telefon + tablet).
  - **DeXLink Wi-Fi:** Tek tıkla USB'den Wi-Fi'ye geçiş (`adb tcpip 5555`), otomatik mDNS cihaz keşfi, manuel `IP:Port` bağlantısı ve Android 11+ eşleştirme kodu.
  - **Kablosuz DeX Alıcısı (Miracast):** Windows'un yerleşik Kablosuz Ekran alıcısını tek tıkla açarak cihazın *Kablosuz DeX* menüsünde görünür olmasını sağlar.
- **Esnek Görüntü & Akış Ayarları**
  - **Çözünürlük:** `720p`, `1080p`, `2K (1440p)`, `4K (2160p)` (Windows %125/%150 DPI ölçeklendirmesinden etkilenmez).
  - **FPS:** `30`, `60`, `90`, `120` FPS.
  - **DPI, Bitrate (8–32 Mbps) ve Codec (H.264 / H.265)**.
  - **Hızlı Profiller:** `Full HD`, `2K`, `120 FPS` + *DeX Masaüstü* / *Ekran Yansıtma* geçişi.
  - **Android 17+ Desteği:** Desteklenen cihazlarda yerel `vd_desktop_mode=true` otomatik etkinleşir.
  - **One UI 8.0 Uyumluluğu:** Samsung `libstagefright` (`ACodec::reconfigEncoder4OtherApps`) stack taşmasını önleyen minimal sunucu komut satırı.
- **Masaüstü Deneyimi**
  - **Türkçe Klavye Desteği:** `ğ, ü, ş, ı, İ, ö, ç` karakterlerini doğrudan UTF-8 metin olarak iletir; kısayollar (`Ctrl+C/V/A`, `Esc`, `Alt+Tab`) ve fare tekerleği doğal çalışır.
  - **Ses Aktarımı:** Düşük gecikmeli Opus 48 kHz ses (WebCodecs + Web Audio).
  - **Çift Yönlü Pano:** PC ve cihaz arasında otomatik senkronizasyon (`arboard`).
  - **Dosya Transferi:** Sürükle-bırak ile `/sdcard/Download` klasörüne gönderim ve yerleşik Dosya Gezgini.
  - **Ekran Görüntüsü & AMOLED Koruması:** Tek tıkla PNG kayıt (`Resimler\DeXLink`) ve telefon ekranını kapatma.
  - **Tek Tık DeX Optimizasyonu & Geri Alma:** Serbest pencere ve masaüstü ayarlarını uygular ve istenildiğinde güvenle varsayılana geri alır.
- **Sade Arayüz**
  - Açık (*Daylight Stone*) ve Koyu (*Matte Carbon*) tema desteği.
  - ~10 MB tek `.exe`, düşük RAM kullanımı (~30 MB).

---

## Gereksinimler

- **Windows 10 / 11** (x64)
- **Microsoft Edge WebView2** (Windows 11'de yerleşik olarak gelir)
- Samsung/Android cihazda **Geliştirici Seçenekleri → USB Hata Ayıklama** açık olmalıdır
- *ADB (`adb.exe`) ve `scrcpy-server-v5.2` proje içine (`resources/`) dahildir; ayrıca Android Studio kurmanıza gerek yoktur.*

---

## Kurulum ve Çalıştırma

### Hızlı Başlatma (Derlenmiş Sürüm)
GitHub'da **Code → Download ZIP** ile projeyi indirin ve ZIP dosyasının tamamını çıkarın.
Ana klasördeki `DeXLink.bat` dosyasına veya `src-tauri/target/release/dexlink.exe` dosyasına çift tıklayın.
Uygulamayı taşırken `release` klasörünü içindeki `WebView2Loader.dll` ve `_up_` klasörüyle birlikte kopyalayın.

### Kaynak Koddan Derleme
Gereksinimler: **Node.js 20+**, **Rust (stable)**

```bash
npm install
npm run build:renderer
cargo build --release --manifest-path src-tauri/Cargo.toml
```

> **Windows (`x86_64-pc-windows-gnu`) Notu:** Proje klasörü adında boşluk varsa (`Samsung dex` gibi), `windres` aracı hata verebilir. Klasörü boşluksuz bir yola taşıyın veya Windows 8.3 kısa yolunu kullanın.

### Birim Testleri
```bash
cargo test --manifest-path src-tauri/Cargo.toml
npm run typecheck
```

---

## Proje Yapısı

```text
├── src/                  # React + TypeScript arayüzü ve WebCodecs motoru
│   ├── api/bridge.ts     # Tauri v2 IPC ve sürükle-bırak köprüsü
│   ├── components/       # SessionView (canlı akış) ve FileDrawer (dosya gezgini)
│   ├── decoder/          # Donanım hızlandırmalı H.264/H.265 ve Opus çözücüleri
│   └── input/            # Fare, tekerlek ve Türkçe klavye yönlendirmesi
├── src-tauri/            # Rust (tokio) arka plan servisi
│   └── src/
│       ├── adb.rs        # ADB, mDNS, kablosuz bağlantı, dosya ve DeX ayarları
│       ├── server.rs     # scrcpy-server v5.2 yönetimi
│       ├── protocol.rs   # v5.2 ikili akış ayrıştırıcı ve kontrol kodlayıcı
│       ├── stream_ws.rs  # Yerel (127.0.0.1) token korumalı WebSocket köprüsü
│       └── main.rs       # Tauri komutları ve pano senkronizasyonu
├── resources/            # Paketlenmiş bağımlılıklar (scrcpy-server + platform-tools)
├── LICENSE               # Apache License 2.0
└── THIRD_PARTY_NOTICES.md
```

---

## Altyapı ve Kullanılan Açık Kaynak Bileşenler

DeXLink, aşağıdaki açık kaynaklı teknolojilerin üzerine inşa edilmiştir. Tüm bileşenlerin detaylı telif ve lisans bilgileri için **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)** dosyasına bakın.

| Bileşen | Rolü | Lisans |
| :--- | :--- | :--- |
| **[scrcpy (`scrcpy-server v5.2`)](https://github.com/Genymobile/scrcpy)** | Android ekran/ses yakalama ve kontrol sunucusu (Genymobile / Romain Vimont) | Apache-2.0 |
| **[Android SDK Platform-Tools (`adb`)](https://developer.android.com/tools/releases/platform-tools)** | USB/Wi-Fi cihaz iletişimi ve dosya aktarımı (Google LLC) | Apache-2.0 |
| **[Tauri v2](https://tauri.app)** | Hafif masaüstü kabuğu ve WebView2 entegrasyonu | Apache-2.0 / MIT |
| **[React](https://react.dev) & [Vite](https://vite.dev)** | Arayüz ve derleme araçları | MIT |
| **[Lucide Icons](https://lucide.dev)** | İkon seti | ISC |
| **Rust ekosistemi (`tokio`, `tokio-tungstenite`, `arboard`, `reqwest`, `serde`)** | Asenkron ağ, pano ve veri işleme | MIT / Apache-2.0 |

---

## Yasal Uyarı ve Marka Bildirimi

Bu proje bağımsız bir açık kaynak çalışmasıdır; **Samsung Electronics Co., Ltd.**, **Genymobile** veya **Google LLC** ile herhangi bir resmi bağlantısı, ortaklığı veya onayı yoktur.

- **Samsung** ve **Samsung DeX**, Samsung Electronics Co., Ltd.'nin ticari markalarıdır.
- **Android**, Google LLC'nin ticari markasıdır.
- Dahil edilen `scrcpy-server` ve Android Platform-Tools (`adb`) ikili dosyaları kendi **Apache License 2.0** lisansları kapsamında değiştirilmeden dağıtılmaktadır.

---

## Lisans

Bu proje **Apache License 2.0** ile lisanslanmıştır. Ayrıntılar için [LICENSE](LICENSE) dosyasına bakın.
