# CodeRabbit comparison

This benchmark asks a simple question about real code. When CodeRabbit pointed out a defect and the author then fixed it, does Rook find the same defect on the same commit? It also checks whether Rook's own findings are right, and what a review costs. The newest run comes first and measures the recall work. The baseline run below it was taken before any prompt or engine change. [Machine-readable report](coderabbit-comparison.json) · [baseline report](coderabbit-comparison-baseline.json) · [dataset](../../benchmarks/coderabbit/cases.json) · [runner](../../benchmarks/coderabbit/run.ts)

## Run of 2026-12-18 after the recall work

**Rook now finds 34 of the 152 addressed defects on the original 20 pull requests (22.4%), up from 11 (7.2%).** On the development cases it finds 27 of 97 (27.8%, before 10.3%). On the held-out cases it finds 7 of 55 (12.7%, before 1.8%). Six fresh held-out pull requests that were added for this run, and that no version of Rook had seen, give 4 of 37 (10.8%). The judge found none of the 101 reported findings wrong and 25 uncertain. 17 of 26 reviews completed and none failed.

The gain is real but uneven. Seven of the 27 development matches come from the one pull request with unresolved merge conflict markers. Without it, development recall is 20 of 90 (22.2%, before 5.6%). Held-out recall is about half of the development figure, so part of the development gain comes from tuning on those cases.

### Before and after

| Measure | Development before | Development after | Held-out original before | Held-out original after | Held-out fresh after |
| --- | ---: | ---: | ---: | ---: | ---: |
| Pull requests | 12 | 12 | 8 | 8 | 6 |
| Found | 10 / 97 (10.3%) | 27 / 97 (27.8%) | 1 / 55 (1.8%) | 7 / 55 (12.7%) | 4 / 37 (10.8%) |
| Findings reported | 16 | 56 | 4 | 27 | 18 |
| Findings matching an answer-key item | 10 | 28 | 1 | 8 | 4 |
| Other findings judged real / uncertain / wrong | 5 / 1 / 0 | 16 / 12 / 0 | 1 / 2 / 0 | 11 / 8 / 0 | 9 / 5 / 0 |
| Wrong, share of findings | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| Wrong or uncertain, share of findings | 6.2% | 21.4% | 50.0% | 29.6% | 27.8% |
| Candidates proposed per pull request | 1.5 | 6.9 | 0.8 | 7.6 | 8.5 |
| Reviews complete / incomplete / failed | 8 / 4 / 0 | 8 / 4 / 0 | 7 / 1 / 0 | 5 / 3 / 0 | 4 / 2 / 0 |
| Changed lines reviewed | 39,116 / 41,189 | 40,158 / 41,189 | 18,598 / 18,787 | 18,787 / 18,787 | 7,476 / 11,769 |
| Median reported tokens per review | 629,902 | 844,173 | 529,644 | 822,766 | 776,218 |
| All reviews together, tokens | 9.9M | 14.4M | 5.7M | 10.8M | 6.0M |
| Median review time | 238 s | 530 s | 163 s | 503 s | 551 s |
| All reviews together, time | 55 min | 127 min | 33 min | 88 min | 62 min |

Precision stays high. No finding was judged wrong in any split. The uncertain share rose because Rook now reports many more findings outside the answer key, and the judge sees only excerpts. A review costs about 35% to 55% more tokens at the median and takes more than twice as long. Most of the extra time is the model reasoning for longer before each reply.

### Recall by kind of defect

| Kind | Development before | Development after | Held-out original before | Held-out original after | Held-out fresh after |
| --- | ---: | ---: | ---: | ---: | ---: |
| Logic and wrong behavior | 4 / 64 | 15 / 64 | 0 / 33 | 3 / 33 | 0 / 18 |
| Error handling | 0 / 12 | 5 / 12 | 1 / 6 | 2 / 6 | 2 / 8 |
| Concurrency | 0 / 5 | 0 / 5 | 0 / 5 | 1 / 5 | 0 / 4 |
| Resource leaks and unbounded use | 0 / 6 | 0 / 6 | 0 / 3 | 0 / 3 | 0 / 1 |
| Data integrity | 1 / 3 | 0 / 3 | 0 / 2 | 0 / 2 | 1 / 4 |
| Crashes | none | none | 0 / 5 | 0 / 5 | 0 / 1 |
| Security | none | none | 0 / 1 | 1 / 1 | none |
| Build breaks | 5 / 7 | 7 / 7 | none | none | 1 / 1 |

Error handling improved most. Concurrency, resource and crash defects are still almost never found: 1 of 30 across all splits. By language: Go 12 of 38, JavaScript 5 of 19, Rust 9 of 48, TypeScript 5 of 32, Python 6 of 47 and YAML 1 of 5.

