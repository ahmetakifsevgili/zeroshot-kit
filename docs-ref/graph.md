---
description: 'The graph contract defines 
node types, control flow, state, signals and 
bounds for the full-graph and single-worker p
rotocol profiles.'
---

# Graph contract

Thi
s document is normative together with the pub
lic Rust types in
`openengine-cluster-protoco
l`. The Rust types are authoritative when gen
erated projections and
prose disagree. [Build
 a review loop](../../guides/review-loop.md) 
is a complete worked example.

The graph cont
ract defines two profiles:

| Profile       |
 Wire identifier                     |
| ----
--------- | ---------------------------------
-- |
| Full graph    | `openengine.graph.full
/v1`          |
| Single worker | `openengine
.graph.single-worker/v1` |

`openengine-clust
er-server::graph_verifier::ProductionGraphVer
ifier` verifies the full-graph
profile. It re
ads `GraphSpec`, resolves workers through `Wo
rkerRegistry`, and returns
`CompiledGraphIr` 
with proven `StructuralBounds`. Parsing or sc
hema validation alone does not admit
a graph;
 neither does round-tripping a fixture, const
ructing `CompiledGraphIr` directly, or hashin
g
its canonical form. The verifier does not s
tore, schedule, or execute graphs. `ScriptedV
erifier` is
only an admission fixture for tes
ts. Protocol methods and advertised backend c
apabilities remain
separate from verification
.

## Graph wire format

`GraphSpec` has the 
required camel-case fields `profile`, `initia
lInput`, `policy`, and `root`.
Every graph no
de is tagged by `kind`. Node payloads reject 
unknown fields. The optional `networks`
objec
t declares peer communication permissions; om
ission or `{}` grants none.

| `kind`     | C
ontract                                      
                                             
                                             
                   |
| ---------- | ---------
---------------------------------------------
---------------------------------------------
---------------------------------------------
---------- |
| `step`     | Stable name and v
ersioned worker reference; optional bounded a
uthored instructions; declared input/output t
ypes and bindings; positive bounds           
   |
| `verifier` | The bounded worker surfac
e plus optional bounded authored instructions
, named finite-enum signals, and a declared d
iagnostic type                          |
| `
seq`      | Declared state, non-empty ordered
 children, promoted state paths              
                                             
                                |
| `choice` 
  | Declared state, non-empty authored-order 
guarded branches, optional `otherwise`, promo
ted paths                                    
                        |
| `par`      | Decl
ared state, non-empty branches, promoted path
s, and a tagged join                         
                                             
                |
| `loop`     | Declared sta
te, body, optional structured `until`, positi
ve default `maxIterations`, optional `maxIter
ationsInput`, promoted paths; syntactically d
o-while |
| `map`      | Declared state, body
, structured array selector `over`, positive 
concurrent-item limit `maxItems`, promoted pa
ths                                          
|
| `profile`  | Name of a saved run profile 
in the caller's catalog to expand at submissi
on                                           
                                     |
| `suc
ceed`  | Declared output type and structured 
state-to-output bindings                     
                                             
                             |
| `fail`     |
 One reason label. Runtime labels such as `un
handled` are reserved.                       
                                             
                     |

Waiting and asking ar
e verifiers with host-run workers, not separa
te kinds:
`builtin.request.wait@1` pauses unt
il a time or for a duration
([Wait until a ti
me](../../guides/wait.md)), and `builtin.requ
est.ask@1` suspends for a person's
answer ([A
sk a person](../../guides/ask-a-person.md)). 
Both are refused below `par` or `map`. For
ev
ery building block in one place, see [What a 
graph is made of](../../concepts/graphs.md).


Parallel joins are `all`, `any`, `quorum { c
ount }`, or `first { when }`. The closed work
er error
channel is `timeout`, `crash`, `malf
ormed`, and `refusal`. Choice reachability/ex
haustiveness, loop
exit satisfiability, selec
tor typing, dominance, promotion safety, and 
structural folds are
production-verifier resp
onsibilities, not parser claims. Omitting `ti
meoutMs` lets a node run until
completion or 
cancellation. On a request verifier (`builtin
.request.ask@1`), `timeoutMs` is the
request 
deadline from creation: omission means 7 days
, with a maximum of 30 days. Other explicit
n
ode deadlines accept the `PositiveInteger` wi
re range.
Built-in graphs omit deadlines for 
every node; provider processes have no separa
te execution
deadline. Custom graphs may stil
l declare a node deadline.

