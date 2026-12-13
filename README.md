# Zeroshot Kit

Zeroshot 17.8.0’ın `software-change` akışında yazar ve inceleyicileri canlı abonelik kotasına ve etkin OpenRouter bağlantılarına göre seçer. Yazar tamamladıktan sonra modelsiz test kapısı çalışır. Başarılı test incelemeleri açar. Başarısız testin çıktısı bir sonraki yazar turuna gider. Kabul ve kod incelemeleri aynı şeridi kullanabilir. İnceleyicinin sağlayıcı ailesi yazardan farklı olmalıdır.

## Kurulum ve kullanım

Windows’ta Node.js 24.14, yerel Zeroshot 17.8.0 ve CodexBar `quota-live.cmd` gerekir. Varsayılan komut `D:/devhome/zeroshot/node_modules/.bin/zeroshot.cmd`, yapılandırma `D:/devhome/zeroshot/config`, durum dizini `D:/devhome/zeroshot/state`. `zs-kit.config.json` içindeki `extraPath` dizisi MinGit 2.56.1, PowerShell 7.7.1 ve Pi 1.10.0 komut dizinlerini bu sırayla Zeroshot alt sürecinin `PATH` başına ekler. Göreli yollar config dosyasına göre çözülür. Kit için Node paketi kurulumu gerekmez.

```powershell
node bin/zs-run.mjs --cwd D:\devhome\zeroshot-trial\sandbox --input fixtures\input.json --title 'Slugify' --dry-run
```

`--dry-run` planı oluşturur ve `runs/<UTC zaman damgası>/` altına `graph.json`, `runtime.json` ve `decision.json` yazar. Varsayılan kota kaynağı `quota-live` komutudur. Yalnız kuru koşuda, bu komutun biçimindeki test verisi `--quota-file <dosya>` ile okunabilir. `--config <dosya>` başka bir yapılandırma seçer. Ön plan koşusu NDJSON akışını `run.jsonl` dosyasına yazar ve terminal sonucu ile bildirilen `tokenUsage` verisini karar dosyasına ekler. Yazar veya farklı aileden inceleyici seçilemezse çıkış kodu `3` olur. `postmortem` config üzerinden açılabilir.

Abonelik şeritlerinde genel kullanım sınırları 5 saat için %80 ve haftalık %95’tir. Config veya şerit başına `thresholds` ile değiştirilebilir. Önce küçük `priority` değeri, sonra yaklaşan haftalık sıfırlama ve kota yükü dikkate alınır. Claude Sonnet yalnızca yedek inceleyicidir. Sırası `90`, sınırları 5 saat için %40 ve haftalık %60’tır.

## OpenRouter

