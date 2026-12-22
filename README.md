# Zeroshot Kit

Kod yazan yapay zekâ ajanlarını seçen, çalıştıran ve denetleyen komut satırı aracı.
[Kovan](https://github.com/ahmetakifsevgili/kovan) ajan sisteminin görev yürütme parçasıdır.

## Hangi sorunu çözüyor?

- **Ajan "bitti" der ama iş bitmemiştir.** Yazar tamamladıktan sonra testler modelden bağımsız çalışır. Testler geçmeden inceleme açılmaz.
- **Model kendi hatasını kaçırabilir.** Kodu inceleyen ajan, yazandan farklı bir model ailesinden seçilir.
- **Abonelik kotaları sınırlıdır.** Yazar ve inceleyici, görevin riskine ve kalan kotaya göre seçilir.
- **Bazı görevler takılır.** Başarısız görev daha güçlü bir modelle yeniden denenebilir. Hata tekrarlanırsa ya da testlerle inceleme çelişirse birden çok modelden görüş alınır.

## Akış

```mermaid
flowchart LR
    Gorev["Görev ve risk"] --> Secim["Kotaya göre yazar ve inceleyici seçimi"]
    Secim --> Yazar["Yazar ajan"]
    Yazar --> Test{"Testler geçti mi?"}
    Test -->|hayır| Yazar
    Test -->|evet| Inceleme{"Farklı aileden inceleme"}
    Inceleme -->|ret| Yazar
    Inceleme -->|onay| Bitti["Görev tamam"]
```

## Öne çıkan parçalar

| Parça | Ne yapar? |
|---|---|
| Şerit seçimi | Riski (`small`, `normal`, `critical`) ve canlı kotayı okuyup yazar ile inceleyiciyi eşler |
| Test kapısı | Tanımlı testleri çalıştırır, çıktısını sonraki yazar turuna verir, test dosyalarını varsayılan olarak sabitler |
| Konsey | Bağımsız görüş, anonim eleştiri ve başkan sentezi olmak üzere üç aşamada karar üretir |
| Takım defteri | Bütün koşuları tek olay kaydında toplar, durum ve sabah özeti çıkarır |
| Altın görevler | Sabit görevleri tekrar tekrar çalıştırıp sistemin tutarlılığını ölçer |

## Ne bana ait, ne dışarıdan?

- **Bu repodaki araç** (`bin/`, `lib/`, `test/`): Yapay zekâ destekli geliştirmeyle hazırladığım kod.
- **[Zeroshot](https://github.com/the-open-engine/zeroshot):** Ajanları çalıştıran açık kaynak motor. Ayrı kurulur, bu repoda yer almaz.
- **`docs-ref/`:** Zeroshot belgelerinden çevrimdışı başvuru için alınan kopyalar. MIT lisanslıdır, telif hakkı (c) 2026 The Open Engine Company ([lisans](https://github.com/the-open-engine/zeroshot/blob/main/LICENSE)). Yalnızca `team-runtime-routing.reference.mjs` kendi önceki sürümümdendir.

## Durum

Kişisel kullanım için geliştiriliyor. Windows üzerinde çalışır, varsayılan yollar kendi bilgisayarıma göredir.

---

# Teknik belge

Zeroshot 17.8.0’ın `software-change` akışında yazar ve inceleyicileri canlı abonelik kotasına ve etkin OpenRouter bağlantılarına göre seçer. Yazar tamamladıktan sonra modelsiz test kapısı çalışır. Başarılı test incelemeleri açar. Başarısız testin çıktısı bir sonraki yazar turuna gider. Kabul ve kod incelemeleri aynı şeridi kullanabilir. İnceleyicinin sağlayıcı ailesi yazardan farklı olmalıdır.

## Kurulum ve kullanım

Windows’ta Node.js 24.14, yerel Zeroshot 17.8.0 ve CodexBar `quota-live.cmd` gerekir. Varsayılan komut `D:/devhome/zeroshot/node_modules/.bin/zeroshot.cmd`, yapılandırma `D:/devhome/zeroshot/config`, durum dizini `D:/devhome/zeroshot/state`. `zs-kit.config.json` içindeki `extraPath` dizisi MinGit 2.56.1, PowerShell 7.7.1 ve Pi 1.10.0 komut dizinlerini bu sırayla Zeroshot alt sürecinin `PATH` başına ekler. Göreli yollar config dosyasına göre çözülür. Kit için Node paketi kurulumu gerekmez.

```powershell
node bin/zs-run.mjs --cwd D:\devhome\zeroshot\sandbox --input fixtures\input.json --title 'Slugify' --risk small --dry-run
```

`--dry-run` planı oluşturur ve `runs/<UTC zaman damgası>/` altına `graph.json`, `runtime.json` ve `decision.json` yazar. Varsayılan kota kaynağı `quota-live` komutudur. Yalnız kuru koşuda, bu komutun biçimindeki test verisi `--quota-file <dosya>` ile okunabilir. `--config <dosya>` başka bir yapılandırma seçer. Ön plan koşusu NDJSON akışını `run.jsonl` dosyasına yazar ve terminal sonucu ile bildirilen `tokenUsage` verisini karar dosyasına ekler. Yazar veya farklı aileden inceleyici seçilemezse çıkış kodu `3` olur. `postmortem` config üzerinden açılabilir.

## Otomatik yükseltme

`--escalate` ile başarısız ön plan koşusu daha güçlü yazar katmanında yeniden denenir; config içindeki `"escalate": true` aynı davranışı varsayılan yapar (varsayılan `false`). Yükseltme yalnızca gerçek `exitCode: 1` başarısızlığında, kuru veya ayrık koşu değilse yapılır. Her denemede başarısız yazar elenir ve yeni koşu/worktree başlatılır. Sıra `small` → `normal` → `critical` olur; en fazla iki yükseltme yapılır ve `critical` katmandan sonra durulur. Sonraki seçim kotaya takılırsa mevcut başarısızlık kodu korunur. Denemeler ilk koşu dizinindeki `escalation.json` dosyasına yazılır. İki veya daha fazla başarısız denemeden sonra son deneme de başarısızsa kayıt çalıştırılabilir bir `zs-council` komutu önerir.

Otomatik konsey (`config.councilAuto`, varsayılan `true`), üç tetikleyiciden ilki sağlandığında bir koşu boyunca en fazla bir kez toplanır: (1) iki veya daha fazla başarısız deneme (`repeated_failures`), (2) testlerin geçip `acceptance` veya `code` incelemesinin reddettiği anlaşmazlık (`review_disagreement`) ya da (3) `critical` riskli görevlerde `--council` bayrağıyla açık seçim (`critical_opt_in`). Kuru (`--dry-run`) veya ayrık (`--detach`) koşularda ve `--no-council-auto` verildiğinde konsey hiç başlatılmaz; kota okunamazsa veya en az 2 farklı aileden `OK` yeter sayısı yoksa konsey çağrılmadan güvenli biçimde atlanır (fail-closed). Konsey çıktıları `<ilk-koşu-dizini>/council` altına yazılır; sonuç özeti `escalation.json` ve son koşunun `decision.json` dosyasındaki `council` alanına eklenir. Konsey tamamlandığında karar özeti ortak beyine öğrenme adayı olarak kaydedilir (`ZS_BRAIN=off` ise atlanır).

## Öğrenme döngüsü

`escalation.json` yazıldığında başarısızlıklar ve başarısızlıktan sonra başarılı olan yükseltmeler ortak beyine öğrenme adayı olarak gönderilir; her aday ayrı oturumla kaydedilir. Sabah raporundaki her aday için `D:\devhome\agent-kit\scripts\hub-learn.ps1` üzerinden `Promote` veya `Reject` komutları ve gereken oturum/kapsam gösterilir; aynı oturum ve kapsamdaki adaylar birlikte çözülür. `ZS_BRAIN=off` kayıt ve listelemeyi kapatır; sabah raporu için `--no-brain` da beyin sorgusunu atlar.

Başarısız koşular ayrıca `## Hata türleri (MAST)` altında Şartname/kurulum, ajanlar arası uyumsuzluk, doğrulama ve bilinmeyen kategorilerine göre sayılır.
Sayım, her kategoride başarısız koşu adedini gösterir; başarısız koşu yoksa bölüm görünmez.

## Risk ve kota seçimi

`--risk small|normal|critical` görev riskini belirler. Basit işler için `small` önerilir. Bayrak verilmezse `normal` kullanılır. Hedefleri `--targets src/main.mjs --targets src/session.mjs` veya virgülle ayrılmış bir liste olarak ver. Dört veya daha fazla hedef ya da yol içinde `auth`, `payment`, `migration`, `schema`, `permissions`, `security`, `session` veya `billing` eşleşmesi riski her durumda `critical` yapar. Batch görevleri aynı alanları `risk` ve `targets` (dizi) olarak kabul eder. Hesaplanan sınıf karar dosyasında `risk` alanına yazılır. `change_loop.maxIterations` riske göre varsayılan olarak `small: 3`, `normal: 5`, `critical: 8` ayarlanır; `zs-kit.config.json` içindeki `maxIterations` (1..10 tam sayı) ile değiştirilebilir ve karar dosyasına `maxIterations` olarak yazılır. `acceptance` ve `code` inceleyicilerine kapsam dışı varsayımsal girdileri `Advisory` sayan ve önceki turda çözülen sabitleri tekrar etmeyen kapsam yönergesi eklenir.

Abonelik şeritleri yalnızca `quota-live` satırı `OK` olduğunda aday olur. Genel kullanım sınırları 5 saat için %80 ve haftalık %95’tir. Config veya şerit başına `thresholds` ile değiştirilebilir. Gönderim öncesinde ölçüm 120 saniyeyi aşmışsa en fazla bir kez yenilenir ve seçim tekrarlanır. Bayat veya geleceğe ait ölçümler ve kapanmış pencereler elenir. Gerekli CLI (`codex`, `agy`, `claude` veya `pi`) `PATH` ve `extraPath` içinde bulunamazsa gerekçe `cli-yok` olur. Bir kota engeli için yeterli sıfırlama bilgisi varsa `next`, farklı ailelerden bir yazar ve inceleyicinin yeniden birlikte seçilebileceği tahmini en erken UTC zamanıdır.

`small`, `normal` ve `critical` sırasıyla `tier: 1`, `tier: 2` ve `tier: 3` hedefler. Uygun aday bulunamazsa önce en yakın üst, sonra en yakın alt katman denenir. `strong: true` abonelik şeridinin 5 saatlik kullanımı en fazla %50, haftalık kullanımı en fazla %70 olabilir. Aksi durumda gerekçe `strong-reserve` olur. Yazarın ödeme tercihi uygun şeritler arasındaki seçime uygulanır. Katman içinde sıralama küçük `priority`, kalibre edilmiş başarı oranı, gözlenen maliyet, 24 saat içindeki en erken haftalık sıfırlama (kullanım en fazla %90 ise), kullanım baskısı ve config sırasını izler.

`agy-claude-sonnet` ve `agy-claude-opus` yazar veya inceleyici olabilir. İkisi de `antigravity-claude` kota satırını ve `anthropic` ailesini kullanır. Claude Code üzerindeki `claude-sonnet`, ayrı `claude` satırından seçilen yedek inceleyicidir. Sırası `90`, sınırları 5 saat için %40 ve haftalık %60’tır. Aile kontrolü üç Claude şeridini birbiriyle eşleştirmez.

Ön plan koşusundan önce ve sonra kota okunur. Aynı pencerenin geçerli kaldığı ve kullanımın düşmediği ölçümlerde `quotaDelta.worker` ve `quotaDelta.reviewer` alanları `five` ve `week` değişimlerini yüzde puan olarak saklar. Geçersiz pencerenin farkı `null` olur. Değerler sağlayıcının paylaşılan kullanımını ölçer. Yazar ve inceleyici aynı kota satırındaysa rol farkları atlanır. Ayrık ve batch koşularında `quotaDelta` kaydedilmez.

Kit her şerit, rol ve risk için son 40 terminal kararı kullanır. Yazar çalışması ve inceleme kararı gözlem kanıtıyla ilgili role sayılır. En az beş değerlendirilebilir sonuçta başarı %60’ın altındaysa gerekçe `low-acceptance` olur ve 24 saat sonra şerit yeniden aday olabilir. Her iki kota penceresi için en az üç geçerli fark ölçüldüğünde medyan hesaplanır. Medyanın 1,5 katı, ilgili pencerenin kalan 80 veya 95 puanlık payını aşarsa gerekçe `reserve` olur.

Kaynak depo kirliliği nedeniyle başarısız işaretlenen koşular ve sağlayıcı/altyapı hataları yazar ya da inceleyici kabul oranına veya kota örneklerine katılmaz.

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

| Şerit alanı | Açıklama |
| --- | --- |
| `harnessArgs` | İsteğe bağlı dizi (en fazla 8 argüman; her biri 1–200 karakter). Yalnızca worker düğümüne `harnessConfig.args` olarak aktarılır. Tehlikeli izin atlama bayrakları reddedilir. |
| `reviewerHarnessArgs` | Aynı doğrulamaya tabi isteğe bağlı dizi; yalnızca acceptance ve code inceleme düğümlerine aktarılır. |

`pi/openrouter` sağlayıcının `<yayıncı>/<model>` kimliğini kullanır. Zeroshot kimliği sağlayıcıya iletir. Örnek model kimliklerinin canlı OpenRouter kataloğundaki erişilebilirliği sınanmadı. `contextWindow` ve `maxTokens` alanları verilirse bağlamaya aktarılır. Pi adaptöründe bu limitler özel `gateway` model tanımı için kullanılır. [Zeroshot adaptör belgeleri](https://raw.githubusercontent.com/the-open-engine/zeroshot/main/docs/project/harness-adapters.md)

Kullandıkça öde şeridi olan koşularda `estimatedCostUsd`, Zeroshot’un bildirdiği giriş, çıkış ve önbellekten okunan token sayısını OpenRouter’ın liste fiyatlarıyla çarpar. Önbellek okuma fiyatı yoksa giriş fiyatı uygulanır. Fiyatın alınma zamanı `pricingCollectedAt` alanındadır. Herkese açık katalog anahtarsız okunur ve 24 saat `runs/.cache/` altında tutulur. Abonelik ve ücretli şeritler birlikte kullanıldığında `costEstimateScope: "run-tokens-at-payg-rates"`, toplam tokenların ücretli modelin fiyatına göre değerlendirildiğini belirtir. Eksik token veya fiyat verisinde tahmin `null` olur ve `costEstimateReason` yazılır. Fiyat hizmetindeki hata koşunun sonucunu etkilemez. [OpenRouter model fiyat kataloğu](https://openrouter.ai/api/v1/models)

## Git teslimi ve paralel koşular

```powershell
node bin/zs-run.mjs --cwd D:\repos\app --input fixtures\input.json --delivery push --worktree
node bin/zs-run.mjs --cwd D:\repos\app --input fixtures\input.json --delivery pull_request --worktree --no-pr-feedback
node bin/zs-run.mjs --cwd D:\repos\app --input fixtures\input.json --worktree --worktree-base remote --detach
```

`--delivery` varsayılan olarak `none` kullanır. `push` dalı gönderir, `pull_request` ayrıca PR açar. Yerel teslim bağlı ve commit’li bir dal, temiz checkout ve erişilebilir uzak depo gerektirir. `--worktree` yeni bir dal ve ayrı çalışma ağacı açar. `--worktree-base local` yerel HEAD’i, `remote` dalın upstream’ini temel alır. Worktree yalnız commit’li dosyaları içerir. `--no-pr-feedback` PR yorumlarının otomatik onarım döngüsüne alınmasını kapatır. Test kapısı her modda yazar ile incelemeler arasında çalışır. [Zeroshot Git teslimi belgeleri](https://raw.githubusercontent.com/the-open-engine/zeroshot/main/docs/guides/forge-delivery.md)

`decision.json` teslim modunu, ön plan koşusunda bildirildiyse dal ve PR bağlantısını ve gönderim makbuzundaki `runId` değerini içerir. Windows’ta `controller` varsayılanı `contained` değeridir. `zs-kit.config.json` üzerinden `detached` seçilebilir. `--detach` Windows’ta `detached` denetleyici kullanır ve `--worktree` gerektirir. Ayrık koşuyu `zeroshot status RUN_ID` ile kontrol edebilirsin.

Kit gönderimden önce `decision.json` içine `submissionKey` kaydeder. Makbuz kaybolursa `node bin/zs-run.mjs --resume-dir runs/<koşu-dizini>` özgün istek ve anahtarla yeniden dener. Özgün şeritler uygun değilse tekrar bekler ve `3` döner. İlk koşuda farklı config kullandıysan aynı Zeroshot config ve state dizinlerini gösteren `--config` seçeneğini de ver. Girdi dosyasının içeriği korunmalıdır. Tamamlanmış koşuların ve makbuzu kaydedilmiş ayrık koşuların sonucu kayıt üzerinden okunur.

```json
[
  { "title": "Ayrıştırıcıyı güncelle", "input": "inputs/parser.json", "cwd": "D:/repos/app" },
  { "title": "Dokümanları güncelle", "input": "inputs/docs.json", "cwd": "D:/repos/app" }
]
```

`node bin/zs-batch.mjs --tasks tasks.json` her görev için ayrı worktree kullanır. Göreli `cwd` ve `input` yolları görev dosyasının klasöründen çözülür. Batch güncel kaldığı sürece kota ölçümünü paylaşır ve varsayılan olarak toplam iki, yazar şeridi başına bir koşu ayırır. `maxParallelRuns` ve `maxParallelPerLane` sınırları o batch için geçerlidir. Windows’ta `controller: "contained"` (varsayılan) iken görevler ayrık (`--detach`) yerine aynı süreç içinde contained ön plan koşuları olarak paralel yürütülür; bir görev bittiğinde açılan slot ve yazar şeridi sıradaki bekleyen göreve verilir ve tüm görevler bitince `batch.json` ile toplu çıkış kodu üretilir. `controller: "detached"` ayarlandığında önceki ayrık gönderim davranışı korunur: kesin gönderim öncesi hata slotu serbest bırakır, kabulü belirsiz gönderim slotu tutar. Dolu yazar şeridinden sonra sıradaki uygun şerit denenir. `batch.json` her görevin durumunu ve tamamlanan/başlatılan, bekleyen, hatalı görev sayılarını içerir.

| Kod | Sonuç |
| --- | --- |
| `0` | Ön plan koşusu `succeeded` sonucuna ulaştı, ayrık koşunun kabul makbuzu alındı, kuru koşu planı hazırlandı, contained batch en az bir görevi hatasız tamamladı veya ayrık batch en az bir koşuyu hatasız gönderdi ve hata olmadı. |
| `1` | Koşu `failed` sonucuyla bitti veya başlatma/gönderim hatası oluştu. Batch’te başarısız/hatalı (veya ayrık modda kabulü belirsiz) görev var ya da yürütülecek görev yok. |
| `2` | Hedef test/setup yapılandırması geçersiz, test komutu eksik ve atlamaya izin verilmemiş, worktree test giriş dosyaları kirli veya yeniden gönderim ayarları geçersiz. |
| `3` | Uygun şerit çifti yok veya batch hiç koşu başlatamadı/tamamlamadı ve görevler kota ya da kapasite nedeniyle bekliyor. |
| `5` | Ön plan koşusu (veya contained batch içindeki bir görev, başka hata yokken) askıya alındı, gözlemden ayrıldı veya terminal sonucu doğrulanamadı. |

Koşuları görüntülemek için yukarıdaki config ve state ortam değişkenleriyle `& 'D:/devhome/zeroshot/node_modules/.bin/zeroshot.cmd' ui` çalıştır. [Zeroshot izleme belgeleri](https://raw.githubusercontent.com/the-open-engine/zeroshot/main/docs/guides/observe-and-control.md)

## Test komutu

Tekil koşuya test komutunu doğrudan verebilirsin. Kapı bu komutu çalışma alanının kökünden çalıştırır.

```powershell
node bin/zs-run.mjs --cwd D:\repos\app --input fixtures\input.json --test-command 'npm --prefix web test' --test-timeout 120
```

Toplu koşuda aynı ayarlar görev öğesinde `"testCommand": "npm --prefix web test"` ve `"testTimeout": 120` olarak verilir. `--test-timeout` ve `testTimeout` isteğe bağlıdır ve komutla birlikte kullanılır. Komut bulunmuyorsa koşu gönderilmez. Testsiz koşuya açıkça izin vermek için `--allow-no-tests` veya batch öğesinde `"allowNoTests": true` kullanılır. Varsayılan olarak test dosyaları sabitlenir.

| Bayrak | Etki |
| --- | --- |
| `--allow-test-edits` | Test dosyalarının yazım sırasında değişmesine izin verir. |

Hedef deponun kökünde isteğe bağlı bir `zs-kit.json` kullan:

```json
{
  "testCommand": "npm test",
  "timeoutSec": 120,
  "testEnv": ["CI"],
  "setupCommand": "node scripts/setup.mjs",
  "linkDirs": ["node_modules"]
}
```

Varsayılan test zaman aşımı 600 saniyedir. Komut yazar başlamadan önce CLI, `zs-kit.json`, ardından `package.json` içindeki `scripts.test` sırasıyla belirlenir. Son seçenek `npm test` komutunu kullanır. `decision.json` komutu `testCommand` alanına ve kaynağını `testCommandSource` alanına yazar. Test kapısı sabitlenmiş komutu çalıştırır ve test giriş noktası değişirse koşuyu reddeder. `--worktree`, kaynak checkout’ta commit edilmemiş `zs-kit.json` veya `package.json` değişikliği varsa reddedilir.

`testEnv`, test ve hazırlık süreçlerine temel ortam değişkenleriyle birlikte aktarılacak değişken adlarını belirtir. `setupCommand` veya `linkDirs` verildiğinde hazırlık yazardan önce çalışır. `linkDirs` kaynak checkout içindeki göreli dizinleri worktree’ye bağlar. Hazırlık komutunun zaman aşımı `setupTimeoutSec` ile ayarlanır ve varsayılanı 900 saniyedir. Windows `.cmd` sarmalayıcılarında komut satırı argümanları çift tırnak, yüzde işareti veya satır sonu içeremez.

Kit testlerini `npm test` ile çalıştır. Alt süreç izinleri kısıtlıysa `node --test --test-isolation=none test/kit.test.mjs test/launch.test.mjs test/routing.test.mjs` süreç başlatmayan testleri çalıştırır.

## Kapsam bekçisi

`zs-run --allowed-paths src/** --allowed-paths docs/*.md` görevde değiştirilebilecek repo yollarını belirtir; her değer virgülle ayrılmış birden çok glob da içerebilir. `zs-batch` görev nesnelerinde aynı kapsam `allowedPaths` dizisiyle verilir. Yapılandırılmış test globları kapsam içinde kalır; böylece yeni testler eklenebilir. Git durumu okunamazsa kapı güvenli biçimde başarısız olur.

### Politika dosyaları

Test kapısı varsayılan olarak `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.claude/`, `.codex/`, `.agents/`, `skills/`, `SKILL.md` ve `.github/workflows/` değişikliklerini reddeder. `zs-kit.json` içindeki `policyPaths` dizisi ek globlar ekler. Bilinçli istisna için `zs-run --allow-policy-edits` kullan.

## Worktree temizliği (`zs-clean`)

Zeroshot `--worktree` koşularında `state-worktrees\<runId>` çalışma ağaçlarını koşu bitince bırakır. `bin/zs-clean.mjs` her klasörü `runs/*/decision.json` ve `runs/*/run.jsonl` kayıtlarıyla eşleştirir. Terminal kaydı eksik olan ayrık koşunun durumunu salt okunur `zeroshot status <runId>` komutuyla öğrenir. Ardından teslim, yaş, gerçek yol sınırı, kaynak depo, uzak dal teslimi ve commit edilmemiş değişiklikler için mevcut temizlik kontrolleri uygulanır.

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

## Kabul testi

Uçtan uca kabul testi, sabit bir örnek görev (`fixtures/acceptance/task.json`) üzerinde kota okuma, şerit seçimi, Zeroshot yazarı, test kapısı ve inceleyici zincirini sınar; ardından sonucu yazarın hiç görmediği gizli kontrolle (`fixtures/acceptance/hidden-check.mjs`) değerlendirir.

```powershell
node bin/zs-accept.mjs
node bin/zs-accept.mjs --dry-run
node bin/zs-accept.mjs --keep
```

Komut, `fixtures/acceptance/seed/` projesini sistem geçici dizininde yeni bir git deposuna kopyalar, `--risk small --worktree` ile tekil koşu akışını çalıştırır ve raporu `runs/accept-<UTC zaman damgası>/report.json` ile `report.md` dosyalarına yazar. Varsayılan olarak geçici depo rapor sonrası silinir (`--keep` ile korunur). `--dry-run` model çağırmadan planı oluşturur ve planlama başarılıysa `dry-run` sonucuyla `0` döner.

Canlı koşuda **geçti (`pass`, çıkış kodu `0`)** yalnız şu dört koşul birlikte sağlandığında verilir:
- Zeroshot koşusu `succeeded` durumuyla tamamlanır.
- Sonuç çalışma ağacında görünür test komutu (`npm test`) `0` çıkış koduyla geçer.
- Gizli kontrol (`hidden-check.mjs`) sıfır hatayla geçer.
- Test kapısı doğrulanır: başlangıç `test/num.test.mjs` dosyasının tüm satırları sırasıyla korunmuştur (append-only).

Koşullardan biri sağlanmazsa çıkış kodu `1`, kurulum veya kullanım hatasında `2` olur.

## Altin gorev seti

Altın görev seti (`fixtures/golden/manifest.json`), birden çok sabit görevi `pass^k` ölçütüyle tekrarlı olarak sınar. Her görev (`num-clamp`, `text-slug`, `fix-duration`) kabul testiyle aynı düzendedir (`seed/`, `task.json`, `hidden-check.mjs`, `reference/`). Her deneme yeni bir geçici git deposunda mevcut kabul testi akışı (`lib/accept.mjs`) üzerinden yürütülür.

```powershell
node bin/zs-golden.mjs
node bin/zs-golden.mjs --ids num-clamp,fix-duration --repeat 3 --risk small
node bin/zs-golden.mjs --dry-run
node bin/zs-golden.mjs --keep --config zs-kit.config.json
```

- **pass^k kuralı:** Bir görevin `pass^k` sonucunu geçmesi için tüm `repeat` (varsayılan `3`) denemesinin geçmesi gerekir; altyapı hataları başarısız deneme sayılır.
- **Genel sonuç:** Yalnızca tüm kritik (`critical: true`) görevler tüm denemelerden geçtiğinde ve manifest eşiği (varsayılan kritik için `1.0`, diğer görevler raporlanır) sağlandığında `pass` (çıkış kodu `0`) verilir. Başarısızlıkta `1`, kurulum veya kullanım hatasında `2` döner.
- **Raporlama:** Sonuçlar `runs/golden-<UTC zaman damgası>/report.json` ve Türkçe özet tablo içeren `report.md` (`Görev | Kritik | Deneme | Geçen | pass^k | Tur | Süre (sn) | Token`) dosyalarına yazılır.
- **Takım defteri:** Canlı koşular `source: "accept"`, `title: "golden set"` üst görevi ve her deneme için `TEAM_PARENT_ID` ile bağlı alt görev olayları yazar; defter hataları sonucu etkilemez.

## Takim defteri (team-event/1)

Tüm gerçek `zs-run`, `zs-batch` ve `zs-accept` koşuları ortak `team-event/1` sözleşmesine (`docs/CONTRACT.md`) uygun olayları yalnızca sona eklenen JSONL olay defterine yazar. Kuru koşular (`--dry-run`) deftere yazmaz; deftere yazma hatası hiçbir zaman ana koşunun davranışını veya çıkış kodunu değiştirmez.

- **Defter yolu:** Ortam değişkeni `TEAM_LEDGER` (varsayılan `D:\devhome\team-ledger\events.jsonl`). Yazmayı kapatmak için `TEAM_LEDGER=off` verilir.
- **İş kimliği:** `TEAM_TASK_ID` verilmezse `T-YYYYMMDD-HHMMSS-xxxx` biçiminde üretilir ve `decision.json` içinde `teamTaskId` olarak saklanır. `zs-batch` üst iş kimliğini alt görevlere `TEAM_PARENT_ID` ile aktarır.
- **Durum sorgulama:**

```powershell
node bin/team.mjs status
node bin/team.mjs status --ledger D:\devhome\team-ledger\events.jsonl --since 24h
node bin/team.mjs status --state input_required --source zeroshot
node bin/team.mjs status --json
node bin/team.mjs status --md status.md
node bin/team.mjs trace 0123456789abcdef0123456789abcdef --ledger events.jsonl
```

Her koşunun olayları ortak bir `trace_id` taşır; `TEAM_TRACE_ID` ve `TEAM_PARENT_SPAN_ID` geçerliyse alt süreç izini üst iz/span ile ilişkilendirir. `team trace` olay ağacını ve varsa süreyi gösterir. Terminal olay ve `decision.json` çalışma süresi, yazar tur sayısı ve iki kota ölçümü de uygunsa kota farkını içerir.

### Sabah özeti

Telefonda okunacak kısa sabah raporunu üretir. Varsayılan olarak son 24 saati, `D:\devhome\AgentHub` kasasını ve depo içindeki `runs/` klasörünü okur; raporu yerel tarihle `D:\devhome\team-reports\sabah-YYYY-MM-DD.md` yoluna yazar.

```powershell
node bin/team.mjs morning
node bin/team.mjs morning --since 12h --quota
```

Girdi yollarını `--ledger`, `--vault` ve `--runs`; çıktı yolunu `--out` ile belirleyebilirsin. Defter varsayılanı `TEAM_LEDGER` ortam değişkenini veya `D:\devhome\team-ledger\events.jsonl` yolunu kullanır.

Varsayılan çıktı önce açık işleri, ardından onay bekleyenleri (`input_required` + `needs`), sonra seçili pencere (varsayılan 24 saat) içinde biten/başarısız işleri, en sonda ihlal ve geçersiz satır sayılarını kısa Türkçe metin olarak gösterir. `--json` `{ tasks, invalid, violations }` nesnesini yazar, `--md <dosya>` aynı özeti telefonda okunacak Markdown olarak kaydeder. Bilinmeyen komut kullanım bilgisini yazıp çıkış kodu `2` ile sonlanır.

### Ajan mesaj kutusu (`kovan-msg/1`)

Ajanlar arası kısa yapılandırılmış mesajlar, olay defterinden ayrı bir `mailbox.jsonl` dosyasına yalnızca sona eklenerek yazılır. Yol `TEAM_MAILBOX` ortam değişkeniyle belirlenir; ayarlı değilse çözümlenen `TEAM_LEDGER` dizinindeki `mailbox.jsonl` kullanılır (`TEAM_MAILBOX=off` veya `TEAM_LEDGER=off` mesaj kutusunu kapatır).

`msg` kaydında isteğe bağlı `type` alanı `note | ask | answer | done | blocker | heartbeat` değerlerinden birini alır; alan yoksa okurken `expects_reply === true` ise `ask`, değilse `note` sayılır. `send` için `--type` verilmezse `replyTo` varsa `answer`, `--expects-reply` varsa `ask`, yoksa `note` yazılır. `to` bir ajan kimliği, `all` ya da `@all`, `@lead`, `@claude`, `@codex`, `@agy`, `@opencode`, `@idle` grup adreslerinden biri olabilir; grup mesajları yalnız `--groups` ile eşleşen ajanlara ve `@all` herkese (gönderen hariç) görünür.

```powershell
node bin/team.mjs send --from lead --to agy-neon --body "İnceleme hazır" --expects-reply --task T-20261216-120000-ab12
node bin/team.mjs send --from lead --to @agy --type blocker --body "Testler kırmızı"
node bin/team.mjs send --from agy-neon --reply-to M-20261216-120000-1a2b --body "Tamamlandı"
node bin/team.mjs inbox agy-neon --groups agy --unread
node bin/team.mjs inbox agy-neon --groups agy --format agent --mark-read
node bin/team.mjs inbox agy-neon --all --json
node bin/team.mjs ack M-20261216-120000-1a2b --by agy-neon
node bin/team.mjs send-from-result --from agy-neon --file result.md --task T-20261216-120000-ab12
```

`inbox` varsayılan olarak 24 saatten eski mesajları eler (`--all` sınırı kaldırır); `--format table|json|agent` seçer (`--json` = `--format json`), `--mark-read` gösterilen her mesaj için `ack` yazar. `--format agent` ajanlara verilecek Türkçe mesaj kutusu bölümünü üretir ve gövde satır sonlarını tek boşluğa çevirir. `send-from-result`, sonuç dosyasındaki `## Mesajlar` bölümünden en fazla 5 mesajı ayrıştırır (`- @hedef: metin`, `- cevap M-…: metin`) ve gönderir; `cevap` hedefi ana mesajın göndericisidir, ana mesaj yoksa atlanır. Çıktı `N mesaj gönderildi.` biçimindedir.

`team status`, mesaj kutusu dosyası en az bir kayıt içeriyorsa çıktının sonuna `Mesajlar: <lead için okunmamış> okunmamış, <cevap bekleyen> cevap bekliyor` satırını ekler; kutu yoksa veya boşsa çıktı değişmez.

### Orca köprüsü

Yerel Orca uygulamasında çalışan canlı ajanları (özellikle sahip onayı bekleyenleri) `team status` özetinde gösterir ve Orca CLI üzerinden ajan listeleme, okuma, mesaj gönderme ve başlatma işlemlerini yapar. Köprü yalnızca Orca CLI'ını çağırır; Orca, ajan veya sistem ayarlarını değiştirmez. Onaylar her zaman Orca içinde insan kullanıcıda kalır; köprüde onay/ret komutu yoktur ve izin atlama bayrakları engellenir.

- **Yol:** `ORCA_BIN` ortam değişkeni ile belirlenir (`ORCA_BIN=off` köprüyü kapatır). Ayarlı değilse Windows'ta `%LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe`, diğer platformlarda `orca` kullanılır.
- **Durum satırı:** `team status` metin çıktısında köprü açık ve en az bir canlı ajan varsa özete `Orca: <toplam> ajan, <bekleyen> seni bekliyor` satırını ekler; Orca kapalıysa veya ulaşılamıyorsa çıktı ve çıkış kodu değişmez.

```powershell
node bin/team.mjs orca list
node bin/team.mjs orca read 3217727c-e9b7-4aa0-a0ef-ce69ed0aaf16 --limit 20
node bin/team.mjs orca send 3217727c-e9b7-4aa0-a0ef-ce69ed0aaf16 --body "Durum nedir?"
node bin/team.mjs orca launch --agent claude --prompt "Testleri kontrol et" --worktree D:\repos\app
```


## Konsey

Yüksek riskli kararlar (`--risk critical`), açık istek (`--explicit`) veya anlaşmazlık durumlarında çok modelli konsey çalıştırır.

```bash
zs-council --question "Canlı ortama geçiş yapılsın mı?" --risk critical
zs-council --question @soru.md --evidence rapor.md --members claude-opus,codex-sol,agy-neon --chair claude-opus
zs-council --question "Mimari değişikliği" --explicit --dry-run
```

- **3 Aşamalı Süreç:** (1) Bağımsız görüşler, (2) Anonim eleştiri (`Gorus A/B/C`, lane/model/sağlayıcı adları gizlenir), (3) Başkan sentezi (karar, gerekçe, **Muhalefet serhi**, güven, kill criteria).
- **Yeter Sayı (Quorum):** En az 2 farklı model ailesinden `status=OK` kota satırına sahip üye gerekir; aksi halde `insufficient_quorum` döner.
- **Çıktılar:** `question.md`, `round1/<üye>.md`, `round2/<üye>.md`, `synthesis.md`, `council.json` ve en iyi çaba (best-effort) `TEAM_LEDGER` olayları.

## Kontrollu kendini gelistirme

`zs-improve` aracı, `zs-kit.config.json` içindeki `improveTargets` listesinde yer alan kit depoları (`zeroshot-kit`, `agent-kit`) üzerinde sahip onaylı önerileri kontrollü biçimde dener; **hiçbir zaman otomatik birleştirme (`git merge`) veya `git push` yapmaz**.

1. Hedef deponun temiz bir git çalışma ağacına sahip olduğunu doğrular ve başlangıç test sayılarını (`baseline`) kaydeder.
2. Öneriyi `risk: critical` ve izole `worktree` ile `zeroshot` akışından geçirir.
3. Üretilen `worktree` içinde hedefin kendi testlerini ve (`zeroshot-kit` için) altın görev setini (`golden`) `worktree` koduyla çalıştırır.
4. Testlerde gerileme yoksa, sıfır hata varsa ve kritik altın görevlerde `pass^k = 1` sağlandıysa dalı `candidate` olarak bırakır, `runs/improve-<ts>/report.md` ve `report.json` yazar; aksi halde `rejected` olarak işaretler.
5. Her denemeyi `runs/improve-archive.jsonl` dosyasına ve olayları `TEAM_LEDGER` defterine (`source: improve`) kaydeder.

```bash
node bin/zs-improve.mjs --proposal proposal.json --target D:\devhome\zeroshot-kit --golden num-clamp,fix-duration --golden-repeat 1
```

## Ortak beyin baglami

Gerçek (kuru olmayan) gönderimlerde kit, görev metninin ilk 300 karakteriyle `py -3 -I <beyin> context <sorgu> --list --limit 5 --no-sync --budget-chars 1000 --compact-json` komutunu çalıştırır. `<beyin>` `BEYIN_PATH` ortam değişkeni veya varsayılan `D:\devhome\AgentHub\beyin.py` dosyasıdır. Komut 20 saniyede zaman aşımına uğrar. Dönen notlar `## Ortak beyinden ilgili notlar (otomatik, dogrulanmamis olabilir)` başlığıyla en fazla 1200 karakterlik bir blok olur. Blok, özgün görev metninin üstüne eklenir ve `runs/<koşu>/input.json` olarak Zeroshot'a verilir. Özgün `--input` dosyası değişmez; içerik özeti (digest) onun üzerinden alınmaya devam eder.

- Beyin dosyası yoksa, `py` bulunamazsa, komut hata verirse, geçersiz JSON dönerse, kayıt bulunamazsa veya `abstained: true` gelirse blok boş kalır ve koşu bunu hata olarak görmez.
- `ZS_BRAIN=off` ortam değişkeni beyin çağrısını tamamen kapatır. Kuru koşu beyini hiç çağırmaz.
- `decision.json` içindeki `brain: { used, records, chars }` alanı bağlamın kullanılıp kullanılmadığını gösterir.

## Kaynak depo koruması

`--worktree` ile yapılan ön plan koşularında kit, gönderimden önce ve terminal sonuçtan sonra `--cwd` deposunun `git status --porcelain=v1 -uall` çıktısını ve `HEAD` değerini karşılaştırır; aynı dalda temiz bir ileri sarma kirlenme sayılmaz. Koşu sırasında kaynak depoda değişiklik varsa `decision.json` içine `sourceGuard: { changed: true, files: [...] }` (en fazla 50 dosya) yazılır, sonuç `failed` olur, çıkış kodu `1` döner ve takım defterine `kaynak depo kirlendi` özetiyle başarısız olay yazılır. Durum okunamazsa `sourceGuard: { unavailable: true }` yazılır ve koşu etkilenmez. Bu kontrol gitignore ile dışlanan dosyaları ve koşu başlamadan önce zaten kirli olup koşu sırasında aynı satırı değişmeyen dosyaları görmez.

Ayrık (`--detach --worktree`) koşularında başlangıç anlık görüntüsü `source-before.json` dosyasına yazılır. Koşu tamamlandıktan sonra `node bin/zs-run.mjs --config <config> --check-source <koşu-dizini>` ile kaynak depoyu denetleyin; değişiklikte `1`, temiz durumda `0`, görüntü eksik veya okunamazsa belirsiz sonucu için `3` döner.

## Codex çıkış kodu ara katmanı

Windows'ta Codex'in unelevated sandbox'ı bazen bir komutu reddeder. Bu durumda Codex turu yine tamamlar (stdout'ta `turn.completed` olayı gelir) ama süreç çıkış kodu `1` ile kapanır. zeroshot bu durumu "turn tamamlandıktan sonra süreç kapatma hatası" sayıp denemeyi başarısız yapar. `zs-kit.config.json` içindeki `"codexExitShim": true` ayarı, zeroshot'un çağırdığı `codex` komutunu `shims/codex` altındaki ara katmanla değiştirir.

- `lib/codex-shim.mjs` gerçek Codex'i aynı argümanlarla çalıştırır, stdout'u bayt bayt ve sırayla aktarır, stderr'i olduğu gibi bırakır.
- Çıkış kodu sıfır değilse ve son tur olayı `turn.completed` ise, ara katman stderr'e `zs-codex-shim: codex exited <kod> after turn.completed; reporting 0` satırını yazar ve `0` döner. Diğer tüm durumlarda çıkış kodu olduğu gibi geçer; sinyalle kapanan süreç `1` olur.
- Gerçek Codex `ZS_CODEX_REAL` ortam değişkeniyle (`.js` girişi ya da çalıştırılabilir dosya) belirtilebilir. Verilmezse `PATH` üzerinde ara katmanın kendi klasörü atlanarak `codex.cmd` aranır.
- Kapatmak için `zs-kit.config.json` içinde `"codexExitShim": false` yazın ya da satırı silin (varsayılan `false`). Bu durumda zeroshot ortamının `PATH` değerine ara katman eklenmez.
