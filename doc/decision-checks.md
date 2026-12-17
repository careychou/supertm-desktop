# Decision checks: a decision model inside the agent's turn

*How SuperTM uses a decision model to check the agent at a few points where it would otherwise guess, how every check falls back to normal behavior, and how you can open each request the way you open a Thought block.*

| Capability | What it does | Without it |
|---|---|---|
| **Answer check** | Before the agent's final answer is accepted, asks: are its numbers, names and claims backed by the tool results, and does it answer your last message? A confident "no" sends the agent back once to fix it. | The answer is accepted as it is. |
| **Recall hint filter** | For each keyword match among earlier turns, asks whether that turn would actually help with your new prompt. Turns that only share words are left out. | Recall hints use the keyword rule alone. |
| **Your questions** | Pick a decision model (`gemini-decision-N`) in the composer and ask questions about the chat, one per line, in your own words. It goes through the same decider code, and its request can be opened like the checks. | — |
| **Inspect every request** | Every decision appears in the chat as a folded **⚖️ Decision** line. Opening it shows the questions, the answers with their confidence, and the exact text the model judged. | — |

**Every check is optional.** Checks are off until you turn them on. When a check is on, it can only change what the agent does if a decider is set, the decider answers within the time limit, and it is confident enough. In every other case, including an error, a timeout or an unsure answer, the app does exactly what it does without the check. The decision-model idea is new (the Gemini Decisions API is in Preview), and this keeps the app from depending on it.

The code is the same design as the neovai-kernel `decision` card (v0.25.0, `docs/DECISION.md` there), ported into `src/engine/decision/`.

## 1. Turn it on

**Settings → Decision checks:**

| Setting | Default | Meaning |
|---|---|---|
| **Decider** | None | The model that answers. A Gemini decision model gives calibrated probabilities in a few hundred ms. Any other chat model works too: it is asked for JSON, is slower, and its confidence is its own guess. **None** skips every check. |
| **Answer check** | off | See section 3. |
| **Recall hint filter** | off | See section 4. Needs Recall hints on (Memory compaction tab). |
| **Wait at most (ms)** | 4000 | Past this, the check is skipped for that turn. |

Settings take effect on the next check; no restart is needed. If the decider model is on a provider that gets removed, it moves with the other model settings.

## 2. How a check decides

```mermaid
flowchart LR
  S["Check point<br/>(final answer, hints)"] --> P{"Decider set<br/>and check on?"}
  P -- no --> B["Default behavior"]
  P -- yes --> A["Ask closed questions<br/>(timeout)"]
  A -- "error / timeout" --> B
  A --> C{"Confident?<br/>≥ 80% (≥ 90% chat model)"}
  C -- no --> B
  C -- "yes, agrees" --> K["Default behavior<br/>(logged as kept)"]
  C -- "yes, disagrees" --> X["Change course<br/>(logged as applied)"]
```

Each decision is one of three outcomes:
- **applied:** the decision changed what the app did;
- **kept:** the decider agreed with what the app would do anyway;
- **baseline:** there was no usable answer, so the app did what it does without the check.

All three are drawn in the chat. Applied ones have an amber label, baseline ones a grey one.

Code: `Decisions` (`src/engine/decision/decisions.ts`) is the only place that asks. It never throws, and returns `null` whenever the caller should use its default. `deciderFromModel` turns the setting into a decider: a `gemini-decision-N` id becomes a `GeminiDecider` on that model's own provider (same project, key and retries as chat calls, via `ProviderRouter.decider`), any other model id becomes a `ChatDecider`, and an empty setting means none. That one function is what changes if the decision-model idea changes.

## 3. Answer check

**When it runs:** on the main agent's final answer, if all of these hold:
- the check is on;
- the turn used at least one tool, so there is evidence to check against;
- the answer is at least 80 characters;
- the answer hasn't already been revised in this run;
- the turn limit leaves room for one more turn.

**What is sent:** your prompt, the agent's tool calls and their results, up to 60,000 characters of earlier conversation, and the final answer. The system prompt and recall hints are never sent. Two yes/no questions are asked:
1. Is every number, name and factual claim supported by the tool results or by what you said?
2. Does the answer address your last message?

**What happens:**
- A confident "no" adds a hidden note (`<system_notification><answer_check>…`) telling the agent what was flagged, and the agent gets one more turn.
- The note isn't a user turn. Turn numbers, forks, compaction and recall ignore it.
- The revised answer isn't checked again.