After a step or v
erifier uses its crash retry attempts, a fina
l worker error ends its path as a
`fail` with
 reason `unhandled` unless a guard anywhere i
n the graph reads that node's `error`
selecto
r. The failure context names the node and err
or code. Error reads in a choice condition,
l
oop `until`, or `first` join `when` count, in
cluding selectors inside `all`, `any`, `not`,

`k_of_n`, and `k_of_map`. This is a graph-wi
de rule: the guard need not execute or match 
the
particular error label. A node with an er
ror read retains authored routing, and an opt
ional step
can use such a guard to continue a
fter errors. There is no additional graph fie
ld or validation
requirement. Like an authore
d `fail`, propagation follows the enclosing g
roup's terminal semantics.

Normal-success co
ntinuation requires every branch for `all`, o
ne branch for `any`/`first`, and
`count` bran
ches for `quorum`. Quorum flow and promotion 
guarantees range over every valid
size-`count
` completing branch set. A set is valid only 
when its branch-completion predicates are
joi
ntly satisfiable under one legal control assi
gnment; branches guarded by mutually exclusiv
e
outcomes never fabricate a completion set. 
Quorum one behaves as alternatives, while quo
rum over
every branch carries the same comple
tion guarantees as `all`. For `all`, `any`, a
nd `quorum`, the
verifier conservatively corr
elates `joined=reached|quorum_unreachable` wi
th that required-completion predicate;
assign
ments combining `reached` with an unsatisfied
 predicate or `quorum_unreachable` with a
sat
isfied predicate are not legal control assign
ments. Inside a map, this correlation is appl
ied
to each item's joint join/branch-control 
outcome before `k_of_map` aggregates label co
unts.
For `first`, a completed candidate uses
 its own available results and pre-parallel f
acts.
Other racers remain unknown. Short-circ
uit truth allows either accepted reviewer to 
establish
`any(a.accepted, b.accepted)`; cond
itional controls contribute only on their sel
ected route.
The guard must reference a racer
 and at least one candidate must be able to e
stablish it.
Pending branches remain potentia
l contributors until they settle. The reducer
 may finish a branch
or map body, run a queue
d item, or enter another loop round before de
ciding whether it qualifies.
It does not simu
late future writes, map sizes, choice routes,
 convergence, or alternative loop exits.
An u
nfinished loop's current-round controls canno
t establish a final result; completed loops e
xpose
only their final-round facts. Missing f
oreign controls remain unknown, including ben
eath negation.

A branch that reaches `fail` 
or `succeed` before join satisfaction ends th
e run with that terminal's
reason or output, 
including through nested groups, maps and loo
ps. Recorded history orders the
terminal agai
nst join satisfaction: an earlier satisfied j
oin continues and discards slower
branches' t
erminals. The earliest terminal wins; canonic
al branch order breaks ties between
terminals
, and a terminal tied with join satisfaction 
wins.
A terminal or a satisfied join cancels 
or voids remaining active and queued losers t
hrough confirmed
cleanup. When every candidat
e settles without satisfying `first`, it repo
rts `no_satisfier`.
For `all`, `any` and `quo
rum`, `joined=quorum_unreachable` remains in 
the contract but no longer
occurs: a noncompl
eting branch ends the run instead. Unstarted 
losers cannot cause a work-limit failure. Eac
h next
actual executable visit or loop-body e
ntry checks its own 65,536-unit ceiling befor
e consuming it;
queued work spends neither at
tempts nor timeout. Static graph validation s
eparately preserves
signal/error exclusivity 
and sound correlated aggregate proofs without
 consulting runtime history.

Worker failures
 retain those four codes. Native machine-read
able credential rejections use
`refusal` with
 reason `authentication_required`; rejected m
odels use `refusal` with reason
`model_unavai
lable`, and their diagnostic names the reques
ted model. A force-stopped node uses
`refusal
` with reason `stopped` and logs that it was 
stopped. Guards on `refusal` see all three
ca
ses as well as task and policy refusals. Thes
e outcomes receive neither an adapter continu
ation
nor another node attempt. Active Memory
 skips its postmortem, with an explanation in
 the log,
when the selected source node's fin
al outcome is an authentication or model reje
ction, including
restored checkpoint prerequi
sites.

Each harness supplies the signals use
d to classify credential and model errors.

|
 Harness     | Rejected credential           
                                             
                                             
                                     | Model 
