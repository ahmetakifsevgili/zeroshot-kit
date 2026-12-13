# Zeroshot Kit

Zeroshot 17.8.0’ın `software-change` akışında yazar ve inceleyicileri canlı abonelik kotasına ve etkin OpenRouter bağlantılarına göre seçer. Yazar tamamladıktan sonra modelsiz test kapısı çalışır. Başarılı test incelemeleri açar. Başarısız testin çıktısı bir sonraki yazar turuna gider. Kabul ve kod incelemeleri aynı şeridi kullanabilir. İnceleyicinin sağlayıcı ailesi yazardan farklı olmalıdır.

## Kurulum ve kullanım

Windows’ta Node.js 24.14, yerel Zeroshot 17.8.0 ve CodexBar `quota-live.cmd` gerekir. Varsayılan komut `D:/devhome/zeroshot/node_modules/.bin/zeroshot.cmd`, yapılandırma `D:/devhome/zeroshot/config`, durum dizini `D:/devhome/zeroshot/state`. `zs-kit.config.json` içindeki `extraPath` dizisi MinGit 2.56.1, PowerShell 7.7.1 ve Pi 1.10.0 komut dizinlerini bu sırayla Zeroshot alt sürecinin `PATH` başına ekler. Göreli yollar config dosyasına göre çözülür. Kit için Node paketi kurulumu gerekmez.

```powershell
node bin/zs-run.mjs --cwd D:\devhome\zeroshot-trial\sandbox --input fixtures\input.json --title 'Slugify' --dry-run
```

`--dry-run` planı oluşturur ve `runs/<UTC zaman damgası>/` altına `graph.json`, `runtime.json` ve `decision.json` yazar. Varsayılan kota kaynağı `quota-live` komutudur. Yalnız kuru koşuda, bu komutun biçimindeki test verisi `--quota-file <dosya>` ile okunabilir. `--config <dosya>` başka bir yapılandırma seçer. Ön plan koşusu NDJSON akışını `run.jsonl` dosyasına yazar ve terminal sonucu ile bildirilen `tokenUsage` verisini karar dosyasına ekler. Yazar veya farklı aileden inceleyici seçilemezse çıkış kodu `3` olur. `postmortem` config üzerinden açılabilir.

## Risk ve kota seçimi

`--risk small|normal|critical` görev riskini belirler. Varsayılan `normal` değeridir. Hedefleri `--targets src/main.mjs --targets src/session.mjs` veya virgülle ayrılmış bir liste olarak ver. Dört veya daha fazla hedef ya da yol içinde `auth`, `payment`, `migration`, `schema`, `permissions`, `security`, `session` veya `billing` eşleşmesi riski her durumda `critical` yapar. Batch görevleri aynı alanları `risk` ve `targets` (dizi) olarak kabul eder. Hesaplanan sınıf karar dosyasında `risk` alanına yazılır.

Abonelik şeritleri yalnızca `quota-live` satırı `OK` olduğunda aday olur. Genel kullanım sınırları 5 saat için %80 ve haftalık %95’tir. Config veya şerit başına `thresholds` ile değiştirilebilir. 120 saniyeden eski veya geleceğe ait ölçümler ve kapanmış pencereler elenir. Bir kota engeli için yeterli sıfırlama bilgisi varsa `next`, farklı ailelerden bir yazar ve inceleyicinin yeniden birlikte seçilebileceği tahmini en erken UTC zamanıdır. CLI bu zamanı da gösterir.

Kritik görevlerde yüksek `tier` önceliklidir ve varsayılan tier 1’dir. `strong: true` abonelik şeridinin 5 saatlik kullanımı en fazla %50, haftalık kullanımı en fazla %70 olabilir. Aksi durumda gerekçe `strong-reserve` olur. Yazarın ödeme tercihi, uygun şeritler arasındaki seçime uygulanır. Her rol içinde sıralama kritik görevlerde tier ile başlar, ardından küçük `priority`, kalibre edilmiş başarı oranı, gözlenen maliyet, 24 saat içinde haftalık sıfırlama (kullanım en fazla %90 ise), kullanım baskısı ve config sırası gelir.

`agy-claude-sonnet` ve `agy-claude-opus` yazar veya inceleyici olabilir. İkisi de `antigravity-claude` kota satırını ve `anthropic` ailesini kullanır. Claude Code üzerindeki `claude-sonnet`, ayrı `claude` satırından seçilen yedek inceleyicidir. Sırası `90`, sınırları 5 saat için %40 ve haftalık %60’tır. Aile kontrolü üç Claude şeridini birbiriyle eşleştirmez.

Ön plan koşusundan önce ve sonra kota okunur. Aynı pencerenin geçerli kaldığı ve kullanımın düşmediği ölçümlerde `quotaDelta.worker` ve `quotaDelta.reviewer` alanları `five` ve `week` değişimlerini yüzde puan olarak saklar. Geçersiz pencerenin farkı `null` olur. Değerler sağlayıcının paylaşılan kullanımını ölçer. Yazar ve inceleyici aynı kota satırındaysa rol farkları atlanır. Ayrık ve batch koşularında `quotaDelta` kaydedilmez.

