---
description: 'Available harnesses, local 
and target support, and the contract for cont
ributed adapters.'
---

# Harness adapters

O
fficial local builds include every adapter be
low. Install each native CLI separately for l
ocal use.

| Harness ID    | Providers       
                                             
                                  | Distribut
ion |
| ------------- | ---------------------
---------------------------------------------
---------------------------- | ------------ |

| `codex`       | `openai`, `openrouter`, `g
ateway`, `bedrock`, `foundry`                
                        | Core         |
| `c
laude`      | `anthropic`, `openrouter`, `gat
eway`, `bedrock`, `foundry`                  
                   | Core         |
| `copilo
t`     | `github`, `openai`, `anthropic`, `op
enrouter`, `gateway`, `bedrock`              
              | Core         |
| `pi`        
  | `anthropic`, `openai`, `openrouter`, `gat
eway`, `bedrock`, `github`, `google`         
         | Core         |
| `antigravity` | `
google`                                      
                                             
    | Core         |
| `opencode`    | `opena
i`, `anthropic`, `openrouter`, `bedrock`, `ga
teway`, `github`, `opencode`, `opencode-go` |
 Contributed  |
| `hermes`      | `openai`, `
anthropic`, `openrouter`, `gateway`, `github`
, `bedrock`                            | Cont
ributed  |

Each adapter owns its CLI version
 range. Local `run`, checkpoint `resume` and 
ACP sessions check
all agent lanes before any
 node starts, using the captured launch searc
h path and native environment.
Each distinct 
executable is probed once. Local probes use t
he earlier of their own 60-second limit
and t
he controller's remaining preparation budget 
(`ZEROSHOT_PREPARATION_TIMEOUT`, 600 seconds 
by
default), shared with checkpoint restorati
on and runtime composition. Expiry cancels pr
eparation,
confirms helper process-tree clean
up and refuses admission, even after a succes
sful late response.
Workspace replacement fin
ishes once begun; the CLI's extra stop grace 
allows cleanup only.
ACP retains an independe
nt 60-second limit per probe. An older, incom
patible or unreadable version
is refused with
 the lane, executable, reported version, supp
orted range and installation step.

| Harness
       | Minimum | First unsupported release 
| Basis                                      
                               |
| ----------
--- | ------- | ------------------------- | -
---------------------------------------------
--------------------------- |
| `claude`     
 | 2.1.310 | Open                      | Per-
result usage and stopped-subagent fields     
                         |
| `codex`       | 
0.155.0 | Open                      | Verifie
d adapter fixtures                           
                      |
| `copilot`     | 1.0
.70  | Open                      | Oldest CLI
 explicitly handled by the adapter           
                   |
| `pi`          | 1.4.0 
  | Open                      | Tested hosted
 release                                     
                |
| `antigravity` | 1.5.20  |
 Open                      | Session settings
 and stream-json input in headless mode      
             |
| `hermes`      | 0.22.5  | 0.
22.6                    | Live memory/session
/verifier contract; 0.22.6 breaks native agen
t cleanup |
| `opencode`    | 2.4.0   | Open 
                     | Declared Copilot token
 and native plugin hooks                     
       |

An open upper bound accepts newer r
eleases at version preflight; an exclusive up
per bound marks a
known incompatibility. Vers
ion preflight requires a stable numeric `MAJO
R.MINOR.PATCH` release and
rejects prerelease
 builds such as `-alpha` or `-beta`. Claude r
etains its first-turn check using
the same ra
nge declaration.
Contained Claude launches di
sable the native auto-updater to preserve the
 image's exact tested pin.

Copilot independe
ntly requires numeric integer `protocolVersio
n: 3` at session connection. Passing
version 
preflight does not establish RPC compatibilit
y. Isolated, unauthenticated headless connect
ions
on Linux x86_64 verified these exact rel
eases:

| Copilot CLI | RPC protocol | Negoti
ation result |
| ----------- | ------------ |
 ------------------ |
| 1.0.103     | 3      
      | Accepted           |
| 1.0.117     | 
4            | Rejected           |

These ch
ecks verify negotiation only, not authenticat
ed model execution. They do not establish a
c
ontiguous supported range. For the verified p
rotocol-3 release, install
`npm install -g @g
ithub/copilot@1.0.103` and check `copilot --n
o-auto-update --version` using the same
execu
table selected for Zeroshot.