not accepted                                 
                                             
                                             
                                   |
| ------
----- | -------------------------------------
---------------------------------------------
---------------------------------------------
----------------------------- | -------------
---------------------------------------------
---------------------------------------------
---------------------------------------------
--------------------------- |
| Claude      |
 `authentication_failed` on `system/api_retry
` or an assistant error, or numeric `api_erro
r_status: 401`, followed by a failed result  
                       | A failed result with
 the native stderr marker `[claude-code:unrec
ognized_model]` and its JSON `model` field. A
 successful result keeps its answer despite t
his warning.         |
| Codex       | No dis
tinct signal in exec JSON: `error` and `turn.
failed.error` expose only `message`; remains 
`crash`/`declared_failure`.                  
                | Same message-only exec erro
r; remains `crash`/`declared_failure`.       
                                             
                                             
              |
| Copilot     | `session.erro
r.data.errorType: authentication`, including 
the equivalent request-correlated RPC error d
ata                                          
         | Generic `query` errors do not dist
inguish model rejection; remains `crash`/`dec
lared_failure` when no specific signal is ava
ilable.                                      
       |
| Pi          | Failed assistant mes
sages expose `stopReason` and `errorMessage`,
 without a credential rejection class; remain
s `crash`/`declared_failure`.                
  | Native model selection and failed assista
nt messages provide no distinct model rejecti
on class; remains `crash`/`declared_failure`.
                                             
|
| OpenCode    | Native `provider.auth` or s
tatus 401                                    
                                             
                                        | Nat
ive `provider.no-route` with the `Model unava
ilable:` prefix, or `provider.invalid-request
` with status 404 and JSON response code `mod
el_not_found`.                        |
| Her
mes      | Failed native result `failure_reas
on: auth` or `auth_permanent`                
                                             
                                 | Failed nat
ive result `failure_reason: model_not_found` 
or `model_entitlement`. Older native results 
without `failure_reason` remain `crash`/`decl
ared_failure` for either case. |
| Antigravit
y | Startup error `authentication failed`, or
 the `AGY_ERROR` status `UNAUTHENTICATED`, `P
ERMISSION_DENIED`, or `INVALID_ARGUMENT` with
 reason `API_KEY_INVALID` | Startup error `in
valid model selection`, or the `AGY_ERROR` st
atus `NOT_FOUND`.                            
                                             
                        |

These mappings app
ly locally and through hosted capsule transpo
rt. A cut or malformed provider
response stre
am remains `crash`/`declared_failure` and ret
ains the harness's existing continuation
poli
cy and the node's crash attempts. A malformed
 **worker response contract** instead remains

`malformed`/`malformed_result` after its all
owed corrections.

Claude account/session quo
ta exhaustion uses `refusal` with the existin
g `declared_failure` reason
when a native `ra
te_limit_event` has `rate_limit_info.status: 
rejected` and the native turn ends
with an ex
plicitly failed native result. Confirmed quot
a exhaustion bypasses adapter continuation
an
d automatic crash attempts. Missing, wrongly 
typed or unrecognized result subtypes cannot

confirm quota exhaustion; their existing fail
ure handling stays in place. The ordinary
fai
lure context identifies the affected node and
 retains available reset information plus man
ual
resume guidance. Whole-second numeric res
et timestamps are displayed in UTC; other num
eric hints
and ambiguous text such as `5:08 P
M` retain their values without an inferred da
te or timezone.
Missing or malformed reset da
ta does not hide a
confirmed quota failure. A
llowed events, warnings (including `overageSt
atus: rejected` with an
allowed status), and 
rejected limits followed by a successful resu
lt do not fail a node. Ordinary
transient thr
ottling without that confirmed rejection keep
s its existing retry behavior.

Antigravity's
 `AGY_ERROR` status `RESOURCE_EXHAUSTED` on a
 failed result is confirmed quota
exhaustion 
too.

Codex exec usage-limit failures remain 
`crash`/`declared_failure`: its native `error
` and
`turn.failed.error` expose only `messag
e`, including in
[Codex 0.166.0](https://gith
ub.com/openai/codex/blob/rust-v0.166.0/codex-
rs/exec/src/exec_events.rs).
That interface h
as no machine-readable quota class or reset t
imestamp. Zeroshot does not classify
the mess
age wording, so these failures retain continu
e-once and authored crash attempts. The
provi
der's reset hint remains in its diagnostic.