Kit her şerit, rol ve risk için son 40 terminal kararı kullanır. Başarı, `succeeded` sonucunun akışta gözlenen tek bir yazar çalıştırmasıyla alınmasıdır. Her iki seçili rol için bu koşu sonucu kullanılır. Başarısız terminal sonuçlar negatif sayılır. Yazar turu kanıtı bulunmayan başarılı eski kayıtlar başarı oranına girmez. En az beş değerlendirilebilir sonuçta başarı %60’ın altındaysa gerekçe `low-acceptance` olur. Her iki kota penceresi için en az üç geçerli fark ölçüldüğünde medyan hesaplanır. Medyanın 1,5 katı, ilgili pencerenin kalan 80 veya 95 puanlık payını aşarsa gerekçe `reserve` olur. Başarı ve gözlenen maliyet, ilgili ölçüme bütün rol adayları sahipse sıralamada kullanılır.

### Team-runtime taşıma tablosu

| Team-runtime | Zeroshot Kit |
| --- | --- |
| `parseLive`, `usable` | `parseQuota`, `freshQuota`, `quotaEligibility`. Kota satırları sağlayıcıya göre ayrı doğrulanır. |
| `sample` | `sampleQuota` ve ön plan koşusunun `quotaDelta` alanı. |
| `classify` | `classifyRisk` ve tekil/batch görev girdileri. |
| `learning`, `stats` | `readHistory`, `laneStats` ve Zeroshot akışından alınan `firstPass`. |
| `rank`, `tierFor`, `isStrong`, `strongHeadroom` | Rol bazlı yapılandırılabilir sıralama, kota rezervleri ve `next`. |
| `authors`, `poolFor` | Config rolleri ve yazarla farklı aileden inceleyici seçimi. |
| Planlama, kontrollü yazım rolleri, el değiştirme geçmişi ve düzeltmede eski yazarı tercih etme | Kit tek koşuda sabit bir yazar ve inceleyici seçer. Bu orkestratör durumları ve planlama profilleri taşınmadı. |

## OpenRouter

