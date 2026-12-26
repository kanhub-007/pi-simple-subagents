# pi-generic-subagents

A minimal Pi extension that lets the main agent delegate arbitrary instructions to fresh child Pi sessions. It deliberately has no specialized roles, agent files, workflows, background runner, or fleet UI.

## Install

From GitHub after publishing:

```bash
pi install git:github.com/kanhub-007/pi-generic-subagents
```

For local development:

```bash
pi -e C:/HAL/Github/pi-generic-subagents
```

## Tool

The extension provides one tool, `delegate`.

```text
Delegate this task: inspect the authentication flow, identify risks, and return the relevant files and evidence.
```

For independent work, the main agent can launch several children in one call:

```json
{
  "tasks": [
    { "task": "Inspect the authentication flow and report risks." },
    { "task": "Inspect the test suite for authentication coverage gaps." }
  ],
  "maxConcurrency": 2
}
```

### Parameters

- `task`: one complete child instruction.
- `tasks`: independent child instructions to run in parallel; maximum 8.
- `cwd`: default child working directory, relative to the parent session.
- `model`: optional model override. Defaults to the parent model.
- `maxConcurrency`: 1–8, default 4.

Each child starts with fresh chat context, runs in its working directory, and follows that directory's project instructions. Its final report is returned to the parent. The child does **not** receive the parent chat history, so every task must include goal, scope, constraints, and expected output.

## Safety and limits

- Do not give parallel children overlapping write scopes. They share the same working tree.
- Ctrl+C aborts running children.
- Failed child exit codes and stderr are returned to the parent.
- Returned child reports are capped at Pi's normal 50 KB / 2,000-line tool-output limit.
- This extension disables itself in child processes, so children cannot recursively call `delegate`.

## Development

```bash
npm install
npm run typecheck
npm test
```

## License

MIT