### What changed in Rook

- **The investigator proposes.** It reads new code as its first reviewer, walks a list of defect kinds for every new or rewritten function and lists each defect it believes with a concrete trigger. A separate verifier drops the wrong ones.
- **More room for candidates.** Rook verifies up to 20 candidates and reports up to 15 findings per pass. Two different issues on one line both stay. Groups with at least 60 added lines of logic plan three rounds of reads.
- **The pull request description** is given to the investigator as the author's claims to check the code against. The verifier never sees it.
- **The verifier** checks new code at head, rules a claim out as unreachable only when every path is guarded, and rejects a claim whose only consequence is repeated or slower work.
- **Replies recover from the output limit.** This is what the next section is about.
- **A pass grows while it makes progress**, between groups and now also inside a conversation whose last round of reads found new code.

### Why most reviews stopped early during tuning

The first versions of the new prompts found more but left most reviews incomplete. Rook's logs showed the cause. The model reasons before it answers, and its reasoning counts against the reply limit Rook sends with each request. Nobody had stated that limit for this provider, so Rook used its default of 4,096 tokens. With the old prompt the model reasoned briefly. With the new one it often spent all 4,096 tokens on reasoning and returned nothing. In one instrumented review, 4 of 34 replies were cut this way and every one of them was empty. The group in that conversation was lost each time. A longer candidate list was a second, smaller cause: an answer cut in the middle of its JSON was thrown away whole.

Rook now handles this in four ways:

- When neither the operator nor the provider stated an output limit, a cut reply makes Rook raise the limit and ask again. A request may use the room the context window leaves free, up to 16,384 tokens. If the provider refuses the larger limit, Rook returns to the old one. A limit the operator set is never passed.
- An answer that is cut off keeps every candidate it finished. One repair request names them and asks only for the rest.
- Rook asks for at most six candidates per answer and keeps every one the model gives. An answer with six or more gets one follow-up request for the rest.
- A group whose replies are still cut is reviewed again in smaller groups.

On the six cases used for tuning, stops for a cut or unusable reply went from eight in iteration 2 to one in the final version, and that one was a tool call with invalid arguments.

### The six tuning cases per iteration

Prompt wording was tuned on six development cases: proxmox-csi-plugin, meshery, filebrowser, datamodel-code-generator, taranis-ai and webpack. Their answer key holds 47 items.

| Version | Found | Findings | Matched / real / uncertain / wrong | Candidates | Complete | Tokens | Median time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline | 3 / 47 | 5 | 3 / 2 / 0 / 0 | 5 | 5 / 6 | 2.6M | 192 s |
| Iteration 1 | 5 / 47 | 15 | 9 / 5 / 1 / 0 | 27 | 1 / 6 | 3.2M | 463 s |
| Iteration 2 | 9 / 47 | 22 | 11 / 7 / 4 / 0 | 41 | 2 / 6 | 4.4M | 517 s |
| Iteration 3 | 6 / 47 | 15 | 7 / 5 / 3 / 0 | 20 | 2 / 6 | 3.3M | 351 s |
| Final | 9 / 47 | 18 | 10 / 5 / 3 / 0 | 21 | 4 / 6 | 3.3M | 439 s |

Iteration 1 has the new investigator and verifier instructions. Iteration 2 adds a rule to keep each candidate short. Iteration 3 made that rule stricter and scored worse, so it was dropped. A fourth iteration ran while the provider returned errors and is not counted. The final version uses the prompts of iteration 2, the handling of cut replies described above and two narrow wording changes from the synthetic suite. It finds as many answer-key defects as iteration 2 with half the candidates and a quarter fewer tokens, and it completes twice as many reviews.

| Case | Baseline | Iteration 1 | Iteration 2 | Iteration 3 | Final |
| --- | ---: | ---: | ---: | ---: | ---: |
| proxmox-csi-plugin (9 items) | 1 | 1 | 2 | 1 | 1 |
| meshery (5) | 0 | 0 | 0 | 0 | 0 |
| filebrowser (9) | 1 | 4 | 5 | 4 | 3 |
| datamodel-code-generator (8) | 0 | 0 | 0 | 0 | 3 |
| taranis-ai (5) | 0 | 0 | 1 | 0 | 0 |
| webpack (11) | 1 | 0 | 1 | 1 | 2 |

One run per version, so differences of one or two items per case are within the noise.

### Verifier oracle

The oracle sends each of the 97 development answer-key items straight to the verifier as a claim, without any investigation. It shows how many known defects the verifier would confirm if the investigator proposed them all. 31 decoys come from addressed comments that the labels exclude: tests, documentation, wording and performance.