The Copilot lau
ncher can select a newer, previously download
ed runtime from its cache, even after
install
ing an older npm package. Zeroshot passes `--
no-auto-update` and sets
`COPILOT_AUTO_UPDATE
=false` to retain the installed runtime witho
ut deleting shared user caches.

Local builds
 enable `contributed-harnesses` by default. P
latform and the default target image disable

default features and independently admit only
 the core registry. Targets advertise enabled
 pairs
through `openengine.runtime-harnesses/
v1`; installing a CLI doesn't enable its adap
ter. Contributed
lanes require positive adver
tisement, while older targets without the ext
ension retain legacy core
submissions.

Core 
adapters receive product maintenance. Contrib
utors maintain their adapters; zeroshot doesn
't
guarantee contributed-harness compatibilit
y with native releases. Both groups must impl
ement the same
full execution, session and Ac
tive Memory contracts. Each runtime names its
 harness, provider and
model explicitly. Mode
l identifiers remain provider-owned strings.


Gateway connections carry `GATEWAY_BASE_URL`
 and `GATEWAY_API_KEY`. Pi, Copilot, OpenCode
 and Hermes
also require `GATEWAY_API`: `open
ai-responses`, `openai-completions` or `anthr
opic-messages`.
Codex always uses Responses; 
Claude always uses Messages. Copilot's Bedroc
k lane uses AWS's
OpenAI-compatible Responses
 endpoint with `AWS_BEARER_TOKEN_BEDROCK` and
 `AWS_REGION`; an optional
`AWS_BEDROCK_BASE_
URL` preserves a custom endpoint. Models must
 support the chosen native API.
Codex and Cla
ude `foundry` lanes share one Microsoft Found
ry connection; see
[Microsoft Foundry](../con
cepts/runtimes-and-connections.md#microsoft-f
oundry).

Local native login works for Codex/
OpenAI, Claude/Anthropic, Copilot/GitHub and 
its OpenAI,
Anthropic and OpenRouter BYOK lan
es, Pi/Anthropic, OpenAI, GitHub and Google, 
and Antigravity/Google. OpenCode and
Hermes r
etain native authentication for every support
ed provider except gateway, including the nat
ive AWS
credential chain for Bedrock. OpenCod
e's `opencode` (Zen) and `opencode-go` (Go) l
anes reuse the
native OpenCode account login;
 a declared `OPENCODE_API_KEY` serves both. O
ther lanes require
declared connections. GitH
ub connections use
`COPILOT_GITHUB_TOKEN`; ea
ch harness owns its native exchange and refre
sh behavior. OpenCode sends
a declared GitHub
 token unchanged as a bearer token; without o
ne, OpenCode's `github` lane uses the
native 
GitHub Copilot login. Declared credentials us
e private runtime state and preserve saved
lo
gins.

Local OpenCode and Hermes runs preserv
e native configuration discovery with declare
d credentials.
Their declared authentication 
takes precedence over ambient authentication 
for the selected lane,
while native settings 
and plugins continue to apply. OpenCode keeps
 `HOME`, its configuration
directory and its 
native permission policy, while its data, sta
te and cache (database, saved
logins, session
s, logs) live in a private directory per node
 session that is removed when the
session clo
ses.

File-defined OpenCode model mappings, d
isplay names and non-authentication headers s
till apply.
Without a declared credential, th
e adapter copies the integration's active sav
ed login, if present.
Go follows the native p
rovider's account selection, including a lega
cy standalone Go key.
Keys and logins without
 an expiry are copied once per node session. 
OpenCode renews expiring
OAuth logins in the 
user's profile as needed. The private copy re
ceives only the access token
and account meta
data. Later turns recheck for renewal, accoun
t switches and logout. A turn that
outlasts i
ts access token can fail authentication.

The
 managed-session plugin removes `opencode_ses
sion_move` from the tool registry, so a sessi
on
keeps its assigned working directory. Rena
ming stays available. The plugin fails the tu
rn if a
model request conflicts with its decl
ared authentication or endpoint. Each session
 starts with a
private model ID and the plugi
n selects the authored model before the promp
t runs. A new
session uses the node name as i
ts title unless a native
`--title` was suppli
ed. Resumed sessions keep their title. Manage
d sessions skip automatic title
generation. I
f the managed-session plugin fails to load, O
penCode cannot select the authored
model. Nat
ive plugins and custom transports run with th
e CLI's authority. Local OpenCode skips
confi
guration inspection because it can start back
ground dependency work, and leaves `--auto` u
nset.