`or-deepseek-flash` ve `or-glm-flash` örnekleri varsayılan olarak kapalıdır. Kullanacağın şeritte `enabled: true` ayarla. `OPENROUTER_API_KEY` alanı ortamda veya Zeroshot’un yerel bağlantı deposunda mevcut olmalı. Anahtarı kendin kaydetmek için Zeroshot’un kullandığı aynı config ve state dizinleriyle şu komutu çalıştır. Zeroshot değeri etkileşimli olarak ister. OpenRouter panelinde o anahtar için bir dolar harcama limiti belirle. [Zeroshot bağlantı belgeleri](https://raw.githubusercontent.com/the-open-engine/zeroshot/main/docs/concepts/runtimes-and-connections.md)

```powershell
$env:ZEROSHOT_CONFIG_DIR = 'D:/devhome/zeroshot/config'
$env:ZEROSHOT_STATE_DIR = 'D:/devhome/zeroshot/state'
& 'D:/devhome/zeroshot/node_modules/.bin/zeroshot.cmd' connection set openrouter --field OPENROUTER_API_KEY
```

`subscription-first` varsayılan yazar politikasıdır. Uygun abonelik yazarı bulunmadığında kullandıkça öde şeridine geçilir. `--worker-policy payg-first` etkin ve bağlantısı hazır OpenRouter yazarı varsa onu tercih eder. İnceleyiciler varsayılan `reviewerPolicy: "subscription-only"` ayarıyla abonelikten seçilir. `"allow-payg"` ayarıyla, inceleyici rolü verilen kullandıkça öde şeritleri de aday olabilir. Runtime dosyası bağlantı alanının adını taşır.

`pi/openrouter` sağlayıcının `<yayıncı>/<model>` kimliğini kullanır. Zeroshot kimliği sağlayıcıya iletir. Örnek model kimliklerinin canlı OpenRouter kataloğundaki erişilebilirliği sınanmadı. `contextWindow` ve `maxTokens` alanları verilirse bağlamaya aktarılır. Pi adaptöründe bu limitler özel `gateway` model tanımı için kullanılır. [Zeroshot adaptör belgeleri](https://raw.githubusercontent.com/the-open-engine/zeroshot/main/docs/project/harness-adapters.md)

Kullandıkça öde şeridi olan koşularda `estimatedCostUsd`, Zeroshot’un bildirdiği giriş, çıkış ve önbellekten okunan token sayısını OpenRouter’ın liste fiyatlarıyla çarpar. Önbellek okuma fiyatı yoksa giriş fiyatı uygulanır. Fiyatın alınma zamanı `pricingCollectedAt` alanındadır. Herkese açık katalog anahtarsız okunur ve 24 saat `runs/.cache/` altında tutulur. Abonelik ve ücretli şeritler birlikte kullanıldığında `costEstimateScope: "run-tokens-at-payg-rates"`, toplam tokenların ücretli modelin fiyatına göre değerlendirildiğini belirtir. Eksik token veya fiyat verisinde tahmin `null` olur ve `costEstimateReason` yazılır. Fiyat hizmetindeki hata koşunun sonucunu etkilemez. [OpenRouter model fiyat kataloğu](https://openrouter.ai/api/v1/models)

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

Kit testlerini `npm test` ile çalıştır. Alt süreç izinleri kısıtlıysa `node --test --test-isolation=none test/kit.test.mjs test/launch.test.mjs test/routing.test.mjs` süreç başlatmayan testleri çalıştırır.

## Worktree temizliği (`zs-clean`)

Zeroshot `--worktree` koşularında `state-worktrees\<runId>` çalışma ağaçlarını koşu bitince bırakır. `bin/zs-clean.mjs` her klasörü `runs/*/decision.json` ve `runs/*/run.jsonl` kayıtlarıyla eşleştirir; durum, teslim, yaş, gerçek yol sınırı (`fs.realpath`), kaynak depo (`git rev-parse --git-common-dir`), uzak izleme dalı `HEAD` teslimi ve commit'lenmemiş değişiklikleri salt okunur `git --no-optional-locks` çağrılarıyla kontrol eder.

```powershell
node bin/zs-clean.mjs
node bin/zs-clean.mjs --log
node bin/zs-clean.mjs --apply
node bin/zs-clean.mjs --apply --older-than 7
node bin/zs-clean.mjs --apply --force-dirty
```

Varsayılan mod **salt okunur listeleme** (`dry-run`) yapar; hiçbir klasör silinmez ve kayıt dosyası yazılmaz (`--log` verilirse dry-run raporu da kaydedilir). `--apply` verildiğinde silme işlemi yalnız `git -C <kaynak depo> worktree remove <yol>` (yalnız `--force-dirty` ile `--force`) ile yapılır; `git worktree prune` çağrılmaz ve yerel/uzak dallar silinmez. `--apply` veya `--log` koşuları `runs/clean-<UTC zaman damgası>.json` dosyasına kaydedilir.

Silme kuralları (tümü birlikte sağlanmalı):
- Worktree'nin `fs.realpath` ile çözülen gerçek yolu, `worktrees-dir` kökünün gerçek yolunun altında olmalı.
- Koşu kit kayıtlarıyla eşleşmiş ve durumu `succeeded` olmalı. Aynı `runId` için birden çok kayıt varsa en yeni kayıt esas alınır; kayıtlardan biri bile `succeeded` değilse veya kayıtlar çelişiyorsa (`çelişkili koşu kaydı`) korunur. Çalışan (`running`), başarısız (`failed`) veya eşleşmeyen (`bilinmiyor`) koşular asla silinmez.
- Çalışma ağacı geçerli bir bağlı git worktree olmalı ve `HEAD` ayrık (detached) olmamalı.
- Teslim `push` veya `pull_request` ise `branch.<dal>.remote` geçerli bir uzak depo göstermeli (boş veya `.` ise korunur), `git ls-remote <remote> refs/heads/<dal>` ile alınan uzak SHA yerelde bulunmalı (yoksa `uzak commit yerelde yok` gerekçesiyle korunur, `git fetch` yapılmaz) ve `git merge-base --is-ancestor HEAD <uzakSHA>` doğrulanmalı.
- Teslim `none` ise `--older-than <gün>` verilmiş ve yuvarlanmamış ham yaş ≥ gün olmalı. Teslim alanı eksikse `bilinmiyor` sayılır ve korunur.
- Çalışma ağacında commit'lenmemiş değişiklik olmamalı (varsa `--force-dirty` olmadan silinmez).

Örnek çıktı:

```text
Mod: dry-run | Klasör: D:\devhome\zeroshot\state-worktrees
SİLİNECEK | run_01abc | durum=succeeded | teslim=push(itildi) | yaş=1.2g | temiz | başarılı, push HEAD uzak dalda doğrulandı
KORUNDU   | run_02def | durum=succeeded | teslim=none | yaş=2g | temiz | teslim none (--older-than verilmedi)
KORUNDU   | run_03ghi | durum=failed | teslim=push(itildi) | yaş=5g | temiz | koşu başarısız
Toplam: 3, Silinebilir: 1, Korunan: 2
```

## Ucuz şeritler (`zs-kit.cheap.json`)
Basit işler için: `codex-luna` (gpt-6-luna medium), `agy-hydrogen` (gemini-4-hydrogen-low), `claude-haiku` (claude-haiku-5-5, claude satırı 5s<70 / hafta<60). Kullanım: `node bin/zs-run.mjs --config zs-kit.cheap.json ...`.
2026-12-13 canlı deneme: yazar agy-hydrogen, inceleyici codex-luna; 196 sn, succeeded, testler geçti; kota farkı antigravity 5s +0,87, codex 0.
