# Architecture Decision Records

This directory records major architectural and product tradeoffs in Portico. ADRs replace inline appeals to authority so contributors and reviewers can see *what* was decided, *why*, and *what consequences* follow.

## Format

Each ADR is a short numbered Markdown file (`NNNN-short-kebab-title.md`) with four sections:

- **Status:** Proposed, Accepted, or Superseded (with a link to the replacement).
- **Context:** The technical problem, constraints, and alternatives considered.
- **Decision:** The concrete rule or architecture adopted.
- **Consequences:** Tradeoffs, invariants to preserve, and where the decision is enforced in code/tests.

## Index

- [0001 — Hardware-first, display-capped live transcoding](0001-hardware-first-transcoding.md)
- [0002 — One react-native-web core for the TV browser platforms](0002-tv-browser-core.md)
