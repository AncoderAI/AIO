# Workbench security model

Report suspected vulnerabilities privately using the [vulnerability reporting policy](SECURITY.md).

## Project files

Project authorization depends on the configured project roots. A session can
suggest a project for display without granting permission to run Git there.
Removing a project revokes its authorization.

Path containment checks are lexical. For operations that require physical
containment, resolve existing paths before comparing them with the authorized
root. A symlink or junction inside a project can point outside it.

## Agent processes

An agent can act with the permissions of the local account that runs it.
Review the agent executable and project configuration before starting a
session. Stopping an RPC runtime first closes its input. If the process stays
alive, the workbench escalates to process-tree termination. Shutdown cannot
undo changes the agent has already made.

## Dependency pinning and supply chain

Before invoking npm's installer, the bootstrap script verifies the pinned
archive against the repository digest. It disables lifecycle scripts for
this installation. Production audit exceptions must name the affected
package and advisory, explain the exposure and specify an expiry date.

## Windows release signing

The signed release workflow checks the expected signer using
`ANCODERWORK_WINDOWS_CERT_SUBJECT` or `ANCODERWORK_WINDOWS_CERT_THUMBPRINT`.
Configure at least one of these values. In the signed release path,
when neither is configured, public Windows packaging fails closed.