Hermes uses the interpreter from its i
nstalled canonical executable and native conf
iguration
factories without attaching to its 
shared gateway. Local profiles, plugins, MCP 
and permissions
remain native. Declared conne
ctions override native dotenv values. Remote 
backends retain native
containment limits. Mi
ssing native acknowledgement makes cleanup un
confirmed and fails execution;
unreported chi
ld usage makes totals incomplete.

Antigravit
y's `google` lane runs `agy` as its user set 
it up when no connection is declared: the
sav
ed Google sign-in, or the user's own Gemini A
PI key setting. A declared `GEMINI_API_KEY` s
elects
the Gemini API for that run through a 
session-only setting, so the user's settings 
file and sign-in
stay as they are. Contained 
targets always need the key. Antigravity acce
pts the model names of
its own catalog and of
 `customModelsConfig`, which a node can pass 
as inline `--settings`.
Local runs keep the u
ser's native settings, rules, skills and MCP 
servers. zeroshot grants every
tool permissio
n only when the node has no native arguments 
and the user's `settings.json` sets
no `toolP
ermission`, `agentMode` or ask rule; Antigrav
ity's deny rules and terminal sandbox apply
e
ither way. Without the grant nobody can appro
ve a tool call in a run, and a turn that ends

at a denied call fails the node: add `--dang
erously-skip-permissions` to the node's nativ
e
arguments or allow the calls in Antigravity
's settings. The adapter reads tool calls fro
m the
event stream. Antigravity loads hooks o
nly from its home and project configuration, 
and a run
never writes into the user's home o
r workspace, so the adapter installs a hook o
nly on a target,
where each node session has 
its own home. That hook hands each model call
 the memory lessons
selected since the previo
us one and the steers due by then: the lesson
s as system messages, each
steer as user mess
ages, split where Antigravity would cut a lon
ger message. Antigravity silently
cuts any us
er message after about 192 KB, so a node whos
e prompt is longer fails before Antigravity
s
tarts; shorten its instructions or input. On 
a local run, and for anything no model call t
ook,
each steer and the turn's lessons, joine
d into one message, go to Antigravity's strea
m-json stdin.
Antigravity takes such a messag
e only after the turn in progress ends: it st
arts a further turn in
the same process, and 
that turn's result is the node's answer. A na
tive subagent reports neither
its tool calls 
nor its token usage, so the totals of a turn 
that used one are
incomplete. Every launch tu
rns off Antigravity's self-update, so no turn
 replaces the release its
run checked.

## Ex
ecution environment

Every per-node harness c
hild process receives these public, nonsecret
 execution labels, including
agent verifiers 
and host-owned auxiliary agents. Local and co
ntained launches use the same contract.

| Va
riable                    | Value            
                                             
                                             
                      |
| -------------------
-------- | ----------------------------------
---------------------------------------------
---------------------------------------------
---- |
| `ZEROSHOT_RUN_ID`           | Owning
 run's existing ID.                          
                                             
                                 |
| `ZEROSHO
T_NODE_NAME`        | Authored node name, or 
the auxiliary agent's host-owned name.       
                                             
                |
| `ZEROSHOT_NODE_KIND`     
   | Graph kind: `step` or `verifier`.       
                                             
                                            |

| `ZEROSHOT_NODE_INSTANCE_ID` | Existing run
-scoped node instance; mapped items have dist
inct identities, while retries and loop revis
its retain their instance. |
| `ZEROSHOT_EXEC
UTION_REF`    | Opaque public execution selec
tor shared with logs, attach and diagnostics.
                                             
          |
| `ZEROSHOT_NODE_ATTEMPT`     | O
ne-based reducer attempt within the current n
ode visit.                                   
                                      |
| `ZE
ROSHOT_NODE_ITERATION`   | One-based iteratio
n of the innermost enclosing authored loop; `
0` outside loops.                            
                     |

For outer iteration 3
 and inner iteration 2, a node inside the inn
er loop sees iteration `2`.
A node in the out
er body after the inner loop sees `3`. The in
ner count restarts at `1` on the
next outer v
isit; a node after all loops sees `0`. Map in
dices do not affect iteration values.

Reduce
r retries keep the iteration and advance the 
attempt. Fresh loop visits follow the reducer
's
attempt reset. Harness continuations, prov
ider retries, structured-output corrections a
nd configuration
inspection launches retain t
he dispatch metadata; spawning a process neve
r advances either number.
Auxiliary agents us
e their own run, node and execution identitie
s, iteration `0` outside authored
loops, and 
attempt `1` unless the host request explicitl
y represents a retry of that visit.

