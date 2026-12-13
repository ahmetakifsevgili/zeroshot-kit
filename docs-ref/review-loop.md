---
description: 'Build a custom graph with o
ne worker and two independent reviewers. Rout
e rejected changes back for repair within a f
our-pass limit.'
---

# Build a review loop


This guide builds a custom graph that sends o
ne coding task through a worker and two indep
endent
reviewers. When either reviewer reject
s the change, the loop runs the same worker a
gain with both
reviewers' feedback. The run s
ucceeds when both accept, and fails after fou
r passes.

The example gives each agent one a
ttempt and has no guards that read worker err
ors. A crash,
timeout, malformed output or re
fusal from any agent fails the run with `unha
ndled` and the node's
name and error code. A 
verifier's `rejected` signal still triggers t
he review loop below.

The built-in `software
-change` template already does this with more
 recovery paths. Build the loop
yourself when
 you want to change the reviewers, their inst
ructions, or the bounds.

## Before you start


This guide assumes you have completed [Run 
a first task](../getting-started/first-run.md
): zeroshot
is installed, the Codex CLI is si
gned in, and you have a folder with an HTTP s
ervice to
change.

!!! warning "The worker ed
its the selected folder"

    Back up work yo
u want to protect, or commit or stash it in a
 Git checkout.

## Files

