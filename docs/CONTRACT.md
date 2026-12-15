# Takım sözleşmesi: team-event/1

Bu sözleşme agent-kit (PowerShell), zeroshot-kit (Node) ve ileride eklenecek her parçanın (konsey, tarama, kendini geliştirme, panel) aynı iş kimliği ve durum diliyle konuşmasını sağlar. Hangi model yönetici olursa olsun (Claude Code, Codex, Antigravity), sistemin durumu bu defterden okunur.

## Olay defteri
- Yol: ortam değişkeni `TEAM_LEDGER`, yoksa `D:\devhome\team-ledger\events.jsonl`. Kasanın (AgentHub) dışında durur; kasada `*.jsonl` lint hatasıdır.
- Biçim: UTF-8 (BOM yok), her satır tek JSON nesnesi, satır sonu `\n`. Yalnız sona ekleme; satır silinmez, değiştirilmez.
- Eşzamanlılık: yazıcı `<ledger>.lock` dosyasını `CreateNew` ile alır (en çok 5 sn, 50 ms aralıkla dener), satırı ekler, kilidi siler. 30 sn'den eski kilit bayat sayılıp silinebilir.
- Hata: deftere yazılamaması ana işlemi asla düşürmez; yazıcı uyarı döner.

## Alanlar
| Alan | Zorunlu | Tür | Açıklama |
|---|---|---|---|
| `schema` | evet | `"team-event/1"` | |
| `event_id` | evet | string | GUID |
| `ts` | evet | string | UTC ISO-8601, `Z` ile |
| `task_id` | evet | string | Takım iş kimliği. Biçim `T-YYYYMMDD-HHMMSS-xxxx` (xxxx: 4 küçük hex). Çağıran `TEAM_TASK_ID` verirse o kullanılır. |
| `parent_id` | hayır | string | Üst işin `task_id`'si (toplu koşu, konsey üyesi, öneriden doğan iş) |
| `run_id` | hayır | string | Alt sistemin kendi kimliği (zeroshot runId, dispatch TaskId) |
| `source` | evet | enum | `dispatch`, `zeroshot`, `batch`, `accept`, `council`, `scan`, `improve`, `learn`, `manual` |
| `state` | evet | enum | `submitted`, `working`, `input_required`, `completed`, `failed`, `canceled`, `rejected` |
| `title` | evet | string | ≤ 120 karakter |
| `project` | hayır | string | Çalışma klasörünün son adı |
| `cwd` | hayır | string | Mutlak yol |
| `lane` | hayır | string | `codex-sol`, `agy-neon` … ya da `route/model` |
| `risk` | hayır | enum | `small`, `normal`, `critical` |
| `quota` | hayır | object | `{ "row": string, "h5": number, "weekly": number }` |
| `tokens` | hayır | object | `{ "input": number, "output": number }` (bilinmeyen alan yazılmaz) |
| `duration_s` | hayır | number | |
| `result_ref` | hayır | string | Sonuç dosyası yolu (`decision.json`, `RunDir/<TaskId>.md`, rapor) |
| `summary` | hayır | string | ≤ 300 karakter, sır veya ham prompt içermez |
| `brain_records` | hayır | number | Göreve eklenen ortak beyin not sayısı |
| `lesson_ids` | hayır | string[] | Göreve eklenen Playbook ders kimlikleri |
| `phase` | hayır | enum | İnce aşama: `proposed`, `approved`, `queued`, `verifying`, `blocked`, `worker_done`, `stuck_observed` |
| `attempt` | hayır | number | Aynı `task_id` altında deneme sırası (1'den başlar); yeniden deneme eski kaydı silmez |
| `idempotency_key` | hayır | string | Aynı mantıksal olayın ikinci kez yazılmasını ayırt etmek için (ör. zeroshot submissionKey) |
| `base_sha` | hayır | string | Kod işinde başlangıç commit'i |
| `approval` | hayır | object | `{ "by": "owner"|"lead", "scope_sha256": string, "note": string }`; yalnız onay olayında |
| `needs` | hayır | string | `input_required` iken sahipten ne beklendiği |
| `trace_id` | hayır | string | 32 küçük hex karakter; aynı izdeki olayları bağlar |
| `span_id` | hayır | string | 16 küçük hex karakter; olayın span kimliği |
| `parent_span_id` | hayır | string | 16 küçük hex karakter; üst span |
| `duration_ms` | hayır | integer | Negatif olmayan duvar saati süresi |
| `turns` | hayır | integer | Negatif olmayan yazar yürütme sayısı |
| `quota_delta` | hayır | object | `{ "five": number, "week": number }`; kota yüzdesi puan farkları |

Bilinmeyen alanlar okuyucu tarafından yok sayılır; yazıcı yalnız bu tablodaki alanları yazar.
Bu alanların tümü isteğe bağlıdır; eski olaylar geçerliliğini korur.

## İzler
Her run kendi `trace_id` ve run span kimliğiyle olay yazar. `TEAM_TRACE_ID` ve `TEAM_PARENT_SPAN_ID` geçerli biçimde verilirse kullanılır. Terminal olay çalışma süresini, yazar turlarını ve ölçülebilen kota farkını taşır. `decision.json` aynı metrikleri `metrics` altında saklar. `node bin/team.mjs trace <trace_id> [--ledger <path>]` olayları ebeveyn span'larına göre ağaç olarak gösterir.

## Durum makinesi (A2A görev durumlarından)
`submitted → working → (input_required ⇄ working) → completed | failed | canceled | rejected`
- `completed`, `failed`, `canceled`, `rejected` terminaldir; sonrasında aynı `task_id` için olay geçersizdir.
- `rejected`: iş başlamadan reddedildi (kota yok, kural ihlali, sahip reddi).
- Okuyucu geçersiz geçişi siler değil, `violations` listesinde raporlar.

## Başarı ve onay kuralları
- Kod değiştiren işte (`zeroshot`, `batch`, `improve`) `completed` yalnız test kapısı ve inceleme geçince yazılır; işçi bitti ama doğrulanmadıysa `working` + `phase: verifying`.
- `dispatch` (okuma/araştırma/test) işinde işçinin bitmesi `completed` + `phase: worker_done` olur.
- Onay: iş `input_required` + `needs` ile bekler; sahip/yönetici onayı `working` + `phase: approved` + `approval` olayıdır. Onaylanan kapsamın SHA-256 özeti değişirse yeni onay gerekir.
- Okuyucu aynı `event_id`'yi bir kez sayar.

## Okuyucu
`team-status` (zeroshot-kit `bin/team-status.mjs`; agent-kit `scripts/team.ps1 status` onu çağırır):
- Her `task_id` için son durum; `--state`, `--since <ISO|24h>`, `--source`, `--json`, `--md <dosya>`.
- `--md` çıktısı telefonda okunacak kısa Türkçe özet: açık işler, onay bekleyenler (`input_required` + `needs`), son 24 saatte bitenler/başarısızlar, geçersiz geçişler.

## Uyumluluk testi
- İki kit de `contract/examples/valid.jsonl` ve `contract/examples/invalid.jsonl` örneklerini kendi doğrulayıcısıyla sınar.
- agent-kit `test-kit.ps1`, PowerShell yazıcısıyla geçici bir deftere olay yazar ve zeroshot-kit `team-status --json` ile okur (Node ve zeroshot-kit yoksa test atlanır ve bunu yazar).