zeroshot
 applies these labels after environment merge
s, replacing stale incoming values, with
case
-insensitive names on Windows. It never chang
es the controller's process environment or pu
ts
labels in credential connections. Descenda
nt tools and hooks may inherit them subject t
o native
harness filtering; remote tool backe
nds retain their own environment policies. De
scendants can keep
or change inherited labels
, so they are not secrets or evidence of auth
orization. Native control,
decision and deliv
ery nodes do not acquire a fabricated harness
 process.

## Contribute an adapter

Add an i
mplementation under `zeroshot/src/harnesses/a
dapters/contributed/` and register it in that

directory's `register` function. Core implem
entations live beside it under `adapters/core
/`;
existing public `native_v2_codex`, `nativ
e_v2_claude`, `native_v2_copilot` and `native
_v2_pi` module
paths remain available to embe
dders.

A registration supplies a descriptor,
 an optional `HarnessCliVersion` declaration 
(range, version
arguments/parser, native envi
ronment selector and upgrade step), provider-
access declarations, local path normalization
, pure
reserved-control validation for `harne
ssConfig`, and a factory. Keep descriptors pu
re: no credential reads, filesystem inspectio
n, process launches or
provider requests. The
 registry validates bounded harness/provider 
IDs and compatible pairs.
Factories receive `
HarnessBuildContext` and return `HarnessAdapt
er` with `NodeDriver` and
`SessionFactory` im
plementations.

Run closure drains active inv
ocations before calling the optional `NodeDri
ver::close_run` hook.
Use it to release run-o
wned bookkeeping while preserving native sess
ions owned by an ACP session.
The hook may be
 called repeatedly.

Adapters own native prot
ocols, authentication translation and permiss
ion handling, including their
environment all
owlists and home/path expansion. Use shared p
rocess and session helpers for private
execut
ion files, bounded streaming, cancellation an
d cleanup. Apply the shared
`provider_process
::apply_execution_environment` helper after e
nvironment merges for every agent launch. Sup
port workers and verifiers with
authoritative
 response validation, bounded corrections, re
usable sessions, live output and usage
that r
eports uncertainty when totals are incomplete
.

Install the native Active Memory hook, plu
gin or bridge in the adapter. Shared memory o
wns recall
budgets, receipts and maintenance;
 missing acknowledgement means unknown delive
ry evidence. Declare
how the harness takes a 
steer at a tool call (`SteerRoute`). For a na
tive message channel, confirm
delivery with `
ActiveMemoryHooks::steer_shown` when the harn
ess reports the message in the conversation.

OpenCode's plugin acknowledges after it store
s the message (`Extension { stored: true }`).

A harness whose hook runs before each model 
call is handed what the tool calls selected a
nd the
steers due by then (`NextCall`); that 
hand-over shows the steers. Harnesses without
 a message channel carry the
steer in hook co
ntext. Place neither a
steer nor a lesson ins
ide a tool result, and say whether the harnes
s keeps tool-call context in its
session (`Ho
okQuery::context_kept`).

Run focused fixture
s and shared registry/session tests. The igno
red contract in
`harnesses/live_tests.rs` req
uires a disposable test repository and explic
it `ZEROSHOT_LIVE_HARNESS`,
`ZEROSHOT_LIVE_PR
OVIDER`, `ZEROSHOT_LIVE_MODEL` and `ZEROSHOT_
LIVE_WORKSPACE` values. Set
`ZEROSHOT_LIVE_CL
I_BINARY` to a separately built CLI's absolut
e path for memory callbacks. Optional
`ZEROSH
OT_LIVE_CONNECTION_FIELDS` lists additional d
eclared field names, separated by commas.
Tes
t native bridges too, and check the core-only
 library:

```bash
cargo check --locked --pac
kage zeroshot --lib --no-default-features
```


## Native configuration ownership

All regi
stered adapters implement [per-node native co
nfiguration](../reference/runtime-plan.md#per
-node-native-harness-configuration).
Keep car
rier parsing shared and reserved controls ada
pter-local. Bind configuration at the invocat
ion
or session boundary, never on the lane-wi
de adapter. Native APIs use object options; C
LI arguments
remain argument tokens. Preserve
 the same configuration on corrections, retri
es and session resumes.
Leave unknown native 
names and values to native initialization. Do
 not add an option allowlist, portable
