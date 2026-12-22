# Agent Control Center

**A local-first desktop dashboard for Claude Code and OpenAI Codex CLI.** Run two coding agents side by side, answer permission requests in one queue, and pass a report from one session to the next. Work solo or pair two computers on a local network.

[**Download for Mac · Apple Silicon**](https://github.com/MarcoBallotti/agent-control-center/releases/latest/download/Agent-Control-Center-macOS-arm64.zip)  ·  [Release notes & SHA-256](https://github.com/MarcoBallotti/agent-control-center/releases/latest)  ·  [Guida in italiano](#guida-in-italiano)

**v0.1.0** · Italian interface · Experimental · Electron, React, TypeScript and SQLite

## From code review to a fix

Ask Claude Code to review a change and publish a report with file references. Open the report and choose **Usa nel mio agente**. Pick Codex and ask it to fix the first issue. The new session receives the report in its context folder. Open **Canvas** to see which review led to the fix.

| When you need to… | Open |
| --- | --- |
| Start, interrupt or resume a run | **Il mio** |
| Find the agent waiting for a tool permission or an answer | The intervention queue |
| Trace how a report was reused across sessions | **Canvas** |
| Read a teammate’s shared conversations, reports and files | Their read-only workspace |
| Connect a second computer or check the connection | **Stanza** |

## Quick start on macOS

1. Install and sign in to [Claude Code](https://github.com/anthropics/claude-code) or [Codex CLI](https://github.com/openai/codex) on your Mac. Each person uses their own account.
2. Extract the [macOS arm64 ZIP](https://github.com/MarcoBallotti/agent-control-center/releases/latest/download/Agent-Control-Center-macOS-arm64.zip) and move **Agent Control Center.app** to Applications. This build has an ad hoc signature and no Apple notarization. macOS may block it. You can also [run from source](#run-from-source).
3. In **Impostazioni**, enter a display name and choose a working directory. Start with a disposable copy of a project.
4. Choose **Il mio → Nuova esecuzione**, select an engine and model, and enter a task. Select **Privata** before starting if you want to exclude the run from peer sync.

> **Sharing is enabled by default for new runs.** Pair only with someone you trust. Shared conversations, reports and eligible output files can sync to the other computer. Review the output folder before pairing. Private runs still use the selected AI provider.

## Pair two computers

On one computer, open **Stanza → Avvia l'ascolto**. On the other, enter the pairing code and password and choose **Collega**. The computers communicate directly over a TLS WebSocket. Each person controls only their own agents. Synced history stays available when the connection drops.

## Run from source

Use Node.js 22.12+ and pnpm. The repository includes a lockfile and prebuilt SQLite bindings are supplied by better-sqlite3.

```sh
git clone https://github.com/MarcoBallotti/agent-control-center.git
cd agent-control-center
pnpm install --frozen-lockfile
pnpm dev
```

**Try a simulated approval without spending model credits** on macOS. Run the following in place of `pnpm dev`, then select **Motore finto → Scenario: approval** in a new run.

```sh
CCA_PROFILE=demo CCA_FAKE_ENGINE=1 pnpm dev
```

Use `pnpm typecheck` and `pnpm test` to check a change. For a production build, run `pnpm build` followed by `pnpm start`.

## Current limits

- Up to two simultaneous local runs and one paired computer. Canvas edges show report reuse.
- Claude Code has been exercised on macOS. Full Codex runs, live API billing, Windows and pairing across two physical machines still need verification.
- Provider quotas depend on what each CLI reports. Claude API mode supports a per-run spending cap.

## Guida in italiano

**Centro di controllo per agenti AI** è un’app desktop per gestire Claude Code e Codex CLI da un’unica finestra. Puoi seguire due esecuzioni in parallelo, rispondere alle richieste di autorizzazione e riutilizzare i report tra agenti.

1. Accedi al CLI che vuoi usare. [Scarica lo ZIP per Mac con chip Apple](https://github.com/MarcoBallotti/agent-control-center/releases/latest/download/Agent-Control-Center-macOS-arm64.zip), estrailo e sposta l’app in Applicazioni. La build ha una firma ad hoc e manca la notarizzazione Apple. Se macOS la blocca, puoi [avviarla dai sorgenti](#run-from-source).
2. In **Impostazioni** scegli il nome da mostrare e la cartella di lavoro. In **Il mio → Nuova esecuzione** seleziona motore, modello e obiettivo.
3. Per collaborare, apri **Stanza** e associa un secondo computer. Le nuove esecuzioni sono condivise per impostazione predefinita. Seleziona **Privata** prima di avviare un’attività per escluderla dalla sincronizzazione.
4. Apri un report e scegli **Usa nel mio agente** per passarlo a una nuova esecuzione. Il **Canvas** mostra il collegamento tra le due attività.