`or-deepseek-flash` ve `or-glm-flash` örnekleri varsayılan olarak kapalıdır. Kullanacağın şeritte `enabled: true` ayarla. `OPENROUTER_API_KEY` alanı ortamda veya Zeroshot’un yerel bağlantı deposunda mevcut olmalı. Anahtarı kendin kaydetmek için Zeroshot’un kullandığı aynı config ve state dizinleriyle şu komutu çalıştır. Zeroshot değeri etkileşimli olarak ister. OpenRouter panelinde o anahtar için bir dolar harcama limiti belirle. [Zeroshot bağlantı belgeleri](https://raw.githubusercontent.com/the-open-engine/zeroshot/main/docs/concepts/runtimes-and-connections.md)

```powershell
$env:ZEROSHOT_CONFIG_DIR = 'D:/devhome/zeroshot/config'
$env:ZEROSHOT_STATE_DIR = 'D:/devhome/zeroshot/state'
& 'D:/devhome/zeroshot/node_modules/.bin/zeroshot.cmd' connection set openrouter --field OPENROUTER_API_KEY
```

`subscription-first` varsayılan yazar politikasıdır. Uygun abonelik yazarı bulunmadığında kullandıkça öde şeridine geçilir. `--worker-policy payg-first` etkin ve bağlantısı hazır OpenRouter yazarı varsa onu tercih eder. İnceleyiciler varsayılan `reviewerPolicy: "subscription-only"` ayarıyla abonelikten seçilir. `"allow-payg"` ayarıyla, inceleyici rolü verilen kullandıkça öde şeritleri de aday olabilir. Runtime dosyası bağlantı alanının adını taşır.

`pi/openrouter` sağlayıcının `<yayıncı>/<model>` kimliğini kullanır. Zeroshot kimliği sağlayıcıya iletir. Örnek model kimliklerinin canlı OpenRouter kataloğundaki erişilebilirliği sınanmadı. `contextWindow` ve `maxTokens` alanları verilirse bağlamaya aktarılır. Pi adaptöründe bu limitler özel `gateway` model tanımı için kullanılır. [Zeroshot adaptör belgeleri](https://raw.githubusercontent.com/the-open-engine/zeroshot/main/docs/project/harness-adapters.md)

## Git teslimi ve paralel koşular

```powershell
node bin/zs-run.mjs --cwd D:\repos\app --input fixtures\input.json --delivery push --worktree
node bin/zs-run.mjs --cwd D:\repos\app --input fixtures\input.json --delivery pull_request --worktree --no-pr-feedback
node bin/zs-run.mjs --cwd D:\repos\app --input fixtures\input.json --worktree --worktree-base remote --detach
```

`--delivery` varsayılan olarak `none` kullanır. `push` dalı gönderir, `pull_request` ayrıca PR açar. Yerel teslim bağlı ve commit’li bir dal, temiz checkout ve erişilebilir uzak depo gerektirir. `--worktree` yeni bir dal ve ayrı çalışma ağacı açar. `--worktree-base local` yerel HEAD’i, `remote` dalın upstream’ini temel alır. Worktree yalnız commit’li dosyaları içerir. `--no-pr-feedback` PR yorumlarının otomatik onarım döngüsüne alınmasını kapatır. Test kapısı her modda yazar ile incelemeler arasında çalışır. [Zeroshot Git teslimi belgeleri](https://raw.githubusercontent.com/the-open-engine/zeroshot/main/docs/guides/forge-delivery.md)

`decision.json` teslim modunu, ön plan koşusunda bildirildiyse dal ve PR bağlantısını, `--detach` ile gönderim makbuzundan alınan `runId` değerini içerir. `--detach` için `--worktree` gerekir. Ayrık koşuyu `zeroshot status RUN_ID` ile kontrol edebilirsin.

```json
[
  { "title": "Ayrıştırıcıyı güncelle", "input": "inputs/parser.json", "cwd": "D:/repos/app" },
  { "title": "Dokümanları güncelle", "input": "inputs/docs.json", "cwd": "D:/repos/app" }
]
```

`node bin/zs-batch.mjs --tasks tasks.json` her görev için ayrı worktree kullanır. Göreli `cwd` ve `input` yolları görev dosyasının klasöründen çözülür. Bir batch tek kota ölçümü kullanır ve varsayılan olarak toplam iki, yazar şeridi başına bir koşu ayırır. `maxParallelRuns` ve `maxParallelPerLane` sınırları o batch için geçerlidir. Dolu yazar şeridinden sonra sıradaki uygun şerit denenir. Fazla görevler `runs/batch-<UTC zaman damgası>/batch.json` içinde `bekliyor` olarak kalır. Başlatılanları izledikten sonra bekleyen görevleri yeni bir görev dosyasıyla gönder.

Koşuları görüntülemek için yukarıdaki config ve state ortam değişkenleriyle `& 'D:/devhome/zeroshot/node_modules/.bin/zeroshot.cmd' ui` çalıştır. [Zeroshot izleme belgeleri](https://raw.githubusercontent.com/the-open-engine/zeroshot/main/docs/guides/observe-and-control.md)

## Test komutu

Tekil koşuya test komutunu doğrudan verebilirsin. Kapı bu komutu çalışma alanının kökünden çalıştırır.

```powershell
node bin/zs-run.mjs --cwd D:\repos\app --input fixtures\input.json --test-command 'npm --prefix web test' --test-timeout 120
```

Toplu koşuda aynı ayarlar görev öğesinde `"testCommand": "npm --prefix web test"` ve `"testTimeout": 120` olarak verilir. Dışarıdan komut verildiğinde kapı `zs-kit.json` ve `package.json` dosyalarını okumaz. `--test-timeout` ve `testTimeout` isteğe bağlıdır ve komutla birlikte kullanılır.

Hedef deponun kökünde isteğe bağlı bir `zs-kit.json` kullan:

```json
{
  "testCommand": "npm test",
  "timeoutSec": 120
}
```

Varsayılan zaman aşımı 600 saniyedir. `zs-kit.json` bulunamazsa kapı `package.json` içindeki `scripts.test` için `npm test` çalıştırır. İki kaynak da komut sağlamazsa kapı `no test command configured` mesajıyla geçer. `decision.json` içindeki `testCommandSource` alanı, planlama sırasında `cli`, `zs-kit.json`, `package.json` veya `none` değerini kaydeder. Dosya tabanlı komutu kapı çalıştığı anda kendi çalışma alanından okur. Komut hedef deponun kabuğunda çalışır. Çıktının son bölümü, komut ve çıkış durumuyla birlikte en fazla 6000 karakter olarak kaydedilir. Windows `.cmd` sarmalayıcılarında komut satırı argümanları çift tırnak, yüzde işareti veya satır sonu içeremez.

Kit testlerini `npm test` ile çalıştır. Alt süreç izinleri kısıtlıysa `node --test --test-isolation=none test/kit.test.mjs test/launch.test.mjs` süreç başlatmayan testleri çalıştırır.