The example has thr
ee files, plus an optional runtime plan for
[
cross-vendor review](#cross-vendor-review). D
ownload them or copy them from the sections b
elow, and
keep them outside the folder you ar
e changing, for example in `~/review-loop/`, 
so they stay out
of the change.

| File      
                                             
                                             
   | Purpose                                 
      |
| -----------------------------------
---------------------------------------------
---------------------- | --------------------
------------------------- |
| [`input.json`](
../assets/review-loop/input.json)            
                                           | 
The task                                     
 |
| [`review-loop.graph.json`](../assets/rev
iew-loop/review-loop.graph.json)             
                  | Worker, reviewers, loop, 
and terminal result  |
| [`review-loop.runtim
e.json`](../assets/review-loop/review-loop.ru
ntime.json)                           | Harne
ss, provider, models, and session scopes |
| 
[`review-loop.cross-vendor.runtime.json`](../
assets/review-loop/review-loop.cross-vendor.r
untime.json) | Optional: Codex worker, Claude
 Code reviewers |

The graph controls order a
nd data flow. The runtime plan binds only the
 three nodes that run agents.

The excerpts i
n steps 1 to 4 leave out fields; the complete
 graph is in step 5.

## 1. Define input and 
state

A graph starts with a profile, an init
ial input type, and a policy. The caller supp
lies only the
task:

```json
"initialInput": 
{
  "kind": "record",
  "fields": {
    "task
": { "type": { "kind": "string" }, "required"
: true }
  }
}
```

The root `seq` declares a
 state record with `task` plus one feedback f
ield per reviewer,
`acceptanceFeedback` and `
codeFeedback`. The root may add required fiel
ds that have an implicit
empty value, so both
 feedback strings start as `""` without appea
ring in `input.json`.

Every structural node 
(`seq`, `loop`, `par`, `choice`) declares its
 own state type, so the graph
repeats this re
cord. Input bindings copy state into an agent
's input. Promoted state paths copy
updated s
tate from a group back to the group that encl
oses it.

## 2. Add the worker

The worker is
 a `step`. It reads the task and both feedbac
k fields:

```json
{
  "kind": "step",
  "nam
e": "worker",
  "worker": "builtin.agent.soft
ware-worker@1",
  "instructions": "Implement 
the requested change. If reviewer feedback is
 present, address both diagnostics before ret
urning. Work in the shared repository and run
 focused checks.",
  "output": { "kind": "nul
l" },
  "writeBindings": [],
  "attempts": 1

}
```

The full node also declares an `input`
 record and three `inputBindings`, one per fi
eld. Its output
is `null` because the worker 
changes files in the shared workspace rather 
than returning data.

The `worker` value is a
 label local to this graph. The `builtin.` na
mes only mirror the built-in
template; they a
dd no behavior. Admission derives each worker
's contract from the node's declared
input, o
utput, signals, and diagnostic, so a label us
ed on several nodes must keep the same
declar
ation and binding kind. Every agent node need
s authored `instructions`.

## 3. Run two rev
iewers in parallel

A `par` group named `revi
ews` runs two verifiers against the same work
space. Each verifier returns
a `verdict` sign
al and a diagnostic, and writes the diagnosti
c message into its feedback field:

```json
{

  "kind": "verifier",
  "name": "acceptance"
,
  "worker": "builtin.agent.acceptance-verif
ier@1",
  "signals": { "verdict": ["accepted"
, "rejected"] },
  "writeBindings": [
    {
 
     "value": { "node": "acceptance", "channe
l": "diagnostic", "path": ["message"] },
    
  "target": ["acceptanceFeedback"]
    }
  ]

}
```

The `code` verifier has the same shape
 and writes `codeFeedback`. zeroshot tells ve
rifiers not to
edit the material under review
; that is an instruction, not a filesystem bo
undary.

The `all` join waits for both review
ers. `reviews` promotes both feedback paths i
nto the iteration
state, and the iteration pr
omotes them into the loop state, so the next 
worker pass can read them.

## 4. Stop on two
 acceptances

The loop body is a `seq` of the
 worker and `reviews`. Loops are do-while: `u
ntil` is checked after
each pass, so the work
er always runs at least once.

```json
"until
": {
  "kind": "all",
  "guards": [
    {
   
   "kind": "in",
      "value": { "name": "ac
ceptance", "source": "signal", "field": "verd
ict" },
      "labels": ["accepted"]
    },
 
   {
      "kind": "in",
      "value": { "na
me": "code", "source": "signal", "field": "ve
rdict" },
      "labels": ["accepted"]
    }

  ]
},
"maxIterations": 4
```

A loop reports
 `converged` or `exhausted` through its `term
inated` group control. A `choice` after
the l
oop turns that control into an explicit termi
nal:

```json
{
  "kind": "choice",
  "name":
 "loop_result",
  "branches": [
    {
      "
when": {
        "kind": "in",
        "value
": { "name": "review_loop", "source": "group"
, "field": "terminated" },
        "labels": 
["converged"]
      },
      "node": { "kind"
: "succeed", "name": "done", "output": { "kin
d": "null" }, "bindings": [] }
    }
  ],
  "
otherwise": {
    "kind": "fail",
    "name":
 "review_attempts_exhausted",
    "reason": "
review_attempts_exhausted"
  }
}
```

## 5. T
he complete graph

??? example "review-loop.g
raph.json"

    ```json
    --8<-- "assets/re
view-loop/review-loop.graph.json"
    ```

Th
e structural nodes `run`, `review_loop`, `rev
iew_iteration`, `reviews`, and `loop_result` 
do not
run agents, so the runtime plan has no
 entries for them.

## 6. Bind the agents

Th
e runtime plan has one binding per executable
 node, keyed by node name: `worker`, `accepta
nce`,
and `code`.

```json title="review-loop
.runtime.json"
--8<-- "assets/review-loop/rev
iew-loop.runtime.json"
```

The worker uses `
node_instance`, so each loop pass continues t
he same provider conversation. The
reviewers 
use `execution`, so each review starts a fres
h session and does not see the previous pass.

The graph state still carries the feedback e
xplicitly either way.

Replace `gpt-6.1-sol` 
with any model the provider accepts. Nodes ca
n use different models, effort
values, or [ha
rnesses and providers](#cross-vendor-review);
 size applies to the whole run. The
bindings 
omit `connections`, so a local Codex run reus
es the Codex CLI's login, and a Docker or
Pla
tform target derives the canonical `OPENAI_AP
I_KEY` requirement. See
the [RuntimePlan refe
rence](../reference/runtime-plan.md) for ever
y field.

## 7. Validate, then run

The input
 supplies only the task:

```json title="inpu
t.json"
--8<-- "assets/review-loop/input.json
"
```

From the folder you want to change (or
 with `--cwd FOLDER`), check all three files 
without starting a run. Validation covers JSO
N shape, graph data flow, loop
termination, r
untime coverage, and the initial input:

```c
onsole
zeroshot run \
  --title "Review loop 
validation" \
  --graph ~/review-loop/review-
loop.graph.json \
  --runtime-config ~/review
-loop/review-loop.runtime.json \
  --input ~/
review-loop/input.json \
  --validate-only
``
`

Successful validation writes `{"valid":tru
e}`.

Remove `--validate-only` to start the r
un:

```console
zeroshot run \
  --title "Hea
lth-check endpoint" \
  --graph ~/review-loop
/review-loop.graph.json \
  --runtime-config 
~/review-loop/review-loop.runtime.json \
  --
input ~/review-loop/input.json
```

[Observe 
and control runs](observe-and-control.md) cov
ers status, logs, and stopping.

The same fil
es run on a target with `--target platform` (
see
[Connect zeroshot Platform](../getting-st
arted/install.md#connect-zeroshot-platform)) 
or the name of a
[direct target](../concepts/
targets.md#direct-target). A target requires 
an exact Git source selected from
the checkou
t or [source overrides](../concepts/targets.m
d#direct-target), and resolves `OPENAI_API_KE
Y` from the submission
environment or its con
nection store. The graph has no delivery node
, so a target run does not push
the accepted 
change. Add a Git delivery verifier after the
 loop, or use the `software-change` template,

which defaults to a PR. Choose `--push` for 
branch publication or `--ship` for merge deli
very.

## Cross-vendor review

A reviewer fro
m the worker's model family can share its bli
nd spots. An agent binding can carry its
own 
[lane](../reference/runtime-plan.md#per-node-
lanes), a harness and provider pair that over
rides
the plan's default. This runtime plan k
eeps the worker on Codex and runs both review
ers on Claude
Code; the graph does not change
:

```json title="review-loop.cross-vendor.ru
ntime.json"
--8<-- "assets/review-loop/review
-loop.cross-vendor.runtime.json"
```

Replace
 `YOUR_OPENAI_MODEL_ID` with a model OpenAI a
ccepts and `YOUR_ANTHROPIC_MODEL_ID` with one

Anthropic accepts. Pass the file to `--runti
me-config` in [step 7](#7-validate-then-run) 
in place of
`review-loop.runtime.json`.

A lo
cal run needs both the Codex CLI and Claude C
ode installed and signed in. Before the run s
tarts,
zeroshot checks that `codex` and `clau
de` are on `PATH`; it does not check login st
ate, so a missing
Claude Code login fails at 
the first review. On a target, the run requir
es both `OPENAI_API_KEY` and
`ANTHROPIC_API_K
EY`, and the target must advertise `openengin
e.node-runtime-lanes/v1`. The CLI
refuses to 
send the plan to a target that does not.


