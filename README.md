# Zeroshot Kit

Zeroshot 17.8.0’ın `software-change` akışında yazar ve inceleyicileri canlı abonelik kotasından seçer. Yazar tamamladıktan sonra modelsiz test kapısı çalışır. Başarılı test incelemeleri açar. Başarısız testin çıktısı bir sonraki yazar turuna gider. İki inceleme aynı lane’i kullanabilir, ancak inceleyicinin sağlayıcı ailesi yazardan farklı olmalıdır.

## Kurulum ve kullanım

Windows’ta Node.js 24.14, Git 2.56, yerel Zeroshot 17.8.0 ve CodexBar `quota-live.cmd` gerekir. `zs-kit.config.json` içindeki `zeroshotCmd`, `mingitDir`, `zeroshotConfigDir`, `zeroshotStateDir` ve `quotaCmd` yollarını kurulumuna göre düzenle. Göreli yollar config dosyasına göre çözülür. Sarmalayıcı MinGit’i Zeroshot’un `PATH` başına ekler ve iki Zeroshot dizinini ortam değişkeni olarak geçirir. Node paketi kurulumu gerekmez.

```powershell
node bin/zs-run.mjs --cwd D:\devhome\zeroshot-trial\sandbox --input fixtures\input.json --title 'Slugify' --dry-run
```

`--dry-run` canlı kotayı okur, planı oluşturur ve `runs/<UTC zaman damgası>/` altına `graph.json`, `runtime.json` ve `decision.json` yazar. `--config <dosya>` ile başka bir yapılandırma kullanılabilir. `--dry-run` çıkarıldığında Zeroshot çalışır, NDJSON `run.jsonl` dosyasına da yazılır, terminal sonucu ve bildirilen `tokenUsage` karar dosyasına eklenir. Kota doğrulanamazsa veya bağımsız inceleyici bulunamazsa çıkış kodu `3` olur. Claude lane’i varsayılan olarak kapalıdır. `postmortem` config üzerinden açılabilir.

## Test komutu

Hedef deponun kökünde isteğe bağlı bir `zs-kit.json` kullan:

```json
{
  "testCommand": "npm test",
  "timeoutSec": 120
}
```

`timeoutSec` varsayılan olarak 600 saniyedir. `zs-kit.json` bulunamazsa kapı `package.json` içindeki `scripts.test` için `npm test` çalıştırır. İki kaynak da komut sağlamazsa kapı `no test command configured` mesajıyla geçer. Komut hedef deponun kabuğunda çalışır. Çıktının son bölümü, komut ve çıkış durumuyla birlikte en fazla 6000 karakter olarak kaydedilir. Windows `.cmd` sarmalayıcılarında komut satırı argümanları çift tırnak, yüzde işareti veya satır sonu içeremez.

Kit testlerini `npm test` ile çalıştır. Alt süreç izinleri kısıtlıysa `node --test --test-isolation=none test/kit.test.mjs` süreç başlatmayan testleri çalıştırır.
