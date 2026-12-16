/**
 * Workspace conventions every agent in this repo inherits.
 *
 * Learned from a real run: the model finished the task and left `_tmp_check.mjs`,
 * `_tmp_peek.mjs` and `tests/_peek.mjs` in the checkout. Tests were green, so the
 * gate merged them into main. A convention in the prompt is cheaper than a gate
 * refusal, and it applies to child threads and subagents because they share this
 * text rather than a copied paragraph.
 */
export const WORKSPACE_CONVENTIONS = [
  "Put scratch scripts and temporary output under .harness/tmp/ (gitignored) and delete them before you finish.",
  "Never create files in the repository root, and never name a file with a leading _ or a tmp prefix: a merge gate may reject paths outside the allowedPaths list, and reviewers will.",
];
