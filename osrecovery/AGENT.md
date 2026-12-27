# Using OS Recovery from an agent

OS Recovery reads and closes known dialogs and publishes through Studio when the MCP publish failed. Discovery,
editing and dependencies stay with the official servicestudio MCP. Commands and output: [README.md](README.md).

## Dialogs

- Run `inspect` when an official MCP call reports that it is waiting on a dialog, stays at `opening` or `closing`,
  or times out while Service Studio is up. `--evidence` shows the dialog's text.
- "It shows only once that tab is in front": `select-tab --module <Module> --apply`, then `inspect`. Do not ask the
  developer to click.
- Act only on `RECOVERABLE`, only with the command in `allowedActions`: dry run first, then `--apply`, once.
- Confirm afterwards with `listOpenModules`. `acted: true` alone is not confirmation.
- Any other status: ask the developer. Never retry after `acted: true`.
- `NOT_CLEAR`: the prompt is gone but `next` shows something else. Run `inspect` again before anything else.

## Publish (strict)

1. **Always `omlPublish` first**, with the module name as `eSpaceName`, after `publish-snapshot`.
2. It succeeded: done.
3. It failed: only then `publish --module <Module> --uploader <user> --apply` (with `--snapshot` if it gave no
   answer). The module must be the selected tab (`select-tab`). Once per failure. Never write or edit the failure
   record yourself.
4. Validation errors: fix them first (`getValidationMessages`), then publish.
5. `NOT_CONFIRMED` or a refused gate: report the reason and stop. **Never publish again on doubt.**
6. Development environments only.

## Dependency recovery

1. Dependency warning on open: `skip-dependencies` (dry run, then `--apply`), then `openModule` again to confirm.
2. `refreshReferences` with `producers` (without it, references to missing modules are dropped), never during an edit
   session.
3. **Mandatory after every refresh or `addDependency`: `getValidationMessages` (errors).** A refresh can succeed and
   still leave the module broken, for example when a producer changed an action's inputs. Fix or report every error
   before anything else; never publish with one.
4. `addDependency`: `searchDependencyElements` first (`isReferenced` means done), then **at most once**, only with a
   producer allowed for the consumer's layer. On `failure`, read `added`: part may be in. Report `alsoAdded` and
   `circularWarning`.
5. Manage Dependencies or any unknown dialog is up: ask the developer. Pending selections could be lost.
6. Removing a reference is the developer's step, in Manage Dependencies.

## Example prompt

> Add `Demo_GetOrder` from `Demo_BL` to `Demo_SL` with the servicestudio MCP. If a call waits or fails, run
> `python osrecovery.py inspect` and follow AGENT.md. Ask me on Manage Dependencies or any dialog that is not
> `RECOVERABLE`. Do not publish.

## Connecting on a server

On a server an administrator set up, or a laptop whose owner approved the consent window: run `connect --client "<name>" --token-file <path> --apply` and
read the token from that file. If it refuses, stop and tell a person. Never answer that window, and never set or change the values under
`HKLM\SOFTWARE\OSRecovery`, and never click or approve the prompt by any other means.
