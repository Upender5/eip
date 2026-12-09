# Stage 14 project chat and local API

Build a local browser chat on the EIP controller. The user signs in with a Stage 12 token, chooses an authorized project, creates or opens a conversation, and sends a question or requests a read-only repository scan. The browser displays streamed replies, evidence and per-turn status. SQLite stores completed conversation content and terminal outcomes across restarts.

| Check | Acceptance                                                                                                                                                                           |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S14-1 | An accessible browser workspace supports sign-in, project selection, conversation creation and switching, sending and cancellation.                                                  |
| S14-2 | The same-origin API rejects unauthorized projects and conversations, malformed input, unexpected hosts, oversized bodies and duplicate or concurrent submissions.                    |
| S14-3 | A locally configured repository can be analyzed without Ollama. Return bounded manifest evidence and honest partial results without sending source text.                             |
| S14-4 | Governed replies stream through Ollama with Stage 13 accounting. Save completed replies and distinguish cancellation, timeout and failure without treating partial text as complete. |
| S14-5 | Verify local browser, HTTP, persistence after restart, recovery from expired turns, and the full repository gate.                                                                    |

Serve a separate local chat interface through the existing Node HTTP stack. Keep the read-only Stage 10 dashboard available. The controller receives an operator-controlled workspace-to-repository mapping. Requests never provide filesystem paths. Each conversation is private to its creator inside the selected project. Current project membership is checked on each API call. Streaming uses newline-delimited JSON events and applies backpressure when the browser reads slowly.

Conversational history is intentional product storage. It is separate from the usage ledger, which continues to omit prompts and replies. Store the database in an OS-protected local directory and treat backups as private. The browser holds its credential only in memory. Prompt text and model output are untrusted and render as text. Repository analysis is read-only and model context can include bounded manifest metadata and recent completed turns. No shell execution, mesh delegation, or external model fallback is part of this stage.

Use short database transactions and bound body, transcript, repository and concurrency sizes. A disconnected browser cancels its run. A process that stops unexpectedly leaves a lease that expires after two minutes, so a later request can resume the conversation without rerunning an interrupted turn. This is a local controller, with no new cloud services or packages. A separate web framework or database server would add dependencies without advancing the first local workflow. [Node HTTP streaming](https://nodejs.org/api/http.html)

## Limits and verification

The chat limits requests to an 8 KiB JSON body, a 1,024-byte prompt, a 16 KiB reply, four concurrent turns per server and one running turn per conversation. Each project supports up to 100 conversations per person, with up to 100 turns per conversation. Repository analysis applies a 2,000-entry budget and a 20-second deadline. The evidence panel shows up to eight manifest signals. A governed request additionally uses the Stage 13 model deadline, context allowance and project token budget. The first chat release uses these bounds in place of pagination and transcript retention controls.

The Windows quality gate passed with 288 tests and two existing symlink skips using two Vitest workers. HTTP tests covered project and conversation isolation, invalid credentials and origins, invalid methods and payloads, oversized input and output, duplicate and overlapping turns, replaced repository identity, partial analysis, provider failure and timeout, quota denial, cancellation and expired-lease recovery. Migration checks retained the existing accounts.

Edge exercised the compiled CLI server with a temporary database and the installed loopback Ollama model. It verified a rejected sign-in, keyboard entry, conversation creation, real read-only repository evidence, a governed reply, a 390-pixel viewport, persistence across server restart, no browser token storage and sign-out.
