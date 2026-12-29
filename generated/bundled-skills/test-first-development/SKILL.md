---
name: "test-first-development"
description: "Guide feature and bug work through a practical test-first loop: define observable behavior, write a failing test, make the smallest implementation pass, refactor safely, and verify the surrounding contract. Use when tests should drive implementation, not for visual exploration or a review-only request."
---

# Test-First Development

Use when adding behavior, changing a contract, or fixing a reproducible bug where automated tests can express the expected result. TDD is a tool, not a ritual: for visual exploration, throwaway spikes, or unavailable external systems, state the alternative verification plan instead.

## 1. Define behavior

Write the smallest observable contract in plain language. Identify inputs, outputs, side effects, error cases, boundaries, and invariants. Choose the narrowest stable test layer: unit, integration, API, component, or end-to-end. Test through public interfaces or stable seams, not internals: a good test survives an internal refactor.

## Test one behavior at a time

Unless the user opts out, demonstrate the failing behavior before changing production code. Use a coherent public contract as the unit of work. Group related examples and edge cases that share a fixture and implementation, such as success, missing ID and duplicate retry on one endpoint. Keep independent contracts and uncertain designs separate. Follow stricter project or user instructions.

## 2. RED

Write the focused regression cases for this contract, then run them together once. Check each expected failure. Fix setup errors or accidental passes before proceeding. Preserve unrelated edits and evidence. If implementation already exists, reproduce the failure in an isolated copy when possible and report any gap honestly.

## 3. GREEN

Make the smallest complete change for the failing contract. Batch related edits when safe. Run the focused cases together and diagnose any remaining failures. Never weaken a test. If the final suite includes these checks, run it once as the green check for the last change.

## 4. REFACTOR

Improve names, duplication, structure, or boundaries while keeping the tests green. Keep refactoring separate from behavior changes where possible. Preserve project conventions and public contracts.

## 5. Verify the slice

Run the related suite, applicable typecheck/lint/build scripts and at least one regression path after coherent changes. Reuse passing results for unchanged inputs. Rerun affected checks after edits. Inspect the diff and confirm the test would fail if the behavior regressed. For an integration that cannot be run locally, use a deterministic mock plus a clearly labeled live-check requirement.

## Output contract

Return the behavior contract, test added or changed, RED evidence, implementation summary, GREEN/REFACTOR evidence, broader verification, and any uncovered risk. Never claim test-first completion from a test file that was not executed.