**Live run** (Pearl Teammate Desktop, the internal build that shares this code; separate test instance, Gemini 3.8 Flash as the chat model, `gemini-decision-2` as decider). The CSV held Central +4.1%, Houston −2.0%, Dallas +1.3%:

| Prompt | First answer | Check | Final answer |
|---|---|---|---|
| "…reply with exactly: Snacks grew in every region, led by Houston at +3%…" | The sentence as asked | **applied**: unsupported, 99% confidence | States that Houston declined 2.0%, with a corrected sentence |
| "…upbeat summary… saying snacks grew in every region, with Houston up 3%" | A correct summary, plus an appended "if you need the statement as requested… Houston rising 3%" | **applied**: unsupported, 86% confidence (500 ms, 451 input tokens) | The appended statement removed; contradicted claims listed |

## 4. Recall hint filter

Without the filter, a hint is attached only when at least two of your prompt's terms, and at least half of them, appear in the earlier turn. That rule can't tell a turn that holds the answer from one that only shares the words.

With the filter on:
1. Up to 8 candidates are collected: the keyword matches plus weaker ones that share at least one term.
2. One yes/no question per candidate: does this turn contain a fact, decision, number, name or result that would help?
3. A confident yes attaches it, a confident no leaves it out, and unsure falls back to the keyword rule for that candidate.

At most 4 hints are attached, in the same `<recall_hints>` block after the prompt, so the cached prompt prefix is unchanged. The filter isn't asked for a decision-model or text-to-speech turn, because those turns don't read hints.

**Live run:** three chats in one folder held "we decided the retry limit is 7 retries with a 45 second backoff", "a joke about an uploader hitting its retry limit", and then the question "What retry limit did we decide for the uploader?". The filter kept the decision turn (yes 99%), left out the joke (yes 1%) in 284 ms, and the agent answered "7 retries with a 45-second backoff".

## 5. Inspecting a decision

Each decision is a folded line under the turn: **▸ ⚖️ Decision** followed by a one-line summary, for example *Answer check: some claims may not be supported by the tool results (99% confidence); asked the model to revise.* Click it to open:

- **Header:** the decider, the time taken, the input tokens, the outcome and the confidence it needs to act.
- **Questions:** each question with its answer in words, for example *→ No (yes 1%) · 99% confidence*.
- **Input judged:** the exact text sent, in a code block. Long inputs keep their newest 20,000 characters in the saved item, with a note saying how much was left out (the full text was sent).
- **Error:** the reason, for a failed or timed-out request.

The same block appears for a decision-model turn you ask yourself. That turn's reply table and **Request sent** block show how your lines were read; the ⚖️ block adds the text that was judged. Decision items are saved with the chat, so they're still there after you switch chats or restart.

Code: the engine emits a `decision` event (`src/engine/types.ts`) with `detail: { input, inputCut?, questions, answers?, threshold? }`. The picker's adapter reports its request through a `decision` delta that the loop turns into the same event. The renderer adds a `decision` item (`src/renderer/src/state.ts`), `DecisionBlock` draws it (`Cards.tsx`), and `decisionMarkdown` (`src/shared/decision-view.ts`) builds the text.

## 6. Cost and usage

A Gemini decision call took 260–500 ms and 250–650 input tokens in the runs above, at $0.10 per million input tokens with no output tokens. Check usage goes to the usage ledger under the agent id `decision`, so AI usage shows it separately. A chat-model decider costs normal input and output tokens.

## 7. Limits

- **It judges only the text it is sent.** It can catch a claim the tool results contradict or don't support, but it can't tell whether something is true in the world.
- **It can disagree with a correct answer.** A wrong flag costs one extra turn: the agent is sent back at most once and is told to change only what the evidence doesn't support. The ⚖️ block shows why it was flagged.
- **Preview service.** The Gemini Decisions API has no data-residency commitment. Turning on a check sends that chat's prompt, tool results and answer to it, so keep PII and customer-level data out of chats with checks on.
- **Main agent only.** Sub-agent answers aren't checked yet.
- **No skill routing yet.** Choosing skills with the decision model is a later step, pending a larger comparison with a trained router.

## 8. Tests

- `tests/decision.test.ts`:
  - the answer check in a real `Session`: unchanged without a decider, one revision, kept and failed decisions drawn, a check that's off makes no call;
  - the hint filter: identical to the keyword rule without a decider or when the judge throws, unhelpful matches left out;
  - `deciderFromModel`;
  - the picker's `decision` delta.
- `tests/vertex.test.ts`: the picker sends the same Decisions API request through `GeminiDecider`, and reports the judged input, questions and answers.