| Version | Known defects confirmed | Rejected | Not decided | Decoys confirmed |
| --- | ---: | ---: | ---: | ---: |
| Baseline verifier | 60 / 97 (61.9%) | 36 | 1 | 19 / 31 (61.3%) |
| After the first wording change | 67 / 97 (69.1%) | 28 | 2 | 23 / 31 (74.2%) |
| Final verifier | 63 / 97 (64.9%) | 33 | 1 | 17 / 31 (54.8%) |
| After the review fixes, stated trigger only | 53 / 97 (54.6%) | 42 | 2 | 15 / 31 (48.4%) |
| After the review fixes, corrected trigger published | 58 / 97 (59.8%) | 38 | 1 | 16 / 31 (51.6%) |

The baseline verifier did not tell defects from decoys at all. The first change confirmed more of both. The final wording, which rejects a claim whose only consequence is repeated or slower work, confirms slightly more defects than the baseline and fewer decoys. Many decoys describe real problems in tests or documentation, so their rate will never be near zero. The verifier is no longer the main limit: it would pass about two thirds of the answer key, while the investigator proposes far less.

The last two rows were measured after the fixes described under [After an independent review](#after-an-independent-review). Oracle claims carry no trigger of their own, so the row for the stated trigger overstates what that rule costs on real candidates. In the last row, 23 of the 58 confirmed defects and 2 of the 16 confirmed decoys were confirmed on a trigger the verifier gave itself.

### Synthetic pairs and the three clean halves

The [synthetic suite](../../evals/README.md) pairs each regression with a clean twin that has the same diff. With the prompts of iterations 2 and 3, Rook found all nine development regressions but failed three clean halves. We read what it reported on each.

- **leaderboard** (a sort that no longer copies its input). Rook reported nothing. It proposed that callers might rely on the unsorted array, and the verifier answered that it could not decide because one caller passes the result of a function that is only declared. The review stayed incomplete. Rook was wrong here: nobody can read that function, and no caller in the repository is affected. The verifier now decides from the code that is there.
- **receipt-retry** (a send wrapped in a retry helper). Rook correctly rejected the duplicate email, then reported that the retries have no pause and that permanent errors are retried too. Both are true, and both are suggestions, not defects: nothing ends up wrong. Rook was wrong by its own rules. The investigator and the verifier now leave repeated or slower work alone unless a documented limit requires otherwise or the code can hang, leak or exhaust a resource. The defect checklist itself is unchanged.
- **workspace-provision** (two awaits turned into `Promise.all`). Rook reported that default records are now written even when creating the workspace fails. That is true. Before the change a failed creation left nothing behind. After it, an entry stays in a map for an id that can never be created. The fixture argues that nobody can read that entry. It still grows without bound, so we count this as a real, small issue in the fixture and not as a false positive. No wording was changed for it.

With the final version, all nine development pairs and all four held-out pairs resolve: every regression found, every clean half silent and complete. The workspace-provision finding did not come back in that run. It may in another.

### Per pull request

| Case | Split | State before | State after | Found before | Found after | Findings | Candidates | Tokens | Time |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [proxmox-csi-plugin #701](https://github.com/sergelogvinov/proxmox-csi-plugin/pull/701) | development | incomplete | incomplete | 1 / 9 | 1 / 9 | 4 | 4 | 568,015 | 596 s |
| [meshery #24666](https://github.com/meshery/meshery/pull/24666) | development | complete | complete | 0 / 5 | 0 / 5 | 1 | 2 | 1,090,006 | 434 s |
| [filebrowser #3445](https://github.com/gtsteffaniak/filebrowser/pull/3445) | development | complete | complete | 3 / 9 | 3 / 9 | 6 | 7 | 598,341 | 323 s |
| [pd #11571](https://github.com/tikv/pd/pull/11571) | development | complete | complete | 7 / 7 | 7 / 7 | 13 | 13 | 345,681 | 210 s |
| [skim #1226](https://github.com/skim-rs/skim/pull/1226) | development | complete | complete | 1 / 4 | 1 / 4 | 2 | 6 | 2,745,496 | 1161 s |
| [tuliprox #1006](https://github.com/euzu/tuliprox/pull/1006) | development | complete | complete | 2 / 10 | 2 / 10 | 4 | 5 | 1,423,452 | 801 s |
| [rustrak #611](https://github.com/rustrak/rustrak/pull/611) | development | incomplete | incomplete | 5 / 11 | 5 / 11 | 15 | 24 | 1,992,335 | 978 s |
| [datamodel-code-generator #7635](https://github.com/datamodel-code-generator/datamodel-code-generator/pull/7635) | development | complete | complete | 3 / 8 | 3 / 8 | 3 | 3 | 329,340 | 443 s |
| [taranis-ai #1300](https://github.com/taranis-ai/taranis-ai/pull/1300) | development | complete | complete | 0 / 5 | 0 / 5 | 1 | 1 | 231,708 | 240 s |
| [orval #4642](https://github.com/orval-labs/orval/pull/4642) | development | incomplete | incomplete | 1 / 3 | 1 / 3 | 1 | 5 | 1,296,267 | 728 s |
| [gauzy #12234](https://github.com/ever-co/gauzy/pull/12234) | development | complete | complete | 2 / 15 | 2 / 15 | 3 | 9 | 3,232,602 | 1237 s |
| [webpack #23443](https://github.com/webpack/webpack/pull/23443) | development | incomplete | incomplete | 2 / 11 | 2 / 11 | 3 | 4 | 509,052 | 465 s |
| [ragflow #22493](https://github.com/infiniflow/ragflow/pull/22493) | held-out original | complete | complete | 1 / 3 | 1 / 3 | 2 | 2 | 599,648 | 212 s |
| [gosub-engine #1635](https://github.com/gosub-io/gosub-engine/pull/1635) | held-out original | complete | complete | 0 / 3 | 0 / 3 | 3 | 6 | 1,045,884 | 577 s |
| [temps #2125](https://github.com/gotempsh/temps/pull/2125) | held-out original | incomplete | incomplete | 0 / 8 | 0 / 8 | 6 | 19 | 3,993,327 | 1816 s |
| [icefall #2131](https://github.com/k2-fsa/icefall/pull/2131) | held-out original | complete | complete | 0 / 9 | 0 / 9 | 0 | 3 | 551,336 | 432 s |
| [geoai #1049](https://github.com/opengeos/geoai/pull/1049) | held-out original | incomplete | incomplete | 3 / 15 | 3 / 15 | 8 | 16 | 2,345,321 | 963 s |
| [browserless #1052](https://github.com/microlinkhq/browserless/pull/1052) | held-out original | complete | complete | 1 / 3 | 1 / 3 | 1 | 3 | 302,825 | 240 s |
| [bootstrap-vue-next #3390](https://github.com/bootstrap-vue-next/bootstrap-vue-next/pull/3390) | held-out original | incomplete | incomplete | 1 / 7 | 1 / 7 | 3 | 5 | 589,047 | 461 s |
| [open-pencil #2195](https://github.com/open-pencil/open-pencil/pull/2195) | held-out original | complete | complete | 1 / 7 | 1 / 7 | 4 | 7 | 1,408,349 | 545 s |
| [mikan #324](https://github.com/Miroshka000/mikan/pull/324) | held-out fresh | complete | complete | 0 / 5 | 0 / 5 | 3 | 5 | 797,656 | 570 s |
| [Venom #616](https://github.com/mpieniak01/Venom/pull/616) | held-out fresh | incomplete | incomplete | 0 / 10 | 0 / 10 | 3 | 28 | 2,432,756 | 1254 s |
| [LofiBot #244](https://github.com/LofiSu/LofiBot/pull/244) | held-out fresh | incomplete | incomplete | 0 / 7 | 0 / 7 | 4 | 8 | 630,836 | 532 s |
| [pcbcraft #738](https://github.com/tangency-labs/pcbcraft/pull/738) | held-out fresh | complete | complete | 1 / 5 | 1 / 5 | 5 | 5 | 754,780 | 722 s |
| [career-ops #7972](https://github.com/career-ops-hq/career-ops/pull/7972) | held-out fresh | complete | complete | 2 / 5 | 2 / 5 | 2 | 4 | 886,800 | 484 s |
| [orca #52441](https://github.com/stablyai/orca/pull/52441) | held-out fresh | complete | complete | 1 / 5 | 1 / 5 | 1 | 1 | 494,594 | 156 s |

Nine reviews ended incomplete, for three kinds of reasons:

- **Verification ran out of room** (rustrak, orval, geoai, bootstrap-vue-next, temps, Venom). All changed lines were reviewed in five of the six, but some candidates could not be verified within the limit of 20 verifications or the token budget. Unverified candidates are never reported, and they make a review incomplete.
- **A conversation was stopped after a round that found no new code** (proxmox-csi-plugin, LofiBot). Each time it was a single large new file. The model had gone past its planned rounds, repeated a read and was asked for its answer. Rook does not count such a group as reviewed, although its findings are kept.
- **Other** (webpack, and parts of temps and Venom). An invalid tool call, a time limit, or code the model asked for that could not be read.

### What is still missed

| Why the defect was missed | Before, original 20 | After, original 20 | After, fresh 6 |
| --- | ---: | ---: | ---: |
| Covered, not reported | 117 | 58 | 8 |
| A finding at the same place described a different problem | 11 | 39 | 13 |
| Outside coverage (review stopped before the file) | 10 | 14 | 12 |
| Found, then discarded by verification or its limits | 2 | 6 | 0 |
| No added line in the range, so Rook could not comment there | 1 | 1 | 0 |

Most misses are still proposals that were never made. 66 of the 151 missed items sat in code Rook covered and said nothing about. For 52 more, Rook reported something else at the same place. Only 6 were lost in verification. A second investigation pass over the same group with a different focus looks worthwhile for that reason, most of all for concurrency, lifetime and resource defects, where the single pass finds almost nothing. Verification can take more candidates: it judged none of 101 findings wrong. Such a pass would cost roughly as many tokens again for the groups it runs on, so groups with a lot of new logic are the place to start.

### After an independent review

An independent review of this work found thirteen defects in the engine, and all were fixed after the runs above. Most concern rare paths: candidates lost when a cut reply was asked again, a continuation that set aside a second issue on a line an earlier pass had reported, a description that could crowd out the change on a small window. None of them changes what the runs above measured, with one exception.

The verifier used to confirm a claim whose stated trigger was wrong when it saw another trigger for the same failure. The finding was then published with the wrong trigger. Two fixes were tried.

The first made the verifier reject such a claim. That is honest and it costs recall. The second lets the verifier confirm again, and makes it say which trigger it confirmed. Rook then publishes the verifier's trigger and explanation in place of the claim's, and drops the suggested fix unless the verifier says it still fits. A confirmation that corrects the trigger without describing it is not counted. The second fix is the one that stayed.

| Six tuning cases | Found | Findings | Matched / real / uncertain / wrong | Candidates | Ruled out by the verifier | Complete |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Before the fixes | 9 / 47 | 18 | 10 / 5 / 3 / 0 | 21 | 2 | 4 / 6 |
| Stated trigger only | 7 / 47 | 22 | 9 / 8 / 5 / 0 | 35 | 10 | 4 / 6 |
| Corrected trigger published | 9 / 47 | 21 | 11 / 2 / 8 / 0 | 33 | 12 | 4 / 6 |

With the corrected trigger published, recall on the tuning cases is back at 9 of 47 and the oracle recovers half of what the strict rule lost. No finding was judged wrong in any of the three runs. The judge left 8 of 21 findings uncertain in the last run, more than before. The run does not record which findings carry a corrected trigger, so it cannot say whether those are the uncertain ones. Each row is a single run, both later ones overlapped with an oracle run, and two answer-key items are within the noise.

The synthetic suite did worse after the fixes: all 13 pairs resolved before, 11 with the stated trigger only and 10 with the corrected trigger published. In both later runs a held-out regression was missed and the clean half of `workspace-provision` was flagged, which we count as a real issue in that fixture. In the last run the `receipt-retry` regression was missed too. Run twice more on its own, it was found once and ruled out once, with the reason that nothing in the repository calls the changed function. That comes from the rule added for the `leaderboard` clean half, not from the trigger handling. The rule rejected a claim whenever nothing in the repository called the changed code, also for a function that fails on its own. The missed held-out regression has the same shape: the only code that misuses the changed function is itself called by nothing.

The rule was then narrowed in two steps, each checked with one run of the synthetic suite. Saying only that exported code is called from outside found all 13 regressions and flagged four more clean halves, for callers that do not exist. The final wording keeps both sides apart. When the changed code has callers in the repository, a failure must be reachable through one of them. Code that nothing calls is judged on the inputs it accepts. With it the suite finds all 13 regressions and resolves 12 of 13 pairs, and the one clean half it flags is `workspace-provision`. The real pull requests were not run again with this wording.

Findings now record whether the verifier corrected their trigger, and the report counts the judge's verdicts for those findings on their own. The runs above were made before that.

### How this run was made

Same dataset, labels, split, scoring and judge as the baseline, with these differences. Six fresh held-out pull requests were chosen with the original rules from the original search results, by a seeded shuffle, one per language and a sixth from any language. They were labeled before any review of them ran. The investigator received each pull request description as it read when CodeRabbit reviewed. Rook's default limits changed with the work: 20 verifications and 15 findings per pass. Reviews ran two or three at a time.

Investigator wording was tuned only on the six tuning cases and the synthetic development pairs. Verifier wording was also checked with the oracle, which uses the development answer key. The other six development cases and all held-out cases ran once, with the final version, and nothing was changed after the held-out results. The first held-out attempt was interrupted when the machine went to sleep. Two reviews had finished and were kept. The other twelve were repeated unchanged. The reviews were measured on the branch before it was rebased onto main. The rebased code differs in one sentence of the investigator prompt about learnings, which none of these repositories have.

All live work for this run, including the tuning iterations, three oracle passes, diagnostics and the judge, used 63.7 million reported tokens. The checks after the independent review, with both verifier variants, used another 23.4 million.

## Baseline run of 2026-12-18

**Rook found 11 of 152 addressed defects (7.2%).** 10 of 97 on the development cases and 1 of 55 on the held-out cases. Of the 20 findings Rook reported, the judge found none wrong and 3 uncertain, so precision is between 85% and 100%. 15 of 20 reviews completed and none failed. One live pass with the operator's saved provider and the server's default limits. No GitHub writes.

Five of the eleven matches come from one pull request that committed unresolved merge conflict markers. Without it, recall is 6 of 145 (4.1%).

| Measure | Value |
| --- | ---: |
| Reviews complete / incomplete / failed | 15 / 5 / 0 |
| Recall, development cases | 10 / 97 (10.3%) |
| Recall, held-out cases | 1 / 55 (1.8%) |
| Recall over complete reviews only | 5 / 115 (4.3%) |
| Findings reported | 20 |
| Findings matching an answer-key item | 11 |
| Other findings judged real / uncertain / wrong | 6 / 3 / 0 |
| Median review time | 205 s |
| Median reported tokens per review | 571,852 |
| Median requests / tool calls | 28 / 41.5 |
| All reviews together | 15.1M input and 0.5M output tokens, 88 minutes |

### Recall by kind of defect

| Kind | Development | Held-out |
| --- | ---: | ---: |
| Logic and wrong behavior | 4 / 64 | 0 / 33 |
| Error handling | 0 / 12 | 1 / 6 |
| Concurrency | 0 / 5 | 0 / 5 |
| Resource leaks and unbounded use | 0 / 6 | 0 / 3 |
| Data integrity | 1 / 3 | 0 / 2 |
| Crashes | none | 0 / 5 |
| Security | none | 0 / 1 |
| Build breaks | 5 / 7 | none |

By language: Go 7 of 33, Rust 2 of 36, JavaScript 2 of 14, Python 0 of 37 and TypeScript 0 of 32.

### Per pull request

| Case | Split | Language | Files | State | Found | Findings | Tokens | Time |
| --- | --- | --- | ---: | --- | ---: | ---: | ---: | ---: |
| [proxmox-csi-plugin #701](https://github.com/sergelogvinov/proxmox-csi-plugin/pull/701) | dev | Go | 10 | complete | 1 / 9 | 2 | 574,755 | 215 s |
| [ragflow #22493](https://github.com/infiniflow/ragflow/pull/22493) | held-out | Go | 8 | complete | 0 / 3 | 0 | 339,013 | 82 s |
| [meshery #24666](https://github.com/meshery/meshery/pull/24666) | dev | Go | 16 | complete | 0 / 5 | 0 | 685,049 | 189 s |
| [filebrowser #3445](https://github.com/gtsteffaniak/filebrowser/pull/3445) | dev | Go, Vue | 49 | complete | 1 / 9 | 1 | 339,984 | 186 s |
| [pd #11571](https://github.com/tikv/pd/pull/11571) | dev | Go | 49 | incomplete | 5 / 7 | 6 | 145,281 | 96 s |
| [skim #1226](https://github.com/skim-rs/skim/pull/1226) | dev | Rust | 60 | incomplete | 0 / 4 | 0 | 2,011,229 | 543 s |
| [tuliprox #1006](https://github.com/euzu/tuliprox/pull/1006) | dev | Rust | 29 | complete | 1 / 10 | 2 | 1,143,244 | 441 s |
| [rustrak #611](https://github.com/rustrak/rustrak/pull/611) | dev | Rust | 45 | incomplete | 1 / 11 | 2 | 977,488 | 308 s |
| [gosub-engine #1635](https://github.com/gosub-io/gosub-engine/pull/1635) | held-out | Rust | 12 | complete | 0 / 3 | 0 | 531,657 | 169 s |
| [temps #2125](https://github.com/gotempsh/temps/pull/2125) | held-out | Rust | 42 | complete | 0 / 8 | 1 | 2,363,498 | 770 s |
| [icefall #2131](https://github.com/k2-fsa/icefall/pull/2131) | held-out | Python | 3 | complete | 0 / 9 | 0 | 527,632 | 337 s |
| [datamodel-code-generator #7635](https://github.com/datamodel-code-generator/datamodel-code-generator/pull/7635) | dev | Python | 13 | incomplete | 0 / 8 | 0 | 246,918 | 195 s |
| [taranis-ai #1300](https://github.com/taranis-ai/taranis-ai/pull/1300) | dev | Python | 13 | complete | 0 / 5 | 0 | 148,207 | 78 s |
| [geoai #1049](https://github.com/opengeos/geoai/pull/1049) | held-out | Python | 25 | complete | 0 / 15 | 2 | 1,107,524 | 315 s |
| [orval #4642](https://github.com/orval-labs/orval/pull/4642) | dev | TypeScript | 44 | complete | 0 / 3 | 1 | 853,993 | 262 s |
| [gauzy #12234](https://github.com/ever-co/gauzy/pull/12234) | dev | TypeScript | 32 | complete | 0 / 15 | 0 | 2,204,599 | 491 s |
| [browserless #1052](https://github.com/microlinkhq/browserless/pull/1052) | held-out | JavaScript | 8 | complete | 1 / 3 | 1 | 91,531 | 50 s |
| [bootstrap-vue-next #3390](https://github.com/bootstrap-vue-next/bootstrap-vue-next/pull/3390) | held-out | TypeScript | 12 | complete | 0 / 7 | 0 | 165,184 | 107 s |
| [webpack #23443](https://github.com/webpack/webpack/pull/23443) | dev | JavaScript | 34 | complete | 1 / 11 | 2 | 570,382 | 288 s |
| [open-pencil #2195](https://github.com/open-pencil/open-pencil/pull/2195) | held-out | TypeScript | 33 | incomplete | 0 / 7 | 0 | 573,321 | 158 s |

The five incomplete reviews stopped for different reasons. pd reached the limit of six verifications. skim and rustrak used up the share of tokens the scheduler gives investigation. datamodel-code-generator hit the output limit and asked for more context than it could get. open-pencil asked for more context and then ran out of tokens.

## Why Rook missed

**Rook proposed very few issues.** Across 20 pull requests the investigation produced 24 candidates in total, and 9 reviews produced none. Only two missed defects ever became candidates. One hit the verification limit and verification ruled out the other. Everything else was never proposed. The main gap is in what the investigation reports, not in verification and not in coverage.

| Why the defect was missed | Items |
| --- | ---: |
| Covered, file opened with a tool, not reported | 92 |
| Covered in the diff, not opened, not reported | 25 |
| A finding at the same place described a different problem | 11 |
| Outside coverage (review stopped before the file) | 10 |
| Found, then discarded by verification or the verification limit | 2 |
| No added line in the range, so Rook could not comment there | 1 |

What the misses have in common:

- **Recovery and failure paths.** Most error-handling misses are about what happens after something fails: an exit code after a successful retry, recovery output that omits a step, a cancelled task whose state is cleared, a failed request that looks like empty data. Rook reads the happy path closely and rarely follows the failure branch to its end.
- **Concurrency and lifetime.** None of the ten concurrency defects or nine resource defects were found. They involve a second actor or a later moment: a concurrent writer, a stale timer, a late promise, a reference held after eviction. The verifier can only confirm what the investigator proposes, and these were never proposed.
- **Contract and edge-case logic.** Many logic misses depend on a rule stated elsewhere, such as an HTTP caching directive, an SVG rendering rule, a numeric range or a reference implementation that the new code replaces. Rook rarely compares new code against such a contract.
- **Large single files.** On the SVG code in a 25,000-line parser in webpack and the formula engine in gauzy, Rook read the right regions but reported at most one issue. Several misses sit next to a finding about a different problem.
- **Budget stops on medium-sized changes.** Ten misses were never covered because the review stopped early. datamodel-code-generator is the clearest case: all eight defects sit in one 580-line Python file that the review could not finish.

Two findings were close to answer-key defects but outside the location rule, so they are not credited. In pd, Rook reported the conflict markers in a workflow file that CodeRabbit's comment on another workflow file also names. In geoai, Rook reported that cancelling an operation leaves an aborted client in use, the same kind of defect CodeRabbit raised in a different dialog.

## Findings Rook reported beyond the answer key

Of the nine findings that matched no answer-key item, the judge found six real and three uncertain. Examples of the real ones are a test fixture that does not compile in proxmox-csi-plugin, a tolerance that rewrites `matrix(.9 0 0 .9 0 0)` as `scale(1)` in webpack, a user agent check that treats some real phones as bots in rustrak, and a shell loop that skips the last line without a trailing newline in temps. The three uncertain findings needed code outside the excerpts the judge saw. Two findings were close to comments CodeRabbit raised that the author did not address.

CodeRabbit also left 34 inline comments on these commits that the authors did not address. They are listed in the dataset as context and were not scored.

## Method

**Selection.** Public repositories with a clear license and at least 150 stars. Pull requests merged in 2025 or 2026 where CodeRabbit left inline comments and later edited them to say they were addressed in a commit. For each pull request we took the commit CodeRabbit reviewed when it made most of those comments, and the merge base with the target branch. Five languages and between 3 and 60 changed files.

**Labels.** Each addressed comment was read and labeled by hand. 152 describe a real defect and form the answer key, each with a short paraphrase in our own words, a category and a link to the comment. 47 were excluded with a recorded reason: 30 concern tests only, 9 documentation, 4 performance, 2 benchmark scripts and 2 message wording. Only CodeRabbit's own "addressed" marker was used as evidence of a fix. Labels were fixed before any review ran.

**Split.** The 20 cases were split into 12 development and 8 held-out cases by a seeded shuffle, also before any review ran. The seed is in the dataset module and a test checks that the stored split matches it. Do not read held-out transcripts when tuning prompts.

**Reviews.** The runner fetches each pinned head and base into an isolated bare repository and never checks out or runs the code. It calls the reviewer the way the server does: default limits of 4 million tokens, 240 requests, 400 tool calls and 3600 seconds, every limit adaptive, the PR title and the repository's own settings from the trusted base. It asks the provider for its model limits as the server does when a profile is tested. Cases run one after another, with a hard stop for the whole run at 40 million reported tokens. The run used 15.6 million.

**Scoring.** A finding is compared with an answer-key item only when it is in the same file and within ten lines of the item or inside the same diff hunk. A judge model on the same provider then decides whether the two texts describe the same defect. Neither text says which tool wrote it, the order is decided by a seeded coin, and the judge sees our paraphrase rather than CodeRabbit's comment. Findings that match nothing are judged on their own against the diff and the code at the head, as real, wrong or uncertain. For every missed item the scorer records whether the file was covered, whether the model opened it, whether a discarded candidate named it and whether a finding sat at the same place. The judge used 51 requests and 122,319 tokens, and every answer parsed.

## Limitations

- **CodeRabbit is the reference, not the truth.** The answer key holds what CodeRabbit raised and the authors accepted. CodeRabbit misses defects too, and an author can fix a comment without agreeing with it. Recall here means agreement with fixed CodeRabbit comments.
- **The selection favours CodeRabbit.** Every pull request was chosen because CodeRabbit had addressed comments on it, often many. This sample cannot compare the two tools on arbitrary pull requests.
- **One pass, small sample.** 26 pull requests and a single run per version. Model variance is not measured, and the held-out sets have only 55 and 37 items.
- **The location rule is strict.** A correct finding on another line or file of the same defect is not credited. Two such cases are described above.
- **Rook verifies a limited number of candidates per review.** In the baseline the limit was six, and it bound only once, in pd. It is now 20, with at most 15 findings reported, and it bound in rustrak and Venom.
- **The judge is a model.** It decides both matches and validity from excerpts. Its reasons are in the JSON report for checking.

## Reproduction

The preflight fetches every case and checks the merge base and which answer-key lines Rook could comment on. It needs the network but no model.

```sh
pnpm exec vpx ./benchmarks/coderabbit/run.ts preflight
```

Only with authorization to send this public code to an external model, pass a private JSON file with `baseUrl`, `model` and `apiKey`, or set `ROOK_MODEL_BASE_URL`, `ROOK_MODEL` and `ROOK_MODEL_API_KEY_FILE`. Keep the raw results outside the repository, since they hold code excerpts and full model output.

```sh
pnpm exec vpx ./benchmarks/coderabbit/run.ts descriptions --out <descriptions.json>
pnpm exec vpx ./benchmarks/coderabbit/run.ts review --config <file> --raw <raw.json> [--descriptions <descriptions.json>] [--parallel n] [--dev | --held-out | --original | --fresh | case ...]
pnpm exec vpx ./benchmarks/coderabbit/run.ts score --config <file> --raw <raw.json> --report <report.json>
pnpm exec vpx ./benchmarks/coderabbit/oracle.ts --config <file> --out <oracle.json> [--parallel n]
```

`descriptions` reads each pull request description through the GitHub CLI, as it read when CodeRabbit reviewed. The oracle sends only development answer-key items and decoys to the verifier and never reads held-out cases. Keep the machine awake for the whole run. A review that sleeps through part of it stops on its time limit.

A rerun of `review` skips completed and incomplete cases already in the raw file. Failed cases can be retried. The runner reserves a share of the remaining budget for each concurrent review before starting it, then charges the reported usage plus the reviewer’s estimates for missing usage. Replacing a failed result keeps its earlier charge. Reported and estimated totals stay separate. The spending stop includes earlier attempts, even if the latest result succeeded. Old raw files cannot recover costs that were never saved. The stop controls new work, not the provider’s final bill.

The offline tests use synthetic repositories, a scripted provider and stub judges.

The [slice benchmark](slice-benchmark.md) checks only what the investigator proposes for each development item and takes a few minutes.