Built-in graphs take their existing failure r
oute for a confirmed quota refusal. Custom gu
ards
and loops retain control of recovery; th
ere is no global abort, cooldown, waiting unt
il reset, or
automatic resumption. After usag
e becomes available,
[resume the failed run](
../../guides/observe-and-control.md#restart-o
r-resume-a-failed-run) using its
retained wor
kspace or an available checkpoint.

## Profil
e imports

Place a node such as `{"kind":"pro
file","name":"review","profile":"code-review"
}` in a local
profile or inline graph submitt
ed with `zeroshot run`. You can also add the 
reference in the
local profile editor. The na
med profile must already be saved in the loca
l profile store.
Each submission reads the cu
rrent definitions of all referenced profiles 
from one store snapshot.
The admitted graph a
nd recovery data retain the resolved bodies, 
so a subsequent edit takes
effect on the next
 submission. Imports may nest and may appear 
inside ordinary groups.
Admission rejects mis
sing profiles, dependency cycles and expansio
ns that exceed graph bounds.
All imported pro
files must use the parent graph policy. ACP r
equires profiles without saved-name
imports. 
A named hosted target may accept imported **r
emote saved profiles** when it advertises
[ho
st-owned saved-profile expansion](../target-r
untime.md#saved-profile-imports). Named-targe
t
inline graphs and local saved profiles with
 imports remain unsupported.

The imported pr
ofile receives its declared input fields from
 the enclosing state and can
materialize its 
usual root defaults. Its own state and graph 
controls remain scoped to its body.
It uses t
he same workspace and run limits as its calle
r, and its leaves keep their own runtime
bind
ings. The run's initial input still supplies 
input-driven loop limits throughout the expan
sion.

A `succeed` in the imported body ends 
that body and then continues in the caller. E
xisting
early-exit and cancellation rules app
ly within the body. Its output payload is the
 result for
standalone execution and can be e
xported to the caller with optional `writeBin
dings`:

```json
{
  "kind": "profile",
  "na
me": "replies",
  "profile": "ticket-replies"
,
  "writeBindings": [
    { "target": ["repl
y"], "value": { "node": "replies", "channel":
 "out", "path": ["reply"] } }
  ]
}
```

The 
target must exist in the caller's state. Ever
y successful completion in the imported scope

must return the selected field as required, 
with a type compatible with that target. Nest
ed
profiles' completions belong to their own 
scopes. The actual terminating completion sup
plies the
value; writes follow the usual loop
, map indexing and promotion rules. The edito
r offers these
result fields as sources for l
ater inputs. Selecting a record or array pres
erves its complete value
type, including opti
onal descendants. A compatible nested field r
emains selectable when another
field makes it
s containing record incompatible across compl
etions. Saving retains the reference
and bind
ings; admission and recovery freeze the linke
d definition.

Bindings select only that prof
ile node's `out` channel. Child outputs, stat
e, signals, errors and
completion artifacts r
emain private; a profile has no controls for 
caller conditions. Omitting
bindings preserve
s the existing behavior and graph identity. E
ngines predating result bindings
reject graph
s using the new field. A `fail` still propaga
tes, and the outer graph authors the run's te
rminal.
Resolved graph views include the impo
rted `body` and its `initialInput` schema.

#
# Peer networks

`GraphSpec.networks` maps ne
twork names to `members` and `publishers` set
s. Names use the same
bounded identifier type
 as node names. A network must have at least 
one member. Every publisher
must also be a me
mber, and every listed
node must name an exec
utable graph node with an agent runtime bindi
ng. A network declaration
applies to all inst
ances of that logical node, including mapped 
instances. Omitted `publishers`
defaults to a
n empty set, granting receive-only access.

`
``json
{
  "networks": {
    "review": {
    
  "members": ["builder", "reviewer"],
      "
publishers": ["builder"]
    }
  }
}
```

Thi
s fragment belongs beside `profile`, `initial
Input`, `policy` and `root` in the graph. Adm
ission
rejects unknown node references and pu
blishers outside their network's member set. 
The default is
deny: undeclared networks gran
t no publication or message-delivery access. 
Only authorized
publishers receive publicatio
n instructions and a host-owned execution cap
ability. Other members
receive attributed pee
r messages; nodes outside the member set rece
ive neither those messages
nor publication co
ntext.

A publisher may address several netwo
rks in one message. Membership overlap yields
 one delivery
per recipient, and the originat
ing node instance stays excluded across provi
der sessions and
run continuations. Other map
ped instances of the same logical node can re
ceive it. The message's `once`
mode consumes 
one receipt per recipient node instance; `sta
nding` consumes one receipt per
provider conv
ersation. Message publication supplements pri
vate agent context without changing
authored 
instructions, routing, bindings or scheduling
. See [Send a peer message](../../guides/obse
rve-and-control.md#send-a-peer-message).

## 
Data and control separation

No selector or g
uard is source text. `DataSelector` is tagged
 by `source` and reads only a bounded,
non-em
pty `FieldPath` from `state` or the current m
ap `item`. An input binding has an explicit t
arget
path and data selector. A write binding
 has an explicit target and a `NodeOutputSele
ctor` naming a
node, the closed channel `out`
, `signal`, or `diagnostic`, and a field path
.

The graph format has no whole-payload bind
ing: executable inputs and `succeed` outputs 
must be `null` or records
that bindings can c
onstruct through non-empty field paths. Scala
r, enum, and array payloads remain
valid else
where in the closed algebra and as nested rec
ord fields; they are not implicitly copied
or
 defaulted at a payload root.

A root group c
an add required state fields with determinist
ic empty values: `null`, `""`, `[]`,
and reco
rds composed of such fields. Initial input is
 validated unchanged; these defaults belong
t
o graph state. Optional fields stay absent, a
nd supplied values are preserved.

Control gu
ards use a separate AST and cannot contain `D
ataSelector`:

| `kind`       | Fields       
                                             
     |
| ------------ | ---------------------
----------------------------------------- |
|
 `in`         | One `ControlSelector` and a n
on-empty enum-label set           |
| `all`, 
`any` | Non-empty guard lists                
                          |
| `not`        | 
One guard                                    
                  |
| `k_of_n`     | Positive
 count, non-empty finite selector list, enum-
label set |
| `k_of_map`   | Positive count, 
one bounded group selector, enum-label set   
  |

A `ControlSelector` names a node/group, 
a closed source (`signal`, `error`, or `group
`), and an
optional field. JavaScript, JSONPa
th, regular expressions, commands, endpoints,
 environment
variables, credentials, provider
 secrets, and free-form expressions are not f
ields in this AST.
Unknown-field rejection pr
events them from being smuggled into otherwis
e valid nodes.

## Stable references and poli
cies

Workers and policies are references of 
the form `name@positiveVersion`. Graphs canno
t represent a
typed command, executable path,
 endpoint, credential, bearer token, environm
ent value, inline
permission, or provider sec
ret. Executable `instructions` are opaque pro
mpt guidance and grant no
runtime authority. 
A policy binding contains one versioned polic
y reference and permits only
`deny` as its de
fault. Registry descriptors and policy implem
entations are outside this contract.

## Clos
ed payload algebra and subtyping

`PayloadTyp
e` is tagged by `kind` and is closed over `nu
ll`, `boolean`, `integer`, `number`,
`string`
, `filepath`, structural `record`, homogeneou
s `array`, and finite `enum`. A record maps f
ield names to
`{ type, required }`. Enum labe
ls are non-empty, unique, sorted, and finite.
 The algebra contains no
unions, references, 
definitions, tuples, custom schema keywords, 
regex constraints, or arbitrary
JSON Schema.


For source type `S` and target type `T`, `S 
<: T` is exactly:

| Source and target       
     | Rule                             |
| -
--------------------------- | ---------------
----------------- |
| Equal primitive kinds  
      | Yes                              |
| 
`integer` to `number`        | Yes           
                   |
| Any other primitive wi
dening | No                               |
|
 `array<S>` to `array<T>`     | Exactly when 
`S <: T`            |
| Enum `S` to enum `T` 
        | Every label in `S` occurs in `T` |

| Record `S` to record `T`     | Width and de
pth rules below      |

For records, every re
quired field of `T` must exist as required in
 `S`, and its value type must be a
subtype. A
n optional field of `T` may be absent from `S
`; if present, its value must subtype the
tar
get value. A required source field may satisf
y an optional target field. An optional sourc
e field
never satisfies a required target fie
ld. Extra source fields are allowed. The rela
tion is recursive,
deterministic, side-effect
 free, and never delegates to general JSON Sc
hema evaluation.

A `filepath` is a nonempty 
string naming an existing regular file or fol
der inside the execution
workspace or its hos
t-accepted run input location. Submission and
 request-answer filepath fields
also accept a
uthorized target selections or private upload
 handles; admission replaces them with
run-ow
ned paths. See [file inputs](../target-files.
md#run-inputs-and-file-answers).
Worker and v
erifier responses validate these paths, inclu
ding nested fields, through
the ordinary resp
onse correction flow. It has no MIME constrai
nt and is distinct from `string`;
an ordinary
 string never triggers filesystem access. Val
idation alone publishes nothing.

Request ver
ifiers (`builtin.request.ask@1`) and `succeed
` nodes accept an optional `artifacts` map:


```json
{
  "folder": { "kind": "literal", "p
ath": "report" },
  "file": { "kind": "bindin
g", "value": { "source": "state", "path": ["r
eportPath"] } }
}
```

Bindings must select `
filepath` fields. Literal paths are relative 
to the working root or absolute
paths confine
d to it. At an executed request or outer grap
h success, the host rechecks every
selected p
ath before exposing the complete set. A profi
le's internal success continues its caller
wi
thout publishing. Unselected branches and ord
inary node results expose no files. Artifact

declarations participate in graph identity an
d saved-profile expansion. See
[target files]
(../target-files.md) for capture, access and 
retention.

## Production full-graph verifica
tion

The verifier runs deterministic synchro
nous structural and semantic passes before ac
cessing the
worker registry. Any structural d
iagnostic prevents registry lookup. Worker ab
sence, unavailable
versions, descriptor misma
tch, profile mismatch, verifier-contract mism
atch, and schema
incompatibility are graph re
jections. Internal errors are reserved for im
possible invariant or
compiled-IR constructio
n failures after successful validation.

Sele
ctors use closed finite domains: verifier sig
nals use their declared labels; worker errors
 are
`timeout|crash|malformed|refusal`; loop 
`terminated` is `converged|exhausted`; `all|a
ny|quorum` parallel `joined` is `reached|quor
um_unreachable`; and `first`
parallel `raced`
 is `satisfied|no_satisfier`. Choices are fir
st-true in authored order and are
checked ove
r the bounded legal control space. An `otherw
ise` alternative is rejected as unreachable
w
hen earlier branches cover that space and doe
s not participate in flow analysis. Loops are

do-while. When present, their exit guard mus
t use a verifier guaranteed to execute on eve
ry
iteration. When `until` is absent, the bod
y repeats to `maxIterations` unless a termina
l node ends
the graph first.
`maxIterationsIn
put`, when present, names an integer path in 
`initialInput`. Native-v2 run
admission repla
ces the default bound with that run's positiv
e safe integer, then verifies the
resulting g
raph again. An absent input value retains the
 authored default. Reusable profiles are
veri
fied against that default; the general execut
ion and loop-entry budgets still constrain ea
ch
admitted run.
Signal and error controls fr
om one executable are mutually exclusive outc
omes. Map aggregates
count joint per-item out
comes, so one mapped execution cannot contrib
ute both a success signal and
an error. They 
also preserve per-item execution flow: guaran
teed sequential successors,
descendants of a 
full-completion parallel, and do-while body d
escendants must emit one success or
error out
come. A conditional successor emits an outcom
e exactly when its first-true choice residual

selects that route. For a promoted map path 
`p: array<T>`, a body write to `p` writes one
 `T` at the
current input index; indexed valu
es are collected in input order. The promotio
n is total, so an
empty selected input define
s `p` as `[]`, but the promoted array retains
 each mapped executable's
success/error prove
nance until control excludes every mapped run
time error. Choice residual
assignments deter
mine channel availability:
`out`, `signal`, a
nd `diagnostic` are unavailable on every reac
hing error path, while terminal
alternatives 
do not contaminate later fall-through flow. E
very `k_of_n`/`k_of_map` label must belong
to
 the applicable closed selector domains. Exec
utable write bindings are success-outcome eff
ects:
an output-backed optional state path re
mains undefined while that executable's runti
me-error
outcomes can reach the reader. A res
idual branch that excludes every runtime erro
r makes the write
definite. State promotion p
reserves this outcome provenance and cannot t
urn a conditional write
into a definite one. 
Definition flow retains exact path/type guara
ntees from required initial input
through nes
ted group-state widening. A descendant write 
invalidates stale ancestor refinements.
Paral
lel promotions remain conditional until a `re
ached` or `satisfied` residual excludes the
g
roup failure outcome; unguarded continuation 
cannot consume success-only branch writes.
Co
nditional ownership is target-granular across
 nested parallel groups, choice merges, and l
ater
sequential writers. Parallel failure lab
els `quorum_unreachable` and
`no_satisfier` r
estore the incoming pre-par definitions and e
xpose no winner or branch-promotion
data. Aft
er successful routing, a binding defines its 
target only when the selected output or
diagn
ostic path is required; writing a required re
cord defines only its required descendants, n
ever
optional descendants.

The full-graph pr
ofile has fixed ceilings:

| Bound           
              |   Maximum |
| ---------------
-------------- | --------: |
| Graph nodes   
                |     4,096 |
| Graph depth  
                 |        64 |
| Guard nodes 
                  |     4,096 |
| Count state
s per map check    |    65,536 |
| Search ste
ps per check        | 1,048,576 |
| Concurren
t map items          |    65,536 |
| Attempts
 per executable node  |       100 |
| One-run
 executable node count |    65,536 |
| Total 
loop-body entries       |    65,536 |
| Run e
xecution concurrency     |    65,536 |

Compl
eted-item replay retains scoped runtime facts
 and promoted values rather than full caller

state per item. Probe results are released be
fore decision replay; collections still requi
re every
item to write the promoted path and 
retain input ordering.

Maps process their co
mplete input. `maxItems` limits the number of
 items whose complete bodies
are active, incl
uding nested work. Waiting parents consume no
 leaf execution slot. Runtime
`maxConcurrency
` defaults to 64 on every OS and placement an
d accepts positive overrides through
65,536. 
It counts owned executing leaves and auxiliar
y agents; native tool subprocesses do not
con
sume separate slots. Queue waiting spends no 
attempt or execution timeout. Authored termin
als
and joins can still void unnecessary work
.

Only `step` and `verifier` count as logica
l executable visits. Retries stay in the same
 visit.
The host enforces 65,536 logical visi
ts and 65,536 loop-body entries against durab
le history,
including checkpoint prefixes. Kn
own excess work fails before dispatch; dynami
c expansion fails
at the responsible node bef
ore crossing a ceiling. Concurrency never pro
ves total cardinality.
Structural bounds are 
guaranteed upper limits: static graphs derive
 them from structure, while
maps rely on the 
same runtime work ceilings. They do not bound
 map input cardinality.

Aggregate checks pre
serve each item's joint outcomes and conditio
nal presence. Structural map
bodies can compl
ete without executable visits, so analysis as
sumes no cardinality bound from
concurrency o
r leaf-work ceilings. The verifier clips
join
t label counts at the largest queried thresho
ld, so common `k_of_map(..., 1)` checks reach
 a
fixed set of states independent of input l
ength.

The verifier decides each condition b
y search, not by listing every combination of
 how the nodes
it depends on can end. A check
 reads only the controls that its condition a
nd their join, loop and
map rules mention. La
bels a check cannot tell apart count as one, 
and controls no rule connects add
to the work
 instead of multiplying it, so another review
er or signal costs its own size.

Inside one 
map, the parts of an item that no rule ties t
ogether are folded into saturated counts
sepa
rately and meet only in the number of items, 
so a guard that reads several independent
rev
iewers of one map also costs the sum of their
 sizes. What a rule does tie together is stil
l
listed jointly, for example the branches of
 an `any`, `quorum` or `first` join, and so a
re the
items of a map nested in another map's
 item. A part whose states depend on the exac
t number of
items for more than 64 items is f
olded with the rest of its item. Each part ma
y have at most
65,536 distinct count states.


One check may take 1,048,576 search steps, a
 backstop far above authored graphs that chec
ks do
not share. A join lists every set of br
anches it can complete with, and writing thos
e sets out
counts toward its steps. A check t
hat passes either bound reports `ceiling_exce
eded` at the
choice, join or guard it was dec
iding; there is no user budget or timeout set
ting.

Graph-bearing JSON decoding first chec
ks a fixed 512-container envelope for structu
ral arrays,
payload nesting and transport wra
ppers. The graph verifier separately checks a
uthored depth 64.

Nested parallel outcomes u
se joint retained-branch witnesses during ana
lysis. The required winner
count and branch e
ligibility constrain these witnesses together
, before per-item aggregation.
Conditional co
ntrols from omitted branches remain unavailab
le, including when a nested group was
skipped
 entirely. Proofs cannot combine results from
 mutually exclusive winners.

## Diagnostics,
 bounds, and artifact receipts

Verifier outp
ut uses structured `GraphDiagnostic` values. 
Severity and diagnostic code are
closed enums
. Paths are arrays of field, index, or node s
egments, never JSONPath strings. The codes
co
ver schema safety, reachability, choice exhau
stiveness, loop exit satisfiability, missing 
bounds,
write conflicts, ceiling excess, cycl
ic references, undefined reads, and invalid g
raph shape.

A rejected graph's error text na
mes the first diagnostic's path and message, 
then the number of
further diagnostics. The p
ath shows field names with their `[index]` an
d node names in backquotes.
The message is ne
ver shortened. The count and then the path on
ly use the bytes the message leaves
within 1,
024 bytes: the count is left out when it does
 not fit, and `.../` replaces leading path
se
gments that do not fit:

```text
graph verifi
cation rejected the graph at root/`run`/child
ren[1]/`check`/branches: control analysis of 
this condition exceeds 65536 count states or 
1048576 search steps (and 1 more diagnostic)

```

`StructuralBounds` carries a termination
 witness, a positive executable-visit upper l
imit,
a positive concurrency upper limit, and
 positive per-node attempt ceilings. Maps rel
y on runtime
ceilings for dynamic work; their
 bounds do not assert input cardinality. A te
rmination witness is either an acyclic node
o
rder or a bounded structural ranking with pos
itive maximum iterations.

`ArtifactRef` is a
 durable receipt containing only:

- opaque `
artifactId`;
- lowercase 64-hex `sha256`;
- J
avaScript-safe `byteLength`;
- `mediaType` an
d stable `typeId`;
- producer node and worker
 reference;
- generation, run ID, and positiv
e attempt lineage;
- `public`, `internal`, `c
onfidential`, or `restricted` redaction class
.

Artifact bytes, inline payloads, filesyste
m paths, signed URLs, bearer tokens, and cred
ential
material are deliberately unrepresenta
ble.

## Canonical compiled IR and identity


`CompiledGraphIr` contains the profile, initi
al input type, policy binding, root, proven
s
tructural bounds, and any peer networks. Cano
nical bytes are compact UTF-8 JSON after thes
e
transformations:

- object/map keys, record
 fields, bindings, signal names, enum labels,
 policy/set-like collections,
  promoted path
s, and other semantically unordered collectio
ns are sorted; binding and `k_of_n`
  selecto
r multiplicity is preserved;
- commutative `a
ll`/`any` operands are recursively flattened,
 sorted, and deduplicated;
- parallel branche
s are sorted by stable node name;
- sequence 
child order, choice branch order, loop/map bo
dy structure, and every semantic order are
  
preserved;
- optional/default fields are seri
alized explicitly, with an empty network map 
omitted;
- floats and non-finite values are a
bsent from and rejected by the closed IR alge
bra.

`GraphIdentity` is lowercase hexadecima
l SHA-256 over exactly those canonical bytes.
 Equivalent IR
built with different map, set,
 guard, binding-order, or parallel insertion 
order has the same
identity. Changing semanti
c sequence order, authored instructions, a pa
yload type, bound, worker
reference, policy r
eference, binding content or multiplicity, `k
_of_n` selector multiplicity, or
peer network
 membership or publishing permissions changes
 the identity.

## Generated conformance vect
ors

`graph.schema.json` is rooted at `GraphS
pec`; `compiled-ir.schema.json` is rooted at

`CompiledGraphIr`. OpenRPC exposes these and 
the graph diagnostic, bounds, and artifact co
mponent
schemas, but defines no additional pr
otocol method. Files under
`protocol/openengi
ne-cluster/v1/fixtures/graph/` are determinis
tic syntax/canonicalization vectors.
Their Ru
st parser and JSON Schema checks are fixture 
validation only. Exact production-verifier
su
ccess and rejection envelopes live under `pro
tocol/openengine-cluster/v1/fixtures/verifier
/` and
are generated through the reusable ser
ver verifier.

Nested map guards count only i
tem occurrences on selected choice routes. Co
mpleted candidates
can use settled aggregates
 from before their race. Pending map bodies a
nd queued items remain
potential contributors
 until actual outcomes settle the join.

Auth
ored node `instructions` accept up to 262,144
 UTF-8 bytes. Steering uses the same bound.


