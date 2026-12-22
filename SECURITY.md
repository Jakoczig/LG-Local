# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub's
**Security → Report a vulnerability** (private vulnerability reporting) on
this repository rather than in a public issue. Include the Local Mode
version, TV model and firmware, and steps to reproduce.

Examples of what we want to hear about:

- any way for an app other than Local Mode, or a network peer, to invoke the
  elevated service or the controller socket;
- execution of commands or writes to paths beyond the documented ones;
- ways for routed IPv4/IPv6 traffic to reach the internet while the app
  reports *Privacy active*;
- failures that leave the TV in a state that `recover` cannot restore.

## Scope and expectations

Local Mode provides **routed traffic isolation**, not complete privacy. The
known limitations listed in the [README](README.md#limitations) and
[design notes](docs/DESIGN.md#security-model) are not vulnerabilities by
themselves, but improvements are welcome.

This is a volunteer beta project; there is no bounty and no guaranteed
response time.