permis
sion policy, native validation prompt, or gen
eralized inspection subprocess.

Owned authen
tication, transport, response schemas, identi
ty, memory hooks and containment cannot be
re
placed through overrides. Existing permission
 inspection only decides whether to add an au
tomatic
local bypass. Native initialization f
ailure must preserve its bounded redacted cau
se and node/harness
identity, settle cleanup,
 and skip automatic correction/fallback/retry
. Focused process/session tests
must cover fo
rwarding, isolation, reuse and rejection for 
every registered adapter.

## Conversations i
n checkpoints

Adapters select the files belo
nging to a conversation identifier and name t
heir destination under
the successor's provid
er session storage. Before carrying an unvisi
ted conversation into another
checkpoint, the
 runner calls the admitted adapter's `Session
Factory::validate_conversation`.
The default 
accepts a custom factory's existing format. A
dapters never
split, redact or pack transcrip
ts, and change one only where the provider re
cords its working
directory inside it.
Captur
e includes the identifier and Codex's cumulat
ive usage baseline as one complete unit, boun
ded
at 1 GiB. Shared checkpoint code copies r
aw files beside `workspace` into the lineage'
s deduplicating
repository and rejects absolu
te, escaping or symlink names. Checkpoint del
etion removes this data.
Credentials and conf
iguration are excluded. Missing or unsupporte
d material starts a new conversation
with a n
ode-naming system log; a failed continued tur
n follows the existing attempt policy and its

retry starts new. Capture never fails a chec
kpoint.
Codex requires a cumulative usage rep
ort covering the latest turn; absent usage, i
ncluding an older
baseline retained for in-ru
n accounting, makes that checkpoint's convers
ation unavailable. Contained
restores assign 
provider ownership to restored files and thei
r ancestors through the private session
home,
 so nested storage stays accessible without c
hanging any directory outside that home.

Cod
ex captures its named rollout under `sessions
`; Claude captures the named transcript and i
ts
session directory under the cwd-specific p
roject, relocating them for the successor wor
kspace. Pi
captures the named session JSONL. 
Pi finds a session ID only among the sessions
 of its working
directory, which the file's f
irst line names, so restore writes that line 
again with the successor
workspace and copies
 every later line unchanged; a first line tha
t is no such header starts a new
conversation
. Copilot captures the named `session-state` 
directory. Antigravity
captures the conversat
ion's database and artifact directory, which 
it resumes by ID from any
working directory. 
Hermes captures the private node's SQLite dat
abase and sidecars. When the run
enables work
space checkpoints
and the host attaches a che
ckpoint store, OpenCode exports the session's
 settled messages to a
private file after eac
h completed node-instance turn. The credentia
l database stays in private
session storage. 
On restore, OpenCode imports the export into 
the successor's private store for its workspa
ce
and confirms the session ID before steerin
g receipts carry over. A missing export, a le
gacy
database snapshot or a failed import sta
rts a fresh conversation and logs the reason 
when the
node runs. Local and contained OpenC
ode use the same transfer.

Hosts implementin
g workspace storage receive `ConversationFile
s` through the optional
`RunCheckpointStore::
retain_conversations` method. Store the files
 outside the exported workspace
and return th
e selected files through `restored_conversati
ons`, including continuations with a
retained
 workspace. Existing hosts compile without th
ese methods and use the logged fallback.

The
 ignored `checkpoint_conversation_live_contra
ct` in `harnesses/live_tests.rs` verifies rec
all
after capture and restoration with a new 
workspace and empty provider storage. It uses
 the same
`ZEROSHOT_LIVE_*` settings as the s
hared live contract. The local CLI's ignored

`live_suspended_conversation` checks recall t
hrough the built binary. Before release, run 
the adapter
contract with each supported CLI/
provider lane; the owner also checks suspende
d hosted runs after
installing conversation s
torage support on that host.

Authored node `
instructions` accept up to 262,144 UTF-8 byte
s. Steering uses the same bound. The
native t
ool-call carrier on every agent conversation,
 whether Active Memory is on or off, picks a

steer up at a tool call. From there it travel
s as a user message through Claude Code's
str
eam-json stdin, Antigravity's hook before its
 next model call (its stream-json stdin on a 
local
run), Copilot's `session.send` in `imme
diate` mode, Pi's steering queue or a stored 
OpenCode
session message, and inside hook con
text on Codex and Hermes. The host supplies t
he shared carrier
frame bound to each adapter
; adapters retain installation and acknowledg
ement ownership.


