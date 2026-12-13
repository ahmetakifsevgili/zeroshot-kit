---
description: 'RuntimePlan selects executi
on settings and supplies bindings for graph n
odes. It names models and connection fields w
ithout containing secrets.'
---

# RuntimePla
n

A `RuntimePlan` says how each executable n
ode in a graph runs. It selects the run size 
and a default
harness and provider, and gives
 every `step` and `verifier` one binding. It 
contains model
identifiers and connection fie
ld names, never secret values.

[Runtimes and
 connections](../concepts/runtimes-and-connec
tions.md) explains the concepts, and
[Build a
 review loop](../guides/review-loop.md) build
s a complete plan for a custom graph. The Rus
t
types in `openengine-cluster-protocol` are 
authoritative; the
<a href="../cluster/schema
.json#/$defs/RuntimePlan">generated protocol 
schema</a> is the
machine-readable contract.


The complete stored submission, including th
e compiled graph, runtime settings and initia
l input,
is limited to 2 MiB (2,097,152 bytes
) of serialized UTF-8 JSON. Each node's start
 record, including
its bound input and bookke
eping, is limited to 1 MiB (1,048,576 bytes).
 See
[run input limits](../getting-started/fi
rst-run.md#1-write-the-task). These storage b
ounds are
independent of a provider's context
 window and the selected run size.

## Docume
nt fields

`RuntimePlan` is a closed JSON obj
ect. Unknown fields are rejected.

| Field   
   | Required | Value                        
                                             
         |
| ---------- | -------- | --------
---------------------------------------------
----------------------------- |
| `harness`  
| Yes      | Registered harness of the defaul
t lane                                       
      |
| `provider` | Yes      | Provider of
 the default lane, supported by the selected 
harness                    |
| `size`     | N
o       | Target-owned size identifier. Omit 
it to use the target's default.              
   |
| `nodes`    | Yes      | Object mapping
 each executable graph node name to a [node b
inding](#node-bindings) |

Local runs offer `
host`, which uses the current machine's CPU, 
memory and storage; local
validation checks t
he same catalog as execution. Other targets a
dvertise their own identifiers,
such as `smal
l`, `medium`, or `large`; these are examples,
 not universal values. Saved profiles
preserv
e the authored size, and the selected target 
checks availability at admission.

Optional `
workspaceCheckpoints` is a boolean that defau
lts to `true`. Local CLI runs may set it
to `
false` to skip workspace snapshot storage and
 the Restic dependency. Run history, structur
ed
outputs, usage, and logs remain durable. R
estart uses the retained workspace and origin
al graph
input. Selected workspace-checkpoint
 resume is unavailable when snapshots were di
sabled.
This controls file snapshots, not ext
ernal side effects or node retry semantics.
N
amed targets accept opt-out only when they ex
plicitly advertise
`extensions.workspace_chec
kpoint_opt_out.kind = "openengine.workspace-c
heckpoint-opt-out/v1"`.
Clients refuse missin
g or different capability versions before acq
uiring access tokens or sending
run/profile b
odies. Direct targets and hosted integrations
 keep checkpoints required by default.
Opted-
out hosted graphs cannot contain request or w
ait nodes, including nested/imported definiti
ons,
and cannot suspend or recover from a che
ckpoint. History and final outputs remain dur
able.
See the [host integration API](target-r
untime.md#hosted-workspace-checkpoint-opt-out
).
The field is accepted in exact and uniform
 runtime plans and is preserved in saved prof
iles.

```json
{ "workspaceCheckpoints": fals
e }
```

Optional `activeMemory` controls rep
ository and graph recall/collection independe
ntly, and
`globalAgents.postmortem` configure
s the built-in after-run specialists. Both de
fault to enabled
on local CLI runs and direct
 targets. The same sections are accepted by u
niform runtime files.
See [Active Memory](../
guides/active-memory.md) for budgets, provide
r inheritance and opt-out examples.

`harness
` and `provider` form the default lane. Every
 agent node runs on it unless its binding
car
ries its own [`lane`](#per-node-lanes). `size
` applies to the whole run. Model, effort, co
ntext
window, output limit, session scope, an
d connections are chosen per node.

`size` is
 a run-level resource class. zeroshot records
 it with the run and reports it in run
status
. Use `zeroshot target sizes NAME` to list a 
named target's sizes. See
[discovery and size
s](target-runtime.md#discovery-and-sizes).

`
nodes` keys are graph node names: 1 to 128 by
tes matching `[A-Za-z_][A-Za-z0-9_.-]*`.

Thi
s plan binds the three agent nodes of the bui
lt-in `software-change` template:

```json
{

  "harness": "claude",
  "provider": "anthrop
ic",
  "nodes": {
    "worker": { "kind": "ag
ent", "model": "PROVIDER_MODEL_ID", "sessionS
cope": "node_instance" },
    "acceptance": {
 "kind": "agent", "model": "PROVIDER_MODEL_ID
", "effort": "high" },
    "code": { "kind": 
"agent", "model": "PROVIDER_MODEL_ID", "effor
t": "high" }
  }
}
```

## Harness and provid
er

Harness and provider identifiers are boun
ded non-control strings. The host registry va
lidates their
compatibility during admission;
 see [Harness adapters](../project/harness-ad
apters.md) for available
pairs and where each
 adapter runs. The same compatibility rules a
pply to an agent node's
[`lane`](#per-node-la
nes).

`pi/anthropic`, `pi/openai`, `pi/githu
b` and `pi/google` reuse a local Pi login fro
m
`~/.pi/agent`; the other `pi` lanes need a 
connection.

Pi, Copilot, OpenCode and Hermes
 gateway lanes carry `GATEWAY_BASE_URL`, `GAT
EWAY_API_KEY`, and `GATEWAY_API`. The last na
mes the
wire protocol as `openai-responses`, 
`openai-completions`, or `anthropic-messages`
, so one lane
selects the native transport an
d the model identifier stays opaque and calle
r-owned. zeroshot
never infers the protocol f
rom the identifier, and an unrecognized value
 fails before launch.
Pi's gateway model entr
y carries a node's `contextWindow` and `maxTo
kens` only when the caller
has declared them;
 omitted limits keep Pi's own defaults. Built
-in-provider endpoint overrides
keep Pi's cat
alog and receive no synthesized model entry.


To send Pi's `anthropic` lane to a caller-ow
ned Messages-compatible endpoint, declare
`AN
THROPIC_BASE_URL` with any one of the lane's 
credentials (`ANTHROPIC_API_KEY`,
`ANTHROPIC_
AUTH_TOKEN`, or `ANTHROPIC_OAUTH_TOKEN`); a l
ocal run also honors the invoking shell's
`AN
THROPIC_BASE_URL`. The endpoint override inte
rpolates the API key only when the connection

supplies it, so a token keeps Pi's own envir
onment authentication. Pi's `openai` lane lik
ewise
honors `OPENAI_BASE_URL` or `OPENAI_API
_BASE`. Pi ignores these variables itself, so
 zeroshot turns each into a provider
override
 that keeps that provider's own protocol; the
 `openai` lane therefore needs a
Responses-co
mpatible endpoint, and any other protocol use
s `pi/gateway`. A declared endpoint ends
nati
ve-login reuse, so the stored login is never 
sent to that host.

Pi has no permission cont
rol of its own, so a contained `pi` run relie
s on the disposable capsule
rather than a byp
ass argument.

## Node bindings

`kind` selec
ts an agent, script, decision, request, Git d
elivery, or comment delivery binding.
Fields 
belonging to another kind are rejected.

### 
`script`

A script binding executes a caller-
owned program on an existing `step` or `verif
ier`, using the
node's typed input and output
. The node must omit `instructions`. Script b
indings are local only.
Named targets and con
tained placements reject script bindings.

``
`json
{ "kind": "script", "command": ["python
3", "retrieve.py"], "connections": {} }
```


`command` is an executable followed by litera
l arguments. zeroshot does not invoke a shell
.
There must be 1 to 128 entries, each at mos
t 8,192 bytes, with no NUL characters and at 
most
65,536 bytes in total. The executable mu
st be nonblank. Paths resolve from the run wo
rkspace.
Scripts inherit a small process envi
ronment for executable lookup, the user's hom
e directory,
temporary files and locale. Publ
ic run variables and explicitly declared conn
ection fields are
added through the existing 
connection resolver. Other ambient credential
s are not inherited.

The program receives on
e JSON value on stdin, followed by EOF, and m
ust exit zero with exactly
one JSON value on 
stdout. For a step, that value is the plain o
utput, validated against the
step's output sc
hema. For a verifier, stdout must be exactly 
an object with `output`, `signals`
and `diagn
ostic`, for example:

```json
{ "output": nul
l, "signals": { "status": "logged_out" }, "di
agnostic": {} }
```

Every declared signal mu
st be present, with one of its declared label
s; extra signals are rejected.
The output and
 diagnostic must satisfy the verifier's respe
ctive schemas. Missing fields, extra
envelope
 fields, undeclared labels and invalid types 
produce `malformed`. Signals feed existing
ch
oice guards and remain observable in durable 
run history, just as agent verifier signals d
o.

Process input and output are each bounded
 at 8 MiB. A result must also fit the ledger'
s
1 MiB serialized completion event, includin
g execution metadata. Stderr streams live to 
logs and
attach as newline-delimited records,
 with a trailing partial line flushed at norm
al EOF. Each line
has a 16 KiB byte limit; ov
ersized lines are discarded completely with o
ne `diagnostics omitted`
notice. Resolved con
nection values, including multiline pieces an
d escaped forms, are redacted
before log boun
ding, including each multiline piece's escape
d forms and Unicode escapes in
prefixed diagn
ostics, malformed JSON and deeply nested reco
rds. Matching preserves other text
and does n
ot depend on parsing a complete JSON document
.
A redacted top-level JSON object with `"eve
nt":"progress"` or `"event":"action"`
is an i
nfo record; all other stderr is logged at err
or level. Each execution emits at most 1,000

stderr records (including omission notices), 
then one overflow notice, while continuing to
 drain
the pipe. Cancellation stops live emis
sion and preserves process cleanup and termin
al diagnostics.
Stderr continues draining dur
ing process cleanup after a failed input or o
utput transfer.
A nonzero exit becomes `crash
`, and invalid or oversized
JSON becomes `mal
formed`. The ordinary graph error and retry r
ules apply. Cancellation and the
node's optio
nal `timeoutMs` terminate the process tree th
rough the shared process runner.
Linux cleanu
p also covers detached descendants and contro
ller death; Windows uses Job Objects.
macOS p
rocess-group cleanup cannot cover descendants
 that detach themselves. See
[process ownersh
ip](../concepts/execution.md#durable-run-stat
e).
Script nodes record zero native model tok
ens. Services started separately by the appli
cation
may keep indexes or models warm across
 script invocations. Service lifecycle is app
lication owned.

For a complete routing examp
le, save this as `graph.json`:

```json
{
  "
profile": "openengine.graph.full/v1",
  "init
ialInput": { "kind": "record", "fields": {} }
,
  "policy": { "policy": "policy.native-v2@1
", "default": "deny" },
  "root": {
    "kind
": "seq",
    "name": "root",
    "state": { 
"kind": "record", "fields": {} },
    "promot
edStatePaths": [],
    "children": [
      {

        "kind": "verifier",
        "name": "
probe",
        "worker": "demo.probe@1",
   
     "input": { "kind": "null" },
        "ou
tput": { "kind": "null" },
        "inputBind
ings": [],
        "writeBindings": [],
     
   "attempts": 1,
        "signals": { "statu
s": ["ready", "logged_out"] },
        "diagn
ostic": { "kind": "record", "fields": {} }
  
    },
      {
        "kind": "choice",
    
    "name": "route",
        "state": { "kind
": "record", "fields": {} },
        "promote
dStatePaths": [],
        "branches": [
     
     {
            "when": {
              "k
ind": "in",
              "value": { "source"
: "signal", "name": "probe", "field": "status
" },
              "labels": ["logged_out"]
 
           },
            "node": { "kind": "
fail", "name": "login_required", "reason": "r
ejected" }
          }
        ],
        "ot
herwise": {
          "kind": "succeed",
    
      "name": "ready",
          "output": { 
"kind": "null" },
          "bindings": []
  
      }
      }
    ]
  }
}
```

Save the exa
ct runtime plan as `runtime.json`. The defaul
t lane is metadata here; no agent is bound
or
 invoked. Change the last command argument to
 `logged_out` to take the other route.

```js
on
{
  "harness": "codex",
  "provider": "ope
nai",
  "size": "host",
  "nodes": { "probe":
 { "kind": "script", "command": ["python3", "
probe.py", "ready"] } }
}
```

Save this dete
rministic observation as `probe.py`:

```pyth
on
import json
import sys

json.load(sys.stdi
n)
print(json.dumps({"output": None, "signals
": {"status": sys.argv[1]}, "diagnostic": {}}
))
```

Save `{}` as `input.json`, then run
`
zeroshot run --title probe --graph graph.json
 --runtime-config runtime.json --input input.
json`.
Both observations successfully complet
e the verifier. The graph succeeds on `ready`
 and follows
the authored `rejected` terminal
 on `logged_out`; neither observation is a pr
ocess crash.

#### Durable script effects

Fo
r a local step that changes an external syste
m, bind the provider operation to a durable
b
usiness key. The step input must contain the 
named, required string field.

```json
{
  "k
ind": "script",
  "command": ["python3", "pub
lish.py"],
  "effect": { "namespace": "billin
g.create-invoice", "keyField": "invoiceId" }

}
```

Choose a namespace and key that distin
guish the external account, operation and int
ended action.
Include the exact authorized pa
yload or its digest in the typed input. Keep 
credentials out of
both input and output. Eve
ry local run using the same controller state 
directory shares the
journal at `script-effec
ts/journal.sqlite3`. Keep this directory with
 the installation across
restarts and restore
 it together with provider records when movin
g hosts.

The first invocation commits its re
servation before starting the program. An ide
ntical invocation
with a confirmed receipt re
uses the JSON output and checks it against th
e current step schema.
A different input with
 the same key or a reservation without a rece
ipt returns a refusal. If
the host or provide
r disconnects, a failed attempt stays reserve
d even if the provider may have
accepted the 
operation. Only return success from the scrip
t after obtaining the provider receipt.

Insp
ect the record and reconcile it after checkin
g the external provider:

```sh
zeroshot effe
ct status billing.create-invoice invoice-42
z
eroshot effect confirm billing.create-invoice
 invoice-42 --fingerprint HASH --receipt rece
ipt.json --evidence "invoice found in provide
r history"
```

Confirmation records the veri
fied step output for future replay. Neither c
ommand calls the
provider or grants a new att
empt. The journal is local to this host. Sepa
rate hosts executing
the same operation need 
a shared external reservation authority.

Whe
n moving from another controller, export its 
already-used and unresolved keys in a JSON ma
nifest:

```json
{
  "version": 1,
  "namespa
ce": "billing.create-invoice",
  "holds": [{ 
"key": "invoice-42", "evidence": "previous pr
ovider journal entry 731" }]
}
```

Drain the
 source controller before taking the final sn
apshot. Run
`zeroshot effect import-holds bil
ling.create-invoice holds.json` against the d
estination controller.
Repeated imports prese
rve existing holds and their first recorded e
vidence. A collision with a
destination execu
tion aborts the entire import. An imported ke
y appears as `held` and blocks
execution acro
ss runs. Import only keys the source still re
fuses to execute.

### `agent`

| Field      
     | Required | Value                      
                                        |
| -
-------------- | -------- | -----------------
---------------------------------------------
---- |
| `kind`          | Yes      | `agent`
                                             
               |
| `lane`          | No      
 | [Harness and provider](#per-node-lanes); d
efault lane when omitted |
| `model`         
| Yes      | Provider-owned model identifier,
 1 to 2,048 non-control characters |
| `effor
t`        | No       | `low`, `medium`, `high
`, `xhigh`, or `max`; unset when omitted     
|
| `contextWindow` | No       | Model contex
t window, 1 to 10,000,000; unset when omitted
          |
| `maxTokens`     | No       | Mo
del output limit, 1 to 10,000,000; unset when
 omitted            |
| `sessionScope`  | No 
      | `execution` (default) or `node_instan
ce`                           |
| `connection
s`   | No       | [Connection declarations](#
connections); empty when omitted        |

Su
pply the provider's model ID. Each adapter fo
rmats native arguments, such as OpenCode's
`<
provider>/<model>` locator. zeroshot keeps no
 model catalog and does not check whether a m
odel
supports the chosen effort. `contextWind
ow` and `maxTokens` are caller
declarations, 
never inferences: they are validated at admis
sion, emitted only into the
`pi/gateway` mode
l entry, and otherwise left unset for the pro
vider to default. An absent value
retains the
 provider's own limit; a present value must b
e a positive integer in the stated range.

`s
essionScope` controls provider conversation s
tate. It does not change graph state or bindi
ngs.
Checkpoint continuations and answers to 
suspended runs restore supported `node_instan
ce` conversations
from the checkpoint, includ
ing their provider files. Restarts and `execu
tion` scopes start fresh.
Missing, oversized 
or unrestorable conversations start new with 
a system log explanation. Each
controller sta
rts its usage counter at zero; the run retain
s cumulative usage. Active Memory
delivery se
ts begin fresh even for a continued conversat
ion.

| `sessionScope`  | Behavior           
                                             
                                        |
| -
-------------- | ----------------------------
---------------------------------------------
------------------------------ |
| `execution
`     | Opens a fresh provider session for ea
ch execution of the node, then closes it     
                      |
| `node_instance` | R
euses one conversation across node-instance v
isits and supported checkpoint or suspended c
ontinuations |

Use `execution` on reviewers 
when you want an independent check with no le
ftover context from
earlier passes, and `node
_instance` on workers or long-context reviewe
rs when retaining the
provider conversation m
atters more for cached-input token savings. G
raph loop limits apply per
run, so restarting
 an exhausted run begins a fresh review budge
t.

If a reused session is lost, zeroshot fai
ls that execution with `session_lost`. It doe
s not open a
replacement session silently.

#
## `decision`

A decision binding evaluates o
ne categorical question on an existing `verif
ier`, using the
TypeSafe System One request a
nd response format. It makes a direct HTTP re
quest, with no coding
harness or tool access.
 Upstream nodes must supply the evidence thro
ugh ordinary input bindings.

```json
{
  "ki
nd": "decision",
  "api": "systemone",
  "mod
el": "jev-1.14.0",
  "minProbability": 0.85,

  "uncertainLabel": "uncertain",
  "connectio
ns": {
    "decisions": ["DECISION_ENDPOINT",
 "DECISION_API_KEY"]
  }
}
```

All these fie
lds are required. `model` is an opaque, calle
r-owned identifier; `minProbability`
is a fin
ite number from 0 to 1, inclusive. The exampl
e threshold is illustrative: evaluate it
agai
nst your chosen model and workload. A decisio
n has no `lane`, `effort`, or `sessionScope`.


The verifier must have instructions, `attem
pts: 1`, and exactly one signal. Its signal d
eclares
at least two options plus the uncerta
inty label. For example, `route` can declare

`["simple", "complex", "uncertain"]`. Describ
e each option in the instructions. The adapte
r
sends one Choice question named `route`, wi
th the remaining signal labels as criteria an
d null
descriptions. The complete bound input
 becomes `state` and must be a string, record
, or array.

The output must be a record with
 exactly these required fields:

| Field     
      | Payload type                         
                       |
| --------------- | 
---------------------------------------------
-------------- |
| `choice`        | Enum of 
the options, excluding the uncertainty label 
       |
| `probabilities` | Record with one 
required `number` field for each option     |

| `model`         | `string`, preserving the
 identifier returned by the service |

The di
agnostic must be a record with one required s
tring field named `message`. The adapter
chec
ks the complete distribution, its sum, and it
s agreement with the chosen option. It emits

the chosen label when its probability is at l
east `minProbability`; a tie or lower probabi
lity
emits `uncertainLabel`. Output preserves
 the original choice and distribution in both
 cases.
This threshold uses the winning proba
bility, rather than the provider's separate c
onfidence
statistic. Use normal graph guards 
on the signal to select an already authored b
ranch.
A decision binding cannot supply the p
ostmortem's agent model. Graphs with no agent
 bindings
skip Active Memory setup; mixed gra
phs inherit a postmortem model from an agent 
binding.

Declare exactly `DECISION_ENDPOINT`
 and `DECISION_API_KEY` through named connect
ions. Local runs
resolve these fields from sa
ved connections or the invoking environment. 
Named targets use their
connection resolver. 
Supply the full POST endpoint, including its 
path:

| Service                        | Exa
mple `DECISION_ENDPOINT`                     
     |
| ------------------------------ | ---
---------------------------------------------
---- |
| TypeSafe                       | `ht
tps://api.typesafe.ai/v1/systemone`          
     |
| OpenRouter                     | `ht
tps://openrouter.ai/api/v1/systemone`        
     |
| Vercel TypeSafe-compatible API | `ht
tps://ai-gateway.vercel.sh/typesafe/v1/system
one` |

Use that service's bearer API key and
 model identifier. The adapter preserves the 
supplied path
and accepts additional response
 metadata. Endpoints must be absolute HTTP(S)
 URLs without
embedded credentials, a query, 
or a fragment. It follows no redirects. Reque
sts and responses
have a 4 MiB bound and each
 evaluation has a sixty-second ceiling, withi
n any shorter authored
node timeout. Cancella
tion interrupts HTTP work; a failed request d
oes not silently retry or
become an uncertain
ty signal. Known usage survives invalid answe
rs; unavailable usage remains
incomplete. Set
tled outcomes use ordinary run persistence an
d checkpoint replay.

The profile editor's **
Decision model** worker creates a verifier wi
th this contract. Choose
the model and probab
ility threshold, then bind its evidence input
s and configure the named
connection. Changin
g option labels also requires updating the ou
tput enum and probability
fields to match. Ta
rgets must advertise `openengine.decision-mod
els/v1` before the CLI submits
or stores a de
cision-bearing profile. Other question types 
and provider-specific extensions
are outside 
this binding's current contract.

### `git_de
livery`

| Field                 | Required |
 Value                                       
                |
| --------------------- | -
------- | -----------------------------------
------------------------ |
| `kind`          
      | Yes      | `git_delivery`            
                                  |
| `connec
tions`         | No       | [Connection decla
rations](#connections); empty when omitted |

| `pullRequestFeedback` | No       | `conside
r` (default) or `ignore`                     
       |

A `git_delivery` binding has no mod
el, effort, session scope, or lane. Admission
 accepts it only on
a `verifier` node whose w
orker is one of the built-in delivery workers
:

| Worker                         | Accepts
 `pullRequestFeedback: ignore` |
| ----------
-------------------- | ----------------------
--------------- |
| `builtin.git-delivery.pus
h@1`  | No                                   
 |
| `builtin.git-delivery.pr@1`    | No     
                               |
| `builtin.g
it-delivery.pr@2`    | Yes                   
                |
| `builtin.git-delivery.mer
ge@1` | No                                   
 |
| `builtin.git-delivery.merge@2` | No     
                               |
| `builtin.g
it-delivery.merge@3` | Yes                   
                |

The delivery verifier cann
ot have authored `instructions`, must use `at
tempts: 1`, and must declare
the output, sign
als, and diagnostic of its worker's fixed con
tract. `zeroshot template show
software-chang
e --pr` prints a delivery node with the curre
nt contract.

A graph can contain at most one
 delivery node, and no other executable node 
may run in parallel with
it, either as a `par
` sibling or inside a `map` that can have mor
e than one item. A hosting service
may requir
e exactly one delivery node; zeroshot Platfor
m quick runs require one. See
[concurrent wor
kspace changes](../concepts/execution.md#conc
urrent-workspace-changes).

`ignore` skips pu
ll-request discussion. CI, conflict, freshnes
s, and merge-policy checks still apply.

### 
`issue_delivery`

Binds `builtin.issue-delive
ry.write@1`, a trusted verifier without instr
uctions, model, lane or
provider session. Set
tings are `maxIssues` (default 10, range 1–
1,000), `destinations` (repository, Boards/Ji
ra project, or Linear team URLs), and `connec
tions`. Source-bound forge nodes default to t
he source repository or Azure project. A name
d resource connection requires explicit desti
nations. Its input is `issues`, its output is

`issues: [{url}]`, its signals are empty and
 its diagnostic type is null. It may execute 
in loops,
maps and after delivery, and does n
ot satisfy a required-delivery policy. See
[I
ssue nodes](../guides/forge-delivery.md#issue
-nodes) for the complete contract.

### `comm
ent_delivery`

This binding accepts only `kin
d: "comment_delivery"` and optional `connecti
ons`. It has no model,
lane, effort, or provi
der session. It binds a verifier using `built
in.comment-delivery.post@1`
with that worker'
s fixed input/output, signal, and diagnostic 
contracts and no authored instructions.

The 
node reads a required discussion `url` and re
port `body`, plus optional captured `reviewSc
ope`.
Its URL and present scope bind directly
 from required caller input; they cannot chan
ge before
publication. A graph permits one tr
usted delivery node, and comment publication 
must follow all
other executable work and cle
anup, outside loops and maps. The confirmed n
ative result appears in `status.metadata.deli
veryReceipt`, independently of
graph-authored
 terminal output. Declare the installation fi
elds and token of a named resource connection
 to publish independently of the checkout. Th
e receipt then includes `destinationBinding` 
with the requested URL, provider and canonica
l base. See [Review an issue or pull request]
(../guides/review.md).

## Per-node lanes

A 
lane is one harness and provider pair. The pl
an's `harness` and `provider` are the default
 lane
for every agent node, and an `agent` bi
nding can carry its own `lane`. A node's effe
ctive lane is
its `lane`, or the default lane
 when it has none. `size` stays run-level.

T
his plan binds the same three nodes as the [f
irst example](#document-fields). `worker` run
s
on the default `codex`/`openai` lane, and b
oth reviewers run on Claude Code:

```json
{

  "harness": "codex",
  "provider": "openai",

  "nodes": {
    "worker": { "kind": "agent"
, "model": "PROVIDER_MODEL_ID", "sessionScope
": "node_instance" },
    "acceptance": {
   
   "kind": "agent",
      "lane": { "harness"
: "claude", "provider": "anthropic" },
      
"model": "PROVIDER_MODEL_ID",
      "effort":
 "high"
    },
    "code": {
      "kind": "a
gent",
      "lane": { "harness": "claude", "
provider": "anthropic" },
      "model": "PRO
VIDER_MODEL_ID",
      "effort": "high"
    }

  }
}
```

Each `model` goes to the provider
 of its node's effective lane, so here `worke
r` needs an OpenAI
model identifier and the r
eviewers need Anthropic ones.

- `lane` follo
ws the same [harness/provider admission rules
](#harness-and-provider) as the run
  level. 
An invalid pair is rejected when the plan is 
admitted.
- A `git_delivery`, `issue_delivery
` or `comment_delivery` binding cannot carry 
a `lane`.
- A `lane` equal to the run-level p
air is accepted, and the node runs exactly as
 it would without
  one. It is still a `lane`
 field, so the [target support](#target-suppo
rt) check applies to it and
  older binaries 
reject it. Omit `lane` when a node should use
 the default lane.

zeroshot starts one harne
ss adapter for each distinct effective lane, 
and each node runs on its own
lane's CLI. Mod
el, effort, session scope, and connections st
ay per node. Provider access defaults
also co
me from each node's effective lane; see [Conn
ections](#connections).

### Target support


Targets that support lanes advertise `openeng
ine.node-runtime-lanes/v1` in their discovery

document. Before the CLI submits a run or st
ores a profile on a target, it checks the pla
n. If any
node carries a `lane` and the targe
t does not advertise the capability, the comm
and fails after
reading the target's discover
y document and before it requests an access t
oken or sends the plan:

```text
target opera
tion failed: target does not support per-node
 runtime lanes (openengine.node-runtime-lanes
/v1)
```

Plans without a `lane` do not requi
re the per-node capability. Targets separatel
y advertise enabled
harness/provider pairs th
rough `openengine.runtime-harnesses/v1`; see 
[Targets](../concepts/targets.md).
Older zero
shot binaries reject a plan that contains a `
lane` field when they read it.

Local profile
s are saved together in one file in the confi
guration store (`ZEROSHOT_CONFIG_DIR`).
Once 
any local profile carries a `lane`, an older 
binary cannot read that file at all. Every lo
cal
profile command, `--profile local:NAME` r
un, and `zeroshot acp` session then fails, in
cluding for
profiles without lanes:

```text

local controller operation failed: local prof
ile store is malformed
```

To run an older b
inary beside a newer one, give it its own `ZE
ROSHOT_CONFIG_DIR`. To recover, remove
the pr
ofile or its `lane` fields with the newer bin
ary.

### Local runs

Before any agent starts
, a local `zeroshot run` or `zeroshot resume`
 checks that each lane's
registered executabl
e is on `PATH`. A missing executable fails th
e command, and a refused
`resume` does not co
ntinue the run, with a message such as:

```t
ext
lane claude/anthropic needs the `claude` 
executable on PATH
```

A `resume` that resto
res a workspace checkpoint checks after the r
estore, so an executable that only
the checkp
oint contains is still found. Its message fol
lows
`controller exited before becoming ready
:`.

`zeroshot acp` runs the same check when 
each session opens, against that session's wo
rkspace, and
the session request fails with t
he same message. When every `PATH` entry is a
bsolute, it also
checks at startup. An empty 
or relative entry resolves against the direct
ory the harness starts in,
which is known onl
y per session, so then the startup check is s
kipped. The check does not inspect
login stat
e; a missing login surfaces at that lane's fi
rst turn. Lanes with native-login support reu
se
their harness's login. Other lanes need pr
ovider connection fields; see
[Runtimes and c
onnections](../concepts/runtimes-and-connecti
ons.md#runtime-configuration-contains-names-n
ot-secret-values).

## Coverage

`nodes` cont
ains exactly one binding for every `step` and
 `verifier` in the graph, keyed by the node
n
ame. Structural nodes (`seq`, `choice`, `par`
, `loop`, `map`) and terminal nodes (`succeed
`,
`fail`) never get a binding. Admission rej
ects:

- a missing binding for an executable 
node;
- a binding for a structural, terminal,
 or unknown node;
- a `git_delivery` binding 
on a `step`, or on a verifier that does not u
se a delivery worker;
- an `agent` binding on
 a node that uses a delivery worker;
- an `ag
ent` binding on a node without authored `inst
ructions`;
- a worker reference reused on sev
eral nodes with a different contract or bindi
ng kind. Request
  nodes are the exception: e
ach may declare its own signals and output.


## Connections

`connections` maps a connecti
on key to the exact environment field names t
he node may receive.
Values come from the sub
mission environment or a target connection st
ore at run time.

Pi, Copilot, OpenCode and H
ermes `gateway` lanes use the fields below. `
GATEWAY_API` selects the
[wire protocol](#har
ness-and-provider).

```json
{
  "connections
": {
    "gateway": ["GATEWAY_BASE_URL", "GAT
EWAY_API_KEY", "GATEWAY_API"]
  }
}
```

| It
em                       | Limit             
                                             
        |
| -------------------------- | ----
---------------------------------------------
--------------------- |
| Connection key     
        | 1 to 128 bytes, no control characte
rs                                  |
| Field
 name                 | `[A-Za-z_][A-Za-z0-9_
]*`, at most 128 bytes                       
     |
| Field list                 | At leas
t one name, no duplicates                    
                   |
| Keys per node         
     | At most 64                            
                                 |
| Field na
mes per node       | At most 64, and one name
 cannot appear under two keys in the same nod
e |
| Unique field names per run | At most 64
 across all nodes                            
                |

The per-run limit also cou
nts the connection fields and variable names 
of an attached runtime
environment. Each conn
ection value must be 1 byte to 64 KiB with no
 NUL. The static connection
values supplied f
or one run, counting each key and field name 
with its value, must fit in 256 KiB.

When a 
node omits `connections`, zeroshot derives pr
ovider access from that node's
[effective lan
e](#per-node-lanes) for the execution placeme
nt. Local native logins need no
declaration; 
contained targets and non-native providers re
ceive the canonical requirements listed in
[R
untimes and connections](../concepts/runtimes
-and-connections.md#runtime-configuration-con
tains-names-not-secret-values).
A run's conne
ction requirements are the union over its nod
es, so a plan that mixes lanes can require
th
e fields of several providers.

## Uniform ru
ntime configuration

`--uniform-runtime-confi
g` accepts a single agent configuration and e
xpands it into a full plan:

| Field         
   | Required | Value                        
                                             
                              |
| -----------
----- | -------- | --------------------------
---------------------------------------------
-------------------------------- |
| `harness
`        | Yes      | As in `RuntimePlan`    
                                             
                                    |
| `prov
ider`       | Yes      | As in `RuntimePlan` 
                                             
                                       |
| `s
ize`           | No       | As in `RuntimePla
n`; omit it to use the target's default      
                                          |
|
 `model`          | Yes      | As in an `agen
t` binding                                   
                                             
|
| `effort`         | No       | As in an `a
gent` binding                                
                                             
   |
| `contextWindow`  | No       | As in an
 `agent` binding                             
                                             
      |
| `maxTokens`      | No       | As in
 an `agent` binding                          
                                             
         |
| `maxConcurrency` | No       | Ru
n-wide execution limit, default 64, range 1�
�65,536; also supported in exact plans and sa
ved profiles. |
| `sessionScope`   | No      
 | As in an `agent` binding                  
                                             
                 |
| `connections`    | No   
    | Applied to every agent node            
                                             
                    |

`contextWindow` and `m
axTokens` are available in both an exact `age
nt` binding and a uniform
runtime configurati
on. They are caller declarations and are neve
r inferred from the model
identifier.

The CL
I applies these values to agent bindings. It 
uses `request`, `git_delivery` or
`comment_de
livery` or `issue_delivery` bindings for the 
corresponding built-in worker references.

Wh
en selecting the built-in `software-change` t
emplate, omitted `sessionScope` defaults to
`
node_instance` for `worker` and `execution` f
or its reviewers. The worker retains its sess
ion
through implementation and every repair; 
reviewers start fresh each pass. An explicit 
uniform
`sessionScope` still applies to every
 agent. Exact runtime plans and saved graphs 
retain their
authored scopes; use `node_insta
nce` on `worker` in an exact plan to retain i
ts session.

For `auto-research`, an omitted 
uniform `sessionScope` defaults to `node_inst
ance` for `explorer`,
`synthesizer`, `challen
ger`, and `researcher`, and `execution` for `
reviewer`. The normal round has
these five ag
ent bindings; `--push` adds `checkpoint_deliv
ery`. Exact plans must supply these node
name
s and their desired scopes. Existing saved pr
ofiles keep their stored topology and runtime
.

A uniform configuration applies one lane t
o every agent node. Neither `--uniform-runtim
e-config` nor
the Python SDK's `UniformRuntim
e` can express [per-node lanes](#per-node-lan
es); use an exact
`--runtime-config` or an op
aque `RuntimePlan` instead.

## Template deli
very bindings

Built-in templates own their d
elivery nodes. `software-change` defaults to 
a pull-request delivery
verifier named `deliv
er`; `--push` and `--ship` select push and me
rge delivery, and `--delivery none`
omits del
ivery. The existing `worker` handles delivery
 repairs. With
`auto-research`, `--push` adds
 only the trusted `checkpoint_delivery` node;
 the researcher and
reviewer already handle t
he round records and delivery description.
`s
ingle-worker` has no delivery modes.

The CLI
 inserts a `git_delivery` binding. PR and mer
ge delivery resolve the default connection fo
r
the selected forge repository when the bind
ing has no explicit connection. Git
transport
 uses the selected [source credentials](../co
ncepts/targets.md#source-and-delivery-credent
ials).
`--no-pr-feedback` (requires pull-requ
est or merge delivery) sets `pullRequestFeedb
ack` to `ignore`.
See [delivery feedback](exe
cution.md#delivery-feedback) for forge author
ization
rules and lookup failure behavior.

A
 uniform configuration binds the added agent 
nodes too. An exact `--runtime-config` must b
ind
all agent nodes itself. Software-change u
ses `worker`, `acceptance`, and `code` with e
very delivery
mode. It may omit the delivery 
node; if it includes it, the binding must be 
`git_delivery`. List the executable nodes
wit
h `zeroshot template show TEMPLATE` plus the 
same delivery flag.

Custom graphs author del
ivery in both the graph and the plan.

## Con
tributed harnesses

Official local builds inc
lude contributed OpenCode and Hermes adapters
; their native CLIs are
installed separately.
 See [Harness adapters](../project/harness-ad
apters.md) for available providers,
target su
pport and the shared execution and Active Mem
ory contracts.

## Per-node native harness co
nfiguration

An agent binding can include opt
ional, secret-free `harnessConfig` beside `mo
del` and `effort`.
It is one JSON object, bou
nded to 64 KiB of encoded JSON, containing on
ly `args` (an array of
argument strings) and/
or `options` (a JSON object). Each adapter su
pports the carriers below.
Omitting it preser
ves existing behavior. Nodes sharing a lane c
an have different configuration:

```json
{
 
 "harness": "claude",
  "provider": "anthropi
c",
  "nodes": {
    "writer": { "kind": "age
nt", "model": "your-model" },
    "reviewer":
 {
      "kind": "agent",
      "model": "you
r-model",
      "harnessConfig": { "args": ["
--tools", "Read,Grep,Glob"] }
    }
  }
}
```


| Harness     | Carriers                   
                                             
               | Example `harnessConfig`     
                                             
        |
| ----------- | -------------------
---------------------------------------------
---------------------- | --------------------
---------------------------------------------
--------------- |
| Codex       | `args` for 
native `exec`/`exec resume` options          
                               | `{"args":["-
-config","web_search=\"disabled\""]}`        
                        |
| Claude Code | `ar
gs` for native print mode; one inline `--sett
ings` JSON object is supported         | `{"a
rgs":["--tools","Read,Grep,Glob"]}`          
                                |
| Copilot  
   | `options` for native `session.create` / 
`session.resume` parameters                  
  | `{"options":{"availableTools":["view","gr
ep"]}}`                                 |
| P
i          | `args` for native JSON mode     
                                             
          | `{"args":["--tools","read,grep"]}
`                                            
   |
| Antigravity | `args` for native headle
ss mode; one inline `--settings` JSON object 
is supported      | `{"args":["--mode","plan"
]}`                                          
           |
| OpenCode    | `args` for nativ
e `run`; `options` for native inline configur
ation                     | `{"options":{"per
missions":[{"action":"edit","resource":"*","e
ffect":"deny"}]}}` |
| Hermes      | `options
` over its native loaded configuration before
 native policy/agent construction | `{"option
s":{"agent":{"max_turns":12}}}`              
                           |

Argument string
s are passed directly, without a shell. Nativ
e options retain native semantics:
unknown JS
ON keys may be accepted or ignored, and nativ
e versions may behave differently.
zeroshot v
alidates the envelope and reserved controls, 
not a catalog of native settings or tools.
Th
is feature does not guarantee a read-only fil
esystem or protect `tests/` when an allowed n
ative
tool can write files.

`args` configure
s native options; positional task messages an
d unbound `@file` inputs are reserved
for zer
oshot. Each CLI adapter recognizes its native
 separated option operands (including Claude'
s
variadic tool lists and Pi's `--tools -read
`). For other option syntax, bind a value exp
licitly with
the harness's joined form, such 
as `--native-option=value`; unknown option na
mes still reach the
harness. Native values ar
e not validated or translated. A bare value a
fter a no-value switch is
rejected with its `
harnessConfig.args` index instead of being ap
pended or queued as another prompt.

Override
s apply only to that node's invocation/sessio
n and remain present on correction turns,
pro
vider continuation, and node-instance revisit
s. Native configuration discovery remains ena
bled
as before; supplied values override only
 supported settings. OpenCode/Hermes objects 
merge recursively
with existing native object
s; supplied arrays/scalars replace their nati
ve values. User and repository
configuration 
files are never edited. Changing a lane prese
rves the authored object for review;
the new 
harness interprets it without translation. JS
ON import/export and saved profiles retain it
.
Python `RuntimePlan` mappings accept it unc
hanged; `UniformRuntime(harness_config=...)` 
supplies the
same object to every generated a
gent binding.

zeroshot reserves model/provid
er selection and credentials, private state, 
workspace/session identity,
transport, prompt
 and response contracts, required hooks, and 
cleanup/cancellation. Conflicts identify
the 
node, harness and configuration path or flag.
 Credentials must use declared connections. O
paque
Claude `--settings` files and runtime-c
hanging Codex profiles are excluded because t
hey can replace
owned controls; ordinary nati
ve user/project discovery still works. Contai
ned placements also retain
host-owned permiss
ion/resource requirements. Locally, nonempty 
Claude, Codex and Antigravity
overrides suppr
ess automatic permission bypass; permission i
nspection never becomes arbitrary CLI
validat
ion. Antigravity reads `-name` and `--name` a
like, so both spellings of a reserved option

are refused. Its `--agent` and `--add-dir` ar
e reserved too: an added directory contribute
s its own
hooks and can become the working di
rectory of the agent's commands. Its `--setti
ngs` must be one
inline JSON object that leav
es `modelProvider` to zeroshot.

Hook-trust b
ypass and session redirection are reserved, i
ncluding Codex
`--dangerously-bypass-hook-tru
st` and `--worktree`, Claude `--safe-mode`, `
--background`/`--bg`
and `--cloud`, and Pi `-
-fork`. Contained Pi also owns tool selection
 and project trust under
their native aliases
, including `-t`/`--tools` and `-a`/`--approv
e`. Local Pi tool modifiers such
as `{"args":
["--tools","-read"]}` are passed through: Pi'
s exact short tokens do not treat
`-read` as 
the reserved `-r` option.
For OpenCode, Zeros
hot reserves `--standalone`, `--server` and `
--worktree`/`-w` to control
session launch an
d workspace selection, and `--pure` to load i
ts managed plugins. It also
reserves `provide
rs`, `agents`, `plugins` and `commands` and t
heir singular aliases in node
options. Native
 user and project configuration can still sup
ply these settings.

Codex `exec` subcommand 
tokens (`resume`, `fork`, `review`, `help`) a
re runtime-owned anywhere
in `args`; if a nat
ive option needs one as a literal value, use 
its `--option=value` form.
For Codex sandbox 
overrides, pass `["--config", "sandbox_mode=\
"...\""]` instead of
`--sandbox`, which Codex
 rejects on `codex exec resume`.
Codex prompt
 attachments (`--image`/`-i`) are also runtim
e-owned. Claude reserves `--from-pr`, `--tele
port`, `--system-prompt-file`
and `--append-s
ystem-prompt-file` to preserve session and pr
ompt ownership.

Generated review-loop review
ers and built-in auxiliary memory agents reta
in inherited `harnessConfig`,
so copying a bi
nding does not broaden its native restriction
s. Reviewers still receive fresh sessions
and
 do not inherit credentials. Built-in default
s are unchanged when configuration is absent.
 Active
Memory installs its existing hooks/pl
ugins independently; Claude inline settings c
ompose with its owned
hook in a single layer.
 Restrictions can prevent an auxiliary agent 
from completing its work.

A native launch or
 session-initialization rejection fails the n
ode with the native cause through
normal boun
ded, redacted diagnostics and authored error 
routing. It does not trigger response
correct
ion, configuration fallback, or adapter retri
es of rejected initialization. Settings accep
ted
or ignored by the native harness have no 
effective-configuration acknowledgement or ad
ded preflight.

## Host-run wait verifier

Th
e worker `builtin.request.wait@1` uses the fi
eldless binding `{"kind":"request"}`. It is a

verifier with no instructions or `timeoutMs`
, exactly one attempt, no output beyond JSON 
null,
signal `wait: ["elapsed"]` and diagnost
ic record `{message: string}`. Its fixed inpu
t schema is a
record with optional string `du
eAt` and integer `durationMs` fields. Supply 
exactly one, for example
`{"dueAt":"2026-12-0
1T09:00:00+01:00"}` or `{"durationMs":3600000
}`. Bind these inputs from graph
state using 
ordinary input bindings. `--uniform-runtime-c
onfig` supplies the request binding.

Past ti
mes and nonpositive durations succeed immedia
tely. Missing/both fields, malformed times
(i
ncluding times without an offset), and deadli
nes over 30 days ahead produce `refusal` with
 a
log explanation. Waits use wall time and r
echeck within one minute after machine sleep.

Only seq, choice and loop placement is suppo
rted; par or map ancestry is refused.

A host
 may configure an in-place threshold. A remai
ning duration at least that threshold suspend
s
the attempt at its checkpoint with reason `
wait` and `wait.dueAt`. A suspension request 
during an
in-place wait does the same. Contin
uation is refused before due and skips the se
ttled wait once
due. Local and direct targets
 have no threshold and wait in place by defau
lt.

Targets advertise strict marker objects 
under discovery extensions: `request_wait` is

`{"kind":"openengine.request-wait/v1"}`, `ru
n_suspension` is
`{"kind":"openengine.run-sus
pension/v1"}`, and `run_vectors` is
`{"kind":
"openengine.run-vectors/v1"}`. Unknown extens
ion keys are ignored; extra fields inside
the
se markers are invalid. Clients require the r
elevant marker before requesting credentials,

sending a plan or control body, or opening a
 session.

## Execution concurrency

Optional
 `maxConcurrency` limits executing leaf nodes
 and Zeroshot-owned auxiliary agents across
t
he run. Its effective default is 64 on every 
placement; explicit values range from 1 throu
gh
65,536. Admission records the effective va
lue in run metadata. Queued work has no execu
tion
identity, attempt, or timeout until admi
ssion. Map `maxItems` independently limits ac
tive complete
item bodies. Neither limit chan
ges the separate 65,536 logical-visit and loo
p-entry ceilings.

## Human request binding


`{"kind":"request"}` also binds the host-run 
verifier `builtin.request.ask@1`. It has exac
tly one
required string input `text`, a recor
d output whose fields may include nested reco
rds, arrays and filepaths,
authored signals, 
the fixed `{message: string}` diagnostic, one
 attempt and no instructions.
It has no model
, lane, credentials or provider session. `--u
niform-runtime-config` recognizes it.
Request
 nodes require workspace checkpoints and can 
appear in parallel branches and map items.
St
ack profiles exclude requests. The deadline i
s `timeoutMs` from request creation, 7 days b
y default and at
most 30 days. `answer` valid
ates signals and output and continues the sam
e run; late answers settle
with the existing 
`timeout` error. `inbox` reads pending or his
torical questions from vectors.
Named targets
 require `openengine.request-ask/v1`. See [As
k a person](../guides/ask-a-person.md).


